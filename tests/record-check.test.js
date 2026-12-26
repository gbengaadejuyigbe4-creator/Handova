import { describe, expect, it } from "vitest";
import { checkText, maskLayout, maskShape } from "../tools/record-check.mjs";

// All names and values are invented.
describe("record-check masks what it prints", () => {
  it("leaves no letter or digit in a shape", () => {
    const shape = maskShape("Patient Name: Ngozi Testpatient BP: 120/80 on 12/03/2026");
    expect(shape).not.toMatch(/[A-WYZa-wyz]/); // only the mask letters X and x remain
    expect(shape).not.toMatch(/[0-8]/);        // only 9 remains
    expect(shape).not.toMatch(/Ngozi|Testpatient|120/);
  });

  it("collapses long words so word length reveals little", () => {
    expect(maskShape("Testpatient")).toBe("Xxxxx");
  });

  it("reports counts and shapes of what it could not read, never the text", () => {
    const text = [
      "vitalsigns",
      "12/03/2026 2:30 pm",
      "BP: 120/80 pulse: 80",
      "Pulse - eighty, BP one twenty over eighty",
      "Seen on 32/13/2026 by Dr Fakedoctor",
    ].join("\n");
    const out = checkText(text);
    expect(out.observations).toBe(2);
    expect(out.byLabel).toEqual({ bp: 1, pulse: 1 });
    expect(out.shapesOfDateLinesNotRead.length).toBe(1);
    const printed = JSON.stringify(out);
    expect(printed).not.toMatch(/Fakedoctor|eighty|twenty/);
  });
});

describe("record-check layout view", () => {
  it("keeps field names and masks everything else", () => {
    const out = maskLayout("Nurse Ngozi Testpatient   BP: 120/80   Tab Paracetamol 1g");
    expect(out).toContain("Nurse");
    expect(out).toContain("BP");
    expect(out).toContain("Tab");
    expect(out).not.toMatch(/Ngozi|Testpatient|Paracetamol|120|80/);
  });

  it("shows section headings and layout in order, with repeated lines folded", () => {
    const text = ["vitalsigns", "12/03/26 08:15 am", "BP: 150/95", "BP: 150/95", "BP: 150/95", "Drug admin"].join("\n");
    const { layout } = checkText(text);
    expect(layout[0]).toBe("vitalsigns");
    expect(layout.some((l) => /\(x3\)/.test(l))).toBe(true);
    expect(layout[layout.length - 1]).toBe("Drug admin");
  });

  it("never prints a name or a drug in the whole report", () => {
    const text = "Patient Name: Ngozi Testpatient\nTab Paracetamol 1g\nDr Adewale Fakedoctor\nBP: 120/80";
    const printed = JSON.stringify(checkText(text));
    expect(printed).not.toMatch(/Ngozi|Testpatient|Paracetamol|Adewale|Fakedoctor/);
  });
});

describe("record-check lab report", () => {
  const text = [
    "Some other line 4.5 mmol/L", // outside any lab card, so it cannot be paired and must be counted
    "LabThu, Dec 17, 2026, 11:27 AM", "Creatinine", "184.9 \u00b5mol/L", "62 - 115", "EUCR", "Pending",
  ].join("\n");

  it("counts the labs it read and the lines that look like labs but were not read", () => {
    const { labs } = checkText(text);
    expect(labs).toMatchObject({ read: 2, pending: 1, withPrintedRange: 1, cards: 1, labLikeLinesNotRead: 1 });
  });

  it("prints only the shape of a lab line it could not read, never a test name or a value", () => {
    const printed = JSON.stringify(checkText(text));
    expect(printed).not.toMatch(/Creatinine|EUCR|184|4\.5|Some other/);
    expect(checkText(text).labs.shapesOfLabLinesNotRead).toEqual(["Xxxx xxxx xxxx 9.9 xxxx/X"]);
  });
});
