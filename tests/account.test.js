import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import handler, { checkNewPassword, MIN_PASSWORD_LENGTH } from "../api/account.js";
import { authenticate, accountRoute, patientRoute, ALL_ROLES } from "../api/_auth.js";
import { makeReq, makeRes } from "./helpers.js";

// Invented people, fake project, fake keys. No real service is called.
const URL_ = "https://fake-project.supabase.test";
const SECRET = "sb_secret_FAKE_for_tests_only";
const USER = "11111111-2222-3333-4444-555555555555";
const GOOD = "correct-horse-battery-9";
const ENV = { AUTH_ENFORCED: "true", SUPABASE_URL: URL_, SUPABASE_SECRET_KEY: SECRET, SUPABASE_PUBLISHABLE_KEY: "sb_publishable_FAKE" };

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (c = {}) => `${b64({ alg: "ES256" })}.${b64({ sub: USER, aal: "aal1", ...c })}.sig`;
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

let calls;
function fake(o = {}) {
  calls = [];
  return async (url, init = {}) => {
    const c = { url: String(url), method: init.method || "GET", headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null };
    calls.push(c);
    if (c.url.includes("/auth/v1/user")) return reply(200, { id: USER });
    if (c.url.includes("/auth/v1/admin/users/")) return o.adminReply || reply(200, {});
    if (c.url.includes("/rest/v1/profiles") && c.method === "GET")
      return reply(200, [{ role: "nurse", active: true, verified: true, must_change_password: true, ...(o.profile || {}) }]);
    if (c.url.includes("/rest/v1/profiles") && c.method === "PATCH") { if (o.patchThrows) throw new Error("net"); return o.patchReply || reply(204, null); }
    if (c.url.includes("consume_usage")) return reply(200, [{ allowed: o.allowed !== false, used: 1, period_start: new Date().toISOString() }]);
    if (c.url.includes("/rest/v1/audit_log")) return reply(201, null);
    throw new Error(`unexpected ${c.url}`);
  };
}
const saved = {};
beforeEach(() => { for (const k of Object.keys(ENV)) saved[k] = process.env[k]; });
afterEach(() => {
  for (const k of Object.keys(ENV)) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  vi.unstubAllGlobals();
});

let n = 0;
const post = async (body, { token = jwt(), method = "POST", env = ENV, fetchImpl } = {}) => {
  Object.assign(process.env, env);
  vi.stubGlobal("fetch", fetchImpl || fake());
  const req = makeReq(body, { method, headers: token ? { authorization: `Bearer ${token}` } : {} });
  req.headers["x-forwarded-for"] = `10.4.0.${++n}`;
  const res = makeRes();
  await handler(req, res);
  return res;
};
const ok = { action: "complete_password_change", newPassword: GOOD };
const auditRows = () => calls.filter((c) => c.url.includes("/audit_log")).map((c) => c.body);

// ---------------------------------------------------------------------------------------
describe("password rules", () => {
  it("accepts a reasonable password", () => {
    expect(checkNewPassword(GOOD)).toBeNull();
    expect(checkNewPassword("Ward-round-2026!")).toBeNull();
  });
  it.each([
    [undefined, /enter a new password/],
    [null, /enter a new password/],
    [12345678901234, /enter a new password/],
    ["short1!", /at least 12/],
    ["a".repeat(11), /at least 12/],
    ["a".repeat(129) + "1", /no more than 128/],
    ["aaaaaaaaaaaa1", /variety/],
    ["abcdabcdabcd", /variety/],
    ["onlylettershere", /letter and one number/],
    ["123456789012345", /letter and one number/],
  ])("refuses %j", (pw, message) => {
    expect(checkNewPassword(pw)).toMatch(message);
  });
  it("uses the minimum that is in the code", () => {
    expect(MIN_PASSWORD_LENGTH).toBe(12);
    expect(checkNewPassword("abcdefghij1")).not.toBeNull();
    expect(checkNewPassword("abcdefghij12")).toBeNull();
  });
});

describe("the route's own policy", () => {
  it("is open to every role, and has its own small request limit", () => {
    expect(accountRoute("/api/account")).toMatchObject({ roles: ALL_ROLES, limitPerHour: 10, always: true, allowPasswordChange: true, skipMfa: true });
  });
  it("the three relaxations belong to this route only", () => {
    const p = patientRoute("/api/x");
    expect(p.always).toBeUndefined();
    expect(p.allowPasswordChange).toBeUndefined();
    expect(p.skipMfa).toBeUndefined();
  });
});

describe("the guard's options", () => {
  const run = (profile, policy, { token = jwt(), env = ENV } = {}) =>
    authenticate({ headers: { authorization: `Bearer ${token}` } }, policy, { fetch: fake({ profile }), env });

  it("still turns a temporary-password user away from patient routes", async () => {
    expect((await run({}, patientRoute("/api/specialist"))).code).toBe("password_change_required");
  });
  it("lets a temporary-password user into the account route", async () => {
    expect((await run({}, accountRoute("/api/account"))).allowed).toBe(true);
  });
  it("lets a doctor with a password-only session into the account route, but not a patient route", async () => {
    expect((await run({ role: "doctor", must_change_password: false }, accountRoute("/api/account"))).allowed).toBe(true);
    expect((await run({ role: "doctor", must_change_password: false }, patientRoute("/api/specialist"))).code).toBe("mfa_required");
  });
  it("checks the token even while the guard is switched off, for the account route only", async () => {
    const off = { ...ENV, AUTH_ENFORCED: "" };
    expect((await run({}, patientRoute("/api/specialist"), { env: off })).enforced).toBe(false);
    const out = await authenticate({ headers: {} }, accountRoute("/api/account"), { fetch: fake(), env: off });
    expect(out).toMatchObject({ allowed: false, code: "sign_in_required" });
  });
  it("still refuses inactive, unverified and unknown accounts on the account route", async () => {
    expect((await run({ active: false }, accountRoute("/api/account"))).code).toBe("account_inactive");
    expect((await run({ verified: false }, accountRoute("/api/account"))).code).toBe("account_unverified");
  });
});

describe("changing the password", () => {
  it("sets the password with the server's key, then clears the flag, and says so", async () => {
    const res = await post(ok);
    expect(res.statusCode).toBe(200);
    expect(res.json).toEqual({ ok: true, flagCleared: true });
    const change = calls.find((c) => c.url.includes("/auth/v1/admin/users/"));
    expect(change.url).toBe(`${URL_}/auth/v1/admin/users/${USER}`);
    expect(change.method).toBe("PUT");
    expect(change.headers.apikey).toBe(SECRET);
    expect(change.body).toEqual({ password: GOOD });
    const patch = calls.find((c) => c.method === "PATCH");
    expect(patch.url).toContain(`id=eq.${USER}`);
    expect(patch.body).toEqual({ must_change_password: false });
  });
  it("changes the password for the person in the token, whatever the request says", async () => {
    await post({ ...ok, userId: "99999999-9999-9999-9999-999999999999", id: "x", email: "other@test.invalid" });
    expect(calls.find((c) => c.url.includes("/admin/users/")).url).toContain(USER);
    expect(calls.find((c) => c.method === "PATCH").url).toContain(USER);
  });
  it("clears the flag only after the password has changed", async () => {
    await post(ok);
    const order = calls.map((c) => c.method + " " + c.url.split("?")[0].replace(URL_, ""));
    expect(order.indexOf(`PUT /auth/v1/admin/users/${USER}`)).toBeLessThan(order.indexOf("PATCH /rest/v1/profiles"));
  });
  it("does not clear the flag when the password change fails", async () => {
    const res = await post(ok, { fetchImpl: fake({ adminReply: reply(500, {}) }) });
    expect(res.statusCode).toBe(502);
    expect(res.json.code).toBe("password_change_failed");
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);
    expect(auditRows().at(-1)).toMatchObject({ action: "password_change", outcome: "failed" });
  });
  it("reports success, with the flag still set, when only the flag update fails", async () => {
    for (const f of [fake({ patchReply: reply(500, {}) }), fake({ patchThrows: true })]) {
      const res = await post(ok, { fetchImpl: f });
      expect(res.statusCode).toBe(200);
      expect(res.json).toEqual({ ok: true, flagCleared: false });
      expect(auditRows().at(-1).outcome).toBe("ok_flag_not_cleared");
    }
  });
  it("records the change, with who, what and when, and never the password", async () => {
    await post(ok);
    const rows = auditRows();
    expect(rows.at(-1)).toEqual({ user_id: USER, role: "nurse", action: "password_change", route: "/api/account", outcome: "ok" });
    expect(JSON.stringify(calls.filter((c) => !c.url.includes("/admin/users/")))).not.toContain(GOOD);
  });
  it("never puts the password, the key or the token in a reply", async () => {
    const token = jwt();
    for (const r of [await post(ok, { token }), await post({ ...ok, newPassword: "short" }, { token }), await post(ok, { token, fetchImpl: fake({ adminReply: reply(500, {}) }) })]) {
      expect(r.body).not.toContain(GOOD);
      expect(r.body).not.toContain(SECRET);
      expect(r.body).not.toContain(token);
    }
  });
  it("refuses a weak password before calling Supabase to change anything", async () => {
    const res = await post({ ...ok, newPassword: "password" });
    expect(res.statusCode).toBe(400);
    expect(res.json.code).toBe("weak_password");
    expect(calls.some((c) => c.url.includes("/admin/users/"))).toBe(false);
  });
  it("works for a person who is already past the temporary password too", async () => {
    expect((await post(ok, { fetchImpl: fake({ profile: { must_change_password: false } }) })).statusCode).toBe(200);
  });
  it("works for every role", async () => {
    for (const role of ALL_ROLES) expect((await post(ok, { fetchImpl: fake({ profile: { role } }) })).statusCode).toBe(200);
  });
});

describe("who may call it", () => {
  const none = () => !calls.some((c) => c.url.includes("/admin/users/") || c.method === "PATCH");
  it("refuses a request with no token, even while the guard is off", async () => {
    const res = await post(ok, { token: null, env: { ...ENV, AUTH_ENFORCED: "" } });
    expect(res.statusCode).toBe(401);
    expect(none()).toBe(true);
  });
  it("refuses a token Supabase rejects", async () => {
    const f = fake();
    const wrapped = async (u, i) => (String(u).includes("/auth/v1/user") ? reply(401, {}) : f(u, i));
    expect((await post(ok, { fetchImpl: wrapped })).statusCode).toBe(401);
  });
  it.each([[{ active: false }, 403], [{ verified: false }, 403]])("refuses %j", async (profile, status) => {
    const res = await post(ok, { fetchImpl: fake({ profile }) });
    expect(res.statusCode).toBe(status);
    expect(none()).toBe(true);
  });
  it("refuses once the small hourly limit is used up", async () => {
    const res = await post(ok, { fetchImpl: fake({ allowed: false }) });
    expect(res.statusCode).toBe(429);
    expect(none()).toBe(true);
  });
  it("refuses everything when the server has no keys", async () => {
    const res = await post(ok, { env: { ...ENV, SUPABASE_SECRET_KEY: "" } });
    expect(res.statusCode).toBe(500);
  });
  it("answers the browser's pre-flight check without a token", async () => {
    const res = await post(undefined, { method: "OPTIONS", token: null });
    expect(res.statusCode).toBe(204);
    expect(calls).toHaveLength(0);
  });
  it("refuses other methods", async () => {
    for (const method of ["GET", "PUT", "DELETE"]) expect((await post(ok, { method })).statusCode).toBe(405);
  });
});

describe("what it will accept", () => {
  it.each([[undefined], [null], ["not json"], [{}], [{ action: "other", newPassword: GOOD }], [{ action: "complete_password_change" }], [[1, 2]]])(
    "refuses the body %j without changing anything",
    async (body) => {
      const res = await post(body);
      expect([400]).toContain(res.statusCode);
      expect(calls.some((c) => c.url.includes("/admin/users/"))).toBe(false);
    },
  );
  it("takes the body whether it arrives parsed or as text", async () => {
    expect((await post(JSON.stringify(ok))).statusCode).toBe(200);
  });
});
