/**
 * api/predict-flags.js — Handova v12.5
 *
 * Predictive clinical flags (AI draft, generated through the shared LLM helper).
 * Author: Gbenga Adejuyigbe, RN, BNSc
 */

import { gemini, extractJson, corsHeaders, getRealIP, isRateLimited } from "./_groq.js";
import { normalizeFlagsResult } from "./_flagSafety.js";
import { guard, patientRoute } from "./_auth.js";
import { limitRecord, cutNoteForPrompt, coverageForClient } from "./_recordLimit.js";

function buildFlagsPrompt(extracted, coverage) {
  const { name, currentDiagnosis, initialDiagnosis, doctorsPlan, medsAdministered, vitals, unreviewedResults, flags, summary } = extracted;

  return `You are a senior Nigerian ward nurse with 15 years of clinical experience. Generate predictive clinical flags for the patient below — specific warnings about what could go wrong this shift, what to watch for, and what to do.

These are NOT generic nursing reminders. They must be derived from THIS patient's specific diagnosis, medications, vitals, and clinical history.

PATIENT CLINICAL RECORD:
Name: ${name || "Unknown"}
Current Diagnosis: ${currentDiagnosis || "Not recorded"}
Initial Diagnosis: ${initialDiagnosis || "Same as current"}
Clinical Summary: ${summary || "Not available"}
Doctor's Plan: ${doctorsPlan || "Not recorded"}
Active Medications: ${medsAdministered || "Not recorded"}
Latest Vitals: BP: ${vitals?.bp || "—"} | Pulse: ${vitals?.pulse || "—"} | Temp: ${vitals?.temp || "—"} | SpO2: ${vitals?.spo2 || "—"} | RBS: ${vitals?.rbs || "—"}
Unreviewed Results: ${unreviewedResults?.length > 0 ? unreviewedResults.join("\n") : "None"}
Clinical Flags: ${flags?.length > 0 ? flags.join("\n") : "None"}
Full HMS Clinical Text: ${coverage.text || "Not available"}${cutNoteForPrompt(coverage)}

SEVERITY LEVELS:
- CRITICAL — immediate danger, life-threatening if missed
- HIGH — significant risk this shift, requires proactive monitoring
- WATCH — lower urgency but clinically relevant

INSTRUCTIONS:
1. Generate 2 to 5 flags specific to THIS patient's record
2. If patient is stable with no high-risk features, generate 1-2 WATCH flags only
3. Each flag must be traceable to something in the record. In "detail", say what in the record it is based on. If the record does not mention something, write "not documented in this record" (a missing entry is not proof that it was not done)
4. NUMBERS: copy every value, dose, unit and result exactly as written in the record. Never convert units or calculate new values. If a value or unit looks inconsistent or implausible, do not repeat it as fact; write "value or unit unclear, verify against the chart"
5. The "action" field says what to observe or check and who to discuss it with. Phrase it as a consideration ("Consider...", "Discuss with the physician whether..."). Do NOT invent numeric thresholds, escalation triggers or monitoring intervals. Use a number only if it is written in the record or the doctor's plan. Otherwise write "escalate per your unit's protocol"
6. Never tell the nurse to start, stop, hold or change a medication or dose. You may suggest asking the physician to review it
6b. Do not name specific treatments or procedures to start (for example vasopressors, fluid boluses, intubation, transfusion, thrombolysis). Say "discuss with the physician what this patient needs" instead
7. Do not mention services or equipment that may not exist on the ward (for example rapid response teams, ICU beds or specific infusions). Write "escalate per your unit's protocol" instead
8. In riskSummary, describe the main concerns only. Do not say whether the overall risk is low, moderate, high or critical; the app shows the rating separately
9. This is a draft for a nurse to check, not an order. Do not use commands such as "must", "immediately administer" or "activate"

OUTPUT valid JSON only, no markdown:
{
  "flags": [
    {
      "title": "Short title for the flag",
      "detail": "Full clinical reasoning specific to this patient",
      "severity": "CRITICAL | HIGH | WATCH",
      "action": "What to observe or check and who to discuss it with, phrased as a consideration"
    }
  ],
  "overallRisk": "LOW | MODERATE | HIGH | CRITICAL",
  "riskSummary": "One sentence summary of the patient's overall risk profile for this shift"
}`;
}

const AUTH_POLICY = patientRoute("/api/predict-flags");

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
    res.end(JSON.stringify({ error: "Too many requests. Please wait." }));
    return;
  }

  if (!process.env.GEMINI_API_KEY) {
    res.writeHead(500, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ error: "Server configuration error." }));
    return;
  }

  let body;
  try { body = typeof req.body === "string" ? JSON.parse(req.body) : req.body; }
  catch { res.writeHead(400, { "Content-Type": "application/json", ...corsHeaders }); res.end(JSON.stringify({ error: "Invalid request format." })); return; }

  const { extracted, filteredText } = body;
  if (!extracted) {
    res.writeHead(400, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ error: "Missing patient data." }));
    return;
  }

  try {
    console.log(`[Handova Flags] Generating for IP: ${ip}`);
    const coverage = limitRecord(filteredText);
    const text = await gemini(buildFlagsPrompt(extracted, coverage), { temperature: 0.1, maxOutputTokens: 2000 });
    const parsed = extractJson(text);
    // Validate the shape, label as an AI draft, and flag figures not found in the record.
    const recordText = `${JSON.stringify(extracted)}\n${filteredText || ""}`;
    const result = normalizeFlagsResult(parsed, recordText);
    console.log(`[Handova Flags] Generated ${result?.flags?.length || 0} flags for IP: ${ip}`);
    res.writeHead(200, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ ...result, recordCoverage: coverageForClient(coverage) }));
  } catch (err) {
    console.error("[Handova Flags] Error:", err.message);
    res.writeHead(500, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ error: "Flag generation failed: " + err.message }));
  }
}
