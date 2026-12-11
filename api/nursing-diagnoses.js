/**
 * api/nursing-diagnoses.js — Handova
 *
 * Up to five nursing diagnoses in NANDA-style wording, each with its own nursing care plan.
 * AI draft for the nurse to check. Every "as evidenced by" point must quote the record or the nurse's own
 * words, and is verified on the server (api/_diagnoses.js). No thresholds, no doses, no orders.
 */

import { gemini, corsHeaders, getRealIP, isRateLimited } from "./_groq.js";
import { guard, patientRoute } from "./_auth.js";
import { limitRecord, cutNoteForPrompt, coverageForClient } from "./_recordLimit.js";
import { normalizeNurseReported, nurseReportedForPrompt, MAX_NOTES_CHARS } from "./_nurseReported.js";
import { recordTextFor } from "./_escalation.js";
import { normalizeDiagnoses, MAX_DIAGNOSES } from "./_diagnoses.js";

function buildPrompt(extracted, coverage, nurseReported, nurseQueries) {
  const { name, currentDiagnosis, initialDiagnosis, doctorsPlan, medsAdministered, summary, vitals } = extracted;
  return `You are helping a Nigerian ward nurse write nursing diagnoses for one patient. Write up to ${MAX_DIAGNOSES} nursing diagnoses in NANDA-style wording (a human response to the condition, for example a pain, a risk or a deficit, NOT a medical disease name), each with its own nursing care plan.

PATIENT RECORD:
Name: ${name || "Unknown"}
Current Diagnosis: ${currentDiagnosis || "Not recorded"}
Initial Diagnosis: ${initialDiagnosis || "Same as current"}
Clinical Summary: ${summary || "Not available"}
Doctor's Plan: ${doctorsPlan || "Not recorded"}
Active Medications: ${medsAdministered || "Not recorded"}
Latest Vitals on record: BP: ${vitals?.bp || "—"} | Pulse: ${vitals?.pulse || "—"} | Temp: ${vitals?.temp || "—"} | SpO2: ${vitals?.spo2 || "—"} | RBS: ${vitals?.rbs || "—"}
Full HMS Clinical Text: ${coverage.text || "Not available"}${cutNoteForPrompt(coverage)}
${nurseReportedForPrompt(nurseReported)}
NURSE'S OWN NOTES: ${nurseQueries ? nurseQueries : "None"}

RULES:
- A diagnosis is YOUR interpretation. It is a draft for the nurse. Never write it as if the record said it.
- "diagnosis" is the LABEL ONLY, for example "Acute pain" or "Risk for infection". Put the cause in "relatedTo". Never write "related to" or "as evidenced by" inside the label.
- For an actual problem, every evidence point must show that the problem IS present. Never use a finding that shows it is absent (for example, "clean and dry" does not support "impaired skin integrity"). If the only evidence points the other way, do not write that diagnosis.
- For a "Risk for ..." diagnosis, the evidence points are the risk factors that are present, quoted in the same way.
- "evidence" lists what supports the diagnosis. Each point needs a "quote": the EXACT words copied from the record text above ("source": "record"), or from what the nurse reported or wrote ("source": "nurse"). Do not paraphrase the quote. If you cannot quote it, do not use it.
- Never use a skipped question as evidence. Skipped means unknown.
- Do NOT write normal ranges, targets, thresholds, doses, volumes or any number to compare against.
- Do NOT order, give, start, stop or change medicines. The doctor's orders are in the main plan.
- "interventions" are nursing actions the nurse can do herself (observe, position, comfort, teach, document, report to the doctor). Give 2 to 5, each with a short rationale.
- "goal" is what the nurse hopes to see, in words only. "evaluation" is how she will know, in words only.
- If the record does not support five diagnoses, write fewer. Never pad.

OUTPUT: a JSON array only, no markdown, no preamble:
[{"diagnosis":"NANDA-style label","relatedTo":"the cause, from the record","evidence":[{"finding":"what was found","source":"record","quote":"exact words copied"}],"goal":"...","interventions":[{"action":"...","rationale":"..."}],"evaluation":"..."}]`;
}

/** Reads a JSON array out of the AI reply, with or without a code fence or a sentence around it. */
export function parseDiagnosisList(raw) {
  const clean = String(raw || "").replace(/<thinking>[\s\S]*?<\/thinking>/gi, "").replace(/^```json\n?|^```\n?|```$/gm, "").trim();
  for (const a of [clean, (clean.match(/\[[\s\S]*\]/) || [])[0], (clean.match(/\{[\s\S]*\}/) || [])[0]]) {
    if (!a) continue;
    try {
      const v = JSON.parse(a);
      if (Array.isArray(v)) return v;
      if (v && Array.isArray(v.diagnoses)) return v.diagnoses;
    } catch { /* try the next form */ }
  }
  throw new Error("Could not read the diagnoses from the AI reply.");
}

const AUTH_POLICY = patientRoute("/api/nursing-diagnoses");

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
  if (isRateLimited(ip, 8, 60000)) {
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

  const { extracted, filteredText, nurseQueries } = body || {};
  if (!extracted || typeof extracted !== "object") {
    res.writeHead(400, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ error: "Missing clinical data." }));
    return;
  }
  if (typeof nurseQueries === "string" && nurseQueries.length > MAX_NOTES_CHARS) {
    res.writeHead(400, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ error: `Your notes are longer than ${MAX_NOTES_CHARS} characters. Shorten them and try again.` }));
    return;
  }

  try {
    console.log(`[Handova Diagnoses] Generating for IP: ${ip}`);
    const coverage = limitRecord(filteredText);
    const nurseReported = normalizeNurseReported(body.nurseReported);
    const notes = typeof nurseQueries === "string" ? nurseQueries : "";
    const text = await gemini(buildPrompt(extracted, coverage, nurseReported, notes), { temperature: 0.1, maxOutputTokens: 3000 });

    // What the nurse herself said: her answered cards and her notes. Skipped questions are not in here.
    const nurseText = [...nurseReported.answered.map((a) => a.answer), notes].filter(Boolean).join("\n");
    const { items, dropped } = normalizeDiagnoses(parseDiagnosisList(text), recordTextFor(extracted, coverage.text), nurseText);

    console.log(`[Handova Diagnoses] ${items.length} kept, ${dropped.diagnoses} dropped for IP: ${ip}`);
    res.writeHead(200, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ diagnoses: items, dropped, aiDraft: true, recordCoverage: coverageForClient(coverage) }));
  } catch (err) {
    console.error("[Handova Diagnoses] Error:", err.message);
    res.writeHead(500, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ error: "Nursing diagnoses failed: " + err.message }));
  }
}
