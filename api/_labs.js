/**
 * api/_labs.js
 *
 * Reads laboratory results out of the raw text of an EMR PDF. Pure and deterministic: no AI, no network.
 *
 * Rules of this module (they are tested):
 *  - It COPIES what the report prints: the test name, the value, the unit and the reference range.
 *    It never decides that a result is normal or abnormal, and it never invents a range.
 *    A flag (H, L, HIGH, LOW...) is kept only when the report itself printed one.
 *  - "Pending" (or any not-yet-resulted wording) stays "pending". It is never turned into a value.
 *  - A result takes a date and time only from the header of its own lab card, or from its own line.
 *    With neither, the date is null. Nothing is borrowed from a note, a vital or a nearby line.
 *  - Browser print furniture (the date line and web address printed on every page, page numbers) is
 *    ignored, so it is never mistaken for a clinical date.
 *  - Lines that look like lab values but could not be paired are COUNTED, so a miss is visible.
 *
 * Layouts handled:
 *  1. A lab card: a header line such as "LabThu, Dec 17, 2026, 11:27 AM" followed by rows of
 *     test name / value with unit / reference range, each on its own line (the Medikal export).
 *  2. The same rows with the test, value and range on ONE line.
 *  3. A "Laboratory" or "Investigation Result" section heading, with rows under it. Rows there are
 *     dated only if the row itself carries a date.
 * Other layouts are not guessed at: their lines are counted in coverage.labLikeLinesNotRead.
 */

import { findDate, findTime } from "./_record.js";

const MAX_LABS = 400;

// ---- print furniture ------------------------------------------------------------------------------
// "12/17/26, 11:30 AM Medikal HMS" (the browser's page header) and "https://..." (its footer).
const BROWSER_HEADER = /^\d{1,2}\/\d{1,2}\/\d{2,4},\s*\d{1,2}:\d{2}\s*(?:am|pm)\b/i;
const WEB_ADDRESS = /^(?:https?:\/\/|www\.)\S+/i;
const PAGE_NUMBER = /^(\d{1,2})\s*\/\s*(\d{1,2})$/;

/** Page numbers "3/9" are furniture only when several of them count up inside one total. */
function pageNumberLines(lines) {
  const hits = [];
  lines.forEach((l, i) => {
    const m = l.match(PAGE_NUMBER);
    if (m) hits.push({ i, k: Number(m[1]), n: Number(m[2]) });
  });
  const byTotal = new Map();
  for (const h of hits) {
    if (h.k < 1 || h.k > h.n) continue;
    if (!byTotal.has(h.n)) byTotal.set(h.n, []);
    byTotal.get(h.n).push(h);
  }
  const furniture = new Set();
  for (const group of byTotal.values()) {
    const distinct = new Set(group.map((g) => g.k));
    if (distinct.size >= 2) group.forEach((g) => furniture.add(g.i));
  }
  return furniture;
}

// ---- headings and card headers --------------------------------------------------------------------
const WEEKDAY = "(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*";
const MONTH = "(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*";
// "LabThu, Dec 17, 2026, 11:27 AM" -> category "Lab". The category may be glued to the weekday.
const CARD_WEEKDAY_RE = new RegExp(`^(.*?)${WEEKDAY},?\\s+${MONTH}\\.?\\s+\\d{1,2}\\b`, "i");
const LAB_CATEGORY = /^(?:lab(?:oratory)?|lab\s*results?|investigations?(?:\s*results?)?|test\s*results?)$/i;
const LAB_WORD_FIRST = /^(lab(?:oratory)?|investigations?(?:\s*results?)?)\b[\s:\-]*(.*)$/i;
const LAB_SECTION_HEADING = /^\s*(?:laboratory|lab\s*results?|investigation\s*results?)\s*$/i;
// Headings that end a lab section (the other sections of the same export).
const OTHER_SECTION = /^\s*(?:drug admin|prescription|plan|vitalsigns|vital signs|nurse|ward|emergency|consultation|diagnosis|room)\s*$/i;

const NUMERIC_DATE_LIKE = /\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}/;
const TABLE_HEADER = /investigation.*result.*reference|test\s*name.*result|^investigation\s+result/i;
const STAFF_LABEL = /^staff\s*member/i;

// ---- value, unit, range ---------------------------------------------------------------------------
const PENDING = /^(?:pending|awaiting(?:\s.*)?|in\s*progress|not\s*(?:yet\s*)?resulted|sample\s*received|processing|to\s*follow)$/i;
const QUALITATIVE = /^(?:n\/a|not\s*done|not\s*available|negative|positive|nil|trace|present|absent|normal|abnormal|detected|not\s*detected|reactive|non[-\s]?reactive|seen|not\s*seen|clear|turbid|cloudy|growth|no\s*growth|scanty|few|moderate|many)\b/i;
const PLUS_GRADE = /\(\s*\+{1,4}\s*\)|\+{1,4}\s*$/;

const UNIT_TOKEN = /^[A-Za-z\u00b5\u03bc%\u00b0\/^*.\-\d\u2070-\u2079\u00b2\u00b3]{1,24}$/;
const hasLetterOrPercent = (s) => /[A-Za-z\u00b5\u03bc%\u00b0]/.test(s);

// The units a lab report uses. Only used to COUNT lines that look like results but were not read.
const LAB_UNIT_HINT = /\d\s*(?:mmol\/l|[\u00b5\u03bcu]mol\/l|mg\/dl|mg\/l|g\/dl|g\/l|[iu]\/l|u\/l|ng\/ml|pg\/ml|meq\/l|x\s*10\^?\d+\/l|\/\s*[\u00b5\u03bcu]l|fl\b|pg\b|mm\/h(?:r)?|ml\/min)/i;
const VITAL_LINE = /\b(?:bp|b\.p|pulse|temp(?:erature)?|sp\s*[o0]\s*2|rr|resp|rbs|pr)\b\s*[:\-=]?\s*\d/i;

const FLAG_WORDS = new Set(["H", "L", "HH", "LL", "HIGH", "LOW", "CRITICAL", "CRIT", "*"]);

/** Splits "184.9 \u00b5mol/L" or "<0.5 ng/mL H" into parts, or returns null when it is not a numeric result. */
function parseNumericValue(line) {
  const m = line.match(/^([<>]=?|\u2264|\u2265)?\s*(\d[\d,]*(?:\.\d+)?)\s*(.*)$/);
  if (!m) return null;
  const comparator = m[1] || "";
  const numText = m[2];
  let rest = m[3].trim();
  let printedFlag = null;
  let unit = null;
  if (rest) {
    const tokens = rest.split(/\s+/);
    const last = tokens[tokens.length - 1];
    if (tokens.length >= 1 && FLAG_WORDS.has(last.toUpperCase()) && (tokens.length >= 2 || last.length > 1)) {
      printedFlag = last.toUpperCase();
      tokens.pop();
    }
    const unitText = tokens.join(" ");
    if (unitText) {
      // a unit is one or two short tokens that start like a unit; anything else is not a result line
      if (tokens.length > 2 || !tokens.every((t) => UNIT_TOKEN.test(t)) || !hasLetterOrPercent(unitText) || /^[-\d]/.test(unitText)) return null;
      unit = unitText;
    }
  }
  const number = Number(numText.replace(/,/g, ""));
  if (!Number.isFinite(number)) return null;
  return { comparator, number, numText, unit, printedFlag };
}

/** What a value line is: a number with a unit, a pending marker, or a short qualitative result. Null if none. */
function readValueLine(line) {
  const s = line.trim();
  if (!s) return null;
  if (PENDING.test(s)) return { status: "pending", value: s, number: null, unit: null, printedFlag: null };
  if (isRangeLine(s) && !/^[<>]/.test(s)) return null;
  const n = parseNumericValue(s);
  if (n) {
    return {
      status: "result",
      value: `${n.comparator}${n.numText}`,
      number: n.number,
      unit: n.unit,
      printedFlag: n.printedFlag,
    };
  }
  if (s.length <= 80 && (QUALITATIVE.test(s) || PLUS_GRADE.test(s))) {
    return { status: "text", value: s, number: null, unit: null, printedFlag: null };
  }
  return null;
}

/** A printed reference range: "62 - 115", ">90", "UP TO 0.3", "< 5.0". Copied as printed, never interpreted. */
function isRangeLine(line) {
  const s = line.trim();
  if (!s || s.length > 40) return false;
  if (/^\(?\s*\d[\d.,]*\s*[-\u2013\u2014]\s*\d[\d.,]*\s*\)?(?:\s*\S+)?$/.test(s)) return true;
  if (/^(?:up\s*to|upto|less\s*than|below)\s*\d[\d.,]*(?:\s*\S+)?$/i.test(s)) return true;
  if (/^(?:greater\s*than|more\s*than|above)\s*\d[\d.,]*(?:\s*\S+)?$/i.test(s)) return true;
  if (/^(?:[<>]=?|\u2264|\u2265)\s*\d[\d.,]*(?:\s*\S+)?$/.test(s)) return true;
  return false;
}

function isNameLine(line) {
  const s = line.trim();
  if (s.length < 2 || s.length > 70) return false;
  if ((s.match(/[A-Za-z]/g) || []).length < 2) return false;
  if (isRangeLine(s) || PENDING.test(s)) return false;
  if (TABLE_HEADER.test(s) || STAFF_LABEL.test(s)) return false;
  if (/^[<>\d]/.test(s)) return false; // a name does not start with a number or a comparator
  if (findDate(s, "strict") && findTime(s)) return false;
  return true;
}

/** "Creatinine 184.9 \u00b5mol/L 62 - 115" on one line. Used only inside a lab block. */
const INLINE_ROW = /^(.*?[A-Za-z)+\]])\s*[:\-]?\s+((?:[<>]=?|\u2264|\u2265)?\s*\d[\d,]*(?:\.\d+)?)\s*(\S+)?(?:\s+\(?\s*((?:[<>]=?\s*)?\d[\d.,]*\s*[-\u2013\u2014]\s*\d[\d.,]*|(?:up\s*to|<=?|>=?)\s*\d[\d.,]*)\s*\)?)?(?:\s+(H|L|HH|LL|HIGH|LOW))?\s*$/i;

function parseInlineRow(line) {
  const m = line.match(INLINE_ROW);
  if (!m) return null;
  const name = m[1].trim();
  if (!isNameLine(name)) return null;
  const valueText = m[2].replace(/\s+/g, "");
  const unit = m[3] && UNIT_TOKEN.test(m[3]) && hasLetterOrPercent(m[3]) && !isRangeLine(m[3]) ? m[3] : null;
  // a range word glued into the unit slot is not a unit
  if (m[3] && !unit && !m[4]) return null;
  const num = parseNumericValue(`${valueText}${unit ? " " + unit : ""}`);
  if (!num) return null;
  return {
    name,
    value: { status: "result", value: `${num.comparator}${num.numText}`, number: num.number, unit: num.unit, printedFlag: m[5] ? m[5].toUpperCase() : num.printedFlag },
    range: m[4] ? m[4].trim() : null,
  };
}

// ---- the reader ----------------------------------------------------------------------------------
const pad = (n) => String(n).padStart(2, "0");
const clip = (s, n = 100) => (s.length > n ? s.slice(0, n) : s);

/**
 * Reads lab results from raw record text.
 * Returns { labs, coverage, unreadLabLines }. Each lab:
 *   { id, test, value, number, unit, status: "result"|"pending"|"text", printedRange, printedFlag,
 *     panel, at: { date, time, dateText, from: "card_header"|"line"|null }, source: { line, text } }
 * Newest first; undated last.
 */
export function readLabs(rawText, { dateOrder = "dmy" } = {}) {
  const all = String(rawText || "").split(/\r?\n/).map((l) => l.trim());
  const furniturePages = pageNumberLines(all);

  const coverage = {
    cards: 0,
    cardsWithoutDate: 0,
    sectionHeadings: 0,
    results: 0,
    pending: 0,
    withPrintedRange: 0,
    withoutPrintedRange: 0,
    unpairedLines: 0,
    duplicatesDropped: 0,
    labLikeLinesNotRead: 0,
    truncated: false,
  };

  const labs = [];
  const seen = new Set();
  const consumed = new Set(); // line numbers used by a row, so leftovers can be counted

  let inLab = false;
  let block = null; // { date, time, dateText, from } of the current card, or null in a bare section
  let panel = null;
  let skipNextName = false;

  // Lines that are neither furniture nor empty, with their original line numbers.
  const lines = [];
  all.forEach((text, i) => {
    if (text.length === 0) return;
    if (BROWSER_HEADER.test(text) || WEB_ADDRESS.test(text) || furniturePages.has(i)) return;
    lines.push({ i, text });
  });

  const addLab = (row, at, lineNo, text) => {
    const stampKey = `${row.name.toLowerCase()}|${at.date || ""}|${at.time || ""}|${row.value.value}|${row.value.unit || ""}|${row.value.status}`;
    if (seen.has(stampKey)) { coverage.duplicatesDropped += 1; return; }
    seen.add(stampKey);
    if (labs.length >= MAX_LABS) { coverage.truncated = true; return; }
    const lab = {
      id: `L${labs.length + 1}`,
      test: clip(row.name, 70),
      value: clip(row.value.value, 80),
      number: row.value.number,
      unit: row.value.unit,
      status: row.value.status,
      printedRange: row.range ? clip(row.range, 40) : null,
      printedFlag: row.value.printedFlag,
      panel: panel ? clip(panel, 60) : null,
      at,
      source: { line: lineNo + 1, text: clip(text) },
    };
    labs.push(lab);
    if (lab.status === "pending") coverage.pending += 1; else coverage.results += 1;
    if (lab.printedRange) coverage.withPrintedRange += 1; else if (lab.status !== "pending") coverage.withoutPrintedRange += 1;
  };

  const cardAt = () => (block ? { date: block.date, time: block.time, dateText: block.dateText, from: block.date ? "card_header" : null } : { date: null, time: null, dateText: null, from: null });

  for (let k = 0; k < lines.length; k++) {
    const { i, text } = lines[k];

    // --- a card header: "LabThu, Dec 17, 2026, 11:27 AM" (or "Laboratory 17/12/2026 11:27") ---
    let headerCategory = null;
    const w = text.match(CARD_WEEKDAY_RE);
    if (w && findDate(text, dateOrder)) headerCategory = w[1].trim();
    else {
      const f = text.match(LAB_WORD_FIRST);
      // A header whose date cannot be read is still a card header: its results are read and left undated.
      if (f && (findDate(f[2], dateOrder) || NUMERIC_DATE_LIKE.test(f[2])) && findTime(f[2])) headerCategory = f[1];
    }
    if (headerCategory !== null) {
      if (LAB_CATEGORY.test(headerCategory)) {
        const d = findDate(text, dateOrder);
        const t = findTime(text);
        inLab = true;
        panel = null;
        skipNextName = false;
        coverage.cards += 1;
        block = { date: d && d.iso ? d.iso : null, time: t || null, dateText: d ? d.text : null, from: "card_header" };
        if (!block.date) coverage.cardsWithoutDate += 1;
      } else {
        // another kind of card (nursing note, vitals, drug chart...): the lab block is over
        inLab = false;
        block = null;
        panel = null;
      }
      continue;
    }

    // --- section headings ---
    if (LAB_SECTION_HEADING.test(text)) {
      inLab = true;
      block = null;
      panel = null;
      coverage.sectionHeadings += 1;
      continue;
    }
    if (OTHER_SECTION.test(text)) {
      inLab = false;
      block = null;
      panel = null;
      continue;
    }

    if (!inLab) continue;

    if (TABLE_HEADER.test(text)) continue;
    if (STAFF_LABEL.test(text)) { skipNextName = true; continue; }
    if (skipNextName) {
      skipNextName = false;
      // the name under "STAFF MEMBER" (a clinician, never a result): a short line with no digits
      if (!/\d/.test(text) && text.split(/\s+/).length <= 5) continue;
    }

    // --- a row on one line ---
    const inline = parseInlineRow(text);
    if (inline) {
      const own = findDate(text, dateOrder);
      const at = own && own.iso ? { date: own.iso, time: findTime(text), dateText: own.text, from: "line" } : cardAt();
      addLab(inline, at, i, text);
      consumed.add(i);
      continue;
    }

    // --- a row on separate lines: name, value, optional printed range ---
    if (isNameLine(text) && k + 1 < lines.length) {
      const v = readValueLine(lines[k + 1].text);
      if (v) {
        let range = null;
        let used = 2;
        if (k + 2 < lines.length && isRangeLine(lines[k + 2].text)) {
          range = lines[k + 2].text.trim();
          used = 3;
        }
        addLab({ name: text, value: v, range }, cardAt(), i, `${text} | ${lines[k + 1].text}${range ? " | " + range : ""}`);
        for (let j = 0; j < used; j++) consumed.add(lines[k + j].i);
        k += used - 1;
        continue;
      }
      // A name with no value after it is a panel title ("Full Blood Count") only when a real row follows it.
      // Otherwise it is an unpaired line, and it is counted so the miss is visible.
      const next = lines[k + 1].text;
      const afterNext = k + 2 < lines.length ? lines[k + 2].text : "";
      if (isNameLine(next) && (readValueLine(afterNext) || parseInlineRow(next))) {
        panel = text;
        continue;
      }
      coverage.unpairedLines += 1;
      continue;
    }
    if (!isRangeLine(text)) coverage.unpairedLines += 1;
  }

  // Lines that look like a lab value anywhere in the record but were not read into a row.
  const unreadLabLines = [];
  all.forEach((text, i) => {
    if (!text || consumed.has(i)) return;
    if (BROWSER_HEADER.test(text) || WEB_ADDRESS.test(text)) return;
    if (VITAL_LINE.test(text)) return;
    if (LAB_UNIT_HINT.test(text)) {
      coverage.labLikeLinesNotRead += 1;
      unreadLabLines.push(text); // server side only: the checker tool masks these, the app never receives them
    }
  });

  // Newest first. Undated results stay at the end in the order they were printed.
  const stamp = (l) => (l.at.date ? `${l.at.date}T${l.at.time || "00:00"}` : null);
  const dated = labs.filter((l) => stamp(l));
  const undated = labs.filter((l) => !stamp(l));
  const order = new Map(labs.map((l, n) => [l.id, n]));
  dated.sort((a, b) => {
    const c = stamp(b).localeCompare(stamp(a));
    return c !== 0 ? c : order.get(a.id) - order.get(b.id);
  });
  return { labs: [...dated, ...undated], coverage, unreadLabLines };
}

// ---- how a lab reads in text -----------------------------------------------------------------------
/** One lab as a single line of text, exactly as printed. */
export function labLine(lab) {
  const when = lab.at && lab.at.date ? `${lab.at.date}${lab.at.time ? " " + lab.at.time : ""}` : "date not printed";
  if (lab.status === "pending") return `${when} | ${lab.test}: Pending (no result yet)`;
  const val = `${lab.value}${lab.unit ? " " + lab.unit : ""}`;
  const flag = lab.printedFlag ? ` | flag printed by the lab: ${lab.printedFlag}` : "";
  const range = lab.printedRange ? ` | reference range printed by the lab: ${lab.printedRange}` : " | no reference range printed";
  return `${when} | ${lab.test}: ${val}${range}${flag}`;
}

/**
 * The block added to the text every AI route reads. Newest first, capped at `max` lines.
 * A cap is never silent: the last line says how many were left out.
 */
export function labsForPrompt(labs, max = 50) {
  if (!Array.isArray(labs) || labs.length === 0) return "";
  const shown = labs.slice(0, max);
  const lines = shown.map(labLine);
  const left = labs.length - shown.length;
  if (left > 0) lines.push(`(${left} older lab results were read but are not listed here.)`);
  return (
    "[LAB RESULTS read from the record, newest first. Values, units and reference ranges are copied exactly as the lab report printed them. " +
    "Handova has NOT judged any result normal or abnormal. Pending means not resulted yet, never normal. " +
    "A test that is not listed here was not read: it is unknown, not normal.]\n" +
    lines.join("\n") +
    "\n---\n"
  );
}

/** The part sent to the app. Set by the server, never by the AI. */
export function labsForClient(labs) {
  return labs.map((l) => ({
    id: l.id,
    test: l.test,
    value: l.value,
    unit: l.unit,
    status: l.status,
    printedRange: l.printedRange,
    printedFlag: l.printedFlag,
    at: { date: l.at.date, time: l.at.time },
  }));
}
