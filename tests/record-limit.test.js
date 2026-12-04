import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { cutNoteForPrompt, coverageForClient, limitRecord, recordLimit } from "../api/_recordLimit.js";
import planShift from "../api/plan-shift.js";
import shiftUpdate from "../api/shift-update.js";
import predictFlags from "../api/predict-flags.js";
import generateQuestions from "../api/generate-questions.js";
import specialist from "../api/specialist.js";
import { RecordCutNotice } from "../src/components/ShiftPlanner.tsx";
import { makeReq, makeRes, mockGroq, ok } from "./helpers.js";

// Everything below is invented.
const EXTRACTED = { name: "TESTER, ONE", currentDiagnosis: "Pneumonia", allMedications: "", medsAdministered: "", vitals: {} };
const PLAN = { summary: "s", plan: [], escalationTriggers: [], endOfShiftNote: "n" };
const UPDATE = { delta: { trajectory: "STATIC" }, escalate: false, revisedPlan: [] };
const FLAGS = { flags: [], overallRisk: "LOW", riskSummary: "r" };
const record = (n, tail = "") => ("a".repeat(n - tail.length) + tail);
const run = async (handler, body) => { const res = makeRes(); await handler(makeReq(body), res); return res; };
const lastPrompt = (calls) => calls.at(-1).messages[0].content;
afterEach(() => { delete process.env.RECORD_LIMIT_CHARS; });

describe("the shared record limit", () => {
  it("is 20,000 by default", () => {
    expect(recordLimit({})).toBe(20000);
    expect(limitRecord("x".repeat(20000)).cut).toBe(false);
    expect(limitRecord("x".repeat(20001)).cut).toBe(true);
  });

  it("reports exactly how much was and was not read", () => {
    const c = limitRecord("x".repeat(25000));
    expect([c.total, c.used, c.notRead, c.text.length]).toEqual([25000, 20000, 5000, 20000]);
  });

  it("keeps the START of the record when it cuts", () => {
    expect(limitRecord("START" + "x".repeat(30000)).text.startsWith("START")).toBe(true);
  });

  it("accepts a lower limit from the environment, and ignores nonsense", () => {
    expect(recordLimit({ RECORD_LIMIT_CHARS: "5000" })).toBe(5000);
    for (const bad of ["999", "20001", "abc", "", "-5", "1e9"]) expect(recordLimit({ RECORD_LIMIT_CHARS: bad })).toBe(20000);
  });

  it("copes with a missing or non-text record", () => {
    for (const v of [undefined, null, 42, {}]) expect(limitRecord(v)).toMatchObject({ total: 0, cut: false });
  });

  it("tells the AI nothing when nothing was cut, and says unknown is not normal when it was", () => {
    expect(cutNoteForPrompt(limitRecord("short"))).toBe("");
    const note = cutNoteForPrompt(limitRecord("x".repeat(21000)));
    expect(note).toContain("1000 characters");
    expect(note).toContain("UNKNOWN");
    expect(note).toMatch(/Never treat it as normal/);
  });

  it("gives the app only the numbers", () => {
    expect(Object.keys(coverageForClient(limitRecord("x".repeat(30000)))).sort()).toEqual(["cut", "notRead", "total", "used"]);
  });
});

// Each route must pass a long record through whole, and say so when it must cut.
const ROUTES = [
  ["plan-shift", planShift, (r) => ({ extracted: EXTRACTED, filteredText: r }), PLAN, (j) => j.recordCoverage],
  ["shift-update", shiftUpdate, (r) => ({ extracted: EXTRACTED, filteredText: r, newUpdate: { time: "10:00", text: "x" } }), UPDATE, (j) => j.recordCoverage],
  ["predict-flags", predictFlags, (r) => ({ extracted: EXTRACTED, filteredText: r }), FLAGS, (j) => j.recordCoverage],
  ["generate-questions", generateQuestions, (r) => ({ extracted: EXTRACTED, filteredText: r }), ["Q1?"], (j) => j.recordCoverage],
];

describe.each(ROUTES)("%s and the record limit", (_n, handler, body, reply, coverageOf) => {
  it("gives the AI a 15,000-character record whole (it used to see 1,000 to 2,000)", async () => {
    const { calls } = mockGroq({}, ok(JSON.stringify(reply)));
    const res = await run(handler, body(record(15000, "END-MARKER")));
    expect(res.statusCode).toBe(200);
    expect(lastPrompt(calls)).toContain("END-MARKER");
    expect(coverageOf(res.json)).toMatchObject({ total: 15000, used: 15000, notRead: 0, cut: false });
    expect(lastPrompt(calls)).not.toContain("were NOT given to you");
  });

  it("cuts a 25,000-character record, tells the AI, and reports it", async () => {
    const { calls } = mockGroq({}, ok(JSON.stringify(reply)));
    const res = await run(handler, body(record(25000, "END-MARKER")));
    expect(res.statusCode).toBe(200);
    expect(lastPrompt(calls)).not.toContain("END-MARKER");
    expect(lastPrompt(calls)).toContain("5000 characters");
    expect(lastPrompt(calls)).toContain("were NOT given to you");
    expect(coverageOf(res.json)).toMatchObject({ total: 25000, used: 20000, notRead: 5000, cut: true });
  });

  it("follows the lower limit when one is set", async () => {
    process.env.RECORD_LIMIT_CHARS = "3000";
    const { calls } = mockGroq({}, ok(JSON.stringify(reply)));
    const res = await run(handler, body(record(5000, "END-MARKER")));
    expect(lastPrompt(calls)).not.toContain("END-MARKER");
    expect(coverageOf(res.json)).toMatchObject({ used: 3000, notRead: 2000, cut: true });
  });

  it("reports no cut for a missing record (or refuses it, where the route needs one)", async () => {
    mockGroq({}, ok(JSON.stringify(reply)));
    const res = await run(handler, body(undefined));
    if (_n === "generate-questions") return expect(res.statusCode).toBe(400);
    expect(coverageOf(res.json)).toMatchObject({ total: 0, cut: false });
  });
});

describe("the AI cannot change what the nurse is told", () => {
  it("plan-shift: its own recordCoverage is overwritten", async () => {
    mockGroq({}, ok(JSON.stringify({ ...PLAN, recordCoverage: { total: 1, used: 1, notRead: 0, cut: false } })));
    const res = await run(planShift, { extracted: EXTRACTED, filteredText: record(25000) });
    expect(res.json.recordCoverage.cut).toBe(true);
  });

  it("shift-update: its own recordCoverage is overwritten", async () => {
    mockGroq({}, ok(JSON.stringify({ ...UPDATE, recordCoverage: { cut: false } })));
    const res = await run(shiftUpdate, { extracted: EXTRACTED, filteredText: record(25000), newUpdate: { time: "10:00", text: "x" } });
    expect(res.json.recordCoverage.cut).toBe(true);
  });

  it("predict-flags: the record-cut field is kept beside the flags", async () => {
    mockGroq({}, ok(JSON.stringify(FLAGS)));
    const res = await run(predictFlags, { extracted: EXTRACTED, filteredText: record(25000) });
    expect(res.json.flags).toEqual([]);
    expect(res.json.recordCoverage.cut).toBe(true);
  });
});

describe("the specialist uses the same limit", () => {
  it("is not wired to its own number any more", () => {
    const src = readFileSync("api/specialist.js", "utf8");
    expect(src).toContain("limitRecord(body.filteredText).text");
    expect(src).not.toMatch(/slice\(0, 20000\)/);
  });
});

describe("the nurse is told", () => {
  const cutCov = { total: 25000, used: 20000, notRead: 5000, cut: true };
  const fullCov = { total: 15000, used: 15000, notRead: 0, cut: false };

  it("shows how much was left out, and that unknown is not normal", () => {
    const html = renderToStaticMarkup(createElement(RecordCutNotice, { coverages: [undefined, cutCov] }));
    expect(html).toContain("Part of this record was not read");
    expect(html).toContain("20,000 of 25,000");
    expect(html).toContain("5,000");
    expect(html).toContain("unknown, not normal");
  });

  it("shows nothing when the whole record was read, or nothing is known yet", () => {
    expect(renderToStaticMarkup(createElement(RecordCutNotice, { coverages: [fullCov, undefined] }))).toBe("");
    expect(renderToStaticMarkup(createElement(RecordCutNotice, { coverages: [] }))).toBe("");
  });

  it("shows the larger gap when the plan and the flags were cut differently", () => {
    const html = renderToStaticMarkup(createElement(RecordCutNotice, { coverages: [{ total: 22000, used: 20000, notRead: 2000, cut: true }, cutCov] }));
    expect(html).toContain("5,000");
  });

  it("is placed in the patient card, and survives a mid-shift plan update", () => {
    const src = readFileSync("src/components/ShiftPlanner.tsx", "utf8");
    expect(src).toContain("<RecordCutNotice coverages={[patient.plan?.recordCoverage, patient.flags?.recordCoverage]} />");
    expect(src).toContain("recordCoverage: data.recordCoverage || patient.plan.recordCoverage");
  });

  it("keeps the drug check notice through a mid-shift plan update", () => {
    const src = readFileSync("src/components/ShiftPlanner.tsx", "utf8");
    expect(src).toContain("drugCheck: patient.plan.drugCheck,");
  });
});
