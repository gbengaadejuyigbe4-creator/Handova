/**
 * api/_doseCheck.js
 *
 * The AI must never invent a dose. Every dose it writes into a plan item (for example "40 mg") is looked
 * for in the patient's record, the doctor's orders and what the nurse typed. A dose that is not there is
 * flagged on the item for the nurse to check against the doctor's order. The text is not rewritten.
 */

const DOSE = /\b\d+(?:[.,]\d+)?\s*(?:mg|mcg|µg|g|ml|iu|units?)\b/gi;
const lower = (s) => String(s ?? "").toLowerCase();
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True when the record holds this exact dose: the same number and unit, not part of a bigger number. */
function recordHasDose(haystackLower, dose) {
  const m = dose.toLowerCase().match(/^(\d+(?:[.,]\d+)?)\s*([a-zµ]+)$/);
  if (!m) return false;
  const number = escape(m[1].replace(",", "."));
  return new RegExp(`(?<![\\d.,])${number}\\s*${m[2]}(?![a-z])`).test(haystackLower.replace(/(\d),(\d)/g, "$1.$2"));
}

/** The doses written in a piece of text, as they appear. */
export function dosesIn(text) {
  return typeof text === "string" ? text.match(DOSE) || [] : [];
}

/** Adds item.doseCheck = { notInRecord: [...] } to every item with a dose the record does not contain. */
export function checkDoses(items, sourceText) {
  const haystack = lower(sourceText);
  const list = Array.isArray(items) ? items : [];
  let flagged = 0;
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    delete item.doseCheck; // set here, never by the AI
    const missing = [...new Set(dosesIn(item.intervention).filter((d) => !recordHasDose(haystack, d)))];
    if (missing.length > 0) { item.doseCheck = { notInRecord: missing }; flagged++; }
  }
  return flagged;
}
