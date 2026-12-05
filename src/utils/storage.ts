/**
 * storage.ts — Handova v10.5.1
 *
 * localStorage persistence for Handova.
 * - Draft: auto-saved shift in progress
 * - Report history: completed shift reports (max 20)
 * - Planner history: completed shift care plans (max 20)
 * - Planner draft: the planner's patients, kept across tab switches and refreshes
 * - Custom wards
 *
 * Author: Gbenga Adejuyigbe, RN, BNSc
 */

import { serializePlannerDraft, restorePlannerDraft, type PlannerDraftState, type RestoredPlannerDraft } from "./plannerDraft";
import type { ShiftHeader, Patient } from "../types";

const KEYS = {
  DRAFT: "handova_draft",
  HISTORY: "handova_history",
  PLANNER_HISTORY: "handova_planner_history",
  CUSTOM_WARDS: "handova_custom_wards",
  PLANNER_DRAFT: "handova_planner_draft",
} as const;

const MAX_HISTORY = 20;

// ─── SAVE FAILURES ───────────────────────────────────────────────────────────
// A save that fails (device storage full or blocked) must never look like it worked.
// Every write goes through writeItem(), which tells the app once when saving starts failing
// and once when it works again.

export const STORAGE_FAILED_MESSAGE =
  "This device could not save your work. It may be full or blocked. Copy anything important now, and free up space on the phone.";

export const STORAGE_EVENT = "handova:storage-status";
let storageFailing = false;

export function isStorageFailing(): boolean {
  return storageFailing;
}

function setStorageFailing(failing: boolean): void {
  if (storageFailing === failing) return;
  storageFailing = failing;
  try {
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new CustomEvent(STORAGE_EVENT, { detail: { failing } }));
    }
  } catch {}
}

/** Writes one item. Returns true only if it was really saved. */
function writeItem(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    setStorageFailing(false);
    return true;
  } catch {
    setStorageFailing(true);
    return false;
  }
}

// ─── DRAFT ───────────────────────────────────────────────────────────────────

export interface DraftState {
  header: ShiftHeader;
  patients: Patient[];
  savedAt: string;
}

export function saveDraft(header: ShiftHeader, patients: Patient[]): boolean {
  try {
    return writeItem(KEYS.DRAFT, JSON.stringify({ header, patients, savedAt: new Date().toISOString() }));
  } catch {
    setStorageFailing(true);
    return false;
  }
}

export function loadDraft(): DraftState | null {
  try {
    const raw = localStorage.getItem(KEYS.DRAFT);
    return raw ? JSON.parse(raw) as DraftState : null;
  } catch { return null; }
}

export function clearDraft(): void {
  try { localStorage.removeItem(KEYS.DRAFT); } catch {}
}

export function hasDraft(): boolean {
  try { return Boolean(localStorage.getItem(KEYS.DRAFT)); } catch { return false; }
}

// ─── REPORT HISTORY ──────────────────────────────────────────────────────────

export interface HistoryEntry {
  id: string;
  ward: string;
  shift: string;
  date: string;
  patientCount: number;
  savedAt: string;
  report: string;
  header: ShiftHeader;
  patients: Patient[];
}

export function saveToHistory(header: ShiftHeader, patients: Patient[], report: string): boolean {
  try {
    const history = loadHistory();
    const entry: HistoryEntry = {
      id: Date.now().toString(),
      ward: header.ward,
      shift: header.shift,
      date: header.date,
      patientCount: patients.length,
      savedAt: new Date().toISOString(),
      report,
      header,
      // The record is left out of history: it is large and history is capped by device storage.
      patients: patients.map(({ record: _record, ...rest }) => rest as Patient),
    };
    return writeItem(KEYS.HISTORY, JSON.stringify([entry, ...history].slice(0, MAX_HISTORY)));
  } catch {
    setStorageFailing(true);
    return false;
  }
}

export function loadHistory(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(KEYS.HISTORY);
    return raw ? JSON.parse(raw) as HistoryEntry[] : [];
  } catch { return []; }
}

export function deleteHistoryEntry(id: string): boolean {
  try {
    return writeItem(KEYS.HISTORY, JSON.stringify(loadHistory().filter(e => e.id !== id)));
  } catch {
    return false;
  }
}

// ─── PLANNER HISTORY ─────────────────────────────────────────────────────────

export interface PlannerHistoryEntry {
  id: string;
  patientName: string;
  diagnosis: string;
  shiftStart: string;
  shiftEnd: string;
  ward: string;
  savedAt: string;
  plan: {
    summary: string;
    plan: Array<{
      time: string;
      priority: string;
      category: string;
      intervention: string;
      rationale: string;
    }>;
    escalationTriggers: string[];
    endOfShiftNote: string;
  };
}

export function savePlannerEntry(entry: Omit<PlannerHistoryEntry, "id" | "savedAt">): boolean {
  try {
    const history = loadPlannerHistory();
    const full: PlannerHistoryEntry = {
      ...entry,
      id: Date.now().toString(),
      savedAt: new Date().toISOString(),
    };
    return writeItem(KEYS.PLANNER_HISTORY, JSON.stringify([full, ...history].slice(0, MAX_HISTORY)));
  } catch {
    setStorageFailing(true);
    return false;
  }
}

export function loadPlannerHistory(): PlannerHistoryEntry[] {
  try {
    const raw = localStorage.getItem(KEYS.PLANNER_HISTORY);
    return raw ? JSON.parse(raw) as PlannerHistoryEntry[] : [];
  } catch { return []; }
}

export function deletePlannerEntry(id: string): boolean {
  try {
    return writeItem(KEYS.PLANNER_HISTORY, JSON.stringify(loadPlannerHistory().filter(e => e.id !== id)));
  } catch {
    return false;
  }
}

// ─── CUSTOM WARDS ────────────────────────────────────────────────────────────

export function loadCustomWards(): string[] {
  try {
    const raw = localStorage.getItem(KEYS.CUSTOM_WARDS);
    return raw ? JSON.parse(raw) as string[] : [];
  } catch { return []; }
}

export function saveCustomWard(ward: string): boolean {
  try {
    const trimmed = ward.trim();
    if (!trimmed) return false;
    const existing = loadCustomWards();
    if (existing.some(w => w.toLowerCase() === trimmed.toLowerCase())) return true;
    return writeItem(KEYS.CUSTOM_WARDS, JSON.stringify([trimmed, ...existing]));
  } catch {
    return false;
  }
}

export function deleteCustomWard(ward: string): boolean {
  try {
    return writeItem(KEYS.CUSTOM_WARDS, JSON.stringify(loadCustomWards().filter(w => w !== ward)));
  } catch {
    return false;
  }
}

/**
 * Removes everything about patients from this device: the report draft, past reports and past care
 * plans. Used on sign-out and when a different person signs in on the same phone. Settings, the
 * theme and the list of ward names are kept: they hold no patient information.
 */
export function clearPatientData() {
  for (const key of [KEYS.DRAFT, KEYS.HISTORY, KEYS.PLANNER_HISTORY, KEYS.PLANNER_DRAFT]) {
    try { localStorage.removeItem(key); } catch {}
  }
  // Tells a planner that is still open to stop saving, so it cannot write the wiped data back.
  try {
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new Event(PATIENT_DATA_CLEARED_EVENT));
    }
  } catch {}
}

export const PATIENT_DATA_CLEARED_EVENT = "handova:patient-data-cleared";

// ─── PLANNER DRAFT ───────────────────────────────────────────────────────────
// The shift planner's patients, kept so a tab switch or a refresh does not lose them.

export function savePlannerDraft(state: PlannerDraftState): boolean {
  try {
    return writeItem(KEYS.PLANNER_DRAFT, serializePlannerDraft(state));
  } catch {
    setStorageFailing(true);
    return false;
  }
}

export function loadPlannerDraft(): RestoredPlannerDraft | null {
  try {
    return restorePlannerDraft(localStorage.getItem(KEYS.PLANNER_DRAFT));
  } catch {
    return null;
  }
}

export function clearPlannerDraft(): void {
  try { localStorage.removeItem(KEYS.PLANNER_DRAFT); } catch {}
}
