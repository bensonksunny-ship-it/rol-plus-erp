"use client";

// Stage & Monthly Funnel Bar for /dashboard/admissions (both wings): stage
// navigation and the month's numbers in one control. Every segment carries two
// separately labelled figures, so a queue size is never read as monthly intake:
//
//   top     — everything in that stage today (open enquiries / open applications
//             / all enrolled), whatever month is selected
//   bottom  — the selected month only, with the change vs the month before:
//     Enquiries    — enquiries created in the month (leads only; applications
//                    moved back to Enquiries, source "admission", are not new)
//     Applications — admission forms submitted in the month
//     Enrollments  — applications enrolled in the month (admissions.enrolledAt)
//
// The "List" switch decides which of the two the list below shows.
//
// Both sources are live Firestore listeners scoped to the active wing, so the
// counts update on their own when anything is created, converted or enrolled —
// there is no query cache to invalidate.

import { useEffect, useMemo, useState } from "react";
import { collection, onSnapshot } from "firebase/firestore";
import { db } from "@/services/firebase/firebase";
import { isMovedToEnquiry } from "@/lib/enquiry";
import { subscribeEnquiries, type Enquiry } from "@/services/enquiry/enquiry.service";

/** "2026-11" for a Date, in local (IST) time. */
export function monthKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}
/** Local month of an ISO timestamp; "" when missing/invalid. */
export function monthOf(iso: unknown): string {
  if (typeof iso !== "string" || !iso) return "";
  const d = new Date(iso);
  return isNaN(d.getTime()) ? "" : monthKey(d);
}
function shiftMonth(key: string, delta: number): string {
  const [y, m] = key.split("-").map(Number);
  return monthKey(new Date(y, m - 1 + delta, 1));
}
export function monthLabel(key: string, style: "long" | "short" = "long"): string {
  const [y, m] = key.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-IN", { month: style, ...(style === "long" ? { year: "numeric" } : {}) });
}

interface AdmissionLite { submittedAt: string; enrolledAt: string; enrolled: boolean; moved: boolean }

export type AdmissionsStage = "enquiries" | "applications" | "enrolled";
/** What the list shows: the whole stage, or only the selected month. */
export type ListScope = "all" | "month";

interface Segment {
  stage: AdmissionsStage;
  label: string;
  total: number | null;
  totalLabel: string;
  month?: { value: number; prev: number; noun: string; note?: string };
  title: string;
}

const C = {
  text: "var(--color-text-primary)", sub: "var(--color-text-secondary)",
  surface: "var(--color-surface)", track: "var(--color-surface-3)",
  border: "var(--color-border)", accent: "var(--color-accent)", accentText: "var(--color-accent-text)",
};

export function AdmissionsFunnelBar({ wing, stage, onStageChange, month, onMonthChange, scope, onScopeChange, isEnrolled, monthly = true }: {
  wing: string;
  stage: AdmissionsStage;
  onStageChange: (stage: AdmissionsStage) => void;
  month: string;
  onMonthChange: (month: string) => void;
  scope: ListScope;
  onScopeChange: (scope: ListScope) => void;
  /** Same rule the applications list uses (pass a stable function). */
  isEnrolled: (admission: Record<string, unknown>) => boolean;
  /** false (Teachers, who only see their own applications) → plain stage tabs, no wing-wide figures. */
  monthly?: boolean;
}) {
  const thisMonth = monthKey(new Date());
  const isCurrent = month === thisMonth;
  // null = not loaded (or unreadable) → shown as "–", never as a false 0.
  const [enquiries, setEnquiries] = useState<Enquiry[] | null>(null);
  const [admissions, setAdmissions] = useState<AdmissionLite[] | null>(null);

  useEffect(() => {
    setEnquiries(null);
    return subscribeEnquiries(wing, setEnquiries, err => console.error("[AdmissionsFunnelBar] enquiries:", err));
  }, [wing]);

  useEffect(() => {
    setAdmissions(null);
    if (!monthly) return;
    // Same scoping as the admissions list: docs without a wing are ROL+.
    return onSnapshot(
      collection(db, "admissions"),
      snap => setAdmissions(snap.docs
        .map(d => d.data() as Record<string, unknown>)
        .filter(a => (typeof a.wing === "string" ? a.wing : "rol_plus") === wing)
        .map(a => ({
          submittedAt: String(a.submittedAt ?? ""), enrolledAt: String(a.enrolledAt ?? ""),
          enrolled: isEnrolled(a), moved: isMovedToEnquiry(a),
        }))),
      err => console.error("[AdmissionsFunnelBar] admissions:", err),
    );
  }, [wing, monthly, isEnrolled]);

  const name = monthLabel(month);
  const prevMonth = shiftMonth(month, -1);
  const prevShort = monthLabel(prevMonth, "short");

  const segments = useMemo<Segment[]>(() => {
    const newIn = (m: string) => (enquiries ?? []).filter(e => e.source !== "admission" && monthOf(e.createdAt) === m).length;
    const open = enquiries ? enquiries.filter(e => e.status !== "converted").length : null;
    const toContact = (enquiries ?? []).filter(e => e.status === "new" || e.status === "follow_up").length;

    const onList = admissions?.filter(a => !a.moved);
    const formsIn = (admissions ?? []).filter(a => monthOf(a.submittedAt) === month);
    const formsPrev = (admissions ?? []).filter(a => monthOf(a.submittedAt) === prevMonth).length;
    const enrolledIn = (m: string) => (onList ?? []).filter(a => monthOf(a.enrolledAt) === m).length;
    const moved = formsIn.filter(a => a.moved).length;
    const enrolledNow = enrolledIn(month);

    return [
      {
        stage: "enquiries", label: "Enquiries", total: open,
        totalLabel: toContact > 0 ? `open now, ${toContact} to contact` : "open now",
        month: monthly && enquiries ? { value: newIn(month), prev: newIn(prevMonth), noun: "new" } : undefined,
        title: "Open now = every enquiry not yet converted, from any month. "
          + (monthly ? `New = enquiries received in ${name} only, whatever their status now (applications moved back to Enquiries are not counted as new).` : ""),
      },
      {
        stage: "applications", label: "Applications", total: onList ? onList.filter(a => !a.enrolled).length : null,
        totalLabel: "open now",
        month: monthly && admissions ? {
          value: formsIn.length, prev: formsPrev, noun: formsIn.length === 1 ? "form filled" : "forms filled",
          note: moved > 0 ? `${moved} moved to Enquiries` : undefined,
        } : undefined,
        title: monthly
          ? `Open now = applications not yet enrolled, from any month. Forms filled = every form submitted in ${name}, including those since enrolled.`
          : "Your applications that are not yet enrolled",
      },
      {
        stage: "enrolled", label: "Enrollments", total: onList ? onList.filter(a => a.enrolled).length : null,
        totalLabel: "in total",
        month: monthly && admissions ? {
          value: enrolledNow, prev: enrolledIn(prevMonth), noun: "enrolled",
          note: formsIn.length > 0 ? `${Math.round((enrolledNow / formsIn.length) * 100)}% of forms` : undefined,
        } : undefined,
        title: monthly
          ? `In total = every application enrolled so far. Enrolled = those enrolled in ${name}; the % compares them with the forms filled in ${name}.`
          : "Your applications that are enrolled",
      },
    ];
  }, [enquiries, admissions, month, prevMonth, name, monthly]);

  return (
    <section aria-label="Admissions stages" style={{ marginBottom: 20 }}>
      <style>{`
        .funnel-seg { transition: background-color 0.18s, box-shadow 0.18s; }
        .funnel-seg:hover { background-color: var(--color-surface-2) !important; }
        .funnel-seg[aria-pressed="true"]:hover { background-color: var(--color-surface) !important; }
        @media (prefers-reduced-motion: reduce) { .funnel-seg { transition: none; } }
      `}</style>

      {monthly && (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap", marginBottom: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 2, padding: 3, borderRadius: 999, background: C.surface, border: `1px solid ${C.border}` }}>
              <button type="button" aria-label="Previous month" onClick={() => onMonthChange(prevMonth)} style={arrow}>‹</button>
              <span aria-live="polite" style={{ fontSize: 13, fontWeight: 700, color: C.text, minWidth: 124, textAlign: "center", padding: "0 6px" }}>{name}</span>
              <button type="button" aria-label="Next month" disabled={isCurrent}
                title={isCurrent ? "Already on the current month" : undefined}
                onClick={() => onMonthChange(shiftMonth(month, 1))}
                style={{ ...arrow, opacity: isCurrent ? 0.3 : 1, cursor: isCurrent ? "not-allowed" : "pointer" }}>›</button>
            </div>
            {!isCurrent && (
              <button type="button" onClick={() => onMonthChange(thisMonth)}
                style={{ fontSize: 12, fontWeight: 700, padding: "6px 10px", border: "none", background: "transparent", color: C.accentText, cursor: "pointer", fontFamily: "inherit" }}>
                This month
              </button>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <span id="funnel-scope" style={{ fontSize: 12, fontWeight: 600, color: C.sub }}>List</span>
            <div role="group" aria-labelledby="funnel-scope" style={{ display: "inline-flex", gap: 2, padding: 3, borderRadius: 10, background: C.track }}>
              {([["all", "All months"], ["month", `${name} only`]] as const).map(([k, label]) => {
                const on = scope === k;
                return (
                  <button key={k} type="button" aria-pressed={on} onClick={() => onScopeChange(k)}
                    style={{ height: 30, padding: "0 12px", borderRadius: 8, border: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 12.5,
                      fontWeight: on ? 700 : 600, whiteSpace: "nowrap", background: on ? C.surface : "transparent", color: on ? C.text : C.sub,
                      boxShadow: on ? "var(--shadow-sm)" : "none" }}>
                    {label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      <div role="group" aria-label="Choose a stage" style={{
        display: "grid", gridTemplateColumns: `repeat(auto-fit, minmax(${monthly ? 220 : 130}px, 1fr))`, gap: 4, padding: 4,
        borderRadius: 14, background: C.track,
      }}>
        {segments.map(s => {
          const on = stage === s.stage;
          const m = s.month;
          const delta = m ? m.value - m.prev : 0;
          return (
            <button key={s.stage} type="button" className="funnel-seg" aria-pressed={on} title={s.title}
              onClick={() => onStageChange(s.stage)}
              style={{
                display: "flex", flexDirection: "column", gap: 6, minWidth: 0, width: "100%", padding: monthly ? "14px 18px" : "10px 16px",
                textAlign: "left", fontFamily: "inherit", cursor: "pointer", border: "none", borderRadius: 11,
                backgroundColor: on ? C.surface : "transparent", color: C.text,
                boxShadow: on ? `var(--shadow-sm), inset 0 -3px 0 ${C.accent}` : "none",
              }}>
              <span style={{ fontSize: 14, fontWeight: on ? 800 : 600, color: on ? C.accentText : C.sub }}>{s.label}</span>
              {(monthly || s.stage === "enquiries") && (
                <span style={{ display: "flex", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}>
                  <span style={{ fontSize: monthly ? 26 : 18, fontWeight: 800, lineHeight: 1.1, fontVariantNumeric: "tabular-nums" }}>{s.total ?? "–"}</span>
                  <span style={{ fontSize: 12.5, fontWeight: 600, color: C.sub }}>{s.totalLabel}</span>
                </span>
              )}
              {monthly && (
                <span style={{ display: "flex", alignItems: "baseline", columnGap: 8, rowGap: 2, flexWrap: "wrap", fontSize: 12.5, color: C.sub, fontVariantNumeric: "tabular-nums" }}>
                  <span>{monthLabel(month, "short")}: <b style={{ color: C.text }}>{m ? m.value : "–"}</b>{m ? ` ${m.noun}` : ""}</span>
                  {m?.note && <span>{m.note}</span>}
                  {m && (
                    <span title={`${m.prev} in ${monthLabel(prevMonth)}`}
                      style={{ fontWeight: 700, color: delta > 0 ? "var(--color-success)" : delta < 0 ? "var(--color-danger)" : C.sub }}>
                      {delta > 0 ? `▲ ${delta}` : delta < 0 ? `▼ ${-delta}` : "Same"}
                      <span style={{ fontWeight: 500, color: C.sub }}>{delta === 0 ? " as " : " vs "}{prevShort}</span>
                    </span>
                  )}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </section>
  );
}

const arrow: React.CSSProperties = {
  width: 30, height: 30, borderRadius: 999, border: "none", background: "transparent", color: "var(--color-text-primary)",
  fontSize: 18, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", lineHeight: 1,
  display: "inline-flex", alignItems: "center", justifyContent: "center",
};
