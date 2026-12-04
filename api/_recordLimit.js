/**
 * api/_recordLimit.js
 *
 * One rule for how much of a patient's record every AI route reads.
 * Before this, the same record was cut to 1,200, 1,000, 2,000 and 20,000 characters depending on the
 * route, so the plan, the flags and the specialist could each be working from a different amount.
 *
 * Rule: a cut is never silent. The AI is told what it did not receive and that missing is not normal,
 * and the nurse sees how much was not read.
 */

export const RECORD_LIMIT_DEFAULT = 20000;
const RECORD_LIMIT_MIN = 1000;

/** The limit in characters. RECORD_LIMIT_CHARS can lower it (1,000 to 20,000) if the AI service pushes back. */
export function recordLimit(env = process.env) {
  const n = Number.parseInt(env?.RECORD_LIMIT_CHARS, 10);
  return Number.isInteger(n) && n >= RECORD_LIMIT_MIN && n <= RECORD_LIMIT_DEFAULT ? n : RECORD_LIMIT_DEFAULT;
}

/** Cuts the END of the record (the oldest recent entries). The timeline and diagnoses at the start are kept. */
export function limitRecord(text, limit = recordLimit()) {
  const s = typeof text === "string" ? text : "";
  const total = s.length;
  if (total <= limit) return { text: s, total, used: total, notRead: 0, cut: false };
  return { text: s.slice(0, limit), total, used: limit, notRead: total - limit, cut: true };
}

/** Added to the AI prompt only when part of the record was left out. */
export function cutNoteForPrompt(coverage) {
  if (!coverage || !coverage.cut) return "";
  return (
    `\nNOTE: the record is longer than can be read here. The last ${coverage.notRead} characters ` +
    `(of ${coverage.total}) were NOT given to you. Anything not in the text above is UNKNOWN. ` +
    `Never treat it as normal, done or absent because it is not mentioned.\n`
  );
}

/** The part the app shows the nurse. Set by the server, never by the AI. */
export function coverageForClient(coverage) {
  return { total: coverage.total, used: coverage.used, notRead: coverage.notRead, cut: coverage.cut };
}
