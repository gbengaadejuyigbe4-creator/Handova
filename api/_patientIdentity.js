/**
 * api/_patientIdentity.js
 *
 * Keeps the patient's name apart from the clinicians' names.
 *
 * Why: the EMR text is filtered down to medical lines before the AI sees it, so the
 * line carrying the patient's name was usually dropped, while doctors' names inside
 * consultation lines survived. The AI then returned a doctor as the patient.
 *
 * This module (pure, no network) does three things:
 *   1. findPatientNameCandidate: reads an explicitly labelled patient name from the raw text.
 *   2. findClinicianNames: collects names that follow Dr / Consultant / Nurse and similar.
 *   3. checkPatientName: tests the AI's answer against the clinician list.
 *
 * It never invents a name. When it cannot be sure, the name comes back empty and the
 * nurse fills it in.
 *
 * NOT yet verified against a real Medikal export; the labels below are the common ones.
 */

const NAME_WORD = "[A-Za-z][A-Za-z'\u2019.-]*";
// Two to four words, e.g. "ADEBAYO TUNDE" or "Mary Ngozi Okafor"
const NAME_VALUE = `${NAME_WORD}(?:\\s+${NAME_WORD}){1,3}`;

// Labels that mean "this is not the patient"
const NOT_PATIENT_LABEL = /(doctor|dr\b|consultant|physician|nurse|surgeon|clinician|registrar|officer|attending|reviewed|seen|prescrib|signed|entered|recorded|written|next\s*of\s*kin|nok|relative|guardian|husband|wife|spouse|father|mother|brother|sister|informant|police|investigating)/i;

const TITLE = "(?:dr|doctor|prof|professor|consultant|physician|registrar|surgeon|mo|nurse|sn|nso|cho|chew|matron)";

const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();

const normalise = (s) =>
  clean(s)
    .toLowerCase()
    .replace(/\b(dr|doctor|prof|professor|mr|mrs|miss|ms|nurse|sn)\b\.?/g, " ")
    .replace(/[^a-z\s'-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const tokens = (s) => normalise(s).split(" ").filter((t) => t.length >= 2);

/** Explicitly labelled patient name from the raw text, or "". */
export function findPatientNameCandidate(rawText) {
  const lines = String(rawText || "").split("\n").map(clean).filter(Boolean);

  // 1. "Patient Name: X" or "Patient: X", the strongest signal, anywhere in the record
  const strong = /^(?:patient(?:'s)?\s*name|name\s+of\s+patient|patient)\s*[:\-\u2013]\s*(.+)$/i;
  // 2. a bare "Name: X", only trusted near the top (the demographics block)
  const weak = /^name\s*[:\-\u2013]\s*(.+)$/i;

  const pick = (re, from, to) => {
    for (let i = from; i < Math.min(lines.length, to); i++) {
      const m = lines[i].match(re);
      if (!m) continue;
      // cut the value at the next field label on the same line ("Age:", "Sex:" ...)
      const value = clean(m[1].split(/\s{2,}|\b(?:age|sex|gender|ward|bed|hosp|folder|dob|date)\b\s*[:\-]/i)[0]);
      if (new RegExp(`^${NAME_VALUE}$`).test(value) && !NOT_PATIENT_LABEL.test(value) && !/\d/.test(value)) {
        return value;
      }
    }
    return "";
  };

  return pick(strong, 0, lines.length) || pick(weak, 0, 40);
}

const ROLE_WORDS = new Set(["dr", "doctor", "prof", "professor", "consultant", "physician", "registrar", "surgeon", "mo", "nurse", "sn", "nso", "cho", "chew", "matron", "medical", "officer", "house", "senior", "junior", "resident", "on", "call"]);
const STOP_WORDS = new Set(["reviewed", "review", "seen", "by", "the", "and", "on", "at", "for", "in", "of", "to", "who", "has", "was", "is", "with", "patient", "said", "ordered", "advised", "recommended", "requested", "prescribed", "noted"]);

// Cut a captured name at the first ordinary word, drop role words, keep at most 3 words.
function trimClinicianName(raw) {
  const out = [];
  for (const w of clean(raw).split(" ")) {
    const k = w.toLowerCase().replace(/[^a-z]/g, "");
    if (STOP_WORDS.has(k)) break;
    if (ROLE_WORDS.has(k)) continue;
    out.push(w.replace(/[.,;:]+$/, ""));
    if (out.length === 3) break;
  }
  return out.join(" ");
}

/** Names of clinicians mentioned in the record, as plain strings. */
export function findClinicianNames(rawText) {
  const found = new Set();
  const text = String(rawText || "");

  // "Dr Ade Bola", "Dr. Bola", "Consultant Obi", "Nurse Joy" (capitalised words only, so ordinary words are not swallowed)
  const titled = /\b(?:Dr|DR|Doctor|DOCTOR|Prof|PROF|Professor|Consultant|CONSULTANT|Physician|Registrar|Surgeon|Nurse|NURSE|SN|NSO|CHO|CHEW|Matron)\b\.?\s+([A-Z][A-Za-z'\u2019-]*(?:\s+[A-Z][A-Za-z'\u2019-]*){0,3})/g;
  for (const m of text.matchAll(titled)) {
    const n = trimClinicianName(m[1]);
    if (n) found.add(n);
  }

  // "Seen by: X", "Reviewed by: X", "Consultant: X", "Doctor: X", "Attending: X", "Entered by: X"
  const labelled = /(?:seen|reviewed|attended|entered|recorded|prescribed|ordered|signed|written|done|administered|checked)\s+by|doctor|physician|consultant|surgeon|attending|registrar|nurse|clinician/i;
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*([A-Za-z' ]{3,40}?)\s*[:\-\u2013]\s*(.+)$/);
    if (m && labelled.test(m[1])) {
      const v = clean(m[2]);
      if (new RegExp(`^(?:${TITLE}\\b\\.?\\s+)?${NAME_VALUE}$`, "i").test(v) && !/\d/.test(v)) {
        const n = trimClinicianName(v);
        if (n) found.add(n);
      }
    }
  }

  return [...found].filter((n) => tokens(n).length > 0);
}

/**
 * True when `name` looks like one of the clinicians.
 * A shared surname alone is not enough (a patient may share a surname with a doctor):
 *   - a one-word clinician name only matches a one-word answer that is the same word
 *   - a longer clinician name matches when all of its words appear in the answer, or the answer is all inside it
 */
export function isClinicianName(name, clinicians) {
  const t = tokens(name);
  if (t.length === 0) return false;
  for (const c of clinicians) {
    const ct = tokens(c);
    if (ct.length === 0) continue;
    if (ct.length === 1) {
      if (t.length === 1 && t[0] === ct[0]) return true;
      continue;
    }
    const allOfClinicianInName = ct.every((x) => t.includes(x));
    const allOfNameInClinician = t.length >= 2 && t.every((x) => ct.includes(x));
    if (allOfClinicianInName || allOfNameInClinician) return true;
  }
  return false;
}

/**
 * Check the AI's answer.
 * Returns { name, nameCheck } where nameCheck is one of:
 *   "ok"                   the AI's name stands
 *   "replaced"             the AI named a clinician; replaced by the labelled patient name
 *   "removed_clinician"    the AI named a clinician and no labelled patient name exists; left empty
 *   "from_label"           the AI left it empty; filled from the labelled patient name
 *   "not_found"            no patient name could be established; left empty
 *   "differs_from_label"   the AI's name and the labelled name disagree; the labelled name is used
 */
export function checkPatientName(aiName, rawText) {
  const ai = clean(aiName);
  const candidate = findPatientNameCandidate(rawText);
  const clinicians = findClinicianNames(rawText);

  if (ai && isClinicianName(ai, clinicians)) {
    return candidate
      ? { name: candidate.toUpperCase(), nameCheck: "replaced" }
      : { name: "", nameCheck: "removed_clinician" };
  }
  if (!ai) {
    return candidate
      ? { name: candidate.toUpperCase(), nameCheck: "from_label" }
      : { name: "", nameCheck: "not_found" };
  }
  if (candidate && tokens(ai).filter((t) => tokens(candidate).includes(t)).length === 0) {
    return { name: candidate.toUpperCase(), nameCheck: "differs_from_label" };
  }
  return { name: ai, nameCheck: "ok" };
}

/** A labelled block for the AI prompt, so the name has a clear home. */
export function buildIdentityContext(rawText) {
  const candidate = findPatientNameCandidate(rawText);
  const clinicians = findClinicianNames(rawText).slice(0, 15);
  const lines = String(rawText || "").split("\n").map(clean).filter(Boolean);
  const header = lines.slice(0, 15).join("\n");
  let out = `[PATIENT HEADER first lines of the record, unfiltered]:\n${header}\n---\n`;
  out += `[PATIENT NAME as labelled in the record]: ${candidate || "none found"}\n---\n`;
  if (clinicians.length) {
    out += `[CLINICIAN NAMES, these are staff and are NEVER the patient]:\n${clinicians.join("\n")}\n---\n`;
  }
  return out;
}
