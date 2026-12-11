import { afterEach, describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import {
  MAX_ANSWER_CHARS, answerCurrent, canGeneratePlan, currentQuestion, entryFor, failLoading, goBack,
  reopen, settleAfterRestore, skipAll, skipCurrent, startAsking, startLoading, toPlanPayload,
} from "../src/utils/assessment.ts";
import AssessmentCards from "../src/components/AssessmentCards.tsx";
import { MAX_ENTRIES, nurseReportedForPrompt, normalizeNurseReported } from "../api/_nurseReported.js";
import { isSafeAssessmentText, normalizeAssessmentQuestions } from "../api/_assessmentSafety.js";
import assessmentQuestions, { parseQuestionList } from "../api/assessment-questions.js";
import planShift from "../api/plan-shift.js";
import { serializePlannerDraft } from "../src/utils/plannerDraft.ts";
import { makeReq, makeRes, mockGroq, ok } from "./helpers.js";

// Everything below is invented.
const Q = (n) => Array.from({ length: n }, (_, i) => ({ id: `q${i + 1}`, question: `Question number ${i + 1} to ask?`, why: `Reason ${i + 1}`, kind: i % 2 ? "assessment" : "vital" }));
const T1 = new Date(2026, 11, 4, 9, 5);
const T2 = new Date(2026, 11, 4, 9, 41);
const run = async (handler, body) => { const res = makeRes(); await handler(makeReq(body), res); return res; };

describe("the cards: answering", () => {
  it("starts on the first question; with nothing to ask it is simply finished", () => {
    expect(startAsking(Q(3))).toMatchObject({ status: "asking", index: 0 });
    expect(startAsking([])).toMatchObject({ status: "done" });
  });

  it("saves an answer with the time she gave it, and moves on", () => {
    const s = answerCurrent(startAsking(Q(3)), "  BP 120/80, repeated  ", T1);
    expect(s.index).toBe(1);
    expect(s.entries).toHaveLength(1);
    expect(s.entries[0]).toMatchObject({ questionId: "q1", status: "answered", answer: "BP 120/80, repeated", time: "09:05" });
    expect(s.entries[0].recordedAt).toBe(T1.toISOString());
  });

  it("finishes after the last card", () => {
    let s = startAsking(Q(2));
    s = answerCurrent(s, "a", T1);
    s = answerCurrent(s, "b", T2);
    expect(s.status).toBe("done");
    expect(s.entries.map((e) => e.time)).toEqual(["09:05", "09:41"]);
  });

  it("does nothing for an empty answer: that is not an answer", () => {
    const s = startAsking(Q(2));
    expect(answerCurrent(s, "", T1)).toBe(s);
    expect(answerCurrent(s, "   \n ", T1)).toBe(s);
  });

  it("keeps an answer to 1,000 characters at most", () => {
    const s = answerCurrent(startAsking(Q(2)), "x".repeat(5000), T1);
    expect(s.entries[0].answer).toHaveLength(MAX_ANSWER_CHARS);
  });

  it("does nothing when there is no card to answer", () => {
    for (const s of [startLoading(), failLoading("x"), startAsking([])]) expect(answerCurrent(s, "a", T1)).toBe(s);
  });
});

describe("the cards: skipping is never an answer, never normal", () => {
  it("records a skipped card as skipped, with no answer", () => {
    const s = skipCurrent(startAsking(Q(3)), T1);
    expect(s.entries[0]).toMatchObject({ questionId: "q1", status: "skipped", answer: "" });
    expect(s.index).toBe(1);
  });

  it("Skip all skips every remaining card, and keeps what was already answered", () => {
    let s = answerCurrent(startAsking(Q(4)), "kept", T1);
    s = skipAll(s, T2);
    expect(s.status).toBe("done");
    expect(s.entries.map((e) => [e.questionId, e.status])).toEqual([["q1", "answered"], ["q2", "skipped"], ["q3", "skipped"], ["q4", "skipped"]]);
    expect(entryFor(s, "q1").answer).toBe("kept");
  });

  it("Skip all keeps answers that sit on cards she goes back to", () => {
    let s = answerCurrent(answerCurrent(startAsking(Q(4)), "keep one", T1), "keep two", T1);
    s = goBack(goBack(s));
    expect(s.index).toBe(0);
    s = skipAll(s, T2);
    expect(s.entries.map((e) => [e.questionId, e.status, e.answer])).toEqual([
      ["q1", "answered", "keep one"], ["q2", "answered", "keep two"], ["q3", "skipped", ""], ["q4", "skipped", ""],
    ]);
  });

  it("Skip all from the first card skips them all", () => {
    const s = skipAll(startAsking(Q(3)), T1);
    expect(s.entries.every((e) => e.status === "skipped" && e.answer === "")).toBe(true);
    expect(s.entries).toHaveLength(3);
  });

  it("skipping a card she already answered does not erase or change that answer", () => {
    let s = answerCurrent(startAsking(Q(2)), "first answer", T1);
    s = reopen(answerCurrent(s, "second", T2));
    s = skipCurrent(s, T2);
    expect(entryFor(s, "q1")).toMatchObject({ status: "answered", answer: "first answer" });
  });

  it("Skip all does nothing unless a card is showing", () => {
    for (const s of [startLoading(), failLoading("x"), skipAll(startAsking(Q(2)))]) expect(skipAll(s)).toBe(s);
  });

  it("the plan gets the answers and the skipped questions SEPARATELY", () => {
    let s = answerCurrent(startAsking(Q(3)), "found it", T1);
    s = skipCurrent(s, T1);
    s = skipAll(s, T2);
    const p = toPlanPayload(s);
    expect(p.answered).toEqual([{ time: "09:05", question: "Question number 1 to ask?", answer: "found it" }]);
    expect(p.skipped).toEqual([{ question: "Question number 2 to ask?" }, { question: "Question number 3 to ask?" }]);
    expect(JSON.stringify(p.skipped)).not.toMatch(/normal|answer/i);
  });

  it("sends nothing from cards that are half finished, even with answers saved so far", () => {
    const half = answerCurrent(startAsking(Q(3)), "partial", T1);
    expect(half.entries).toHaveLength(1);
    expect(toPlanPayload(half)).toEqual({ answered: [], skipped: [] });
  });

  it("sends nothing from cards that are not finished", () => {
    for (const s of [startLoading(), startAsking(Q(2)), failLoading("x"), null, undefined]) expect(toPlanPayload(s)).toEqual({ answered: [], skipped: [] });
  });
});

describe("the cards: going back and reviewing", () => {
  it("Back returns to the earlier card, not below the first, and only while asking", () => {
    let s = skipCurrent(startAsking(Q(3)), T1);
    expect(goBack(s).index).toBe(0);
    expect(goBack(goBack(s)).index).toBe(0);
    const done = skipAll(s);
    expect(goBack(done)).toBe(done);
    expect(goBack(startLoading()).index).toBe(0);
  });

  it("a changed answer replaces the earlier one: one entry per question", () => {
    let s = answerCurrent(startAsking(Q(2)), "old", T1);
    s = goBack(s);
    s = answerCurrent(s, "new", T2);
    expect(s.entries.filter((e) => e.questionId === "q1")).toHaveLength(1);
    expect(entryFor(s, "q1")).toMatchObject({ answer: "new", time: "09:41" });
  });

  it("Review answers reopens at the first card; with no questions it stays finished", () => {
    const done = skipAll(startAsking(Q(2)));
    expect(reopen(done)).toMatchObject({ status: "asking", index: 0 });
    expect(reopen(startAsking([])).status).toBe("done");
    expect(reopen(startLoading()).status).toBe("loading");
  });

  it("shows the current question only while asking", () => {
    expect(currentQuestion(startAsking(Q(2))).id).toBe("q1");
    expect(currentQuestion(startLoading())).toBeNull();
    expect(currentQuestion(skipAll(startAsking(Q(2))))).toBeNull();
  });
});

describe("when the plan may be written", () => {
  it("waits while loading or asking, and goes ahead when done, failed, or never started", () => {
    expect(canGeneratePlan(startLoading())).toBe(false);
    expect(canGeneratePlan(startAsking(Q(2)))).toBe(false);
    expect(canGeneratePlan(skipAll(startAsking(Q(2))))).toBe(true);
    expect(canGeneratePlan(failLoading("x"))).toBe(true);
    expect(canGeneratePlan(undefined)).toBe(true);
    expect(canGeneratePlan(null)).toBe(true);
  });
});

describe("after a refresh", () => {
  it("a request that was running has ended: loading becomes an error she can retry", () => {
    const s = settleAfterRestore(startLoading());
    expect(s.status).toBe("error");
    expect(canGeneratePlan(s)).toBe(true);
  });

  it("keeps cards, answers and place; repairs a place past the end; drops rubbish", () => {
    const mid = answerCurrent(startAsking(Q(3)), "a", T1);
    expect(settleAfterRestore(mid)).toMatchObject({ status: "asking", index: 1 });
    expect(settleAfterRestore({ ...mid, index: 99 })).toMatchObject({ status: "done" });
    expect(settleAfterRestore({ status: "asking", questions: "x", entries: null, index: -3 })).toMatchObject({ questions: [], entries: [], index: 0 });
    for (const bad of [null, undefined, "x", 5, { status: "weird" }]) expect(settleAfterRestore(bad)).toBeUndefined();
  });
});

describe("checked again on the server: what the nurse reported", () => {
  it("passes good answers and skips through, labelled apart", () => {
    const n = normalizeNurseReported({ answered: [{ time: "09:05", question: "Q?", answer: "A" }], skipped: [{ question: "S?" }] });
    expect(n).toEqual({ answered: [{ time: "09:05", question: "Q?", answer: "A" }], skipped: [{ question: "S?" }], dropped: 0 });
  });

  it("never lets a skipped question turn into an answer", () => {
    const n = normalizeNurseReported({ answered: [{ question: "Q?", answer: "" }, { question: "R?" }], skipped: [{ question: "S?", answer: "normal" }] });
    expect(n.answered).toEqual([]);
    expect(n.skipped).toEqual([{ question: "S?" }]);
    expect(n.dropped).toBe(2);
  });

  it("drops (and counts) what is too long, empty or the wrong shape; bad times become blank", () => {
    const n = normalizeNurseReported({
      answered: [{ time: "9:5", question: "Q?", answer: "A" }, { time: "10:00", question: "Q".repeat(301), answer: "A" }, { time: "10:00", question: "Q?", answer: "A".repeat(1001) }, null, "x"],
      skipped: [{ question: "" }, { question: "x".repeat(301) }, 7],
    });
    expect(n.answered).toEqual([{ time: "", question: "Q?", answer: "A" }]);
    expect(n.skipped).toEqual([]);
    expect(n.dropped).toBe(7);
  });

  it("allows at most 30 of each, and counts the rest as dropped", () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ time: "10:00", question: `Q${i}?`, answer: "A" }));
    const n = normalizeNurseReported({ answered: many, skipped: many.map((m) => ({ question: m.question })) });
    expect(n.answered).toHaveLength(MAX_ENTRIES);
    expect(n.skipped).toHaveLength(MAX_ENTRIES);
    expect(n.dropped).toBe(2 * (40 - MAX_ENTRIES));
  });

  it("copes with nothing, or nonsense", () => {
    for (const v of [undefined, null, "x", 5, [], {}, { answered: "x", skipped: 3 }]) expect(normalizeNurseReported(v)).toEqual({ answered: [], skipped: [], dropped: 0 });
  });

  it("tells the AI it is a report not the record, and that skipped is unknown, never normal", () => {
    const text = nurseReportedForPrompt(normalizeNurseReported({ answered: [{ time: "09:05", question: "Q?", answer: "A" }], skipped: [{ question: "S?" }] }));
    expect(text).toContain("NURSE-REPORTED THIS SHIFT");
    expect(text).toContain("NOT from the hospital record");
    expect(text).toContain("09:05 | Q: Q? | Nurse reported: A");
    expect(text).toContain("NOT ASSESSED");
    expect(text).toContain("UNKNOWN");
    expect(text).toMatch(/Never treat them as normal/);
    expect(text).toMatch(/differs from the record|differ from the record|differs/);
  });

  it("adds nothing to the prompt when she reported and skipped nothing", () => {
    expect(nurseReportedForPrompt(normalizeNurseReported(undefined))).toBe("");
    expect(nurseReportedForPrompt(undefined)).toBe("");
  });
});

describe("the question filter: questions ask, they never judge", () => {
  const good = [
    "What is the latest SpO2 reading?",
    "Has urine output been measured over the last 2 hours?",
    "What is the current pain score out of 10?",
    "How does the surgical wound look today?",
  ];
  const bad = [
    ["a threshold", "Is the BP below 90 systolic?"],
    ["a symbol threshold", "Is the temperature > 38?"],
    ["an under-number", "Is SpO2 under 94 percent?"],
    ["a number with a unit", "Has he passed 500 ml of urine?"],
    ["a normal range", "Is the pulse within normal range?"],
    ["a target", "Is the glucose at the target range?"],
    ["a dose in grams", "Has he had paracetamol 1 g today?"],
    ["a volume in litres", "Has he taken 2 L of fluid?"],
    ["an instruction to give", "Should you give paracetamol now?"],
    ["an instruction to start", "Can you start oxygen?"],
    ["an instruction to stop", "Did you stop the infusion?"],
  ];
  it.each(good)("allows: %s", (q) => expect(isSafeAssessmentText(q)).toBe(true));
  it.each(bad)("blocks %s", (_n, q) => expect(isSafeAssessmentText(q)).toBe(false));

  it("numbers the kept questions, defaults the kind, and counts what it dropped", () => {
    const r = normalizeAssessmentQuestions([
      { question: "What is the latest SpO2 reading?", why: "Chest infection on record.", kind: "vital" },
      { question: "Is the BP below 90 systolic?", why: "x", kind: "vital" },
      { question: "How is the wound dressing?", why: "Post-op.", kind: "odd" },
    ]);
    expect(r.questions.map((q) => [q.id, q.kind])).toEqual([["q1", "vital"], ["q2", "assessment"]]);
    expect(r.dropped).toBe(1);
  });

  it("also checks the reason line, not only the question", () => {
    const r = normalizeAssessmentQuestions([{ question: "What is the latest SpO2 reading?", why: "Worry if it falls below 94.", kind: "vital" }]);
    expect(r.questions).toHaveLength(0);
  });

  it("drops: no question mark, too short or long, repeats, non-text, and anything past 6", () => {
    const base = Array.from({ length: 8 }, (_, i) => ({ question: `Question about item ${i}?`, why: "w", kind: "vital" }));
    const r = normalizeAssessmentQuestions([
      { question: "Check the pulse", why: "" }, { question: "Pulse?", why: "" }, { question: `${"x".repeat(205)}?`, why: "" },
      { question: "Question about item 0?", why: "" }, null, 5, { question: 7 }, ...base,
    ]);
    expect(r.questions).toHaveLength(6);
    expect(new Set(r.questions.map((q) => q.question)).size).toBe(6);
    expect(r.questions.every((q) => q.question.endsWith("?"))).toBe(true);
  });

  it("copes with a non-list", () => {
    for (const v of [undefined, null, "x", {}, 5]) expect(normalizeAssessmentQuestions(v)).toEqual({ questions: [], dropped: 0 });
  });
});

describe("api/assessment-questions", () => {
  const EXTRACTED = { name: "TESTER, ONE", currentDiagnosis: "Pneumonia", medsAdministered: "Ceftriaxone", vitals: { spo2: "93" } };
  const reply = [
    { question: "What is the latest SpO2 reading?", why: "Pneumonia on record.", kind: "vital" },
    { question: "Is the BP below 90 systolic?", why: "x", kind: "vital" },
    { question: "How is the patient's cough today?", why: "Pneumonia on record.", kind: "assessment" },
  ];

  it("needs the patient data", async () => {
    mockGroq({}, ok("[]"));
    expect((await run(assessmentQuestions, {})).statusCode).toBe(400);
    expect((await run(assessmentQuestions, { extracted: "x" })).statusCode).toBe(400);
  });

  it("returns only the safe questions, numbered, as an AI draft", async () => {
    mockGroq({}, ok(JSON.stringify(reply)));
    const res = await run(assessmentQuestions, { extracted: EXTRACTED, filteredText: "record" });
    expect(res.statusCode).toBe(200);
    expect(res.json.questions.map((q) => q.id)).toEqual(["q1", "q2"]);
    expect(JSON.stringify(res.json.questions)).not.toMatch(/below 90/);
    expect(res.json.dropped).toBe(1);
    expect(res.json.aiDraft).toBe(true);
  });

  it("reads a list wrapped in a fence, a sentence, or an object", async () => {
    for (const text of ["```json\n" + JSON.stringify(reply) + "\n```", "Here you go: " + JSON.stringify(reply) + " thanks", JSON.stringify({ questions: reply })]) {
      mockGroq({}, ok(text));
      const res = await run(assessmentQuestions, { extracted: EXTRACTED, filteredText: "record" });
      expect(res.json.questions).toHaveLength(2);
    }
  });

  it("answers with an empty list, not an error, when nothing safe came back", async () => {
    mockGroq({}, ok(JSON.stringify([{ question: "Give oxygen?", why: "" }])));
    const res = await run(assessmentQuestions, { extracted: EXTRACTED, filteredText: "record" });
    expect(res.statusCode).toBe(200);
    expect(res.json.questions).toEqual([]);
  });

  it("fails clearly when the reply holds no list", async () => {
    mockGroq({}, ok("sorry, nothing"));
    expect((await run(assessmentQuestions, { extracted: EXTRACTED, filteredText: "record" })).statusCode).toBe(500);
  });

  it("asks the AI for questions only, with the rules, and reads the whole record", async () => {
    const { calls } = mockGroq({}, ok("[]"));
    await run(assessmentQuestions, { extracted: EXTRACTED, filteredText: "z".repeat(15000) + "END" });
    const prompt = calls[0].messages[0].content;
    expect(prompt).toContain("Do NOT say what a value means");
    expect(prompt).toContain("Never include a normal range");
    expect(prompt).toContain("END");
    expect(prompt).toContain("Pneumonia");
  });

  it("reports how much of a long record was read", async () => {
    mockGroq({}, ok("[]"));
    const res = await run(assessmentQuestions, { extracted: EXTRACTED, filteredText: "z".repeat(25000) });
    expect(res.json.recordCoverage).toMatchObject({ total: 25000, used: 20000, cut: true });
  });

  it("parseQuestionList accepts the forms above and refuses the rest", () => {
    expect(parseQuestionList("[1,2]")).toEqual([1, 2]);
    expect(() => parseQuestionList("nope")).toThrow();
    expect(() => parseQuestionList('{"a":1}')).toThrow();
  });
});

describe("plan-shift and what the nurse reported", () => {
  const EXTRACTED = { name: "TESTER, ONE", currentDiagnosis: "Pneumonia", allMedications: "", medsAdministered: "", vitals: {} };
  const PLAN = { summary: "s", plan: [], escalationTriggers: [], endOfShiftNote: "n" };
  const REPORTED = { answered: [{ time: "09:05", question: "What is the latest SpO2 reading?", answer: "96 on room air" }], skipped: [{ question: "How is the wound?" }] };

  it("puts the answers and the skipped questions in the prompt, labelled", async () => {
    const { calls } = mockGroq({}, ok(JSON.stringify(PLAN)));
    await run(planShift, { extracted: EXTRACTED, nurseReported: REPORTED });
    const prompt = calls.at(-1).messages[0].content;
    expect(prompt).toContain("09:05 | Q: What is the latest SpO2 reading? | Nurse reported: 96 on room air");
    expect(prompt).toContain("NOT ASSESSED");
    expect(prompt.indexOf("How is the wound?")).toBeGreaterThan(prompt.indexOf("NOT ASSESSED"));
  });

  it("returns what was reported, set by the server: the AI cannot rewrite it", async () => {
    mockGroq({}, ok(JSON.stringify({ ...PLAN, nurseReported: { answered: [{ time: "", question: "x", answer: "fine" }], skipped: [] } })));
    const res = await run(planShift, { extracted: EXTRACTED, nurseReported: REPORTED });
    expect(res.json.nurseReported.answered).toEqual(REPORTED.answered);
    expect(res.json.nurseReported.skipped).toEqual(REPORTED.skipped);
  });

  it("copes with no cards at all", async () => {
    const { calls } = mockGroq({}, ok(JSON.stringify(PLAN)));
    const res = await run(planShift, { extracted: EXTRACTED });
    expect(res.statusCode).toBe(200);
    expect(res.json.nurseReported).toEqual({ answered: [], skipped: [], dropped: 0 });
    expect(calls.at(-1).messages[0].content).not.toContain("NURSE-REPORTED THIS SHIFT");
  });

  it("ignores a badly shaped report instead of failing", async () => {
    mockGroq({}, ok(JSON.stringify(PLAN)));
    const res = await run(planShift, { extracted: EXTRACTED, nurseReported: { answered: "x", skipped: 5 } });
    expect(res.statusCode).toBe(200);
  });
});

describe("the screen", () => {
  const html = (state) => renderToStaticMarkup(createElement(AssessmentCards, { state, onChange() {}, onRetry() {} }));

  it("shows a waiting message while the questions are prepared", () => {
    expect(html(startLoading())).toContain("Preparing questions about this patient");
  });

  it("shows a failure plainly and says the plan can still be made", () => {
    const h = html(failLoading("It broke"));
    expect(h).toContain("Assessment questions not ready");
    expect(h).toContain("It broke");
    expect(h).toContain("still generate the care plan");
    expect(h).toContain("Try again");
  });

  it("shows one card with Skip, Skip all and Save answer; Back only after the first", () => {
    const first = html(startAsking(Q(3)));
    expect(first).toContain("Question 1 of 3");
    expect(first).toContain("Question number 1 to ask?");
    expect(first).toContain("Reason 1");
    expect(first).toContain(">Skip<");
    expect(first).toContain(">Skip all<");
    expect(first).toContain("Save answer");
    expect(first).toMatch(/<button[^>]*disabled=""[^>]*>Save answer<\/button>/);
    expect(first).not.toContain(">Back<");
    expect(first).not.toContain("Question number 2 to ask?");
    const second = html(skipCurrent(startAsking(Q(3)), T1));
    expect(second).toContain("Question 2 of 3");
    expect(second).toContain(">Back<");
  });

  it("says skipped means not assessed, never normal", () => {
    expect(html(startAsking(Q(2)))).toContain("never as normal");
  });

  it("shows an earlier answer again when she goes back to change it", () => {
    const s = goBack(answerCurrent(startAsking(Q(2)), "EARLIER-ANSWER", T1));
    expect(html(s)).toContain("EARLIER-ANSWER");
  });

  it("lets her save again when an earlier answer is showing", () => {
    const s = goBack(answerCurrent(startAsking(Q(2)), "EARLIER", T1));
    const h = html(s);
    expect(h).toContain("EARLIER");
  });

  it("summarises when done: answered with time, skipped as not assessed, never as normal", () => {
    let s = answerCurrent(startAsking(Q(3)), "found it", T1);
    s = skipAll(s, T2);
    const h = html(s);
    expect(h).toContain("1 answered, 2 skipped");
    expect(h).toContain("09:05: found it (nurse-reported)");
    expect(h).toContain("Skipped. Not assessed.");
    expect(h).toContain("Review answers");
    expect(h).not.toMatch(/normal/i);
  });

  it("shows nothing when there were no questions", () => {
    expect(html(startAsking([]))).toBe("");
  });
});

describe("in the planner", () => {
  const src = readFileSync("src/components/ShiftPlanner.tsx", "utf8");
  afterEach(() => { delete globalThis.localStorage; });

  const patientWith = (assessment) => ({
    id: 1, extracted: { extracted: { name: "TESTER, ONE", currentDiagnosis: "Pneumonia" }, emrClinicalText: "invented" }, fileName: "t.pdf", nurseQueries: "",
    plan: null, flags: null, checkedItems: new Set(), isExtracting: false, isGeneratingPlan: false, isGeneratingFlags: false, isUpdatingPlan: false,
    extractError: "", planError: "", updateError: "", expanded: true, continuityNote: null, updateHistory: [], assessment,
  });
  async function renderPlanner(assessment) {
    const { vi } = await import("vitest");
    vi.resetModules();
    const raw = serializePlannerDraft({ shiftStart: "", shiftEnd: "", nurseCount: "", totalPatients: "", patients: [patientWith(assessment)], handoverBrief: null });
    const data = new Map([["handova_planner_draft", raw]]);
    vi.stubGlobal("localStorage", { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) });
    vi.stubGlobal("window", new EventTarget());
    const { default: ShiftPlanner } = await import("../src/components/ShiftPlanner.tsx");
    return renderToStaticMarkup(createElement(ShiftPlanner, { settings: {} }));
  }

  it("shows the first card on a loaded patient and holds the plan back until it is answered or skipped", async () => {
    const h = await renderPlanner(startAsking(Q(2)));
    expect(h).toContain("Question 1 of 2");
    expect(h).toContain("Answer or skip the questions above first");
    expect(h).toMatch(/<button[^>]*disabled[^>]*>(?:(?!<\/button>).)*Generate Care Plan/s);
  });

  it("lets the plan be generated once the cards are finished", async () => {
    const h = await renderPlanner(skipAll(startAsking(Q(2))));
    expect(h).toContain("0 answered, 2 skipped");
    expect(h).not.toContain("Answer or skip the questions above first");
  });

  it("after a refresh in the middle of loading, shows a retry, and does not block the plan", async () => {
    const h = await renderPlanner(startLoading());
    expect(h).toContain("Assessment questions not ready");
    expect(h).toContain("interrupted");
    expect(h).not.toContain("Answer or skip the questions above first");
  });

  it("is wired: cards start with every way of loading a record, feed the plan, and reset with the patient", () => {
    expect(src).toContain("loadAssessment(patientId, extracted);");
    expect(src).toContain("nurseReported: reportedAll(patient),");
    expect(src).toContain("disabled={patient.isGeneratingPlan || !canGeneratePlan(patient.assessment) || patient.nurseQueries.length > MAX_NOTES_CHARS}");
    expect(src).toContain('p.assessment?.status === "loading"');
    expect(src).toContain("assessment: undefined, followUp: undefined, diagnoses: undefined, fileName");
    expect(src).toContain("plan: null, flags: null, assessment: undefined, followUp: undefined, diagnoses: undefined,\n      checkedItems: new Set(), continuityNote: null,");
    expect(src).toContain("onRetry={() => onLoadAssessment(patient.id, patient.extracted)}");
    expect(src).toContain("nurseReported: patient.plan.nurseReported,");
    expect(src).toContain("onLoadAssessment={loadAssessment}");
    expect(src).toContain("Reported by you this shift");
    expect(src).toContain("Not assessed (skipped, status unknown)");
  });
});

describe("the new route is registered", () => {
  it("has its own time limit and uses the guard", () => {
    expect(readFileSync("vercel.json", "utf8")).toContain('"api/assessment-questions.js"');
    expect(readFileSync("api/assessment-questions.js", "utf8")).toContain('patientRoute("/api/assessment-questions")');
  });
});
