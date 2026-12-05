/**
 * api/assessment-questions.js — Handova
 *
 * Patient-specific assessment questions for the nurse, asked one card at a time before the care plan.
 * They ask what to check or report (recent vitals, useful nursing assessments). They never say what a
 * value means: no normal ranges, thresholds, doses or treatment. See api/_assessmentSafety.js.
 *
 * AI draft. Every question is checked on the server before it is shown.
 */

import { gemini, corsHeaders, getRealIP, isRateLimited } from "./_groq.js";
import { guard, patientRoute } from "./_auth.js";
import { limitRecord, cutNoteForPrompt, coverageForClient } from "./_recordLimit.js";
import { normalizeAssessmentQuestions } from "./_assessmentSafety.js";

function buildPrompt(extracted, coverage) {
  const {
    name, currentDiagnosis, initialDiagnosis, doctorsPlan, medsAdministered,
    vitals, unreviewedResults, flags, summary,
  } = extracted;

  return `You are helping a Nigerian ward nurse decide what to check at the bedside before she plans her shift. Write 4 to 6 short questions that ask her to report recent vitals and useful nursing assessments for THIS patient, based only on the record below.

PATIENT CLINICAL RECORD:
Name: ${name || "Unknown"}
Current Diagnosis: ${currentDiagnosis || "Not recorded"}
Initial Diagnosis: ${initialDiagnosis || "Same as current"}
Clinical Summary: ${summary || "Not available"}
Doctor's Plan: ${doctorsPlan || "Not recorded"}
Active Medications: ${medsAdministered || "Not recorded"}
Latest Vitals on record: BP: ${vitals?.bp || "—"} | Pulse: ${vitals?.pulse || "—"} | Temp: ${vitals?.temp || "—"} | SpO2: ${vitals?.spo2 || "—"} | RBS: ${vitals?.rbs || "—"}
Unreviewed Lab Results: ${unreviewedResults?.length > 0 ? unreviewedResults.join("\\n") : "None flagged"}
Clinical Flags: ${flags?.length > 0 ? flags.join("\\n") : "None flagged"}
Full HMS Clinical Text: ${coverage.text || "Not available"}${cutNoteForPrompt(coverage)}

RULES:
- Each question asks the nurse to MEASURE, OBSERVE or REPORT one thing, and ends with a question mark.
- Tie each question to something in THIS record (the diagnosis, a medicine, a recent result). Do not ask generic questions.
- Do NOT say what a value means. Never include a normal range, a target, a threshold, a number to compare against, a dose, or any treatment instruction.
- Do NOT ask her to give, start, stop or change anything. You only ask what she has found.
- "why" is one short sentence saying why this patient needs this check, taken from the record. No numbers to compare against.
- "kind" is "vital" for a measurement, or "assessment" for something she observes or asks the patient.
- If the record does not give you a reason to ask something, do not ask it.

OUTPUT: a JSON array only, no markdown, no preamble:
[{"question":"...?","why":"...","kind":"vital"}]`;
}

/** Reads a JSON array out of the AI reply, with or without a code fence or a sentence around it. */
export function parseQuestionList(text) {
  const clean = String(text || "").replace(/<thinking>[\s\S]*?<\/thinking>/gi, "").replace(/^```json\n?|^```\n?|```$/gm, "").trim();
  const attempts = [clean, (clean.match(/\[[\s\S]*\]/) || [])[0], (clean.match(/\{[\s\S]*\}/) || [])[0]];
  for (const a of attempts) {
    if (!a) continue;
    try {
      const v = JSON.parse(a);
      if (Array.isArray(v)) return v;
      if (v && Array.isArray(v.questions)) return v.questions;
    } catch { /* try the next form */ }
  }
  throw new Error("Could not read the questions from the AI reply.");
}

const AUTH_POLICY = patientRoute("/api/assessment-questions");

export default async function handler(req, res) {
  if (req.method === "OPTIONS") { res.writeHead(204, corsHeaders); res.end(); return; }
  if (req.method !== "POST") {
    res.writeHead(405, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ error: "Method not allowed" }));
    return;
  }

  // Sign-in, role and request limit (off until AUTH_ENFORCED=true). Runs before any work or AI call.
  if (!(await guard(req, res, AUTH_POLICY))) return;

  const ip = getRealIP(req);
  if (isRateLimited(ip, 10, 60000)) {
    res.writeHead(429, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ error: "Too many requests. Please wait a moment." }));
    return;
  }

  if (!process.env.GEMINI_API_KEY) {
    res.writeHead(500, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ error: "Server configuration error." }));
    return;
  }

  let body;
  try {
    body = typeof req.body === "string" ? JSON.parse(req.body) : req.body;
  } catch {
    res.writeHead(400, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ error: "Invalid request format." }));
    return;
  }

  const { extracted, filteredText } = body || {};
  if (!extracted || typeof extracted !== "object") {
    res.writeHead(400, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ error: "Missing clinical data." }));
    return;
  }

  try {
    console.log(`[Handova Assessment] Generating for IP: ${ip}`);
    const coverage = limitRecord(filteredText);
    const text = await gemini(buildPrompt(extracted, coverage), { temperature: 0.1, maxOutputTokens: 1200 });
    const { questions, dropped } = normalizeAssessmentQuestions(parseQuestionList(text));
    console.log(`[Handova Assessment] ${questions.length} questions kept, ${dropped} dropped for IP: ${ip}`);
    res.writeHead(200, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ questions, dropped, aiDraft: true, recordCoverage: coverageForClient(coverage) }));
  } catch (err) {
    console.error("[Handova Assessment] Error:", err.message);
    res.writeHead(500, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ error: "Assessment questions failed: " + err.message }));
  }
}
