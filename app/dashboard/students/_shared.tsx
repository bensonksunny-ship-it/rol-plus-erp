"use client";

import { useState, useEffect, useRef, useMemo, Suspense, createContext, useContext, useCallback } from "react";
import { useSearchParams } from "next/navigation";
import { createPortal } from "react-dom";
import {
  collection, getDocs, setDoc, updateDoc, doc, getDoc,
  query, where, serverTimestamp, addDoc, increment, arrayUnion,
} from "firebase/firestore";
import { enforceSingleActiveCentre } from "@/services/student/singleCentre.service";
import { db } from "@/config/firebase";
import { updateEmail } from "firebase/auth";
import ProtectedRoute from "@/components/layout/ProtectedRoute";
import { ROLES } from "@/config/constants";
import { ToastContainer } from "@/components/ui/Toast";
import { useToast } from "@/hooks/useToast";
import LinkStudentSyllabusModal from "./LinkStudentSyllabusModal";
import { logAction } from "@/services/audit/audit.service";
import {
  approveStudentDeactivation, rejectStudentDeactivation, requestStudentDeactivation,
} from "@/services/student/deactivation.service";
import { useAuth } from "@/hooks/useAuth";
import { useCentreAccess } from "@/hooks/useCentreAccess";
import { useWing } from "@/hooks/useWing";
import { inWing, isSchoolOfMusic, wingOf } from "@/lib/wing";
import { getCached, invalidateStudentViews, setCached } from "@/lib/dataCache";
import Link from "next/link";
import { completedLabels, courseProgress, findCourse, formatCourse, levelOfCourse, missingPrevCourses, normalizeCourse, type CourseCompletion, type CourseOption } from "@/lib/course";
import { CourseSelect, PrevCourseDialog, StudentCourseSelect, UnconfirmedCourses } from "@/components/students/CourseSelect";
import { CertificateButton, CertificateMenuButton } from "@/components/students/CertificateButton";
import { levelChangePatch, prevCoursesPatch, type LevelChangeBy, type PrevCoursesAnswer } from "@/services/student/courseLevel.service";
import { CAPABILITIES } from "@/config/permissions";
import {
  clearStudentHistory,
  deleteUser as deleteUserRecord,
  type ClearHistoryOptions,
} from "@/services/admin/delete.service";
import { computeStudentBalances, editTransaction, deleteTransaction } from "@/services/finance/finance.service";
import { isWaivedDue } from "@/lib/feeWaiver";
import { isScholarship, isScholarshipCovered } from "@/lib/scholarship";
import { sortLedger } from "@/lib/ledgerOrder";
import type { Transaction, EditableTransactionInput, PaymentMethod, TransactionStatus } from "@/types/finance";
import type { CenterBatch } from "@/types";
import { batchIdToStore, batchSchedule, effectiveBatches, explicitBatches, isDefaultBatchId } from "@/lib/batches";
import { formatTime12, formatTimeRange12, formatTimesIn12h } from "@/lib/timeFormat";
import { getTeacherDisplayName } from "@/lib/teacherName";
import { safeCompare } from "@/lib/sortKey";
import { hasAdmissionNo, isActiveStudentStatus } from "@/lib/activeStudents";

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface StudentRow {
  id:          string;
  name:        string;
  email:       string;
  studentID:   string;
  admissionNo: string;
  phone:       string;
  centerId:    string;
  centerName:  string;
  batchId:     string | null;
  /** Batch label — only set when the student's centre runs 2+ batches ("" otherwise). */
  batchName?:  string;
  wing:        string;   // "rol_plus" | "school_of_music"
  instrument:  string;
  course:      string;
  /** Introduction / Intermediate / Advanced ("" when unknown). */
  courseLevel?: string;
  /** Wing 2 syllabus slot set — it follows a course change. */
  hasSyllabusSlot?: boolean;
  completedCourses?: CourseCompletion[];
  /** Previous courses answered "Not finished" when the course was picked. */
  unfinishedCourses?: string[];
  graduated?: boolean;
  /** Scholarship student — no fee, left out of income (lib/scholarship). */
  scholarship?: boolean;
  /** Optional scholarship details (scheme, sponsor…) — set on the student profile. */
  scholarshipNote?: string;
  classType:   string;   // "group" | "personal"
  billingMode: string;   // "postpay" | "prepay"
  assignedTeacherUid:  string | null;
  assignedTeacherName: string | null;
  classDays:   string[];   // e.g. ["Mon","Wed"] — personal only
  classTime:   string | null; // e.g. "17:00" — personal only
  feeCycle:    string;
  feePerClass: number;
  monthlyFee:  number;
  balance:     number;
  status:      string;
  deactivationRequestedBy: string | null;
  deactivationRequestedAt: string | null;
  breakRequestedBy: string | null;
  breakRequestedAt: string | null;
  breakStartDate: string | null;
  breakReason: string | null;
  createdAt: string;   // ISO date — joining date, "" if unknown
}

/** A student's class: centre id, or "centreId|batchId" in a 2+-batch centre (batchName set). */
function classKeyOf(st: { centerId: string; batchId: string | null; batchName?: string }): string {
  if (!st.batchName) return st.centerId;
  return `${st.centerId}|${st.batchName === "No batch" ? "none" : st.batchId ?? "none"}`;
}
const classNameOf = (st: { centerName: string; batchName?: string }) =>
  st.batchName ? `${st.centerName} — ${st.batchName}` : st.centerName;

export interface CenterOption {
  id: string;
  name: string;
  monthlyFee?: number;
  batches: CenterBatch[];
}

type StudentTab = "active" | "inactive";

/** Finer-grained status breakdown used by the Insights panel's chart — wider
 *  than the two list tabs, since "on break" / pending-request counts are
 *  still useful at a glance even though they no longer get their own tab. */
type StatusPickKey = "active" | "inactive" | "on_break" | "break_requests" | "requests";

interface EditForm {
  name:               string;
  email:              string;
  admissionNo:        string;
  phone:              string;
  centerId:           string;
  batchId:            string;
  instrument:         string;
  course:             string;
  classType:          string;   // "group" | "personal"
  billingMode:        string;   // "postpay" | "prepay"
  assignedTeacherUid: string;
  classDays:          string[];   // e.g. ["Mon","Wed"]
  classTime:          string;     // e.g. "17:00"
  feeCycle:           string;
  feePerClass:        string;
  monthlyFee:         string;
  status:             string;
  /** Scholarship — no fee, left out of income. Both wings. */
  scholarship:        boolean;
}

const DAYS_OF_WEEK = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

// ─── Helpers ───────────────────────────────────────────────────────────────────

export function fmtINR(n: number): string {
  return n === 0 ? "₹0" : `₹${n.toLocaleString("en-IN")}`;
}

export function todayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

/** "2026-08" → "August 2026" */
export function fmtMonth(ym: string): string {
  const [y, m] = ym.split("-");
  const names = ["January","February","March","April","May","June",
                  "July","August","September","October","November","December"];
  return `${names[parseInt(m, 10) - 1] ?? m} ${y ?? ""}`.trim();
}

/** "2026-08-12" → "12 Aug 2026" */
export function fmtDate(iso: string): string {
  if (!iso) return "—";
  const d = new Date(iso.length === 7 ? `${iso}-01` : iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}

/** Normalizes a Firestore Timestamp or ISO string field to an ISO string ("" if neither). */
export function toISODate(v: unknown): string {
  if (v && typeof v === "object" && "toDate" in v) {
    return (v as { toDate(): Date }).toDate().toISOString();
  }
  if (typeof v === "string") return v;
  return "";
}

// ─── Status styles ─────────────────────────────────────────────────────────────

export const STATUS_BADGE: Record<string, React.CSSProperties> = {
  active:                 { background: "#dcfce7", color: "#16a34a" },
  confirm:                { background: "#dcfce7", color: "#16a34a" },
  confirmed:              { background: "#dcfce7", color: "#16a34a" },
  inactive:               { background: "#f3f4f6", color: "#6b7280" },
  cancelled:              { background: "#f3f4f6", color: "#6b7280" },
  canceled:               { background: "#f3f4f6", color: "#6b7280" },
  deactivation_requested: { background: "#fef3c7", color: "#d97706" },
  break_requested:        { background: "#e0f2fe", color: "#0369a1" },
  on_break:               { background: "#f0f9ff", color: "#0284c7" },
};

/** A student counts as "active" whether their `status` field carries the
 *  Students page's own vocabulary ("active") or the Registry's ("confirm" /
 *  "confirmed") — historical Registry imports/edits can leave either spelling
 *  on the shared field, and both mean the same thing: an enrolled student. */
export function isActiveStatus(status: string): boolean {
  return /^(active|confirm|confirmed)$/i.test((status || "").trim());
}

/** The Registry-vocabulary counterpart — "cancelled"/"canceled" is the same
 *  thing as "inactive" on the shared `status` field. */
export function isInactiveStatus(status: string): boolean {
  return /^(inactive|cancelled|canceled)$/i.test((status || "").trim());
}

/** List rows show "-" for a missing value — an edit form should open that field blank. */
function blankIfDash(v: string | null | undefined): string {
  const t = (v ?? "").trim();
  return t === "-" || t === "—" ? "" : t;
}

/** Firestore auto-IDs are long base62 strings ("41IW9G1vBvPxQKJG55Hz") — never
 *  a human centre name. Used so a failed name lookup never leaks a raw id into
 *  a group header or table cell; it falls back to a plain placeholder instead. */
function looksLikeCenterId(v: string): boolean {
  return /^[A-Za-z0-9]{15,}$/.test(v.trim());
}

// ─── Spinner ───────────────────────────────────────────────────────────────────

function Spinner() {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", padding: "40px 0", gap: 10 }}>
      <div style={{
        width: 20, height: 20, border: "2px solid #e5e7eb",
        borderTopColor: "#4f46e5", borderRadius: "50%",
        animation: "spin 0.7s linear infinite",
      }} />
      <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      <span style={{ fontSize: 13, color: "#6b7280" }}>Loading…</span>
    </div>
  );
}

// ─── Empty state ───────────────────────────────────────────────────────────────

function EmptyState({ icon, title, hint }: { icon: string; title: string; hint?: string }) {
  return (
    <div style={{ textAlign: "center", padding: "48px 24px" }}>
      <div style={{ fontSize: 40, marginBottom: 12 }}>{icon}</div>
      <div style={{ fontSize: 15, fontWeight: 600, color: "#111827", marginBottom: 6 }}>{title}</div>
      {hint && <div style={{ fontSize: 13, color: "#6b7280" }}>{hint}</div>}
    </div>
  );
}

// ─── Page ──────────────────────────────────────────────────────────────────────

export default function StudentsPage() {
  return (
    <ProtectedRoute allowedRoles={[ROLES.SUPER_ADMIN, ROLES.ADMIN, ROLES.TEACHER, ROLES.DIRECTOR, ROLES.CHIEF_TEACHER]}>
      <Suspense fallback={null}>
        <StudentsContent />
      </Suspense>
    </ProtectedRoute>
  );
}

function StudentsContent() {
  const { user, role, can }             = useAuth();
  const { wing }                        = useWing();
  const isSom                           = isSchoolOfMusic(wing);
  const searchParams                    = useSearchParams();
  const { isAllowed, filterCentres, teacherCentreIds, isTeacherRole } = useCentreAccess();
  // Seed from the last visit's cache so switching back to Students renders
  // instantly instead of a blank loading state — fetchData() below still
  // always re-fetches to stay fresh.
  const [students, setStudents]         = useState<StudentRow[]>(() => getCached(`students:${wing}:students`) ?? []);
  // Active centres of this wing — a student is Active only when on one of them.
  const [activeCenterIds, setActiveCenterIds] = useState<Set<string>>(() => getCached(`students:${wing}:activeCenterIds`) ?? new Set());
  const [transactions, setTransactions] = useState<Transaction[]>(() => getCached(`students:${wing}:transactions`) ?? []);
  const [centerMap, setCenterMap]       = useState<Map<string, string>>(() => getCached(`students:${wing}:centerMap`) ?? new Map());
  const [centerOptions, setCenterOpts]  = useState<CenterOption[]>(() => getCached(`students:${wing}:centerOptions`) ?? []);
  const [teacherOptions, setTeacherOpts] = useState<{ id: string; name: string }[]>(() => getCached(`students:${wing}:teacherOptions`) ?? []);
  const [teacherMap, setTeacherMap]     = useState<Map<string, string>>(() => getCached(`students:${wing}:teacherMap`) ?? new Map());
  const [loading, setLoading]           = useState(() => !getCached<StudentRow[]>(`students:${wing}:students`));
  const [tab, setTab]                   = useState<StudentTab>("active");
  // Student card popup — by id so it re-reads the row after an edit.
  const [cardId, setCardId]             = useState<string | null>(null);
  // Student → ⋮ → Link Syllabus (moved here from the Syllabus cards). Same
  // people who manage syllabi: everyone but teachers. Both wings.
  const [linkSylFor, setLinkSylFor]     = useState<StudentRow | null>(null);
  const [requestsOpen, setRequestsOpen] = useState(false);
  const [breakRequestsOpen, setBreakRequestsOpen] = useState(false);
  const [editTarget, setEditTarget]         = useState<StudentRow | null>(null);
  const [clearHistoryTarget, setClearHistoryTarget] = useState<StudentRow | null>(null);
  const [deleteTarget, setDeleteTarget]     = useState<StudentRow | null>(null);
  const [breakTarget, setBreakTarget]       = useState<StudentRow | null>(null);
  const debounceRef                         = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { toasts, toast, remove }           = useToast();

  // ── UI prefs (persisted) ───────────────────────────────────────────────────
  const [insightsOpen, setInsightsOpen] = useState(false);
  const [listView, setListView]         = useState<"cards" | "table">("table");
  const [sortKey, setSortKey]           = useState<"name" | "centerName" | "balance" | "status">("name");
  const [sortDir, setSortDir]           = useState<1 | -1>(1);
  useEffect(() => {
    try {
      if (localStorage.getItem("students_insights_open") === "1") setInsightsOpen(true);
      const v = localStorage.getItem("students_list_view");
      if (v === "table" || v === "cards") setListView(v);
    } catch { /* storage blocked */ }
  }, []);
  function toggleInsights() {
    setInsightsOpen(o => {
      try { localStorage.setItem("students_insights_open", o ? "0" : "1"); } catch { /* ignore */ }
      return !o;
    });
  }
  function pickListView(v: "cards" | "table") {
    setListView(v);
    try { localStorage.setItem("students_list_view", v); } catch { /* ignore */ }
  }
  function toggleSort(k: typeof sortKey) {
    if (sortKey === k) setSortDir(d => (d === 1 ? -1 : 1));
    else { setSortKey(k); setSortDir(1); }
  }

  // Filters
  const [searchInput, setSearchInput]   = useState("");
  const [search, setSearch]             = useState("");
  const [filterCenter, setFilterCenter] = useState("all");
  const [filterCourse, setFilterCourse] = useState("");
  const [filterInstrument, setFilterInstrument] = useState("");
  const [filterFeeStatus, setFilterFeeStatus]   = useState("all");
  const [filterClassType, setFilterClassType]   = useState("all");

  // Deep-link support: a "View active students" link from a Centre card lands
  // here as ?center=<id>&status=active — pick those up once on arrival so the
  // Centre filter and tab reflect what was clicked, without further clicks.
  useEffect(() => {
    const centerParam = searchParams.get("center");
    const statusParam = searchParams.get("status");
    if (centerParam) setFilterCenter(centerParam);
    if (statusParam === "active" || statusParam === "inactive") setTab(statusParam);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  // Leadership roles that manage students. NOTE: chief_teacher is included here
  // for full student management on this screen; the finer split (no hard-delete
  // / no deactivation approval for chief_teacher) is a later capability pass.
  const isAdmin = role === ROLES.ADMIN || role === ROLES.FOUNDER
    || role === ROLES.DIRECTOR || role === ROLES.CHIEF_TEACHER;
  const isTeacher = role === ROLES.TEACHER;

  async function fetchData() {
    const cachedStudents = getCached<StudentRow[]>(`students:${wing}:students`);
    if (cachedStudents) {
      setStudents(cachedStudents);
      setTransactions(getCached(`students:${wing}:transactions`) ?? []);
      setCenterMap(getCached(`students:${wing}:centerMap`) ?? new Map());
      setCenterOpts(getCached(`students:${wing}:centerOptions`) ?? []);
      setTeacherOpts(getCached(`students:${wing}:teacherOptions`) ?? []);
      setTeacherMap(getCached(`students:${wing}:teacherMap`) ?? new Map());
      setActiveCenterIds(getCached(`students:${wing}:activeCenterIds`) ?? new Set());
    }
    try {
      const [studentSnap, centerSnap, teacherSnap, txSnap] = await Promise.all([
        getDocs(query(collection(db, "users"), where("role", "==", "student"))),
        getDocs(collection(db, "centers")),
        getDocs(query(collection(db, "users"), where("role", "==", "teacher"))),
        getDocs(collection(db, "transactions")),
      ]);

      // Single source of truth for balance: derive from the transaction
      // ledger (Total Dues Generated − Total Payments Received) rather than
      // the denormalized `currentBalance` field, which can drift out of sync.
      const txs = txSnap.docs.map(d => ({ id: d.id, ...d.data() }) as Transaction);
      const balanceMap = computeStudentBalances(txs);
      setTransactions(txs);
      setCached(`students:${wing}:transactions`, txs);

      // `cMap` (this wing only) drives the filter/edit dropdowns. `cMapAll`
      // additionally resolves display names for legacy/mistagged centre docs
      // (created before wing-tagging existed) so a student record pointing at
      // one doesn't fall back to a raw Firestore id in the group headers.
      const cMap = new Map<string, string>();
      const cMapAll = new Map<string, string>();
      const cOptsAll: CenterOption[] = [];
      const cBatches = new Map<string, { id: string; name: string }[]>();   // centres with 2+ batches
      centerSnap.docs.forEach(d => {
        const nm = (d.data().name as string) ?? d.id;
        cMapAll.set(d.id, nm);
        const ex = explicitBatches(d.data());
        if (ex.length >= 2) cBatches.set(d.id, ex);
        if (!inWing(d.data(), wing)) return;
        cMap.set(d.id, nm);
        cOptsAll.push({
          id: d.id,
          name: nm,
          monthlyFee: typeof d.data().monthlyFee === "number" ? (d.data().monthlyFee as number) : undefined,
          batches: effectiveBatches(d.id, d.data()),
        });
      });
      setCenterMap(cMap);
      setCached(`students:${wing}:centerMap`, cMap);
      const activeIds = new Set(centerSnap.docs
        .filter(d => inWing(d.data(), wing) && d.data().status === "active")
        .map(d => d.id));
      setActiveCenterIds(activeIds);
      setCached(`students:${wing}:activeCenterIds`, activeIds);
      // Teachers: show only their assigned centres in the filter dropdown
      const filteredCenterOpts = filterCentres(cOptsAll);
      setCenterOpts(filteredCenterOpts);
      setCached(`students:${wing}:centerOptions`, filteredCenterOpts);

      const tMap = new Map<string, string>();
      const tOptsAll: { id: string; name: string }[] = [];
      teacherSnap.docs
        .filter(d => inWing(d.data(), wing))
        .forEach(d => {
          const tName = ((d.data().displayName ?? d.data().name ?? "-") as string);
          tMap.set(d.id, tName);
          tOptsAll.push({ id: d.id, name: tName });
        });
      setTeacherMap(tMap);
      setCached(`students:${wing}:teacherMap`, tMap);
      setTeacherOpts(tOptsAll);
      setCached(`students:${wing}:teacherOptions`, tOptsAll);

      const allStudentsRaw = studentSnap.docs
        .filter(d => inWing(d.data(), wing))
        .map(d => {
        const s = d.data();
        const assignedTUid = (s.assignedTeacherUid ?? null) as string | null;
        const centerIdRaw = String(s.centerId ?? "").trim();
        return {
          id:          d.id,
          name:        (s.displayName ?? s.name ?? "-") as string,
          email:       (s.email       ?? "-") as string,
          studentID:   (s.studentID   ?? "-") as string,
          admissionNo: (s.admissionNo ?? s.admissionNumber ?? "-") as string,
          phone:       (s.phone       ?? "") as string,
          centerId:    centerIdRaw || "-",
          centerName:  cMap.get(centerIdRaw) || cMapAll.get(centerIdRaw)
            || (centerIdRaw && !looksLikeCenterId(centerIdRaw) ? centerIdRaw : "Unassigned Center"),
          batchId:     (s.batchId ?? null) as string | null,
          batchName:   cBatches.has(centerIdRaw)
            ? (cBatches.get(centerIdRaw)!.find(b => b.id === s.batchId)?.name || "No batch")
            : "",
          wing:        wingOf(s),
          instrument:  (s.instrument  ?? "-") as string,
          course:      (typeof s.course === "string" && s.course.trim() ? normalizeCourse(s.course) : "-"),
          courseLevel: levelOfCourse(s.courseLevel, s.course),
          hasSyllabusSlot: !!s.syllabusLevel,
          completedCourses: Array.isArray(s.completedCourses) ? (s.completedCourses as CourseCompletion[]) : [],
          unfinishedCourses: Array.isArray(s.unfinishedCourses) ? (s.unfinishedCourses as string[]) : [],
          graduated:   s.graduated === true,
          scholarship: isScholarship(s),
          classType:   ((s.classType  as string) === "personal" ? "personal" : "group"),
          billingMode: ((s.billingMode as string) === "prepay" ? "prepay" : "postpay"),
          assignedTeacherUid:  assignedTUid,
          assignedTeacherName: assignedTUid ? (tMap.get(assignedTUid) ?? null) : null,
          classDays:   Array.isArray(s.classDays) ? (s.classDays as string[]) : [],
          classTime:   (s.classTime ?? null) as string | null,
          feeCycle:    (s.feeCycle    ?? "-") as string,
          feePerClass: Number(s.feePerClass ?? 0),
          monthlyFee:  Number(s.monthlyFee ?? 0),
          balance:     balanceMap.get(d.id) ?? 0,
          status:      (s.status ?? s.studentStatus ?? "") as string,
          createdAt:   toISODate(s.createdAt),
          deactivationRequestedBy: (s.deactivationRequestedBy ?? null) as string | null,
          deactivationRequestedAt: (s.deactivationRequestedAt ?? null) as string | null,
          breakRequestedBy: (s.breakRequestedBy ?? null) as string | null,
          breakRequestedAt: (s.breakRequestedAt ?? null) as string | null,
          breakStartDate:   (s.breakStartDate   ?? null) as string | null,
          breakReason:      (s.breakReason ?? null) as string | null,
        };
      });
      // Teachers: restrict to their assigned centres only
      const allStudents = isTeacherRole
        ? allStudentsRaw.filter(s => teacherCentreIds.includes(s.centerId))
        : allStudentsRaw;
      setStudents(allStudents);
      setCached(`students:${wing}:students`, allStudents);
    } catch (err) {
      console.error("Failed to fetch students:", err);
    } finally {
      setLoading(false);
    }
  }

  // Teachers: auto-lock centre filter to their first assigned centre
  useEffect(() => {
    if (isTeacherRole && teacherCentreIds.length > 0) {
      setFilterCenter(teacherCentreIds[0]);
    }
  }, [isTeacherRole, teacherCentreIds]);

  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { fetchData(); }, [wing]);

  function handleSearch(e: React.ChangeEvent<HTMLInputElement>) {
    const val = e.target.value;
    setSearchInput(val);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => setSearch(val), 250);
  }

  function resetFilters() {
    setSearchInput(""); setSearch(""); setFilterCenter("all");
    setFilterCourse(""); setFilterInstrument(""); setFilterFeeStatus("all"); setFilterClassType("all");
  }

  // ── Tab-split lists ─────────────────────────────────────────────────────────
  // Two top-level tabs only. A pending deactivation/break request hasn't
  // actually changed the student's standing yet, so it stays in Active
  // (surfaced via the header badges instead of its own tab); an approved
  // break moves the student to Inactive, same as deactivated/cancelled.
  const requestStudents      = students.filter(s => s.status === "deactivation_requested");
  const breakRequestStudents = students.filter(s => s.status === "break_requested");
  const onBreakStudents      = students.filter(s => s.status === "on_break");
  // Active = the same rule as centre rosters and dashboards: active status (incl.
  // pending requests) + admission no. + an active centre in this wing. Everyone
  // else — inactive, on break, no status, no adm. no., unassigned — is under Inactive.
  const isRosterActive = (s: StudentRow) =>
    isActiveStudentStatus(s.status) && hasAdmissionNo(s.admissionNo) && activeCenterIds.has(s.centerId);
  const activeStudents       = students.filter(isRosterActive);
  const inactiveStudents     = students.filter(s => !isRosterActive(s) && s.status !== "deleted");

  const baseList = tab === "active" ? activeStudents : inactiveStudents;

  // Unique courses + instruments for filter dropdowns
  const courses     = useMemo(() => Array.from(new Set(students.map(s => s.course).filter(Boolean))).sort(), [students]);
  const instruments = useMemo(() => Array.from(new Set(students.map(s => s.instrument).filter(Boolean))).sort(), [students]);

  const filtered = useMemo(() => {
    const q = search.toLowerCase();
    const list = baseList.filter(s => {
      if (q && !s.name.toLowerCase().includes(q) && !s.email.toLowerCase().includes(q)
           && !s.studentID.toLowerCase().includes(q) && !s.admissionNo.toLowerCase().includes(q))
        return false;
      if (filterCenter !== "all" && (filterCenter.includes("|") ? classKeyOf(s) !== filterCenter : s.centerId !== filterCenter)) return false;
      if (filterCourse && s.course !== filterCourse) return false;
      if (filterInstrument && s.instrument !== filterInstrument) return false;
      if (filterFeeStatus === "pending" && s.balance <= 0) return false;
      if (filterFeeStatus === "paid"    && s.balance > 0)  return false;
      if (filterClassType !== "all" && s.classType !== filterClassType) return false;
      return true;
    });
    return list;
  }, [baseList, search, filterCenter, filterCourse, filterInstrument, filterFeeStatus, filterClassType]);

  // Inactive tab holds both truly-inactive students and on-break ones; the
  // latter keep their dedicated "End Break" panel instead of the standard
  // edit/deactivate row actions, so they're split out before the normal
  // table/card rendering below.
  const filteredOnBreak = tab === "inactive" ? filtered.filter(s => s.status === "on_break") : [];
  const filteredRest    = tab === "inactive" ? filtered.filter(s => s.status !== "on_break") : filtered;

  function buildCenterGroups(students: StudentRow[]) {
    // One group per class — each batch of a 2+-batch centre is its own group.
    const map = new Map<string, { key: string; centerId: string; centerName: string; students: StudentRow[] }>();
    students.forEach(s => {
      const k = classKeyOf(s);
      if (!map.has(k)) map.set(k, { key: k, centerId: s.centerId, centerName: classNameOf(s), students: [] });
      map.get(k)!.students.push(s);
    });
    return Array.from(map.values()).sort((a, b) => safeCompare(a.centerName, b.centerName));
  }

  const groupedByCenter = useMemo(() => {
    const groupStudents    = filteredRest.filter(s => s.classType !== "personal");
    const personalStudents = filteredRest.filter(s => s.classType === "personal");
    return {
      group:    buildCenterGroups(groupStudents),
      personal: buildCenterGroups(personalStudents),
    };
  }, [filteredRest]);

  // ── Deactivation actions ───────────────────────────────────────────────────
  // Shared with the centre student preview and the dashboard approvals panel.
  const actor = () => ({ uid: user!.uid, role, name: user?.displayName ?? undefined, wing });

  async function requestDeactivation(student: StudentRow) {
    if (!user) return;
    try {
      await requestStudentDeactivation(student.id, actor());
      setStudents(prev => prev.map(s => s.id !== student.id ? s : {
        ...s, status: "deactivation_requested",
        deactivationRequestedBy: user.uid,
        deactivationRequestedAt: new Date().toISOString(),
      }));
      toast("Your request has been sent for review.", "success");
    } catch { toast("Failed to submit request.", "error"); }
  }

  async function approveDeactivation(student: StudentRow) {
    if (!user) return;
    try {
      await approveStudentDeactivation(student.id, actor(), student.deactivationRequestedBy);
      setStudents(prev => prev.map(s => s.id !== student.id ? s : { ...s, status: "inactive" }));
      toast(student.balance > 0
        ? `Student deactivated. ${"₹" + Math.round(student.balance).toLocaleString("en-IN")} outstanding stays on Finance until paid.`
        : "Student deactivated.", "success");
    } catch (e) { toast(e instanceof Error ? e.message : "Failed to deactivate.", "error"); }
  }

  async function rejectDeactivation(student: StudentRow) {
    if (!user) return;
    try {
      await rejectStudentDeactivation(student.id, actor(), student.deactivationRequestedBy);
      setStudents(prev => prev.map(s => s.id !== student.id ? s : {
        ...s, status: "active", deactivationRequestedBy: null, deactivationRequestedAt: null,
      }));
      toast("Deactivation request rejected. Student is active.", "success");
    } catch (e) { toast(e instanceof Error ? e.message : "Failed to reject.", "error"); }
  }

  // ── Break actions ──────────────────────────────────────────────────────────
  async function approveBreak(student: StudentRow, breakStartDate?: string) {
    if (!user) return;
    // Default break start = today (IST-safe)
    const d = new Date();
    const startDate = breakStartDate || `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
    try {
      await updateDoc(doc(db, "users", student.id), {
        status:              "on_break",
        studentStatus:       "on_break",
        breakApprovalStatus: "approved",
        breakStartDate:      startDate,
        updatedAt:           serverTimestamp(),
      });
      logAction({ action: "BREAK_APPROVED", initiatorId: user.uid, initiatorRole: role ?? "admin",
        approverId: null, approverRole: null, reason: null, metadata: { studentId: student.id, breakStartDate: startDate } });
      setStudents(prev => prev.map(s => s.id !== student.id ? s : { ...s, status: "on_break", breakStartDate: startDate }));
      toast(`Student is now on break from ${startDate}.`, "success");
    } catch { toast("Failed to approve break.", "error"); }
  }

  async function rejectBreak(student: StudentRow) {
    if (!user) return;
    try {
      await updateDoc(doc(db, "users", student.id), {
        status:              "active",
        studentStatus:       "active",
        breakApprovalStatus: "rejected",
        breakRequestedBy:    null,
        breakRequestedAt:    null,
        breakStartDate:      null,
        breakReason:         null,
        updatedAt:           serverTimestamp(),
      });
      logAction({ action: "BREAK_REJECTED", initiatorId: user.uid, initiatorRole: role ?? "admin",
        approverId: null, approverRole: null, reason: null, metadata: { studentId: student.id } });
      setStudents(prev => prev.map(s => s.id !== student.id ? s : {
        ...s, status: "active", breakRequestedBy: null, breakRequestedAt: null, breakStartDate: null, breakReason: null,
      }));
      toast("Break request rejected. Student is active.", "success");
    } catch { toast("Failed to reject break.", "error"); }
  }

  async function endBreak(student: StudentRow) {
    if (!user) return;
    try {
      await updateDoc(doc(db, "users", student.id), {
        status:              "active",
        studentStatus:       "active",
        breakApprovalStatus: null,
        breakRequestedBy:    null,
        breakRequestedAt:    null,
        breakStartDate:      null,
        breakReason:         null,
        updatedAt:           serverTimestamp(),
      });
      logAction({ action: "BREAK_ENDED", initiatorId: user.uid, initiatorRole: role ?? "admin",
        approverId: null, approverRole: null, reason: null, metadata: { studentId: student.id } });
      setStudents(prev => prev.map(s => s.id !== student.id ? s : {
        ...s, status: "active", breakRequestedBy: null, breakRequestedAt: null, breakStartDate: null, breakReason: null,
      }));
      toast("Break ended. Student is active.", "success");
    } catch { toast("Failed to end break.", "error"); }
  }

  // Course changed (pick, previous courses, completion) → re-read that student
  // and patch the cached list so cards, the popup, filters and insights update.
  const onCourseSaved = useCallback(async (id: string, msg?: string) => {
    if (msg) toast(msg, "success");
    const snap = await getDoc(doc(db, "users", id)).catch(() => null);
    const s = snap?.data();
    if (!s) return;
    setStudents(prev => {
      const next = prev.map(x => x.id !== id ? x : {
        ...x,
        course:      typeof s.course === "string" && s.course.trim() ? normalizeCourse(s.course) : "-",
        courseLevel: levelOfCourse(s.courseLevel, s.course),
        instrument:  (s.instrument ?? x.instrument) as string,
        hasSyllabusSlot: !!s.syllabusLevel,
        completedCourses: Array.isArray(s.completedCourses) ? (s.completedCourses as CourseCompletion[]) : [],
        unfinishedCourses: Array.isArray(s.unfinishedCourses) ? (s.unfinishedCourses as string[]) : [],
        graduated:   s.graduated === true,
      });
      setCached(`students:${wing}:students`, next);
      return next;
    });
  }, [wing, toast]);

  return (
    <CourseSavedCtx.Provider value={onCourseSaved}>
    <div className="w-full" style={p.page}>
      <ToastContainer toasts={toasts} onRemove={remove} />

      {/* ── Header ── */}
      <div style={p.header}>
        <div>
          <h1 style={p.heading}>Students</h1>
          <div style={p.subheading}>
            {activeStudents.length} active
            {!isSom && <>
              {" "}· {activeStudents.filter(s => s.classType === "group").length} group ·{" "}
              {activeStudents.filter(s => s.classType === "personal").length} personal
            </>}
          </div>
        </div>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end" }}>
          {requestStudents.length > 0 && (
            <div style={p.deactivationBadge} onClick={() => setRequestsOpen(true)}>
              ⚠ Deactivation Requests ({requestStudents.length})
            </div>
          )}
          {breakRequestStudents.length > 0 && (
            <div style={{ ...p.deactivationBadge, background: "#e0f2fe", color: "#0369a1", borderColor: "#7dd3fc" }}
              onClick={() => setBreakRequestsOpen(true)}>
              ☕ Break Requests ({breakRequestStudents.length})
            </div>
          )}
          {(isAdmin || isTeacher) && (
            // Students are only created through the admissions pipeline
            // (application → screening → centre assignment → enrol).
            <Link href="/dashboard/admissions"
              title="New students are enrolled through Admissions & Screening"
              style={{ fontSize: 12.5, fontWeight: 600, color: "var(--color-accent-text)", whiteSpace: "nowrap", alignSelf: "center" }}>
              🎓 New admission →
            </Link>
          )}
        </div>
      </div>

      {/* ── Insights ── */}
      <InsightsPanel
        students={students}
        activeIds={new Set(activeStudents.map(s => s.id))}
        centerOptions={centerOptions}
        open={insightsOpen}
        onToggle={toggleInsights}
        onPickStatus={key => {
          if (key === "break_requests") setBreakRequestsOpen(true);
          else if (key === "requests") setRequestsOpen(true);
          else if (key === "on_break") setTab("inactive");
          else setTab(key);
        }}
      />

      {/* ── Filter Bar ── */}
      <div style={p.filterBar}>
        <input type="text" placeholder="Search name, email, ID…"
          value={searchInput} onChange={handleSearch} style={p.searchInput} />
        {isTeacherRole ? (
          /* Teachers: locked to their centre — no dropdown needed */
          <span style={{ ...p.filterSelect, background: "#f9fafb", cursor: "default", fontWeight: 600, color: "#374151", display: "inline-flex", alignItems: "center" }}>
            {centerOptions.find(c => c.id === filterCenter)?.name ?? "Centre"}
          </span>
        ) : (
          <select value={filterCenter} onChange={e => setFilterCenter(e.target.value)} style={p.filterSelect}>
            <option value="all">All Centers</option>
            {centerOptions.flatMap(c => (c.batches?.length ?? 0) >= 2
              ? [
                  <option key={c.id} value={c.id}>{c.name} (all batches)</option>,
                  ...c.batches.map(b => <option key={`${c.id}|${b.id}`} value={`${c.id}|${b.id}`}>{c.name} — {b.name}</option>),
                ]
              : [<option key={c.id} value={c.id}>{c.name}</option>])}
          </select>
        )}
        <select value={filterCourse} onChange={e => setFilterCourse(e.target.value)} style={p.filterSelect}>
          <option value="">All Courses</option>
          {courses.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
        <select value={filterInstrument} onChange={e => setFilterInstrument(e.target.value)} style={p.filterSelect}>
          <option value="">All Instruments</option>
          {instruments.map(i => <option key={i} value={i}>{i}</option>)}
        </select>
        <select value={filterFeeStatus} onChange={e => setFilterFeeStatus(e.target.value)} style={p.filterSelect}>
          <option value="all">All Fee Status</option>
          <option value="paid">Paid (₹0 due)</option>
          <option value="pending">Pending balance</option>
        </select>
        {!isSom && (
          <select value={filterClassType} onChange={e => setFilterClassType(e.target.value)} style={p.filterSelect}>
            <option value="all">All Class Types</option>
            <option value="group">👥 Group</option>
            <option value="personal">👤 Personal</option>
          </select>
        )}
        {(search || filterCenter !== "all" || filterCourse || filterInstrument || filterFeeStatus !== "all" || filterClassType !== "all") && (
          <button onClick={resetFilters} style={p.resetBtn}>✕ Reset</button>
        )}
        <div style={{ marginLeft: "auto", display: "flex", gap: 2, background: "#f1f5f9", borderRadius: 8, padding: 2 }}>
          {(["cards", "table"] as const).map(v => (
            <button key={v} onClick={() => pickListView(v)}
              style={{
                border: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 12, fontWeight: 600,
                padding: "5px 12px", borderRadius: 6,
                background: listView === v ? "#fff" : "transparent",
                color: listView === v ? "#4338ca" : "#6b7280",
                boxShadow: listView === v ? "0 1px 2px rgba(0,0,0,0.1)" : "none",
              }}>
              {v === "cards" ? "▦ Cards" : "📖 Book"}
            </button>
          ))}
        </div>
      </div>

      {/* ── Tabs ── */}
      <div style={p.tabs}>
        {(["active", "inactive"] as StudentTab[]).map(t => (
          <button key={t} onClick={() => setTab(t)}
            style={{ ...p.tab, ...(tab === t ? p.tabActive : {}) }}>
            {t === "active" ? `Active (${activeStudents.length})` : `Inactive (${inactiveStudents.length})`}
          </button>
        ))}
      </div>

      {/* ── Student Table ── */}
      {loading ? (
        <div style={p.card}><Spinner /></div>
      ) : filtered.length === 0 ? (
        <div style={p.card}>
          <EmptyState icon="👥" title="No students found"
            hint={search ? `No results for "${search}"` : "Try adjusting your filters"} />
        </div>
      ) : (
        <div>
          {/* On-break students keep their dedicated End Break action, shown
              above the rest of the Inactive list. */}
          {tab === "inactive" && filteredOnBreak.length > 0 && (
            <div style={{ marginBottom: filteredRest.length > 0 ? 24 : 0 }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: "#0369a1", letterSpacing: 0.5, textTransform: "uppercase" as const, marginBottom: 14, paddingBottom: 6, borderBottom: "2px solid #e0f2fe" }}>
                ☕ On Break
              </div>
              <OnBreakPanel
                students={filteredOnBreak}
                onEndBreak={endBreak}
                isAdmin={isAdmin}
              />
            </div>
          )}
          {filteredRest.length === 0 ? null : listView === "table" ? (
        <StudentBookSpread
          students={filteredRest}
          sortKey={sortKey}
          sortDir={sortDir}
          onSort={toggleSort}
          showStatus={tab !== "active"}
          onOpen={s => setCardId(s.id)}
          resetKey={[tab, search, filterCenter, filterCourse, filterInstrument, filterFeeStatus, filterClassType].join("|")}
        />
      ) : (
        <div>
          {/* ── Group classes ── */}
          {groupedByCenter.group.length > 0 && (
            <>
              {!isSom && (
                <div style={{ fontSize: 13, fontWeight: 700, color: "#6d28d9", letterSpacing: 0.5, textTransform: "uppercase" as const, marginBottom: 14, paddingBottom: 6, borderBottom: "2px solid #ede9fe" }}>
                  👥 Group Classes
                </div>
              )}
              {groupedByCenter.group.map(group => (
                <div key={group.key} style={{ marginBottom: 28 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12, paddingBottom: 8, borderBottom: "1px solid #e5e7eb" }}>
                    <span style={{ fontSize: 16 }}>🏫</span>
                    <span style={{ fontSize: 14, fontWeight: 700, color: "#111827" }}>{group.centerName}</span>
                    <span style={{ background: "#ede9fe", color: "#6d28d9", fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 99 }}>
                      {group.students.length}
                    </span>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column" as const, gap: 8 }}>
                    {group.students.map(s => (
                      <StudentCard key={s.id} student={s} onClick={() => setCardId(s.id)} />
                    ))}
                  </div>
                </div>
              ))}
            </>
          )}

          {/* ── Individual classes ── */}
          {groupedByCenter.personal.length > 0 && (
            <>
              <div style={{ fontSize: 13, fontWeight: 700, color: "#92400e", letterSpacing: 0.5, textTransform: "uppercase" as const, marginBottom: 14, marginTop: groupedByCenter.group.length > 0 ? 24 : 0, paddingBottom: 6, borderBottom: "2px solid #fef3c7" }}>
                👤 Individual Classes
              </div>
              {groupedByCenter.personal.map(group => (
                <div key={group.key} style={{ marginBottom: 28 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12, paddingBottom: 8, borderBottom: "1px solid #e5e7eb" }}>
                    <span style={{ fontSize: 16 }}>🏫</span>
                    <span style={{ fontSize: 14, fontWeight: 700, color: "#111827" }}>{group.centerName}</span>
                    <span style={{ background: "#fef3c7", color: "#92400e", fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 99 }}>
                      {group.students.length}
                    </span>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column" as const, gap: 8 }}>
                    {group.students.map(s => (
                      <StudentCard key={s.id} student={s} onClick={() => setCardId(s.id)} />
                    ))}
                  </div>
                </div>
              ))}
            </>
          )}
        </div>
          )}
        </div>
      )}

      {/* ── Student card popup ── */}
      {(() => {
        const cs = cardId ? students.find(x => x.id === cardId) : undefined;
        if (!cs) return null;
        const then = (fn: () => void) => () => { setCardId(null); fn(); };
        return (
          <StudentCardModal
            student={cs}
            transactions={transactions.filter(t => t.studentUid === cs.id)}
            canSeeFinance={can(CAPABILITIES.FINANCE_VIEW)}
            isAdmin={isAdmin}
            isTeacher={isTeacher}
            onClose={() => setCardId(null)}
            onEdit={then(() => setEditTarget(cs))}
            onRequestDeactivation={then(() => requestDeactivation(cs))}
            onRequestBreak={then(() => setBreakTarget(cs))}
            onClearHistory={isAdmin ? then(() => setClearHistoryTarget(cs)) : undefined}
            onDelete={isAdmin ? then(() => setDeleteTarget(cs)) : undefined}
            onLinkSyllabus={role && role !== ROLES.TEACHER ? then(() => setLinkSylFor(cs)) : undefined}
            onToggleScholarship={can(CAPABILITIES.STUDENTS_MANAGE) ? async () => {
              const next = !cs.scholarship;
              try {
                await updateDoc(doc(db, "users", cs.id), { scholarship: next, updatedAt: serverTimestamp() });
                setStudents(prev => prev.map(x => x.id === cs.id ? { ...x, scholarship: next } : x));
                invalidateStudentViews();
                toast(next ? `${cs.name} marked Scholarship — no fee, left out of income` : `${cs.name} is no longer on scholarship`, "success");
              } catch (err) {
                toast(err instanceof Error ? err.message : "Couldn't update scholarship", "error");
              }
            } : undefined}
          />
        );
      })()}

      {linkSylFor && user && (
        <LinkStudentSyllabusModal
          student={{ id: linkSylFor.id, name: linkSylFor.name, wing: linkSylFor.wing || wing }}
          userId={user.uid}
          role={(role ?? ROLES.ADMIN) as import("@/types").Role}
          onClose={() => setLinkSylFor(null)}
          onLinked={(sylName, created) => toast(`"${sylName}" linked to ${linkSylFor.name} — ${created} lesson${created !== 1 ? "s" : ""} added`, "success")}
        />
      )}

      {/* ── Edit Modal ── */}
      {editTarget && (
        <EditModal
          student={editTarget}
          centerOptions={centerOptions}
          teacherOptions={teacherOptions}
          transactions={transactions.filter(t => t.studentUid === editTarget.id)}
          isAdmin={isAdmin}
          onTransactionsChanged={() => fetchData()}
          onClose={() => setEditTarget(null)}
          onSaved={(updated) => {
            const newCenterId = updated.centerId ?? "";
            setStudents(prev => prev.map(s => s.id !== updated.id ? s : {
              ...s, ...updated,
              centerName: centerMap.get(newCenterId) ?? newCenterId,
            } as StudentRow));
            setEditTarget(null);
            toast("Student updated.", "success");
            void onCourseSaved(updated.id);   // course status (previous courses) may have changed
          }}
          currentUserUid={user?.uid ?? ""}
          currentUserRole={role ?? "admin"}
        />
      )}

      {/* ── Clear History Modal ── */}
      {clearHistoryTarget && (
        <ClearHistoryModal
          student={clearHistoryTarget}
          onClose={() => setClearHistoryTarget(null)}
          onCleared={() => {
            setClearHistoryTarget(null);
            toast("History cleared successfully.", "success");
          }}
          currentUserUid={user?.uid ?? ""}
          currentUserRole={role ?? "admin"}
        />
      )}

      {/* ── Delete Student Modal ── */}
      {deleteTarget && (
        <DeleteStudentModal
          student={deleteTarget}
          onClose={() => setDeleteTarget(null)}
          onDeleted={() => {
            setStudents(prev => prev.filter(s => s.id !== deleteTarget.id));
            setDeleteTarget(null);
            toast(`Student "${deleteTarget.name}" deleted.`, "success");
          }}
          currentUserUid={user?.uid ?? ""}
          currentUserRole={role ?? "admin"}
        />
      )}

      {/* ── Break Request Modal ── */}
      {breakTarget && (
        <BreakRequestModal
          student={breakTarget}
          onClose={() => setBreakTarget(null)}
          onRequested={(reason) => {
            if (!user) return;
            setStudents(prev => prev.map(s => s.id !== breakTarget.id ? s : {
              ...s,
              status: "break_requested",
              breakRequestedBy: user.uid,
              breakRequestedAt: new Date().toISOString(),
              breakReason: reason,
            }));
            setBreakTarget(null);
            toast("Break request submitted for admin approval.", "success");
          }}
          onApprovedDirectly={(reason, startDate) => {
            if (!user) return;
            setStudents(prev => prev.map(s => s.id !== breakTarget.id ? s : {
              ...s,
              status: "on_break",
              breakRequestedBy: user.uid,
              breakRequestedAt: new Date().toISOString(),
              breakStartDate: startDate,
              breakReason: reason,
            }));
            setBreakTarget(null);
            toast(`${breakTarget.name} is on break from ${startDate}.`, "success");
          }}
          currentUserUid={user?.uid ?? ""}
          currentUserRole={role ?? "teacher"}
          isAdmin={isAdmin}
        />
      )}

      {/* ── Deactivation Requests overlay ── */}
      {requestsOpen && (
        <div style={modal.overlay} onClick={() => setRequestsOpen(false)}>
          <div style={modal.box} onClick={e => e.stopPropagation()}>
            <div style={modal.header}>
              <div>
                <div style={modal.title}>Deactivation Requests</div>
                <div style={modal.subtitle}>Pending admin approval — students stay Active until resolved.</div>
              </div>
              <button onClick={() => setRequestsOpen(false)} style={modal.closeBtn}>✕</button>
            </div>
            <div style={modal.body}>
              <RequestsPanel
                requests={requestStudents}
                onApprove={s => { approveDeactivation(s); }}
                onReject={s => { rejectDeactivation(s); }}
              />
            </div>
          </div>
        </div>
      )}

      {/* ── Break Requests overlay ── */}
      {breakRequestsOpen && (
        <div style={modal.overlay} onClick={() => setBreakRequestsOpen(false)}>
          <div style={modal.box} onClick={e => e.stopPropagation()}>
            <div style={modal.header}>
              <div>
                <div style={modal.title}>Break Requests</div>
                <div style={modal.subtitle}>Pending admin approval — students stay Active until resolved.</div>
              </div>
              <button onClick={() => setBreakRequestsOpen(false)} style={modal.closeBtn}>✕</button>
            </div>
            <div style={modal.body}>
              <BreakRequestsPanel
                requests={breakRequestStudents}
                onApprove={(s, startDate) => approveBreak(s, startDate)}
                onReject={s => rejectBreak(s)}
              />
            </div>
          </div>
        </div>
      )}
    </div>
    </CourseSavedCtx.Provider>
  );
}

// ─── Student Row ───────────────────────────────────────────────────────────────

type RowTab = "overview" | "academics" | "fees";
const LEVEL_STEPS = ["Introduction", "Intermediate", "Advanced"] as const;
/** [solid, gradient-end] pairs — picked per student so each card has its own colour. */
const CARD_TONES: [string, string][] = [
  ["#4f46e5", "#7c3aed"], ["#0891b2", "#2563eb"], ["#059669", "#0d9488"], ["#d97706", "#dc2626"],
  ["#db2777", "#9333ea"], ["#7c3aed", "#c026d3"], ["#0f766e", "#0891b2"], ["#ea580c", "#db2777"],
];
const TAB_TONE: Record<RowTab, string> = { overview: "#4f46e5", academics: "#0891b2", fees: "#059669" };

/** Students page hook-up for a saved course (see onCourseSaved); no-op elsewhere. */
const CourseSavedCtx = createContext<(id: string, msg: string) => void>(() => {});

/** The 9-course dropdown for one student; plain text for staff who can't manage students. */
function StudentCourseField({ s, roomy = false }: { s: StudentRow; roomy?: boolean }) {
  const { user, can } = useAuth();
  const onSaved = useContext(CourseSavedCtx);
  const by = useMemo<LevelChangeBy>(() => {
    const u = user as { uid?: string; role?: string; displayName?: string; name?: string } | null;
    return { uid: u?.uid ?? "unknown", name: String(u?.displayName ?? u?.name ?? ""), role: u?.role ?? ROLES.ADMIN };
  }, [user]);
  return (
    <StudentCourseSelect uid={s.id} studentName={s.name} course={s.course === "-" ? "" : s.course} courseLevel={s.courseLevel}
      hasSyllabusSlot={!!s.hasSyllabusSlot} by={by} canEdit={can(CAPABILITIES.STUDENTS_MANAGE)}
      completedCourses={s.completedCourses} unfinishedCourses={s.unfinishedCourses} graduated={!!s.graduated}
      certificate={{ admissionNo: s.admissionNo, wing: s.wing, centre: s.centerName }} roomy={roomy}
      onChanged={msg => onSaved(s.id, msg)} />
  );
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase() || "?";
}
function tonesOf(name: string): [string, string] {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return CARD_TONES[h % CARD_TONES.length];
}

// ─── Student card popup (Book + Cards view) ──────────────────────────────────

export function StudentCardModal({ student: s, transactions, canSeeFinance, isAdmin, isTeacher, onClose, onEdit, onRequestDeactivation, onRequestBreak, onClearHistory, onDelete, onLinkSyllabus, onToggleScholarship }: {
  student: StudentRow; transactions: Transaction[]; canSeeFinance: boolean;
  isAdmin: boolean; isTeacher: boolean; onClose: () => void;
  onEdit: () => void; onRequestDeactivation: () => void; onRequestBreak: () => void;
  onClearHistory?: () => void; onDelete?: () => void; onLinkSyllabus?: () => void;
  /** Flip the scholarship flag (saved by the caller). Absent = no permission → read-only chip. */
  onToggleScholarship?: () => Promise<void>;
}) {
  const [tab, setTab] = useState<RowTab>("overview");
  const [scholarshipBusy, setScholarshipBusy] = useState(false);
  const [tone, tone2] = tonesOf(s.name);
  const owes = s.balance > 0;
  const active = isActiveStatus(s.status);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <div style={{ ...modal.overlay, zIndex: 900, background: "rgba(15,23,42,0.55)", backdropFilter: "blur(3px)" }} onClick={onClose}>
      <div role="dialog" aria-label={s.name} onClick={e => e.stopPropagation()}
        style={{ background: "#fff", borderRadius: 20, width: "100%", maxWidth: 620, maxHeight: "90vh", display: "flex", flexDirection: "column" as const, overflow: "hidden", boxShadow: "0 24px 64px rgba(15,23,42,0.35)" }}>

        {/* Colour header */}
        <div style={{ position: "relative" as const, background: `linear-gradient(135deg, ${tone} 0%, ${tone2} 100%)`, color: "#fff", padding: "22px 22px 18px", flexShrink: 0, overflow: "hidden" }}>
          <span style={{ position: "absolute" as const, width: 180, height: 180, borderRadius: "50%", background: "rgba(255,255,255,0.10)", top: -70, right: -40 }} />
          <span style={{ position: "absolute" as const, width: 110, height: 110, borderRadius: "50%", background: "rgba(255,255,255,0.08)", bottom: -50, right: 110 }} />
          <div style={{ position: "relative" as const, display: "flex", alignItems: "flex-start", gap: 14 }}>
            <span style={{
              width: 58, height: 58, borderRadius: 18, flexShrink: 0, display: "inline-flex", alignItems: "center", justifyContent: "center",
              background: "rgba(255,255,255,0.22)", border: "2px solid rgba(255,255,255,0.45)", fontSize: 21, fontWeight: 800,
            }}>{initialsOf(s.name)}</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 19, fontWeight: 800, lineHeight: 1.2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{s.name}</div>
              <div style={{ fontSize: 12.5, opacity: 0.9, marginTop: 3 }}>
                {s.course && s.course !== "-" ? s.course : s.instrument}{" · "}{s.centerName}
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" as const, marginTop: 10 }}>
                <span style={hc.chip}>#{s.admissionNo && s.admissionNo !== "-" ? s.admissionNo : "No adm. no."}</span>
                <span style={{ ...hc.chip, background: active ? "rgba(34,197,94,0.95)" : "rgba(255,255,255,0.25)" }}>
                  {active ? "● Active" : (s.status || "no status").replace(/_/g, " ")}
                </span>
                <span style={{ ...hc.chip, background: owes ? "rgba(251,146,60,0.95)" : "rgba(255,255,255,0.25)" }}>
                  {owes ? `${fmtINR(s.balance)} due` : "No dues"}
                </span>
                {onToggleScholarship ? (
                  <button type="button" disabled={scholarshipBusy} aria-pressed={!!s.scholarship}
                    title={s.scholarship ? "Scholarship — click to remove" : "Mark as scholarship student (dues marked Covered, left out of income)"}
                    onClick={async () => { setScholarshipBusy(true); try { await onToggleScholarship(); } finally { setScholarshipBusy(false); } }}
                    style={{ ...hc.chip, fontFamily: "inherit", cursor: scholarshipBusy ? "default" : "pointer", opacity: scholarshipBusy ? 0.6 : 1,
                      border: s.scholarship ? "1px solid transparent" : "1px dashed rgba(255,255,255,0.8)",
                      background: s.scholarship ? "rgba(124,58,237,0.95)" : "rgba(255,255,255,0.12)" }}>
                    {scholarshipBusy ? "Saving…" : s.scholarship ? "🎓 Scholarship ✓" : "🎓 Mark Scholarship"}
                  </button>
                ) : s.scholarship && (
                  <span style={{ ...hc.chip, background: "rgba(124,58,237,0.95)" }}>🎓 Scholarship</span>
                )}
              </div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <StudentActionsMenu
                student={s} isAdmin={isAdmin} isTeacher={isTeacher}
                onEdit={onEdit} onRequestDeactivation={onRequestDeactivation} onRequestBreak={onRequestBreak}
                onClearHistory={onClearHistory} onDelete={onDelete} onLinkSyllabus={onLinkSyllabus}
              />
              <button onClick={onClose} aria-label="Close" style={hc.close}>✕</button>
            </div>
          </div>
        </div>

        {/* Tabs */}
        <div style={{ display: "flex", gap: 6, padding: "12px 18px 0", flexShrink: 0, borderBottom: "1px solid #f1f5f9" }}>
          {([
            ["overview", "👤 Overview"],
            ["academics", "📘 Academics"],
            ["fees", "💰 Fees"],
          ] as [RowTab, string][]).map(([k, label]) => {
            const on = tab === k, c = TAB_TONE[k];
            return (
              <button key={k} role="tab" aria-selected={on} onClick={() => setTab(k)} style={{
                border: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 13, fontWeight: 700,
                padding: "9px 14px 10px", borderRadius: "10px 10px 0 0",
                background: on ? `${c}14` : "transparent", color: on ? c : "#64748b",
                boxShadow: on ? `inset 0 -3px 0 ${c}` : "none",
              }}>{label}</button>
            );
          })}
        </div>

        <div style={{ padding: "18px 20px 22px", overflowY: "auto" as const, flex: 1 }}>
          {tab === "overview" && <RowOverview s={s} />}
          {tab === "academics" && <RowAcademics s={s} />}
          {tab === "fees" && <RowFees s={s} transactions={transactions} canSeeFinance={canSeeFinance} />}
        </div>
      </div>
    </div>,
    document.body,
  );
}

const hc: Record<string, React.CSSProperties> = {
  chip:  { fontSize: 11.5, fontWeight: 700, padding: "3px 10px", borderRadius: 99, background: "rgba(255,255,255,0.22)", color: "#fff", whiteSpace: "nowrap" as const },
  close: { width: 30, height: 30, borderRadius: 8, border: "1px solid rgba(255,255,255,0.4)", background: "rgba(255,255,255,0.15)", color: "#fff", cursor: "pointer", fontSize: 13, fontWeight: 700 },
};

function InfoItem({ label, icon, tint, children, style }: { label: string; icon: string; tint: string; children: React.ReactNode; style?: React.CSSProperties }) {
  return (
    <div style={{ background: `${tint}0f`, border: `1px solid ${tint}2e`, borderRadius: 12, padding: "10px 12px", minWidth: 0, display: "flex", gap: 10, alignItems: "flex-start", ...style }}>
      <span style={{ width: 30, height: 30, borderRadius: 9, flexShrink: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", background: `${tint}1f`, fontSize: 14 }}>{icon}</span>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ ...p.detailLabel, color: tint }}>{label}</div>
        <div style={p.detailValue}>{children}</div>
      </div>
    </div>
  );
}

function RowOverview({ s }: { s: StudentRow }) {
  return (
    <div style={rp.grid}>
      <InfoItem label="Admission No." icon="🎫" tint="#d97706"><span style={p.admChip}>{s.admissionNo}</span></InfoItem>
      <InfoItem label="Phone" icon="📞" tint="#059669">{s.phone ? <a href={`tel:${s.phone}`} style={rp.link}>{s.phone}</a> : "—"}</InfoItem>
      <InfoItem label="Email" icon="✉️" tint="#7c3aed"><span style={{ wordBreak: "break-all" as const }}>{s.email && s.email !== "-" ? s.email : "—"}</span></InfoItem>
      <InfoItem label="Admitted On" icon="📅" tint="#db2777">{s.createdAt ? fmtDate(s.createdAt.slice(0, 10)) : "—"}</InfoItem>
      <InfoItem label="Centre" icon="🏫" tint="#0891b2">{s.centerName}{s.batchName ? ` · ${s.batchName}` : ""}</InfoItem>
    </div>
  );
}

function RowAcademics({ s }: { s: StudentRow }) {
  const [att, setAtt] = useState<{ present: number; total: number } | "error" | null>(null);

  useEffect(() => {
    let alive = true;
    getDocs(query(collection(db, "attendance"), where("studentUid", "==", s.id)))
      .then(snap => {
        let present = 0, total = 0;
        snap.docs.forEach(d => {
          const r = d.data() as { status?: string; present?: boolean };
          const counted = r.status ? r.status === "present" || r.status === "absent" : typeof r.present === "boolean";
          if (!counted) return;
          total += 1;
          if (r.status ? r.status === "present" : r.present === true) present += 1;
        });
        if (alive) setAtt({ present, total });
      })
      .catch(() => { if (alive) setAtt("error"); });
    return () => { alive = false; };
  }, [s.id]);

  const level = s.courseLevel ?? "";
  const levelIdx = (LEVEL_STEPS as readonly string[]).indexOf(level);
  const completed = s.completedCourses ?? [];
  // A level is ✓ only when that course is recorded as completed — being on a
  // higher course alone doesn't count (staff confirm it below).
  const doneLabels = completedLabels(completed);
  const instrument = findCourse(s.course)?.instrument ?? "";
  const pathCourse = (l: string) => findCourse(formatCourse(l, instrument))?.label ?? "";
  const { user, can } = useAuth();
  const onCourseChanged = useContext(CourseSavedCtx);
  const by = useMemo<LevelChangeBy>(() => {
    const u = user as { uid?: string; role?: string; displayName?: string; name?: string } | null;
    return { uid: u?.uid ?? "unknown", name: String(u?.displayName ?? u?.name ?? ""), role: u?.role ?? ROLES.ADMIN };
  }, [user]);
  const hasUnconfirmed = courseProgress(s.course, completed, s.unfinishedCourses, false)
    .some(st => st.state === "unconfirmed" || st.state === "not_finished");
  const pct = att && att !== "error" && att.total > 0 ? Math.round((att.present / att.total) * 100) : null;
  const pctTone = pct === null ? "#94a3b8" : pct >= 75 ? "#16a34a" : pct >= 50 ? "#d97706" : "#dc2626";

  return (
    <div style={{ display: "flex", flexDirection: "column" as const, gap: 18 }}>
      {/* Course gets the full width; Instrument + Class sit side by side below. */}
      <InfoItem label="Course" icon="🎼" tint="#4f46e5" style={{ padding: "16px 18px", gap: 14, borderRadius: 14 }}>
        <div style={{ marginTop: 6 }}><StudentCourseField s={s} roomy /></div>
      </InfoItem>
      <div style={rp.grid}>
        <InfoItem label="Instrument" icon="🎹" tint="#db2777">{s.instrument && s.instrument !== "-" ? s.instrument : "—"}</InfoItem>
        {s.scholarship && (
          <InfoItem label="Fee" icon="🎓" tint="#7c3aed">Scholarship · no fee</InfoItem>
        )}
        <InfoItem label="Class" icon={s.classType === "personal" ? "👤" : "👥"} tint="#0891b2">
          {s.classType === "personal" ? "Personal" : "Group"}
          {s.classType === "personal" && (
            <div style={{ fontSize: 11.5, color: "#64748b", marginTop: 2 }}>
              {s.assignedTeacherName ? `🎓 ${s.assignedTeacherName}` : <span style={{ color: "#d97706" }}>⚠ Unassigned</span>}
              {s.classDays.length > 0 && ` · ${s.classDays.join(", ")}`}
              {s.classTime ? ` · ${formatTime12(s.classTime)}` : ""}
            </div>
          )}
        </InfoItem>
      </div>

      {/* Attendance */}
      <div style={{ ...rp.box, background: `linear-gradient(135deg, ${pctTone}12, #fff)`, borderColor: `${pctTone}33` }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <div>
            <div style={{ ...p.detailLabel, color: pctTone }}>✅ Attendance</div>
            <div style={{ fontSize: 12.5, color: "#64748b" }}>
              {att === null ? "Loading…" : att === "error" ? "Unavailable" : pct === null ? "No classes yet" : `${att.present} of ${att.total} classes present`}
            </div>
          </div>
          <div style={{ fontSize: 26, fontWeight: 800, color: pctTone }}>{pct === null ? "—" : `${pct}%`}</div>
        </div>
        {pct !== null && (
          <div style={{ height: 8, background: "#e2e8f0", borderRadius: 99, marginTop: 10, overflow: "hidden" }}>
            <div style={{ width: `${pct}%`, height: "100%", borderRadius: 99, background: `linear-gradient(90deg, ${pctTone}, ${pctTone}bb)` }} />
          </div>
        )}
      </div>

      {/* Level */}
      <div>
        <div style={{ ...p.detailLabel, color: "#4f46e5" }}>📈 Course Level</div>
        <div style={{ display: "flex", gap: 6, marginTop: 8, flexWrap: "wrap" as const }}>
          {LEVEL_STEPS.map((l, i) => {
            const current = levelIdx === i;
            const done = !current && (doneLabels.has(pathCourse(l)) || (!instrument && levelIdx > i));
            const pending = !current && !done && levelIdx > i;   // below the current course, not confirmed
            return (
              <span key={l} title={pending ? "Not confirmed as finished — confirm under Completed Courses" : undefined} style={{
                flex: "1 1 120px", textAlign: "center" as const, padding: "9px 10px", borderRadius: 12, fontSize: 12.5, fontWeight: 700,
                border: `1px ${pending ? "dashed" : "solid"} ${current ? "transparent" : done ? "#bbf7d0" : pending ? "#fcd34d" : "#e2e8f0"}`,
                background: current ? "linear-gradient(135deg, #4f46e5, #7c3aed)" : done ? "#f0fdf4" : pending ? "#fffbeb" : "#f8fafc",
                color: current ? "#fff" : done ? "#15803d" : pending ? "#b45309" : "#94a3b8",
                boxShadow: current ? "0 4px 12px rgba(79,70,229,0.3)" : "none",
              }}>{done ? "✓ " : current ? "★ " : pending ? "? " : ""}{l}</span>
            );
          })}
        </div>
        {levelIdx < 0 && <div style={{ fontSize: 11.5, color: "#94a3b8", marginTop: 6 }}>Level not set.</div>}
      </div>

      {/* Completed courses */}
      <div>
        <div style={{ ...p.detailLabel, color: "#d97706" }}>🏅 Completed Courses</div>
        {completed.length === 0 && !hasUnconfirmed ? (
          <div style={{ fontSize: 12.5, color: "#94a3b8", marginTop: 4 }}>None yet.</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column" as const, gap: 6, marginTop: 8 }}>
            <UnconfirmedCourses uid={s.id} studentName={s.name} course={s.course === "-" ? "" : s.course}
              completedCourses={completed} unfinishedCourses={s.unfinishedCourses} by={by}
              canEdit={can(CAPABILITIES.STUDENTS_MANAGE)} onChanged={msg => onCourseChanged(s.id, msg)} />
            {completed.map((c, i) => (
              <div key={`${c.course}-${i}`} style={{ ...rp.listRow, background: "#fffbeb", borderColor: "#fde68a" }}>
                <span style={{ fontWeight: 600, color: "#92400e" }}>🏅 {c.course}</span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <span style={{ fontSize: 12, color: "#b45309" }}>{c.completedOn ? fmtDate(c.completedOn) : "Date unavailable"}</span>
                  <CertificateButton uid={s.id} data={{ studentName: s.name, course: normalizeCourse(c.course), completedOn: c.completedOn, admissionNo: s.admissionNo, wing: s.wing, centre: s.centerName }} />
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" as const }}>
        <Link href={`/dashboard/student-syllabus/${s.id}`} style={{ ...rp.ghostBtn, background: "#eef2ff", borderColor: "#c7d2fe", color: "#4338ca" }}>📖 Syllabus</Link>
        <Link href={`/dashboard/students/${s.id}`} style={rp.ghostBtn}>Full profile →</Link>
      </div>
    </div>
  );
}

function RowFees({ s, transactions, canSeeFinance }: { s: StudentRow; transactions: Transaction[]; canSeeFinance: boolean }) {
  const owes = s.balance > 0;
  const recent = useMemo(() => {
    const ledger = sortLedger(transactions.filter(t => t.type !== "admission_fee"));
    return ledger.slice(-6);
  }, [transactions]);
  const plan = s.feeCycle === "per_class"
    ? `${fmtINR(s.feePerClass)} / class`
    : s.monthlyFee > 0 ? `${fmtINR(s.monthlyFee)} / month` : "Monthly";

  return (
    <div style={{ display: "flex", flexDirection: "column" as const, gap: 18 }}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 10 }}>
        <div style={{ ...rp.tile, border: "none", color: "#fff", background: owes ? "linear-gradient(135deg, #f97316, #dc2626)" : "linear-gradient(135deg, #22c55e, #0d9488)", boxShadow: owes ? "0 6px 16px rgba(234,88,12,0.28)" : "0 6px 16px rgba(22,163,74,0.25)" }}>
          <div style={{ ...p.detailLabel, color: "rgba(255,255,255,0.85)" }}>Balance</div>
          <div style={{ fontSize: 22, fontWeight: 800 }}>{fmtINR(s.balance)}</div>
          <div style={{ fontSize: 11.5, fontWeight: 600, opacity: 0.9 }}>{owes ? "Due" : "No dues"}</div>
        </div>
        <div style={{ ...rp.tile, background: "#eef2ff", borderColor: "#c7d2fe" }}>
          <div style={{ ...p.detailLabel, color: "#4f46e5" }}>💳 Fee</div>
          <div style={{ fontSize: 15, fontWeight: 700, color: "#312e81" }}>{plan}</div>
        </div>
        <div style={{ ...rp.tile, background: "#ecfeff", borderColor: "#a5f3fc" }}>
          <div style={{ ...p.detailLabel, color: "#0891b2" }}>🔁 Billing</div>
          <div style={{ fontSize: 15, fontWeight: 700, color: "#164e63" }}>{s.billingMode === "prepay" ? "Prepaid" : "Postpaid"}</div>
        </div>
      </div>

      {canSeeFinance ? (
        <div>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div style={{ ...p.detailLabel, color: "#059669" }}>🧾 Recent Activity</div>
            <Link href={`/dashboard/finance?center=${encodeURIComponent(s.centerId)}`} style={{ ...rp.link, fontSize: 12 }}>Open in Finance →</Link>
          </div>
          {recent.length === 0 ? (
            <div style={{ fontSize: 12.5, color: "#94a3b8", marginTop: 4 }}>No transactions yet.</div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column" as const, gap: 6, marginTop: 8 }}>
              {recent.map(t => {
                const waived = isWaivedDue(t);
                const isDue = t.type === "fee_due" || t.type === "charge";
                const label = waived ? (isScholarshipCovered(t) ? "Covered" : "Waived") : isDue ? "Due" : "Payment";
                const color = waived ? (isScholarshipCovered(t) ? "#16a34a" : "#64748b") : isDue ? "#ea580c" : "#16a34a";
                const when = t.billingMonth ? fmtMonth(t.billingMonth) : t.date ? fmtDate(t.date) : "";
                return (
                  <div key={t.id} style={{ ...rp.listRow, borderLeft: `4px solid ${color}` }}>
                    <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span style={{ fontSize: 11, fontWeight: 700, padding: "2px 9px", borderRadius: 99, background: `${color}1a`, color }}>{label}</span>
                      <span style={{ fontSize: 12.5, color: "#334155" }}>{when}</span>
                    </span>
                    <span style={{ fontWeight: 700, color, textDecoration: waived ? "line-through" : "none" }}>{fmtINR(t.amount)}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div style={{ fontSize: 12, color: "#94a3b8" }}>Payment history is visible to finance staff.</div>
      )}
    </div>
  );
}

const rp: Record<string, React.CSSProperties> = {
  grid:      { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10 },
  box:       { border: "1px solid #e2e8f0", borderRadius: 14, padding: "12px 14px" },
  tile:      { border: "1px solid #e2e8f0", borderRadius: 14, padding: "12px 14px", background: "#fff", display: "flex", flexDirection: "column" as const, gap: 4 },
  listRow:   { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, padding: "9px 12px", border: "1px solid #f1f5f9", borderRadius: 10, background: "#fcfcfd", fontSize: 13 },
  ghostBtn:  { display: "inline-flex", alignItems: "center", gap: 6, padding: "8px 14px", borderRadius: 10, border: "1px solid #e2e8f0", background: "#fff", color: "#334155", fontSize: 12.5, fontWeight: 600, textDecoration: "none" },
  link:      { color: "#4f46e5", fontWeight: 600, textDecoration: "none" },
};


// ─── Compact actions menu (Table view) ──────────────────────────────────────

function StudentActionsMenu({ student: s, isAdmin, isTeacher, onEdit, onRequestDeactivation, onRequestBreak, onClearHistory, onDelete, onLinkSyllabus }: {
  student: StudentRow; isAdmin: boolean; isTeacher: boolean;
  onEdit: () => void; onRequestDeactivation: () => void; onRequestBreak: () => void;
  onClearHistory?: () => void; onDelete?: () => void; onLinkSyllabus?: () => void;
}) {
  const [open, setOpen] = useState(false);
  // Viewport position of the panel. It is portalled to <body> with fixed
  // positioning so the table's overflow:auto wrapper can never clip it, and
  // right-aligned to the ⋮ button so it opens inward (to the left).
  const [pos, setPos] = useState<{ top: number; right: number; flipUp: boolean } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  function place() {
    const r = btnRef.current?.getBoundingClientRect();
    if (!r) return;
    const flipUp = window.innerHeight - r.bottom < 260 && r.top > 260;
    setPos({ top: flipUp ? r.top - 4 : r.bottom + 4, right: Math.max(8, window.innerWidth - r.right), flipUp });
  }

  useEffect(() => {
    if (!open) return;
    function handleClickOutside(e: MouseEvent) {
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || btnRef.current?.contains(t)) return;
      setOpen(false);
    }
    const close = () => setOpen(false);
    document.addEventListener("mousedown", handleClickOutside);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  return (
    <div style={{ position: "relative" as const, display: "inline-block" }}>
      <button ref={btnRef} onClick={e => { e.stopPropagation(); if (!open) place(); setOpen(v => !v); }} style={p.moreBtn} title="Actions" aria-label="Actions">⋮</button>
      {open && pos && createPortal(
        <div ref={panelRef}
          style={{
            ...p.menuPanel, position: "fixed" as const, left: "auto", right: pos.right, zIndex: 1000,
            ...(pos.flipUp ? { top: "auto", bottom: window.innerHeight - pos.top } : { top: pos.top, bottom: "auto" }),
          }}
          onClick={e => e.stopPropagation()}>
          {(isAdmin || isTeacher) && (
            <button onClick={() => { setOpen(false); onEdit(); }} style={p.menuItem}>✏ Edit</button>
          )}
          {(isAdmin || isTeacher) && isActiveStatus(s.status) && (
            <button onClick={() => { setOpen(false); onRequestDeactivation(); }} style={{ ...p.menuItem, ...p.menuItemDanger }}>Deactivate</button>
          )}
          {(isAdmin || isTeacher) && isActiveStatus(s.status) && (
            <button onClick={() => { setOpen(false); onRequestBreak(); }} style={p.menuItem}>☕ Break</button>
          )}
          {onLinkSyllabus && (
            <button onClick={() => { setOpen(false); onLinkSyllabus(); }} style={p.menuItem}>🔗 Link Syllabus</button>
          )}
          <Link href={`/dashboard/student-syllabus/${s.id}`} style={p.menuItem} onClick={() => setOpen(false)}>Syllabus</Link>
          {onClearHistory && (
            <button onClick={() => { setOpen(false); onClearHistory(); }} style={p.menuItem}>🗑 Clear History</button>
          )}
          {onDelete && (
            <button onClick={() => { setOpen(false); onDelete(); }} style={{ ...p.menuItem, ...p.menuItemDanger }}>✕ Delete</button>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}

// ─── Requests Panel ────────────────────────────────────────────────────────────

function RequestsPanel({ requests, onApprove, onReject }: {
  requests: StudentRow[];
  onApprove: (s: StudentRow) => void; onReject: (s: StudentRow) => void;
}) {
  if (requests.length === 0) {
    return (
      <div style={p.card}>
        <EmptyState icon="✅" title="No pending deactivation requests" hint="All students are active or already inactive." />
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column" as const, gap: 12 }}>
      {requests.map(s => (
        <div key={s.id} style={{ ...p.card, borderLeft: "4px solid #f59e0b" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap" as const, gap: 12 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15, color: "#111827" }}>{s.name}</div>
              <div style={{ fontSize: 12, color: "#6b7280", marginTop: 3 }}>
                {s.centerName}
                {s.batchName && <span style={{ color: "#4338ca", fontWeight: 600 }}>{" · 🗂 "}{s.batchName}</span>}
                {" · "}
                {s.course}
              </div>
              {s.deactivationRequestedAt && (
                <div style={{ fontSize: 11, color: "#9ca3af", marginTop: 4 }}>
                  Requested: {s.deactivationRequestedAt.slice(0, 10)}
                </div>
              )}
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button onClick={() => onApprove(s)}
                style={{ background: "#dc2626", color: "#fff", border: "none", padding: "7px 16px", borderRadius: 6, fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
                Approve (Deactivate)
              </button>
              <button onClick={() => onReject(s)}
                style={{ background: "#f3f4f6", color: "#374151", border: "1px solid #d1d5db", padding: "7px 16px", borderRadius: 6, fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
                Reject (Keep Active)
              </button>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

// ─── Break Requests Panel ─────────────────────────────────────────────────────

function BreakRequestsPanel({ requests, onApprove, onReject }: {
  requests: StudentRow[];
  onApprove: (s: StudentRow, startDate: string) => void; onReject: (s: StudentRow) => void;
}) {
  // Per-row break start date — defaults to today
  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
  }
  const [startDates, setStartDates] = useState<Record<string, string>>(() =>
    Object.fromEntries(requests.map(r => [r.id, todayStr()]))
  );

  if (requests.length === 0) {
    return (
      <div style={p.card}>
        <EmptyState icon="☕" title="No pending break requests" hint="All students are active or already on break." />
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column" as const, gap: 12 }}>
      {requests.map(s => {
        const startDate = startDates[s.id] ?? todayStr();
        return (
          <div key={s.id} style={{ ...p.card, borderLeft: "4px solid #0369a1" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap" as const, gap: 16 }}>
              <div style={{ flex: 1, minWidth: 220 }}>
                <div style={{ fontWeight: 700, fontSize: 15, color: "#111827" }}>{s.name}</div>
                <div style={{ fontSize: 12, color: "#6b7280", marginTop: 3 }}>
                  {s.centerName}
                  {s.batchName && <span style={{ color: "#4338ca", fontWeight: 600 }}>{" · 🗂 "}{s.batchName}</span>}
                  {" · "}
                  {s.course}
                </div>
                {s.breakReason && (
                  <div style={{ fontSize: 12, color: "#0369a1", marginTop: 6, background: "#f0f9ff", padding: "5px 10px", borderRadius: 6 }}>
                    <strong>Reason:</strong> {s.breakReason}
                  </div>
                )}
                {s.breakRequestedAt && (
                  <div style={{ fontSize: 11, color: "#9ca3af", marginTop: 4 }}>
                    Requested: {s.breakRequestedAt.slice(0, 10)}
                  </div>
                )}
                {/* Break start date picker */}
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10 }}>
                  <label style={{ fontSize: 12, fontWeight: 600, color: "#374151" }}>Break starts:</label>
                  <input
                    type="date"
                    value={startDate}
                    min={todayStr()}
                    onChange={e => setStartDates(prev => ({ ...prev, [s.id]: e.target.value }))}
                    style={{ fontSize: 12, border: "1px solid #d1d5db", borderRadius: 6, padding: "4px 8px", color: "#111827", outline: "none" }}
                  />
                  <span style={{ fontSize: 11, color: "#6b7280" }}>Attendance excluded from this date</span>
                </div>
              </div>
              <div style={{ display: "flex", gap: 8, alignSelf: "flex-end" as const }}>
                <button onClick={() => onApprove(s, startDate)}
                  style={{ background: "#0369a1", color: "#fff", border: "none", padding: "7px 16px", borderRadius: 6, fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
                  ✓ Approve Break
                </button>
                <button onClick={() => onReject(s)}
                  style={{ background: "#f3f4f6", color: "#374151", border: "1px solid #d1d5db", padding: "7px 16px", borderRadius: 6, fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
                  ✕ Reject
                </button>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

// ─── On Break Panel ────────────────────────────────────────────────────────────

function OnBreakPanel({ students, onEndBreak, isAdmin }: {
  students: StudentRow[];
  onEndBreak: (s: StudentRow) => void; isAdmin: boolean;
}) {
  if (students.length === 0) {
    return (
      <div style={p.card}>
        <EmptyState icon="☕" title="No students on break" hint="No students are currently on break." />
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column" as const, gap: 12 }}>
      {students.map(s => (
        <div key={s.id} style={{ ...p.card, borderLeft: "4px solid #7dd3fc" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap" as const, gap: 12 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15, color: "#111827" }}>{s.name}</div>
              <div style={{ fontSize: 12, color: "#6b7280", marginTop: 3 }}>
                {s.centerName}
                {s.batchName && <span style={{ color: "#4338ca", fontWeight: 600 }}>{" · 🗂 "}{s.batchName}</span>}
                {" · "}
                {s.course}
              </div>
              {s.breakReason && (
                <div style={{ fontSize: 12, color: "#0369a1", marginTop: 6, background: "#f0f9ff", padding: "5px 10px", borderRadius: 6 }}>
                  <strong>Break reason:</strong> {s.breakReason}
                </div>
              )}
              {s.breakStartDate && (
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6, marginTop: 6, background: "#fef3c7", padding: "4px 10px", borderRadius: 6 }}>
                  <span style={{ fontSize: 13 }}>📅</span>
                  <span style={{ fontSize: 12, fontWeight: 600, color: "#92400e" }}>
                    On break from: {s.breakStartDate}
                  </span>
                  <span style={{ fontSize: 11, color: "#b45309" }}>— attendance excluded from this date</span>
                </div>
              )}
            </div>
            {isAdmin && (
              <button onClick={() => onEndBreak(s)}
                style={{ background: "#16a34a", color: "#fff", border: "none", padding: "7px 16px", borderRadius: 6, fontSize: 13, fontWeight: 600, cursor: "pointer" }}>
                ▶ End Break (Reactivate)
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

// ─── Break Request Modal ───────────────────────────────────────────────────────

export function BreakRequestModal({ student, onClose, onRequested, onApprovedDirectly, currentUserUid, currentUserRole, isAdmin }: {
  student: StudentRow;
  onClose: () => void;
  onRequested: (reason: string) => void;
  onApprovedDirectly: (reason: string, startDate: string) => void;
  currentUserUid: string;
  currentUserRole: string;
  isAdmin: boolean;
}) {
  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
  }
  const [reason, setReason]       = useState("");
  const [startDate, setStartDate] = useState(todayStr);
  const [saving, setSaving]       = useState(false);
  const [error, setError]         = useState("");

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!reason.trim()) { setError("Please provide a reason for the break."); return; }
    if (isAdmin && !startDate) { setError("Please select a break start date."); return; }
    setError("");
    setSaving(true);
    try {
      const { updateDoc, doc, serverTimestamp: sts } = await import("firebase/firestore");
      const { db: fdb } = await import("@/config/firebase");
      const { logAction: la } = await import("@/services/audit/audit.service");

      if (isAdmin) {
        // Admin: approve directly, no request step
        await updateDoc(doc(fdb, "users", student.id), {
          status:              "on_break",
          studentStatus:       "on_break",
          breakApprovalStatus: "approved",
          breakRequestedBy:    currentUserUid,
          breakRequestedAt:    new Date().toISOString(),
          breakStartDate:      startDate,
          breakReason:         reason.trim(),
          updatedAt:           sts(),
        });
        la({
          action: "BREAK_APPROVED", initiatorId: currentUserUid, initiatorRole: currentUserRole as import("@/types").Role,
          approverId: null, approverRole: null, reason: reason.trim(),
          metadata: { studentId: student.id, studentName: student.name, breakStartDate: startDate },
        });
        onApprovedDirectly(reason.trim(), startDate);
      } else {
        // Teacher: submit for admin approval
        await updateDoc(doc(fdb, "users", student.id), {
          status:              "break_requested",
          studentStatus:       "break_requested",
          breakApprovalStatus: "pending",
          breakRequestedBy:    currentUserUid,
          breakRequestedAt:    new Date().toISOString(),
          breakReason:         reason.trim(),
          updatedAt:           sts(),
        });
        la({
          action: "BREAK_REQUESTED", initiatorId: currentUserUid, initiatorRole: currentUserRole as import("@/types").Role,
          approverId: null, approverRole: null, reason: reason.trim(),
          metadata: { studentId: student.id, studentName: student.name },
        });
        onRequested(reason.trim());
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit break.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style={{
      position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 1000,
      display: "flex", alignItems: "center", justifyContent: "center", padding: 16,
    }}>
      <div style={{ background: "#fff", borderRadius: 14, padding: 28, width: "100%", maxWidth: 460, boxShadow: "0 20px 60px rgba(0,0,0,0.18)" }}>
        <div style={{ fontWeight: 700, fontSize: 17, color: "#111827", marginBottom: 4 }}>☕ {isAdmin ? "Put on Break" : "Request Break"}</div>
        <div style={{ fontSize: 13, color: "#6b7280", marginBottom: 18 }}>
          {isAdmin
            ? <>Directly putting <strong>{student.name}</strong> on break. Choose start date — attendance will be excluded from that date.</>
            : <>Submitting break request for <strong>{student.name}</strong>. An admin will confirm.</>
          }
        </div>
        <form onSubmit={handleSubmit}>
          {isAdmin && (
            <div style={{ marginBottom: 14 }}>
              <label style={{ fontSize: 13, fontWeight: 600, color: "#374151", display: "block", marginBottom: 6 }}>
                📅 Break starts on *
              </label>
              <input
                type="date"
                value={startDate}
                min={todayStr()}
                onChange={e => setStartDate(e.target.value)}
                required
                style={{ border: "1px solid #d1d5db", borderRadius: 7, padding: "8px 12px", fontSize: 14, outline: "none", color: "#111827" }}
              />
              <div style={{ fontSize: 11, color: "#6b7280", marginTop: 4 }}>
                Attendance will not be counted for this student from this date onwards.
              </div>
            </div>
          )}
          <label style={{ fontSize: 13, fontWeight: 600, color: "#374151", display: "block", marginBottom: 6 }}>
            Reason *
          </label>
          <textarea
            value={reason}
            onChange={e => setReason(e.target.value)}
            rows={3}
            placeholder="e.g. Medical leave, out of town, personal reasons…"
            style={{ width: "100%", border: "1px solid #d1d5db", borderRadius: 7, padding: "9px 12px", fontSize: 14, resize: "vertical", outline: "none", boxSizing: "border-box" as const, fontFamily: "inherit" }}
          />
          {error && <div style={{ fontSize: 13, color: "#dc2626", marginTop: 8 }}>{error}</div>}
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 20 }}>
            <button type="button" onClick={onClose}
              style={{ padding: "8px 18px", borderRadius: 7, border: "1px solid #d1d5db", background: "#f9fafb", fontSize: 14, cursor: "pointer", color: "#374151" }}>
              Cancel
            </button>
            <button type="submit" disabled={saving}
              style={{ padding: "8px 18px", borderRadius: 7, border: "none", background: saving ? "#93c5fd" : "#0369a1", color: "#fff", fontSize: 14, fontWeight: 600, cursor: saving ? "not-allowed" : "pointer" }}>
              {saving ? "Saving…" : isAdmin ? "Put on Break" : "Submit Request"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ─── Edit Modal ────────────────────────────────────────────────────────────────

/** A StudentRow from a raw users doc — for opening EditModal outside the Students page. */
export function studentRowFromDoc(id: string, s: Record<string, unknown>, ctx: {
  centerName: string; batchName?: string; teacherName?: string | null; balance: number;
}): StudentRow {
  const str = (v: unknown, dflt = "-") => (typeof v === "string" && v.trim() ? v : dflt);
  const assignedTUid = (s.assignedTeacherUid ?? null) as string | null;
  return {
    id,
    name:        str(s.displayName ?? s.name),
    email:       str(s.email),
    studentID:   str(s.studentID),
    admissionNo: str(s.admissionNo ?? s.admissionNumber),
    phone:       str(s.phone, ""),
    centerId:    str(s.centerId),
    centerName:  ctx.centerName,
    batchId:     (s.batchId ?? null) as string | null,
    batchName:   ctx.batchName ?? "",
    wing:        wingOf(s),
    instrument:  str(s.instrument),
    course:      typeof s.course === "string" && s.course.trim() ? normalizeCourse(s.course) : "-",
    courseLevel: levelOfCourse(s.courseLevel, s.course),
    hasSyllabusSlot: !!s.syllabusLevel,
    completedCourses: Array.isArray(s.completedCourses) ? (s.completedCourses as CourseCompletion[]) : [],
    unfinishedCourses: Array.isArray(s.unfinishedCourses) ? (s.unfinishedCourses as string[]) : [],
    graduated:   s.graduated === true,
    scholarship: isScholarship(s),
    classType:   s.classType === "personal" ? "personal" : "group",
    billingMode: s.billingMode === "prepay" ? "prepay" : "postpay",
    assignedTeacherUid:  assignedTUid,
    assignedTeacherName: ctx.teacherName ?? null,
    classDays:   Array.isArray(s.classDays) ? (s.classDays as string[]) : [],
    classTime:   (s.classTime ?? null) as string | null,
    feeCycle:    str(s.feeCycle),
    feePerClass: Number(s.feePerClass ?? 0),
    monthlyFee:  Number(s.monthlyFee ?? 0),
    balance:     ctx.balance,
    status:      str(s.status ?? s.studentStatus, ""),
    createdAt:   toISODate(s.createdAt),
    deactivationRequestedBy: (s.deactivationRequestedBy ?? null) as string | null,
    deactivationRequestedAt: (s.deactivationRequestedAt ?? null) as string | null,
    breakRequestedBy: (s.breakRequestedBy ?? null) as string | null,
    breakRequestedAt: (s.breakRequestedAt ?? null) as string | null,
    breakStartDate:   (s.breakStartDate   ?? null) as string | null,
    breakReason:      (s.breakReason ?? null) as string | null,
  };
}

export function EditModal({ student, centerOptions, teacherOptions, transactions, isAdmin, onTransactionsChanged, onClose, onSaved, currentUserUid, currentUserRole, zIndex }: {
  /** Stacking order when opened on top of another modal (e.g. the centre preview). */
  zIndex?:         number;
  student:         StudentRow;
  centerOptions:   CenterOption[];
  teacherOptions:  { id: string; name: string }[];
  transactions:    Transaction[];
  isAdmin:         boolean;
  onTransactionsChanged: () => void;
  onClose:         () => void;
  onSaved:         (updated: Partial<StudentRow> & { id: string }) => void;
  currentUserUid:  string;
  currentUserRole: string;
}) {
  const isSom = isSchoolOfMusic(student.wing);
  // Picking a course above Introduction asks about the previous course(s).
  const [prevAsk, setPrevAsk] = useState<{ course: CourseOption; missing: string[] } | null>(null);
  const [prevAnswer, setPrevAnswer] = useState<PrevCoursesAnswer | null>(null);
  // "Yes, finished" → those courses count as completed right away in this modal
  // (certificate button), and are written to the student on Save Changes.
  const answeredCompleted = (course: string): CourseCompletion[] => {
    const c = findCourse(course);
    if (!c || !prevAnswer?.finished) return [];
    return missingPrevCourses(c, student.completedCourses).map(x => ({
      course: x.label, level: x.level, completedOn: prevAnswer.completedOn,
      next: null, at: "", by: currentUserUid, byName: "",
    }));
  };
  const [form, setForm]     = useState<EditForm>({
    name:               blankIfDash(student.name),
    email:              blankIfDash(student.email),
    admissionNo:        blankIfDash(student.admissionNo),
    phone:              blankIfDash(student.phone),
    centerId:           blankIfDash(student.centerId),
    batchId:            student.batchId ?? "",
    instrument:         blankIfDash(student.instrument),
    course:             blankIfDash(student.course),
    classType:          isSom ? "group"  : (student.classType || "group"),
    billingMode:        isSom ? "prepay" : (student.billingMode || "postpay"),
    assignedTeacherUid: student.assignedTeacherUid ?? "",
    classDays:          student.classDays ?? [],
    classTime:          student.classTime ?? "",
    feeCycle:           isSom ? "monthly" : student.feeCycle,
    feePerClass:        String(student.feePerClass),
    monthlyFee:         student.monthlyFee ? String(student.monthlyFee) : "",
    status:             student.status,
    scholarship:        !!student.scholarship,
  });
  const [saving, setSaving] = useState(false);
  const [error, setError]   = useState("");
  // One active centre per student — changing the centre moves them.
  const prevCentreId   = blankIfDash(student.centerId);
  const centreMoving   = form.centerId !== prevCentreId;
  const prevCentreName = prevCentreId ? (centerOptions.find(c => c.id === prevCentreId)?.name ?? student.centerName) : "";
  const newCentreName  = centerOptions.find(c => c.id === form.centerId)?.name ?? "";

  function f(e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) {
    setForm(prev => ({ ...prev, [e.target.name]: e.target.value }));
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setError("");

    // Only Full Name, Phone and Admission No. are required — everything else is optional.
    const missing = [
      !form.name.trim()        && "Full Name",
      !form.phone.trim()       && "Phone",
      !form.admissionNo.trim() && "Admission No.",
    ].filter(Boolean);
    if (missing.length) { setError(`${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} required.`); return; }
    // Optional fields are only checked when filled in.
    if (form.email.trim() && !/\S+@\S+\.\S+/.test(form.email.trim())) { setError("Invalid email format."); return; }
    if (isSom && form.monthlyFee.trim() !== "" && !(Number(form.monthlyFee) >= 0)) { setError("Monthly fee must be a number."); return; }
    // Blank optional fields are saved as "" (text) or null (fee / batch / time).
    const monthlyFeeValue = form.monthlyFee.trim() === "" ? null : Number(form.monthlyFee);

    // Course from the 9-course dropdown → level (+ history on a change) and the Wing 2 syllabus slot follow.
    const pickedCourse = findCourse(form.course);
    const prevLevel = student.courseLevel ?? "";
    const courseBy = { uid: currentUserUid, name: "", role: currentUserRole };
    const coursePatch: Record<string, unknown> = !pickedCourse ? {} : {
      ...(pickedCourse.label !== normalizeCourse(student.course) ? prevCoursesPatch(pickedCourse, student.completedCourses, prevAnswer, courseBy) : {}),
      ...(pickedCourse.level !== prevLevel
        ? levelChangePatch(prevLevel, pickedCourse.level, pickedCourse.instrument, { uid: currentUserUid, name: "", role: currentUserRole })
        : {}),
      courseLevel: pickedCourse.level,
      ...(student.hasSyllabusSlot
        ? { syllabusLevel: pickedCourse.level.toLowerCase(), syllabusInstrument: pickedCourse.instrument.toLowerCase() }
        : {}),
    };

    setSaving(true);
    try {
      // Update Firestore
      const payload: Record<string, unknown> = {
        ...coursePatch,
        name:               form.name.trim(),
        displayName:        form.name.trim(),
        email:              form.email.trim().toLowerCase(),
        admissionNo:        form.admissionNo.trim(),
        phone:              form.phone.trim(),
        centerId:           form.centerId,
        batchId:            batchIdToStore(centerOptions.find(c => c.id === form.centerId)?.batches, form.batchId),
        instrument:         form.instrument.trim(),
        course:             form.course.trim(),
        classType:          isSom ? "group"  : (form.classType || "group"),
        billingMode:        isSom ? "prepay" : (form.billingMode || "postpay"),
        assignedTeacherUid: !isSom && form.classType === "personal" ? (form.assignedTeacherUid || null) : null,
        classDays:          !isSom && form.classType === "personal" ? form.classDays : [],
        classTime:          !isSom && form.classType === "personal" ? (form.classTime || null) : null,
        feeCycle:           isSom ? "monthly" : form.feeCycle,
        feePerClass:        !isSom && form.feeCycle === "per_class" ? Number(form.feePerClass) : 0,
        ...(isSom ? { monthlyFee: monthlyFeeValue } : {}),
        status:             form.status,
        studentStatus:      form.status,   // mirror for type-system compatibility
        scholarship:        form.scholarship,
        updatedAt:          serverTimestamp(),
      };

      await updateDoc(doc(db, "users", student.id), payload);

      // Centre changed → the student moves: off the old centre's roster, onto the
      // new one, and any other active record of them elsewhere goes Inactive.
      if (centreMoving) {
        if (form.centerId) {
          await updateDoc(doc(db, "centers", form.centerId), { studentUids: arrayUnion(student.id) })
            .catch(err => console.warn("[students] roster mirror not updated:", err));
        }
        await enforceSingleActiveCentre({
          uid: student.id, admissionNo: form.admissionNo.trim(), wing: student.wing,
          targetCenterId: form.centerId, prevCenterId: prevCentreId || null,
          active: isActiveStudentStatus(form.status),
        }).catch(err => console.error("[students] single-centre check:", err));
      }

      // If email changed, update Firebase Auth via admin SDK pattern
      // (We can only do this if we have a secondary app or the Admin SDK)
      // For now, update Firestore only and note the email change
      // Firebase Auth email update requires re-authentication or Admin SDK
      if (form.email.trim().toLowerCase() !== student.email.toLowerCase()) {
        // Update the admissionNo as well to keep login consistent
        // Admin SDK email update would go here in a server action
        console.info("Email changed in Firestore. Firebase Auth email update requires server-side Admin SDK.");
      }

      logAction({
        action: "STUDENT_UPDATED", initiatorId: currentUserUid,
        initiatorRole: currentUserRole as never, approverId: null, approverRole: null, reason: null,
        metadata: { studentId: student.id, fields: Object.keys(payload) },
      });

      onSaved({
        id:                  student.id,
        name:                form.name.trim(),
        email:               form.email.trim().toLowerCase(),
        admissionNo:         form.admissionNo.trim(),
        phone:               form.phone.trim(),
        centerId:            form.centerId,
        batchId:             batchIdToStore(centerOptions.find(c => c.id === form.centerId)?.batches, form.batchId),
        instrument:          form.instrument.trim(),
        course:              form.course.trim(),
        ...(pickedCourse ? { courseLevel: pickedCourse.level } : {}),
        classType:           isSom ? "group"  : (form.classType || "group"),
        billingMode:         isSom ? "prepay" : (form.billingMode || "postpay"),
        assignedTeacherUid:  !isSom && form.classType === "personal" ? (form.assignedTeacherUid || null) : null,
        classDays:           !isSom && form.classType === "personal" ? form.classDays : [],
        classTime:           !isSom && form.classType === "personal" ? (form.classTime || null) : null,
        feeCycle:            isSom ? "monthly" : form.feeCycle,
        feePerClass:         !isSom && form.feeCycle === "per_class" ? Number(form.feePerClass) : 0,
        monthlyFee:          isSom ? (monthlyFeeValue ?? 0) : student.monthlyFee,
        status:              form.status,
        scholarship:         form.scholarship,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  const headName   = form.name.trim() || student.name;
  const headCourse = findCourse(form.course)?.label || form.course || form.instrument;
  const headActive = isActiveStatus(form.status);

  return (
    <div style={{ ...modal.overlay, background: "rgba(15,23,42,0.55)", backdropFilter: "blur(3px)", ...(zIndex ? { zIndex } : {}) }} onClick={onClose}>
      <style>{ES_CSS}</style>
      <div role="dialog" aria-modal="true" aria-label={`Edit ${headName}`} className="es-modal" style={es.box} onClick={e => e.stopPropagation()}>
        {/* Colour header */}
        <div style={es.header}>
          <span style={{ ...es.bubble, width: 190, height: 190, top: -80, right: -40 }} />
          <span style={{ ...es.bubble, width: 110, height: 110, bottom: -55, right: 140, background: "rgba(255,255,255,0.08)" }} />
          <div style={{ position: "relative" as const, display: "flex", alignItems: "center", gap: 16 }}>
            <span style={es.avatar}>{initialsOf(headName)}</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={es.eyebrow}>✏️ Edit Student</div>
              <div style={es.name}>{headName}</div>
              <div style={es.sub}>
                {[newCentreName || "No centre", headCourse].filter(Boolean).join(" · ")}
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" as const, marginTop: 10 }}>
                {form.admissionNo.trim() && <span style={hc.chip}>#{form.admissionNo.trim()}</span>}
                <span style={{ ...hc.chip, background: headActive ? "rgba(34,197,94,0.95)" : "rgba(255,255,255,0.25)" }}>
                  {headActive ? "● Active" : (form.status || "no status").replace(/_/g, " ")}
                </span>
              </div>
            </div>
            <button type="button" onClick={onClose} aria-label="Close" style={{ ...hc.close, width: 34, height: 34, borderRadius: 10, alignSelf: "flex-start" }}>✕</button>
          </div>
        </div>

        {/* Body */}
        <form onSubmit={handleSave} style={{ display: "flex", flexDirection: "column" as const, minHeight: 0, flex: 1 }}>
          <div style={es.body}>
            {error && <div style={{ ...modal.errorBanner, borderRadius: 12, marginBottom: 0 }}>⚠ {error}</div>}

            <section style={es.card(ES_PERSONAL)}>
              <SectionHead icon="👤" title="Personal Information" hint="Name, admission number and contact" tone={ES_PERSONAL} />
              <div style={es.grid}>
                <Field label="Full Name *">
                  <input name="name" value={form.name} onChange={f} required style={es.input} />
                </Field>
                <Field label="Admission No. *">
                  <input name="admissionNo" value={form.admissionNo} onChange={f} required style={es.input} />
                </Field>
                <Field label="Phone *">
                  <input name="phone" value={form.phone} onChange={f} required placeholder="+91 98765 43210" style={es.input} />
                </Field>
                <Field label="Email">
                  <input name="email" type="email" value={form.email} onChange={f} placeholder="name@example.com" style={es.input} />
                </Field>
              </div>
            </section>

            <section style={es.card(ES_ACADEMIC)}>
              <SectionHead icon="🎓" title="Academic & Billing Details" hint="Centre, course, fee and status" tone={ES_ACADEMIC} />
              <div style={es.grid}>
              <Field label="Center">
                <select
                  name="centerId"
                  value={form.centerId}
                  onChange={e => {
                    const cid = e.target.value;
                    const centerFee = centerOptions.find(c => c.id === cid)?.monthlyFee;
                    setForm(prev => ({
                      ...prev,
                      centerId: cid,
                      batchId: cid === prev.centerId ? prev.batchId : "",
                      monthlyFee: isSom && !prev.monthlyFee && centerFee ? String(centerFee) : prev.monthlyFee,
                    }));
                  }}
                  style={es.select}>
                  <option value="">— No center —</option>
                  {centerOptions.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
                {centreMoving && prevCentreId && form.centerId && (
                  <div role="status" style={{ marginTop: 6, fontSize: 12, lineHeight: 1.45, color: "#92400e", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: 10, padding: "8px 11px" }}>
                    This student is currently in <b>{prevCentreName}</b>. Assigning to <b>{newCentreName}</b> will move them to the new centre — a student can be active in only one centre.
                  </div>
                )}
              </Field>
              {form.centerId && (
                <Field label="Batch">
                  <BatchSelect
                    batches={centerOptions.find(c => c.id === form.centerId)?.batches ?? []}
                    value={form.batchId}
                    onChange={v => setForm(prev => ({ ...prev, batchId: v }))}
                    style={es.select}
                  />
                </Field>
              )}
              <Field label="Instrument">
                <input name="instrument" value={form.instrument} onChange={f} style={es.input} />
              </Field>
              <Field label="Course">
                <CourseSelect value={form.course} style={es.select}
                  onChange={c => {
                    const missing = missingPrevCourses(c, student.completedCourses).map(x => x.label);
                    if (missing.length) setPrevAsk({ course: c, missing });
                    else { setPrevAnswer(null); setForm(prev => ({ ...prev, course: c.label, instrument: c.instrument })); }
                  }} />
                {prevAsk && (
                  <PrevCourseDialog studentName={form.name} course={prevAsk.course.label} missing={prevAsk.missing}
                    onCancel={() => setPrevAsk(null)}
                    onAnswer={a => {
                      const c = prevAsk.course;
                      setPrevAnswer(a); setPrevAsk(null);
                      setForm(prev => ({ ...prev, course: c.label, instrument: c.instrument }));
                    }} />
                )}
              </Field>
              {isSom && (
                <Field label="Monthly Fee (₹)">
                  <div style={{ position: "relative" as const }}>
                    <span style={es.prefix}>₹</span>
                    <input name="monthlyFee" type="number" min="0" step="1" value={form.monthlyFee} onChange={f} placeholder="0" style={{ ...es.input, paddingLeft: 32 }} />
                  </div>
                </Field>
              )}
              {!isSom && (
              <Field label="Class Type *">
                <select name="classType" value={form.classType}
                  onChange={e => setForm(prev => ({ ...prev, classType: e.target.value, assignedTeacherUid: "", classDays: [], classTime: "" }))}
                  style={es.select}>
                  <option value="group">Group Class (batch at center)</option>
                  <option value="personal">Personal Class (one-on-one / private)</option>
                </select>
              </Field>
              )}
              {!isSom && (
              <Field label="Billing Mode *">
                <select name="billingMode" value={form.billingMode} onChange={f} style={es.select}>
                  <option value="postpay">Postpay — billed first, pays after</option>
                  <option value="prepay">Prepay — payments advance, fee deducted</option>
                </select>
              </Field>
              )}
              {!isSom && form.classType === "personal" && (
                <Field label="Assign Teacher">
                  <select name="assignedTeacherUid" value={form.assignedTeacherUid} onChange={f} style={es.select}>
                    <option value="">— Unassigned —</option>
                    {teacherOptions.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
                  </select>
                </Field>
              )}
              {!isSom && form.classType === "personal" && (
                <Field label="Class Time">
                  <input type="time" name="classTime" value={form.classTime} onChange={f} style={es.input} />
                </Field>
              )}
              {!isSom && form.classType === "personal" && (
                <div style={{ gridColumn: "1 / -1" }}>
                  <Field label="Class Days">
                    <div style={{ display: "flex", flexWrap: "wrap" as const, gap: 8 }}>
                      {DAYS_OF_WEEK.map(day => {
                        const on = form.classDays.includes(day);
                        return (
                          <label key={day} style={es.dayChip(on)}>
                            <input type="checkbox" checked={on} style={{ position: "absolute" as const, opacity: 0, pointerEvents: "none" as const }}
                              onChange={e => setForm(prev => ({
                                ...prev,
                                classDays: e.target.checked
                                  ? [...prev.classDays, day]
                                  : prev.classDays.filter(d => d !== day),
                              }))} />
                            {on ? "✓ " : ""}{day}
                          </label>
                        );
                      })}
                    </div>
                  </Field>
                </div>
              )}
              {!isSom && (
              <Field label="Fee Cycle">
                <select name="feeCycle" value={form.feeCycle} onChange={f} style={es.select}>
                  <option value="monthly">Monthly</option>
                  <option value="per_class">Per Class</option>
                </select>
              </Field>
              )}
              {!isSom && form.feeCycle === "per_class" && (
                <Field label="Fee Per Class (₹)">
                  <div style={{ position: "relative" as const }}>
                    <span style={es.prefix}>₹</span>
                    <input name="feePerClass" type="number" min="0" value={form.feePerClass} onChange={f} style={{ ...es.input, paddingLeft: 32 }} />
                  </div>
                </Field>
              )}
              <Field label="Status">
                <select name="status" value={form.status} onChange={f} style={es.select}>
                  <option value="active">Active</option>
                  <option value="inactive">Inactive</option>
                  <option value="deactivation_requested">Deactivation Requested</option>
                </select>
              </Field>
              <div style={{ gridColumn: "1 / -1", display: "flex", alignItems: "center", gap: 10, paddingTop: 10, borderTop: "1px solid #f1f5f9" }}>
                <span style={{ fontSize: 11, fontWeight: 700, color: "#9ca3af", textTransform: "uppercase" as const, letterSpacing: "0.04em" }}>Scholarship Scheme</span>
                <button type="button" role="switch" aria-checked={form.scholarship} aria-label="Scholarship Scheme"
                  onClick={() => setForm(prev => ({ ...prev, scholarship: !prev.scholarship }))}
                  style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: "inherit" }}>
                  <span aria-hidden style={{ position: "relative", width: 30, height: 17, borderRadius: 999, background: form.scholarship ? "#7c3aed" : "#d1d5db", transition: "background 0.15s" }}>
                    <span style={{ position: "absolute", top: 2, left: form.scholarship ? 15 : 2, width: 13, height: 13, borderRadius: "50%", background: "#fff", boxShadow: "0 1px 2px rgba(0,0,0,0.25)", transition: "left 0.15s" }} />
                  </span>
                  <span style={{ fontSize: 12, fontWeight: 600, color: form.scholarship ? "#6d28d9" : "#6b7280" }}>{form.scholarship ? "On" : "Off"}</span>
                </button>
              </div>
              </div>
            </section>

            {/* Ledger editing deliberately lives on the Finance page only, so
                corrections to money happen in exactly one place. */}
          </div>

          {/* Footer */}
          <div style={es.footer}>
            <CertificateMenuButton uid={student.id}
              student={{
                studentName: student.name, admissionNo: student.admissionNo, wing: student.wing,
                centre: centerOptions.find(c => c.id === student.centerId)?.name ?? student.centerName,
              }}
              completed={[...(student.completedCourses ?? []), ...answeredCompleted(form.course)]}
              style={es.certBtn} />
            <span style={{ fontSize: 12, color: "#94a3b8", marginRight: "auto" }}>* Required</span>
            <button type="button" onClick={onClose} style={es.cancelBtn}>Cancel</button>
            <button type="submit" disabled={saving}
              style={{ ...es.saveBtn, opacity: saving ? 0.65 : 1, cursor: saving ? "default" : "pointer" }}>
              {saving ? "Saving…" : "💾 Save Changes"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ─── Edit modal styles ─────────────────────────────────────────────────────────

const ES_PERSONAL = { tint: "#d97706", bg: "#fffaf3", border: "#fde8c8" };
const ES_ACADEMIC = { tint: "#4f46e5", bg: "#f7f8ff", border: "#e0e4fb" };
const ES_CHEVRON  = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%2364748b' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")`;
// Focus ring + hover can't be inline styles; scoped to the edit modal.
const ES_CSS = `
.es-modal input:focus, .es-modal select:focus {
  outline: none; border-color: #f97316 !important; background-color: #fff !important;
  box-shadow: 0 0 0 3px rgba(249,115,22,0.22);
}
.es-modal input:hover:not(:focus):not(:disabled), .es-modal select:hover:not(:focus):not(:disabled) { border-color: #cbd5e1 !important; }
.es-modal select:disabled { cursor: not-allowed; opacity: 0.75; }
@media (max-width: 560px) { .es-modal form > div:first-child { padding: 18px 16px !important; } }
`;

const esField: React.CSSProperties = {
  width: "100%", boxSizing: "border-box", height: 44, padding: "0 14px", borderRadius: 12,
  border: "1.5px solid #e2e8f0", background: "#fff", color: "#0f172a", fontSize: 14,
  fontFamily: "inherit", transition: "border-color 0.15s, box-shadow 0.15s",
};

const es = {
  box: { background: "#fff", borderRadius: 22, width: "100%", maxWidth: 760, maxHeight: "92vh", display: "flex", flexDirection: "column" as const, overflow: "hidden", boxShadow: "0 28px 70px rgba(15,23,42,0.35)" },
  header: { position: "relative" as const, overflow: "hidden", flexShrink: 0, padding: "24px 26px 20px", color: "#fff", background: "linear-gradient(135deg, #f97316 0%, #fb7185 100%)" },
  bubble: { position: "absolute" as const, borderRadius: "50%", background: "rgba(255,255,255,0.12)" },
  avatar: { width: 62, height: 62, borderRadius: 19, flexShrink: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", background: "rgba(255,255,255,0.22)", border: "2px solid rgba(255,255,255,0.5)", fontSize: 22, fontWeight: 800 },
  eyebrow: { fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase" as const, opacity: 0.85 },
  name: { fontSize: 20, fontWeight: 800, lineHeight: 1.2, marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const },
  sub: { fontSize: 13, opacity: 0.92, marginTop: 3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const },
  body: { padding: "24px 28px", overflowY: "auto" as const, flex: 1, display: "flex", flexDirection: "column" as const, gap: 20, background: "#fcfcfd" },
  card: (t: typeof ES_PERSONAL): React.CSSProperties => ({ background: t.bg, border: `1px solid ${t.border}`, borderRadius: 18, padding: "18px 20px 20px" }),
  grid: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(230px, 1fr))", gap: "16px 18px" },
  input: esField,
  select: {
    ...esField, appearance: "none" as const, WebkitAppearance: "none" as const, cursor: "pointer", paddingRight: 40,
    backgroundImage: ES_CHEVRON, backgroundRepeat: "no-repeat", backgroundPosition: "right 14px center",
    textOverflow: "ellipsis", whiteSpace: "nowrap" as const, overflow: "hidden",
  } as React.CSSProperties,
  prefix: { position: "absolute" as const, left: 14, top: "50%", transform: "translateY(-50%)", color: "#94a3b8", fontSize: 14, fontWeight: 700, pointerEvents: "none" as const },
  dayChip: (on: boolean): React.CSSProperties => ({
    position: "relative", display: "inline-flex", alignItems: "center", height: 36, padding: "0 14px", borderRadius: 99, cursor: "pointer",
    fontSize: 13, fontWeight: 600, userSelect: "none",
    border: `1.5px solid ${on ? "#6366f1" : "#e2e8f0"}`, background: on ? "#eef2ff" : "#fff", color: on ? "#4338ca" : "#475569",
  }),
  footer: { display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 12, flexWrap: "wrap" as const, padding: "16px 28px", borderTop: "1px solid #f1f5f9", background: "#fff", flexShrink: 0 },
  certBtn: { height: 44, padding: "0 18px", borderRadius: 12, border: "1.5px solid #fdba74", background: "#fff7ed", color: "#c2410c", fontSize: 14, fontWeight: 700, fontFamily: "inherit", whiteSpace: "nowrap" as const },
  cancelBtn: { height: 44, padding: "0 22px", borderRadius: 12, border: "1.5px solid #e2e8f0", background: "#fff", color: "#334155", fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" },
  saveBtn: { height: 44, padding: "0 26px", borderRadius: 12, border: "none", color: "#fff", fontSize: 14, fontWeight: 700, fontFamily: "inherit", background: "linear-gradient(135deg, #f97316 0%, #fb7185 100%)", boxShadow: "0 8px 20px rgba(249,115,22,0.32)" },
};

function SectionHead({ icon, title, hint, tone }: { icon: string; title: string; hint: string; tone: typeof ES_PERSONAL }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 16 }}>
      <span style={{ width: 36, height: 36, borderRadius: 11, flexShrink: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 17, background: `${tone.tint}1a`, border: `1px solid ${tone.tint}33` }}>{icon}</span>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 15, fontWeight: 800, color: tone.tint }}>{title}</div>
        <div style={{ fontSize: 12, color: "#64748b", marginTop: 1 }}>{hint}</div>
      </div>
    </div>
  );
}

// ─── Clear History Modal ───────────────────────────────────────────────────────

export function ClearHistoryModal({ student, onClose, onCleared, currentUserUid, currentUserRole }: {
  student:         StudentRow;
  onClose:         () => void;
  onCleared:       () => void;
  currentUserUid:  string;
  currentUserRole: string;
}) {
  const [opts, setOpts] = useState<ClearHistoryOptions>({ syllabus: false, payments: false, attendance: false });
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ cleared: string[]; errors: string[] } | null>(null);
  const [confirmed, setConfirmed] = useState("");

  const noneSelected = !opts.syllabus && !opts.payments && !opts.attendance;
  const confirmPhrase = "CLEAR";
  const canProceed = !noneSelected && confirmed === confirmPhrase;

  async function handleClear() {
    if (!canProceed) return;
    setBusy(true);
    setResult(null);
    try {
      const res = await clearStudentHistory(student.id, opts, currentUserUid, currentUserRole as never);
      setResult(res);
      if (res.errors.length === 0) {
        setTimeout(onCleared, 1200);
      }
    } catch (err) {
      setResult({ cleared: [], errors: [err instanceof Error ? err.message : String(err)] });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={modal.overlay} onClick={onClose}>
      <div style={{ ...modal.box, maxWidth: 520 }} onClick={e => e.stopPropagation()}>
        <div style={modal.header}>
          <div>
            <div style={{ ...modal.title, color: "#c2410c" }}>🗑 Clear Student History</div>
            <div style={modal.subtitle}>{student.name}</div>
          </div>
          <button onClick={onClose} style={modal.closeBtn}>✕</button>
        </div>
        <div style={modal.body}>
          <div style={{ background: "#fff7ed", border: "1px solid #fed7aa", borderRadius: 8, padding: "10px 14px", marginBottom: 16, fontSize: 12, color: "#c2410c" }}>
            ⚠ This action is <strong>irreversible</strong>. Selected history will be permanently deleted.
          </div>

          <div style={{ fontSize: 12, fontWeight: 700, color: "#374151", textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 10 }}>
            Select what to clear:
          </div>

          {([
            { key: "syllabus",   label: "Syllabus Progress", desc: "Clears imported syllabus, lesson progress records, and custom lessons" },
            { key: "payments",   label: "Payment / Transaction History", desc: "Deletes all transactions, fee records, and resets balance to ₹0" },
            { key: "attendance", label: "Attendance Records", desc: "Removes all attendance entries for this student" },
          ] as { key: keyof ClearHistoryOptions; label: string; desc: string }[]).map(({ key, label, desc }) => (
            <label key={key} style={{ display: "flex", gap: 12, alignItems: "flex-start", padding: "10px 12px", background: opts[key] ? "#fef2f2" : "#f9fafb", border: `1px solid ${opts[key] ? "#fca5a5" : "#e5e7eb"}`, borderRadius: 8, marginBottom: 8, cursor: "pointer" }}>
              <input type="checkbox" checked={opts[key]} onChange={e => setOpts(o => ({ ...o, [key]: e.target.checked }))}
                style={{ marginTop: 2, accentColor: "#dc2626" }} />
              <div>
                <div style={{ fontSize: 13, fontWeight: 600, color: "#111827" }}>{label}</div>
                <div style={{ fontSize: 11, color: "#6b7280", marginTop: 2 }}>{desc}</div>
              </div>
            </label>
          ))}

          {!noneSelected && (
            <div style={{ marginTop: 16 }}>
              <div style={{ fontSize: 12, color: "#374151", marginBottom: 6 }}>
                Type <strong style={{ color: "#dc2626" }}>{confirmPhrase}</strong> to confirm:
              </div>
              <input
                value={confirmed}
                onChange={e => setConfirmed(e.target.value)}
                placeholder={`Type ${confirmPhrase}`}
                style={{ ...p.input, borderColor: confirmed === confirmPhrase ? "#86efac" : "#d1d5db" }}
              />
            </div>
          )}

          {result && (
            <div style={{ marginTop: 14 }}>
              {result.cleared.map((c, i) => (
                <div key={i} style={{ fontSize: 12, color: "#16a34a", background: "#f0fdf4", border: "1px solid #86efac", borderRadius: 6, padding: "6px 10px", marginBottom: 5 }}>✓ {c}</div>
              ))}
              {result.errors.map((e, i) => (
                <div key={i} style={{ fontSize: 12, color: "#dc2626", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 6, padding: "6px 10px", marginBottom: 5 }}>✕ {e}</div>
              ))}
            </div>
          )}
        </div>
        <div style={modal.footer}>
          <button onClick={onClose} style={modal.cancelBtn}>Cancel</button>
          <button
            onClick={handleClear}
            disabled={!canProceed || busy}
            style={{ background: canProceed && !busy ? "#dc2626" : "#f3f4f6", color: canProceed && !busy ? "#fff" : "#9ca3af", border: "none", padding: "8px 20px", borderRadius: 8, fontSize: 13, fontWeight: 700, cursor: canProceed && !busy ? "pointer" : "not-allowed" }}
          >
            {busy ? "Clearing…" : "Clear Selected History"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Delete Student Modal ──────────────────────────────────────────────────────

export function DeleteStudentModal({ student, onClose, onDeleted, currentUserUid, currentUserRole }: {
  student:         StudentRow;
  onClose:         () => void;
  onDeleted:       () => void;
  currentUserUid:  string;
  currentUserRole: string;
}) {
  const [confirmed, setConfirmed] = useState("");
  const [busy, setBusy]           = useState(false);
  const [error, setError]         = useState("");

  const confirmPhrase = student.name.split(" ")[0] ?? "DELETE";
  const canDelete = confirmed === confirmPhrase;

  async function handleDelete() {
    if (!canDelete) return;
    setBusy(true);
    setError("");
    try {
      const res = await deleteUserRecord(student.id, "student", currentUserUid, currentUserRole as never);
      if (res.success) {
        onDeleted();
      } else {
        setError(res.error ?? "Delete failed.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={modal.overlay} onClick={onClose}>
      <div style={{ ...modal.box, maxWidth: 460 }} onClick={e => e.stopPropagation()}>
        <div style={modal.header}>
          <div>
            <div style={{ ...modal.title, color: "#991b1b" }}>✕ Delete Student</div>
            <div style={modal.subtitle}>{student.name}</div>
          </div>
          <button onClick={onClose} style={modal.closeBtn}>✕</button>
        </div>
        <div style={modal.body}>
          <div style={{ background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 8, padding: "12px 14px", marginBottom: 16, fontSize: 13, color: "#991b1b" }}>
            <strong>This will permanently delete this student.</strong> All syllabus progress, payment history, and attendance records will also be cleared. The login account will be disabled.
          </div>
          <div style={{ fontSize: 12, color: "#374151", marginBottom: 6 }}>
            Type the student&apos;s first name <strong style={{ color: "#dc2626" }}>{confirmPhrase}</strong> to confirm:
          </div>
          <input
            value={confirmed}
            onChange={e => { setConfirmed(e.target.value); setError(""); }}
            placeholder={`Type "${confirmPhrase}"`}
            style={{ ...p.input, borderColor: canDelete ? "#86efac" : "#d1d5db" }}
          />
          {error && (
            <div style={{ marginTop: 10, fontSize: 12, color: "#dc2626", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 6, padding: "7px 10px" }}>
              ✕ {error}
            </div>
          )}
        </div>
        <div style={modal.footer}>
          <button onClick={onClose} style={modal.cancelBtn}>Cancel</button>
          <button
            onClick={handleDelete}
            disabled={!canDelete || busy}
            style={{ background: canDelete && !busy ? "#dc2626" : "#f3f4f6", color: canDelete && !busy ? "#fff" : "#9ca3af", border: "none", padding: "8px 20px", borderRadius: 8, fontSize: 13, fontWeight: 700, cursor: canDelete && !busy ? "pointer" : "not-allowed" }}
          >
            {busy ? "Deleting…" : "Delete Student"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Student Card (grid tile) ─────────────────────────────────────────────────

function StudentCard({ student: s, onClick }: { student: StudentRow; onClick: () => void }) {
  const [hover, setHover] = useState(false);
  const initials = s.name.split(" ").map(n => n[0] ?? "").join("").slice(0, 2).toUpperCase() || "?";
  const statusStyle = STATUS_BADGE[s.status.toLowerCase()] ?? { background: "#f3f4f6", color: "#6b7280" };
  const isDue = s.balance > 0;
  return (
    <div
      onClick={onClick}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: "flex", alignItems: "center", gap: 14,
        background: "#fff",
        border: `1px solid ${hover ? "#a5b4fc" : "#e5e7eb"}`,
        borderRadius: 10, padding: "10px 16px", cursor: "pointer",
        boxShadow: hover ? "0 4px 16px rgba(79,70,229,0.12)" : "0 1px 2px rgba(0,0,0,0.04)",
        transition: "box-shadow 0.15s, border-color 0.15s",
      }}
    >
      <div style={{
        width: 34, height: 34, borderRadius: "50%", flexShrink: 0,
        background: "linear-gradient(135deg, #6d28d9, #4f46e5)",
        color: "#fff", fontSize: 12, fontWeight: 700,
        display: "flex", alignItems: "center", justifyContent: "center",
      }}>
        {initials}
      </div>
      <div style={{ flex: "1 1 170px", minWidth: 0 }}>
        <div style={{ fontWeight: 600, fontSize: 13, color: "#111827", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{s.name}</div>
      </div>
      <div style={{ flex: "1 1 160px", minWidth: 0, fontSize: 12, color: "#374151", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        <StudentCourseField s={s} />
      </div>
      <div style={{ flex: "0 0 auto", display: "flex", gap: 5, flexWrap: "wrap" as const }}>
        {!isSchoolOfMusic(s.wing) && (
          <span style={{ ...p.badge, ...(s.classType === "personal" ? { background: "#fef9c3", color: "#92400e" } : { background: "#dcfce7", color: "#166534" }) }}>
            {s.classType === "personal" ? "👤 Personal" : "👥 Group"}
          </span>
        )}
        {s.scholarship && (
          <span style={{ ...p.badge, background: "#ede9fe", color: "#6d28d9" }} title="Scholarship — no fee, not counted in income">🎓 Scholarship</span>
        )}
        <span style={{ ...p.badge, ...statusStyle }}>{s.status ? s.status.replace(/_/g, " ") : "no status"}</span>
      </div>
      <div style={{ flex: "0 0 96px", textAlign: "right" as const }}>
        {isDue ? (
          <span style={{ fontSize: 11, fontWeight: 700, color: "#dc2626", background: "#fef2f2", padding: "3px 8px", borderRadius: 4, display: "inline-block", whiteSpace: "nowrap" }}>
            Due {fmtINR(s.balance)}
          </span>
        ) : (
          <span style={{ fontSize: 11, color: "#9ca3af" }}>—</span>
        )}
      </div>
    </div>
  );
}

// ─── Insights panel ───────────────────────────────────────────────────────────

const CHART_HUE = "#4f46e5";

interface BarDatum { label: string; value: number; hint?: string }

function StatTile({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div style={{ background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, padding: "13px 16px", flex: 1, minWidth: 150 }}>
      <div style={{ fontSize: 10.5, fontWeight: 700, color: "#9ca3af", textTransform: "uppercase" as const, letterSpacing: "0.05em" }}>{label}</div>
      <div style={{ fontSize: 21, fontWeight: 800, color: tone ?? "#111827", marginTop: 4, lineHeight: 1.1 }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: "#6b7280", marginTop: 3 }}>{sub}</div>}
    </div>
  );
}

function BarList({ title, rows, color = CHART_HUE, emptyText = "No data" }: {
  title: string; rows: BarDatum[]; color?: string; emptyText?: string;
}) {
  const max = Math.max(1, ...rows.map(r => r.value));
  return (
    <div style={{ background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, padding: "13px 16px" }}>
      <div style={{ fontSize: 12, fontWeight: 700, color: "#374151", marginBottom: 10 }}>{title}</div>
      {rows.length === 0 ? (
        <div style={{ fontSize: 12, color: "#9ca3af", padding: "6px 0" }}>{emptyText}</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column" as const, gap: 7 }}>
          {rows.map(r => (
            <div key={r.label} style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <div title={r.label} style={{ width: 92, flexShrink: 0, fontSize: 12, color: "#374151", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{r.label}</div>
              <div style={{ flex: 1, background: "#f1f5f9", borderRadius: 5, height: 15, overflow: "hidden" }}>
                <div style={{ width: `${Math.max(3, (r.value / max) * 100)}%`, background: color, height: "100%", borderRadius: 5 }} />
              </div>
              <div style={{ width: 66, flexShrink: 0, textAlign: "right" as const, fontSize: 12, fontWeight: 700, color: "#111827" }}>
                {r.hint ?? String(r.value)}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function MiniMonthBars({ title, data }: { title: string; data: { label: string; value: number }[] }) {
  const max = Math.max(1, ...data.map(d => d.value));
  return (
    <div style={{ background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, padding: "13px 16px" }}>
      <div style={{ fontSize: 12, fontWeight: 700, color: "#374151", marginBottom: 12 }}>{title}</div>
      <div style={{ display: "flex", alignItems: "flex-end", gap: 5, height: 92 }}>
        {data.map((d, i) => (
          <div key={i} style={{ flex: 1, display: "flex", flexDirection: "column" as const, alignItems: "center", gap: 3 }}>
            <div style={{ fontSize: 9.5, fontWeight: 700, color: "#6b7280", minHeight: 12 }}>{d.value || ""}</div>
            <div title={`${d.label}: ${d.value}`} style={{
              width: "100%", background: CHART_HUE, opacity: 0.85, borderRadius: 3,
              height: `${Math.max(2, (d.value / max) * 60)}px`,
            }} />
            <div style={{ fontSize: 9, color: "#9ca3af" }}>{d.label}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** Insights timeframe: Current = active students, this year, this month (default). */
type InsightScope = "current" | "all";

/** Attendance tallies per student — all-time and for the current month. */
type AttRaw = { all: Map<string, { p: number; t: number }>; month: Map<string, { p: number; t: number }> };

/** Merges labels that differ only by case/spacing ("keyboard" = "Keyboard ")
 *  and shows the most common spelling (Title-cased when every spelling is lower-case). */
function tallyNormalized<T>(items: T[], key: (x: T) => string, weight: (x: T) => number = () => 1): BarDatum[] {
  const groups = new Map<string, { value: number; spellings: Map<string, number> }>();
  items.forEach(x => {
    const raw = (key(x) ?? "").trim().replace(/\s+/g, " ");
    const label = !raw || raw === "-" ? "—" : raw;
    const norm = label.toLowerCase();
    const g = groups.get(norm) ?? { value: 0, spellings: new Map() };
    g.value += weight(x);
    g.spellings.set(label, (g.spellings.get(label) ?? 0) + 1);
    groups.set(norm, g);
  });
  return Array.from(groups.values()).map(g => {
    let best = Array.from(g.spellings.entries()).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0];
    if (best === best.toLowerCase()) best = best.replace(/\b\w/g, c => c.toUpperCase());
    return { label: best, value: g.value };
  }).sort((a, b) => b.value - a.value);
}

function InsightsPanel({ students, activeIds, centerOptions, open, onToggle, onPickStatus }: {
  /** Students who count as Active (strict rule, computed by the page). */
  activeIds: Set<string>;
  students: StudentRow[];
  centerOptions: CenterOption[];
  open: boolean;
  onToggle: () => void;
  onPickStatus: (key: StatusPickKey) => void;
}) {
  const [scope, setScope] = useState<InsightScope>("current");
  const isAll = scope === "all";
  const [att, setAtt] = useState<AttRaw | "error" | null>(null);
  const [attLoading, setAttLoading] = useState(false);
  // Guards the one-shot fetch. attLoading must NOT be an effect dependency:
  // setting it re-ran the effect, whose cleanup cancelled the in-flight fetch
  // and left the spinner stuck forever.
  const attStartedRef = useRef(false);
  const unmountedRef = useRef(false);
  useEffect(() => () => { unmountedRef.current = true; }, []);

  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const year = String(now.getFullYear());
  const monthName = now.toLocaleDateString("en-IN", { month: "short", year: "numeric" });

  // One fetch holds both all-time and this-month tallies, so switching scope
  // is instant and never re-reads Firestore.
  useEffect(() => {
    if (!open || att !== null || attStartedRef.current) return;
    attStartedRef.current = true;
    setAttLoading(true);
    (async () => {
      try {
        const wingCenterIds = new Set(centerOptions.map(c => c.id));
        const snap = await getDocs(collection(db, "attendance"));
        const raw: AttRaw = { all: new Map(), month: new Map() };
        snap.docs.forEach(d => {
          const r = d.data() as { studentUid?: string; centerId?: string; status?: string; present?: boolean; date?: string };
          if (r.centerId && !wingCenterIds.has(r.centerId)) return;
          const uid = r.studentUid;
          if (!uid) return;
          const counted = r.status ? r.status === "present" || r.status === "absent" : typeof r.present === "boolean";
          if (!counted) return;
          const isPresent = r.status ? r.status === "present" : r.present === true;
          const bump = (m: Map<string, { p: number; t: number }>) => {
            const cur = m.get(uid) ?? { p: 0, t: 0 };
            cur.t += 1; if (isPresent) cur.p += 1;
            m.set(uid, cur);
          };
          bump(raw.all);
          if ((r.date ?? "").startsWith(ym)) bump(raw.month);
        });
        if (!unmountedRef.current) setAtt(raw);
      } catch {
        if (!unmountedRef.current) setAtt("error");
      } finally {
        if (!unmountedRef.current) setAttLoading(false);
      }
    })();
  }, [open, att, centerOptions, ym]);

  /** Students the charts count: active only (Current) or every record (All-Time). */
  const pool = useMemo(() => isAll ? students : students.filter(s => activeIds.has(s.id)), [students, activeIds, isAll]);

  const stats = useMemo(() => {
    const total = pool.length;
    const active = students.filter(s => activeIds.has(s.id)).length;
    const owing = pool.filter(s => s.balance > 0);
    const dues = owing.reduce((a, s) => a + s.balance, 0);
    const newThisMonth = students.filter(s => (s.createdAt ?? "").slice(0, 7) === ym).length;
    const newThisYear = students.filter(s => (s.createdAt ?? "").slice(0, 4) === year).length;

    const cap = (rows: BarDatum[], n: number): BarDatum[] => {
      if (rows.length <= n) return rows;
      const rest = rows.slice(n).reduce((a, r) => a + r.value, 0);
      return [...rows.slice(0, n), { label: "Other", value: rest }];
    };
    const withPct = (rows: BarDatum[]): BarDatum[] =>
      rows.map(r => ({ ...r, hint: `${r.value} · ${total ? Math.round((r.value / total) * 100) : 0}%` }));

    const courseRows = tallyNormalized(pool, s => s.course);
    const allStatus = [
      { label: "Active", key: "active" as StatusPickKey, value: active, color: "#16a34a" },
      { label: "On break", key: "on_break" as StatusPickKey, value: students.filter(s => s.status === "on_break").length, color: "#0284c7" },
      { label: "Break req.", key: "break_requests" as StatusPickKey, value: students.filter(s => s.status === "break_requested").length, color: "#0369a1" },
      { label: "Deact. req.", key: "requests" as StatusPickKey, value: students.filter(s => s.status === "deactivation_requested").length, color: "#d97706" },
      { label: "Inactive", key: "inactive" as StatusPickKey, value: students.filter(s => isInactiveStatus(s.status)).length, color: "#6b7280" },
    ];
    // Current hides the historical Inactive pile; All-Time shows everything.
    const statusRows = allStatus.filter(r => r.value > 0 && (isAll || r.key !== "inactive"));

    // Current → Jan…this month of this year. All-Time → one bar per year.
    let months: { label: string; value: number }[];
    if (isAll) {
      const byYear = new Map<string, number>();
      students.forEach(s => { const y = (s.createdAt ?? "").slice(0, 4); if (/^\d{4}$/.test(y)) byYear.set(y, (byYear.get(y) ?? 0) + 1); });
      months = Array.from(byYear.entries()).sort((a, b) => a[0].localeCompare(b[0])).slice(-12).map(([label, value]) => ({ label, value }));
    } else {
      months = [];
      for (let m = 0; m <= now.getMonth(); m++) {
        const d = new Date(now.getFullYear(), m, 1);
        const key = `${year}-${String(m + 1).padStart(2, "0")}`;
        months.push({
          label: d.toLocaleDateString("en-IN", { month: "short" }),
          value: students.filter(s => (s.createdAt ?? "").slice(0, 7) === key).length,
        });
      }
    }

    return {
      total, active, dues, owingCount: owing.length, newThisMonth, newThisYear,
      byCourse: withPct(cap(courseRows, 8)),
      byInstrument: withPct(cap(tallyNormalized(pool, s => s.instrument), 8)),
      byCenter: withPct(cap(tallyNormalized(pool, s => s.centerName), 8)),
      courseGroups: courseRows.filter(r => r.label !== "—").length,
      statusRows, months,
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pool, students, activeIds, isAll, ym, year]);

  const attAgg = useMemo(() => {
    if (!att || att === "error") return null;
    const per = isAll ? att.all : att.month;
    const rowsOf = (key: (s: StudentRow) => string): BarDatum[] => {
      const withAtt = pool.filter(s => (per.get(s.id)?.t ?? 0) > 0);
      const p = new Map(tallyNormalized(withAtt, key, s => per.get(s.id)!.p).map(r => [r.label, r.value]));
      return tallyNormalized(withAtt, key, s => per.get(s.id)!.t)
        .map(r => { const pct = Math.round(((p.get(r.label) ?? 0) / r.value) * 100); return { label: r.label, value: pct, hint: `${pct}%` }; })
        .sort((a, b) => b.value - a.value)
        .slice(0, 8);
    };
    let gp = 0, gt = 0;
    pool.forEach(s => { const a = per.get(s.id); if (a) { gp += a.p; gt += a.t; } });
    return { overallPct: gt > 0 ? Math.round((gp / gt) * 100) : null, byCourse: rowsOf(s => s.course), byCenter: rowsOf(s => s.centerName) };
  }, [att, pool, isAll]);

  const scopeLabel = isAll ? "All-Time · all records" : `Active students · ${year}`;
  const attLabel = isAll ? "all-time" : monthName;

  return (
    <div style={{ background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, marginBottom: 14, boxShadow: "0 1px 4px rgba(0,0,0,0.05)", overflow: "hidden" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "10px 18px", flexWrap: "wrap" as const }}>
        <button onClick={onToggle} style={{
          flex: "1 1 220px", display: "flex", alignItems: "center", gap: 10, padding: "2px 0", background: "none", border: "none",
          cursor: "pointer", fontFamily: "inherit", textAlign: "left" as const, fontSize: 13, fontWeight: 700, color: "#111827", flexWrap: "wrap" as const,
        }}>
          📊 Insights
          {isAll && (
            <span style={{ fontSize: 10.5, fontWeight: 700, padding: "2px 8px", borderRadius: 999, background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}>
              All-Time View
            </span>
          )}
          <span style={{ fontSize: 12, fontWeight: 400, color: "#9ca3af" }}>
            {isAll ? `${stats.total} records` : `${stats.active} active`} · {stats.courseGroups} courses · {fmtINR(stats.dues)} outstanding
          </span>
        </button>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
          <div role="tablist" aria-label="Insights timeframe" style={{ display: "inline-flex", gap: 2, background: "#f1f5f9", borderRadius: 999, padding: 3 }}>
            {([["current", "Current"], ["all", "All-Time"]] as [InsightScope, string][]).map(([k, label]) => (
              <button key={k} role="tab" aria-selected={scope === k} onClick={() => setScope(k)} style={{
                border: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 12, fontWeight: 700, padding: "5px 13px", borderRadius: 999,
                background: scope === k ? "#fff" : "transparent",
                color: scope === k ? (k === "all" ? "#b45309" : "#4338ca") : "#64748b",
                boxShadow: scope === k ? "0 1px 3px rgba(15,23,42,0.12)" : "none",
              }}>{label}</button>
            ))}
          </div>
          <button onClick={onToggle} style={{ background: "none", border: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 12, color: "#6b7280", padding: 0 }}>
            {open ? "▲ Hide" : "▼ Show"}
          </button>
        </div>
      </div>

      {open && (
        <div style={{ padding: "2px 18px 20px", borderTop: "1px solid #f1f5f9" }}>
          <div style={{ fontSize: 11.5, color: "#94a3b8", marginTop: 10 }}>Showing: <strong style={{ color: isAll ? "#b45309" : "#4338ca" }}>{scopeLabel}</strong></div>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" as const, margin: "10px 0 14px" }}>
            <StatTile label="Active" value={String(stats.active)} tone="#16a34a" sub="in active centres" />
            <StatTile label="Outstanding dues" value={fmtINR(stats.dues)} tone={stats.dues > 0 ? "#d97706" : "#16a34a"}
              sub={`${stats.owingCount} owing${isAll ? " · incl. inactive" : ""}`} />
            {isAll
              ? <StatTile label="All records" value={String(stats.total)} tone="#4f46e5" sub="active + inactive, all years" />
              : <StatTile label="New this month" value={String(stats.newThisMonth)} tone="#4f46e5" sub={`${stats.newThisYear} in ${year}`} />}
          </div>

          {stats.statusRows.length > 0 && (
            <div style={{ marginBottom: 14 }}>
              <div style={{ fontSize: 12, fontWeight: 700, color: "#374151", marginBottom: 8 }}>Status</div>
              <div style={{ display: "flex", height: 16, borderRadius: 6, overflow: "hidden", border: "1px solid #e5e7eb" }}>
                {stats.statusRows.map(r => (
                  <div key={r.key} onClick={() => onPickStatus(r.key)} title={`${r.label}: ${r.value}`}
                    style={{ flex: r.value, background: r.color, cursor: "pointer" }} />
                ))}
              </div>
              <div style={{ display: "flex", gap: 14, flexWrap: "wrap" as const, marginTop: 8 }}>
                {stats.statusRows.map(r => (
                  <button key={r.key} onClick={() => onPickStatus(r.key)} style={{
                    display: "flex", alignItems: "center", gap: 6, background: "none", border: "none",
                    cursor: "pointer", fontSize: 12, color: "#374151", fontFamily: "inherit", padding: 0,
                  }}>
                    <span style={{ width: 9, height: 9, borderRadius: 2, background: r.color }} />
                    {r.label} <strong>{r.value}</strong>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(258px, 1fr))", gap: 12 }}>
            <BarList title={`By course · ${isAll ? "all-time" : "active"}`} rows={stats.byCourse} />
            <BarList title={`By instrument · ${isAll ? "all-time" : "active"}`} rows={stats.byInstrument} />
            <BarList title={`By centre · ${isAll ? "all-time" : "active"}`} rows={stats.byCenter} />
            <MiniMonthBars title={isAll ? "New enrolments · by year" : `New enrolments · ${year}`} data={stats.months} />
          </div>

          <div style={{ marginTop: 12 }}>
            {attLoading ? (
              <div style={{ background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, padding: 12 }}><Spinner /></div>
            ) : att === "error" ? (
              <div style={{ fontSize: 12, color: "#9ca3af" }}>Attendance data unavailable.</div>
            ) : attAgg ? (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(258px, 1fr))", gap: 12 }}>
                <BarList title={`Attendance by course · ${attLabel}${attAgg.overallPct !== null ? ` · ${attAgg.overallPct}% overall` : ""}`}
                  rows={attAgg.byCourse} color="#16a34a" emptyText={isAll ? "No attendance recorded yet" : `No attendance in ${monthName} yet`} />
                <BarList title={`Attendance by centre · ${attLabel}`} rows={attAgg.byCenter} color="#16a34a"
                  emptyText={isAll ? "No attendance recorded yet" : `No attendance in ${monthName} yet`} />
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Student book spread (the "📖 Book" list view) ────────────────────────────
// Two pages side by side (stacked on narrow screens), BOOK_PER_PAGE students
// each. ← / → (buttons or arrow keys) turn a spread. Goes back to pages 1–2
// whenever the tab, search, filters or sort change. Both wings.

const BOOK_PER_PAGE = 8;
const BOOK_ROW_H    = 78;
type BookSortKey = "name" | "centerName" | "balance" | "status";

const BOOK_CSS = `
.sbook { display: grid; grid-template-columns: 1fr; gap: 16px; perspective: 1600px; }
.sbook-spine { display: none; }
@media (min-width: 1024px) {
  .sbook { grid-template-columns: 1fr 18px 1fr; gap: 0; }
  .sbook-spine { display: block; }
  .sbook-left  { border-radius: 18px 4px 4px 18px !important; box-shadow: inset -22px 0 26px -24px rgba(15,23,42,0.28), 0 10px 30px rgba(15,23,42,0.08) !important; }
  .sbook-right { border-radius: 4px 18px 18px 4px !important; box-shadow: inset 22px 0 26px -24px rgba(15,23,42,0.28), 0 10px 30px rgba(15,23,42,0.08) !important; }
}
.sbook-row { transition: background 0.12s; }
.sbook-row:hover { background: #f5f7ff; }
.sbook-row:focus-visible { outline: 2px solid #6366f1; outline-offset: -2px; }
.sbook-btn:not(:disabled):hover { background: #eef2ff !important; border-color: #a5b4fc !important; }
@keyframes sbookNext { from { opacity: 0; transform: rotateY(-10deg) translateX(18px); } to { opacity: 1; transform: none; } }
@keyframes sbookPrev { from { opacity: 0; transform: rotateY(10deg) translateX(-18px); } to { opacity: 1; transform: none; } }
.sbook-turn-next { animation: sbookNext 0.32s cubic-bezier(0.2,0.7,0.2,1); transform-origin: left center; }
.sbook-turn-prev { animation: sbookPrev 0.32s cubic-bezier(0.2,0.7,0.2,1); transform-origin: right center; }
@media (prefers-reduced-motion: reduce) { .sbook-turn-next, .sbook-turn-prev { animation: none; } }
`;

function StudentBookSpread({ students, sortKey, sortDir, onSort, showStatus, onOpen, resetKey }: {
  students: StudentRow[];
  sortKey: BookSortKey;
  sortDir: 1 | -1;
  onSort: (k: BookSortKey) => void;
  showStatus: boolean;
  onOpen: (s: StudentRow) => void;
  /** Changes whenever tab / search / filters change → back to pages 1–2. */
  resetKey: string;
}) {
  const sorted = useMemo(() => {
    const arr = [...students];
    arr.sort((a, b) => {
      const cmp = sortKey === "balance" ? a.balance - b.balance : safeCompare(a[sortKey], b[sortKey]);
      return cmp * sortDir;
    });
    return arr;
  }, [students, sortKey, sortDir]);

  const totalPages   = Math.max(1, Math.ceil(sorted.length / BOOK_PER_PAGE));
  const totalSpreads = Math.ceil(totalPages / 2);
  const [spread, setSpread] = useState(0);
  const [dir, setDir]       = useState<"next" | "prev">("next");
  // Filters / tab / sort changed → first spread (state reset during render).
  const key = `${resetKey}#${sortKey}${sortDir}`;
  const [seenKey, setSeenKey] = useState(key);
  if (seenKey !== key) { setSeenKey(key); setSpread(0); setDir("next"); }
  const cur = Math.min(spread, totalSpreads - 1);

  const go = useCallback((delta: 1 | -1) => {
    setDir(delta > 0 ? "next" : "prev");
    setSpread(sp => Math.max(0, Math.min(totalSpreads - 1, Math.min(sp, totalSpreads - 1) + delta)));
  }, [totalSpreads]);

  // ← / → turn the page — not while typing or while a popup is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || ["INPUT", "SELECT", "TEXTAREA"].includes(t.tagName))) return;
      if (document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      go(e.key === "ArrowRight" ? 1 : -1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go]);

  const leftNo   = cur * 2 + 1;
  const rightNo  = leftNo + 1;
  const pageOf   = (n: number) => sorted.slice((n - 1) * BOOK_PER_PAGE, n * BOOK_PER_PAGE);
  const hasRight = rightNo <= totalPages;
  const pagesLabel = hasRight ? `Pages ${leftNo}–${rightNo}` : `Page ${leftNo}`;
  const turn = `sbook-turn-${dir}`;
  const atStart = cur === 0;
  const atEnd   = cur >= totalSpreads - 1;

  const sortBtn = (k: BookSortKey, label: string) => {
    const on = sortKey === k;
    return (
      <button key={k} type="button" onClick={() => onSort(k)} aria-pressed={on}
        title={on ? "Click to reverse the order" : `Sort by ${label.toLowerCase()}`}
        style={{
          border: `1px solid ${on ? "#a5b4fc" : "#e2e8f0"}`, background: on ? "#eef2ff" : "#fff", color: on ? "#4338ca" : "#64748b",
          fontSize: 12, fontWeight: 700, padding: "5px 11px", borderRadius: 999, cursor: "pointer", fontFamily: "inherit",
        }}>
        {label}{on ? (sortDir === 1 ? " ▲" : " ▼") : ""}
      </button>
    );
  };

  return (
    <div>
      <style>{BOOK_CSS}</style>
      {/* Sort */}
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" as const, marginBottom: 12 }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: "#94a3b8", textTransform: "uppercase" as const, letterSpacing: "0.06em", marginRight: 4 }}>Sort</span>
        {sortBtn("name", "Name")}
        {sortBtn("centerName", "Centre")}
        {sortBtn("balance", "Balance")}
        {showStatus && sortBtn("status", "Status")}
      </div>

      {/* Spread */}
      <div className="sbook">
        <BookPage key={`l${cur}`} className={`sbook-left ${turn}`} pageNo={leftNo} side="left"
          students={pageOf(leftNo)} offset={(leftNo - 1) * BOOK_PER_PAGE} showStatus={showStatus} onOpen={onOpen} />
        <div className="sbook-spine" aria-hidden style={{
          background: "linear-gradient(90deg, rgba(15,23,42,0.10), rgba(255,255,255,0.6) 45%, rgba(255,255,255,0.6) 55%, rgba(15,23,42,0.10))",
          borderTop: "1px solid #e7e1d6", borderBottom: "1px solid #e7e1d6",
        }} />
        {hasRight ? (
          <BookPage key={`r${cur}`} className={`sbook-right ${turn}`} pageNo={rightNo} side="right"
            students={pageOf(rightNo)} offset={(rightNo - 1) * BOOK_PER_PAGE} showStatus={showStatus} onOpen={onOpen} />
        ) : (
          <div key={`r${cur}`} className={`sbook-right ${turn}`} aria-hidden
            style={{ ...bookPaper, alignItems: "center", justifyContent: "center", color: "#cbd5e1", fontSize: 13, fontStyle: "italic" }}>
            — End of list —
          </div>
        )}
      </div>

      {/* Page-flip controls */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" as const, marginTop: 16 }}>
        <button type="button" className="sbook-btn" onClick={() => go(-1)} disabled={atStart} style={bookNavBtn(atStart)}>
          ← Previous Spread
        </button>
        <div aria-live="polite" style={{ fontSize: 13, color: "#475569", textAlign: "center" as const }}>
          <b style={{ color: "#0f172a" }}>{pagesLabel}</b> of {totalPages}
          <span style={{ color: "#94a3b8" }}> ({sorted.length} {sorted.length === 1 ? "student" : "students"})</span>
          {totalSpreads > 1 && <div style={{ fontSize: 11, color: "#94a3b8", marginTop: 2 }}>Tip: ← → keys turn the pages</div>}
        </div>
        <button type="button" className="sbook-btn" onClick={() => go(1)} disabled={atEnd} style={bookNavBtn(atEnd)}>
          Next Spread →
        </button>
      </div>
    </div>
  );
}

const bookPaper: React.CSSProperties = {
  display: "flex", flexDirection: "column", minWidth: 0,
  background: "linear-gradient(180deg, #fffefb 0%, #fdfbf6 100%)", border: "1px solid #ece6da",
  borderRadius: 18, boxShadow: "0 10px 30px rgba(15,23,42,0.08)",
  minHeight: BOOK_PER_PAGE * BOOK_ROW_H + 60,
};
const bookNavBtn = (disabled: boolean): React.CSSProperties => ({
  height: 42, padding: "0 18px", borderRadius: 12, fontSize: 13, fontWeight: 700, fontFamily: "inherit",
  border: `1.5px solid ${disabled ? "#e2e8f0" : "#c7d2fe"}`, background: "#fff",
  color: disabled ? "#cbd5e1" : "#4338ca", cursor: disabled ? "not-allowed" : "pointer",
});

function BookPage({ students, pageNo, side, offset, showStatus, onOpen, className }: {
  students: StudentRow[]; pageNo: number; side: "left" | "right"; offset: number;
  showStatus: boolean; onOpen: (s: StudentRow) => void; className: string;
}) {
  return (
    <section aria-label={`Page ${pageNo}`} className={className} style={bookPaper}>
      <div style={{ flex: 1, padding: "8px 0" }}>
        {students.map((s, i) => (
          <BookRow key={s.id} s={s} n={offset + i + 1} showStatus={showStatus} onOpen={() => onOpen(s)} last={i === students.length - 1} />
        ))}
      </div>
      <div style={{
        display: "flex", justifyContent: side === "left" ? "flex-start" : "flex-end",
        padding: "10px 22px 14px", borderTop: "1px dashed #ece6da",
        fontSize: 12, fontWeight: 700, color: "#a8a29e", letterSpacing: "0.04em",
      }}>
        Page {pageNo}
      </div>
    </section>
  );
}

function BookRow({ s, n, showStatus, onOpen, last }: { s: StudentRow; n: number; showStatus: boolean; onOpen: () => void; last: boolean }) {
  const [tone, tone2] = tonesOf(s.name);
  const owes = s.balance > 0;
  const course = s.course && s.course !== "-" ? s.course : s.instrument && s.instrument !== "-" ? s.instrument : "";
  const sub = [course, s.admissionNo && s.admissionNo !== "-" ? `#${s.admissionNo}` : "No adm. no."].filter(Boolean).join(" · ");
  const ellipsis: React.CSSProperties = { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
  return (
    <div role="button" tabIndex={0} className="sbook-row" onClick={onOpen}
      onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(); } }}
      aria-label={`Open ${s.name}`}
      style={{
        display: "flex", alignItems: "center", gap: 14, minHeight: BOOK_ROW_H, boxSizing: "border-box",
        padding: "16px 20px", cursor: "pointer", borderBottom: last ? "none" : "1px solid #f1ece2",
      }}>
      <span style={{ width: 20, flexShrink: 0, fontSize: 11, fontWeight: 700, color: "#cbd5e1", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{n}</span>
      <span style={{
        width: 42, height: 42, borderRadius: 13, flexShrink: 0, display: "inline-flex", alignItems: "center", justifyContent: "center",
        background: `linear-gradient(135deg, ${tone}, ${tone2})`, color: "#fff", fontSize: 14, fontWeight: 800, boxShadow: `0 3px 8px ${tone}44`,
      }}>{initialsOf(s.name)}</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ ...ellipsis, fontSize: 15, fontWeight: 700, color: "#0f172a" }} title={s.name}>{s.name}</div>
        <div style={{ ...ellipsis, fontSize: 12.5, color: "#64748b", marginTop: 2 }} title={sub}>{sub}</div>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0, flexWrap: "wrap" as const, justifyContent: "flex-end" }}>
        {s.centerName && s.centerName !== "-" && (
          <span title={s.centerName} style={{ ...ellipsis, maxWidth: 150, fontSize: 11.5, fontWeight: 700, padding: "3px 10px", borderRadius: 99, background: "#eef2ff", color: "#4338ca" }}>
            🏫 {s.centerName}
          </span>
        )}
        {showStatus && (
          <span style={{ ...p.badge, ...ellipsis, maxWidth: 110, ...(STATUS_BADGE[s.status.toLowerCase()] ?? { background: "#f3f4f6", color: "#6b7280" }) }}>
            {s.status ? s.status.replace(/_/g, " ") : "no status"}
          </span>
        )}
        <span style={{
          fontSize: 12.5, fontWeight: 700, padding: "3px 10px", borderRadius: 99, whiteSpace: "nowrap",
          background: owes ? "#fff7ed" : "#f0fdf4", color: owes ? "#c2410c" : "#15803d",
        }}>{fmtINR(s.balance)}</span>
      </div>
      <span aria-hidden style={{ color: "#cbd5e1", fontSize: 20, flexShrink: 0 }}>›</span>
    </div>
  );
}

// ─── Attendance history status styling (also used by the student detail page) ──

export const HISTORY_STATUS_STYLE: Record<string, React.CSSProperties> = {
  present:           { background: "#dcfce7", color: "#16a34a" },
  absent:            { background: "#fee2e2", color: "#dc2626" },
  break:             { background: "#e0f2fe", color: "#0369a1" },
  cancelled_teacher: { background: "#fef3c7", color: "#92400e" },
  // Stored value is "cancelled_student" for compatibility with existing records,
  // but it now means the student had no class scheduled that day.
  cancelled_student: { background: "#f3f4f6", color: "#6b7280" },
};

export const HISTORY_STATUS_LABEL: Record<string, string> = {
  cancelled_student: "Not Assigned",
};

// ─── Student Detail Modal ──────────────────────────────────────────────────────

export function Row({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div style={{ display: "flex", gap: 8, fontSize: 13, paddingBottom: 8, borderBottom: "1px solid #f3f4f6" }}>
      <span style={{ minWidth: 130, fontSize: 11, fontWeight: 700, color: "#9ca3af", textTransform: "uppercase" as const, letterSpacing: "0.04em", paddingTop: 2 }}>{label}</span>
      <span style={{ color: "#111827", flex: 1 }}>{value}</span>
    </div>
  );
}

// ─── Ledger Editor (shared) ─────────────────────────────────────────────────────
// Renders a student's transaction line items (Fee Dues, Payments, Auto Charges,
// Deposits) newest-first.
//
// `editMode` is currently only ever false: the student profile renders this as
// a read-only record, and all money corrections happen on the Finance page so
// there is a single place where the ledger can be changed. The editing branch
// is kept because it is the same component the Finance page can adopt if that
// consolidation is taken further.
//
// Edit/delete call the same finance.service functions the Finance page uses —
// both already reconcile `users.currentBalance` server-side by the exact delta,
// so `onChanged` just needs to refetch transactions to pick up the new balance.

export function LedgerEditor({
  transactions, currentUserUid, currentUserRole, onChanged, editMode,
}: {
  transactions:    Transaction[];
  currentUserUid:  string;
  currentUserRole: string;
  onChanged:       () => void;
  editMode:        boolean;
}) {
  const [editingTxId,  setEditingTxId]  = useState<string | null>(null);
  const [txAmount,     setTxAmount]     = useState("");
  const [txMethod,     setTxMethod]     = useState<PaymentMethod>("Cash");
  const [txDate,       setTxDate]       = useState("");
  const [txStatus,     setTxStatus]     = useState<TransactionStatus>("completed");
  const [txNote,       setTxNote]       = useState("");
  const [txSaving,     setTxSaving]     = useState(false);
  const [txError,      setTxError]      = useState("");
  const [txDeletePending, setTxDeletePending] = useState<string | null>(null);
  const [txDeleteSubmitting, setTxDeleteSubmitting] = useState(false);
  const txDeleteResetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Newest month first; inside a month, Due before what was paid (lib/ledgerOrder).
  const statement = useMemo(() => sortLedger(transactions), [transactions]);

  function startTxEdit(tx: Transaction) {
    setEditingTxId(tx.id);
    setTxAmount(String(tx.amount ?? ""));
    setTxMethod(tx.method);
    setTxDate((tx.date ?? "").slice(0, 10));
    setTxStatus(tx.status);
    setTxNote(tx.note ?? "");
    setTxError("");
    setTxDeletePending(null);
  }
  function cancelTxEdit() {
    setEditingTxId(null);
    setTxError("");
  }
  async function saveTxEdit(tx: Transaction) {
    const amt = Number(txAmount);
    if (!Number.isFinite(amt) || amt <= 0) { setTxError("Enter a valid amount."); return; }
    if (!txDate) { setTxError("Date is required."); return; }
    setTxError("");
    setTxSaving(true);
    try {
      await editTransaction(
        tx.id,
        { amount: amt, method: txMethod, date: txDate, status: txStatus, note: txNote.trim() || null },
        currentUserUid,
        currentUserRole as import("@/types").Role,
      );
      setEditingTxId(null);
      onChanged(); // refetches transactions + recomputes the student's balance
    } catch (err) {
      setTxError(err instanceof Error ? err.message : "Failed to save changes.");
    } finally {
      setTxSaving(false);
    }
  }
  function clickTxDelete(txId: string) {
    if (txDeletePending !== txId) {
      setTxDeletePending(txId);
      if (txDeleteResetTimer.current) clearTimeout(txDeleteResetTimer.current);
      txDeleteResetTimer.current = setTimeout(() => setTxDeletePending(null), 4000);
      return;
    }
    if (txDeleteResetTimer.current) clearTimeout(txDeleteResetTimer.current);
    setTxDeletePending(null);
    setTxDeleteSubmitting(true);
    deleteTransaction(txId, currentUserUid, currentUserRole as import("@/types").Role)
      .then(() => {
        setEditingTxId(null);
        onChanged(); // refetches transactions + recomputes the student's balance
      })
      .catch(err => setTxError(err instanceof Error ? err.message : "Failed to delete."))
      .finally(() => setTxDeleteSubmitting(false));
  }

  if (statement.length === 0) {
    return <div style={{ fontSize: 12, color: "#9ca3af", padding: "10px 0" }}>No transactions yet.</div>;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column" as const, gap: 6 }}>
      {statement.map(tx => {
        const raw      = tx as unknown as Record<string, unknown>;
        const isFeeDue = raw.type === "fee_due";
        const isDeposit = raw.type === "deposit";
        const isAuto   = tx.method === "auto" || tx.method === "auto-monthly";
        const isPending = isFeeDue && tx.status === "due";
        const isCharge  = isFeeDue || isAuto;
        const isEditingRow = editingTxId === tx.id;
        const isPendingDelete = txDeletePending === tx.id;

        const waived = isFeeDue && isWaivedDue(raw);
        const label = isFeeDue
          ? `${waived ? (isScholarshipCovered(raw) ? "Fee Covered (scholarship)" : "Fee Waived") : "Fee Due"} — ${fmtMonth(tx.billingMonth ?? (tx.date ?? "").slice(0, 7))}${waived && raw.waiveReason && !isScholarshipCovered(raw) ? ` · ${String(raw.waiveReason)}` : ""}`
          : isDeposit
          ? "Advance Deposit"
          : isAuto
          ? "Auto Charge"
          : `Payment — ${tx.method ?? "—"}`;

        // Two clear categories: charges/dues owed (red, +amount) vs
        // payments received from the student (green, -amount).
        const badge = waived
          ? (isScholarshipCovered(raw) ? { label: "Covered", background: "#dcfce7", color: "#16a34a" } : { label: "Waived", background: "#ffedd5", color: "#c2410c" })
          : isPending
          ? { label: "Due", background: "#fee2e2", color: "#dc2626" }
          : isCharge
          ? { label: "Charged", background: "#fef3c7", color: "#92400e" }
          : { label: "Received", background: "#dcfce7", color: "#16a34a" };

        return (
          <div key={tx.id}>
            <div
              style={{
                display: "flex", alignItems: "center", justifyContent: "space-between",
                gap: 10, padding: "9px 12px", borderRadius: 8,
                border: `1px solid ${isEditingRow ? "#93c5fd" : isPending ? "#fecaca" : "#f3f4f6"}`,
                background: isEditingRow ? "#eff6ff" : isPending ? "#fff7f7" : "#fafafa",
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 12.5, fontWeight: 600, color: "#111827" }}>{label}</div>
                <div style={{ fontSize: 11, color: "#9ca3af", marginTop: 1 }}>
                  {fmtDate(tx.date)}{tx.note ? ` · ${tx.note}` : ""}
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                <span style={{ fontWeight: 700, fontSize: 13, color: isCharge ? "#dc2626" : "#16a34a" }}>
                  {isCharge ? "+" : "−"}{fmtINR(tx.amount)}
                </span>
                <span style={{ ...p.badge, background: badge.background, color: badge.color }}>{badge.label}</span>
                {editMode && (
                  <>
                    <button
                      type="button"
                      onClick={() => (isEditingRow ? cancelTxEdit() : startTxEdit(tx))}
                      title={isEditingRow ? "Close editor" : "Edit this entry"}
                      style={{ background: "none", border: "none", cursor: "pointer", fontSize: 13, padding: 2, lineHeight: 1 }}
                    >
                      {isEditingRow ? "✕" : "✏️"}
                    </button>
                    <button
                      type="button"
                      onClick={() => clickTxDelete(tx.id)}
                      disabled={txDeleteSubmitting}
                      title={isPendingDelete ? "Click again to confirm permanent delete" : "Delete this entry"}
                      style={{
                        background: "none", border: "none", cursor: "pointer", fontSize: 13, padding: 2, lineHeight: 1,
                        color: isPendingDelete ? "#dc2626" : undefined,
                      }}
                    >
                      {isPendingDelete ? "⚠" : "🗑"}
                    </button>
                  </>
                )}
              </div>
            </div>

            {/* Inline edit panel for this single line item */}
            {isEditingRow && (
              <div style={{ marginTop: 4, padding: "10px 12px", borderRadius: 8, border: "1px solid #93c5fd", background: "#f8fafc" }}>
                {txError && <div style={{ ...modal.errorBanner, marginBottom: 10, padding: "7px 10px", fontSize: 11 }}>{txError}</div>}
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: 8, marginBottom: 8 }}>
                  <label style={{ fontSize: 10, fontWeight: 700, color: "#9ca3af", textTransform: "uppercase" as const, letterSpacing: "0.04em", display: "flex", flexDirection: "column" as const, gap: 3 }}>
                    Amount (₹)
                    <input type="number" min={1} step={1} value={txAmount} onChange={e => setTxAmount(e.target.value)} style={{ ...p.input, padding: "6px 8px", fontSize: 12 }} />
                  </label>
                  <label style={{ fontSize: 10, fontWeight: 700, color: "#9ca3af", textTransform: "uppercase" as const, letterSpacing: "0.04em", display: "flex", flexDirection: "column" as const, gap: 3 }}>
                    Description
                    <input type="text" value={txNote} onChange={e => setTxNote(e.target.value)} placeholder="Optional note" style={{ ...p.input, padding: "6px 8px", fontSize: 12 }} />
                  </label>
                  <label style={{ fontSize: 10, fontWeight: 700, color: "#9ca3af", textTransform: "uppercase" as const, letterSpacing: "0.04em", display: "flex", flexDirection: "column" as const, gap: 3 }}>
                    Date
                    <input type="date" value={txDate} max={todayStr()} onChange={e => setTxDate(e.target.value)} style={{ ...p.input, padding: "6px 8px", fontSize: 12 }} />
                  </label>
                  <label style={{ fontSize: 10, fontWeight: 700, color: "#9ca3af", textTransform: "uppercase" as const, letterSpacing: "0.04em", display: "flex", flexDirection: "column" as const, gap: 3 }}>
                    Type / Method
                    <select value={txMethod} onChange={e => setTxMethod(e.target.value as PaymentMethod)} style={{ ...p.input, padding: "6px 8px", fontSize: 12 }}>
                      <option value="Cash">Cash</option>
                      <option value="UPI">UPI</option>
                      <option value="Bank">Bank</option>
                      <option value="auto-monthly">auto-monthly</option>
                      <option value="auto">auto</option>
                    </select>
                  </label>
                  <label style={{ fontSize: 10, fontWeight: 700, color: "#9ca3af", textTransform: "uppercase" as const, letterSpacing: "0.04em", display: "flex", flexDirection: "column" as const, gap: 3 }}>
                    Payment Status
                    <select value={txStatus} onChange={e => setTxStatus(e.target.value as TransactionStatus)} style={{ ...p.input, padding: "6px 8px", fontSize: 12 }}>
                      <option value="completed">Received</option>
                      <option value="pending">Due</option>
                      <option value="failed">Failed</option>
                    </select>
                  </label>
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <button type="button" onClick={cancelTxEdit} disabled={txSaving} style={{ ...p.resetBtn, fontSize: 12 }}>Cancel</button>
                  <button
                    type="button"
                    onClick={() => saveTxEdit(tx)}
                    disabled={txSaving || !txAmount || Number(txAmount) <= 0 || !txDate}
                    style={{ ...p.primaryBtn, fontSize: 12, padding: "6px 14px", opacity: txSaving ? 0.6 : 1 }}
                  >
                    {txSaving ? "Saving…" : "💾 Save"}
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ─── Center Detail Modal ────────────────────────────────────────────────────────

interface CenterDetailData {
  name:        string;
  centerCode:  string;
  location:    string;
  timeSlot:    string;
  daysOfWeek:  string[];
  startTime:   string;
  endTime:     string;
  status:      string;
  teacherName: string;
}

export function CenterDetailModal({ centerId, onClose }: { centerId: string; onClose: () => void }) {
  const [data, setData]       = useState<CenterDetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setError(null);
      try {
        const snap = await getDoc(doc(db, "centers", centerId));
        if (cancelled) return;
        if (!snap.exists()) { setError("Center not found."); setLoading(false); return; }
        const c = snap.data();

        let teacherName = "—";
        const teacherUid = (c.teacherUid ?? "") as string;
        if (teacherUid) {
          const tSnap = await getDoc(doc(db, "users", teacherUid));
          if (!cancelled && tSnap.exists()) {
            teacherName = getTeacherDisplayName(tSnap.data()) || "—";
          }
        }
        if (cancelled) return;

        setData({
          name:        (c.name ?? "—") as string,
          centerCode:  (c.centerCode ?? "—") as string,
          location:    (c.location ?? "—") as string,
          timeSlot:    (c.timeSlot ?? "") as string,
          daysOfWeek:  Array.isArray(c.daysOfWeek) ? (c.daysOfWeek as string[]) : [],
          startTime:   (c.startTime ?? "") as string,
          endTime:     (c.endTime ?? "") as string,
          status:      (c.status ?? "active") as string,
          teacherName,
        });
      } catch {
        if (!cancelled) setError("Failed to load center details.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => { cancelled = true; };
  }, [centerId]);

  const schedule = data
    ? data.daysOfWeek.length > 0
      ? `${data.daysOfWeek.join(", ")}${data.startTime ? ` · ${formatTimeRange12(data.startTime, data.endTime) || formatTime12(data.startTime)}` : ""}`
      : (formatTimesIn12h(data.timeSlot) || "—")
    : "—";

  return (
    <div style={{ ...modal.overlay, zIndex: 1100 }} onClick={onClose}>
      <div style={{ ...modal.box, maxWidth: 420 }} onClick={e => e.stopPropagation()}>
        <div style={modal.header}>
          <div style={modal.title}>Center Details</div>
          <button onClick={onClose} style={modal.closeBtn}>✕</button>
        </div>
        <div style={{ ...modal.body, display: "flex", flexDirection: "column" as const, gap: 8 }}>
          {loading ? (
            <div style={{ fontSize: 13, color: "#9ca3af", padding: "24px 0", textAlign: "center" as const }}>Loading…</div>
          ) : error ? (
            <div style={{ fontSize: 13, color: "#dc2626", padding: "24px 0", textAlign: "center" as const }}>{error}</div>
          ) : data && (
            <>
              <Row label="Name"     value={data.name} />
              <Row label="Code"     value={<span style={p.admChip}>{data.centerCode}</span>} />
              <Row label="Location" value={data.location} />
              <Row label="Schedule" value={schedule} />
              <Row label="Teacher"  value={data.teacherName} />
              <Row label="Status"   value={
                <span style={{ ...p.badge, ...(data.status === "active" ? { background: "#dcfce7", color: "#166534" } : { background: "#f3f4f6", color: "#6b7280" }) }}>
                  {data.status}
                </span>
              } />
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Field wrapper ─────────────────────────────────────────────────────────────

export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ display: "flex", flexDirection: "column" as const, gap: 5 }}>
      <label style={{ fontSize: 11, fontWeight: 700, color: "#374151", textTransform: "uppercase" as const, letterSpacing: "0.04em" }}>
        {label}
      </label>
      {children}
    </div>
  );
}

// ─── Batch picker ──────────────────────────────────────────────────────────────

/**
 * `batches` comes from effectiveBatches(): a centre without explicit batches
 * yields just its default "General Batch", which every student there belongs
 * to automatically (batchId stays null). Once real batches exist they replace
 * the default and the student can be placed in one of them.
 */
export function BatchSelect({ batches, value, onChange, style }: {
  batches:  CenterBatch[];
  value:    string;
  onChange: (batchId: string) => void;
  style?:   React.CSSProperties;
}) {
  const label = (b: CenterBatch) => {
    const sched = batchSchedule(b);
    return `${b.name || "Unnamed batch"}${sched ? ` · ${sched}` : ""}`;
  };
  if (batches.length === 1 && isDefaultBatchId(batches[0].id)) {
    return (
      <select value="" disabled style={{ ...p.input, ...style, color: "#6b7280" }} title="No batches defined for this centre — using the centre schedule">
        <option value="">{label(batches[0])} (centre schedule)</option>
      </select>
    );
  }
  return (
    <select value={value} onChange={e => onChange(e.target.value)} style={{ ...p.input, ...style }}>
      <option value="">— No batch —</option>
      {batches.map(b => <option key={b.id} value={b.id}>{label(b)}</option>)}
    </select>
  );
}

// ─── Page styles ───────────────────────────────────────────────────────────────

export const p: Record<string, React.CSSProperties> = {
  page:    { padding: "0 0 32px", background: "#f8fafc", minHeight: "100vh" },
  header:  { display: "flex", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap" as const, gap: 12, marginBottom: 20 },
  heading: { fontSize: 22, fontWeight: 700, color: "#111827", margin: 0 },
  subheading: { fontSize: 12, color: "#6b7280", marginTop: 3 },
  primaryBtn: { background: "#4f46e5", color: "#fff", border: "none", padding: "9px 22px", borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: "pointer" },

  card:      { background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, padding: "20px 24px", marginBottom: 16, boxShadow: "0 1px 4px rgba(0,0,0,0.05)" },
  cardHeader:{ fontSize: 14, fontWeight: 700, color: "#111827", marginBottom: 12 },
  hint:      { fontSize: 12, color: "#1d4ed8", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: 6, padding: "9px 14px", marginBottom: 16 },
  formGrid:  { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 14 },

  input: {
    padding: "8px 10px", border: "1px solid #d1d5db", borderRadius: 6,
    fontSize: 13, outline: "none", background: "#fff", color: "#111827",
    width: "100%", boxSizing: "border-box" as const,
  },

  filterBar:    { display: "flex", gap: 10, flexWrap: "wrap" as const, marginBottom: 14, alignItems: "center" },
  searchInput:  { padding: "8px 12px", border: "1px solid #d1d5db", borderRadius: 8, fontSize: 13, outline: "none", background: "#fff", color: "#111827", minWidth: 220, flex: 1, maxWidth: 300 },
  filterSelect: { padding: "8px 10px", border: "1px solid #d1d5db", borderRadius: 8, fontSize: 13, outline: "none", background: "#fff", color: "#111827", cursor: "pointer" },
  resetBtn:     { background: "#fee2e2", color: "#dc2626", border: "none", padding: "7px 14px", borderRadius: 8, fontSize: 12, fontWeight: 600, cursor: "pointer" },

  tabs:     { display: "flex", gap: 4, marginBottom: 14, background: "#fff", borderRadius: 8, padding: 4, border: "1px solid #e5e7eb", boxShadow: "0 1px 3px rgba(0,0,0,0.04)" },
  tab:      { flex: 1, padding: "8px 0", border: "none", background: "transparent", fontSize: 13, fontWeight: 500, color: "#6b7280", cursor: "pointer", borderRadius: 6, textAlign: "center" as const },
  tabActive:{ background: "#ede9fe", color: "#6d28d9", fontWeight: 700 },
  tabBadge: { display: "inline-flex", alignItems: "center", justifyContent: "center", background: "#dc2626", color: "#fff", borderRadius: 99, fontSize: 10, fontWeight: 700, padding: "1px 6px", marginLeft: 6 },

  deactivationBadge: {
    background: "#fef3c7", color: "#d97706", border: "1px solid #fde68a",
    borderRadius: 8, padding: "7px 14px", fontSize: 12, fontWeight: 600, cursor: "pointer",
  },

  tableWrap: { background: "#fff", border: "1px solid #e5e7eb", borderRadius: 16, overflow: "auto", boxShadow: "0 1px 2px rgba(16,24,40,0.04), 0 4px 16px rgba(16,24,40,0.05)" },
  table:     { width: "100%", minWidth: 760, borderCollapse: "collapse" as const },
  th: {
    padding: "12px 14px", textAlign: "left" as const, fontSize: 11, fontWeight: 600,
    color: "#64748b", textTransform: "uppercase" as const, letterSpacing: "0.06em",
    borderBottom: "1px solid #eef2f6", whiteSpace: "nowrap" as const, background: "#f8fafc",
  },
  td: { padding: "12px 14px", fontSize: 13.5, color: "#0f172a", borderBottom: "1px solid #f1f5f9", verticalAlign: "middle" as const },
  expandChevron: { display: "inline-block", fontSize: 13, color: "#9ca3af", width: 12, textAlign: "center" as const },
  tdDetail: { padding: "4px 14px 16px", background: "#f8fafc", borderBottom: "1px solid #e5e7eb", cursor: "default" as const },
  detailGrid: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: "12px 24px" },
  detailLabel: { fontSize: 10.5, fontWeight: 700, textTransform: "uppercase" as const, letterSpacing: "0.04em", color: "#9ca3af", marginBottom: 3 },
  detailValue: { fontSize: 13.5, color: "#111827" },

  badge: { display: "inline-block", padding: "3px 10px", borderRadius: 99, fontSize: 12, fontWeight: 600, whiteSpace: "nowrap" as const },
  idChip:  { display: "inline-block", fontFamily: "monospace", fontSize: 11, fontWeight: 700, background: "#dbeafe", color: "#1e40af", padding: "2px 6px", borderRadius: 4 },
  admChip: { display: "inline-block", fontFamily: "monospace", fontSize: 11, fontWeight: 600, background: "#fef9c3", color: "#92400e", padding: "2px 6px", borderRadius: 4 },

  editBtn:     { background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a", borderRadius: 5, padding: "4px 10px", fontSize: 11, fontWeight: 600, cursor: "pointer" },
  deactBtn:    { background: "#fee2e2", color: "#dc2626", border: "1px solid #fca5a5", borderRadius: 5, padding: "4px 10px", fontSize: 11, fontWeight: 600, cursor: "pointer" },
  syllabusBtn: { background: "#ede9fe", color: "#6d28d9", borderRadius: 5, padding: "4px 10px", fontSize: 11, fontWeight: 600, textDecoration: "none", display: "inline-block" },
  clearBtn:    { background: "#fff7ed", color: "#c2410c", border: "1px solid #fed7aa", borderRadius: 5, padding: "4px 10px", fontSize: 11, fontWeight: 600, cursor: "pointer" },
  deleteBtn:   { background: "#fef2f2", color: "#991b1b", border: "1px solid #fecaca", borderRadius: 5, padding: "4px 10px", fontSize: 11, fontWeight: 600, cursor: "pointer" },

  moreBtn:     { background: "#fff", color: "#374151", border: "1px solid #e2e8f0", borderRadius: 8, width: 30, height: 30, fontSize: 14, fontWeight: 700, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", lineHeight: 1 },
  menuPanel:   { position: "absolute" as const, bottom: "calc(100% + 6px)", left: 0, background: "#fff", border: "1px solid #e5e7eb", borderRadius: 10, boxShadow: "0 12px 32px rgba(0,0,0,0.16)", minWidth: 180, overflow: "hidden", zIndex: 10 },
  menuItem:    { display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "9px 14px", fontSize: 13, fontWeight: 500, color: "#111827", background: "none", border: "none", textAlign: "left" as const, cursor: "pointer", textDecoration: "none", boxSizing: "border-box" as const },
  menuItemDanger: { color: "#dc2626" },
};

// ─── Modal styles ──────────────────────────────────────────────────────────────

export const modal: Record<string, React.CSSProperties> = {
  overlay:  { position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 },
  box:      { background: "#fff", borderRadius: 16, width: "100%", maxWidth: 680, maxHeight: "90vh", display: "flex", flexDirection: "column" as const, boxShadow: "0 20px 60px rgba(0,0,0,0.2)", overflow: "hidden" },
  header:   { display: "flex", alignItems: "flex-start", justifyContent: "space-between", padding: "20px 24px", borderBottom: "1px solid #e5e7eb", flexShrink: 0 },
  title:    { fontSize: 17, fontWeight: 700, color: "#111827" },
  subtitle: { fontSize: 12, color: "#6b7280", marginTop: 4 },
  closeBtn: { background: "none", border: "none", fontSize: 18, cursor: "pointer", color: "#9ca3af", lineHeight: 1, padding: 4 },
  body:     { padding: "20px 24px", overflowY: "auto" as const, flex: 1 },
  footer:   { padding: "16px 24px", borderTop: "1px solid #e5e7eb", display: "flex", justifyContent: "flex-end", gap: 10, flexShrink: 0, background: "#f9fafb" },
  cancelBtn:{ background: "#f3f4f6", color: "#374151", border: "1px solid #d1d5db", padding: "8px 18px", borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: "pointer" },
  errorBanner: { background: "#fee2e2", color: "#dc2626", border: "1px solid #fca5a5", borderRadius: 6, padding: "9px 14px", marginBottom: 14, fontSize: 13 },
  sectionLabel: { fontSize: 10, fontWeight: 700, color: "#9ca3af", textTransform: "uppercase" as const, letterSpacing: "0.06em", marginBottom: 12, marginTop: 8 },
  grid: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 14, marginBottom: 16 },
};
