/**
 * SpecialistSection.tsx
 *
 * "Specialist perspectives" for one uploaded patient. Nothing runs until the user clicks.
 * It asks /api/specialist, which builds a numbered snapshot of the record, asks the AI for
 * suggestions, and checks them. The cards are read-only: without sign-in there is no one
 * to record a decision against, so no Accept or Reject buttons are shown here.
 *
 * Every card carries the disclaimer. These are suggestions, never orders.
 */

import { useState } from "react";
import { Loader2, Stethoscope } from "lucide-react";
import { PerspectiveCard } from "./ClinicianDemo";
import type { DemoPerspective, FactRef } from "../demo/clinicianDemoData";
import { apiFetch } from "../auth/apiFetch";
import AssessmentCards from "./AssessmentCards";
import { type AssessmentState, MAX_ROUNDS, startRound } from "../utils/assessment";

/** A question the specialist wants to put to the nurse. Checked on the server. */
export interface SpecialistQuestion {
  id: string;
  kind: "assessment" | "review";
  question: string;
  why: string;
  basis: string[];
}

/** A point about the doctor's documented plan of management. A suggestion for the doctor, never an order. */
export interface SpecialistPlanPoint {
  id: string;
  kind: "gap" | "conflict" | "unclear";
  text: string;
  basis: string[];
  /** The plan or medication entry the point is about. */
  planRef?: string;
  unverifiedNumbers?: string[];
}

const PLAN_POINT_LABEL: Record<SpecialistPlanPoint["kind"], string> = {
  gap: "Possible gap",
  conflict: "Possible conflict",
  unclear: "Unclear entry",
};

export interface SpecialistResponse {
  perspectives: DemoPerspective[];
  requests?: SpecialistQuestion[];
  /** Points about the doctor's documented plan. Judged from the record only. */
  planReview?: SpecialistPlanPoint[];
  notice: string;
  meta: {
    lenses: { key: string; label: string; reason: string }[];
    removed: { invalidCitations: number; orderLikeItems: number; invalidGaps: number; droppedPerspectives: number };
    // What the nurse added to this review. Set by the server.
    nurseInput?: { answered: number; notAssessed: number; updates: number; notes: boolean; dropped: number };
    // The record's vitals beside the nurse's, worked out by code. No limits, no judging.
    vitalCompare?: Array<{ key: string; label: string; record: string; reported: string; time: string; differs: boolean }>;
    // Vitals that differ where some AI text quotes only the record's number.
    unreconciled?: string[];
  };
  snapshot: { facts: FactRef[] };
}

/** What the nurse reported at the bedside. It reaches the doctor's view labelled as nurse-reported. */
export interface NurseInput {
  nurseReported?: { answered: Array<{ time: string; question: string; answer: string }>; skipped: Array<{ question: string }> };
  nurseNotes?: string;
  updates?: Array<{ time: string; text: string }>;
}

export interface SpecialistRequest extends NurseInput {
  extracted: unknown;
  filteredText: string;
  summary?: string;
  unreviewedResults?: string[];
}

/** A fingerprint of what the nurse has reported. When it changes, the review on screen is out of date. */
export function nurseInputSignature(i: NurseInput): string {
  return JSON.stringify([
    i.nurseReported?.answered ?? [],
    i.nurseReported?.skipped ?? [],
    (i.nurseNotes ?? "").trim(),
    (i.updates ?? []).map((u) => [u.time, u.text]),
  ]);
}

export function hasNurseInput(i: NurseInput): boolean {
  return (
    (i.nurseReported?.answered.length ?? 0) > 0 ||
    (i.nurseReported?.skipped.length ?? 0) > 0 ||
    (i.nurseNotes ?? "").trim().length > 0 ||
    (i.updates?.length ?? 0) > 0
  );
}

/** Calls the server and turns every failure into a readable message. */
export async function requestSpecialist(payload: SpecialistRequest): Promise<SpecialistResponse> {
  const response = await apiFetch("/api/specialist", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  let data: any;
  try {
    data = await response.json();
  } catch {
    if (response.status === 408 || response.status === 504) {
      throw new Error("The server took too long to respond. Please try again.");
    }
    throw new Error(`The server had a problem (error ${response.status}). Please try again.`);
  }
  if (!response.ok) throw new Error(data?.error || "Specialist perspectives could not be generated.");
  return data as SpecialistResponse;
}

export function SpecialistResults({ data }: { data: SpecialistResponse }) {
  const removed = data.meta?.removed;
  const removedCount = removed ? removed.orderLikeItems + removed.invalidCitations + removed.invalidGaps : 0;

  return (
    <div className="space-y-3">
      <p className="text-[11px] font-semibold text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 leading-relaxed">
        {data.notice}
      </p>

      {data.meta?.vitalCompare && data.meta.vitalCompare.length > 0 && (
        <div className="rounded-lg border border-slate-200 bg-white px-3 py-2 space-y-1" aria-label="Vitals: record and your reports">
          <p className="text-[11px] font-bold text-slate-800">Vitals: the record beside what you reported</p>
          {data.meta.vitalCompare.map((c) => (
            <p key={c.key} className={`text-[11px] ${c.differs ? "text-amber-900 font-semibold" : "text-slate-700"}`}>
              {c.label}: record {c.record}, you reported {c.reported}{c.time ? ` at ${c.time}` : ""}. {c.differs ? "Different." : "Same."}
            </p>
          ))}
          <p className="text-[11px] text-slate-500">Worked out by the app, not by the AI. It does not judge any reading.</p>
        </div>
      )}

      {data.meta?.unreconciled && data.meta.unreconciled.length > 0 && (
        <p role="alert" className="text-[11px] font-semibold text-amber-900 bg-amber-50 border border-amber-300 rounded-lg px-3 py-2 leading-relaxed">
          Some text below quotes the record&apos;s {data.meta.unreconciled.join(", ")} without your reading. Read the two readings above first.
        </p>
      )}

      {data.meta?.nurseInput && (data.meta.nurseInput.answered + data.meta.nurseInput.notAssessed + data.meta.nurseInput.updates > 0 || data.meta.nurseInput.notes) && (
        <p className="text-[11px] text-teal-900 bg-teal-50 border border-teal-200 rounded-lg px-3 py-2 leading-relaxed" aria-label="What this review used">
          Based on the record and your bedside reports ({data.meta.nurseInput.answered} answered, {data.meta.nurseInput.notAssessed} not assessed and treated as unknown
          {data.meta.nurseInput.updates > 0 ? `, ${data.meta.nurseInput.updates} update${data.meta.nurseInput.updates === 1 ? "" : "s"}` : ""}
          {data.meta.nurseInput.notes ? ", your notes" : ""}). Your reports are nurse-reported, not in the hospital record.
          {data.meta.nurseInput.dropped > 0 ? ` ${data.meta.nurseInput.dropped} could not be used.` : ""}
        </p>
      )}

      {data.planReview !== undefined && (
        <div className="rounded-lg border border-slate-200 bg-white px-3 py-3 space-y-2" aria-label="Review of the documented plan">
          <p className="text-xs font-bold text-slate-900">Review of the doctor&apos;s documented plan (suggestions for the doctor, not orders)</p>
          <p className="text-[11px] text-slate-600">
            Judged from this record only. &ldquo;Not documented&rdquo; does not mean &ldquo;not planned&rdquo;: the plan may exist elsewhere.
          </p>
          {data.planReview.length === 0 ? (
            <p className="text-xs text-slate-700">
              No points about the documented plan passed the safety checks. That says nothing about whether the plan is complete.
            </p>
          ) : (
            data.planReview.map((p) => {
              const label = (id: string) => (data.snapshot?.facts || []).find((f) => f.id === id)?.label || id;
              return (
                <div key={p.id} className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 space-y-1">
                  <p className="text-[11px] font-bold text-slate-700">{PLAN_POINT_LABEL[p.kind]}</p>
                  <p className="text-xs text-slate-900 leading-relaxed">{p.text}</p>
                  <div className="flex flex-wrap gap-1.5">
                    {p.planRef && (
                      <span className="text-[10px] rounded-full border border-teal-300 bg-teal-50 text-teal-900 px-2 py-0.5">Plan entry: {label(p.planRef)}</span>
                    )}
                    {p.basis.filter((id) => id !== p.planRef).map((id) => (
                      <span key={id} className="text-[10px] rounded-full border border-slate-300 bg-white text-slate-700 px-2 py-0.5">{label(id)}</span>
                    ))}
                  </div>
                  {p.unverifiedNumbers && p.unverifiedNumbers.length > 0 && (
                    <p className="text-[11px] font-semibold text-orange-700">Not found in the record: {p.unverifiedNumbers.join(", ")}. Check it.</p>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {data.perspectives.length === 0 ? (
        <p className="text-sm text-slate-700 rounded-lg border border-slate-200 bg-white px-3 py-3">
          No suggestions passed the safety checks for this record. That says nothing about the patient.
        </p>
      ) : (
        data.perspectives.map((p) => (
          <PerspectiveCard key={p.id} p={p} facts={data.snapshot?.facts || []} role="viewer" />
        ))
      )}

      <details className="rounded-lg border border-slate-200 bg-white">
        <summary className="cursor-pointer px-3 py-2 text-xs font-semibold text-slate-700">How these were chosen</summary>
        <div className="px-3 pb-3 space-y-1 text-xs text-slate-700">
          {(data.meta?.lenses || []).map((l) => (
            <p key={l.key}><b>{l.label}:</b> {l.reason}</p>
          ))}
          {removedCount > 0 && (
            <p className="text-slate-500">
              Safety checks removed {removedCount} item{removedCount === 1 ? "" : "s"} (worded as an order, unsupported by the record, or incomplete).
            </p>
          )}
        </div>
      </details>
    </div>
  );
}

interface SectionProps extends NurseInput {
  extracted: any;
  /** The nurse's answers to the specialist's questions. Kept by the planner, so a refresh does not lose them. */
  followUp?: AssessmentState;
  onFollowUp?: (next: AssessmentState) => void;
}

export default function SpecialistSection({ extracted, nurseReported, nurseNotes, updates, followUp, onFollowUp }: SectionProps) {
  const [status, setStatus] = useState<"idle" | "loading" | "done" | "error">("idle");
  const [data, setData] = useState<SpecialistResponse | null>(null);
  const [error, setError] = useState("");
  // What the nurse had reported when the review on screen was made.
  const [usedSignature, setUsedSignature] = useState("");
  const nurse: NurseInput = { nurseReported, nurseNotes, updates };
  const outOfDate = status === "done" && usedSignature !== nurseInputSignature(nurse);

  const record = extracted?.extracted;
  if (!record) return null;

  const run = async () => {
    setStatus("loading");
    setError("");
    try {
      const result = await requestSpecialist({
        extracted: record,
        filteredText: extracted.emrClinicalText || extracted.filteredText || "",
        summary: record.summary || "",
        unreviewedResults: Array.isArray(record.unreviewedResults) ? record.unreviewedResults : [],
        ...nurse,
      });
      setUsedSignature(nurseInputSignature(nurse));
      setData(result);
      // The specialist's questions for the nurse. At most three rounds. Nothing already answered or skipped is asked again.
      const round = (followUp?.round ?? 0) + 1;
      const asked = Array.isArray(result.requests) ? result.requests : [];
      if (onFollowUp && asked.length > 0 && round <= MAX_ROUNDS) {
        const next = startRound(followUp, asked.map((q) => ({ id: q.id, question: q.question, why: q.why, kind: q.kind })), round);
        if (next !== followUp) onFollowUp(next);
      }
      setStatus("done");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Specialist perspectives could not be generated.");
      setStatus("error");
    }
  };

  const roundsUsed = followUp?.round ?? 0;

  return (
    <div className="space-y-2">
      {/* The specialist asks the nurse. Same cards as before the plan: one at a time, each skippable. */}
      {followUp && followUp.questions.length > 0 && onFollowUp && (
        <div className="space-y-2" aria-label="Questions from the specialist review">
          <p className="text-xs font-bold text-slate-800">Questions from the specialist review (round {Math.max(roundsUsed, 1)} of {MAX_ROUNDS})</p>
          <AssessmentCards state={followUp} onChange={onFollowUp} onRetry={() => {}} title="Specialist questions" />
        </div>
      )}
      {status !== "done" && (
        <button
          onClick={run}
          disabled={status === "loading"}
          className="w-full flex items-center justify-center gap-2 rounded-xl border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 px-3 py-2.5 text-xs font-bold text-indigo-800 disabled:opacity-60"
        >
          {status === "loading" ? <Loader2 size={13} className="animate-spin" /> : <Stethoscope size={13} />}
          {status === "loading" ? "Reading the record..." : "Specialist perspectives (AI suggestions)"}
        </button>
      )}
      {status === "idle" && (
        <p className="text-[11px] text-slate-500 px-1">
          Suggestions for a doctor to consider, including information that may be missing from the record. Not orders.
        </p>
      )}
      {status === "error" && (
        <p className="text-[11px] text-red-700 bg-red-50 border border-red-100 rounded-lg px-3 py-2">{error}</p>
      )}
      {status === "done" && data && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-indigo-800 flex items-center gap-1.5"><Stethoscope size={13} /> Specialist perspectives</span>
            <button onClick={() => { setStatus("idle"); setData(null); }} className="text-[11px] text-indigo-700 underline">Close</button>
          </div>
          {outOfDate && (
            <div role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 flex flex-wrap items-center gap-2">
              <p className="text-[11px] text-amber-900 flex-1 min-w-[12rem]">
                You have reported something new since this review was made. It does not include it yet.
              </p>
              <button type="button" onClick={run} className="text-[11px] font-bold text-amber-900 underline">Update specialist review</button>
            </div>
          )}
          {roundsUsed >= MAX_ROUNDS && (data.requests?.length ?? 0) > 0 && (
            <p className="text-[11px] text-slate-600">
              The specialist review has asked its {MAX_ROUNDS} rounds of questions. Assess the patient yourself and add what you find to your notes.
            </p>
          )}
          <SpecialistResults data={data} />
        </div>
      )}
    </div>
  );
}
