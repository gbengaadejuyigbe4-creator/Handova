/**
 * flow.ts: pure rules for what the person should see next. No network, no React, so every
 * branch can be tested.
 */

export type Role = "nurse" | "nurse_in_charge" | "doctor" | "admin";
export type Level = "aal1" | "aal2";

export interface Profile {
  role: Role;
  active: boolean;
  verified: boolean;
  must_change_password: boolean;
  full_name?: string | null;
}

export type Step = "signed_out" | "blocked" | "password_change" | "mfa_enroll" | "mfa_challenge" | "signed_in";
export type BlockReason = "account_not_found" | "account_inactive" | "account_unverified" | "profile_unavailable";

/** Doctors and administrators must use an authenticator app. The server enforces the same list. */
export const MFA_ROLES: readonly Role[] = ["doctor", "admin"];
export const roleRequiresMfa = (role: Role) => MFA_ROLES.includes(role);

export const ROLE_LABEL: Record<Role, string> = {
  nurse: "Nurse",
  nurse_in_charge: "Nurse in charge",
  doctor: "Doctor",
  admin: "Administrator",
};

export const BLOCK_MESSAGE: Record<BlockReason, string> = {
  account_not_found: "This account is not set up for Handova yet. Please contact your administrator.",
  account_inactive: "This account is not active. Please contact your administrator.",
  account_unverified: "This account has not been verified yet. Please contact your administrator.",
  profile_unavailable: "Your account details could not be loaded. Check your connection and try again.",
};

export interface FlowInput {
  hasSession: boolean;
  /** null: no profile row. "error": it could not be read. */
  profile: Profile | null | "error";
  currentLevel: Level | null;
  hasVerifiedFactor: boolean;
}

/** The order matters: account checks, then password, then the authenticator app. */
export function decideStep(input: FlowInput): { step: Step; reason?: BlockReason } {
  if (!input.hasSession) return { step: "signed_out" };
  if (input.profile === "error") return { step: "blocked", reason: "profile_unavailable" };
  const p = input.profile;
  if (!p) return { step: "blocked", reason: "account_not_found" };
  if (p.active !== true) return { step: "blocked", reason: "account_inactive" };
  if (p.verified !== true) return { step: "blocked", reason: "account_unverified" };
  if (p.must_change_password === true) return { step: "password_change" };
  if (input.currentLevel === "aal2") return { step: "signed_in" };
  if (roleRequiresMfa(p.role) && !input.hasVerifiedFactor) return { step: "mfa_enroll" };
  if (input.hasVerifiedFactor) return { step: "mfa_challenge" };
  return { step: "signed_in" };
}

/** True once the person has been inactive for `minutes` or longer. */
export function idleExpired(lastActivityMs: number, nowMs: number, minutes: number): boolean {
  if (!(minutes > 0)) return false;
  return nowMs - lastActivityMs >= minutes * 60_000;
}
