/**
 * api/specialist.js
 *
 * Specialist Perspective pipeline. Builds a numbered snapshot of the extracted record,
 * picks specialty lenses, asks the AI for suggestions, then validates and labels them.
 *
 * On by default. It handles the same patient text the risk-flags route already handles,
 * and removes the patient's name before the AI call. To switch it off, set the
 * environment variable ENABLE_SPECIALIST to "false".
 * Output is decision-support suggestions for a clinician. Never an order.
 */

import { gemini, extractJson, corsHeaders, getRealIP, isRateLimited } from "./_groq.js";
import { buildSnapshot, selectLenses, buildPrompt, normalizeSpecialistResult } from "./_specialist.js";
import { guard, patientRoute } from "./_auth.js";
import { limitRecord } from "./_recordLimit.js";
import { normalizeNurseReported, normalizeUpdates, MAX_NOTES_CHARS } from "./_nurseReported.js";

const send = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json", ...corsHeaders });
  res.end(JSON.stringify(body));
};

const AUTH_POLICY = patientRoute("/api/specialist");

export default async function handler(req, res) {
  if (req.method === "OPTIONS") { res.writeHead(204, corsHeaders); res.end(); return; }
  if (req.method !== "POST") return send(res, 405, { error: "Method not allowed" });

  // Sign-in, role and request limit (off until AUTH_ENFORCED=true). Runs before any work or AI call.
  if (!(await guard(req, res, AUTH_POLICY))) return;

  if (process.env.ENABLE_SPECIALIST === "false") {
    return send(res, 503, { error: "Specialist perspectives are switched off." });
  }

  if (isRateLimited(getRealIP(req), 5, 60000)) {
    return send(res, 429, { error: "Too many requests. Please wait." });
  }

  let body;
  try { body = typeof req.body === "string" ? JSON.parse(req.body) : req.body; }
  catch { return send(res, 400, { error: "Invalid request body." }); }

  const extracted = body?.extracted;
  if (!extracted || typeof extracted !== "object" || Array.isArray(extracted)) {
    return send(res, 400, { error: "Missing patient record." });
  }

  // The nurse's own words reach the doctor's view, but clearly labelled as nurse-reported.
  const nurseNotes = typeof body.nurseNotes === "string" ? body.nurseNotes : "";
  if (nurseNotes.length > MAX_NOTES_CHARS) {
    return send(res, 400, { error: `Your notes are longer than ${MAX_NOTES_CHARS} characters. Shorten them and try again.` });
  }
  const nurseReported = normalizeNurseReported(body.nurseReported);
  const updates = normalizeUpdates(body.updates);

  try {
    const snapshot = buildSnapshot({
      nurseReported,
      nurseNotes,
      updates: updates.items,
      extracted,
      summary: body.summary,
      unreviewedResults: body.unreviewedResults,
      filteredText: typeof body.filteredText === "string" ? limitRecord(body.filteredText).text : "",
    });
    if (snapshot.facts.length === 0 && snapshot.lines.length === 0) {
      return send(res, 400, { error: "The record is empty." });
    }

    const lenses = selectLenses(snapshot);
    const text = await gemini(buildPrompt(snapshot, lenses), { temperature: 0.2, maxOutputTokens: 3500 });
    const result = normalizeSpecialistResult(extractJson(text), snapshot, lenses);

    // The snapshot is returned so a screen can show the evidence each citation points to.
    // What the review was based on, so the screen can say so and notice when something new is added.
    result.meta.nurseInput = {
      answered: nurseReported.answered.length,
      notAssessed: snapshot.notAssessed.length,
      updates: updates.items.length,
      notes: nurseNotes.trim().length > 0,
      dropped: nurseReported.dropped + updates.dropped,
    };
    return send(res, 200, { ...result, snapshot: { facts: snapshot.facts, lines: snapshot.lines } });
  } catch (err) {
    console.error("[specialist] failed:", err?.message);
    return send(res, 500, { error: `Specialist pipeline failed: ${err?.message || "unknown error"}` });
  }
}
