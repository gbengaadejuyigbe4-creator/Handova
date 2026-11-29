/**
 * api/account.js
 *
 * Lets a signed-in person set their own password. This is the "temporary password" step: an
 * administrator creates the account with a temporary password, and on first sign-in the person
 * must replace it.
 *
 * It is a server route (not a browser call) for one reason: only the server can safely clear the
 * "must change password" flag. If the browser could clear it, anyone could skip the change.
 *
 *   POST /api/account   { "action": "complete_password_change", "newPassword": "..." }
 *
 * The new password is never logged, never stored by Handova and never put in the audit log. It is
 * sent once to Supabase, which stores only a hash.
 */

import { corsHeaders } from "./_groq.js";
import { guard, accountRoute, writeAudit } from "./_auth.js";

const AUTH_POLICY = accountRoute("/api/account");

// Placeholder password rules. The hospital's data-protection owner should set the real ones.
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 128;
export const MIN_DISTINCT_CHARACTERS = 5;

/** Returns a message the person can act on, or null when the password is acceptable. */
export function checkNewPassword(password) {
  if (typeof password !== "string") return "Please enter a new password.";
  if (password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (password.length > MAX_PASSWORD_LENGTH) return `Use no more than ${MAX_PASSWORD_LENGTH} characters.`;
  if (new Set(password).size < MIN_DISTINCT_CHARACTERS) return "Use a password with more variety. Avoid repeating the same characters.";
  if (!/[A-Za-z]/.test(password) || !/[^A-Za-z]/.test(password)) return "Include at least one letter and one number or symbol.";
  return null;
}

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders });
  res.end(JSON.stringify(body));
}

export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders);
    res.end();
    return;
  }
  if (req.method !== "POST") return send(res, 405, { error: "Method not allowed" });

  // Who is asking. This route always checks the token, even while AUTH_ENFORCED is off.
  if (!(await guard(req, res, AUTH_POLICY))) return;
  const userId = req.auth?.userId;
  if (!userId) return send(res, 500, { error: "Server configuration error." });

  let body = req.body;
  try {
    if (typeof body === "string") body = JSON.parse(body);
  } catch {
    return send(res, 400, { error: "Invalid request." });
  }
  if (!body || typeof body !== "object" || body.action !== "complete_password_change") {
    return send(res, 400, { error: "Invalid request." });
  }

  const problem = checkNewPassword(body.newPassword);
  if (problem) return send(res, 400, { error: problem, code: "weak_password" });

  const url = String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
  const secret = process.env.SUPABASE_SECRET_KEY || "";
  if (!url || !secret) return send(res, 500, { error: "Server configuration error." });
  const cfg = { url, secret };
  const audit = (action, outcome) =>
    writeAudit(fetch, cfg, { user_id: userId, role: req.auth.role, action, route: AUTH_POLICY.route, outcome });

  try {
    // 1. Set the new password (Supabase keeps only a hash)
    const changed = await fetch(`${url}/auth/v1/admin/users/${userId}`, {
      method: "PUT",
      headers: { apikey: secret, "Content-Type": "application/json" },
      body: JSON.stringify({ password: body.newPassword }),
    });
    if (!changed.ok) {
      await audit("password_change", "failed");
      return send(res, 502, {
        error: "Your password could not be changed. Please try again, or contact your administrator.",
        code: "password_change_failed",
      });
    }

    // 2. Only now clear the flag
    let flagCleared = false;
    try {
      const patched = await fetch(`${url}/rest/v1/profiles?id=eq.${userId}`, {
        method: "PATCH",
        headers: { apikey: secret, "Content-Type": "application/json", Prefer: "return=minimal" },
        body: JSON.stringify({ must_change_password: false }),
      });
      flagCleared = patched.ok;
    } catch {
      flagCleared = false;
    }

    await audit("password_change", flagCleared ? "ok" : "ok_flag_not_cleared");
    return send(res, 200, { ok: true, flagCleared });
  } catch {
    await audit("password_change", "failed");
    return send(res, 502, {
      error: "Your password could not be changed. Please try again, or contact your administrator.",
      code: "password_change_failed",
    });
  }
}
