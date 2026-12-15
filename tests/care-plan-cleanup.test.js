import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { MAX_TRIGGERS, filterEscalationTriggers, recordTextFor } from "../api/_escalation.js";
import { MAX_NOTES_CHARS as SERVER_NOTES } from "../api/_nurseReported.js";
import { MAX_NOTES_CHARS as CLIENT_NOTES } from "../src/utils/assessment.ts";
import { carryOverTicks, itemKey } from "../src/utils/planTicks.ts";
import { SHOW_AI_RATINGS } from "../src/utils/flagDisplay.ts";
import planShift from "../api/plan-shift.js";
import shiftUpdate from "../api/shift-update.js";
import { serializePlannerDraft } from "../src/utils/plannerDraft.ts";
import { makeReq, makeRes, mockGroq, ok } from "./helpers.js";

// Everything below is invented. No real patient data.
const RECORD = "Doctor's plan: report to the doctor if SpO2 falls to 90 or lower. Review in 6 hours. Ceftriaxone 1 g IV daily.";
const EXTRACTED = { name: "TESTER, ONE", currentDiagnosis: "Pneumonia", doctorsPlan: "Report to the doctor if SpO2 falls to 90 or lower", allMedications: "", medsAdministered: "", vitals: {} };
const run = async (handler, body) => { const res = makeRes(); await handler(makeReq(body), res); return res; };
const plan = (over = {}) => ({ summary: "s", plan: [{ time: "09:00", priority: "HIGH", category: "MONITORING", intervention: "Check SpO2", rationale: "r" }], escalationTriggers: [], endOfShiftNote: "n", ...over });

describe("escalation triggers must come from the record", () => {
  const good = { text: "Report to the doctor if SpO2 falls to 90 or lower", source: "report to the doctor if SpO2 falls to 90 or lower" };

  it("keeps a trigger whose words are in the record, and shows where it came from", () => {
    const { kept, dropped } = filterEscalationTriggers([good], RECORD);
    expect(dropped).toBe(0);
    expect(kept).toEqual(['Report to the doctor if SpO2 falls to 90 or lower (from the record: "report to the doctor if SpO2 falls to 90 or lower")']);
  });

  it("drops the AI's own idea of a limit: no quote at all", () => {
    const r = filterEscalationTriggers(["BP drops below 90/60 mmHg or rises above 180/110 mmHg", { text: "BP below 90/60 mmHg", source: "" }, { text: "BP below 90/60 mmHg" }], RECORD);
    expect(r.kept).toEqual([]);
    expect(r.dropped).toBe(3);
  });

  it("drops a quote that is not in the record", () => {
    const r = filterEscalationTriggers([{ text: "Call the doctor if pulse is over 120", source: "call the doctor if pulse is over 120" }], RECORD);
    expect(r.kept).toEqual([]);
  });

  it("drops a made-up number riding on a real quote", () => {
    const r = filterEscalationTriggers([{ text: "Report to the doctor if SpO2 falls to 94 or lower", source: "report to the doctor if SpO2 falls to 90 or lower" }], RECORD);
    expect(r.kept).toEqual([]);
  });

  it("allows wording without numbers when the quote is real, and ignores case and punctuation", () => {
    const r = filterEscalationTriggers([{ text: "Review again", source: "REVIEW, in 6 hours." }, { text: "Review in 6 hours", source: "Review in 6 hours" }], RECORD);
    expect(r.kept).toHaveLength(2);
  });

  it("drops a quote that is too short to mean anything", () => {
    expect(filterEscalationTriggers([{ text: "Report it", source: "report" }], RECORD).kept).toEqual([]);
  });

  it("drops repeats, caps the list, and copes with nonsense", () => {
    const many = "abcdefghij".split("").map((c) => ({ text: `Watch item letter ${c}`, source: "report to the doctor if SpO2 falls to 90 or lower" }));
    expect(filterEscalationTriggers([good, good], RECORD).kept).toHaveLength(1);
    expect(filterEscalationTriggers(many, RECORD).kept).toHaveLength(MAX_TRIGGERS);
    for (const v of [undefined, null, "x", 5, {}, [null, 7, "x"]]) expect(filterEscalationTriggers(v, RECORD).kept).toEqual([]);
    expect(filterEscalationTriggers([good], "").kept).toEqual([]);
  });

  it("builds the record text from every field the AI was given", () => {
    const t = recordTextFor({ doctorsPlan: "DP", summary: "SU", currentDiagnosis: "CD", medsAdministered: "MA", allMedications: "AM", initialDiagnosis: "ID" }, "READER");
    for (const part of ["DP", "SU", "CD", "MA", "AM", "ID", "READER"]) expect(t).toContain(part);
    expect(recordTextFor(null, undefined)).toBe("");
  });
});

describe("plan-shift: priority levels, triggers, notes", () => {
  it("no longer defines urgency in minutes, and has no example limit to copy", async () => {
    const { calls } = mockGroq({}, ok(JSON.stringify(plan())));
    await run(planShift, { extracted: EXTRACTED, filteredText: RECORD });
    const prompt = calls.at(-1).messages[0].content;
    expect(prompt).not.toMatch(/within 30 minutes|within the hour/);
    expect(prompt).not.toMatch(/90\/60|180\/110/);
    expect(prompt).toContain("Do NOT write your own limits, ranges, numbers or rules");
    expect(prompt).toContain("never shown to the nurse");
  });

  it("returns only triggers that quote the record", async () => {
    mockGroq({}, ok(JSON.stringify(plan({ escalationTriggers: [
      { text: "Report to the doctor if SpO2 falls to 90 or lower", source: "report to the doctor if SpO2 falls to 90 or lower" },
      { text: "BP below 90/60 mmHg", source: "bp below 90/60 mmHg" },
      "Call the doctor if pulse is over 120",
    ] }))));
    const res = await run(planShift, { extracted: EXTRACTED, filteredText: RECORD });
    expect(res.json.escalationTriggers).toHaveLength(1);
    expect(res.json.escalationTriggers[0]).toContain("from the record");
    expect(JSON.stringify(res.json.escalationTriggers)).not.toMatch(/90\/60|pulse is over/);
  });

  it("returns an empty list when the AI gives none", async () => {
    mockGroq({}, ok(JSON.stringify(plan())));
    expect((await run(planShift, { extracted: EXTRACTED, filteredText: RECORD })).json.escalationTriggers).toEqual([]);
  });

  it("is never fooled by an AI that leaves the list out", async () => {
    const { escalationTriggers, ...rest } = plan();
    mockGroq({}, ok(JSON.stringify(rest)));
    expect((await run(planShift, { extracted: EXTRACTED, filteredText: RECORD })).json.escalationTriggers).toEqual([]);
  });

  it("gives the AI the nurse's whole notes, up to 2,000 characters", async () => {
    const { calls } = mockGroq({}, ok(JSON.stringify(plan())));
    const notes = "n".repeat(1999) + "END-OF-NOTES";
    const res = await run(planShift, { extracted: EXTRACTED, filteredText: RECORD, nurseQueries: notes.slice(-2000) });
    expect(res.statusCode).toBe(200);
    expect(calls.at(-1).messages[0].content).toContain("END-OF-NOTES");
  });

  it("refuses notes over 2,000 characters instead of cutting them, and calls no AI", async () => {
    const { fetchMock } = mockGroq({}, ok(JSON.stringify(plan())));
    const res = await run(planShift, { extracted: EXTRACTED, filteredText: RECORD, nurseQueries: "n".repeat(2001) });
    expect(res.statusCode).toBe(400);
    expect(res.json.error).toMatch(/2000 characters/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the same notes limit on the screen and on the server", () => {
    expect(CLIENT_NOTES).toBe(2000);
    expect(SERVER_NOTES).toBe(CLIENT_NOTES);
  });
});

describe("shift-update: triggers", () => {
  const UPDATE = { delta: { trajectory: "STATIC" }, escalate: false, revisedPlan: [] };
  const body = { extracted: EXTRACTED, filteredText: RECORD, newUpdate: { time: "10:00", text: "x" } };

  it("keeps only triggers that quote the record", async () => {
    mockGroq({}, ok(JSON.stringify({ ...UPDATE, updatedEscalationTriggers: [
      { text: "Report to the doctor if SpO2 falls to 90 or lower", source: "report to the doctor if SpO2 falls to 90 or lower" },
      { text: "Pulse over 130", source: "pulse over 130" },
    ] })));
    const res = await run(shiftUpdate, body);
    expect(res.json.updatedEscalationTriggers).toHaveLength(1);
    expect(res.json.updatedEscalationTriggers[0]).toContain("from the record");
  });

  it("leaves the earlier triggers alone when none of the new ones quote the record", async () => {
    mockGroq({}, ok(JSON.stringify({ ...UPDATE, updatedEscalationTriggers: ["Pulse over 130", { text: "x", source: "" }] })));
    const res = await run(shiftUpdate, body);
    expect(res.json).not.toHaveProperty("updatedEscalationTriggers");
  });

  it("asks the AI to quote the record and write no limits of its own", async () => {
    const { calls } = mockGroq({}, ok(JSON.stringify(UPDATE)));
    await run(shiftUpdate, body);
    expect(calls.at(-1).messages[0].content).toContain("Never write your own limits, ranges or numbers");
  });
});

describe("ticked interventions survive a rewritten plan", () => {
  const it1 = { time: "09:00", intervention: "Check SpO2" };
  const it2 = { time: "10:00", intervention: "Give Ceftriaxone 1 g IV" };
  const it3 = { time: "12:00", intervention: "Turn the patient" };
  const old = { plan: [it1, it2, it3] };

  it("keeps a ticked item ticked when it is still in the new plan, wherever it moved to", () => {
    const r = carryOverTicks(old, new Set([1]), [it3, it1, it2]);
    expect([...r.checked]).toEqual([2]);
    expect(r.completedEarlier).toEqual([]);
  });

  it("moves a ticked item that is no longer in the plan to Done earlier, never erasing it", () => {
    const r = carryOverTicks(old, new Set([0, 2]), [it2, { time: "14:00", intervention: "Review wound" }]);
    expect([...r.checked]).toEqual([]);
    expect(r.completedEarlier).toEqual([it1, it3]);
  });

  it("does NOT treat a reworded item (a different dose) as the same", () => {
    const r = carryOverTicks(old, new Set([1]), [{ time: "10:00", intervention: "Give Ceftriaxone 2 g IV" }]);
    expect([...r.checked]).toEqual([]);
    expect(r.completedEarlier).toEqual([it2]);
  });

  it("does NOT match the same words at a different time", () => {
    const r = carryOverTicks(old, new Set([0]), [{ time: "11:00", intervention: "Check SpO2" }]);
    expect([...r.checked]).toEqual([]);
    expect(r.completedEarlier).toEqual([it1]);
  });

  it("ignores case, spacing and punctuation when matching", () => {
    const r = carryOverTicks(old, new Set([0]), [{ time: "09:00", intervention: "  check  spo2. " }]);
    expect([...r.checked]).toEqual([0]);
  });

  it("carries earlier 'Done earlier' items forward, and re-ticks one that comes back", () => {
    const first = carryOverTicks(old, new Set([0]), [it2]);
    expect(first.completedEarlier).toEqual([it1]);
    const second = carryOverTicks({ plan: [it2], completedEarlier: first.completedEarlier }, new Set(), [it1, it2]);
    expect([...second.checked]).toEqual([0]);
    expect(second.completedEarlier).toEqual([]);
    const third = carryOverTicks({ plan: [it2], completedEarlier: first.completedEarlier }, new Set(), [it2]);
    expect(third.completedEarlier).toEqual([it1]);
  });

  it("lists a lost item only once, and ticks each new item at most once", () => {
    const twice = { plan: [it1, it1] };
    expect(carryOverTicks(twice, new Set([0, 1]), [it2]).completedEarlier).toEqual([it1]);
    expect([...carryOverTicks(twice, new Set([0, 1]), [it1]).checked]).toEqual([0]);
    // Two identical ticked items and two identical new items: each new one is ticked once, so both are.
    const both = carryOverTicks(twice, new Set([0, 1]), [it1, it1]);
    expect([...both.checked].sort()).toEqual([0, 1]);
    expect(both.completedEarlier).toEqual([]);
  });

  it("copes with no old plan, ticks pointing past the list, and a list of numbers", () => {
    expect(carryOverTicks(null, new Set([0]), [it1])).toEqual({ checked: new Set(), completedEarlier: [] });
    expect(carryOverTicks(old, new Set([9]), [it1]).completedEarlier).toEqual([]);
    expect([...carryOverTicks(old, [0], [it1]).checked]).toEqual([0]);
  });

  it("makes the same key for the same time and words only", () => {
    expect(itemKey(it1)).toBe(itemKey({ time: " 09:00 ", intervention: "CHECK SPO2!" }));
    expect(itemKey(it1)).not.toBe(itemKey({ time: "09:01", intervention: "Check SpO2" }));
  });
});

describe("the screen", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  const patient = (planOver = {}, over = {}) => ({
    id: 1, extracted: { extracted: { name: "TESTER, ONE", currentDiagnosis: "Pneumonia" }, emrClinicalText: "invented" }, fileName: "t.pdf", nurseQueries: "",
    plan: { summary: "s", escalationTriggers: [], endOfShiftNote: "n", plan: [{ time: "09:00", priority: "URGENT", category: "MONITORING", intervention: "Check SpO2", rationale: "r" }], ...planOver },
    flags: null, checkedItems: new Set([0]), isExtracting: false, isGeneratingPlan: false, isGeneratingFlags: false, isUpdatingPlan: false,
    extractError: "", planError: "", updateError: "", expanded: true, continuityNote: null, updateHistory: [], ...over,
  });
  async function render(p) {
    vi.resetModules();
    const raw = serializePlannerDraft({ shiftStart: "", shiftEnd: "", nurseCount: "", totalPatients: "", patients: [p], handoverBrief: null });
    const data = new Map([["handova_planner_draft", raw]]);
    vi.stubGlobal("localStorage", { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), removeItem: (k) => data.delete(k) });
    vi.stubGlobal("window", new EventTarget());
    const { default: ShiftPlanner } = await import("../src/components/ShiftPlanner.tsx");
    return renderToStaticMarkup(createElement(ShiftPlanner, { settings: {} }));
  }

  it("keeps AI ratings off", () => {
    expect(SHOW_AI_RATINGS).toBe(false);
  });

  it("does not show the AI's priority tag on a plan item", async () => {
    const h = await render(patient());
    expect(h).toContain("Check SpO2");
    expect(h).not.toMatch(/>URGENT</);
    expect(h).not.toMatch(/>HIGH</);
  });

  it("says plainly when the record has no escalation limits, and invents none", async () => {
    const h = await render(patient());
    expect(h).toContain("Escalation limits");
    expect(h).toContain("None found in the record");
    expect(h).toContain("Handova does not set escalation limits");
  });

  it("shows a sourced trigger and no 'none found' note", async () => {
    const h = await render(patient({ escalationTriggers: ['Report if SpO2 falls to 90 or lower (from the record: "report if SpO2 falls to 90 or lower")'] }));
    expect(h).toContain("Escalation Triggers");
    expect(h).toContain("from the record");
    expect(h).not.toContain("None found in the record");
  });

  it("shows what she completed that is no longer in the plan", async () => {
    const h = await render(patient({ completedEarlier: [{ time: "07:30", intervention: "Gave morning antibiotic" }] }));
    expect(h).toContain("Done earlier (not in the new plan)");
    expect(h).toContain("07:30");
    expect(h).toContain("Gave morning antibiotic");
  });

  it("shows no 'Done earlier' box when nothing was lost", async () => {
    expect(await render(patient())).not.toContain("Done earlier");
  });

  it("makes the 'needs a few things' box answerable and drops its AI badges", async () => {
    const h = await render(patient({ dataPrompts: [{ field: "Urine output", question: "Do you have a urine output reading?", clinicalReason: "Fluid plan", priority: "HIGH" }] }));
    expect(h).toContain("Handova Needs a Few Things");
    expect(h).toContain("Do you have a urine output reading?");
    expect(h).toContain("type your answer under Current Patient Status");
    expect(h).toContain("What you have already ticked is kept");
    expect(h).not.toMatch(/>HIGH</);
  });

  it("counts the notes, and holds the plan back when they are too long", async () => {
    const ok_ = await render(patient({}, { nurseQueries: "abc" }));
    expect(ok_).toContain("3/2000 characters");
    expect(ok_).toContain('maxLength="2000"');
    const long = await render(patient({}, { nurseQueries: "x".repeat(2100) }));
    expect(long).toContain("Too long: shorten your notes");
    expect(long).toMatch(/<button[^>]*disabled[^>]*>(?:(?!<\/button>).)*Regenerate Care Plan/s);
    expect(long).toMatch(/<button[^>]*cursor-not-allowed[^>]*>(?:(?!<\/button>).)*Regenerate Care Plan/s);
    expect(ok_).not.toMatch(/<button[^>]*cursor-not-allowed[^>]*>(?:(?!<\/button>).)*Regenerate Care Plan/s);
  });

  it("is wired: ticks are carried over on both rewrites, and a failed rewrite puts the old plan back", () => {
    const src = readFileSync("src/components/ShiftPlanner.tsx", "utf8");
    expect(src).toContain("carryOverTicks(patient.plan, patient.checkedItems, (data as ShiftPlan).plan || [])");
    expect(src).toContain("carryOverTicks(patient.plan, patient.checkedItems, revisedPlan.plan || [])");
    expect(src).toMatch(/plan: patient\.plan,\s+checkedItems: patient\.checkedItems,\s+(?:\/\/[^\n]*\n\s+)?planError:/);
    expect(src).not.toMatch(/isGeneratingPlan: true, planError: "", plan: null, checkedItems: new Set\(\)/);
    expect(src).not.toMatch(/updateHistory: \[\.\.\.\(patient\.updateHistory \|\| \[\]\), newUpdate\],\n\s+checkedItems: new Set\(\),/);
  });

  it("hides the AI priority on the Records page and in the copied text", () => {
    const src = readFileSync("src/components/RecordsPage.tsx", "utf8");
    expect(src).toContain("{SHOW_AI_RATINGS && (");
    expect(src).toContain('${SHOW_AI_RATINGS ? ` [${i.priority}]` : ""}');
  });
});
