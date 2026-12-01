/**
 * Whether the app shows the AI's own severity and urgency ratings (CRITICAL, HIGH, WATCH,
 * urgent, soon) to nurses.
 *
 * Off on purpose. These ratings are the AI's judgement, not a hospital rule, and a red
 * CRITICAL badge reads as an alarm. Escalation thresholds are to come from hospital
 * clinical leadership. Turn this on only after leadership has approved how the ratings
 * are decided.
 *
 * The server still sends the ratings; only the display is switched off.
 */
export const SHOW_AI_RATINGS = false;
