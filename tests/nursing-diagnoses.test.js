import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { MAX_DIAGNOSES, normalizeDiagnoses } from "../api/_diagnoses.js";
import { checkDoses, dosesIn } from "../api/_doseCheck.js";
import nursingDiagnoses, { parseDiagnosisList } from "../api/nursing-diagnoses.js";
import planShift from "../api/plan-shift.js";
import shiftUpdate from "../api/shift-update.js";
import NursingDiagnoses from "../src/components/NursingDiagnoses.tsx";
import {
  diagnosesDone, diagnosesFailed, settleDiagnosesAfterRestore, startDiagnosesLoading,
} from "../src/utils/diagnoses.ts";
import { serializePlannerDraft } from "../src/utils/plannerDraft.ts";
import { makeReq, makeRes, mockGroq, ok } from "./helpers.js";

// Everything below is invented. No real patient data.
const RECORD = "Patient reports severe epigastric pain since morning. Three episodes of vomiting overnight. Omeprazole 40 mg IV daily ordered by the doctor.";
const NURSE = "BP 120/90 pulse 86 beats per minute pain 6/10 vomited twice";

const dx = (over = {}) => ({
  diagnosis: "Acute pain",
  relatedTo: "gastric irritation",
  evidence: [{ finding: "Epigastric pain reported", source: "record", quote: "severe epigastric pain since morning" }],
  goal: "The patient says the pain is easing",
  interventions: [{ action: "Help the patient into a comfortable position", rationale: "Reduces strain on the abdomen" }],
  evaluation: "The patient reports less pain on re-assessment",
  ...over,
});
const run = async (handler, body) => { const res = makeRes(); await handler(makeReq(body), res); return res; };

describe("diagnosis evidence must be real", () => {
  it("keeps a diagnosis whose evidence quotes the record, numbering it", () => {
    const { items, dropped } = normalizeDiagnoses([dx()], RECORD, NURSE);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: "d1", diagnosis: "Acute pain", relatedTo: "gastric irritation" });
    expect(items[0].evidence[0]).toEqual({ finding: "Epigastric pain reported", source: "record", quote: "severe epigastric pain since morning" });
    expect(dropped).toEqual({ diagnoses: 0, evidence: 0, interventions: 0 });
  });

  it("ignores case, spacing and punctuation when matching a quote", () => {
    const e = { finding: "Vomiting", source: "record", quote: "THREE episodes of   vomiting overnight!" };
    expect(normalizeDiagnoses([dx({ evidence: [e] })], RECORD, NURSE).items).toHaveLength(1);
  });

  it("drops a quote that is not in the record, and the diagnosis when nothing real is left", () => {
    const r = normalizeDiagnoses([dx({ evidence: [{ finding: "Fever", source: "record", quote: "patient has a high fever and chills" }] })], RECORD, NURSE);
    expect(r.items).toEqual([]);
    expect(r.dropped).toMatchObject({ diagnoses: 1, evidence: 1 });
  });

  it("keeps the real evidence and drops only the invented point", () => {
    const r = normalizeDiagnoses([dx({ evidence: [
      { finding: "Epigastric pain", source: "record", quote: "severe epigastric pain since morning" },
      { finding: "Fever", source: "record", quote: "patient has a high fever and chills" },
    ] })], RECORD, NURSE);
    expect(r.items[0].evidence).toHaveLength(1);
    expect(r.dropped.evidence).toBe(1);
  });

  it("checks a record quote against the record only, and a nurse quote against the nurse only", () => {
    const nurseSaidItInRecord = { finding: "Pain", source: "record", quote: "pain 6/10 vomited twice" };
    const recordSaidItAsNurse = { finding: "Pain", source: "nurse", quote: "severe epigastric pain since morning" };
    expect(normalizeDiagnoses([dx({ evidence: [nurseSaidItInRecord] })], RECORD, NURSE).items).toEqual([]);
    expect(normalizeDiagnoses([dx({ evidence: [recordSaidItAsNurse] })], RECORD, NURSE).items).toEqual([]);
  });

  it("accepts a short quote from the nurse (6/10) but not from the record", () => {
    const nurse = { finding: "Pain score reported", source: "nurse", quote: "6/10" };
    expect(normalizeDiagnoses([dx({ evidence: [nurse] })], RECORD, NURSE).items).toHaveLength(1);
    const shortRecord = { finding: "Pain", source: "record", quote: "pain" };
    expect(normalizeDiagnoses([dx({ evidence: [shortRecord] })], RECORD, NURSE).items).toEqual([]);
  });

  it("drops a made-up number riding on a real quote", () => {
    const e = { finding: "Pain 9/10 reported", source: "nurse", quote: "pain 6/10" };
    expect(normalizeDiagnoses([dx({ evidence: [e] })], RECORD, NURSE).items).toEqual([]);
  });

  it("never lets a skipped question count: only what the nurse typed is checked", () => {
    const e = { finding: "Pulse was normal", source: "nurse", quote: "pulse was normal" };
    expect(normalizeDiagnoses([dx({ evidence: [e] })], RECORD, NURSE).items).toEqual([]);
  });

  it("needs a point with a source, a finding and a quote", () => {
    for (const e of [{ finding: "x", source: "record" }, { source: "record", quote: "severe epigastric pain since morning" }, { finding: "x", quote: "severe epigastric pain since morning" }, null, "x"]) {
      expect(normalizeDiagnoses([dx({ evidence: [e] })], RECORD, NURSE).items).toEqual([]);
    }
  });

  it("keeps at most four evidence points", () => {
    const e = Array.from({ length: 6 }, (_, i) => ({ finding: `Finding ${String.fromCharCode(97 + i)}`, source: "record", quote: "three episodes of vomiting overnight" }));
    expect(normalizeDiagnoses([dx({ evidence: e })], RECORD, NURSE).items[0].evidence).toHaveLength(4);
  });
});

describe("diagnosis shape and safety", () => {
  it("needs a plain label: no numbers, not empty, no repeats, at most five", () => {
    expect(normalizeDiagnoses([dx({ diagnosis: "Pain 6/10" })], RECORD, NURSE).items).toEqual([]);
    expect(normalizeDiagnoses([dx({ diagnosis: "" })], RECORD, NURSE).items).toEqual([]);
    expect(normalizeDiagnoses([dx(), dx({ diagnosis: "ACUTE PAIN" })], RECORD, NURSE).items).toHaveLength(1);
    const many = "ABCDEFGH".split("").map((c) => dx({ diagnosis: `Risk for problem ${c}` }));
    const r = normalizeDiagnoses(many, RECORD, NURSE);
    expect(r.items).toHaveLength(MAX_DIAGNOSES);
    expect(r.dropped.diagnoses).toBe(3);
  });

  it("drops a goal, cause or evaluation that carries a limit, a range or a dose", () => {
    expect(normalizeDiagnoses([dx({ goal: "Pain stays below 4" })], RECORD, NURSE).items).toEqual([]);
    expect(normalizeDiagnoses([dx({ goal: "Pulse stays within normal range" })], RECORD, NURSE).items).toEqual([]);
    expect(normalizeDiagnoses([dx({ relatedTo: "500 ml fluid loss" })], RECORD, NURSE).items).toEqual([]);
    expect(normalizeDiagnoses([dx({ evaluation: "SpO2 above 94 %" })], RECORD, NURSE).items).toEqual([]);
    expect(normalizeDiagnoses([dx({ goal: "" })], RECORD, NURSE).items).toEqual([]);
  });

  it("drops nursing actions that carry a dose, a limit, or order a medicine", () => {
    const bad = [
      { action: "Give paracetamol 1 g", rationale: "" },
      { action: "Administer omeprazole", rationale: "" },
      { action: "Titrate the infusion", rationale: "" },
      { action: "Check the pulse and report if above 120", rationale: "" },
      { action: "Reposition the patient", rationale: "Keep the dose schedule" },
      { action: "Reposition the patient", rationale: "So the pulse stays under 100" },
      { action: "Offer comfort measures", rationale: "Helps after 500 ml of fluid loss" },
    ];
    for (const i of bad) {
      const r = normalizeDiagnoses([dx({ interventions: [i] })], RECORD, NURSE);
      expect(r.items).toEqual([]);
      expect(r.dropped.interventions).toBe(1);
    }
  });

  it("keeps the safe actions and drops only the unsafe one", () => {
    const r = normalizeDiagnoses([dx({ interventions: [
      { action: "Help the patient into a comfortable position", rationale: "Comfort" },
      { action: "Administer omeprazole now", rationale: "" },
      { action: "Offer small sips of water if allowed", rationale: "Dry mouth" },
    ] })], RECORD, NURSE);
    expect(r.items[0].interventions.map((i) => i.action)).toEqual(["Help the patient into a comfortable position", "Offer small sips of water if allowed"]);
    expect(r.dropped.interventions).toBe(1);
  });

  it("keeps at most five actions", () => {
    const i = Array.from({ length: 8 }, (_, n) => ({ action: `Observe the patient closely, check ${String.fromCharCode(97 + n)}`, rationale: "" }));
    expect(normalizeDiagnoses([dx({ interventions: i })], RECORD, NURSE).items[0].interventions).toHaveLength(5);
  });

  it("copes with nonsense", () => {
    for (const v of [undefined, null, "x", 5, {}, [null, 7, "x", {}]]) expect(normalizeDiagnoses(v, RECORD, NURSE).items).toEqual([]);
    expect(normalizeDiagnoses([dx()], "", "").items).toEqual([]);
  });
});

describe("doses must be in the record", () => {
  it("finds the doses in a piece of text", () => {
    expect(dosesIn("Give Buscopan 10 mg and paracetamol 1g, 0.5 ml, 500mcg")).toEqual(["10 mg", "1g", "0.5 ml", "500mcg"]);
    expect(dosesIn("Check the pulse")).toEqual([]);
    expect(dosesIn(undefined)).toEqual([]);
  });

  it("flags a dose that is not in the record, and leaves a real one alone", () => {
    const items = [{ intervention: "Administer IV Omeprazole 40 mg" }, { intervention: "Administer IV Buscopan 10 mg STAT" }];
    const n = checkDoses(items, "Omeprazole 40mg IV daily");
    expect(n).toBe(1);
    expect(items[0].doseCheck).toBeUndefined();
    expect(items[1].doseCheck).toEqual({ notInRecord: ["10 mg"] });
  });

  it("matches spacing and case: 40 mg, 40mg and 40 MG are the same dose", () => {
    for (const rec of ["omeprazole 40 mg", "Omeprazole 40mg", "OMEPRAZOLE 40 MG IV"]) {
      expect(checkDoses([{ intervention: "Give 40 mg" }], rec)).toBe(0);
    }
  });

  it("does not let a dose match inside a bigger number or another unit", () => {
    expect(checkDoses([{ intervention: "Give 1 g" }], "paracetamol 11 g")).toBe(1);
    expect(checkDoses([{ intervention: "Give 1 g" }], "paracetamol 1.5 g")).toBe(1);
    expect(checkDoses([{ intervention: "Give 1 g" }], "paracetamol 1 gm")).toBe(1);
    expect(checkDoses([{ intervention: "Give 5 mg" }], "dose 15 mg")).toBe(1);
    expect(checkDoses([{ intervention: "Give 10 mg" }], "10 mg")).toBe(0);
  });

  it("overwrites any doseCheck the AI wrote, and copes with odd input", () => {
    const items = [{ intervention: "Check pulse", doseCheck: { notInRecord: ["fake"] } }, null, "x", { intervention: 5 }];
    expect(checkDoses(items, "")).toBe(0);
    expect(items[0].doseCheck).toBeUndefined();
    expect(checkDoses(undefined, "x")).toBe(0);
  });
});

describe("plan-shift: doses and wording", () => {
  const EXTRACTED = { name: "TESTER, ONE", currentDiagnosis: "PUD", allMedications: "", medsAdministered: "", vitals: {} };
  const PLAN = (items, over = {}) => ({ summary: "s", plan: items, escalationTriggers: [], endOfShiftNote: "n", ...over });
  const item = (intervention, over = {}) => ({ time: "16:00", priority: "HIGH", category: "MEDICATION", intervention, rationale: "r", ...over });

  it("flags a dose the AI chose, and not one the doctor ordered", async () => {
    mockGroq({}, ok(JSON.stringify(PLAN([item("Administer IV Omeprazole 40 mg"), item("Administer IV Buscopan 10 mg")]))));
    const res = await run(planShift, { extracted: EXTRACTED, filteredText: "Omeprazole 40 mg IV ordered." });
    expect(res.json.plan[0].doseCheck).toBeUndefined();
    expect(res.json.plan[1].doseCheck).toEqual({ notInRecord: ["10 mg"] });
  });

  it("counts a dose the nurse typed in her notes or answers", async () => {
    mockGroq({}, ok(JSON.stringify(PLAN([item("Give paracetamol 1 g"), item("Give tramadol 50 mg")]))));
    const res = await run(planShift, {
      extracted: EXTRACTED, filteredText: "record", nurseQueries: "Doctor said paracetamol 1 g by mouth",
      nurseReported: { answered: [{ time: "10:00", question: "Q?", answer: "tramadol 50 mg given at 09:00" }], skipped: [] },
    });
    expect(res.json.plan[0].doseCheck).toBeUndefined();
    expect(res.json.plan[1].doseCheck).toBeUndefined();
  });

  it("does not let the AI write its own doseCheck", async () => {
    mockGroq({}, ok(JSON.stringify(PLAN([item("Administer IV Omeprazole 40 mg", { doseCheck: { notInRecord: [] } })]))));
    const res = await run(planShift, { extracted: EXTRACTED, filteredText: "no doses here" });
    expect(res.json.plan[0].doseCheck).toEqual({ notInRecord: ["40 mg"] });
  });

  it("tells the AI not to write urgency words, choose doses, or add clinical details", async () => {
    const { calls } = mockGroq({}, ok(JSON.stringify(PLAN([]))));
    await run(planShift, { extracted: EXTRACTED, filteredText: "record" });
    const prompt = calls.at(-1).messages[0].content;
    expect(prompt).toContain('no "STAT", "urgent", "urgently", "immediately" or "ASAP"');
    expect(prompt).toContain("Never choose a medicine or a dose yourself");
    expect(prompt).toContain('Do NOT add clinical details the record does not give');
  });

  it("flags doses in a mid-shift revised plan too, and gives the same wording rules", async () => {
    const { calls } = mockGroq({}, ok(JSON.stringify({ delta: { trajectory: "STATIC" }, escalate: false, revisedPlan: [item("Give Buscopan 10 mg"), item("Give omeprazole 40 mg")] })));
    const res = await run(shiftUpdate, { extracted: EXTRACTED, filteredText: "Omeprazole 40 mg ordered", newUpdate: { time: "10:00", text: "pain easing" } });
    expect(res.json.revisedPlan[0].doseCheck).toEqual({ notInRecord: ["10 mg"] });
    expect(res.json.revisedPlan[1].doseCheck).toBeUndefined();
    expect(calls.at(-1).messages[0].content).toContain('Do NOT write urgency words of your own');
  });
});

describe("api/nursing-diagnoses", () => {
  const EXTRACTED = { name: "TESTER, ONE", currentDiagnosis: "Peptic ulcer disease", medsAdministered: "Omeprazole", vitals: {} };
  const good = dx();
  const bad = dx({ diagnosis: "Hyperthermia", evidence: [{ finding: "Fever", source: "record", quote: "patient has a high fever and chills" }] });
  const body = (over = {}) => ({ extracted: EXTRACTED, filteredText: RECORD, ...over });

  it("needs the patient data", async () => {
    mockGroq({}, ok("[]"));
    expect((await run(nursingDiagnoses, {})).statusCode).toBe(400);
    expect((await run(nursingDiagnoses, { extracted: "x" })).statusCode).toBe(400);
  });

  it("returns only the diagnoses whose evidence is real, with the dropped count, as an AI draft", async () => {
    mockGroq({}, ok(JSON.stringify([good, bad])));
    const res = await run(nursingDiagnoses, body());
    expect(res.statusCode).toBe(200);
    expect(res.json.diagnoses.map((d) => d.diagnosis)).toEqual(["Acute pain"]);
    expect(res.json.dropped.diagnoses).toBe(1);
    expect(res.json.aiDraft).toBe(true);
  });

  it("accepts the nurse's own answers and notes as evidence, but never a skipped question", async () => {
    const fromCard = dx({ diagnosis: "Acute pain", evidence: [{ finding: "Pain score reported", source: "nurse", quote: "6/10" }] });
    const fromNotes = dx({ diagnosis: "Risk for deficient fluid volume", evidence: [{ finding: "Vomiting reported", source: "nurse", quote: "3 episodes of vomiting" }] });
    const fromSkipped = dx({ diagnosis: "Risk for shock", evidence: [{ finding: "Low BP", source: "nurse", quote: "bp was low" }] });
    mockGroq({}, ok(JSON.stringify([fromCard, fromNotes, fromSkipped])));
    const res = await run(nursingDiagnoses, body({
      nurseQueries: "Patient has had 3 episodes of vomiting",
      nurseReported: { answered: [{ time: "15:54", question: "Pain?", answer: "6/10" }], skipped: [{ question: "What is the blood pressure and bp was low?" }] },
    }));
    expect(res.json.diagnoses.map((d) => d.diagnosis)).toEqual(["Acute pain", "Risk for deficient fluid volume"]);
  });

  it("reads a list in a fence, a sentence, or an object", async () => {
    for (const t of ["```json\n" + JSON.stringify([good]) + "\n```", "Here: " + JSON.stringify([good]) + " done", JSON.stringify({ diagnoses: [good] })]) {
      mockGroq({}, ok(t));
      expect((await run(nursingDiagnoses, body())).json.diagnoses).toHaveLength(1);
    }
  });

  it("answers with an empty list, not an error, when nothing is backed", async () => {
    mockGroq({}, ok(JSON.stringify([bad])));
    const res = await run(nursingDiagnoses, body());
    expect(res.statusCode).toBe(200);
    expect(res.json.diagnoses).toEqual([]);
  });

  it("fails clearly when the reply holds no list", async () => {
    mockGroq({}, ok("sorry"));
    expect((await run(nursingDiagnoses, body())).statusCode).toBe(500);
  });

  it("refuses notes over 2,000 characters instead of cutting them, with no AI call", async () => {
    const { fetchMock } = mockGroq({}, ok("[]"));
    const res = await run(nursingDiagnoses, body({ nurseQueries: "n".repeat(2001) }));
    expect(res.statusCode).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("gives the AI the rules, the nurse's report with skipped as unknown, and the whole record", async () => {
    const { calls } = mockGroq({}, ok("[]"));
    await run(nursingDiagnoses, body({
      filteredText: "z".repeat(15000) + "END-MARKER",
      nurseReported: { answered: [{ time: "15:54", question: "Pain?", answer: "6/10" }], skipped: [{ question: "Pulse?" }] },
    }));
    const prompt = calls[0].messages[0].content;
    expect(prompt).toContain("Never use a skipped question as evidence");
    expect(prompt).toContain("NOT ASSESSED");
    expect(prompt).toContain("Pain? | Nurse reported: 6/10");
    expect(prompt).toContain("Do NOT write normal ranges, targets, thresholds, doses");
    expect(prompt).toContain("Do NOT order, give, start, stop or change medicines");
    expect(prompt).toContain("NOT a medical disease name");
    expect(prompt).toContain("END-MARKER");
  });

  it("reports how much of a long record was read", async () => {
    mockGroq({}, ok("[]"));
    const res = await run(nursingDiagnoses, body({ filteredText: "z".repeat(25000) }));
    expect(res.json.recordCoverage).toMatchObject({ total: 25000, used: 20000, cut: true });
  });

  it("parseDiagnosisList accepts the forms above and refuses the rest", () => {
    expect(parseDiagnosisList("[1]")).toEqual([1]);
    expect(() => parseDiagnosisList("nope")).toThrow();
  });

  it("is registered with its own time limit and the guard", () => {
    expect(readFileSync("vercel.json", "utf8")).toContain('"api/nursing-diagnoses.js"');
    expect(readFileSync("api/nursing-diagnoses.js", "utf8")).toContain('patientRoute("/api/nursing-diagnoses")');
  });
});

describe("diagnoses state", () => {
  it("after a refresh, a request that was running becomes an error she can retry", () => {
    expect(settleDiagnosesAfterRestore(startDiagnosesLoading())).toMatchObject({ status: "error" });
  });

  it("keeps finished diagnoses and an error, and drops rubbish", () => {
    const done = diagnosesDone([{ id: "d1" }], 2);
    expect(settleDiagnosesAfterRestore(done)).toMatchObject({ status: "done", dropped: 2 });
    expect(settleDiagnosesAfterRestore(diagnosesFailed("x"))).toMatchObject({ status: "error", error: "x" });
    expect(settleDiagnosesAfterRestore({ status: "done", items: "x", dropped: "y" })).toMatchObject({ items: [], dropped: 0 });
    for (const v of [null, undefined, "x", 5, { status: "weird" }]) expect(settleDiagnosesAfterRestore(v)).toBeUndefined();
  });
});

describe("the diagnoses on screen", () => {
  const item = { id: "d1", diagnosis: "Acute pain", relatedTo: "gastric irritation",
    evidence: [{ finding: "Pain reported", source: "record", quote: "severe epigastric pain" }, { finding: "Pain score", source: "nurse", quote: "6/10" }],
    goal: "The patient says the pain is easing", interventions: [{ action: "Help into a comfortable position", rationale: "Reduces strain" }], evaluation: "Less pain on re-assessment" };
  const html = (state, onRetry = () => {}) => renderToStaticMarkup(createElement(NursingDiagnoses, { state, onRetry }));

  it("shows a waiting message while drafting", () => {
    expect(html(startDiagnosesLoading())).toContain("Drafting nursing diagnoses");
  });

  it("shows a failure, says the plan is not affected, and retries when asked", () => {
    const h = html(diagnosesFailed("It broke"));
    expect(h).toContain("Nursing diagnoses not ready");
    expect(h).toContain("It broke");
    expect(h).toContain("The care plan is not affected");
    const onRetry = vi.fn();
    const tree = NursingDiagnoses({ state: diagnosesFailed("x"), onRetry });
    const find = (n) => (!n || typeof n !== "object" ? null : Array.isArray(n) ? n.map(find).find(Boolean) : n.type === "button" ? n : find(n.props?.children));
    find(tree).props.onClick();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("labels the whole thing as an AI draft in NANDA-style wording, not a finding", () => {
    const h = html(diagnosesDone([item], 0));
    expect(h).toContain("NANDA-style wording, AI draft for you to check");
    expect(h).toContain("not a finding in the record");
  });

  it("shows the diagnosis with its cause, its evidence and where each came from, the goal, the actions and the check", () => {
    const h = html(diagnosesDone([item], 0));
    expect(h).toContain("1. Acute pain");
    expect(h).toContain("related to gastric irritation");
    expect(h).toContain("As evidenced by");
    expect(h).toContain("from the record");
    expect(h).toContain("you reported");
    expect(h).toContain("severe epigastric pain");
    expect(h).toContain("6/10");
    expect(h).toContain("The patient says the pain is easing");
    expect(h).toContain("Help into a comfortable position");
    expect(h).toContain("Less pain on re-assessment");
  });

  it("says how many drafts were left out because nothing backed them", () => {
    expect(html(diagnosesDone([item], 1))).toContain("1 drafted diagnosis was left out");
    expect(html(diagnosesDone([item], 3))).toContain("3 drafted diagnoses were left out");
    expect(html(diagnosesDone([item], 0))).not.toContain("left out");
  });

  it("says plainly when no diagnosis could be backed, and invents none", () => {
    const h = html(diagnosesDone([], 2));
    expect(h).toContain("No nursing diagnosis could be backed");
    expect(h).not.toContain("1. ");
  });
});

describe("in the planner", () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const src = readFileSync("src/components/ShiftPlanner.tsx", "utf8");

  const patient = (over = {}) => ({
    id: 1, extracted: { extracted: { name: "TESTER, ONE", currentDiagnosis: "PUD" }, emrClinicalText: "invented" }, fileName: "t.pdf", nurseQueries: "",
    plan: { summary: "s", escalationTriggers: [], endOfShiftNote: "n",
      nursePriorities: [{ rank: 1, priority: "Pain control", rationale: "r" }],
      plan: [{ time: "16:00", priority: "HIGH", category: "MEDICATION", intervention: "Administer IV Buscopan 10 mg", rationale: "r", doseCheck: { notInRecord: ["10 mg"] } }] },
    flags: null, checkedItems: new Set(), isExtracting: false, isGeneratingPlan: false, isGeneratingFlags: false, isUpdatingPlan: false,
    extractError: "", planError: "", updateError: "", expanded: true, continuityNote: null, updateHistory: [], ...over,
  });
  async function render(p, savedAt) {
    vi.resetModules();
    const raw = serializePlannerDraft({ shiftStart: "", shiftEnd: "", nurseCount: "", totalPatients: "", patients: [p], handoverBrief: null }, savedAt);
    const data = new Map([["handova_planner_draft", raw]]);
    vi.stubGlobal("localStorage", { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) });
    vi.stubGlobal("window", new EventTarget());
    const { default: ShiftPlanner } = await import("../src/components/ShiftPlanner.tsx");
    return renderToStaticMarkup(createElement(ShiftPlanner, { settings: {} }));
  }
  const item = { id: "d1", diagnosis: "Acute pain", relatedTo: "irritation", evidence: [{ finding: "Pain", source: "record", quote: "severe epigastric pain" }], goal: "g", interventions: [{ action: "Reposition the patient", rationale: "" }], evaluation: "e" };

  it("shows the diagnoses beside the nursing priorities, which stay", async () => {
    const h = await render(patient({ diagnoses: diagnosesDone([item], 0) }));
    expect(h).toContain("Nursing Priorities This Shift");
    expect(h).toContain("Pain control");
    expect(h).toContain("NANDA-style wording, AI draft for you to check");
    expect(h.indexOf("Nursing Priorities This Shift")).toBeLessThan(h.indexOf("NANDA-style wording"));
  });

  it("warns on a plan item whose dose is not in the record", async () => {
    const h = await render(patient());
    expect(h).toContain("Dose not found in the record: 10 mg");
    expect(h).toContain("Check the doctor&#x27;s order before you give it");
  });

  it("shows no dose warning on an item without one", async () => {
    const p = patient();
    p.plan.plan[0].doseCheck = undefined;
    expect(await render(p)).not.toContain("Dose not found in the record");
  });

  it("after a refresh in the middle of drafting, shows a retry and the plan still stands", async () => {
    const h = await render(patient({ diagnoses: startDiagnosesLoading() }));
    expect(h).toContain("Nursing diagnoses not ready");
    expect(h).toContain("interrupted");
    expect(h).toContain("Nursing Priorities This Shift");
  });

  it("writes the restored date so it cannot be read two ways", async () => {
    const h = await render(patient(), new Date("2026-11-20T22:01:00"));
    expect(h).toContain("20 Nov 2026");
    expect(h).not.toMatch(/saved \d{1,2}\/\d{1,2}\/\d{4}/);
  });

  it("is wired: drafted with the plan, never touches the plan, reset with the patient", () => {
    expect(src).toContain("loadDiagnoses(patientId, patient);");
    expect(src).toContain('p.diagnoses?.status === "loading"');
    expect(src).toContain("onRetry={() => onLoadDiagnoses(patient.id, patient)}");
    expect(src).toContain("onLoadDiagnoses={loadDiagnoses}");
    expect(src).toContain('toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })');
    expect(src).toContain("nurseReported: toPlanPayload(patient.assessment),");
  });
});
