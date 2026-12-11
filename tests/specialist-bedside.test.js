import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { isRiskDiagnosis, normalizeDiagnoses, splitLabel } from "../api/_diagnoses.js";
import { MAX_UPDATES, normalizeUpdates } from "../api/_nurseReported.js";
import { buildPrompt, buildSnapshot, selectLenses } from "../api/_specialist.js";
import specialist from "../api/specialist.js";
import nursingDiagnoses from "../api/nursing-diagnoses.js";
import NursingDiagnoses from "../src/components/NursingDiagnoses.tsx";
import { SpecialistResults, hasNurseInput, nurseInputSignature } from "../src/components/SpecialistSection.tsx";
import { diagnosesDone } from "../src/utils/diagnoses.ts";
import { makeReq, makeRes, mockGroq, ok } from "./helpers.js";

// Everything below is invented. No real patient data.
const RECORD = "Patient reports severe epigastric pain since morning. An improvised abdominal drain left in situ after surgery.";
const run = async (handler, body) => { const res = makeRes(); await handler(makeReq(body), res); return res; };
const dx = (over = {}) => ({
  diagnosis: "Risk for infection",
  relatedTo: "abdominal drain",
  evidence: [{ finding: "Drain in place", source: "record", quote: "improvised abdominal drain left in situ" }],
  goal: "The patient stays free of signs of infection",
  interventions: [{ action: "Inspect the drain site every shift", rationale: "Early detection" }],
  evaluation: "No redness or discharge",
  ...over,
});

describe("6-0: the diagnosis label is the label only", () => {
  it("splits a cause out of the label", () => {
    expect(splitLabel("Risk for infection related to abdominal drain and surgical incision")).toEqual({ label: "Risk for infection", cause: "abdominal drain and surgical incision" });
    expect(splitLabel("Acute pain due to gastric irritation")).toEqual({ label: "Acute pain", cause: "gastric irritation" });
    expect(splitLabel("Acute pain secondary to surgery")).toEqual({ label: "Acute pain", cause: "surgery" });
    expect(splitLabel("Acute pain r/t surgery")).toEqual({ label: "Acute pain", cause: "surgery" });
  });

  it("throws away anything written after 'as evidenced by'", () => {
    expect(splitLabel("Acute pain as evidenced by grimacing")).toEqual({ label: "Acute pain", cause: "" });
    expect(splitLabel("Acute pain related to surgery aeb grimacing")).toEqual({ label: "Acute pain", cause: "surgery" });
  });

  it("leaves a plain label alone, and copes with nothing", () => {
    expect(splitLabel("Acute pain")).toEqual({ label: "Acute pain", cause: "" });
    expect(splitLabel(undefined)).toEqual({ label: "", cause: "" });
    expect(splitLabel(null)).toEqual({ label: "", cause: "" });
    expect(normalizeDiagnoses([dx({ diagnosis: 5 })], RECORD, "").items).toEqual([]);
  });

  it("shows 'related to' once: the label is cleaned, the cause goes in its own field", () => {
    const r = normalizeDiagnoses([dx({ diagnosis: "Risk for infection related to abdominal drain and surgical incision", relatedTo: "presence of an abdominal drain" })], RECORD, "");
    expect(r.items[0].diagnosis).toBe("Risk for infection");
    expect(r.items[0].relatedTo).toBe("presence of an abdominal drain");
  });

  it("uses the cause found in the label when the AI gave none", () => {
    const r = normalizeDiagnoses([dx({ diagnosis: "Risk for infection related to abdominal drain", relatedTo: "" })], RECORD, "");
    expect(r.items[0]).toMatchObject({ diagnosis: "Risk for infection", relatedTo: "abdominal drain" });
  });

  it("strips a leading 'related to' from the cause the AI gave", () => {
    expect(normalizeDiagnoses([dx({ relatedTo: "related to the drain" })], RECORD, "").items[0].relatedTo).toBe("the drain");
  });

  it("still drops a label with a number once the cause is split off", () => {
    expect(normalizeDiagnoses([dx({ diagnosis: "Pain 6/10 related to surgery" })], RECORD, "").items).toEqual([]);
  });

  it("marks a 'Risk for' diagnosis as a risk, and any other as an actual problem", () => {
    expect(isRiskDiagnosis("Risk for infection")).toBe(true);
    expect(isRiskDiagnosis("  risk for falls")).toBe(true);
    expect(isRiskDiagnosis("Acute pain")).toBe(false);
    expect(isRiskDiagnosis("Risky behaviour")).toBe(false);
    const r = normalizeDiagnoses([dx(), dx({ diagnosis: "Acute pain", evidence: [{ finding: "Pain reported", source: "record", quote: "severe epigastric pain since morning" }] })], RECORD, "");
    expect(r.items.map((d) => d.kind)).toEqual(["risk", "actual"]);
  });

  it("tells the AI to write the label only and never to support a problem with its absence", async () => {
    const { calls } = mockGroq({}, ok("[]"));
    await run(nursingDiagnoses, { extracted: { name: "TESTER" }, filteredText: RECORD });
    const prompt = calls[0].messages[0].content;
    expect(prompt).toContain('"diagnosis" is the LABEL ONLY');
    expect(prompt).toContain('Never write "related to" or "as evidenced by" inside the label');
    expect(prompt).toContain("must show that the problem IS present");
    expect(prompt).toContain('"clean and dry" does not support "impaired skin integrity"');
    expect(prompt).toContain('For a "Risk for ..." diagnosis, the evidence points are the risk factors');
  });

  const html = (items) => renderToStaticMarkup(createElement(NursingDiagnoses, { state: diagnosesDone(items, 0), onRetry() {} }));
  const item = (kind) => ({ id: "d1", diagnosis: "X", kind, relatedTo: "", evidence: [{ finding: "f", source: "record", quote: "q" }], goal: "g", interventions: [{ action: "a", rationale: "" }], evaluation: "" });

  it("shows 'Risk factors' for a risk, and 'As evidenced by' for an actual problem", () => {
    expect(html([item("risk")])).toContain("Risk factors");
    expect(html([item("risk")])).not.toContain("As evidenced by");
    expect(html([item("actual")])).toContain("As evidenced by");
    expect(html([item(undefined)])).toContain("As evidenced by");
  });

  it("asks the nurse to check that each point really supports its diagnosis", () => {
    expect(html([item("actual")])).toContain("Check that each point really supports its diagnosis");
  });
});

describe("6a: mid-shift updates", () => {
  it("keeps good updates, blanks a bad time, and drops empty or over-long text, counting them", () => {
    const r = normalizeUpdates([{ time: "10:00", text: "SpO2 92%" }, { time: "9:5", text: "ok" }, { time: "11:00", text: "" }, { time: "12:00", text: "x".repeat(1001) }, null, "x"]);
    expect(r.items).toEqual([{ time: "10:00", text: "SpO2 92%" }, { time: "", text: "ok" }]);
    expect(r.dropped).toBe(4);
  });

  it("keeps the newest ten and counts the older ones as dropped, never hiding them", () => {
    const many = Array.from({ length: 14 }, (_, i) => ({ time: "10:00", text: `update ${i}` }));
    const r = normalizeUpdates(many);
    expect(r.items).toHaveLength(MAX_UPDATES);
    expect(r.items[0].text).toBe("update 4");
    expect(r.items.at(-1).text).toBe("update 13");
    expect(r.dropped).toBe(4);
  });

  it("copes with a non-list", () => {
    for (const v of [undefined, null, "x", 5, {}]) expect(normalizeUpdates(v)).toEqual({ items: [], dropped: 0 });
  });
});

describe("6a: the engine keeps the nurse's words apart from the record", () => {
  const extracted = { name: "Adaeze Okafor", currentDiagnosis: "Peptic ulcer disease", doctorsPlan: "IV omeprazole daily", medsAdministered: "Omeprazole", vitals: { bp: "110/70" } };
  const nurse = {
    nurseReported: {
      answered: [{ time: "15:54", question: "What is the pain score?", answer: "6/10" }, { time: "15:53", question: "Pulse?", answer: "86 per minute, Okafor says it races" }],
      skipped: [{ question: "How is the wound dressing?" }],
    },
    nurseNotes: "Vomited twice this morning",
    updates: [{ time: "17:00", text: "Pain easing" }],
  };
  const snap = (extra = nurse) => buildSnapshot({ extracted, filteredText: RECORD, ...extra });

  it("adds each nurse report as its own fact, marked nurse-reported and not as the record", () => {
    const facts = snap().facts;
    const reported = facts.filter((f) => f.verification === "nurse-reported");
    expect(reported.map((f) => f.label)).toEqual([
      "Nurse-reported at 15:54: What is the pain score?",
      "Nurse-reported at 15:53: Pulse?",
      "Nurse's notes",
      "Nurse update at 17:00",
    ]);
    expect(reported.every((f) => /not documented in the hospital record/.test(f.source))).toBe(true);
    expect(reported[0].value).toBe("6/10");
    expect(facts.filter((f) => f.verification === "unverified").length).toBeGreaterThan(0);
  });

  it("leaves the record's own facts exactly as they were, and in the same order", () => {
    const withNurse = snap().facts.filter((f) => f.verification === "unverified").map((f) => f.label);
    const without = snap({}).facts.map((f) => f.label);
    expect(withNurse).toEqual(without);
  });

  it("removes the patient's name from what the nurse typed", () => {
    const text = JSON.stringify(snap().facts);
    expect(text).not.toMatch(/Okafor|Adaeze/);
    expect(text).toContain("[name]");
  });

  it("lists skipped questions as not assessed", () => {
    expect(snap().notAssessed).toEqual(["How is the wound dressing?"]);
    expect(snap({}).notAssessed).toEqual([]);
  });

  it("lets the AI cite a nurse fact, but never lets a nurse fact prove something is already in the plan", () => {
    const s = snap();
    const nurseIds = s.facts.filter((f) => f.verification === "nurse-reported").map((f) => f.id);
    for (const id of nurseIds) {
      expect(s.ids.has(id)).toBe(true);
      expect(s.coverageIds.has(id)).toBe(false);
    }
    const planId = s.facts.find((f) => f.label === "Doctor's plan").id;
    expect(s.coverageIds.has(planId)).toBe(true);
  });

  it("skips empty nurse input without leaving blank facts", () => {
    const s = snap({ nurseReported: { answered: [{ time: "10:00", question: "Q?", answer: "   " }], skipped: [] }, nurseNotes: "  ", updates: [{ time: "", text: "" }] });
    expect(s.facts.filter((f) => f.verification === "nurse-reported")).toEqual([]);
  });

  it("tells the AI what is nurse-reported and what is unknown", () => {
    const s = snap();
    const prompt = buildPrompt(s, selectLenses(s));
    expect(prompt).toContain("NOT ASSESSED BY THE NURSE");
    expect(prompt).toContain("- How is the wound dressing?");
    expect(prompt).toContain("[Nurse-reported at 15:54: What is the pain score?]: 6/10");
    expect(prompt).toContain('Say "the nurse reported", never "the record shows"');
    expect(prompt).toContain("Never use a nurse report to claim something is already in the doctor's plan");
    expect(prompt).toContain("Never treat them as normal, stable, done or absent");
  });

  it("adds no 'not assessed' block when nothing was skipped", () => {
    const s = snap({ nurseReported: { answered: [], skipped: [] } });
    expect(buildPrompt(s, selectLenses(s))).not.toContain("NOT ASSESSED BY THE NURSE");
  });
});

describe("6a: the specialist route", () => {
  const extracted = { name: "TESTER, ONE", currentDiagnosis: "Peptic ulcer disease", doctorsPlan: "IV omeprazole daily", medsAdministered: "Omeprazole", vitals: {} };
  const reply = { perspectives: [{ specialty: "gastroenterology", headline: "h", monitoring: [{ text: "Consider re-checking pain", basis: ["F1"], coverage: "unknown" }] }] };
  const body = (over = {}) => ({ extracted, filteredText: RECORD, ...over });
  const withNurse = () => body({
    nurseReported: { answered: [{ time: "15:54", question: "What is the pain score?", answer: "6/10" }], skipped: [{ question: "How is the wound dressing?" }] },
    nurseNotes: "Vomited twice",
    updates: [{ time: "17:00", text: "Pain easing" }],
  });

  it("gives the AI the nurse's reports, labelled, and the skipped ones as unknown", async () => {
    const { calls } = mockGroq({}, ok(JSON.stringify(reply)));
    const res = await run(specialist, withNurse());
    expect(res.statusCode).toBe(200);
    const prompt = calls[0].messages[0].content;
    expect(prompt).toContain("Nurse-reported at 15:54: What is the pain score?");
    expect(prompt).toContain("Nurse's notes");
    expect(prompt).toContain("Nurse update at 17:00");
    expect(prompt).toContain("- How is the wound dressing?");
  });

  it("says what the review was based on", async () => {
    mockGroq({}, ok(JSON.stringify(reply)));
    const res = await run(specialist, withNurse());
    expect(res.json.meta.nurseInput).toEqual({ answered: 1, notAssessed: 1, updates: 1, notes: true, dropped: 0 });
  });

  it("reports nothing was added when the nurse added nothing, and still works", async () => {
    mockGroq({}, ok(JSON.stringify(reply)));
    const res = await run(specialist, body());
    expect(res.statusCode).toBe(200);
    expect(res.json.meta.nurseInput).toEqual({ answered: 0, notAssessed: 0, updates: 0, notes: false, dropped: 0 });
  });

  it("counts what it could not use, and survives a badly shaped report", async () => {
    mockGroq({}, ok(JSON.stringify(reply)));
    const res = await run(specialist, body({ nurseReported: { answered: [{ question: "Q?", answer: "" }, null], skipped: "x" }, updates: [{ text: "" }] }));
    expect(res.statusCode).toBe(200);
    expect(res.json.meta.nurseInput.dropped).toBe(3);
  });

  it("refuses notes over 2,000 characters instead of cutting them, with no AI call", async () => {
    const { fetchMock } = mockGroq({}, ok(JSON.stringify(reply)));
    const res = await run(specialist, body({ nurseNotes: "n".repeat(2001) }));
    expect(res.statusCode).toBe(400);
    expect(res.json.error).toMatch(/2000 characters/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("downgrades a claim that a nurse report shows something is already in the plan", async () => {
    // F-numbers: the nurse's pain answer is not the doctor's plan, so it cannot support "in_plan".
    const probe = buildSnapshot({ extracted, filteredText: RECORD, nurseReported: { answered: [{ time: "15:54", question: "What is the pain score?", answer: "6/10" }], skipped: [] } });
    const nurseId = probe.facts.find((f) => f.verification === "nurse-reported").id;
    const claim = { perspectives: [{ specialty: "gastroenterology", headline: "h", monitoring: [{ text: "Consider pain reassessment", basis: [nurseId], coverage: "in_plan" }] }] };
    mockGroq({}, ok(JSON.stringify(claim)));
    const res = await run(specialist, body({ nurseReported: { answered: [{ time: "15:54", question: "What is the pain score?", answer: "6/10" }], skipped: [] } }));
    const item = res.json.perspectives[0].monitoring[0];
    expect(item.coverage).not.toBe("in_plan");
  });
});

describe("6a: the screen", () => {
  const A = { time: "10:00", question: "Q?", answer: "A" };

  it("notices when something new was reported", () => {
    const base = { nurseReported: { answered: [A], skipped: [] }, nurseNotes: "", updates: [] };
    const sig = nurseInputSignature(base);
    expect(nurseInputSignature({ ...base })).toBe(sig);
    expect(nurseInputSignature({ ...base, nurseReported: { answered: [A, { ...A, answer: "B" }], skipped: [] } })).not.toBe(sig);
    expect(nurseInputSignature({ ...base, nurseReported: { answered: [A], skipped: [{ question: "S?" }] } })).not.toBe(sig);
    expect(nurseInputSignature({ ...base, nurseNotes: "new note" })).not.toBe(sig);
    expect(nurseInputSignature({ ...base, updates: [{ time: "11:00", text: "x" }] })).not.toBe(sig);
    expect(nurseInputSignature({ ...base, nurseNotes: "  " })).toBe(sig);
  });

  it("knows when the nurse has reported anything at all", () => {
    expect(hasNurseInput({})).toBe(false);
    expect(hasNurseInput({ nurseReported: { answered: [], skipped: [] }, nurseNotes: "  ", updates: [] })).toBe(false);
    expect(hasNurseInput({ nurseReported: { answered: [A], skipped: [] } })).toBe(true);
    expect(hasNurseInput({ nurseReported: { answered: [], skipped: [{ question: "S?" }] } })).toBe(true);
    expect(hasNurseInput({ nurseNotes: "x" })).toBe(true);
    expect(hasNurseInput({ updates: [{ time: "", text: "x" }] })).toBe(true);
  });

  const data = (nurseInput) => ({ perspectives: [], notice: "NOTICE", meta: { lenses: [], removed: { invalidCitations: 0, orderLikeItems: 0, invalidGaps: 0, droppedPerspectives: 0 }, nurseInput }, snapshot: { facts: [] } });
  const html = (d) => renderToStaticMarkup(createElement(SpecialistResults, { data: d }));

  it("says the review used the nurse's reports, as nurse-reported, with skipped as unknown", () => {
    const h = html(data({ answered: 2, notAssessed: 1, updates: 1, notes: true, dropped: 0 }));
    expect(h).toContain("Based on the record and your bedside reports");
    expect(h).toContain("2 answered, 1 not assessed and treated as unknown");
    expect(h).toContain("1 update");
    expect(h).toContain("your notes");
    expect(h).toContain("nurse-reported, not in the hospital record");
    expect(h).not.toContain("could not be used");
  });

  it("says how many reports could not be used", () => {
    expect(html(data({ answered: 1, notAssessed: 0, updates: 0, notes: false, dropped: 2 }))).toContain("2 could not be used");
  });

  it("says nothing about bedside reports when there were none", () => {
    expect(html(data({ answered: 0, notAssessed: 0, updates: 0, notes: false, dropped: 0 }))).not.toContain("Based on the record and your bedside reports");
    expect(html(data(undefined))).not.toContain("Based on the record and your bedside reports");
  });

  it("is wired: the planner passes the nurse's input, and an out-of-date review offers an update", () => {
    const planner = readFileSync("src/components/ShiftPlanner.tsx", "utf8");
    expect(planner).toContain("nurseReported={reportedAll(patient)}");
    expect(planner).toContain("nurseNotes={patient.nurseQueries}");
    expect(planner).toContain("updates={(patient.updateHistory || []).map((u) => ({ time: u.time, text: u.text }))}");
    const section = readFileSync("src/components/SpecialistSection.tsx", "utf8");
    expect(section).toContain('const outOfDate = status === "done" && usedSignature !== nurseInputSignature(nurse);');
    expect(section).toContain("You have reported something new since this review was made. It does not include it yet.");
    expect(section).toContain("Update specialist review");
    expect(section).toContain("setUsedSignature(nurseInputSignature(nurse));");
    expect(section).toContain("...nurse,");
  });
});
