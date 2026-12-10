"use client";

import { useState, useEffect, useCallback, useMemo, Suspense, Fragment } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  arrayUnion,
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  updateDoc,
  where,
} from "firebase/firestore";
import { db } from "@/services/firebase/firebase";
import ProtectedRoute from "@/components/layout/ProtectedRoute";
import { ROLES, CENTER_STATUS } from "@/config/constants";
import { useAuthContext } from "@/features/auth/AuthContext";
import { useCentreAccess } from "@/hooks/useCentreAccess";
import { useWing } from "@/hooks/useWing";
import { inWing, teachingWings, wingOf, WING_SHORT } from "@/lib/wing";
import {
  getAttendanceByCentreDate,
  saveCentreAttendance,
  saveExtraClass,
  getExtraClassesByCentre,
} from "@/services/attendance/attendance.service";
import type { AttendanceStatus, ExtraClass } from "@/services/attendance/attendance.service";
import {
  getLessonsForStudent,
  getProgressByStudent,
  calcOverallPercent,
  calcLessonPercent,
  addAttempt,
  markItemCompleted,
  isItemUnlocked,
} from "@/services/lesson/lesson.service";
import type { Center } from "@/types";
import type { StudentUser } from "@/types";
import { isTeacher } from "@/types";
import { courseLabel } from "@/lib/course";
import type { Lesson, LessonItem, StudentLessonProgress } from "@/types/lesson";
import type { Role, ScreeningResult } from "@/types";
import { getScreeningByStudent } from "@/services/screening/screening.service";
import { DiagnosticCard } from "@/components/DiagnosticCard";
import { StudentSyllabusContent } from "../student-syllabus/[studentId]/_shared";
import { isCurrentlyActiveStudent } from "@/lib/activeStudents";
import { classMarkState } from "@/lib/attendanceStatus";
import { isSplitCentre, studentUnitKey } from "@/lib/batchUnits";
import { NotificationList, useMyNotifications } from "@/components/notifications/NotificationBell";
import WeeklyScheduleModal, { type WeeklyClass } from "@/components/teacher/WeeklyScheduleModal";
import { normAdmNo } from "@/lib/dedup";
import { chargedAmountOf, discountAmountOf, waivedAmountOf } from "@/lib/feeWaiver";
import { isScholarshipCovered } from "@/lib/scholarship";
import { computeDueSettlements, isSettlingPayment } from "@/services/finance/finance.service";
import type { Transaction } from "@/types/finance";
import { breakEndDate, effectiveBreakEnd, fmtBreakDate, todayYmd, type BreakMonths } from "@/lib/studentBreak";
import { endStudentBreak, startStudentBreak } from "@/services/student/break.service";

// ─── Local types ──────────────────────────────────────────────────────────────

interface StudentRow {
  uid:          string;
  name:         string;
  instrument:   string;
  status:       string;
  centerId:     string;
  classType?:   string;  // "group" | "personal" — present on personal student rows
  hasScreening: boolean;
  /** Monthly fee from the student record (0 = not set). */
  monthlyFee?:  number;
  /** Set while on break (end = own end date, capped at 3 months). */
  breakStartDate?: string | null;
  breakEndDate?:   string | null;
}


interface StudentProgress {
  uid:        string;
  name:       string;
  instrument: string;
  pct:        number;
  balance:    number;
  status:     string;
}

interface WeekDay {
  date:    string;   // YYYY-MM-DD
  label:   string;   // "Mon"
  pct:     number | null;
}

interface DashboardInsights {
  teacherScore:      number;
  scoreChange:       number;   // vs last week average
  weeklyTrend:       WeekDay[];
  studentProgress:   StudentProgress[];
  presentCount:      number;
  absentCount:       number;
  pendingFeeCount:   number;
  deactivationCount: number;
}

type View =
  | { type: "overview" }
  | { type: "attendance"; centreId: string; daysOfWeek: string[] }
  | { type: "students" }
  | { type: "progress"; student: StudentRow; from: "overview" | "students" };

// ─── Page shell ───────────────────────────────────────────────────────────────

export default function TeacherDashboardPage() {
  return (
    <ProtectedRoute allowedRoles={[ROLES.TEACHER, ROLES.ADMIN, ROLES.SUPER_ADMIN, ROLES.DIRECTOR, ROLES.CHIEF_TEACHER]}>
      <Suspense fallback={<div style={{ padding: "60px 0", textAlign: "center", color: "#9ca3af" }}>Loading…</div>}>
        <TeacherDashboardContent />
      </Suspense>
    </ProtectedRoute>
  );
}

// ─── Main content ─────────────────────────────────────────────────────────────

function TeacherDashboardContent() {
  const { user } = useAuthContext();
  const { isTeacherRole } = useCentreAccess();
  const { wing } = useWing();
  const router       = useRouter();
  const searchParams = useSearchParams();

  const centreIdParam = searchParams.get("centerId") ?? "";
  const tabParam      = (searchParams.get("tab") ?? "attendance") as "attendance" | "students" | "progress";

  const centerIdsKey: string = user && isTeacher(user) ? user.centerIds.join(",") : "";
  const centerIds: string[]  = useMemo(
    () => centerIdsKey ? centerIdsKey.split(",") : [],
    [centerIdsKey],
  );

  const realToday = useMemo(() => new Date().toISOString().slice(0, 10), []);
  // Day shown on the Faculty Suite (‹ › in the hero). Defaults to today; earlier
  // days show that day's classes and whether attendance was marked.
  const [viewDate, setViewDate] = useState(realToday);
  const today = viewDate;
  const isViewToday = viewDate === realToday;
  const shiftViewDate = (n: number) => {
    const d = new Date(viewDate + "T00:00:00");
    d.setDate(d.getDate() + n);
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    setViewDate(iso > realToday ? realToday : iso);
  };

  // ── State ─────────────────────────────────────────────────────────────────
  // myCentres: the teacher's centres in every wing they teach in (Today's
  // Classes, centre workspace). centers: just the active wing (stats, lists).
  const [myCentres,        setMyCentres]        = useState<Center[]>([]);
  const centers = useMemo(() => myCentres.filter(c => inWing(c, wing)), [myCentres, wing]);
  const wingsKey = (isTeacherRole ? teachingWings(user, wing) : [wing]).join(",");
  const multiWing = wingsKey.includes(",");
  const [centreLoading,    setCentreLoading]    = useState(true);
  const [markedCentreIds,  setMarkedCentreIds]  = useState<Set<string>>(new Set());

  // Centre-workspace state (loaded when centreIdParam is set)
  const [students,         setStudents]         = useState<StudentRow[]>([]);
  const [attendancePct,    setAttendancePct]    = useState<number | null>(null);
  const [lowProgressCount, setLowProgressCount] = useState<number | null>(null);
  const [centerDataLoading,setCenterDataLoading]= useState(false);
  const [insights,         setInsights]         = useState<DashboardInsights | null>(null);

  // Progress detail
  const [progressStudent, setProgressStudent]   = useState<StudentRow | null>(null);
  const [progressFrom,    setProgressFrom]      = useState<"students" | "overview">("overview");
  // Students tab: the student whose profile is open (null = the list).
  const [profileStudent,  setProfileStudent]    = useState<StudentRow | null>(null);
  // Centre opened from the overview as a pop-up (stays on /dashboard/teacher).
  // A ?centerId= URL still opens the full-page workspace.
  const [popup, setPopup] = useState<{ centreId: string; tab: "attendance" | "students" | "progress" } | null>(null);
  const activeCentreId = centreIdParam || popup?.centreId || "";
  const activeTab      = centreIdParam ? tabParam : (popup?.tab ?? "attendance");

  // Panel toggles
  const [showPending,       setShowPending]       = useState(false);
  const [showNotifications, setShowNotifications] = useState(false);
  // Follow-ups from the Founder Suite (e.g. "attendance not marked").
  const myNotifications = useMyNotifications();

  // Overview stats
  interface OverviewStats {
    totalStudents:    number;
    attendedThisWeek: number;
    weeklyClassAvg:   number;
    noSyllabus:       number;
    /** Active students behind "Total Students" — listed in its modal. */
    students:         { uid: string; centerId: string; name: string; admissionNo: string }[];
    /** Per-centre group sessions this week — the "Weekly Class Avg" breakdown. */
    perCentre:        { centerId: string; sessions: number; avgPresent: number; presentStudents: number }[];
  }
  const [overviewStats, setOverviewStats] = useState<OverviewStats | null>(null);
  const [statsLoading,  setStatsLoading]  = useState(false);
  const [statModal,     setStatModal]     = useState<"students" | "classAvg" | null>(null);
  const [showWeek,      setShowWeek]      = useState(false);

  // ── Load assigned centres (live) ─────────────────────────────────────────
  // Listens to the centres collection so an assignment made on the Enrollments
  // page shows up here without a reload. A teacher's centres are the active ones
  // where they are the centre teacher, a batch teacher, or listed in their own
  // centerIds — the centre doc is the source of truth, centerIds can lag behind.
  // A teacher gets every wing they teach in (tagged per card); other roles only
  // the active wing. Stats below still use the active wing's `centers`.
  useEffect(() => {
    if (!user) return;
    setCentreLoading(true);
    setMyCentres([]);
    const uid = user.uid;
    const healed = new Set<string>();
    const wings = wingsKey.split(",");
    const unsub = onSnapshot(collection(db, "centers"), snap => {
      const active = snap.docs
        .map(d => ({ id: d.id, ...d.data() } as Center))
        .filter(c => wings.includes(wingOf(c)))
        .filter(c => String(c.status ?? CENTER_STATUS.ACTIVE).toLowerCase() === CENTER_STATUS.ACTIVE);
      const mine = isTeacherRole
        ? active.filter(c => isAssignedTeacher(c, uid) || centerIds.includes(c.id))
        : active;
      mine.sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
      setMyCentres(mine);
      setCentreLoading(false);

      // Self-heal: add centres assigned on the centre doc but missing from the
      // teacher's centerIds, so centre-access checks on other pages allow them.
      if (isTeacherRole) {
        const missing = mine.map(c => c.id).filter(id => !centerIds.includes(id) && !healed.has(id));
        if (missing.length > 0) {
          missing.forEach(id => healed.add(id));
          updateDoc(doc(db, "users", uid), { centerIds: arrayUnion(...missing) })
            .catch(err => console.warn("Failed to sync teacher centerIds:", err));
        }
      }
    }, err => {
      console.error("Failed to load centers:", err);
      setCentreLoading(false);
    });
    return unsub;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid, centerIdsKey, isTeacherRole, wingsKey]);

  // A centre workspace from another wing (e.g. open when the wing was switched)
  // is out of scope — fall back to this wing's Faculty Suite overview.
  useEffect(() => {
    if (centreLoading || !centreIdParam) return;
    if (!myCentres.some(c => c.id === centreIdParam)) router.replace("/dashboard/teacher");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [centreLoading, centreIdParam, myCentres]);

  // Stable key of the assigned centre ids — the snapshot above re-emits on any
  // centre edit, but attendance/stats only need refetching when the set changes.
  const assignedIdsKey = useMemo(() => myCentres.map(c => c.id).join(","), [myCentres]);

  useEffect(() => {
    const cIds = assignedIdsKey ? assignedIdsKey.split(",") : [];
    if (cIds.length === 0) { setMarkedCentreIds(new Set()); return; }
    let cancelled = false;
    (async () => {
      try {
        const marked = await fetchMarkedCentreIds(cIds, today, myCentres);
        if (!cancelled) setMarkedCentreIds(marked);
      } catch (err) {
        console.error("Failed to load today attendance:", err);
      }
    })();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assignedIdsKey, today]);

  // Today's Classes: assigned centres with a class (the teacher's own batches,
  // or the centre schedule) on today's weekday. Every other centre is reached
  // through My Classes (/dashboard/my-classes).
  const slotUid = isTeacherRole ? (user?.uid ?? null) : null;
  // A centre with 2+ batches gives one class per batch (lib/batchUnits) — the
  // teacher's own batches there, else all of them.
  type TodayClass = { key: string; centre: Center; batchId: string | null; batchName: string; times: string[] };
  const todayCentres = useMemo<TodayClass[]>(() => {
    const dayNum = new Date(viewDate + "T00:00:00").getDay();
    return myCentres.flatMap((c): TodayClass[] => {
      if (isSplitCentre(c)) {
        const batches = c.batches ?? [];
        const mine = slotUid ? batches.filter(b => (b.teacherUid || c.teacherUid) === slotUid) : [];
        return (mine.length > 0 ? mine : batches)
          .filter(b => (b.daysOfWeek ?? []).some(d => DAY_MAP[d.toLowerCase().slice(0, 3)] === dayNum))
          .map(b => ({ key: `${c.id}|${b.id}`, centre: c, batchId: b.id, batchName: b.name,
            times: b.startTime && b.endTime ? [`${b.startTime}–${b.endTime}`] : [] }));
      }
      const times = classSlots(c, slotUid).filter(sl => sl.days.includes(dayNum)).map(sl => sl.time);
      return times.length > 0 ? [{ key: c.id, centre: c, batchId: null, batchName: "", times: times.filter(Boolean) }] : [];
    });
  }, [myCentres, slotUid, viewDate]);
  // Weekly Schedule pop-up: every recurring class of the teacher, with the
  // active-student count where the overview has it (the active wing).
  const weeklyClasses = useMemo<WeeklyClass[]>(() => {
    const counts = new Map<string, number>();
    overviewStats?.students.forEach(st => counts.set(st.centerId, (counts.get(st.centerId) ?? 0) + 1));
    const timeOnly = (t: string) => (t.match(/\d{1,2}:\d{2}.*$/)?.[0] ?? "").trim();
    return myCentres.flatMap((c): WeeklyClass[] => {
      const w = wingOf(c);
      const base = {
        centreId: c.id, centreName: c.name,
        wingLabel: multiWing ? WING_SHORT[w] : undefined,
        wingTone: (w === "school_of_music" ? "som" : "rol") as "som" | "rol",
        studentCount: inWing(c, wing) && overviewStats ? (counts.get(c.id) ?? 0) : null,
      };
      if (isSplitCentre(c)) {
        const batches = c.batches ?? [];
        const mine = slotUid ? batches.filter(b => (b.teacherUid || c.teacherUid) === slotUid) : [];
        return (mine.length > 0 ? mine : batches).map(b => ({
          ...base, key: `${c.id}|${b.id}`, batchName: b.name, studentCount: null,
          days: (b.daysOfWeek ?? []).map(d => DAY_MAP[d.toLowerCase().slice(0, 3)]).filter(n => n !== undefined),
          time: b.startTime && b.endTime ? `${b.startTime}–${b.endTime}` : "",
        }));
      }
      return classSlots(c, slotUid).filter(sl => sl.days.length > 0)
        .map((sl, i) => ({ ...base, key: `${c.id}#${i}`, days: sl.days, time: timeOnly(sl.time) }));
    });
  }, [myCentres, slotUid, overviewStats, multiWing, wing]);
  // Centres whose class today was cancelled ("Cancel class" note) — not pending.
  const [cancelledToday, setCancelledToday] = useState<Set<string>>(new Set());
  useEffect(() => {
    let off = false;
    getDocs(query(collection(db, "class_cancellations"), where("date", "==", today)))
      .then(snap => { if (!off) setCancelledToday(new Set(snap.docs.map(d => String(d.data().centerId ?? "")))); })
      .catch(() => {});
    return () => { off = true; };
  }, [today, assignedIdsKey]);
  const isTodayPending = (t: TodayClass) =>
    !cancelledToday.has(t.centre.id) && !markedCentreIds.has(t.key) && (!isViewToday || classHasEnded(t.times[t.times.length - 1] ?? t.centre.timeSlot ?? ""));
  /** A batch class opens in My Classes (its own roster); a whole centre opens its workspace. */
  const openClass = (t: TodayClass, tab: "attendance" | "students" | "progress" = "attendance") => {
    if (t.batchId) router.push(`/dashboard/my-classes?centerId=${encodeURIComponent(t.centre.id)}&batchId=${encodeURIComponent(t.batchId)}`);
    else goToCentre(t.centre.id, tab);
  };

  // ── Load centre workspace data when centreIdParam changes ────────────────
  const loadCenterData = useCallback(async (centerId: string) => {
    if (!centerId || !user) return;
    setStudents([]);
    setAttendancePct(null);
    setLowProgressCount(null);
    setInsights(null);
    setCenterDataLoading(true);
    try {
      const studentSnap = await getDocs(query(
        collection(db, "users"),
        where("role",     "==", "student"),
        where("centerId", "==", centerId),
      ));
      const rows: StudentRow[] = studentSnap.docs
        .filter(d => {
          const u = d.data();
          if (u.centerId && u.centerId !== centerId) return false;
          // Same "active" as the centre modal (active / Confirm + admission number).
          return u.role === "student" && (isCurrentlyActiveStudent(u) || u.status === "on_break");
        })
        .map(d => {
          const u = d.data();
          return {
            uid:          d.id,
            name:         (u.displayName ?? u.name ?? "—") as string,
            instrument:   courseLabel(u) || "—",   // course title, else instrument
            status:       ((u.status ?? u.studentStatus ?? "active") as string),
            centerId:     (u.centerId ?? "") as string,
            hasScreening: !!u.screening,
            monthlyFee:   Number(u.monthlyFee ?? 0) || 0,
            ...(u.status === "on_break" ? {
              breakStartDate: (u.breakStartDate ?? null) as string | null,
              breakEndDate:   effectiveBreakEnd(u),
            } : {}),
          };
        });
      setStudents(rows);

      const allTodayRecs = await getAttendanceByCentreDate(centerId, today);
      const todayRecs    = allTodayRecs.filter(r =>
        (r as unknown as Record<string,unknown>).centerId === centerId
      );
      const presentCnt = todayRecs.filter(r => r.status === "present").length;
      const absentCnt  = todayRecs.filter(r => r.status === "absent").length;
      const todayPct   = rows.length > 0 ? Math.round((presentCnt / rows.length) * 100) : null;
      setAttendancePct(todayPct);

      const progressList: StudentProgress[] = await Promise.all(
        rows.map(async st => {
          try {
            const [prog, { lessons }, txSnap] = await Promise.all([
              getProgressByStudent(st.uid),
              getLessonsForStudent(st.uid),
              getDocs(query(collection(db, "transactions"), where("studentUid", "==", st.uid))),
            ]);
            const allItems = lessons.flatMap(l => l.items);
            const pm: Record<string, StudentLessonProgress> = {};
            prog.forEach(p => { pm[p.itemId] = p; });
            const pct = calcOverallPercent(allItems, pm);
            let balance = 0;
            txSnap.docs.forEach(d => {
              const tx = d.data() as Record<string, unknown>;
              if (tx.method === "auto-monthly" || tx.method === "auto") return;
              const type = (tx.type as string) ?? "";
              balance += type === "fee_due" ? chargedAmountOf(tx) : type === "charge" ? Number(tx.amount ?? 0) : -Number(tx.amount ?? 0);
            });
            return { uid: st.uid, name: st.name, instrument: st.instrument, pct, balance, status: st.status };
          } catch {
            return { uid: st.uid, name: st.name, instrument: st.instrument, pct: 0, balance: 0, status: st.status };
          }
        }),
      );
      setLowProgressCount(progressList.filter(p => p.pct < 40).length);

      const allAttSnap = await getDocs(
        query(collection(db, "attendance"), where("centerId", "==", centerId)),
      );
      const allAttRecs = allAttSnap.docs.map(d => d.data() as { date?: string; status?: string });
      const weekDays: WeekDay[] = Array.from({ length: 7 }, (_, i) => {
        const d = new Date(); d.setDate(d.getDate() - (6 - i));
        const iso = d.toISOString().slice(0, 10);
        const recs = allAttRecs.filter(r => r.date === iso);
        const prs  = recs.filter(r => r.status === "present").length;
        return { date: iso, label: d.toLocaleDateString("en-IN", { weekday: "short" }), pct: recs.length > 0 ? Math.round((prs / recs.length) * 100) : null };
      });

      const pendingFeeCount    = progressList.filter(p => p.balance > 0).length;
      const deactivationCount  = studentSnap.docs.filter(d => {
        const st = (d.data().status ?? d.data().studentStatus ?? "") as string;
        return st === "deactivation_requested";
      }).length;

      const attScore    = todayPct ?? 0;
      const avgPct      = progressList.length > 0 ? progressList.reduce((s, p) => s + p.pct, 0) / progressList.length : 0;
      const consistency = Math.round((weekDays.filter(d => d.pct !== null).length / 7) * 100);
      const teacherScore = Math.round(attScore * 0.4 + avgPct * 0.4 + consistency * 0.2);
      const prevAvg      = weekDays.slice(0, 6).reduce((s, d) => s + (d.pct ?? 0), 0) / 6;

      setInsights({
        teacherScore, scoreChange: Math.round(attScore - prevAvg), weeklyTrend: weekDays,
        studentProgress: progressList, presentCount: presentCnt, absentCount: absentCnt,
        pendingFeeCount, deactivationCount,
      });
    } catch (err) {
      console.error("loadCenterData error:", err);
    } finally {
      setCenterDataLoading(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid, today]);

  useEffect(() => {
    if (activeCentreId) loadCenterData(activeCentreId);
  }, [activeCentreId, loadCenterData]);

  // Re-fetch markedCentreIds when navigating back to the overview
  useEffect(() => {
    if (centreIdParam || popup || myCentres.length === 0) return;
    const cIds = myCentres.map(c => c.id).filter(Boolean);
    if (cIds.length === 0) return;
    (async () => {
      try {
        setMarkedCentreIds(await fetchMarkedCentreIds(cIds, today, myCentres));
      } catch (err) {
        console.error("Failed to refresh today attendance:", err);
      }
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [centreIdParam, !!popup]);

  // ── Overview stats (total students, attended this week, no syllabus) ────────
  useEffect(() => {
    if (centreIdParam || centreLoading) return;
    const cIds = assignedIdsKey ? assignedIdsKey.split(",") : [];
    // No centres in this wing → zeroed stats, never the previous wing's numbers.
    if (cIds.length === 0) {
      setOverviewStats({ totalStudents: 0, attendedThisWeek: 0, weeklyClassAvg: 0, noSyllabus: 0, students: [], perCentre: [] });
      setStatsLoading(false);
      return;
    }
    let cancelled = false;
    setStatsLoading(true);
    setOverviewStats(null);
    (async () => {
      try {
        // 1. All active students across all centres
        const studentSnaps = await Promise.all(
          cIds.map(cId => getDocs(query(
            collection(db, "users"),
            where("role",     "==", "student"),
            where("centerId", "==", cId),
          )))
        );
        // Same active rule as the Center Suite / centre cards: active status +
        // admission no. + an active centre; duplicate records count once.
        const activeCentreIds = new Set(centers.filter(c => c.status === "active").map(c => c.id));
        const allStudents: OverviewStats["students"] = [];
        const seen = new Set<string>();
        studentSnaps.forEach(snap =>
          snap.docs.forEach(d => {
            const u = d.data();
            if (!isCurrentlyActiveStudent(u, activeCentreIds)) return;
            const key = `${u.centerId}|${normAdmNo(u.admissionNo ?? u.admissionNumber)}`;
            if (seen.has(key)) return;
            seen.add(key);
            allStudents.push({
              uid: d.id, centerId: u.centerId as string,
              name: String(u.displayName ?? u.name ?? "—"),
              admissionNo: String(u.admissionNo ?? u.admissionNumber ?? ""),
            });
          })
        );

        // 2. This week's dates (last 7 days including today)
        const weekDates: string[] = Array.from({ length: 7 }, (_, i) => {
          const d = new Date(); d.setDate(d.getDate() - (6 - i));
          return d.toISOString().slice(0, 10);
        });

        // 3. Weekly attendance stats — group-class records only:
        //    • attendedThisWeek: distinct students marked present at least once this week
        //    • weeklyClassAvg:   avg present count per session per centre
        const presentUids = new Set<string>();
        let weeklyAvgSum = 0;
        let centresWithSessions = 0;
        const perCentre: OverviewStats["perCentre"] = [];
        await Promise.all(
          cIds.map(async cId => {
            const snap = await getDocs(query(
              collection(db, "attendance"),
              where("centerId", "==", cId),
              where("date",     "in",  weekDates),
            ));
            const docs = snap.docs.map(d => d.data() as { date: string; status: string; classType?: string; studentUid?: string });
            const groupDocs = docs.filter(d => (d.classType ?? "group") !== "personal");
            if (groupDocs.length === 0) return;
            const byDate: Record<string, number> = {};
            groupDocs.forEach(d => {
              if (d.status === "present") {
                if (d.studentUid) presentUids.add(d.studentUid);
                byDate[d.date] = (byDate[d.date] ?? 0) + 1;
              }
            });
            const sessionDates = Object.keys(byDate);
            if (sessionDates.length === 0) return;
            const avgPresent = sessionDates.reduce((s, dt) => s + byDate[dt], 0) / sessionDates.length;
            weeklyAvgSum += avgPresent;
            centresWithSessions++;
            perCentre.push({
              centerId: cId, sessions: sessionDates.length, avgPresent: Math.round(avgPresent * 10) / 10,
              presentStudents: new Set(groupDocs.filter(d => d.status === "present" && d.studentUid).map(d => d.studentUid)).size,
            });
          })
        );
        const attendedThisWeek = presentUids.size;
        const weeklyClassAvg = centresWithSessions > 0 ? Math.round(weeklyAvgSum / centresWithSessions) : 0;

        // 4. Centres that have at least one centre-wide lesson → students there have a syllabus
        const centersWithLessons = new Set<string>();
        for (let i = 0; i < cIds.length; i += 10) {
          const batch   = cIds.slice(i, i + 10);
          const lesSnap = await getDocs(query(
            collection(db, "lessons"),
            where("centerId", "in", batch),
          ));
          lesSnap.docs.forEach(d => {
            const cid = d.data().centerId as string | undefined;
            if (cid) centersWithLessons.add(cid);
          });
        }

        // Students in centres without centre-level lessons: check student-specific lessons
        const possiblyNoSyllabus = allStudents.filter(st => !centersWithLessons.has(st.centerId));
        const studentSpecificIds = new Set<string>();
        for (let i = 0; i < possiblyNoSyllabus.length; i += 10) {
          const batch   = possiblyNoSyllabus.slice(i, i + 10).map(s => s.uid);
          const lesSnap = await getDocs(query(
            collection(db, "lessons"),
            where("studentId", "in", batch),
          ));
          lesSnap.docs.forEach(d => {
            const sid = d.data().studentId as string | undefined;
            if (sid) studentSpecificIds.add(sid);
          });
        }
        const noSyllabus = possiblyNoSyllabus.filter(st => !studentSpecificIds.has(st.uid)).length;

        if (cancelled) return;   // wing/centres changed mid-load — a newer run owns the stats
        setOverviewStats({ totalStudents: allStudents.length, attendedThisWeek, weeklyClassAvg, noSyllabus, students: allStudents, perCentre });
      } catch (err) {
        console.error("Failed to load overview stats:", err);
      } finally {
        if (!cancelled) setStatsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [centreIdParam, assignedIdsKey, centreLoading]);

  // ── Navigation helpers ────────────────────────────────────────────────────
  function goToCentre(id: string, tab: "attendance" | "students" | "progress" = "attendance") {
    setProgressStudent(null);
    setProfileStudent(null);
    setPopup({ centreId: id, tab });
  }
  function goToTab(tab: "attendance" | "students" | "progress") {
    if (centreIdParam) router.push(`/dashboard/teacher?centerId=${centreIdParam}&tab=${tab}`);
    else setPopup(p => (p ? { ...p, tab } : p));
  }
  function goToFacultySuite() {
    if (popup) { setPopup(null); setProgressStudent(null); return; }
    router.push("/dashboard/teacher");
  }

  // ── Guards ────────────────────────────────────────────────────────────────
  if (centreLoading) return <div style={s.center}>Loading Faculty Suite…</div>;

  // ── Derive selected centre object ─────────────────────────────────────────
  const selectedCentreObj = myCentres.find(c => c.id === centreIdParam) ?? null;

  // Tabs + content for one centre — the full-page workspace and the pop-up share it.
  const renderWorkspaceBody = (cid: string, daysOfWeek: string[], showTabs = true) => (
    <>
      {showTabs && <div style={s.tabBar}>
        {(["attendance","students","progress"] as const).map(tab => (
          <button key={tab} style={{ ...s.tab, ...(activeTab === tab ? s.tabActive : {}) }}
            onClick={() => { setProgressStudent(null); setProfileStudent(null); goToTab(tab); }}>
            {tab === "attendance" ? "Attendance" : tab === "students" ? "Students" : "Progress"}
          </button>
        ))}
      </div>}
      {centerDataLoading ? (
        <div style={s.center}>Loading…</div>
      ) : activeTab === "attendance" ? (
        <AttendanceGridView
          centreId={cid}
          daysOfWeek={daysOfWeek}
          students={students}
          markedBy={user?.uid ?? ""}
          onDone={() => loadCenterData(cid)}
        />
      ) : progressStudent ? (
        <>
          <button style={s.backBtn} onClick={() => setProgressStudent(null)}>
            ← Back to {progressFrom === "students" ? "Students" : "Progress"}
          </button>
          <ProgressView student={progressStudent} teacherUid={user?.uid ?? ""} teacherRole={(user?.role ?? ROLES.TEACHER) as Role} />
        </>
      ) : activeTab === "students" && profileStudent ? (
        <StudentProfilePanel
          student={profileStudent}
          centreName={myCentres.find(c => c.id === cid)?.name ?? ""}
          progressPct={insights?.studentProgress.find(p => p.uid === profileStudent.uid)?.pct ?? null}
          onBack={() => setProfileStudent(null)}
          onViewProgress={() => { setProgressStudent(profileStudent); setProgressFrom("students"); }}
        />
      ) : activeTab === "students" ? (
        <StudentsView
          students={students}
          teacherUid={user?.uid ?? ""}
          showProgress={false}
          onOpenProfile={setProfileStudent}
          onViewProgress={st => { setProgressStudent(st); setProgressFrom("students"); }}
        />
      ) : (
        <ProgressOverview
          rows={insights?.studentProgress ?? []}
          students={students}
          loading={!insights}
          onOpen={uid => {
            const st = students.find(x => x.uid === uid);
            if (st) { setProgressStudent(st); setProgressFrom("overview"); }
          }}
        />
      )}
    </>
  );

  // ── Centre Workspace (full page — only via a ?centerId= URL) ──────────────
  if (centreIdParam && selectedCentreObj) {
    const daysOfWeek = classDayNames(selectedCentreObj, slotUid);

    return (
      <div style={s.page}>
        {/* Breadcrumb back */}
        <button style={s.backBtn} onClick={goToFacultySuite}>← Faculty Suite</button>

        {/* Centre header */}
        <div style={{ display:"flex", alignItems:"center", justifyContent:"space-between", marginBottom:16, flexWrap:"wrap", gap:8 }}>
          <div>
            <div style={{ fontSize:20, fontWeight:800, color:"#111" }}>{selectedCentreObj.name}</div>
            <div style={{ fontSize:12, color:"#9ca3af", marginTop:2 }}>{selectedCentreObj.timeSlot}</div>
          </div>
          <span style={{ fontSize:12, color:"#6b7280", background:"#f3f4f6", borderRadius:8, padding:"4px 12px" }}>
            {today}
          </span>
        </div>

        {renderWorkspaceBody(centreIdParam, daysOfWeek)}
      </div>
    );
  }

  // ── Faculty Suite Overview (no centreIdParam) ─────────────────────────────
  return (
    <div style={s.page}>
      {/* Hero — greeting; day picker + big class count on the right */}
      {(() => {
        const heroArrow = (off: boolean): React.CSSProperties => ({
          width: 30, height: 30, borderRadius: 999, border: "1px solid rgba(255,255,255,0.35)",
          background: "rgba(255,255,255,0.12)", color: "#fff", fontSize: 18, lineHeight: 1, fontWeight: 700,
          cursor: off ? "default" : "pointer", opacity: off ? 0.35 : 1, fontFamily: "inherit",
          display: "inline-flex", alignItems: "center", justifyContent: "center", padding: 0,
        });
        return (
          <div style={{
            position: "relative", overflow: "hidden",
            background: "linear-gradient(120deg, #312e81 0%, #4338ca 45%, #6d28d9 100%)",
            borderRadius: 16, padding: "22px 26px", marginBottom: 18,
            boxShadow: "0 10px 30px -12px rgba(67,56,202,0.55)",
            color: "#fff", display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 16,
          }}>
            <span aria-hidden style={{ position: "absolute", width: 260, height: 260, borderRadius: "50%", right: -80, top: -140, background: "radial-gradient(circle, rgba(255,255,255,0.16), transparent 70%)" }} />
            <div style={{ position: "relative", minWidth: 0 }}>
              <div style={{ fontSize: 22, fontWeight: 700, letterSpacing: "-0.015em", lineHeight: 1.2 }}>
                Welcome, {user?.displayName ?? "Teacher"}
              </div>
            </div>
            <div style={{ position: "relative", display: "flex", alignItems: "center", gap: 22, marginLeft: "auto" }}>
            {/* Day picker: ‹ back to earlier days, › forward (never past today). */}
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <button type="button" onClick={() => shiftViewDate(-1)} aria-label="Previous day" style={heroArrow(false)}>‹</button>
              <div style={{ display: "flex", flexDirection: "column", alignItems: "center", lineHeight: 1, minWidth: 64 }}>
                <span style={{ fontSize: 26, fontWeight: 800, fontVariantNumeric: "tabular-nums", letterSpacing: "-0.01em" }}>
                  {new Date(viewDate + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" })}
                </span>
                <span style={{ fontSize: 11, fontWeight: 600, letterSpacing: "0.08em", textTransform: "uppercase", opacity: 0.8, marginTop: 5 }}>
                  {isViewToday ? "Today" : new Date(viewDate + "T00:00:00").toLocaleDateString("en-IN", { weekday: "short" })}
                </span>
              </div>
              <button type="button" onClick={() => shiftViewDate(1)} disabled={isViewToday} aria-label="Next day" style={heroArrow(isViewToday)}>›</button>
              {!isViewToday && (
                <button type="button" onClick={() => setViewDate(realToday)}
                  style={{ height: 28, padding: "0 10px", borderRadius: 999, border: "1px solid rgba(255,255,255,0.4)", background: "rgba(255,255,255,0.15)", color: "#fff", fontSize: 11.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
                  Today
                </button>
              )}
            </div>
            {/* Class count — opens the Weekly Schedule pop-up (stays on Faculty Suite). */}
            <button type="button" onClick={() => setShowWeek(true)}
              title="View weekly schedule" aria-label="View weekly schedule" aria-haspopup="dialog"
              className="transition-colors hover:bg-white/20 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white"
              style={{ display: "flex", flexDirection: "column", alignItems: "center", lineHeight: 1, minWidth: 84,
                       padding: "8px 12px", borderRadius: 12, border: "1px solid rgba(255,255,255,0.3)",
                       background: "rgba(255,255,255,0.1)", color: "#fff", cursor: "pointer", fontFamily: "inherit" }}>
              <span style={{ fontSize: 44, fontWeight: 800, fontVariantNumeric: "tabular-nums", letterSpacing: "-0.02em" }}>{todayCentres.length}</span>
              <span style={{ fontSize: 12, fontWeight: 600, letterSpacing: "0.08em", textTransform: "uppercase", opacity: 0.85, marginTop: 6 }}>
                {todayCentres.length === 1 ? "Class" : "Classes"}
              </span>
              <span style={{ fontSize: 10.5, fontWeight: 700, opacity: 0.85, marginTop: 6, whiteSpace: "nowrap" }}>📅 Week ›</span>
            </button>
            </div>
          </div>
        );
      })()}

      {showWeek && (
        <WeeklyScheduleModal
          classes={weeklyClasses}
          today={realToday}
          initialDate={viewDate}
          onClose={() => setShowWeek(false)}
          onOpenCentre={id => { setShowWeek(false); goToCentre(id, "attendance"); }}
        />
      )}

      {/* Notifications panel */}
      {showNotifications && (
        <div style={{ background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, marginBottom: 16, overflow: "hidden", boxShadow: "0 4px 20px rgba(0,0,0,0.07)" }}>
          <div style={{ padding: "14px 20px", borderBottom: "1px solid #f3f4f6", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span style={{ fontSize: 14, fontWeight: 700, color: "#111" }}>Notifications</span>
            <button onClick={() => setShowNotifications(false)} style={{ background: "none", border: "none", cursor: "pointer", color: "#9ca3af", fontSize: 16 }}>✕</button>
          </div>
          <NotificationList list={myNotifications} onNavigate={() => setShowNotifications(false)} />
        </div>
      )}

      {/* Pending panel */}
      {showPending && (() => {
        const unmarked = todayCentres.filter(isTodayPending);
        return (
          <div style={{ background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, marginBottom: 16, overflow: "hidden", boxShadow: "0 4px 20px rgba(0,0,0,0.07)" }}>
            <div style={{ padding: "14px 20px", borderBottom: "1px solid #f3f4f6", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <span style={{ fontSize: 14, fontWeight: 700, color: "#111" }}>Pending Tasks</span>
              <button onClick={() => setShowPending(false)} style={{ background: "none", border: "none", cursor: "pointer", color: "#9ca3af", fontSize: 16 }}>✕</button>
            </div>
            {unmarked.length === 0 ? (
              <div style={{ padding: "24px 20px", textAlign: "center", fontSize: 13, color: "#16a34a", fontWeight: 600 }}>
                All caught up — no pending tasks today.
              </div>
            ) : (
              <div style={{ padding: "0 20px 8px" }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: "#9ca3af", textTransform: "uppercase", letterSpacing: "0.05em", padding: "12px 0 6px" }}>
                  Attendance not marked today
                </div>
                {unmarked.map((t, i) => { const { centre: c, times } = t; return (
                  <div key={t.key} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "11px 0", borderTop: i === 0 ? "none" : "1px solid #f3f4f6" }}>
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 600, color: "#111" }}>{c.name}{t.batchName ? ` — ${t.batchName}` : ""}</div>
                      {(times.join(", ") || c.timeSlot) && <div style={{ fontSize: 11, color: "#9ca3af", marginTop: 2 }}>{times.join(", ") || c.timeSlot}</div>}
                    </div>
                    <button
                      onClick={() => { setShowPending(false); openClass(t, "attendance"); }}
                      style={{ background: "#fef2f2", color: "#dc2626", border: "1px solid #fecaca", borderRadius: 7, padding: "6px 14px", fontSize: 12, fontWeight: 600, cursor: "pointer", whiteSpace: "nowrap" }}>
                      Mark Now →
                    </button>
                  </div>
                ); })}
              </div>
            )}
          </div>
        );
      })()}

      {/* Overview stats — accent bar + tabular figure, no icons */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 12, marginBottom: 22 }}>
        {[
          {
            label: "Active Students",
            value: statsLoading ? "…" : overviewStats ? String(overviewStats.totalStudents) : "—",
            color: "#4f46e5", tint: "rgba(79,70,229,0.06)",
            hint: "See your active students", onClick: () => setStatModal("students"),
          },
          {
            label: "Attended This Week",
            value: statsLoading ? "…" : overviewStats ? String(overviewStats.attendedThisWeek) : "—",
            color: "#0284c7", tint: "rgba(2,132,199,0.06)",
            hint: "Open this month's attendance register", onClick: () => router.push("/dashboard/attendance?range=this-week"),
          },
          {
            label: "Weekly Class Avg",
            value: statsLoading ? "…" : overviewStats ? String(overviewStats.weeklyClassAvg) : "—",
            color: "#059669", tint: "rgba(5,150,105,0.06)",
            hint: "See this week's class attendance by centre", onClick: () => setStatModal("classAvg"),
          },
          {
            label: "No Syllabus Yet",
            value: statsLoading ? "…" : overviewStats ? String(overviewStats.noSyllabus) : "—",
            color: overviewStats?.noSyllabus ? "#e11d48" : "#059669",
            tint:  overviewStats?.noSyllabus ? "rgba(225,29,72,0.06)" : "rgba(5,150,105,0.06)",
            hint: "Manage syllabus & lessons", onClick: () => router.push("/dashboard/syllabus"),
          },
        ].map(card => (
          <button key={card.label} type="button" onClick={card.onClick} title={card.hint} aria-label={`${card.label}: ${card.value} — ${card.hint}`}
            className="group transition-all hover:-translate-y-px hover:shadow-md active:translate-y-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
            style={{
              position: "relative", overflow: "hidden", borderRadius: 12, padding: "14px 16px 14px 19px",
              border: "1px solid #e5e7eb", background: `linear-gradient(180deg, #fff 0%, #fff 55%, ${card.tint} 100%)`,
              boxShadow: "0 1px 2px rgba(16,24,40,0.05)",
              display: "flex", flexDirection: "column", gap: 8, cursor: "pointer", textAlign: "left" as const, font: "inherit", width: "100%",
            }}>
            <span aria-hidden style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 4, background: card.color }} />
            <span style={{ fontSize: 10.5, fontWeight: 700, color: "#6b7280", textTransform: "uppercase" as const, letterSpacing: "0.06em" }}>
              {card.label}
            </span>
            <span style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", width: "100%" }}>
              <span style={{ fontSize: 28, fontWeight: 700, color: "#111827", lineHeight: 1, letterSpacing: "-0.02em", fontVariantNumeric: "tabular-nums" }}>{card.value}</span>
              <span aria-hidden className="text-gray-300 transition-all group-hover:translate-x-0.5" style={{ fontSize: 15, fontWeight: 700, color: card.color, opacity: 0.55 }}>→</span>
            </span>
          </button>
        ))}
      </div>

      {statModal && overviewStats && (
        <FacultyStatModal
          kind={statModal}
          stats={overviewStats}
          centreName={id => myCentres.find(c => c.id === id)?.name ?? "Unknown centre"}
          onOpenCentre={id => { setStatModal(null); goToCentre(id, statModal === "students" ? "students" : "attendance"); }}
          onClose={() => setStatModal(null)}
        />
      )}


      {/* Empty state */}
      {myCentres.length === 0 ? (
        <div style={s.emptyState}>
          {isTeacherRole
            ? "You have not been assigned to any centre yet. Contact your administrator."
            : "No centres found."}
        </div>
      ) : (
        <>
          {(() => {
            const sectionTitle = { fontSize: 12, fontWeight: 700, color: "#6b7280", textTransform: "uppercase" as const, letterSpacing: "0.08em", marginBottom: 12 };
            const grid = { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))", gap: 14 };
            // Semantic status pill: done = emerald, pending = rose, cancelled = slate.
            const statusPill = (kind: "done" | "pending" | "cancelled") => {
              const t = kind === "done" ? { bg: "#ecfdf5", fg: "#047857", bd: "#a7f3d0", dot: "#10b981", text: "Attendance Done" }
                : kind === "pending" ? { bg: "#fff1f2", fg: "#be123c", bd: "#fecdd3", dot: "#f43f5e", text: "Attendance Pending" }
                : { bg: "#f8fafc", fg: "#475569", bd: "#e2e8f0", dot: "#94a3b8", text: "Class Cancelled" };
              return (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, alignSelf: "flex-start", padding: "3px 10px", borderRadius: 999, fontSize: 11.5, fontWeight: 700, background: t.bg, color: t.fg, border: `1px solid ${t.bd}` }}>
                  <span aria-hidden style={{ width: 6, height: 6, borderRadius: "50%", background: t.dot }} />
                  {t.text}
                </span>
              );
            };
            const card = (t: TodayClass) => { const c = t.centre;
              const done = markedCentreIds.has(t.key);
              const kind = cancelledToday.has(c.id) && !done ? "cancelled" : done ? "done" : "pending";
              const accent = kind === "done" ? "#10b981" : kind === "pending" ? "#f43f5e" : "#94a3b8";
              return (
              <div key={t.key}
                onClick={() => openClass(t, "students")}
                title="Show all students"
                className="transition-all hover:-translate-y-px hover:shadow-md"
                style={{
                  position: "relative", overflow: "hidden",
                  background: "#fff", border: "1px solid #e5e7eb", borderRadius: 14,
                  padding: "16px 18px 14px", cursor: "pointer", boxShadow: "0 1px 2px rgba(16,24,40,0.05)",
                  display: "flex", flexDirection: "column", gap: 10,
                }}
              >
                <span aria-hidden style={{ position: "absolute", left: 0, right: 0, top: 0, height: 3, background: accent }} />
                <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 15.5, fontWeight: 700, color: "#111827", letterSpacing: "-0.01em" }}>
                      {c.name}
                      {t.batchName && <span style={{ marginLeft: 6, fontSize: 11, fontWeight: 700, color: "#4338ca", background: "#eef2ff", borderRadius: 6, padding: "1px 7px", verticalAlign: "middle" }}>{t.batchName}</span>}
                    </div>
                  </div>
                  {multiWing && (
                    <span title="Wing" style={{ flexShrink: 0, fontSize: 11, background: wingOf(c) === "school_of_music" ? "#fef3c7" : "#e0f2fe", color: wingOf(c) === "school_of_music" ? "#92400e" : "#0369a1", borderRadius: 6, padding: "2px 8px", fontWeight: 700 }}>
                      {WING_SHORT[wingOf(c)]}
                    </span>
                  )}
                </div>
                {statusPill(kind)}
                <div style={{ display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: 6, marginTop: 2, paddingTop: 12, borderTop: "1px solid #f1f5f9" }}>
                  {(["attendance","progress"] as const).map(tab => (
                    <button key={tab} type="button"
                      onClick={e => { e.stopPropagation(); openClass(t, tab); }}
                      className="transition-colors hover:bg-indigo-50 hover:text-indigo-700 hover:border-indigo-200"
                      style={{ padding: "7px 4px", borderRadius: 8, border: "1px solid #e5e7eb",
                               background: "#fff", color: "#374151", fontSize: 12, fontWeight: 600,
                               cursor: "pointer", fontFamily: "inherit" }}>
                      {tab === "attendance" ? "Attendance" : "Progress"}
                    </button>
                  ))}
                </div>
              </div>
            ); };
            return (
              <>
                <div style={sectionTitle}>{isViewToday ? "Today's Classes" : `Classes · ${new Date(viewDate + "T00:00:00").toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" })}`}</div>
                {todayCentres.length === 0 ? (
                  <div style={{ ...s.emptyState, marginTop: 0 }}>
                    No classes scheduled {isViewToday ? "for today" : "on this day"}.{" "}
                    <Link href="/dashboard/my-classes" style={{ color: "#4f46e5", fontWeight: 600, textDecoration: "none" }}>
                      Open My Classes →
                    </Link>
                  </div>
                ) : (
                  <div style={todayCentres.length <= 2
                    // 1–2 classes: equal-width cards centred in the section.
                    ? { display: "grid", gridTemplateColumns: `repeat(${todayCentres.length}, minmax(0, 340px))`, justifyContent: "center", gap: 14 }
                    : grid}>
                    {todayCentres.map(t => card(t))}
                  </div>
                )}
              </>
            );
          })()}
        </>
      )}

      {/* ══ Centre pop-up — the centre's workspace over Faculty Suite ══════════ */}
      {popup && (() => {
        const pc = myCentres.find(c => c.id === popup.centreId);
        if (!pc) return null;
        const days = classDayNames(pc, slotUid);
        const todayClass = todayCentres.find(t => t.centre.id === pc.id && !t.batchId);
        const time = todayClass?.times.join(", ") || pc.timeSlot || "";
        const done = markedCentreIds.has(pc.id);
        const cancelled = cancelledToday.has(pc.id) && !done;
        const status = !todayClass ? null : cancelled ? "Class Cancelled" : done ? "Attendance Done" : "Attendance Pending";
        const tone = status === "Attendance Done" ? { bg: "#ecfdf5", fg: "#047857", bd: "#a7f3d0" }
          : status === "Attendance Pending" ? { bg: "#fff1f2", fg: "#be123c", bd: "#fecdd3" }
          : { bg: "#f8fafc", fg: "#475569", bd: "#e2e8f0" };
        const prog = insights?.studentProgress ?? [];
        const avgPct = prog.length > 0 ? Math.round(prog.reduce((a, p) => a + p.pct, 0) / prog.length) : null;
        // Progress + Students pages: just the centre name and a small ✕ — no schedule, status,
        // summary figures or Full Month Attendance button (user request).
        const progressOnly = activeTab === "progress" || activeTab === "students";
        const stat = (label: string, value: string) => (
          <div style={{ padding: "8px 14px", borderRadius: 10, background: "#f8fafc", border: "1px solid #eef2f7", minWidth: 110 }}>
            <div style={{ fontSize: 10.5, fontWeight: 700, color: "#6b7280", textTransform: "uppercase", letterSpacing: "0.06em" }}>{label}</div>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#111827", fontVariantNumeric: "tabular-nums", marginTop: 2 }}>{value}</div>
          </div>
        );
        return (
          <div style={{ position: "fixed", inset: 0, zIndex: 900, background: "rgba(15,23,42,0.5)", backdropFilter: "blur(3px)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
            onMouseDown={e => { if (e.target === e.currentTarget) goToFacultySuite(); }}>
            <div role="dialog" aria-modal="true" aria-label={pc.name}
              style={{ width: "100%", maxWidth: 1000, maxHeight: "calc(100dvh - 32px)", display: "flex", flexDirection: "column", background: "#fff", borderRadius: 16, boxShadow: "0 24px 64px rgba(15,23,42,0.35)", overflow: "hidden" }}>
              {/* Header: name, schedule, status, summary */}
              <div style={{ padding: "18px 22px 14px", borderBottom: "1px solid #f1f5f9" }}>
                <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 20, fontWeight: 700, color: "#111827", letterSpacing: "-0.01em" }}>{pc.name}</div>
                  </div>
                  <button type="button" onClick={goToFacultySuite} aria-label="Close"
                    style={{ flexShrink: 0, height: 32, padding: progressOnly ? "0 10px" : "0 12px", borderRadius: 8, border: "1px solid #e5e7eb", background: "#fff", color: "#374151", fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
                    {progressOnly ? "✕" : "Close ✕"}
                  </button>
                </div>
                {!progressOnly && (
                <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginTop: 14 }}>
                  {status && (
                    <span style={{ padding: "4px 12px", borderRadius: 999, fontSize: 12, fontWeight: 700, background: tone.bg, color: tone.fg, border: `1px solid ${tone.bd}` }}>{status}</span>
                  )}
                  {stat(isViewToday ? "Present today" : "Present that day", centerDataLoading || !insights ? "…" : String(insights.presentCount))}
                  {/* The tab bar is hidden in this window: this is the way back to the
                      whole month's register from Students / Progress. */}
                  <button type="button"
                    onClick={() => { setProgressStudent(null); goToTab("attendance"); }}
                    aria-pressed={activeTab === "attendance"}
                    style={{ marginLeft: "auto", height: 36, padding: "0 16px", borderRadius: 10, fontSize: 13, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap",
                             border: activeTab === "attendance" ? "1px solid #4338ca" : "1px solid #c7d2fe",
                             background: activeTab === "attendance" ? "#4338ca" : "#eef2ff",
                             color: activeTab === "attendance" ? "#fff" : "#3730a3" }}>
                    📅 Full Month Attendance
                  </button>
                </div>
                )}
              </div>
              <div style={{ padding: "14px 22px 20px", overflowY: "auto", overscrollBehavior: "contain", flex: 1 }}>
                {renderWorkspaceBody(pc.id, days, false)}
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
// ═══════════════════════════════════════════════════════════════════════════════
// ATTENDANCE VIEW
// ═══════════════════════════════════════════════════════════════════════════════

// ─── Helpers ──────────────────────────────────────────────────────────────────

const DAY_MAP: Record<string, number> = {
  sun:0, sunday:0, mon:1, monday:1, tue:2, tuesday:2,
  wed:3, wednesday:3, thu:4, thursday:4, fri:5, friday:5, sat:6, saturday:6,
};

/** Parse day abbreviations / names from a timeSlot string like "Mon/Wed/Fri 17:00–18:30" */
function parseDaysOfWeek(timeSlot: string): string[] {
  const tokens = timeSlot.toLowerCase().split(/[\s/,]+/);
  return tokens.filter(t => t in DAY_MAP);
}

/** True when uid teaches at the centre — as the centre teacher or any batch's teacher. */
function isAssignedTeacher(c: Center, uid: string): boolean {
  return c.teacherUid === uid || (c.batches ?? []).some(b => b.teacherUid === uid);
}

/**
 * The weekly class slots at a centre. With batches, each batch is a slot and a
 * teacher (uid) sees only the batches they take ("" batch teacher = centre
 * teacher), falling back to all batches if none are theirs. Without batches the
 * centre's timeSlot is the one slot. uid null = everyone's slots (admins).
 */
function classSlots(c: Center, uid: string | null): { days: number[]; dayNames: string[]; time: string }[] {
  const batches = c.batches ?? [];
  if (batches.length === 0) {
    const dayNames = parseDaysOfWeek(c.timeSlot ?? "");
    return [{ days: dayNames.map(d => DAY_MAP[d]), dayNames, time: c.timeSlot ?? "" }];
  }
  const mine = uid ? batches.filter(b => (b.teacherUid || c.teacherUid) === uid) : [];
  return (mine.length > 0 ? mine : batches).map(b => {
    const dayNames = (b.daysOfWeek ?? []).map(d => d.toLowerCase()).filter(d => d in DAY_MAP);
    const time = b.startTime && b.endTime ? `${b.startTime}–${b.endTime}` : "";
    const label = batches.length > 1 && b.name ? `${b.name} ${time}`.trim() : time;
    return { days: dayNames.map(d => DAY_MAP[d]), dayNames, time: label };
  });
}

/** Every class day at the centre for this teacher, as lowercase day names. */
function classDayNames(c: Center, uid: string | null): string[] {
  return [...new Set(classSlots(c, uid).flatMap(sl => sl.dayNames))];
}

function parseClassEndMinutes(timeSlot: string): number | null {
  // 24h format: "17:00–18:30" or "17:00 - 18:30"
  const m24 = timeSlot.match(/\d{1,2}:\d{2}\s*[–\-]\s*(\d{1,2}):(\d{2})/);
  if (m24) return parseInt(m24[1]) * 60 + parseInt(m24[2]);
  // 12h format: "4:00 PM - 5:30 PM"
  const m12 = timeSlot.match(/\d{1,2}:\d{2}\s*(?:AM|PM)\s*[–\-]\s*(\d{1,2}):(\d{2})\s*(AM|PM)/i);
  if (m12) {
    let h = parseInt(m12[1]);
    const ampm = m12[3].toUpperCase();
    if (ampm === "PM" && h !== 12) h += 12;
    if (ampm === "AM" && h === 12) h = 0;
    return h * 60 + parseInt(m12[2]);
  }
  return null;
}

function classHasEnded(timeSlot: string): boolean {
  const end = parseClassEndMinutes(timeSlot);
  if (end === null) return true; // unknown format → treat as ended
  const n = new Date();
  return n.getHours() * 60 + n.getMinutes() >= end;
}

/**
 * A centre counts as "attendance done" only when every active group-class student
 * in that centre has a record for today (any status). Personal/individual students
 * are excluded from this count.
 */
async function fetchMarkedCentreIds(cIds: string[], today: string, centres: Center[] = []): Promise<Set<string>> {
  if (cIds.length === 0) return new Set();

  // Fetch today's attendance + group student counts in parallel
  const attPromise = getDocs(query(
    collection(db, "attendance"),
    where("date",     "==", today),
    where("centerId", "in", cIds),
  ));
  const studentPromises = cIds.map(cId => getDocs(query(
    collection(db, "users"),
    where("role",     "==", "student"),
    where("centerId", "==", cId),
  )));
  const [attSnap, ...studentSnaps] = await Promise.all([attPromise, ...studentPromises]);

  // Each centre's currently active students — the shared rule (lib/activeStudents:
  // "active" or the Registry's "confirm", with an admission no.). The old
  // `status === "active"` check missed "confirm" students, so centres like
  // Skydale could never show "Attendance Done".
  const activeByCentre: Record<string, Set<string>> = {};
  studentSnaps.forEach(snap =>
    snap.docs.forEach(d => {
      const u = d.data();
      if (!isCurrentlyActiveStudent(u)) return;
      (activeByCentre[u.centerId as string] ??= new Set()).add(d.id);
      // One batch of a 2+-batch centre is its own class.
      const c = centres.find(x => x.id === u.centerId);
      if (c && isSplitCentre(c)) (activeByCentre[studentUnitKey(c, (u.batchId as string) || null)] ??= new Set()).add(d.id);
    })
  );

  const recsByCentre: Record<string, { studentUid: string; status: string }[]> = {};
  attSnap.docs.forEach(d => {
    const r = d.data();
    const cId = r.centerId as string | undefined;
    if (cId) (recsByCentre[cId] ??= []).push({ studentUid: String(r.studentUid ?? ""), status: String(r.status ?? "") });
  });

  // Done = every active student has a saved status (same rule as Center Suite).
  const marked = new Set<string>();
  cIds.forEach(cId => {
    if (classMarkState(recsByCentre[cId] ?? [], activeByCentre[cId] ?? new Set()).state === "complete") marked.add(cId);
    const c = centres.find(x => x.id === cId);
    if (c && isSplitCentre(c)) {
      for (const b of c.batches ?? []) {
        const key = `${cId}|${b.id}`, roster = activeByCentre[key] ?? new Set<string>();
        const recs = (recsByCentre[cId] ?? []).filter(r => roster.has(r.studentUid));
        if (roster.size > 0 && classMarkState(recs, roster).state === "complete") marked.add(key);
      }
    }
  });
  return marked;
}

/** Return all YYYY-MM-DD dates in a month (1-indexed mo) where dayOfWeek matches. */
function scheduledDatesInMonth(year: number, mo: number, days: string[]): string[] {
  const nums = new Set(days.map(d => DAY_MAP[d]).filter(n => n !== undefined));
  const result: string[] = [];
  const daysInMonth = new Date(year, mo, 0).getDate();
  for (let d = 1; d <= daysInMonth; d++) {
    const dt = new Date(year, mo - 1, d);
    if (nums.has(dt.getDay())) {
      result.push(
        `${year}-${String(mo).padStart(2,"0")}-${String(d).padStart(2,"0")}`
      );
    }
  }
  return result;
}

// ─── Status colours ────────────────────────────────────────────────────────────

const STATUS_LABEL: Record<AttendanceStatus, string> = {
  present:            "✔ Present",
  absent:             "✗ Absent",
  break:              "☕ Break",
  cancelled_teacher:  "CT Cancel",
  // Stored value stays "cancelled_student" for compatibility with existing
  // records; it now means the student had no class scheduled that day.
  cancelled_student:  "Not Assigned",
};
const STATUS_BG: Record<AttendanceStatus, string> = {
  present:           "#dcfce7",
  absent:            "#fee2e2",
  break:             "#fef9c3",
  cancelled_teacher: "#ede9fe",
  cancelled_student: "#e5e7eb",
};
const STATUS_COLOR: Record<AttendanceStatus, string> = {
  present:           "#166534",
  absent:            "#991b1b",
  break:             "#92400e",
  cancelled_teacher: "#5b21b6",
  cancelled_student: "#374151",
};

// ─── Status picker modal ───────────────────────────────────────────────────────

function StatusModal({
  current, onSelect, onClose,
}: { current: AttendanceStatus | null; onSelect:(s:AttendanceStatus)=>void; onClose:()=>void }) {
  const statuses: AttendanceStatus[] = ["present","absent","break","cancelled_teacher","cancelled_student"];
  return (
    <div style={{ position:"fixed", inset:0, background:"rgba(0,0,0,0.45)", zIndex:999,
                  display:"flex", alignItems:"center", justifyContent:"center" }}
         onClick={onClose}>
      <div style={{ background:"#fff", borderRadius:12, padding:20, minWidth:220,
                    boxShadow:"0 8px 32px rgba(0,0,0,0.18)" }}
           onClick={e => e.stopPropagation()}>
        <div style={{ fontWeight:700, fontSize:14, marginBottom:12, color:"#111" }}>Mark Status</div>
        {statuses.map(st => (
          <button key={st} onClick={() => onSelect(st)}
            style={{ display:"block", width:"100%", textAlign:"left", padding:"9px 14px",
                     marginBottom:6, borderRadius:8, border:"none", cursor:"pointer",
                     background: current===st ? STATUS_BG[st] : "#f3f4f6",
                     color: current===st ? STATUS_COLOR[st] : "#374151",
                     fontWeight: current===st ? 700 : 400, fontSize:13 }}>
            {STATUS_LABEL[st]}
          </button>
        ))}
        <button onClick={onClose}
          style={{ marginTop:4, width:"100%", padding:"8px 0", borderRadius:8, border:"none",
                   background:"#f3f4f6", color:"#6b7280", fontSize:13, cursor:"pointer" }}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// ─── Fee: last 3 months (Students page) ─────────────────────────────────────
// Per billing month (YYYY-MM): what was due, discount / covered, cash paid,
// payment date + mode, status. Admission fee and covered (non-cash) items never
// count as paid. Same settlement rules as Finance (computeDueSettlements).
function lastMonths(n: number): string[] {
  const d = new Date();
  return Array.from({ length: n }, (_, i) => {
    const x = new Date(d.getFullYear(), d.getMonth() - i, 1);
    return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}`;
  });
}
const inr = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;
const monthLabel = (ym: string) => new Date(`${ym}-01T00:00:00`).toLocaleDateString("en-IN", { month: "short", year: "numeric" });

function FeeHistoryPanel({ uid }: { uid: string }) {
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

  const settlements = computeDueSettlements(txs);
  const rows = lastMonths(3).map(m => {
    const dues     = txs.filter(t => t.type === "fee_due" && (t.billingMonth || (t.date ?? "").slice(0, 7)) === m);
    const due      = dues.reduce((n, t) => n + (Number(t.amount) || 0), 0);
    const covered  = dues.some(t => isScholarshipCovered(t));
    const waived   = dues.reduce((n, t) => n + waivedAmountOf(t), 0);
    const pays     = txs.filter(t => isSettlingPayment(t) && (t.billingMonth ? t.billingMonth === m : (t.date ?? "").slice(0, 7) === m));
    const paid     = pays.reduce((n, t) => n + (Number(t.amount) || 0), 0);
    const discount = pays.reduce((n, t) => n + discountAmountOf(t), 0);
    const last     = [...pays].sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""))[0];
    const st       = settlements.get(`${uid}|${m}`);
    const status   = !dues.length ? (paid ? "Paid" : "No due")
      : covered ? "Covered"
      : st?.state === "paid" ? (waived >= due ? "Waived" : "Paid")
      : st?.state === "partial" ? "Partial" : "Due";
    return { m, due, covered, waived, paid, discount, last, status };
  });
  const tone: Record<string, [string, string]> = {
    Paid: ["#dcfce7", "#16a34a"], Covered: ["#dcfce7", "#16a34a"], Waived: ["#f3f4f6", "#6b7280"],
    Partial: ["#fef3c7", "#b45309"], Due: ["#ffedd5", "#c2410c"], "No due": ["#f3f4f6", "#9ca3af"],
  };
  const th: React.CSSProperties = { padding: "6px 10px", fontSize: 10.5, fontWeight: 700, color: "#6b7280", textTransform: "uppercase", letterSpacing: "0.05em", textAlign: "left", borderBottom: "1px solid #e5e7eb" };
  const td: React.CSSProperties = { padding: "7px 10px", fontSize: 12.5, color: "#374151", borderBottom: "1px solid #f1f5f9", whiteSpace: "nowrap" };
  return (
    <div style={{ overflowX: "auto" }}>
      <div style={{ fontSize: 11, fontWeight: 700, color: "#4338ca", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 6 }}>Last 3 months</div>
      <table style={{ borderCollapse: "collapse", width: "100%", background: "#fff", borderRadius: 8 }}>
        <thead><tr>{["Month", "Due", "Discount / Covered", "Paid", "Paid on", "Status"].map(h => <th key={h} style={th}>{h}</th>)}</tr></thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.m}>
              <td style={{ ...td, fontWeight: 600, color: "#111827" }}>{monthLabel(r.m)}</td>
              <td style={td}>{r.due ? inr(r.due) : "—"}</td>
              <td style={td}>{r.covered ? "Covered (scholarship)" : [r.discount ? `${inr(r.discount)} off` : "", r.waived ? `${inr(r.waived)} waived` : ""].filter(Boolean).join(" · ") || "—"}</td>
              <td style={{ ...td, fontWeight: 600, color: r.paid ? "#16a34a" : "#9ca3af" }}>{r.paid ? inr(r.paid) : "—"}</td>
              <td style={td}>{r.last ? `${new Date((r.last.date ?? "").slice(0, 10) + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" })} · ${String(r.last.method ?? "").replace(/_/g, " ")}` : "—"}</td>
              <td style={td}>
                <span style={{ background: tone[r.status][0], color: tone[r.status][1], borderRadius: 6, padding: "2px 8px", fontSize: 11, fontWeight: 700 }}>{r.status}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ─── Break (Attendance register) ─────────────────────────────────────────────
// Teachers put a student on break directly for 1, 2 or 3 months (max 3 at a
// time). The break ends on its own after the end date, when the student is
// marked Present, or with End Break.
function BreakControl({ student, onChanged }: { student: StudentRow; onChanged: () => void }) {
  const { user } = useAuthContext();
  const [open,   setOpen]   = useState(false);
  const [months, setMonths] = useState<BreakMonths>(1);
  const [start,  setStart]  = useState(todayYmd());
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error,  setError]  = useState("");
  const by = { uid: user?.uid ?? "", role: user?.role ?? null, name: user?.displayName ?? undefined };

  async function submit() {
    setError(""); setSaving(true);
    try {
      await startStudentBreak(student.uid, by, { months, startDate: start, reason, studentName: student.name });
      setOpen(false);
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save.");
    } finally {
      setSaving(false);
    }
  }
  async function endNow() {
    setSaving(true);
    try {
      await endStudentBreak(student.uid, "ended", by, { breakStartDate: student.breakStartDate, breakEndDate: student.breakEndDate });
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to end break.");
    } finally {
      setSaving(false);
    }
  }

  const chip: React.CSSProperties = { display: "inline-block", marginTop: 4, borderRadius: 6, padding: "2px 8px", fontSize: 10.5, fontWeight: 600, whiteSpace: "nowrap" };
  if (student.status === "break_requested") return <span style={{ ...chip, background: "#e0f2fe", color: "#0369a1" }}>Break pending</span>;
  if (student.status === "on_break") return (
    <div style={{ display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center" }}>
      <span style={{ ...chip, background: "#e0f2fe", color: "#0369a1" }}>
        On break{student.breakEndDate ? ` until ${fmtBreakDate(student.breakEndDate)}` : ""}
      </span>
      <button type="button" disabled={saving} onClick={e => { e.stopPropagation(); endNow(); }}
        title="Student is back — end the break"
        style={{ ...chip, background: "#fff", color: "#16a34a", border: "1px solid #bbf7d0", cursor: "pointer", fontFamily: "inherit" }}>
        {saving ? "…" : "End Break"}
      </button>
      {error && <span style={{ fontSize: 10.5, color: "#dc2626" }}>{error}</span>}
    </div>
  );
  if (!/^(active|confirm|confirmed)$/i.test(student.status)) return null;
  const endDate = breakEndDate(start || todayYmd(), months);
  return (
    <>
      <button type="button" onClick={e => { e.stopPropagation(); setOpen(true); setMonths(1); setStart(todayYmd()); setReason(""); setError(""); }}
        title="Put this student on break (max 3 months)"
        style={{ ...chip, background: "#fff", color: "#0369a1", border: "1px solid #bae6fd", cursor: "pointer", fontFamily: "inherit" }}>
        Mark Break
      </button>
      {open && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
          onClick={e => { e.stopPropagation(); setOpen(false); }}>
          <div onClick={e => e.stopPropagation()}
            style={{ background: "#fff", borderRadius: 14, padding: 24, width: "100%", maxWidth: 400, boxShadow: "0 20px 60px rgba(0,0,0,0.18)", fontWeight: 400 }}>
            <div style={{ fontWeight: 700, fontSize: 17, color: "#111827" }}>Mark Break</div>
            <div style={{ fontSize: 13, color: "#6b7280", margin: "2px 0 16px" }}>{student.name} · max 3 months at a time</div>
            <label style={{ fontSize: 12.5, fontWeight: 600, color: "#374151", display: "block", marginBottom: 6 }}>Duration</label>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8, marginBottom: 14 }}>
              {([1, 2, 3] as const).map(n => (
                <button key={n} type="button" onClick={() => setMonths(n)}
                  style={{ padding: "9px 0", borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "inherit",
                           border: months === n ? "1.5px solid #0369a1" : "1px solid #e5e7eb",
                           background: months === n ? "#e0f2fe" : "#fff", color: months === n ? "#0369a1" : "#374151" }}>
                  {n} {n === 1 ? "Month" : "Months"}
                </button>
              ))}
            </div>
            <label style={{ fontSize: 12.5, fontWeight: 600, color: "#374151", display: "block", marginBottom: 6 }}>Starts</label>
            <input type="date" value={start} onChange={e => setStart(e.target.value)}
              style={{ width: "100%", border: "1px solid #d1d5db", borderRadius: 7, padding: "8px 10px", fontSize: 14, boxSizing: "border-box", fontFamily: "inherit" }} />
            <div style={{ fontSize: 12.5, color: "#0369a1", fontWeight: 600, margin: "8px 0 14px" }}>
              Back in class after {fmtBreakDate(endDate)}
            </div>
            <label style={{ fontSize: 12.5, fontWeight: 600, color: "#374151", display: "block", marginBottom: 6 }}>Reason (optional)</label>
            <textarea value={reason} onChange={e => setReason(e.target.value)} rows={2}
              placeholder="e.g. Exams, travelling, medical…"
              style={{ width: "100%", border: "1px solid #d1d5db", borderRadius: 7, padding: "8px 10px", fontSize: 14, resize: "vertical", outline: "none", boxSizing: "border-box", fontFamily: "inherit" }} />
            {error && <div style={{ fontSize: 13, color: "#dc2626", marginTop: 8 }}>{error}</div>}
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 16 }}>
              <button type="button" onClick={() => setOpen(false)}
                style={{ padding: "8px 18px", borderRadius: 7, border: "1px solid #d1d5db", background: "#f9fafb", fontSize: 14, cursor: "pointer", color: "#374151" }}>
                Cancel
              </button>
              <button type="button" disabled={saving || !start} onClick={submit}
                style={{ padding: "8px 18px", borderRadius: 7, border: "none", background: saving ? "#93c5fd" : "#0369a1", color: "#fff", fontSize: 14, fontWeight: 600, cursor: saving ? "not-allowed" : "pointer" }}>
                {saving ? "Saving…" : "Put on Break"}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// ─── Extra class date picker modal ────────────────────────────────────────────

function ExtraClassModal({
  month, existing, onAdd, onClose,
}: { month:string; existing:Set<string>; onAdd:(date:string)=>void; onClose:()=>void }) {
  const [date, setDate] = useState("");
  const [err,  setErr]  = useState("");
  const min = `${month}-01`;
  const [yr,mo] = month.split("-").map(Number);
  const max = `${month}-${String(new Date(yr,mo,0).getDate()).padStart(2,"0")}`;

  function submit() {
    if (!date) { setErr("Select a date."); return; }
    if (existing.has(date)) { setErr("Already a class on this date."); return; }
    onAdd(date);
  }

  return (
    <div style={{ position:"fixed", inset:0, background:"rgba(0,0,0,0.45)", zIndex:999,
                  display:"flex", alignItems:"center", justifyContent:"center" }}
         onClick={onClose}>
      <div style={{ background:"#fff", borderRadius:12, padding:24, minWidth:260,
                    boxShadow:"0 8px 32px rgba(0,0,0,0.18)" }}
           onClick={e => e.stopPropagation()}>
        <div style={{ fontWeight:700, fontSize:14, marginBottom:12, color:"#111" }}>Add Extra Class</div>
        <input type="date" min={min} max={max} value={date}
          onChange={e => { setDate(e.target.value); setErr(""); }}
          style={{ width:"100%", padding:"9px 12px", borderRadius:8,
                   border:"1px solid #d1d5db", fontSize:14, marginBottom:8 }} />
        {err && <div style={{ fontSize:12, color:"#dc2626", marginBottom:8 }}>{err}</div>}
        <div style={{ display:"flex", gap:8, marginTop:4 }}>
          <button onClick={submit}
            style={{ flex:1, padding:"9px 0", borderRadius:8, border:"none",
                     background:"#4f46e5", color:"#fff", fontWeight:600, fontSize:13, cursor:"pointer" }}>
            Add
          </button>
          <button onClick={onClose}
            style={{ flex:1, padding:"9px 0", borderRadius:8, border:"none",
                     background:"#f3f4f6", color:"#374151", fontSize:13, cursor:"pointer" }}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// ATTENDANCE GRID VIEW  — monthly calendar grid
// ═══════════════════════════════════════════════════════════════════════════════

type GridMarks = Record<string, Record<string, AttendanceStatus>>; // [date][studentUid]

function AttendanceGridView({ centreId, daysOfWeek, students, markedBy, onDone }: {
  centreId:   string;
  daysOfWeek: string[];
  students:   StudentRow[];
  markedBy:   string;
  onDone:     () => void;
}) {
  const todayStr = new Date().toISOString().split("T")[0];
  const [month,   setMonth]   = useState(() => todayStr.slice(0,7));          // "YYYY-MM"
  const [marks,   setMarks]   = useState<GridMarks>({});
  const [loading, setLoading] = useState(false);
  const [saving,  setSaving]  = useState<string|null>(null);  // "date|uid" being saved
  const [err,     setErr]     = useState<string|null>(null);

  // Extra class state
  const [extraDates,     setExtraDates]     = useState<Set<string>>(new Set());
  const [showExtraModal, setShowExtraModal] = useState(false);
  const [addingExtra,    setAddingExtra]    = useState(false);

  // Status modal
  const [modal, setModal] = useState<{ date:string; uid:string } | null>(null);

  // Derive scheduled dates from daysOfWeek + extra dates
  const [yr, mo] = month.split("-").map(Number);
  const scheduledDates: string[] = useMemo(() => {
    const base = scheduledDatesInMonth(yr, mo, daysOfWeek);
    const extra = Array.from(extraDates).filter(d => d.startsWith(month)).sort();
    return [...new Set([...base, ...extra])].sort();
  }, [yr, mo, daysOfWeek, extraDates, month]);

  // Load attendance records for the whole month
  useEffect(() => {
    if (!centreId || scheduledDates.length === 0) return;
    setLoading(true);
    setErr(null);
    (async () => {
      try {
        // Fetch records for each scheduled date in parallel
        const results = await Promise.all(
          scheduledDates.map(date => getAttendanceByCentreDate(centreId, date))
        );
        const grid: GridMarks = {};
        scheduledDates.forEach((date, i) => {
          grid[date] = {};
          results[i].forEach(r => {
            const status = r.status as string;
            if (["present","absent","break","cancelled_teacher","cancelled_student"].includes(status)) {
              grid[date][r.studentUid] = status as AttendanceStatus;
            }
          });
        });
        setMarks(grid);
      } catch(e) {
        setErr(e instanceof Error ? e.message : "Failed to load attendance.");
      } finally {
        setLoading(false);
      }
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [centreId, month, extraDates]);

  // Load extra classes
  useEffect(() => {
    getExtraClassesByCentre(centreId, month)
      .then(list => setExtraDates(new Set(list.map(e => e.date))))
      .catch(console.error);
  }, [centreId, month]);

  function isFuture(date: string) { return date > todayStr; }

  function openModal(date: string, uid: string) {
    if (isFuture(date)) return;
    setModal({ date, uid });
  }

  async function handleSelect(status: AttendanceStatus) {
    if (!modal) return;
    const { date, uid } = modal;
    setModal(null);

    // Optimistic update
    setMarks(prev => ({
      ...prev,
      [date]: { ...prev[date], [uid]: status },
    }));

    const key = `${date}|${uid}`;
    setSaving(key);
    try {
      await saveCentreAttendance({ studentUid: uid, centerId: centreId, date, status, markedBy });
      if (status === "present" && students.find(x => x.uid === uid)?.status === "on_break") onDone();
    } catch(e) {
      setErr(e instanceof Error ? e.message : "Save failed.");
      // Revert optimistic update on error
      setMarks(prev => {
        const next = { ...prev, [date]: { ...prev[date] } };
        delete next[date][uid];
        return next;
      });
    } finally {
      setSaving(null);
    }
  }

  async function handleAddExtra(date: string) {
    setShowExtraModal(false);
    setAddingExtra(true);
    try {
      await saveExtraClass(centreId, date, markedBy);
      setExtraDates(prev => new Set([...prev, date]));
    } catch(e) {
      setErr(e instanceof Error ? e.message : "Failed to add extra class.");
    } finally {
      setAddingExtra(false);
    }
  }

  // Summary per student
  function summary(uid: string) {
    let p = 0, a = 0, total = 0;
    scheduledDates.forEach(date => {
      if (isFuture(date)) return;
      total++;
      const st = marks[date]?.[uid];
      if (st === "present") p++;
      else if (st === "absent") a++;
    });
    const pct = total > 0 ? Math.round((p/total)*100) : null;
    return { p, a, pct };
  }

  const prevMonth = () => {
    const d = new Date(yr, mo - 2, 1);
    setMonth(`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`);
  };
  const nextMonth = () => {
    const d = new Date(yr, mo, 1);
    setMonth(`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`);
  };

  const MONTH_NAMES = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];

  return (
    <div style={{ paddingBottom: 32 }}>
      {modal && (
        <StatusModal
          current={marks[modal.date]?.[modal.uid] ?? null}
          onSelect={handleSelect}
          onClose={() => setModal(null)}
        />
      )}
      {showExtraModal && (
        <ExtraClassModal
          month={month}
          existing={new Set(scheduledDates)}
          onAdd={handleAddExtra}
          onClose={() => setShowExtraModal(false)}
        />
      )}

      {/* Header */}
      <div style={{ display:"flex", alignItems:"center", gap:12, marginBottom:16, flexWrap:"wrap" }}>
        <div style={{ fontWeight:700, fontSize:17, color:"#111" }}>Monthly Attendance</div>
        <div style={{ display:"flex", alignItems:"center", gap:6, marginLeft:"auto" }}>
          <button onClick={prevMonth}
            style={{ padding:"4px 10px", borderRadius:6, border:"1px solid #d1d5db",
                     background:"#fff", cursor:"pointer", fontSize:14 }}>‹</button>
          <span style={{ fontSize:14, fontWeight:600, color:"#374151", minWidth:80, textAlign:"center" }}>
            {MONTH_NAMES[mo-1]} {yr}
          </span>
          <button onClick={nextMonth}
            style={{ padding:"4px 10px", borderRadius:6, border:"1px solid #d1d5db",
                     background:"#fff", cursor:"pointer", fontSize:14 }}>›</button>
        </div>
        <button
          onClick={() => setShowExtraModal(true)}
          disabled={addingExtra}
          style={{ padding:"6px 14px", borderRadius:8, border:"none", background:"#4f46e5",
                   color:"#fff", fontWeight:600, fontSize:13, cursor:"pointer",
                   opacity: addingExtra ? 0.5 : 1 }}>
          + Extra Class
        </button>
      </div>

      {err && <div style={s.errBanner}>{err}</div>}

      {loading ? (
        <div style={s.center}>Loading…</div>
      ) : students.length === 0 ? (
        <div style={s.emptyCard}>No students enrolled in this centre.</div>
      ) : scheduledDates.length === 0 ? (
        <div style={s.emptyCard}>No scheduled classes this month. Add an extra class to begin.</div>
      ) : (
        <div style={{ overflowX:"auto", WebkitOverflowScrolling:"touch" }}>
          <table style={{ borderCollapse:"collapse", minWidth: 320 + scheduledDates.length * 60, fontSize:12 }}>
            <thead>
              <tr>
                <th style={{ ...thStyle, minWidth:130, textAlign:"left", position:"sticky", left:0,
                              background:"#f9fafb", zIndex:2 }}>
                  Student
                </th>
                {scheduledDates.map(date => {
                  const isExtra = extraDates.has(date);
                  const isTod   = date === todayStr;
                  return (
                    <th key={date} style={{ ...thStyle, minWidth:54,
                        background: isTod ? "#eff6ff" : isExtra ? "#fdf4ff" : "#f9fafb",
                        color: isTod ? "#1d4ed8" : isExtra ? "#7c3aed" : "#374151" }}>
                      <div>{new Date(date+"T00:00:00").toLocaleDateString("en-IN",{day:"2-digit"})}</div>
                      <div style={{ fontWeight:400, fontSize:10, color:"#9ca3af" }}>
                        {new Date(date+"T00:00:00").toLocaleDateString("en-IN",{weekday:"short"})}
                      </div>
                      {isExtra && <div style={{ fontSize:9, color:"#7c3aed" }}>extra</div>}
                    </th>
                  );
                })}
                <th style={{ ...thStyle, minWidth:36 }}>P</th>
                <th style={{ ...thStyle, minWidth:36 }}>A</th>
                <th style={{ ...thStyle, minWidth:46 }}>%</th>
              </tr>
            </thead>
            <tbody>
              {students.map((st, idx) => {
                const { p, a, pct } = summary(st.uid);
                return (
                  <tr key={st.uid} style={{ background: idx%2===0 ? "#fff" : "#f9fafb" }}>
                    <td style={{ ...tdStyle, position:"sticky", left:0,
                                 background: idx%2===0 ? "#fff" : "#f9fafb", zIndex:1,
                                 fontWeight:500, color:"#111" }}>
                      <div>{st.name}</div>
                      <div style={{ fontSize:10, color:"#9ca3af" }}>{st.instrument}</div>
                      <BreakControl student={st} onChanged={onDone} />
                    </td>
                    {scheduledDates.map(date => {
                      const future  = isFuture(date);
                      const status  = marks[date]?.[st.uid] ?? null;
                      const isSaving= saving === `${date}|${st.uid}`;
                      return (
                        <td key={date}
                          onClick={() => openModal(date, st.uid)}
                          style={{ ...tdStyle, textAlign:"center", cursor: future ? "default" : "pointer",
                                   background: future ? "#f3f4f6"
                                     : status ? STATUS_BG[status] : "#fff",
                                   color: status ? STATUS_COLOR[status] : "#9ca3af",
                                   opacity: isSaving ? 0.5 : 1,
                                   transition:"background 0.15s" }}>
                          {isSaving ? "…"
                            : future ? <span style={{ color:"#d1d5db" }}>–</span>
                            : status ? STATUS_LABEL[status].split(" ")[0]
                            : "·"}
                        </td>
                      );
                    })}
                    <td style={{ ...tdStyle, textAlign:"center", fontWeight:600, color:"#166534" }}>{p}</td>
                    <td style={{ ...tdStyle, textAlign:"center", fontWeight:600, color:"#991b1b" }}>{a}</td>
                    <td style={{ ...tdStyle, textAlign:"center", fontWeight:700,
                                 color: pct===null?"#9ca3af":pct>=75?"#166534":pct>=50?"#92400e":"#991b1b" }}>
                      {pct===null ? "–" : `${pct}%`}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const thStyle: React.CSSProperties = {
  padding: "8px 6px", borderBottom: "2px solid #e5e7eb",
  fontWeight: 600, fontSize: 11, color: "#374151", whiteSpace: "nowrap",
};
const tdStyle: React.CSSProperties = {
  padding: "7px 5px", borderBottom: "1px solid #f3f4f6",
  fontSize: 11, whiteSpace: "nowrap",
};

// ═══════════════════════════════════════════════════════════════════════════════
// STUDENTS VIEW
// ═══════════════════════════════════════════════════════════════════════════════

function StudentsView({ students, teacherUid, onViewProgress, showProgress = true, onOpenProfile }: {
  /** Click a name → that student's profile. */
  onOpenProfile?: (s: StudentRow) => void;
  /** Progress bars column — off on the Students tab (Progress has its own tab). */
  showProgress?: boolean;
  students:       StudentRow[];
  teacherUid:     string;
  onViewProgress: (s: StudentRow) => void;
}) {
  const [progressMap,     setProgressMap]     = useState<Record<string, number>>({});
  const [feeFor,          setFeeFor]          = useState<string | null>(null);
  const [successMsg,      setSuccessMsg]      = useState("");

  useEffect(() => {
    (async () => {
      const map: Record<string, number> = {};
      await Promise.all(students.map(async st => {
        try {
          const [progress, { lessons }] = await Promise.all([
            getProgressByStudent(st.uid),
            getLessonsForStudent(st.uid),
          ]);
          const allItems = lessons.flatMap(l => l.items);
          const pm: Record<string, StudentLessonProgress> = {};
          progress.forEach(p => { pm[p.itemId] = p; });
          map[st.uid] = calcOverallPercent(allItems, pm);
        } catch {
          map[st.uid] = 0;
        }
      }));
      setProgressMap(map);
    })();
  }, [students]);

  if (students.length === 0) {
    return <div style={s.emptyCard}>No students enrolled in this centre.</div>;
  }

  return (
    <div>
      {successMsg && (
        <div style={{ background: "#f0f9ff", border: "1px solid #7dd3fc", borderRadius: 8, padding: "10px 16px", fontSize: 13, color: "#0369a1", marginBottom: 14, display: "flex", justifyContent: "space-between" }}>
          {successMsg}
          <button onClick={() => setSuccessMsg("")} style={{ background: "none", border: "none", cursor: "pointer", color: "#0369a1", fontWeight: 700 }}>✕</button>
        </div>
      )}
      <div style={s.sectionTitle}>Students ({students.length})</div>
      <div style={s.card}>
        <table style={s.table}>
          <thead>
            <tr>
              {(showProgress ? ["Name", "Course", "Progress", "Fee", "Status", ""] : ["Name", "Course", "Fee", "Status", ""]).map(h => (
                <th key={h} style={s.th}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {students.map(st => {
              const pct = progressMap[st.uid] ?? null;
              const feeOpen = feeFor === st.uid;
              return (
                <Fragment key={st.uid}>
                <tr style={s.tr}>
                  <td style={{ ...s.td, fontWeight: 600, color: "#111" }}>
                    {onOpenProfile ? (
                      <button type="button" onClick={() => onOpenProfile(st)} title="View profile"
                        className="hover:underline"
                        style={{ background: "none", border: "none", padding: 0, font: "inherit", fontWeight: 600, color: "#4338ca", cursor: "pointer", textAlign: "left" }}>
                        {st.name}
                      </button>
                    ) : st.name}
                  </td>
                  <td style={s.td}>{st.instrument}</td>
                  {showProgress && (
                  <td style={{ ...s.td, minWidth: 140 }}>
                    {pct === null ? <span style={{ color: "#9ca3af" }}>—</span> : <ProgressBar pct={pct} />}
                  </td>
                  )}
                  <td style={s.td}>
                    <button type="button" onClick={() => setFeeFor(feeOpen ? null : st.uid)}
                      title="Last 3 months of fee payments"
                      style={{ background: feeOpen ? "#eef2ff" : "#fff", border: "1px solid #c7d2fe", borderRadius: 6, padding: "3px 10px", fontSize: 12, fontWeight: 600, color: "#4338ca", cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" }}>
                      {st.monthlyFee ? `₹${st.monthlyFee.toLocaleString("en-IN")}` : "Fee"} {feeOpen ? "▴" : "▾"}
                    </button>
                  </td>
                  <td style={s.td}><StatusBadge status={st.status} /></td>
                  <td style={{ ...s.td, display: "flex", gap: 6, flexWrap: "wrap" as const }}>
                    {st.status === "break_requested" && (
                      <span style={{ background: "#e0f2fe", color: "#0369a1", borderRadius: 6, padding: "4px 10px", fontSize: 11, fontWeight: 600 }}>
                        ⏳ Break Pending
                      </span>
                    )}
                    {st.status === "on_break" && (
                      <span style={{ background: "#f0f9ff", color: "#0284c7", borderRadius: 6, padding: "4px 10px", fontSize: 11, fontWeight: 600 }}>
                        On break{st.breakEndDate ? ` until ${fmtBreakDate(st.breakEndDate)}` : ""}
                      </span>
                    )}
                  </td>
                </tr>
                {feeOpen && (
                  <tr>
                    <td colSpan={showProgress ? 6 : 5} style={{ padding: "10px 16px 14px", background: "#f8fafc", borderBottom: "1px solid #eef2f7" }}>
                      <FeeHistoryPanel uid={st.uid} />
                    </td>
                  </tr>
                )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

    </div>
  );
}

/** Screening diagnostic pop-up (Progress page). */
function DiagnosticModal({ student, onClose }: { student: { uid: string; name: string }; onClose: () => void }) {
  const [diagResult,  setDiagResult]  = useState<ScreeningResult | null>(null);
  const [diagLoading, setDiagLoading] = useState(true);
  useEffect(() => {
    let live = true;
    getScreeningByStudent(student.uid)
      .then(r => { if (live) setDiagResult(r); })
      .catch(() => { /* show empty */ })
      .finally(() => { if (live) setDiagLoading(false); });
    return () => { live = false; };
  }, [student.uid]);
  const diagStudent = student;
  return (
    <div>
      {(
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div style={{ background: "#fff", borderRadius: 14, padding: 24, width: "100%", maxWidth: 480, boxShadow: "0 20px 60px rgba(0,0,0,0.18)", maxHeight: "90dvh", overflowY: "auto" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 16 }}>
              <div>
                <div style={{ fontWeight: 700, fontSize: 16, color: "#111" }}>🎹 Screening Diagnostic</div>
                <div style={{ fontSize: 13, color: "#6b7280" }}>{diagStudent.name}</div>
              </div>
              <button onClick={onClose} style={{ background: "none", border: "none", fontSize: 18, cursor: "pointer", color: "#9ca3af", padding: 4 }}>✕</button>
            </div>
            {diagLoading ? (
              <div style={{ textAlign: "center", padding: "32px 0", color: "#9ca3af", fontSize: 14 }}>Loading diagnostic…</div>
            ) : diagResult ? (
              <DiagnosticCard result={diagResult} compact />
            ) : (
              <div style={{ textAlign: "center", padding: "32px 0", color: "#9ca3af", fontSize: 14 }}>No screening record found for this student.</div>
            )}
          </div>
        </div>
      )}

    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// PROGRESS VIEW
// ═══════════════════════════════════════════════════════════════════════════════

function ProgressView({ student, teacherUid, teacherRole }: {
  student:     StudentRow;
  teacherUid:  string;
  teacherRole: Role;
}) {
  type LessonWithItems = Lesson & { items: LessonItem[] };

  const [lessons, setLessons]         = useState<LessonWithItems[]>([]);
  const [progressMap, setProgressMap] = useState<Record<string, StudentLessonProgress>>({});
  const [unlockedMap, setUnlockedMap] = useState<Record<string, boolean>>({});
  const [loading, setLoading]         = useState(true);
  const [actionErr, setActionErr]     = useState<string | null>(null);
  const [busy, setBusy]               = useState<string | null>(null);

  async function load() {
    try {
      const [{ lessons: ls }, progress] = await Promise.all([
        getLessonsForStudent(student.uid),
        getProgressByStudent(student.uid),
      ]);
      const pm: Record<string, StudentLessonProgress> = {};
      progress.forEach(p => { pm[p.itemId] = p; });
      setProgressMap(pm);
      setLessons(ls);

      // Unlock state per item
      const um: Record<string, boolean> = {};
      for (const lesson of ls) {
        for (const item of lesson.items) {
          um[item.id] = await isItemUnlocked(student.uid, lesson, item, ls, lesson.items);
        }
      }
      setUnlockedMap(um);
    } catch (err) {
      console.error("ProgressView load error:", err);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(); }, [student.uid]); // eslint-disable-line react-hooks/exhaustive-deps

  async function handleAddAttempt(lesson: LessonWithItems, item: LessonItem) {
    setActionErr(null);
    setBusy(item.id);
    try {
      await addAttempt(student.uid, lesson.id, item.id, teacherUid, teacherRole, null);
      await load();
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : "Failed to add attempt.");
    } finally {
      setBusy(null);
    }
  }

  async function handleMarkComplete(lesson: LessonWithItems, item: LessonItem) {
    setActionErr(null);
    setBusy(item.id);
    try {
      await markItemCompleted(student.uid, lesson.id, item.id, teacherUid, teacherRole);
      await load();
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : "Failed to mark complete.");
    } finally {
      setBusy(null);
    }
  }

  if (loading) return <div style={s.center}>Loading progress…</div>;

  const allItems   = lessons.flatMap(l => l.items);
  const overallPct = calcOverallPercent(allItems, progressMap);

  return (
    <div>
      <div style={s.sectionHeader}>
        <div style={s.sectionTitle}>{student.name} — Lesson Progress</div>
        <span style={s.overallBadge}>{overallPct}% overall</span>
      </div>

      {actionErr && <div style={s.errBanner}>{actionErr}</div>}

      {lessons.length === 0 ? (
        <div style={s.emptyCard}>No lessons available for this student.</div>
      ) : (
        lessons.map(lesson => {
          const lessonPct = calcLessonPercent(lesson.items, progressMap);
          return (
            <div key={lesson.id} style={s.lessonBlock}>
              <div style={s.lessonHeader}>
                <span style={s.lessonTitle}>{lesson.title}</span>
                <span style={s.lessonPct}>{lessonPct}%</span>
              </div>
              <ProgressBar pct={lessonPct} />
              <div style={s.itemList}>
                {lesson.items.map(item => {
                  const prog     = progressMap[item.id];
                  const attempts = prog?.totalAttempts ?? 0;
                  const done     = prog?.completed ?? false;
                  const unlocked = unlockedMap[item.id] ?? false;
                  const isBusy   = busy === item.id;

                  return (
                    <div key={item.id} style={{ ...s.itemRow, opacity: unlocked ? 1 : 0.45 }}>
                      <div style={s.itemLeft}>
                        <TypeBadge type={item.type} />
                        <span style={s.itemTitle}>{item.title}</span>
                        {!unlocked && <span style={s.lockedHint}>🔒 locked</span>}
                      </div>
                      <div style={s.itemRight}>
                        {done ? (
                          <span style={s.doneBadge}>✔ Done</span>
                        ) : (
                          <>
                            <span style={s.attemptCount}>{attempts}/{item.maxAttempts}</span>
                            <button
                              style={{
                                ...s.btnSm,
                                opacity: (!unlocked || isBusy || attempts >= item.maxAttempts) ? 0.4 : 1,
                              }}
                              disabled={!unlocked || isBusy || attempts >= item.maxAttempts}
                              onClick={() => handleAddAttempt(lesson, item)}
                            >
                              {isBusy ? "…" : "+ Attempt"}
                            </button>
                            {attempts > 0 && (
                              <button
                                style={{ ...s.btnSuccess, opacity: (!unlocked || isBusy) ? 0.4 : 1 }}
                                disabled={!unlocked || isBusy}
                                onClick={() => handleMarkComplete(lesson, item)}
                              >
                                {isBusy ? "…" : "Mark Done"}
                              </button>
                            )}
                          </>
                        )}
                      </div>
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

// ═══════════════════════════════════════════════════════════════════════════════
// SHARED SUB-COMPONENTS
// ═══════════════════════════════════════════════════════════════════════════════

function InsightCard({ label, value, color, small }: {
  label: string; value: string; color: string; small?: boolean;
}) {
  return (
    <div style={s.insightCard}>
      <div style={{ ...s.insightAccent, background: color }} />
      <div style={s.insightBody}>
        <div style={s.insightLabel}>{label}</div>
        <div style={{ ...s.insightValue, color, fontSize: small ? 15 : 26 }}>{value}</div>
      </div>
    </div>
  );
}

// ─── Students tab: one student's profile (read-only) ──────────────────────────
function StudentProfilePanel({ student, centreName, progressPct, onBack, onViewProgress }: {
  student: StudentRow; centreName: string; progressPct: number | null;
  onBack: () => void; onViewProgress: () => void;
}) {
  const [d, setD] = useState<Record<string, unknown> | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let live = true;
    setD(null); setErr("");
    getDoc(doc(db, "users", student.uid))
      .then(snap => { if (live) setD(snap.exists() ? snap.data() : {}); })
      .catch(e => { if (live) setErr(e instanceof Error ? e.message : "Could not load this student."); });
    return () => { live = false; };
  }, [student.uid]);

  const txt = (k: string) => (d && typeof d[k] === "string" ? (d[k] as string).trim() : "");
  const when = (v: unknown): string => {
    const raw = v && typeof v === "object" && "toDate" in (v as object) ? (v as { toDate: () => Date }).toDate()
      : typeof v === "string" || typeof v === "number" ? new Date(v) : null;
    return raw && !isNaN(raw.getTime()) ? raw.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "";
  };
  const photo = ["photo", "photoURL", "photoUrl", "avatarUrl"].map(txt).find(Boolean) ?? "";
  const initials = student.name.split(/\s+/).filter(Boolean).map(p => p[0]).slice(0, 2).join("").toUpperCase() || "?";
  const instruments = d && Array.isArray(d.instruments) ? (d.instruments as string[]).join(", ") : "";
  const address = [txt("address1"), txt("address2")].filter(Boolean).join(", ");
  const fields: [string, string][] = [
    ["Admission no.", txt("admissionNo") || txt("admissionNumber")],
    ["Course", student.instrument !== "—" ? student.instrument : ""],
    ["Course level", txt("courseLevel")],
    ["Instrument", txt("instrument") || instruments],
    ["Centre", centreName],
    ["Joined", when(d?.admissionDate) || when(d?.createdAt)],
    ["Date of birth", txt("dob")],
    ["Age", txt("age") || (typeof d?.age === "number" ? String(d.age) : "")],
    ["Parent / guardian", txt("parentName")],
    ["Phone", txt("phone")],
    ["Email", txt("email")],
    ["School / work", txt("schoolCompany")],
    ["Musical skill", txt("musicalSkill")],
    ["Address", address],
  ];

  return (
    <div>
      <button style={s.backBtn} onClick={onBack}>← Back to Students</button>
      {err ? <div style={s.emptyCard}>{err}</div> : !d ? <div style={s.center}>Loading…</div> : (
        <div style={{ border: "1px solid #e5e7eb", borderRadius: 14, overflow: "hidden" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 16, padding: "18px 20px", background: "linear-gradient(120deg, #eef2ff, #f5f3ff)", borderBottom: "1px solid #e5e7eb", flexWrap: "wrap" }}>
            {photo ? (
              // eslint-disable-next-line @next/next/no-img-element -- data URLs / storage URLs
              <img src={photo} alt={student.name} style={{ width: 64, height: 64, borderRadius: "50%", objectFit: "cover", border: "2px solid #fff", boxShadow: "0 2px 8px rgba(0,0,0,0.12)" }} />
            ) : (
              <span aria-hidden style={{ width: 64, height: 64, borderRadius: "50%", background: "#4f46e5", color: "#fff", display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 22, fontWeight: 700 }}>{initials}</span>
            )}
            <div style={{ flex: 1, minWidth: 160 }}>
              <div style={{ fontSize: 19, fontWeight: 700, color: "#111827" }}>{student.name}</div>
              <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 6, flexWrap: "wrap" }}>
                <StatusBadge status={student.status} />
                {progressPct !== null && (
                  <span style={{ fontSize: 12, fontWeight: 600, color: "#4338ca" }}>Syllabus {progressPct}%</span>
                )}
              </div>
            </div>
            <button type="button" onClick={onViewProgress} style={s.linkBtn}>View Progress →</button>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))" }}>
            {fields.filter(([, v]) => v).map(([label, value]) => (
              <div key={label} style={{ padding: "11px 20px", borderBottom: "1px solid #f1f5f9" }}>
                <div style={{ fontSize: 10.5, fontWeight: 700, color: "#9ca3af", textTransform: "uppercase", letterSpacing: "0.06em" }}>{label}</div>
                <div style={{ fontSize: 13.5, color: "#111827", marginTop: 3, overflowWrap: "anywhere" }}>{value}</div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Progress tab: the centre's syllabus progress at a glance ─────────────────
function ProgressOverview({ rows, loading, onOpen, students = [] }: {
  rows: StudentProgress[]; loading: boolean; onOpen: (uid: string) => void;
  /** For the Diagnostic button (only students with a screening). */
  students?: StudentRow[];
}) {
  const [diagFor, setDiagFor] = useState<{ uid: string; name: string } | null>(null);
  const [questFor, setQuestFor] = useState<{ uid: string; name: string } | null>(null);
  // Course badge + width: the syllabus picker gets a narrower, balanced window.
  const [questMeta, setQuestMeta] = useState<{ course: string; choosing: boolean } | null>(null);
  useEffect(() => { setQuestMeta(null); }, [questFor?.uid]);
  useEffect(() => {
    if (!questFor) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setQuestFor(null); } };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [questFor]);
  if (loading) return <div style={s.center}>Loading…</div>;
  if (rows.length === 0) return <div style={s.emptyCard}>No students enrolled in this centre.</div>;
  const sorted = [...rows].sort((a, b) => a.pct - b.pct || a.name.localeCompare(b.name));   // lowest first
  const avg = Math.round(rows.reduce((n, r) => n + r.pct, 0) / rows.length);
  const onTrack = rows.filter(r => r.pct >= 80).length;
  const midway  = rows.filter(r => r.pct >= 40 && r.pct < 80).length;
  const behind  = rows.filter(r => r.pct < 40).length;
  const tile = (label: string, value: string, color: string) => (
    <div style={{ flex: "1 1 120px", padding: "10px 14px", borderRadius: 10, border: "1px solid #eef2f7", background: "#f8fafc", borderLeft: `4px solid ${color}` }}>
      <div style={{ fontSize: 10.5, fontWeight: 700, color: "#6b7280", textTransform: "uppercase", letterSpacing: "0.06em" }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 700, color: "#111827", fontVariantNumeric: "tabular-nums", marginTop: 2 }}>{value}</div>
    </div>
  );
  return (
    <div>
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap", marginBottom: 14 }}>
        {tile("Average", `${avg}%`, "#4f46e5")}
        {tile("On track (80%+)", String(onTrack), "#16a34a")}
        {tile("Midway (40–79%)", String(midway), "#f59e0b")}
        {tile("Needs attention (<40%)", String(behind), "#dc2626")}
      </div>
      <div style={s.sectionTitle}>Syllabus progress · lowest first</div>
      <div style={s.card}>
        <table style={s.table}>
          <thead>
            <tr>{["Student", "Course", "Progress"].map(h => <th key={h} style={s.th}>{h}</th>)}</tr>
          </thead>
          <tbody>
            {sorted.map(r => (
              <tr key={r.uid} style={{ ...s.tr, cursor: "pointer" }} onClick={() => onOpen(r.uid)}>
                <td style={{ ...s.td, fontWeight: 600, color: "#111" }}>{r.name}</td>
                <td style={s.td}>{r.instrument}</td>
                <td style={{ ...s.td, minWidth: 260, padding: "16px 16px 18px" }}>
                  <ProgressBar pct={r.pct} />
                  {/* Quest + Diagnostic under the bar, as big tabs */}
                  <div onClick={e => e.stopPropagation()}
                    style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10, marginTop: 14 }}>
                    <button type="button" onClick={() => setQuestFor({ uid: r.uid, name: r.name })}
                      className="transition-colors hover:bg-indigo-100"
                      style={{ padding: "12px 14px", borderRadius: 10, border: "1px solid #c7d2fe", background: "#eef2ff", color: "#4338ca", fontSize: 14, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
                      📚 Quest
                    </button>
                    {students.find(x => x.uid === r.uid)?.hasScreening ? (
                      <button type="button" onClick={() => setDiagFor({ uid: r.uid, name: r.name })}
                        className="transition-colors hover:bg-violet-100"
                        style={{ padding: "12px 14px", borderRadius: 10, border: "1px solid #ddd6fe", background: "#f5f3ff", color: "#6d28d9", fontSize: 14, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
                        🎹 Diagnostic
                      </button>
                    ) : (
                      <div title="No screening on record"
                        style={{ padding: "12px 14px", borderRadius: 10, border: "1px dashed #e5e7eb", background: "#f9fafb", color: "#9ca3af", fontSize: 14, fontWeight: 600, textAlign: "center" }}>
                        🎹 No diagnostic
                      </div>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {diagFor && <DiagnosticModal student={diagFor} onClose={() => setDiagFor(null)} />}
      {questFor && (
        <div onClick={() => setQuestFor(null)}
          style={{ position: "fixed", inset: 0, background: "rgba(15,23,42,0.5)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div onClick={e => e.stopPropagation()}
            role="dialog" aria-modal="true" aria-label={`Quest — ${questFor.name}`}
            style={{ background: "#fff", borderRadius: 16, border: "1px solid #eef2f7", width: "100%", maxWidth: questMeta?.choosing ? 680 : 960,
                     maxHeight: "90dvh", display: "flex", flexDirection: "column", boxShadow: "0 24px 64px rgba(15,23,42,0.25)", overflow: "hidden",
                     transition: "max-width 0.2s ease" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "16px 20px", borderBottom: "1px solid #f1f5f9",
                          background: "linear-gradient(180deg, #fafaff 0%, #fff 100%)" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 12, minWidth: 0 }}>
                <span aria-hidden style={{ flexShrink: 0, width: 40, height: 40, borderRadius: 12, background: "#eef2ff", color: "#4338ca",
                                           display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 20 }}>📚</span>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "#6366f1" }}>Quest</div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 2 }}>
                    <span style={{ fontSize: 17, fontWeight: 800, color: "#111827", letterSpacing: "-0.01em" }}>{questFor.name}</span>
                    {questMeta?.course && (
                      <span style={{ fontSize: 11.5, fontWeight: 700, color: "#4338ca", background: "#eef2ff", border: "1px solid #c7d2fe", borderRadius: 999, padding: "2px 10px", whiteSpace: "nowrap" }}>
                        {questMeta.course}
                      </span>
                    )}
                  </div>
                </div>
              </div>
              <button type="button" onClick={() => setQuestFor(null)} aria-label="Close"
                className="transition-colors hover:bg-gray-50"
                style={{ flexShrink: 0, height: 34, padding: "0 14px", borderRadius: 10, border: "1px solid #e5e7eb", background: "#fff", color: "#374151", fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
                Close ✕
              </button>
            </div>
            <div style={{ overflowY: "auto", padding: "12px 20px 20px" }}>
              <StudentSyllabusContent studentId={questFor.uid} hideBackBar onStatus={setQuestMeta} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ProgressBar({ pct }: { pct: number }) {
  const color = pct >= 80 ? "#16a34a" : pct >= 40 ? "#f59e0b" : "#dc2626";
  return (
    <div style={{ position: "relative", paddingTop: 10 }}>
      <div style={s.barTrack}>
        <div style={{ ...s.barFill, width: `${pct}%`, background: color }} />
      </div>
      <span style={s.barLabel}>{pct}%</span>
    </div>
  );
}

function TypeBadge({ type }: { type: string }) {
  const map: Record<string, { bg: string; color: string }> = {
    concept:   { bg: "#dbeafe", color: "#1d4ed8" },
    exercise:  { bg: "#fef3c7", color: "#b45309" },
    songsheet: { bg: "#f3e8ff", color: "#7c3aed" },
  };
  const c = map[type] ?? { bg: "#f3f4f6", color: "#374151" };
  return (
    <span style={{ ...s.typeBadge, background: c.bg, color: c.color }}>
      {type.charAt(0).toUpperCase() + type.slice(1)}
    </span>
  );
}

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, React.CSSProperties> = {
    active:                 { background: "#dcfce7", color: "#16a34a" },
    scheduled:              { background: "#dbeafe", color: "#1d4ed8" },
    completed:              { background: "#f3f4f6", color: "#6b7280" },
    ghost:                  { background: "#fef2f2", color: "#dc2626" },
    inactive:               { background: "#f3f4f6", color: "#6b7280" },
    deactivation_requested: { background: "#fef9c3", color: "#b45309" },
    break_requested:        { background: "#e0f2fe", color: "#0369a1" },
    on_break:               { background: "#f0f9ff", color: "#0284c7" },
  };
  return (
    <span style={{ ...s.badge, ...(map[status] ?? map.inactive) }}>
      {status.replace(/_/g, " ")}
    </span>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const s: Record<string, React.CSSProperties> = {
  page:       { maxWidth: 860, margin: "0 auto", paddingBottom: 40 },
  center:     { padding: "60px 0", textAlign: "center", fontSize: 14, color: "#9ca3af" },
  emptyState: { padding: "48px 24px", textAlign: "center", fontSize: 14, color: "#9ca3af", background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, marginTop: 24 },

  // Top bar
  topBar:      { display: "flex", alignItems: "center", justifyContent: "space-between", background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, padding: "16px 20px", marginBottom: 12 },
  topBarLeft:  { display: "flex", flexDirection: "column", gap: 2 },
  topBarRight: { display: "flex", alignItems: "center" },
  teacherName: { fontSize: 18, fontWeight: 700, color: "#111" },
  todayDate:   { fontSize: 12, color: "#9ca3af" },
  centerBadge: { padding: "6px 14px", background: "#ede9fe", color: "#4f46e5", borderRadius: 99, fontSize: 12, fontWeight: 600 },
  backBtn:     { background: "none", border: "none", color: "#4f46e5", fontSize: 13, fontWeight: 600, cursor: "pointer", padding: "0 0 16px", display: "block" },

  // Centre tab bar
  tabBar:    { display: "flex", gap: 4, marginBottom: 20, overflowX: "auto", paddingBottom: 2 },
  tab:       { background: "#f3f4f6", border: "1px solid #e5e7eb", borderRadius: 8, padding: "8px 18px", fontSize: 13, fontWeight: 500, color: "#6b7280", cursor: "pointer", whiteSpace: "nowrap" as const, transition: "all 0.12s" },
  tabActive: { background: "#ede9fe", border: "1px solid #c4b5fd", color: "#4f46e5", fontWeight: 700 },

  // Insights
  insightRow:   { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 14, marginBottom: 28 },
  insightCard:  { background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, overflow: "hidden", display: "flex", flexDirection: "column" },
  insightAccent:{ height: 4 },
  insightBody:  { padding: "14px 18px" },
  insightLabel: { fontSize: 11, fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.05em", color: "#9ca3af", marginBottom: 6 },
  insightValue: { fontWeight: 700, lineHeight: 1.2 },

  // Section
  sectionHeader:{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12, marginTop: 28 },
  sectionTitle: { fontSize: 13, fontWeight: 700, color: "#374151", textTransform: "uppercase", letterSpacing: "0.05em" },

  // Classes
  classGrid:    { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 14, marginBottom: 8 },
  classCard:    { background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, padding: "16px 18px", display: "flex", flexDirection: "column", gap: 10 },
  classTime:    { fontSize: 18, fontWeight: 700, color: "#111" },
  classInfo:    { display: "flex", alignItems: "center", gap: 8 },
  classStudents:{ fontSize: 12, color: "#6b7280" },

  createClassCard: { display: "flex", alignItems: "center", gap: 10, background: "#f9fafb", border: "1px solid #e5e7eb", borderRadius: 10, padding: "12px 16px", marginBottom: 14, flexWrap: "wrap" },
  fieldLabel:   { fontSize: 12, fontWeight: 500, color: "#6b7280" },
  timeInput:    { padding: "6px 10px", border: "1px solid #d1d5db", borderRadius: 6, fontSize: 13, color: "#111" },

  emptyCard:    { background: "#f9fafb", border: "1px solid #e5e7eb", borderRadius: 10, padding: "24px", textAlign: "center", fontSize: 13, color: "#9ca3af" },

  // Student preview
  previewList:  { background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, overflow: "hidden" },
  previewRow:   { display: "flex", alignItems: "center", gap: 12, padding: "12px 18px", borderBottom: "1px solid #f3f4f6" },
  previewName:  { flex: 1, fontSize: 13, fontWeight: 600, color: "#111" },
  previewInst:  { fontSize: 12, color: "#6b7280", minWidth: 80 },
  moreRow:      { padding: "10px 18px", fontSize: 12, color: "#9ca3af" },

  // Attendance
  attActions:   { display: "flex", alignItems: "center", gap: 8, marginBottom: 14 },
  attCount:     { marginLeft: "auto", fontSize: 13, fontWeight: 600, color: "#4f46e5" },
  attList:      { background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, overflow: "hidden", marginBottom: 16 },
  attRow:       { display: "flex", alignItems: "center", gap: 12, padding: "12px 18px", borderBottom: "1px solid #f3f4f6" },
  attName:      { flex: 1, fontSize: 13, fontWeight: 600, color: "#111" },
  attInst:      { fontSize: 12, color: "#6b7280", minWidth: 80 },
  attToggle:    { border: "none", borderRadius: 20, padding: "5px 16px", fontSize: 12, fontWeight: 600, cursor: "pointer" },
  attPresent:   { background: "#dcfce7", color: "#16a34a" },
  attAbsent:    { background: "#fef2f2", color: "#dc2626" },
  attFooter:    { display: "flex", alignItems: "center", justifyContent: "flex-end", marginTop: 8 },

  // Table
  card:  { background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, overflow: "hidden", marginBottom: 16 },
  table: { width: "100%", borderCollapse: "collapse", fontSize: 13 },
  th:    { textAlign: "left", padding: "9px 16px", fontSize: 11, fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.05em", color: "#9ca3af", borderBottom: "1px solid #e5e7eb", background: "#f9fafb" },
  tr:    { borderBottom: "1px solid #f3f4f6" },
  td:    { padding: "12px 16px", color: "#6b7280", verticalAlign: "middle" },

  // Progress / lessons
  overallBadge: { padding: "4px 14px", background: "#ede9fe", color: "#4f46e5", borderRadius: 99, fontSize: 13, fontWeight: 600 },
  lessonBlock:  { background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, padding: "16px 18px", marginBottom: 14 },
  lessonHeader: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 },
  lessonTitle:  { fontSize: 14, fontWeight: 700, color: "#111" },
  lessonPct:    { fontSize: 13, fontWeight: 700, color: "#4f46e5" },
  itemList:     { display: "flex", flexDirection: "column", gap: 8, marginTop: 12 },
  itemRow:      { display: "flex", alignItems: "center", justifyContent: "space-between", padding: "8px 0", borderBottom: "1px solid #f3f4f6", gap: 12, flexWrap: "wrap" },
  itemLeft:     { display: "flex", alignItems: "center", gap: 8, flex: 1, minWidth: 0 },
  itemRight:    { display: "flex", alignItems: "center", gap: 8, flexShrink: 0 },
  itemTitle:    { fontSize: 13, color: "#111", fontWeight: 500 },
  lockedHint:   { fontSize: 11, color: "#9ca3af" },
  attemptCount: { fontSize: 12, color: "#6b7280", minWidth: 40, textAlign: "center" },
  doneBadge:    { padding: "3px 12px", background: "#dcfce7", color: "#16a34a", borderRadius: 99, fontSize: 12, fontWeight: 600 },

  // Progress bar
  barTrack: { height: 8, background: "#e5e7eb", borderRadius: 99, overflow: "hidden" },
  barFill:  { height: "100%", borderRadius: 99, transition: "width 0.3s ease" },
  barLabel: { position: "absolute", right: 0, top: 0, fontSize: 11, fontWeight: 600, color: "#6b7280" },

  // Badges + buttons
  typeBadge: { display: "inline-block", padding: "2px 10px", borderRadius: 99, fontSize: 11, fontWeight: 600, flexShrink: 0 },
  badge:     { display: "inline-block", padding: "2px 10px", borderRadius: 99, fontSize: 11, fontWeight: 600 },
  btnPrimary:{ background: "#4f46e5", color: "#fff", border: "none", borderRadius: 8, padding: "8px 16px", fontSize: 13, fontWeight: 600, cursor: "pointer" },
  btnGhost:  { background: "transparent", color: "#6b7280", border: "1px solid #e5e7eb", borderRadius: 8, padding: "8px 16px", fontSize: 13, fontWeight: 500, cursor: "pointer" },
  btnSm:     { background: "#f3f4f6", color: "#374151", border: "none", borderRadius: 6, padding: "6px 12px", fontSize: 12, fontWeight: 600, cursor: "pointer" },
  btnSuccess:{ background: "#dcfce7", color: "#16a34a", border: "none", borderRadius: 6, padding: "5px 10px", fontSize: 12, fontWeight: 600, cursor: "pointer" },
  btnWarning:{ background: "#fef9c3", color: "#b45309", border: "none", borderRadius: 8, padding: "7px 14px", fontSize: 12, fontWeight: 600, cursor: "pointer" },
  linkBtn:   { background: "none", border: "none", color: "#4f46e5", fontSize: 12, fontWeight: 600, cursor: "pointer", padding: 0 },

  errBanner:     { background: "#fef2f2", border: "1px solid #fecaca", color: "#dc2626", borderRadius: 8, padding: "10px 14px", fontSize: 13, marginBottom: 14 },
  successBanner: { background: "#f0fdf4", border: "1px solid #bbf7d0", color: "#166534", borderRadius: 8, padding: "10px 14px", fontSize: 13, marginBottom: 14 },
  errText:       { fontSize: 12, color: "#dc2626", marginLeft: 8 },
};

// ─── Faculty Suite stat drill-down (Total Students / Weekly Class Avg) ─────────

function FacultyStatModal({ kind, stats, centreName, onOpenCentre, onClose }: {
  kind: "students" | "classAvg";
  stats: {
    students:  { uid: string; centerId: string; name: string; admissionNo: string }[];
    perCentre: { centerId: string; sessions: number; avgPresent: number; presentStudents: number }[];
    weeklyClassAvg: number;
  };
  centreName: (id: string) => string;
  onOpenCentre: (centerId: string) => void;
  onClose: () => void;
}) {
  const [search, setSearch] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // Students grouped by centre, name order within each.
  const groups = useMemo(() => {
    const q = search.trim().toLowerCase();
    const byCentre = new Map<string, typeof stats.students>();
    stats.students
      .filter(st => !q || st.name.toLowerCase().includes(q) || st.admissionNo.toLowerCase().includes(q))
      .forEach(st => byCentre.set(st.centerId, [...(byCentre.get(st.centerId) ?? []), st]));
    return [...byCentre.entries()]
      .map(([cid, list]) => ({ cid, name: centreName(cid), list: list.sort((a, b) => a.name.localeCompare(b.name)) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [stats.students, search, centreName]);

  // Enrolled (active) count per centre, for the class-avg breakdown.
  const enrolled = useMemo(() => {
    const m = new Map<string, number>();
    stats.students.forEach(st => m.set(st.centerId, (m.get(st.centerId) ?? 0) + 1));
    return m;
  }, [stats.students]);
  const centreRows = useMemo(() => {
    const ids = new Set([...stats.perCentre.map(p => p.centerId), ...enrolled.keys()]);
    return [...ids].map(cid => {
      const p = stats.perCentre.find(x => x.centerId === cid);
      return { cid, name: centreName(cid), sessions: p?.sessions ?? 0, avgPresent: p?.avgPresent ?? 0, presentStudents: p?.presentStudents ?? 0, enrolled: enrolled.get(cid) ?? 0 };
    }).sort((a, b) => b.sessions - a.sessions || a.name.localeCompare(b.name));
  }, [stats.perCentre, enrolled, centreName]);

  const title = kind === "students" ? `Active Students (${stats.students.length})` : "Weekly Class Attendance";
  const rowBtn: React.CSSProperties = { width: "100%", textAlign: "left", background: "none", border: "none", cursor: "pointer", font: "inherit", padding: 0 };

  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div role="dialog" aria-modal="true" aria-label={title} onClick={e => e.stopPropagation()}
        style={{ background: "#fff", borderRadius: 14, width: "100%", maxWidth: 560, maxHeight: "85vh", display: "flex", flexDirection: "column", boxShadow: "0 20px 50px rgba(0,0,0,0.25)" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "16px 20px", borderBottom: "1px solid #f3f4f6" }}>
          <div>
            <div style={{ fontSize: 16, fontWeight: 700, color: "#111827" }}>{title}</div>
            <div style={{ fontSize: 12, color: "#6b7280", marginTop: 2 }}>
              {kind === "students"
                ? "Active students with an admission number, across your active centres"
                : `Group classes in the last 7 days · overall avg ${stats.weeklyClassAvg} present per class`}
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" style={{ background: "none", border: "none", fontSize: 18, cursor: "pointer", color: "#6b7280" }}>✕</button>
        </div>

        <div style={{ overflowY: "auto", padding: "12px 20px 18px" }}>
          {kind === "students" ? (
            <>
              <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search by name or admission no…" autoFocus
                style={{ width: "100%", padding: "8px 12px", border: "1px solid #e5e7eb", borderRadius: 8, fontSize: 13, marginBottom: 12, boxSizing: "border-box" }} />
              {groups.length === 0 ? (
                <div style={{ textAlign: "center", color: "#9ca3af", fontSize: 13, padding: "24px 0" }}>
                  {stats.students.length === 0 ? "No active students yet." : "No students match."}
                </div>
              ) : groups.map(g => (
                <div key={g.cid} style={{ marginBottom: 14 }}>
                  <button type="button" onClick={() => onOpenCentre(g.cid)} title={`Open ${g.name}`} className="hover:text-indigo-600"
                    style={{ ...rowBtn, display: "flex", justifyContent: "space-between", fontSize: 12, fontWeight: 700, color: "#374151", textTransform: "uppercase", letterSpacing: "0.04em", marginBottom: 6 }}>
                    <span>{g.name} · {g.list.length}</span><span aria-hidden>→</span>
                  </button>
                  <div style={{ border: "1px solid #f3f4f6", borderRadius: 8 }}>
                    {g.list.map((st, i) => (
                      <div key={st.uid} style={{ display: "flex", justifyContent: "space-between", gap: 10, padding: "7px 12px", fontSize: 13, background: i % 2 ? "#fafafa" : "#fff" }}>
                        <span style={{ fontWeight: 600, color: "#111827" }}>{st.name}</span>
                        <span style={{ fontFamily: "monospace", fontSize: 12, color: "#9ca3af" }}>{st.admissionNo}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </>
          ) : centreRows.length === 0 ? (
            <div style={{ textAlign: "center", color: "#9ca3af", fontSize: 13, padding: "24px 0" }}>No classes recorded this week.</div>
          ) : (
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
              <thead>
                <tr style={{ textAlign: "left", color: "#6b7280", fontSize: 11, textTransform: "uppercase" }}>
                  <th style={{ padding: "6px 4px" }}>Centre</th>
                  <th style={{ padding: "6px 4px" }}>Classes</th>
                  <th style={{ padding: "6px 4px" }}>Avg present</th>
                  <th style={{ padding: "6px 4px" }}>Attended / active</th>
                </tr>
              </thead>
              <tbody>
                {centreRows.map(r => {
                  const pct = r.enrolled > 0 ? Math.round((r.presentStudents / r.enrolled) * 100) : null;
                  return (
                    <tr key={r.cid} onClick={() => onOpenCentre(r.cid)} title={`Open ${r.name} attendance`} className="hover:bg-indigo-50" style={{ cursor: "pointer", borderTop: "1px solid #f3f4f6" }}>
                      <td style={{ padding: "8px 4px", fontWeight: 600, color: "#111827" }}>{r.name}</td>
                      <td style={{ padding: "8px 4px", color: r.sessions ? "#374151" : "#dc2626" }}>{r.sessions || "None"}</td>
                      <td style={{ padding: "8px 4px", fontWeight: 700, color: "#16a34a" }}>{r.sessions ? r.avgPresent : "—"}</td>
                      <td style={{ padding: "8px 4px", color: "#374151" }}>
                        {r.presentStudents} / {r.enrolled}{pct !== null && <span style={{ color: "#9ca3af" }}> ({pct}%)</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
