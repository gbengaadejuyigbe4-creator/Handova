import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import handler, { buildBriefPrompt } from "../api/handover-brief.js";
import { normalizeBrief, stripTimeLimits } from "../api/_briefSafety.js";
import { TREATMENT_REPLACEMENT } from "../api/_flagSafety.js";
import { HandoverBriefPanel } from "../src/components/ShiftPlanner.tsx";
import { makeReq, makeRes, mockGroq, ok } from "./helpers.js";

// Everything below is invented.
const PATIENTS = [
  { name: "TESTER, ONE", diagnosis: "Pneumonia", planSummary: "SpO2 90% on oxygen. IV antibiotics given.", flags: [{ title: "Low oxygen saturation" }], overallRisk: "CRITICAL", endOfShiftNote: "Stable overnight.", checkedCount: 3, totalCount: 5 },
  { name: "TESTER, TWO", diagnosis: "Malaria", planSummary: "Temp 38.4. Artesunate given.", flags: [], overallRisk: "LOW", endOfShiftNote: "", checkedCount: 5, totalCount: 5 },
];

const AI = {
  brief: [
    { patientName: "TESTER, ONE", priority: "IMMEDIATE", emoji: "🔴", firstAction: "Start a vasopressor infusion within 15 minutes", clinicalReason: "SpO2 90% on oxygen; was intubated last week.", pending: "2 interventions" },
    { patientName: "TESTER, TWO", priority: "STABLE", emoji: "🟢", firstAction: "Ask the physician to review the temperature of 41.2", clinicalReason: "Temp 38.4 recorded.", pending: "" },
  ],
  wardOverview: "Two patients with plans.",
  mostImportant: "Tester One needs review within the first hour.",
  shiftComplexity: "CRITICAL",
};
const SOURCE = buildBriefPrompt(PATIENTS, "08:00", "20:00", 2, 10).sourceText;

describe("the brief prompt", () => {
  const { prompt } = buildBriefPrompt(PATIENTS, "08:00", "20:00", 2, 10);

  it("does not hand the AI a risk rating or a ranking scheme", () => {
    expect(prompt).not.toMatch(/CRITICAL|Overall risk|RANKING|IMMEDIATE|STABLE|[🔴🟠🟡🟢]/);
  });

  it("tells the AI not to rank, rate, give time limits or name treatments", () => {
    expect(prompt).toMatch(/Do NOT rank them/);
    expect(prompt).toMatch(/severity, urgency, risk or complexity/);
    expect(prompt).toMatch(/Do NOT give time limits/);
    expect(prompt).toMatch(/Do NOT name treatments/);
  });

  it("still gives the AI the diagnoses, summaries and flag titles", () => {
    expect(prompt).toContain("Pneumonia");
    expect(prompt).toContain("Low oxygen saturation");
    expect(prompt).toContain("3 of 5 completed");
  });
});

describe("normalizeBrief", () => {
  const out = normalizeBrief(AI, SOURCE);

  it("drops the AI's priority, emoji and complexity even when it returns them", () => {
    expect(JSON.stringify(out)).not.toMatch(/priority|emoji|shiftComplexity|IMMEDIATE|STABLE|CRITICAL|[🔴🟢]/);
  });

  it("keeps the patients in the order given", () => {
    expect(out.brief.map((b) => b.patientName)).toEqual(["TESTER, ONE", "TESTER, TWO"]);
  });

  it("removes invented time limits", () => {
    expect(stripTimeLimits("Recheck within 15 minutes")).toBe("Recheck");
    expect(stripTimeLimits("Review in the next 2 hours please")).toBe("Review please");
    expect(out.mostImportant).toBe("Tester One needs review.");
  });

  it("replaces a first action that names a treatment, and marks it", () => {
    expect(out.brief[0].firstAction).toBe(TREATMENT_REPLACEMENT);
    expect(out.brief[0].actionReplaced).toBe(true);
  });

  it("leaves a documented fact alone (the patient WAS intubated)", () => {
    expect(out.brief[0].clinicalReason).toContain("was intubated last week");
  });

  it("marks figures that are not in the summaries, and not the ones that are", () => {
    expect(out.brief[1].unverifiedNumbers).toEqual(["41.2"]);
    expect(out.brief[0].unverifiedNumbers).toEqual([]);
  });

  it("carries the AI draft notice", () => {
    expect(out.notice).toMatch(/AI draft/);
    expect(out.notice).toMatch(/order you entered/);
  });

  it("refuses a reply that is not a brief", () => {
    expect(() => normalizeBrief({}, SOURCE)).toThrow();
    expect(() => normalizeBrief({ brief: [] }, SOURCE)).toThrow();
    expect(() => normalizeBrief({ brief: [{ firstAction: "x" }] }, SOURCE)).toThrow();
  });
});

describe("handover-brief route", () => {
  const run = async (body) => {
    const res = makeRes();
    await handler(makeReq(body), res);
    return res;
  };

  it("returns a brief with no ratings and never sends the risk rating to the AI", async () => {
    const { calls } = mockGroq({}, ok(JSON.stringify(AI)));
    const res = await run({ patients: PATIENTS, shiftStart: "08:00", shiftEnd: "20:00", nurseCount: 2, totalPatients: 10 });
    expect(res.statusCode).toBe(200);
    expect(JSON.stringify(res.json)).not.toMatch(/priority|emoji|shiftComplexity/);
    expect(res.json.brief[1].unverifiedNumbers).toEqual(["41.2"]);
    expect(JSON.stringify(calls[0].messages)).not.toMatch(/CRITICAL|Overall risk/);
  });

  it("reports an unusable reply instead of passing it on", async () => {
    mockGroq({}, ok(JSON.stringify({ nothing: true })));
    const res = await run({ patients: PATIENTS });
    expect(res.statusCode).toBe(500);
  });
});

describe("the brief panel", () => {
  const brief = normalizeBrief(AI, SOURCE);
  const html = renderToStaticMarkup(createElement(HandoverBriefPanel, { brief, onCopy: () => {}, copied: false }));

  it("shows the patients, the AI draft notice and the unverified figure", () => {
    expect(html).toContain("TESTER, ONE");
    expect(html).toContain("AI draft");
    expect(html).toContain("Figures not found in the plan summaries: 41.2");
  });

  it("shows no priority, complexity, emoji or red or green status colour", () => {
    expect(html).not.toMatch(/IMMEDIATE|STABLE|complexity|CRITICAL|Risk-stratified|[🔴🟠🟡🟢]/i);
    expect(html).not.toMatch(/bg-red|border-red|text-red|bg-green|text-green/);
  });

  it("the copy text no longer carries complexity, priority or emoji", () => {
    const src = readFileSync("src/components/ShiftPlanner.tsx", "utf8");
    expect(src).not.toMatch(/Complexity:|shiftComplexity|b\.priority|b\.emoji|overallRisk: p\.flags/);
  });
});
