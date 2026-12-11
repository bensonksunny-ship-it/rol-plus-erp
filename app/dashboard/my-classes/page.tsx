"use client";

import { useState, useEffect, useCallback, useMemo, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { collection, getDocs, onSnapshot, query, where } from "firebase/firestore";
import { db } from "@/services/firebase/firebase";
import ProtectedRoute from "@/components/layout/ProtectedRoute";
import { ROLES, CENTER_STATUS } from "@/config/constants";
import { useAuthContext } from "@/features/auth/AuthContext";
import { useCentreAccess } from "@/hooks/useCentreAccess";
import { isTeacher } from "@/types";
import { courseLabel } from "@/lib/course";
import { isCurrentlyActiveStudent } from "@/lib/activeStudents";
import { normAdmNo } from "@/lib/dedup";
import { centreTeacherUids } from "@/services/center/center.service";
import { centreUnits, unitTitle, type BatchUnit } from "@/lib/batchUnits";
import { getTeacherDisplayName } from "@/lib/teacherName";
import { useWing } from "@/hooks/useWing";
import { wingOf, WING_SHORT } from "@/lib/wing";
import {
  getAttendanceByCentreDate,
  saveCentreAttendance,
  type AttendanceStatus,
} from "@/services/attendance/attendance.service";
import {
  getLessonsForStudent,
  getProgressByStudent,
  calcOverallPercent,
  calcLessonPercent,
  addAttempt,
  markItemCompleted,
  isItemUnlocked,
} from "@/services/lesson/lesson.service";
import type { Center, Role } from "@/types";
import CenterDetailsModal from "@/components/classes/CenterDetailsModal";
import { isScholarship } from "@/lib/scholarship";
import { startStudentBreak } from "@/services/student/break.service";
import { breakEndDate, classDatesBetween, classDaysOf, monthsCovering, type BreakMonths } from "@/lib/studentBreak";
import { BreakCalendar } from "@/components/attendance/BreakCalendar";
import EditCenterModal from "@/components/centre/EditCenterModal";
import type { Lesson, LessonItem, StudentLessonProgress } from "@/types/lesson";

const todayStr = new Date().toISOString().slice(0, 10);

// Day name → JS getDay() number
const DAY_NUM: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

/** Returns scheduled class dates for a centre in descending order (most recent first). */
function scheduledDatesForCentre(centre: Center, weeksBack = 5): string[] {
  const slot = centre.timeSlot ?? "";
  const tokens = slot.toLowerCase().split(/[\s/,–\-]+/);
  const scheduledDays = new Set(tokens.map(t => DAY_NUM[t]).filter(n => n !== undefined));

  // Also support a daysOfWeek array on the doc
  const dowArr = (centre as Center & { daysOfWeek?: string[] }).daysOfWeek ?? [];
  dowArr.forEach(d => {
    const n = DAY_NUM[d.toLowerCase().slice(0, 3)];
    if (n !== undefined) scheduledDays.add(n);
  });

  if (scheduledDays.size === 0) return [];

  const dates: string[] = [];
  const today = new Date();
  const limit = weeksBack * 7;
  for (let i = 0; i <= limit; i++) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    if (scheduledDays.has(d.getDay())) {
      dates.push(d.toISOString().slice(0, 10));
    }
  }
  return dates; // most recent first
}

/** A class card's own schedule (batch days for a batch card) in centre shape. */
function unitScheduleCentre(u: { split: boolean; days: string[]; centre: Center }): Center {
  return u.split ? ({ ...u.centre, timeSlot: "", daysOfWeek: u.days } as Center) : u.centre;
}

// ─── Types ────────────────────────────────────────────────────────────────────

interface StudentRow {
  uid:        string;
  name:       string;
  instrument: string;
  status:     string;
  monthlyFee:  number;
  scholarship: boolean;
}

type LessonWithItems = Lesson & { items: LessonItem[] };

interface StudentData {
  lessons:     LessonWithItems[];
  progressMap: Record<string, StudentLessonProgress>;
  unlockedMap: Record<string, boolean>;
  loading:     boolean;
  error:       string | null;
}

// ─── Page shell ───────────────────────────────────────────────────────────────

export default function MyClassesPage() {
  return (
    <ProtectedRoute allowedRoles={[ROLES.TEACHER, ROLES.ADMIN, ROLES.SUPER_ADMIN, ROLES.DIRECTOR, ROLES.CHIEF_TEACHER]}>
      <Suspense fallback={<div style={s.state}>Loading…</div>}>
        <MyClassesContent />
      </Suspense>
    </ProtectedRoute>
  );
}

// ─── Centre boxes ─────────────────────────────────────────────────────────────
// Every class the user takes as a card — one per centre, or one per batch for a
// centre with 2+ batches (lib/batchUnits). Tapping one selects it; its roster
// and attendance load below.

const DAY_ABBR = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

type ClassUnit = BatchUnit<{ batchId?: string | null }> & { centre: Center };

interface ScheduleSlot { name: string; days: string; time: string }

const sortDays = (days: string[]) =>
  [...days].sort((x, y) => DAY_ABBR.indexOf(x.slice(0, 3)) - DAY_ABBR.indexOf(y.slice(0, 3))).join(" · ");

/** A card's weekly schedule: the batch's own (split), else the centre's batches / time slot. */
function unitSlots(u: ClassUnit, uid: string | null): ScheduleSlot[] {
  if (u.split) return [{ name: "", days: sortDays(u.days), time: u.time.replace("–", " – ") }];
  const c = u.centre;
  const batches = c.batches ?? [];
  if (batches.length === 0) return c.timeSlot ? [{ name: "", days: "", time: c.timeSlot }] : [];
  const mine = uid ? batches.filter(b => (b.teacherUid || c.teacherUid) === uid) : [];
  return (mine.length > 0 ? mine : batches).map(b => ({
    name: "",
    days: sortDays(b.daysOfWeek ?? []),
    time: b.startTime && b.endTime ? `${b.startTime} – ${b.endTime}` : "",
  }));
}

function CentreBoxes({ units, selectedKey, onSelect }: {
  units: ClassUnit[]; selectedKey: string; onSelect: (key: string) => void;
}) {
  // Name only on each card — students, schedule, wing and actions live in the
  // centre pop-up (CenterDetailsModal) opened on click.
  const [hover, setHover] = useState<string | null>(null);
  return (
    <section style={{ marginBottom: 16 }}>
      <div style={s.boxHead}>
        <div>
          <div style={s.boxTitle}>My Centres</div>
          <div style={s.boxSub}>Click a centre to see its details.</div>
        </div>
        <span style={s.boxCount}>{units.length} class{units.length !== 1 ? "es" : ""}</span>
      </div>
      <div role="tablist" aria-label="Classes" style={s.boxGrid}>
        {units.map(u => {
          const active = u.key === selectedKey;
          const lifted = !active && hover === u.key;
          return (
            <button key={u.key} type="button" role="tab" aria-selected={active}
              onClick={() => onSelect(u.key)}
              onMouseEnter={() => setHover(u.key)} onMouseLeave={() => setHover(h => (h === u.key ? null : h))}
              style={{ ...s.box, minHeight: 92, justifyContent: "center", alignItems: "center", textAlign: "center",
                       ...(active ? s.boxActive : {}), ...(lifted ? s.boxHover : {}) }}>
              <div style={{ ...s.boxName, whiteSpace: "normal", color: active ? "#fff" : "#111827" }} title={unitTitle(u)}>
                {unitTitle(u)}
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

function MyClassesContent() {
  const { user } = useAuthContext();

  const centerIds: string[] = user && isTeacher(user) ? user.centerIds ?? [] : [];
  const { isTeacherRole } = useCentreAccess();
  const { wing } = useWing();
  const router       = useRouter();
  const searchParams = useSearchParams();
  const centreParam  = searchParams.get("centerId") ?? "";

  const [centers,          setCenters]          = useState<Center[]>([]);
  const [selectedKey, setSelectedKey] = useState<string>("");
  const [students,         setStudents]         = useState<StudentRow[]>([]);
  const [centersLoading,   setCentersLoading]   = useState(true);
  const [studentsLoading,  setStudentsLoading]  = useState(false);
  const [editCentreOpen,   setEditCentreOpen]   = useState(false);
  const [rosterReload,     setRosterReload]     = useState(0);
  const [studentsError,    setStudentsError]    = useState<string | null>(null);

  // Students view state
  const [view,         setView]         = useState<"students" | "attendance">("students");
  const [expandedUid,  setExpandedUid]  = useState<string | null>(null);
  const [studentData,  setStudentData]  = useState<Record<string, StudentData>>({});
  const [busy,         setBusy]         = useState<string | null>(null);
  const [actionErr,    setActionErr]    = useState<string | null>(null);

  // Attendance view state
  const [attDate,      setAttDate]      = useState<string>(todayStr);
  const [attMap,       setAttMap]       = useState<Record<string, AttendanceStatus>>({});
  const [attPickerUid, setAttPickerUid] = useState<string | null>(null);
  // Mark break → calendar pop-up: the student and the break's last day.
  const [brkCal,       setBrkCal]       = useState<{ st: StudentRow; end: string } | null>(null);
  const [savingAtt,    setSavingAtt]    = useState<string | null>(null);
  const [attLoading,   setAttLoading]   = useState(false);
  // Centre details pop-up (opened by clicking a My Centres card).
  const [detailsKey,   setDetailsKey]   = useState<string | null>(null);

  // ── Load centres (live) ─────────────────────────────────────────────────────
  // Same matching as the teacher dashboard: a teacher's centres are the active
  // ones where they are the centre teacher, any batch's teacher, or listed in
  // their centerIds (which can lag behind the centre docs). A teacher sees every
  // wing they teach in (each box tagged); other roles only the active wing.
  // Only the selected wing's centres (2026-12-11).
  const wingsKey = wing;

  // Active-student count for every card (same rule + de-dup as the roster below).
  const [studentCounts, setStudentCounts] = useState<Record<string, number> | null>(null);
  const centreIdsKey = centers.map(c => c.id).sort().join(",");
  useEffect(() => {
    const ids = centreIdsKey ? centreIdsKey.split(",") : [];
    if (ids.length === 0) { setStudentCounts({}); return; }
    let cancelled = false;
    (async () => {
      try {
        const chunks: string[][] = [];
        for (let i = 0; i < ids.length; i += 30) chunks.push(ids.slice(i, i + 30));
        const snaps = await Promise.all(chunks.map(ch => getDocs(query(collection(db, "users"), where("centerId", "in", ch)))));
        const seen: Record<string, Set<string>> = {};
        for (const snap of snaps) for (const d of snap.docs) {
          const u = d.data();
          if (u.role !== "student" || !isCurrentlyActiveStudent(u)) continue;
          const adm = normAdmNo(u.admissionNo ?? u.admissionNumber);
          (seen[u.centerId] ??= new Set()).add(adm);
          if (u.batchId) (seen[`${u.centerId}|${u.batchId}`] ??= new Set()).add(adm);
        }
        if (!cancelled) setStudentCounts(Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, v.size])));
      } catch (err) {
        console.error("Failed to count students:", err);
        if (!cancelled) setStudentCounts({});
      }
    })();
    return () => { cancelled = true; };
  }, [centreIdsKey]);
  useEffect(() => {
    if (!user) return;
    setCentersLoading(true);
    setCenters([]);
    const uid = user.uid;
    const wings = wingsKey.split(",");
    const unsub = onSnapshot(collection(db, "centers"), snap => {
      const active = snap.docs
        .map(d => ({ id: d.id, ...d.data() } as Center))
        .filter(c => wings.includes(wingOf(c)))
        .filter(c => String(c.status ?? CENTER_STATUS.ACTIVE).toLowerCase() === CENTER_STATUS.ACTIVE);
      const list = isTeacherRole
        ? active.filter(c => centreTeacherUids(c.teacherUid, c.batches).has(uid) || centerIds.includes(c.id))
        : active;
      list.sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
      setCenters(list);
      setCentersLoading(false);
    }, err => {
      console.error("Failed to load centres:", err);
      setCentersLoading(false);
    });
    return unsub;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid, centerIds.join(","), isTeacherRole, wingsKey]);

  // ── Classes = centre + batch units ─────────────────────────────────────────
  // A centre with 2+ batches is one card per batch (lib/batchUnits); a teacher
  // sees only the batches they teach there (batch teacher, else centre teacher).
  const units = useMemo<ClassUnit[]>(() => centers.flatMap(c =>
    centreUnits(c, [] as { batchId?: string | null }[])
      .filter(u => !isTeacherRole || !u.split || u.teacherUid === user?.uid)
      .map(u => ({ ...u, centre: c }))), [centers, isTeacherRole, user?.uid]);
  const selUnit     = units.find(u => u.key === selectedKey) ?? null;
  const selCentreId = selUnit?.centreId ?? "";
  const selBatchId  = selUnit?.split ? (selUnit.batchId ?? "") : "";

  /** ?centerId=…&batchId=… → unit key; a bare centerId picks that centre's first class. */
  const keyFromParams = useCallback((params: URLSearchParams): string | null => {
    const c = params.get("centerId") ?? "", bId = params.get("batchId") ?? "";
    if (!c) return null;
    return units.find(u => u.key === (bId ? `${c}|${bId}` : c))?.key
      ?? units.find(u => u.centreId === c)?.key ?? null;
  }, [units]);
  const urlFor = (key: string) => {
    const u = units.find(x => x.key === key);
    if (!u) return "/dashboard/my-classes";
    return `/dashboard/my-classes?centerId=${encodeURIComponent(u.centreId)}${u.split && u.batchId ? `&batchId=${encodeURIComponent(u.batchId)}` : ""}`;
  };

  // Default / keep the selection valid as the class list changes.
  useEffect(() => {
    if (centersLoading) return;
    setSelectedKey(prev => {
      if (units.some(u => u.key === prev)) return prev;
      return keyFromParams(new URLSearchParams(window.location.search)) ?? units[0]?.key ?? "";
    });
  }, [units, centersLoading, keyFromParams]);

  const [teacherNames, setTeacherNames] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    if (!user) return;
    getDocs(query(collection(db, "users"), where("role", "in", [ROLES.TEACHER, ROLES.CHIEF_TEACHER, ROLES.DIRECTOR, ROLES.ADMIN, ROLES.FOUNDER])))
      .then(snap => setTeacherNames(new Map(snap.docs.map(d =>
        [d.id, getTeacherDisplayName({ ...d.data(), uid: d.id } as unknown as Parameters<typeof getTeacherDisplayName>[0]) || String(d.data().displayName ?? "")]))))
      .catch(() => {});
  }, [user]);
  const teacherName = useCallback((uid: string) => teacherNames.get(uid) ?? "", [teacherNames]);

  // ── Keep the selected class in the URL (?centerId=…&batchId=…) ─────────────
  // Back/forward or a shared link changes the param → follow it.
  const batchParam = searchParams.get("batchId") ?? "";
  useEffect(() => {
    const k = keyFromParams(new URLSearchParams(`centerId=${encodeURIComponent(centreParam)}&batchId=${encodeURIComponent(batchParam)}`));
    if (k && k !== selectedKey) setSelectedKey(k);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [centreParam, batchParam]);

  // A ?centerId= from another wing (e.g. after switching wings) is out of scope —
  // point the URL at the centre actually shown for this wing.
  useEffect(() => {
    if (centersLoading || !centreParam || centers.some(c => c.id === centreParam)) return;
    router.replace(selectedKey ? urlFor(selectedKey) : "/dashboard/my-classes", { scroll: false });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [centersLoading, centreParam, centers, selectedKey]);

  const selectCentre = (key: string) => {
    setSelectedKey(key);
    router.replace(urlFor(key), { scroll: false });
  };

  // ── Load students when centre changes ────────────────────────────────────────
  useEffect(() => {
    setStudents([]);
    setStudentsError(null);
    setExpandedUid(null);
    setView("students");
    // No centre in this wing → empty roster, never the previous wing's students.
    if (!selCentreId) { setStudentsLoading(false); return; }
    let cancelled = false;
    setStudentsLoading(true);
    (async () => {
      try {
        const snap = await getDocs(query(
          collection(db, "users"),
          where("role",     "==", "student"),
          where("centerId", "==", selCentreId),
        ));
        if (cancelled) return;
        // Same active rule as the centre roster / Faculty Suite / Attendance
        // (lib/activeStudents): "active" or the Registry's "confirm", with an
        // admission number. Was `status === "active"` only, which dropped every
        // Registry-confirmed student and left whole centres empty.
        const centreScope = new Set([selCentreId]);
        const seen = new Set<string>();
        setStudents(
          snap.docs
            .filter(d => isCurrentlyActiveStudent(d.data(), centreScope))
            // A batch card lists only that batch's students.
            .filter(d => !selBatchId || d.data().batchId === selBatchId)
            .filter(d => {
              // Duplicate records of one person (same adm. no.) list once.
              const key = normAdmNo(d.data().admissionNo ?? d.data().admissionNumber);
              if (seen.has(key)) return false;
              seen.add(key);
              return true;
            })
            .map(d => {
              const u = d.data();
              return {
                uid:        d.id,
                name:       (u.displayName ?? u.name ?? "—") as string,
                instrument: courseLabel(u) || "—",   // course title, else instrument
                status:     (u.status ?? u.studentStatus ?? "") as string,
                monthlyFee:  Number(u.monthlyFee) || 0,
                scholarship: isScholarship(u),
              };
            })
            .sort((a, b) => a.name.localeCompare(b.name))
        );
      } catch (err) {
        console.error("Failed to load students:", err);
        if (!cancelled) setStudentsError(err instanceof Error ? err.message : "Unknown error");
      } finally {
        if (!cancelled) setStudentsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [selCentreId, selBatchId, rosterReload]);

  // ── Load attendance when view/centre/date changes ────────────────────────────
  useEffect(() => {
    if (view !== "attendance" || !selCentreId) return;
    setAttMap({});
    setAttPickerUid(null);
    setAttLoading(true);
    let cancelled = false;
    (async () => {
      try {
        const recs = await getAttendanceByCentreDate(selCentreId, attDate);
        if (cancelled) return;
        const map: Record<string, AttendanceStatus> = {};
        recs.forEach(r => { if (r.studentUid) map[r.studentUid] = r.status as AttendanceStatus; });
        setAttMap(map);
      } catch (err) {
        console.error("Failed to load attendance:", err);
      } finally {
        if (!cancelled) setAttLoading(false);
      }
    })();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, selCentreId, attDate]);

  // ── Switch to attendance view, default to most recent class date ─────────────
  function openAttendance() {
    if (selUnit) {
      const dates = scheduledDatesForCentre(unitScheduleCentre(selUnit));
      setAttDate(dates[0] ?? todayStr);
    }
    setView("attendance");
  }

  // With My Centres cards, the roster lives in the Centre Details pop-up — the
  // page below shows only Attendance (single-centre teachers keep the list).
  const rosterInPopup = true; // the page shows only the My Centres cards
  useEffect(() => {
    if (rosterInPopup && selUnit && !studentsLoading && view !== "attendance") openAttendance();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rosterInPopup, selUnit?.key, studentsLoading, view]);

  // ── Syllabus helpers ─────────────────────────────────────────────────────────
  async function loadStudentData(uid: string) {
    if (studentData[uid]?.lessons?.length > 0 || studentData[uid]?.loading) return;
    setStudentData(prev => ({
      ...prev,
      [uid]: { lessons: [], progressMap: {}, unlockedMap: {}, loading: true, error: null },
    }));
    try {
      const [{ lessons }, progress] = await Promise.all([
        getLessonsForStudent(uid),
        getProgressByStudent(uid),
      ]);
      const pm: Record<string, StudentLessonProgress> = {};
      progress.forEach(p => { pm[p.itemId] = p; });
      const um: Record<string, boolean> = {};
      for (const lesson of lessons)
        for (const item of lesson.items)
          um[item.id] = await isItemUnlocked(uid, lesson, item, lessons, lesson.items);
      setStudentData(prev => ({ ...prev, [uid]: { lessons, progressMap: pm, unlockedMap: um, loading: false, error: null } }));
    } catch {
      setStudentData(prev => ({ ...prev, [uid]: { lessons: [], progressMap: {}, unlockedMap: {}, loading: false, error: "Failed to load syllabus." } }));
    }
  }

  function handleExpand(uid: string) {
    if (expandedUid === uid) { setExpandedUid(null); }
    else { setExpandedUid(uid); loadStudentData(uid); }
  }

  async function refreshProgress(studentUid: string) {
    const progress = await getProgressByStudent(studentUid);
    const pm: Record<string, StudentLessonProgress> = {};
    progress.forEach(p => { pm[p.itemId] = p; });
    setStudentData(prev => ({ ...prev, [studentUid]: { ...prev[studentUid], progressMap: pm } }));
  }

  async function handleAddAttempt(studentUid: string, lesson: LessonWithItems, item: LessonItem) {
    const key = `${studentUid}|${item.id}`;
    setActionErr(null); setBusy(key);
    try {
      await addAttempt(studentUid, lesson.id, item.id, user?.uid ?? "", (user?.role ?? ROLES.TEACHER) as Role, null);
      await refreshProgress(studentUid);
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : "Failed to add attempt.");
    } finally { setBusy(null); }
  }

  async function handleMarkComplete(studentUid: string, lesson: LessonWithItems, item: LessonItem) {
    const key = `${studentUid}|${item.id}`;
    setActionErr(null); setBusy(key);
    try {
      await markItemCompleted(studentUid, lesson.id, item.id, user?.uid ?? "", (user?.role ?? ROLES.TEACHER) as Role);
      await refreshProgress(studentUid);
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : "Failed to mark complete.");
    } finally { setBusy(null); }
  }

  // ── Attendance save ──────────────────────────────────────────────────────────
  async function handleSetAttendance(studentUid: string, status: AttendanceStatus) {
    setSavingAtt(studentUid);
    try {
      await saveCentreAttendance({ studentUid, centerId: selCentreId, date: attDate, status, markedBy: user?.uid ?? "" });
      setAttMap(prev => ({ ...prev, [studentUid]: status }));
      setAttPickerUid(null);
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : "Failed to save attendance.");
    } finally { setSavingAtt(null); }
  }

  // Break from the Attendance pop-up: 1–3 months (startStudentBreak caps at 3),
  // starting on the selected class date; that class is marked Break too.
  async function handleStartBreak(st: StudentRow, months: BreakMonths, pick?: { endDate: string; classCount: number }) {
    if (!user) return;
    setSavingAtt(st.uid); setActionErr(null);
    try {
      await startStudentBreak(st.uid, { uid: user.uid, role: user.role ?? null, name: user.displayName ?? undefined },
        { months, startDate: attDate, studentName: st.name, ...(pick ?? {}) });
      setBrkCal(null);
      await saveCentreAttendance({ studentUid: st.uid, centerId: selCentreId, date: attDate, status: "break", markedBy: user.uid });
      setAttMap(prev => ({ ...prev, [st.uid]: "break" }));
      setStudents(prev => prev.map(x => x.uid === st.uid ? { ...x, status: "on_break" } : x));
      setAttPickerUid(null);
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : "Failed to start the break.");
    } finally { setSavingAtt(null); }
  }

  // ── Derived ──────────────────────────────────────────────────────────────────
  if (centersLoading) return <div style={s.state}>Loading…</div>;

  const brkClassDays = selUnit ? classDaysOf(unitScheduleCentre(selUnit) as unknown as { daysOfWeek?: unknown; timeSlot?: unknown }) : [];
  const brkCalModal = brkCal && (
    <div onClick={() => setBrkCal(null)}
      style={{ position: "fixed", inset: 0, zIndex: 1300, background: "rgba(15,23,42,0.5)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      <div onClick={e => e.stopPropagation()}
        style={{ background: "#fff", borderRadius: 16, padding: 22, width: "100%", maxWidth: 420, maxHeight: "92dvh", overflowY: "auto", boxShadow: "0 24px 64px rgba(0,0,0,0.25)" }}>
        <div style={{ fontSize: 17, fontWeight: 700, color: "#111827" }}>Mark break</div>
        <div style={{ fontSize: 13, color: "#6b7280", margin: "2px 0 14px" }}>
          {brkCal.st.name} · from {new Date(attDate + "T00:00:00").toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}
        </div>
        <BreakCalendar start={attDate} end={brkCal.end} classDays={brkClassDays}
          onEndChange={end => setBrkCal(b => (b ? { ...b, end } : b))} />
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 16 }}>
          <button type="button" onClick={() => setBrkCal(null)}
            style={{ height: 38, padding: "0 16px", borderRadius: 8, border: "1px solid #d1d5db", background: "#fff", fontSize: 14, cursor: "pointer", fontFamily: "inherit", color: "#374151" }}>
            Cancel
          </button>
          <button type="button" disabled={savingAtt === brkCal.st.uid}
            onClick={() => handleStartBreak(brkCal.st, monthsCovering(attDate, brkCal.end),
              { endDate: brkCal.end, classCount: classDatesBetween(attDate, brkCal.end, brkClassDays).length })}
            style={{ height: 38, padding: "0 18px", borderRadius: 8, border: "none", background: "#0369a1", color: "#fff", fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
            {savingAtt === brkCal.st.uid ? "Saving…" : "Save break"}
          </button>
        </div>
      </div>
    </div>
  );

  const selectedCentre  = selUnit?.centre;
  const scheduledDates  = selUnit ? scheduledDatesForCentre(unitScheduleCentre(selUnit)) : [];

  // Attendance marking (date strip, per-student status, summary) — shown inside
  // the Centre Details pop-up.
  const attendancePanel = (
              <div>
                {actionErr && (
                  <div style={s.errBanner}>
                    {actionErr}
                    <button onClick={() => setActionErr(null)} style={s.errClose}>✕</button>
                  </div>
                )}
                {/* Class date strip — only scheduled dates */}
                {scheduledDates.length === 0 ? (
                  <div style={s.miniState}>No schedule found for this centre. Check the time slot settings.</div>
                ) : (
                  <div style={s.dateStrip}>
                    {scheduledDates.map(date => {
                      const d      = new Date(date + "T00:00:00");
                      const isToday = date === todayStr;
                      return (
                        <button
                          key={date}
                          onClick={() => setAttDate(date)}
                          style={{ ...s.datePill, ...(attDate === date ? s.datePillActive : {}) }}>
                          <span style={{ fontSize: 12.5, opacity: 0.8 }}>
                            {d.toLocaleDateString("en-IN", { weekday: "short" })}
                          </span>
                          <span style={{ fontSize: 15, fontWeight: 700 }}>
                            {d.getDate()} {d.toLocaleDateString("en-IN", { month: "short" })}
                          </span>
                          {isToday && <span style={{ fontSize: 11, fontWeight: 700, opacity: 0.85 }}>TODAY</span>}
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* Selected date label */}
                <div style={{ fontSize: 16, color: "#111827", margin: "4px 0 12px", fontWeight: 700 }}>
                  {new Date(attDate + "T00:00:00").toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}
                </div>

                {/* Students with attendance status */}
                {attLoading ? (
                  <div style={s.state}>Loading attendance…</div>
                ) : (
                  students.map((st, i) => {
                    const status   = attMap[st.uid] ?? null;
                    const isSaving = savingAtt === st.uid;
                    const brkOpen  = attPickerUid === "brk:" + st.uid;
                    const moreOpen = attPickerUid === "more:" + st.uid;
                    const onBreak  = st.status === "on_break";
                    const seg = (opt: AttendanceStatus, label: string) => {
                      const on = status === opt;
                      return (
                        <button key={opt} type="button" disabled={isSaving} aria-pressed={on}
                          onClick={() => handleSetAttendance(st.uid, opt)}
                          style={{ ...s.attSeg, ...(on ? { ...ATT_STYLE[opt], borderColor: "transparent", fontWeight: 700 } : {}) }}>
                          {label}
                        </button>
                      );
                    };
                    return (
                      <div key={st.uid} style={{ ...s.attRow, borderTop: i === 0 ? "none" : "1px solid #f1f5f9" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 12, flex: 1, minWidth: 180 }}>
                          <div style={s.attAvatar}>{st.name.charAt(0).toUpperCase()}</div>
                          <div style={{ minWidth: 0 }}>
                            <div style={s.attName}>{st.name}</div>
                            <div style={s.attCourse}>
                              {st.instrument}
                              {onBreak && <span style={s.attBreakTag}>On break</span>}
                            </div>
                          </div>
                        </div>
                        <div style={{ position: "relative", display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
                          {isSaving && <span style={{ fontSize: 13, color: "#6b7280" }}>Saving…</span>}
                          {seg("present", "Present")}
                          {seg("absent", "Absent")}
                          <button type="button" disabled={isSaving} aria-expanded={brkOpen}
                            onClick={() => setAttPickerUid(brkOpen ? null : "brk:" + st.uid)}
                            style={{ ...s.attSeg, ...(status === "break" ? { ...ATT_STYLE.break, borderColor: "transparent", fontWeight: 700 } : {}) }}>
                            Break ▾
                          </button>
                          <button type="button" disabled={isSaving} aria-expanded={moreOpen} title="Other statuses"
                            onClick={() => setAttPickerUid(moreOpen ? null : "more:" + st.uid)}
                            style={{ ...s.attSeg, padding: "0 10px", ...(status === "cancelled_teacher" || status === "cancelled_student" ? { ...ATT_STYLE[status], borderColor: "transparent" } : {}) }}>
                            {status === "cancelled_teacher" || status === "cancelled_student" ? ATT_LABEL[status] : "More"}
                          </button>
                          {brkOpen && (
                            <div style={s.attMenu}>
                              <div style={s.attMenuHead}>Mark break</div>
                              <button type="button" style={s.attMenuItem} onClick={() => handleSetAttendance(st.uid, "break")}>This class only</button>
                              {([1, 2, 3] as BreakMonths[]).map(m => (
                                <button key={m} type="button" style={s.attMenuItem} onClick={() => handleStartBreak(st, m)}>
                                  {m} month{m > 1 ? "s" : ""} from this date
                                </button>
                              ))}
                              <button type="button" style={{ ...s.attMenuItem, color: "#0369a1" }}
                                onClick={() => { setAttPickerUid(null); setBrkCal({ st, end: breakEndDate(attDate, 1) }); }}>
                                Pick dates on calendar…
                              </button>
                              <div style={s.attMenuNote}>Longest break is 3 months.</div>
                            </div>
                          )}
                          {moreOpen && (
                            <div style={s.attMenu}>
                              {(["cancelled_teacher", "cancelled_student"] as AttendanceStatus[]).map(opt => (
                                <button key={opt} type="button" style={s.attMenuItem} onClick={() => handleSetAttendance(st.uid, opt)}>{ATT_LABEL[opt]}</button>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}

                {/* Summary footer */}
                {!attLoading && students.length > 0 && (() => {
                  const marked   = students.filter(st => attMap[st.uid]).length;
                  const present  = students.filter(st => attMap[st.uid] === "present").length;
                  const unmarked = students.length - marked;
                  return (
                    <div style={s.attSummary}>
                      <span>{present} present</span>
                      <span style={{ color: "#9ca3af" }}>·</span>
                      <span style={{ color: "#dc2626" }}>{unmarked} unmarked</span>
                      <span style={{ color: "#9ca3af" }}>·</span>
                      <span>{marked}/{students.length} recorded</span>
                    </div>
                  );
                })()}
              </div>
  );

  // ── Render ───────────────────────────────────────────────────────────────────
  return (
    <div style={s.page}>
      {brkCalModal}

      {/* Centre selector */}
      {units.length === 0 ? (
        <div style={s.emptyState}>No centres assigned. Contact your administrator.</div>
      ) : (
        <CentreBoxes units={units} selectedKey={selectedKey} onSelect={k => { selectCentre(k); setDetailsKey(k); }} />
      )}

      {detailsKey && selUnit && selUnit.key === detailsKey && (() => {
        const c = selUnit.centre;
        const w = wingOf(c);
        return (
          <CenterDetailsModal
            centreId={c.id}
            onRosterChanged={() => setRosterReload(n => n + 1)}
            name={c.name}
            batchName={selUnit.split ? selUnit.batchName : undefined}
            wingLabel={WING_SHORT[w]}
            wingTone={w === "school_of_music" ? "som" : "rol"}
            slots={unitSlots(selUnit, isTeacherRole ? (user?.uid ?? null) : null)}
            teacher={selUnit.split && selUnit.teacherUid ? teacherName(selUnit.teacherUid) : (c.teacherUid ? teacherName(c.teacherUid) : "")}
            students={students.map(st => ({ uid: st.uid, name: st.name, course: st.instrument, status: st.status, monthlyFee: st.monthlyFee, scholarship: st.scholarship }))}
            studentsLoading={studentsLoading}
            recentDates={scheduledDates.filter(d => d <= todayStr)}
            editHref={isTeacherRole ? null : `/dashboard/enrollments?view=centers&centerId=${encodeURIComponent(c.id)}&openModal=true`}
            onEditCentre={() => setEditCentreOpen(true)}
            onClose={() => setDetailsKey(null)}
            onViewStudents={undefined}
            onMarkAttendance={() => { setDetailsKey(null); openAttendance(); }}
            attendancePanel={studentsLoading ? <div style={s.miniState}>Loading…</div> : students.length === 0 ? <div style={s.miniState}>No active students to mark.</div> : attendancePanel}
          />
        );
      })()}

      {/* Error banner */}
      {actionErr && (
        <div style={s.errBanner}>
          {actionErr}
          <button onClick={() => setActionErr(null)} style={s.errClose}>✕</button>
        </div>
      )}

      {editCentreOpen && selCentreId && (
        <EditCenterModal centreId={selCentreId} onClose={() => setEditCentreOpen(false)}
          onSaved={() => setRosterReload(n => n + 1)} />
      )}
      {/* Students + attendance live only in the Centre Details pop-up. */}
    </div>
  );
}

// ─── Sub-components ───────────────────────────────────────────────────────────

function LessonProgressBar({ pct }: { pct: number }) {
  const color = pct >= 80 ? "#16a34a" : pct >= 40 ? "#f59e0b" : "#dc2626";
  return (
    <div style={{ height: 5, background: "#e5e7eb", borderRadius: 99, overflow: "hidden", marginTop: 6 }}>
      <div style={{ height: "100%", width: `${pct}%`, background: color, borderRadius: 99, transition: "width 0.3s ease" }} />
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
    <span style={{ display: "inline-block", padding: "2px 8px", borderRadius: 99, fontSize: 10, fontWeight: 700, background: c.bg, color: c.color, flexShrink: 0, whiteSpace: "nowrap" }}>
      {type.charAt(0).toUpperCase() + type.slice(1)}
    </span>
  );
}

// ─── Attendance labels & colours ──────────────────────────────────────────────

const ATT_LABEL: Record<string, string> = {
  none:              "Mark",
  present:           "Present",
  absent:            "Absent",
  break:             "Break",
  cancelled_teacher: "CT Cancel",
  // Stored value stays "cancelled_student" for compatibility with existing
  // records; it now means the student had no class scheduled that day.
  cancelled_student: "Not Assigned",
};

const ATT_STYLE: Record<string, React.CSSProperties> = {
  none:              { background: "#f3f4f6", color: "#6b7280",  border: "1px solid #e5e7eb" },
  present:           { background: "#dcfce7", color: "#16a34a",  border: "1px solid #bbf7d0" },
  absent:            { background: "#fee2e2", color: "#dc2626",  border: "1px solid #fecaca" },
  break:             { background: "#fef9c3", color: "#92400e",  border: "1px solid #fde68a" },
  cancelled_teacher: { background: "#ede9fe", color: "#5b21b6",  border: "1px solid #c4b5fd" },
  cancelled_student: { background: "#e5e7eb", color: "#374151",  border: "1px solid #d1d5db" },
};

// ─── Styles ───────────────────────────────────────────────────────────────────

const s: Record<string, React.CSSProperties> = {
  page:  { maxWidth: 820, margin: "0 auto", paddingBottom: 40 },
  state: { padding: "60px 0", textAlign: "center", fontSize: 14, color: "#9ca3af" },

  // Centre boxes (see CentreBoxes).
  // Compact: ~18px title, 14px card names, 32px icons, 12px gaps — more centres per screen.
  boxHead:   { display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: 10, marginBottom: 10, flexWrap: "wrap" },
  boxTitle:  { fontSize: 18, fontWeight: 800, color: "#111827", letterSpacing: "-0.01em" },
  boxSub:    { fontSize: 12, color: "#6b7280", marginTop: 1 },
  boxCount:  { fontSize: 11.5, fontWeight: 700, color: "#4f46e5", background: "#ede9fe", borderRadius: 999, padding: "2px 9px" },
  boxGrid:   { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 270px), 1fr))", gap: 14 },
  box:       { textAlign: "left", background: "#fff", border: "1px solid #e5e7eb", borderRadius: 16, padding: "18px 20px", minHeight: 124, display: "flex", flexDirection: "column", justifyContent: "space-between", cursor: "pointer", fontFamily: "inherit", transition: "transform 0.15s, box-shadow 0.15s, border-color 0.15s", minWidth: 0, boxShadow: "0 1px 2px rgba(17,24,39,0.05)" },
  boxHover:  { transform: "translateY(-2px)", borderColor: "#c7d2fe", boxShadow: "0 10px 24px rgba(79,70,229,0.14)" },
  boxActive: { border: "1px solid #4f46e5", background: "#4f46e5", backgroundImage: "linear-gradient(135deg, #4f46e5 0%, #7c3aed 100%)", boxShadow: "0 12px 28px rgba(79,70,229,0.35)", color: "#fff" },
  boxName:   { fontSize: 17, fontWeight: 800, letterSpacing: "-0.01em", lineHeight: 1.25, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  boxCount2: { display: "inline-block", marginTop: 5, fontSize: 12.5, fontWeight: 700, color: "#4f46e5" },
  boxCode:   { display: "inline-block", marginTop: 5, fontSize: 11.5, fontWeight: 700, background: "#ede9fe", color: "#4f46e5", borderRadius: 5, padding: "1px 6px" },
  boxTick:   { fontSize: 10.5, fontWeight: 800, color: "#4f46e5", background: "rgba(255,255,255,0.95)", borderRadius: 999, padding: "2px 8px", flexShrink: 0, whiteSpace: "nowrap" },
  boxChip:   { fontSize: 12, fontWeight: 600, color: "#374151", background: "#f3f4f6", borderRadius: 8, padding: "4px 10px" },
  boxChipActive: { color: "#fff", background: "rgba(255,255,255,0.18)" },

  centreHeader:  { display: "flex", alignItems: "center", gap: 12, marginBottom: 20, padding: "16px 20px", background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12 },
  centreName:    { fontSize: 16, fontWeight: 700, color: "#111" },
  centreSlot:    { fontSize: 12, color: "#9ca3af", marginTop: 2 },

  emptyState: { padding: "48px 24px", textAlign: "center", fontSize: 14, color: "#9ca3af", background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12 },
  errBanner:  { display: "flex", alignItems: "center", justifyContent: "space-between", background: "#fef2f2", border: "1px solid #fecaca", color: "#dc2626", borderRadius: 8, padding: "10px 14px", fontSize: 13, marginBottom: 14 },
  errClose:   { background: "none", border: "none", cursor: "pointer", color: "#dc2626", fontWeight: 700, fontSize: 14, padding: "0 2px" },

  // View toggle
  viewToggle:      { display: "flex", gap: 0, marginBottom: 16, background: "#f3f4f6", borderRadius: 10, padding: 3 },
  viewBtn:         { flex: 1, padding: "8px 0", border: "none", borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: "pointer", background: "transparent", color: "#6b7280" },
  viewBtnActive:   { background: "#fff", color: "#4f46e5", boxShadow: "0 1px 4px rgba(0,0,0,0.08)" },
  viewBtnActiveAtt:{ background: "#fff", color: "#16a34a", boxShadow: "0 1px 4px rgba(0,0,0,0.08)" },

  listHeader: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 },
  countLabel: { fontSize: 12, fontWeight: 700, color: "#374151", textTransform: "uppercase" as const, letterSpacing: "0.06em" },
  hintLabel:  { fontSize: 11, color: "#9ca3af" },

  // Student cards (syllabus view)
  studentCard: { background: "#fff", border: "1.5px solid #e5e7eb", borderRadius: 12, overflow: "hidden", marginBottom: 10, transition: "border-color 0.15s" },
  studentRow:  { display: "flex", alignItems: "center", gap: 12, padding: "14px 18px", cursor: "pointer", userSelect: "none" as const },
  avatar:      { width: 40, height: 40, borderRadius: "50%", background: "linear-gradient(135deg,#4f46e5,#7c3aed)", color: "#fff", fontSize: 16, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 },
  studentName: { fontSize: 14, fontWeight: 700, color: "#111", marginBottom: 1 },
  studentInst: { fontSize: 12, color: "#9ca3af" },
  miniTrack:   { height: 4, background: "#e5e7eb", borderRadius: 99, overflow: "hidden", marginTop: 6 },
  miniFill:    { height: "100%", borderRadius: 99, transition: "width 0.3s ease" },
  pctPill:     { background: "#ede9fe", color: "#4f46e5", borderRadius: 99, padding: "3px 10px", fontSize: 12, fontWeight: 700, flexShrink: 0 },
  questBtn:    { background: "#f0fdf4", color: "#16a34a", border: "1px solid #bbf7d0", borderRadius: 7, padding: "5px 12px", fontSize: 12, fontWeight: 600, textDecoration: "none", flexShrink: 0 },
  chevron:     { fontSize: 14, color: "#9ca3af", transition: "transform 0.2s", flexShrink: 0 },

  // Lesson / item styles
  lessonArea:   { borderTop: "1.5px solid #f3f4f6", padding: "16px 18px", display: "flex", flexDirection: "column" as const, gap: 12 },
  miniState:    { textAlign: "center", fontSize: 13, color: "#9ca3af", padding: "16px 0" },
  miniErr:      { textAlign: "center", fontSize: 13, color: "#dc2626", padding: "12px 0" },
  lessonBlock:  { border: "1px solid #e5e7eb", borderRadius: 10, padding: "14px 16px", background: "#fafafa" },
  lessonHeader: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 2 },
  lessonTitle:  { fontSize: 13, fontWeight: 700, color: "#111" },
  lessonPct:    { fontSize: 12, fontWeight: 700, color: "#4f46e5" },
  itemList:     { display: "flex", flexDirection: "column" as const, gap: 6, marginTop: 12 },
  itemRow:      { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "8px 0", borderTop: "1px solid #f3f4f6", flexWrap: "wrap" as const },
  itemLeft:     { display: "flex", alignItems: "center", gap: 8, flex: 1, minWidth: 0 },
  itemRight:    { display: "flex", alignItems: "center", gap: 6, flexShrink: 0 },
  itemTitle:    { fontSize: 12, color: "#374151", fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const },
  lockIcon:     { fontSize: 10.5, fontWeight: 700, color: "#9ca3af", flexShrink: 0, textTransform: "uppercase", letterSpacing: "0.04em" },
  attemptCount: { fontSize: 11, color: "#9ca3af", minWidth: 32, textAlign: "center" as const },
  doneBadge:    { padding: "3px 12px", background: "#dcfce7", color: "#16a34a", borderRadius: 99, fontSize: 11, fontWeight: 700 },
  btnTry:       { background: "#f3f4f6", color: "#374151", border: "none", borderRadius: 6, padding: "4px 10px", fontSize: 11, fontWeight: 600, cursor: "pointer" },
  btnDone:      { background: "#dcfce7", color: "#16a34a", border: "none", borderRadius: 6, padding: "4px 10px", fontSize: 11, fontWeight: 700, cursor: "pointer" },

  // Attendance view
  dateStrip:     { display: "flex", gap: 8, overflowX: "auto" as const, paddingBottom: 8, marginBottom: 12, scrollbarWidth: "none" as const },
  datePill:      { display: "flex", flexDirection: "column" as const, alignItems: "center", gap: 1, padding: "9px 14px", border: "1.5px solid #e5e7eb", borderRadius: 12, background: "#fff", cursor: "pointer", flexShrink: 0, minWidth: 76, fontFamily: "inherit", color: "#374151" },
  datePillActive:{ background: "#4f46e5", border: "1.5px solid #4f46e5", color: "#fff" },

  attRow:      { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "14px 0", flexWrap: "wrap" as const },
  attName:     { fontSize: 17, fontWeight: 600, color: "#111827", lineHeight: 1.3 },
  attCourse:   { fontSize: 14, color: "#6b7280", marginTop: 2 },
  attBreakTag: { marginLeft: 8, fontSize: 12, fontWeight: 700, color: "#0369a1", background: "#e0f2fe", borderRadius: 999, padding: "1px 8px" },
  attSeg:      { height: 38, padding: "0 14px", borderRadius: 10, border: "1px solid #e5e7eb", background: "#fff", color: "#374151", fontSize: 14, fontWeight: 600, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" as const },
  attMenu:     { position: "absolute" as const, top: "calc(100% + 6px)", right: 0, zIndex: 5, minWidth: 220, background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, boxShadow: "0 12px 32px rgba(15,23,42,0.16)", padding: 6, display: "flex", flexDirection: "column" as const },
  attMenuHead: { fontSize: 12, fontWeight: 800, letterSpacing: "0.06em", textTransform: "uppercase" as const, color: "#6b7280", padding: "6px 10px 4px" },
  attMenuItem: { textAlign: "left" as const, padding: "10px 12px", borderRadius: 8, border: "none", background: "none", fontSize: 14, fontWeight: 600, color: "#111827", cursor: "pointer", fontFamily: "inherit" },
  attMenuNote: { fontSize: 12, color: "#9ca3af", padding: "4px 10px 6px" },
  attAvatar:   { width: 42, height: 42, borderRadius: "50%", background: "linear-gradient(135deg,#4f46e5,#7c3aed)", color: "#fff", fontSize: 16, fontWeight: 700, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 },
  attStatusBtn:{ borderRadius: 99, padding: "5px 14px", fontSize: 12, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap" as const },
  attOptions:  { display: "flex", gap: 6, flexWrap: "wrap" as const, justifyContent: "flex-end" },
  attOpt:      { borderRadius: 99, padding: "4px 11px", fontSize: 11, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap" as const },
  attSummary:  { display: "flex", gap: 10, alignItems: "center", padding: "12px 0", marginTop: 8, borderTop: "1px solid #f3f4f6", fontSize: 15, fontWeight: 600, color: "#374151" },
};
