/**
 * api/_assessmentSafety.js
 *
 * Checks every assessment question the AI proposes before a nurse sees it.
 * The cards only ASK what to check or report. They never say what a value means, so a question that
 * carries a threshold, a normal range, a dose or an instruction is dropped, not softened.
 */

export const MAX_QUESTIONS = 6;
const MIN_Q = 8;
const MAX_Q = 200;
const MAX_WHY = 200;

// "below 90", "less than 30", "> 100", "at least 2": a comparison straight before a number is a threshold.
// ("over the last 2 hours" is a time window, not a threshold, and is allowed.)
const COMPARISON = new RegExp(
  String.raw`([<>≥≤]\s*\d|\b(below|above|under|over|less than|more than|greater than|lower than|higher than|at least|at most|exceed(?:s|ing)?|fewer than)\s+(?:a |an |the )?\d)`,
  "i",
);
// A number with a unit is a value or a limit, not a question about what to check.
const NUMBER_UNIT = new RegExp(
  String.raw`\d\s*(mmhg|mm hg|bpm|mg|mcg|µg|ml|mls|l/min|litres?|°c|°f|mmol|mol|g/dl|g/l|iu|units?|kg|g(?![a-z/])|grams?|l(?![a-z/])|%|per ?cent|breaths|beats)`,
  "i",
);
const RANGE_WORDS = /\b(normal range|within normal|normal limits|target range|target of|threshold|cut-?off|reference range|should be|must be|ideal|goal of)\b/i;
// The cards ask. They do not tell the nurse to give, start, stop or change treatment.
const INSTRUCTIONS = /\b(give|administer|start|stop|increase|decrease|titrate|prescribe|dose|dosage|bolus|commence|discontinue)\b/i;

/** A comparison next to a number, or a normal range / target: a limit the app must never set. */
export function hasThreshold(text) {
  return typeof text === "string" && (COMPARISON.test(text) || RANGE_WORDS.test(text));
}

/** A number with a unit: a dose, a volume or a limit. */
export function hasNumberUnit(text) {
  return typeof text === "string" && NUMBER_UNIT.test(text);
}

// "the start of the shift" is a time, not an instruction to start a treatment.
const TIME_PHRASE = /\b(?:the )?(?:start|beginning) of (?:the |this |her |his )?(?:shift|day|night|admission|stay)\b/gi;

export function isSafeAssessmentText(text) {
  return (
    typeof text === "string" && !COMPARISON.test(text) && !NUMBER_UNIT.test(text) && !RANGE_WORDS.test(text) &&
    !INSTRUCTIONS.test(text.replace(TIME_PHRASE, ""))
  );
}

/** Keeps only safe, well-formed questions. Returns them numbered, and how many were dropped. */
export function normalizeAssessmentQuestions(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const questions = [];
  let dropped = 0;

  for (const item of list) {
    const question = typeof item?.question === "string" ? item.question.trim() : "";
    const why = typeof item?.why === "string" ? item.why.trim() : "";
    const key = question.toLowerCase().replace(/\s+/g, " ");
    const ok =
      question.length >= MIN_Q && question.length <= MAX_Q && question.endsWith("?") &&
      why.length <= MAX_WHY &&
      isSafeAssessmentText(question) && isSafeAssessmentText(why) &&
      !seen.has(key);
    if (!ok) { dropped++; continue; }
    if (questions.length >= MAX_QUESTIONS) { dropped++; continue; }
    seen.add(key);
    questions.push({
      id: `q${questions.length + 1}`,
      question,
      why,
      kind: item.kind === "vital" ? "vital" : "assessment",
    });
  }
  return { questions, dropped };
}
