import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { MAX_PLAN_REVIEW, buildPrompt, buildSnapshot, isOrderLikeWording, normalizeSpecialistResult, selectLenses } from "../api/_specialist.js";
import specialist from "../api/specialist.js";
import { SpecialistResults } from "../src/components/SpecialistSection.tsx";
import { makeReq, makeRes, mockGroq, ok } from "./helpers.js";

// Everything below is invented. No real patient data.
const RECORD = "Postoperative day 1 after exploratory laparotomy. Nil per os. IV omeprazole 40 mg daily ordered. No flatus yet.";
const extracted = {
  name: "TESTER, ONE", currentDiagnosis: "Postoperative day 1", doctorsPlan: "Nil per os. IV omeprazole 40 mg daily. Haemoglobin tomorrow.",
  medsAdministered: "Omeprazole IV", vitals: { pulse: "112", respRate: "26" },
};
const NURSE = { answered: [{ time: "08:30", question: "Has the patient passed any flatus since surgery?", answer: "No" }], skipped: [] };
const run = async (handler, body) => { const res = makeRes(); await handler(makeReq(body), res); return res; };

const snap = () => buildSnapshot({ extracted, filteredText: RECORD, nurseReported: NURSE });
const idOf = (s, label) => s.facts.find((f) => f.label === label || f.label.startsWith(label))?.id;
function review(points, s = snap()) {
  const lenses = selectLenses(s);
  const raw = { perspectives: [{ specialty: lenses[0].key, headline: "h", monitoring: [{ text: "Consider re-checking", basis: [s.facts[0].id], coverage: "unknown" }] }], planReview: points };
  return normalizeSpecialistResult(raw, s, lenses);
}
const S = snap();
const PLAN = idOf(S, "Doctor's plan");
const MEDS = idOf(S, "Medications");
const PULSE = idOf(S, "Pulse");
const NURSEFACT = S.facts.find((f) => f.verification === "nurse-reported").id;
const pt = (over = {}) => ({ kind: "gap", text: "Consider confirming whether bowel function monitoring is intended.", basis: [PULSE], ...over });

describe("the plan review: setup", () => {
  it("has the plan, the medicines and a nurse fact to work with", () => {
    expect(PLAN).toBeTruthy();
    expect(MEDS).toBeTruthy();
    expect(S.coverageIds.has(PLAN)).toBe(true);
    expect(S.coverageIds.has(MEDS)).toBe(true);
    expect(S.coverageIds.has(NURSEFACT)).toBe(false);
  });
});

describe("the plan review: what is kept", () => {
  it("keeps a possible gap that cites a real fact, numbered", () => {
    const r = review([pt()]);
    expect(r.planReview).toEqual([{ id: "p1", kind: "gap", text: "Consider confirming whether bowel function monitoring is intended.", basis: [PULSE] }]);
    expect(r.meta.removed.droppedPlanReview).toBe(0);
  });

  it("keeps the plan entry a gap points at, and adds it to the sources", () => {
    const r = review([pt({ planRef: PLAN })]);
    expect(r.planReview[0].planRef).toBe(PLAN);
    expect(r.planReview[0].basis).toEqual([PULSE, PLAN]);
  });

  it("ignores a plan reference that is not the plan or the medicines, but keeps the gap", () => {
    const r = review([pt({ planRef: PULSE }), pt({ text: "Consider whether a nurse report belongs in the plan.", planRef: NURSEFACT })]);
    expect(r.planReview).toHaveLength(2);
    expect(r.planReview.every((p) => p.planRef === undefined)).toBe(true);
  });

  it("keeps an unclear entry that names the plan entry it is about", () => {
    const r = review([pt({ kind: "unclear", text: "The omeprazole entry does not say how long it should continue.", basis: [MEDS], planRef: MEDS })]);
    expect(r.planReview[0]).toMatchObject({ kind: "unclear", planRef: MEDS });
  });

  it("keeps a conflict only when it cites two different facts, one of them the plan entry", () => {
    const r = review([pt({ kind: "conflict", text: "The plan says nil per os, but an oral medicine is listed.", basis: [PLAN, MEDS], planRef: PLAN })]);
    expect(r.planReview[0]).toMatchObject({ kind: "conflict", planRef: PLAN });
    expect(r.planReview[0].basis).toEqual([PLAN, MEDS]);
  });
});

describe("the plan review: what is dropped", () => {
  it("drops a conflict that cites only one fact, or names no plan entry", () => {
    expect(review([pt({ kind: "conflict", basis: [PLAN], planRef: PLAN })]).planReview).toEqual([]);
    expect(review([pt({ kind: "conflict", basis: [PLAN, MEDS] })]).planReview).toEqual([]);
  });

  it("drops an unclear entry that names no plan entry, or whose plan entry is a nurse report", () => {
    expect(review([pt({ kind: "unclear" })]).planReview).toEqual([]);
    expect(review([pt({ kind: "unclear", basis: [NURSEFACT], planRef: NURSEFACT })]).planReview).toEqual([]);
  });

  it("drops a point with no basis, or only a basis that is not a real fact, and counts the bad citation", () => {
    const r = review([pt({ basis: [] }), pt({ basis: ["F999"] }), pt({ basis: undefined })]);
    expect(r.planReview).toEqual([]);
    expect(r.meta.removed.invalidCitations).toBe(1);
    expect(r.meta.removed.droppedPlanReview).toBe(3);
  });

  it("drops a point of an unknown kind, or with text that is too short or too long", () => {
    expect(review([pt({ kind: "order" }), pt({ kind: undefined }), pt({ text: "Short." }), pt({ text: "x".repeat(301) })]).planReview).toEqual([]);
  });

  it("drops a point of any other kind, even one that cites the plan twice over", () => {
    const r = review([pt({ kind: "advice", basis: [PLAN, MEDS], planRef: PLAN }), pt({ kind: "Gap" }), pt({ kind: " gap " })]);
    expect(r.planReview.map((p) => p.kind)).toEqual(["gap"]);
  });

  it("drops the same point written twice, in any letter case", () => {
    const r = review([pt(), pt(), pt({ text: pt().text.toUpperCase() })]);
    expect(r.planReview).toHaveLength(1);
    expect(r.meta.removed.droppedPlanReview).toBe(2);
  });

  it("drops a point worded as an order", () => {
    expect(isOrderLikeWording("Order a chest X-ray today.")).toBe(true);
    const r = review([pt({ text: "Order a chest X-ray today." })]);
    expect(r.planReview).toEqual([]);
    expect(r.meta.removed.orderLikeItems).toBe(1);
    expect(r.meta.removed.droppedPlanReview).toBe(1);
  });

  it("drops repeats, and keeps at most six, counting the rest", () => {
    const six = "abcdefghij".split("").map((c) => pt({ text: `Consider confirming whether item ${c} is intended.` }));
    const r = review([pt(), pt(), ...six]);
    expect(r.planReview).toHaveLength(MAX_PLAN_REVIEW);
    expect(r.meta.removed.droppedPlanReview).toBe(1 + (11 - MAX_PLAN_REVIEW));
  });

  it("copes with nothing, or nonsense", () => {
    for (const v of [undefined, null, "x", 5, {}, [null, 7, "x", {}]]) expect(review(v).planReview).toEqual([]);
  });
});

describe("the plan review: numbers and the rest of the result", () => {
  it("marks a number that is not in the record, and leaves a real one alone", () => {
    const r = review([
      pt({ text: "Consider confirming the omeprazole 40 mg entry is intended.", basis: [MEDS] }),
      pt({ text: "Consider confirming whether 80 mg was intended instead.", basis: [MEDS] }),
    ]);
    expect(r.planReview[0].unverifiedNumbers).toBeUndefined();
    expect(r.planReview[1].unverifiedNumbers).toEqual(["80"]);
  });

  it("does not disturb the perspectives or the questions", () => {
    const r = review([pt()]);
    expect(r.perspectives).toHaveLength(1);
    expect(Array.isArray(r.requests)).toBe(true);
  });
});

describe("the plan review: what the AI is told", () => {
  it("is asked for gaps, conflicts and unclear entries, about the doctor's plan only", () => {
    const s = snap();
    const prompt = buildPrompt(s, selectLenses(s));
    expect(prompt).toContain("18. PLAN REVIEW: read the DOCTOR'S PLAN and MEDICATIONS facts and list up to 6 points");
    expect(prompt).toContain('"gap" = something in the record that may need a plan entry but has none documented');
    expect(prompt).toContain('"conflict" = two documented things that appear to conflict (cite both)');
    expect(prompt).toContain('"unclear" = a documented plan entry that lacks a detail');
    expect(prompt).toContain('never as an order');
    expect(prompt).toContain('"Not documented" never means "not planned"');
    expect(prompt).toContain('A "conflict" or "unclear" point must set "planRef"');
    expect(prompt).toContain("A nurse report can support a \"gap\" but is never the plan itself");
    expect(prompt).toContain("20. Review the doctor's plan only. Do not review or mention any nursing care plan");
    expect(prompt).toContain('"planReview": [{"kind": "gap | conflict | unclear"');
  });
});

describe("the plan review: the route", () => {
  const body = { extracted, filteredText: RECORD, nurseReported: NURSE };
  const reply = (planReview) => {
    const s = snap();
    const lens = selectLenses(s)[0].key;
    return JSON.stringify({ perspectives: [{ specialty: lens, headline: "h", monitoring: [{ text: "Consider re-checking", basis: [s.facts[0].id], coverage: "unknown" }] }], planReview });
  };

  it("returns the safe points and counts the dropped ones", async () => {
    mockGroq({}, ok(reply([pt(), pt({ kind: "conflict", basis: [PLAN], planRef: PLAN, text: "Consider whether the plan and the medicines agree." })])));
    const res = await run(specialist, body);
    expect(res.statusCode).toBe(200);
    expect(res.json.planReview.map((p) => p.kind)).toEqual(["gap"]);
    expect(res.json.meta.removed.droppedPlanReview).toBe(1);
  });

  it("answers with an empty list when the AI sent none", async () => {
    mockGroq({}, ok(reply(undefined)));
    expect((await run(specialist, body)).json.planReview).toEqual([]);
  });
});

describe("the plan review: on the screen", () => {
  const facts = [{ id: "F1", label: "Doctor's plan" }, { id: "F2", label: "Pulse" }];
  const data = (planReview) => ({ perspectives: [], notice: "n", planReview, meta: { lenses: [], removed: { invalidCitations: 0, orderLikeItems: 0, invalidGaps: 0, droppedPerspectives: 0 } }, snapshot: { facts } });
  const html = (planReview) => renderToStaticMarkup(createElement(SpecialistResults, { data: data(planReview) }));

  it("shows each point with its kind, its text and the facts it rests on", () => {
    const h = html([
      { id: "p1", kind: "gap", text: "Consider confirming whether bowel monitoring is intended.", basis: ["F2"] },
      { id: "p2", kind: "conflict", text: "The plan and the medicines may disagree.", basis: ["F1", "F2"], planRef: "F1" },
      { id: "p3", kind: "unclear", text: "The entry has no duration.", basis: ["F1"], planRef: "F1" },
    ]);
    expect(h).toContain("Review of the doctor&#x27;s documented plan (suggestions for the doctor, not orders)");
    expect(h).toContain("Possible gap");
    expect(h).toContain("Possible conflict");
    expect(h).toContain("Unclear entry");
    expect(h).toContain("Consider confirming whether bowel monitoring is intended.");
    expect(h).toContain("Plan entry: Doctor&#x27;s plan");
    expect(h).toContain(">Pulse<");
  });

  it("says plainly that 'not documented' does not mean 'not planned'", () => {
    expect(html([{ id: "p1", kind: "gap", text: "Consider confirming X is intended.", basis: ["F2"] }])).toContain("does not mean \u201cnot planned\u201d");
  });

  it("flags a number that is not in the record", () => {
    expect(html([{ id: "p1", kind: "gap", text: "Consider confirming 80 mg is intended.", basis: ["F2"], unverifiedNumbers: ["80"] }])).toContain("Not found in the record: 80. Check it.");
    expect(html([{ id: "p1", kind: "gap", text: "Consider confirming X is intended.", basis: ["F2"] }])).not.toContain("Not found in the record");
  });

  it("says no point passed, without saying the plan is complete", () => {
    const h = html([]);
    expect(h).toContain("No points about the documented plan passed the safety checks. That says nothing about whether the plan is complete.");
  });

  it("shows nothing for a response that has no plan review at all", () => {
    expect(html(undefined)).not.toContain("Review of the doctor");
  });

  it("shows a fact it cannot find by its number rather than hiding it", () => {
    expect(html([{ id: "p1", kind: "gap", text: "Consider confirming X is intended.", basis: ["F9"] }])).toContain(">F9<");
  });

  it("is wired into the section file", () => {
    const section = readFileSync("src/components/SpecialistSection.tsx", "utf8");
    expect(section).toContain("data.planReview !== undefined && (");
    expect(section).toContain("PLAN_POINT_LABEL[p.kind]");
  });
});
