/**
 * api/_briefSafety.js
 *
 * Tidies the AI's handover brief before it reaches a nurse.
 *
 * The brief used to rank every patient IMMEDIATE / HIGH / WATCH / STABLE with time limits
 * ("within 15 minutes") and rate the whole shift's complexity. Those ratings were the AI's own
 * judgement, not a hospital rule. This module removes them, keeps the patients in the order the
 * nurse gave them, and applies the same safety nets as the flags:
 *   - no treatment named as something to start
 *   - no invented time limits
 *   - figures that are not in the summaries the AI was given are marked, not hidden
 *
 * Pure: no network, no AI.
 */

import { TREATMENT_REPLACEMENT, findUngroundedNumbers, namesTreatment } from "./_flagSafety.js";

const text = (v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

// "within 15 minutes", "in the next 2 hours": a time limit the AI made up
const TIME_LIMIT = /\s*(?:\b(?:within|in the next|inside)\s+(?:the\s+)?(?:first\s+)?\d+\s*(?:minutes?|mins?|hours?|hrs?)\b|\b(?:within|in)\s+(?:the\s+)?first\s+(?:hour|15 minutes)\b)/gi;

/** Removes an invented time limit from a sentence. */
export function stripTimeLimits(s) {
  return text(String(s || "").replace(TIME_LIMIT, ""));
}

/**
 * @param {object} raw       what the AI returned
 * @param {string} sourceText the summaries the AI was given, used to check figures
 * @returns {{brief:Array, wardOverview:string, mostImportant:string, notice:string}}
 */
export function normalizeBrief(raw, sourceText = "") {
  if (!raw || !Array.isArray(raw.brief)) throw new Error("The brief was not in the expected form.");

  const brief = raw.brief
    .filter((b) => b && text(b.patientName))
    .map((b) => {
      let firstAction = stripTimeLimits(b.firstAction);
      let actionReplaced = false;
      if (namesTreatment(firstAction)) {
        firstAction = TREATMENT_REPLACEMENT;
        actionReplaced = true;
      }
      const clinicalReason = text(b.clinicalReason);
      const pending = text(b.pending);
      const item = {
        patientName: text(b.patientName),
        firstAction,
        clinicalReason,
        pending,
        unverifiedNumbers: findUngroundedNumbers(`${firstAction} ${clinicalReason} ${pending}`, sourceText),
      };
      if (actionReplaced) item.actionReplaced = true;
      return item; // no priority, no emoji
    });

  if (brief.length === 0) throw new Error("The brief had no patients.");

  const mostImportant = stripTimeLimits(raw.mostImportant);
  return {
    brief,
    wardOverview: text(raw.wardOverview),
    mostImportant,
    mostImportantUnverified: findUngroundedNumbers(mostImportant, sourceText),
    notice: "AI draft built from the shift plans. Patients are listed in the order you entered them. Check against the charts before handover.",
  };
}
