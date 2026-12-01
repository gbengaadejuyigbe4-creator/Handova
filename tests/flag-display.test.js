import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { PredictiveFlagsPanel } from "../src/components/ShiftPlanner.tsx";
import { PerspectiveCard } from "../src/components/ClinicianDemo.tsx";
import { SHOW_AI_RATINGS } from "../src/utils/flagDisplay.ts";
import { buildSnapshot, normalizeSpecialistResult, selectLenses } from "../api/_specialist.js";
import {
  TREATMENT_REPLACEMENT,
  findUngroundedNumbers,
  namesTreatment,
  normalizeFlagsResult,
} from "../api/_flagSafety.js";

// Everything below is invented.
const RECORD = "Synthetic record: BP 80/50, SpO2 81%, RR 42, RBS 13.4 mmol/L, Keppra 500 mg.";

describe("record references are not checked as figures", () => {
  it("ignores (F5, R16), (R43), (R46-R48) and similar labels", () => {
    expect(findUngroundedNumbers("Sepsis focus identified as lobar pneumonia (F5, R16).", RECORD)).toEqual([]);
    expect(findUngroundedNumbers("Antimicrobials include metronidazole 500 mg IV (R43) and ceftriaxone (R49).", RECORD)).toEqual([]);
    expect(findUngroundedNumbers("SpO2 81% on a cannula (F11) prompted escalation (R46-R48).", RECORD)).toEqual([]);
    expect(findUngroundedNumbers("Seizures recurred (R51) despite Keppra 500 mg (R38).", RECORD)).toEqual([]);
  });

  it("still catches a real invented figure in the same sentence", () => {
    expect(findUngroundedNumbers("BP 190/100 recorded (R16).", RECORD)).toEqual(["190", "100"]);
    expect(findUngroundedNumbers("notify the physician if SBP rises to 180 (R16)", RECORD)).toEqual(["180"]);
  });

  it("does not hide a figure just because it follows a letter R or F elsewhere", () => {
    expect(findUngroundedNumbers("RR 42 and a new reading of 150", RECORD)).toEqual(["150"]);
  });
});

describe("flag actions that name a treatment", () => {
  it("recognises treatments and procedures", () => {
    expect(namesTreatment("Discuss with the physician the need for vasopressor support or fluid bolus")).toBe(true);
    expect(namesTreatment("Consider intubation if the patient tires")).toBe(true);
    expect(namesTreatment("Discuss whether a transfusion is needed")).toBe(true);
  });

  it("leaves ordinary nursing observations alone", () => {
    expect(namesTreatment("Consider frequent blood pressure checks and discuss with the physician")).toBe(false);
    expect(namesTreatment("Observe oxygen saturation continuously and escalate per your unit's protocol")).toBe(false);
  });

  it("replaces such an action with a plain escalation prompt and marks it", () => {
    const out = normalizeFlagsResult(
      { flags: [
        { title: "Low BP", detail: "BP 80/50 recorded", severity: "CRITICAL", action: "Discuss the need for vasopressor support or fluid bolus" },
        { title: "Low SpO2", detail: "SpO2 81% recorded", severity: "HIGH", action: "Observe saturation and escalate per your unit's protocol" },
      ] },
      RECORD
    );
    expect(out.flags[0].action).toBe(TREATMENT_REPLACEMENT);
    expect(out.flags[0].actionReplaced).toBe(true);
    expect(out.flags[1].action).toBe("Observe saturation and escalate per your unit's protocol");
    expect(out.flags[1].actionReplaced).toBeUndefined();
  });
});

describe("the AI's own severity ratings are not shown to nurses", () => {
  const flags = {
    flags: [
      { title: "Low blood pressure", detail: "BP 80/50 is recorded.", severity: "CRITICAL", action: "Discuss with the physician." },
      { title: "Possible seizure activity", detail: "Seizure-like movements are recorded.", severity: "HIGH", action: "Observe and report." },
      { title: "Raised glucose", detail: "RBS 13.4 mmol/L is recorded.", severity: "WATCH", action: "Recheck as per protocol." },
    ],
    overallRisk: "CRITICAL",
    riskSummary: "Several concerns this shift.",
    aiDraft: true,
    notice: "AI-generated draft.",
  };

  it("is switched off by default", () => {
    expect(SHOW_AI_RATINGS).toBe(false);
  });

  it("the flags panel shows the points but no CRITICAL, HIGH, WATCH or RISK badge, and no red styling", () => {
    const html = renderToStaticMarkup(createElement(PredictiveFlagsPanel, { flags }));
    expect(html).toContain("Low blood pressure");
    expect(html).toContain("Possible seizure activity");
    expect(html).toContain("3 points to review");
    expect(html).not.toMatch(/CRITICAL|HIGH|WATCH| RISK/);
    expect(html).not.toMatch(/bg-red|border-red|text-red/);
  });

  it("still shows the AI draft label", () => {
    const html = renderToStaticMarkup(createElement(PredictiveFlagsPanel, { flags }));
    expect(html).toContain("AI draft");
  });

  it("the Specialist's urgent and soon tags are not shown", () => {
    const snap = buildSnapshot({
      extracted: { name: "TESTER", age: "58", gender: "Male", currentDiagnosis: "Decompensated heart failure", medsAdministered: "IV furosemide 40 mg BD", vitals: { bp: "150/90", pulse: "96", spo2: "93%" } },
      filteredText: "Creatinine 168 umol/L",
    });
    const lenses = selectLenses(snap);
    const raw = {
      perspectives: lenses.map((l) => ({
        specialty: l.key,
        headline: `${l.label} view`,
        interpretations: [{ text: "Pulse 96 could suggest strain.", basis: ["F1"] }],
        evidenceGaps: [
          { missing: "Urine output", state: "not_documented", why: "Shows diuretic response", limitation: "Response unknown", nextStep: "clarify_record", urgency: "urgent", needsClinicianDecision: true, basis: [] },
        ],
      })),
    };
    const { perspectives } = normalizeSpecialistResult(raw, snap, lenses, new Date("2026-11-16T10:00:00Z"));
    const html = renderToStaticMarkup(createElement(PerspectiveCard, { p: perspectives[0], facts: snap.facts, role: "viewer" }));
    expect(html).toContain("Urine output");
    expect(html).not.toMatch(/>urgent<|>soon<|>routine</);
  });

  it("the prompt asks the AI not to name treatments", () => {
    const src = readFileSync("api/predict-flags.js", "utf8");
    expect(src).toMatch(/Do not name specific treatments or procedures to start/);
  });
});
