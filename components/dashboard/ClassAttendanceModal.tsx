"use client";

// Center Suite → click a class (Today's Classes card, a Faculty Availability
// row, or a weekly drill-down student) → this popup shows that class's
// attendance for that date in place: who is Present / Absent / Break /
// Cancelled / Not marked, the cancellation note, and quick marking.
// "Open full Attendance" still links to /dashboard/attendance. Both wings.

import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { collection, doc, getDoc, getDocs, query, where } from "firebase/firestore";
import { db } from "@/config/firebase";
import { useAuthContext } from "@/features/auth/AuthContext";
import { getCenterById } from "@/services/center/center.service";
import { getAttendanceByCentreDate, saveCentreAttendance, type AttendanceStatus } from "@/services/attendance/attendance.service";
import { isCurrentlyActiveStudent } from "@/lib/activeStudents";
import { centreUnits, studentUnitKey } from "@/lib/batchUnits";
import { classMarkState } from "@/lib/attendanceStatus";
import { getTeacherDisplayName } from "@/lib/teacherName";
import type { Center } from "@/types";

export interface AttendanceSession {
  /** Centre id, or "centreId|batchId" for one batch of a split centre. */
  unitKey: string;
  date: string;          // YYYY-MM-DD
  centreName?: string;
  timeLabel?: string;
  teacherName?: string;
}

const STATUS: Record<string, { label: string; fg: string; bg: string }> = {
  present:           { label: "Present",        fg: "#15803d", bg: "#dcfce7" },
  absent:            { label: "Absent",         fg: "#b91c1c", bg: "#fee2e2" },
  break:             { label: "Break",          fg: "#b45309", bg: "#fef3c7" },
  cancelled_teacher: { label: "Cancelled",      fg: "#475569", bg: "#f1f5f9" },
  cancelled_student: { label: "Not Assigned",   fg: "#475569", bg: "#f1f5f9" },
  "":                { label: "Not marked",     fg: "#b91c1c", bg: "transparent" },
};
const QUICK: { s: AttendanceStatus; label: string }[] = [
  { s: "present", label: "P" }, { s: "absent", label: "A" }, { s: "break", label: "Break" },
];

interface Row { uid: string; name: string; admNo: string; status: string; onRoster: boolean }

export default function ClassAttendanceModal({ session, onClose, onChanged }: {
  session: AttendanceSession;
  onClose: () => void;
  /** After a mark is saved — the page refreshes its badges quietly. */
  onChanged?: () => void;
}) {
  const { user } = useAuthContext();
  const cid = session.unitKey.split("|")[0];
  const [centre, setCentre] = useState<Center | null>(null);
  const [teacher, setTeacher] = useState(session.teacherName ?? "");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [cancelNote, setCancelNote] = useState<{ cancelled: boolean; reason: string | null }>({ cancelled: false, reason: null });
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    try {
      const [c, studentsSnap, recs, cancelSnap] = await Promise.all([
        getCenterById(cid).catch(() => null),
        getDocs(query(collection(db, "users"), where("centerId", "==", cid))),
        getAttendanceByCentreDate(cid, session.date),
        getDoc(doc(db, "class_cancellations", `${cid}_${session.date}`)).catch(() => null),
      ]);
      setCentre(c);
      setCancelNote({ cancelled: !!cancelSnap?.exists(), reason: (cancelSnap?.exists() ? cancelSnap.data().reason : null) ?? null });

      const inUnit = (batchId: string | null | undefined) => !c || session.unitKey === cid || studentUnitKey(c, batchId ?? null) === session.unitKey;
      const people = new Map(studentsSnap.docs.map(d => [d.id, d.data()]));
      const byUid = new Map(recs.map(r => [r.studentUid, String(r.status ?? "")]));
      const out: Row[] = [];
      for (const [uid, d] of people) {
        if (d.role !== "student") continue;
        const active = isCurrentlyActiveStudent(d, new Set([cid]));
        const marked = byUid.has(uid);
        if (!inUnit(d.batchId as string | null)) continue;
        if (!active && !marked) continue;
        out.push({ uid, name: String(d.displayName ?? d.name ?? "Unnamed"), admNo: String(d.admissionNumber ?? d.admissionNo ?? ""), status: byUid.get(uid) ?? "", onRoster: active });
      }
      // Marked here but no longer in this centre (moved / inactive) — still shown.
      if (session.unitKey === cid) {
        for (const r of recs) {
          if (people.has(r.studentUid)) continue;
          const s = await getDoc(doc(db, "users", r.studentUid)).catch(() => null);
          const d = s?.exists() ? s.data() : {};
          out.push({ uid: r.studentUid, name: String(d.displayName ?? d.name ?? "Unknown student"), admNo: String(d.admissionNumber ?? ""), status: String(r.status ?? ""), onRoster: false });
        }
      }
      out.sort((a, b) => a.name.localeCompare(b.name));
      setRows(out);

      if (!session.teacherName && c) {
        const unit = centreUnits(c, []).find(u => u.key === session.unitKey) ?? centreUnits(c, [])[0];
        const tuid = unit?.teacherUid || c.teacherUid;
        if (tuid) {
          const t = await getDoc(doc(db, "users", tuid)).catch(() => null);
          if (t?.exists()) setTeacher(getTeacherDisplayName({ ...t.data(), uid: t.id } as Parameters<typeof getTeacherDisplayName>[0]));
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setRows([]);
    }
  }, [cid, session.unitKey, session.date, session.teacherName]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function mark(uid: string, status: AttendanceStatus) {
    if (!user) return;
    setSaving(uid); setError("");
    try {
      await saveCentreAttendance({ studentUid: uid, centerId: cid, date: session.date, status, markedBy: user.uid });
      setRows(prev => prev?.map(r => r.uid === uid ? { ...r, status } : r) ?? prev);
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save — try again.");
    } finally {
      setSaving(null);
    }
  }

  const today = new Date().toISOString().slice(0, 10);
  const canMark = !!user && session.date <= today;

  const counts = useMemo(() => {
    const c = { present: 0, absent: 0, break: 0, cancelled: 0, pending: 0 };
    (rows ?? []).forEach(r => {
      if (r.status === "present") c.present++;
      else if (r.status === "absent") c.absent++;
      else if (r.status === "break") c.break++;
      else if (r.status.startsWith("cancelled")) c.cancelled++;
      else c.pending++;
    });
    return c;
  }, [rows]);

  const overall = useMemo(() => {
    if (!rows) return null;
    const roster = new Set(rows.filter(r => r.onRoster).map(r => r.uid));
    const recs = rows.filter(r => r.status).map(r => ({ studentUid: r.uid, status: r.status }));
    if (cancelNote.cancelled || (recs.length > 0 && recs.some(r => r.status === "cancelled_teacher") && recs.every(r => r.status.startsWith("cancelled") || r.status === "break")))
      return { label: "🚫 Cancelled", fg: "#475569", bg: "#f1f5f9" };
    const { state, marked, expected } = classMarkState(recs, roster);
    if (state === "complete") return { label: "✓ Marked", fg: "#15803d", bg: "#dcfce7" };
    if (state === "partial")  return { label: `◐ Partly · ${marked}/${expected}`, fg: "#b45309", bg: "#fef3c7" };
    if (session.date > today) return { label: "Upcoming", fg: "#1d4ed8", bg: "#dbeafe" };
    return { label: "⚠️ Pending", fg: "#b91c1c", bg: "#fee2e2" };
  }, [rows, cancelNote.cancelled, session.date, today]);

  const unit = centre ? centreUnits(centre, []).find(u => u.key === session.unitKey) : undefined;
  const name = session.centreName ?? (centre ? `${centre.name}${unit?.split ? ` · ${unit.batchName}` : ""}` : "Class");
  const time = session.timeLabel ?? unit?.time ?? centre?.timeSlot ?? "";
  const dateLabel = new Date(session.date + "T00:00:00").toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  const fullHref = `/dashboard/attendance?${new URLSearchParams({ date: session.date, centerId: cid, ...(session.unitKey !== cid ? { unit: session.unitKey } : {}) }).toString()}`;

  return createPortal(
    <div style={m.backdrop} onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={`${name} attendance`} style={m.dialog}>
        <div style={m.header}>
          <div style={{ minWidth: 0 }}>
            <div style={m.title}>{name}</div>
            <div style={m.sub}>
              <b>{dateLabel}</b>{time ? ` · ${time}` : ""}{teacher ? ` · ${teacher}` : ""}
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
            {overall && <span style={{ ...m.pill, color: overall.fg, background: overall.bg }}>{overall.label}</span>}
            <button type="button" onClick={onClose} aria-label="Close" style={m.x}>✕</button>
          </div>
        </div>

        {rows && rows.length > 0 && (
          <div style={m.counts}>
            <span style={{ color: "#15803d" }}>{counts.present} Present</span>
            <span style={{ color: "#b91c1c" }}>{counts.absent} Absent</span>
            {counts.break > 0 && <span style={{ color: "#b45309" }}>{counts.break} Break</span>}
            {counts.cancelled > 0 && <span style={{ color: "#475569" }}>{counts.cancelled} Cancelled</span>}
            {counts.pending > 0 && <span style={{ color: "#b91c1c" }}>{counts.pending} Not marked</span>}
          </div>
        )}

        {cancelNote.cancelled && (
          <div style={m.note}>🚫 Class cancelled{cancelNote.reason ? ` — ${cancelNote.reason}` : ""}</div>
        )}

        <div style={m.body}>
          {rows === null ? (
            <div style={m.empty}>Loading attendance…</div>
          ) : rows.length === 0 ? (
            <div style={m.empty}>No active students in this class.</div>
          ) : rows.map(r => {
            const st = STATUS[r.status] ?? { label: r.status, fg: "#475569", bg: "#f1f5f9" };
            return (
              <div key={r.uid} style={m.row}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 700, fontSize: 14, color: "var(--color-text-primary)" }}>{r.name}</div>
                  <div style={{ fontSize: 11.5, color: "var(--color-text-muted)" }}>
                    {r.admNo || "No adm. no."}{r.onRoster ? "" : " · not on the current roster"}
                  </div>
                </div>
                <span style={{ ...m.status, color: st.fg, background: st.bg }}>{st.label}</span>
                {canMark && (
                  <div style={{ display: "flex", gap: 4 }}>
                    {QUICK.map(q => (
                      <button key={q.s} type="button" disabled={saving === r.uid || r.status === q.s}
                        onClick={() => mark(r.uid, q.s)}
                        title={`Mark ${STATUS[q.s].label}`}
                        style={{ ...m.qbtn, ...(r.status === q.s ? { background: STATUS[q.s].bg, color: STATUS[q.s].fg, borderColor: "transparent", cursor: "default" } : {}), ...(saving === r.uid ? { opacity: 0.5 } : {}) }}>
                        {q.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          {error && <div style={m.error} role="alert">{error}</div>}
        </div>

        <div style={m.footer}>
          <Link href={fullHref} style={m.link}>Open full Attendance ↗</Link>
          <button type="button" onClick={onClose} style={m.close}>Close</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

const m: Record<string, React.CSSProperties> = {
  backdrop: { position: "fixed", inset: 0, zIndex: 1100, background: "rgba(15,23,42,0.5)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 },
  dialog:   { width: "min(620px, 100%)", maxHeight: "88vh", display: "flex", flexDirection: "column", background: "var(--color-surface)", color: "var(--color-text-primary)", border: "1px solid var(--color-border)", borderRadius: 16, boxShadow: "0 24px 64px rgba(0,0,0,0.28)", overflow: "hidden" },
  header:   { display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, padding: "16px 20px", borderBottom: "1px solid var(--color-border)" },
  title:    { fontSize: 18, fontWeight: 800, overflowWrap: "anywhere" },
  sub:      { fontSize: 13, color: "var(--color-text-secondary)", marginTop: 3 },
  pill:     { fontSize: 12, fontWeight: 800, borderRadius: 99, padding: "3px 10px", whiteSpace: "nowrap" },
  x:        { width: 32, height: 32, borderRadius: 8, border: "1px solid var(--color-border)", background: "var(--color-surface-2)", color: "var(--color-text-primary)", cursor: "pointer" },
  counts:   { display: "flex", flexWrap: "wrap", gap: 14, padding: "10px 20px", fontSize: 12.5, fontWeight: 700, borderBottom: "1px solid var(--color-border)" },
  note:     { margin: "10px 20px 0", padding: "8px 12px", borderRadius: 8, background: "var(--color-surface-2)", fontSize: 13, color: "var(--color-text-secondary)" },
  body:     { padding: "6px 20px 12px", overflowY: "auto" },
  row:      { display: "flex", alignItems: "center", gap: 10, padding: "10px 0", borderBottom: "1px solid var(--color-border)", flexWrap: "wrap" },
  status:   { fontSize: 12, fontWeight: 700, borderRadius: 99, padding: "2px 10px", whiteSpace: "nowrap" },
  qbtn:     { minWidth: 30, padding: "4px 8px", borderRadius: 7, border: "1px solid var(--color-border)", background: "var(--color-surface-2)", color: "var(--color-text-primary)", fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" },
  empty:    { padding: "28px 0", textAlign: "center", fontSize: 13, color: "var(--color-text-muted)" },
  error:    { marginTop: 10, fontSize: 13, color: "var(--color-danger)" },
  footer:   { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, padding: "12px 20px", borderTop: "1px solid var(--color-border)", background: "var(--color-surface-2)" },
  link:     { fontSize: 13, fontWeight: 700, color: "#4f46e5", textDecoration: "none" },
  close:    { padding: "9px 18px", borderRadius: 9, border: "1px solid var(--color-border)", background: "var(--color-surface)", color: "var(--color-text-primary)", fontSize: 13, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" },
};
