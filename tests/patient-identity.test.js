import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import handler from "../api/extract-emr.js";
import {
  buildIdentityContext,
  checkPatientName,
  findClinicianNames,
  findPatientNameCandidate,
  isClinicianName,
} from "../api/_patientIdentity.js";
import { fixtureBase64, makeReq, makeRes, mockGroq, ok } from "./helpers.js";

// Every name below is invented. No real patient or clinician.
const RECORD = [
  "SYNTHETIC TEST RECORD",
  "Patient Name: Ngozi Testpatient   Age: 34 years   Sex: Female",
  "Consultation seen by: Dr Adewale Fakedoctor",
  "Reviewed by Dr. Bisi Notreal, Consultant Physician",
  "Ass: severe malaria",
].join("\n");

describe("finding the patient name", () => {
  it("reads a labelled patient name and stops before the next field", () => {
    expect(findPatientNameCandidate(RECORD)).toBe("Ngozi Testpatient");
  });

  it("accepts a bare Name label only near the top of the record", () => {
    expect(findPatientNameCandidate("Name: Chidi Fakename\nAss: malaria")).toBe("Chidi Fakename");
    const far = Array(60).fill("Plan: continue IV fluids").join("\n") + "\nName: Late Name";
    expect(findPatientNameCandidate(far)).toBe("");
  });

  it("does not take a doctor's or relative's labelled name", () => {
    expect(findPatientNameCandidate("Doctor Name: Adewale Fakedoctor")).toBe("");
    expect(findPatientNameCandidate("Name: Dr Adewale Fakedoctor")).toBe("");
    expect(findPatientNameCandidate("Next of kin: Mary Fakename")).toBe("");
  });

  it("returns empty when nothing is labelled, and never guesses", () => {
    expect(findPatientNameCandidate("Ass: malaria\nPlan: IV artesunate")).toBe("");
  });
});

describe("finding clinician names", () => {
  it("collects names after a title and after a 'seen by' label", () => {
    const names = findClinicianNames(RECORD);
    expect(names).toContain("Adewale Fakedoctor");
    expect(names).toContain("Bisi Notreal");
  });

  it("does not swallow ordinary words or the job title that follows", () => {
    const names = findClinicianNames("Dr Obi reviewed the patient\nDr. Bisi Notreal, Consultant Physician");
    expect(names).toContain("Obi");
    expect(names.join(" ")).not.toMatch(/reviewed|physician|consultant/i);
  });
});

describe("checking the AI's answer", () => {
  it("replaces a doctor named as the patient with the labelled patient", () => {
    expect(checkPatientName("ADEWALE FAKEDOCTOR", RECORD)).toEqual({ name: "NGOZI TESTPATIENT", nameCheck: "replaced" });
  });

  it("catches the doctor even when the order or title differs", () => {
    expect(checkPatientName("Dr Fakedoctor Adewale", RECORD).nameCheck).toBe("replaced");
  });

  it("leaves the name empty when it is a doctor and no patient name is labelled", () => {
    const noLabel = "Consultation seen by: Dr Adewale Fakedoctor\nAss: malaria";
    expect(checkPatientName("ADEWALE FAKEDOCTOR", noLabel)).toEqual({ name: "", nameCheck: "removed_clinician" });
  });

  it("fills an empty name from the label", () => {
    expect(checkPatientName("", RECORD)).toEqual({ name: "NGOZI TESTPATIENT", nameCheck: "from_label" });
  });

  it("reports not_found when there is nothing to go on", () => {
    expect(checkPatientName("", "Ass: malaria")).toEqual({ name: "", nameCheck: "not_found" });
  });

  it("keeps the AI's name when nothing contradicts it", () => {
    expect(checkPatientName("NGOZI TESTPATIENT", RECORD)).toEqual({ name: "NGOZI TESTPATIENT", nameCheck: "ok" });
    expect(checkPatientName("SOME OTHER PATIENT", "Ass: malaria")).toEqual({ name: "SOME OTHER PATIENT", nameCheck: "ok" });
  });

  it("prefers the labelled name when the AI's name is unrelated to it", () => {
    expect(checkPatientName("UNRELATED PERSON", RECORD)).toEqual({ name: "NGOZI TESTPATIENT", nameCheck: "differs_from_label" });
  });

  it("does not blank a patient who only shares a surname with a doctor", () => {
    expect(checkPatientName("MARY OBI", "Dr Obi reviewed the patient").nameCheck).toBe("ok");
    expect(isClinicianName("OBI", ["Obi"])).toBe(true);
    expect(isClinicianName("MARY OBI", ["Obi"])).toBe(false);
  });
});

describe("the prompt block", () => {
  it("labels the patient name and lists clinicians as staff", () => {
    const block = buildIdentityContext(RECORD);
    expect(block).toContain("[PATIENT NAME as labelled in the record]: Ngozi Testpatient");
    expect(block).toMatch(/\[CLINICIAN NAMES[^\]]*NEVER the patient\][\s\S]*Adewale Fakedoctor/);
  });
});

describe("extract-emr end to end (synthetic PDF)", () => {
  const run = async (body) => {
    const res = makeRes();
    await handler(makeReq(body), res);
    return res;
  };
  const pdf = () => ({ document: { data: fixtureBase64("names.pdf"), mediaType: "application/pdf" } });
  const aiSays = (name) => ok(JSON.stringify({ name, currentDiagnosis: "Malaria", summary: "Synthetic." }));
  const nameOf = (res) => JSON.parse(res.json.choices[0].message.content);

  it("gives the AI the patient header and the clinician list", async () => {
    const { calls } = mockGroq({}, aiSays("NGOZI TESTPATIENT"));
    await run(pdf());
    const prompt = calls[0].messages[0].content;
    expect(prompt).toContain("Ngozi Testpatient");
    expect(prompt).toMatch(/CLINICIAN NAMES/);
    expect(prompt).toContain("Adewale Fakedoctor");
  });

  it("corrects the old bug: a doctor returned as the patient", async () => {
    mockGroq({}, aiSays("ADEWALE FAKEDOCTOR"));
    const out = nameOf(await run(pdf()));
    expect(out.name).toBe("NGOZI TESTPATIENT");
    expect(out.nameCheck).toBe("replaced");
  });

  it("fills a name the AI left empty", async () => {
    mockGroq({}, aiSays(""));
    const out = nameOf(await run(pdf()));
    expect(out.name).toBe("NGOZI TESTPATIENT");
    expect(out.nameCheck).toBe("from_label");
  });

  it("keeps the header block out of the text returned to the app", async () => {
    mockGroq({}, aiSays("NGOZI TESTPATIENT"));
    const res = await run(pdf());
    expect(res.json.filteredText).not.toContain("PATIENT HEADER");
    expect(res.json.filteredText).not.toContain("Ngozi Testpatient");
  });

  it("also guards the typed-notes path", async () => {
    mockGroq({}, aiSays("BISI NOTREAL"));
    const res = await run({ rawText: "Synthetic note: reviewed by Dr. Bisi Notreal, BP 120/80, pulse 88, on IV artesunate." });
    const out = nameOf(res);
    expect(out.name).toBe("");
    expect(out.nameCheck).toBe("removed_clinician");
  });
});

// ---- the Settings panel must float over the page -------------------------------------------------
// It once used class names that had no CSS behind them, so it rendered as ordinary content
// underneath the landing page instead of as a window on top.
describe("overlay styling", () => {
  const walk = (dir) =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
  const css = walk("src").filter((f) => f.endsWith(".css")).map((f) => readFileSync(f, "utf8")).join("\n");

  it("every custom overlay, modal or panel class used in a component has CSS behind it", () => {
    const missing = [];
    for (const f of walk("src").filter((x) => x.endsWith(".tsx"))) {
      for (const m of readFileSync(f, "utf8").matchAll(/className="([^"]*)"/g)) {
        for (const c of m[1].split(/\s+/)) {
          if (/^[a-z0-9]+(?:-[a-z0-9]+)*-(?:overlay|modal|panel)$/.test(c) && !css.includes(`.${c}`)) missing.push(`${f}: ${c}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("the Settings panel is a fixed window over the page", () => {
    const src = readFileSync("src/components/SettingsPanel.tsx", "utf8");
    expect(src).toMatch(/className="fixed inset-0 [^"]*"[^>]*role="dialog"/);
    expect(src).toContain("max-h-[90vh] overflow-y-auto");
  });
});
