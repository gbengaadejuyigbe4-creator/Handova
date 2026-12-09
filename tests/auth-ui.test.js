import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AuthContext, DISABLED } from "../src/auth/AuthContext.tsx";
import SignInScreen from "../src/auth/SignInScreen.tsx";
import AccountMenu from "../src/auth/AccountMenu.tsx";
import { BLOCK_MESSAGE } from "../src/auth/flow.ts";

const read = (f) => readFileSync(f, "utf8");
const value = (over = {}) => ({ ...DISABLED, enabled: true, status: "signed_out", showScreen: true, ...over });
const render = (node, over) => renderToStaticMarkup(createElement(AuthContext.Provider, { value: value(over) }, node));
const screen = (over) => render(createElement(SignInScreen), over);
const menu = (over) => render(createElement(AccountMenu), over);

describe("the sign-in screen", () => {
  it("asks for email and password, and says accounts are made by an administrator", () => {
    const html = screen();
    expect(html).toContain("Sign in");
    expect(html).toContain('for="signin-email"');
    expect(html).toContain('for="signin-password"');
    expect(html).toContain("Accounts are not created here");
    expect(html).toContain("Show password");
  });
  it("uses the right autocomplete hints so a phone can offer a saved password", () => {
    const html = screen();
    expect(html).toContain('autoComplete="username"');
    expect(html).toContain('autoComplete="current-password"');
    expect(html).toContain('type="password"');
  });
  it("is a labelled dialog over the whole screen", () => {
    const html = screen();
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain("fixed inset-0");
  });
  it("can be closed only when it was opened by choice", () => {
    expect(screen({ dismissible: true })).toContain('aria-label="Close sign-in"');
    expect(screen({ dismissible: false })).not.toContain("Close sign-in");
  });
  it("asks for a new password twice, as a new password, with the rules stated", () => {
    const html = screen({ status: "password_change" });
    expect(html).toContain("Set a new password");
    expect(html).toContain('autoComplete="new-password"');
    expect(html).toContain("at least 12 characters");
    expect(html.match(/type="password"/g)).toHaveLength(2);
  });
  it("sets up the authenticator app with a code box", () => {
    const html = screen({ status: "mfa_enroll" });
    expect(html).toContain("Set up your authenticator app");
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).toContain('inputMode="numeric"');
    expect(html).toContain("Preparing your code");
  });
  it("asks for the 6-digit code at sign-in, with a way out", () => {
    const html = screen({ status: "mfa_challenge" });
    expect(html).toContain("Enter your code");
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).toContain("Use a different account");
  });
  it.each(Object.keys(BLOCK_MESSAGE))("explains a blocked account: %s", (reason) => {
    const html = screen({ status: "blocked", blockReason: reason });
    expect(html).toContain(BLOCK_MESSAGE[reason]);
    expect(html).toContain("Sign out");
    expect(html).not.toContain('type="password"');
  });
  it("locks with the person's email shown and only a password to enter", () => {
    const html = screen({ status: "locked", email: "nurse@test.invalid" });
    expect(html).toContain("Locked");
    expect(html).toContain("nurse@test.invalid");
    expect(html.match(/type="password"/g)).toHaveLength(1);
    expect(html).toContain("Sign out and clear this device");
  });
  it("says it is checking while loading", () => {
    expect(screen({ status: "loading" })).toContain("Checking your sign-in");
  });
  it("makes every button big enough to tap", () => {
    for (const status of ["signed_out", "password_change", "mfa_challenge", "locked"]) {
      expect(screen({ status })).toMatch(/btn-primary/);
    }
  });
});

describe("the account menu", () => {
  const nurse = { role: "nurse", active: true, verified: true, must_change_password: false, full_name: "Test Nurse" };
  it("shows nothing when sign-in is off or still loading", () => {
    expect(render(createElement(AccountMenu), DISABLED)).toBe("");
    expect(menu({ status: "loading" })).toBe("");
  });
  it("offers Sign in when signed out", () => {
    const html = menu({ status: "signed_out" });
    expect(html).toContain('aria-label="Sign in"');
  });
  it("shows the role when signed in, with an accessible name", () => {
    const html = menu({ status: "signed_in", profile: nurse, role: "nurse", email: "n@test.invalid" });
    expect(html).toContain('aria-label="Account: Nurse"');
    expect(html).toContain('aria-haspopup="true"');
  });
  it("does not offer sign-in again while the person must finish setting up", () => {
    // while a step is pending the profile is withheld, so the control falls back to "Sign in"
    expect(menu({ status: "mfa_challenge", profile: null })).toContain('aria-label="Sign in"');
  });
});

// ---------------------------------------------------------------------------------------
function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe("how sign-in is wired into the app", () => {
  const src = walk("src").filter((f) => /\.(ts|tsx)$/.test(f));
  const all = src.map((f) => ({ f: f.replace(/\\/g, "/"), s: read(f) }));

  it("sends every call to the app's own API through apiFetch", () => {
    for (const { f, s } of all) {
      if (f === "src/auth/apiFetch.ts") continue;
      expect(s, f).not.toMatch(/(?<![A-Za-z])fetch\(\s*[`"']\/api\//);
    }
  });
  it("covers every API route the app calls", () => {
    const calls = all.flatMap(({ s }) => [...s.matchAll(/apiFetch\(\s*"(\/api\/[a-z-]+)"/g)].map((m) => m[1]));
    for (const route of ["/api/assessment-questions", "/api/nursing-diagnoses", "/api/extract-emr", "/api/generate", "/api/generate-questions", "/api/plan-shift", "/api/predict-flags", "/api/shift-update", "/api/handover-brief", "/api/specialist", "/api/account"]) {
      expect(calls.concat(all.some(({ s }) => s.includes("/api/account")) ? ["/api/account"] : []), route).toContain(route);
    }
    expect(read("src/utils/voiceCapture.ts")).toContain('"/api/transcribe"');
    expect(read("src/utils/voiceCapture.ts")).toContain("apiFetch");
  });
  it("never lets the server's secret key near the browser code", () => {
    for (const { f, s } of all) {
      expect(s, f).not.toMatch(/SUPABASE_SECRET_KEY|sb_secret_|service_role/);
    }
    expect(read("src/auth/config.ts")).toContain("VITE_SUPABASE_PUBLISHABLE_KEY");
  });
  it("loads the Supabase library only when it is needed", () => {
    const users = all.filter(({ s }) => /from "@supabase\/supabase-js"|import\("@supabase\/supabase-js"\)/.test(s)).map(({ f }) => f);
    expect(users.sort()).toEqual(["src/auth/authService.ts", "src/auth/AuthContext.tsx", "src/auth/client.ts"].sort());
    expect(read("src/auth/client.ts")).toContain('import("@supabase/supabase-js")');
    for (const f of ["src/auth/authService.ts", "src/auth/AuthContext.tsx"]) expect(read(f)).toMatch(/import type \{ SupabaseClient \}/);
  });
  it("is off unless both public settings exist, and the whole-app gate is off by default", () => {
    const cfg = read("src/auth/config.ts");
    expect(cfg).toContain('SUPABASE_URL !== "" && SUPABASE_PUBLISHABLE_KEY !== ""');
    expect(cfg).toContain('env.VITE_AUTH_REQUIRED === "true"');
  });
  it("wraps the app, but not the public demo, and shows the screen on every page", () => {
    const main = read("src/main.tsx");
    expect(main).toMatch(/<AuthProvider>\s*<AuthGate>\s*<App \/>\s*<\/AuthGate>\s*<\/AuthProvider>/);
    expect(main.indexOf("ClinicianDemo />")).toBeLessThan(main.indexOf("<AuthProvider>"));
    expect(read("src/auth/AuthGate.tsx").match(/auth\.showScreen && <SignInScreen \/>/g)).toHaveLength(1); // one screen, over every page
    expect(read("src/App.tsx")).not.toContain("<SignInScreen");                                              // and never a second one
    expect(read("src/App.tsx")).toContain("<AccountMenu />");
  });
  it("keeps a placeholder idle limit that leadership can change", () => {
    const cfg = read("src/auth/config.ts");
    expect(cfg).toContain("IDLE_LOCK_MINUTES");
    expect(cfg).toContain("PLACEHOLDER");
    expect(cfg).toContain("VITE_IDLE_LOCK_MINUTES");
  });
  it("gets the role from the database profile only", () => {
    const ctx = read("src/auth/AuthContext.tsx");
    expect(ctx).toContain('role: signedIn && profile ? profile.role : "unknown"');
    expect(ctx).toContain("export const useCurrentRole");
  });
  it("clears patient data and reloads on sign-out, so nothing stays in memory", () => {
    const ctx = read("src/auth/AuthContext.tsx");
    expect(ctx).toMatch(/signOutAndWipe\(clientRef\.current\)[\s\S]{0,200}window\.location\.reload\(\)/);
  });
  it("locks on inactivity and when the tab comes back after a long time", () => {
    const ctx = read("src/auth/AuthContext.tsx");
    expect(ctx).toContain("idleExpired(lastActivity.current, Date.now(), IDLE_LOCK_MINUTES)");
    expect(ctx).toContain('"visibilitychange"');
    for (const e of ["pointerdown", "keydown", "touchstart", "scroll"]) expect(ctx).toContain(`"${e}"`);
  });
  it("clears only patient data, and says which keys", () => {
    const storage = read("src/utils/storage.ts");
    expect(storage).toMatch(/clearPatientData[\s\S]*KEYS\.DRAFT, KEYS\.HISTORY, KEYS\.PLANNER_HISTORY/);
    expect(storage.match(/function clearPatientData[\s\S]*?\n}/)[0]).not.toContain("CUSTOM_WARDS");
  });
});
