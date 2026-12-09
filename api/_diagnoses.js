/**
 * api/_diagnoses.js
 *
 * Checks the AI's draft nursing diagnoses before a nurse sees them.
 *
 * A diagnosis is the AI's interpretation, so it is never shown as fact. Each one must be backed by
 * "as evidenced by" points, and each point must quote words that really exist, either in the patient's
 * record or in what the nurse herself typed. A point that quotes nothing real is dropped. A diagnosis with
 * no real point is dropped. Skipped questions are unknown, so they can never be evidence.
 *
 * Also dropped: any limit, normal range or number with a unit (a dose or a threshold), and anything that
 * orders or doses medicines. Medicines belong to the doctor's orders in the main plan, not here.
 */

import { hasThreshold, hasNumberUnit } from "./_assessmentSafety.js";

export const MAX_DIAGNOSES = 5;
const MAX_EVIDENCE = 4;
const MAX_INTERVENTIONS = 5;

const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
const numbers = (s) => (String(s ?? "").match(/\d+(?:[.,/]\d+)*/g) || []).map((n) => n.replace(/,/g, "."));
const text = (v, max) => (typeof v === "string" && v.trim().length > 0 && v.trim().length <= max ? v.trim() : "");

// Medicines are ordered by the doctor and shown in the main plan. A nursing diagnosis does not order them.
const MEDICINE_ORDERING = /\b(administer|prescribe|titrate|bolus|dose|dosage|commence|discontinue|infusion rate)\b/i;

const clean = (s) => !hasThreshold(s) && !hasNumberUnit(s);

function checkEvidence(raw, recordNorm, nurseNorm) {
  const finding = text(raw?.finding, 200);
  const quote = text(raw?.quote, 300);
  const source = raw?.source === "nurse" ? "nurse" : raw?.source === "record" ? "record" : "";
  if (!finding || !quote || !source) return null;
  const nQuote = norm(quote);
  const haystack = source === "record" ? recordNorm : nurseNorm;
  const minLength = source === "record" ? 10 : 3;
  if (nQuote.length < minLength || !haystack.includes(nQuote)) return null;
  // A number in the finding must be in the quote, so a made-up figure cannot ride on a real quote.
  const quoteNumbers = new Set(numbers(quote));
  if (!numbers(finding).every((n) => quoteNumbers.has(n))) return null;
  return { finding, source, quote };
}

/**
 * raw: the AI's list. recordText: the record the AI was given. nurseText: what the nurse typed
 * (her answered cards and her notes). Returns { items, dropped }.
 */
export function normalizeDiagnoses(raw, recordText, nurseText) {
  const list = Array.isArray(raw) ? raw : [];
  const recordNorm = norm(recordText);
  const nurseNorm = norm(nurseText);
  const seen = new Set();
  const items = [];
  const dropped = { diagnoses: 0, evidence: 0, interventions: 0 };

  for (const d of list) {
    const diagnosis = text(d?.diagnosis, 80);
    const key = norm(diagnosis);
    const relatedTo = text(d?.relatedTo, 200);
    const goal = text(d?.goal, 250);
    const evaluation = text(d?.evaluation, 250);

    const evidence = [];
    for (const e of Array.isArray(d?.evidence) ? d.evidence : []) {
      const ok = checkEvidence(e, recordNorm, nurseNorm);
      if (ok && evidence.length < MAX_EVIDENCE) evidence.push(ok);
      else dropped.evidence++;
    }

    const interventions = [];
    for (const i of Array.isArray(d?.interventions) ? d.interventions : []) {
      const action = text(i?.action, 250);
      const rationale = typeof i?.rationale === "string" ? i.rationale.trim().slice(0, 250) : "";
      const ok = action.length >= 5 && clean(action) && clean(rationale) && !MEDICINE_ORDERING.test(action) && !MEDICINE_ORDERING.test(rationale);
      if (ok && interventions.length < MAX_INTERVENTIONS) interventions.push({ action, rationale });
      else dropped.interventions++;
    }

    const valid =
      diagnosis.length >= 3 && !/\d/.test(diagnosis) && !seen.has(key) &&
      evidence.length >= 1 && interventions.length >= 1 &&
      goal && clean(goal) && (!relatedTo || clean(relatedTo)) && (!evaluation || clean(evaluation));
    if (!valid || items.length >= MAX_DIAGNOSES) { dropped.diagnoses++; continue; }

    seen.add(key);
    items.push({ id: `d${items.length + 1}`, diagnosis, relatedTo, evidence, goal, interventions, evaluation });
  }
  return { items, dropped };
}
