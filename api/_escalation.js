/**
 * api/_escalation.js
 *
 * Escalation triggers shown to the nurse must come from the patient's own record (for example a
 * doctor's order to report something), never from the AI's own idea of a safe limit.
 *
 * The AI must give, for each trigger, the exact words of the record it came from. The server keeps a
 * trigger only when:
 *   1. those words really appear in the record, and
 *   2. every number in the trigger also appears in those words (so a made-up limit cannot ride on a real quote).
 * Everything else is dropped. Dropped triggers are not shown, and nothing is invented in their place.
 */

export const MAX_TRIGGERS = 6;
const MIN_SOURCE = 15;
const MAX_TEXT = 300;

const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
const numbers = (s) => (String(s ?? "").match(/\d+(?:[.,/]\d+)*/g) || []).map((n) => n.replace(/,/g, "."));

/** raw: the AI's list of { text, source }. recordText: the record the AI was given. */
export function filterEscalationTriggers(raw, recordText) {
  const list = Array.isArray(raw) ? raw : [];
  const record = norm(recordText);
  const seen = new Set();
  const kept = [];
  let dropped = 0;

  for (const item of list) {
    const text = typeof item?.text === "string" ? item.text.trim() : "";
    const source = typeof item?.source === "string" ? item.source.trim() : "";
    const nSource = norm(source);
    const sourceNumbers = new Set(numbers(source));
    const ok =
      text.length >= 5 && text.length <= MAX_TEXT &&
      nSource.length >= MIN_SOURCE && record.includes(nSource) &&
      numbers(text).every((n) => sourceNumbers.has(n)) &&
      !seen.has(norm(text));
    if (!ok || kept.length >= MAX_TRIGGERS) { dropped++; continue; }
    seen.add(norm(text));
    kept.push(`${text} (from the record: "${source}")`);
  }
  return { kept, dropped };
}

/** The text the record check runs against: everything the AI was given about this patient. */
export function recordTextFor(extracted, recordFromReader) {
  const e = extracted && typeof extracted === "object" ? extracted : {};
  return [recordFromReader, e.doctorsPlan, e.summary, e.initialDiagnosis, e.currentDiagnosis, e.medsAdministered, e.allMedications]
    .filter((v) => typeof v === "string" && v.trim())
    .join("\n");
}
