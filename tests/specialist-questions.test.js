import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { isSafeAssessmentText } from "../api/_assessmentSafety.js";
import { MAX_REQUESTS, buildPrompt, buildSnapshot, isOrderLikeWording, normalizeSpecialistResult, selectLenses } from "../api/_specialist.js";
import specialist from "../api/specialist.js";
import AssessmentCards from "../src/components/AssessmentCards.tsx";
import SpecialistSection from "../src/components/SpecialistSection.tsx";
import {
  MAX_ROUNDS, answerCurrent, mergeReported, settleAfterRestore, skipCurrent, startAsking, startRound, toReportedPayload,
} from "../src/utils/assessment.ts";
import { restorePlannerDraft, serializePlannerDraft } from "../src/utils/plannerDraft.ts";
import { makeReq, makeRes, mockGroq, ok } from "./helpers.js";

// Everything below is invented. No real patient data.
const RECORD = "Patient reports severe epigastric pain since morning. Three episodes of vomiting overnight. Omeprazole 40 mg IV daily ordered.";
const extracted = { name: "TESTER, ONE", currentDiagnosis: "Peptic ulcer disease", doctorsPlan: "IV omeprazole daily", medsAdministered: "Omeprazole", vitals: { bp: "110/70" } };
const NURSE = {
  answered: [{ time: "15:54", question: "What is the pain score?", answer: "6/10" }],
  skipped: [{ question: "How is the wound dressing?" }],
};
const snap = (nurseReported = NURSE) => buildSnapshot({ extracted, filteredText: RECORD, nurseReported });
const run = async (handler, body) => { const res = makeRes(); await handler(makeReq(body), res); return res; };

function normalize(requests, snapshot = snap()) {
  const lenses = selectLenses(snapshot);
  const raw = { perspectives: [{ specialty: lenses[0].key, headline: "h", monitoring: [{ text: "Consider re-checking the pain", basis: [snapshot.facts[0].id], coverage: "unknown" }] }], requests };
  return normalizeSpecialistResult(raw, snapshot, lenses);
}
const F1 = () => snap().facts[0].id;
const req = (over = {}) => ({ kind: "assessment", question: "Is the abdomen distended?", why: "Epigastric pain is on record.", basis: [F1()], ...over });

describe("the specialist's questions for the nurse are checked", () => {
  it("keeps a good question, numbered, tied to a real fact, with its kind", () => {
    const r = normalize([req(), req({ kind: "review", question: "How does the patient look compared with the start of the shift?", why: "Overall change." })]);
    expect(r.requests).toEqual([
      { id: "s1", kind: "assessment", question: "Is the abdomen distended?", why: "Epigastric pain is on record.", basis: [F1()] },
      { id: "s2", kind: "review", question: "How does the patient look compared with the start of the shift?", why: "Overall change.", basis: [F1()] },
    ]);
    expect(r.meta.removed.droppedRequests).toBe(0);
  });

  it("allows 'the start of the shift' in a question: it is a time, not an order to start something", () => {
    expect(isSafeAssessmentText("How does the patient look compared with the start of the shift?")).toBe(true);
    expect(isSafeAssessmentText("Has the pain changed since the beginning of this shift?")).toBe(true);
    expect(isSafeAssessmentText("Can you start oxygen?")).toBe(false);
    expect(isSafeAssessmentText("Please start the infusion at the start of the shift?")).toBe(false);
  });

  it("drops a question with no basis, or only a basis that is not a real fact", () => {
    expect(normalize([req({ basis: [] }), req({ basis: ["F999"] }), req({ basis: undefined })]).requests).toEqual([]);
  });

  it("keeps only the real facts in the basis, once each", () => {
    const r = normalize([req({ basis: [F1(), "F999", F1(), 7] })]);
    expect(r.requests[0].basis).toEqual([F1()]);
  });

  it("drops a question that is not a short question", () => {
    const r = normalize([req({ question: "Check the abdomen" }), req({ question: "Pain?" }), req({ question: `${"x".repeat(200)}?` }), req({ why: "w".repeat(201) })]);
    expect(r.requests).toEqual([]);
    expect(r.meta.removed.droppedRequests).toBe(4);
  });

  it("drops a threshold, a number with a unit, a normal range or an instruction", () => {
    for (const question of ["Is the BP below 90?", "Has he had paracetamol 1 g?", "Is the pulse within normal range?", "Can you start oxygen?", "Should you give fluids now?"]) {
      expect(normalize([req({ question })]).requests).toEqual([]);
    }
  });

  it("drops a reason that carries a threshold", () => {
    expect(normalize([req({ why: "Worry if it falls below 94" })]).requests).toEqual([]);
  });

  it("drops a question worded as an order, and one that asks for a decision", () => {
    expect(isOrderLikeWording("Please order a chest X-ray?")).toBe(true);
    expect(normalize([req({ question: "Please order a chest X-ray?" })]).requests).toEqual([]);
    for (const question of ["Should the patient be admitted?", "Would you change the antibiotic?", "Do you think this is serious?"]) {
      expect(normalize([req({ question })]).requests).toEqual([]);
    }
  });

  it("does not ask again what the nurse already answered, but may ask again what she skipped", () => {
    const r = normalize([req({ question: "WHAT IS THE PAIN SCORE?" }), req({ question: "How is the wound dressing?" })]);
    expect(r.requests.map((q) => q.question)).toEqual(["How is the wound dressing?"]);
    expect(r.meta.removed.droppedRequests).toBe(1);
  });

  it("drops repeats and keeps at most six, counting the rest", () => {
    const letters = "abcdefghij".split("").map((c) => req({ question: `Is the abdomen tender at site ${c}?` }));
    const r = normalize([req(), req(), ...letters]);
    expect(r.requests).toHaveLength(MAX_REQUESTS);
    expect(r.meta.removed.droppedRequests).toBe(1 + (11 - MAX_REQUESTS));
  });

  it("calls anything unknown an assessment, never something else", () => {
    expect(normalize([req({ kind: "order" }), req({ kind: undefined, question: "Is there any new vomiting?" })]).requests.map((q) => q.kind)).toEqual(["assessment", "assessment"]);
  });

  it("copes with nothing, or nonsense", () => {
    for (const v of [undefined, null, "x", 5, {}, [null, 7, "x", {}]]) expect(normalize(v).requests).toEqual([]);
  });

  it("still gives the perspectives when it has no questions", () => {
    const r = normalize(undefined);
    expect(r.perspectives).toHaveLength(1);
    expect(r.requests).toEqual([]);
  });

  it("remembers what the nurse answered, and leaves out what she skipped", () => {
    expect(snap().answeredQuestions).toEqual(["What is the pain score?"]);
    expect(snap({ answered: [], skipped: [] }).answeredQuestions).toEqual([]);
  });

  it("tells the AI how to ask: findings only, one overall review, no repeats", () => {
    const s = snap();
    const prompt = buildPrompt(s, selectLenses(s));
    expect(prompt).toContain("ask the nurse for up to 6 things to assess or report NOW");
    expect(prompt).toContain('Include one "review" asking how the patient is overall compared with the start of the shift');
    expect(prompt).toContain("Requests only ask WHAT to check or report. Never say what a value means");
    expect(prompt).toContain("Do NOT ask again what the nurse already reported");
    expect(prompt).toContain('"requests": [{"kind": "assessment | review"');
  });
});

describe("the route returns the questions", () => {
  const body = (over = {}) => ({ extracted, filteredText: RECORD, ...over });
  const reply = (requests) => JSON.stringify({ perspectives: [{ specialty: "gastroenterology", headline: "h", monitoring: [{ text: "Consider re-checking pain", basis: ["F1"], coverage: "unknown" }] }], requests });

  it("returns the safe questions and counts the dropped ones", async () => {
    mockGroq({}, ok(reply([{ kind: "review", question: "How does the patient look compared with the start of the shift?", why: "Overall change.", basis: ["F1"] }, { kind: "assessment", question: "Is the BP below 90?", why: "x", basis: ["F1"] }])));
    const res = await run(specialist, body());
    expect(res.statusCode).toBe(200);
    expect(res.json.requests.map((q) => q.kind)).toEqual(["review"]);
    expect(res.json.meta.removed.droppedRequests).toBe(1);
  });

  it("does not ask again what the nurse answered in this request", async () => {
    mockGroq({}, ok(reply([{ kind: "assessment", question: "What is the pain score?", why: "x", basis: ["F1"] }])));
    const res = await run(specialist, body({ nurseReported: { answered: [{ time: "15:54", question: "What is the pain score?", answer: "6/10" }], skipped: [] } }));
    expect(res.json.requests).toEqual([]);
  });

  it("answers with an empty list when the AI sent none", async () => {
    mockGroq({}, ok(JSON.stringify({ perspectives: [{ specialty: "gastroenterology", headline: "h", monitoring: [{ text: "Consider re-checking pain", basis: ["F1"], coverage: "unknown" }] }] })));
    expect((await run(specialist, body())).json.requests).toEqual([]);
  });
});

describe("rounds of questions", () => {
  const qs = (...texts) => texts.map((t, i) => ({ id: `s${i + 1}`, question: t, why: "w", kind: i === 0 ? "review" : "assessment" }));
  const T = new Date(2026, 11, 4, 9, 5);

  it("starts a round with its own question numbers, so they never clash with the first cards", () => {
    const r = startRound(startAsking([{ id: "q1", question: "First?", why: "", kind: "vital" }]), qs("Overall?", "Tender?"), 1);
    expect(r).toMatchObject({ status: "asking", round: 1, index: 0 });
    expect(r.questions.map((q) => q.id)).toEqual(["s1-s1", "s1-s2"]);
    expect(r.questions.map((q) => q.kind)).toEqual(["review", "assessment"]);
  });

  it("keeps everything already answered or skipped, and does not ask it again", () => {
    let first = answerCurrent(startAsking([{ id: "q1", question: "Pain score?", why: "", kind: "vital" }, { id: "q2", question: "Pulse?", why: "", kind: "vital" }]), "6/10", T);
    first = skipCurrent(first, T);
    const r = startRound(first, qs("PAIN SCORE?", "pulse?", "New question here?"), 1);
    expect(r.questions.map((q) => q.question)).toEqual(["New question here?"]);
    expect(r.entries).toHaveLength(2);
  });

  it("changes nothing, and uses up no round, when there is nothing new to ask", () => {
    const done = skipCurrent(startAsking([{ id: "q1", question: "Pulse?", why: "", kind: "vital" }]), T);
    expect(startRound(done, qs("Pulse?"), 2)).toBe(done);
    expect(startRound(undefined, [], 1)).toMatchObject({ status: "done", questions: [] });
    expect(startRound(null, qs(), 1).round).toBe(0);
  });

  it("answers in a round are saved nurse-reported with the time, beside the earlier ones", () => {
    const earlier = answerCurrent(startAsking([{ id: "q1", question: "Pain score?", why: "", kind: "vital" }]), "6/10", T);
    let r = startRound(earlier, qs("Overall?"), 1);
    r = answerCurrent(r, "Looks a little better", new Date(2026, 11, 4, 11, 30));
    expect(r.status).toBe("done");
    expect(toReportedPayload(r).answered).toEqual([
      { time: "09:05", question: "Pain score?", answer: "6/10" },
      { time: "11:30", question: "Overall?", answer: "Looks a little better" },
    ]);
  });

  it("a skipped question is reported as skipped, never as an answer or as normal", () => {
    const r = skipCurrent(startRound(undefined, qs("Overall?"), 1), T);
    expect(toReportedPayload(r)).toEqual({ answered: [], skipped: [{ question: "Overall?" }] });
  });

  it("reports what has been given so far even before the round is finished", () => {
    const mid = answerCurrent(startRound(undefined, qs("A one?", "B two?"), 1), "yes", T);
    expect(mid.status).toBe("asking");
    expect(toReportedPayload(mid).answered).toHaveLength(1);
    expect(toReportedPayload(undefined)).toEqual({ answered: [], skipped: [] });
  });

  it("joins two sets of reports; a skipped question answered later is no longer skipped", () => {
    const a = { answered: [{ time: "09:00", question: "Pain score?", answer: "6/10" }], skipped: [{ question: "Pulse?" }, { question: "Wound?" }, { question: "wound?" }] };
    const b = { answered: [{ time: "11:00", question: "pulse?", answer: "86" }], skipped: [] };
    const m = mergeReported(a, b);
    expect(m.answered.map((x) => x.question)).toEqual(["Pain score?", "pulse?"]);
    expect(m.skipped).toEqual([{ question: "Wound?" }]);
  });

  it("keeps the round number after a refresh, and drops a bad one", () => {
    const r = startRound(undefined, qs("A one?"), 2);
    expect(settleAfterRestore(r).round).toBe(2);
    expect(settleAfterRestore({ ...r, round: -4 }).round).toBeUndefined();
    expect(settleAfterRestore({ ...r, round: "x" }).round).toBeUndefined();
    expect(MAX_ROUNDS).toBe(3);
  });

  it("a saved planner keeps the nurse's answers to the specialist across a refresh", () => {
    const r = answerCurrent(startRound(undefined, qs("A one?", "B two?"), 1), "yes", T);
    const patient = { id: 1, extracted: null, fileName: "", nurseQueries: "", plan: null, flags: null, checkedItems: new Set(), isExtracting: false, isGeneratingPlan: false, isGeneratingFlags: false, isUpdatingPlan: false, extractError: "", planError: "", updateError: "", expanded: true, continuityNote: null, updateHistory: [], followUp: r };
    const back = restorePlannerDraft(serializePlannerDraft({ shiftStart: "", shiftEnd: "", nurseCount: "", totalPatients: "", patients: [patient], handoverBrief: null })).patients[0];
    expect(back.followUp).toMatchObject({ status: "asking", round: 1, index: 1 });
    expect(back.followUp.entries).toHaveLength(1);
    expect(back.followUp.entries[0].answer).toBe("yes");
  });
});

describe("the cards for the specialist's questions", () => {
  const html = (state, title) => renderToStaticMarkup(createElement(AssessmentCards, { state, onChange() {}, onRetry() {}, title }));
  const qs = [{ id: "s1-s1", question: "Overall?", why: "w", kind: "review" }, { id: "s1-s2", question: "Tender?", why: "w", kind: "assessment" }];
  const T = new Date(2026, 11, 4, 9, 5);

  it("labels an overall-condition review card", () => {
    expect(html(startRound(undefined, [{ id: "s1", question: "How is the patient overall?", why: "w", kind: "review" }], 1))).toContain("Overall condition review");
  });

  it("names the summary with the title it is given, and defaults to Assessment", () => {
    const done = skipCurrent(startRound(undefined, [{ id: "s1", question: "Tender?", why: "w", kind: "assessment" }], 1), T);
    expect(html(done, "Specialist questions")).toContain("Specialist questions: 0 answered, 1 skipped");
    expect(html(done)).toContain("Assessment: 0 answered, 1 skipped");
  });

  it("counts and lists only this round's questions, not the earlier rounds", () => {
    let first = answerCurrent(startAsking([{ id: "q1", question: "Earlier question?", why: "", kind: "vital" }]), "6/10", T);
    let second = startRound(first, qs, 1);
    second = skipCurrent(answerCurrent(second, "better", T), T);
    const h = html(second, "Specialist questions");
    expect(h).toContain("Specialist questions: 1 answered, 1 skipped");
    expect(h).toContain("Overall?");
    expect(h).not.toContain("Earlier question?");
  });
});

describe("the specialist screen", () => {
  const T = new Date(2026, 11, 4, 9, 5);
  const props = (over = {}) => ({ extracted: { extracted: { name: "TESTER" }, emrClinicalText: "x" }, nurseReported: { answered: [], skipped: [] }, nurseNotes: "", updates: [], onFollowUp() {}, ...over });
  const html = (p) => renderToStaticMarkup(createElement(SpecialistSection, p));
  const round = (n) => startRound(undefined, [{ id: "s1", question: "Is the abdomen distended?", why: "w", kind: "assessment" }], n);

  it("shows the specialist's questions as cards, with the round number", () => {
    const h = html(props({ followUp: round(1) }));
    expect(h).toContain("Questions from the specialist review (round 1 of 3)");
    expect(h).toContain("Is the abdomen distended?");
    expect(h).toContain("Save answer");
    expect(html(props({ followUp: round(2) }))).toContain("round 2 of 3");
  });

  it("shows no questions when there are none, or the planner gave no way to keep the answers", () => {
    expect(html(props())).not.toContain("Questions from the specialist review");
    expect(html(props({ followUp: startRound(undefined, [], 1) }))).not.toContain("Questions from the specialist review");
    expect(html(props({ followUp: round(1), onFollowUp: undefined }))).not.toContain("Questions from the specialist review");
  });

  it("is wired: three rounds at most, nothing asked twice, and the planner keeps and merges the answers", () => {
    const section = readFileSync("src/components/SpecialistSection.tsx", "utf8");
    expect(section).toContain("round <= MAX_ROUNDS");
    expect(section).toContain("startRound(followUp, asked.map");
    expect(section).toContain("if (next !== followUp) onFollowUp(next);");
    expect(section).toContain("The specialist review has asked its {MAX_ROUNDS} rounds of questions.");
    const planner = readFileSync("src/components/ShiftPlanner.tsx", "utf8");
    expect(planner).toContain("mergeReported(toPlanPayload(p.assessment), toReportedPayload(p.followUp))");
    expect(planner).toContain("followUp={patient.followUp}");
    expect(planner).toContain("onFollowUp={(followUp) => onUpdate(patient.id, { followUp })}");
    expect(planner).toContain("nurseReported: reportedAll(patient),");
    const draft = readFileSync("src/utils/plannerDraft.ts", "utf8");
    expect(draft).toContain("const followUp = settleAfterRestore(p.followUp);");
  });
});
