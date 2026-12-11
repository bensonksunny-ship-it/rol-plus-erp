"use client";

import { centreUnits, studentUnitKey, studentUnitLabel, unitTitle } from "@/lib/batchUnits";
import type { CenterBatch } from "@/types";
import { getCached, invalidateStudentViews, setCached } from "@/lib/dataCache";
import { useState, useEffect, useMemo, useRef, useCallback, Fragment, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import {
  collection, getDocs, addDoc, updateDoc, deleteDoc,
  query, where, doc, serverTimestamp,
  increment, writeBatch, onSnapshot, setDoc,
} from "firebase/firestore";
import { db } from "@/config/firebase";
import { useAuth } from "@/hooks/useAuth";
import { useWing } from "@/hooks/useWing";
import { inWing, isSchoolOfMusic } from "@/lib/wing";
import ProtectedRoute from "@/components/layout/ProtectedRoute";
import { ROLES } from "@/config/constants";
import { CAPABILITIES } from "@/config/permissions";
import { isCurrentlyActiveStudent } from "@/lib/activeStudents";
import {
  getTransactions,
  editTransaction,
  deleteTransaction,
  computeStudentBalances,
  computeDueSettlements,
  outstandingDuesForStudent,
  isSettlingPayment,
  paymentSettlesMonth,
  recordPayment,
  waiveFeeDue,
  type DueSettlement,
} from "@/services/finance/finance.service";
import {
  approveStudentDeactivation, canApproveDeactivation, requestStudentDeactivation,
} from "@/services/student/deactivation.service";
import { approveStudentBreak, requestStudentBreak } from "@/services/student/break.service";
import { WAIVED, waivedAmountOf, creditedAmountOf, discountAmountOf } from "@/lib/feeWaiver";
import { isScholarship, isScholarshipCovered, withoutScholarshipTx, SCHOLARSHIP_COVER, SCHOLARSHIP_COVER_REASON } from "@/lib/scholarship";
import type {
  Transaction,
  EditableTransactionInput,
  PaymentMethod,
  TransactionStatus,
} from "@/types/finance";
import { ToastContainer } from "@/components/ui/Toast";
import { useToast } from "@/hooks/useToast";
import { logAction } from "@/services/audit/audit.service";
import type { Role } from "@/types";
import { buildStudentRows, exportFinanceStatementPdf, isReceivedPayment } from "./statement";
import PaymentModal, { type PayMethod, type PaymentFormValues } from "./PaymentModal";
import StudentHistoryModal from "./StudentHistoryModal";
import { HISTORY_NOTE, fmtINR, fmtMonth, todayStr } from "./format";
import { ledgerMonthKey, ledgerMonthOf, ledgerMonths, ledgerRank, sortLedger } from "@/lib/ledgerOrder";
import { StudentStatusChip, UndueModal, type UndueSubmit } from "./RowStatusMenus";

// ─── Types ─────────────────────────────────────────────────────────────────────

interface StudentFeeRow {
  uid:             string;
  name:            string;
  studentID:       string;
  admissionNo:     string;
  centerName:      string;
  centerId:        string;
  /** Class key: centre id, or "centreId|batchId" for a batch of a 2+-batch centre (lib/batchUnits). */
  unitKey:         string;
  /** "Centre" or "Centre — Batch". */
  unitName:        string;
  classType:       string;   // "group" | "personal"
  billingMode:     string;   // "postpay" | "prepay"
  feeCycle:        string;
  feePerClass:     number;
  monthlyFee:      number;
  balance:         number;   // <0 = prepay credit remaining; >0 = owes money
  status:          string;
  /** Active student in an active centre of this wing (same rule as rosters/dashboards). */
  rosterActive:    boolean;
  attendanceCount: number;
  estimatedFee:    number;
  /** Scholarship student (lib/scholarship): no dues, left out of every income figure. */
  scholarship:     boolean;
}

interface CenterOption { id: string; name: string; centerCode: string; monthlyFee: number; batches: CenterBatch[] }

/** School of Music: a student's fee counts as custom when it differs from their centre's default. */
function isCustomFee(studentFee: number, centreDefault: number): boolean {
  return centreDefault > 0 && studentFee > 0 && studentFee !== centreDefault;
}

/** Finance is organised by centre. Only students who still owe money can lack one
 *  (inactive / unassigned) — they're grouped under this key until settled. */
const UNASSIGNED = "__unassigned__";
// ROL+ gives every personal student their own centre, all named "Personal Class"
// (spacing varies). Finance shows them as ONE group, tab and heading.
const PERSONAL_GROUP = "__personal_class__";
function isPersonalCentreName(name: string | undefined): boolean {
  return (name ?? "").replace(/s+/g, " ").trim().toLowerCase() === "personal class";
}
function centreKey(s: { centerId: string; unitKey?: string; centerName?: string }): string {
  if (isPersonalCentreName(s.centerName)) return PERSONAL_GROUP;
  return s.unitKey || s.centerId || UNASSIGNED;
}
/** A centre group's monthly close (center_billing_status). */
interface CenterBillingStatus {
  wing: string; month: string; centerKey: string; centerName?: string;
  dueCompleted?: boolean; paymentCompleted?: boolean;
  dueCompletedBy?: string; paymentCompletedBy?: string;
}
/** Doc id scoped strictly by wing + centre group + YYYY-MM. */
function billingStatusId(wing: string, groupKey: string, month: string): string {
  return `${wing}__${groupKey.replace(/[^A-Za-z0-9_-]/g, "_")}__${month}`;
}
/** Heading / sort name of a student's group. */
function groupName(s: { unitName?: string; centerName?: string }): string {
  return isPersonalCentreName(s.centerName) ? "Personal Class" : (s.unitName || s.centerName || "");
}

// Which inline panel is open for a student row
type RowAction      = "adjust" | "deposit" | "history";

// ─── Constants ─────────────────────────────────────────────────────────────────

/** Sky-blue "N breaks" tag — matches the break colour used in attendance. */
const BREAK_BADGE: React.CSSProperties = { background: "#e0f2fe", color: "#0369a1", border: "1px solid #7dd3fc" };

const METHOD_STYLES: Record<string, React.CSSProperties> = {
  UPI:            { background: "#ede9fe", color: "#4f46e5" },
  Cash:           { background: "#dcfce7", color: "#16a34a" },
  Bank:           { background: "#dbeafe", color: "#1d4ed8" },
  Card:           { background: "#e0f2fe", color: "#0369a1" },
  auto:           { background: "#f3f4f6", color: "#374151" },
  "auto-monthly": { background: "#fef9c3", color: "#b45309" },
  deposit:        { background: "#fce7f3", color: "#9d174d" },
};

const STATUS_BADGE: Record<string, React.CSSProperties> = {
  completed: { background: "#dcfce7", color: "#16a34a" },
  pending:   { background: "#fef9c3", color: "#b45309" },
  failed:    { background: "#fee2e2", color: "#dc2626" },
  waived:    { background: "#ffedd5", color: "#c2410c" },
};

// ─── Helpers ───────────────────────────────────────────────────────────────────

function currentMonth(): string {
  return new Date().toISOString().slice(0, 7);
}
/** Earliest selectable month — 3 years back */
function minMonth(): string {
  const d = new Date();
  d.setFullYear(d.getFullYear() - 3);
  return d.toISOString().slice(0, 7);
}

// ─── Page ──────────────────────────────────────────────────────────────────────

/** The month a payment is for: its billingMonth if tagged, else the month it was dated. */
function paymentForMonth(tx: Transaction): string {
  return paymentSettlesMonth(tx) ?? (tx.date ?? "").slice(0, 7);
}

export default function FinancePage() {
  return (
    // Chief Teachers have no Finance access — a direct URL redirects to the dashboard.
    <ProtectedRoute allowedRoles={[ROLES.SUPER_ADMIN, ROLES.ADMIN, ROLES.DIRECTOR, ROLES.OFFICE_MANAGER]} requiredCapability={CAPABILITIES.FINANCE_VIEW}>
      <Suspense fallback={null}>
        <FinanceContent />
      </Suspense>
    </ProtectedRoute>
  );
}

// Clicking a summary tile drills into the transactions behind that number.
// null = the normal student list.
type DrillDown = null | "collected" | "prepay";

/** Centre heading colours (bar, tint, border, name text, dark-mode tint). No
 *  green — green means a centre's month is completed. */
const GROUP_TONES = [
  { bar: "#4f46e5", bg: "#eef2ff", bd: "#c7d2fe", text: "#3730a3", dark: "rgba(99,102,241,0.20)" },   // indigo
  { bar: "#d97706", bg: "#fffbeb", bd: "#fde68a", text: "#92400e", dark: "rgba(245,158,11,0.18)" },   // amber
  { bar: "#0284c7", bg: "#f0f9ff", bd: "#bae6fd", text: "#075985", dark: "rgba(14,165,233,0.18)" },   // sky
  { bar: "#e11d48", bg: "#fff1f2", bd: "#fecdd3", text: "#9f1239", dark: "rgba(244,63,94,0.18)" },    // rose
  { bar: "#0d9488", bg: "#f0fdfa", bd: "#99f6e4", text: "#115e59", dark: "rgba(20,184,166,0.18)" },   // teal
  { bar: "#7c3aed", bg: "#f5f3ff", bd: "#ddd6fe", text: "#5b21b6", dark: "rgba(139,92,246,0.20)" },   // violet
  { bar: "#ea580c", bg: "#fff7ed", bd: "#fed7aa", text: "#9a3412", dark: "rgba(249,115,22,0.18)" },   // coral
  { bar: "#0891b2", bg: "#ecfeff", bd: "#a5f3fc", text: "#155e75", dark: "rgba(6,182,212,0.18)" },    // cyan
  { bar: "#c026d3", bg: "#fdf4ff", bd: "#f5d0fe", text: "#86198f", dark: "rgba(217,70,239,0.18)" },   // fuchsia
];

/** Text colour for anything "due" — calm amber, not red. */
const DUE_TEXT = "#b45309";

function FinanceContent() {
  const { user, role, isAdmin, isSuperAdmin } = useAuth();
  const { wing }                            = useWing();
  const isSom                                = isSchoolOfMusic(wing);
  const canManageTx                          = isAdmin || isSuperAdmin;
  // Break / discontinued / Un-due: this wing's approvers act directly; anyone
  // else on Finance (e.g. Office Manager) sends a request instead.
  const canDecideStatus                      = canApproveDeactivation(role, wing);
  const approverLabel                        = isSom ? "Chief Teacher / Director" : "Admin";
  const searchParams                         = useSearchParams();
  const [drillDown, setDrillDown]            = useState<DrillDown>(null);
  // Deep-link support, e.g. from the dashboard's Pending Fees KPI card:
  // /dashboard/finance?filter=pending
  const [feeStatusFilter, setFeeStatusFilter] = useState<"all" | "pending">(
    () => searchParams.get("filter") === "pending" ? "pending" : "all"
  );
  const [transactions, setTransactions]      = useState<Transaction[]>([]);
  const [students, setStudents]              = useState<StudentFeeRow[]>([]);
  const [centers, setCenters]                = useState<CenterOption[]>([]);
  const [loading, setLoading]                = useState(true);
  const [pdfBusy, setPdfBusy]                = useState(false);
  const [attDatesMap, setAttDatesMap]        = useState<Map<string, string[]>>(new Map());
  // Breaks teachers marked in attendance (status "break") during the selected
  // month: uid → sorted unique class dates. Display only — never feeds Due/Paid,
  // Pay or collection maths.
  const [breakDatesMap, setBreakDatesMap]    = useState<Map<string, string[]>>(new Map());
  const [attPopupUid, setAttPopupUid]        = useState<string | null>(null);
  // ☕ break tag clicked: one student's break dates, or a whole centre heading's.
  const [breakPopup, setBreakPopup]          = useState<{ uid: string } | { groupKey: string; title: string } | null>(null);
  const { toasts, toast, remove }            = useToast();
  // ── Month selector ───────────────────────────────────────────────────────────
  const [selectedMonth, setSelectedMonth]    = useState<string>(currentMonth());
  const isCurrentMonth                       = selectedMonth === currentMonth();

  // ── Inline row panel state ───────────────────────────────────────────────────
  const [activeUid, setActiveUid]            = useState<string | null>(null);
  const [activeAction, setActiveAction]      = useState<RowAction>("adjust");

  // Student the payment popup is open for.
  const [payUid, setPayUid]                  = useState<string | null>(null);
  // Clicking a student's Due opens Un-due (on break / discontinued).
  const [undueUid, setUndueUid]              = useState<string | null>(null);
  // That student's attended dates by month ("YYYY-MM" → dates), so the confirm
  // step can warn before waiving a month they came to class in. null = loading.
  const [undueAtt, setUndueAtt]              = useState<Record<string, string[]> | null>(null);
  useEffect(() => {
    if (!undueUid) return;
    let cancelled = false;
    setUndueAtt(null);
    getDocs(query(collection(db, "attendance"), where("studentUid", "==", undueUid)))
      .then(snap => {
        const byMonth: Record<string, string[]> = {};
        snap.docs.forEach(d => {
          const a = d.data();
          if (a.status !== "present") return;
          const date = String(a.date ?? "");
          if (!date) return;
          (byMonth[date.slice(0, 7)] ??= []).push(date);
        });
        Object.values(byMonth).forEach(list => list.sort());
        if (!cancelled) setUndueAtt(byMonth);
      })
      // Can't check attendance → treat as unknown rather than "none attended".
      .catch(() => { if (!cancelled) setUndueAtt({ __error__: [] }); });
    return () => { cancelled = true; };
  }, [undueUid]);
  const [undueSaving, setUndueSaving]        = useState(false);
  const [paySubmitting, setPaySubmitting]    = useState(false);

  // Adjust fee state
  const [adjustFee, setAdjustFee]            = useState<string>("");
  const [adjustSubmitting, setAdjustSubmitting] = useState(false);
  // School of Music roster: inline monthly-fee edit + one-click "Mark Fee Due".
  // School of Music: fee pill, Due tag, Pay and ⋮ all open one Fee & Payment
  // window (PaymentModal with `som`), focused on the section that was clicked.
  const [payFocus,      setPayFocus]      = useState<"fee" | "due" | "pay">("pay");
  const [feeEditSaving, setFeeEditSaving] = useState(false);
  function openFinance(uid: string, focus: "fee" | "due" | "pay") {
    closePanel(); setPayFocus(focus); setPayUid(uid);
  }
  // School of Music centre heading → "⚙️ Set Fee for All".
  const [bulkFee,       setBulkFee]       = useState<{ centerId: string; name: string } | null>(null);
  const [bulkSaving,    setBulkSaving]    = useState(false);
  const centreDefaultFee = (centerId: string) => centers.find(c => c.id === centerId)?.monthlyFee ?? 0;
  const adjustInputRef                       = useRef<HTMLInputElement>(null);


  // Deposit state (prepay advance)
  const [depositAmount, setDepositAmount]    = useState<string>("");
  const [depositMethod, setDepositMethod]    = useState<PayMethod>("Cash");
  const [depositNote, setDepositNote]        = useState<string>("");
  const [depositSubmitting, setDepositSubmitting] = useState(false);
  const depositInputRef                      = useRef<HTMLInputElement>(null);
  const [feeDueSubmitting, setFeeDueSubmitting]     = useState(false);
  const [undoFeeDueSubmitting, setUndoFeeDueSubmitting] = useState(false);
  // History opens as a pop-up (StudentHistoryModal), not an inline panel.
  const [historyUid, setHistoryUid] = useState<string | null>(null);

  // Filters
  // The whole page (cards, list, drill-downs) is scoped to this centre.
  // "all" | a centre id | UNASSIGNED. Deep-linkable via ?center=.
  const [filterCenter, setFilterCenterState] = useState<string>(() => searchParams.get("center") || "all");
  function setFilterCenter(id: string) {
    setFilterCenterState(id);
    const url = new URL(window.location.href);
    if (id === "all") url.searchParams.delete("center"); else url.searchParams.set("center", id);
    window.history.replaceState(null, "", url);
  }
  const [filterStatus, setFilterStatus]      = useState<string>("all");
  const [filterDate, setFilterDate]          = useState<string>("");
  const [studentSearch, setStudentSearch]    = useState<string>("");
  const [filterType, setFilterType] = useState<string>("all"); // "all"|"group"|"personal"|"prepay"|"postpay"
  const [centerSortDir, setCenterSortDir] = useState<1 | -1>(1); // default A→Z
  // The list shows centre bars only; clicking one (or a centre pill) opens that
  // centre in a pop-up with its students, Set All and the month close. One at a
  // time. A ?center= deep link opens that centre straight away.
  const [openGroups, setOpenGroups] = useState<Set<string>>(() => {
    const c = searchParams.get("center");
    return c && c !== "all" ? new Set([c]) : new Set();
  });
  const toggleGroup = useCallback((key: string) => {
    // One centre open at a time: opening a centre closes the one already open;
    // clicking the open centre closes it.
    setOpenGroups(prev => (prev.has(key) ? new Set() : new Set([key])));
  }, []);

  // The centre whose pop-up is open (null = list only).
  const openCentreKey = openGroups.size > 0 ? Array.from(openGroups)[0] : null;
  const centreStacked = !!(payUid || historyUid || undueUid || breakPopup || attPopupUid || bulkFee);
  useEffect(() => {
    if (!openCentreKey || centreStacked) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpenGroups(new Set()); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openCentreKey, centreStacked]);

  // Per-centre monthly close: Due Completed → Payment Completed (green bar).
  // One doc per (wing, centre group, month) in center_billing_status, kept live.
  const [billingStatus, setBillingStatus] = useState<Map<string, CenterBillingStatus>>(new Map());
  const [billingSaving, setBillingSaving] = useState<string | null>(null);
  useEffect(() => {
    const q = query(collection(db, "center_billing_status"),
      where("wing", "==", wing), where("month", "==", selectedMonth));
    const unsub = onSnapshot(q, snap => {
      const m = new Map<string, CenterBillingStatus>();
      snap.docs.forEach(d => {
        const v = d.data() as CenterBillingStatus;
        if (v.month === selectedMonth) m.set(v.centerKey, v);
      });
      setBillingStatus(m);
    }, err => console.error("center_billing_status:", err));
    return () => { setBillingStatus(new Map()); unsub(); };
  }, [wing, selectedMonth]);

  async function setCentreMilestone(groupKey: string, groupLabel: string, step: "due" | "payment", done: boolean) {
    if (!user || billingSaving) return;
    const month = selectedMonth;
    const id = billingStatusId(wing, groupKey, month);
    setBillingSaving(groupKey);
    try {
      const cur = billingStatus.get(groupKey);
      const by = user.displayName || user.email || user.uid;
      // Reopening the due step also reopens payment: the steps are sequential.
      const next = step === "due"
        ? { dueCompleted: done, ...(done ? { dueCompletedAt: serverTimestamp(), dueCompletedBy: by } : { paymentCompleted: false }) }
        : { paymentCompleted: done, ...(done ? { paymentCompletedAt: serverTimestamp(), paymentCompletedBy: by } : {}) };
      await setDoc(doc(db, "center_billing_status", id), {
        wing, month, centerKey: groupKey, centerName: groupLabel,
        dueCompleted: cur?.dueCompleted ?? false,
        paymentCompleted: cur?.paymentCompleted ?? false,
        ...next,
        updatedAt: serverTimestamp(),
      }, { merge: true });
      logAction({
        action: "CENTRE_MONTH_STATUS", initiatorId: user.uid, initiatorRole: (user.role ?? ROLES.ADMIN) as Role,
        approverId: null, approverRole: null, reason: null,
        metadata: { wing, month, centre: groupLabel, centerKey: groupKey, step, done },
      });
      toast(
        step === "due"
          ? (done ? `${groupLabel}: dues completed for ${fmtMonth(month)}` : `${groupLabel}: dues reopened`)
          : (done ? `${groupLabel}: payments completed for ${fmtMonth(month)} ✓` : `${groupLabel}: reopened`),
        "success",
      );
    } catch (e) {
      console.error(e);
      toast("Could not update centre status", "error");
    } finally {
      setBillingSaving(null);
    }
  }

  const [isMobile, setIsMobile] = useState(false);
  useEffect(() => {
    const check = () => setIsMobile(window.innerWidth < 640);
    check();
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, []);

  // ── Fetch ────────────────────────────────────────────────────────────────────
  // Cache-then-refresh (lib/dataCache): reopening Finance shows the last data for
  // this wing + month at once; fetchAll replaces it. `fetchedKey` is which
  // wing+month the on-screen data belongs to, so a late reply for another
  // wing/month is never cached under the wrong key.
  const financeKey = (w: string, m: string) => `finance:${w}:${m}`;
  const fetchedKey = useRef("");
  async function fetchAll(month: string = selectedMonth) {
    const key = financeKey(wing, month);
    try {
      const [txData, studentSnap, centerSnap, attSnap] = await Promise.all([
        getTransactions(),
        getDocs(query(collection(db, "users"), where("role", "==", "student"))),
        getDocs(collection(db, "centers")),
        getDocs(query(collection(db, "attendance"), where("status", "==", "present"))),
      ]);

      const wingCenterDocs = centerSnap.docs.filter(d => inWing(d.data(), wing));
      const wingCenterIds  = new Set(wingCenterDocs.map(d => d.id));
      const cMap = new Map<string, { id: string; name: string; centerCode: string; batches: CenterBatch[] }>();
      wingCenterDocs.forEach(d => cMap.set(d.id, {
        id:         d.id,
        name:       (d.data().name       as string) ?? d.id,
        centerCode: (d.data().centerCode as string) ?? "—",
        batches:    Array.isArray(d.data().batches) ? (d.data().batches as CenterBatch[]) : [],
      }));
      setCenters(wingCenterDocs.map(d => ({
        id: d.id,
        name:       (d.data().name       as string) ?? d.id,
        centerCode: (d.data().centerCode as string) ?? "—",
        monthlyFee: Number(d.data().monthlyFee ?? 0) || 0,
        batches:    Array.isArray(d.data().batches) ? (d.data().batches as CenterBatch[]) : [],
      })));

      // Store transactions for this wing (month filtering happens in useMemo/render).
      // A transaction with no centerId is legacy ROL+ data.
      const wingTx = txData.filter(t => {
        const cid = (t as { centerId?: string }).centerId;
        return cid ? wingCenterIds.has(cid) : wing === "rol_plus";
      });
      const sortedTx = wingTx.sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
      setTransactions(sortedTx);

      // ── Attendance count + dates for the selected month ───────────────────
      const monthAttMap   = new Map<string, number>();
      const monthDatesMap = new Map<string, string[]>();
      attSnap.docs.forEach(d => {
        const data = d.data();
        const date = (data.date ?? "") as string;
        if (!date.startsWith(month)) return;
        const uid = (data.studentUid ?? "") as string;
        if (!uid) return;
        monthAttMap.set(uid, (monthAttMap.get(uid) ?? 0) + 1);
        const arr = monthDatesMap.get(uid) ?? [];
        arr.push(date);
        monthDatesMap.set(uid, arr);
      });
      // Sort each student's dates ascending
      monthDatesMap.forEach(arr => arr.sort());
      setAttDatesMap(monthDatesMap);

      // ── Balance: single source of truth ────────────────────────────────────
      // Derived from the transaction ledger (Total Dues Generated − Total
      // Payments Received) via computeStudentBalances, not the denormalized
      // `currentBalance` field on the student doc (which can drift if a
      // charge is ever applied without a matching transaction record).
      // For past months, balances are reconstructed as of end-of-month by
      // replaying only transactions dated on/before that month.
      const isCurrent = month === currentMonth();
      // Last day of the selected month (e.g. "2025-04-30")
      const [yr, mo] = month.split("-").map(Number);
      const lastDayOfMonth = new Date(yr, mo, 0).getDate(); // day 0 of next month = last day of this month
      const monthEnd = `${month}-${String(lastDayOfMonth).padStart(2, "0")}`;

      const balanceMap = computeStudentBalances(txData, isCurrent ? undefined : monthEnd);
      // Inactive / unassigned students stay listed only while they owe a real
      // due (same rule as the Due badge) — an old automatic charge alone doesn't count.
      const rosterSettlements = computeDueSettlements(txData);
      const owingUids = new Set<string>();
      rosterSettlements.forEach(x => { if (x.remaining > 0 && x.billingMonth <= month) owingUids.add(x.studentUid); });
      const owesRealDue = (uid: string) => owingUids.has(uid);

      // Roster: active students in an active centre of this wing — plus anyone
      // else (inactive / unassigned) who still owes money, until it's settled.
      const activeCenterIds = new Set(wingCenterDocs.filter(d => d.data().status === "active").map(d => d.id));
      setStudents(studentSnap.docs
        .filter(d => {
          const cid = (d.data().centerId ?? "") as string;
          return cid ? wingCenterIds.has(cid) : inWing(d.data(), wing);
        })
        .filter(d => isCurrentlyActiveStudent(d.data(), activeCenterIds) || owesRealDue(d.id))
        .map(d => {
        const s           = d.data();
        const c           = cMap.get(s.centerId as string);
        const feePerClass = Number(s.feePerClass ?? 0);
        const monthlyFee  = Number(s.monthlyFee  ?? s.feePerClass ?? 0);
        const attCount    = monthAttMap.get(d.id) ?? 0;
        const estimatedFee = feePerClass > 0 ? attCount * feePerClass : 0;

        // Balance: live for current month, reconstructed for past months
        const balance = balanceMap.get(d.id) ?? 0;

        return {
          uid:             d.id,
          name:            (s.displayName ?? s.name ?? "—") as string,
          studentID:       (s.studentID   ?? "—") as string,
          admissionNo:     (s.admissionNo ?? s.admissionNumber ?? "—") as string,
          centerName:      c?.name ?? "No centre assigned",
          centerId:        c ? (s.centerId as string) : "",
          unitKey:         c ? studentUnitKey(c, (s.batchId as string) || null) : "",
          unitName:        c ? studentUnitLabel(c, (s.batchId as string) || null) : "No centre assigned",
          classType:       ((s.classType   as string) === "personal" ? "personal" : "group"),
          billingMode:     ((s.billingMode as string) === "prepay"   ? "prepay"   : "postpay"),
          feeCycle:        (s.feeCycle   ?? "—") as string,
          feePerClass,
          monthlyFee,
          balance,
          status:          (s.status ?? s.studentStatus ?? "") as string,
          rosterActive:    isCurrentlyActiveStudent(s, activeCenterIds),
          attendanceCount: attCount,
          estimatedFee,
          scholarship:     isScholarship(s),
        };
      }));
      fetchedKey.current = key;
    } catch (err) {
      console.error("Finance fetch failed:", err);
    } finally {
      setLoading(false);
    }
  }

  // Remember what's on screen once a fetch for the current wing + month settles.
  useEffect(() => {
    if (loading || fetchedKey.current !== financeKey(wing, selectedMonth)) return;
    setCached(fetchedKey.current, { students, centers, transactions, attDatesMap });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, students, centers, transactions, attDatesMap]);

  // Re-fetch whenever selected month changes
  useEffect(() => {
    const cached = getCached<{ students: StudentFeeRow[]; centers: CenterOption[]; transactions: Transaction[]; attDatesMap: Map<string, string[]> }>(financeKey(wing, selectedMonth));
    fetchedKey.current = "";
    if (cached) {
      setStudents(cached.students); setCenters(cached.centers); setTransactions(cached.transactions); setAttDatesMap(cached.attDatesMap);
      setLoading(false);
    } else {
      setLoading(true);
    }
    fetchAll(selectedMonth);
    // Auto-refresh only for current month (historical data is immutable)
    if (selectedMonth !== currentMonth()) return;
    const interval = setInterval(() => fetchAll(selectedMonth), 30_000);
    return () => clearInterval(interval);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedMonth, wing]);

  // Live: re-counts when the month changes or a teacher marks / clears a break.
  useEffect(() => {
    setBreakDatesMap(new Map());
    return onSnapshot(
      query(collection(db, "attendance"), where("status", "==", "break")),
      snap => {
        const m = new Map<string, Set<string>>();
        snap.docs.forEach(d => {
          const r = d.data() as { studentUid?: string; date?: string };
          if (!r.studentUid || !(r.date ?? "").startsWith(selectedMonth)) return;
          (m.get(r.studentUid) ?? m.set(r.studentUid, new Set()).get(r.studentUid)!).add(r.date!);
        });
        setBreakDatesMap(new Map(Array.from(m, ([uid, set]) => [uid, Array.from(set).sort()])));
      },
      err => console.warn("[finance] break listener:", err),
    );
  }, [selectedMonth]);

  // ── Fee-due generated this month per student ────────────────────────────────
  // Reconciles every due against the payments credited to it, so a part-paid
  // month reports what's actually left rather than counting as fully settled.
  const dueSettlements = useMemo(() => computeDueSettlements(transactions), [transactions]);

  // Keyed by student: what they still owe for the selected month. Driven by the
  // settlement engine, so a student who has part-paid stays here with the
  // remaining amount instead of dropping out the moment any payment lands.
  const feeDueMap = useMemo(() => {
    const m = new Map<string, { id: string; amount: number; original: number; paid: number; partial: boolean }>();
    dueSettlements.forEach(s => {
      if (s.billingMonth !== selectedMonth) return;
      if (s.remaining <= 0) return;
      m.set(s.studentUid, {
        id:       s.dueId,
        amount:   s.remaining,
        original: s.dueAmount,
        paid:     s.paidAmount,
        partial:  s.state === "partial",
      });
    });
    return m;
  }, [dueSettlements, selectedMonth]);

  // ── Payment recorded this month per student ──────────────────────────────────
  // "Paid" now means fully settled for the month — a part payment no longer
  // counts as done, which is what made short-paid students disappear.
  const paidMap = useMemo(() => {
    const m = new Set<string>();
    dueSettlements.forEach(s => {
      if (s.billingMonth !== selectedMonth) return;
      if (s.state === "paid") m.add(s.studentUid);
    });
    // Students with no due generated at all, but who paid something FOR this
    // month, still read as paid rather than blank. Goes by the month the payment
    // is for (billingMonth), not the day it was entered — November paid on
    // 3 Dec turns November green, not December. Untagged payments use their date.
    transactions.forEach(tx => {
      if (!tx.studentUid || !isSettlingPayment(tx)) return;
      if (paymentForMonth(tx) !== selectedMonth) return;
      if (!feeDueMap.has(tx.studentUid)) m.add(tx.studentUid);
    });
    return m;
  }, [dueSettlements, transactions, selectedMonth, feeDueMap]);

  // ── What a student owes, as the row / totals / KPI cards show it ───────────
  // School of Music: the reconciled dues — every month up to the one being
  // viewed with money still left on it, payments counted for the month they
  // were paid FOR (not the day they were typed in). So October paid on 26 Nov
  // reads Paid in the October view, matching History. Wing 1 keeps the ledger
  // balance (per-class / prepay charges have no month due) — unchanged.
  // Capped by today's ledger balance, so a payment recorded without a month
  // (credit the settlement engine can't place) still clears what it covers.
  // Both wings: owed = real unpaid dues up to the selected month (Undue/waived
  // and no-due months count 0), never the bare balance — an old automatic
  // charge alone no longer paints a row Due. Per-class students too: their
  // classes are billed by Mark Due (a fee_due), never by automatic charges.
  // Scholarship students are billed like anyone else; their dues are marked
  // Covered instead of paid, and stay out of every income total (lib/scholarship).
  const scholarUids = useMemo(() => new Set(students.filter(s => s.scholarship).map(s => s.uid)), [students]);
  /** "uid|YYYY-MM" months whose due the scholarship covered. */
  const coveredMonths = useMemo(() => {
    const m = new Set<string>();
    transactions.forEach(tx => {
      if (!tx.studentUid || !isScholarshipCovered(tx)) return;
      m.add(`${tx.studentUid}|${tx.billingMonth || (tx.date ?? "").slice(0, 7)}`);
    });
    return m;
  }, [transactions]);
  const owedMap = useMemo(() => {
    const live = computeStudentBalances(transactions);
    const m = new Map<string, number>();
    dueSettlements.forEach(d => {
      if (d.remaining <= 0 || d.billingMonth > selectedMonth) return;
      m.set(d.studentUid, (m.get(d.studentUid) ?? 0) + d.remaining);
    });
    m.forEach((v, uid) => m.set(uid, Math.min(v, Math.max(0, live.get(uid) ?? 0))));
    return m;
  }, [dueSettlements, selectedMonth, transactions]);
  const owedOf = useCallback(
    (s: { uid: string }) => owedMap.get(s.uid) ?? 0,
    [owedMap],
  );
  // The part of owedOf from months BEFORE the one being viewed: shown in red
  // under the Due pill so a carried-forward debt is obvious at a glance.
  const prevOwedMap = useMemo(() => {
    const m = new Map<string, number>();
    dueSettlements.forEach(d => {
      if (d.remaining <= 0 || d.billingMonth >= selectedMonth) return;
      m.set(d.studentUid, (m.get(d.studentUid) ?? 0) + d.remaining);
    });
    m.forEach((v, uid) => m.set(uid, Math.min(v, owedMap.get(uid) ?? 0)));
    return m;
  }, [dueSettlements, selectedMonth, owedMap]);

  // ── Amount paid FOR the selected month per student (the green row's "Paid ₹…") ──
  // Same month rule as paidMap, so a row that's green shows the money that made it green.
  const paidForMonthMap = useMemo(() => {
    const m = new Map<string, number>();
    transactions.forEach(tx => {
      if (!tx.studentUid || !isSettlingPayment(tx)) return;
      if (paymentForMonth(tx) !== selectedMonth) return;
      m.set(tx.studentUid, (m.get(tx.studentUid) ?? 0) + tx.amount);
    });
    return m;
  }, [transactions, selectedMonth]);

  // ── Total amount paid this month per student ────────────────────────────────
  const paidAmountMap = useMemo(() => {
    const m = new Map<string, number>();
    transactions.forEach(tx => {
      if (!tx.studentUid) return;
      if (tx.status !== "completed") return;
      if (!(tx.date ?? "").startsWith(selectedMonth)) return;
      const raw    = tx as unknown as Record<string, unknown>;
      const type   = (raw.type   as string) ?? "";
      const method = (tx.method  as string) ?? "";
      if (type === "fee_due" || type === "charge" || method === "auto" || method === "auto-monthly") return;
      if (type === "admission_fee") return;   // one-off, not tuition
      m.set(tx.studentUid, (m.get(tx.studentUid) ?? 0) + tx.amount);
    });
    return m;
  }, [transactions, selectedMonth]);

  // ── Summary ──────────────────────────────────────────────────────────────────
  // Students + transactions in the selected centre — every summary card uses these.
  const scopeStudents = useMemo(
    () => filterCenter === "all" ? students : students.filter(s => centreKey(s) === filterCenter),
    [students, filterCenter],
  );
  const scopeTransactions = useMemo(() => {
    if (filterCenter === "all") return transactions;
    const uids = new Set(scopeStudents.map(s => s.uid));
    return transactions.filter(t => t.studentUid ? uids.has(t.studentUid) : t.centerId === filterCenter.split("|")[0]);
  }, [transactions, scopeStudents, filterCenter]);

  // Same scope for the drill-down ledgers: by student, so a transaction whose
  // stored centerId is stale (student moved) still lands under the right centre.
  const scopeUidSet = useMemo(() => new Set(scopeStudents.map(s => s.uid)), [scopeStudents]);
  /** Breaks this month in the selected centre scope, and per centre heading. */
  const breakStats = useMemo(() => {
    let total = 0, studentsWithBreaks = 0;
    const byGroup = new Map<string, number>();
    students.forEach(s => {
      const n = breakDatesMap.get(s.uid)?.length ?? 0;
      if (!n) return;
      byGroup.set(centreKey(s), (byGroup.get(centreKey(s)) ?? 0) + n);
      if (scopeUidSet.has(s.uid)) { total += n; studentsWithBreaks += 1; }
    });
    return { total, studentsWithBreaks, byGroup };
  }, [students, breakDatesMap, scopeUidSet]);
  const inScope = useCallback((tx: Transaction) => filterCenter === "all"
    || (tx.studentUid ? scopeUidSet.has(tx.studentUid) : tx.centerId === filterCenter.split("|")[0]), [filterCenter, scopeUidSet]);

  // Income maths leaves scholarship students out entirely — the students and
  // their transactions (lib/scholarship). Both wings.
  const incomeTransactions = useMemo(
    () => withoutScholarshipTx(scopeTransactions, scholarUids),
    [scopeTransactions, scholarUids],
  );
  const summary = useMemo(() => {
    const allScope     = scopeStudents;
    const students     = scopeStudents.filter(s => !s.scholarship);
    const transactions = incomeTransactions;
    const today      = todayStr();
    const monthTx    = transactions.filter(t =>
      isReceivedPayment(t) && (t.date ?? "").startsWith(selectedMonth)
    );
    const total      = monthTx.reduce((s, t) => s + (t.amount ?? 0), 0);
    const todayAmt   = isCurrentMonth
      ? transactions.filter(t => isReceivedPayment(t) && t.date?.startsWith(today))
          .reduce((s, t) => s + (t.amount ?? 0), 0)
      : 0;
    // Overdue = real unpaid dues up to this month (owedOf). Undue/no-due months count 0. One student's
    // credit never offsets another's debt.
    const overdueStudents = students.filter(s => owedOf(s) > 0);
    const pendingBal      = overdueStudents.reduce((acc, s) => acc + owedOf(s), 0);
    // Headcount still includes scholarship students — they are on the roster.
    const activeStudents  = allScope.filter(s => s.rosterActive);
    const activeCount     = activeStudents.length;
    // Collection = paid ÷ students actually billed this month (a due raised for
    // the selected month). Not-yet-billed joiners, advance payers and fully
    // waived (Un-due) students are left out of both sides. Both wings.
    const scopeUids = new Set(students.map(s => s.uid));
    let billedCount = 0, paidBilledCount = 0;
    dueSettlements.forEach(d => {
      if (d.billingMonth !== selectedMonth || !scopeUids.has(d.studentUid)) return;
      if (d.dueAmount <= 0) return;                     // waived in full
      billedCount++;
      if (d.state === "paid") paidBilledCount++;
    });
    const paidActiveCount = paidBilledCount;
    const collectionPct   = billedCount > 0 ? Math.round((paidBilledCount / billedCount) * 100) : 0;
    const totalEstFee     = students.reduce((acc, s) => acc + s.estimatedFee, 0);
    const groupCount      = students.filter(s => s.classType === "group").length;
    const personalCount   = students.filter(s => s.classType === "personal").length;
    const prepayStudents  = students.filter(s => s.billingMode === "prepay");
    const postpayStudents = students.filter(s => s.billingMode !== "prepay");
    const prepayCount     = prepayStudents.length;
    const postpayCount    = postpayStudents.length;
    // Collected this month, split by billing mode
    const prepayCollected  = prepayStudents.reduce((acc, s)  => acc + (paidAmountMap.get(s.uid) ?? 0), 0);
    const postpayCollected = postpayStudents.reduce((acc, s) => acc + (paidAmountMap.get(s.uid) ?? 0), 0);
    // Prepay students with fee generated but not yet paid
    const lowCreditCount   = prepayStudents.filter(s => feeDueMap.has(s.uid) && !paidMap.has(s.uid)).length;
    // Rest of the headline total: one-off admission fees, plus payments from
    // students no longer on the list, so the breakdown always adds up to `total`.
    const admissionCollected = monthTx.filter(t => t.type === "admission_fee").reduce((s, t) => s + (t.amount ?? 0), 0);
    const otherCollected     = Math.max(0, total - prepayCollected - postpayCollected - admissionCollected);
    return { total, todayAmt, admissionCollected, otherCollected, pendingBal, activeCount, paidActiveCount, billedCount, collectionPct, totalEstFee, overdueCount: overdueStudents.length, groupCount, personalCount, prepayCollected, postpayCollected, prepayCount, postpayCount, lowCreditCount };
  }, [incomeTransactions, scopeStudents, selectedMonth, isCurrentMonth, feeDueMap, paidMap, paidAmountMap, dueSettlements, owedOf]);

  // ── Last tx per student (scoped to selected month) ───────────────────────────
  const lastTxMap = useMemo(() => {
    const m = new Map<string, Transaction>();
    // transactions are sorted newest-first; find the newest one in selected month per student
    transactions.forEach(tx => {
      if (tx.studentUid && !m.has(tx.studentUid) && isSettlingPayment(tx)) {
        if ((tx.date ?? "").startsWith(selectedMonth)) {
          m.set(tx.studentUid, tx);
        }
      }
    });
    return m;
  }, [transactions, selectedMonth]);

  // ── Row panel helpers ────────────────────────────────────────────────────────
  function openPanel(uid: string, action: RowAction, student: StudentFeeRow) {
    if (action === "history") { closePanel(); setHistoryUid(uid); return; }
    // Close if already open with same action
    if (activeUid === uid && activeAction === action) {
      closePanel();
      return;
    }
    setActiveUid(uid);
    setActiveAction(action);
    // Reset all form states
    setAdjustFee(
      action === "adjust"
        ? (student.feeCycle === "monthly" ? String(student.monthlyFee) : String(student.feePerClass))
        : ""
    );
    setDepositAmount(action === "deposit"
      ? (student.feeCycle === "monthly" ? String(student.monthlyFee) : String(student.feePerClass))
      : ""
    );
    setDepositMethod("Cash");
    setDepositNote("");
    if (action === "adjust")  setTimeout(() => adjustInputRef.current?.focus(),  60);
    if (action === "deposit") setTimeout(() => depositInputRef.current?.focus(), 60);
  }

  function closePanel() {
    setActiveUid(null);
    setAdjustFee("");
    setDepositAmount("");
    setDepositNote("");
  }

  // ── Submit: record payment ───────────────────────────────────────────────────
  async function submitPay(student: StudentFeeRow, form: PaymentFormValues) {
    if (paySubmitting) return;
    const { net, rawAmount, discountAmt, discountType, method, date, billingMonth } = form;
    setPaySubmitting(true);
    try {
      // One shared service call — it writes the receipt, adjusts the balance,
      // and closes the targeted due only if this payment actually settles it.
      await recordPayment({
        studentUid:   student.uid,
        centerId:     student.centerId,
        amount:       net,
        rawAmount,
        discountAmt,
        discountType,
        method,
        receivedBy:   user?.displayName ?? user?.email ?? "admin",
        date,
        billingMonth,
      });

      // Report what actually happened to the due, so a short payment doesn't
      // read as if the bill were cleared.
      const target = billingMonth
        ? dueSettlements.get(`${student.uid}|${billingMonth}`)
        : undefined;
      const stillOwed = target ? Math.max(0, target.remaining - net - (discountAmt > 0 ? discountAmt : 0)) : 0;

      setPayUid(null);
      const discMsg  = discountAmt > 0 ? ` · discount ${fmtINR(discountAmt)}` : "";
      const monthMsg = billingMonth ? ` for ${fmtMonth(billingMonth)}` : "";
      const leftMsg  = stillOwed > 0 ? ` — ${fmtINR(stillOwed)} still due` : "";
      toast(`✓ ${fmtINR(net)} from ${student.name}${monthMsg} via ${method}${discMsg}${leftMsg}`, "success");
      await fetchAll(selectedMonth);
    } catch (err) {
      console.error("Payment failed:", err);
      toast(`Payment failed: ${err instanceof Error ? err.message : "try again"}`, "error");
    } finally {
      setPaySubmitting(false);
    }
  }

  // ── Submit: adjust fee ───────────────────────────────────────────────────────
  async function submitAdjust(student: StudentFeeRow) {
    const newFee = Number(adjustFee);
    if (!newFee || newFee <= 0) {
      toast("Enter a valid fee amount", "error");
      return;
    }
    setAdjustSubmitting(true);
    try {
      const isMonthly = student.feeCycle === "monthly";
      await updateDoc(doc(db, "users", student.uid), {
        ...(isMonthly ? { monthlyFee: newFee } : { feePerClass: newFee }),
        updatedAt: new Date().toISOString(),
      });
      closePanel();
      await fetchAll(selectedMonth);
      toast(
        `Fee updated for ${student.name} — ${isMonthly ? "Monthly" : "Per Class"}: ${fmtINR(newFee)}`,
        "success"
      );
    } catch (err) {
      console.error("Fee adjust failed:", err);
      toast("Fee adjustment failed. Try again.", "error");
    } finally {
      setAdjustSubmitting(false);
    }
  }

  // ── School of Music: inline monthly fee (Amount column) ─────────────────────
  // Wing 2's model is always monthly, so this writes monthlyFee (+ feeCycle
  // "monthly" for records imported without one). Wing 1 never reaches here.
  async function saveInlineMonthlyFee(student: StudentFeeRow, value: number) {
    if (feeEditSaving) return;
    const newFee = Math.round(value);
    if (!Number.isFinite(newFee) || newFee <= 0) { toast("Enter a monthly fee above ₹0", "error"); return; }
    if (newFee === student.monthlyFee && student.feeCycle === "monthly") return;
    setFeeEditSaving(true);
    try {
      await updateDoc(doc(db, "users", student.uid), {
        monthlyFee: newFee, feeCycle: "monthly", updatedAt: new Date().toISOString(),
      });
      logAction({
        action: "MONTHLY_FEE_SET", initiatorId: user?.uid ?? "", initiatorRole: (user?.role ?? ROLES.ADMIN) as Role,
        approverId: null, approverRole: null, reason: null,
        metadata: { studentUid: student.uid, from: student.monthlyFee, to: newFee },
      });
      await fetchAll(selectedMonth);
      toast(`Monthly fee for ${student.name} set to ${fmtINR(newFee)} / mo`, "success");
    } catch (err) {
      console.error("Inline fee update failed:", err);
      toast("Couldn’t update the fee. Try again.", "error");
    } finally {
      setFeeEditSaving(false);
    }
  }

  /**
   * Centre heading "Set Fee for All": sets the centre's default monthly fee and
   * copies it to its students — optionally skipping students on a custom rate.
   */
  async function saveCentreFee(centerId: string, fee: number, overwriteCustom: boolean) {
    const prevDefault = centreDefaultFee(centerId);
    const inCentre = students.filter(st => st.centerId === centerId);
    const targets = inCentre.filter(st => overwriteCustom || !isCustomFee(st.monthlyFee, prevDefault));
    setBulkSaving(true);
    try {
      for (let i = 0; i < targets.length; i += 400) {
        const b = writeBatch(db);
        targets.slice(i, i + 400).forEach(st => b.update(doc(db, "users", st.uid), {
          monthlyFee: fee, feeCycle: "monthly", updatedAt: new Date().toISOString(),
        }));
        await b.commit();
      }
      await updateDoc(doc(db, "centers", centerId), { monthlyFee: fee, updatedAt: serverTimestamp() });
      logAction({
        action: "CENTRE_FEE_SET", initiatorId: user?.uid ?? "", initiatorRole: (user?.role ?? ROLES.ADMIN) as Role,
        approverId: null, approverRole: null, reason: null,
        metadata: { centerId, from: prevDefault, to: fee, updated: targets.length, skipped: inCentre.length - targets.length },
      });
      targets.forEach(st => {
        if (st.monthlyFee !== fee) logAction({
          action: "MONTHLY_FEE_SET", initiatorId: user?.uid ?? "", initiatorRole: (user?.role ?? ROLES.ADMIN) as Role,
          approverId: null, approverRole: null, reason: "centre fee",
          metadata: { studentUid: st.uid, from: st.monthlyFee, to: fee },
        });
      });
      setBulkFee(null);
      await fetchAll(selectedMonth);
      const skipped = inCentre.length - targets.length;
      toast(`${fmtINR(fee)} / mo set for ${targets.length} student${targets.length !== 1 ? "s" : ""}${skipped ? ` · ${skipped} custom fee${skipped !== 1 ? "s" : ""} kept` : ""}`, "success");
    } catch (err) {
      console.error("Centre fee update failed:", err);
      toast("Couldn't update the centre fee. Try again — some students may already have the new fee.", "error");
    } finally {
      setBulkSaving(false);
    }
  }

  // ── Submit: prepay advance deposit ──────────────────────────────────────────
  async function submitDeposit(student: StudentFeeRow) {
    const amt = Number(depositAmount);
    if (!amt || amt <= 0) {
      toast("Enter a valid payment amount (> 0)", "error");
      return;
    }
    setDepositSubmitting(true);
    try {
      await addDoc(collection(db, "transactions"), {
        studentUid: student.uid,
        centerId:   student.centerId,
        amount:     amt,
        method:     depositMethod,
        type:       "deposit",
        note:       depositNote.trim() || null,
        receivedBy: user?.displayName ?? user?.email ?? "admin",
        date:       todayStr(),
        status:     "completed",
        createdAt:  serverTimestamp(),
      });
      // Deposit reduces balance (more negative = more credit)
      await updateDoc(doc(db, "users", student.uid), {
        currentBalance: increment(-amt),
        updatedAt:      new Date().toISOString(),
      });
      closePanel();
      await fetchAll(selectedMonth);
      toast(`✓ Advance payment ${fmtINR(amt)} recorded for ${student.name} via ${depositMethod}`, "success");
    } catch (err) {
      console.error("Deposit failed:", err);
      toast("Payment failed. Try again.", "error");
    } finally {
      setDepositSubmitting(false);
    }
  }

  // ── Mark Due amount for the Fee & Pay window ────────────────────────────────
  // Monthly students: their monthly fee. Wing 1 per-class students: classes
  // attended this month × rate, minus what is already billed for the month
  // (attendance auto-charges + dues already raised) — never billed twice.
  function markDueFor(s: StudentFeeRow): { amount: number; note?: string } {
    if (isSom || s.feeCycle !== "per_class") return { amount: Math.max(0, s.monthlyFee) };
    if (s.feePerClass <= 0) return { amount: 0, note: "Set the per-class fee first." };
    const gross = s.attendanceCount * s.feePerClass;
    const billed = transactions
      .filter(t => t.studentUid === s.uid && (t.date ?? "").startsWith(selectedMonth)
        && (t.type === "fee_due" || t.type === "charge" || t.method === "auto"))
      .reduce((n, t) => n + Number(t.amount || 0), 0);
    const amount = Math.max(0, gross - billed);
    const calc = `${s.attendanceCount} class${s.attendanceCount === 1 ? "" : "es"} × ${fmtINR(s.feePerClass)}`;
    if (s.attendanceCount === 0) return { amount: 0, note: `No classes attended in ${fmtMonth(selectedMonth)}.` };
    if (amount === 0) return { amount: 0, note: `${calc} — already billed per class.` };
    return { amount, note: billed > 0 ? `${calc} − ${fmtINR(billed)} already billed` : calc };
  }

  // Wing 1 fee box: changes only the amount (monthly fee or per-class rate) —
  // never the billing setup (prepay/postpay, group/individual, cycle).
  async function saveWing1Fee(student: StudentFeeRow, value: number) {
    if (feeEditSaving) return;
    const newFee = Math.round(value);
    if (!Number.isFinite(newFee) || newFee <= 0) { toast("Enter a fee above ₹0", "error"); return; }
    const perClass = student.feeCycle === "per_class";
    const before = perClass ? student.feePerClass : student.monthlyFee;
    if (newFee === before) return;
    setFeeEditSaving(true);
    try {
      await updateDoc(doc(db, "users", student.uid), {
        ...(perClass ? { feePerClass: newFee } : { monthlyFee: newFee }), updatedAt: new Date().toISOString(),
      });
      logAction({
        action: "MONTHLY_FEE_SET", initiatorId: user?.uid ?? "", initiatorRole: (user?.role ?? ROLES.ADMIN) as Role,
        approverId: null, approverRole: null, reason: perClass ? "per-class fee" : null,
        metadata: { studentUid: student.uid, from: before, to: newFee, cycle: perClass ? "per_class" : "monthly" },
      });
      await fetchAll(selectedMonth);
      toast(`Fee for ${student.name} set to ${fmtINR(newFee)}${perClass ? " / class" : " / mo"}`, "success");
    } catch (err) {
      console.error("Fee update failed:", err);
      toast("Couldn’t update the fee. Try again.", "error");
    } finally {
      setFeeEditSaving(false);
    }
  }

  // ── Generate fee due record ──────────────────────────────────────────────────
  async function generateFeeDue(student: StudentFeeRow, dueDate?: string, amount?: number) {
    // School of Music is always billed monthly (some imported records carry no feeCycle).
    // `amount`: what the Fee & Pay window offered (per-class = only unbilled classes).
    const fee = amount ?? (isSom || student.feeCycle === "monthly" ? student.monthlyFee : student.estimatedFee);
    if (!fee || fee <= 0) {
      toast(
        student.feeCycle === "per_class"
          ? "No attendance recorded yet — cannot generate fee"
          : "Fee amount is zero",
        "error"
      );
      return;
    }
    // The due bills the month of the date picked in the window, never just the
    // month the page happens to show (a 1 Feb due marked from the November view
    // is February's). No date → the page's month, as before.
    const date        = dueDate || (selectedMonth === currentMonth() ? todayStr() : `${selectedMonth}-01`);
    const targetMonth = ledgerMonthKey(date) || selectedMonth;
    setFeeDueSubmitting(true);
    try {
      // "Mark Due again" (revised fee) is only offered for the month on screen;
      // a different month must not get a second due by accident.
      if (targetMonth !== selectedMonth) {
        const existing = await getDocs(query(collection(db, "transactions"),
          where("studentUid", "==", student.uid), where("billingMonth", "==", targetMonth)));
        if (existing.docs.some(d => d.data().type === "fee_due")) {
          toast(`${student.name} already has a due for ${fmtMonth(targetMonth)} — open that month to change it`, "error");
          return;
        }
      }
      await addDoc(collection(db, "transactions"), {
        studentUid:   student.uid,
        centerId:     student.centerId,
        amount:       fee,
        type:         "fee_due",
        method:       "manual",
        billingMonth: targetMonth,
        date,
        status:       "due",
        createdAt:    serverTimestamp(),
        receivedBy:   user?.displayName ?? user?.email ?? "admin",
      });
      await updateDoc(doc(db, "users", student.uid), {
        currentBalance: increment(fee),
        updatedAt:      new Date().toISOString(),
      });
      logAction({
        action: "FEE_DUE_MARKED", initiatorId: user?.uid ?? "", initiatorRole: (user?.role ?? ROLES.ADMIN) as Role,
        approverId: null, approverRole: null, reason: null,
        metadata: { studentUid: student.uid, amount: fee, billingMonth: targetMonth },
      });
      await fetchAll(selectedMonth);
      toast(`Fee due of ${fmtINR(fee)} marked for ${student.name} — ${fmtMonth(targetMonth)}`, "success");
    } catch (err) {
      console.error("Generate fee due failed:", err);
      toast("Failed to generate fee due. Try again.", "error");
    } finally {
      setFeeDueSubmitting(false);
    }
  }

  // ── Undo generate fee due ────────────────────────────────────────────────────
  // A due stamped Paid with no payment record behind it (e.g. the payment was
  // removed): put it back to Due so it can be paid with a proper date.
  const [reopening, setReopening] = useState(false);
  async function reopenDue(student: StudentFeeRow, dueId: string) {
    setReopening(true);
    try {
      await updateDoc(doc(db, "transactions", dueId), { status: "due", paidAt: null });
      logAction({ action: "FEE_DUE_REOPENED", initiatorId: user?.uid ?? "unknown", initiatorRole: (user?.role ?? ROLES.ADMIN) as Role, approverId: null, approverRole: null, reason: null,
        metadata: { studentUid: student.uid, dueId, billingMonth: selectedMonth } });
      await fetchAll(selectedMonth);
      toast(`${fmtMonth(selectedMonth)} set back to Due for ${student.name}`, "success");
    } catch (err) {
      console.error("Reopen due failed:", err);
      toast("Couldn't reopen the due. Try again.", "error");
    } finally {
      setReopening(false);
    }
  }

  // ── Scholarship: Mark Covered ──────────────────────────────────────────────
  // Every open due of a scholarship student is written off as covered (kept on
  // the ledger, coveredBy "scholarship"). No payment → never counted as income.
  const [coveringUid, setCoveringUid] = useState<string | null>(null);
  async function markCovered(student: StudentFeeRow) {
    if (!user || coveringUid) return;
    const open = outstandingDuesForStudent(dueSettlements, student.uid);
    if (open.length === 0) return;
    setCoveringUid(student.uid);
    try {
      for (const d of open) {
        await waiveFeeDue({
          dueId: d.dueId, studentUid: student.uid, amount: d.remaining,
          reason: SCHOLARSHIP_COVER_REASON, coveredBy: SCHOLARSHIP_COVER,
          by: { uid: user.uid, role, name: user.displayName ?? null },
        });
      }
      invalidateStudentViews();
      await fetchAll(selectedMonth);
      const total = open.reduce((a, d) => a + d.remaining, 0);
      toast(`${student.name}: ${fmtINR(total)} marked Covered by scholarship`, "success");
    } catch (err) {
      console.error("Mark covered failed:", err);
      toast(err instanceof Error ? err.message : "Couldn't mark the dues covered. Try again.", "error");
      await fetchAll(selectedMonth).catch(() => {});
    } finally {
      setCoveringUid(null);
    }
  }

  async function undoFeeDue(student: StudentFeeRow) {
    const entry = feeDueMap.get(student.uid);
    if (!entry) return;
    setUndoFeeDueSubmitting(true);
    try {
      await deleteDoc(doc(db, "transactions", entry.id));
      await updateDoc(doc(db, "users", student.uid), {
        currentBalance: increment(-entry.amount),
        updatedAt:      new Date().toISOString(),
      });
      await fetchAll(selectedMonth);
      toast(`Fee due removed for ${student.name}`, "success");
    } catch (err) {
      console.error("Undo fee due failed:", err);
      toast("Failed to undo fee due. Try again.", "error");
    } finally {
      setUndoFeeDueSubmitting(false);
    }
  }

  // ── Un-due: student on break / discontinued ─────────────────────────────────
  // Un-due = the due was raised by mistake: the chosen months' dues are DELETED
  // (a concession is a payment discount, not this). Optionally records the
  // student's status: applied at once for approvers, a request for others.
  async function submitUndue(student: StudentFeeRow, v: UndueSubmit) {
    if (!user || undueSaving || v.months.length === 0) return;
    setUndueSaving(true);
    const by = { uid: user.uid, role, name: user.displayName ?? undefined, wing };
    // Break / discontinued is optional; without it the dues are just removed.
    const label = v.reason === "break" ? "On break" : v.reason === "discontinued" ? "Discontinued" : "Un-due";
    const reason = v.note ? `${label} · ${v.note}` : label;
    let removed = 0;
    try {
      for (const m of v.months) {
        await deleteTransaction(m.dueId, user.uid, role ?? "admin");
        removed += m.remaining;
      }

      let next = student.status;
      let statusMsg = "";
      if (v.reason === "break" && student.status !== "on_break") {
        if (canDecideStatus) {
          const from = await approveStudentBreak(student.uid, by, { startDate: v.breakFrom, reason });
          next = "on_break"; statusMsg = ` On break from ${from}.`;
        } else if (student.status !== "break_requested") {
          await requestStudentBreak(student.uid, by, reason);
          next = "break_requested"; statusMsg = ` Break sent to ${approverLabel} to confirm.`;
        }
      } else if (v.reason === "discontinued" && student.status !== "inactive") {
        if (student.status !== "deactivation_requested") await requestStudentDeactivation(student.uid, by, reason);
        if (canDecideStatus) {
          await approveStudentDeactivation(student.uid, by, null);
          next = "inactive"; statusMsg = " Marked inactive.";
        } else {
          next = "deactivation_requested"; statusMsg = ` Discontinued sent to ${approverLabel} to confirm.`;
        }
      }

      setStudents(prev => prev.map(s => s.uid !== student.uid ? s : { ...s, status: next }));
      setUndueUid(null);
      invalidateStudentViews();
      await fetchAll(selectedMonth);
      toast(`Due ${fmtINR(removed)} removed for ${student.name}.${statusMsg}`, "success");
    } catch (err) {
      const why = err instanceof Error ? err.message : "Try again.";
      toast(removed > 0 ? `${fmtINR(removed)} removed, but the rest failed: ${why}` : `Couldn't un-due: ${why}`, "error");
      if (removed > 0) { setUndueUid(null); await fetchAll(selectedMonth); }
    } finally {
      setUndueSaving(false);
    }
  }

  // ── Edit / Delete transaction (admin) ───────────────────────────────────────
  async function handleEditTx(txId: string, patch: EditableTransactionInput) {
    if (!canManageTx) {
      toast("You do not have permission to edit transactions", "error");
      return;
    }
    try {
      const editorUid  = user?.uid ?? "unknown";
      const editorRole = user?.role ?? "admin";
      await editTransaction(txId, patch, editorUid, editorRole);
      await fetchAll(selectedMonth);
      toast("Transaction updated", "success");
    } catch (err) {
      console.error("Edit transaction failed:", err);
      toast(`Edit failed: ${err instanceof Error ? err.message : "unknown error"}`, "error");
    }
  }

  async function handleDeleteTx(txId: string) {
    if (!canManageTx) {
      toast("You do not have permission to delete transactions", "error");
      return;
    }
    try {
      const deleterUid  = user?.uid ?? "unknown";
      const deleterRole = user?.role ?? "admin";
      await deleteTransaction(txId, deleterUid, deleterRole);
      await fetchAll(selectedMonth);
      toast("Transaction deleted", "success");
    } catch (err) {
      console.error("Delete transaction failed:", err);
      toast(`Delete failed: ${err instanceof Error ? err.message : "unknown error"}`, "error");
    }
  }

  // ── Filters ──────────────────────────────────────────────────────────────────
  const filteredTx = useMemo(() => {
    return transactions.filter(tx => {
      if (tx.method === "auto" || tx.method === "auto-monthly") return false;
      if (filterDate) {
        const txDate = (tx.date ?? "").slice(0, 10);
        if (txDate !== filterDate) return false;
      } else {
        if (!(tx.date ?? "").startsWith(selectedMonth)) return false;
      }
      if (!inScope(tx)) return false;
      if (filterStatus !== "all" && tx.status  !== filterStatus)  return false;
      return true;
    });
  }, [transactions, inScope, filterStatus, filterDate, selectedMonth]);

  // Which slice of the ledger sits behind the summary tile the admin clicked.
  const drillDownTx = useMemo(() => {
    if (drillDown === null) return [];
    if (drillDown === "prepay") {
      return filteredTx.filter(tx => tx.type === "deposit");
    }
    // "collected" — real money in (tuition receipts + admission fees).
    return filteredTx.filter(tx => isSettlingPayment(tx) || (tx.type === "admission_fee" && tx.status === "completed"));
  }, [drillDown, filteredTx]);

  const filteredStudents = useMemo(() => {
    let list = scopeStudents;
    if      (filterType === "group")    list = list.filter(s => s.classType   === "group");
    else if (filterType === "personal") list = list.filter(s => s.classType   === "personal");
    else if (filterType === "prepay")   list = list.filter(s => s.billingMode === "prepay");
    else if (filterType === "postpay")  list = list.filter(s => s.billingMode === "postpay");
    if (feeStatusFilter === "pending") list = list.filter(s => owedOf(s) > 0);
    if (studentSearch.trim()) {
      const q = studentSearch.toLowerCase();
      list = list.filter(s =>
        s.name.toLowerCase().includes(q) ||
        (s.admissionNo !== "—" && s.admissionNo.toLowerCase().includes(q))
      );
    }
    return [...list].sort((a, b) => {
      // Primary: centre name, direction toggled by the Center header click.
      // By class ("Centre — Batch"), so a split centre's batches stay grouped.
      const centerCmp = groupName(a).localeCompare(groupName(b)) * centerSortDir;
      if (centerCmp !== 0) return centerCmp;
      // Secondary: student name, always A→Z within a centre.
      return a.name.localeCompare(b.name);
    });
  }, [scopeStudents, studentSearch, filterType, feeStatusFilter, centerSortDir, owedOf]);

  // Students still owing, per centre group — once a centre's dues are marked
  // completed, only these rows are listed under it.
  const dueCountByGroup = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of filteredStudents) {
      if (owedOf(s) > 0) m.set(centreKey(s), (m.get(centreKey(s)) ?? 0) + 1);
    }
    return m;
  }, [filteredStudents, owedOf]);

  // Centre tabs: every centre of the wing (plus any centre / "Unassigned"
  // bucket that only exists on student records), with student + overdue counts.
  const centreTabs = useMemo(() => {
    const stats = new Map<string, { count: number; overdue: number; name: string }>();
    students.forEach(st => {
      const k = centreKey(st);
      const e = stats.get(k) ?? { count: 0, overdue: 0, name: groupName(st) };
      e.count++;
      if (owedOf(st) > 0 && !st.scholarship) e.overdue++;   // scholarship dues aren't income
      stats.set(k, e);
    });
    // One tab per class: a centre, or each batch of a centre with 2+ batches.
    const classTabs = centers
      .flatMap(c => isPersonalCentreName(c.name)
        ? [{ id: PERSONAL_GROUP, name: "Personal Class" }]
        : centreUnits(c, [] as { batchId?: string | null }[]).map(u => ({ id: u.key, name: unitTitle(u) })))
      .filter((t, i, all) => all.findIndex(x => x.id === t.id) === i);   // one Personal Class tab
    const known = new Set(classTabs.map(t => t.id));
    const tabs = classTabs.map(t => ({ ...t, count: stats.get(t.id)?.count ?? 0, overdue: stats.get(t.id)?.overdue ?? 0 }));
    stats.forEach((v, k) => {
      if (!known.has(k)) tabs.push({ id: k, name: k === UNASSIGNED ? "No centre · dues pending" : (v.name || "Other centre"), count: v.count, overdue: v.overdue });
    });
    return tabs.sort((a, b) =>
      Number(a.id === UNASSIGNED) - Number(b.id === UNASSIGNED) || a.name.localeCompare(b.name));
  }, [students, centers, owedOf]);
  const totalOverdue = useMemo(() => centreTabs.reduce((n, t) => n + t.overdue, 0), [centreTabs]);
  const selectedCentreName = filterCenter === "all" ? "All Centers" : centreTabs.find(t => t.id === filterCenter)?.name ?? "Centre";

  // Monthly statement PDF: the selected month + centre, from the numbers on screen.
  async function downloadStatement() {
    if (students.length === 0 && transactions.length === 0) {
      toast("Finance data hasn't loaded, so there's nothing to export. Refresh and try again.", "error");
      return;
    }
    setPdfBusy(true);
    try {
      await exportFinanceStatementPdf({
        brand:      isSom ? "Rol's School of Music" : "ROL's Plus",
        month:      selectedMonth,
        monthLabel: fmtMonth(selectedMonth),
        scopeName:  selectedCentreName,
        kpis: {
          revenue:       summary.total,
          activeCount:   summary.activeCount,
          overdueAmount: summary.pendingBal,
          overdueCount:  summary.overdueCount,
        },
        rows: buildStudentRows(
          selectedMonth,
          scopeStudents.filter(s => !s.scholarship).map(s => ({
            uid:        s.uid,
            name:       s.name,
            centreKey:  centreKey(s),
            centreName: groupName(s),
            classType:  isSom ? "group" : s.classType,
            active:     s.rosterActive,
          })),
          incomeTransactions,
          id => centers.find(c => c.id === id)?.name ?? "No centre assigned",
        ),
      });
    } catch (err) {
      console.error("Statement PDF failed:", err);
      toast("Couldn't create the PDF. Try again.", "error");
    } finally {
      setPdfBusy(false);
    }
  }

  // Each centre heading gets its own colour, rotating in list order so
  // neighbouring centres never match. A closed month still turns the bar green
  // (.fin-group-done in globals.css wins over these variables).
  const groupToneIdx = useMemo(() => {
    const m = new Map<string, number>();
    filteredStudents.forEach(s => { const k = centreKey(s); if (!m.has(k)) m.set(k, m.size); });
    return m;
  }, [filteredStudents]);
  const groupTone = useCallback((key: string): React.CSSProperties => {
    const t = GROUP_TONES[(groupToneIdx.get(key) ?? 0) % GROUP_TONES.length];
    return { "--grp": t.bar, "--grp-bg": t.bg, "--grp-bd": t.bd, "--grp-text": t.text, "--grp-dark": t.dark } as React.CSSProperties;
  }, [groupToneIdx]);

  // Subtotals for the centre headings in the All Centers list.
  const groupTotals = useMemo(() => {
    const m = new Map<string, { count: number; due: number; paid: number }>();
    filteredStudents.forEach(st => {
      const k = centreKey(st);
      const e = m.get(k) ?? { count: 0, due: 0, paid: 0 };
      e.count++;
      if (paidMap.has(st.uid) && !st.scholarship) e.paid += paidForMonthMap.get(st.uid) ?? 0;
      if (!st.scholarship) e.due += owedOf(st);
      m.set(k, e);
    });
    return m;
  }, [filteredStudents, paidMap, paidForMonthMap, owedOf]);

  // One centre's rows: "list" = its coloured bar only (click opens the pop-up);
  // "modal" = the bar with totals / Set All / Due → Payment Completed + students.
  const renderFinanceRows = (list: StudentFeeRow[], mode: "list" | "modal") => list.map((s, idx) => {
    const groupKey    = centreKey(s);
    // Compare with the previous row of THIS list (the pop-up passes a subset).
    const startsGroup = idx === 0 || centreKey(list[idx - 1]) !== groupKey;
    const g           = groupTotals.get(groupKey);
    const isPrepay   = s.billingMode === "prepay";
    const hasCredit  = isPrepay && s.balance < 0; // prepay credit remaining
    const isOpen     = activeUid === s.uid && activeAction !== "history";
    const month      = selectedMonth;
    const creditAmt  = hasCredit ? Math.abs(s.balance) : 0;
    const fee        = s.feeCycle === "monthly" ? s.monthlyFee : s.feePerClass;
    const lowCredit  = isPrepay && s.balance >= -fee; // credit ≤ one fee cycle

    // Same test as the Amount column's "Due" tag.
    const owed       = owedOf(s);
    // Only a real unpaid due colours the row — the same number the
    // pill, centre total and Overdue card use, so they never disagree.
    const isDueRow   = owed > 0;
    // Covered (scholarship) reads green like Paid — settled, but no money
    // received, so it never enters Collected / income.
    const isCoveredRow = !isDueRow && s.scholarship && coveredMonths.has(`${s.uid}|${selectedMonth}`);
    const isPaidRow  = !isDueRow && (isCoveredRow || (!s.scholarship && paidMap.has(s.uid)));
    // Due → whole row orange, paid → whole row green. Painted on the
    // cells via globals.css (.fin-row-*): the theme's zebra striping
    // overrides any row background with !important.
    const rowClass = [isDueRow ? "fin-row-due" : isPaidRow ? "fin-row-paid" : "", isOpen ? "fin-row-open" : ""].join(" ").trim() || undefined;
    // Clicking Due opens Un-due (on break / discontinued) for approvers.
    const canUndueRow = canDecideStatus && outstandingDuesForStudent(dueSettlements, s.uid).length > 0;
    const rowBg = isOpen
      ? "#fffbeb"
      : hasCredit
          ? "#f0fdf4"
          : "var(--color-surface)";


    // Collapsed by default; a single-centre tab or a search shows all rows.
    // List: compact bars only. Pop-up: that centre's full bar + its students.
    const groupOpen   = mode === "modal";
    const groupLabel  = groupKey === UNASSIGNED ? "No centre · Due" : groupName(s);
    const bill        = billingStatus.get(groupKey);
    const dueDone     = !!bill?.dueCompleted;
    const payDone     = dueDone && !!bill?.paymentCompleted;
    const billBusy    = billingSaving === groupKey;
    // Dues marked completed → list only students with a due (a search
    // still finds anyone). "Undo Due Completed" brings everyone back.
    const dueOnly     = dueDone && studentSearch.trim() === "";
    const groupDueN   = dueCountByGroup.get(groupKey) ?? 0;
    const showRow     = groupOpen && (!dueOnly || isDueRow);

    return (
      <Fragment key={`grp-${groupKey}-${s.uid}`}>
        {/* ── Centre heading: click to open / close ─────── */}
        {startsGroup && (
          <tr key={`hdr-${groupKey}`}
            className={`fin-group-row${payDone ? " fin-group-done" : ""}`}
            onClick={mode === "list" ? () => toggleGroup(groupKey) : undefined}
            aria-haspopup={mode === "list" ? "dialog" : undefined}
            style={groupTone(groupKey)}>
            <td colSpan={isMobile ? 2 : 4} style={st.groupHeader}>
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" as const }}>
                {/* SL no. in a fixed-width column so every centre name lines up, set in from the edge. */}
                <span aria-hidden style={st.groupSlNo}>{(groupToneIdx.get(groupKey) ?? 0) + 1}.</span>
                <span className="fin-group-name" style={st.groupHeaderBtn}>{groupLabel}</span>
                {payDone && <span style={st.groupDoneBadge} title={bill?.paymentCompletedBy ? `Closed by ${bill.paymentCompletedBy}` : undefined}>✓ Completed · {fmtMonth(selectedMonth)}</span>}
                {!payDone && dueDone && <span style={st.groupDueDoneBadge}>Dues done · payment pending</span>}
                {groupOpen && (<>
                <span style={st.groupHeaderMeta}>
                  {dueOnly
                    ? `Showing ${groupDueN} with due · of ${g?.count ?? 0}`
                    : `${g?.count ?? 0} student${g?.count === 1 ? "" : "s"}`}
                </span>
                {(breakStats.byGroup.get(groupKey) ?? 0) > 0 && (
                  <button type="button"
                    onClick={e => { e.stopPropagation(); setBreakPopup({ groupKey, title: groupKey === UNASSIGNED ? "No centre" : groupName(s) }); }}
                    style={st.groupHeaderLink} title={`See break dates — ${fmtMonth(selectedMonth)}`}>
                    {breakStats.byGroup.get(groupKey)} break{breakStats.byGroup.get(groupKey) === 1 ? "" : "s"}
                  </button>
                )}
                {isSom && groupKey !== UNASSIGNED && centreDefaultFee(s.centerId) > 0 && (
                  <span style={st.groupHeaderMeta} title="Centre default monthly fee">Default {fmtINR(centreDefaultFee(s.centerId))}</span>
                )}
                <span style={st.groupHeaderMeta}>
                  {g && g.paid > 0 && <span style={{ color: "#16a34a" }}>Collected {fmtINR(g.paid)}</span>}
                  {g && g.paid > 0 && g.due > 0 && " · "}
                  {g && g.due > 0 && <span style={{ color: DUE_TEXT, fontWeight: 600 }}>Due {fmtINR(g.due)}</span>}
                </span>
                <span style={{ marginLeft: "auto", display: "inline-flex", gap: 8, alignItems: "center", flexWrap: "wrap" as const }}
                  onClick={e => e.stopPropagation()}>
                  {groupKey !== UNASSIGNED && (!dueDone ? (
                    <button disabled={billBusy} onClick={() => setCentreMilestone(groupKey, groupLabel, "due", true)}
                      style={{ ...st.groupStepBtn, background: "#d97706" }}
                      title={`All ${fmtMonth(selectedMonth)} dues for this centre are raised and checked`}>
                      {billBusy ? "Saving…" : "① Mark Due Completed"}
                    </button>
                  ) : !payDone ? (<>
                    <button disabled={billBusy} onClick={() => setCentreMilestone(groupKey, groupLabel, "due", false)}
                      style={st.groupUndoBtn} title="Show all students again so a due can be added">↩ Undo Due Completed</button>
                    <button disabled={billBusy} onClick={() => setCentreMilestone(groupKey, groupLabel, "payment", true)}
                      style={{ ...st.groupStepBtn, background: "#16a34a" }}
                      title={`All ${fmtMonth(selectedMonth)} payments for this centre are recorded`}>
                      {billBusy ? "Saving…" : "② Mark Payment Completed"}
                    </button>
                  </>) : (<>
                    <button disabled={billBusy} onClick={() => setCentreMilestone(groupKey, groupLabel, "payment", false)}
                      style={st.groupUndoBtn} title="Back to step ② — payments still open">
                      {billBusy ? "Saving…" : "↩ Undo Payment Completed"}
                    </button>
                    <button disabled={billBusy} onClick={() => setCentreMilestone(groupKey, groupLabel, "due", false)}
                      style={st.groupUndoBtn} title="Back to step ① — show all students so a due can be added">
                      {billBusy ? "Saving…" : "↩ Undo Due Completed"}
                    </button>
                  </>))}
                </span>
                </>)}
              </div>
            </td>
          </tr>
        )}
        {startsGroup && groupOpen && dueOnly && groupDueN === 0 && (
          <tr key={`nodue-${groupKey}`}>
            <td colSpan={isMobile ? 2 : 4} style={{ ...st.td, textAlign: "center" as const, color: "#16a34a", fontWeight: 600 }}>
              ✓ No dues left in this centre for {fmtMonth(selectedMonth)}
            </td>
          </tr>
        )}
        {showRow && (<>
        {/* ── Main data row ─────────────────────────────── */}
        <tr
          key={s.uid}
          className={rowClass}
          style={{ background: rowBg, transition: "background 0.15s", cursor: "pointer" }}
          onClick={(e) => {
            if ((e.target as HTMLElement).closest("button")) return;
            openPanel(s.uid, "history", s);
          }}
        >
          {/* Student */}
          <td style={{ ...st.td, minWidth: isMobile ? 180 : 160 }}>
            <div style={{ fontWeight: 600 }}>
              {s.name}
              <StudentStatusChip status={s.status} />
              {s.scholarship && (
                <span title="Scholarship — dues are marked Covered, not counted in income"
                  style={{ marginLeft: 6, fontSize: 10.5, fontWeight: 700, color: "#6d28d9", background: "#ede9fe", borderRadius: 999, padding: "1px 7px", whiteSpace: "nowrap" as const }}>
                  🎓 Scholarship
                </span>
              )}
              {(breakDatesMap.get(s.uid)?.length ?? 0) > 0 && (() => {
                const ds = breakDatesMap.get(s.uid)!;
                return (
                  <button type="button"
                    onClick={e => { e.stopPropagation(); setBreakPopup({ uid: s.uid }); }}
                    title={`See break dates — ${fmtMonth(selectedMonth)}`}
                    style={{ marginLeft: 6, fontSize: 10.5, fontWeight: 700, borderRadius: 999, padding: "1px 7px", whiteSpace: "nowrap" as const, cursor: "pointer", fontFamily: "inherit", ...BREAK_BADGE }}>
                    {ds.length} break{ds.length === 1 ? "" : "s"}
                  </button>
                );
              })()}
              {!s.rosterActive && s.status !== "on_break" && (
                <span title="Off roster · balance unsettled"
                  style={{ marginLeft: 6, fontSize: 10.5, fontWeight: 700, color: "#b45309", background: "#fef3c7", borderRadius: 999, padding: "1px 7px", whiteSpace: "nowrap" as const }}>
                  Inactive · Due
                </span>
              )}
            </div>
            <div style={{ fontSize: 11, color: "var(--color-text-secondary)", marginTop: 2 }}>
              {s.admissionNo !== "—" ? s.admissionNo : ""}
            </div>
            {!(isSom || s.billingMode === "prepay") && <button
              onClick={(e) => { e.stopPropagation(); setAttPopupUid(s.uid); }}
              title="Attendance"
              style={{
                marginTop: 4, display: "inline-flex", alignItems: "center", gap: 4,
                background: "none", color: "var(--color-text-secondary)",
                border: "none", padding: 0,
                fontSize: 11, cursor: "pointer",
              }}
            >
              {s.attendanceCount} classes
            </button>}
            {/* Mobile: type + paid/due status as plain text */}
            {isMobile && (
              <div style={{ fontSize: 11, color: "var(--color-text-secondary)", marginTop: 4 }}>
                {isSom
                  ? <MonthlyFeeCell compact fee={s.monthlyFee} />
                  : `${s.classType === "personal" ? "Personal" : "Group"} · ${s.feeCycle === "monthly" ? "Monthly" : "Per Class"}`}
                {isDueRow ? (
                  <button type="button" disabled onClick={() => setUndueUid(s.uid)}
                    title={undefined}
                    style={{ ...st.dueBtn, marginLeft: 6, fontSize: 11, padding: "1px 8px", cursor: "default" }}>
                    Due {fmtINR(owed)}
                  </button>
                ) : s.scholarship ? (
                  coveredMonths.has(`${s.uid}|${selectedMonth}`)
                    ? <span style={{ marginLeft: 6, fontWeight: 600, color: "#16a34a" }}>· 🎓 Covered</span>
                    : null
                ) : paidMap.has(s.uid) ? (
                  <span style={{ marginLeft: 6, fontWeight: 600, color: "#16a34a" }}>· Paid {fmtINR(paidForMonthMap.get(s.uid) ?? 0)}</span>
                ) : null}
                {isDueRow && (prevOwedMap.get(s.uid) ?? 0) > 0 && (
                  <div style={st.prevDue}>Earlier months {fmtINR(prevOwedMap.get(s.uid) ?? 0)}</div>
                )}
              </div>
            )}
          </td>

          {/* Type — desktop only */}
          {!isMobile && (
            <td style={st.td}>
              {isSom ? (
                <>
                  <MonthlyFeeCell fee={s.monthlyFee} />
                  {isCustomFee(s.monthlyFee, centreDefaultFee(s.centerId)) && (
                    <span title={`Centre default ${fmtINR(centreDefaultFee(s.centerId))}/mo`}
                      style={{ marginLeft: 6, fontSize: 10, fontWeight: 800, color: "#7c3aed", background: "#f5f3ff", border: "1px solid #ddd6fe", borderRadius: 99, padding: "1px 7px", whiteSpace: "nowrap" as const }}>
                      Custom
                    </span>
                  )}
                </>
              ) : (
                <>
                  <div style={{ fontSize: 13, color: "var(--color-text-primary)" }}>
                    {s.classType === "personal" ? "Personal" : "Group"}
                  </div>
                  <div style={{ fontSize: 11, color: "var(--color-text-secondary)", marginTop: 2 }}>
                    {s.feeCycle === "monthly" ? "Monthly" : "Per Class"} · {isPrepay ? "Prepay" : "Postpay"}
                  </div>
                </>
              )}
            </td>
          )}

          {/* Due / Paid — desktop only */}
          {!isMobile && (
            <td style={{ ...st.td, fontWeight: 600 }}>
              {isDueRow ? (
                <>
                <button type="button" disabled onClick={() => setUndueUid(s.uid)}
                  title={undefined}
                  style={{ ...st.dueBtn, cursor: "default" }}>
                  <span aria-hidden className="animate-pulse" style={st.dueDot} />
                  Due {fmtINR(owed)}
                  {feeDueMap.get(s.uid)?.partial && <span style={st.partlyPaidTag}>Partial</span>}
                </button>
                {(prevOwedMap.get(s.uid) ?? 0) > 0 && (
                  <div style={st.prevDue}>Earlier months {fmtINR(prevOwedMap.get(s.uid) ?? 0)}</div>
                )}
                </>
              ) : s.scholarship && coveredMonths.has(`${s.uid}|${selectedMonth}`) ? (
                <span style={{ color: "#16a34a" }} title="Covered by scholarship — not counted as income">🎓 Covered</span>
              ) : s.scholarship ? (
                <span style={{ color: "#9ca3af" }}>—</span>
              ) : paidMap.has(s.uid) ? (
                <span style={{ color: "#16a34a" }}>Paid {fmtINR(paidForMonthMap.get(s.uid) ?? 0)}</span>
              ) : (
                <span style={{ color: "#9ca3af" }}>—</span>
              )}
            </td>
          )}

          {/* Primary action */}
          <td style={{ ...st.td, whiteSpace: "nowrap" as const }}>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              {/* Pay only while something is owed (a due raised/revised or a
                  balance). Once the payment is recorded it hides until a new
                  due appears. An invisible twin keeps the column width so rows
                  don't shift; advance money goes in via ⋯ → Deposit. Both wings. */}
              {(() => {
                // SoM: the one way into the Fee & Payment window, so always shown.
                // Always shown: the one way into Fee & Pay (both wings). Scholarship
                // students use it too — Mark Due, then Mark Covered.
                const settled = false;
                // Step 1 (centre dues not yet completed): the window opens on the
                // due. After "Due Completed" it opens on payment. Payment stays
                // reachable inside the window either way.
                const noFee = ((!isSom && s.feeCycle === "per_class") ? s.feePerClass : s.monthlyFee) <= 0;
                const duePhase = groupKey !== UNASSIGNED && !dueDone;
                return (
                  <button
                    onClick={() => openFinance(s.uid, noFee ? "fee" : (duePhase || !isDueRow) ? "due" : "pay")}
                    title={duePhase ? "Raise / check this month's due" : undefined}
                    disabled={settled}
                    aria-hidden={settled || undefined}
                    tabIndex={settled ? -1 : undefined}
                    style={{
                      ...st.actionBtn,
                      ...(payUid === s.uid ? st.actionBtnActive : {}),
                      ...(settled ? { visibility: "hidden" as const } : {}),
                    }}
                  >
                    {duePhase ? "🧾 Fee & Due" : "💳 Fee & Pay"}
                  </button>
                );
              })()}
              <RowActionsMenu
                onAdjust={() => openPanel(s.uid, "adjust", s)}
                onDeposit={() => openPanel(s.uid, "deposit", s)}
                onHistory={() => openPanel(s.uid, "history", s)}
              />
              {isOpen && (
                <button onClick={closePanel} style={st.closePanelBtn} title="Close">✕</button>
              )}
            </div>
          </td>
        </tr>

        {/* ── Inline panel row ──────────────────────────────── */}
        {isOpen && (
          <tr key={`${s.uid}-panel`}>
            <td colSpan={isMobile ? 2 : 4} style={{ padding: isMobile ? "0 10px 14px" : "0 14px 16px", background: "#fffbeb" }}>

              {/* ── Attendance info strip ─────────────────────── */}
              <div style={{
                display: "flex", gap: 20, alignItems: "center",
                padding: "10px 0", borderBottom: "1px solid #fde68a", marginBottom: 14,
                flexWrap: "wrap" as const, fontSize: 13, color: "#6b7280",
              }}>
                {!(isSom || s.billingMode === "prepay") && (
                  <span>
                    <span style={{ fontWeight: 700, color: "#1d4ed8" }}>{s.attendanceCount}</span>
                    {" classes · "}{fmtMonth(selectedMonth)}
                  </span>
                )}
                {s.feeCycle === "per_class" && (
                  <span>
                    Est.{" "}
                    <span style={{ fontWeight: 700, color: "#7c3aed" }}>{fmtINR(s.estimatedFee)}</span>
                  </span>
                )}
                {lastTxMap.get(s.uid) && (
                  <span>
                    Last:{" "}
                    <span style={{ fontWeight: 600 }}>{fmtINR(lastTxMap.get(s.uid)!.amount)}</span>
                    {" · "}{formatDate(lastTxMap.get(s.uid)!.date ?? lastTxMap.get(s.uid)!.createdAt)}
                  </span>
                )}
              </div>

              {/* ════ ADJUST FEE PANEL ═════════════════════════ */}
              {activeAction === "adjust" && (
                <div style={st.panel}>
                  <div style={st.panelTitle}>✏️ Adjust Fee — {s.name}</div>

                  <div style={st.panelInfo}>
                    <span style={st.infoChip}>
                      Current:{" "}
                      <strong>{fmtINR(s.feeCycle === "monthly" ? s.monthlyFee : s.feePerClass)}</strong>
                    </span>
                    <span style={st.infoChip}>Cycle: <strong>{s.feeCycle === "monthly" ? "Monthly" : "Per Class"}</strong></span>
                  </div>

                  <div style={st.panelRow}>
                    <div style={st.panelField}>
                      <label style={st.panelLabel} title="Applies to future billing">New Fee (₹) ⓘ</label>
                      <input
                        ref={adjustInputRef}
                        type="number" min={1}
                        placeholder="0"
                        value={adjustFee}
                        onChange={e => setAdjustFee(e.target.value)}
                        style={{ ...st.panelInput, maxWidth: 200 }}
                        onKeyDown={e => { if (e.key === "Enter") submitAdjust(s); if (e.key === "Escape") closePanel(); }}
                      />
                    </div>
                  </div>

                  <div style={st.panelActions}>
                    <button onClick={() => submitAdjust(s)}
                      disabled={adjustSubmitting || !adjustFee || Number(adjustFee) <= 0}
                      style={{
                        ...st.confirmBtn,
                        background: "#4f46e5",
                        opacity: adjustSubmitting || !adjustFee || Number(adjustFee) <= 0 ? 0.6 : 1,
                        cursor: adjustSubmitting || !adjustFee || Number(adjustFee) <= 0 ? "not-allowed" : "pointer",
                      }}>
                      {adjustSubmitting ? "Saving…" : "✓ Update"}
                    </button>
                    <button onClick={closePanel} style={st.cancelBtn}>Cancel</button>
                  </div>
                </div>
              )}


            </td>
          </tr>
        )}
        </>)}
      </Fragment>
    );
  });

  function formatDate(value: unknown): string {
    if (!value || typeof value !== "string") return "-";
    const d = value.slice(0, 10); // YYYY-MM-DD
    const [y, m, day] = d.split("-");
    if (!y || !m || !day) return d;
    return `${day}/${m}/${y}`;
  }

  // ─────────────────────────────────────────────────────────────────────────────

  return (
    // Full width on mobile, capped + centred on desktop. Side padding comes
    // from the dashboard layout's <main>, so none is added here.
    <div className="mx-auto w-full max-w-6xl">
      <ToastContainer toasts={toasts} onRemove={remove} />
      {payUid && (() => {
        const row = students.find(x => x.uid === payUid);
        if (!row) return null;
        const last = lastTxMap.get(row.uid);
        const due  = feeDueMap.get(row.uid);
        // When was the selected month paid? From its payments, else the due's own stamp.
        const settledKey = `${row.uid}|${selectedMonth}`;
        const settlement = dueSettlements.get(settledKey);
        const monthPays  = transactions.filter(t => t.studentUid === row.uid && isSettlingPayment(t) && paymentSettlesMonth(t) === selectedMonth);
        const dueDoc     = settlement ? transactions.find(t => t.id === settlement.dueId) : undefined;
        const paidOnRaw  = monthPays.map(t => t.date ?? "").sort().pop() || ((dueDoc as { paidAt?: string } | undefined)?.paidAt ?? "");
        const legacyOnly = !!settlement && settlement.state === "paid" && monthPays.length === 0;
        const perClassRow = !isSom && row.feeCycle === "per_class";
        const markDue = markDueFor(row);
        return (
          <PaymentModal
            student={row}
            month={selectedMonth}
            isCurrentMonth={isCurrentMonth}
            isSom={isSom}
            unpaid={outstandingDuesForStudent(dueSettlements, row.uid)}
            dueThisMonth={due ? due.amount : null}
            monthSettled={!due && dueSettlements.has(`${row.uid}|${selectedMonth}`)}
            lastPayment={last ? { amount: last.amount, date: formatDate(last.date ?? last.createdAt) } : null}
            paidOn={paidOnRaw ? formatDate(paidOnRaw) : null}
            paidWithoutRecord={legacyOnly}
            reopening={reopening}
            onReopenDue={settlement ? () => reopenDue(row, settlement.dueId) : undefined}
            saving={paySubmitting}
            generatingDue={feeDueSubmitting}
            undoingDue={undoFeeDueSubmitting}
            onGenerateDue={dueDate => generateFeeDue(row, dueDate, markDue.amount)}
            onUndoDue={() => undoFeeDue(row)}
            onConfirm={form => submitPay(row, form)}
            onClose={() => setPayUid(null)}
            som={{
              focus: payFocus,
              feeKind: perClassRow ? "per_class" : "monthly",
              currentFee: perClassRow ? row.feePerClass : row.monthlyFee,
              dueAmount: markDue.amount,
              dueNote: markDue.note,
              payWithoutDue: !isSom && row.balance > 0,
              centreDefault: isSom ? centreDefaultFee(row.centerId) : 0,
              savingFee: feeEditSaving,
              onSaveFee: fee => isSom ? saveInlineMonthlyFee(row, fee) : saveWing1Fee(row, fee),
              monthWaived: !!settlement && settlement.remaining <= 0 && settlement.waivedAmount > 0 && settlement.paidAmount <= 0,
              onUndue: canDecideStatus && outstandingDuesForStudent(dueSettlements, row.uid).length > 0 ? () => setUndueUid(row.uid) : undefined,
              covered: undueUid === row.uid,
              scholarship: row.scholarship,
              monthCovered: coveredMonths.has(`${row.uid}|${selectedMonth}`),
              onMarkCovered: row.scholarship ? () => markCovered(row) : undefined,
              markingCovered: coveringUid === row.uid,
            }}
          />
        );
      })()}
      {historyUid && (() => {
        const row = students.find(x => x.uid === historyUid);
        if (!row) return null;
        const feeLabel = isSom || row.feeCycle === "monthly"
          ? (row.monthlyFee > 0 ? `${fmtINR(row.monthlyFee)}/mo` : "Fee not set")
          : row.feePerClass > 0 ? `${fmtINR(row.feePerClass)}/class` : "";
        return (
          <StudentHistoryModal
            student={{ uid: row.uid, name: row.name, centerName: row.centerName, admissionNo: row.admissionNo, feeLabel }}
            transactions={transactions.filter(t => t.studentUid === row.uid)}
            settlements={dueSettlements}
            viewMonth={selectedMonth}
            canRemove={canManageTx}
            onRemove={handleDeleteTx}
            onClose={() => setHistoryUid(null)}
          />
        );
      })()}
      {undueUid && (() => {
        const row = students.find(x => x.uid === undueUid);
        if (!row) return null;
        const months = outstandingDuesForStudent(dueSettlements, row.uid)
          .map(d => ({ dueId: d.dueId, billingMonth: d.billingMonth, remaining: d.remaining }));
        if (months.length === 0) return null;
        const dueTotal = months.reduce((a, m) => a + m.remaining, 0);
        return (
          <UndueModal
            name={row.name} months={months}
            otherBalance={Math.max(0, row.balance - dueTotal)}
            status={row.status} direct={canDecideStatus} approverLabel={approverLabel}
            attendance={undueAtt}
            stacked={payUid === row.uid}
            saving={undueSaving}
            onConfirm={v => submitUndue(row, v)}
            onClose={() => setUndueUid(null)}
          />
        );
      })()}
      {bulkFee && (() => {
        const inCentre = students.filter(st => st.centerId === bulkFee.centerId);
        const def = centreDefaultFee(bulkFee.centerId);
        return (
          <CentreFeeModal
            centreName={bulkFee.name}
            defaultFee={def}
            total={inCentre.length}
            customCount={inCentre.filter(st => isCustomFee(st.monthlyFee, def)).length}
            saving={bulkSaving}
            onSave={(fee, overwrite) => saveCentreFee(bulkFee.centerId, fee, overwrite)}
            onCancel={() => setBulkFee(null)}
          />
        );
      })()}

      {/* ── Header ──────────────────────────────────────────────────────────── */}
      <div style={st.header}>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap" as const }}>
            <h1 style={st.heading}>Finance</h1>
            {/* Month selector */}
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                type="month"
                value={selectedMonth}
                min={minMonth()}
                max={currentMonth()}
                onChange={e => {
                  if (e.target.value) setSelectedMonth(e.target.value);
                }}
                style={{
                  padding: "5px 10px",
                  border: "1.5px solid var(--color-border, #e5e7eb)",
                  borderRadius: 8,
                  fontSize: 13,
                  fontWeight: 600,
                  background: isCurrentMonth ? "var(--color-surface)" : "#fffbeb",
                  color: isCurrentMonth ? "var(--color-text-primary)" : "#92400e",
                  cursor: "pointer",
                }}
              />
              {!isCurrentMonth && (
                <button
                  onClick={() => setSelectedMonth(currentMonth())}
                  style={{
                    padding: "5px 10px", border: "none", borderRadius: 6,
                    fontSize: 12, fontWeight: 600, cursor: "pointer",
                    background: "#fef3c7", color: "#92400e",
                  }}
                  title="Current month"
                >
                  ← Current
                </button>
              )}
            </div>
            {!isCurrentMonth && (
              <span title={HISTORY_NOTE} aria-label={`${fmtMonth(selectedMonth)}. ${HISTORY_NOTE}`} style={{
                fontSize: 12, fontWeight: 700, padding: "3px 10px",
                background: "#fef9c3", color: "#b45309",
                border: "1px solid #fde68a", borderRadius: 6, cursor: "help",
              }}>
                📅 {fmtMonth(selectedMonth)} ⓘ
              </span>
            )}
            <button
              onClick={downloadStatement}
              disabled={loading || pdfBusy}
              title={`Download the ${fmtMonth(selectedMonth)} statement for ${selectedCentreName}`}
              style={{ ...st.pdfButton, opacity: loading || pdfBusy ? 0.6 : 1, cursor: loading || pdfBusy ? "default" : "pointer" }}
            >
              <svg aria-hidden width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 3v12M7 10l5 5 5-5M4 20h16" />
              </svg>
              {pdfBusy ? "PDF…" : "PDF"}
            </button>
          </div>
          {summary.overdueCount > 0 && !loading && (
            <div style={st.overdueAlert}>
              <span aria-hidden style={st.dueDot} />
              {summary.overdueCount} due
            </div>
          )}
        </div>
      </div>

      {/* ── Centre tabs — scope the whole page to one centre ─────────────────── */}
      <div role="tablist" aria-label="Centre" style={st.centreTabBar}>
        {[{ id: "all", name: "All Centers", count: students.length, overdue: totalOverdue }, ...centreTabs].map(t => {
          const on = filterCenter === t.id;
          return (
            <button key={t.id} role="tab" aria-selected={on}
              onClick={() => { setFilterCenter(t.id); setDrillDown(null); setActiveUid(null); setOpenGroups(t.id === "all" ? new Set() : new Set([t.id])); }}
              style={{ ...st.centreTab, ...(on ? st.centreTabActive : {}) }}>
              <span>{t.name}</span>
              <span style={{ ...st.centreTabCount, ...(on ? { background: "rgba(255,255,255,0.25)", color: "#fff" } : {}) }}>{t.count}</span>
              {t.overdue > 0 && (
                <span title={`${t.overdue} due`} style={st.centreTabDue}>{t.overdue}</span>
              )}
            </button>
          );
        })}
      </div>

      {/* ── Summary Cards — click one to see the transactions behind it ──────── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4" style={{ gap: 10, marginBottom: 20 }}>
        <TotalReceivedCard
          value={loading ? "…" : fmtINR(summary.total)}
          period={fmtMonth(selectedMonth)}
          loading={loading}
          active={drillDown === "collected"}
          onClick={() => setDrillDown(d => d === "collected" ? null : "collected")}
          warning={summary.lowCreditCount > 0 ? `⚠ ${summary.lowCreditCount} unpaid${isSom ? "" : ` · ${summary.prepayCount} prepay`}` : undefined}
          pills={[
            ...(isCurrentMonth ? [{ label: "Today", amount: summary.todayAmt }] : []),
            {
              label: isSom ? "Advance" : "Prepay",
              amount: summary.prepayCollected,
              active: drillDown === "prepay",
              onClick: () => setDrillDown(d => d === "prepay" ? null : "prepay"),
            },
            ...(!isSom ? [{ label: "Postpay", amount: summary.postpayCollected }] : []),
            { label: "Admission", amount: summary.admissionCollected },
            ...(summary.otherCollected > 0 ? [{ label: "Other", amount: summary.otherCollected }] : []),
          ]}
        />
        <SummaryCard
          label="Collection"
          value={loading ? "…" : `${summary.collectionPct}%`}
          accent="#2563eb" icon="📈"
          hint={loading ? undefined : summary.billedCount > 0 ? `${summary.paidActiveCount}/${summary.billedCount} due paid` : "No dues raised"}
          progress={loading ? undefined : summary.collectionPct}
        />
        <SummaryCard
          label="Active"
          value={loading ? "…" : String(summary.activeCount)}
          accent="#4f46e5" icon="🎓"
          hint={loading ? undefined : [
            isSom ? "" : `${summary.groupCount} group · ${summary.personalCount} personal`,
            breakStats.total > 0 ? `${breakStats.total} break${breakStats.total === 1 ? "" : "s"} · ${breakStats.studentsWithBreaks} student${breakStats.studentsWithBreaks === 1 ? "" : "s"}` : "",
          ].filter(Boolean).join(" · ") || undefined}
        />
        <SummaryCard
          label="Overdue"
          value={loading ? "…" : fmtINR(summary.pendingBal)}
          accent="#d97706" icon="⏳"
          hint={loading ? undefined : `${summary.overdueCount} due`}
          active={drillDown === null && feeStatusFilter === "pending"}
          onClick={() => { setDrillDown(null); setFeeStatusFilter(f => f === "pending" ? "all" : "pending"); }}
        />
      </div>

      {/* ── Filters: transactions drill-down only. The student list has no
           search / status bar — the page flows from the cards into the centres
           (the Overdue card still toggles the Due-only view). ─────────────── */}
      {drillDown !== null && (
      <div style={st.filterRow}>
          <>
            <select value={filterStatus} onChange={e => setFilterStatus(e.target.value)} style={st.filterSelect}>
              <option value="all">All Status</option>
              <option value="completed">Completed</option>
              <option value="pending">Pending</option>
              <option value="failed">Failed</option>
            </select>
            <input type="date" value={filterDate} onChange={e => setFilterDate(e.target.value)}
              style={st.filterDate} />
            {filterDate && (
              <button onClick={() => setFilterDate("")} style={st.clearDate}>✕ Clear</button>
            )}
          </>
      </div>
      )}

      {/* ══ DRILL-DOWN — the transactions behind a summary tile ════════════════ */}
      {drillDown !== null && (
        <div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12, flexWrap: "wrap" as const, gap: 10 }}>
            <div style={st.sectionTitle}>
              {drillDown === "collected" ? `Collected — ${fmtMonth(selectedMonth)}`
                : `Deposits — ${fmtMonth(selectedMonth)}`}
            </div>
            <button onClick={() => setDrillDown(null)} style={st.clearDate}>← Back</button>
          </div>
          <TxTable
            transactions={drillDownTx}
            students={students}
            centers={centers}
            loading={loading}
            formatDate={formatDate}
            canManage={canManageTx}
            onEdit={handleEditTx}
            onDelete={handleDeleteTx}
            isMobile={isMobile}
          />
        </div>
      )}

      {/* ══ STUDENT LIST — the default view ════════════════════════════════════ */}
      {drillDown === null && (
        <div>
          <div style={st.tableWrapper}>
            {loading ? (
              <div style={st.stateRow}>Loading…</div>
            ) : filteredStudents.length === 0 ? (
              <div style={st.stateRow}>No students found.</div>
            ) : (
              <table style={{ ...st.table, minWidth: isMobile ? 280 : 780 }}>
                <thead>
                  <tr>
                    {/* No Centre column: every row sits under its centre heading. */}
                    <th style={{ ...st.th, width: isMobile ? undefined : "46%" }}>
                      Student
                      <button type="button" onClick={() => setCenterSortDir(d => (d === 1 ? -1 : 1))}
                        title="Sort centres A–Z / Z–A"
                        style={{ marginLeft: 10, padding: "1px 8px", borderRadius: 999, border: "1px solid #e5e7eb", background: "#fff", color: "#6b7280", fontSize: 10.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", textTransform: "none" as const, letterSpacing: 0 }}>
                        Centres {centerSortDir === 1 ? "A–Z ▲" : "Z–A ▼"}
                      </button>
                    </th>
                    {!isMobile && <th style={st.th}>Type</th>}
                    {!isMobile && <th style={st.th}>Amount</th>}
                    <th style={st.th}>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {renderFinanceRows(filteredStudents, "list")}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {/* ══ CENTRE POP-UP — one centre's students, fees and month close ═══════ */}
      {openCentreKey && (() => {
        const list = filteredStudents.filter(x => centreKey(x) === openCentreKey);
        const label = openCentreKey === UNASSIGNED ? "No centre · Due" : list[0] ? groupName(list[0]) : "Centre";
        return (
          <div style={st.centreModalBackdrop}
            onMouseDown={e => { if (e.target === e.currentTarget) setOpenGroups(new Set()); }}>
            <div role="dialog" aria-modal="true" aria-label={`${label} — ${fmtMonth(selectedMonth)}`} style={st.centreModal}>
              <div style={st.centreModalHead}>
                <div style={{ minWidth: 0 }}>
                  <div style={st.centreModalKicker}>{fmtMonth(selectedMonth)}</div>
                  <div style={st.centreModalTitle}>{label}</div>
                </div>
                <button type="button" onClick={() => setOpenGroups(new Set())} aria-label="Close" style={st.centreModalClose}>✕</button>
              </div>
              <div style={st.centreModalBody}>
                {list.length === 0 ? (
                  <div style={st.stateRow}>No students in this centre for {fmtMonth(selectedMonth)}.</div>
                ) : (
                  <table style={{ ...st.table, minWidth: isMobile ? 280 : 720 }}>
                    <thead>
                      <tr>
                        <th style={{ ...st.th, width: isMobile ? undefined : "46%" }}>Student</th>
                        {!isMobile && <th style={st.th}>Type</th>}
                        {!isMobile && <th style={st.th}>Amount</th>}
                        <th style={st.th}>Action</th>
                      </tr>
                    </thead>
                    <tbody>{renderFinanceRows(list, "modal")}</tbody>
                  </table>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* ══ ATTENDANCE POPUP ════════════════════════════════════════════════════ */}
      {breakPopup && (() => {
        const rows = "uid" in breakPopup
          ? students.filter(x => x.uid === breakPopup.uid)
          : students.filter(x => centreKey(x) === breakPopup.groupKey && (breakDatesMap.get(x.uid)?.length ?? 0) > 0);
        const list = rows
          .map(x => ({ s: x, dates: breakDatesMap.get(x.uid) ?? [] }))
          .sort((a, b) => b.dates.length - a.dates.length || a.s.name.localeCompare(b.s.name));
        const total = list.reduce((n, r) => n + r.dates.length, 0);
        const title = "uid" in breakPopup ? (list[0]?.s.name ?? "Student") : breakPopup.title;
        const DAY = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
        const close = () => setBreakPopup(null);
        return (
          <div role="dialog" aria-label={`Breaks — ${title}`}
            style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
            onClick={close} onKeyDown={e => { if (e.key === "Escape") close(); }}>
            <div style={{ background: "#fff", borderRadius: 14, width: "100%", maxWidth: 440, boxShadow: "0 20px 60px rgba(0,0,0,0.2)", overflow: "hidden" }} onClick={e => e.stopPropagation()}>
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", padding: "16px 20px", borderBottom: "1px solid #bae6fd", background: "linear-gradient(135deg, #e0f2fe, #f0f9ff)" }}>
                <div>
                  <div style={{ fontWeight: 700, fontSize: 15, color: "#0c4a6e" }}>☕ Breaks — {title}</div>
                  <div style={{ fontSize: 12, color: "#0369a1", marginTop: 3 }}>
                    {fmtMonth(selectedMonth)} · {total} break{total !== 1 ? "s" : ""}{"uid" in breakPopup ? "" : ` · ${list.length} student${list.length !== 1 ? "s" : ""}`}
                  </div>
                </div>
                <button autoFocus onClick={close} aria-label="Close" style={{ background: "none", border: "none", fontSize: 20, cursor: "pointer", color: "#0369a1", lineHeight: 1, padding: 4 }}>×</button>
              </div>
              <div style={{ padding: "16px 20px", maxHeight: 380, overflowY: "auto", display: "flex", flexDirection: "column", gap: 14 }}>
                {total === 0 ? (
                  <div style={{ textAlign: "center", fontSize: 13, color: "#9ca3af", padding: "24px 0" }}>No breaks this month</div>
                ) : list.map(({ s: x, dates }) => (
                  <div key={x.uid}>
                    {!("uid" in breakPopup) && (
                      <div style={{ fontSize: 12.5, fontWeight: 700, color: "#111827", marginBottom: 6 }}>
                        {x.name} <span style={{ fontWeight: 500, color: "#6b7280" }}>· {dates.length}</span>
                      </div>
                    )}
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                      {dates.map(dt => {
                        const d = new Date(dt + "T00:00:00");
                        return (
                          <div key={dt} title={d.toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}
                            style={{ display: "flex", flexDirection: "column", alignItems: "center", background: "#e0f2fe", border: "1px solid #7dd3fc", borderRadius: 8, padding: "6px 10px", minWidth: 44 }}>
                            <span style={{ fontSize: 10, color: "#0369a1", fontWeight: 600 }}>{DAY[d.getDay()]}</span>
                            <span style={{ fontSize: 18, fontWeight: 800, color: "#0c4a6e", lineHeight: 1.1 }}>{d.getDate()}</span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        );
      })()}

      {attPopupUid && (() => {
        const s     = students.find(x => x.uid === attPopupUid);
        const dates = attDatesMap.get(attPopupUid) ?? [];
        if (!s) return null;
        const DAY = ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"];
        return (
          <div
            style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
            onClick={() => setAttPopupUid(null)}
          >
            <div style={{ background: "#fff", borderRadius: 14, width: "100%", maxWidth: 420, boxShadow: "0 20px 60px rgba(0,0,0,0.2)", overflow: "hidden" }} onClick={e => e.stopPropagation()}>
              {/* Header */}
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", padding: "16px 20px", borderBottom: "1px solid #e5e7eb" }}>
                <div>
                  <div style={{ fontWeight: 700, fontSize: 15, color: "#111827" }}>📅 Attendance — {s.name}</div>
                  <div style={{ fontSize: 12, color: "#6b7280", marginTop: 3 }}>{fmtMonth(selectedMonth)} · {dates.length} class{dates.length !== 1 ? "es" : ""}</div>
                </div>
                <button onClick={() => setAttPopupUid(null)} style={{ background: "none", border: "none", fontSize: 20, cursor: "pointer", color: "#9ca3af", lineHeight: 1, padding: 4 }}>×</button>
              </div>
              {/* Body */}
              <div style={{ padding: "16px 20px", maxHeight: 340, overflowY: "auto" }}>
                {dates.length === 0 ? (
                  <div style={{ textAlign: "center", fontSize: 13, color: "#9ca3af", padding: "24px 0" }}>No attendance</div>
                ) : (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    {dates.map((dt, i) => {
                      const d   = new Date(dt + "T00:00:00");
                      const day = DAY[d.getDay()];
                      const num = d.getDate();
                      return (
                        <div key={i} style={{ display: "flex", flexDirection: "column", alignItems: "center", background: "#f0fdf4", border: "1px solid #86efac", borderRadius: 8, padding: "6px 10px", minWidth: 44 }}>
                          <span style={{ fontSize: 10, color: "#16a34a", fontWeight: 600 }}>{day}</span>
                          <span style={{ fontSize: 18, fontWeight: 800, color: "#111827", lineHeight: 1.1 }}>{num}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>
        );
      })()}

    </div>
  );
}

// ─── Row actions menu ─────────────────────────────────────────────────────────
/** "Set Fee for All" for one School of Music centre. Closes only via Cancel / ✕ / Esc. */
function CentreFeeModal({ centreName, defaultFee, total, customCount, saving, onSave, onCancel }: {
  centreName: string; defaultFee: number; total: number; customCount: number; saving: boolean;
  onSave: (fee: number, overwriteCustom: boolean) => void; onCancel: () => void;
}) {
  const [value, setValue] = useState(defaultFee > 0 ? String(defaultFee) : "");
  const [overwrite, setOverwrite] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !saving) onCancel(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel, saving]);
  const n = Math.round(Number(value));
  const valid = Number.isFinite(n) && n > 0;
  const affected = overwrite ? total : total - customCount;
  const opt = (on: boolean): React.CSSProperties => ({
    display: "flex", gap: 8, alignItems: "flex-start", padding: "9px 11px", borderRadius: 9, cursor: "pointer", fontSize: 12.5,
    border: `1px solid ${on ? "#a5b4fc" : "var(--color-border)"}`, background: on ? "#eef2ff" : "var(--color-surface)", color: "var(--color-text-primary)",
  });
  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 700, background: "rgba(0,0,0,0.35)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div role="dialog" aria-modal="true" aria-label={`Set fee for ${centreName}`}
        style={{ width: "100%", maxWidth: 380, background: "var(--color-surface)", borderRadius: 14, boxShadow: "0 20px 50px rgba(0,0,0,0.25)", padding: 18, display: "flex", flexDirection: "column", gap: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
          <div style={{ fontSize: 14.5, fontWeight: 800, color: "var(--color-text-primary)" }}>
            Set Fee · {centreName}
          </div>
          <button onClick={onCancel} disabled={saving} aria-label="Close" style={{ border: "none", background: "none", fontSize: 16, color: "#9ca3af", cursor: "pointer" }}>✕</button>
        </div>
        <label style={{ fontSize: 12, fontWeight: 600, color: "var(--color-text-secondary)" }}>
          Monthly fee (₹)
          <input autoFocus type="number" min={1} inputMode="numeric" value={value} disabled={saving} placeholder="e.g. 2500"
            onChange={e => setValue(e.target.value)}
            style={{ display: "block", width: "100%", boxSizing: "border-box", marginTop: 4, padding: "8px 10px", borderRadius: 8, border: "1px solid #d1d5db", fontSize: 14, color: "var(--color-text-primary)", background: "var(--color-surface)" }} />
        </label>
        {customCount > 0 && (
          <div style={{ display: "grid", gap: 6 }}>
            <label style={opt(!overwrite)}>
              <input type="radio" checked={!overwrite} onChange={() => setOverwrite(false)} style={{ marginTop: 2 }} />
              <span>Skip {customCount} <b>Custom</b></span>
            </label>
            <label style={opt(overwrite)}>
              <input type="radio" checked={overwrite} onChange={() => setOverwrite(true)} style={{ marginTop: 2 }} />
              <span>Overwrite all {total}</span>
            </label>
          </div>
        )}
        <div style={{ fontSize: 11.5, color: "var(--color-text-secondary)" }}>
          Sets centre default. Raised dues unchanged.
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <button onClick={onCancel} disabled={saving} style={{ padding: "7px 14px", borderRadius: 8, border: "1px solid var(--color-border)", background: "var(--color-surface)", color: "var(--color-text-primary)", fontSize: 12.5, fontWeight: 600, cursor: "pointer" }}>Cancel</button>
          <button onClick={() => onSave(n, overwrite)} disabled={saving || !valid}
            style={{ padding: "7px 14px", borderRadius: 8, border: "none", background: "#d97706", color: "#fff", fontSize: 12.5, fontWeight: 700, cursor: saving || !valid ? "not-allowed" : "pointer", opacity: saving || !valid ? 0.55 : 1 }}>
            {saving ? "Saving…" : `Set ${valid ? fmtINR(n) : "fee"} for ${affected}`}
          </button>
        </div>
      </div>
    </div>
  );
}

// School of Music roster: the monthly fee shown on the row (display only —
// it is changed in the Fee & Payment window, opened from "Fee & Pay").
function MonthlyFeeCell({ fee, compact }: { fee: number; compact?: boolean }) {
  const unset = fee <= 0;
  return (
    <span style={{
      display: "inline-flex", alignItems: "center", gap: 5, whiteSpace: "nowrap",
      fontSize: compact ? 11 : 12.5, fontWeight: 700, borderRadius: 8, padding: compact ? "1px 7px" : "4px 10px",
      color: unset ? "var(--color-text-secondary)" : "var(--color-text-primary)",
    }}>
      {unset ? "-" : fmtINR(fee)}
    </span>
  );
}

// Keeps "Payment" as the single obvious action on each row and tucks the rarely
// used money operations behind ⋮, rather than showing four buttons per student.

function RowActionsMenu({ onAdjust, onDeposit, onHistory, markDue }: {
  onAdjust: () => void; onDeposit: () => void; onHistory: () => void;
  /** School of Music: raise (or re-raise) this month's fee due. */
  markDue?: { label: string; disabled: boolean; onClick: () => void };
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handleClickOutside(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [open]);

  return (
    <div ref={ref} style={{ position: "relative" }}>
      <button
        onClick={e => { e.stopPropagation(); setOpen(v => !v); }}
        style={st.rowMenuBtn}
        title="More"
        aria-label="More actions"
      >
        ⋮
      </button>
      {open && (
        <div style={st.rowMenuPanel} onClick={e => e.stopPropagation()}>
          <button onClick={() => { setOpen(false); onHistory(); }} style={st.rowMenuItem}>🧾 History</button>
          <button onClick={() => { setOpen(false); onAdjust();  }} style={st.rowMenuItem}>✏️ Adjust</button>
          <button onClick={() => { setOpen(false); onDeposit(); }} style={st.rowMenuItem}>⬆ Deposit</button>
          {markDue && (
            <button
              onClick={() => { if (markDue.disabled) return; setOpen(false); markDue.onClick(); }}
              disabled={markDue.disabled}
              style={{ ...st.rowMenuItem, color: "#be123c", opacity: markDue.disabled ? 0.45 : 1, cursor: markDue.disabled ? "not-allowed" : "pointer" }}
            >
              💰 {markDue.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Summary Card ─────────────────────────────────────────────────────────────

function SummaryCard({ label, value, accent, icon, hint, urgent, onClick, active, progress }: {
  label: string; value: string; accent: string; icon: string; hint?: string; urgent?: boolean;
  onClick?: () => void; active?: boolean; progress?: number;
}) {
  const clickable = !!onClick;
  return (
    <div
      onClick={onClick}
      role={clickable ? "button" : undefined}
      tabIndex={clickable ? 0 : undefined}
      onKeyDown={clickable ? (e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onClick!(); } }) : undefined}
      style={{
        ...st.card,
        ...(urgent ? { boxShadow: `0 0 0 2px ${accent}33, 0 1px 4px rgba(0,0,0,0.06)` } : {}),
        ...(active ? { boxShadow: `0 0 0 2px ${accent}, 0 2px 10px rgba(0,0,0,0.10)` } : {}),
        cursor: clickable ? "pointer" : "default",
        outline: "none",
      }}
    >
      <div style={{ ...st.cardAccent, background: accent }} />
      <div style={st.cardBody}>
        <div style={st.cardIcon}>{icon}</div>
        <div style={st.cardLabel}>{label}</div>
        <div style={{ ...st.cardValue, color: accent }}>{value}</div>
        {progress !== undefined && (
          <div role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100} aria-label={label} style={st.progressTrack}>
            <div style={{ height: "100%", width: `${Math.min(100, progress)}%`, background: accent, borderRadius: 3 }} />
          </div>
        )}
        {hint && <div style={st.cardHint}>{hint}</div>}
        {clickable && (
          <div style={{ fontSize: 10, fontWeight: 700, color: accent, marginTop: 6 }}>
            {active ? "▲ Hide" : "▼ Details"}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Primary KPI: money received in the selected month. The headline and the pills
 * are sibling buttons, not nested, because a pill can open its own drill-down.
 */
function TotalReceivedCard({ value, period, loading, active, onClick, pills, warning }: {
  value: string; period: string; loading: boolean; active: boolean; onClick: () => void;
  pills: { label: string; amount: number; active?: boolean; onClick?: () => void }[];
  warning?: string;
}) {
  const accent = "#059669";
  return (
    <div style={{
      ...st.card,
      background: `linear-gradient(180deg, ${accent}1f, transparent 70%), var(--color-surface)`,
      borderColor: `${accent}66`,
      boxShadow: active ? `0 0 0 2px ${accent}, 0 2px 10px rgba(0,0,0,0.10)` : st.card.boxShadow,
    }}>
      <div style={{ ...st.cardAccent, height: 6, background: accent }} />
      <button type="button" onClick={onClick} aria-expanded={active} style={st.totalMain}>
        <div style={st.cardIcon}>💰</div>
        <div style={{ ...st.cardLabel, color: accent, fontWeight: 800 }}>Total Amount Received</div>
        <div style={{ ...st.cardValue, fontSize: "clamp(22px, 2.2vw, 28px)", fontWeight: 800, color: accent }}>{value}</div>
        <div style={st.cardHint}>{period}</div>
        <div style={{ fontSize: 10, fontWeight: 700, color: accent, marginTop: 6 }}>
          {active ? "▲ Hide" : "▼ Details"}
        </div>
      </button>
      {!loading && (
        <div style={st.totalPills}>
          {pills.map(p => {
            const text = <>{p.label} <b>{fmtINR(p.amount)}</b></>;
            return p.onClick ? (
              <button key={p.label} type="button" onClick={p.onClick} aria-pressed={!!p.active} title={`View ${p.label.toLowerCase()} deposits`}
                style={{ ...st.totalPill, cursor: "pointer", borderColor: accent, ...(p.active ? { background: accent, color: "#fff" } : {}) }}>
                {text}
              </button>
            ) : (
              <span key={p.label} style={st.totalPill}>{text}</span>
            );
          })}
          {warning && <div style={{ ...st.cardHint, width: "100%", marginTop: 0, color: DUE_TEXT, fontWeight: 600 }}>{warning}</div>}
        </div>
      )}
    </div>
  );
}

// ─── Transaction Table ────────────────────────────────────────────────────────

function TxTable({
  transactions, students, centers, loading, formatDate,
  canManage, onEdit, onDelete, isMobile,
}: {
  transactions: Transaction[];
  students:     StudentFeeRow[];
  centers:      CenterOption[];
  loading:      boolean;
  formatDate:   (v: unknown) => string;
  canManage?:   boolean;
  onEdit?:      (txId: string, patch: EditableTransactionInput) => Promise<void>;
  onDelete?:    (txId: string) => Promise<void>;
  isMobile?:    boolean;
}) {
  const studentMap = useMemo(() => {
    const m = new Map<string, { name: string; admissionNo: string }>();
    students.forEach(s => m.set(s.uid, { name: s.name, admissionNo: s.admissionNo !== "—" ? s.admissionNo : "" }));
    return m;
  }, [students]);

  const centerMap = useMemo(() => {
    const m = new Map<string, string>();
    centers.forEach(c => m.set(c.id, c.name));
    return m;
  }, [centers]);

  // Edit panel state — one row open at a time
  const [editingId,  setEditingId]  = useState<string | null>(null);
  const [editAmount, setEditAmount] = useState<string>("");
  const [editMethod, setEditMethod] = useState<PaymentMethod>("Cash");
  const [editDate,   setEditDate]   = useState<string>("");
  const [editStatus, setEditStatus] = useState<TransactionStatus>("completed");
  const [editNote,   setEditNote]   = useState<string>("");
  const [editSaving, setEditSaving] = useState(false);

  // Delete 2-click confirmation: id of row whose first delete click is pending
  const [deletePending, setDeletePending] = useState<string | null>(null);
  const [deleteSubmitting, setDeleteSubmitting] = useState(false);
  const deleteResetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  function startEdit(tx: Transaction) {
    setEditingId(tx.id);
    setEditAmount(String(tx.amount ?? ""));
    setEditMethod(tx.method);
    setEditDate((tx.date ?? "").slice(0, 10));
    setEditStatus(tx.status);
    setEditNote(tx.note ?? "");
    setDeletePending(null);
  }
  function cancelEdit() {
    setEditingId(null);
    setEditAmount("");
    setEditNote("");
  }

  async function saveEdit(tx: Transaction) {
    if (!onEdit) return;
    const amt = Number(editAmount);
    if (!Number.isFinite(amt) || amt <= 0) return;
    if (!editDate) return;
    setEditSaving(true);
    try {
      await onEdit(tx.id, {
        amount: amt,
        method: editMethod,
        date:   editDate,
        status: editStatus,
        note:   editNote.trim() || null,
      });
      cancelEdit();
    } finally {
      setEditSaving(false);
    }
  }

  function clickDelete(txId: string) {
    if (!onDelete) return;
    if (deletePending !== txId) {
      // First click — arm the confirmation, auto-reset after 4s
      setDeletePending(txId);
      if (deleteResetTimer.current) clearTimeout(deleteResetTimer.current);
      deleteResetTimer.current = setTimeout(() => setDeletePending(null), 4000);
      return;
    }
    // Second click — confirm
    if (deleteResetTimer.current) clearTimeout(deleteResetTimer.current);
    setDeletePending(null);
    setDeleteSubmitting(true);
    onDelete(txId).finally(() => setDeleteSubmitting(false));
  }

  if (loading) return <div style={st.stateRow}>Loading…</div>;
  if (transactions.length === 0) return <div style={st.stateRow}>No transactions found.</div>;

  const colCount = isMobile
    ? (canManage ? 5 : 4)
    : (canManage ? 8 : 7);

  return (
    <div style={st.tableWrapper}>
      <table style={{ ...st.table, minWidth: isMobile ? 360 : 860 }}>
        <thead>
          <tr>
            <th style={st.th}>Student</th>
            {!isMobile && <th style={st.th}>Center</th>}
            <th style={st.th}>Amount</th>
            {!isMobile && <th style={st.th}>Discount</th>}
            <th style={st.th}>Method</th>
            <th style={st.th}>Status</th>
            <th style={st.th}>Date</th>
            {canManage && <th style={st.th}>Action</th>}
          </tr>
        </thead>
        <tbody>
          {transactions.map((tx, i) => {
            const student    = tx.studentUid ? studentMap.get(tx.studentUid) : null;
            const centerName = tx.centerId   ? (centerMap.get(tx.centerId) ?? tx.centerId) : "—";
            const txData     = tx as Transaction & { rawAmount?: number; discountAmt?: number };
            const isEditing  = editingId === tx.id;
            const isPendingDelete = deletePending === tx.id;
            return (
              <Fragment key={tx.id}>
                <tr style={i % 2 === 0 ? st.rowEven : st.rowOdd}>
                  <td style={{ ...st.td, minWidth: 140 }}>
                    <div style={{ fontWeight: 600 }}>{student?.name ?? tx.payerName ?? (tx.studentUid || "—")}</div>
                    {tx.type === "admission_fee" && (
                      <div style={{ marginTop: 3, display: "flex", gap: 4, flexWrap: "wrap" as const }}>
                        <span style={{ ...st.badge, background: "#fff7ed", color: "#9a3412", border: "1px solid #fed7aa" }}>Admission</span>
                        {!student && tx.admissionNumber && <span style={st.studentIDChip}>{tx.admissionNumber}</span>}
                        {tx.reference && <span style={{ fontSize: 11, color: "#9ca3af" }}>Ref {tx.reference}</span>}
                      </div>
                    )}
                    {student?.admissionNo && (
                      <div style={{ marginTop: 2 }}>
                        <span style={st.studentIDChip}>{student.admissionNo}</span>
                      </div>
                    )}
                    {isMobile && <div style={{ fontSize: 11, color: "#6b7280", marginTop: 2 }}>{centerName}</div>}
                  </td>
                  {!isMobile && <td style={st.td}>{centerName}</td>}
                  <td style={{ ...st.td, fontWeight: 700 }}>
                    {tx.amount != null ? fmtINR(tx.amount) : "—"}
                    {txData.rawAmount && txData.rawAmount !== tx.amount && (
                      <div style={{ fontSize: 10, color: "#9ca3af", textDecoration: "line-through" }}>
                        {fmtINR(txData.rawAmount)}
                      </div>
                    )}
                    {isMobile && txData.discountAmt && txData.discountAmt > 0 && (
                      <div style={{ fontSize: 10, color: "#16a34a" }}>−{fmtINR(txData.discountAmt)} disc.</div>
                    )}
                  </td>
                  {!isMobile && (
                    <td style={st.td}>
                      {txData.discountAmt && txData.discountAmt > 0 ? (
                        <span style={{ ...st.badge, background: "#dcfce7", color: "#16a34a" }}>
                          −{fmtINR(txData.discountAmt)}
                        </span>
                      ) : (
                        <span style={{ color: "#9ca3af", fontSize: 12 }}>—</span>
                      )}
                    </td>
                  )}
                  <td style={st.td}>
                    <span style={{ ...st.badge, ...(METHOD_STYLES[tx.method] ?? {}) }}>
                      {tx.method ?? "—"}
                    </span>
                  </td>
                  <td style={st.td}>
                    <span style={{ ...st.badge, ...(STATUS_BADGE[tx.status ?? ""] ?? {}) }}>
                      {tx.status ?? "—"}
                    </span>
                  </td>
                  <td style={{ ...st.td, ...st.mono }}>
                    {formatDate(tx.date ?? tx.createdAt)}
                  </td>
                  {canManage && (
                    <td style={{ ...st.td, whiteSpace: "nowrap" as const }}>
                      <button
                        onClick={() => (isEditing ? cancelEdit() : startEdit(tx))}
                        disabled={editSaving || deleteSubmitting}
                        style={{
                          ...st.txActionBtn,
                          ...(isEditing ? st.txActionBtnActive : {}),
                        }}
                        title={isEditing ? "Close" : "Edit"}
                      >
                        {isEditing ? "Close" : "✏️ Edit"}
                      </button>
                    </td>
                  )}
                </tr>

                {isEditing && canManage && (
                  <tr key={`${tx.id}-edit`}>
                    <td colSpan={colCount} style={{ padding: "0 14px 14px", background: "#fffbeb" }}>
                      <div style={{ ...st.panel, borderLeft: "3px solid #1d4ed8" }}>
                        <div style={st.panelTitle}>
                          ✏️ Edit — {student?.name ?? tx.studentUid}
                          {tx.method === "auto-monthly" && tx.billingMonth && (
                            <span style={{ ...st.infoChip, marginLeft: 8, fontSize: 11 }}>
                              Due · {fmtMonth(tx.billingMonth)}
                            </span>
                          )}
                        </div>

                        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, marginBottom: 12 }}>
                          <div>
                            <label style={st.panelLabel}>Amount (₹)</label>
                            <input
                              type="number" min={1} step={1}
                              value={editAmount}
                              onChange={e => setEditAmount(e.target.value)}
                              style={st.panelInput}
                            />
                          </div>
                          <div>
                            <label style={st.panelLabel}>Method</label>
                            <select
                              value={editMethod}
                              onChange={e => setEditMethod(e.target.value as PaymentMethod)}
                              style={st.panelInput}
                            >
                              <option value="Cash">Cash</option>
                              <option value="UPI">UPI</option>
                              <option value="Bank">Bank</option>
                              <option value="auto-monthly">auto-monthly</option>
                              <option value="auto">auto</option>
                            </select>
                          </div>
                          <div>
                            <label style={st.panelLabel}>Date</label>
                            <input
                              type="date"
                              value={editDate}
                              max={todayStr()}
                              onChange={e => setEditDate(e.target.value)}
                              style={st.panelInput}
                            />
                          </div>
                          <div>
                            <label style={st.panelLabel}>Status</label>
                            <select
                              value={editStatus}
                              onChange={e => setEditStatus(e.target.value as TransactionStatus)}
                              style={st.panelInput}
                            >
                              <option value="completed">completed</option>
                              <option value="pending">pending</option>
                              <option value="failed">failed</option>
                              {tx.status === WAIVED && <option value="waived">waived</option>}
                            </select>
                          </div>
                        </div>

                        <div style={{ marginBottom: 12 }}>
                          <label style={st.panelLabel}>Note</label>
                          <input
                            type="text"
                            value={editNote}
                            onChange={e => setEditNote(e.target.value)}
                            placeholder="Optional"
                            style={st.panelInput}
                          />
                        </div>

                        {/* Diff preview */}
                        {(Number(editAmount) !== tx.amount ||
                          editMethod !== tx.method ||
                          editDate   !== (tx.date ?? "").slice(0, 10) ||
                          editStatus !== tx.status ||
                          (editNote.trim() || null) !== (tx.note ?? null)) && (
                          <div style={st.diffBox}>
                            <div style={st.diffTitle}>Changes</div>
                            <DiffRow label="Amount" before={fmtINR(tx.amount)} after={fmtINR(Number(editAmount) || 0)} />
                            <DiffRow label="Method" before={tx.method}         after={editMethod} />
                            <DiffRow label="Date"   before={formatDate(tx.date ?? "")} after={formatDate(editDate)} />
                            <DiffRow label="Status" before={tx.status}         after={editStatus} />
                            <DiffRow label="Note"   before={tx.note ?? "—"}    after={editNote.trim() || "—"} />
                          </div>
                        )}

                        <div style={{ ...st.panelActions, justifyContent: "space-between" }}>
                          {/* Left: Delete (2-click confirm) */}
                          <button
                            onClick={() => clickDelete(tx.id)}
                            disabled={editSaving || deleteSubmitting}
                            style={{
                              ...st.confirmBtn,
                              background: isPendingDelete ? "#dc2626" : "#fee2e2",
                              color:      isPendingDelete ? "#fff"    : "#b91c1c",
                              border:     isPendingDelete ? "none"    : "1px solid #fecaca",
                              opacity:    deleteSubmitting ? 0.6 : 1,
                            }}
                            title={isPendingDelete ? "Click again to confirm permanent delete" : "Delete transaction"}
                          >
                            {deleteSubmitting
                              ? "Deleting…"
                              : isPendingDelete
                                ? "⚠ Confirm Delete"
                                : "🗑 Delete"}
                          </button>

                          {/* Right: Save / Cancel */}
                          <div style={{ display: "flex", gap: 8 }}>
                            <button onClick={cancelEdit} style={st.cancelBtn} disabled={editSaving || deleteSubmitting}>
                              Cancel
                            </button>
                            <button
                              onClick={() => saveEdit(tx)}
                              disabled={
                                editSaving ||
                                deleteSubmitting ||
                                !editAmount ||
                                Number(editAmount) <= 0 ||
                                !editDate
                              }
                              style={{
                                ...st.confirmBtn,
                                background: "#1d4ed8",
                                opacity: editSaving ? 0.6 : 1,
                                cursor: editSaving ? "not-allowed" : "pointer",
                              }}
                            >
                              {editSaving ? "Saving…" : "💾 Save"}
                            </button>
                          </div>
                        </div>
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function DiffRow({ label, before, after }: { label: string; before: string; after: string }) {
  if (before === after) return null;
  return (
    <div style={{ fontSize: 12, color: "#374151", display: "flex", gap: 8, padding: "2px 0" }}>
      <span style={{ width: 70, color: "#6b7280", fontWeight: 600 }}>{label}:</span>
      <span style={{ color: "#9ca3af", textDecoration: "line-through" }}>{before}</span>
      <span style={{ color: "#9ca3af" }}>→</span>
      <span style={{ color: "#1d4ed8", fontWeight: 600 }}>{after}</span>
    </div>
  );
}

// ─── Styles ────────────────────────────────────────────────────────────────────

const st: Record<string, React.CSSProperties> = {
  header:      { display: "flex", alignItems: "flex-start", justifyContent: "space-between", marginBottom: 20, gap: 16 },
  heading:     { fontSize: 22, fontWeight: 600, color: "var(--color-text-primary)", marginBottom: 4 },
  overdueAlert:{ fontSize: 12, color: "#92400e", fontWeight: 500, background: "#fffbeb", border: "1px solid #fde68a", display: "inline-flex", alignItems: "center", gap: 6, padding: "2px 10px", borderRadius: 99 },
  // Minimal "due" indicators — amber, never alarm red (failures / deletes keep red).
  dueTag:      { display: "inline-flex", alignItems: "center", gap: 6, padding: "2px 10px", borderRadius: 99, fontSize: 12, fontWeight: 500, color: "#b45309", background: "#fffbeb", border: "1px solid #fde68a", whiteSpace: "nowrap" },
  // The Due tag as a button: opens Un-due.
  dueBtn:      { display: "inline-flex", alignItems: "center", gap: 6, padding: "3px 10px", borderRadius: 99, fontSize: 12, fontWeight: 700, color: "#9a3412", background: "#fed7aa", border: "1px solid #fb923c", whiteSpace: "nowrap", fontFamily: "inherit" },
  dueDot:      { width: 6, height: 6, borderRadius: "50%", background: "#f59e0b", flexShrink: 0, display: "inline-block" },

  card:       { background: "var(--color-surface)", border: "1px solid var(--color-border)", borderRadius: 10, overflow: "hidden", display: "flex", flexDirection: "column" as const, boxShadow: "0 1px 4px rgba(0,0,0,0.06)" },
  cardAccent: { height: 3, width: "100%" },
  cardBody:   { padding: "10px 14px" },
  cardIcon:   { fontSize: 16, marginBottom: 2 },
  cardLabel:  { fontSize: 10.5, color: "var(--color-text-secondary)", marginBottom: 4, fontWeight: 600, textTransform: "uppercase" as const, letterSpacing: "0.04em", whiteSpace: "nowrap" as const },
  cardValue:  { fontSize: 21, fontWeight: 700, whiteSpace: "nowrap" as const },
  cardHint:   { fontSize: 10, color: "#9ca3af", marginTop: 4, lineHeight: 1.3 },
  progressTrack: { height: 5, borderRadius: 3, background: "var(--color-border)", overflow: "hidden", marginTop: 6 },
  totalMain:  { display: "block", width: "100%", padding: "14px 18px 10px", background: "transparent", border: "none", textAlign: "left" as const, cursor: "pointer", color: "inherit", font: "inherit" },
  totalPills: { display: "flex", flexWrap: "wrap" as const, gap: 6, padding: "0 18px 14px" },
  totalPill:  { fontSize: 11, padding: "3px 8px", borderRadius: 999, border: "1px solid var(--color-border)", background: "var(--color-surface)", color: "var(--color-text-secondary)", whiteSpace: "nowrap" as const },

  tabs:      { display: "flex", gap: 4, marginBottom: 16, background: "var(--color-surface)", borderRadius: 8, padding: 4, border: "1px solid var(--color-border)" },
  tab:       { flex: 1, padding: "8px 0", borderRadius: 6, border: "none", background: "transparent", fontSize: 13, fontWeight: 500, color: "var(--color-text-secondary)", cursor: "pointer", textAlign: "center" as const, transition: "all 0.15s" },
  tabActive: { background: "#ede9fe", color: "#6d28d9", fontWeight: 700 },

  filterRow:     { display: "flex", gap: 10, marginBottom: 14, flexWrap: "wrap" as const, alignItems: "center" },
  filterSelect:  { padding: "7px 10px", border: "1px solid var(--color-border)", borderRadius: 6, fontSize: 13, background: "var(--color-surface)", color: "var(--color-text-primary)", cursor: "pointer", minWidth: 130, flex: "1 1 130px" },
  filterDate:    { padding: "7px 10px", border: "1px solid var(--color-border)", borderRadius: 6, fontSize: 13, background: "var(--color-surface)", color: "var(--color-text-primary)" },
  clearDate:     { background: "none", border: "none", fontSize: 12, color: "#6b7280", cursor: "pointer", padding: "4px 8px" },
  filterSummary: { fontSize: 12, color: "var(--color-text-secondary)", marginBottom: 10 },
  centreTabBar:  { display: "flex", gap: 8, overflowX: "auto", padding: "2px 2px 10px", marginBottom: 14, scrollbarWidth: "thin" },
  centreTab:     { display: "inline-flex", alignItems: "center", gap: 7, flexShrink: 0, padding: "8px 14px", borderRadius: 999, border: "1.5px solid var(--color-border)", background: "var(--color-surface)", color: "var(--color-text-primary)", fontSize: 13, fontWeight: 600, cursor: "pointer", whiteSpace: "nowrap" },
  pdfButton:   { display: "inline-flex", alignItems: "center", gap: 6, padding: "6px 12px", border: "none", borderRadius: 8, fontSize: 13, fontWeight: 600, background: "var(--color-accent)", color: "#fff", boxShadow: "var(--shadow-sm)" },
  centreTabActive: { background: "var(--color-accent)", borderColor: "var(--color-accent)", color: "#fff", boxShadow: "var(--shadow-sm)" },
  centreTabCount:  { fontSize: 11, fontWeight: 700, padding: "1px 7px", borderRadius: 999, background: "var(--color-surface-3)", color: "var(--color-text-secondary)" },
  centreTabDue:    { fontSize: 10.5, fontWeight: 700, padding: "1px 6px", borderRadius: 999, background: "#fef3c7", color: "#92400e" },
  // Background/borders come from .fin-group-row in globals.css (theme-aware).
  centreModalBackdrop: { position: "fixed", inset: 0, zIndex: 600, background: "rgba(15,23,42,0.45)", backdropFilter: "blur(3px)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 },
  centreModal:     { width: "100%", maxWidth: 1040, maxHeight: "calc(100dvh - 32px)", display: "flex", flexDirection: "column", background: "var(--color-surface)", color: "var(--color-text-primary)", border: "1px solid var(--color-border)", borderRadius: 14, boxShadow: "0 24px 60px rgba(0,0,0,0.3)", overflow: "hidden" },
  centreModalHead: { display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, padding: "14px 18px 10px", borderBottom: "1px solid var(--color-border)" },
  centreModalKicker: { fontSize: 11, fontWeight: 700, color: "var(--color-text-secondary)", textTransform: "uppercase", letterSpacing: "0.05em" },
  centreModalTitle: { fontSize: 18, fontWeight: 700, marginTop: 2, overflowWrap: "anywhere" },
  centreModalClose: { border: "none", background: "none", fontSize: 16, cursor: "pointer", color: "var(--color-text-secondary)", padding: 4 },
  centreModalBody: { overflow: "auto", overscrollBehavior: "contain", flex: 1 },
  groupHeader:     { padding: "17px 14px 15px 40px" },
  groupSlNo:       { width: 26, flexShrink: 0, textAlign: "right" as const, fontSize: 13, fontWeight: 600, color: "var(--color-text-secondary)", fontVariantNumeric: "tabular-nums" as const },
  groupHeaderBtn:  { background: "none", border: "none", padding: 0, fontSize: 15.5, fontWeight: 500, color: "var(--color-text-primary)", cursor: "pointer" },
  groupHeaderMeta: { fontSize: 12.5, fontWeight: 600, color: "var(--color-text-secondary)", whiteSpace: "nowrap" },
  groupHeaderLink: { background: "none", border: "none", padding: 0, fontSize: 12.5, fontWeight: 600, color: "var(--color-text-secondary)", cursor: "pointer", fontFamily: "inherit", textDecoration: "underline dotted", textUnderlineOffset: 3, whiteSpace: "nowrap" },
  groupChevron:    { display: "inline-block", fontSize: 10, color: "var(--color-text-secondary)", transition: "transform 0.18s ease", width: 12 },
  groupDoneBadge:  { fontSize: 11.5, fontWeight: 800, color: "#fff", background: "#16a34a", borderRadius: 999, padding: "2px 9px", whiteSpace: "nowrap" },
  groupDueDoneBadge: { fontSize: 11.5, fontWeight: 700, color: "#b45309", background: "#fef3c7", border: "1px solid #fcd34d", borderRadius: 999, padding: "1px 8px", whiteSpace: "nowrap" },
  groupStepBtn:    { color: "#fff", border: "none", borderRadius: 8, padding: "6px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap", fontFamily: "inherit" },
  groupUndoBtn:    { background: "#fff", color: "#374151", border: "1px solid #d1d5db", borderRadius: 8, padding: "5px 10px", fontSize: 12, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap", fontFamily: "inherit" },
  groupHeaderAction: { marginLeft: "auto", background: "#d97706", color: "#fff", border: "none", borderRadius: 8, padding: "6px 12px", fontSize: 12, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap" },
  searchInput:   { padding: "7px 12px", border: "1px solid var(--color-border)", borderRadius: 6, fontSize: 13, background: "var(--color-surface)", color: "var(--color-text-primary)", minWidth: 140, flex: "1 1 140px" },

  prevDue:       { marginTop: 4, fontSize: 11, fontWeight: 700, color: "#dc2626", whiteSpace: "nowrap" },
  overduePill:   { display: "inline-block", fontSize: 9, fontWeight: 800, background: "#fee2e2", color: "#dc2626", padding: "2px 6px", borderRadius: 3, letterSpacing: "0.06em" },

  tableWrapper: { background: "var(--color-surface)", border: "1px solid var(--color-border)", borderRadius: 10, overflow: "auto" },
  stateRow:     { padding: "24px 16px", textAlign: "center" as const, fontSize: 13, color: "var(--color-text-secondary)" },
  table:        { width: "100%", minWidth: 860, borderCollapse: "collapse" as const },
  th:           { padding: "11px 14px", textAlign: "left" as const, fontSize: 11, fontWeight: 700, color: "var(--color-text-secondary)", textTransform: "uppercase" as const, letterSpacing: "0.04em", borderBottom: "1px solid var(--color-border)", background: "#f9fafb" },
  td:           { padding: "11px 14px", fontSize: 13, color: "var(--color-text-primary)", borderBottom: "1px solid var(--color-border)" },
  rowEven:      { background: "var(--color-surface)" },
  rowOdd:       { background: "#fafafa" },
  mono:         { fontFamily: "monospace", fontSize: 12, color: "var(--color-text-secondary)" },
  badge:        { display: "inline-block", padding: "2px 9px", borderRadius: 99, fontSize: 11, fontWeight: 600, textTransform: "capitalize" as const },
  studentIDChip:{ display: "inline-block", fontFamily: "monospace", fontSize: 10, fontWeight: 700, background: "#dbeafe", color: "#1e40af", padding: "1px 6px", borderRadius: 4 },

  sectionTitle: { fontSize: 13, fontWeight: 700, color: "var(--color-text-primary)", marginBottom: 10, textTransform: "uppercase" as const, letterSpacing: "0.04em" },
  moreHint:     { padding: "10px 14px", fontSize: 12, color: "var(--color-text-secondary)", textAlign: "center" as const },
  linkBtn:      { background: "none", border: "none", color: "#4f46e5", fontSize: 12, fontWeight: 700, cursor: "pointer", padding: 0 },

  // Action buttons per row
  actionBtn:      { padding: "5px 10px", border: "1px solid var(--color-border)", borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: "pointer", background: "var(--color-surface)", color: "var(--color-text-primary)", transition: "all 0.1s" },
  actionBtnActive:{ background: "#fef9c3", borderColor: "#f59e0b", color: "#92400e" },
  closePanelBtn:  { background: "none", border: "none", color: "#9ca3af", fontSize: 14, cursor: "pointer", padding: "2px 4px", lineHeight: 1 },

  // Panel (shared for all 3 modes)
  panel:       { background: "#fff", border: "1px solid #fde68a", borderRadius: 10, padding: "16px 18px", marginTop: 6, boxShadow: "0 2px 10px rgba(0,0,0,0.06)" },
  panelTitle:  { fontSize: 14, fontWeight: 700, color: "#92400e", marginBottom: 12 },
  panelInfo:   { display: "flex", gap: 8, flexWrap: "wrap" as const, marginBottom: 14 },
  infoChip:    { fontSize: 12, background: "#f3f4f6", color: "#374151", padding: "3px 10px", borderRadius: 99, fontWeight: 500 },
  infoChipGreen:{ fontSize: 12, background: "#dcfce7", color: "#16a34a", padding: "3px 10px", borderRadius: 99, fontWeight: 700 },
  partlyPaidTag: {
    display: "inline-block", marginLeft: 6, padding: "1px 8px", borderRadius: 99,
    fontSize: 10, fontWeight: 700, background: "#fef9c3", color: "#92400e",
    border: "1px solid #fde68a", verticalAlign: "middle",
  },

  rowMenuBtn: {
    background: "#f3f4f6", color: "#374151", border: "1px solid #e5e7eb", borderRadius: 8,
    width: 28, height: 28, fontSize: 15, fontWeight: 700, cursor: "pointer",
    display: "flex", alignItems: "center", justifyContent: "center", lineHeight: 1, flexShrink: 0,
  },
  rowMenuPanel: {
    position: "absolute" as const, top: "calc(100% + 6px)", right: 0, background: "#fff",
    border: "1px solid #e5e7eb", borderRadius: 10, boxShadow: "0 12px 32px rgba(0,0,0,0.16)",
    minWidth: 165, overflow: "hidden", zIndex: 20,
  },
  rowMenuItem: {
    display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "9px 14px",
    fontSize: 13, fontWeight: 500, color: "#111827", background: "none", border: "none",
    textAlign: "left" as const, cursor: "pointer", boxSizing: "border-box" as const, whiteSpace: "nowrap" as const,
  },

  monthPicker: {
    background: "#fffbeb", border: "1px solid #fde68a", borderRadius: 10,
    padding: "12px 14px", marginBottom: 14,
  },
  monthPickerLabel: {
    fontSize: 11, fontWeight: 700, color: "#92400e",
    textTransform: "uppercase" as const, letterSpacing: "0.05em", marginBottom: 8,
  },
  monthChip: {
    display: "flex", flexDirection: "column" as const, gap: 2, alignItems: "flex-start",
    padding: "7px 14px", borderRadius: 8, cursor: "pointer",
    background: "#fff", border: "1.5px solid #e5e7eb", color: "#374151",
    fontSize: 11, fontFamily: "inherit", textAlign: "left" as const,
  },
  monthChipActive: { background: "#f59e0b", color: "#fff", border: "1.5px solid #d97706" },

  panelRow:    { display: "flex", gap: 14, alignItems: "flex-end", flexWrap: "wrap" as const, marginBottom: 14 },
  panelField:  { display: "flex", flexDirection: "column" as const, gap: 5, flex: 1, minWidth: 110 },
  panelLabel:  { fontSize: 11, fontWeight: 700, color: "#6b7280", textTransform: "uppercase" as const, letterSpacing: "0.04em" },
  panelInput:  { padding: "8px 10px", border: "1px solid #d1d5db", borderRadius: 6, fontSize: 13, background: "#fff", color: "#111" },
  netPreview:  { display: "flex", gap: 16, alignItems: "center", fontSize: 13, padding: "8px 12px", background: "#f0fdf4", borderRadius: 6, marginBottom: 12, flexWrap: "wrap" as const },
  panelActions:{ display: "flex", gap: 10, alignItems: "center" },
  confirmBtn:  { background: "#059669", color: "#fff", border: "none", borderRadius: 6, padding: "9px 22px", fontSize: 13, fontWeight: 700, cursor: "pointer" },
  cancelBtn:   { background: "#f3f4f6", color: "#374151", border: "none", borderRadius: 6, padding: "9px 16px", fontSize: 13, fontWeight: 600, cursor: "pointer" },

  // Method selector
  methodGroup:     { display: "flex", gap: 6 },
  methodChip:      { padding: "6px 12px", border: "1px solid #d1d5db", borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: "pointer", background: "#f9fafb", color: "#374151" },
  methodChipActive:{ background: "#f59e0b", color: "#fff", border: "1px solid #d97706" },

  // Per-row tx actions (Edit / Delete)
  txActionBtn:       { padding: "5px 10px", border: "1px solid var(--color-border)", borderRadius: 6, fontSize: 12, fontWeight: 600, cursor: "pointer", background: "var(--color-surface)", color: "var(--color-text-primary)" },
  txActionBtnActive: { background: "#dbeafe", borderColor: "#1d4ed8", color: "#1d4ed8" },

  // Diff box for edit preview
  diffBox:   { background: "#f9fafb", border: "1px dashed #d1d5db", borderRadius: 8, padding: "10px 14px", marginBottom: 12 },
  diffTitle: { fontSize: 11, fontWeight: 700, color: "#6b7280", textTransform: "uppercase" as const, letterSpacing: "0.04em", marginBottom: 6 },
};
