import { beforeEach, describe, expect, it, vi } from "vitest";

// The button is pressed by calling its handler. useState is a plain stand-in and the network is faked.
vi.mock("react", async (orig) => {
  const real = await orig();
  return { ...real, useState: (v) => [typeof v === "function" ? v() : v, () => {}] };
});
vi.mock("../src/auth/apiFetch", () => ({ apiFetch: vi.fn() }));

import { apiFetch } from "../src/auth/apiFetch";
import SpecialistSection from "../src/components/SpecialistSection.tsx";
import { answerCurrent, skipCurrent, startAsking, startRound } from "../src/utils/assessment.ts";

// Everything below is invented.
const T = new Date(2026, 11, 4, 9, 5);
const asked = (...questions) => questions.map((q, i) => ({ id: `s${i + 1}`, kind: i === 0 ? "review" : "assessment", question: q, why: "w", basis: ["F1"] }));
const reply = (requests) => ({ ok: true, status: 200, json: async () => ({ perspectives: [], requests, notice: "n", meta: { lenses: [], removed: {} }, snapshot: { facts: [] } }) });

function all(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { node.forEach((n) => all(n, out)); return out; }
  out.push(node);
  all(node.props?.children, out);
  return out;
}
const textOf = (n) => (typeof n === "string" || typeof n === "number" ? String(n) : Array.isArray(n) ? n.map(textOf).join("") : n?.props ? textOf(n.props.children) : "");

async function press(props) {
  const tree = SpecialistSection({
    extracted: { extracted: { name: "TESTER" }, emrClinicalText: "record text" },
    nurseReported: { answered: [], skipped: [] }, nurseNotes: "", updates: [], ...props,
  });
  const button = all(tree).find((e) => e.type === "button" && textOf(e).includes("Specialist perspectives (AI suggestions)"));
  await button.props.onClick();
}

beforeEach(() => { apiFetch.mockReset(); });

describe("pressing the specialist button", () => {
  it("turns the specialist's questions into a round of cards", async () => {
    apiFetch.mockResolvedValue(reply(asked("How is the patient overall compared with the start of the shift?", "Is the abdomen distended?")));
    const onFollowUp = vi.fn();
    await press({ onFollowUp });
    expect(onFollowUp).toHaveBeenCalledTimes(1);
    const state = onFollowUp.mock.calls[0][0];
    expect(state).toMatchObject({ status: "asking", round: 1, index: 0 });
    expect(state.questions.map((q) => [q.id, q.kind])).toEqual([["s1-s1", "review"], ["s1-s2", "assessment"]]);
  });

  it("does nothing when the specialist has no questions", async () => {
    apiFetch.mockResolvedValue(reply([]));
    const onFollowUp = vi.fn();
    await press({ onFollowUp });
    expect(onFollowUp).not.toHaveBeenCalled();
  });

  it("starts round two after round one, keeping the earlier answers", async () => {
    let r1 = startRound(undefined, [{ id: "s1", question: "Overall?", why: "w", kind: "review" }], 1);
    r1 = answerCurrent(r1, "a little better", T);
    apiFetch.mockResolvedValue(reply(asked("Is there any new vomiting?")));
    const onFollowUp = vi.fn();
    await press({ followUp: r1, onFollowUp });
    const state = onFollowUp.mock.calls[0][0];
    expect(state.round).toBe(2);
    expect(state.entries).toHaveLength(1);
    expect(state.questions.map((q) => q.question)).toEqual(["Is there any new vomiting?"]);
  });

  it("does not ask a fourth round", async () => {
    const r3 = { ...startRound(undefined, [{ id: "s1", question: "Old?", why: "w", kind: "assessment" }], 3) };
    apiFetch.mockResolvedValue(reply(asked("A brand new question here?")));
    const onFollowUp = vi.fn();
    await press({ followUp: r3, onFollowUp });
    expect(onFollowUp).not.toHaveBeenCalled();
  });

  it("does not ask again what was already answered or skipped, and uses up no round", async () => {
    let r1 = startAsking([{ id: "q1", question: "Is the abdomen distended?", why: "", kind: "assessment" }, { id: "q2", question: "Overall?", why: "", kind: "review" }]);
    r1 = skipCurrent(answerCurrent(r1, "no", T), T);
    r1 = { ...r1, round: 1 };
    apiFetch.mockResolvedValue(reply(asked("is the abdomen distended?", "OVERALL?")));
    const onFollowUp = vi.fn();
    await press({ followUp: r1, onFollowUp });
    expect(onFollowUp).not.toHaveBeenCalled();
  });

  it("sends the nurse's reports with the request, so the next round uses her answers", async () => {
    apiFetch.mockResolvedValue(reply([]));
    await press({
      nurseReported: { answered: [{ time: "15:54", question: "Pain?", answer: "6/10" }], skipped: [{ question: "Pulse?" }] },
      nurseNotes: "vomited twice", updates: [{ time: "17:00", text: "easing" }], onFollowUp: vi.fn(),
    });
    const sent = JSON.parse(apiFetch.mock.calls[0][1].body);
    expect(sent.nurseReported.answered).toEqual([{ time: "15:54", question: "Pain?", answer: "6/10" }]);
    expect(sent.nurseReported.skipped).toEqual([{ question: "Pulse?" }]);
    expect(sent.nurseNotes).toBe("vomited twice");
    expect(sent.updates).toEqual([{ time: "17:00", text: "easing" }]);
  });

  it("works without a way to keep the answers: the review still runs", async () => {
    apiFetch.mockResolvedValue(reply(asked("Is the abdomen distended?")));
    await expect(press({})).resolves.toBeUndefined();
  });
});
