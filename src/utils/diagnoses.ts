/**
 * diagnoses.ts
 *
 * State for the nursing diagnoses shown beside the plan. Pure logic, so it can be tested without a browser.
 * The diagnoses themselves are checked on the server (api/_diagnoses.js): each one must quote the record
 * or the nurse's own words. This file only holds them and settles them after a refresh.
 */

export interface DiagnosisEvidence {
  finding: string;
  source: "record" | "nurse";
  quote: string;
}

export interface NursingDiagnosis {
  id: string;
  diagnosis: string;
  /** "risk" for a "Risk for ..." diagnosis (its points are risk factors), otherwise "actual". Set by the server. */
  kind?: "risk" | "actual";
  relatedTo: string;
  evidence: DiagnosisEvidence[];
  goal: string;
  interventions: Array<{ action: string; rationale: string }>;
  evaluation: string;
}

export interface DiagnosesState {
  status: "loading" | "done" | "error";
  items: NursingDiagnosis[];
  /** How many drafted diagnoses the server left out because nothing real backed them. */
  dropped: number;
  error: string;
}

export const startDiagnosesLoading = (): DiagnosesState => ({ status: "loading", items: [], dropped: 0, error: "" });
export const diagnosesDone = (items: NursingDiagnosis[], dropped: number): DiagnosesState => ({ status: "done", items, dropped, error: "" });
export const diagnosesFailed = (error: string): DiagnosesState => ({ status: "error", items: [], dropped: 0, error });

/** After a refresh a request that was running has ended: it must not stay "loading" forever. */
export function settleDiagnosesAfterRestore(s: DiagnosesState | null | undefined): DiagnosesState | undefined {
  if (!s || typeof s !== "object") return undefined;
  if (s.status === "loading") return diagnosesFailed("The diagnoses were interrupted. Try again.");
  if (s.status === "done") {
    return { status: "done", items: Array.isArray(s.items) ? s.items : [], dropped: Number.isInteger(s.dropped) ? s.dropped : 0, error: "" };
  }
  if (s.status === "error") return diagnosesFailed(typeof s.error === "string" && s.error ? s.error : "The diagnoses could not be prepared.");
  return undefined;
}
