import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readLabsPayload, readLabsCoverage, readReadingCoverage } from "../src/utils/emrExtract.ts";
import { LabResultsPanel, ReadingCutNotice, formatLabDate, groupLabs } from "../src/components/LabResults.tsx";

// All invented.
const lab = (over) => ({
  id: "L1", test: "Creatinine", value: "184.9", unit: "\u00b5mol/L", status: "result",
  printedRange: "62 - 115", printedFlag: null, at: { date: "2026-12-17", time: "11:27" }, ...over,
});
const COVERAGE = { cards: 1, cardsWithoutDate: 0, results: 1, pending: 0, withPrintedRange: 1, withoutPrintedRange: 0, unpairedLines: 0, duplicatesDropped: 0, labLikeLinesNotRead: 0, truncated: false };
const html = (props) => renderToStaticMarkup(createElement(LabResultsPanel, props));

describe("formatLabDate", () => {
  it("writes a date without any time zone shift", () => {
    expect(formatLabDate("2026-12-17")).toBe("17 Dec 2026");
    expect(formatLabDate("2026-01-05")).toBe("5 Jan 2026");
  });
  it("says the date was not printed when there is none", () => {
    expect(formatLabDate(null)).toBe("Date not printed");
    expect(formatLabDate("garbage")).toBe("Date not printed");
  });
});

describe("groupLabs", () => {
  it("groups results that share a date and time, keeping the order given", () => {
    const labs = [lab({ id: "L1" }), lab({ id: "L2", test: "Urea" }), lab({ id: "L3", test: "Albumin", at: { date: "2026-12-17", time: "11:24" } })];
    const g = groupLabs(labs);
    expect(g.map((x) => x.heading)).toEqual(["17 Dec 2026, 11:27", "17 Dec 2026, 11:24"]);
    expect(g[0].labs).toHaveLength(2);
  });
  it("puts results with no printed date in their own group", () => {
    const g = groupLabs([lab({ at: { date: null, time: null } })]);
    expect(g[0].heading).toBe("Date not printed");
  });
});

describe("LabResultsPanel", () => {
  it("shows how many labs were read, so a miss is visible", () => {
    const out = html({ labs: [lab(), lab({ id: "L2", test: "Urea", value: "9.7", unit: "mmol/L", printedRange: "2.5 - 7.5" })], coverage: COVERAGE });
    expect(out).toContain("Lab results the app read: 2");
  });

  it("shows each result as printed: test, value, unit and the lab's range", () => {
    const out = html({ labs: [lab()], coverage: COVERAGE });
    expect(out).toContain("Creatinine");
    expect(out).toContain("184.9");
    expect(out).toContain("mol/L");
    expect(out).toContain("Range printed by the lab: 62 - 115");
  });

  it("never shows a normal or abnormal verdict of its own", () => {
    const out = html({ labs: [lab()], coverage: COVERAGE });
    expect(out.replace(/Handova does not judge a result normal or abnormal\./, "")).not.toMatch(/\b(abnormal|elevated|raised|critical|high|low)\b/i);
  });

  it("shows a lab flag only when the lab printed one", () => {
    expect(html({ labs: [lab()], coverage: COVERAGE })).not.toContain("Lab flag");
    expect(html({ labs: [lab({ printedFlag: "H" })], coverage: COVERAGE })).toContain("Lab flag: H");
  });

  it("shows Pending as pending, with no value and no range", () => {
    const out = html({ labs: [lab({ test: "EUCR", value: "Pending", unit: null, status: "pending", printedRange: null })], coverage: COVERAGE });
    expect(out).toContain("Pending, no result yet");
    expect(out).toContain("1 pending");
    expect(out).not.toContain("Range printed by the lab");
    expect(out).not.toContain("No range printed");
  });

  it("says when no range was printed instead of leaving it blank", () => {
    expect(html({ labs: [lab({ printedRange: null })], coverage: COVERAGE })).toContain("No range printed");
  });

  it("says plainly when no labs were read, and that this does not mean none were done", () => {
    const out = html({ labs: [], coverage: { ...COVERAGE, results: 0 } });
    expect(out).toContain("Lab results the app read: 0");
    expect(out).toContain("does not mean none were done");
  });

  it("warns when lines look like lab results but could not be read", () => {
    const out = html({ labs: [lab()], coverage: { ...COVERAGE, labLikeLinesNotRead: 3 } });
    expect(out).toContain("3 lines look like lab results but could not be read");
    expect(html({ labs: [lab()], coverage: { ...COVERAGE, labLikeLinesNotRead: 1 } })).toContain("1 line looks like lab results");
  });

  it("warns when there were more labs than could be listed", () => {
    expect(html({ labs: [lab()], coverage: { ...COVERAGE, truncated: true } })).toContain("More lab results were found than can be listed");
  });

  it("says a test that is not listed is unknown, not normal", () => {
    expect(html({ labs: [lab()], coverage: COVERAGE })).toContain("unknown, not normal");
  });

  it("shows nothing about labs for typed text, where labs were never read", () => {
    expect(html({ labs: undefined })).toBe("");
  });

  it("contains no emoji or all-caps styling", () => {
    const out = html({ labs: [lab({ printedFlag: "H" })], coverage: COVERAGE, reading: { rawChars: 50000, charsUsed: 18000, charsCut: 32000, linesMatched: 120, linesKept: 80, linesDropped: 40, cut: true } });
    expect(out).not.toMatch(/\p{Extended_Pictographic}/u);
    expect(out).not.toMatch(/\buppercase\b|\btracking-/);
  });
});

describe("ReadingCutNotice", () => {
  const READING = { rawChars: 50000, charsUsed: 18000, charsCut: 32000, linesMatched: 120, linesKept: 80, linesDropped: 40, cut: true };
  const notice = (reading) => renderToStaticMarkup(createElement(ReadingCutNotice, { reading }));

  it("says out loud that the record was cut, with the numbers", () => {
    const out = notice(READING);
    expect(out).toContain("The record was cut when it was read");
    expect(out).toContain("40 relevant lines were left out");
    expect(out).toContain("80 of 120 kept");
    expect(out).toContain("32,000 characters");
    expect(out).toContain("unknown, not normal");
  });

  it("says nothing when nothing was cut", () => {
    expect(notice({ ...READING, charsCut: 0, linesDropped: 0, cut: false })).toBe("");
    expect(notice(undefined)).toBe("");
  });

  it("is shown above the lab list when labs were read", () => {
    const out = html({ labs: [lab()], coverage: COVERAGE, reading: READING });
    expect(out.indexOf("The record was cut")).toBeGreaterThan(-1);
    expect(out.indexOf("The record was cut")).toBeLessThan(out.indexOf("Lab results the app read"));
  });

  it("is shown even when no labs list exists (typed text)", () => {
    expect(html({ labs: undefined, reading: READING })).toContain("The record was cut");
  });
});

describe("wiring", () => {
  const planner = readFileSync(new URL("../src/components/ShiftPlanner.tsx", import.meta.url), "utf8");
  const client = readFileSync(new URL("../src/utils/emrExtract.ts", import.meta.url), "utf8");

  it("shows the lab panel on the patient card, fed by what the server sent", () => {
    expect(planner).toContain("<LabResultsPanel labs={patient.extracted.labs} coverage={patient.extracted.labsCoverage} reading={patient.extracted.reading} />");
  });

  it("passes the labs through for PDFs and photos, and for nothing else", () => {
    expect(client.match(/labs: readLabsPayload\(data\.labs\)/g)).toHaveLength(2);
    expect(client.match(/reading: readReadingCoverage\(data\.reading\)/g)).toHaveLength(2);
  });
});

describe("the client accepts only what has the expected shape", () => {
  it("drops lab entries without a test and a value, and drops a non-list", () => {
    expect(readLabsPayload([{ test: "Urea", value: "5" }, { test: "x" }, null, "junk", { value: "1" }])).toEqual([{ test: "Urea", value: "5" }]);
    expect(readLabsPayload("nope")).toBeUndefined();
    expect(readLabsPayload(undefined)).toBeUndefined();
  });
  it("drops coverage objects that are not the right shape", () => {
    expect(readLabsCoverage({ results: 3 })).toEqual({ results: 3 });
    expect(readLabsCoverage({})).toBeUndefined();
    expect(readReadingCoverage({ rawChars: 10, cut: false })).toEqual({ rawChars: 10, cut: false });
    expect(readReadingCoverage({ rawChars: "10", cut: false })).toBeUndefined();
  });
});
