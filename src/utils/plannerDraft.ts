/**
 * plannerDraft.ts
 *
 * Keeps the shift planner's patients across tab switches and refreshes.
 * Pure logic only (no React, no storage), so it can be tested without a browser.
 *
 * What is saved: the patients (record text, plans, ticks, updates), the shift header and the brief.
 * What is NOT saved: anything that is "in progress" (a spinner, an error message). After a refresh
 * a half-finished request is simply not running any more, so it must not look like it still is.
 */

import { settleAfterRestore } from "./assessment";
import { settleDiagnosesAfterRestore } from "./diagnoses";

export const PLANNER_DRAFT_VERSION = 1;

export interface PlannerDraftState {
  shiftStart: string;
  shiftEnd: string;
  nurseCount: string;
  totalPatients: string;
  patients: any[];
  handoverBrief: any | null;
}

export interface RestoredPlannerDraft extends PlannerDraftState {
  savedAt: string;
  maxPatientId: number;
}

/** Turns the planner state into text for the device. Sets become lists, in-progress flags are dropped. */
export function serializePlannerDraft(state: PlannerDraftState, now: Date = new Date()): string {
  const patients = state.patients.map((p) => ({
    ...p,
    checkedItems: p.checkedItems instanceof Set ? Array.from(p.checkedItems) : Array.isArray(p.checkedItems) ? p.checkedItems : [],
    isExtracting: false,
    isGeneratingPlan: false,
    isGeneratingFlags: false,
    isUpdatingPlan: false,
    extractError: "",
    planError: "",
    updateError: "",
  }));
  return JSON.stringify({
    version: PLANNER_DRAFT_VERSION,
    savedAt: now.toISOString(),
    shiftStart: state.shiftStart,
    shiftEnd: state.shiftEnd,
    nurseCount: state.nurseCount,
    totalPatients: state.totalPatients,
    patients,
    handoverBrief: state.handoverBrief ?? null,
  });
}

/** Reads a saved draft back. Returns null for anything missing, damaged or from another version. */
export function restorePlannerDraft(raw: string | null): RestoredPlannerDraft | null {
  if (!raw) return null;
  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || data.version !== PLANNER_DRAFT_VERSION || !Array.isArray(data.patients)) return null;

  const seen = new Set<number>();
  const patients: any[] = [];
  for (const p of data.patients) {
    if (!p || typeof p !== "object" || !Number.isInteger(p.id) || seen.has(p.id)) continue;
    seen.add(p.id);
    const assessment = settleAfterRestore(p.assessment);
    const diagnoses = settleDiagnosesAfterRestore(p.diagnoses);
    const followUp = settleAfterRestore(p.followUp);
    patients.push({
      ...p,
      assessment,
      followUp,
      diagnoses,
      checkedItems: new Set<number>(Array.isArray(p.checkedItems) ? p.checkedItems.filter((n: unknown) => Number.isInteger(n)) : []),
      isExtracting: false,
      isGeneratingPlan: false,
      isGeneratingFlags: false,
      isUpdatingPlan: false,
      extractError: "",
      planError: "",
      updateError: "",
    });
  }
  if (patients.length === 0) return null;

  const text = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    savedAt: text(data.savedAt),
    shiftStart: text(data.shiftStart),
    shiftEnd: text(data.shiftEnd),
    nurseCount: text(data.nurseCount),
    totalPatients: text(data.totalPatients),
    patients,
    handoverBrief: data.handoverBrief ?? null,
    maxPatientId: Math.max(...patients.map((p) => p.id)),
  };
}

/** True when the planner holds nothing worth keeping (the shift times alone do not count). */
export function isPristinePlanner(state: PlannerDraftState): boolean {
  if (state.handoverBrief || state.nurseCount.trim() || state.totalPatients.trim()) return false;
  return state.patients.every(
    (p) =>
      !p.extracted &&
      !p.plan &&
      !p.flags &&
      !(p.fileName || "").trim() &&
      !(p.nurseQueries || "").trim() &&
      !(p.updateHistory && p.updateHistory.length),
  );
}

export interface DraftSaverOptions {
  save: (state: PlannerDraftState) => unknown;
  clear: () => unknown;
  delayMs?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/**
 * Decides when to write. Typing is saved after a short pause, not on every key.
 * flush() writes the newest state at once: it runs when the planner is closed (a tab switch) or the
 * page is hidden (a refresh), so the pause can never lose the last change.
 * suppress() stops all writing: it runs when patient data is wiped (sign-out), so closing the planner
 * afterwards cannot put the wiped data back.
 */
export function createDraftSaver(opts: DraftSaverOptions) {
  const delay = opts.delayMs ?? 500;
  const setT = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearT = opts.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  let latest: PlannerDraftState | null = null;
  let timer: unknown = null;
  let suppressed = false;

  const stop = () => {
    if (timer !== null) clearT(timer);
    timer = null;
  };

  const flush = () => {
    stop();
    if (suppressed || !latest) return;
    if (isPristinePlanner(latest)) opts.clear();
    else opts.save(latest);
  };

  return {
    schedule(state: PlannerDraftState) {
      latest = state;
      if (suppressed) return;
      stop();
      timer = setT(flush, delay);
    },
    flush,
    suppress() {
      suppressed = true;
      latest = null;
      stop();
    },
  };
}
