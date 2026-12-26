import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import handler from "../api/extract-emr.js";
import {
  SHIFT_WINDOWS,
  assignShift,
  buildRecord,
  chronological,
  detectDateOrder,
  findDate,
  findTime,
  inShift,
  latestVitals,
  vitalSeries,
} from "../api/_record.js";
import { readRecord } from "../src/utils/emrExtract.ts";
import { saveToHistory, loadHistory } from "../src/utils/storage.ts";
import { fixtureBase64, makeReq, makeRes, mockGroq, ok } from "./helpers.js";

// Every value below is invented.

describe("dates", () => {
  it("reads day-first dates in the common forms", () => {
    expect(findDate("seen 12/03/2026").iso).toBe("2026-03-12");
    expect(findDate("12-03-26 review").iso).toBe("2026-03-12");
    expect(findDate("on 12th Mar 2026").iso).toBe("2026-03-12");
    expect(findDate("13/03/26").iso).toBe("2026-03-13");
  });
  it("keeps a date with no year as text only, never guessing the year", () => {
    const d = findDate("12th Mar");
    expect(d.iso).toBeNull();
    expect(d.text).toMatch(/12th Mar/i);
  });
  it("rejects dates that do not exist", () => {
    expect(findDate("31/02/2026")).toBeNull();
    expect(findDate("13/13/26")).toBeNull();
    expect(findDate("BP 120/80")).toBeNull();
  });
});

describe("date order", () => {
  const bp = (text) => buildRecord(text).observations.filter((o) => o.label === "bp").map((o) => o.at.date);

  it("works out month-first from a date whose second number is above 12", () => {
    expect(detectDateOrder("11/30/26, 14:05").order).toBe("mdy");
    expect(detectDateOrder("30/11/26").order).toBe("dmy");
    expect(detectDateOrder("03/04/26").order).toBe("unknown");
  });

  it("reads every date in a month-first record the same way, including 03/04/26 as 4 March", () => {
    expect(bp("vitalsigns\n11/30/26, 14:05\nBP: 120/80\n03/04/26, 08:00\nBP: 110/70")).toEqual(["2026-11-30", "2026-03-04"]);
  });

  it("reads 03/04/26 as 3 April in a day-first record", () => {
    expect(bp("30/11/26\nBP: 120/80\n03/04/26\nBP: 110/70")).toEqual(["2026-11-30", "2026-04-03"]);
  });

  it("assumes day first only when there is no evidence, and says it assumed", () => {
    const r = buildRecord("03/04/26 08:00\nBP: 110/70");
    expect(r.observations[0].at.date).toBe("2026-04-03");
    expect(r.coverage.dateOrder).toMatchObject({ found: "unknown", used: "dmy", assumed: true });
  });

  it("leaves ambiguous dates unread when the record mixes both orders", () => {
    const r = buildRecord("13/03/26\nBP: 120/80\n11/30/26\nBP: 118/78\n03/04/26\nBP: 110/70");
    expect(r.observations.map((o) => o.at.date)).toEqual(["2026-03-13", "2026-11-30", null]);
    expect(r.coverage.dateOrder.used).toBe("strict");
  });

  it("does not read a folder or hospital number as a date", () => {
    expect(findDate("Folder: ABC/12/05/26/00123")).toBeNull();
    expect(findDate("No: 12/05/26/00123")).toBeNull();
  });
});

describe("the layout seen in a real export (shapes only, invented values)", () => {
  const line = "BP: 120/80 | Temp: 36.8°C | Pulse: 82 bpm | Sugar: 110mg | SpO2: 97% | Resp: 18 cpm";

  it("reads a whole pipe-separated vitals line", () => {
    const v = buildRecord("Plan\nTuesday, Dec 1, 2026, 10:30 AM\n" + line).observations; // under Plan, where a drug line would count
    expect(v.map((o) => `${o.label}=${o.value}`).sort()).toEqual(["bp=120/80", "pulse=82", "rbs=110", "respRate=18", "spo2=97", "temp=36.8"]);
    expect(v.find((o) => o.label === "rbs").unit).toBe("mg");
    expect(v[0].at).toMatchObject({ date: "2026-12-01", time: "10:30", from: "nearby" });
    expect(v.every((o) => o.kind === "vital")).toBe(true); // the sugar reading ends in mg but is not a medicine
  });

  it("reads a date written as 'Dec 1, 2026' with a weekday and a 12 hour time", () => {
    expect(findDate("Tuesday, Dec 1, 2026, 10:30 AM").iso).toBe("2026-12-01");
    expect(findDate("Mon, March 2nd 2026").iso).toBe("2026-03-02");
    expect(findDate("Feb 30, 2026")).toBeNull();
  });

  it("does not treat zeros as readings, and counts them", () => {
    const r = buildRecord("BP: 000/000 | Temp: 00.0°C | Pulse: 82 bpm | Sugar: 110mg | SpO2: 00% | Resp: 00 cpm");
    expect(r.observations.map((o) => o.label)).toEqual(["pulse", "rbs"]);
    expect(r.coverage.zeroPlaceholders).toBe(4);
    expect(r.coverage.vitalReadingsRejected).toBe(4);
  });

  it("reads drugs listed under Plan as orders", () => {
    const r = buildRecord("Plan\nTab Metformin 500mg bd x 5/14\n1. Monitor vitals");
    expect(r.observations.map((o) => o.kind)).toEqual(["medication_ordered"]);
  });
});

describe("times", () => {
  it("reads 12 hour and 24 hour times as 24 hour", () => {
    expect(findTime("2:30 pm")).toBe("14:30");
    expect(findTime("02:30PM")).toBe("14:30");
    expect(findTime("12:05 am")).toBe("00:05");
    expect(findTime("12:30 pm")).toBe("12:30");
    expect(findTime("at 14:30")).toBe("14:30");
  });
  it("does not read readings or bad times as a time", () => {
    expect(findTime("BP 120/80")).toBeNull();
    expect(findTime("temp 36.8")).toBeNull();
    expect(findTime("25:00")).toBeNull();
    expect(findTime("13:75")).toBeNull();
  });
});

describe("shifts", () => {
  it("puts times into the placeholder windows, including past midnight", () => {
    expect(assignShift("07:00")).toBe("Morning");
    expect(assignShift("13:59")).toBe("Morning");
    expect(assignShift("14:00")).toBe("Afternoon");
    expect(assignShift("20:00")).toBe("Night/Evening");
    expect(assignShift("03:00")).toBe("Night/Evening");
  });
  it("gives no shift when the time is unknown", () => {
    expect(assignShift(null)).toBeNull();
  });
  it("uses windows it is given, so the hospital's real hours can replace the placeholder", () => {
    expect(assignShift("09:00", [{ shift: "Morning", from: "08:00", to: "10:00" }])).toBe("Morning");
    expect(assignShift("11:00", [{ shift: "Morning", from: "08:00", to: "10:00" }])).toBeNull();
    expect(SHIFT_WINDOWS).toHaveLength(3);
  });
});

describe("reading vitals", () => {
  const read = (text) => buildRecord(text).observations.filter((o) => o.kind === "vital");

  it("reads all six vitals, several to a line, as written", () => {
    const v = read("12/03/2026 2:30 pm\nBP: 120/80 pulse: 80 temp: 36.8\nSpO2 97% RR 18 RBS 6.1 mmol/L");
    expect(v.map((o) => `${o.label}=${o.value}`)).toEqual(["bp=120/80", "pulse=80", "temp=36.8", "spo2=97", "respRate=18", "rbs=6.1"]);
    expect(v.find((o) => o.label === "rbs").unit).toBe("mmol/L");
    expect(v.find((o) => o.label === "bp").numbers).toEqual([120, 80]);
  });

  it("leaves out numbers that cannot be a reading, and counts them as unread", () => {
    const r = buildRecord("pulse: 400\nBP: 80/120\ntemp: 98.6");
    expect(r.observations.filter((o) => o.kind === "vital")).toEqual([]);
    expect(r.coverage.vitalLinesSeen).toBe(3);
    expect(r.coverage.vitalLinesUnread).toBe(3);
  });

  it("does not mistake ordinary words for a vital", () => {
    expect(read("Responding well to treatment, rate of feeding good")).toEqual([]);
    expect(read("Resp rate 18")[0].label).toBe("respRate");
  });

  it("keeps the line each reading came from", () => {
    const v = read("Drug\n\nBP: 120/80");
    expect(v[0].source).toEqual({ line: 3, text: "BP: 120/80" });
  });

  it("makes no clinical judgement: nothing says abnormal, improving or flagged", () => {
    const o = read("BP: 220/130")[0];
    expect(Object.keys(o).sort()).toEqual(["at", "id", "kind", "label", "numbers", "section", "shift", "source", "unit", "value"]);
  });
});

describe("time context", () => {
  it("uses the line's own date and time when it has them", () => {
    const o = buildRecord("12/03/2026 08:15 am BP 150/95").observations[0];
    expect(o.at).toMatchObject({ date: "2026-03-12", time: "08:15", certainty: "exact", from: "line" });
    expect(o.shift).toBe("Morning");
  });

  it("borrows from the line above and says so", () => {
    const o = buildRecord("12/03/2026 2:30 pm\nBP: 120/80").observations[0];
    expect(o.at).toMatchObject({ date: "2026-03-12", time: "14:30", from: "nearby" });
    expect(o.shift).toBe("Afternoon");
  });

  it("invents nothing when there is no date or time anywhere", () => {
    const o = buildRecord("BP: 120/80").observations[0];
    expect(o.at).toMatchObject({ date: null, time: null, certainty: "unknown" });
    expect(o.shift).toBeNull();
  });

  it("gives a date with no time as date_only and no shift", () => {
    const o = buildRecord("12/03/2026\nBP: 120/80").observations[0];
    expect(o.at.certainty).toBe("date_only");
    expect(o.shift).toBeNull();
  });

  it("does not carry a date or time across a section heading", () => {
    const r = buildRecord("vitalsigns\n12/03/2026 2:30 pm\nBP: 120/80\nPrescription\nInj Artesunate 120mg IV bd");
    const med = r.observations.find((o) => o.kind === "medication_ordered");
    expect(med.at.certainty).toBe("unknown");
    expect(med.at.time).toBeNull();
  });
});

describe("medicines and labs", () => {
  it("reads medicines only inside their own sections", () => {
    const r = buildRecord("Drug admin\nTab Paracetamol 1g stat\nPrescription\nInj Artesunate 120mg IV bd\nNurse\nTab Paracetamol 1g given");
    expect(r.observations.map((o) => o.kind)).toEqual(["medication_given", "medication_ordered"]);
  });
  it("keeps laboratory lines as lines, without reading the analyte", () => {
    const r = buildRecord("Laboratory\nMalaria parasite: positive");
    expect(r.observations[0]).toMatchObject({ kind: "lab_line", value: "Malaria parasite: positive" });
  });
});

describe("reading the list back", () => {
  const text = "vitalsigns\n13/03/26 08:00 am\nBP: 120/80\n12/03/26 02:30 pm\nBP: 130/85\n12/03/26 08:15 am\nBP: 150/95";

  it("sorts newest-first text into oldest first", () => {
    const { observations } = buildRecord(text);
    expect(chronological(observations).map((o) => o.value)).toEqual(["150/95", "130/85", "120/80"]);
  });

  it("puts undated readings last, in their original order", () => {
    const { observations } = buildRecord("BP: 110/70\n" + text);
    const order = chronological(observations).map((o) => o.value);
    expect(order[order.length - 1]).toBe("110/70");
  });

  it("gives plain arithmetic on a series and no interpretation", () => {
    const s = vitalSeries(buildRecord(text).observations, "bp");
    expect(s.summary).toEqual({ count: 3, first: 150, last: 120, min: 120, max: 150, change: -30 });
    expect(Object.keys(s.summary).join()).not.toMatch(/trend|improv|worsen|abnormal/i);
  });

  it("returns the latest reading of each vital with its time", () => {
    const l = latestVitals(buildRecord(text).observations);
    expect(l.bp.value).toBe("120/80");
    expect(l.bp.at).toMatchObject({ date: "2026-03-13", time: "08:00" });
  });

  it("falls back to the first reading in the text when nothing is dated", () => {
    const l = latestVitals(buildRecord("BP: 110/70\nBP: 100/60").observations);
    expect(l.bp.value).toBe("110/70");
    expect(l.bp.at.certainty).toBe("unknown");
  });

  it("selects the readings that fall in one shift on one date", () => {
    const { observations } = buildRecord(text);
    expect(inShift(observations, "2026-03-12", "Afternoon").map((o) => o.value)).toEqual(["130/85"]);
  });
});

describe("limits and repeatability", () => {
  it("caps the list and says it did", () => {
    const many = Array.from({ length: 400 }, (_, i) => `BP: ${100 + (i % 50)}/70`).join("\n");
    const r = buildRecord(many);
    expect(r.observations).toHaveLength(250);
    expect(r.coverage.truncated).toBe(true);
  });
  it("gives the same answer for the same text", () => {
    const t = "12/03/26 08:15 am\nBP: 150/95 pulse: 104";
    expect(buildRecord(t)).toEqual(buildRecord(t));
  });
  it("copes with empty input", () => {
    expect(buildRecord("").observations).toEqual([]);
    expect(buildRecord(null).observations).toEqual([]);
  });
});

describe("extract-emr returns the record (synthetic PDF)", () => {
  const run = async (body) => {
    const res = makeRes();
    await handler(makeReq(body), res);
    return res;
  };
  const aiSays = ok(JSON.stringify({ name: "TEST PATIENT", currentDiagnosis: "Malaria", summary: "Synthetic." }));

  it("builds the record from the whole PDF, with times", async () => {
    mockGroq({}, aiSays);
    const res = await run({ document: { data: fixtureBase64("timeline.pdf"), mediaType: "application/pdf" } });
    const { observations } = res.json.record;
    const bp = observations.filter((o) => o.label === "bp");
    expect(bp.map((o) => `${o.at.date} ${o.at.time} ${o.value}`)).toEqual([
      "2026-03-13 08:00 120/80",
      "2026-03-12 14:30 130/85",
      "2026-03-12 08:15 150/95",
    ]);
    expect(vitalSeries(observations, "bp").summary.change).toBe(-30);
    expect(observations.some((o) => o.kind === "medication_given" && /Paracetamol/.test(o.value))).toBe(true);
  });

  it("also returns a record for typed notes", async () => {
    mockGroq({}, aiSays);
    const res = await run({ rawText: "12/03/26 08:15 am BP 150/95, pulse 104, on IV fluids, patient stable overnight." });
    expect(res.json.record.observations.some((o) => o.label === "pulse" && o.value === "104")).toBe(true);
  });

  it("keeps the existing fields", async () => {
    mockGroq({}, aiSays);
    const res = await run({ document: { data: fixtureBase64("timeline.pdf"), mediaType: "application/pdf" } });
    expect(res.json.choices[0].message.content).toContain("TEST PATIENT");
    expect(typeof res.json.filteredText).toBe("string");
  });
});

describe("the app side", () => {
  it("accepts a well-formed record and drops anything else", () => {
    const good = buildRecord("BP: 120/80");
    expect(readRecord(good)).toBe(good);
    expect(readRecord(undefined)).toBeUndefined();
    expect(readRecord({ observations: "x", coverage: {} })).toBeUndefined();
    expect(readRecord({ observations: [] })).toBeUndefined();
  });

  it("a new upload always replaces the patient's record, so an old one never stays attached", () => {
    const src = readFileSync("src/hooks/usePatientForm.ts", "utf8");
    expect(src).toContain("record: emr.record,");
    expect(src).not.toMatch(/\.\.\.\(emr\.record\s*&&/);
  });

  describe("report history", () => {
    const store = new Map();
    const fake = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
    afterEach(() => { vi.unstubAllGlobals(); store.clear(); });

    it("keeps the record out of saved history, to protect device storage", () => {
      vi.stubGlobal("localStorage", fake);
      const header = { ward: "W", shift: "Morning", date: "2026-03-12" };
      const patient = { id: 1, name: "TEST", record: buildRecord("BP: 120/80") };
      saveToHistory(header, [patient], "report text");
      const saved = loadHistory()[0];
      expect(saved.patients[0].name).toBe("TEST");
      expect(saved.patients[0].record).toBeUndefined();
    });
  });
});

describe("vitals the hospital export prints with the unit glued on", () => {
  const text = ["vitalsigns", "12/03/26 08:15 am", "BP: 120/80mmHg", "PR:88bpm", "SP02: 97%", "TEMP: 37.1", "RR: 22cpm"].join("\n");
  const { observations, coverage } = buildRecord(text);
  const get = (label) => observations.find((o) => o.label === label);

  it("reads blood pressure when mmHg is stuck to the number", () => {
    expect(get("bp")).toMatchObject({ value: "120/80", unit: "mmHg" });
  });

  it("reads SpO2 when it is written with a zero (SP02)", () => {
    expect(get("spo2")).toMatchObject({ value: "97", unit: "%" });
  });

  it("still reads pulse, temperature and respiratory rate", () => {
    expect(get("pulse").value).toBe("88");
    expect(get("temp").value).toBe("37.1");
    expect(get("respRate").value).toBe("22");
  });

  it("leaves no vital line unread", () => {
    expect(coverage.vitalLinesSeen).toBe(5);
    expect(coverage.vitalLinesUnread).toBe(0);
  });

  it("still reads SpO2 written the usual way, and a spaced unit", () => {
    const again = buildRecord("SpO2: 95%\nBP: 130/85 mmHg").observations;
    expect(again.find((o) => o.label === "spo2").value).toBe("95");
    expect(again.find((o) => o.label === "bp").value).toBe("130/85");
  });

  it("does not read a blood pressure that runs on into more digits", () => {
    expect(buildRecord("BP: 120/8001").observations.find((o) => o.label === "bp")).toBeUndefined();
  });
});
