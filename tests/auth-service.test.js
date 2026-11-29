import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MESSAGES, readSession, signInWithPassword, signOutAndWipe, startEnroll, submitNewPassword, verifyCode,
} from "../src/auth/authService.ts";
import { LAST_USER_KEY } from "../src/auth/config.ts";

// A stand-in for localStorage, and a fake Supabase client. Invented people. No real service.
let store;
beforeEach(() => {
  store = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  });
});
afterEach(() => vi.unstubAllGlobals());

const PATIENT_KEYS = ["handova_draft", "handova_history", "handova_planner_history"];
const KEEP_KEYS = ["handova_theme", "handova_onboarded", "handova_custom_wards"];
const fillDevice = () => [...PATIENT_KEYS, ...KEEP_KEYS].forEach((k) => store.set(k, "x"));

const goodProfile = { role: "nurse", active: true, verified: true, must_change_password: false, full_name: "Test Nurse" };
function fake(o = {}) {
  const calls = [];
  const client = {
    auth: {
      getSession: async () => ({ data: { session: o.session === null ? null : { access_token: "tok", user: { id: o.userId || "u1", email: "nurse@test.invalid" } } } }),
      signInWithPassword: async (a) => {
        calls.push(["signIn", a]);
        if (o.signInThrows) throw new Error(o.signInThrows);
        return o.signInError ? { data: {}, error: o.signInError } : { data: { user: { id: o.userId || "u1" } }, error: null };
      },
      signOut: async () => { calls.push(["signOut"]); if (o.signOutThrows) throw new Error("x"); return {}; },
      mfa: {
        getAuthenticatorAssuranceLevel: async () => { if (o.aalThrows) throw new Error("x"); return { data: { currentLevel: o.level ?? "aal1" } }; },
        listFactors: async () => ({ data: { totp: o.verified || [], all: o.all || [] } }),
        unenroll: async (a) => { calls.push(["unenroll", a]); return {}; },
        enroll: async (a) => {
          calls.push(["enroll", a]);
          return o.enrollError ? { data: null, error: o.enrollError } : { data: { id: "f1", totp: { qr_code: "data:image/svg+xml;utf-8,<svg/>", secret: "JBSWY3DPEHPK3PXP" } }, error: null };
        },
        challengeAndVerify: async (a) => { calls.push(["verify", a]); if (o.verifyThrows) throw new Error(o.verifyThrows); return { error: o.verifyError || null }; },
      },
    },
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => (o.profileThrows ? Promise.reject(new Error("x")) : o.profileError ? { data: null, error: o.profileError } : { data: o.profile === undefined ? goodProfile : o.profile, error: null }) }) }) }),
  };
  return { client, calls };
}

describe("reading the session", () => {
  it("returns null when nobody is signed in", async () => {
    expect(await readSession(fake({ session: null }).client)).toBeNull();
  });
  it("reads the person, their profile and their authenticator status", async () => {
    const r = await readSession(fake({ level: "aal2", verified: [{ id: "f9" }] }).client);
    expect(r).toMatchObject({ hasSession: true, userId: "u1", email: "nurse@test.invalid", profile: goodProfile, currentLevel: "aal2", hasVerifiedFactor: true, factorId: "f9" });
  });
  it("treats a missing profile as null and an unreadable one as an error", async () => {
    expect((await readSession(fake({ profile: null }).client)).profile).toBeNull();
    expect((await readSession(fake({ profileError: { message: "x" } }).client)).profile).toBe("error");
    expect((await readSession(fake({ profileThrows: true }).client)).profile).toBe("error");
  });
  it("copes when the authenticator status cannot be read", async () => {
    const r = await readSession(fake({ aalThrows: true }).client);
    expect(r).toMatchObject({ currentLevel: null, hasVerifiedFactor: false, factorId: null });
  });
});

describe("signing in", () => {
  it("signs in with the email, trimmed, and remembers who", async () => {
    const { client, calls } = fake();
    expect(await signInWithPassword(client, "  nurse@test.invalid ", "pw")).toBeNull();
    expect(calls[0]).toEqual(["signIn", { email: "nurse@test.invalid", password: "pw" }]);
    expect(store.get(LAST_USER_KEY)).toBe("u1");
  });
  it("never says whether the email or the password was wrong", async () => {
    for (const error of [{ message: "Invalid login credentials", status: 400 }, { message: "User not found", status: 400 }, { message: "Email not confirmed", status: 400 }]) {
      expect(await signInWithPassword(fake({ signInError: error }).client, "a@b.c", "pw")).toBe(MESSAGES.badLogin);
    }
  });
  it("says so when the network is down", async () => {
    expect(await signInWithPassword(fake({ signInError: { message: "Failed to fetch" } }).client, "a@b.c", "pw")).toBe(MESSAGES.network);
    expect(await signInWithPassword(fake({ signInThrows: "NetworkError when attempting to fetch" }).client, "a@b.c", "pw")).toBe(MESSAGES.network);
    expect(await signInWithPassword(fake({ signInThrows: "boom" }).client, "a@b.c", "pw")).toBe(MESSAGES.generic);
  });
  it("does not even call Supabase with an empty email or password", async () => {
    const { client, calls } = fake();
    expect(await signInWithPassword(client, "", "pw")).toBe(MESSAGES.badLogin);
    expect(await signInWithPassword(client, "a@b.c", "")).toBe(MESSAGES.badLogin);
    expect(calls).toHaveLength(0);
  });
  it("removes the earlier person's patient data when someone else signs in on the same phone", async () => {
    fillDevice();
    store.set(LAST_USER_KEY, "someone-else");
    await signInWithPassword(fake({ userId: "u1" }).client, "a@b.c", "pw");
    for (const k of PATIENT_KEYS) expect(store.has(k)).toBe(false);
    for (const k of KEEP_KEYS) expect(store.has(k)).toBe(true);
    expect(store.get(LAST_USER_KEY)).toBe("u1");
  });
  it("keeps the data when the same person signs in again", async () => {
    fillDevice();
    store.set(LAST_USER_KEY, "u1");
    await signInWithPassword(fake({ userId: "u1" }).client, "a@b.c", "pw");
    for (const k of PATIENT_KEYS) expect(store.has(k)).toBe(true);
  });
  it("keeps notes written before any sign-in (first sign-in on this device)", async () => {
    fillDevice();
    await signInWithPassword(fake().client, "a@b.c", "pw");
    for (const k of PATIENT_KEYS) expect(store.has(k)).toBe(true);
  });
  it("does not wipe anything when sign-in fails", async () => {
    fillDevice();
    store.set(LAST_USER_KEY, "someone-else");
    await signInWithPassword(fake({ signInError: { message: "Invalid login credentials" } }).client, "a@b.c", "pw");
    for (const k of PATIENT_KEYS) expect(store.has(k)).toBe(true);
  });
});

describe("choosing a new password", () => {
  const mockApi = (status, body) => {
    const calls = [];
    vi.stubGlobal("fetch", async (url, init) => { calls.push({ url: String(url), init }); return { ok: status < 300, status, clone() { return this; }, json: async () => body }; });
    return calls;
  };
  it("sends it to the server, then signs in again with it", async () => {
    const calls = mockApi(200, { ok: true, flagCleared: true });
    const { client, calls: sb } = fake();
    expect(await submitNewPassword(client, "nurse@test.invalid", "a-long-new-pass-1")).toBeNull();
    expect(calls[0].url).toBe("/api/account");
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(calls[0].init.body)).toEqual({ action: "complete_password_change", newPassword: "a-long-new-pass-1" });
    expect(sb[0]).toEqual(["signIn", { email: "nurse@test.invalid", password: "a-long-new-pass-1" }]);
  });
  it("shows the server's reason when the password is refused, and does not sign in again", async () => {
    mockApi(400, { error: "Use at least 12 characters.", code: "weak_password" });
    const { client, calls: sb } = fake();
    expect(await submitNewPassword(client, "a@b.c", "short")).toBe("Use at least 12 characters.");
    expect(sb).toHaveLength(0);
  });
  it("says so when the server cannot be reached or gives no reason", async () => {
    vi.stubGlobal("fetch", async () => { throw new Error("Failed to fetch"); });
    expect(await submitNewPassword(fake().client, "a@b.c", "a-long-new-pass-1")).toBe(MESSAGES.network);
    mockApi(502, {});
    expect(await submitNewPassword(fake().client, "a@b.c", "a-long-new-pass-1")).toBe(MESSAGES.generic);
  });
  it("sends the person back to sign in if the new password does not work straight away", async () => {
    mockApi(200, { ok: true });
    expect(await submitNewPassword(fake({ signInError: { message: "Invalid login credentials" } }).client, "a@b.c", "a-long-new-pass-1")).toBe(MESSAGES.notSignedIn);
  });
});

describe("setting up an authenticator app", () => {
  it("clears a half-finished setup, then starts a new one", async () => {
    const { client, calls } = fake({ all: [{ id: "old1", status: "unverified" }, { id: "good", status: "verified" }, { id: "old2", status: "unverified" }] });
    const r = await startEnroll(client);
    expect(calls.filter((c) => c[0] === "unenroll").map((c) => c[1].factorId)).toEqual(["old1", "old2"]);
    expect(calls.at(-1)).toEqual(["enroll", { factorType: "totp", friendlyName: "Handova" }]);
    expect(r).toEqual({ factorId: "f1", qr: "data:image/svg+xml;utf-8,<svg/>", secret: "JBSWY3DPEHPK3PXP" });
  });
  it("returns a message, not a throw, when setup fails", async () => {
    expect(await startEnroll(fake({ enrollError: { message: "boom" } }).client)).toBe(MESSAGES.generic);
    expect(await startEnroll(fake({ enrollError: { message: "Failed to fetch" } }).client)).toBe(MESSAGES.network);
  });
});

describe("checking a code", () => {
  it("accepts exactly six digits, ignoring spaces", async () => {
    const { client, calls } = fake();
    expect(await verifyCode(client, "f1", "123 456")).toBeNull();
    expect(calls[0]).toEqual(["verify", { factorId: "f1", code: "123456" }]);
  });
  it.each(["", "12345", "1234567", "abcdef", "12 34 5a"])("refuses %j without calling Supabase", async (code) => {
    const { client, calls } = fake();
    expect(await verifyCode(client, "f1", code)).toBe(MESSAGES.badCode);
    expect(calls).toHaveLength(0);
  });
  it("says when the code is wrong or the network is down", async () => {
    expect(await verifyCode(fake({ verifyError: { message: "Invalid TOTP code entered" } }).client, "f1", "123456")).toBe(MESSAGES.wrongCode);
    expect(await verifyCode(fake({ verifyError: { message: "Failed to fetch" } }).client, "f1", "123456")).toBe(MESSAGES.network);
    expect(await verifyCode(fake({ verifyThrows: "boom" }).client, "f1", "123456")).toBe(MESSAGES.generic);
  });
});

describe("signing out", () => {
  it("removes patient data and the last-person note, and keeps harmless settings", async () => {
    fillDevice();
    store.set(LAST_USER_KEY, "u1");
    const { client, calls } = fake();
    await signOutAndWipe(client);
    expect(calls).toEqual([["signOut"]]);
    for (const k of PATIENT_KEYS) expect(store.has(k)).toBe(false);
    expect(store.has(LAST_USER_KEY)).toBe(false);
    for (const k of KEEP_KEYS) expect(store.has(k)).toBe(true);
  });
  it("still clears the device when Supabase cannot be reached", async () => {
    fillDevice();
    await signOutAndWipe(fake({ signOutThrows: true }).client);
    for (const k of PATIENT_KEYS) expect(store.has(k)).toBe(false);
  });
});
