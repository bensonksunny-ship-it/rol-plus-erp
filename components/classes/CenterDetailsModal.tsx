"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  getLessonsForStudent, getProgressByStudent, calcOverallPercent,
} from "@/services/lesson/lesson.service";
import type { StudentLessonProgress } from "@/types/lesson";
import type { Transaction } from "@/types/finance";
import { arrayRemove, arrayUnion, collection, doc, getDoc, getDocs, increment, query, serverTimestamp, updateDoc, where } from "firebase/firestore";
import { useAuth } from "@/hooks/useAuth";
import { logAction } from "@/services/audit/audit.service";
import { invalidateStudentViews } from "@/lib/dataCache";
import { ROLES } from "@/config/constants";
import type { Role } from "@/types";
import { db } from "@/services/firebase/firebase";
import { StudentSyllabusContent } from "@/app/dashboard/student-syllabus/[studentId]/_shared";
import {
  DiagnosticModal, FeeHistoryTable, FEE_TONE, feeMonthRows, inr, loadTransactionsFor, monthLabel,
} from "@/components/classes/studentPanels";

export interface CenterDetailsStudent {
  uid: string; name: string; course: string; status: string;
  /** Monthly fee (₹) from the student record; 0/undefined = not set. */
  monthlyFee?: number;
  scholarship?: boolean;
}
export interface CenterDetailsSlot { name: string; days: string; time: string }

type Tab = "general" | "academic" | "finance";

/** General tab: profile + cumulative attendance at this centre. */
interface GeneralRow {
  admissionNo: string; joined: string; attended: number; missed: number; onBreak: number;
  /** Absents in a row, newest first (Break / cancelled classes skipped, Present stops it). */
  absentStreak: number;
  phones: { label: string; number: string }[];
  lastFollowUp: { at: string; reason: string } | null;
}

/** More than this many absences in a row → Remove Student shows. */
const REMOVE_AFTER_ABSENCES = 10;
const FOLLOW_UP_REASONS = ["Irregular attendance", "Parent contacted", "Callback scheduled", "Other"] as const;

const PHONE_FIELDS: [string, string][] = [
  ["phone", "Phone"], ["parentPhone", "Parent"], ["guardianPhone", "Guardian"], ["fatherPhone", "Father"],
  ["motherPhone", "Mother"], ["alternatePhone", "Alternate"], ["mobile", "Mobile"], ["whatsapp", "WhatsApp"],
];
function phonesOf(u: Record<string, unknown>): { label: string; number: string }[] {
  const seen = new Set<string>();
  const out: { label: string; number: string }[] = [];
  for (const [k, label] of PHONE_FIELDS) {
    const digits = String(u[k] ?? "").replace(/\D/g, "");
    if (digits.length < 10) continue;
    const ten = digits.slice(-10);
    if (seen.has(ten)) continue;
    seen.add(ten);
    out.push({ label, number: ten });
  }
  return out;
}

/** "Joined 12 Aug 2026 · 4 mos" */
function joinedText(iso: string): string {
  if (!iso) return "Joining date not set";
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00` : iso);
  if (isNaN(d.getTime())) return "Joining date not set";
  const now = new Date();
  const months = (now.getFullYear() - d.getFullYear()) * 12 + now.getMonth() - d.getMonth() - (now.getDate() < d.getDate() ? 1 : 0);
  const span = months >= 12
    ? `${Math.floor(months / 12)} yr${months >= 24 ? "s" : ""}${months % 12 ? ` ${months % 12} mo${months % 12 > 1 ? "s" : ""}` : ""}`
    : months >= 1 ? `${months} mo${months > 1 ? "s" : ""}` : "< 1 mo";
  return `Joined ${d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })} · ${span}`;
}
const toIso = (v: unknown): string => {
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && "toDate" in v && typeof (v as { toDate: unknown }).toDate === "function") return (v as { toDate: () => Date }).toDate().toISOString();
  return "";
};

/**
 * Centre details pop-up for My Classes. One roster, three views:
 *  - Attendance: the page's live marking panel (date strip, Present/Absent/Break).
 *  - Academic:   course, syllabus progress, Quest + Diagnostic.
 *  - Finance:    monthly fee, this month's status, last 3 months on click.
 * Each student appears once per view. Leadership / teachers also get Edit Center.
 */
export default function CenterDetailsModal({
  centreId, name, batchName, wingLabel, wingTone, slots, teacher, students, studentsLoading,
  editHref, onClose, onEditCentre, onRosterChanged,
}: {
  centreId:        string;
  name:            string;
  batchName?:      string;
  wingLabel:       string;
  wingTone:        "rol" | "som";
  slots:           CenterDetailsSlot[];
  teacher?:        string;
  students:        CenterDetailsStudent[];
  studentsLoading: boolean;
  /** Past scheduled class dates, most recent first (kept for callers; unused here). */
  recentDates?:    string[];
  /** Where leadership edits the centre (schedule, students); null hides it. */
  editHref:        string | null;
  /** In-place Edit Center pop-up; shown instead of editHref when set. */
  onEditCentre?:   () => void;
  onClose:          () => void;
  /** A student was removed here — reload the roster. */
  onRosterChanged?: () => void;
  onViewStudents?:  () => void;
  onMarkAttendance?: () => void;
  /** Not shown any more — attendance is marked from the Attendance page / Faculty Suite (2026-12-11). */
  attendancePanel?: React.ReactNode;
}) {
  const [tab, setTab] = useState<Tab>("general");
  const { user: me, role: myRole } = useAuth();
  const [callFor,   setCallFor]   = useState<string | null>(null);           // uid with the number list open
  const [fuFor,     setFuFor]     = useState<{ uid: string; name: string } | null>(null);
  const [fuReason,  setFuReason]  = useState<string>(FOLLOW_UP_REASONS[0]);
  const [fuNote,    setFuNote]    = useState("");
  const [fuSaving,  setFuSaving]  = useState(false);
  const [rmFor,     setRmFor]     = useState<{ uid: string; name: string } | null>(null);
  const [rmSaving,  setRmSaving]  = useState(false);
  const [actErr,    setActErr]    = useState("");
  const [questFor, setQuestFor] = useState<{ uid: string; name: string } | null>(null);
  const [diagFor,  setDiagFor]  = useState<{ uid: string; name: string } | null>(null);
  const [feeOpen,  setFeeOpen]  = useState<string | null>(null);
  // Bumped when the Quest window closes, so progress reloads after changes there.
  const [questClosedAt, setQuestClosedAt] = useState(0);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (questFor) setQuestFor(null);
      else if (diagFor) setDiagFor(null);
      else if (fuFor) setFuFor(null);
      else if (rmFor) setRmFor(null);
      else if (callFor) setCallFor(null);
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, questFor, diagFor, fuFor, rmFor, callFor]);

  const rosterKey = students.map(s => s.uid).join(",");

  // ── General: admission no., joining date + attendance totals at this centre ──
  const [general, setGeneral] = useState<Record<string, GeneralRow> | null>(null);
  /** What the totals cover: first recorded class date + number of class dates on record. */
  const [recorded, setRecorded] = useState<{ from: string; classes: number } | null>(null);
  const loadedKey = useRef<Record<"general" | "academic" | "finance", string>>({ general: "", academic: "", finance: "" });
  useEffect(() => {
    if (tab !== "general" || studentsLoading || loadedKey.current.general === rosterKey) return;
    loadedKey.current.general = rosterKey;
    const uids = rosterKey ? rosterKey.split(",") : [];
    let off = false, done = false;
    setGeneral(null);
    (async () => {
      const [userSnaps, attSnap] = await Promise.all([
        Promise.all(uids.map(uid => getDoc(doc(db, "users", uid)).catch(() => null))),
        getDocs(query(collection(db, "attendance"), where("centerId", "==", centreId))).catch(() => null),
      ]);
      const counts = new Map<string, { a: number; m: number; b: number }>();
      const byStudent = new Map<string, { date: string; status: string }[]>();
      attSnap?.docs.forEach(d => {
        const r = d.data();
        const uid = String(r.studentUid ?? "");
        if (!uid) return;
        const c = counts.get(uid) ?? { a: 0, m: 0, b: 0 };
        if (r.status === "present") c.a++;
        else if (r.status === "absent") c.m++;
        else if (r.status === "break") c.b++;
        counts.set(uid, c);
        const list = byStudent.get(uid) ?? [];
        list.push({ date: String(r.date ?? ""), status: String(r.status ?? "") });
        byStudent.set(uid, list);
      });
      const classDates = new Set<string>();
      attSnap?.docs.forEach(d => { const dt = String(d.data().date ?? ""); if (dt) classDates.add(dt); });
      const firstDate = [...classDates].sort()[0] ?? "";
      const streakOf = (uid: string) => {
        let n = 0;
        for (const r of (byStudent.get(uid) ?? []).sort((x, y) => y.date.localeCompare(x.date))) {
          if (r.status === "absent") n++;
          else if (r.status === "present") break;
          // break / cancelled classes neither count nor end the run
        }
        return n;
      };
      const out: Record<string, GeneralRow> = {};
      uids.forEach((uid, i) => {
        const u = userSnaps[i]?.exists() ? userSnaps[i]!.data() : {};
        const c = counts.get(uid) ?? { a: 0, m: 0, b: 0 };
        out[uid] = {
          admissionNo: String(u.admissionNumber ?? u.admissionNo ?? ""),
          joined: toIso(u.admissionDate) || toIso(u.enrolledAt) || toIso(u.createdAt),
          attended: c.a, missed: c.m, onBreak: c.b,
          absentStreak: streakOf(uid),
          phones: phonesOf(u),
          lastFollowUp: typeof u.lastFollowUpAt === "string"
            ? { at: u.lastFollowUpAt, reason: String(u.lastFollowUpReason ?? "") } : null,
        };
      });
      done = true;
      if (!off) { setGeneral(out); setRecorded(firstDate ? { from: firstDate, classes: classDates.size } : null); }
    })();
    return () => { off = true; if (!done) loadedKey.current.general = ""; };
  }, [tab, rosterKey, studentsLoading, centreId]);

  // ── General actions: follow-up log + remove after 10+ absences in a row ──
  async function saveFollowUp() {
    if (!fuFor) return;
    setFuSaving(true); setActErr("");
    const entry = { at: new Date().toISOString(), reason: fuReason, note: fuNote.trim(), by: me?.uid ?? "", byName: me?.displayName ?? null, centreId };
    try {
      await updateDoc(doc(db, "users", fuFor.uid), {
        followUps: arrayUnion(entry), followUpCount: increment(1),
        lastFollowUpAt: entry.at, lastFollowUpReason: entry.reason, updatedAt: serverTimestamp(),
      });
      logAction({ action: "STUDENT_FOLLOW_UP", initiatorId: me?.uid ?? "", initiatorRole: (myRole ?? ROLES.TEACHER) as Role,
        approverId: null, approverRole: null, reason: entry.note || entry.reason,
        metadata: { studentId: fuFor.uid, studentName: fuFor.name, centreId, reason: entry.reason } });
      setGeneral(g => g && g[fuFor.uid] ? { ...g, [fuFor.uid]: { ...g[fuFor.uid], lastFollowUp: { at: entry.at, reason: entry.reason } } } : g);
      invalidateStudentViews();
      setFuFor(null);
    } catch (e) {
      setActErr(e instanceof Error ? e.message : "Could not save the follow-up.");
    } finally {
      setFuSaving(false);
    }
  }

  /** Remove = Inactive at this centre straight away; attendance and fee history stay. */
  async function removeStudent() {
    if (!rmFor) return;
    setRmSaving(true); setActErr("");
    try {
      await updateDoc(doc(db, "users", rmFor.uid), {
        status: "inactive", studentStatus: "inactive",
        inactivatedAt: new Date().toISOString(), inactivatedBy: me?.uid ?? null,
        inactivationReason: `Removed from centre after more than ${REMOVE_AFTER_ABSENCES} absences in a row`,
        updatedAt: serverTimestamp(),
      });
      await updateDoc(doc(db, "centers", centreId), { studentUids: arrayRemove(rmFor.uid), updatedAt: serverTimestamp() });
      logAction({ action: "STUDENT_REMOVED_FROM_CENTRE", initiatorId: me?.uid ?? "", initiatorRole: (myRole ?? ROLES.TEACHER) as Role,
        approverId: null, approverRole: null, reason: "Absent more than 10 classes in a row",
        metadata: { studentId: rmFor.uid, studentName: rmFor.name, centreId } });
      invalidateStudentViews();
      setRmFor(null);
      onRosterChanged?.();
    } catch (e) {
      setActErr(e instanceof Error ? e.message : "Could not remove the student.");
    } finally {
      setRmSaving(false);
    }
  }

  // ── Academic: overall syllabus % per student (loaded when the tab opens) ──
  const [progress, setProgress] = useState<Record<string, number | null> | null>(null);
  useEffect(() => {
    const key = `${rosterKey}|${questClosedAt}`;
    if (tab !== "academic" || studentsLoading || loadedKey.current.academic === key) return;
    loadedKey.current.academic = key;
    const uids = rosterKey ? rosterKey.split(",") : [];
    let off = false, done = false;
    if (progress === null || !questClosedAt) setProgress(null);   // after Quest: refresh in place
    Promise.all(uids.map(async uid => {
      try {
        const [{ lessons }, prog] = await Promise.all([getLessonsForStudent(uid), getProgressByStudent(uid)]);
        const items = lessons.flatMap(l => l.items);
        if (items.length === 0) return [uid, null] as const;
        const pm: Record<string, StudentLessonProgress> = {};
        prog.forEach(p => { pm[p.itemId] = p; });
        return [uid, calcOverallPercent(items, pm)] as const;
      } catch { return [uid, null] as const; }
    })).then(rows => { done = true; if (!off) setProgress(Object.fromEntries(rows)); });
    return () => { off = true; if (!done) loadedKey.current.academic = ""; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, rosterKey, studentsLoading, questClosedAt]);

  // ── Finance: every transaction of the roster (loaded when the tab opens) ──
  const [txMap, setTxMap] = useState<Map<string, Transaction[]> | null>(null);
  const [txErr, setTxErr] = useState("");
  useEffect(() => {
    if (tab !== "finance" || studentsLoading || loadedKey.current.finance === rosterKey) return;
    loadedKey.current.finance = rosterKey;
    const uids = rosterKey ? rosterKey.split(",") : [];
    let off = false, done = false;
    setTxMap(null); setTxErr("");
    loadTransactionsFor(uids)
      .then(m => { done = true; if (!off) setTxMap(m); })
      .catch(e => { done = true; if (!off) setTxErr(e instanceof Error ? e.message : "Could not load fees."); });
    return () => { off = true; if (!done) loadedKey.current.finance = ""; };
  }, [tab, rosterKey, studentsLoading]);

  // ── Styles ────────────────────────────────────────────────────────────────
  const btn = (primary: boolean): React.CSSProperties => ({
    height: 42, padding: "0 18px", borderRadius: 10, fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit",
    whiteSpace: "nowrap", textDecoration: "none", display: "inline-flex", alignItems: "center",
    border: primary ? "none" : "1px solid #e5e7eb", background: primary ? "#4f46e5" : "#fff", color: primary ? "#fff" : "#374151",
  });
  const pillBtn = (tone: "indigo" | "violet"): React.CSSProperties => ({
    height: 36, padding: "0 14px", borderRadius: 999, fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit",
    whiteSpace: "nowrap", display: "inline-flex", alignItems: "center",
    border: `1px solid ${tone === "indigo" ? "#c7d2fe" : "#ddd6fe"}`,
    background: tone === "indigo" ? "#eef2ff" : "#f5f3ff", color: tone === "indigo" ? "#3730a3" : "#6d28d9",
  });
  const section: React.CSSProperties = { fontSize: 13, fontWeight: 800, letterSpacing: "0.07em", textTransform: "uppercase", color: "#6b7280", marginBottom: 10 };
  const row = (i: number): React.CSSProperties => ({ display: "flex", alignItems: "center", gap: 14, padding: "14px 16px", borderTop: i === 0 ? "none" : "1px solid #f1f5f9", flexWrap: "wrap" });
  const avatar: React.CSSProperties = { flexShrink: 0, width: 40, height: 40, borderRadius: 999, background: "#eef2ff", color: "#4338ca", fontSize: 16, fontWeight: 800, display: "inline-flex", alignItems: "center", justifyContent: "center" };
  const nameStyle: React.CSSProperties = { fontSize: 17, fontWeight: 600, color: "#111827", lineHeight: 1.3 };
  const subStyle: React.CSSProperties = { fontSize: 14, color: "#6b7280", marginTop: 2 };
  const muted: React.CSSProperties = { fontSize: 15, color: "#9ca3af", padding: "8px 2px" };
  const actBtn: React.CSSProperties = { height: 36, padding: "0 16px", borderRadius: 9, border: "1px solid #e5e7eb", background: "#fff", color: "#374151", fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", display: "inline-flex", alignItems: "center" };

  const thisMonth = new Date().toISOString().slice(0, 7);
  const tabs: { key: Tab; label: string }[] = [
    { key: "general",    label: "General" },
    { key: "academic",   label: "Academic" },
    { key: "finance",    label: "Finance" },
  ];

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 950, background: "rgba(15,23,42,0.5)", backdropFilter: "blur(3px)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
      onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={`${name} details`}
        style={{ width: "100%", maxWidth: 880, height: "min(82dvh, 820px)", minHeight: "min(640px, calc(100dvh - 32px))", maxHeight: "calc(100dvh - 32px)", display: "flex", flexDirection: "column", background: "#fff", borderRadius: 18, boxShadow: "0 24px 64px rgba(15,23,42,0.35)", overflow: "hidden" }}>

        {/* Header */}
        <div style={{ flexShrink: 0, padding: "22px 26px 18px", background: "linear-gradient(135deg, #4f46e5 0%, #7c3aed 100%)", color: "#fff" }}>
          <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 26, fontWeight: 800, letterSpacing: "-0.015em", lineHeight: 1.2 }}>{name}</div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 10 }}>
                <span style={{ fontSize: 13, fontWeight: 800, borderRadius: 999, padding: "3px 12px",
                  background: wingTone === "som" ? "#fef3c7" : "#e0f2fe", color: wingTone === "som" ? "#92400e" : "#0369a1" }}>{wingLabel}</span>
                {batchName && <span style={{ fontSize: 13, fontWeight: 700, borderRadius: 999, padding: "3px 12px", background: "rgba(255,255,255,0.2)" }}>{batchName}</span>}
                <span style={{ fontSize: 13, fontWeight: 700, borderRadius: 999, padding: "3px 12px", background: "rgba(255,255,255,0.2)" }}>
                  {studentsLoading ? "…" : `${students.length} student${students.length === 1 ? "" : "s"}`}
                </span>
                {teacher && <span style={{ fontSize: 13, fontWeight: 700, borderRadius: 999, padding: "3px 12px", background: "rgba(255,255,255,0.2)" }}>{teacher}</span>}
              </div>
              {slots.length > 0 && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 10 }}>
                  {slots.map((sl, i) => (
                    <span key={i} style={{ fontSize: 14, fontWeight: 600, borderRadius: 8, padding: "4px 12px", background: "rgba(255,255,255,0.14)", fontVariantNumeric: "tabular-nums" }}>
                      {[sl.name, sl.days, sl.time].filter(Boolean).join(" · ")}
                    </span>
                  ))}
                </div>
              )}
            </div>
            <button type="button" onClick={onClose} aria-label="Close"
              style={{ flexShrink: 0, height: 38, padding: "0 16px", borderRadius: 10, border: "1px solid rgba(255,255,255,0.4)", background: "rgba(255,255,255,0.12)", color: "#fff", fontSize: 14, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
              Close ✕
            </button>
          </div>
        </div>

        {/* Tabs + Edit Center */}
        <div style={{ flexShrink: 0, display: "flex", alignItems: "center", gap: 8, padding: "12px 26px", borderBottom: "1px solid #f1f5f9", flexWrap: "wrap" }}>
          <div role="tablist" aria-label="Centre views" style={{ display: "inline-flex", gap: 4, padding: 4, borderRadius: 12, background: "#f1f5f9" }}>
            {tabs.map(t => {
              const on = tab === t.key;
              return (
                <button key={t.key} type="button" role="tab" aria-selected={on} onClick={() => setTab(t.key)}
                  style={{ height: 38, padding: "0 18px", borderRadius: 9, border: "none", fontSize: 15, fontWeight: on ? 700 : 600, cursor: "pointer", fontFamily: "inherit",
                           background: on ? "#fff" : "transparent", color: on ? "#3730a3" : "#475569", boxShadow: on ? "0 1px 3px rgba(15,23,42,0.12)" : "none" }}>
                  {t.label}
                </button>
              );
            })}
          </div>
          <div style={{ marginLeft: "auto" }}>
            {onEditCentre
              ? <button type="button" style={btn(false)} onClick={onEditCentre}>Edit Center</button>
              : editHref && <Link href={editHref} style={btn(false)}>Edit Center</Link>}
          </div>
        </div>

        <div style={{ padding: "18px 26px 22px", overflowY: "auto", overscrollBehavior: "contain", flex: 1, minHeight: 0 }}>
          <div key={tab} className="rl-fade">
          {/* ── General: profile + cumulative attendance (read-only) ── */}
          {tab === "general" && (
            <div>
              <div style={section}>Students</div>
              {general && (
                <div style={{ fontSize: 13.5, color: "#6b7280", margin: "-4px 0 12px" }}>
                  {recorded
                    ? <>Attendance totals cover every class recorded here since <b style={{ color: "#374151" }}>{new Date(recorded.from + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}</b> ({recorded.classes} class date{recorded.classes === 1 ? "" : "s"}; cancelled classes not counted).</>
                    : "No attendance recorded at this centre yet."}
                </div>
              )}
              {studentsLoading ? <div style={muted}>Loading…</div>
                : students.length === 0 ? <div style={muted}>No active students.</div>
                : (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {students.map(st => {
                    const g = general?.[st.uid];
                    const stat = (label: string, value: number | undefined, fg: string, bg: string) => (
                      <div style={{ minWidth: 86, padding: "8px 12px", borderRadius: 10, background: bg, textAlign: "center" }}>
                        <div style={{ fontSize: 20, fontWeight: 800, color: fg, fontVariantNumeric: "tabular-nums", lineHeight: 1.1 }}>{general ? (value ?? 0) : "…"}</div>
                        <div style={{ fontSize: 11.5, fontWeight: 700, color: fg, opacity: 0.85, textTransform: "uppercase", letterSpacing: "0.05em", marginTop: 2 }}>{label}</div>
                      </div>
                    );
                    return (
                      <div key={st.uid} style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap", padding: "16px 18px", border: "1px solid #eef2f7", borderRadius: 14, background: "#fff" }}>
                        <div style={{ flex: "1 1 240px", minWidth: 0 }}>
                          <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
                            <span style={nameStyle}>{st.name}</span>
                            {g?.admissionNo && <span style={{ fontSize: 13.5, fontWeight: 700, color: "#4338ca", fontVariantNumeric: "tabular-nums" }}>{g.admissionNo}</span>}
                          </div>
                          <div style={{ ...subStyle, fontSize: 14.5, color: "#374151" }}>{st.course || "Course not set"}</div>
                          <div style={subStyle}>{general ? joinedText(g?.joined ?? "") : "…"}</div>
                        </div>
                        <div style={{ display: "flex", gap: 8 }}>
                          {stat("Attended", g?.attended, "#15803d", "#ecfdf5")}
                          {stat("Missed", g?.missed, "#b91c1c", "#fef2f2")}
                          {stat("Break", g?.onBreak, "#0369a1", "#f0f9ff")}
                        </div>
                        {/* Call · Follow up · (10+ absences) Remove Student */}
                        <div style={{ flexBasis: "100%", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", paddingTop: 12, borderTop: "1px solid #f1f5f9", position: "relative" }}>
                          {g && g.phones.length === 1 ? (
                            <a href={`tel:+91${g.phones[0].number}`} style={{ ...actBtn, background: "#16a34a", color: "#fff", border: "none", textDecoration: "none" }}>Call</a>
                          ) : (
                            <button type="button" disabled={!g || g.phones.length === 0} onClick={() => setCallFor(callFor === st.uid ? null : st.uid)}
                              title={g && g.phones.length === 0 ? "No phone number on record" : undefined}
                              style={{ ...actBtn, background: g && g.phones.length ? "#16a34a" : "#f3f4f6", color: g && g.phones.length ? "#fff" : "#9ca3af", border: "none", cursor: g && g.phones.length ? "pointer" : "not-allowed" }}>
                              Call{g && g.phones.length > 1 ? " ▾" : ""}
                            </button>
                          )}
                          <button type="button" onClick={() => { setFuFor({ uid: st.uid, name: st.name }); setFuReason(g && g.absentStreak > 0 ? "Irregular attendance" : FOLLOW_UP_REASONS[0]); setFuNote(""); setActErr(""); }}
                            style={actBtn}>Follow up</button>
                          {g?.lastFollowUp && (
                            <span style={{ fontSize: 12.5, color: "#6b7280" }}>
                              Follow-up logged · {new Date(g.lastFollowUp.at).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}{g.lastFollowUp.reason ? ` · ${g.lastFollowUp.reason}` : ""}
                            </span>
                          )}
                          {g && g.absentStreak > REMOVE_AFTER_ABSENCES && (
                            <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 8 }}>
                              <span style={{ fontSize: 12.5, fontWeight: 700, color: "#b91c1c", background: "#fef2f2", borderRadius: 999, padding: "3px 10px" }}>
                                {g.absentStreak} absences in a row
                              </span>
                              <button type="button" onClick={() => { setRmFor({ uid: st.uid, name: st.name }); setActErr(""); }}
                                style={{ ...actBtn, color: "#dc2626", borderColor: "#fecaca" }}>Remove Student</button>
                            </span>
                          )}
                          {callFor === st.uid && g && g.phones.length > 1 && (
                            <div style={{ position: "absolute", top: "100%", left: 0, zIndex: 5, marginTop: 4, background: "#fff", border: "1px solid #e5e7eb", borderRadius: 10, boxShadow: "0 12px 32px rgba(15,23,42,0.15)", padding: 6, minWidth: 220 }}>
                              {g.phones.map(p => (
                                <a key={p.number} href={`tel:+91${p.number}`} onClick={() => setCallFor(null)}
                                  style={{ display: "flex", justifyContent: "space-between", gap: 12, padding: "9px 10px", borderRadius: 8, fontSize: 14, color: "#111827", textDecoration: "none" }}
                                  className="hover:bg-slate-50">
                                  <span style={{ fontWeight: 600 }}>{p.label}</span>
                                  <span style={{ color: "#4338ca", fontVariantNumeric: "tabular-nums" }}>{p.number.slice(0, 5)} {p.number.slice(5)}</span>
                                </a>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* ── Academic ── */}
          {tab === "academic" && (
            <div>
              <div style={section}>Course &amp; syllabus</div>
              {studentsLoading ? <div style={muted}>Loading…</div>
                : students.length === 0 ? <div style={muted}>No active students.</div>
                : (
                <div style={{ border: "1px solid #eef2f7", borderRadius: 14, overflow: "hidden" }}>
                  {students.map((st, i) => {
                    const pct = progress?.[st.uid];
                    return (
                      <div key={st.uid} style={row(i)}>
                        <span aria-hidden style={avatar}>{st.name.charAt(0).toUpperCase()}</span>
                        <div style={{ minWidth: 160, flex: 1 }}>
                          <div style={nameStyle}>{st.name}</div>
                          <div style={subStyle}>{st.course || "No course set"}</div>
                          <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 8, maxWidth: 320 }}>
                            <div style={{ flex: 1, height: 8, borderRadius: 999, background: "#eef2f7", overflow: "hidden" }}>
                              <div style={{ height: "100%", width: `${pct ?? 0}%`, borderRadius: 999,
                                            background: pct == null ? "transparent" : pct >= 80 ? "#16a34a" : pct >= 40 ? "#f59e0b" : "#dc2626" }} />
                            </div>
                            <span style={{ fontSize: 14, fontWeight: 700, color: "#374151", minWidth: 92, textAlign: "right" }}>
                              {progress === null ? "…" : pct == null ? "No syllabus" : `${pct}%`}
                            </span>
                          </div>
                        </div>
                        <div style={{ display: "flex", gap: 8 }}>
                          <button type="button" style={pillBtn("indigo")} onClick={() => setQuestFor({ uid: st.uid, name: st.name })}>Quest</button>
                          <button type="button" style={pillBtn("violet")} onClick={() => setDiagFor({ uid: st.uid, name: st.name })}>Diagnostic</button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* ── Finance ── */}
          {tab === "finance" && (
            <div>
              <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
                <div style={section}>Fees · {monthLabel(thisMonth)}</div>
                <span style={{ fontSize: 13, color: "#6b7280" }}>Click a student for the previous 3 months</span>
              </div>
              {studentsLoading ? <div style={muted}>Loading…</div>
                : students.length === 0 ? <div style={muted}>No active students.</div>
                : txErr ? <div style={{ ...muted, color: "#dc2626" }}>{txErr}</div>
                : (
                <div style={{ border: "1px solid #eef2f7", borderRadius: 14, overflow: "hidden" }}>
                  {students.map((st, i) => {
                    const txs = txMap?.get(st.uid) ?? [];
                    const cur = txMap ? feeMonthRows(st.uid, txs, 1)[0] : null;
                    const open = feeOpen === st.uid;
                    return (
                      <div key={st.uid} style={{ borderTop: i === 0 ? "none" : "1px solid #f1f5f9" }}>
                        <button type="button" onClick={() => setFeeOpen(open ? null : st.uid)} aria-expanded={open}
                          style={{ ...row(0), width: "100%", border: "none", background: open ? "#f8fafc" : "#fff", cursor: "pointer", fontFamily: "inherit", textAlign: "left" }}>
                          <span aria-hidden style={avatar}>{st.name.charAt(0).toUpperCase()}</span>
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={nameStyle}>{st.name}</div>
                            <div style={subStyle}>
                              {st.monthlyFee && st.monthlyFee > 0 ? `${inr(st.monthlyFee)} / month` : "Monthly fee not set"}
                              {st.scholarship && " · Scholarship"}
                            </div>
                          </div>
                          {cur === null ? (
                            <span style={{ fontSize: 14, color: "#9ca3af" }}>…</span>
                          ) : (
                            <span title={cur.status === "Covered" ? "Covered by scholarship — not counted in collected income"
                              : cur.status === "No due" ? "No fee has been raised for this month yet" : undefined}
                              style={{ fontSize: 14, fontWeight: 700, borderRadius: 999, padding: "4px 12px", background: FEE_TONE[cur.status][0], color: FEE_TONE[cur.status][1], whiteSpace: "nowrap" }}>
                              {cur.status}{cur.status === "Paid" && cur.paid ? ` ${inr(cur.paid)}` : cur.status === "Due" || cur.status === "Partial" ? ` ${inr(Math.max(cur.due - cur.paid - cur.discount - cur.waived, 0))}` : ""}
                            </span>
                          )}
                          <span aria-hidden style={{ fontSize: 14, color: "#9ca3af", transform: open ? "rotate(90deg)" : "none", transition: "transform 0.15s" }}>›</span>
                        </button>
                        {open && txMap && (
                          <div style={{ padding: "4px 16px 16px", background: "#f8fafc" }}>
                            <FeeHistoryTable uid={st.uid} txs={txs} fontScale={1.12} previousOnly />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
          </div>
        </div>
      </div>

      {/* Quest (syllabus) — the student's own course/instrument syllabi */}
      {questFor && (
        <div onMouseDown={e => { if (e.target === e.currentTarget) { setQuestFor(null); setQuestClosedAt(Date.now()); } }}
          style={{ position: "fixed", inset: 0, background: "rgba(15,23,42,0.5)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div role="dialog" aria-modal="true" aria-label={`Quest — ${questFor.name}`}
            style={{ background: "#fff", borderRadius: 16, width: "100%", maxWidth: 960, maxHeight: "90dvh", display: "flex", flexDirection: "column", boxShadow: "0 24px 64px rgba(15,23,42,0.25)", overflow: "hidden" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "16px 20px", borderBottom: "1px solid #f1f5f9" }}>
              <div>
                <div style={{ fontSize: 12, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "#6366f1" }}>Quest</div>
                <div style={{ fontSize: 18, fontWeight: 800, color: "#111827" }}>{questFor.name}</div>
              </div>
              <button type="button" onClick={() => { setQuestFor(null); setQuestClosedAt(Date.now()); }} aria-label="Close"
                style={{ height: 36, padding: "0 14px", borderRadius: 10, border: "1px solid #e5e7eb", background: "#fff", color: "#374151", fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
                Close ✕
              </button>
            </div>
            <div style={{ overflowY: "auto", padding: "12px 20px 20px" }}>
              <StudentSyllabusContent studentId={questFor.uid} hideBackBar />
            </div>
          </div>
        </div>
      )}
      {diagFor && <DiagnosticModal student={diagFor} onClose={() => setDiagFor(null)} />}

      {/* Follow up — reason + note, stamped with date and who logged it */}
      {fuFor && (
        <div onMouseDown={e => { if (e.target === e.currentTarget) setFuFor(null); }}
          style={{ position: "fixed", inset: 0, background: "rgba(15,23,42,0.5)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div role="dialog" aria-modal="true" aria-label={`Follow up — ${fuFor.name}`}
            style={{ background: "#fff", borderRadius: 16, width: "100%", maxWidth: 440, padding: 22, boxShadow: "0 24px 64px rgba(15,23,42,0.25)" }}>
            <div style={{ fontSize: 18, fontWeight: 800, color: "#111827" }}>Follow up</div>
            <div style={{ fontSize: 14, color: "#6b7280", margin: "2px 0 16px" }}>{fuFor.name}</div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 14 }}>
              {FOLLOW_UP_REASONS.map(r => (
                <button key={r} type="button" onClick={() => setFuReason(r)}
                  style={{ height: 36, padding: "0 14px", borderRadius: 999, fontSize: 13.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit",
                           border: fuReason === r ? "1.5px solid #4f46e5" : "1px solid #e5e7eb", background: fuReason === r ? "#eef2ff" : "#fff", color: fuReason === r ? "#3730a3" : "#374151" }}>
                  {r}
                </button>
              ))}
            </div>
            <textarea value={fuNote} onChange={e => setFuNote(e.target.value)} rows={3} placeholder="Note (optional) — e.g. spoke to mother, back next week"
              style={{ width: "100%", border: "1px solid #d1d5db", borderRadius: 10, padding: "10px 12px", fontSize: 14, resize: "vertical", boxSizing: "border-box", fontFamily: "inherit" }} />
            {actErr && <div style={{ fontSize: 13, color: "#dc2626", marginTop: 8 }}>{actErr}</div>}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 16 }}>
              <button type="button" onClick={() => setFuFor(null)} style={actBtn}>Cancel</button>
              <button type="button" disabled={fuSaving} onClick={saveFollowUp}
                style={{ ...actBtn, background: "#4f46e5", color: "#fff", border: "none" }}>{fuSaving ? "Saving…" : "Save follow-up"}</button>
            </div>
          </div>
        </div>
      )}

      {/* Remove Student — only after more than 10 absences in a row */}
      {rmFor && (
        <div onMouseDown={e => { if (e.target === e.currentTarget) setRmFor(null); }}
          style={{ position: "fixed", inset: 0, background: "rgba(15,23,42,0.5)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div role="alertdialog" aria-modal="true" aria-label={`Remove ${rmFor.name}`}
            style={{ background: "#fff", borderRadius: 16, width: "100%", maxWidth: 420, padding: 22, boxShadow: "0 24px 64px rgba(15,23,42,0.25)" }}>
            <div style={{ fontSize: 18, fontWeight: 800, color: "#111827" }}>Remove {rmFor.name}?</div>
            <div style={{ fontSize: 14, color: "#4b5563", margin: "8px 0 0", lineHeight: 1.5 }}>
              They will be marked <b>Inactive</b> and leave this centre&apos;s roster. Their attendance, fees and records are kept.
            </div>
            {actErr && <div style={{ fontSize: 13, color: "#dc2626", marginTop: 8 }}>{actErr}</div>}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 18 }}>
              <button type="button" onClick={() => setRmFor(null)} style={actBtn}>Cancel</button>
              <button type="button" disabled={rmSaving} onClick={removeStudent}
                style={{ ...actBtn, background: "#dc2626", color: "#fff", border: "none" }}>{rmSaving ? "Removing…" : "Remove Student"}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
