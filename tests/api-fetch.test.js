import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// apiFetch asks client.ts for the Supabase client, so the client is replaced here.
let client;
vi.mock("../src/auth/client.ts", () => ({ getSupabase: async () => client }));

const { apiFetch, getAccessToken } = await import("../src/auth/apiFetch.ts");
const { onAuthRequired } = await import("../src/auth/authEvents.ts");

const withSession = (token) => ({ auth: { getSession: async () => ({ data: { session: token ? { access_token: token } : null } }) } });
const response = (status, body) => ({ ok: status < 300, status, clone() { return this; }, json: async () => { if (body === undefined) throw new Error("not json"); return body; } });

let seen;
const fetchReturning = (res) => async (url, init) => { seen = { url, init }; return res; };
beforeEach(() => { seen = null; client = null; });
afterEach(() => vi.unstubAllGlobals());

describe("the token", () => {
  it("is added when the person is signed in", async () => {
    client = withSession("tok-123");
    await apiFetch("/api/specialist", { method: "POST" }, fetchReturning(response(200, {})));
    expect(new Headers(seen.init.headers).get("Authorization")).toBe("Bearer tok-123");
    expect(seen.init.method).toBe("POST");
  });
  it("is not added when nobody is signed in, or sign-in is off", async () => {
    client = withSession(null);
    await apiFetch("/api/x", {}, fetchReturning(response(200, {})));
    expect(new Headers(seen.init.headers).has("Authorization")).toBe(false);
    client = null;
    await apiFetch("/api/x", {}, fetchReturning(response(200, {})));
    expect(new Headers(seen.init.headers).has("Authorization")).toBe(false);
  });
  it("never replaces a token the caller set", async () => {
    client = withSession("mine");
    await apiFetch("/api/x", { headers: { Authorization: "Bearer other" } }, fetchReturning(response(200, {})));
    expect(new Headers(seen.init.headers).get("Authorization")).toBe("Bearer other");
  });
  it("keeps the other headers, and leaves an upload's content type to the browser", async () => {
    client = withSession("t");
    const form = new FormData();
    await apiFetch("/api/transcribe", { method: "POST", body: form }, fetchReturning(response(200, {})));
    const h = new Headers(seen.init.headers);
    expect(h.has("Content-Type")).toBe(false);
    expect(seen.init.body).toBe(form);
    await apiFetch("/api/x", { headers: { "Content-Type": "application/json" } }, fetchReturning(response(200, {})));
    expect(new Headers(seen.init.headers).get("Content-Type")).toBe("application/json");
  });
  it("copes when the session cannot be read", async () => {
    client = { auth: { getSession: async () => { throw new Error("x"); } } };
    expect(await getAccessToken()).toBeNull();
    await expect(apiFetch("/api/x", {}, fetchReturning(response(200, {})))).resolves.toBeTruthy();
  });
  it("returns the server's reply untouched", async () => {
    const res = response(200, { a: 1 });
    expect(await apiFetch("/api/x", {}, fetchReturning(res))).toBe(res);
  });
  it("uses the real fetch by default", async () => {
    let called;
    vi.stubGlobal("fetch", async (u) => { called = u; return response(200, {}); });
    await apiFetch("/api/default");
    expect(called).toBe("/api/default");
  });
});

describe("when the server asks the person to sign in", () => {
  const heard = () => { const codes = []; const off = onAuthRequired((c) => codes.push(c)); return { codes, off }; };

  it.each(["sign_in_required", "invalid_token", "mfa_required", "password_change_required"])("announces %s", async (code) => {
    const { codes, off } = heard();
    await apiFetch("/api/x", {}, fetchReturning(response(code === "sign_in_required" || code === "invalid_token" ? 401 : 403, { error: "m", code })));
    off();
    expect(codes).toEqual([code]);
  });
  it("stays quiet for other refusals and other statuses", async () => {
    const { codes, off } = heard();
    await apiFetch("/api/x", {}, fetchReturning(response(403, { error: "m", code: "role_not_allowed" })));
    await apiFetch("/api/x", {}, fetchReturning(response(429, { error: "m", code: "rate_limited" })));
    await apiFetch("/api/x", {}, fetchReturning(response(500, { error: "m", code: "sign_in_required" })));
    await apiFetch("/api/x", {}, fetchReturning(response(401, { error: "no code" })));
    await apiFetch("/api/x", {}, fetchReturning(response(401)));
    off();
    expect(codes).toEqual([]);
  });
  it("leaves the reply readable for the caller", async () => {
    const res = { ok: false, status: 401, json: async () => ({ code: "sign_in_required", error: "Please sign in" }), clone() { return { json: async () => ({ code: "sign_in_required" }) }; } };
    const out = await apiFetch("/api/x", {}, fetchReturning(res));
    expect(await out.json()).toEqual({ code: "sign_in_required", error: "Please sign in" });
  });
  it("stops announcing once the listener is removed", async () => {
    const { codes, off } = heard();
    off();
    await apiFetch("/api/x", {}, fetchReturning(response(401, { code: "sign_in_required" })));
    expect(codes).toEqual([]);
  });
});
