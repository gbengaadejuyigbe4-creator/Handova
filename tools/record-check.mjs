/**
 * tools/record-check.mjs
 *
 * Run on your own PC against a real EMR PDF to see how much of it the record reader
 * understands. It prints COUNTS and line SHAPES only. A shape replaces every letter with
 * x and every digit with 9, so no name, drug or number leaves your computer. It is safe
 * to paste the output into chat.
 *
 * Usage (Windows cmd, from Desktop\Handova):
 *   node tools\record-check.mjs "C:\path\to\record.pdf"
 */
import { readFile } from "node:fs/promises";
import pdfParse from "pdf-parse/lib/pdf-parse.js";
import { buildRecord, detectDateOrder, findDate, findTime } from "../api/_record.js";
import { readLabs } from "../api/_labs.js";

/** "BP: 120/80 Dr Ade" becomes "XX: 999/99 Xx Xxx". Nothing readable is left. */
export function maskShape(line) {
  return String(line)
    .replace(/[A-Z]/g, "X")
    .replace(/[a-z]/g, "x")
    .replace(/\d/g, "9")
    .replace(/x{4,}/g, "xxxx") // long words collapse, so even word length says little
    .replace(/X{4,}/g, "XXXX")
    .slice(0, 80);
}

// Field and section names that are safe to show: they say how the record is laid out and carry no patient content.
const SAFE_WORDS = new Set(["vital", "vitals", "vitalsigns", "signs", "drug", "admin", "prescription", "nurse", "ward", "emergency", "consultation", "diagnosis", "room", "laboratory", "investigation", "result", "results", "bp", "pulse", "temp", "temperature", "spo2", "resp", "rr", "rbs", "date", "time", "plan", "ass", "dx", "review", "admission", "discharge", "transfer", "mg", "ml", "iv", "tab", "inj", "cap"]);

/** Like maskShape, but keeps the field names above so the layout can be read. Every other word is masked. */
export function maskLayout(line) {
  return String(line)
    .replace(/\p{L}+/gu, (w) => (SAFE_WORDS.has(w.toLowerCase()) ? w : w.replace(/[A-Z]/g, "X").replace(/[a-z]/g, "x").replace(/x{4,}/g, "xxxx").replace(/X{4,}/g, "XXXX")))
    .replace(/\d/g, "9")
    .slice(0, 100);
}

const DATE_LIKE = /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}|\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}|\b\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i;
const TIME_LIKE = /\d{1,2}:\d{2}/;
const VITAL_LIKE = /\b(?:bp|pulse|temp|sp[o0]2|sats?|rr|resp|rbs|blood\s*pressure|heart\s*rate)\b/i;

// "a, a, a, b" becomes "a  (x3)", "b", so a long table does not fill the screen.
function compress(list) {
  const out = [];
  for (const item of list) {
    const last = out[out.length - 1];
    if (last && last.item === item) last.n += 1;
    else out.push({ item, n: 1 });
  }
  return out.map((o) => (o.n > 1 ? `${o.item}  (x${o.n})` : o.item));
}

/** Counts and masked shapes only. */
export function checkText(text, { sample = 12 } = {}) {
  const { observations, coverage } = buildRecord(text);
  const lines = String(text).split("\n").map((l) => l.trim()).filter((l) => l.length >= 3);

  const unreadVital = [];
  const unreadDate = [];
  const unreadTime = [];
  for (const line of lines) {
    const hasVital = VITAL_LIKE.test(line);
    const readVital = observations.some((o) => o.kind === "vital" && o.source.text === line.slice(0, 100));
    if (hasVital && !readVital) unreadVital.push(maskShape(line));
    if (DATE_LIKE.test(line) && !findDate(line)) unreadDate.push(maskShape(line));
    if (TIME_LIKE.test(line) && !findTime(line)) unreadTime.push(maskShape(line));
  }
  const uniq = (a) => [...new Set(a)].slice(0, sample);

  // Lab results: counts and masked shapes only. No test name, value or date is printed.
  const evidence = detectDateOrder(text);
  const labOrder = evidence.order === "unknown" ? "dmy" : evidence.order === "mixed" ? "strict" : evidence.order;
  const labRead = readLabs(text, { dateOrder: labOrder });

  return {
    lines: coverage.lines,
    sectionsFound: coverage.sections,
    dateOrder: coverage.dateOrder,
    observations: observations.length,
    byKind: coverage.byKind,
    byLabel: coverage.byLabel,
    withoutDate: coverage.undated,
    timeTakenFromNearbyLine: coverage.nearbyTime,
    vitalLinesSeen: coverage.vitalLinesSeen,
    vitalLinesNotRead: coverage.vitalLinesUnread,
    vitalReadingsRejected: coverage.vitalReadingsRejected,
    zeroPlaceholders: coverage.zeroPlaceholders,
    truncated: coverage.truncated,
    labs: {
      read: labRead.labs.length,
      pending: labRead.coverage.pending,
      withPrintedRange: labRead.coverage.withPrintedRange,
      withoutPrintedRange: labRead.coverage.withoutPrintedRange,
      withoutDate: labRead.labs.filter((l) => !l.at.date).length,
      cards: labRead.coverage.cards,
      cardsWithoutDate: labRead.coverage.cardsWithoutDate,
      unpairedLines: labRead.coverage.unpairedLines,
      labLikeLinesNotRead: labRead.coverage.labLikeLinesNotRead,
      shapesOfLabLinesNotRead: uniq(labRead.unreadLabLines.map(maskShape)),
    },
    shapesOfVitalLinesNotRead: uniq(unreadVital),
    shapesOfDateLinesNotRead: uniq(unreadDate),
    shapesOfTimeLinesNotRead: uniq(unreadTime),
    layout: compress(lines.slice(0, 150).map(maskLayout)),
  };
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("record-check.mjs")) {
  const file = process.argv[2];
  if (!file) {
    console.error('Usage: node tools\\record-check.mjs "C:\\path\\to\\record.pdf"');
    process.exit(1);
  }
  const parsed = await pdfParse(await readFile(file));
  console.log(JSON.stringify(checkText(parsed.text), null, 2));
}
