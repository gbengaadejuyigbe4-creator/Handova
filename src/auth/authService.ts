/**
 * authService.ts: the calls to Supabase, with the client passed in so tests can supply a fake.
 * Every function returns a plain result. Errors become short messages a nurse can act on, and the
 * messages never say whether it was the email or the password that was wrong.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { apiFetch } from "./apiFetch";
import { LAST_USER_KEY } from "./config";
import { clearPatientData } from "../utils/storage";
import type { FlowInput, Level, Profile } from "./flow";

export interface SessionInfo extends FlowInput {
  userId: string;
  email: string;
  factorId: string | null;
}

export const MESSAGES = {
  badLogin: "Email or password is incorrect.",
  network: "Could not reach the server. Check your connection and try again.",
  generic: "Something went wrong. Please try again.",
  badCode: "Enter the 6-digit code from your authenticator app.",
  wrongCode: "That code is not correct. Wait for a new code and try again.",
  notSignedIn: "Your session has ended. Please sign in again.",
};

const messageOf = (err: unknown): string => {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err) return String((err as { message: unknown }).message ?? "");
  return "";
};
const looksLikeNetwork = (err: unknown) => /fetch|network|failed to|timeout|offline/i.test(messageOf(err));

/** Reads the current session, the person's profile and their authenticator-app status. */
export async function readSession(client: SupabaseClient): Promise<SessionInfo | null> {
  const { data } = await client.auth.getSession();
  const session = data?.session;
  if (!session) return null;

  let profile: Profile | null | "error" = "error";
  try {
    const res = await client
      .from("profiles")
      .select("role,active,verified,must_change_password,full_name")
      .eq("id", session.user.id)
      .maybeSingle();
    profile = res.error ? "error" : ((res.data as Profile | null) ?? null);
  } catch {
    profile = "error";
  }

  let currentLevel: Level | null = null;
  let hasVerifiedFactor = false;
  let factorId: string | null = null;
  try {
    const aal = await client.auth.mfa.getAuthenticatorAssuranceLevel();
    currentLevel = (aal.data?.currentLevel as Level | null) ?? null;
    const factors = await client.auth.mfa.listFactors();
    const verified = factors.data?.totp ?? [];
    hasVerifiedFactor = verified.length > 0;
    factorId = verified[0]?.id ?? null;
  } catch {
    /* treated as "no factor": the server still enforces the authenticator app for doctors and admins */
  }

  return { hasSession: true, userId: session.user.id, email: session.user.email ?? "", profile, currentLevel, hasVerifiedFactor, factorId };
}

/**
 * Signs in. If a DIFFERENT person was last signed in on this device, the earlier person's patient
 * data is removed first, so one nurse can never see another's drafts on a shared phone.
 */
export async function signInWithPassword(client: SupabaseClient, email: string, password: string): Promise<string | null> {
  const address = email.trim();
  if (!address || !password) return MESSAGES.badLogin;
  try {
    const { data, error } = await client.auth.signInWithPassword({ email: address, password });
    if (error) return looksLikeNetwork(error) ? MESSAGES.network : MESSAGES.badLogin;
    const id = data.user?.id;
    if (id) {
      try {
        const last = localStorage.getItem(LAST_USER_KEY);
        if (last && last !== id) clearPatientData();
        localStorage.setItem(LAST_USER_KEY, id);
      } catch {
        /* storage unavailable: nothing to clear */
      }
    }
    return null;
  } catch (err) {
    return looksLikeNetwork(err) ? MESSAGES.network : MESSAGES.generic;
  }
}

/** Sets the new password on the server (it also clears the "temporary password" flag), then signs in again with it. */
export async function submitNewPassword(client: SupabaseClient, email: string, newPassword: string): Promise<string | null> {
  try {
    const res = await apiFetch("/api/account", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "complete_password_change", newPassword }),
    });
    let body: { error?: string } = {};
    try {
      body = await res.json();
    } catch {
      /* unreadable reply */
    }
    if (!res.ok) return body.error || MESSAGES.generic;
  } catch (err) {
    return looksLikeNetwork(err) ? MESSAGES.network : MESSAGES.generic;
  }
  // The old session may or may not survive the change, so sign in fresh with the new password.
  const again = await signInWithPassword(client, email, newPassword);
  return again && again !== MESSAGES.badLogin ? again : again ? MESSAGES.notSignedIn : null;
}

/** Starts setting up an authenticator app. Clears any half-finished setup first. */
export async function startEnroll(client: SupabaseClient): Promise<{ factorId: string; qr: string; secret: string } | string> {
  try {
    const existing = await client.auth.mfa.listFactors();
    for (const f of existing.data?.all ?? []) {
      if (f.status === "unverified") await client.auth.mfa.unenroll({ factorId: f.id });
    }
    const { data, error } = await client.auth.mfa.enroll({ factorType: "totp", friendlyName: "Handova" });
    if (error || !data?.totp) return looksLikeNetwork(error) ? MESSAGES.network : MESSAGES.generic;
    return { factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret };
  } catch (err) {
    return looksLikeNetwork(err) ? MESSAGES.network : MESSAGES.generic;
  }
}

/** Checks a 6-digit code against an authenticator app. */
export async function verifyCode(client: SupabaseClient, factorId: string, code: string): Promise<string | null> {
  const digits = code.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(digits)) return MESSAGES.badCode;
  try {
    const { error } = await client.auth.mfa.challengeAndVerify({ factorId, code: digits });
    if (error) return looksLikeNetwork(error) ? MESSAGES.network : MESSAGES.wrongCode;
    return null;
  } catch (err) {
    return looksLikeNetwork(err) ? MESSAGES.network : MESSAGES.generic;
  }
}

/** Signs out and removes this device's patient data. */
export async function signOutAndWipe(client: SupabaseClient): Promise<void> {
  try {
    await client.auth.signOut();
  } catch {
    /* the local session is cleared below either way */
  }
  clearPatientData();
  try {
    localStorage.removeItem(LAST_USER_KEY);
  } catch {
    /* ignore */
  }
}
