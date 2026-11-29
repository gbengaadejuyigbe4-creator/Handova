import { describe, expect, it } from "vitest";
import { BLOCK_MESSAGE, MFA_ROLES, ROLE_LABEL, decideStep, idleExpired, roleRequiresMfa } from "../src/auth/flow.ts";
import { ALL_ROLES, MFA_ROLES as SERVER_MFA_ROLES } from "../api/_auth.js";

const profile = (over = {}) => ({ role: "nurse", active: true, verified: true, must_change_password: false, ...over });
const input = (over = {}) => ({ hasSession: true, profile: profile(), currentLevel: "aal1", hasVerifiedFactor: false, ...over });
const step = (over, p) => decideStep(input({ ...over, ...(p ? { profile: profile(p) } : {}) }));

describe("what the person sees next", () => {
  it("signed out: the sign-in form", () => {
    expect(decideStep(input({ hasSession: false }))).toEqual({ step: "signed_out" });
    expect(decideStep(input({ hasSession: false, profile: null }))).toEqual({ step: "signed_out" });
  });
  it("account problems stop everything, with the reason", () => {
    expect(decideStep(input({ profile: "error" }))).toEqual({ step: "blocked", reason: "profile_unavailable" });
    expect(decideStep(input({ profile: null }))).toEqual({ step: "blocked", reason: "account_not_found" });
    expect(step({}, { active: false })).toEqual({ step: "blocked", reason: "account_inactive" });
    expect(step({}, { verified: false })).toEqual({ step: "blocked", reason: "account_unverified" });
    expect(step({}, { active: null })).toEqual({ step: "blocked", reason: "account_inactive" });
    expect(step({}, { verified: "true" })).toEqual({ step: "blocked", reason: "account_unverified" });
  });
  it("the account is checked before the temporary password", () => {
    expect(step({}, { active: false, must_change_password: true }).step).toBe("blocked");
  });
  it("a temporary password must be replaced first, before the authenticator app", () => {
    expect(step({}, { must_change_password: true }).step).toBe("password_change");
    expect(step({}, { role: "doctor", must_change_password: true }).step).toBe("password_change");
  });
  it("doctors and administrators with no authenticator app set it up", () => {
    expect(step({}, { role: "doctor" }).step).toBe("mfa_enroll");
    expect(step({}, { role: "admin" }).step).toBe("mfa_enroll");
  });
  it("anyone with an authenticator app, of any role, must enter a code", () => {
    for (const role of ["nurse", "nurse_in_charge", "doctor", "admin"]) {
      expect(step({ hasVerifiedFactor: true }, { role }).step).toBe("mfa_challenge");
    }
  });
  it("nurses without an authenticator app go straight in", () => {
    expect(step({}, { role: "nurse" }).step).toBe("signed_in");
    expect(step({}, { role: "nurse_in_charge" }).step).toBe("signed_in");
  });
  it("a confirmed authenticator session is signed in, whatever the role", () => {
    for (const role of ["nurse", "doctor", "admin"]) {
      expect(step({ currentLevel: "aal2", hasVerifiedFactor: true }, { role }).step).toBe("signed_in");
    }
  });
  it("an unknown level is treated as password-only", () => {
    expect(step({ currentLevel: null }, { role: "doctor" }).step).toBe("mfa_enroll");
    expect(step({ currentLevel: null, hasVerifiedFactor: true }, { role: "doctor" }).step).toBe("mfa_challenge");
  });
});

describe("matches the server", () => {
  it("asks for the authenticator app from the same roles the server enforces", () => {
    expect([...MFA_ROLES].sort()).toEqual([...SERVER_MFA_ROLES].sort());
    for (const r of ALL_ROLES) expect(roleRequiresMfa(r)).toBe(SERVER_MFA_ROLES.includes(r));
  });
  it("has a label for every role the server knows", () => {
    expect(Object.keys(ROLE_LABEL).sort()).toEqual([...ALL_ROLES].sort());
    for (const r of ALL_ROLES) expect(ROLE_LABEL[r].length).toBeGreaterThan(2);
  });
  it("has a plain message for every blocked reason", () => {
    for (const reason of ["account_not_found", "account_inactive", "account_unverified", "profile_unavailable"]) {
      expect(BLOCK_MESSAGE[reason]).toMatch(/\./);
    }
  });
});

describe("the idle lock", () => {
  const min = 60_000;
  it("locks at the limit, not before", () => {
    expect(idleExpired(0, 9 * min, 10)).toBe(false);
    expect(idleExpired(0, 10 * min, 10)).toBe(true);
    expect(idleExpired(0, 90 * min, 10)).toBe(true);
  });
  it("never locks with no usable limit", () => {
    for (const m of [0, -5, NaN, undefined]) expect(idleExpired(0, 999 * min, m)).toBe(false);
  });
  it("counts from the last activity", () => {
    expect(idleExpired(5 * min, 14 * min, 10)).toBe(false);
    expect(idleExpired(5 * min, 15 * min, 10)).toBe(true);
  });
});
