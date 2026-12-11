/**
 * api/_nurseReported.js
 *
 * What the nurse typed in the assessment cards, checked on the server before it reaches the plan.
 *
 * Rules:
 *  - It is labelled as REPORTED BY THE NURSE, never as documented in the hospital record.
 *  - A skipped question is passed on as NOT ASSESSED / UNKNOWN. It is never "normal" and never an answer.
 *  - Nothing is cut silently: an entry that is too long or malformed is dropped and counted.
 */

/** The nurse's own typed notes. The screen stops her at this length, and the server refuses more rather than cut it. */
export const MAX_NOTES_CHARS = 2000;
export const MAX_ENTRIES = 30;
export const MAX_QUESTION_CHARS = 300;
export const MAX_ANSWER_CHARS = 1000;

const TIME = /^\d{2}:\d{2}$/;

export function normalizeNurseReported(raw) {
  const out = { answered: [], skipped: [], dropped: 0 };
  if (!raw || typeof raw !== "object") return out;

  const answered = Array.isArray(raw.answered) ? raw.answered : [];
  const skipped = Array.isArray(raw.skipped) ? raw.skipped : [];

  for (const a of answered) {
    const question = typeof a?.question === "string" ? a.question.trim() : "";
    const answer = typeof a?.answer === "string" ? a.answer.trim() : "";
    if (!question || !answer || question.length > MAX_QUESTION_CHARS || answer.length > MAX_ANSWER_CHARS || out.answered.length >= MAX_ENTRIES) {
      out.dropped++;
      continue;
    }
    out.answered.push({ time: TIME.test(a?.time) ? a.time : "", question, answer });
  }
  for (const s of skipped) {
    const question = typeof s?.question === "string" ? s.question.trim() : "";
    if (!question || question.length > MAX_QUESTION_CHARS || out.skipped.length >= MAX_ENTRIES) {
      out.dropped++;
      continue;
    }
    out.skipped.push({ question });
  }
  return out;
}

export const MAX_UPDATES = 10;
export const MAX_UPDATE_CHARS = 1000;

/** The mid-shift updates the nurse typed. The newest 10 are kept, and the rest are counted, never hidden. */
export function normalizeUpdates(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const good = [];
  let dropped = 0;
  for (const u of list) {
    const text = typeof u?.text === "string" ? u.text.trim() : "";
    if (!text || text.length > MAX_UPDATE_CHARS) { dropped++; continue; }
    good.push({ time: TIME.test(u?.time) ? u.time : "", text });
  }
  const items = good.slice(-MAX_UPDATES);
  return { items, dropped: dropped + (good.length - items.length) };
}

/** The block added to the plan prompt. Empty when the nurse reported nothing and skipped nothing. */
export function nurseReportedForPrompt(n) {
  if (!n || (n.answered.length === 0 && n.skipped.length === 0)) return "";
  const lines = [];
  if (n.answered.length) {
    lines.push("NURSE-REPORTED THIS SHIFT (typed by the nurse at the bedside, NOT from the hospital record; it is a report, not documented fact):");
    for (const a of n.answered) lines.push(`- ${a.time || "time not given"} | Q: ${a.question} | Nurse reported: ${a.answer}`);
  }
  if (n.skipped.length) {
    lines.push("NOT ASSESSED (the nurse skipped these; their status is UNKNOWN. Never treat them as normal, stable or done):");
    for (const s of n.skipped) lines.push(`- ${s.question}`);
  }
  lines.push("If a nurse report differs from the record, say they differ and ask the nurse to verify. Do not choose between them.");
  return `\n${lines.join("\n")}\n`;
}
