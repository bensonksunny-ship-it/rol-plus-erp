"use client";

import { CancelClassMenu, CancelClassDialog } from "@/components/attendance/CancelClassControls";
import { getCached, setCached } from "@/lib/dataCache";
import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  collection, getDocs, query, where,
} from "firebase/firestore";
import { db } from "@/services/firebase/firebase";
import ProtectedRoute from "@/components/layout/ProtectedRoute";
import { ROLES } from "@/config/constants";
import { useAuthContext } from "@/features/auth/AuthContext";
import { useCentreAccess } from "@/hooks/useCentreAccess";
import { useWing } from "@/hooks/useWing";
import { inWing, isSchoolOfMusic } from "@/lib/wing";
import { isCurrentlyActiveStudent } from "@/lib/activeStudents";
import {
  saveCentreAttendance,
  cancelClass,
  undoCancelClass,
  canCancelClass,
  saveExtraClass,
  getExtraClassesByCentre,
} from "@/services/attendance/attendance.service";
import type { AttendanceStatus } from "@/services/attendance/attendance.service";
import type { CenterBatch } from "@/types";
import { buildMatrix, studentDays, type BatchFilter } from "./matrix";
import { centreUnits, meetsOn, unitTitle, type BatchUnit } from "@/lib/batchUnits";
import { getTeacherDisplayName } from "@/lib/teacherName";
import { exportMonthlyCsv, exportMonthlyPdf, type ReportSection } from "./export";

// ─── Types ────────────────────────────────────────────────────────────────────

interface CentreRow {
  id:         string;
  name:       string;
  code:       string;
  daysOfWeek: string[];   // ["Mon","Wed","Fri"]
  teacherUid: string;
  batches:    CenterBatch[];
  timeSlot:   string;     // legacy "Tue/Thu 17:00–18:00" (centres saved before daysOfWeek)
}

interface StudentRow {
  uid:            string;
  name:           string;
  admissionNo:    string;
  batchId:        string | null;
  instrument:     string;
  classType:      "group" | "personal";
  classDays:      string[];    // personal only
  breakStartDate: string | null;
  /** On the centre's active roster (lib/activeStudents — same rule as the centre modal). */
  active:         boolean;
}

/** Cached result of loadAll (lib/dataCache), keyed by month + centre list. */
interface AttendanceSnapshot {
  studentMap: Map<string, StudentRow[]>;
  attMap:     Map<string, AttRec[]>;
  extraMap:   Map<string, Set<string>>;
}

interface AttRec {
  id:         string;
  studentUid: string;
  date:       string;
  status:     AttendanceStatus;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function todayISO(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
}
function currentMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;
}
function minMonth(): string {
  const d = new Date();
  d.setFullYear(d.getFullYear() - 3);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;
}
// Furthest future date that can be marked as Break (90-day cap).
function maxBreakDate(): string {
  const d = new Date();
  d.setDate(d.getDate() + 90);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
}
// Month corresponding to maxBreakDate — used to cap the month picker.
function maxBreakMonth(): string {
  const d = new Date();
  d.setDate(d.getDate() + 90);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;
}
function fmtMonth(ym: string): string {
  const [y, m] = ym.split("-");
  const names  = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  return `${names[parseInt(m,10)-1]} ${y}`;
}
function datesInMonth(month: string): string[] {
  const [yr, mo] = month.split("-").map(Number);
  const days     = new Date(yr, mo, 0).getDate();
  return Array.from({ length: days }, (_, i) =>
    `${month}-${String(i+1).padStart(2,"0")}`);
}
const DAY_ABBR = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
function dowOf(iso: string): string {
  return DAY_ABBR[new Date(iso + "T00:00:00").getDay()];
}
// Column header, e.g. "Sep 02".
function fmtColDate(iso: string): string {
  return new Date(iso + "T00:00:00").toLocaleDateString("en-IN", { month: "short", day: "2-digit" });
}

/** Every weekday a centre meets — its own days, every batch's days, and (for old
 *  centres) the days in its timeSlot text — as "mon"…"sun". Case and spelling
 *  tolerant: "Thu", "THU", "Thursday", "Tue/Thu", "Thu, Sat" all count. */
function centreDays(centre: CentreRow): Set<string> {
  const out = new Set<string>();
  const add = (raw: string) => {
    for (const tok of raw.toLowerCase().split(/[^a-z]+/)) {
      const k = tok.slice(0, 3);
      if (tok.length >= 3 && ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].includes(k)) out.add(k);
    }
  };
  centre.daysOfWeek.forEach(d => add(String(d)));
  centre.batches.forEach(b => (b.daysOfWeek ?? []).forEach(d => add(String(d))));
  if (out.size === 0 && centre.timeSlot) add(centre.timeSlot);
  return out;
}

// Is this date a scheduled class for a centre (regular schedule or extra class)?
function isScheduled(date: string, centre: CentreRow, extraDates: Set<string>): boolean {
  if (extraDates.has(date)) return true;
  return centreDays(centre).has(dowOf(date).toLowerCase());
}

const STATUS_LABEL: Record<AttendanceStatus, string> = {
  present:            "Present",
  absent:             "Absent",
  break:              "Break",
  cancelled_teacher:  "Cancelled (Teacher)",
  // Stored value stays "cancelled_student" for backward compatibility with
  // existing records, but the option now represents a day the student had
  // no scheduled class at all (e.g. enrolled for only 1 of a centre's 2
  // weekly slots) — not an actual cancellation.
  cancelled_student:  "Not Assigned",
};
const STATUS_COLOR: Record<AttendanceStatus, { bg: string; fg: string }> = {
  present:           { bg: "#dcfce7", fg: "#16a34a" },
  absent:            { bg: "#fee2e2", fg: "#dc2626" },
  break:             { bg: "#e0f2fe", fg: "#0369a1" },
  cancelled_teacher: { bg: "#fef3c7", fg: "#92400e" },
  cancelled_student: { bg: "#f3f4f6", fg: "#6b7280" },
};
const STATUS_SHORT: Record<AttendanceStatus, string> = {
  present:           "P",
  absent:            "A",
  break:             "☕",
  cancelled_teacher: "CT",
  cancelled_student: "NA",
};
const ALL_STATUSES: AttendanceStatus[] = [
  "present","absent","break","cancelled_teacher","cancelled_student",
];

// ─── Page shell ───────────────────────────────────────────────────────────────

export default function AttendancePage() {
  return (
    <ProtectedRoute allowedRoles={[ROLES.SUPER_ADMIN, ROLES.ADMIN, ROLES.TEACHER, ROLES.DIRECTOR, ROLES.CHIEF_TEACHER]}>
      <AttendanceContent />
    </ProtectedRoute>
  );
}

// ─── Modal ────────────────────────────────────────────────────────────────────

interface ModalState {
  centreId:      string;
  studentUid:    string;
  studentName:   string;
  date:          string;
  current:       AttendanceStatus | null;
  futureOnly:    boolean;
  upcomingDates: string[]; // scheduled class dates from today → maxBreakDate
  pastBreakDates?: string[]; // unrecorded past break dates for this student
}

function CellModal({
  state,
  onSave,
  onClose,
  saving,
}: {
  state:   ModalState;
  onSave:  (status: AttendanceStatus, dates: string[]) => void;
  onClose: () => void;
  saving:  boolean;
}) {
  const allowed: AttendanceStatus[] = state.futureOnly ? ["break"] : ALL_STATUSES;
  const [pick, setPick] = useState<AttendanceStatus>(
    state.current && allowed.includes(state.current) ? state.current : allowed[0],
  );
  // Pre-select past unrecorded breaks if available, otherwise just the clicked date.
  const [breakDates, setBreakDates] = useState<Set<string>>(
    new Set(state.pastBreakDates?.length ? state.pastBreakDates : [state.date])
  );

  const toggleDate = (d: string) => setBreakDates(prev => {
    const next = new Set(prev);
    if (next.has(d)) { next.delete(d); } else { next.add(d); }
    return next;
  });

  const handleSaveClick = () => {
    if (pick === "break" && state.pastBreakDates?.length) {
      // Save all selected past break dates (breakDates already seeded from pastBreakDates)
      onSave(pick, Array.from(breakDates).length > 0 ? Array.from(breakDates) : [state.date]);
    } else if (pick === "break" && state.upcomingDates.length > 0) {
      const selected = new Set([state.date, ...Array.from(breakDates)]);
      onSave(pick, Array.from(selected));
    } else {
      onSave(pick, [state.date]);
    }
  };

  return (
    <div style={overlay} onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div style={{ ...modal, maxHeight: "90vh", overflowY: "auto" }}>
        <div style={{ fontWeight: 700, fontSize: 15, color: "#111827", marginBottom: 4 }}>
          {state.studentName}
        </div>
        <div style={{ fontSize: 12, color: "#6b7280", marginBottom: 4 }}>
          {new Date(state.date + "T00:00:00").toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric" })}
        </div>
        {state.futureOnly && (
          <div style={{ fontSize: 11, color: "#0369a1", background: "#e0f2fe", padding: "6px 10px", borderRadius: 6, marginBottom: 12 }}>
            Future date — only Break can be marked in advance.
          </div>
        )}
        {!state.futureOnly && <div style={{ marginBottom: 12 }} />}
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {allowed.map(s => {
            const { bg, fg } = STATUS_COLOR[s];
            const active     = pick === s;
            return (
              <button key={s} onClick={() => setPick(s)} style={{
                display: "flex", alignItems: "center", gap: 10,
                padding: "10px 14px", borderRadius: 8, cursor: "pointer",
                border: active ? `2px solid ${fg}` : "2px solid transparent",
                background: active ? bg : "#f9fafb", color: active ? fg : "#374151",
                fontWeight: active ? 700 : 500, fontSize: 13, textAlign: "left",
              }}>
                <span style={{ fontSize: 16, minWidth: 24, textAlign: "center" }}>{STATUS_SHORT[s]}</span>
                {STATUS_LABEL[s]}
                {state.current === s && <span style={{ marginLeft: "auto", fontSize: 11, color: "#9ca3af" }}>current</span>}
              </button>
            );
          })}
        </div>

        {/* Past unrecorded break dates — shown when teacher clicks a faded ☕ cell */}
        {pick === "break" && state.pastBreakDates && state.pastBreakDates.length > 0 && (
          <div style={{ marginTop: 16 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: "#b45309", marginBottom: 4 }}>
              Unrecorded past break dates
            </div>
            <div style={{ fontSize: 11, color: "#6b7280", marginBottom: 8 }}>
              These classes were not recorded yet. Uncheck any you don&apos;t want to save.
            </div>
            <div style={{ maxHeight: 200, overflowY: "auto", display: "flex", flexDirection: "column", gap: 2, border: "1px solid #fcd34d", borderRadius: 8, padding: 8 }}>
              {state.pastBreakDates.map(d => {
                const checked = breakDates.has(d);
                return (
                  <label key={d} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, cursor: "pointer", padding: "5px 8px", borderRadius: 6, background: checked ? "#fef3c7" : "transparent", color: checked ? "#92400e" : "#374151" }}>
                    <input type="checkbox" checked={checked} onChange={() => toggleDate(d)} style={{ cursor: "pointer", accentColor: "#b45309" }} />
                    {new Date(d + "T00:00:00").toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric" })}
                    {d === state.date && <span style={{ marginLeft: "auto", fontSize: 10, color: "#9ca3af" }}>this class</span>}
                  </label>
                );
              })}
            </div>
            <div style={{ fontSize: 11, color: "#6b7280", marginTop: 6 }}>
              {breakDates.size} date{breakDates.size !== 1 ? "s" : ""} will be saved as Break
            </div>
          </div>
        )}

        {/* Multi-date break selector for upcoming classes */}
        {pick === "break" && state.upcomingDates.length > 0 && !state.pastBreakDates?.length && (
          <div style={{ marginTop: 16 }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: "#0369a1", marginBottom: 8 }}>
              Also mark break for upcoming classes:
            </div>
            <div style={{ maxHeight: 200, overflowY: "auto", display: "flex", flexDirection: "column", gap: 2, border: "1px solid #bae6fd", borderRadius: 8, padding: 8 }}>
              {state.upcomingDates.map(d => {
                const checked = breakDates.has(d);
                const isClicked = d === state.date;
                return (
                  <label key={d} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, cursor: "pointer", padding: "5px 8px", borderRadius: 6, background: checked ? "#e0f2fe" : "transparent", color: checked ? "#0369a1" : "#374151" }}>
                    <input type="checkbox" checked={checked} onChange={() => { if (!isClicked) toggleDate(d); }} style={{ cursor: isClicked ? "default" : "pointer", accentColor: "#0369a1" }} />
                    {new Date(d + "T00:00:00").toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric" })}
                    {isClicked && <span style={{ marginLeft: "auto", fontSize: 10, color: "#9ca3af" }}>this class</span>}
                  </label>
                );
              })}
            </div>
            <div style={{ fontSize: 11, color: "#6b7280", marginTop: 6 }}>
              {breakDates.size} class{breakDates.size !== 1 ? "es" : ""} selected
            </div>
          </div>
        )}

        <div style={{ display: "flex", gap: 8, marginTop: 20 }}>
          <button onClick={onClose} style={btnGhost} disabled={saving}>Cancel</button>
          <button onClick={handleSaveClick} style={btnPrimary} disabled={saving || (pick === "break" && (state.pastBreakDates?.length ? breakDates.size === 0 : state.upcomingDates.length > 0 && breakDates.size === 0))}>
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Extra Class Modal ────────────────────────────────────────────────────────

function ExtraClassModal({
  centreId,
  month,
  existingDates,
  onSave,
  onClose,
  saving,
}: {
  centreId:      string;
  month:         string;
  existingDates: Set<string>;
  onSave:        (date: string, note: string) => void;
  onClose:       () => void;
  saving:        boolean;
}) {
  const [yr, mo] = month.split("-").map(Number);
  const maxDate  = `${month}-${String(new Date(yr, mo, 0).getDate()).padStart(2,"0")}`;
  const [date, setDate] = useState(`${month}-01`);
  const [note, setNote] = useState("");
  const already = existingDates.has(date);

  return (
    <div style={overlay} onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div style={modal}>
        <div style={{ fontWeight: 700, fontSize: 15, color: "#111827", marginBottom: 16 }}>
          Add Extra Class
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <label style={labelStyle}>
            Date
            <input
              type="date"
              value={date}
              min={`${month}-01`}
              max={maxDate}
              onChange={e => setDate(e.target.value)}
              style={inputStyle}
            />
          </label>
          <label style={labelStyle}>
            Note (optional)
            <input
              type="text"
              value={note}
              placeholder="e.g. Makeup class"
              onChange={e => setNote(e.target.value)}
              style={inputStyle}
            />
          </label>
          {already && (
            <div style={{ fontSize: 12, color: "#92400e", background: "#fef3c7", padding: "8px 12px", borderRadius: 7 }}>
              ⚠ This date is already a scheduled class day.
            </div>
          )}
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 20 }}>
          <button onClick={onClose} style={btnGhost} disabled={saving}>Cancel</button>
          <button onClick={() => onSave(date, note)} style={btnPrimary} disabled={saving || already}>
            {saving ? "Adding…" : "Add"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Centre Calendar Card ─────────────────────────────────────────────────────

// Click a past cell to cycle its status; right-click for every option.
const QUICK_CYCLE: AttendanceStatus[] = ["present", "absent", "break", "cancelled_teacher"];
function nextQuickStatus(s: AttendanceStatus | null): AttendanceStatus {
  const i = s ? QUICK_CYCLE.indexOf(s) : -1;
  return i < 0 ? "present" : QUICK_CYCLE[(i + 1) % QUICK_CYCLE.length];
}

function CentreCard({
  centre,
  students,
  attendance,
  extraDates,
  month,
  today,
  batchFilter,
  onCellClick,
  onQuickSet,
  onAddExtra,
  teacherName,
}: {
  centre:      CentreRow;
  students:    StudentRow[];
  attendance:  AttRec[];
  extraDates:  Set<string>;
  month:       string;
  today:       string;
  batchFilter: BatchFilter;
  onCellClick: (m: ModalState) => void;
  onQuickSet:  (centreId: string, studentUid: string, date: string, status: AttendanceStatus) => void;
  onAddExtra:  () => void;
  /** Teacher of this centre / batch, shown in the header. */
  teacherName?: string;
}) {
  const { dates: scheduledDates, rows } = useMemo(
    () => buildMatrix(centre, students, attendance, extraDates, month, today, batchFilter),
    [centre, students, attendance, extraDates, month, today, batchFilter],
  );
  const byUid = useMemo(() => new Map(students.map(s => [s.uid, s])), [students]);

  // attMap: `${studentUid}|${date}` → status
  const attMap = useMemo(() => {
    const m = new Map<string, AttendanceStatus>();
    attendance.forEach(r => m.set(`${r.studentUid}|${r.date}`, r.status));
    return m;
  }, [attendance]);

  // Dates from today → 90 days ahead (for the break multi-select), filtered per student below.
  const upcomingAll = useMemo(() => {
    const dates: string[] = [];
    const d   = new Date(today + "T00:00:00");
    const end = new Date(maxBreakDate() + "T00:00:00");
    while (d <= end) {
      dates.push(`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`);
      d.setDate(d.getDate() + 1);
    }
    return dates;
  }, [today]);

  if (rows.length === 0) return null;
  const batchLabel = batchFilter === "all" ? "" : batchFilter === "general" ? "General Batch" : centre.batches.find(b => b.id === batchFilter)?.name ?? "";
  const colCount = scheduledDates.length + 5;
  const cellBase: React.CSSProperties = { ...td, textAlign: "center", padding: "5px 3px", minWidth: 40, borderLeft: "1px solid #f3f4f6" };

  return (
    <div style={card}>
      {/* Centre header */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12, flexWrap: "wrap", gap: 8 }}>
        <div>
          <span style={{ fontWeight: 700, fontSize: 15, color: "#111827" }}>
            {centre.name}
          </span>
          {batchLabel && <span style={batchBadge}>{batchLabel}</span>}
          {teacherName && <TeacherChip name={teacherName} />}
          {centre.daysOfWeek.length > 0 && (
            <span style={{ marginLeft: 10, fontSize: 11, color: "#6b7280", background: "#f3f4f6", padding: "2px 8px", borderRadius: 99 }}>
              {centre.daysOfWeek.join(" · ")}
            </span>
          )}
          <span style={{ marginLeft: 8, fontSize: 11, color: "#6b7280" }}>{rows.length} student{rows.length !== 1 ? "s" : ""}</span>
        </div>
        <button onClick={onAddExtra} style={btnSmall}>+ Extra Class</button>
      </div>

      {scheduledDates.length === 0 ? (
        <p style={{ fontSize: 13, color: "#9ca3af", margin: 0 }}>
          No scheduled classes in {fmtMonth(month)}.
          {centre.daysOfWeek.length === 0 && centre.batches.length === 0 && " Centre has no class days configured."}
        </p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={{ borderCollapse: "separate", borderSpacing: 0, fontSize: 12, minWidth: "100%" }}>
            <thead>
              <tr>
                <th style={{ ...th, ...stickyCol, zIndex: 3, background: "#f9fafb" }}>Student</th>
                {scheduledDates.map(date => {
                  const isExtra = extraDates.has(date) && !centre.daysOfWeek.includes(dowOf(date));
                  const isToday = date === today;
                  return (
                    <th key={date} style={{
                      ...th, textAlign: "center", minWidth: 40, padding: "5px 3px",
                      borderLeft: "1px solid #e5e7eb",
                      background: isToday ? "#fef3c7" : isExtra ? "#f0fdf4" : "#f9fafb",
                      color: isToday ? "#92400e" : isExtra ? "#166534" : "#6b7280",
                    }}>
                      <div style={{ fontWeight: 700 }}>{fmtColDate(date)}</div>
                      <div style={{ fontSize: 9 }}>{dowOf(date)}</div>
                      {isExtra && <div style={{ fontSize: 8, color: "#16a34a" }}>+extra</div>}
                    </th>
                  );
                })}
                {/* Summary */}
                <th style={{ ...th, textAlign: "center", background: "#f3f4f6", color: "#374151", minWidth: 44 }} title="Class days up to today (Break / Cancelled / Not Assigned excluded)">Total</th>
                <th style={{ ...th, textAlign: "center", background: "#dcfce7", color: "#166534", minWidth: 36 }}>Present</th>
                <th style={{ ...th, textAlign: "center", background: "#fee2e2", color: "#991b1b", minWidth: 36 }}>Absent</th>
                <th style={{ ...th, textAlign: "center", background: "#f9fafb", color: "#6b7280", minWidth: 40 }}>%</th>
              </tr>
            </thead>
            <tbody>
              {rows.flatMap((row, i) => {
                const st = byUid.get(row.student.uid)!;
                const prevType = i > 0 ? rows[i - 1].student.classType : null;
                const headers = [];
                if (i === 0 && st.classType === "group") {
                  headers.push(
                    <tr key="section-group">
                      <td colSpan={colCount} style={{ background: "#f0fdf4", color: "#166534", fontSize: 11, fontWeight: 700, padding: "4px 10px", letterSpacing: "0.04em" }}>
                        Group Classes
                      </td>
                    </tr>
                  );
                } else if (st.classType === "personal" && prevType !== "personal") {
                  headers.push(
                    <tr key="section-personal">
                      <td colSpan={colCount} style={{ background: "#f5f3ff", color: "#6d28d9", fontSize: 11, fontWeight: 700, padding: "4px 10px", letterSpacing: "0.04em" }}>
                        Individual Classes
                      </td>
                    </tr>
                  );
                }
                const rowBg = i % 2 === 0 ? "#fff" : "#fafafa";
                const myDays = new Set(studentDays(centre, st));
                const studentUpcoming = upcomingAll.filter(d => myDays.has(dowOf(d)) || extraDates.has(d));
                // Past unrecorded break dates, so the modal can save them all at once.
                const pastUnrecordedBreaks = st.breakStartDate
                  ? scheduledDates.filter((d, k) => row.cells[k] !== "off" && d <= today && d >= st.breakStartDate! && !attMap.has(`${st.uid}|${d}`))
                  : [];
                const open = (date: string, current: AttendanceStatus | null, extra: Partial<ModalState> = {}) =>
                  onCellClick({ centreId: centre.id, studentUid: st.uid, studentName: st.name, date, current, futureOnly: false, upcomingDates: studentUpcoming, ...extra });

                return [
                  ...headers,
                  <tr key={st.uid} style={{ background: rowBg }}>
                    <td style={{ ...td, ...stickyCol, background: rowBg, minWidth: 160, whiteSpace: "nowrap" }}>
                      <div style={{ fontWeight: 600, color: st.active ? "#111827" : "#9ca3af" }}>
                        {st.name}
                        {!st.active && <span title="No longer on the active roster — shown because of attendance this month" style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, color: "#9ca3af", border: "1px solid #e5e7eb", borderRadius: 99, padding: "0 6px" }}>not active</span>}
                      </div>
                      <div style={{ fontSize: 10, color: "#9ca3af" }}>
                        {st.admissionNo || "No adm. no."}
                        {batchFilter === "all" && centre.batches.length > 0 && ` · ${row.batchName}`}
                      </div>
                    </td>
                    {scheduledDates.map((date, k) => {
                      const c        = row.cells[k];
                      const status   = c === "off" ? null : c;
                      const onBreak  = !!st.breakStartDate && date >= st.breakStartDate;
                      const isFuture = date > today;
                      const more = (e: React.MouseEvent, extra: Partial<ModalState> = {}) => { e.preventDefault(); open(date, status, extra); };

                      if (c === "off") {
                        return (
                          <td key={date} onContextMenu={e => { if (!isFuture) more(e); }}
                            style={{ ...cellBase, color: "#e5e7eb", background: rowBg }}
                            title="Not a class day for this student">–</td>
                        );
                      }

                      if (isFuture) {
                        if (date <= maxBreakDate()) {
                          return (
                            <td key={date}
                              onClick={() => open(date, onBreak ? "break" : null, { futureOnly: true })}
                              style={{ ...cellBase, cursor: "pointer", ...(onBreak ? STATUS_COLOR.break : { background: "#f0f9ff", color: "#bae6fd" }) }}
                              title="Mark break for this date"
                            >
                              {onBreak ? STATUS_SHORT.break : "·"}
                            </td>
                          );
                        }
                        return <td key={date} style={{ ...cellBase, background: "#fafafa", color: "#e5e7eb" }}>·</td>;
                      }

                      // Past break with no record — faded; opens the modal to save all unrecorded break dates.
                      if (onBreak && !status) {
                        return (
                          <td key={date}
                            onClick={() => open(date, "break", { pastBreakDates: pastUnrecordedBreaks })}
                            onContextMenu={e => more(e, { current: "break", pastBreakDates: pastUnrecordedBreaks })}
                            style={{ ...cellBase, cursor: "pointer", ...STATUS_COLOR.break, opacity: 0.5 }}
                            title="Break (unsaved — click to record)"
                          >
                            {STATUS_SHORT.break}
                          </td>
                        );
                      }

                      const sc = status ? STATUS_COLOR[status] : { bg: "#f9fafb", fg: "#d1d5db" };
                      return (
                        <td key={date}
                          onClick={() => onQuickSet(centre.id, st.uid, date, nextQuickStatus(status))}
                          onContextMenu={e => more(e)}
                          style={{ ...cellBase, cursor: "pointer", userSelect: "none" }}
                          title={`${status ? STATUS_LABEL[status] : "Not marked"} — click to change, right-click for more`}
                        >
                          <span style={{
                            display: "inline-block", minWidth: 24, padding: "2px 4px", borderRadius: 6,
                            background: sc.bg, color: sc.fg, fontWeight: 700, fontSize: 11,
                          }}>
                            {status ? STATUS_SHORT[status] : "·"}
                          </span>
                        </td>
                      );
                    })}
                    {/* Summary */}
                    <td style={{ ...td, textAlign: "center", fontWeight: 700, color: "#374151", minWidth: 44 }}>{row.total}</td>
                    <td style={{ ...td, textAlign: "center", fontWeight: 700, color: "#16a34a", minWidth: 36 }}>{row.present}</td>
                    <td style={{ ...td, textAlign: "center", fontWeight: 700, color: "#dc2626", minWidth: 36 }}>{row.absent}</td>
                    <td style={{ ...td, textAlign: "center", fontWeight: 700, fontSize: 12, minWidth: 40,
                      color: row.pct == null ? "#9ca3af" : row.pct >= 75 ? "#16a34a" : row.pct >= 50 ? "#d97706" : "#dc2626" }}>
                      {row.pct == null ? "—" : `${row.pct}%`}
                    </td>
                  </tr>
                ];
              })}
            </tbody>
          </table>
        </div>
      )}

    </div>
  );
}

// ─── Today view — quick mark the batches that have class on a chosen day ──────

const QUICK_STATUSES: AttendanceStatus[] = ["present", "absent", "break"];

function shiftDay(iso: string, n: number): string {
  const d = new Date(iso + "T00:00:00");
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function TodayView({
  date, setDate, focus, onClearFocus, centres, studentMap: rosterMap, attMap, extraMap, userUid, onSaved, onCleared, canCancel, teacherName,
}: {
  date:       string;
  setDate:    (d: string) => void;
  /** Show only this class: a centre id (all its batches) or "centreId|batchId". */
  focus:      string | null;
  onClearFocus: () => void;
  centres:    CentreRow[];
  studentMap: Map<string, StudentRow[]>;
  attMap:     Map<string, AttRec[]>;
  extraMap:   Map<string, Set<string>>;
  userUid:    string;
  onSaved:    (centreId: string, changes: { uid: string; date: string; status: AttendanceStatus }[]) => void;
  /** Marks removed (Undo cancel for students who had no mark before). */
  onCleared:  (centreId: string, uids: string[], date: string) => void;
  /** Chief Teacher / Director / Admin / Founder may cancel a whole class. */
  canCancel:  boolean;
  teacherName: (uid: string) => string;
}) {
  // Marking is for the active roster only (former students stay in the Monthly Register).
  const studentMap = useMemo(() => {
    const m = new Map<string, StudentRow[]>();
    rosterMap.forEach((list, cid) => m.set(cid, list.filter(s => s.active)));
    return m;
  }, [rosterMap]);

  // draft: `${centreId}|${uid}` -> status (unsaved picks)
  const [draft, setDraft]     = useState<Map<string, AttendanceStatus>>(new Map());
  const [savingId, setSavingId] = useState<string | null>(null);
  // "Cancel class": tucked in each class card's ⋮ menu; the confirm dialog requires a reason.
  const [confirmCancel, setConfirmCancel] = useState<string | null>(null);
  const [cancellingId,  setCancellingId]  = useState<string | null>(null);
  const [cancelMsg,     setCancelMsg]     = useState<{ id: string; text: string } | null>(null);
  useEffect(() => { setConfirmCancel(null); setCancelMsg(null); }, [date]);

  // Reset drafts whenever the day changes.
  useEffect(() => { setDraft(new Map()); }, [date]);

  const isToday   = date === todayISO();
  const dow       = new Date(date + "T00:00:00").toLocaleDateString("en-IN", { weekday: "long" });
  const dateLabel = new Date(date + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" });

  // One card per class that day: a centre with 2+ batches gives one card per
  // batch meeting that day (lib/batchUnits), each with its own students and
  // teacher. Centres with no active students still get a card, so a centre never
  // silently drops off the sheet (its card says what to fix).
  type Unit = BatchUnit<StudentRow> & { centre: CentreRow };
  const allUnits: Unit[] = centres
    .filter(c => isScheduled(date, c, extraMap.get(c.id) ?? new Set()))
    .flatMap(c => {
      const extra = (extraMap.get(c.id) ?? new Set()).has(date);
      return centreUnits(c, studentMap.get(c.id) ?? [])
        .filter(u => !u.split || extra || u.batchId === null || meetsOn(u.days, date))
        .map(u => ({ ...u, centre: c }));
    });
  const focusCentre = focus ? centres.find(c => c.id === focus.split("|")[0]) ?? null : null;
  const units: Unit[] = focus
    ? allUnits.filter(u => u.key === focus || (!focus.includes("|") && u.centreId === focus))
    : allUnits;

  const savedStatus = (centreId: string, uid: string): AttendanceStatus | null =>
    (attMap.get(centreId) ?? []).find(r => r.studentUid === uid && r.date === date)?.status ?? null;

  const effective = (centreId: string, uid: string): AttendanceStatus | null =>
    draft.get(`${centreId}|${uid}`) ?? savedStatus(centreId, uid);

  // Auto-completion (both wings): once anyone in a batch is marked, saving also
  // records every still-unmarked student — Absent, or Break if they're on an
  // approved break from this date. Explicit picks (P / A / B / …) are never changed.
  // Only for today or earlier; future days are never auto-filled.
  const canAutoFill = date <= todayISO();
  const batchStarted = (u: Unit) => u.students.some(s => effective(u.centreId, s.uid) !== null);
  function autoStatus(u: Unit, s: StudentRow): AttendanceStatus | null {
    if (!canAutoFill || effective(u.centreId, s.uid) !== null || !batchStarted(u)) return null;
    return s.breakStartDate && date >= s.breakStartDate ? "break" : "absent";
  }

  function pick(centreId: string, uid: string, status: AttendanceStatus) {
    setDraft(prev => {
      const next = new Map(prev);
      const key  = `${centreId}|${uid}`;
      if (savedStatus(centreId, uid) === status) next.delete(key);   // back to saved = no draft
      else next.set(key, status);
      return next;
    });
  }

  function markAllPresent(u: Unit) {
    setDraft(prev => {
      const next = new Map(prev);
      for (const s of u.students) {
        if (savedStatus(u.centreId, s.uid) === "present") next.delete(`${u.centreId}|${s.uid}`);
        else next.set(`${u.centreId}|${s.uid}`, "present");
      }
      return next;
    });
  }

  /** What Save writes: the picks made here plus the auto-filled unmarked students. */
  function pendingFor(u: Unit): { uid: string; status: AttendanceStatus; auto: boolean }[] {
    return u.students
      .map(s => {
        const picked = draft.get(`${u.centreId}|${s.uid}`);
        if (picked) return { uid: s.uid, status: picked, auto: false };
        const auto = autoStatus(u, s);
        return auto ? { uid: s.uid, status: auto, auto: true } : null;
      })
      .filter((x): x is { uid: string; status: AttendanceStatus; auto: boolean } => !!x);
  }

  async function save(u: Unit) {
    const pending = pendingFor(u);
    if (pending.length === 0) return;
    setSavingId(u.key);
    try {
      await Promise.all(pending.map(p =>
        saveCentreAttendance({ studentUid: p.uid, centerId: u.centreId, date, status: p.status, markedBy: userUid }),
      ));
      onSaved(u.centreId, pending.map(p => ({ uid: p.uid, date, status: p.status })));
      setDraft(prev => {
        const next = new Map(prev);
        for (const p of pending) next.delete(`${u.centreId}|${p.uid}`);
        return next;
      });
    } finally {
      setSavingId(null);
    }
  }

  async function doCancelClass(u: Unit, cancelReason: string) {
    setCancellingId(u.key);
    try {
      const { cancelled, keptBreak } = await cancelClass({
        centerId: u.centreId, date, studentUids: u.students.map(st => st.uid), markedBy: userUid, reason: cancelReason,
      });
      onSaved(u.centreId, cancelled.map(uid => ({ uid, date, status: "cancelled_teacher" as AttendanceStatus })));
      setDraft(prev => {   // drop unsaved picks for this class — it is cancelled
        const next = new Map(prev);
        for (const st of u.students) next.delete(`${u.centreId}|${st.uid}`);
        return next;
      });
      setConfirmCancel(null);
      setCancelMsg({ id: u.key, text: `Class cancelled — ${cancelled.length} student${cancelled.length !== 1 ? "s" : ""} marked Cancelled${keptBreak.length ? `, ${keptBreak.length} kept on Break` : ""}.` });
    } catch (err) {
      console.error("Cancel class failed:", err);
      setCancelMsg({ id: u.key, text: "Couldn't cancel the class — try again." });
    } finally {
      setCancellingId(null);
    }
  }

  async function undoCancel(u: Unit) {
    setCancellingId(u.key);
    try {
      const { restored, cleared } = await undoCancelClass({
        centerId: u.centreId, date, markedBy: userUid, studentUids: u.students.map(st => st.uid),
      });
      onSaved(u.centreId, restored.map(r => ({ uid: r.uid, date, status: r.status })));
      onCleared(u.centreId, cleared, date);
      setCancelMsg({ id: u.key, text: `Cancellation undone — ${restored.length} mark${restored.length !== 1 ? "s" : ""} put back${cleared.length ? `, ${cleared.length} back to unmarked` : ""}.` });
    } catch (err) {
      console.error("Undo cancel failed:", err);
      setCancelMsg({ id: u.key, text: "Couldn't undo the cancellation — try again." });
    } finally {
      setCancellingId(null);
    }
  }

  return (
    <div>
      {/* Day navigator */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 16, flexWrap: "wrap" }}>
        <button onClick={() => setDate(shiftDay(date, -1))} style={btnGhost}>‹</button>
        <input type="date" value={date} min={minMonth() + "-01"} max={shiftDay(todayISO(), 7)}
          onChange={e => e.target.value && setDate(e.target.value)} style={inputStyle} />
        <button onClick={() => setDate(shiftDay(date, 1))} style={btnGhost}>›</button>
        {!isToday && <button onClick={() => setDate(todayISO())} style={btnGhost}>Today</button>}
        <span style={{ fontSize: 13, color: "#6b7280" }}>{dow}, {dateLabel}</span>
      </div>

      {focus && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap", marginBottom: 14, padding: "10px 14px", borderRadius: 10, background: "#eef2ff", border: "1px solid #c7d2fe" }}>
          <span style={{ fontSize: 13, color: "#3730a3" }}>
            Showing <b>{focusCentre?.name ?? "this class"}</b>
            {focus.includes("|") && focusCentre ? <> · {focusCentre.batches.find(b => b.id === focus.split("|")[1])?.name ?? "No batch"}</> : null}
            {" "}on <b>{dateLabel}</b>
            {!focusCentre && <span style={{ color: "#b45309" }}> — not one of your centres in this wing</span>}
          </span>
          <button type="button" onClick={onClearFocus} style={{ ...btnGhost, fontSize: 12.5, fontWeight: 700, color: "#4338ca" }}>Show all classes</button>
        </div>
      )}

      {units.length === 0 ? (
        <div style={{ textAlign: "center", padding: "56px 0", color: "#6b7280" }}>
          <div style={{ fontSize: 34, marginBottom: 8 }}>🎵</div>
          <p style={{ fontSize: 14, margin: 0 }}>{focus ? `${focusCentre?.name ?? "This class"} has no class on ${dow}.` : `No batches have a class on ${dow}.`}</p>
          <p style={{ fontSize: 12, color: "#9ca3af", marginTop: 4 }}>Pick another day, or check the batch class-days in Centres.</p>
        </div>
      ) : (
        units.map(u => {
          const centre = u.centre;
          const students = u.students;
          const pendingList = pendingFor(u);
          const pending  = pendingList.length;
          const autoCount = pendingList.filter(x => x.auto).length;
          const counts   = students.reduce((a, s) => {
            const st = effective(u.centreId, s.uid);
            if (st === "present") a.present++;
            else if (st === "absent") a.absent++;
            else if (st) a.other++;
            else a.unmarked++;
            return a;
          }, { present: 0, absent: 0, other: 0, unmarked: 0 });
          const isExtra = u.split
            ? (u.batchId !== null && !meetsOn(u.days, date))
            : !centreDays(centre).has(dowOf(date).toLowerCase());
          // Cancelled = everyone's mark for the day is Cancelled (Teacher) or Break, at least one Cancelled.
          const dayMarks = students.map(st => effective(u.centreId, st.uid));
          const classCancelled = dayMarks.some(m => m === "cancelled_teacher") && dayMarks.every(m => m === "cancelled_teacher" || m === "break");
          const tName = u.teacherUid ? teacherName(u.teacherUid) : "";

          return (
            <div key={u.key} style={{ ...card, padding: "14px 16px" }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap", marginBottom: 10 }}>
                <div>
                  <span style={{ fontWeight: 700, fontSize: 15, color: "#111827" }}>{centre.name}</span>
                  {u.split && <span style={batchBadge}>{u.batchName}</span>}
                  <span style={{ marginLeft: 8, fontSize: 11, color: "#6b7280", background: "#f3f4f6", padding: "2px 8px", borderRadius: 99 }}>
                    {(u.split ? u.days : centre.daysOfWeek).join(" · ") || "no days"}{u.split && u.time ? ` · ${u.time}` : ""}
                  </span>
                  {isExtra && <span style={{ marginLeft: 6, fontSize: 11, color: "#166534", background: "#dcfce7", padding: "2px 8px", borderRadius: 99 }}>extra class</span>}
                  {classCancelled && <span style={{ marginLeft: 6, fontSize: 11, fontWeight: 700, color: "#4b5563", background: "#f3f4f6", border: "1px solid #d1d5db", padding: "2px 8px", borderRadius: 99 }}>🚫 Cancelled</span>}
                  {classCancelled && canCancel && (
                    <button type="button" onClick={() => undoCancel(u)} disabled={cancellingId === u.key}
                      title="Undo the cancellation — students get back the marks they had before"
                      style={{ marginLeft: 6, fontSize: 11, fontWeight: 700, color: "#4338ca", background: "#eef2ff", border: "1px solid #c7d2fe", padding: "2px 9px", borderRadius: 99, cursor: "pointer" }}>
                      {cancellingId === u.key ? "Undoing…" : "↩ Undo"}
                    </button>
                  )}
                  {tName && <TeacherChip name={tName} />}
                </div>
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <button onClick={() => markAllPresent(u)} style={btnSmall}>All present</button>
                  <button onClick={() => save(u)} disabled={pending === 0 || savingId === u.key}
                    style={{ ...btnPrimary, flex: "none", padding: "7px 16px", opacity: pending === 0 ? 0.5 : 1, cursor: pending === 0 ? "not-allowed" : "pointer" }}>
                    {savingId === u.key ? "Saving…" : pending > 0 ? `Save ${pending}` : "Saved"}
                  </button>
                  {canCancel && students.length > 0 && !classCancelled && (
                    <CancelClassMenu onChoose={() => setConfirmCancel(u.key)} disabled={cancellingId === u.key} />
                  )}
                </div>
              </div>

              {confirmCancel === u.key && (
                <CancelClassDialog
                  title={`Cancel class — ${unitTitle(u)}`}
                  detail={<>Are you sure you want to cancel the class on <b>{dow}, {dateLabel}</b>? All {students.length} student{students.length !== 1 ? "s" : ""} are marked <b>Cancelled (Teacher)</b>; anyone already on Break stays on Break. You can undo it afterwards.</>}
                  busy={cancellingId === u.key}
                  onConfirm={reason => doCancelClass(u, reason)}
                  onClose={() => setConfirmCancel(null)}
                />
              )}
              {cancelMsg?.id === u.key && (
                <div style={{ fontSize: 12, color: "#374151", background: "#f3f4f6", borderRadius: 8, padding: "6px 10px", marginBottom: 8 }}>{cancelMsg.text}</div>
              )}

              <div style={{ fontSize: 11, color: "#9ca3af", marginBottom: 8 }}>
                {counts.present} present · {counts.absent} absent
                {counts.other > 0 && ` · ${counts.other} other`}
                {counts.unmarked > 0 && (autoCount > 0
                  ? <span style={{ color: "#b45309", fontWeight: 600 }}> · {autoCount} unmarked → saved as Absent{students.some(s => autoStatus(u, s) === "break") ? " / Break (on break)" : ""}</span>
                  : ` · ${counts.unmarked} unmarked`)}
              </div>

              {students.length === 0 && (
                <div style={{ fontSize: 12.5, color: "#92400e", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: 8, padding: "9px 12px" }}>
                  No active students on {u.split ? "this batch" : "this centre"}&apos;s roster. A student shows here once their status is Active / Confirm and they have an admission number{u.split ? " and are in this batch" : ""} —{" "}
                  <a href={`/dashboard/enrollments?view=centers&centerId=${encodeURIComponent(centre.id)}&openModal=true`} style={{ color: "#4f46e5", fontWeight: 600 }}>open the centre</a>.
                </div>
              )}
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {students.map(s => {
                  const eff = effective(u.centreId, s.uid);
                  const auto = autoStatus(u, s);
                  const dirty = draft.has(`${u.centreId}|${s.uid}`) || !!auto;
                  return (
                    <div key={s.uid} style={{
                      display: "flex", alignItems: "center", gap: 8,
                      padding: "6px 8px", borderRadius: 8,
                      background: dirty ? "#eff6ff" : "transparent",
                    }}>
                      <span style={{ flex: 1, fontSize: 13, color: "#111827", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {s.name}
                        {s.instrument && <span style={{ color: "#9ca3af", fontSize: 11 }}> · {s.instrument}</span>}
                        {eff === "cancelled_teacher" && <span style={{ marginLeft: 6, fontSize: 10.5, fontWeight: 700, color: "#4b5563", background: "#f3f4f6", padding: "1px 7px", borderRadius: 99 }}>Cancelled</span>}
                      </span>
                      {QUICK_STATUSES.map(st => {
                        const on = eff === st;
                        const isAuto = !on && auto === st;   // will be written on Save unless changed
                        const { bg, fg } = STATUS_COLOR[st];
                        return (
                          <button key={st} onClick={() => pick(u.centreId, s.uid, st)}
                            title={isAuto ? `Not marked — saved as ${STATUS_LABEL[st]} unless you pick another` : undefined}
                            style={{
                              minWidth: 34, padding: "6px 8px", borderRadius: 7, cursor: "pointer", fontSize: 12, fontWeight: 700,
                              border: on ? `2px solid ${fg}` : isAuto ? `2px dashed ${fg}` : "1px solid #e5e7eb",
                              background: on ? bg : "#fff", color: on || isAuto ? fg : "#9ca3af", opacity: isAuto ? 0.75 : 1,
                            }}>
                            {STATUS_SHORT[st]}
                          </button>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}

/** Batch name badge — high contrast so split batches read as separate classes. */
const batchBadge: React.CSSProperties = {
  marginLeft: 8, fontSize: 11.5, fontWeight: 800, color: "#fff", background: "#4f46e5", padding: "2px 9px", borderRadius: 6,
};

function TeacherChip({ name }: { name: string }) {
  return (
    <span title="Teacher" style={{ marginLeft: 8, display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, fontWeight: 600, color: "#374151" }}>
      <span aria-hidden style={{ width: 20, height: 20, borderRadius: "50%", background: "#e0e7ff", color: "#4338ca", display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 10.5, fontWeight: 800 }}>
        {name.trim().charAt(0).toUpperCase()}
      </span>
      {name}
    </span>
  );
}

// ─── Main content ─────────────────────────────────────────────────────────────

function AttendanceContent() {
  const { user, loading: authLoading } = useAuthContext();
  const { filterCentres }              = useCentreAccess();
  const { wing }                       = useWing();

  const [tab,     setTab]     = useState<"today" | "history">("today");
  const [dayDate, setDayDate] = useState<string>(todayISO());
  // Center Suite deep link: ?date=YYYY-MM-DD&centerId=…[&unit=centreId|batchId]
  // opens the Today sheet on that day, showing only that class. Cleared by
  // "Show all classes". The plain sidebar link (no params) is unchanged.
  const [focus, setFocus] = useState<string | null>(null);
  // Deep link: ?range=this-week (Faculty Suite "Attended This Week") or ?tab=history
  // opens the Monthly Register on the current month, which holds this week's classes.
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    if (p.get("range") === "this-week" || p.get("tab") === "history") setTab("history");
    const d = p.get("date");
    if (d && /^d{4}-d{2}-d{2}$/.test(d) && !Number.isNaN(new Date(d + "T00:00:00").getTime())) setDayDate(d);
    const target = p.get("unit") || p.get("centerId") || p.get("classId");
    if (target) { setFocus(target); setTab("today"); }
  }, []);
  function clearFocus() {
    setFocus(null);
    window.history.replaceState(null, "", window.location.pathname);
  }
  const [month,   setMonth]   = useState<string>(currentMonth());
  const [centres, setCentres] = useState<CentreRow[]>([]);
  const [centresLoaded, setCentresLoaded] = useState(false);
  const [loading, setLoading] = useState(true);

  // Keep the loaded month in sync with whichever day the "Today" view is showing.
  useEffect(() => {
    const m = dayDate.slice(0, 7);
    if (m !== month) setMonth(m);
  }, [dayDate]); // eslint-disable-line react-hooks/exhaustive-deps

  // Per-centre data
  const [studentMap,    setStudentMap]    = useState<Map<string, StudentRow[]>>(new Map());
  const [attMap,        setAttMap]        = useState<Map<string, AttRec[]>>(new Map());
  const [extraMap,      setExtraMap]      = useState<Map<string, Set<string>>>(new Map());

  // Modal state
  const [modal,       setModal]       = useState<ModalState | null>(null);
  const [saving,      setSaving]      = useState(false);
  const [extraTarget, setExtraTarget] = useState<string | null>(null);   // centreId
  const [savingExtra, setSavingExtra] = useState(false);

  const today = todayISO();

  // ── Load centres ─────────────────────────────────────────────────────────
  useEffect(() => {
    if (authLoading || !user) return;
    (async () => {
      const snap = await getDocs(query(collection(db, "centers"), where("status", "==", "active")));
      const all: CentreRow[] = snap.docs
        .filter(d => inWing(d.data(), wing))
        .map(d => {
        const data = d.data() as Record<string, unknown>;
        return {
          id:         d.id,
          name:       (data.name       as string) || d.id,
          code:       (data.centerCode as string) || "",
          daysOfWeek: Array.isArray(data.daysOfWeek) ? (data.daysOfWeek as string[]) : [],
          teacherUid: (data.teacherUid as string) || "",
          batches:    Array.isArray(data.batches) ? (data.batches as CenterBatch[]) : [],
          timeSlot:   (data.timeSlot as string) || "",
        };
      });
      setCentres(filterCentres(all));
    })()
      .catch(console.error)
      .finally(() => setCentresLoaded(true));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authLoading, user, wing]);

  // Teacher names for the class cards (centre teacher, or each batch's own).
  const [teacherNames, setTeacherNames] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    if (authLoading || !user) return;
    getDocs(query(collection(db, "users"), where("role", "in", [ROLES.TEACHER, ROLES.CHIEF_TEACHER, ROLES.DIRECTOR, ROLES.ADMIN, ROLES.FOUNDER])))
      .then(snap => setTeacherNames(new Map(snap.docs.map(d =>
        [d.id, getTeacherDisplayName({ ...d.data(), uid: d.id } as unknown as Parameters<typeof getTeacherDisplayName>[0]) || String(d.data().displayName ?? "")]))))
      .catch(() => {});
  }, [authLoading, user]);
  const teacherName = useCallback((uid: string) => teacherNames.get(uid) ?? "", [teacherNames]);

  // ── Load students + attendance for all centres when month changes ─────────
  // Cache-then-refresh (lib/dataCache): reopening Attendance shows the last
  // rosters + marks for this month and centre list at once; loadAll refreshes.
  const shownKey = useRef("");
  const loadAll = useCallback(async (centreList: CentreRow[], m: string) => {
    if (!centreList.length) return;
    const key = `attendance:${m}:${centreList.map(c => c.id).sort().join(",")}`;
    const cached = getCached<AttendanceSnapshot>(key);
    if (cached) {
      setStudentMap(cached.studentMap); setAttMap(cached.attMap); setExtraMap(cached.extraMap);
      shownKey.current = key;
      setLoading(false);
    } else {
      setLoading(true);
    }
    try {
      const [yr, mo] = m.split("-").map(Number);
      const daysInM  = new Date(yr, mo, 0).getDate();
      const mStart   = `${m}-01`;
      const mEnd     = `${m}-${String(daysInM).padStart(2,"0")}`;

      // Batch load students and attendance for each centre
      const centreIds = centreList.map(c => c.id);

      // Students: one query per centre (Firestore limitation)
      const stuPromises = centreIds.map(cid =>
        getDocs(query(collection(db, "users"), where("role","==","student"), where("centerId","==",cid)))
      );
      // Attendance: one query per centre
      const attPromises = centreIds.map(cid =>
        getDocs(query(collection(db, "attendance"), where("centerId","==",cid)))
      );
      // Extra classes: use service function
      const extraPromises = centreIds.map(cid => getExtraClassesByCentre(cid, m));

      const [stuResults, attResults, extraResults] = await Promise.all([
        Promise.all(stuPromises),
        Promise.all(attPromises),
        Promise.all(extraPromises),
      ]);

      const newStudentMap = new Map<string, StudentRow[]>();
      const newAttMap     = new Map<string, AttRec[]>();
      const newExtraMap   = new Map<string, Set<string>>();

      centreIds.forEach((cid, i) => {
        // Roster = the centre's ACTIVE students (active / Confirm status + admission
        // number — the centre modal's rule). The Monthly Register also keeps anyone
        // with attendance here this month, so history doesn't vanish when a student
        // is cancelled or leaves mid-month (the Today view shows active only).
        const markedThisMonth = new Set(attResults[i].docs
          .filter(d => { const dt = (d.data().date as string) ?? ""; return dt >= mStart && dt <= mEnd; })
          .map(d => d.data().studentUid as string));
        const students: StudentRow[] = stuResults[i].docs
          .filter(d => isCurrentlyActiveStudent(d.data()) || markedThisMonth.has(d.id))
          .map(d => {
            const data = d.data() as Record<string, unknown>;
            const st   = ((data.status ?? data.studentStatus ?? "active") as string);
            return {
              uid:            d.id,
              name:           (data.displayName as string) || (data.name as string) || d.id,
              admissionNo:    String(data.admissionNumber || data.admissionNo || ""),
              batchId:        (data.batchId as string) || null,
              instrument:     (data.instrument  as string) || "",
              classType:      ((data.classType as string) === "personal" ? "personal" : "group") as "group" | "personal",
              classDays:      Array.isArray(data.classDays) ? (data.classDays as string[]) : [],
              breakStartDate: (st === "on_break" || st === "break_requested")
                ? ((data.breakStartDate as string) ?? null) : null,
              active:         isCurrentlyActiveStudent(data),
            };
          })
          .sort((a, b) => {
            if (a.classType !== b.classType) return a.classType === "group" ? -1 : 1;
            return a.name.localeCompare(b.name);
          });

        const attRecs: AttRec[] = attResults[i].docs
          .map(d => {
            const r = d.data() as Record<string, unknown>;
            return {
              id:         d.id,
              studentUid: r.studentUid as string,
              date:       (r.date as string) ?? "",
              status:     (r.status as AttendanceStatus) ?? "absent",
            };
          })
          .filter(r => r.date >= mStart && r.date <= mEnd);

        const extraSet = new Set(extraResults[i].map(e => e.date));

        newStudentMap.set(cid, students);
        newAttMap.set(cid, attRecs);
        newExtraMap.set(cid, extraSet);
      });

      setStudentMap(newStudentMap);
      setAttMap(newAttMap);
      setExtraMap(newExtraMap);
      shownKey.current = key;
      setCached<AttendanceSnapshot>(key, { studentMap: newStudentMap, attMap: newAttMap, extraMap: newExtraMap });
    } finally {
      setLoading(false);
    }
  }, []);

  // Marks saved on this page update the cache too, so coming back never shows stale marks.
  useEffect(() => {
    if (loading || !shownKey.current) return;
    setCached<AttendanceSnapshot>(shownKey.current, { studentMap, attMap, extraMap });
  }, [loading, studentMap, attMap, extraMap]);

  useEffect(() => {
    if (!centresLoaded) return;
    if (centres.length > 0) loadAll(centres, month);
    else setLoading(false);   // no centres in this wing — don't hang on the spinner
  }, [centresLoaded, centres, month, loadAll]);

  // ── Save attendance ───────────────────────────────────────────────────────
  async function handleSave(status: AttendanceStatus, dates: string[]) {
    if (!modal || !user) return;
    setSaving(true);
    const datesToSave = dates.length > 0 ? dates : [modal.date];
    try {
      await Promise.all(datesToSave.map(date =>
        saveCentreAttendance({
          studentUid: modal.studentUid,
          centerId:   modal.centreId,
          date,
          status,
          markedBy:   user.uid,
        })
      ));
      setAttMap(prev => {
        const next = new Map(prev);
        const recs = [...(next.get(modal.centreId) ?? [])];
        datesToSave.forEach(date => {
          const idx = recs.findIndex(r => r.studentUid === modal.studentUid && r.date === date);
          if (idx >= 0) recs[idx] = { ...recs[idx], status };
          else recs.push({ id: `${modal.studentUid}|${date}`, studentUid: modal.studentUid, date, status });
        });
        next.set(modal.centreId, recs);
        return next;
      });
      setModal(null);
    } finally {
      setSaving(false);
    }
  }

  // ── Save extra class ──────────────────────────────────────────────────────
  async function handleSaveExtra(date: string, note: string) {
    if (!extraTarget || !user) return;
    setSavingExtra(true);
    try {
      await saveExtraClass(extraTarget, date, user.uid, note);
      setExtraMap(prev => {
        const next = new Map(prev);
        const set  = new Set(next.get(extraTarget) ?? []);
        set.add(date);
        next.set(extraTarget, set);
        return next;
      });
      setExtraTarget(null);
    } finally {
      setSavingExtra(false);
    }
  }

  // ── One-click marks (History grid) ────────────────────────────────────────
  // Shown at once; saved after a short pause per cell, so clicking through
  // P → A → ☕ only writes the final choice.
  const patchAtt = useCallback((centreId: string, changes: { uid: string; date: string; status: AttendanceStatus }[]) => {
    setAttMap(prev => {
      const next = new Map(prev);
      const recs = [...(next.get(centreId) ?? [])];
      for (const ch of changes) {
        const idx = recs.findIndex(r => r.studentUid === ch.uid && r.date === ch.date);
        if (idx >= 0) recs[idx] = { ...recs[idx], status: ch.status };
        else recs.push({ id: `${ch.uid}|${ch.date}`, studentUid: ch.uid, date: ch.date, status: ch.status });
      }
      next.set(centreId, recs);
      return next;
    });
  }, []);

  const pendingSaves = useRef(new Map<string, { timer: ReturnType<typeof setTimeout>; run: () => Promise<void> }>());
  const [savingCount, setSavingCount] = useState(0);
  const [quickErr,    setQuickErr]    = useState("");

  function quickSet(centreId: string, uid: string, date: string, status: AttendanceStatus) {
    if (!user) return;
    const markedBy = user.uid;
    patchAtt(centreId, [{ uid, date, status }]);
    const key  = `${centreId}|${uid}|${date}`;
    const prev = pendingSaves.current.get(key);
    if (prev) clearTimeout(prev.timer);
    else setSavingCount(n => n + 1);
    const run = async () => {
      pendingSaves.current.delete(key);
      try {
        await saveCentreAttendance({ studentUid: uid, centerId: centreId, date, status, markedBy });
      } catch (err) {
        console.error("[attendance] quick mark:", err);
        setQuickErr("Some marks couldn't be saved — check your connection and reload the page.");
      } finally {
        setSavingCount(n => n - 1);
      }
    };
    pendingSaves.current.set(key, { timer: setTimeout(run, 700), run });
  }

  // Leaving the page: save anything still waiting.
  useEffect(() => {
    const pending = pendingSaves.current;
    return () => { for (const p of pending.values()) { clearTimeout(p.timer); void p.run(); } };
  }, []);

  // ── History filters + export ──────────────────────────────────────────────
  const [centreFilter, setCentreFilter] = useState<string>("all");
  const [batchFilter,  setBatchFilter]  = useState<BatchFilter>("all");
  const [exporting,    setExporting]    = useState<"" | "csv" | "pdf">("");
  useEffect(() => { setBatchFilter("all"); }, [centreFilter]);
  useEffect(() => {
    if (centreFilter !== "all" && !centres.some(c => c.id === centreFilter)) setCentreFilter("all");
  }, [centres, centreFilter]);

  const selectedCentre = centres.find(c => c.id === centreFilter) ?? null;
  const visibleCentres = selectedCentre ? [selectedCentre] : centres;
  const effectiveBatch: BatchFilter = selectedCentre ? batchFilter : "all";

  async function handleExport(kind: "csv" | "pdf") {
    const sections: ReportSection[] = visibleCentres.map(c => {
      const { dates, rows } = buildMatrix(c, studentMap.get(c.id) ?? [], attMap.get(c.id) ?? [],
        extraMap.get(c.id) ?? new Set(), month, today, effectiveBatch);
      const batchLabel = effectiveBatch === "all" ? "" : effectiveBatch === "general" ? "General Batch"
        : c.batches.find(b => b.id === effectiveBatch)?.name ?? "";
      return { centreName: c.name, batchLabel, dates, rows };
    }).filter(s => s.rows.length > 0);
    if (sections.length === 0) return;
    setExporting(kind);
    try {
      if (kind === "csv") exportMonthlyCsv(month, sections);
      else await exportMonthlyPdf(month, sections);
    } finally {
      setExporting("");
    }
  }

  // ── Render ────────────────────────────────────────────────────────────────
  if (authLoading) return null;

  const tabBtn = (key: "today" | "history", label: string): React.CSSProperties => ({
    padding: "8px 16px", borderRadius: 8, cursor: "pointer", fontSize: 13, fontWeight: 700,
    border: tab === key ? "2px solid #4f46e5" : "1px solid #e5e7eb",
    background: tab === key ? "#ede9fe" : "#fafafa",
    color: tab === key ? "#4f46e5" : "#374151",
  });

  return (
    // Centred, width-capped like Admissions (1100) so names and P/A controls stay
    // close on wide screens; the History month grid gets more room for its 31
    // date columns. Below the cap it's full width, as before.
    <div style={{ fontFamily: "inherit", width: "100%", maxWidth: tab === "today" ? 1100 : 1400, margin: "0 auto" }}>
      {/* Header */}
      <div style={{ marginBottom: 16, display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
        <div>
          <h1 style={{ fontSize: 22, fontWeight: 700, color: "#111827", margin: 0 }}>Attendance</h1>
          <p style={{ fontSize: 13, color: "#6b7280", marginTop: 4, margin: 0 }}>
            {tab === "today" ? "Mark the batches that have class on a given day" : "Every class day of the month per student — click to mark, export for records"}
          </p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button onClick={() => setTab("today")} style={tabBtn("today", "Today")}>Today</button>
          <button onClick={() => setTab("history")} style={tabBtn("history", "Monthly")}>Monthly Register</button>
        </div>
      </div>

      {loading && (
        <div style={{ textAlign: "center", padding: "64px 0", color: "#9ca3af", fontSize: 14 }}>
          Loading…
        </div>
      )}

      {!loading && centres.length === 0 && (
        <div style={{ textAlign: "center", padding: "64px 0" }}>
          <div style={{ fontSize: 36, marginBottom: 10 }}>🏫</div>
          <p style={{ color: "#6b7280", fontSize: 14, marginBottom: 4 }}>
            No {isSchoolOfMusic(wing) ? "Rol's School of Music " : ""}batches yet.
          </p>
          <p style={{ color: "#9ca3af", fontSize: 12 }}>
            Create a centre with class-days and enrol students into it to start marking attendance.
          </p>
        </div>
      )}

      {/* ── Today tab ── */}
      {!loading && centres.length > 0 && tab === "today" && (
        <TodayView
          date={dayDate}
          setDate={setDayDate}
          focus={focus}
          onClearFocus={clearFocus}
          centres={centres}
          studentMap={studentMap}
          attMap={attMap}
          extraMap={extraMap}
          userUid={user?.uid ?? ""}
          canCancel={canCancelClass(user?.role)}
          onCleared={(centreId, uids, d) => {
            const gone = new Set(uids);
            setAttMap(prev => {
              const next = new Map(prev);
              next.set(centreId, (next.get(centreId) ?? []).filter(r => !(r.date === d && gone.has(r.studentUid))));
              return next;
            });
          }}
          teacherName={teacherName}
          onSaved={(centreId, changes) => {
            setAttMap(prev => {
              const next = new Map(prev);
              const recs = [...(next.get(centreId) ?? [])];
              for (const ch of changes) {
                const idx = recs.findIndex(r => r.studentUid === ch.uid && r.date === ch.date);
                if (idx >= 0) recs[idx] = { ...recs[idx], status: ch.status };
                else recs.push({ id: `${ch.uid}|${ch.date}`, studentUid: ch.uid, date: ch.date, status: ch.status });
              }
              next.set(centreId, recs);
              return next;
            });
          }}
        />
      )}

      {/* ── History tab (month grid) ── */}
      {!loading && centres.length > 0 && tab === "history" && (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
            <input type="month" value={month} min={minMonth()} max={maxBreakMonth()}
              onChange={e => e.target.value && setMonth(e.target.value)} style={inputStyle} aria-label="Month" />
            {month !== currentMonth() && (
              <button onClick={() => setMonth(currentMonth())} style={btnGhost}>← This month</button>
            )}
            <select value={centreFilter} onChange={e => setCentreFilter(e.target.value)} style={inputStyle} aria-label="Centre">
              <option value="all">All centres</option>
              {centres.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            {selectedCentre && selectedCentre.batches.length > 0 && (
              <select value={batchFilter} onChange={e => setBatchFilter(e.target.value)} style={inputStyle} aria-label="Batch">
                <option value="all">All batches</option>
                {selectedCentre.batches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                <option value="general">General Batch (no batch)</option>
              </select>
            )}
            <div style={{ marginLeft: "auto", display: "flex", gap: 6, alignItems: "center" }}>
              {savingCount > 0 && <span style={{ fontSize: 12, color: "#6b7280" }}>Saving…</span>}
              <span style={{ fontSize: 12, color: "#6b7280", fontWeight: 600 }}>Export Monthly Report:</span>
              <button onClick={() => handleExport("csv")} disabled={!!exporting} style={btnSmall}>
                {exporting === "csv" ? "…" : "⬇ CSV"}
              </button>
              <button onClick={() => handleExport("pdf")} disabled={!!exporting} style={btnSmall}>
                {exporting === "pdf" ? "Preparing…" : "⬇ PDF"}
              </button>
            </div>
          </div>
          <div style={{ display: "flex", gap: 10, marginBottom: 4, flexWrap: "wrap", alignItems: "center" }}>
            {ALL_STATUSES.map(s => (
              <span key={s} style={{ fontSize: 11, display: "flex", alignItems: "center", gap: 4, color: STATUS_COLOR[s].fg, background: STATUS_COLOR[s].bg, padding: "2px 8px", borderRadius: 99 }}>
                <b>{STATUS_SHORT[s]}</b> {STATUS_LABEL[s]}
              </span>
            ))}
            <span style={{ fontSize: 11, color: "#9ca3af" }}>– not a class day</span>
          </div>
          <p style={{ fontSize: 12, color: "#6b7280", margin: "6px 0 12px" }}>
            Click a cell to cycle <b>P → A → ☕ → CT</b>; it saves automatically. Right-click (long-press on a phone) for all options.
          </p>
          {quickErr && (
            <div style={{ fontSize: 13, color: "#dc2626", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 8, padding: "8px 12px", marginBottom: 12 }}>
              {quickErr}
            </div>
          )}
          {visibleCentres.flatMap(centre => {
            // A centre with 2+ batches shows one card per batch (lib/batchUnits),
            // unless a single batch is already picked in the Batch filter.
            const units = effectiveBatch === "all"
              ? centreUnits(centre, studentMap.get(centre.id) ?? [])
              : [null];
            return units.map(u => {
              const bf: BatchFilter = u && u.split ? (u.batchId ?? "general") : effectiveBatch;
              const tUid = u ? u.teacherUid
                : effectiveBatch !== "all" && effectiveBatch !== "general"
                  ? (centre.batches.find(b => b.id === effectiveBatch)?.teacherUid || centre.teacherUid)
                  : centre.teacherUid;
              return (
                <CentreCard
                  key={u?.key ?? centre.id}
                  centre={centre}
                  students={studentMap.get(centre.id) ?? []}
                  attendance={attMap.get(centre.id) ?? []}
                  extraDates={extraMap.get(centre.id) ?? new Set()}
                  month={month}
                  today={today}
                  batchFilter={bf}
                  teacherName={tUid ? teacherName(tUid) : ""}
                  onCellClick={setModal}
                  onQuickSet={quickSet}
                  onAddExtra={() => setExtraTarget(centre.id)}
                />
              );
            });
          })}
        </>
      )}

      {/* Cell modal */}
      {modal && (
        <CellModal
          state={modal}
          onSave={handleSave}
          onClose={() => setModal(null)}
          saving={saving}
        />
      )}

      {/* Extra class modal */}
      {extraTarget && (
        <ExtraClassModal
          centreId={extraTarget}
          month={month}
          existingDates={(() => {
            const c   = centres.find(c => c.id === extraTarget)!;
            const all = datesInMonth(month);
            const ex  = extraMap.get(extraTarget) ?? new Set<string>();
            // All already-scheduled dates (regular + extra)
            return new Set(all.filter(d => isScheduled(d, c, ex)));
          })()}
          onSave={handleSaveExtra}
          onClose={() => setExtraTarget(null)}
          saving={savingExtra}
        />
      )}
    </div>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const card: React.CSSProperties = {
  background: "#fff", border: "1px solid #e5e7eb", borderRadius: 10,
  padding: "16px 20px", marginBottom: 20, boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
};
const th: React.CSSProperties = {
  padding: "7px 10px", textAlign: "left", fontSize: 11, fontWeight: 700,
  color: "#6b7280", borderBottom: "2px solid #e5e7eb", whiteSpace: "nowrap",
  background: "#f9fafb",
};
// First column stays put while the date columns scroll sideways.
const stickyCol: React.CSSProperties = {
  position: "sticky", left: 0, zIndex: 1, boxShadow: "1px 0 0 #e5e7eb",
};
const td: React.CSSProperties = {
  padding: "8px 10px", verticalAlign: "middle", borderBottom: "1px solid #f3f4f6",
};
const overlay: React.CSSProperties = {
  position: "fixed", inset: 0, background: "rgba(0,0,0,0.35)", zIndex: 1000,
  display: "flex", alignItems: "center", justifyContent: "center",
};
const modal: React.CSSProperties = {
  background: "#fff", borderRadius: 12, padding: "24px", width: 340, maxWidth: "90vw",
  boxShadow: "0 20px 60px rgba(0,0,0,0.2)",
};
const inputStyle: React.CSSProperties = {
  padding: "8px 12px", border: "1px solid #d1d5db", borderRadius: 7,
  fontSize: 13, outline: "none", color: "#111827", background: "#fff",
  cursor: "pointer",
};
const labelStyle: React.CSSProperties = {
  display: "flex", flexDirection: "column", gap: 5,
  fontSize: 11, fontWeight: 600, color: "#6b7280", textTransform: "uppercase", letterSpacing: 0.5,
};
const btnPrimary: React.CSSProperties = {
  flex: 1, padding: "10px 0", borderRadius: 8, border: "none",
  background: "#1d4ed8", color: "#fff", fontWeight: 700, fontSize: 13, cursor: "pointer",
};
const btnGhost: React.CSSProperties = {
  padding: "8px 14px", borderRadius: 7, border: "1px solid #d1d5db",
  background: "#fff", color: "#374151", fontSize: 13, cursor: "pointer",
};
const btnSmall: React.CSSProperties = {
  padding: "5px 12px", borderRadius: 6, border: "1px solid #d1d5db",
  background: "#fff", color: "#374151", fontSize: 12, fontWeight: 600, cursor: "pointer",
};
