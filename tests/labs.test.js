import { describe, expect, it } from "vitest";
import { labLine, labsForClient, labsForPrompt, readLabs } from "../api/_labs.js";

// Everything here is invented. No real patient, no real record.
const FURNITURE = ["12/17/26, 11:30 AM Medikal HMS", "https://example.invalid/nursing/patient/0/medical-records"];
const HEADER = "INVESTIGATIONRESULTREFERENCE RANGE";

const card = (when, rows) => [`Lab${when}`, HEADER, ...rows];
const MEDIKAL = [
  ...FURNITURE,
  ...card("Thu, Dec 17, 2026, 11:27 AM", [
    "Creatinine", "184.9 \u00b5mol/L", "62 - 115",
    "Sodium (Na+)", "140.2 mmol/L", "135 - 145",
    "Potassium (K+)", "4.0 mmol/L", "3.5 - 5.1",
    "Chloride (Cl-)", "9.3 mmol/L", "98 - 107",
    "eGFR", "33 mL/min/1.73m", ">90",
    "Urea", "9.7 mmol/L", "2.5 - 7.5",
    "EUCR", "Pending",
    "STAFF MEMBER", "ESTHER FAKENURSE",
  ]),
  ...FURNITURE,
  ...card("Thu, Dec 17, 2026, 11:24 AM", [
    "LIVER FUNCTION TEST",
    "Albumin", "27.3 g/L", "35 - 50",
    "Direct Bilirubin", "2.48 mg/dL", "UP TO 0.3",
  ]),
  "NursingThu, Dec 17, 2026, 11:20 AM",
  "BP: 120/80mmHg",
].join("\n");

const read = (text, opts = { dateOrder: "mdy" }) => readLabs(text, opts);
const byTest = (labs, name) => labs.find((l) => l.test === name);

describe("readLabs: the three-line lab card", () => {
  const { labs, coverage } = read(MEDIKAL);

  it("reads every result with its value, unit and printed range exactly as printed", () => {
    expect(labs).toHaveLength(9);
    const cr = byTest(labs, "Creatinine");
    expect(cr).toMatchObject({ value: "184.9", unit: "\u00b5mol/L", printedRange: "62 - 115", status: "result", number: 184.9 });
    expect(byTest(labs, "Sodium (Na+)")).toMatchObject({ value: "140.2", unit: "mmol/L", printedRange: "135 - 145" });
    expect(byTest(labs, "eGFR")).toMatchObject({ value: "33", unit: "mL/min/1.73m", printedRange: ">90" });
    expect(byTest(labs, "Direct Bilirubin")).toMatchObject({ value: "2.48", unit: "mg/dL", printedRange: "UP TO 0.3" });
  });

  it("shows a result that does not fit its printed range exactly as printed, and corrects nothing", () => {
    // 9.3 mmol/L chloride next to a printed range of 98 - 107 looks like a typing error in the source.
    // The app copies it. It does not fix it and does not call it high or low.
    const cl = byTest(labs, "Chloride (Cl-)");
    expect(cl.value).toBe("9.3");
    expect(cl.printedRange).toBe("98 - 107");
    expect(cl.printedFlag).toBeNull();
  });

  it("takes the date and time from the header of its own card, and keeps two cards apart", () => {
    expect(byTest(labs, "Creatinine").at).toMatchObject({ date: "2026-12-17", time: "11:27", from: "card_header" });
    expect(byTest(labs, "Albumin").at).toMatchObject({ date: "2026-12-17", time: "11:24", from: "card_header" });
    expect(coverage.cards).toBe(2);
  });

  it("lists the newest card first", () => {
    expect(labs[0].at.time).toBe("11:27");
    expect(labs[labs.length - 1].at.time).toBe("11:24");
  });

  it("keeps Pending as pending: no value, never a number", () => {
    const p = byTest(labs, "EUCR");
    expect(p.status).toBe("pending");
    expect(p.number).toBeNull();
    expect(p.unit).toBeNull();
    expect(p.printedRange).toBeNull();
    expect(coverage.pending).toBe(1);
    expect(coverage.results).toBe(8);
  });

  it("is not fooled by the staff member's name under a card", () => {
    expect(labs.map((l) => l.test).join("|")).not.toMatch(/ESTHER|FAKENURSE|STAFF/);
  });

  it("uses a panel title as the panel, not as a test", () => {
    expect(byTest(labs, "Albumin").panel).toBe("LIVER FUNCTION TEST");
    expect(labs.find((l) => l.test === "LIVER FUNCTION TEST")).toBeUndefined();
  });

  it("ignores the browser's page header and web address, so they are never taken as a date", () => {
    expect(labs.every((l) => l.at.date === "2026-12-17")).toBe(true);
    expect(labs.some((l) => /medikal|https/i.test(l.test))).toBe(false);
  });

  it("stops at the next card: vitals under a nursing card are not labs", () => {
    expect(labs.some((l) => /BP|mmHg|120/.test(l.test + l.value))).toBe(false);
  });

  it("counts nothing as unread when every result was read", () => {
    expect(coverage.labLikeLinesNotRead).toBe(0);
    expect(coverage.unpairedLines).toBe(0);
  });
});

describe("readLabs: it copies and never judges", () => {
  it("sets no flag unless the lab printed one", () => {
    const { labs } = read(MEDIKAL);
    expect(labs.every((l) => l.printedFlag === null)).toBe(true);
  });

  it("keeps a flag the lab printed, and only that", () => {
    const text = card("Thu, Dec 17, 2026, 11:27 AM", ["Potassium (K+)", "6.1 mmol/L H", "3.5 - 5.1", "Sodium (Na+)", "140 mmol/L", "135 - 145"]).join("\n");
    const { labs } = read(text);
    expect(byTest(labs, "Potassium (K+)")).toMatchObject({ value: "6.1", unit: "mmol/L", printedFlag: "H" });
    expect(byTest(labs, "Sodium (Na+)").printedFlag).toBeNull();
  });

  it("does not take a single letter unit for a flag", () => {
    const text = card("Thu, Dec 17, 2026, 11:27 AM", ["Volume", "5 L", "4 - 6"]).join("\n");
    const { labs } = read(text);
    expect(byTest(labs, "Volume")).toMatchObject({ value: "5", unit: "L", printedFlag: null });
  });

  it("invents no range when none was printed", () => {
    const text = card("Thu, Dec 17, 2026, 11:27 AM", ["Lactate", "3.1 mmol/L"]).join("\n");
    const { labs, coverage } = read(text);
    expect(labs[0].printedRange).toBeNull();
    expect(coverage.withoutPrintedRange).toBe(1);
    expect(labLine(labs[0])).toContain("no reference range printed");
  });

  it("keeps a comparator value as printed", () => {
    const text = card("Thu, Dec 17, 2026, 11:27 AM", ["Troponin", "<0.01 ng/mL", "UP TO 0.04"]).join("\n");
    const { labs } = read(text);
    expect(labs[0].value).toBe("<0.01");
    expect(labs[0].unit).toBe("ng/mL");
  });

  it("shows N/A and Not done as printed, never as a value or as normal", () => {
    const text = card("Thu, Dec 17, 2026, 11:27 AM", ["Culture", "N/A", "Widal H", "Not done"]).join("\n");
    const { labs } = read(text);
    expect(byTest(labs, "Culture")).toMatchObject({ status: "text", value: "N/A", number: null });
    expect(byTest(labs, "Widal H")).toMatchObject({ status: "text", value: "Not done" });
  });

  it("keeps a qualitative result as printed text", () => {
    const text = card("Thu, Dec 17, 2026, 11:27 AM", ["Malaria parasite", "Positive (++)", "Urine protein", "Negative"]).join("\n");
    const { labs } = read(text);
    expect(byTest(labs, "Malaria parasite")).toMatchObject({ status: "text", value: "Positive (++)", number: null });
    expect(byTest(labs, "Urine protein")).toMatchObject({ status: "text", value: "Negative" });
  });

  it("never writes the words normal, abnormal, high or low into a result line it built", () => {
    const { labs } = read(MEDIKAL);
    for (const l of labs) expect(labLine(l)).not.toMatch(/\b(abnormal|normal|elevated|raised|critical|high|low)\b/i);
  });
});

describe("readLabs: dates are never guessed", () => {
  it("gives no date to rows in a bare Laboratory section", () => {
    const text = ["Laboratory", "Creatinine", "88 \u00b5mol/L", "62 - 115"].join("\n");
    const { labs, coverage } = read(text);
    expect(labs).toHaveLength(1);
    expect(labs[0].at).toEqual({ date: null, time: null, dateText: null, from: null });
    expect(coverage.sectionHeadings).toBe(1);
  });

  it("does not borrow a date from a note or a vital above the section", () => {
    const text = ["NursingThu, Dec 17, 2026, 11:20 AM", "BP: 120/80mmHg", "Laboratory", "Urea", "5.0 mmol/L", "2.5 - 7.5"].join("\n");
    const { labs } = read(text);
    expect(labs[0].at.date).toBeNull();
  });

  it("does not carry a card's date into a later bare Laboratory section", () => {
    const text = [
      ...card("Thu, Dec 17, 2026, 11:27 AM", ["Creatinine", "90 \u00b5mol/L", "62 - 115"]),
      "Laboratory",
      "Sodium (Na+)", "140 mmol/L", "135 - 145",
    ].join("\n");
    const { labs } = read(text);
    expect(byTest(labs, "Creatinine").at.date).toBe("2026-12-17");
    expect(byTest(labs, "Sodium (Na+)").at).toEqual({ date: null, time: null, dateText: null, from: null });
  });

  it("counts a card whose header has no readable date", () => {
    const text = ["Laboratory 99/99/9999 10:00", "Urea", "5.0 mmol/L", "2.5 - 7.5"].join("\n");
    const { labs, coverage } = read(text);
    expect(labs[0].at.date).toBeNull();
    expect(coverage.cardsWithoutDate).toBe(1);
  });

  it("puts undated results after dated ones", () => {
    const text = ["Laboratory", "Urea", "5.0 mmol/L", ...card("Thu, Dec 17, 2026, 11:27 AM", ["Creatinine", "90 \u00b5mol/L", "62 - 115"])].join("\n");
    const { labs } = read(text);
    expect(labs.map((l) => l.test)).toEqual(["Creatinine", "Urea"]);
  });

  it("reads a numeric card header using the date order it is given", () => {
    const text = ["Laboratory 03/04/2026 09:15", "Urea", "5.0 mmol/L"].join("\n");
    expect(read(text, { dateOrder: "dmy" }).labs[0].at).toMatchObject({ date: "2026-04-03", time: "09:15" });
    expect(read(text, { dateOrder: "mdy" }).labs[0].at).toMatchObject({ date: "2026-03-04", time: "09:15" });
    // with no way to tell, no date is claimed
    expect(read(text, { dateOrder: "strict" }).labs[0].at.date).toBeNull();
  });
});

describe("readLabs: other layouts", () => {
  it("reads a row printed on one line", () => {
    const text = ["Laboratory", "Haemoglobin 9.8 g/dL 12 - 16", "Platelets 140 x10^9/L 150 - 400 L"].join("\n");
    const { labs } = read(text);
    expect(byTest(labs, "Haemoglobin")).toMatchObject({ value: "9.8", unit: "g/dL", printedRange: "12 - 16", printedFlag: null });
    expect(byTest(labs, "Platelets")).toMatchObject({ value: "140", unit: "x10^9/L", printedRange: "150 - 400", printedFlag: "L" });
  });

  it("leaves a one-line row with a trailing date unread and counts it, rather than dating it by guess", () => {
    const text = ["Laboratory", "Urea 5.0 mmol/L 2.5 - 7.5 on 03/12/2026 08:00"].join("\n");
    const { labs, coverage } = read(text);
    expect(labs).toHaveLength(0);
    expect(coverage.unpairedLines + coverage.labLikeLinesNotRead).toBeGreaterThan(0);
  });

  it("reads nothing from a record with no lab heading and no lab card, and says so", () => {
    const text = ["Ass: pneumonia", "BP: 120/80mmHg", "Sodium 140 mmol/L"].join("\n");
    const { labs, coverage } = read(text);
    expect(labs).toHaveLength(0);
    // the line looks like a lab result, so it is counted rather than hidden
    expect(coverage.labLikeLinesNotRead).toBe(1);
  });

  it("returns empty and zero counts for empty input", () => {
    const { labs, coverage } = read("");
    expect(labs).toEqual([]);
    expect(coverage.cards).toBe(0);
    expect(coverage.labLikeLinesNotRead).toBe(0);
  });
});

describe("readLabs: misses are counted, not hidden", () => {
  it("counts an unpaired line inside a lab card", () => {
    const text = card("Thu, Dec 17, 2026, 11:27 AM", ["Creatinine", "184.9 \u00b5mol/L", "62 - 115", "Orphan test name here"]).join("\n");
    const { labs, coverage } = read(text);
    expect(labs).toHaveLength(1);
    expect(coverage.unpairedLines).toBe(1);
  });

  it("counts lines that look like lab results but were outside any lab block", () => {
    const text = ["Sodium 141 mmol/L", ...card("Thu, Dec 17, 2026, 11:27 AM", ["Urea", "5.0 mmol/L", "2.5 - 7.5"])].join("\n");
    const { coverage, unreadLabLines } = read(text);
    expect(coverage.labLikeLinesNotRead).toBe(1);
    expect(unreadLabLines).toEqual(["Sodium 141 mmol/L"]);
  });

  it("does not count a vital sign line as a lab, even when its unit is a lab unit", () => {
    const { coverage } = read("SP02: 97%\nRR: 22cpm\nRBS: 6.1 mmol/L");
    expect(coverage.labLikeLinesNotRead).toBe(0);
    // while the same value without a vital name IS counted
    expect(read("Sodium 6.1 mmol/L").coverage.labLikeLinesNotRead).toBe(1);
  });

  it("drops an exact repeat of one result and says how many", () => {
    const rows = ["Urea", "5.0 mmol/L", "2.5 - 7.5"];
    const text = [...card("Thu, Dec 17, 2026, 11:27 AM", rows), ...card("Thu, Dec 17, 2026, 11:27 AM", rows)].join("\n");
    const { labs, coverage } = read(text);
    expect(labs).toHaveLength(1);
    expect(coverage.duplicatesDropped).toBe(1);
  });

  it("keeps the same test at two different times", () => {
    const rows = ["Urea", "5.0 mmol/L", "2.5 - 7.5"];
    const text = [...card("Thu, Dec 17, 2026, 11:27 AM", rows), ...card("Thu, Dec 17, 2026, 08:00 AM", rows)].join("\n");
    expect(read(text).labs).toHaveLength(2);
  });

  it("treats page numbers as furniture only when they count up through one total", () => {
    const withPages = [...card("Thu, Dec 17, 2026, 11:27 AM", ["Urea", "5.0 mmol/L", "2.5 - 7.5"]), "1/3", "2/3", "3/3"].join("\n");
    expect(read(withPages).coverage.unpairedLines).toBe(0);
    // a lone "1/8" is not a page number, so it is not thrown away silently: the lines around it are counted as unread
    const lone = card("Thu, Dec 17, 2026, 11:27 AM", ["Widal O", "1/8", "Negative"]).join("\n");
    const out = read(lone);
    expect(out.labs).toHaveLength(0);
    expect(out.coverage.unpairedLines).toBeGreaterThan(0);
  });

  it("gives the same answer every time", () => {
    expect(read(MEDIKAL)).toEqual(read(MEDIKAL));
  });
});

describe("labsForPrompt: the text the AI routes read", () => {
  const { labs } = read(MEDIKAL);

  it("lists every lab on its own line with its date, value, unit and the lab's range", () => {
    const text = labsForPrompt(labs);
    expect(text).toContain("2026-12-17 11:27 | Creatinine: 184.9 \u00b5mol/L | reference range printed by the lab: 62 - 115");
    expect(text).toContain("2026-12-17 11:24 | Albumin: 27.3 g/L | reference range printed by the lab: 35 - 50");
    expect(text).toContain("EUCR: Pending (no result yet)");
  });

  it("tells the AI that Handova made no judgement and that missing is unknown", () => {
    const text = labsForPrompt(labs);
    expect(text).toMatch(/NOT judged any result normal or abnormal/);
    expect(text).toMatch(/unknown, not normal/);
    expect(text).toMatch(/Pending means not resulted yet, never normal/);
  });

  it("leaves a staff name and the patient out", () => {
    expect(labsForPrompt(labs)).not.toMatch(/ESTHER|FAKENURSE/);
  });

  it("says how many were left out when it has to cap the list", () => {
    const many = Array.from({ length: 70 }, (_, n) => ({
      id: `L${n}`, test: `Test ${n}`, value: String(n), unit: "u", status: "result", printedRange: null, printedFlag: null,
      at: { date: "2026-12-17", time: "10:00" },
    }));
    const text = labsForPrompt(many, 50);
    expect(text).toContain("(20 older lab results were read but are not listed here.)");
    expect(text).toContain("Test 49");
    expect(text).not.toContain("Test 50:");
  });

  it("returns nothing when there are no labs, so no empty block is sent", () => {
    expect(labsForPrompt([])).toBe("");
  });
});

describe("labsForClient: what the app receives", () => {
  it("sends the fields the screen needs and no source line text", () => {
    const sent = labsForClient(read(MEDIKAL).labs);
    expect(Object.keys(sent[0]).sort()).toEqual(["at", "id", "printedFlag", "printedRange", "status", "test", "unit", "value"]);
    expect(JSON.stringify(sent)).not.toMatch(/ESTHER|source/);
  });
});
