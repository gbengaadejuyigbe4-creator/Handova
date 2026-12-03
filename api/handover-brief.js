/**
 * api/handover-brief.js — Handova v12.5
 *
 * Handover brief via Gemini 2.0 Flash. No AI severity, priority or complexity ratings (see _briefSafety.js).
 * Author: Gbenga Adejuyigbe, RN, BNSc
 */

import { gemini, extractJson, corsHeaders, getRealIP, isRateLimited } from "./_groq.js";
import { guard, patientRoute } from "./_auth.js";
import { normalizeBrief } from "./_briefSafety.js";

export function buildBriefPrompt(patients, shiftStart, shiftEnd, nurseCount, totalPatients) {
  const patientSummaries = patients.map((p, i) => `
PATIENT ${i + 1}: ${p.name || "Unknown"}
Diagnosis: ${p.diagnosis || "Not recorded"}
Plan summary: ${p.planSummary || "No plan generated"}
Points raised by the AI draft flags (unverified): ${p.flags?.length > 0 ? p.flags.map(f => f.title).join(", ") : "None"}
End of shift note: ${p.endOfShiftNote || "Not generated"}
Checked interventions: ${p.checkedCount || 0} of ${p.totalCount || 0} completed
`).join("\n---\n");

  const prompt = `You are helping a nurse prepare a handover. Summarise what the plans below say, so the oncoming team knows what to raise first.

SHIFT CONTEXT:
Shift: ${shiftStart || "—"} to ${shiftEnd || "—"}
Nurses on duty: ${nurseCount || "Not specified"}
Total ward patients: ${totalPatients || "Not specified"}
Patients with care plans: ${patients.length}

PATIENT SUMMARIES:
${patientSummaries}

RULES:
1. Keep the patients in the order given. Do NOT rank them, and do NOT label any patient or the shift with a severity, urgency, risk or complexity rating.
2. Do NOT give time limits such as "within 15 minutes". Do NOT name treatments or procedures to start (for example vasopressors, fluid boluses, intubation). Say "discuss with the physician" instead.
3. Use only what the summaries state. If something is not stated, say it is not recorded. Do not add numbers, doses or thresholds that are not in the summaries.
4. "firstAction" is ONE thing to raise or check first at handover, worded as a prompt (for example "Ask the physician to review..."), not as an order.
5. "clinicalReason" says why, using only what the summaries state.
6. "mostImportant" is the one point from the summaries the oncoming team should hear first. State it from the record; do not rate it.

OUTPUT valid JSON only, no markdown:
{
  "brief": [
    {
      "patientName": "Patient name",
      "firstAction": "One thing to raise or check first",
      "clinicalReason": "Why, from the summaries only",
      "pending": "Any incomplete interventions, empty string if none"
    }
  ],
  "wardOverview": "2-sentence summary of the ward from the summaries",
  "mostImportant": "The one point to hear first"
}`;
  return { prompt, sourceText: patientSummaries };
}

const AUTH_POLICY = patientRoute("/api/handover-brief");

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

  const { patients, shiftStart, shiftEnd, nurseCount, totalPatients } = body;
  if (!patients || patients.length < 1) {
    res.writeHead(400, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ error: "At least one patient required." }));
    return;
  }

  try {
    console.log(`[Handova Brief] Generating for ${patients.length} patients, IP: ${ip}`);
    const { prompt, sourceText } = buildBriefPrompt(patients, shiftStart, shiftEnd, nurseCount, totalPatients);
    const text = await gemini(prompt, { temperature: 0.15, maxOutputTokens: 2500 });
    const result = normalizeBrief(extractJson(text), sourceText);
    console.log(`[Handova Brief] Complete for IP: ${ip}`);
    res.writeHead(200, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify(result));
  } catch (err) {
    console.error("[Handova Brief] Error:", err.message);
    res.writeHead(500, { "Content-Type": "application/json", ...corsHeaders });
    res.end(JSON.stringify({ error: "Brief generation failed: " + err.message }));
  }
}
