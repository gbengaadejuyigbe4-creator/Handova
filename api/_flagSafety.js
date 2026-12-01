/**
 * api/_flagSafety.js
 *
 * Checks applied to AI-written risk flags before they reach a nurse.
 * Pure functions, no network. The leading underscore keeps Vercel from treating
 * this file as an API route.
 *
 * These checks do not make a flag clinically correct. They make sure a flag is
 * well-formed, is labelled as an AI draft, never rates the patient lower than
 * the flags themselves, and shows any figure that cannot be found in the record.
 */

const SEVERITIES = ["CRITICAL", "HIGH", "WATCH"];
const RISK_LEVELS = ["LOW", "MODERATE", "HIGH", "CRITICAL"];
const MAX_FLAGS = 5;

export const FLAG_NOTICE =
  "AI-generated draft. Verify against the patient's chart before acting. " +
  "This is not a validated clinical rule. Escalation thresholds and actions " +
  "follow your unit's protocol.";

const asText = (v) => (typeof v === "string" ? v.trim() : v == null ? "" : String(v).trim());

// Numbers followed by a time unit ("every 15 minutes", "7-14 days") describe general
// medical timing, not values taken from the record, so they are not checked.
const TIME_UNIT_AFTER = /^\s*(?:-\s*\d+(?:\.\d+)?\s*)?(?:hours?|hrs?|h\b|minutes?|mins?|days?|weeks?|months?|years?|hourly)/i;

function numberKey(token) {
  const n = Number(token);
  return Number.isFinite(n) ? String(n) : token;
}

// Record references the AI writes beside a statement: "(F7)", "(R16)", "(R46-R48)", "(F4, R16)".
// They point at the record; they are not clinical figures, so they must not be checked as figures.
const CITATION_LABEL = /\b[FR]\d{1,3}(?:\s*[-\u2013]\s*[FR]?\d{1,3})?\b/g;

/**
 * Returns the figures in `text` that do not appear anywhere in `recordText`.
 * Whole numbers below 10, years, numbers followed by a time unit, and record
 * references such as (R16) or (F7) are ignored.
 */
export function findUngroundedNumbers(text, recordText) {
  const record = new Set();
  for (const m of String(recordText || "").matchAll(/\d+(?:\.\d+)?/g)) {
    record.add(m[0]);
    record.add(numberKey(m[0]));
  }

  const missing = [];
  const source = String(text || "").replace(CITATION_LABEL, " ");
  for (const m of source.matchAll(/\d+(?:\.\d+)?/g)) {
    const token = m[0];
    const isDecimal = token.includes(".");
    if (!isDecimal && token.length === 1) continue;
    if (!isDecimal && Number(token) < 10) continue;
    if (!isDecimal && /^(19|20)\d\d$/.test(token)) continue;
    const after = source.slice(m.index + token.length);
    if (TIME_UNIT_AFTER.test(after)) continue;
    if (record.has(token) || record.has(numberKey(token))) continue;
    if (!missing.includes(token)) missing.push(token);
  }
  return missing;
}

/**
 * The app sets the overall risk rating itself (never lower than the worst flag).
 * If the AI's summary also states a level ("at moderate risk"), it can contradict
 * the badge. This removes the level word and leaves the rest of the sentence.
 * It never changes the rating upwards or downwards; it only drops the adjective.
 */
export function stripRiskLevelWords(summary) {
  return String(summary || "")
    .replace(/\b(?:low|moderate|high|critical)(?:\s+|-)(?=risk\b)/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// Specific treatments or procedures. A nurse-facing draft may say "discuss with the physician"; it must
// not name a treatment to start. This is a safety net on top of the prompt, not a complete list.
const TREATMENT_TERMS =
  /\b(?:vasopressors?|inotropes?|noradrenaline|norepinephrine|adrenaline|epinephrine|dopamine|dobutamine|vasopressin|fluid\s+bolus|bolus|fluid\s+resuscitation|intubat\w*|mechanical\s+ventilation|thromboly\w*|alteplase|tpa|defibrillat\w*|cardioversion|transfus\w*)\b/i;

export const TREATMENT_REPLACEMENT =
  "Discuss with the physician what this patient needs. Escalate per your unit's protocol.";

/** True when a suggested action names a specific treatment or procedure. */
export function namesTreatment(text) {
  return TREATMENT_TERMS.test(String(text || ""));
}

/**
 * Validates and tidies the AI's reply. Throws if it is not usable.
 */
export function normalizeFlagsResult(result, recordText = "") {
  if (!result || typeof result !== "object" || !Array.isArray(result.flags)) {
    throw new Error("AI returned flags in an unexpected format.");
  }

  const flags = result.flags
    .filter((f) => f && typeof f === "object" && asText(f.title))
    .slice(0, MAX_FLAGS)
    .map((f) => {
      const severity = SEVERITIES.includes(asText(f.severity).toUpperCase())
        ? asText(f.severity).toUpperCase()
        : "WATCH";
      const flag = {
        title: asText(f.title),
        detail: asText(f.detail),
        severity,
        action: asText(f.action),
      };
      if (namesTreatment(flag.action)) {
        flag.action = TREATMENT_REPLACEMENT;
        flag.actionReplaced = true; // the AI named a treatment; the nurse sees a plain escalation prompt instead
      }
      const unverified = findUngroundedNumbers(`${flag.title} ${flag.detail} ${flag.action}`, recordText);
      if (unverified.length > 0) flag.unverifiedNumbers = unverified;
      return flag;
    });

  // The overall rating may never be lower than the most severe flag.
  const floor = flags.some((f) => f.severity === "CRITICAL")
    ? "CRITICAL"
    : flags.some((f) => f.severity === "HIGH")
    ? "HIGH"
    : "LOW";
  const claimed = RISK_LEVELS.includes(asText(result.overallRisk).toUpperCase())
    ? asText(result.overallRisk).toUpperCase()
    : floor;
  const overallRisk = RISK_LEVELS.indexOf(claimed) >= RISK_LEVELS.indexOf(floor) ? claimed : floor;

  return {
    flags,
    overallRisk,
    riskSummary: stripRiskLevelWords(asText(result.riskSummary)),
    aiDraft: true,
    notice: FLAG_NOTICE,
  };
}
