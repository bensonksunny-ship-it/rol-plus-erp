// =============================================================================
// Student breaks: at most 3 months at a time (both wings, since 2026-12-10).
//
// A break runs from breakStartDate to breakEndDate (both inclusive). It ends
//   • on its own once breakEndDate has passed (expireEndedBreaks),
//   • when the student is marked Present in any attendance screen
//     (saveCentreAttendance), or
//   • by hand with End Break.
// Pure date helpers only — the writes live in services/student/break.service.
// =============================================================================

export const MAX_BREAK_MONTHS = 3;
export type BreakMonths = 1 | 2 | 3;

/** Local YYYY-MM-DD (IST-safe). */
export function todayYmd(): string {
  const d = new Date();
  return ymd(d);
}

function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Last day of a break of `months` starting `start`: the day before the same
 * date `months` later (10 Dec + 1 month → 9 Jan). Capped at 3 months; a date
 * that doesn't exist (31 Jan + 1 month) rolls back to the month's last day.
 */
export function breakEndDate(start: string, months: number): string {
  const n = Math.min(Math.max(Math.round(months) || 1, 1), MAX_BREAK_MONTHS);
  const [y, m, d] = start.split("-").map(Number);
  const lastOfTarget = new Date(y, m - 1 + n + 1, 0).getDate();
  const end = new Date(y, m - 1 + n, Math.min(d, lastOfTarget));
  end.setDate(end.getDate() - 1);
  return ymd(end);
}

/** The latest end date a break starting `start` may have (3 months). */
export function maxBreakEnd(start: string): string {
  return breakEndDate(start, MAX_BREAK_MONTHS);
}

/** End date to enforce for a student record: its own (capped), else start + 3 months. */
export function effectiveBreakEnd(rec: { breakStartDate?: unknown; breakEndDate?: unknown }): string | null {
  const start = typeof rec.breakStartDate === "string" && rec.breakStartDate ? rec.breakStartDate : "";
  const own   = typeof rec.breakEndDate === "string" && rec.breakEndDate ? rec.breakEndDate : "";
  if (!start) return own || null;
  const cap = maxBreakEnd(start);
  return own && own < cap ? own : cap;
}

/** "9 Jan 2027" */
export function fmtBreakDate(date: string): string {
  const d = new Date(`${date}T00:00:00`);
  return isNaN(d.getTime()) ? date : d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
}
