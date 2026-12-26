/**
 * Lab results the app read from the record.
 *
 * Why this exists: a lab the reader misses is invisible, and "not shown" looks like "not done".
 * This list shows exactly what was read, so the nurse can see a miss at once.
 *
 * Rules: values, units and reference ranges are shown as the lab report printed them. Handova does not
 * judge a result normal or abnormal. A flag is shown only when the report printed one. Pending is
 * never shown as a value. A date is shown only when the report printed one.
 */
import type { LabResult, LabsCoverage, ReadingCoverage } from "../types";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-17" -> "17 Dec 2026". Plain string work, so no time zone can shift the day. */
export function formatLabDate(date: string | null): string {
  const m = date ? date.match(/^(\d{4})-(\d{2})-(\d{2})$/) : null;
  if (!m) return "Date not printed";
  const month = MONTHS[Number(m[2]) - 1];
  return month ? `${Number(m[3])} ${month} ${m[1]}` : "Date not printed";
}

/** Groups labs that share a date and time, keeping the order they came in (newest first). */
export function groupLabs(labs: LabResult[]): Array<{ key: string; heading: string; labs: LabResult[] }> {
  const groups: Array<{ key: string; heading: string; labs: LabResult[] }> = [];
  for (const lab of labs) {
    const key = `${lab.at.date || ""}|${lab.at.time || ""}`;
    let g = groups.find((x) => x.key === key);
    if (!g) {
      const day = formatLabDate(lab.at.date);
      g = { key, heading: lab.at.date && lab.at.time ? `${day}, ${lab.at.time}` : day, labs: [] };
      groups.push(g);
    }
    g.labs.push(lab);
  }
  return groups;
}

/** Shown when the reader cut the record before building the summary text. Unknown is never normal. */
export function ReadingCutNotice({ reading }: { reading?: ReadingCoverage }) {
  if (!reading || !reading.cut) return null;
  const parts: string[] = [];
  if (reading.linesDropped > 0) parts.push(`${reading.linesDropped.toLocaleString()} relevant lines were left out of the summary (${reading.linesKept.toLocaleString()} of ${reading.linesMatched.toLocaleString()} kept)`);
  if (reading.charsCut > 0) parts.push(`the last ${reading.charsCut.toLocaleString()} characters of the record (of ${reading.rawChars.toLocaleString()}) were not read for the summary`);
  return (
    <div role="alert" className="rounded-xl border border-orange-300 bg-orange-50 px-4 py-3">
      <p className="text-xs font-bold text-orange-800">The record was cut when it was read</p>
      <p className="text-xs text-orange-900 mt-0.5">
        {parts.join(", and ")}. Lab results are read from the whole record, but anything else missing here is unknown, not normal. Check the full record yourself.
      </p>
    </div>
  );
}

export function LabResultsPanel({ labs, coverage, reading }: { labs?: LabResult[]; coverage?: LabsCoverage; reading?: ReadingCoverage }) {
  // Typed text, or a record saved before labs were read: nothing to show, and nothing is claimed.
  if (!labs) return <ReadingCutNotice reading={reading} />;

  const pending = labs.filter((l) => l.status === "pending").length;
  const groups = groupLabs(labs);
  const notRead = coverage?.labLikeLinesNotRead || 0;

  return (
    <div className="space-y-2">
      <ReadingCutNotice reading={reading} />
      <details className="rounded-xl border border-slate-200 bg-white">
        <summary className="cursor-pointer px-3 py-2.5 text-xs font-bold text-slate-800">
          Lab results the app read: {labs.length}
          {pending > 0 ? ` (${pending} pending)` : ""}
        </summary>
        <div className="px-3 pb-3 space-y-3">
          {labs.length === 0 && (
            <p className="text-xs text-slate-700">
              No lab results were read from this record. That does not mean none were done. Check the lab section of the record yourself.
            </p>
          )}
          {groups.map((g) => (
            <div key={g.key}>
              <p className="text-[11px] font-semibold text-slate-500 mb-1">{g.heading}</p>
              <ul className="divide-y divide-slate-100 rounded-lg border border-slate-100">
                {g.labs.map((l) => (
                  <li key={l.id} className="px-2.5 py-1.5 text-xs">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                      <span className="font-semibold text-slate-800">{l.test}</span>
                      {l.status === "pending" ? (
                        <span className="font-semibold text-orange-700">Pending, no result yet</span>
                      ) : (
                        <span className="text-slate-900">
                          <span className="font-bold">{l.value}</span>
                          {l.unit ? ` ${l.unit}` : ""}
                          {l.printedFlag ? <span className="ml-2 font-semibold text-orange-700">Lab flag: {l.printedFlag}</span> : null}
                        </span>
                      )}
                    </div>
                    {l.status !== "pending" && (
                      <p className="text-[11px] text-slate-500">{l.printedRange ? `Range printed by the lab: ${l.printedRange}` : "No range printed"}</p>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {notRead > 0 && (
            <p role="alert" className="text-xs text-orange-900">
              {notRead} {notRead === 1 ? "line looks" : "lines look"} like lab results but could not be read. Check the full record.
            </p>
          )}
          {coverage?.truncated && (
            <p role="alert" className="text-xs text-orange-900">More lab results were found than can be listed. Check the full record.</p>
          )}
          <p className="text-[11px] text-slate-500">
            Shown exactly as the lab printed them. Handova does not judge a result normal or abnormal. A test that is not listed was not read: it is unknown, not normal.
          </p>
        </div>
      </details>
    </div>
  );
}
