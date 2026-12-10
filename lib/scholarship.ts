// =============================================================================
// Scholarship students (both wings). A student marked `scholarship: true` on
// their users doc still gets a due every month, but each due is marked Covered
// instead of paid (see below). They stay on every roster and on the Finance
// list (with a "Scholarship" tag), but every income figure — Collected,
// Overdue, collection %, revenue KPIs, Founder metrics — leaves them out.
// Set on the student profile (Scholarship Scheme card).
// =============================================================================

export function isScholarship(student: object | null | undefined): boolean {
  return (student as { scholarship?: unknown } | null | undefined)?.scholarship === true;
}

/** uids of scholarship students among Firestore user docs ({ id } or { uid }). */
export function scholarshipUids(docs: Iterable<object>): Set<string> {
  const out = new Set<string>();
  for (const d of docs) {
    if (!isScholarship(d)) continue;
    const r = d as { id?: unknown; uid?: unknown };
    const uid = typeof r.uid === "string" && r.uid ? r.uid : typeof r.id === "string" ? r.id : "";
    if (uid) out.add(uid);
  }
  return out;
}

/** Drops a scholarship student's transactions from income maths. */
export function withoutScholarshipTx<T extends object>(txs: T[], scholars: Set<string>): T[] {
  if (scholars.size === 0) return txs;
  return txs.filter(t => !scholars.has(String((t as { studentUid?: unknown }).studentUid ?? "")));
}

// ─── "Covered" dues ──────────────────────────────────────────────────────────
// Scholarship students are still billed every month (Mark Due as usual). Instead
// of a payment, their due is marked Covered: the fee_due is waived through
// waiveFeeDue with coveredBy "scholarship". No money is received, so it never
// reaches Collected / revenue, and the waived part stops counting as owed.

export const SCHOLARSHIP_COVER = "scholarship";
export const SCHOLARSHIP_COVER_REASON = "Covered by scholarship";

/** A fee_due written off because the scholarship covers it. */
export function isScholarshipCovered(tx: object): boolean {
  const t = tx as { type?: unknown; status?: unknown; coveredBy?: unknown };
  return t.type === "fee_due" && t.status === "waived" && t.coveredBy === SCHOLARSHIP_COVER;
}
