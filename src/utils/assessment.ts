/**
 * assessment.ts
 *
 * The state behind the assessment cards: one question at a time, each skippable, plus skip all.
 * Pure logic (no React, no network), so the rules can be tested without a browser.
 *
 * Rules this file keeps:
 *  - An answer is the nurse's own words, saved with the time she gave it ("nurse-reported").
 *  - A skipped question is recorded as skipped. It is never turned into an answer, and never into
 *    "normal". The plan is told it is UNKNOWN.
 *  - Nothing here decides what a value means. There are no thresholds.
 */

export type AssessmentKind = "vital" | "assessment";

export interface AssessmentQuestion {
  id: string;
  question: string;
  why: string;
  kind: AssessmentKind;
}

export interface NurseReportedEntry {
  questionId: string;
  question: string;
  kind: AssessmentKind;
  status: "answered" | "skipped";
  answer: string; // "" when skipped
  time: string; // local clock time the nurse saw, "HH:MM"
  recordedAt: string; // ISO time
}

export interface AssessmentState {
  status: "loading" | "asking" | "done" | "error";
  questions: AssessmentQuestion[];
  entries: NurseReportedEntry[];
  index: number;
  error: string;
}

export const MAX_ANSWER_CHARS = 1000;
/** The nurse's own typed notes beside the plan. Must equal MAX_NOTES_CHARS in api/_nurseReported.js. */
export const MAX_NOTES_CHARS = 2000;

const clock = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

export function startLoading(): AssessmentState {
  return { status: "loading", questions: [], entries: [], index: 0, error: "" };
}

export function failLoading(message: string): AssessmentState {
  return { status: "error", questions: [], entries: [], index: 0, error: message };
}

/** The questions arrived. With none to ask, the step is simply finished. */
export function startAsking(questions: AssessmentQuestion[]): AssessmentState {
  return { status: questions.length ? "asking" : "done", questions, entries: [], index: 0, error: "" };
}

export function currentQuestion(s: AssessmentState): AssessmentQuestion | null {
  return s.status === "asking" ? s.questions[s.index] ?? null : null;
}

export function entryFor(s: AssessmentState, questionId: string): NurseReportedEntry | undefined {
  return s.entries.find((e) => e.questionId === questionId);
}

function advance(s: AssessmentState, entries: NurseReportedEntry[]): AssessmentState {
  const index = s.index + 1;
  return { ...s, entries, index, status: index >= s.questions.length ? "done" : "asking" };
}

function put(entries: NurseReportedEntry[], e: NurseReportedEntry): NurseReportedEntry[] {
  return [...entries.filter((x) => x.questionId !== e.questionId), e];
}

/** Saves the nurse's answer to the current card. An empty answer is not an answer, so nothing happens. */
export function answerCurrent(s: AssessmentState, text: string, now: Date = new Date()): AssessmentState {
  const q = currentQuestion(s);
  const answer = text.trim().slice(0, MAX_ANSWER_CHARS);
  if (!q || !answer) return s;
  const entry: NurseReportedEntry = {
    questionId: q.id, question: q.question, kind: q.kind,
    status: "answered", answer, time: clock(now), recordedAt: now.toISOString(),
  };
  return advance(s, put(s.entries, entry));
}

/** Skips the current card. A card she already answered keeps that answer: skipping never erases or changes it. */
export function skipCurrent(s: AssessmentState, now: Date = new Date()): AssessmentState {
  const q = currentQuestion(s);
  if (!q) return s;
  if (entryFor(s, q.id)?.status === "answered") return advance(s, s.entries);
  const entry: NurseReportedEntry = {
    questionId: q.id, question: q.question, kind: q.kind,
    status: "skipped", answer: "", time: clock(now), recordedAt: now.toISOString(),
  };
  return advance(s, put(s.entries, entry));
}

/** Skips every card from here on. Answers already given are kept. */
export function skipAll(s: AssessmentState, now: Date = new Date()): AssessmentState {
  if (s.status !== "asking") return s;
  let entries = s.entries;
  for (const q of s.questions.slice(s.index)) {
    if (entryFor({ ...s, entries }, q.id)?.status === "answered") continue;
    entries = put(entries, {
      questionId: q.id, question: q.question, kind: q.kind,
      status: "skipped", answer: "", time: clock(now), recordedAt: now.toISOString(),
    });
  }
  return { ...s, entries, index: s.questions.length, status: "done" };
}

export function goBack(s: AssessmentState): AssessmentState {
  if (s.status !== "asking" || s.index <= 0) return s;
  return { ...s, index: s.index - 1 };
}

/** Opens the cards again from the first, with earlier answers shown so they can be changed. */
export function reopen(s: AssessmentState): AssessmentState {
  if (s.status !== "done" || s.questions.length === 0) return s;
  return { ...s, status: "asking", index: 0 };
}

/** The plan may be written once the cards are finished, skipped, or could not be prepared. */
export function canGeneratePlan(s: AssessmentState | null | undefined): boolean {
  return !s || s.status === "done" || s.status === "error";
}

/** What goes to the plan: the answers, and, separately, what was skipped. Skipped is never an answer. */
export function toPlanPayload(s: AssessmentState | null | undefined) {
  if (!s || s.status !== "done") return { answered: [], skipped: [] };
  const answered = s.entries
    .filter((e) => e.status === "answered" && e.answer.trim())
    .map((e) => ({ time: e.time, question: e.question, answer: e.answer }));
  const skipped = s.entries.filter((e) => e.status === "skipped").map((e) => ({ question: e.question }));
  return { answered, skipped };
}

/** After a refresh a request that was running has ended: the cards must not stay "loading" forever. */
export function settleAfterRestore(s: AssessmentState | null | undefined): AssessmentState | undefined {
  if (!s || typeof s !== "object") return undefined;
  const questions = Array.isArray(s.questions) ? s.questions : [];
  const entries = Array.isArray(s.entries) ? s.entries : [];
  const index = Number.isInteger(s.index) && s.index >= 0 ? s.index : 0;
  if (s.status === "loading") {
    return { status: "error", questions: [], entries: [], index: 0, error: "The questions were interrupted. Try again, or continue without them." };
  }
  if (s.status === "asking" && index >= questions.length) return { status: "done", questions, entries, index: questions.length, error: "" };
  if (s.status === "asking" || s.status === "done" || s.status === "error") return { status: s.status, questions, entries, index, error: typeof s.error === "string" ? s.error : "" };
  return undefined;
}
