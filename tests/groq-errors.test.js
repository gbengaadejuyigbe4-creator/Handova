import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fail, ok } from "./helpers.js";

// Everything below is invented. No real service is called.
const LIMIT_MESSAGE =
  "Rate limit reached for model `openai/gpt-oss-120b` in organization `org_01abcdefghij` service tier `on_demand` on tokens per day (TPD): Limit 200000, Used 199964, Requested 7000. Please try again in 6m30s.";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function freshGemini() {
  vi.resetModules();
  return import("../api/_groq.js");
}
const respond = (r, headers = {}) => ({ ok: r.status >= 200 && r.status < 300, status: r.status, headers: { get: (k) => headers[k] ?? null }, json: async () => r.body });

describe("cleanLimitMessage", () => {
  it("keeps the limit that was hit and removes the organisation", async () => {
    const { cleanLimitMessage } = await freshGemini();
    const out = cleanLimitMessage(LIMIT_MESSAGE);
    expect(out).toContain("tokens per day (TPD): Limit 200000, Used 199964, Requested 7000");
    expect(out).not.toMatch(/org_|organization/);
  });

  it("tidies spacing, cuts a very long message, and copes with nothing", async () => {
    const { cleanLimitMessage } = await freshGemini();
    expect(cleanLimitMessage("a   b \n c")).toBe("a b c");
    expect(cleanLimitMessage("x".repeat(1000))).toHaveLength(260);
    for (const v of [undefined, null, 5, {}]) expect(typeof cleanLimitMessage(v)).toBe("string");
    expect(cleanLimitMessage(undefined)).toBe("");
  });
});

describe("when every model is refused for being over a limit", () => {
  it("says which limit was hit for each model, instead of a vague message", async () => {
    vi.useFakeTimers();
    const { gemini } = await freshGemini();
    vi.stubGlobal("fetch", async () => respond({ status: 429, body: { error: { message: LIMIT_MESSAGE } } }, { "retry-after": "1" }));
    const p = gemini("prompt", { retries: 0 });
    const settled = p.then(() => null, (e) => e);
    await vi.runAllTimersAsync();
    const err = await settled;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("All AI models are rate-limited. Groq says:");
    expect(err.message).toContain("openai/gpt-oss-120b: Rate limit reached for model");
    expect(err.message).toContain("tokens per day (TPD): Limit 200000, Used 199964");
    expect(err.message).not.toMatch(/org_|organization/);
  });

  it("still says it plainly when Groq gave no reason", async () => {
    vi.useFakeTimers();
    const { gemini } = await freshGemini();
    vi.stubGlobal("fetch", async () => respond({ status: 429, body: {} }, { "retry-after": "1" }));
    const settled = gemini("prompt", { retries: 0 }).then(() => null, (e) => e);
    await vi.runAllTimersAsync();
    expect((await settled).message).toMatch(/All AI models are rate-limited\. Groq says: .*no reason given/);
  });

  it("does not use the old wording that named Groq as the only service", async () => {
    vi.useFakeTimers();
    const { gemini } = await freshGemini();
    vi.stubGlobal("fetch", async () => respond({ status: 429, body: { error: { message: "x" } } }, { "retry-after": "1" }));
    const settled = gemini("prompt", { retries: 0 }).then(() => null, (e) => e);
    await vi.runAllTimersAsync();
    expect((await settled).message).not.toContain("All Groq models are rate-limited");
  });
});

describe("the other outcomes are unchanged", () => {
  it("still succeeds when one model is refused and the next answers", async () => {
    vi.useFakeTimers();
    const { gemini } = await freshGemini();
    let n = 0;
    vi.stubGlobal("fetch", async () => (++n === 1 ? respond({ status: 429, body: { error: { message: LIMIT_MESSAGE } } }, { "retry-after": "1" }) : respond(ok("hello"))));
    const p = gemini("prompt", { retries: 0 });
    await vi.runAllTimersAsync();
    await expect(p).resolves.toBe("hello");
  });

  it("still reports a bad request with Groq's own message, not the rate-limit one", async () => {
    const { gemini } = await freshGemini();
    vi.stubGlobal("fetch", async () => respond(fail(400, "bad", "Bad things happened")));
    await expect(gemini("prompt", { retries: 0 })).rejects.toThrow("Bad things happened");
  });
});

describe("the planner screen and the busy service", () => {
  const src = readFileSync("src/components/ShiftPlanner.tsx", "utf8");

  it("drafts the nursing diagnoses only after the plan has arrived", () => {
    const planArrives = src.indexOf("updatePatient(patientId, { plan, checkedItems: carried.checked });");
    const diagnoses = src.indexOf("loadDiagnoses(patientId, patient);");
    expect(planArrives).toBeGreaterThan(0);
    expect(diagnoses).toBeGreaterThan(planArrives);
    expect(src.match(/loadDiagnoses\(patientId, patient\);/g)).toHaveLength(1);
  });

  it("does not repeat 'Plan generation failed' in the message under its own heading", () => {
    expect(src).toContain('.replace(/^Plan generation failed:\\s*/i, "")');
  });
});
