"use client";

// Per-student panels shared by Faculty Suite (Students page) and the My Classes
// Centre Details pop-up: last-3-months fee history and the screening Diagnostic.

import { useEffect, useState } from "react";
import { collection, getDocs, query, where } from "firebase/firestore";
import { db } from "@/services/firebase/firebase";
import { DiagnosticCard } from "@/components/DiagnosticCard";
import { getScreeningByStudent } from "@/services/screening/screening.service";
import { computeDueSettlements, isSettlingPayment } from "@/services/finance/finance.service";
import { discountAmountOf, waivedAmountOf } from "@/lib/feeWaiver";
import { isScholarshipCovered } from "@/lib/scholarship";
import type { Transaction } from "@/types/finance";
import type { ScreeningResult } from "@/types";

// ─── Fee: last N months ──────────────────────────────────────────────────────
// Per billing month (YYYY-MM): what was due, discount / covered, cash paid,
// payment date + mode, status. Admission fee and covered (non-cash) items never
// count as paid. Same settlement rules as Finance (computeDueSettlements).

/** `n` billing months, newest first; `skip` = how many recent months to leave out (1 = start from last month). */
export function lastMonths(n: number, skip = 0): string[] {
  const d = new Date();
  return Array.from({ length: n }, (_, i) => {
    const x = new Date(d.getFullYear(), d.getMonth() - i - skip, 1);
    return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}`;
  });
}
export const inr = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;
export const monthLabel = (ym: string) => new Date(`${ym}-01T00:00:00`).toLocaleDateString("en-IN", { month: "short", year: "numeric" });

export type FeeStatus = "Paid" | "Covered" | "Waived" | "Partial" | "Due" | "No due";
export interface FeeMonthRow {
  m: string; due: number; covered: boolean; waived: number; paid: number; discount: number;
  last: Transaction | undefined; status: FeeStatus;
}

/** Fee rows for one student over the last `n` months (newest first). `txs` = that student's transactions. */
export function feeMonthRows(uid: string, txs: Transaction[], n = 3, skip = 0): FeeMonthRow[] {
  const settlements = computeDueSettlements(txs);
  return lastMonths(n, skip).map(m => {
    const dues     = txs.filter(t => t.type === "fee_due" && (t.billingMonth || (t.date ?? "").slice(0, 7)) === m);
    const due      = dues.reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const covered  = dues.some(t => isScholarshipCovered(t));
    const waived   = dues.reduce((s, t) => s + waivedAmountOf(t), 0);
    const pays     = txs.filter(t => isSettlingPayment(t) && (t.billingMonth ? t.billingMonth === m : (t.date ?? "").slice(0, 7) === m));
    const paid     = pays.reduce((s, t) => s + (Number(t.amount) || 0), 0);
    const discount = pays.reduce((s, t) => s + discountAmountOf(t), 0);
    const last     = [...pays].sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))[0];
    const st       = settlements.get(`${uid}|${m}`);
    const status: FeeStatus = !dues.length ? (paid ? "Paid" : "No due")
      : covered ? "Covered"
      : st?.state === "paid" ? (waived >= due ? "Waived" : "Paid")
      : st?.state === "partial" ? "Partial" : "Due";
    return { m, due, covered, waived, paid, discount, last, status };
  });
}

export const FEE_TONE: Record<FeeStatus, [string, string]> = {
  Paid: ["#dcfce7", "#16a34a"], Covered: ["#dcfce7", "#16a34a"], Waived: ["#f3f4f6", "#6b7280"],
  Partial: ["#fef3c7", "#b45309"], Due: ["#ffedd5", "#c2410c"], "No due": ["#f3f4f6", "#9ca3af"],
};

export function FeeHistoryTable({ uid, txs, fontScale = 1, previousOnly = false }: {
  uid: string; txs: Transaction[]; fontScale?: number;
  /** The 3 months before this one (the current month is shown on the row already). */
  previousOnly?: boolean;
}) {
  const rows = feeMonthRows(uid, txs, 3, previousOnly ? 1 : 0);
  const th: React.CSSProperties = { padding: "7px 10px", fontSize: 10.5 * fontScale, fontWeight: 700, color: "#6b7280", textTransform: "uppercase", letterSpacing: "0.05em", textAlign: "left", borderBottom: "1px solid #e5e7eb" };
  const td: React.CSSProperties = { padding: "8px 10px", fontSize: 12.5 * fontScale, color: "#374151", borderBottom: "1px solid #f1f5f9", whiteSpace: "nowrap" };
  return (
    <div style={{ overflowX: "auto" }}>
      <div style={{ fontSize: 11 * fontScale, fontWeight: 700, color: "#4338ca", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 6 }}>{previousOnly ? "Previous 3 months" : "Last 3 months"}</div>
      <table style={{ borderCollapse: "collapse", width: "100%", background: "#fff", borderRadius: 8 }}>
        <thead><tr>{["Month", "Due", "Discount / Covered", "Paid", "Paid on", "Status"].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.m}>
              <td style={{ ...td, fontWeight: 600, color: "#111827" }}>{monthLabel(r.m)} <span style={{ color: "#9ca3af", fontWeight: 500 }}>({r.m})</span></td>
              <td style={td}>{r.due ? inr(r.due) : "—"}</td>
              <td style={td}>{r.covered ? "Covered (scholarship)" : [r.discount ? `${inr(r.discount)} off` : "", r.waived ? `${inr(r.waived)} waived` : ""].filter(Boolean).join(" · ") || "—"}</td>
              <td style={{ ...td, fontWeight: 600, color: r.paid ? "#16a34a" : "#9ca3af" }}>{r.paid ? inr(r.paid) : "—"}</td>
              <td style={td}>{r.last ? `${new Date((r.last.date ?? "").slice(0, 10) + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" })} · ${String(r.last.method ?? "").replace(/_/g, " ")}` : "—"}</td>
              <td style={td}>
                <span style={{ background: FEE_TONE[r.status][0], color: FEE_TONE[r.status][1], borderRadius: 6, padding: "2px 8px", fontSize: 11 * fontScale, fontWeight: 700 }}>{r.status}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Loads one student's transactions and shows the last 3 months. */
export function FeeHistoryPanel({ uid }: { uid: string }) {
  const [txs, setTxs] = useState<Transaction[] | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let live = true;
    getDocs(query(collection(db, "transactions"), where("studentUid", "==", uid)))
      .then(snap => { if (live) setTxs(snap.docs.map(d => ({ id: d.id, ...d.data() }) as Transaction)); })
      .catch(e => { if (live) setErr(e instanceof Error ? e.message : "Could not load fees."); });
    return () => { live = false; };
  }, [uid]);
  if (err) return <div style={{ fontSize: 12.5, color: "#dc2626" }}>{err}</div>;
  if (!txs) return <div style={{ fontSize: 12.5, color: "#9ca3af" }}>Loading fees…</div>;
  return <FeeHistoryTable uid={uid} txs={txs} />;
}

/** Every transaction of the given students, grouped by student uid. */
export async function loadTransactionsFor(uids: string[]): Promise<Map<string, Transaction[]>> {
  const out = new Map<string, Transaction[]>(uids.map(u => [u, []]));
  for (let i = 0; i < uids.length; i += 30) {
    const snap = await getDocs(query(collection(db, "transactions"), where("studentUid", "in", uids.slice(i, i + 30))));
    snap.docs.forEach(d => {
      const t = { id: d.id, ...d.data() } as Transaction;
      out.get(String(t.studentUid))?.push(t);
    });
  }
  return out;
}

// ─── Screening Diagnostic pop-up ─────────────────────────────────────────────

export function DiagnosticModal({ student, onClose }: { student: { uid: string; name: string }; onClose: () => void }) {
  const [result,  setResult]  = useState<ScreeningResult | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let live = true;
    getScreeningByStudent(student.uid)
      .then(r => { if (live) setResult(r); })
      .catch(() => { /* show empty */ })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [student.uid]);
  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
      onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div style={{ background: "#fff", borderRadius: 14, padding: 24, width: "100%", maxWidth: 480, boxShadow: "0 20px 60px rgba(0,0,0,0.18)", maxHeight: "90dvh", overflowY: "auto" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 16 }}>
          <div>
            <div style={{ fontWeight: 700, fontSize: 16, color: "#111" }}>Screening Diagnostic</div>
            <div style={{ fontSize: 13, color: "#6b7280" }}>{student.name}</div>
          </div>
          <button onClick={onClose} aria-label="Close" style={{ background: "none", border: "none", fontSize: 18, cursor: "pointer", color: "#9ca3af", padding: 4 }}>✕</button>
        </div>
        {loading ? (
          <div style={{ textAlign: "center", padding: "32px 0", color: "#9ca3af", fontSize: 14 }}>Loading diagnostic…</div>
        ) : result ? (
          <DiagnosticCard result={result} compact />
        ) : (
          <div style={{ textAlign: "center", padding: "32px 0", color: "#9ca3af", fontSize: 14 }}>No screening record found for this student.</div>
        )}
      </div>
    </div>
  );
}
