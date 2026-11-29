import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// Runs the real service worker file in a sandbox with a fake cache, and feeds it fake requests.

function load() {
  const source = readFileSync("public/sw.js", "utf8").replace("__HANDOVA_CACHE_VERSION__", "test-cache-v1");
  const handlers = {};
  const stored = new Map(); // what ends up in the cache: request url -> true
  const fetched = [];
  const cache = {
    addAll: async () => {},
    put: async (req) => { stored.set(typeof req === "string" ? req : req.url, true); },
  };
  const self = {
    location: { origin: "https://handova.vercel.app" },
    addEventListener: (type, fn) => { handlers[type] = fn; },
    skipWaiting: () => {},
    clients: { claim: () => {} },
  };
  const sandbox = {
    self,
    URL,
    console: { log: () => {} },
    caches: { open: async () => cache, keys: async () => [], match: async () => undefined, delete: async () => true },
    fetch: async (req) => { fetched.push(req.url); return { ok: true, clone() { return this; } }; },
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return { fire: async (request) => {
    let responded = false;
    let pending;
    handlers.fetch({ request, respondWith: (p) => { responded = true; pending = p; } });
    if (pending) await pending;
    await new Promise((r) => setTimeout(r, 0));
    return { responded };
  }, stored, fetched };
}
const req = (url, method = "GET", mode = "no-cors") => ({ url, method, mode });

describe("what the service worker will touch", () => {
  it.each([
    ["a Supabase sign-in call", "https://abc.supabase.co/auth/v1/token?grant_type=password", "POST"],
    ["a Supabase user lookup", "https://abc.supabase.co/auth/v1/user", "GET"],
    ["a Supabase profile read", "https://abc.supabase.co/rest/v1/profiles?id=eq.1", "GET"],
    ["any other site", "https://example.com/data.json", "GET"],
    ["a request to the app's own API", "https://handova.vercel.app/api/specialist", "POST"],
    ["a GET to the app's own API", "https://handova.vercel.app/api/transcribe", "GET"],
    ["a POST to the app itself", "https://handova.vercel.app/anything", "POST"],
  ])("leaves %s to the network, and stores nothing", async (_name, url, method) => {
    const sw = load();
    const { responded } = await sw.fire(req(url, method));
    expect(responded).toBe(false);
    expect(sw.stored.size).toBe(0);
    expect(sw.fetched).toHaveLength(0);
  });

  it("still serves and keeps the app's own files", async () => {
    const sw = load();
    const { responded } = await sw.fire(req("https://handova.vercel.app/assets/index-abc.js"));
    expect(responded).toBe(true);
    expect(sw.stored.has("https://handova.vercel.app/assets/index-abc.js")).toBe(true);
  });
  it("still serves the app's pages, without keeping them as it goes", async () => {
    const sw = load();
    const { responded } = await sw.fire(req("https://handova.vercel.app/", "GET", "navigate"));
    expect(responded).toBe(true);
    expect(sw.stored.size).toBe(0);
  });
  it("never keeps a Supabase address, whatever else it keeps", async () => {
    const sw = load();
    for (const u of ["https://handova.vercel.app/a.css", "https://abc.supabase.co/auth/v1/user", "https://handova.vercel.app/b.js", "https://abc.supabase.co/rest/v1/profiles"]) await sw.fire(req(u));
    expect([...sw.stored.keys()].filter((k) => k.includes("supabase"))).toEqual([]);
    expect(sw.stored.size).toBe(2);
  });
});
