"use client";

import { useEffect, useMemo, useState } from "react";

/** One recurring class of the teacher (a centre, or one batch of a split centre). */
export interface WeeklyClass {
  key:          string;
  centreId:     string;
  centreName:   string;
  /** Short wing tag ("ROL+" / "SoM"); shown only when the teacher teaches in 2+ wings. */
  wingLabel?:   string;
  wingTone?:    "rol" | "som";
  batchName?:   string;
  /** Weekdays, 0 = Sun … 6 = Sat. */
  days:         number[];
  /** "17:00–18:00" (day names already stripped), or "" when unknown. */
  time:         string;
  /** Active students; null when not known. */
  studentCount: number | null;
}

const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
/** Monday of the week holding `iso`. */
function mondayOf(iso: string): Date {
  const d = new Date(iso + "T00:00:00");
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}
/** Minutes from midnight of the slot's start, for ordering a day's classes. */
function startMinutes(time: string): number {
  const m = time.match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
  if (!m) return 24 * 60;
  let h = parseInt(m[1]);
  if (m[3]) { const pm = m[3].toUpperCase() === "PM"; if (pm && h < 12) h += 12; if (!pm && h === 12) h = 0; }
  return h * 60 + parseInt(m[2]);
}

export default function WeeklyScheduleModal({ classes, today, initialDate, onClose, onOpenCentre }: {
  classes:      WeeklyClass[];
  /** Real today (YYYY-MM-DD) — highlighted. */
  today:        string;
  /** Day whose week opens first. */
  initialDate:  string;
  onClose:      () => void;
  /** Open a centre's class window (Faculty Suite pop-up). */
  onOpenCentre?: (centreId: string) => void;
}) {
  const [weekStart, setWeekStart] = useState(() => ymd(mondayOf(initialDate)));
  const thisWeek = ymd(mondayOf(today));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const shiftWeek = (n: number) => {
    const d = new Date(weekStart + "T00:00:00");
    d.setDate(d.getDate() + n * 7);
    setWeekStart(ymd(d));
  };

  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => {
    const d = new Date(weekStart + "T00:00:00");
    d.setDate(d.getDate() + i);
    const dow = d.getDay();
    const list = classes.filter(c => c.days.includes(dow))
      .sort((a, b) => startMinutes(a.time) - startMinutes(b.time) || a.centreName.localeCompare(b.centreName));
    return { iso: ymd(d), date: d, dow, list };
  }), [weekStart, classes]);

  const total = days.reduce((n, d) => n + d.list.length, 0);
  const end = days[6].date;
  const range = `${days[0].date.toLocaleDateString("en-IN", { day: "numeric", month: "short" })} – ${end.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}`;

  const navBtn: React.CSSProperties = {
    height: 32, padding: "0 12px", borderRadius: 8, border: "1px solid #e5e7eb", background: "#fff",
    color: "#374151", fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap",
  };

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 950, background: "rgba(15,23,42,0.5)", backdropFilter: "blur(3px)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
      onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label="Weekly schedule"
        style={{ width: "100%", maxWidth: 1100, maxHeight: "calc(100dvh - 32px)", display: "flex", flexDirection: "column", background: "#fff", borderRadius: 16, boxShadow: "0 24px 64px rgba(15,23,42,0.35)", overflow: "hidden" }}>

        {/* Header */}
        <div style={{ padding: "18px 22px 14px", borderBottom: "1px solid #f1f5f9", display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 20, fontWeight: 700, color: "#111827", letterSpacing: "-0.01em" }}>Weekly Schedule</div>
            <div style={{ fontSize: 12.5, color: "#6b7280", marginTop: 3 }}>
              {range} · {total} class{total === 1 ? "" : "es"}
            </div>
          </div>
          <div style={{ display: "flex", gap: 6, marginLeft: "auto", flexWrap: "wrap" }}>
            <button type="button" style={navBtn} onClick={() => shiftWeek(-1)}>‹ Prev Week</button>
            <button type="button" style={{ ...navBtn, ...(weekStart === thisWeek ? { background: "#4338ca", color: "#fff", borderColor: "#4338ca" } : {}) }}
              onClick={() => setWeekStart(thisWeek)}>This Week</button>
            <button type="button" style={navBtn} onClick={() => shiftWeek(1)}>Next Week ›</button>
            <button type="button" onClick={onClose} aria-label="Close" style={{ ...navBtn, marginLeft: 6 }}>Close ✕</button>
          </div>
        </div>

        {/* Days: one column each on wide screens, stacked on phones */}
        <div style={{ padding: "14px 18px 20px", overflowY: "auto", overscrollBehavior: "contain", flex: 1 }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10 }}>
            {days.map(d => {
              const isToday = d.iso === today;
              return (
                <div key={d.iso} style={{
                  borderRadius: 12, border: isToday ? "2px solid #4338ca" : "1px solid #e5e7eb",
                  background: isToday ? "#eef2ff" : d.list.length ? "#fff" : "#f8fafc",
                  padding: "10px 10px 12px", display: "flex", flexDirection: "column", gap: 8, minHeight: 120,
                }}>
                  <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 6 }}>
                    <span style={{ fontSize: 13, fontWeight: 800, color: isToday ? "#3730a3" : "#111827" }}>{DAY_SHORT[d.dow]}</span>
                    <span style={{ fontSize: 12, fontWeight: 600, color: isToday ? "#4338ca" : "#6b7280" }}>
                      {d.date.toLocaleDateString("en-IN", { day: "numeric", month: "short" })}
                      {isToday && " · Today"}
                    </span>
                  </div>
                  {d.list.length === 0 ? (
                    <div style={{ fontSize: 12, color: "#9ca3af", marginTop: 6 }}>No classes</div>
                  ) : d.list.map(c => (
                    <button key={c.key} type="button"
                      onClick={onOpenCentre ? () => onOpenCentre(c.centreId) : undefined}
                      title={onOpenCentre ? `Open ${c.centreName}` : undefined}
                      className="transition-colors hover:border-indigo-300"
                      style={{
                        textAlign: "left", width: "100%", borderRadius: 9, border: "1px solid #e5e7eb", background: "#fff",
                        padding: "8px 9px", cursor: onOpenCentre ? "pointer" : "default", fontFamily: "inherit",
                        display: "flex", flexDirection: "column", gap: 3, boxShadow: "inset 3px 0 0 #6366f1",
                      }}>
                      <span style={{ fontSize: 12.5, fontWeight: 700, color: "#111827", lineHeight: 1.25 }}>{c.centreName}</span>
                      {c.batchName && <span style={{ fontSize: 11, fontWeight: 600, color: "#4338ca" }}>{c.batchName}</span>}
                      <span style={{ fontSize: 11.5, color: "#374151", fontVariantNumeric: "tabular-nums" }}>{c.time || "Time not set"}</span>
                      <span style={{ display: "flex", gap: 5, flexWrap: "wrap", alignItems: "center", marginTop: 1 }}>
                        <span style={{ fontSize: 10.5, fontWeight: 700, color: "#475569", background: "#f1f5f9", borderRadius: 6, padding: "1px 6px" }}>
                          {c.studentCount === null ? "— students" : `${c.studentCount} student${c.studentCount === 1 ? "" : "s"}`}
                        </span>
                        {c.wingLabel && (
                          <span style={{ fontSize: 10.5, fontWeight: 700, borderRadius: 6, padding: "1px 6px",
                            background: c.wingTone === "som" ? "#fef3c7" : "#e0f2fe", color: c.wingTone === "som" ? "#92400e" : "#0369a1" }}>
                            {c.wingLabel}
                          </span>
                        )}
                      </span>
                    </button>
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
