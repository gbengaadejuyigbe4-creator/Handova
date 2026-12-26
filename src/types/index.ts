/**
 * Core domain types for Handova.
 * These types reflect the real structure of Nigerian hospital nursing documentation.
 * Every field maps directly to something that appears in a shift report or nurse's note.
 */

// ─── SHIFT QUESTIONS ─────────────────────────────────────────────────────────

/**
 * A single AI-generated shift assessment question with the nurse's answer.
 * Questions are generated automatically after EMR PDF upload, specific to
 * the patient's clinical picture. Answers feed directly into AI note generation.
 */
export interface ShiftQuestion {
  id: number;
  question: string;     // AI-generated question specific to this patient
  answer: string;       // Nurse's answer — typed or voice-transcribed
  isRecording: boolean; // UI state — mic is active for this question
}

// ─── SHIFT ───────────────────────────────────────────────────────────────────

export type ShiftType = "Morning" | "Afternoon" | "Night/Evening";

/**
 * Patient flow statistics for a shift.
 * The arithmetic invariant:
 *   patientsAtHandover = takenOver + admissions + transfersIn
 *                        - transfersOut - discharges - dama - deaths - referralsOut
 */
export interface ShiftHeader {
  ward: string;
  shift: ShiftType | "";
  date: string; // ISO date string YYYY-MM-DD from input[type=date]
  takenOver: string;
  admissions: string;
  transfersIn: string;
  transfersOut: string;
  discharges: string;
  dama: string;
  deaths: string;
  referralsOut: string;
}

// ─── PATIENT ─────────────────────────────────────────────────────────────────

/**
 * How a patient arrived or was taken over during the shift.
 * This is the single most important field for the AI prompt —
 * it determines the opening sentence of the nurse's note.
 * A patient "taken over" opens differently from one "rushed in."
 */
export type ArrivalType =
  | "Taken over at shift start"
  | "Walked in"
  | "Rushed in"
  | "From consulting room"
  | "Transfer in"
  | "Other"
  | "";

export type ConditionAtReport =
  | "Stable"
  | "Fair"
  | "Critical"
  | "Improving"
  | "Deteriorating";

export type Gender = "Male" | "Female" | "";

/**
 * Vital signs recorded at the end of the shift.
 * All values are strings to allow flexible input (e.g. "120/80" for BP).
 */
export interface VitalSigns {
  bp: string;       // e.g. "120/80"
  pulse: string;    // bpm
  respRate: string; // cpm
  temp: string;     // °C
  spo2: string;     // %
  rbs: string;      // mmol/L or mg/dL
}

// ─── STRUCTURED RECORD ───────────────────────────────────────────────────────

/**
 * One reading or entry taken from the EMR text, with its time and the line it came from.
 * Built on the server (api/_record.js) from the full record. Read only: nothing is guessed,
 * so a time that was not in the record is null.
 */
export interface Observation {
  id: string;
  kind: "vital" | "medication_given" | "medication_ordered" | "lab_line";
  label: "bp" | "pulse" | "temp" | "spo2" | "respRate" | "rbs" | null;
  value: string;
  numbers: number[];
  unit: string | null;
  at: {
    date: string | null;      // YYYY-MM-DD, null when the record gave no usable date
    time: string | null;      // HH:MM, 24 hour
    dateText: string | null;  // the date as written
    certainty: "exact" | "date_only" | "unknown";
    from: "line" | "line+nearby" | "nearby"; // "nearby" = taken from an earlier line
  };
  shift: "Morning" | "Afternoon" | "Night/Evening" | null;
  section: string | null;
  source: { line: number; text: string };
}

export interface PatientRecord {
  observations: Observation[];
  coverage: {
    dateOrder?: { found: string; used: string; assumed: boolean; dayFirstEvidence: number; monthFirstEvidence: number; ambiguousDates: number };
    lines: number;
    sections: string[];
    byKind: Record<string, number>;
    byLabel: Record<string, number>;
    undated: number;
    nearbyTime: number;
    vitalLinesSeen: number;
    vitalLinesUnread: number;
    vitalReadingsRejected?: number;
    zeroPlaceholders?: number;
    truncated: boolean;
  };
}

/**
 * One laboratory result, copied from the record exactly as the lab report printed it.
 * Handova never judges a result normal or abnormal: printedRange and printedFlag are present
 * only when the report itself printed them. Pending means not resulted yet.
 */
export interface LabResult {
  id: string;
  test: string;
  value: string;
  unit: string | null;
  status: "result" | "pending" | "text";
  printedRange: string | null;
  printedFlag: string | null;
  at: { date: string | null; time: string | null };
}

/** How the lab reader did. Set by the server. labLikeLinesNotRead counts lines that look like results but were not read. */
export interface LabsCoverage {
  cards: number;
  cardsWithoutDate: number;
  results: number;
  pending: number;
  withPrintedRange: number;
  withoutPrintedRange: number;
  unpairedLines: number;
  duplicatesDropped: number;
  labLikeLinesNotRead: number;
  truncated: boolean;
}

/** How much of the record the reader cut before building the summary text. Set by the server. */
export interface ReadingCoverage {
  rawChars: number;
  charsUsed: number;
  charsCut: number;
  linesMatched: number;
  linesKept: number;
  linesDropped: number;
  cut: boolean;
}

/**
 * A single inpatient on the ward during the shift.
 * This maps directly to one "INPATIENT N" block in the final report.
 */
export interface Patient {
  id: number;
  name: string;
  age: string;
  gender: Gender;
  ward: string;
  bedNumber: string;
  admissionDate: string;
  dischargeDate: string;
  initialDiagnosis: string;
  currentDiagnosis: string;
  investigation: string;

  // Arrival context — drives how the AI opens the nurse's note
  arrivalType: ArrivalType;
  arrivalFrom: string;   // populated when arrivalType === "Transfer in"
  arrivalOther: string;  // populated when arrivalType === "Other"

  // Doctor's ward round plan — if provided, woven into the narrative
  doctorsPlan: string;

  // Raw nurse input — the source of truth for AI generation
  nursesNoteRaw: string;

  // Filtered EMR clinical text from PDF upload — passed into AI prompt for rich note generation
  emrClinicalText?: string;

  // Time-stamped readings from the EMR (see PatientRecord). Kept on the device with the patient.
  record?: PatientRecord;

  // AI-generated shift assessment questions — generated automatically after EMR upload.
  // Each question is specific to this patient's clinical picture.
  // Nurse answers by voice or text. Answers are injected into the generation prompt
  // as primary shift-specific evidence alongside emrClinicalText and nursesNoteRaw.
  shiftQuestions: ShiftQuestion[];

  // True while /api/generate-questions is in flight
  questionsLoading: boolean;

  // AI-generated output — editable by nurse before copying
  nursesNoteGenerated: string;

  fluid: string;
  medsAdministered: string;
  vitals: VitalSigns;
  conditionAtReport: ConditionAtReport;

  // UI state — not part of the report, just for rendering
  isGenerating: boolean;
  noteReady: boolean;
}

// ─── REPORT ──────────────────────────────────────────────────────────────────

/**
 * The assembled shift report ready for copy-paste into the HMS.
 * This is the final output of the entire app.
 */
export interface ShiftReport {
  header: ShiftHeader;
  patients: Patient[];
  generatedAt: Date;
}

// ─── API ─────────────────────────────────────────────────────────────────────

export interface GenerateRequest {
  messages: Array<{ role: "user" | "assistant"; content: string }>;
}

export interface GenerateResponse {
  choices: Array<{
    message: { content: string; role: string };
    finish_reason: string;
  }>;
}

export interface ApiError {
  error: string;
}
