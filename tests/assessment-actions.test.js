import { describe, expect, it, vi } from "vitest";

// The buttons are pressed by calling their handlers directly: no browser is needed.
// useState is replaced by a plain stand-in so the card can be called like a function.
vi.mock("react", async (orig) => {
  const real = await orig();
  return { ...real, useState: (v) => [typeof v === "function" ? v() : v, () => {}] };
});

import AssessmentCards from "../src/components/AssessmentCards.tsx";
import {
  answerCurrent, failLoading, goBack, skipAll, startAsking,
} from "../src/utils/assessment.ts";

// Everything below is invented.
const Q = (n) => Array.from({ length: n }, (_, i) => ({ id: `q${i + 1}`, question: `Question number ${i + 1} to ask?`, why: `Reason ${i + 1}`, kind: "vital" }));
const T = new Date(2026, 11, 4, 9, 5);

// Walk an element tree and return every element.
function all(node, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { node.forEach((n) => all(n, out)); return out; }
  out.push(node);
  all(node.props?.children, out);
  return out;
}
const textOf = (node) => (typeof node === "string" || typeof node === "number" ? String(node) : Array.isArray(node) ? node.map(textOf).join("") : node?.props ? textOf(node.props.children) : "");
const button = (tree, label) => all(tree).find((e) => e.type === "button" && textOf(e).trim() === label);

// The asking screen is a card component: call it once to get its buttons.
function card(state, onChange) {
  const top = AssessmentCards({ state, onChange, onRetry() {} });
  return top.type(top.props);
}

describe("pressing the buttons", () => {
  it("Skip records the card as skipped and moves on", () => {
    const onChange = vi.fn();
    button(card(startAsking(Q(3)), onChange), "Skip").props.onClick();
    const next = onChange.mock.calls[0][0];
    expect(next.entries[0]).toMatchObject({ questionId: "q1", status: "skipped", answer: "" });
    expect(next.index).toBe(1);
  });

  it("Skip all skips every remaining card and finishes", () => {
    const onChange = vi.fn();
    button(card(startAsking(Q(3)), onChange), "Skip all").props.onClick();
    const next = onChange.mock.calls[0][0];
    expect(next.status).toBe("done");
    expect(next.entries.map((e) => e.status)).toEqual(["skipped", "skipped", "skipped"]);
  });

  it("Save answer saves what she typed as a fresh answer with the time she saved it, not a skip", () => {
    // An earlier answer (09:05) is showing in the box, so the box holds text.
    const s = goBack(answerCurrent(startAsking(Q(2)), "typed words", T));
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 4, 10, 30));
    try {
      const onChange = vi.fn();
      button(card(s, onChange), "Save answer").props.onClick();
      const next = onChange.mock.calls[0][0];
      expect(next.entries.find((e) => e.questionId === "q1")).toMatchObject({ status: "answered", answer: "typed words", time: "10:30" });
      expect(next.index).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("Back goes to the earlier card", () => {
    const s = answerCurrent(startAsking(Q(3)), "a", T);
    const onChange = vi.fn();
    button(card(s, onChange), "Back").props.onClick();
    expect(onChange.mock.calls[0][0].index).toBe(0);
  });

  it("Try again asks for the questions again", () => {
    const onRetry = vi.fn();
    const tree = AssessmentCards({ state: failLoading("x"), onChange() {}, onRetry });
    button(tree, "Try again").props.onClick();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("Review answers reopens the cards from the first", () => {
    const onChange = vi.fn();
    const tree = AssessmentCards({ state: skipAll(startAsking(Q(2)), T), onChange, onRetry() {} });
    button(tree, "Review answers").props.onClick();
    expect(onChange.mock.calls[0][0]).toMatchObject({ status: "asking", index: 0 });
  });

  it("limits the answer box to 1,000 characters", () => {
    const box = all(card(startAsking(Q(2)), () => {})).find((e) => e.type === "textarea");
    expect(box.props.maxLength).toBe(1000);
  });
});
