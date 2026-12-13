/**
 * api/_vitalsCompare.js
 *
 * Puts a vital sign from the record beside the same vital the nurse reported at the bedside.
 * Built by code, not by the AI. It does not judge anything: no limit, no "high" or "low".
 * It only shows the two readings and whether they are the same.
 *
 * A reading is used only when it is clear: the question names exactly one vital, and the answer holds
 * exactly one number (or one blood pressure pair). Anything unclear is left out, never guessed.
 */

const VITALS = [
  { key: "bp", label: "Blood pressure", record: "bp", ask: /\b(blood pressure|bp)\b/i, say: /\b(bp|blood pressure|hypotens\w*|hypertens\w*)/i },
  { key: "pulse", label: "Pulse", record: "pulse", ask: /\b(pulse|heart rate|hr)\b/i, say: /\b(pulse|heart rate|tachycard\w*|bradycard\w*|\bhr\b)/i },
  { key: "resp", label: "Respiratory rate", record: "respRate", ask: /\b(respiratory rate|resp rate|respirations?|resp|rr)\b/i, say: /\b(resp|respiratory|respiration|tachypn\w*|bradypn\w*|\brr\b)/i },
  { key: "temp", label: "Temperature", record: "temp", ask: /\b(temperature|temp)\b/i, say: /\b(temp|temperature|fever|febrile|pyrexi\w*)/i },
  { key: "spo2", label: "SpO2", record: "spo2", ask: /\b(spo2|o2 sat\w*|oxygen saturation|saturation)\b/i, say: /\b(spo2|saturation|hypox\w*|desaturat\w*)/i },
  { key: "rbs", label: "Random blood sugar", record: "rbs", ask: /\b(rbs|random blood sugar|blood sugar|blood glucose|glucose)\b/i, say: /\b(rbs|blood sugar|glucose|glycaem\w*|hypoglyc\w*|hyperglyc\w*)/i },
];

const BP_PAIR = /(\d{2,3})\s*[\/\\]\s*(\d{2,3})/;
const NUMBER = /\d+(?:\.\d+)?/g;

/** The one reading in a piece of text, as a string, or "" when it is not clear. */
export function readingIn(key, text) {
  const s = typeof text === "string" ? text : typeof text === "number" ? String(text) : "";
  if (key === "bp") {
    const m = s.match(BP_PAIR);
    return m ? `${Number(m[1])}/${Number(m[2])}` : "";
  }
  const found = s.match(NUMBER) || [];
  const distinct = [...new Set(found.map(Number))];
  return distinct.length === 1 ? String(distinct[0]) : "";
}

/** Which single vital a question is about, or null when it names none or several. */
function vitalAskedAbout(question) {
  const hits = VITALS.filter((v) => v.ask.test(String(question ?? "")));
  return hits.length === 1 ? hits[0] : null;
}

/**
 * recordVitals: extracted.vitals. answered: the nurse's answered cards [{ time, question, answer }].
 * Returns one item per vital that has a clear record reading AND a clear nurse reading.
 */
export function compareVitals(recordVitals, answered) {
  const v = recordVitals && typeof recordVitals === "object" ? recordVitals : {};
  const latest = new Map(); // the nurse's newest clear reading per vital
  for (const a of Array.isArray(answered) ? answered : []) {
    const vital = vitalAskedAbout(a?.question);
    if (!vital) continue;
    const reported = readingIn(vital.key, a?.answer);
    if (reported) latest.set(vital.key, { reported, time: typeof a.time === "string" ? a.time : "" });
  }
  const out = [];
  for (const vital of VITALS) {
    const mine = latest.get(vital.key);
    const record = readingIn(vital.key, v[vital.record]);
    if (!mine || !record) continue;
    out.push({ key: vital.key, label: vital.label, record, reported: mine.reported, time: mine.time, differs: record !== mine.reported });
  }
  return out;
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function mentions(text, value) {
  const pattern = value.includes("/") ? value.split("/").map(escape).join("\\s*/\\s*") : escape(value);
  // Not part of a bigger number (126, 26.5, 2.26), but a full stop or comma after it is just punctuation.
  return new RegExp(`(?<!\\d)(?<!\\d[./,])${pattern}(?!\\d)(?![./,]\\d)`).test(text);
}

/**
 * Finds vitals that differ between the record and the nurse where some AI text quotes the record's
 * number for that vital but not the nurse's. Returns the labels of those vitals.
 */
export function findUnreconciled(texts, comparison) {
  const out = [];
  for (const c of Array.isArray(comparison) ? comparison : []) {
    if (!c.differs) continue;
    const vital = VITALS.find((x) => x.key === c.key);
    const quoted = (Array.isArray(texts) ? texts : []).some(
      (t) => typeof t === "string" && vital.say.test(t) && mentions(t, c.record) && !mentions(t, c.reported),
    );
    if (quoted) out.push(c.label);
  }
  return out;
}

/** Every piece of text in a nested value. */
export function collectStrings(node, out = []) {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) node.forEach((n) => collectStrings(n, out));
  else if (node && typeof node === "object") Object.values(node).forEach((n) => collectStrings(n, out));
  return out;
}

/** The lines shown to the AI. Empty when nothing can be compared. */
export function vitalsBlock(comparison) {
  if (!Array.isArray(comparison) || comparison.length === 0) return "";
  const lines = comparison.map(
    (c) => `- ${c.label}: record ${c.record} | nurse reported ${c.reported}${c.time ? ` at ${c.time}` : ""} | ${c.differs ? "DIFFER" : "same"}`,
  );
  return `\nVITALS, RECORD vs NURSE-REPORTED (worked out by code, not by you):\n${lines.join("\n")}\n`;
}
