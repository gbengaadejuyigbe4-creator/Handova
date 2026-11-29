import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AuthContext } from "../src/auth/AuthContext.tsx";
import SignInScreen from "../src/auth/SignInScreen.tsx";
import AccountMenu from "../src/auth/AccountMenu.tsx";
import AuthGate from "../src/auth/AuthGate.tsx";

const noop = () => {};
const base = {
  enabled: true, required: false, status: "signed_out", role: "unknown", profile: null, email: "", showScreen: true,
  dismissible: false, factorId: null, openSignIn: noop, closeSignIn: noop, signIn: noop, changePassword: noop,
  startEnroll: noop, verify: noop, unlock: noop, lock: noop, signOut: noop,
};
const withAuth = (value, node) => renderToStaticMarkup(createElement(AuthContext.Provider, { value: { ...base, ...value } }, node));
const screen = (value) => withAuth(value, createElement(SignInScreen));

describe("the sign-in screen", () => {
  it("asks for email and password, and says accounts are not made here", () => {
    const html = screen({});
    expect(html).toContain("Sign in");
    expect(html).toMatch(/<label[^>]*>Email<\/label>/);
    expect(html).toMatch(/<label[^>]*>Password<\/label>/);
    expect(html).toContain("Accounts are not created here");
  });
  it("is a dialog covering the whole screen, with the right autofill hints", () => {
    const html = screen({});
    expect(html).toContain('role="dialog"');
    expect(html).toContain("fixed inset-0");
    expect(html).toContain('autoComplete="username"');
    expect(html).toContain('autoComplete="current-password"');
    expect(html).toContain('type="password"');
  });
  it("can be closed only when it was opened on request", () => {
    expect(screen({ dismissible: true })).toContain('aria-label="Close sign-in"');
    expect(screen({ dismissible: false })).not.toContain("Close sign-in");
  });
  it("asks for a new password after a temporary one", () => {
    const html = screen({ status: "password_change" });
    expect(html).toContain("Set a new password");
    expect(html).toContain("at least 12 characters");
    expect(html).toContain('autoComplete="new-password"');
    expect(html).toContain("Type it again");
    expect(html).toContain("Sign out");
  });
  it("sets up the authenticator app, with the code box waiting until the picture is ready", () => {
    const html = screen({ status: "mfa_enroll" });
    expect(html).toContain("Set up your authenticator app");
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).toContain('inputMode="numeric"');
    expect(html).toMatch(/id="enroll-code"[^>]*disabled/);
    expect(html).not.toContain("<img");
  });
  it("asks for the six-digit code", () => {
    const html = screen({ status: "mfa_challenge" });
    expect(html).toContain("Enter your code");
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).toContain("Use a different account");
  });
  it.each([
    ["account_not_found", "not set up for Handova"],
    ["account_inactive", "not active"],
    ["account_unverified", "not been verified"],
    ["profile_unavailable", "could not be loaded"],
  ])("explains a blocked account: %s", (blockReason, words) => {
    const html = screen({ status: "blocked", blockReason });
    expect(html).toContain(words);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Sign out");
  });
  it("locks with the person's email and a password box, and a way to clear the device", () => {
    const html = screen({ status: "locked", email: "nurse@test.invalid" });
    expect(html).toContain("Locked");
    expect(html).toContain("nurse@test.invalid");
    expect(html).toContain('id="unlock-password"');
    expect(html).toContain("Sign out and clear this device");
  });
  it("says it is checking while it loads", () => {
    expect(screen({ status: "loading" })).toContain("Checking your sign-in");
  });
  it("makes the controls touch-sized and labelled", () => {
    const html = screen({});
    expect(html).toContain("btn-primary");
    expect(html).toContain("min-h-[44px]");
    for (const id of ["signin-email", "signin-password"]) expect(html).toContain(`for="${id}"`);
  });
  it("never prints a password or a key into the page", () => {
    expect(screen({ status: "locked", email: "a@b.c" })).not.toMatch(/sb_secret|sb_publishable|Bearer /);
  });
});

describe("the account control", () => {
  const menu = (v) => withAuth(v, createElement(AccountMenu));
  it("shows nothing when sign-in is off or still loading", () => {
    expect(menu({ enabled: false })).toBe("");
    expect(menu({ status: "loading" })).toBe("");
  });
  it("offers Sign in when signed out", () => {
    const html = menu({ status: "signed_out" });
    expect(html).toContain('aria-label="Sign in"');
    expect(html).toContain("min-h-[44px]");
  });
  it("shows the role when signed in, and keeps the email until opened", () => {
    const html = menu({ status: "signed_in", profile: { role: "nurse_in_charge", full_name: "Ngozi A." }, email: "n@test.invalid" });
    expect(html).toContain('aria-label="Account: Nurse in charge"');
    expect(html).not.toContain("n@test.invalid");
    expect(html).toContain('aria-haspopup="true"');
  });
  it("offers Sign in while the person is still finishing setup", () => {
    expect(menu({ status: "mfa_challenge", profile: null })).toContain('aria-label="Sign in"');
  });
});

describe("the gate around the app", () => {
  const gate = (v) => withAuth(v, createElement(AuthGate, null, createElement("main", { id: "the-app" }, "App")));
  it("shows the app as normal when sign-in is off", () => {
    const html = gate({ enabled: false, status: "disabled", showScreen: false });
    expect(html).toContain("the-app");
    expect(html).not.toContain("dialog");
    expect(html).not.toContain("inert");
  });
  it("shows the app, with no screen, once signed in", () => {
    const html = gate({ status: "signed_in", showScreen: false, required: true });
    expect(html).toContain("the-app");
    expect(html).not.toContain('role="dialog"');
  });
  it("does not build the app at all while sign-in is required and nobody is signed in", () => {
    const html = gate({ status: "signed_out", required: true, showScreen: true });
    expect(html).not.toContain("the-app");
    expect(html).toContain('role="dialog"');
  });
  it("does not build the app while checking a required sign-in", () => {
    expect(gate({ status: "loading", required: true, showScreen: true })).not.toContain("the-app");
  });
  it("keeps the app behind the lock screen, out of reach and hidden from screen readers", () => {
    const html = gate({ status: "locked", showScreen: true, email: "a@b.c" });
    expect(html).toContain("the-app");
    expect(html).toContain('role="dialog"');
    expect(html).toContain("inert");
    expect(html).toContain('aria-hidden="true"');
  });
  it("shows the optional screen over a still-usable app, which stays out of reach until closed", () => {
    const html = gate({ status: "signed_out", required: false, showScreen: true, dismissible: true });
    expect(html).toContain("the-app");
    expect(html).toContain("inert");
  });
});
