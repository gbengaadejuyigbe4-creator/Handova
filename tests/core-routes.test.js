import { describe, expect, it } from "vitest";
import generate from "../api/generate.js";
import generateQuestions from "../api/generate-questions.js";
import assessmentQuestions from "../api/assessment-questions.js";
import nursingDiagnoses from "../api/nursing-diagnoses.js";
import planShift from "../api/plan-shift.js";
import shiftUpdate from "../api/shift-update.js";
import { fail, makeReq, makeRes, mockGroq, ok } from "./helpers.js";

// Everything below is invented.
const EXTRACTED = {
  name: "TESTER, ONE",
  currentDiagnosis: "Pneumonia",
  allMedications: "Ceftriaxone 1 g IV daily; Paracetamol 1 g PRN",
  vitals: { bp: "120/80", pulse: "88", temp: "37.2", spo2: "96" },
};
const OPEN_Q = "Is there anything else significant that happened with this patient this shift that has not been covered above?";

const run = async (handler, body, opts) => {
  const res = makeRes();
  await handler(makeReq(body, opts), res);
  return res;
};

// Checks every route answers the same way for the same bad requests.
const ROUTES = [
  ["generate", generate, { messages: [{ role: "user", content: "x" }] }],
  ["generate-questions", generateQuestions, { extracted: EXTRACTED, filteredText: "record text" }],
  ["assessment-questions", assessmentQuestions, { extracted: EXTRACTED, filteredText: "record text" }],
  ["nursing-diagnoses", nursingDiagnoses, { extracted: EXTRACTED, filteredText: "record text" }],
  ["plan-shift", planShift, { extracted: EXTRACTED }],
  ["shift-update", shiftUpdate, { extracted: EXTRACTED, newUpdate: { time: "10:00", text: "SpO2 92%" } }],
];

describe.each(ROUTES)("%s: common behaviour", (_name, handler, goodBody) => {
  it("answers OPTIONS with 204", async () => {
    const res = await run(handler, undefined, { method: "OPTIONS" });
    expect(res.statusCode).toBe(204);
  });

  it("refuses GET with 405", async () => {
    const res = await run(handler, undefined, { method: "GET" });
    expect(res.statusCode).toBe(405);
  });

  it("refuses an unreadable JSON body with 400", async () => {
    mockGroq({}, ok("{}"));
    const res = await run(handler, "{not json");
    expect(res.statusCode).toBe(400);
  });

  it("reports a missing server key as 500 and calls no AI", async () => {
    const { fetchMock } = mockGroq({}, ok("{}"));
    const saved = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      const res = await run(handler, goodBody);
      expect(res.statusCode).toBe(500);
    } finally {
      process.env.GEMINI_API_KEY = saved;
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns 429 once one address sends too many requests", async () => {
    mockGroq({}, ok(JSON.stringify({ plan: [], questions: [] })));
    const headers = { "x-forwarded-for": "203.0.113.77" };
    let last;
    for (let i = 0; i < 25; i++) {
      const res = makeRes();
      await handler({ method: "POST", headers, body: goodBody, socket: {} }, res);
      last = res;
    }
    expect(last.statusCode).toBe(429);
  });

  it("returns 500 with a message when the AI fails, not a blank 200", async () => {
    mockGroq({}, fail(400, "bad", "AI said no"));
    const res = await run(handler, goodBody);
    expect(res.statusCode).toBe(500);
    expect(res.json.error).toMatch(/AI said no/);
  });
});

describe("generate", () => {
  it("needs a non-empty messages list", async () => {
    mockGroq({}, ok("x"));
    expect((await run(generate, { messages: [] })).statusCode).toBe(400);
    expect((await run(generate, {})).statusCode).toBe(400);
  });

  it("returns the AI text in chat-completion shape", async () => {
    mockGroq({}, ok("A note."));
    const res = await run(generate, { messages: [{ role: "user", content: "write" }] });
    expect(res.statusCode).toBe(200);
    expect(res.json.choices[0].message.content).toBe("A note.");
  });

  it("cuts each message at 12,000 characters", async () => {
    const { calls } = mockGroq({}, ok("x"));
    await run(generate, { messages: [{ content: "a".repeat(15000) }] });
    expect(calls[0].messages[0].content.length).toBe(12000);
  });
});

describe("generate-questions", () => {
  it("needs both the extracted data and the record text", async () => {
    mockGroq({}, ok("[]"));
    expect((await run(generateQuestions, { extracted: EXTRACTED })).statusCode).toBe(400);
    expect((await run(generateQuestions, { filteredText: "x" })).statusCode).toBe(400);
  });

  it("always ends with the open question, once, and keeps at most 9 others", async () => {
    const many = Array.from({ length: 12 }, (_, i) => `Question ${i}?`);
    mockGroq({}, ok(JSON.stringify([...many, "Is there anything else significant that happened?"])));
    const res = await run(generateQuestions, { extracted: EXTRACTED, filteredText: "record" });
    expect(res.statusCode).toBe(200);
    expect(res.json.questions).toHaveLength(10);
    expect(res.json.questions.at(-1)).toBe(OPEN_Q);
    expect(res.json.questions.filter((q) => /anything else significant/i.test(q))).toHaveLength(1);
  });

  it("reads a list wrapped in a code fence or in chatter", async () => {
    mockGroq({}, ok('Here you go: ["Did SpO2 change?"] hope that helps'));
    const res = await run(generateQuestions, { extracted: EXTRACTED, filteredText: "record" });
    expect(res.json.questions[0]).toBe("Did SpO2 change?");
  });

  it("drops entries that are not text", async () => {
    mockGroq({}, ok(JSON.stringify(["Real question?", 42, null, { a: 1 }])));
    const res = await run(generateQuestions, { extracted: EXTRACTED, filteredText: "record" });
    expect(res.json.questions).toEqual(["Real question?", OPEN_Q]);
  });

  it("fails clearly when the AI reply holds no list", async () => {
    mockGroq({}, ok("no list here"));
    const res = await run(generateQuestions, { extracted: EXTRACTED, filteredText: "record" });
    expect(res.statusCode).toBe(500);
  });
});

describe("plan-shift", () => {
  const PLAN = { summary: "s", plan: [{ time: "09:00", intervention: "Check SpO2" }], escalationTriggers: [], endOfShiftNote: "n" };
  const DRUG = { drugDrugInteractions: [{ drugs: "A + B", clinicalRisk: "risk", nursingAction: "watch" }], drugDiseaseContraindications: [], missingMedications: [] };

  // The first AI call is the drug check; the second is the plan.
  const sequence = (replies) => {
    let i = 0;
    const calls = [];
    const fetchMock = async (_u, opts) => {
      calls.push(JSON.parse(opts.body));
      const r = replies[Math.min(i++, replies.length - 1)];
      return { ok: r.status >= 200 && r.status < 300, status: r.status, headers: { get: () => null }, json: async () => r.body };
    };
    globalThis.fetch = fetchMock;
    return calls;
  };

  it("needs the extracted patient data", async () => {
    mockGroq({}, ok("{}"));
    expect((await run(planShift, {})).statusCode).toBe(400);
  });

  it("marks the drug check as done and carries its flags", async () => {
    sequence([ok(JSON.stringify(DRUG)), ok(JSON.stringify(PLAN))]);
    const res = await run(planShift, { extracted: EXTRACTED });
    expect(res.statusCode).toBe(200);
    expect(res.json.drugCheck.status).toBe("done");
    expect(res.json.drugSafetyFlags).toHaveLength(1);
  });

  it("says so when the drug check FAILS, instead of showing no flags", async () => {
    sequence([fail(400, "bad", "boom"), ok(JSON.stringify(PLAN))]);
    const res = await run(planShift, { extracted: EXTRACTED });
    expect(res.statusCode).toBe(200);
    expect(res.json.drugCheck.status).toBe("failed");
    expect(res.json.drugCheck.message).toMatch(/failed, not because none were found/);
  });

  it("says so when there is no medicine list to check", async () => {
    mockGroq({}, ok(JSON.stringify(PLAN)));
    const res = await run(planShift, { extracted: { ...EXTRACTED, allMedications: "", medsAdministered: "" } });
    expect(res.json.drugCheck.status).toBe("not_run");
  });

  it("does not let the AI overwrite the drug check status", async () => {
    mockGroq({}, ok(JSON.stringify({ ...PLAN, drugCheck: { status: "done", message: "" } })));
    const res = await run(planShift, { extracted: { ...EXTRACTED, allMedications: "", medsAdministered: "" } });
    expect(res.json.drugCheck.status).toBe("not_run");
  });

  it("adds the standard thinking prompt when the AI leaves it out", async () => {
    mockGroq({}, ok(JSON.stringify(PLAN)));
    const res = await run(planShift, { extracted: EXTRACTED });
    expect(res.json.nurseThinkingPrompt).toMatch(/what would you add or change/);
  });

  it("fails clearly when the plan reply is not JSON", async () => {
    sequence([ok(JSON.stringify(DRUG)), ok("sorry, no plan")]);
    const res = await run(planShift, { extracted: EXTRACTED });
    expect(res.statusCode).toBe(500);
  });
});

describe("shift-update", () => {
  const UPDATE = { delta: { trajectory: "STATIC" }, escalate: false, revisedPlan: [] };

  it("needs patient data and the update text", async () => {
    mockGroq({}, ok("{}"));
    expect((await run(shiftUpdate, { newUpdate: { text: "x" } })).statusCode).toBe(400);
    expect((await run(shiftUpdate, { extracted: EXTRACTED })).statusCode).toBe(400);
    expect((await run(shiftUpdate, { extracted: EXTRACTED, newUpdate: { text: "" } })).statusCode).toBe(400);
  });

  it("returns the AI's revision", async () => {
    mockGroq({}, ok(JSON.stringify(UPDATE)));
    const res = await run(shiftUpdate, { extracted: EXTRACTED, newUpdate: { time: "10:00", text: "SpO2 92%" } });
    expect(res.statusCode).toBe(200);
    expect(res.json.delta.trajectory).toBe("STATIC");
  });

  it("gives the AI every earlier update and the new one, in order", async () => {
    const { calls } = mockGroq({}, ok(JSON.stringify(UPDATE)));
    await run(shiftUpdate, {
      extracted: EXTRACTED,
      updateHistory: [{ time: "09:00", text: "FIRST-UPDATE" }],
      newUpdate: { time: "10:00", text: "SECOND-UPDATE" },
    });
    const sent = calls[0].messages[0].content;
    expect(sent.indexOf("FIRST-UPDATE")).toBeGreaterThan(-1);
    expect(sent.indexOf("SECOND-UPDATE")).toBeGreaterThan(sent.indexOf("FIRST-UPDATE"));
  });

  it("fails clearly when the reply is not JSON", async () => {
    mockGroq({}, ok("nothing useful"));
    const res = await run(shiftUpdate, { extracted: EXTRACTED, newUpdate: { time: "10:00", text: "x" } });
    expect(res.statusCode).toBe(500);
  });
});
