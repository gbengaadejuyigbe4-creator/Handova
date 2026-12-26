/**
 * api/_record.js
 *
 * The structured record layer. Turns the raw text of an EMR export into a list of
 * observations, each with a value, a time, the line it came from, and a shift.
 *
 * Why: until now only the latest vitals were kept, with no times, so Handova could not
 * say what changed over a shift. Timeline, continuity and deterioration features all
 * need this list first.
 *
 * Rules of this module:
 *  - Pure and deterministic. No AI, no network. Same text in, same list out.
 *  - It READS what is written. It never invents a value, a time or a date.
 *    A time that is not on the line, or on a nearby line it says it borrowed from, is null.
 *  - It makes NO clinical judgement. No thresholds, no "abnormal", no "improving".
 *    The only number limits below are "is this plausibly a reading, or a stray number",
 *    used to avoid mis-parsing. They are not clinical ranges.
 *  - Every observation keeps its source line so a nurse can check it.
 *
 * NOT yet verified against a real Medikal export. The layout is read from what the
 * existing extractor already assumes (section headings, dd/mm/yy dates). Use
 * tools/record-check.mjs on a real PDF to measure how much it reads.
 */

// ---- shifts ---------------------------------------------------------------------------------------
// PLACEHOLDER. The hospital has not confirmed its shift hours. Change here when it does.
export const SHIFT_WINDOWS = [
  { shift: "Morning", from: "07:00", to: "14:00" },
  { shift: "Afternoon", from: "14:00", to: "20:00" },
  { shift: "Night/Evening", from: "20:00", to: "07:00" }, // crosses midnight
];

const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};

/** Which shift a clock time falls in, or null when the time is unknown. */
export function assignShift(time, windows = SHIFT_WINDOWS) {
  if (!time) return null;
  const t = toMinutes(time);
  for (const w of windows) {
    const a = toMinutes(w.from);
    const b = toMinutes(w.to);
    const inside = a <= b ? t >= a && t < b : t >= a || t < b;
    if (inside) return w.shift;
  }
  return null;
}

// ---- dates and times ------------------------------------------------------------------------------
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, "0");

const validDate = (y, m, d) => {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
};

// A numeric date must stand alone: not inside a hospital or folder number such as "ABC/12/05/26/00123".
const NUMERIC_DATE = /(?<![\d\/\-.])(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4}|\d{2})(?![\d\/])/g;

/**
 * Which way round the numeric dates in a record are written.
 * A first number above 12 can only be a day (day first); a second number above 12 can only be a day
 * (month first). Dates with both numbers 12 or below prove nothing on their own.
 * Returns { order: "dmy" | "mdy" | "mixed" | "unknown", dmy, mdy, ambiguous }.
 */
export function detectDateOrder(rawText) {
  let dmy = 0;
  let mdy = 0;
  let ambiguous = 0;
  for (const m of String(rawText || "").matchAll(NUMERIC_DATE)) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a > 12 && b <= 12) dmy += 1;
    else if (b > 12 && a <= 12) mdy += 1;
    else if (a <= 12 && b <= 12 && a !== b) ambiguous += 1;
  }
  const order = dmy && mdy ? "mixed" : dmy ? "dmy" : mdy ? "mdy" : "unknown";
  return { order, dmy, mdy, ambiguous };
}

/**
 * Finds a date on a line.
 * `order` says how numeric dates are written: "dmy" (day first), "mdy" (month first), or "strict",
 * which reads a date only when it can be read one way (a number above 12, or both numbers equal).
 * Returns { iso|null, text } where iso is null when the year is missing ("12th Mar") or the date is ambiguous.
 */
export function findDate(line, order = "dmy") {
  const re = new RegExp(NUMERIC_DATE.source, "");
  let m = line.match(re);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    let day = null;
    let month = null;
    if (order === "dmy") { day = a; month = b; }
    else if (order === "mdy") { day = b; month = a; }
    else if (a > 12 && b <= 12) { day = a; month = b; }
    else if (b > 12 && a <= 12) { day = b; month = a; }
    else if (a === b) { day = a; month = b; }
    if (day !== null) {
      const iso = validDate(y, month, day);
      if (iso) return { iso, text: m[0] };
    } else {
      return { iso: null, text: m[0] }; // ambiguous: keep the text, claim no date
    }
  }
  // "Tuesday, Dec 1, 2026, 10:30 AM": month name first, with a year
  m = line.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i);
  if (m) {
    const iso = validDate(Number(m[3]), MONTHS[m[1].toLowerCase()], Number(m[2]));
    if (iso) return { iso, text: m[0] };
  }
  m = line.match(/\b(\d{1,2})(?:st|nd|rd|th)?[\s\-]+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(?:[\s,\-]+(\d{4}))?\b/i);
  if (m) {
    const mon = MONTHS[m[2].toLowerCase()];
    const day = Number(m[1]);
    if (m[3]) {
      const iso = validDate(Number(m[3]), mon, day);
      if (iso) return { iso, text: m[0] };
    } else if (day >= 1 && day <= 31) {
      return { iso: null, text: m[0] };
    }
  }
  return null;
}

/** Finds a clock time on a line: "2:30 pm", "02:30PM", "14:30". Returns "HH:MM" (24 hour) or null. */
export function findTime(line) {
  let m = line.match(/\b(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)\b/i);
  if (m) {
    let h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 1 || h > 12 || min > 59) return null;
    if (/pm/i.test(m[3]) && h !== 12) h += 12;
    if (/am/i.test(m[3]) && h === 12) h = 0;
    return `${pad(h)}:${pad(min)}`;
  }
  m = line.match(/(?<![\d:])([01]?\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?(?![\d:])/);
  if (m) return `${pad(Number(m[1]))}:${m[2]}`;
  return null;
}

// ---- vitals ---------------------------------------------------------------------------------------
// The number ranges are "plausible as a reading", to reject stray numbers. They are not clinical ranges.
const VITAL_PATTERNS = [
  {
    label: "bp",
    re: /\b(?:bp|b\.p\.?|blood\s*pressure)\s*[:\-=]?\s*(\d{2,3})\s*\/\s*(\d{2,3})(?!\d)(?:\s*(mm\s?hg))?/i,
    read: (m) => {
      const s = Number(m[1]);
      const d = Number(m[2]);
      if (s < 40 || s > 300 || d < 20 || d > 200 || d >= s) return null;
      return { value: `${s}/${d}`, numbers: [s, d], unit: m[3] ? "mmHg" : null };
    },
  },
  {
    label: "pulse",
    re: /\b(?:pulse(?:\s*rate)?|heart\s*rate|pr|hr)\s*[:\-=]?\s*(\d{2,3})(?![\d./])(?:\s*(bpm|b\/min|cpm))?/i,
    read: (m) => {
      const n = Number(m[1]);
      if (n < 20 || n > 300) return null;
      return { value: String(n), numbers: [n], unit: m[2] ? m[2].toLowerCase() : null };
    },
  },
  {
    label: "temp",
    re: /\b(?:temp(?:erature)?)\s*[:\-=]?\s*(\d{2}(?:\.\d)?)\s*(?:°\s*c|\u00b0c|deg(?:rees)?\s*c|c)?(?![a-z\d])/i,
    read: (m) => {
      const n = Number(m[1]);
      if (n < 30 || n > 45) return null; // degrees Celsius only; anything else is left unread
      return { value: String(m[1]), numbers: [n], unit: "C" };
    },
  },
  {
    label: "spo2",
    re: /\b(?:sp\s*[o0]\s*2|o2\s*sat(?:uration)?|oxygen\s*saturation|sats?)\s*[:\-=]?\s*(\d{2,3})\s*%?/i,
    read: (m) => {
      const n = Number(m[1]);
      if (n < 50 || n > 100) return null;
      return { value: String(n), numbers: [n], unit: "%" };
    },
  },
  {
    label: "respRate",
    re: /\b(?:rr|resp(?:iratory)?(?:\s*rate)?)(?![a-z])\s*[:\-=]?\s*(\d{1,2})(?![\d./])(?:\s*(cpm|b\/min|bpm))?/i,
    read: (m) => {
      const n = Number(m[1]);
      if (n < 4 || n > 80) return null;
      return { value: String(n), numbers: [n], unit: m[2] ? m[2].toLowerCase() : null };
    },
  },
  {
    label: "rbs",
    re: /\b(?:rbs|random\s*blood\s*(?:sugar|glucose)|blood\s*(?:sugar|glucose)|bsl|sugar|glucose)\s*[:\-=]?\s*(\d{1,3}(?:\.\d)?)\s*(mmol\/l|mg\/dl|mg)?/i,
    read: (m) => {
      const n = Number(m[1]);
      if (n < 1 || n > 900) return null;
      return { value: String(m[1]), numbers: [n], unit: m[2] ? ({ "mmol/l": "mmol/L", "mg/dl": "mg/dL", mg: "mg" }[m[2].toLowerCase()]) : null };
    },
  },
];

// A line that talks about a vital sign at all, used to count what was NOT read.
const VITAL_WORD = /\b(?:bp|b\.p\.?|blood\s*pressure|pulse|pr|heart\s*rate|temp(?:erature)?|sp\s*[o0]\s*2|o2\s*sat|sats?|rr|resp(?:iratory)?\s*rate|rbs|blood\s*(?:sugar|glucose)|bsl|sugar|glucose)\b\s*[:\-=]?\s*\d/i;

// ---- sections -------------------------------------------------------------------------------------
// The headings the extractor already recognises in a Medikal export.
const SECTION_RE = /^\s*(drug admin|prescription|plan|vitalsigns|vital signs|nurse|ward|emergency|consultation|diagnosis|room|laboratory|investigation result[s]?)\s*$/i;

const DOSE_RE = /\b\d+(?:\.\d+)?\s*(?:mg|mcg|g|ml|iu|units?)\b|\b(?:tab|tabs|cap|caps|inj|syr|iv|im|po|sc|stat|bd|tds|qds|nocte|od)\b/i;

// Kept small on purpose: the record is stored on the device with the patient, and device storage is limited.
const clip = (s, n = 100) => (s.length > n ? s.slice(0, n) : s);
const MAX_OBSERVATIONS = 250;

/**
 * Reads the raw record text into observations.
 * Returns { observations, coverage }.
 *
 * Time handling: a line's own date and time are used when present. Otherwise the most recent
 * date or time line above it is used and the observation says so (at.from = "nearby").
 * With no date anywhere, at.date is null and at.certainty is "unknown". Nothing is guessed.
 */
export function buildRecord(rawText) {
  const lines = String(rawText || "").split("\n").map((l) => l.trim());
  const observations = [];
  // Work out the date order from the record itself. With no evidence either way, day first is assumed
  // (the Nigerian norm) and the record says so; with mixed evidence, ambiguous dates are left unread.
  const evidence = detectDateOrder(rawText);
  const dateOrder = evidence.order === "unknown" ? "dmy" : evidence.order === "mixed" ? "strict" : evidence.order;
  const coverage = {
    dateOrder: { found: evidence.order, used: dateOrder, assumed: evidence.order === "unknown", dayFirstEvidence: evidence.dmy, monthFirstEvidence: evidence.mdy, ambiguousDates: evidence.ambiguous },
    lines: 0,
    sections: [],
    byKind: {},
    byLabel: {},
    undated: 0,
    nearbyTime: 0,
    vitalLinesSeen: 0,
    vitalLinesUnread: 0,
    vitalReadingsRejected: 0, // a vital label with a number that could not be a reading
    zeroPlaceholders: 0,      // of those, how many were all zeros (a field filled with 0 when nothing was measured)
    truncated: false,
  };

  let section = null;
  let ctxDate = { iso: null, text: "" };
  let ctxTime = null;
  let id = 0;

  const add = (obs) => {
    if (observations.length >= MAX_OBSERVATIONS) { coverage.truncated = true; return; }
    id += 1;
    observations.push({ id: `o${id}`, ...obs });
    coverage.byKind[obs.kind] = (coverage.byKind[obs.kind] || 0) + 1;
    if (obs.label) coverage.byLabel[obs.label] = (coverage.byLabel[obs.label] || 0) + 1;
    if (obs.at.certainty === "unknown") coverage.undated += 1;
    if (obs.at.from === "nearby" && obs.at.time) coverage.nearbyTime += 1;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length < 3) continue;
    coverage.lines += 1;

    const sec = line.match(SECTION_RE);
    if (sec) {
      section = sec[1].toLowerCase().replace(/^vital signs$/, "vitalsigns").replace(/^investigation results?$/, "laboratory");
      if (!coverage.sections.includes(section)) coverage.sections.push(section);
      // a new section is a new block of entries: do not carry a date or time across the heading
      ctxDate = { iso: null, text: "" };
      ctxTime = null;
      continue;
    }

    // date and time context
    const d = findDate(line, dateOrder);
    const t = findTime(line);
    if (d) {
      ctxDate = d;
      ctxTime = t; // a new date line resets the time; its own time (if any) applies
    } else if (t) {
      ctxTime = t;
    }

    const ownDate = !!d;
    const ownTime = !!t;
    const date = d ? d.iso : ctxDate.iso;
    const time = t || ctxTime;
    const dateText = d ? d.text : ctxDate.text;
    const from = ownDate || ownTime ? (ownDate && ownTime ? "line" : "line+nearby") : "nearby";
    const certainty = date && time ? "exact" : date ? "date_only" : "unknown";
    const at = { date, time: time || null, dateText: dateText || null, certainty, from };
    const shift = assignShift(time);
    const source = { line: i + 1, text: clip(line) };
    const base = { at, shift, section, source };

    // vitals
    let readAny = false;
    for (const p of VITAL_PATTERNS) {
      const re = new RegExp(p.re.source, p.re.flags.includes("g") ? p.re.flags : p.re.flags + "g");
      for (const m of line.matchAll(re)) {
        const r = p.read(m);
        if (!r) {
          coverage.vitalReadingsRejected += 1;
          const nums = m.slice(1, 3).filter((g) => g && /^[\d.]+$/.test(g));
          if (nums.length && nums.every((g) => /^0+(\.0*)?$/.test(g))) coverage.zeroPlaceholders += 1;
          continue;
        }
        readAny = true;
        add({ kind: "vital", label: p.label, value: r.value, numbers: r.numbers, unit: r.unit, ...base });
      }
    }
    if (VITAL_WORD.test(line)) {
      coverage.vitalLinesSeen += 1;
      if (!readAny) coverage.vitalLinesUnread += 1;
    }

    // medicines, only inside their own sections
    if (readAny) {
      // a line that carried vital signs is not also a medicine or a lab line (a sugar reading ends in "mg")
    } else if (section === "drug admin" && DOSE_RE.test(line)) {
      add({ kind: "medication_given", label: null, value: clip(line, 160), numbers: [], unit: null, ...base });
    } else if ((section === "prescription" || section === "plan") && DOSE_RE.test(line)) {
      add({ kind: "medication_ordered", label: null, value: clip(line, 160), numbers: [], unit: null, ...base });
    } else if (section === "laboratory" && !readAny) {
      add({ kind: "lab_line", label: null, value: clip(line, 160), numbers: [], unit: null, ...base });
    }
  }

  return { observations, coverage };
}

// ---- reading the list back ------------------------------------------------------------------------

const stamp = (o) => (o.at.date && o.at.time ? `${o.at.date}T${o.at.time}` : o.at.date ? `${o.at.date}T00:00` : null);

/** Observations oldest first. Those with no date keep their order and go last. */
export function chronological(observations) {
  const dated = observations.filter((o) => stamp(o));
  const undated = observations.filter((o) => !stamp(o));
  dated.sort((a, b) => {
    const c = stamp(a).localeCompare(stamp(b));
    return c !== 0 ? c : a.source.line - b.source.line;
  });
  return [...dated, ...undated];
}

/**
 * One vital over time: the readings oldest first, plus plain arithmetic on them.
 * No judgement is made about what the change means. For blood pressure the first number
 * (the top one) is used for the arithmetic.
 */
export function vitalSeries(observations, label) {
  const readings = chronological(observations.filter((o) => o.kind === "vital" && o.label === label));
  const nums = readings.map((o) => o.numbers[0]).filter((n) => Number.isFinite(n));
  const summary = nums.length
    ? { count: nums.length, first: nums[0], last: nums[nums.length - 1], min: Math.min(...nums), max: Math.max(...nums), change: nums[nums.length - 1] - nums[0] }
    : { count: 0 };
  return { label, readings, summary };
}

/** The latest reading of each vital, with its time. Dated readings win; otherwise the first one in the text. */
export function latestVitals(observations) {
  const out = {};
  const labels = [...new Set(observations.filter((o) => o.kind === "vital").map((o) => o.label))];
  for (const label of labels) {
    const all = observations.filter((o) => o.kind === "vital" && o.label === label);
    const dated = chronological(all).filter((o) => stamp(o));
    // Medikal lists newest first, so with no dates the first one in the text is the latest
    out[label] = dated.length ? dated[dated.length - 1] : all[0];
  }
  return out;
}

/** Observations that fall in one shift on one date (the date is the calendar date of the reading). */
export function inShift(observations, date, shift) {
  return observations.filter((o) => o.at.date === date && o.shift === shift);
}
