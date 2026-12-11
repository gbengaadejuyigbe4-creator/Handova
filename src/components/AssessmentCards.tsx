/**
 * AssessmentCards.tsx
 *
 * One question at a time, before the care plan. Every card can be skipped, and "Skip all" skips the rest.
 * What the nurse types is saved with its time as "nurse-reported". A skipped card is saved as skipped:
 * it is never shown, stored or passed on as normal.
 */

import { useState } from "react";
import { Loader2, AlertCircle } from "lucide-react";
import {
  type AssessmentState, MAX_ANSWER_CHARS,
  answerCurrent, currentQuestion, entryFor, goBack, reopen, skipAll, skipCurrent,
} from "../utils/assessment";

interface Props {
  state: AssessmentState;
  onChange: (next: AssessmentState) => void;
  onRetry: () => void;
  /** What the summary calls this set of cards. */
  title?: string;
}

function QuestionCard({ state, onChange }: { state: AssessmentState; onChange: (s: AssessmentState) => void }) {
  const q = currentQuestion(state);
  const earlier = q ? entryFor(state, q.id) : undefined;
  const [text, setText] = useState(earlier?.status === "answered" ? earlier.answer : "");
  if (!q) return null;
  const total = state.questions.length;

  return (
    <div className="card space-y-3" aria-label="Assessment question">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs font-bold text-teal-800">Question {state.index + 1} of {total}</p>
        <p className="text-[11px] text-slate-500">{q.kind === "vital" ? "Vital sign" : q.kind === "review" ? "Overall condition review" : "Nursing assessment"}</p>
      </div>
      <div className="h-1.5 rounded-full bg-slate-200" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={state.index}>
        <div className="h-1.5 rounded-full bg-teal-700" style={{ width: `${(state.index / total) * 100}%` }} />
      </div>

      <div>
        <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">{q.question}</p>
        {q.why && <p className="text-xs text-slate-600 mt-1">{q.why}</p>}
      </div>

      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        maxLength={MAX_ANSWER_CHARS}
        rows={3}
        placeholder="Type what you found. Leave it and tap Skip if you have not checked."
        className="input-field resize-none"
        aria-label="Your answer"
      />

      <div className="flex flex-wrap items-center gap-2">
        {state.index > 0 && (
          <button type="button" onClick={() => onChange(goBack(state))} className="px-3 py-2 rounded-lg text-xs font-semibold border border-slate-300 text-slate-700">
            Back
          </button>
        )}
        <button type="button" onClick={() => onChange(skipCurrent(state))} className="px-3 py-2 rounded-lg text-xs font-semibold border border-slate-300 text-slate-700">
          Skip
        </button>
        <button
          type="button"
          onClick={() => onChange(answerCurrent(state, text))}
          disabled={!text.trim()}
          className="px-4 py-2 rounded-lg text-xs font-bold bg-teal-800 text-white disabled:opacity-40"
        >
          Save answer
        </button>
        <button type="button" onClick={() => onChange(skipAll(state))} className="ml-auto text-xs font-semibold text-slate-600 underline">
          Skip all
        </button>
      </div>
      <p className="text-[11px] text-slate-500">
        AI-suggested questions from this record. Your answers are saved as nurse-reported, with the time. A skipped question is recorded as not assessed, never as normal.
      </p>
    </div>
  );
}

export default function AssessmentCards({ state, onChange, onRetry, title = "Assessment" }: Props) {
  if (state.status === "loading") {
    return (
      <div className="flex items-center gap-2.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5" role="status">
        <Loader2 size={13} className="text-teal-700 animate-spin" />
        <p className="text-[11px] text-slate-700 font-semibold">Preparing questions about this patient…</p>
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div role="alert" className="rounded-xl border border-orange-300 bg-orange-50 px-4 py-3 space-y-2">
        <div className="flex items-start gap-2">
          <AlertCircle size={14} className="text-orange-700 mt-0.5 flex-shrink-0" />
          <div>
            <p className="text-xs font-bold text-orange-800">Assessment questions not ready</p>
            <p className="text-xs text-orange-900 mt-0.5">{state.error || "The questions could not be prepared."} You can still generate the care plan without them.</p>
          </div>
        </div>
        <button type="button" onClick={onRetry} className="text-xs font-bold text-orange-900 underline">Try again</button>
      </div>
    );
  }

  if (state.status === "asking") return <QuestionCard key={`${state.index}:${currentQuestion(state)?.id}`} state={state} onChange={onChange} />;

  // done
  if (state.questions.length === 0) return null;
  // Counts are for the questions on screen. Earlier rounds stay saved, but are not listed again here.
  const shown = state.questions.map((q) => entryFor(state, q.id));
  const answered = shown.filter((e) => e?.status === "answered");
  const skipped = shown.filter((e) => e?.status === "skipped");
  return (
    <div className="card space-y-3" aria-label="Assessment summary">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs font-bold text-teal-800">{title}: {answered.length} answered, {skipped.length} skipped</p>
        <button type="button" onClick={() => onChange(reopen(state))} className="text-xs font-semibold text-slate-700 underline">Review answers</button>
      </div>
      <ul className="space-y-1.5">
        {state.questions.map((q) => {
          const e = entryFor(state, q.id);
          return (
            <li key={q.id} className="text-xs">
              <span className="font-semibold text-slate-800">{q.question}</span>
              <span className="block text-slate-600">
                {e?.status === "answered" ? `${e.time}: ${e.answer} (nurse-reported)` : "Skipped. Not assessed."}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
