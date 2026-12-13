import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { collectStrings, compareVitals, findUnreconciled, readingIn, vitalsBlock } from "../api/_vitalsCompare.js";
import { buildPrompt, buildSnapshot, normalizeSpecialistResult, selectLenses } from "../api/_specialist.js";
import specialist from "../api/specialist.js";
import { SpecialistResults } from "../src/components/SpecialistSection.tsx";
import { makeReq, makeRes, mockGroq, ok } from "./helpers.js";

// Everything below is invented. No real patient data.
const A = (question, answer, time = "08:30") => ({ time, question, answer });
const RECORD_VITALS = { bp: "110/70", pulse: "112", respRate: "26", temp: "37.5", spo2: "96", rbs: "7.2" };
const run = async (handler, body) => { const res = makeRes(); await handler(makeReq(body), res); return res; };

describe("reading a number out of the nurse's answer", () => {
  it("reads a blood pressure pair, however it is spaced", () => {
    expect(readingIn("bp", "110/60")).toBe("110/60");
    expect(readingIn("bp", "BP 110 / 60 mmHg")).toBe("110/60");
    expect(readingIn("bp", "110\\60")).toBe("110/60");
    expect(readingIn("bp", "110")).toBe("");
    expect(readingIn("bp", "good")).toBe("");
  });

  it("reads exactly one number for any other vital, with or without a unit", () => {
    expect(readingIn("resp", "23cpm")).toBe("23");
    expect(readingIn("pulse", "86beats per minute")).toBe("86");
    expect(readingIn("temp", "37.5")).toBe("37.5");
    expect(readingIn("temp", "36.80")).toBe("36.8");
    expect(readingIn("resp", 26)).toBe("26");
    expect(readingIn("pulse", "112 112")).toBe("112");
  });

  it("will not guess: two different numbers, or none, give nothing", () => {
    expect(readingIn("pulse", "86 and 90")).toBe("");
    expect(readingIn("pulse", "fast")).toBe("");
    for (const v of [undefined, null, {}, []]) expect(readingIn("pulse", v)).toBe("");
  });
});

describe("the record beside the nurse's report", () => {
  it("shows the respiratory rate the record has and the one the nurse reported, flagged as different", () => {
    const r = compareVitals(RECORD_VITALS, [A("What is the current respiratory rate?", "23cpm")]);
    expect(r).toEqual([{ key: "resp", label: "Respiratory rate", record: "26", reported: "23", time: "08:30", differs: true }]);
  });

  it("says when they are the same, comparing numbers rather than text", () => {
    expect(compareVitals(RECORD_VITALS, [A("What is the current pulse rate?", "112 beats per minute")])[0].differs).toBe(false);
    expect(compareVitals({ temp: "37.50" }, [A("What is the temperature?", "37.5")])[0].differs).toBe(false);
    expect(compareVitals({ bp: "110/70" }, [A("What is the current blood pressure?", "110/70")])[0]).toMatchObject({ key: "bp", differs: false });
    expect(compareVitals({ bp: "110/70" }, [A("What is the current blood pressure?", "110/60")])[0]).toMatchObject({ differs: true, reported: "110/60", record: "110/70" });
  });

  it("recognises every vital by the way the question names it", () => {
    const cases = [
      ["What is the blood pressure?", "120/80", { bp: "120/80" }, "bp"],
      ["What is the heart rate?", "80", { pulse: "80" }, "pulse"],
      ["Current respiratory rate?", "18", { respRate: "18" }, "resp"],
      ["What is the temperature?", "37", { temp: "37" }, "temp"],
      ["What is the oxygen saturation?", "97", { spo2: "97" }, "spo2"],
      ["What is the SpO2 now?", "97", { spo2: "97" }, "spo2"],
      ["What is the blood sugar?", "6", { rbs: "6" }, "rbs"],
    ];
    for (const [q, a, record, key] of cases) expect(compareVitals(record, [A(q, a)]).map((x) => x.key)).toEqual([key]);
  });

  it("recognises the short names nurses use for each vital", () => {
    const cases = [
      ["What is the BP?", "120/80", { bp: "120/80" }, "bp"],
      ["What is the HR?", "80", { pulse: "80" }, "pulse"],
      ["What is the pulse rate?", "80", { pulse: "80" }, "pulse"],
      ["What is the RR?", "18", { respRate: "18" }, "resp"],
      ["What is the resp rate?", "18", { respRate: "18" }, "resp"],
      ["Count the respirations", "18", { respRate: "18" }, "resp"],
      ["What is the temp?", "37", { temp: "37" }, "temp"],
      ["What is the O2 sat?", "97", { spo2: "97" }, "spo2"],
      ["What is the RBS?", "6", { rbs: "6" }, "rbs"],
      ["What is the blood glucose?", "6", { rbs: "6" }, "rbs"],
    ];
    for (const [q, a, record, key] of cases) expect(compareVitals(record, [A(q, a)]).map((x) => x.key)).toEqual([key]);
  });

  it("uses the newest clear reading when she reported the same vital twice", () => {
    const r = compareVitals(RECORD_VITALS, [A("What is the pulse?", "100", "08:00"), A("What is the pulse?", "90", "09:00")]);
    expect(r[0]).toMatchObject({ reported: "90", time: "09:00" });
  });

  it("leaves out anything unclear instead of guessing", () => {
    expect(compareVitals(RECORD_VITALS, [A("What are the BP, pulse and respiratory rate?", "110/60, 90, 20")])).toEqual([]);
    expect(compareVitals(RECORD_VITALS, [A("What is the pain score?", "6")])).toEqual([]);
    expect(compareVitals(RECORD_VITALS, [A("What is the pulse?", "86 and 90")])).toEqual([]);
    expect(compareVitals(RECORD_VITALS, [A("What is the pulse?", "fast")])).toEqual([]);
    expect(compareVitals({}, [A("What is the pulse?", "90")])).toEqual([]);
    expect(compareVitals({ pulse: "n/a" }, [A("What is the pulse?", "90")])).toEqual([]);
  });

  it("reads a record value that carries a unit", () => {
    expect(compareVitals({ pulse: "112 bpm" }, [A("What is the pulse?", "112")])[0]).toMatchObject({ record: "112", differs: false });
  });

  it("copes with nothing, or nonsense", () => {
    for (const v of [undefined, null, "x", 5]) expect(compareVitals(v, [A("What is the pulse?", "90")])).toEqual([]);
    for (const v of [undefined, null, "x", {}, [null, 7]]) expect(compareVitals(RECORD_VITALS, v)).toEqual([]);
  });

  it("only reports the two readings and whether they match: no judgement of its own", () => {
    const r = compareVitals(RECORD_VITALS, [A("What is the current respiratory rate?", "23cpm")])[0];
    expect(Object.keys(r).sort()).toEqual(["differs", "key", "label", "record", "reported", "time"]);
    expect(JSON.stringify(r)).not.toMatch(/abnormal|normal|high|low|tachy|raised/i);
  });
});

describe("spotting text that quotes only the record's number", () => {
  const cmp = compareVitals(RECORD_VITALS, [A("What is the current respiratory rate?", "23cpm"), A("What is the pulse?", "112")]);
  const text = "Vital signs show mild tachycardia (Pulse 112) and tachypnea (Resp 26).";

  it("flags the vital whose record number is quoted without the nurse's", () => {
    expect(findUnreconciled([text], cmp)).toEqual(["Respiratory rate"]);
  });

  it("does not flag it when both numbers are given", () => {
    expect(findUnreconciled(["The record shows Resp 26; the nurse reported 23."], cmp)).toEqual([]);
  });

  it("does not flag a vital that is the same, or a number that is not about that vital", () => {
    expect(findUnreconciled(["Pulse 112 is on record."], cmp)).toEqual([]);
    expect(findUnreconciled(["The patient is 26 years old."], cmp)).toEqual([]);
    expect(findUnreconciled(["Weight 26 kg recorded."], cmp)).toEqual([]);
  });

  it("does not mistake a number inside a bigger one", () => {
    expect(findUnreconciled(["Respiratory rate 126 noted."], cmp)).toEqual([]);
    expect(findUnreconciled(["Respiratory rate 26.5 noted."], cmp)).toEqual([]);
  });

  it("matches a blood pressure however it is spaced", () => {
    const bp = compareVitals({ bp: "110/70" }, [A("What is the blood pressure?", "100/60")]);
    expect(findUnreconciled(["BP 110 / 70 was recorded."], bp)).toEqual(["Blood pressure"]);
    expect(findUnreconciled(["BP 110/70 on record, nurse reported 100/60."], bp)).toEqual([]);
  });

  it("treats a full stop or comma after a number as punctuation, not as part of the number", () => {
    expect(findUnreconciled(["Resp 26. The nurse reported 23."], cmp)).toEqual([]);
    expect(findUnreconciled(["Resp 26, nurse 23, noted."], cmp)).toEqual([]);
    expect(findUnreconciled(["Tachypnea (Resp 26)."], cmp)).toEqual(["Respiratory rate"]);
    expect(findUnreconciled(["Resp 26."], cmp)).toEqual(["Respiratory rate"]);
  });

  it("copes with nothing", () => {
    expect(findUnreconciled(undefined, cmp)).toEqual([]);
    expect(findUnreconciled([text], undefined)).toEqual([]);
    expect(findUnreconciled([5, null], cmp)).toEqual([]);
  });

  it("collects every piece of text in a nested result", () => {
    expect(collectStrings({ a: "x", b: [{ c: "y" }, 5, null], d: { e: ["z"] } }).sort()).toEqual(["x", "y", "z"]);
  });
});

describe("what the AI is told", () => {
  it("lists each pair, marks the ones that differ, and gives the time", () => {
    const block = vitalsBlock(compareVitals(RECORD_VITALS, [A("What is the current respiratory rate?", "23cpm"), A("What is the pulse?", "112", "09:15")]));
    expect(block).toContain("VITALS, RECORD vs NURSE-REPORTED (worked out by code, not by you)");
    expect(block).toContain("- Respiratory rate: record 26 | nurse reported 23 at 08:30 | DIFFER");
    expect(block).toContain("- Pulse: record 112 | nurse reported 112 at 09:15 | same");
  });

  it("adds nothing when nothing can be compared", () => {
    expect(vitalsBlock([])).toBe("");
    expect(vitalsBlock(undefined)).toBe("");
  });

  const extracted = { name: "TESTER", currentDiagnosis: "Post-operative", doctorsPlan: "IV fluids", medsAdministered: "x", vitals: RECORD_VITALS };
  const nurseReported = { answered: [A("What is the current respiratory rate?", "23cpm")], skipped: [] };

  it("puts the block and the rule in the specialist prompt", () => {
    const s = buildSnapshot({ extracted, filteredText: "Post-operative day 1.", nurseReported });
    const prompt = buildPrompt(s, selectLenses(s));
    expect(prompt).toContain("- Respiratory rate: record 26 | nurse reported 23 at 08:30 | DIFFER");
    expect(prompt).toContain("17. VITALS THAT DIFFER: for every vital marked DIFFER, write BOTH numbers");
    expect(prompt).toContain("Never present either one as the current value, and never quote only the record's number for it");
    expect(prompt).toContain("Do not call a vital raised, low or abnormal from numbers that differ");
  });

  it("puts no vitals block in the prompt when the nurse reported none", () => {
    const s = buildSnapshot({ extracted, filteredText: "x" });
    expect(s.vitalCompare).toEqual([]);
    expect(buildPrompt(s, selectLenses(s))).not.toContain("VITALS, RECORD vs NURSE-REPORTED");
  });
});

describe("the specialist result", () => {
  const extracted = { name: "TESTER", currentDiagnosis: "Post-operative", doctorsPlan: "IV fluids", medsAdministered: "x", vitals: RECORD_VITALS };
  const nurseReported = { answered: [A("What is the current respiratory rate?", "23cpm")], skipped: [] };
  const snap = () => buildSnapshot({ extracted, filteredText: "Post-operative day 1.", nurseReported });
  const withText = (text) => {
    const s = snap();
    const lenses = selectLenses(s);
    return normalizeSpecialistResult({ perspectives: [{ specialty: lenses[0].key, headline: text, monitoring: [{ text: "Consider re-checking", basis: [s.facts[0].id], coverage: "unknown" }] }] }, s, lenses);
  };

  it("carries the comparison, so the screen can show it", () => {
    expect(withText("x").meta.vitalCompare).toEqual([{ key: "resp", label: "Respiratory rate", record: "26", reported: "23", time: "08:30", differs: true }]);
  });

  it("flags text that quotes only the record's number for a vital that differs", () => {
    expect(withText("Tachypnea (Resp 26) is present.").meta.unreconciled).toEqual(["Respiratory rate"]);
  });

  it("does not flag text that gives both", () => {
    expect(withText("The record shows Resp 26 and the nurse reported 23.").meta.unreconciled).toEqual([]);
    expect(withText("Nothing about breathing here.").meta.unreconciled).toEqual([]);
  });

  it("reaches the screen from the route, end to end", async () => {
    const s = snap();
    const lens = selectLenses(s)[0].key;
    const reply = { perspectives: [{ specialty: lens, headline: "Mild tachycardia and tachypnea (Resp 26).", monitoring: [{ text: "Consider re-checking", basis: [s.facts[0].id], coverage: "unknown" }] }] };
    mockGroq({}, ok(JSON.stringify(reply)));
    const res = await run(specialist, { extracted, filteredText: "Post-operative day 1.", nurseReported });
    expect(res.statusCode).toBe(200);
    expect(res.json.meta.vitalCompare).toHaveLength(1);
    expect(res.json.meta.vitalCompare[0]).toMatchObject({ key: "resp", record: "26", reported: "23", differs: true });
    expect(res.json.meta.unreconciled).toEqual(["Respiratory rate"]);
  });
});

describe("on the screen", () => {
  const meta = (over) => ({ lenses: [], removed: { invalidCitations: 0, orderLikeItems: 0, invalidGaps: 0, droppedPerspectives: 0 }, ...over });
  const html = (m) => renderToStaticMarkup(createElement(SpecialistResults, { data: { perspectives: [], notice: "n", meta: meta(m), snapshot: { facts: [] } } }));
  const cmp = [
    { key: "resp", label: "Respiratory rate", record: "26", reported: "23", time: "08:30", differs: true },
    { key: "pulse", label: "Pulse", record: "112", reported: "112", time: "08:31", differs: false },
  ];

  it("shows each vital with the record's reading beside the nurse's, and says which differ", () => {
    const h = html({ vitalCompare: cmp });
    expect(h).toContain("Vitals: the record beside what you reported");
    expect(h).toContain("Respiratory rate: record 26, you reported 23 at 08:30. Different.");
    expect(h).toContain("Pulse: record 112, you reported 112 at 08:31. Same.");
    expect(h).toContain("Worked out by the app, not by the AI. It does not judge any reading.");
  });

  it("warns when text below quotes only the record's number", () => {
    const h = html({ vitalCompare: cmp, unreconciled: ["Respiratory rate"] });
    expect(h).toContain("Some text below quotes the record&#x27;s Respiratory rate without your reading. Read the two readings above first.");
    expect(html({ vitalCompare: cmp, unreconciled: ["Respiratory rate", "Pulse"] })).toContain("Respiratory rate, Pulse without your reading");
  });

  it("shows nothing about vitals when nothing could be compared", () => {
    for (const m of [{}, { vitalCompare: [] }, { vitalCompare: [], unreconciled: [] }]) {
      const h = html(m);
      expect(h).not.toContain("Vitals: the record beside");
      expect(h).not.toContain("quotes the record");
    }
  });

  it("is wired into the section file", () => {
    const section = readFileSync("src/components/SpecialistSection.tsx", "utf8");
    expect(section).toContain("data.meta?.vitalCompare && data.meta.vitalCompare.length > 0");
    expect(section).toContain("data.meta?.unreconciled && data.meta.unreconciled.length > 0");
  });
});
