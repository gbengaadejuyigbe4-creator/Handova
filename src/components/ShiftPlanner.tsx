/**
 * ShiftPlanner.tsx — Handova v11.1
 *
 * Multi-patient shift planning with:
 * - Predictive clinical flags per patient (auto-generated from HMS PDF)
 * - Medication safety layer
 * - Continuity of care memory (returning patient detection)
 * - Time-structured evidence-based care plans
 * - Risk-stratified handover brief across all patients
 *
 * Author: Gbenga Adejuyigbe, RN, BNSc
 */

import { useState, useRef, useCallback, useEffect } from "react";
import { loadPlannerDraft, savePlannerDraft, clearPlannerDraft, PATIENT_DATA_CLEARED_EVENT } from "../utils/storage";
import { createDraftSaver, isPristinePlanner } from "../utils/plannerDraft";
import AssessmentCards from "./AssessmentCards";
import NursingDiagnoses from "./NursingDiagnoses";
import {
  type DiagnosesState, diagnosesDone, diagnosesFailed, startDiagnosesLoading,
} from "../utils/diagnoses";
import { carryOverTicks } from "../utils/planTicks";
import {
  type AssessmentState, canGeneratePlan, failLoading, startAsking, startLoading, toPlanPayload, MAX_NOTES_CHARS,
  mergeReported, toReportedPayload,
} from "../utils/assessment";
import {
  FileUp, Loader2, AlertCircle, Clock, ClipboardList,
  Mic, Square, Copy, Check, AlertTriangle, ChevronDown,
  Stethoscope, Pill, Activity, FlaskConical, Heart,
  MessageSquare, BookOpen, X, Plus, Users, Shield,
  TriangleAlert, Eye, Zap, ChevronUp, History,
} from "lucide-react";
import { SHOW_AI_RATINGS } from "../utils/flagDisplay";
import { extractFromEmrPdf } from "../utils/emrExtract";
import SpecialistSection from "./SpecialistSection";
import { LabResultsPanel } from "./LabResults";
import TranscriptNotes from "./TranscriptNotes";
import { useVoiceInput } from "../hooks/useVoiceInput";
import { Minus, TrendingDown, TrendingUp } from "lucide-react";
import { savePlannerEntry, loadPlannerHistory } from "../utils/storage";
import type { AppSettings } from "../utils/settings";
import { apiFetch } from "../auth/apiFetch";

// ─── TYPES ───────────────────────────────────────────────────────────────────

interface PlanItem {
  // Set by the server: doses the AI wrote that are not in the record, the orders or what the nurse typed.
  doseCheck?: { notInRecord: string[] };
  time: string;
  priority: "URGENT" | "HIGH" | "ROUTINE" | "PRN";
  category: string;
  intervention: string;
  rationale: string;
}

interface ClinicalFlag {
  title: string;
  detail: string;
  severity: "CRITICAL" | "HIGH" | "WATCH";
  action: string;
  unverifiedNumbers?: string[];
}

interface FlagsResult {
  flags: ClinicalFlag[];
  overallRisk: "LOW" | "MODERATE" | "HIGH" | "CRITICAL";
  riskSummary: string;
  aiDraft?: boolean;
  notice?: string;
  recordCoverage?: RecordCoverage;
}

interface DrugSafetyFlag {
  type: "DRUG_DRUG" | "DRUG_DISEASE" | "MISSING";
  flag: string;
  nursingAction: string;
  aiGenerated: boolean;
}

interface NursePriority {
  rank: number;
  priority: string;
  rationale: string;
}

// How much of the record an AI route read. Set by the server. When cut is true the nurse is told.
interface RecordCoverage {
  total: number;
  used: number;
  notRead: number;
  cut: boolean;
}

interface ShiftPlan {
  summary: string;
  prognosisTrend?: "IMPROVING" | "DETERIORATING" | "STATIC" | "UNCERTAIN";
  clinicalTimeline?: string;
  nursePriorities?: NursePriority[];
  plan: PlanItem[];
  drugSafetyFlags?: DrugSafetyFlag[];
  drugCheck?: { status: "done" | "failed" | "not_run"; message: string };
  recordCoverage?: RecordCoverage;
  // Interventions she ticked as done that are no longer in the plan after it was rewritten. Never erased.
  completedEarlier?: Array<{ time: string; intervention: string }>;
  // What the nurse reported in the assessment cards. Set by the server, never by the AI.
  nurseReported?: { answered: Array<{ time: string; question: string; answer: string }>; skipped: Array<{ question: string }>; dropped?: number };
  escalationTriggers: string[];
  endOfShiftNote: string;
  nurseThinkingPrompt?: string;
  dataPrompts?: {
    field: string;
    question: string;
    clinicalReason: string;
    priority: "HIGH" | "MODERATE";
  }[];
}

interface HandoverBriefItem {
  patientName: string;
  firstAction: string;
  clinicalReason: string;
  pending: string;
  unverifiedNumbers?: string[];
}

// The AI's own priority, emoji and complexity ratings are not part of the brief any more.
interface HandoverBrief {
  brief: HandoverBriefItem[];
  wardOverview: string;
  mostImportant: string;
  mostImportantUnverified?: string[];
  notice?: string;
}

interface ShiftUpdate {
  time: string;
  text: string;
}

interface PatientEntry {
  id: number;
  extracted: any;
  fileName: string;
  nurseQueries: string;
  plan: ShiftPlan | null;
  flags: FlagsResult | null;
  checkedItems: Set<number>;
  isExtracting: boolean;
  isGeneratingPlan: boolean;
  isGeneratingFlags: boolean;
  isUpdatingPlan: boolean;
  extractError: string;
  planError: string;
  updateError: string;
  expanded: boolean;
  continuityNote: string | null;
  updateHistory: ShiftUpdate[];
  // The assessment cards, asked before the plan. Undefined until a record is loaded.
  assessment?: AssessmentState;
  // The nurse's answers to the specialist's questions (up to three rounds). Reported, never documented fact.
  followUp?: AssessmentState;
  // Nursing diagnoses (NANDA-style, AI draft), asked for together with the plan. Each is backed by quotes.
  diagnoses?: DiagnosesState;
}

// ─── CONSTANTS ────────────────────────────────────────────────────────────────

const CATEGORY_ICONS: Record<string, React.ReactNode> = {
  MEDICATION: <Pill size={11} />,
  MONITORING: <Activity size={11} />,
  ASSESSMENT: <Stethoscope size={11} />,
  INVESTIGATION: <FlaskConical size={11} />,
  COMFORT: <Heart size={11} />,
  COMMUNICATION: <MessageSquare size={11} />,
  EDUCATION: <BookOpen size={11} />,
};

const PRIORITY_STYLES: Record<string, string> = {
  URGENT: "bg-red-100 text-red-700 border-red-200",
  HIGH: "bg-amber-100 text-amber-700 border-amber-200",
  ROUTINE: "bg-teal-50 text-teal-700 border-teal-200",
  PRN: "bg-slate-100 text-slate-600 border-slate-200",
};

const CATEGORY_STYLES: Record<string, string> = {
  MEDICATION: "bg-indigo-50 text-indigo-700",
  MONITORING: "bg-blue-50 text-blue-700",
  ASSESSMENT: "bg-teal-50 text-teal-700",
  INVESTIGATION: "bg-purple-50 text-purple-700",
  COMFORT: "bg-pink-50 text-pink-700",
  COMMUNICATION: "bg-amber-50 text-amber-700",
  EDUCATION: "bg-green-50 text-green-700",
};

const SEVERITY_STYLES: Record<string, { bg: string; border: string; icon: string; badge: string }> = {
  CRITICAL: {
    bg: "bg-red-50",
    border: "border-red-200",
    icon: "text-red-600",
    badge: "bg-red-600 text-white",
  },
  HIGH: {
    bg: "bg-amber-50",
    border: "border-amber-200",
    icon: "text-amber-600",
    badge: "bg-amber-500 text-white",
  },
  WATCH: {
    bg: "bg-blue-50",
    border: "border-blue-200",
    icon: "text-blue-600",
    badge: "bg-blue-500 text-white",
  },
};

const RISK_COLOURS: Record<string, string> = {
  LOW: "bg-green-100 text-green-800 border-green-200",
  MODERATE: "bg-amber-100 text-amber-800 border-amber-200",
  HIGH: "bg-red-100 text-red-800 border-red-200",
  CRITICAL: "bg-red-600 text-white border-red-700",
};

// ─── UTILS ────────────────────────────────────────────────────────────────────

function getNow(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
}

let patientCounter = 0;
// After a draft is restored, new patients must not reuse a restored patient's number.
function keepPatientCounterAbove(n: number) {
  if (n > patientCounter) patientCounter = n;
}
/** Everything the nurse has reported: the first cards and the specialist's questions. Skipped is never an answer. */
function reportedAll(p: PatientEntry) {
  return mergeReported(toPlanPayload(p.assessment), toReportedPayload(p.followUp));
}

function formatSavedAt(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "saved earlier";
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const day = d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  return d.toDateString() === new Date().toDateString() ? `saved at ${time}` : `saved ${day} at ${time}`;
}

function newPatient(): PatientEntry {
  return {
    id: ++patientCounter,
    extracted: null,
    fileName: "",
    nurseQueries: "",
    plan: null,
    flags: null,
    checkedItems: new Set(),
    isExtracting: false,
    isGeneratingPlan: false,
    isGeneratingFlags: false,
    isUpdatingPlan: false,
    extractError: "",
    planError: "",
    updateError: "",
    expanded: true,
    continuityNote: null,
    updateHistory: [],
  };
}

// ─── SUBCOMPONENTS ────────────────────────────────────────────────────────────

const NEUTRAL_FLAG_STYLE = { bg: "bg-slate-50", border: "border-slate-200", icon: "text-slate-500", badge: "" };

/** Shown when the AI read only part of a long record. Unknown is never the same as normal. */
export function RecordCutNotice({ coverages }: { coverages: Array<RecordCoverage | undefined> }) {
  const cut = coverages.filter((c): c is RecordCoverage => Boolean(c && c.cut));
  if (cut.length === 0) return null;
  const worst = cut.reduce((a, b) => (b.notRead > a.notRead ? b : a));
  return (
    <div role="alert" className="rounded-xl border border-orange-300 bg-orange-50 px-4 py-3">
      <p className="text-xs font-bold text-orange-800">Part of this record was not read</p>
      <p className="text-xs text-orange-900 mt-0.5">
        The AI read {worst.used.toLocaleString()} of {worst.total.toLocaleString()} characters. The last {worst.notRead.toLocaleString()} were left
        out, so anything missing here is unknown, not normal. Check the full record yourself.
      </p>
    </div>
  );
}

export function PredictiveFlagsPanel({ flags }: { flags: FlagsResult }) {
  const [expanded, setExpanded] = useState(true);
  if (!flags.flags?.length) return null;
  const rated = SHOW_AI_RATINGS;

  return (
    <div className={`rounded-xl overflow-hidden border ${rated ? "border-red-200" : "border-slate-200"}`} style={{ background: rated ? '#FFF8F8' : '#FFFFFF' }}>
      <button
        onClick={() => setExpanded(p => !p)}
        className="w-full flex items-center justify-between px-4 py-3 text-left"
        style={{ background: rated ? '#FFF4F3' : '#F8FAFC' }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div className={`w-7 h-7 rounded-lg border flex items-center justify-center flex-shrink-0 ${rated ? "bg-red-100 border-red-200" : "bg-slate-100 border-slate-200"}`}>
            <TriangleAlert size={13} className={rated ? "text-red-600" : "text-slate-500"} />
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
            <span className={`text-xs font-bold whitespace-nowrap ${rated ? "text-red-800" : "text-slate-800"}`}>Predictive Clinical Flags</span>
            <span className="text-[9px] font-bold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-200 whitespace-nowrap">AI draft</span>
            <span className={`text-[11px] whitespace-nowrap ${rated ? "text-red-600" : "text-slate-600"}`}>— {flags.flags.length} point{flags.flags.length !== 1 ? "s" : ""} to review</span>
          </div>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {rated && (
            <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border whitespace-nowrap ${RISK_COLOURS[flags.overallRisk]}`}>
              {flags.overallRisk} RISK
            </span>
          )}
          {expanded ? <ChevronUp size={13} className={rated ? "text-red-400" : "text-slate-400"} /> : <ChevronDown size={13} className={rated ? "text-red-400" : "text-slate-400"} />}
        </div>
      </button>

      {expanded && (
        <div className="px-4 pb-4 space-y-3 pt-1">
          <p className="text-[10px] font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5 leading-relaxed">
            <span className="sm:hidden">AI draft. Verify against the chart before acting. Not a validated rule.</span>
            <span className="hidden sm:inline">{flags.notice || "AI-generated draft. Verify against the patient's chart before acting. Not a validated clinical rule."}</span>
          </p>
          <p className={`text-[11px] italic leading-relaxed ${rated ? "text-red-700" : "text-slate-700"}`}>{flags.riskSummary}</p>
          {flags.flags.map((flag, i) => {
            const style = rated ? (SEVERITY_STYLES[flag.severity] || SEVERITY_STYLES.WATCH) : NEUTRAL_FLAG_STYLE;
            return (
              <div key={i} className={`rounded-xl border ${style.border} ${style.bg} p-3.5 space-y-2`}>
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Shield size={12} className={style.icon} />
                    <span className="text-xs font-bold text-slate-800">{flag.title}</span>
                  </div>
                  {rated && (
                    <span className={`text-[9px] font-bold px-2 py-0.5 rounded-full ${style.badge}`}>
                      {flag.severity}
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-slate-700 leading-relaxed">{flag.detail}</p>
                <div className="flex items-start gap-1.5 pt-1 border-t border-slate-200">
                  <Zap size={10} className={`${style.icon} flex-shrink-0 mt-0.5`} />
                  <p className="text-[11px] font-semibold text-slate-700 leading-relaxed">{flag.action}</p>
                </div>
                {flag.unverifiedNumbers && flag.unverifiedNumbers.length > 0 && (
                  <p className="text-[10px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1 leading-relaxed">
                    Figures not found in the record: {flag.unverifiedNumbers.join(", ")}. Verify before relying on this flag.
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function UnverifiedFigures({ figures }: { figures?: string[] }) {
  if (!figures?.length) return null;
  return (
    <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2 py-1 mt-1">
      Figures not found in the plan summaries: {figures.join(", ")}. Verify before relying on this.
    </p>
  );
}

export function HandoverBriefPanel({
  brief,
  onCopy,
  copied,
}: {
  brief: HandoverBrief;
  onCopy: () => void;
  copied: boolean;
}) {
  return (
    <div className="rounded-2xl border border-slate-200 overflow-hidden fade-up bg-white">

      {/* Header */}
      <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between bg-slate-50">
        <div className="flex items-center gap-3">
          <div className="icon-container-indigo">
            <ClipboardList size={16} className="text-indigo-600" />
          </div>
          <div>
            <p className="text-sm font-bold text-slate-900">Handover Brief</p>
            <p className="text-[11px] text-slate-600 mt-0.5">AI draft · {brief.brief.length} patient{brief.brief.length !== 1 ? "s" : ""}, in the order you entered them</p>
          </div>
        </div>
        <button onClick={onCopy}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-white border border-slate-300 text-slate-700 hover:bg-slate-50 transition-colors">
          {copied ? <Check size={11} /> : <Copy size={11} />}
          {copied ? "Copied" : "Copy brief"}
        </button>
      </div>

      {brief.notice && (
        <p className="px-5 py-2 text-[11px] text-amber-900 bg-amber-50 border-b border-amber-100">{brief.notice}</p>
      )}

      {/* Point to hear first */}
      <div className="px-5 py-3 border-b border-slate-200">
        <div className="flex items-start gap-2">
          <Zap size={13} className="text-slate-500 flex-shrink-0 mt-0.5" />
          <div>
            <p className="text-xs font-bold text-slate-800 leading-relaxed">{brief.mostImportant}</p>
            <UnverifiedFigures figures={brief.mostImportantUnverified} />
          </div>
        </div>
      </div>

      {/* Patient list */}
      <div className="divide-y divide-slate-100">
        {brief.brief.map((item, i) => (
          <div key={i} className="px-5 py-4">
            <p className="text-xs font-bold text-slate-900 mb-1.5">{item.patientName}</p>
            <p className="text-xs text-slate-800 leading-relaxed mb-1">
              <span className="font-semibold">To raise: </span>{item.firstAction}
            </p>
            <p className="text-[11px] text-slate-600 leading-relaxed mb-1">
              <span className="font-semibold">Why: </span>{item.clinicalReason}
            </p>
            {item.pending && (
              <p className="text-[11px] text-slate-700 leading-relaxed">
                <span className="font-semibold">Pending: </span>{item.pending}
              </p>
            )}
            <UnverifiedFigures figures={item.unverifiedNumbers} />
          </div>
        ))}
      </div>

      {/* Ward overview */}
      <div className="px-5 py-3 border-t border-slate-200">
        <p className="text-[11px] text-slate-700 leading-relaxed italic">{brief.wardOverview}</p>
      </div>
    </div>
  );
}

// ─── MAIN COMPONENT ───────────────────────────────────────────────────────────

interface ShiftPlannerProps {
  settings: AppSettings;
}

export default function ShiftPlanner({ settings }: ShiftPlannerProps) {
  // A saved planner from earlier on this device (a tab switch or a refresh). Read once.
  const [restored] = useState(() => {
    const d = loadPlannerDraft();
    if (d) keepPatientCounterAbove(d.maxPatientId);
    return d;
  });
  const [restoredAt, setRestoredAt] = useState<string | null>(restored ? restored.savedAt : null);
  const [confirmFresh, setConfirmFresh] = useState(false);

  const [shiftStart, setShiftStart] = useState(restored?.shiftStart || settings.shiftStartTime || "");
  const [shiftEnd, setShiftEnd] = useState(restored?.shiftEnd || settings.shiftEndTime || "");
  const [nurseCount, setNurseCount] = useState(restored?.nurseCount || "");
  const [totalPatients, setTotalPatients] = useState(restored?.totalPatients || "");
  const [currentTime, setCurrentTime] = useState(getNow());

  const [patients, setPatients] = useState<PatientEntry[]>(() =>
    restored ? restored.patients.map((p) => ({ ...newPatient(), ...p })) : [newPatient()],
  );

  const [handoverBrief, setHandoverBrief] = useState<HandoverBrief | null>(restored?.handoverBrief ?? null);
  const [isGeneratingBrief, setIsGeneratingBrief] = useState(false);
  const [briefError, setBriefError] = useState("");
  const [briefCopied, setBriefCopied] = useState(false);

  const fileRefs = useRef<Map<number, HTMLInputElement>>(new Map());

  useEffect(() => {
    const interval = setInterval(() => setCurrentTime(getNow()), 60000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    if (settings.shiftStartTime && !shiftStart) setShiftStart(settings.shiftStartTime);
    if (settings.shiftEndTime && !shiftEnd) setShiftEnd(settings.shiftEndTime);
  }, [settings]);

  // Keep the planner on this device. The saver writes after a short pause while typing, and at once
  // when the planner closes or the page is hidden, so the last change is never lost.
  const saverRef = useRef<ReturnType<typeof createDraftSaver> | null>(null);
  if (!saverRef.current) {
    saverRef.current = createDraftSaver({ save: savePlannerDraft, clear: clearPlannerDraft });
  }
  useEffect(() => {
    saverRef.current!.schedule({ shiftStart, shiftEnd, nurseCount, totalPatients, patients, handoverBrief });
  }, [shiftStart, shiftEnd, nurseCount, totalPatients, patients, handoverBrief]);
  useEffect(() => {
    const saver = saverRef.current!;
    const onHide = () => { if (document.visibilityState === "hidden") saver.flush(); };
    const onWiped = () => saver.suppress();
    document.addEventListener("visibilitychange", onHide);
    window.addEventListener("pagehide", saver.flush);
    window.addEventListener(PATIENT_DATA_CLEARED_EVENT, onWiped);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      window.removeEventListener("pagehide", saver.flush);
      window.removeEventListener(PATIENT_DATA_CLEARED_EVENT, onWiped);
      saver.flush(); // the planner is closing (tab switch): save the newest state now
    };
  }, []);

  const startFresh = () => {
    setPatients([newPatient()]);
    setShiftStart(settings.shiftStartTime || "");
    setShiftEnd(settings.shiftEndTime || "");
    setNurseCount("");
    setTotalPatients("");
    setHandoverBrief(null);
    setRestoredAt(null);
    setConfirmFresh(false);
    clearPlannerDraft();
  };

  const updatePatient = useCallback((id: number, updates: Partial<PatientEntry>) => {
    setPatients(prev => prev.map(p => p.id === id ? { ...p, ...updates } : p));
  }, []);

  // Check continuity of care — has this patient appeared in records before?
  const checkContinuity = useCallback((id: number, patientName: string, _diagnosis: string) => {
    if (!patientName) return;
    const history = loadPlannerHistory();
    const previous = history.find(h =>
      h.patientName?.toLowerCase().includes(patientName.toLowerCase().split(" ")[0]) ||
      patientName.toLowerCase().includes((h.patientName || "").toLowerCase().split(" ")[0])
    );
    if (previous) {
      const savedAt = new Date(previous.savedAt).toLocaleDateString("en-NG", {
        day: "2-digit", month: "short", year: "numeric",
      });
      updatePatient(id, {
        continuityNote: `You have a previous care plan for this patient from ${savedAt}. Last recorded diagnosis: ${previous.diagnosis || "—"}. Review your Records for full history.`,
      });
    }
  }, [updatePatient]);

  const processFile = useCallback(async (patientId: number, file: File) => {
    updatePatient(patientId, {
      extractError: "", fileName: file.name,
      isExtracting: true, extracted: null,
      plan: null, flags: null, assessment: undefined, followUp: undefined, diagnoses: undefined,
      checkedItems: new Set(), continuityNote: null,
    });

    try {
      const result = await extractFromEmrPdf(file);
      updatePatient(patientId, { extracted: result, isExtracting: false });

      // Check continuity
      checkContinuity(patientId, result.extracted?.name || "", result.extracted?.currentDiagnosis || "");

      // Generate flags automatically
      generateFlags(patientId, result);

    } catch (e) {
      updatePatient(patientId, {
        extractError: e instanceof Error ? e.message : "Extraction failed.",
        isExtracting: false,
      });
    }
  }, [updatePatient, checkContinuity]);

  // Asks the AI for patient-specific assessment questions. They are asked one card at a time, before the plan.
  const loadAssessment = useCallback(async (patientId: number, extracted: any) => {
    updatePatient(patientId, { assessment: startLoading() });
    // Only apply the result if this patient is still waiting for it (not removed or replaced meanwhile).
    const settle = (next: AssessmentState) =>
      setPatients(prev => prev.map(p => (p.id === patientId && p.assessment?.status === "loading" ? { ...p, assessment: next } : p)));
    try {
      const response = await apiFetch("/api/assessment-questions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          extracted: extracted.extracted,
          filteredText: extracted.emrClinicalText || extracted.filteredText || "",
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Assessment questions failed.");
      settle(startAsking(Array.isArray(data.questions) ? data.questions : []));
    } catch (err) {
      settle(failLoading(err instanceof Error ? err.message : "Assessment questions failed."));
    }
  }, [updatePatient]);

  const generateFlags = useCallback(async (patientId: number, extracted: any) => {
    // Every way of loading a record (PDF, file, typed text) ends here, so the cards start here too.
    loadAssessment(patientId, extracted);
    updatePatient(patientId, { isGeneratingFlags: true });
    try {
      const response = await apiFetch("/api/predict-flags", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          extracted: extracted.extracted,
          filteredText: extracted.emrClinicalText || "",
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Flag generation failed.");
      updatePatient(patientId, { flags: data as FlagsResult });
    } catch (err) {
      console.error("[ShiftPlanner] Flags error:", err);
      // Silent fail — flags are additive, not blocking
    } finally {
      updatePatient(patientId, { isGeneratingFlags: false });
    }
  }, [updatePatient, loadAssessment]);

  // Nursing diagnoses are drafted at the same time as the plan. A failure here never touches the plan.
  const loadDiagnoses = useCallback(async (patientId: number, patient: PatientEntry) => {
    if (!patient.extracted) return;
    updatePatient(patientId, { diagnoses: startDiagnosesLoading() });
    const settle = (next: DiagnosesState) =>
      setPatients(prev => prev.map(p => (p.id === patientId && p.diagnoses?.status === "loading" ? { ...p, diagnoses: next } : p)));
    try {
      const response = await apiFetch("/api/nursing-diagnoses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          extracted: {
            ...patient.extracted.extracted,
            allMedications: patient.extracted.extracted?.allMedications || patient.extracted.extracted?.medsAdministered || "",
          },
          filteredText: patient.extracted.emrClinicalText || patient.extracted.filteredText || "",
          nurseQueries: patient.nurseQueries,
          nurseReported: reportedAll(patient),
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Nursing diagnoses failed.");
      settle(diagnosesDone(Array.isArray(data.diagnoses) ? data.diagnoses : [], Number(data.dropped?.diagnoses) || 0));
    } catch (err) {
      settle(diagnosesFailed(err instanceof Error ? err.message : "Nursing diagnoses failed."));
    }
  }, [updatePatient]);

  const generatePlan = useCallback(async (patientId: number) => {
    const patient = patients.find(p => p.id === patientId);
    if (!patient?.extracted) return;

    // The old plan and its ticks stay in `patient` (this call's copy) until the new plan is ready, so a failure loses nothing.
    updatePatient(patientId, { isGeneratingPlan: true, planError: "", plan: null });

    try {
      const response = await apiFetch("/api/plan-shift", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          extracted: {
            ...patient.extracted.extracted,
            allMedications: patient.extracted.extracted?.allMedications || patient.extracted.extracted?.medsAdministered || "",
            prognosisTrend: patient.extracted.extracted?.prognosisTrend || "",
            clinicalTimeline: patient.extracted.extracted?.clinicalTimeline || "",
            surgeryName: patient.extracted.extracted?.surgeryName || "",
          },
          filteredText: patient.extracted.emrClinicalText || patient.extracted.filteredText || "",
          shiftStart, shiftEnd, currentTime,
          nurseQueries: patient.nurseQueries,
          // The cards: what she answered, and (separately) what she skipped. Skipped is never an answer.
          nurseReported: reportedAll(patient),
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Plan generation failed.");

      // Keep what she already ticked: matched items stay ticked, the rest move to "Done earlier".
      const carried = carryOverTicks(patient.plan, patient.checkedItems, (data as ShiftPlan).plan || []);
      const plan: ShiftPlan = { ...(data as ShiftPlan), completedEarlier: carried.completedEarlier };
      updatePatient(patientId, { plan, checkedItems: carried.checked });

      // The nursing diagnoses are drafted once the plan is in, so fewer AI calls run at the same moment.
      loadDiagnoses(patientId, patient);

      // Auto-save to planner history
      savePlannerEntry({
        patientName: patient.extracted.extracted?.name || "Unknown",
        diagnosis: patient.extracted.extracted?.currentDiagnosis || "",
        shiftStart: shiftStart || "",
        shiftEnd: shiftEnd || "",
        ward: patient.extracted.extracted?.ward || "",
        plan,
      });

    } catch (err) {
      // The new plan failed: put the old plan and its ticks back.
      updatePatient(patientId, {
        plan: patient.plan,
        checkedItems: patient.checkedItems,
        // The screen already says "Plan generation failed", so the repeat is removed from the message.
        planError: (err instanceof Error ? err.message : "Plan generation failed.").replace(/^Plan generation failed:\s*/i, ""),
      });
    } finally {
      updatePatient(patientId, { isGeneratingPlan: false });
    }
  }, [patients, shiftStart, shiftEnd, currentTime, updatePatient, loadDiagnoses]);

  const updatePatientPlan = useCallback(async (patientId: number, newUpdateText: string) => {
    const patient = patients.find(p => p.id === patientId);
    if (!patient?.extracted || !patient?.plan) return;

    const newUpdate: ShiftUpdate = {
      time: currentTime || new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }),
      text: newUpdateText,
    };

    updatePatient(patientId, { isUpdatingPlan: true, updateError: "" });

    try {
      const response = await apiFetch("/api/shift-update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          extracted: {
            ...patient.extracted.extracted,
            allMedications: patient.extracted.extracted?.allMedications || patient.extracted.extracted?.medsAdministered || "",
            prognosisTrend: patient.extracted.extracted?.prognosisTrend || "",
            clinicalTimeline: patient.extracted.extracted?.clinicalTimeline || "",
            surgeryName: patient.extracted.extracted?.surgeryName || "",
          },
          filteredText: patient.extracted.emrClinicalText || patient.extracted.filteredText || "",
          originalPlan: patient.plan,
          updateHistory: patient.updateHistory || [],
          newUpdate,
          shiftStart, shiftEnd, currentTime,
        }),
      });

      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Plan update failed.");

      // Build revised plan from update response
      const revisedPlan: ShiftPlan = {
        summary: data.updatedSummary || patient.plan.summary,
        prognosisTrend: data.updatedPrognosisTrend || patient.plan.prognosisTrend,
        clinicalTimeline: patient.plan.clinicalTimeline,
        nursePriorities: data.nursePriorities || patient.plan.nursePriorities,
        plan: data.revisedPlan || patient.plan.plan,
        drugSafetyFlags: patient.plan.drugSafetyFlags,
        drugCheck: patient.plan.drugCheck,
        nurseReported: patient.plan.nurseReported,
        recordCoverage: data.recordCoverage || patient.plan.recordCoverage,
        escalationTriggers: data.updatedEscalationTriggers || patient.plan.escalationTriggers,
        endOfShiftNote: data.endOfShiftNote || patient.plan.endOfShiftNote,
        nurseThinkingPrompt: data.nurseThinkingPrompt || patient.plan.nurseThinkingPrompt,
      };

      const carried = carryOverTicks(patient.plan, patient.checkedItems, revisedPlan.plan || []);
      updatePatient(patientId, {
        plan: { ...revisedPlan, completedEarlier: carried.completedEarlier },
        updateHistory: [...(patient.updateHistory || []), newUpdate],
        checkedItems: carried.checked,
      });

      // If escalation needed, flag it prominently
      if (data.escalate) {
        updatePatient(patientId, {
          updateError: `ESCALATE NOW: ${data.escalationReason}`,
        });
      }

    } catch (err) {
      updatePatient(patientId, {
        updateError: err instanceof Error ? err.message : "Plan update failed.",
      });
    } finally {
      updatePatient(patientId, { isUpdatingPlan: false });
    }
  }, [patients, shiftStart, shiftEnd, currentTime, updatePatient]);

  const generateHandoverBrief = useCallback(async () => {
    const patientsWithPlans = patients.filter(p => p.plan !== null);
    if (patientsWithPlans.length === 0) return;

    setIsGeneratingBrief(true);
    setBriefError("");
    setHandoverBrief(null);

    try {
      const patientData = patientsWithPlans.map(p => ({
        name: p.extracted?.extracted?.name || "Unknown",
        diagnosis: p.extracted?.extracted?.currentDiagnosis || "",
        planSummary: p.plan?.summary || "",
        flags: p.flags?.flags || [],
        endOfShiftNote: p.plan?.endOfShiftNote || "",
        checkedCount: p.checkedItems.size,
        totalCount: p.plan?.plan?.length || 0,
      }));

      const response = await apiFetch("/api/handover-brief", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          patients: patientData,
          shiftStart, shiftEnd, nurseCount, totalPatients,
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Brief generation failed.");
      setHandoverBrief(data as HandoverBrief);
    } catch (err) {
      setBriefError(err instanceof Error ? err.message : "Brief generation failed.");
    } finally {
      setIsGeneratingBrief(false);
    }
  }, [patients, shiftStart, shiftEnd, nurseCount, totalPatients]);

  const copyBrief = useCallback(() => {
    if (!handoverBrief) return;
    const text = [
      "HANDOVER BRIEF",
      `Shift: ${shiftStart || "—"} – ${shiftEnd || "—"} · AI draft, check against the charts`,
      "",
      `${handoverBrief.mostImportant}`,
      "",
      ...handoverBrief.brief.map(b => [
        b.patientName,
        `  To raise: ${b.firstAction}`,
        `  Why: ${b.clinicalReason}`,
        b.pending ? `  Pending: ${b.pending}` : "",
      ].filter(Boolean).join("\n")),
      "",
      handoverBrief.wardOverview,
    ].join("\n");
    navigator.clipboard.writeText(text).then(() => {
      setBriefCopied(true);
      setTimeout(() => setBriefCopied(false), 2500);
    });
  }, [handoverBrief, shiftStart, shiftEnd]);

  const patientsWithPlans = patients.filter(p => p.plan !== null);
  const canGenerateBrief = patientsWithPlans.length >= 1;

  return (
    <div className="max-w-4xl mx-auto px-4 py-8 space-y-6">

      {/* Header */}
      <div className="fade-up">
        <p className="text-sm font-bold text-teal-700 dark:text-teal-300 mb-1">Start of shift</p>
        <h1 className="font-display text-3xl font-semibold text-slate-900 dark:text-slate-100 mb-1">Shift planner</h1>
        <p className="text-sm text-slate-600">
          Upload each patient's HMS PDF to get risk flags, a nursing care plan and a handover brief for the ward. All are AI drafts for you to check.
        </p>
      </div>

      {/* Restored from this device after a tab switch or a refresh */}
      {restoredAt && !isPristinePlanner({ shiftStart, shiftEnd, nurseCount, totalPatients, patients, handoverBrief }) && (
        <div role="status" className="rounded-xl border border-teal-300 bg-teal-50 px-4 py-3 flex flex-wrap items-center gap-3">
          <p className="text-xs text-teal-900 flex-1 min-w-[12rem]">
            Your planner was restored from this device ({formatSavedAt(restoredAt)}). Check that these are still your current patients.
          </p>
          {confirmFresh ? (
            <span className="flex items-center gap-2">
              <button type="button" onClick={startFresh} className="text-xs font-bold text-red-700 underline">Yes, clear everything</button>
              <button type="button" onClick={() => setConfirmFresh(false)} className="text-xs font-bold text-slate-700 underline">Keep it</button>
            </span>
          ) : (
            <button type="button" onClick={() => setConfirmFresh(true)} className="text-xs font-bold text-teal-800 underline">Start fresh</button>
          )}
        </div>
      )}

      {/* First-time explainer: shown until a care plan exists */}
      {patientsWithPlans.length === 0 && (
        <section aria-label="How the shift planner works" className="card">
          <h2 className="font-display text-[18px] mb-3">How it works</h2>
          <ol className="space-y-3 text-[15px] text-slate-700 dark:text-slate-300">
            <li className="flex gap-3"><span className="font-bold tabular-nums text-teal-700 dark:text-teal-300">1</span><span><b>Set the shift.</b> Add your shift times, the nurses on duty and the ward patient count for a better plan.</span></li>
            <li className="flex gap-3"><span className="font-bold tabular-nums text-teal-700 dark:text-teal-300">2</span><span><b>Add each patient.</b> Upload the record saved as a PDF from your hospital system, or type the details.</span></li>
            <li className="flex gap-3"><span className="font-bold tabular-nums text-teal-700 dark:text-teal-300">3</span><span><b>Generate the care plan.</b> Once a patient has a plan, you can generate a handover brief for the ward.</span></li>
          </ol>
        </section>
      )}

      {/* Shift context */}
      <div className="card space-y-4">
        <div className="flex items-center gap-2">
          <Clock size={14} className="text-teal-600" />
          <span className="text-xs font-bold text-slate-700 ">Shift Context</span>
          <span className="ml-auto text-[11px] text-slate-400 font-mono">Now: {currentTime}</span>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div>
            <label className="block text-[10px] font-bold text-slate-500 mb-1.5 ">Shift Start</label>
            <input type="time" value={shiftStart} onChange={e => setShiftStart(e.target.value)} className="input-field cursor-pointer" />
          </div>
          <div>
            <label className="block text-[10px] font-bold text-slate-500 mb-1.5 ">Shift End</label>
            <input type="time" value={shiftEnd} onChange={e => setShiftEnd(e.target.value)} className="input-field cursor-pointer" />
          </div>
          <div>
            <label className="block text-[10px] font-bold text-slate-500 mb-1.5 ">
              <Users size={9} className="inline mr-1" />Nurses on duty
            </label>
            <input type="number" min="1" max="20" value={nurseCount} onChange={e => setNurseCount(e.target.value)}
              placeholder="e.g. 2" className="input-field" />
          </div>
          <div>
            <label className="block text-[10px] font-bold text-slate-500 mb-1.5 ">Total ward patients</label>
            <input type="number" min="1" max="50" value={totalPatients} onChange={e => setTotalPatients(e.target.value)}
              placeholder="e.g. 8" className="input-field" />
          </div>
        </div>
        {(!nurseCount || !totalPatients) && (
          <p className="text-[11px] text-amber-600 flex items-center gap-1">
            <AlertTriangle size={10} />
            Add nurse count and total patients for a more intelligent care plan and handover brief.
          </p>
        )}
      </div>

      {/* Patient cards */}
      {patients.map((patient, pIndex) => (
        <PatientCard
          key={patient.id}
          patient={patient}
          pIndex={pIndex}
          shiftStart={shiftStart}
          shiftEnd={shiftEnd}
          currentTime={currentTime}
          fileRefs={fileRefs}
          onUpdate={updatePatient}
          onProcessFile={processFile}
          onGeneratePlan={generatePlan}
          onUpdatePlan={updatePatientPlan}
          onGenerateFlags={generateFlags}
          onCheckContinuity={checkContinuity}
          onLoadAssessment={loadAssessment}
          onLoadDiagnoses={loadDiagnoses}
        />
      ))}

      {/* Add patient */}
      <button
        onClick={() => setPatients(prev => [...prev, newPatient()])}
        className="w-full flex items-center justify-center gap-2 py-3.5 rounded-xl border-2 border-dashed border-indigo-200 text-indigo-600 hover:border-indigo-400 hover:bg-indigo-50/50 transition-all text-sm font-semibold"
      >
        <Plus size={15} /> Add Another Patient
      </button>

      {/* Handover Brief section */}
      {canGenerateBrief && (
        <div className="space-y-4">
          <div className="border-t border-slate-200 pt-6">
            <div className="flex items-center justify-between mb-4">
              <div>
                <p className="text-sm font-bold text-slate-800">Handover Brief</p>
                <p className="text-xs text-slate-500 mt-0.5">
                  Risk-stratified summary across {patientsWithPlans.length} patient{patientsWithPlans.length !== 1 ? "s" : ""} with care plans
                </p>
              </div>
              <button
                onClick={generateHandoverBrief}
                disabled={isGeneratingBrief}
                className={`flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-bold transition-all ${
                  isGeneratingBrief
                    ? "bg-indigo-100 text-indigo-400 cursor-not-allowed"
                    : "bg-indigo-600 hover:bg-indigo-700 text-white shadow-md shadow-indigo-200"
                }`}
              >
                {isGeneratingBrief ? (
                  <><Loader2 size={14} className="animate-spin" /> Generating…</>
                ) : (
                  <><ClipboardList size={14} /> Generate Handover Brief</>
                )}
              </button>
            </div>

            {briefError && (
              <div className="error-card mb-4">
                <div className="error-card-icon"><AlertCircle size={14} className="text-red-600" /></div>
                <div>
                  <p className="error-card-title">Brief generation failed</p>
                  <p className="error-card-desc">{briefError}</p>
                  <button onClick={generateHandoverBrief} className="error-card-action">Try again</button>
                </div>
              </div>
            )}

            {handoverBrief && (
              <HandoverBriefPanel
                brief={handoverBrief}
                onCopy={copyBrief}
                copied={briefCopied}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── PATIENT CARD ─────────────────────────────────────────────────────────────

interface PatientCardProps {
  patient: PatientEntry;
  pIndex: number;
  shiftStart: string;
  shiftEnd: string;
  currentTime: string;
  fileRefs: React.MutableRefObject<Map<number, HTMLInputElement>>;
  onUpdate: (id: number, updates: Partial<PatientEntry>) => void;
  onProcessFile: (id: number, file: File) => void;
  onGeneratePlan: (id: number) => void;
  onUpdatePlan: (id: number, updateText: string) => void;
  onGenerateFlags: (id: number, extracted: any) => void;
  onCheckContinuity: (id: number, patientName: string, diagnosis: string) => void;
  onLoadAssessment: (id: number, extracted: any) => void;
  onLoadDiagnoses: (id: number, patient: PatientEntry) => void;
}

function PatientCard({
  patient, pIndex, shiftStart, currentTime,
  fileRefs, onUpdate, onProcessFile, onGeneratePlan, onUpdatePlan,
  onGenerateFlags, onCheckContinuity, onLoadAssessment, onLoadDiagnoses,
}: PatientCardProps) {
  const [isDragging, setIsDragging] = useState(false);
  const [noteCopied, setNoteCopied] = useState(false);
  const [inputMode, setInputMode] = useState<"pdf" | "file" | "type">("pdf");
  const [typedText, setTypedText] = useState("");
  const [isProcessingText, setIsProcessingText] = useState(false);
  const [midShiftUpdate, setMidShiftUpdate] = useState("");
  const [showUpdateInput, setShowUpdateInput] = useState(false);
  const textFileRef = useRef<HTMLInputElement>(null);
  // The recorder returns the existing text plus the new words, so the new text replaces the old (adding it again duplicated it).
  const updateVoice = useVoiceInput({ onTranscript: (text) => setMidShiftUpdate(text) });

  const voice = useVoiceInput({
    onTranscript: (text) => onUpdate(patient.id, { nurseQueries: text }),
  });

  const patientName = patient.extracted?.extracted?.name;
  const diagnosis = patient.extracted?.extracted?.currentDiagnosis;

  const toggleItem = (index: number) => {
    const next = new Set(patient.checkedItems);
    if (next.has(index)) next.delete(index); else next.add(index);
    onUpdate(patient.id, { checkedItems: next });
  };

  const copyNote = () => {
    if (!patient.plan?.endOfShiftNote) return;
    navigator.clipboard.writeText(patient.plan.endOfShiftNote).then(() => {
      setNoteCopied(true);
      setTimeout(() => setNoteCopied(false), 2500);
    });
  };

  return (
    <div className="card space-y-4 fade-up">
      {/* Card header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="icon-container-indigo" style={{ width: 32, height: 32, borderRadius: 11 }}>
            <span className="text-xs font-bold text-indigo-700">{pIndex + 1}</span>
          </div>
          <div>
            <p className="text-sm font-bold text-slate-800">{patientName || `Patient ${pIndex + 1}`}</p>
            {diagnosis && <p className="text-[11px] text-slate-500 truncate max-w-[240px] mt-0.5">{diagnosis}</p>}
          </div>
        </div>
        <button
          onClick={() => onUpdate(patient.id, { expanded: !patient.expanded })}
          className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-400 transition-colors"
        >
          {patient.expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
      </div>

      {patient.expanded && (
        <>
          {/* Continuity note */}
          {patient.continuityNote && (
            <div className="flex items-start gap-2.5 rounded-xl border border-teal-200 bg-teal-50 px-3 py-2.5">
              <History size={13} className="text-teal-600 flex-shrink-0 mt-0.5" />
              <p className="text-[11px] text-teal-800 leading-relaxed">{patient.continuityNote}</p>
            </div>
          )}

          {/* Input mode switcher */}
          {!patient.extracted && !patient.isExtracting && !isProcessingText && (
            <div className="flex rounded-md border border-[var(--border-strong)] overflow-hidden" role="group" aria-label="How to add this patient">
              {([
                { key: "pdf", label: "PDF" },
                { key: "file", label: "Text/Word" },
                { key: "type", label: "Type directly" },
              ] as const).map(m => (
                <button
                  key={m.key}
                  onClick={() => setInputMode(m.key)}
                  aria-pressed={inputMode === m.key}
                  className={`flex-1 py-2.5 text-sm font-bold border-l first:border-l-0 border-[var(--border-strong)] ${
                    inputMode === m.key ? "bg-teal-600 text-white dark:bg-teal-500 dark:text-[#04201A]" : "bg-[var(--surface-1)] text-slate-700 hover:bg-[var(--surface-3)]"
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          )}

          {/* PDF Upload */}
          {!patient.extracted && !patient.isExtracting && !isProcessingText && inputMode === "pdf" && (
            <div
              onDragOver={e => { e.preventDefault(); setIsDragging(true); }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={e => {
                e.preventDefault(); setIsDragging(false);
                const file = e.dataTransfer.files?.[0];
                if (file) onProcessFile(patient.id, file);
              }}
              onClick={() => fileRefs.current.get(patient.id)?.click()}
              className={`flex flex-col items-center justify-center gap-2 py-7 rounded-xl border-2 border-dashed cursor-pointer transition-all ${
                isDragging ? "border-indigo-400 bg-indigo-50" : "border-slate-200 hover:border-indigo-300 hover:bg-slate-50/50"
              }`}
            >
              <FileUp size={20} className={isDragging ? "text-indigo-500" : "text-slate-400"} />
              <div className="text-center">
                <p className="text-xs font-semibold text-slate-600">Drop patient HMS PDF or tap to browse</p>
                <p className="text-[11px] text-slate-400 mt-0.5">Medikal HMS export — up to 3MB. Use Chrome “Save as PDF”</p>
              </div>
            </div>
          )}

          {/* Text/Word file upload */}
          {!patient.extracted && !patient.isExtracting && !isProcessingText && inputMode === "file" && (
            <div
              onClick={() => textFileRef.current?.click()}
              className="flex flex-col items-center justify-center gap-2 py-7 rounded-xl border-2 border-dashed border-slate-200 hover:border-indigo-300 hover:bg-slate-50/50 cursor-pointer transition-all"
            >
              <FileUp size={20} className="text-slate-400" />
              <div className="text-center">
                <p className="text-xs font-semibold text-slate-600">Upload .txt or .docx file</p>
                <p className="text-[11px] text-slate-400 mt-0.5">Typed summaries or copied notes</p>
              </div>
            </div>
          )}

          {/* Type directly */}
          {!patient.extracted && !patient.isExtracting && !isProcessingText && inputMode === "type" && (
            <div className="space-y-2">
              <p className="text-[10px] text-slate-500">Paste or type clinical text — diagnosis, medications, doctor's plan, vitals.</p>
              <textarea
                value={typedText}
                onChange={e => setTypedText(e.target.value)}
                rows={7}
                placeholder={`Patient name:\nDiagnosis:\nDoctor's plan:\nMedications:\nVitals: BP  Pulse  Temp  SpO2`}
                className="w-full text-xs border border-slate-200 rounded-xl px-3 py-2.5 bg-white text-slate-800 resize-none focus:outline-none focus:ring-1 focus:ring-indigo-400 placeholder:text-slate-300 leading-relaxed"
              />
              <button
                onClick={async () => {
                  if (!typedText.trim()) return;
                  setIsProcessingText(true);
                  try {
                    const { extractFromText } = await import("../utils/emrExtract");
                    const result = await extractFromText(typedText);
                    onUpdate(patient.id, {
                      extracted: result,
                      fileName: "typed-input",
                    });
                    
                    // Trigger predictive flags and continuity checking
                    onCheckContinuity(patient.id, result.extracted?.name || "", result.extracted?.currentDiagnosis || "");
                    onGenerateFlags(patient.id, result);
                  } catch(e) {
                    onUpdate(patient.id, { extractError: e instanceof Error ? e.message : "Extraction failed" });
                  } finally {
                    setIsProcessingText(false);
                  }
                }}
                disabled={!typedText.trim()}
                className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white text-xs font-bold transition-colors"
              >
                Extract from text
              </button>
            </div>
          )}

          {/* Processing text */}
          {isProcessingText && (
            <div className="flex items-center gap-3 py-5 rounded-xl bg-slate-50 border border-slate-200 justify-center">
              <Loader2 size={18} className="text-indigo-500 animate-spin" />
              <p className="text-xs font-semibold text-slate-700">Reading clinical text…</p>
            </div>
          )}

          <input
            ref={el => { if (el) fileRefs.current.set(patient.id, el); }}
            type="file" accept=".pdf,application/pdf" className="hidden"
            onChange={e => { const f = e.target.files?.[0]; if (f) onProcessFile(patient.id, f); }}
          />

          <input
            ref={textFileRef}
            type="file" accept=".txt,.docx,text/plain" className="hidden"
            onChange={async e => {
              const f = e.target.files?.[0];
              if (!f) return;
              setIsProcessingText(true);
              try {
                const text = await f.text();
                const { extractFromText } = await import("../utils/emrExtract");
                const result = await extractFromText(text);
                onUpdate(patient.id, { extracted: result, fileName: f.name });
                
                // Trigger predictive flags and continuity checking
                onCheckContinuity(patient.id, result.extracted?.name || "", result.extracted?.currentDiagnosis || "");
                onGenerateFlags(patient.id, result);
              } catch(err) {
                onUpdate(patient.id, { extractError: err instanceof Error ? err.message : "Extraction failed" });
              } finally {
                setIsProcessingText(false);
              }
            }}
          />

          {/* Extracting */}
          {patient.isExtracting && (
            <div className="flex items-center gap-3 py-5 rounded-xl bg-slate-50 border border-slate-200 justify-center">
              <Loader2 size={18} className="text-indigo-500 animate-spin" />
              <div>
                <p className="text-xs font-semibold text-slate-700">Reading HMS record…</p>
                <p className="text-[11px] text-slate-400 font-mono mt-0.5">{patient.fileName}</p>
              </div>
            </div>
          )}

          {/* Extract error */}
          {patient.extractError && (
            <div className="error-card">
              <div className="error-card-icon"><AlertCircle size={14} className="text-red-600" /></div>
              <div>
                <p className="error-card-title">Extraction failed</p>
                <p className="error-card-desc">{patient.extractError}</p>
              </div>
            </div>
          )}

          {/* Extracted */}
          {patient.extracted && !patient.isExtracting && (
            <div className="flex items-center justify-between rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2.5">
              <div>
                <p className="text-xs font-bold text-indigo-800">{patientName || "Patient loaded"}</p>
                {diagnosis && <p className="text-[11px] text-indigo-600 mt-0.5 truncate max-w-[240px]">{diagnosis}</p>}
              </div>
              <button onClick={() => {
                onUpdate(patient.id, { extracted: null, plan: null, flags: null, assessment: undefined, followUp: undefined, diagnoses: undefined, fileName: "", continuityNote: null });
              }} className="text-indigo-400 hover:text-indigo-700">
                <X size={13} />
              </button>
            </div>
          )}

          {/* The lab results the app read, and a warning when the record was cut */}
          {patient.extracted && !patient.isExtracting && (
            <LabResultsPanel labs={patient.extracted.labs} coverage={patient.extracted.labsCoverage} reading={patient.extracted.reading} />
          )}

          {/* The AI read only part of a long record */}
      <RecordCutNotice coverages={[patient.plan?.recordCoverage, patient.flags?.recordCoverage]} />

      {/* Flags loading */}
          {patient.isGeneratingFlags && (
            <div className="flex items-center gap-2.5 rounded-xl border border-red-100 bg-red-50 px-3 py-2.5">
              <Loader2 size={13} className="text-red-500 animate-spin" />
              <p className="text-[11px] text-red-700 font-semibold">Analysing clinical risk factors…</p>
            </div>
          )}

          {/* Predictive flags */}
          {patient.flags && !patient.isGeneratingFlags && (
            <PredictiveFlagsPanel flags={patient.flags} />
          )}

          {/* Specialist perspectives: AI suggestions for a doctor, only when asked */}
          {patient.extracted && !patient.isExtracting && (
            <SpecialistSection
              key={`${patient.id}:${patient.fileName}`}
              extracted={patient.extracted}
              nurseReported={reportedAll(patient)}
              followUp={patient.followUp}
              onFollowUp={(followUp) => onUpdate(patient.id, { followUp })}
              nurseNotes={patient.nurseQueries}
              updates={(patient.updateHistory || []).map((u) => ({ time: u.time, text: u.text }))}
            />
          )}

          {/* Assessment cards: one question at a time, before the care plan */}
          {patient.extracted && !patient.isExtracting && patient.assessment && (
            <AssessmentCards
              state={patient.assessment}
              onChange={(assessment) => onUpdate(patient.id, { assessment })}
              onRetry={() => onLoadAssessment(patient.id, patient.extracted)}
            />
          )}

          {/* Nurse queries */}
          {patient.extracted && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <Eye size={13} className="text-teal-600" />
                  <span className="text-xs font-bold text-slate-700 ">Current Patient Status</span>
                </div>
                <button
                  onClick={() => voice.listening ? voice.stop() : voice.start(patient.nurseQueries)}
                  disabled={voice.transcribing}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                    voice.listening
                      ? "bg-red-500 text-white recording-pulse"
                      : voice.transcribing
                      ? "bg-slate-100 text-slate-400 cursor-not-allowed"
                      : "bg-indigo-50 text-indigo-600 hover:bg-indigo-100 border border-indigo-200"
                  }`}
                >
                  {voice.listening ? <><Square size={11} fill="currentColor" /> Stop</> :
                   voice.transcribing ? <><Loader2 size={11} className="animate-spin" /> Transcribing…</> :
                   <><Mic size={11} /> Speak</>}
                </button>
              </div>
              {voice.listening && (
                <p className="text-[11px] text-red-500 flex items-center gap-1.5 font-medium">
                  <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" />
                  Recording — pause to auto-stop
                </p>
              )}
              {voice.error && <p className="text-xs text-red-500">{voice.error}</p>}
              <textarea
                value={patient.nurseQueries}
                onChange={e => onUpdate(patient.id, { nurseQueries: e.target.value })}
                placeholder="Current IV line status, new complaints, verbal doctor instructions, anything not in the HMS…"
                rows={3}
                maxLength={MAX_NOTES_CHARS}
                className="input-field resize-none"
              />
              <p className={`text-[11px] ${patient.nurseQueries.length > MAX_NOTES_CHARS ? "text-red-600 font-semibold" : "text-slate-500"}`} aria-live="polite">
                {patient.nurseQueries.length}/{MAX_NOTES_CHARS} characters
                {patient.nurseQueries.length > MAX_NOTES_CHARS && ". Too long: shorten your notes before you generate the plan."}
              </p>
              <TranscriptNotes notes={voice.notes} onDismiss={voice.clearNotes} />
            </div>
          )}

          {/* Generate plan button */}
          {patient.extracted && (
            <button
              onClick={() => onGeneratePlan(patient.id)}
              disabled={patient.isGeneratingPlan || !canGeneratePlan(patient.assessment) || patient.nurseQueries.length > MAX_NOTES_CHARS}
              className={`w-full flex items-center justify-center gap-2.5 py-3.5 rounded-xl font-bold text-sm transition-all ${
                patient.isGeneratingPlan
                  ? "bg-indigo-100 text-indigo-400 cursor-not-allowed"
                  : !canGeneratePlan(patient.assessment) || patient.nurseQueries.length > MAX_NOTES_CHARS
                  ? "bg-slate-200 text-slate-500 cursor-not-allowed"
                  : "bg-indigo-600 hover:bg-indigo-700 text-white shadow-md shadow-indigo-200"
              }`}
            >
              {patient.isGeneratingPlan ? (
                <><Loader2 size={15} className="animate-spin" /> Generating care plan…</>
              ) : (
                <><ClipboardList size={15} /> {patient.plan ? "Regenerate Care Plan" : "Generate Care Plan"}</>
              )}
            </button>
          )}
          {patient.extracted && !canGeneratePlan(patient.assessment) && (
            <p className="text-[11px] text-slate-600 -mt-1">Answer or skip the questions above first. The care plan uses your answers.</p>
          )}

          {/* Plan error */}
          {patient.planError && (
            <div className="error-card">
              <div className="error-card-icon"><AlertCircle size={14} className="text-red-600" /></div>
              <div>
                <p className="error-card-title">Plan generation failed</p>
                <p className="error-card-desc">{patient.planError}</p>
                <button onClick={() => onGeneratePlan(patient.id)} className="error-card-action">Try again</button>
              </div>
            </div>
          )}

          {/* Care plan output */}
          {patient.plan && (
            <div className="space-y-3 fade-up">
              {/* Summary */}
              <div className="rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-3">
                <p className="text-[11px] font-bold text-indigo-600 mb-1">Clinical Summary</p>
                <p className="text-xs text-indigo-900 leading-relaxed">{patient.plan.summary}</p>
                <div className="flex items-center gap-2 mt-2">
                  <span className="text-[11px] font-bold text-indigo-700">
                    {patient.checkedItems.size}/{patient.plan.plan.length} done
                  </span>
                  {patient.checkedItems.size === patient.plan.plan.length && patient.plan.plan.length > 0 && (
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-teal-100 text-teal-700">All complete ✓</span>
                  )}
                </div>
              </div>

              {/* Timeline */}
              <div className="rounded-xl border border-slate-200 overflow-hidden">
                <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200">
                  <span className="text-[10px] font-bold text-slate-500 ">Time-Structured Interventions</span>
                </div>
                {patient.plan.plan.map((item, index) => {
                  const isDone = patient.checkedItems.has(index);
                  const isPast = shiftStart && item.time < currentTime && item.time >= shiftStart;
                  return (
                    <div
                      key={index}
                      onClick={() => toggleItem(index)}
                      className={`flex gap-3 px-4 py-3.5 cursor-pointer transition-colors border-b border-slate-50 last:border-0 ${
                        isDone ? "bg-teal-50/60" : isPast && !isDone ? "bg-red-50/30" : "hover:bg-slate-50/50"
                      }`}
                    >
                      <div className="flex-shrink-0 w-12 text-center">
                        <p className={`text-xs font-bold font-mono ${isDone ? "text-teal-600" : "text-slate-600"}`}>{item.time}</p>
                        <div className={`w-4 h-4 rounded border mx-auto mt-1 flex items-center justify-center transition-all ${
                          isDone ? "bg-teal-500 border-teal-500" : "border-slate-300"
                        }`}>
                          {isDone && <Check size={9} className="text-white" strokeWidth={3} />}
                        </div>
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5 mb-1 flex-wrap">
                          {SHOW_AI_RATINGS && (
                            <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded border ${PRIORITY_STYLES[item.priority]}`}>
                              {item.priority}
                            </span>
                          )}
                          <span className={`flex items-center gap-0.5 text-[9px] font-semibold px-1.5 py-0.5 rounded ${CATEGORY_STYLES[item.category] || "bg-slate-100 text-slate-600"}`}>
                            {CATEGORY_ICONS[item.category]}
                            {item.category}
                          </span>
                          {isPast && !isDone && (
                            <span className="text-[9px] font-bold text-red-600 ">OVERDUE</span>
                          )}
                        </div>
                        <p className={`text-xs leading-relaxed ${isDone ? "line-through text-slate-400" : "text-slate-800"}`}>
                          {item.intervention}
                        </p>
                        <p className="text-[11px] text-slate-400 mt-0.5 leading-relaxed">{item.rationale}</p>
                        {item.doseCheck && item.doseCheck.notInRecord.length > 0 && (
                          <p className="text-[11px] font-semibold text-orange-700 mt-0.5" role="alert">
                            Dose not found in the record: {item.doseCheck.notInRecord.join(", ")}. Check the doctor&apos;s order before you give it.
                          </p>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Interventions she ticked that are no longer in the rewritten plan: never erased */}
              {patient.plan.completedEarlier && patient.plan.completedEarlier.length > 0 && (
                <div className="rounded-xl border border-teal-200 bg-teal-50 px-4 py-3 space-y-1" aria-label="Done earlier">
                  <p className="text-xs font-bold text-teal-900">Done earlier (not in the new plan)</p>
                  {patient.plan.completedEarlier.map((d, i) => (
                    <p key={i} className="text-xs text-teal-950">
                      <span className="font-semibold font-mono">{d.time}</span> {d.intervention}
                    </p>
                  ))}
                </div>
              )}

              {/* Prognosis Trend */}
              {patient.plan.prognosisTrend && (
                <div className={`rounded-xl border px-4 py-3 flex items-center gap-2 ${
                  patient.plan.prognosisTrend === "IMPROVING" ? "border-green-200 bg-green-50" :
                  patient.plan.prognosisTrend === "DETERIORATING" ? "border-red-200 bg-red-50" :
                  patient.plan.prognosisTrend === "STATIC" ? "border-amber-200 bg-amber-50" :
                  "border-slate-200 bg-slate-50"
                }`}>
                  <span className="flex-shrink-0">
                    {patient.plan.prognosisTrend === "IMPROVING" ? <TrendingUp size={20} /> :
                     patient.plan.prognosisTrend === "DETERIORATING" ? <TrendingDown size={20} /> :
                     <Minus size={20} />}
                  </span>
                  <div>
                    <span className="text-xs font-bold ">Prognosis Trend: {patient.plan.prognosisTrend}</span>
                    {patient.plan.clinicalTimeline && (
                      <p className="text-xs text-slate-600 mt-0.5">{patient.plan.clinicalTimeline}</p>
                    )}
                  </div>
                </div>
              )}

              {/* What the nurse reported in the cards, and what she skipped. Reported, never documented fact. */}
              {patient.plan.nurseReported && (patient.plan.nurseReported.answered.length > 0 || patient.plan.nurseReported.skipped.length > 0) && (
                <div className="rounded-xl border border-teal-200 bg-teal-50 px-4 py-3.5 space-y-2" aria-label="Reported by you this shift">
                  <span className="text-xs font-bold text-teal-900">Reported by you this shift</span>
                  {patient.plan.nurseReported.answered.map((a, i) => (
                    <p key={`a${i}`} className="text-xs text-teal-950">
                      <span className="font-semibold">{a.time || "Time not given"}</span> {a.question} {a.answer}
                      <span className="text-teal-700"> (nurse-reported)</span>
                    </p>
                  ))}
                  {patient.plan.nurseReported.skipped.length > 0 && (
                    <div>
                      <p className="text-xs font-semibold text-teal-900">Not assessed (skipped, status unknown)</p>
                      {patient.plan.nurseReported.skipped.map((s, i) => (
                        <p key={`s${i}`} className="text-xs text-teal-950">{s.question}</p>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Data Prompts — gentle requests for missing data */}
              {patient.plan.dataPrompts && patient.plan.dataPrompts.length > 0 && (
                <div className="rounded-xl border border-sky-200 bg-sky-50 px-4 py-3.5 space-y-2">
                  <span className="text-xs font-bold text-sky-800 ">Handova Needs a Few Things</span>
                  <p className="text-[10px] text-sky-700">
                    These are optional. To use one, type your answer under Current Patient Status above, then tap Regenerate Care Plan. What you have already ticked is kept.
                  </p>
                  {patient.plan.dataPrompts.map((dp, i) => (
                    <div key={i} className="flex gap-2 items-start">
                      <div>
                        <p className="text-xs text-sky-900 font-medium">{dp.question}</p>
                        <p className="text-[10px] text-sky-600 mt-0.5">{dp.clinicalReason}</p>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Nursing Priorities */}
              {patient.plan.nursePriorities && patient.plan.nursePriorities.length > 0 && (
                <div className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-3.5 space-y-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-blue-800 ">Nursing Priorities This Shift</span>
                  </div>
                  {patient.plan.nursePriorities.map((p, i) => (
                    <div key={i} className="flex gap-2">
                      <span className="text-xs font-bold text-blue-700 min-w-[16px]">{p.rank}.</span>
                      <div>
                        <p className="text-xs font-semibold text-blue-900">{p.priority}</p>
                        <p className="text-[11px] text-blue-700">{p.rationale}</p>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Nursing diagnoses (NANDA-style, AI draft), beside the priorities above */}
              {patient.diagnoses && (
                <NursingDiagnoses state={patient.diagnoses} onRetry={() => onLoadDiagnoses(patient.id, patient)} />
              )}

              {/* Drug check did not run: never let this look like "no flags" */}
              {patient.plan.drugCheck && patient.plan.drugCheck.status !== "done" && (
                <div role="alert" className="rounded-xl border border-orange-300 bg-orange-50 px-4 py-3">
                  <p className="text-xs font-bold text-orange-800">Drug check not done</p>
                  <p className="text-xs text-orange-900 mt-0.5">{patient.plan.drugCheck.message}</p>
                </div>
              )}

              {/* Drug Safety Flags */}
              {patient.plan.drugSafetyFlags && patient.plan.drugSafetyFlags.length > 0 && (
                <div className="rounded-xl border border-orange-200 bg-orange-50 px-4 py-3.5 space-y-3">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold text-orange-800 ">Drug Safety — AI Generated · Verify Clinically</span>
                  </div>
                  {patient.plan.drugSafetyFlags.map((flag, i) => (
                    <div key={i} className="border-l-2 border-orange-400 pl-3">
                      <div className="flex items-center gap-1.5 mb-0.5">
                        <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded ${
                          flag.type === "DRUG_DRUG" ? "bg-red-100 text-red-700" :
                          flag.type === "DRUG_DISEASE" ? "bg-orange-100 text-orange-700" :
                          "bg-yellow-100 text-yellow-700"
                        }`}>
                          {flag.type === "DRUG_DRUG" ? "Drug Interaction" :
                           flag.type === "DRUG_DISEASE" ? "Contraindication" : "Missing Drug"}
                        </span>
                      </div>
                      <p className="text-xs text-orange-900 font-medium">{flag.flag}</p>
                      <p className="text-[11px] text-orange-700 mt-0.5">→ {flag.nursingAction}</p>
                    </div>
                  ))}
                </div>
              )}

              {/* Escalation triggers */}
              {patient.plan.escalationTriggers?.length > 0 && (
                <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3.5 space-y-2">
                  <div className="flex items-center gap-2">
                    <AlertTriangle size={13} className="text-red-600" />
                    <span className="text-xs font-bold text-red-800 ">Escalation Triggers</span>
                  </div>
                  {patient.plan.escalationTriggers.map((t, i) => (
                    <p key={i} className="text-xs text-red-800 leading-relaxed">• {t}</p>
                  ))}
                </div>
              )}

              {/* No escalation limits in the record: say so, and do not invent any */}
              {!(patient.plan.escalationTriggers?.length > 0) && (
                <div className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
                  <p className="text-xs font-bold text-slate-700">Escalation limits</p>
                  <p className="text-xs text-slate-600 mt-0.5">
                    None found in the record. Handova does not set escalation limits. Use your ward's escalation protocol.
                  </p>
                </div>
              )}

              {/* End of shift note */}
              {patient.plan.endOfShiftNote && (
                <div className="rounded-xl border border-teal-200 bg-teal-50 px-4 py-3.5 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold text-teal-700 ">End-of-Shift Note</span>
                    <button onClick={copyNote}
                      className="flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-white border border-teal-200 text-teal-700 hover:bg-teal-50 transition-colors">
                      {noteCopied ? <Check size={10} /> : <Copy size={10} />}
                      {noteCopied ? "Copied" : "Copy & use in report"}
                    </button>
                  </div>
                  <p className="text-xs text-teal-900 leading-relaxed">{patient.plan.endOfShiftNote}</p>
                </div>
              )}

              {/* Think for yourself */}
              {patient.plan.nurseThinkingPrompt && (
                <div className="rounded-xl border border-slate-300 bg-slate-50 px-4 py-3.5 space-y-2">
                  <span className="text-xs font-bold text-slate-700 ">Your Clinical Judgment</span>
                  <p className="text-xs text-slate-600 italic">{patient.plan.nurseThinkingPrompt}</p>
                  <textarea
                    rows={3}
                    placeholder="Add what the AI missed — observations, concerns, or changes to this plan..."
                    className="w-full text-xs border border-slate-200 rounded-lg px-3 py-2 bg-white text-slate-800 resize-none focus:outline-none focus:ring-1 focus:ring-teal-400 placeholder:text-slate-400"
                  />
                </div>
              )}

              {/* Update History Timeline */}
              {patient.updateHistory && patient.updateHistory.length > 0 && (
                <div className="rounded-xl border border-slate-200 bg-white px-4 py-3.5 space-y-3">
                  <span className="text-xs font-bold text-slate-600 ">Shift Update History</span>
                  {patient.updateHistory.map((u, i) => (
                    <div key={i} className="flex gap-3">
                      <div className="flex flex-col items-center">
                        <span className="text-[10px] font-bold text-indigo-600 whitespace-nowrap">{u.time}</span>
                        {i < patient.updateHistory.length - 1 && (
                          <div className="w-px flex-1 bg-slate-200 mt-1" />
                        )}
                      </div>
                      <p className="text-xs text-slate-700 leading-relaxed pb-2">{u.text}</p>
                    </div>
                  ))}
                </div>
              )}

              {/* Mid-shift Update Panel */}
              <div className="rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-3.5 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-indigo-800 ">Mid-Shift Update</span>
                  <button
                    onClick={() => setShowUpdateInput(p => !p)}
                    className="text-[10px] font-semibold text-indigo-600 hover:text-indigo-800"
                  >
                    {showUpdateInput ? "Cancel" : "+ Add Update"}
                  </button>
                </div>

                {showUpdateInput && (
                  <div className="space-y-2">
                    <p className="text-[10px] text-indigo-700">
                      What has changed? New vitals, complaints, doctor instructions, anything — Handova will revise the full plan.
                    </p>
                    <div className="relative">
                      <textarea
                        value={midShiftUpdate}
                        onChange={e => setMidShiftUpdate(e.target.value)}
                        rows={4}
                        placeholder="e.g. BP now 90/60, patient complaining of chest pain, doctor asked for ECG..."
                        className="w-full text-xs border border-indigo-200 rounded-xl px-3 py-2.5 bg-white text-slate-800 resize-none focus:outline-none focus:ring-1 focus:ring-indigo-400 placeholder:text-slate-400 leading-relaxed pr-10"
                      />
                      <button
                        onClick={() => updateVoice.listening ? updateVoice.stop() : updateVoice.start(midShiftUpdate)}
                        className={`absolute right-2 top-2 p-1.5 rounded-lg transition-colors ${
                          updateVoice.listening ? "bg-red-100 text-red-600" : "bg-indigo-100 text-indigo-600 hover:bg-indigo-200"
                        }`}
                      >
                        {updateVoice.transcribing ? (
                          <Loader2 size={12} className="animate-spin" />
                        ) : updateVoice.listening ? (
                          <Square size={12} />
                        ) : (
                          <Mic size={12} />
                        )}
                      </button>
                    </div>
                    {updateVoice.error && <p className="text-xs text-red-500">{updateVoice.error}</p>}
                    <TranscriptNotes notes={updateVoice.notes} onDismiss={updateVoice.clearNotes} />

                    {patient.isUpdatingPlan && (
                      <div className="flex items-center gap-2 py-2">
                        <Loader2 size={13} className="text-indigo-500 animate-spin" />
                        <p className="text-xs text-indigo-700 font-medium">Revising care plan…</p>
                      </div>
                    )}

                    {patient.updateError && (
                      <div className={`rounded-lg px-3 py-2 text-xs font-medium ${
                        patient.updateError.startsWith("ESCALATE NOW")
                          ? "bg-red-100 border border-red-300 text-red-800"
                          : "bg-red-50 border border-red-200 text-red-700"
                      }`}>
                        {patient.updateError}
                      </div>
                    )}

                    <button
                      onClick={() => {
                        if (!midShiftUpdate.trim() || patient.isUpdatingPlan) return;
                        onUpdatePlan(patient.id, midShiftUpdate.trim());
                        setMidShiftUpdate("");
                        setShowUpdateInput(false);
                      }}
                      disabled={!midShiftUpdate.trim() || patient.isUpdatingPlan}
                      className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white text-xs font-bold transition-colors"
                    >
                      {patient.isUpdatingPlan ? "Revising plan…" : "Revise Full Plan"}
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
