import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { MFA_ROLES as SERVER_MFA_ROLES, ALL_ROLES } from "../api/_auth.js";
import { BLOCK_MESSAGE, MFA_ROLES, ROLE_LABEL, decideStep, idleExpired, roleRequiresMfa } from "../src/auth/flow.ts";
import {
  MESSAGES, readSession, signInWithPassword, signOutAndWipe, startEnroll, submitNewPassword, verifyCode,
} from "../src/auth/authService.ts";
import { clearPatientData } from "../src/utils/storage.ts";
import { LAST_USER_KEY, AUTH_REQUIRED, IDLE_LOCK_MINUTES, isAuthConfigured } from "../src/auth/config.ts";

// Fake people and a fake Supabase. Nothing real is contacted.

const mem = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), has: (k) => m.has(k), m };
};
let store;
beforeEach(() => { store = mem(); vi.stubGlobal("localStorage", store); });
afterEach(() => vi.unstubAllGlobals());

const profile = (o = {}) => ({ role: "nurse", active: true, verified: true, must_change_password: false, full_name: "Test Nurse", ...o });

/** A fake Supabase client. `o` shapes the answers; `log` records the calls. */
function fakeClient(o = {}) {
  const log = [];
  const client = {
    auth: {
      getSession: async () => ({ data: { session: o.noSession ? null : { user: { id: "u1", email: "nurse@test.invalid" }, access_token: "tok" } } }),
      signInWithPassword: async (args) => {
        log.push(["signIn", args]);
        if (o.signInThrows) throw o.signInThrows;
        return o.signInError ? { data: {}, error: o.signInError } : { data: { user: { id: o.userId || "u1" } }, error: null };
      },
      signOut: async () => { log.push(["signOut"]); if (o.signOutThrows) throw new Error("net"); return { error: null }; },
      mfa: {
        getAuthenticatorAssuranceLevel: async () => { if (o.aalThrows) throw new Error("x"); return { data: { currentLevel: o.level ?? "aal1" } }; },
        listFactors: async () => ({ data: { totp: o.verifiedFactors ?? [], all: o.allFactors ?? o.verifiedFactors ?? [] } }),
        unenroll: async (a) => { log.push(["unenroll", a]); return { error: null }; },
        enroll: async (a) => {
          log.push(["enroll", a]);
          return o.enrollError ? { data: null, error: o.enrollError } : { data: { id: "f-new", totp: { qr_code: "data:image/svg+xml;utf-8,<svg/>", secret: "ABCDSECRET" } }, error: null };
        },
        challengeAndVerify: async (a) => { log.push(["verify", a]); return o.verifyError ? { error: o.verifyError } : { error: null }; },
      },
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => {
            if (o.profileThrows) throw new Error("net");
            return o.profileError ? { data: null, error: o.profileError } : { data: o.profile === undefined ? profile() : o.profile, error: null };
          },
        }),
      }),
    }),
  };
  return { client, log };
}

// ---------------------------------------------------------------------------------------
describe("deciding what the person sees next", () => {
  const base = { hasSession: true, profile: profile(), currentLevel: "aal1", hasVerifiedFactor: false };
  const step = (o) => decideStep({ ...base, ...o });

  it("signed out when there is no session", () => {
    expect(step({ hasSession: false })).toEqual({ step: "signed_out" });
    expect(step({ hasSession: false, profile: null })).toEqual({ step: "signed_out" });
  });
  it.each([
    ["error", "profile_unavailable"],
    [null, "account_not_found"],
    [profile({ active: false }), "account_inactive"],
    [profile({ verified: false }), "account_unverified"],
    [profile({ active: undefined }), "account_inactive"],
    [profile({ verified: "yes" }), "account_unverified"],
  ])("blocked for %j", (p, reason) => {
    expect(step({ profile: p })).toEqual({ step: "blocked", reason });
  });
  it("asks for a new password before anything else", () => {
    expect(step({ profile: profile({ must_change_password: true }) })).toEqual({ step: "password_change" });
    expect(step({ profile: profile({ role: "doctor", must_change_password: true }) }).step).toBe("password_change");
  });
  it("lets a nurse in with a password alone, if they have no authenticator app", () => {
    expect(step({})).toEqual({ step: "signed_in" });
    expect(step({ profile: profile({ role: "nurse_in_charge" }) })).toEqual({ step: "signed_in" });
  });
  it("makes doctors and administrators set up an authenticator app", () => {
    for (const role of ["doctor", "admin"]) expect(step({ profile: profile({ role }) })).toEqual({ step: "mfa_enroll" });
  });
  it("asks for the code from anyone who has an authenticator app, on a password-only session", () => {
    for (const role of ["nurse", "nurse_in_charge", "doctor", "admin"]) {
      expect(step({ profile: profile({ role }), hasVerifiedFactor: true })).toEqual({ step: "mfa_challenge" });
    }
  });
  it("lets anyone in who has confirmed with the code", () => {
    for (const role of ["nurse", "doctor", "admin"]) {
      expect(step({ profile: profile({ role }), hasVerifiedFactor: true, currentLevel: "aal2" })).toEqual({ step: "signed_in" });
    }
  });
  it("never lets a doctor through on a password-only session", () => {
    expect(step({ profile: profile({ role: "doctor" }), currentLevel: "aal1" }).step).not.toBe("signed_in");
    expect(step({ profile: profile({ role: "doctor" }), currentLevel: null }).step).not.toBe("signed_in");
  });
  it("blocks before it ever mentions the password or the code", () => {
    expect(step({ profile: profile({ active: false, must_change_password: true, role: "doctor" }) }).step).toBe("blocked");
  });
  it("has the same authenticator-app roles as the server", () => {
    expect([...MFA_ROLES].sort()).toEqual([...SERVER_MFA_ROLES].sort());
    for (const r of ALL_ROLES) expect(roleRequiresMfa(r)).toBe(SERVER_MFA_ROLES.includes(r));
  });
  it("has a plain label for every role and a message for every block", () => {
    for (const r of ALL_ROLES) expect(ROLE_LABEL[r]).toBeTruthy();
    for (const k of ["account_not_found", "account_inactive", "account_unverified", "profile_unavailable"]) expect(BLOCK_MESSAGE[k].length).toBeGreaterThan(10);
  });
});

describe("the idle lock", () => {
  const T = 1_000_000;
  it("locks only once the time has passed", () => {
    expect(idleExpired(T, T + 9 * 60_000, 10)).toBe(false);
    expect(idleExpired(T, T + 10 * 60_000, 10)).toBe(true);
    expect(idleExpired(T, T + 99 * 60_000, 10)).toBe(true);
  });
  it("never locks when the time is not a positive number", () => {
    for (const m of [0, -1, NaN, undefined]) expect(idleExpired(T, T + 1e9, m)).toBe(false);
  });
  it("has a sensible placeholder, with sign-in off and not required unless the build says so", () => {
    expect(IDLE_LOCK_MINUTES).toBeGreaterThan(0);
    expect(isAuthConfigured).toBe(false); // no Supabase values in the test environment
    expect(AUTH_REQUIRED).toBe(false);
  });
});

describe("reading the session", () => {
  it("returns nothing when nobody is signed in", async () => {
    expect(await readSession(fakeClient({ noSession: true }).client)).toBeNull();
  });
  it("reads the profile, the level and the authenticator app", async () => {
    const s = await readSession(fakeClient({ profile: profile({ role: "doctor" }), level: "aal2", verifiedFactors: [{ id: "f1" }] }).client);
    expect(s).toMatchObject({ hasSession: true, userId: "u1", email: "nurse@test.invalid", currentLevel: "aal2", hasVerifiedFactor: true, factorId: "f1" });
    expect(s.profile.role).toBe("doctor");
  });
  it("marks a profile it cannot read, and a missing one, differently", async () => {
    expect((await readSession(fakeClient({ profileError: { message: "x" } }).client)).profile).toBe("error");
    expect((await readSession(fakeClient({ profileThrows: true }).client)).profile).toBe("error");
    expect((await readSession(fakeClient({ profile: null }).client)).profile).toBeNull();
  });
  it("carries on when the authenticator lookup fails", async () => {
    const s = await readSession(fakeClient({ aalThrows: true }).client);
    expect(s).toMatchObject({ currentLevel: null, hasVerifiedFactor: false });
  });
});

describe("signing in", () => {
  it("signs in and returns no error", async () => {
    const { client, log } = fakeClient();
    expect(await signInWithPassword(client, "  nurse@test.invalid ", "pw")).toBeNull();
    expect(log[0]).toEqual(["signIn", { email: "nurse@test.invalid", password: "pw" }]);
  });
  it("gives the same message for a wrong email and a wrong password", async () => {
    expect(await signInWithPassword(fakeClient({ signInError: { message: "Invalid login credentials", status: 400 } }).client, "a@b.c", "x")).toBe(MESSAGES.badLogin);
    expect(await signInWithPassword(fakeClient({ signInError: { message: "User not found" } }).client, "a@b.c", "x")).toBe(MESSAGES.badLogin);
  });
  it("does not even call Supabase for an empty email or password", async () => {
    const { client, log } = fakeClient();
    expect(await signInWithPassword(client, "", "pw")).toBe(MESSAGES.badLogin);
    expect(await signInWithPassword(client, "a@b.c", "")).toBe(MESSAGES.badLogin);
    expect(log).toHaveLength(0);
  });
  it("says so when the network is down", async () => {
    expect(await signInWithPassword(fakeClient({ signInThrows: new Error("Failed to fetch") }).client, "a@b.c", "x")).toBe(MESSAGES.network);
    expect(await signInWithPassword(fakeClient({ signInError: { message: "fetch failed" } }).client, "a@b.c", "x")).toBe(MESSAGES.network);
    expect(await signInWithPassword(fakeClient({ signInThrows: new Error("boom") }).client, "a@b.c", "x")).toBe(MESSAGES.generic);
  });
  it("never puts the password in a message", async () => {
    const msg = await signInWithPassword(fakeClient({ signInError: { message: "bad" } }).client, "a@b.c", "SuperSecret-123");
    expect(msg).not.toContain("SuperSecret");
  });

  describe("a shared phone", () => {
    const withData = () => {
      store.setItem("handova_draft", "{}"); store.setItem("handova_history", "[]"); store.setItem("handova_planner_history", "[]");
      store.setItem("handova_custom_wards", '["Ward 1"]'); store.setItem("handova_theme", "dark");
    };
    it("removes the earlier person's patient data when someone else signs in", async () => {
      withData(); store.setItem(LAST_USER_KEY, "someone-else");
      await signInWithPassword(fakeClient({ userId: "u2" }).client, "a@b.c", "pw");
      expect(store.has("handova_draft")).toBe(false);
      expect(store.has("handova_history")).toBe(false);
      expect(store.has("handova_planner_history")).toBe(false);
      expect(store.getItem(LAST_USER_KEY)).toBe("u2");
    });
    it("keeps everything when the same person signs in again", async () => {
      withData(); store.setItem(LAST_USER_KEY, "u1");
      await signInWithPassword(fakeClient({ userId: "u1" }).client, "a@b.c", "pw");
      expect(store.has("handova_draft")).toBe(true);
    });
    it("keeps work started before anyone signed in on this device", async () => {
      withData();
      await signInWithPassword(fakeClient({ userId: "u1" }).client, "a@b.c", "pw");
      expect(store.has("handova_draft")).toBe(true);
      expect(store.getItem(LAST_USER_KEY)).toBe("u1");
    });
    it("removes nothing when the sign-in fails", async () => {
      withData(); store.setItem(LAST_USER_KEY, "someone-else");
      await signInWithPassword(fakeClient({ signInError: { message: "bad" } }).client, "a@b.c", "pw");
      expect(store.has("handova_draft")).toBe(true);
    });
    it("keeps settings, theme and ward names", async () => {
      withData(); store.setItem(LAST_USER_KEY, "someone-else");
      await signInWithPassword(fakeClient({ userId: "u2" }).client, "a@b.c", "pw");
      expect(store.has("handova_custom_wards")).toBe(true);
      expect(store.has("handova_theme")).toBe(true);
    });
  });
});

describe("clearing this device", () => {
  it("removes exactly the patient data", () => {
    for (const k of ["handova_draft", "handova_history", "handova_planner_history", "handova_custom_wards", "handova_theme", "handova_onboarded", "other"]) store.setItem(k, "x");
    clearPatientData();
    expect([...store.m.keys()].sort()).toEqual(["handova_custom_wards", "handova_onboarded", "handova_theme", "other"]);
  });
  it("does not fail when storage is unavailable", () => {
    vi.stubGlobal("localStorage", { removeItem: () => { throw new Error("denied"); } });
    expect(() => clearPatientData()).not.toThrow();
  });
  it("signing out calls Supabase, clears the data and forgets the last person", async () => {
    store.setItem("handova_draft", "{}"); store.setItem(LAST_USER_KEY, "u1");
    const { client, log } = fakeClient();
    await signOutAndWipe(client);
    expect(log).toContainEqual(["signOut"]);
    expect(store.has("handova_draft")).toBe(false);
    expect(store.has(LAST_USER_KEY)).toBe(false);
  });
  it("clears the data even if signing out fails", async () => {
    store.setItem("handova_draft", "{}");
    await signOutAndWipe(fakeClient({ signOutThrows: true }).client);
    expect(store.has("handova_draft")).toBe(false);
  });
});

describe("setting a new password", () => {
  const stubApi = (status, body) => {
    const calls = [];
    vi.stubGlobal("fetch", async (url, init) => { calls.push({ url, init }); return { ok: status < 300, status, json: async () => body, clone() { return this; } }; });
    return calls;
  };
  it("sends it to the server route, then signs in again with it", async () => {
    const calls = stubApi(200, { ok: true, flagCleared: true });
    const { client, log } = fakeClient();
    expect(await submitNewPassword(client, "nurse@test.invalid", "A-new-long-pass-1")).toBeNull();
    expect(calls[0].url).toBe("/api/account");
    expect(calls[0].init.method).toBe("POST");
    expect(JSON.parse(calls[0].init.body)).toEqual({ action: "complete_password_change", newPassword: "A-new-long-pass-1" });
    expect(log[0]).toEqual(["signIn", { email: "nurse@test.invalid", password: "A-new-long-pass-1" }]);
  });
  it("shows the server's message and does not sign in when it is refused", async () => {
    stubApi(400, { error: "Use at least 12 characters.", code: "weak_password" });
    const { client, log } = fakeClient();
    expect(await submitNewPassword(client, "a@b.c", "short")).toBe("Use at least 12 characters.");
    expect(log).toHaveLength(0);
  });
  it("gives a plain message when the reply is unreadable or the network fails", async () => {
    vi.stubGlobal("fetch", async () => ({ ok: false, status: 502, json: async () => { throw new Error("x"); }, clone() { return this; } }));
    expect(await submitNewPassword(fakeClient().client, "a@b.c", "x")).toBe(MESSAGES.generic);
    vi.stubGlobal("fetch", async () => { throw new Error("Failed to fetch"); });
    expect(await submitNewPassword(fakeClient().client, "a@b.c", "x")).toBe(MESSAGES.network);
  });
  it("asks for a fresh sign-in if signing in with the new password fails", async () => {
    stubApi(200, { ok: true });
    const out = await submitNewPassword(fakeClient({ signInError: { message: "bad" } }).client, "a@b.c", "A-new-long-pass-1");
    expect(out).toBe(MESSAGES.notSignedIn);
  });
});

describe("authenticator app", () => {
  it("sets up a new one and returns the picture and the key", async () => {
    const { client, log } = fakeClient();
    expect(await startEnroll(client)).toEqual({ factorId: "f-new", qr: "data:image/svg+xml;utf-8,<svg/>", secret: "ABCDSECRET" });
    expect(log.find((l) => l[0] === "enroll")[1]).toEqual({ factorType: "totp", friendlyName: "Handova" });
  });
  it("clears a half-finished setup first, and keeps a finished one", async () => {
    const { client, log } = fakeClient({ allFactors: [{ id: "old", status: "unverified" }, { id: "kept", status: "verified" }] });
    await startEnroll(client);
    expect(log.filter((l) => l[0] === "unenroll")).toEqual([["unenroll", { factorId: "old" }]]);
    expect(log.findIndex((l) => l[0] === "unenroll")).toBeLessThan(log.findIndex((l) => l[0] === "enroll"));
  });
  it("returns a message, not a crash, when setup fails", async () => {
    expect(typeof (await startEnroll(fakeClient({ enrollError: { message: "x" } }).client))).toBe("string");
    expect(await startEnroll(fakeClient({ enrollError: { message: "Failed to fetch" } }).client)).toBe(MESSAGES.network);
  });
  describe("checking a code", () => {
    it("accepts six digits, with or without spaces", async () => {
      const { client, log } = fakeClient();
      expect(await verifyCode(client, "f1", "123456")).toBeNull();
      expect(await verifyCode(client, "f1", "123 456")).toBeNull();
      expect(log.filter((l) => l[0] === "verify").map((l) => l[1].code)).toEqual(["123456", "123456"]);
    });
    it.each(["", "12345", "1234567", "12345a", "abcdef", "12-456"])("refuses %j without asking Supabase", async (code) => {
      const { client, log } = fakeClient();
      expect(await verifyCode(client, "f1", code)).toBe(MESSAGES.badCode);
      expect(log).toHaveLength(0);
    });
    it("says the code was wrong, in plain words", async () => {
      expect(await verifyCode(fakeClient({ verifyError: { message: "Invalid TOTP code entered" } }).client, "f1", "123456")).toBe(MESSAGES.wrongCode);
    });
  });
});

// ---------------------------------------------------------------------------------------
function walk(dir) {
  return readdirSync(dir).flatMap((n) => { const p = path.join(dir, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
}
const read = (f) => readFileSync(f, "utf8");

describe("how it is wired in", () => {
  const files = walk("src").filter((f) => /\.(ts|tsx)$/.test(f)).map((f) => f.replace(/\\/g, "/"));

  it("sends every call to the app's own API through apiFetch", () => {
    for (const f of files) {
      if (f === "src/auth/apiFetch.ts") continue;
      const src = read(f);
      expect(src, f).not.toMatch(/(?<!api)[Ff]etch\(\s*["'`]\/api\//);
      if (/apiFetch\(/.test(src) && f !== "src/utils/voiceCapture.ts") expect(src, f).toMatch(/from "(?:\.\.\/auth|\.)\/apiFetch"/);
    }
  });
  it("uses apiFetch for the voice call by default", () => {
    expect(read("src/utils/voiceCapture.ts")).toContain("fetchFn: typeof fetch = (...args) => apiFetch(...args)");
  });
  it("wraps the app, but not the public demo, in the sign-in gate", () => {
    const main = read("src/main.tsx");
    expect(main).toMatch(/<AuthProvider>\s*<AuthGate>\s*<App \/>/);
    expect(main.indexOf("ClinicianDemo />")).toBeLessThan(main.indexOf("<AuthProvider>"));
  });
  it("has the account control in the header", () => {
    expect(read("src/App.tsx")).toContain("<AccountMenu />");
  });
  it("loads the Supabase library only when it is needed", () => {
    const client = read("src/auth/client.ts");
    expect(client).toContain('import("@supabase/supabase-js")');
    expect(client).not.toMatch(/^import \{[^}]*\} from "@supabase\/supabase-js"/m); // only a type import at the top
  });
  it("holds the library as a dependency", () => {
    expect(JSON.parse(read("package.json")).dependencies["@supabase/supabase-js"]).toBeTruthy();
  });
  it("keeps the secret key out of the browser code", () => {
    for (const f of files) {
      const src = read(f);
      expect(src, f).not.toMatch(/SUPABASE_SECRET|sb_secret_|service_role/);
    }
  });
  it("only ever reads the person's role from the database profile", () => {
    const ctx = read("src/auth/AuthContext.tsx");
    expect(ctx).toContain("role: signedIn && profile ? profile.role : \"unknown\"");
    expect(ctx).not.toMatch(/user_metadata|app_metadata|localStorage\.getItem\(["']role/);
  });
  it("closes an in-progress sign-out by clearing the page's memory too", () => {
    expect(read("src/auth/AuthContext.tsx")).toMatch(/signOutAndWipe\(clientRef\.current\)[\s\S]{0,200}window\.location\.reload\(\)/);
  });
});
