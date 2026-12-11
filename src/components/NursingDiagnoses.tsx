/**
 * NursingDiagnoses.tsx
 *
 * Up to five nursing diagnoses in NANDA-style wording, each with its own nursing care plan. An AI draft.
 * Every "as evidenced by" point quotes the record or the nurse's own words (checked on the server).
 * Shown beside the nursing priorities, which stay.
 */

import { Loader2, AlertCircle } from "lucide-react";
import type { DiagnosesState } from "../utils/diagnoses";

interface Props {
  state: DiagnosesState;
  onRetry: () => void;
}

export default function NursingDiagnoses({ state, onRetry }: Props) {
  if (state.status === "loading") {
    return (
      <div className="flex items-center gap-2.5 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5" role="status">
        <Loader2 size={13} className="text-teal-700 animate-spin" />
        <p className="text-[11px] text-slate-700 font-semibold">Drafting nursing diagnoses…</p>
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div role="alert" className="rounded-xl border border-orange-300 bg-orange-50 px-4 py-3 space-y-2">
        <div className="flex items-start gap-2">
          <AlertCircle size={14} className="text-orange-700 mt-0.5 flex-shrink-0" />
          <div>
            <p className="text-xs font-bold text-orange-800">Nursing diagnoses not ready</p>
            <p className="text-xs text-orange-900 mt-0.5">{state.error} The care plan is not affected.</p>
          </div>
        </div>
        <button type="button" onClick={onRetry} className="text-xs font-bold text-orange-900 underline">Try again</button>
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-teal-200 bg-teal-50 px-4 py-3.5 space-y-3" aria-label="Nursing diagnoses">
      <div>
        <p className="text-xs font-bold text-teal-900">Nursing diagnoses (NANDA-style wording, AI draft for you to check)</p>
        <p className="text-[11px] text-teal-800 mt-0.5">
          Each point quotes the record or your own answers. The diagnosis itself is the AI&apos;s reading of them, not a finding in the record. Check that each point really supports its diagnosis.
        </p>
      </div>

      {state.items.length === 0 && (
        <p className="text-xs text-teal-950">
          No nursing diagnosis could be backed by a quote from the record or your answers, so none are shown. Answer the questions above, then regenerate.
        </p>
      )}

      {state.items.map((d, n) => (
        <details key={d.id} open={n === 0} className="rounded-lg border border-teal-200 bg-white px-3 py-2">
          <summary className="cursor-pointer text-xs font-bold text-slate-900">
            {n + 1}. {d.diagnosis}
            {d.relatedTo && <span className="font-normal text-slate-700"> related to {d.relatedTo}</span>}
          </summary>

          <div className="mt-2 space-y-2">
            <div>
              <p className="text-[11px] font-semibold text-slate-800">{d.kind === "risk" ? "Risk factors" : "As evidenced by"}</p>
              {d.evidence.map((e, i) => (
                <p key={i} className="text-[11px] text-slate-700">
                  {e.finding}{" "}
                  <span className="text-teal-800 font-semibold">({e.source === "nurse" ? "you reported" : "from the record"})</span>
                  <span className="block text-slate-500">&ldquo;{e.quote}&rdquo;</span>
                </p>
              ))}
            </div>

            <p className="text-[11px] text-slate-800"><span className="font-semibold">Goal:</span> {d.goal}</p>

            <div>
              <p className="text-[11px] font-semibold text-slate-800">Nursing actions</p>
              {d.interventions.map((i, k) => (
                <p key={k} className="text-[11px] text-slate-700">
                  {i.action}
                  {i.rationale && <span className="block text-slate-500">{i.rationale}</span>}
                </p>
              ))}
            </div>

            {d.evaluation && <p className="text-[11px] text-slate-800"><span className="font-semibold">How you will know:</span> {d.evaluation}</p>}
          </div>
        </details>
      ))}

      {state.dropped > 0 && (
        <p className="text-[11px] text-teal-800">
          {state.dropped} drafted {state.dropped === 1 ? "diagnosis was" : "diagnoses were"} left out because nothing in the record or your answers backed {state.dropped === 1 ? "it" : "them"}.
        </p>
      )}
    </div>
  );
}
