"use client";

// =============================================================================
// Break calendar — pick a break's last day (max 3 months from the start).
// Class days are highlighted, the chosen range is shaded and a live summary
// shows how many scheduled classes it covers ("6 classes · 2 Dec – 21 Dec").
// Used in My Classes (Mark break) and the Faculty Suite register. Both wings.
// =============================================================================

import { useState } from "react";
import { breakEndDate, classDatesBetween, fmtBreakDate, maxBreakEnd } from "@/lib/studentBreak";

const WEEK = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export function BreakCalendar({ start, end, onEndChange, classDays }: {
  start: string;
  end: string;
  onEndChange: (end: string) => void;
  /** Weekdays the class meets (0 = Sun). */
  classDays: number[];
}) {
  const max = maxBreakEnd(start);
  const [view, setView] = useState(() => start.slice(0, 7));   // YYYY-MM shown
  const [vy, vm] = view.split("-").map(Number);
  const first = new Date(vy, vm - 1, 1);
  const daysIn = new Date(vy, vm, 0).getDate();
  const cells: (string | null)[] = [
    ...Array.from({ length: first.getDay() }, () => null),
    ...Array.from({ length: daysIn }, (_, i) => iso(new Date(vy, vm - 1, i + 1))),
  ];
  const shift = (n: number) => setView(iso(new Date(vy, vm - 1 + n, 1)).slice(0, 7));
  const canBack = view > start.slice(0, 7);
  const canFwd  = view < max.slice(0, 7);
  const classes = classDatesBetween(start, end, classDays);
  const dayNames = classDays.map(d => WEEK[d]).join("/");

  const quick = (n: 1 | 2 | 3) => {
    const e = breakEndDate(start, n);
    onEndChange(e);
    setView(e.slice(0, 7));
  };
  const chip = (on: boolean): React.CSSProperties => ({
    flex: 1, height: 34, borderRadius: 8, fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit",
    border: on ? "1.5px solid #0369a1" : "1px solid #e5e7eb", background: on ? "#e0f2fe" : "#fff", color: on ? "#0369a1" : "#374151",
  });

  return (
    <div>
      <div style={{ display: "flex", gap: 6, marginBottom: 12 }}>
        {([1, 2, 3] as const).map(n => (
          <button key={n} type="button" onClick={() => quick(n)} style={chip(end === breakEndDate(start, n))}>
            {n} month{n > 1 ? "s" : ""}
          </button>
        ))}
      </div>

      <div style={{ border: "1px solid #e5e7eb", borderRadius: 12, padding: 10 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
          <button type="button" disabled={!canBack} onClick={() => shift(-1)} aria-label="Previous month"
            style={{ width: 30, height: 30, borderRadius: 8, border: "1px solid #e5e7eb", background: "#fff", cursor: canBack ? "pointer" : "default", opacity: canBack ? 1 : 0.35 }}>‹</button>
          <div style={{ fontSize: 14, fontWeight: 700, color: "#111827" }}>
            {first.toLocaleDateString("en-IN", { month: "long", year: "numeric" })}
          </div>
          <button type="button" disabled={!canFwd} onClick={() => shift(1)} aria-label="Next month"
            style={{ width: 30, height: 30, borderRadius: 8, border: "1px solid #e5e7eb", background: "#fff", cursor: canFwd ? "pointer" : "default", opacity: canFwd ? 1 : 0.35 }}>›</button>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 3 }}>
          {WEEK.map((w, i) => (
            <div key={w} style={{ textAlign: "center", fontSize: 10.5, fontWeight: 700, padding: "2px 0",
                                  color: classDays.includes(i) ? "#4338ca" : "#9ca3af" }}>{w.slice(0, 2)}</div>
          ))}
          {cells.map((d, i) => {
            if (!d) return <div key={`b${i}`} />;
            const out = d < start || d > max;
            const inRange = d >= start && d <= end;
            const isClass = classDays.includes(new Date(`${d}T00:00:00`).getDay());
            const isEdge = d === start || d === end;
            return (
              <button key={d} type="button" disabled={out} onClick={() => onEndChange(d)}
                title={isClass ? "Class day" : undefined}
                style={{
                  height: 34, borderRadius: 8, fontSize: 12.5, fontFamily: "inherit", position: "relative",
                  cursor: out ? "default" : "pointer", opacity: out ? 0.3 : 1,
                  fontWeight: isClass || isEdge ? 700 : 500,
                  border: isClass && !isEdge ? "1px solid #c7d2fe" : "1px solid transparent",
                  background: isEdge ? "#0369a1" : inRange ? (isClass ? "#bae6fd" : "#e0f2fe") : isClass ? "#eef2ff" : "transparent",
                  color: isEdge ? "#fff" : isClass ? "#3730a3" : "#374151",
                }}>
                {Number(d.slice(8))}
              </button>
            );
          })}
        </div>
        <div style={{ display: "flex", gap: 12, marginTop: 8, fontSize: 11, color: "#6b7280", flexWrap: "wrap" }}>
          <span><span style={{ display: "inline-block", width: 10, height: 10, borderRadius: 3, background: "#eef2ff", border: "1px solid #c7d2fe", marginRight: 4, verticalAlign: -1 }} />Class day{dayNames ? ` (${dayNames})` : ""}</span>
          <span>Tap a date to end the break there · max 3 months</span>
        </div>
      </div>

      <div style={{ marginTop: 12, padding: "10px 12px", borderRadius: 10, background: "#f0f9ff", border: "1px solid #bae6fd", fontSize: 13, color: "#0c4a6e" }}>
        <b>{classes.length} class{classes.length === 1 ? "" : "es"}</b>
        {" · "}{fmtBreakDate(start)} – {fmtBreakDate(end)}
        {classDays.length === 0 && <span style={{ color: "#b45309" }}> · no class days set for this centre</span>}
      </div>
    </div>
  );
}
