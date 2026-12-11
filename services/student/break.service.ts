// =============================================================================
// Student break: request / approve / reject.
//
// Same shape as deactivation.service.ts, and the same people approve
// (canApproveDeactivation: ROL+ → Admin / Founder; School of Music → Chief
// Teacher / Director / Admin / Founder). Writes the fields the Students page,
// Attendance and Registry already read:
//   • break_requested — still attends and stays on rosters until approved
//   • on_break        — drops off rosters; Attendance shows Break from
//                       breakStartDate
// The Students page has its own inline copy of these writes (BreakRequestModal);
// they produce identical documents.
// =============================================================================

import { collection, doc, getDocs, query, serverTimestamp, updateDoc, where } from "firebase/firestore";
import { breakEndDate, effectiveBreakEnd, MAX_BREAK_MONTHS, todayYmd, type BreakMonths } from "@/lib/studentBreak";
import { invalidateStudentViews } from "@/lib/dataCache";
import { db } from "@/services/firebase/firebase";
import { logAction } from "@/services/audit/audit.service";
import { ROLES } from "@/config/constants";
import { canApproveDeactivation, type Actor } from "@/services/student/deactivation.service";
import type { Role } from "@/types";

export const BREAK_REQUESTED = "break_requested";
export const ON_BREAK = "on_break";

export const canApproveBreak = canApproveDeactivation;

const asRole = (r: Actor["role"]) => (r ?? ROLES.TEACHER) as Role;

/** Local YYYY-MM-DD (IST-safe), the default break start. */
export function todayLocal(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Ask for a break; an approver confirms it later. */
export async function requestStudentBreak(studentUid: string, by: Actor, reason: string): Promise<void> {
  await updateDoc(doc(db, "users", studentUid), {
    status:              BREAK_REQUESTED,
    studentStatus:       BREAK_REQUESTED,
    breakApprovalStatus: "pending",
    breakRequestedBy:    by.uid,
    breakRequestedByName: by.name ?? null,
    breakRequestedAt:    new Date().toISOString(),
    breakReason:         reason.trim(),
    updatedAt:           serverTimestamp(),
  });
  logAction({ action: "BREAK_REQUESTED", initiatorId: by.uid, initiatorRole: asRole(by.role),
    approverId: null, approverRole: null, reason: reason.trim(), metadata: { studentId: studentUid } });
}

/**
 * Put a student on break: confirms a pending request, or applies one directly
 * (pass `reason` when there was no request).
 */
export async function approveStudentBreak(
  studentUid: string, by: Actor, opts: { startDate?: string; reason?: string; requestedBy?: string | null } = {},
): Promise<string> {
  if (!canApproveBreak(by.role as string, by.wing)) throw new Error("You can't approve a break for this student.");
  const startDate = opts.startDate || todayLocal();
  await updateDoc(doc(db, "users", studentUid), {
    status:              ON_BREAK,
    studentStatus:       ON_BREAK,
    onBreak:             true,
    breakApprovalStatus: "approved",
    breakStartDate:      startDate,
    // Every break is at most 3 months; it ends on its own after that.
    breakEndDate:        breakEndDate(startDate, MAX_BREAK_MONTHS),
    breakMonths:         MAX_BREAK_MONTHS,
    breakApprovedBy:     by.uid,
    breakApprovedAt:     new Date().toISOString(),
    ...(opts.reason ? { breakReason: opts.reason.trim(), breakRequestedBy: by.uid, breakRequestedAt: new Date().toISOString() } : {}),
    updatedAt:           serverTimestamp(),
  });
  logAction({ action: "BREAK_APPROVED", initiatorId: opts.requestedBy || by.uid, initiatorRole: asRole(opts.requestedBy ? ROLES.TEACHER : by.role),
    approverId: by.uid, approverRole: asRole(by.role), reason: opts.reason?.trim() || null,
    metadata: { studentId: studentUid, breakStartDate: startDate } });
  return startDate;
}

// ─── Direct breaks (1–3 months) and returns ──────────────────────────────────

/**
 * Put a student on break now for 1, 2 or 3 months — no approval step. Any
 * staff member who can mark attendance may do this (user decision 2026-12-10).
 */
export async function startStudentBreak(
  studentUid: string, by: Actor,
  opts: {
    months: BreakMonths; startDate?: string; reason?: string; studentName?: string;
    /** Exact last day picked on the calendar — capped at 3 months from the start. */
    endDate?: string;
    /** Scheduled classes the break covers (from the calendar). */
    classCount?: number;
  },
): Promise<{ startDate: string; endDate: string }> {
  const months    = Math.min(Math.max(opts.months, 1), MAX_BREAK_MONTHS) as BreakMonths;
  const startDate = opts.startDate || todayYmd();
  const cap       = breakEndDate(startDate, MAX_BREAK_MONTHS);
  const endDate   = opts.endDate && opts.endDate >= startDate
    ? (opts.endDate < cap ? opts.endDate : cap)
    : breakEndDate(startDate, months);
  const reason    = (opts.reason ?? "").trim();
  await updateDoc(doc(db, "users", studentUid), {
    status:              ON_BREAK,
    studentStatus:       ON_BREAK,
    onBreak:             true,
    breakApprovalStatus: "approved",
    breakStartDate:      startDate,
    breakEndDate:        endDate,
    breakMonths:         months,
    breakClassCount:     opts.classCount ?? null,
    breakReason:         reason || null,
    breakRequestedBy:    by.uid,
    breakRequestedByName: by.name ?? null,
    breakRequestedAt:    new Date().toISOString(),
    breakApprovedBy:     by.uid,
    breakApprovedAt:     new Date().toISOString(),
    breakEndedAt:        null,
    breakEndedHow:       null,
    updatedAt:           serverTimestamp(),
  });
  invalidateStudentViews();
  logAction({ action: "BREAK_STARTED", initiatorId: by.uid, initiatorRole: asRole(by.role),
    approverId: by.uid, approverRole: asRole(by.role), reason: reason || null,
    metadata: { studentId: studentUid, studentName: opts.studentName ?? null, breakStartDate: startDate, breakEndDate: endDate, breakMonths: months, breakClassCount: opts.classCount ?? null } });
  return { startDate, endDate };
}

export type BreakEndHow = "returned" | "ended" | "expired";

/**
 * End a break: the student is active again. "returned" = marked Present,
 * "ended" = End Break pressed, "expired" = the end date passed.
 * The dates are kept as lastBreak* for the record.
 */
export async function endStudentBreak(
  studentUid: string, how: BreakEndHow, by: { uid: string; role?: string | null } | null,
  rec?: { breakStartDate?: unknown; breakEndDate?: unknown },
): Promise<void> {
  await updateDoc(doc(db, "users", studentUid), {
    status:              "active",
    studentStatus:       "active",
    onBreak:             false,
    breakEndedAt:        new Date().toISOString(),
    breakEndedHow:       how,
    breakEndedBy:        by?.uid ?? null,
    lastBreakStartDate:  (rec?.breakStartDate as string | undefined) ?? null,
    lastBreakEndDate:    (rec?.breakEndDate as string | undefined) ?? null,
    breakStartDate:      null,
    breakEndDate:        null,
    breakClassCount:     null,
    breakApprovalStatus: null,
    breakRequestedBy:    null,
    breakRequestedAt:    null,
    updatedAt:           serverTimestamp(),
  });
  invalidateStudentViews();
  logAction({ action: how === "expired" ? "BREAK_EXPIRED" : how === "returned" ? "BREAK_RETURNED" : "BREAK_ENDED",
    initiatorId: by?.uid ?? "system", initiatorRole: asRole((by?.role ?? ROLES.TEACHER) as Actor["role"]),
    approverId: null, approverRole: null, reason: null, metadata: { studentId: studentUid } });
}

/** Ends every break whose end date (or 3-month cap) has passed. Returns how many. */
export async function expireEndedBreaks(by: { uid: string; role?: string | null } | null): Promise<number> {
  const today = todayYmd();
  const snap = await getDocs(query(collection(db, "users"), where("status", "==", ON_BREAK)));
  const due = snap.docs.filter(d => {
    const end = effectiveBreakEnd(d.data());
    return !!end && end < today;
  });
  await Promise.all(due.map(d => endStudentBreak(d.id, "expired", by, d.data()).catch(err =>
    console.warn("[break] could not end expired break", d.id, err))));
  return due.length;
}

/** Turn a break request down; the student stays active. */
export async function rejectStudentBreak(studentUid: string, by: Actor): Promise<void> {
  if (!canApproveBreak(by.role as string, by.wing)) throw new Error("You can't reject a break for this student.");
  await updateDoc(doc(db, "users", studentUid), {
    status:              "active",
    studentStatus:       "active",
    breakApprovalStatus: "rejected",
    breakRequestedBy:    null,
    breakRequestedAt:    null,
    breakStartDate:      null,
    breakReason:         null,
    updatedAt:           serverTimestamp(),
  });
  logAction({ action: "BREAK_REJECTED", initiatorId: by.uid, initiatorRole: asRole(by.role),
    approverId: by.uid, approverRole: asRole(by.role), reason: null, metadata: { studentId: studentUid } });
}
