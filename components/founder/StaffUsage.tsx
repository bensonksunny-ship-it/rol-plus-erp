"use client";

// =============================================================================
// Founder Suite → Staff App Usage. Wing 1 | Wing 2 side by side; in each wing
// Teachers and Other staff are kept apart. Week (Mon–Sun) and month pickers.
// Data: `staff_usage` (services/usage/usage.service.ts) — active minutes per
// staff / day / wing / role. Staff with no usage are listed with 0.
// =============================================================================

import { useEffect, useMemo, useState } from "react";
import { collection, getDocs, query, where } from "firebase/firestore";
import { db } from "@/services/firebase/firebase";
import { getRolesForWing } from "@/lib/wing";
import { isTrackedRole, USAGE_COLLECTION, type UsageDoc } from "@/services/usage/usage.service";
import type { User, Wing } from "@/types";

type Group = "teacher" | "other";
const GROUP_LABEL: Record<Group, string> = { teacher: "Teachers", other: "Other staff" };
const groupOf = (role: string): Group => (role === "teacher" ? "teacher" : "other");
const roleLabel = (r: string) => r.replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase());

const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addDays = (d: Date, n: number) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const mondayOf = (d: Date) => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; };
const DOW = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function fmtDur(sec: number): string {
  const m = Math.round(sec / 60);
  if (m <= 0) return "0m";
  const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60 ? `${m % 60}m` : ""}`.trim() : `${m}m`;
}

interface Person { key: string; uid: string; name: string; role: string; group: Group; week: number; month: number; days: Set<string>; sessions: number; last: string }

export default function StaffUsage({ staff, wings, wingName, tint }: {
  staff: Array<Record<string, unknown> & { id: string }>;
  wings: Wing[];
  wingName: Record<Wing, string>;
  tint: Record<Wing, { fg: string; bg: string; border: string; line: string }>;
}) {
  const today = new Date();
  const [weekOffset, setWeekOffset] = useState(0);
  const [monthOffset, setMonthOffset] = useState(0);
  const [docs, setDocs] = useState<UsageDoc[] | null>(null);
  const [error, setError] = useState("");

  const weekStart = addDays(mondayOf(today), weekOffset * 7);
  const weekDays = Array.from({ length: 7 }, (_, i) => iso(addDays(weekStart, i)));
  const monthStart = new Date(today.getFullYear(), today.getMonth() + monthOffset, 1);
  const monthKey = iso(monthStart).slice(0, 7);
  const monthDaysElapsed = monthOffset === 0
    ? today.getDate()
    : new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 0).getDate();
  const floor = [weekDays[0], iso(monthStart)].sort()[0];

  useEffect(() => {
    let cancelled = false;
    getDocs(query(collection(db, USAGE_COLLECTION), where("date", ">=", floor)))
      .then(s => { if (!cancelled) setDocs(s.docs.map(d => d.data() as UsageDoc)); })
      .catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : "Failed to load usage."); });
    return () => { cancelled = true; };
  }, [floor]);

  const perWing = useMemo(() => {
    const out = {} as Record<Wing, { people: Person[]; daily: Record<Group, Record<string, number>> }>;
    for (const w of wings) {
      const map = new Map<string, Person>();
      const daily: Record<Group, Record<string, number>> = { teacher: {}, other: {} };
      const get = (uid: string, name: string, role: string) => {
        const key = `${uid}__${role}`;
        let p = map.get(key);
        if (!p) { p = { key, uid, name, role, group: groupOf(role), week: 0, month: 0, days: new Set(), sessions: 0, last: "" }; map.set(key, p); }
        return p;
      };
      // Everyone who holds a staff role in this wing, so non-users show as 0.
      for (const u of staff) {
        if (u.status === "inactive") continue;
        const roles = (getRolesForWing(u as unknown as User, w) as string[]).filter(isTrackedRole);
        const name = String(u.preferredName || u.displayName || u.name || "—");
        roles.forEach(r => get(u.id, name, r));
      }
      for (const d of docs ?? []) {
        if (d.wing !== w || !isTrackedRole(d.role)) continue;
        const p = get(d.uid, map.get(`${d.uid}__${d.role}`)?.name ?? d.name, d.role);
        const sec = Number(d.seconds) || 0;
        if (weekDays.includes(d.date)) {
          p.week += sec;
          daily[p.group][d.date] = (daily[p.group][d.date] ?? 0) + sec;
        }
        if (d.date.startsWith(monthKey)) {
          p.month += sec;
          p.sessions += Number(d.sessions) || 0;
          if (sec > 0) p.days.add(d.date);
        }
        if (sec > 0 && d.date > p.last) p.last = d.date;
      }
      out[w] = { people: [...map.values()].sort((a, b) => b.month - a.month || b.week - a.week || a.name.localeCompare(b.name)), daily };
    }
    return out;
    // weekDays is derived from weekOffset
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docs, staff, wings, weekOffset, monthKey]);

  const weekLabel = `${new Date(weekDays[0] + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" })} – ${new Date(weekDays[6] + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" })}`;
  const monthLabel = monthStart.toLocaleDateString("en-IN", { month: "long", year: "numeric" });

  return (
    <div>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 12 }}>
        <Stepper label="Week" value={weekOffset === 0 ? `This week · ${weekLabel}` : weekLabel}
          onPrev={() => setWeekOffset(o => o - 1)} onNext={() => setWeekOffset(o => Math.min(0, o + 1))} canNext={weekOffset < 0} />
        <Stepper label="Month" value={monthLabel}
          onPrev={() => setMonthOffset(o => o - 1)} onNext={() => setMonthOffset(o => Math.min(0, o + 1))} canNext={monthOffset < 0} />
      </div>
      {error && <div style={{ color: "var(--color-danger)", fontSize: 13, marginBottom: 8 }}>{error}</div>}
      {!docs ? (
        <div style={{ padding: "24px 0", color: "var(--color-text-muted)", fontSize: 13 }}>Loading usage…</div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))", gap: 12, alignItems: "start" }}>
          {wings.map(w => (
            <div key={w} style={{ background: "var(--color-surface)", border: `1px solid ${tint[w].border}`, borderTop: `3px solid ${tint[w].line}`, borderRadius: 14, padding: "14px 16px", minWidth: 0 }}>
              <div style={{ fontSize: 12, fontWeight: 800, letterSpacing: "0.08em", textTransform: "uppercase", color: tint[w].fg, marginBottom: 10 }}>{wingName[w]}</div>
              {(["teacher", "other"] as Group[]).map(g => (
                <GroupBlock key={g} title={GROUP_LABEL[g]} color={tint[w].line}
                  people={perWing[w].people.filter(p => p.group === g)}
                  daily={perWing[w].daily[g]} weekDays={weekDays} daysElapsed={monthDaysElapsed} />
              ))}
            </div>
          ))}
        </div>
      )}
      <div style={{ fontSize: 11.5, color: "var(--color-text-muted)", marginTop: 8 }}>
        Time counts only while the app is open on screen and the person was active in the last 5 minutes. Tracking started 11 Dec 2026. Founder not counted.
      </div>
    </div>
  );
}

function Stepper({ label, value, onPrev, onNext, canNext }: { label: string; value: string; onPrev: () => void; onNext: () => void; canNext: boolean }) {
  const btn: React.CSSProperties = { width: 30, height: 30, borderRadius: 8, border: "1px solid var(--color-border)", background: "var(--color-surface-2)", color: "var(--color-text-primary)", fontSize: 15, fontWeight: 800, cursor: "pointer", fontFamily: "inherit" };
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, background: "var(--color-surface)", border: "1px solid var(--color-border)", borderRadius: 10, padding: "4px 6px 4px 12px" }}>
      <span style={{ fontSize: 11, fontWeight: 800, letterSpacing: "0.06em", textTransform: "uppercase", color: "var(--color-text-muted)" }}>{label}</span>
      <button onClick={onPrev} style={btn} aria-label={`Previous ${label.toLowerCase()}`}>‹</button>
      <span style={{ fontSize: 13, fontWeight: 800, color: "var(--color-text-primary)", minWidth: 150, textAlign: "center" }}>{value}</span>
      <button onClick={onNext} disabled={!canNext} style={{ ...btn, opacity: canNext ? 1 : 0.35, cursor: canNext ? "pointer" : "default" }} aria-label={`Next ${label.toLowerCase()}`}>›</button>
    </div>
  );
}

function GroupBlock({ title, color, people, daily, weekDays, daysElapsed }: {
  title: string; color: string; people: Person[]; daily: Record<string, number>; weekDays: string[]; daysElapsed: number;
}) {
  const week = people.reduce((s, p) => s + p.week, 0);
  const month = people.reduce((s, p) => s + p.month, 0);
  const activeMonth = people.filter(p => p.month > 0).length;
  const activeWeek = people.filter(p => p.week > 0).length;
  const avgDaily = daysElapsed ? month / daysElapsed : 0;
  const maxDay = Math.max(60, ...weekDays.map(d => daily[d] ?? 0));
  const todayIso = iso(new Date());

  const stat = (label: string, value: string, sub: string) => (
    <div style={{ minWidth: 0 }}>
      <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: "0.05em", textTransform: "uppercase", color: "var(--color-text-muted)" }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 900, color: "var(--color-text-primary)", lineHeight: 1.2, marginTop: 2 }}>{value}</div>
      <div style={{ fontSize: 11, color: "var(--color-text-muted)", marginTop: 1 }}>{sub}</div>
    </div>
  );

  return (
    <div style={{ borderTop: "1px solid var(--color-border)", padding: "12px 0 6px" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
        <span style={{ fontSize: 14, fontWeight: 800, color: "var(--color-text-primary)" }}>{title}</span>
        <span style={{ fontSize: 11.5, fontWeight: 700, color: "var(--color-text-muted)" }}>{people.length} on staff</span>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(3, minmax(0, 1fr))", gap: 10, marginBottom: 12 }}>
        {stat("Weekly", fmtDur(week), `${activeWeek} of ${people.length} used it`)}
        {stat("Monthly", fmtDur(month), `${activeMonth} of ${people.length} used it`)}
        {stat("Avg daily", fmtDur(avgDaily), activeMonth ? `${fmtDur(avgDaily / activeMonth)} per active person` : "no use yet")}
      </div>

      {/* Week by day */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 6, alignItems: "end", height: 74, marginBottom: 4 }}>
        {weekDays.map((d, i) => {
          const v = daily[d] ?? 0;
          return (
            <div key={d} title={`${DOW[i]} ${d}: ${fmtDur(v)}`} style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "flex-end", height: "100%", gap: 3 }}>
              <span style={{ fontSize: 10, fontWeight: 700, color: "var(--color-text-muted)" }}>{v ? fmtDur(v) : ""}</span>
              <div style={{ width: "100%", maxWidth: 28, height: `${Math.max(v ? 4 : 2, (v / maxDay) * 48)}px`, background: v ? color : "var(--color-border)", borderRadius: 4 }} />
            </div>
          );
        })}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 6, marginBottom: 10 }}>
        {weekDays.map((d, i) => (
          <span key={d} style={{ textAlign: "center", fontSize: 10.5, fontWeight: d === todayIso ? 900 : 700, color: d === todayIso ? color : "var(--color-text-muted)" }}>{DOW[i]}</span>
        ))}
      </div>

      {/* Per person */}
      {people.length === 0 ? (
        <div style={{ fontSize: 13, color: "var(--color-text-muted)", padding: "4px 0 8px" }}>No {title.toLowerCase()} in this wing.</div>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
            <thead>
              <tr style={{ color: "var(--color-text-muted)", fontSize: 10.5, textTransform: "uppercase", letterSpacing: "0.04em" }}>
                {["Name", "Week", "Month", "Days", "Avg / day", "Last used"].map((h, i) => (
                  <th key={h} style={{ textAlign: i ? "right" : "left", padding: "5px 6px", fontWeight: 800, whiteSpace: "nowrap" }}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {people.map(p => (
                <tr key={p.key} style={{ borderTop: "1px solid var(--color-border)", color: p.month || p.week ? "var(--color-text-primary)" : "var(--color-text-muted)" }}>
                  <td style={{ padding: "6px", minWidth: 0 }}>
                    <div style={{ fontWeight: 700 }}>{p.name}</div>
                    {p.group === "other" && <div style={{ fontSize: 11, color: "var(--color-text-muted)" }}>{roleLabel(p.role)}</div>}
                  </td>
                  <td style={td}>{fmtDur(p.week)}</td>
                  <td style={td}>{fmtDur(p.month)}</td>
                  <td style={td}>{p.days.size}</td>
                  <td style={td}>{p.days.size ? fmtDur(p.month / p.days.size) : "—"}</td>
                  <td style={td}>{p.last ? new Date(p.last + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" }) : "Never"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const td: React.CSSProperties = { padding: "6px", textAlign: "right", whiteSpace: "nowrap", fontWeight: 700 };
