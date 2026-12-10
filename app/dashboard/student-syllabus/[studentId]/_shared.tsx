"use client";

import { useState, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import { useIsMobile } from "@/hooks/useIsMobile";
import ProtectedRoute from "@/components/layout/ProtectedRoute";
import { ROLES, WINGS } from "@/config/constants";
import { linkSyllabusToStudent, listSyllabi, type SavedSyllabus } from "@/services/syllabus/syllabusLibrary.service";
import type { Role } from "@/types";
import { COURSE_INSTRUMENTS, courseLabel, findCourse, missingPrevCourses } from "@/lib/course";

/**
 * A syllabus for a higher level ("Intermediate to Guitar - 1", "Advanced …")
 * stays hidden until every lower course of that instrument is marked complete
 * on the student (Introduction before Intermediate, both before Advanced).
 * Names that aren't one of the 9 courses are always shown.
 */
/** The course a syllabus is a series of — "Introduction to Guitar - 2" → Introduction to Guitar. */
function syllabusCourse(name: string) {
  return findCourse(name.replace(/\s*[-–—]\s*\d+\s*$/, ""));
}

function syllabusUnlocked(name: string, completedCourses: unknown): boolean {
  const course = syllabusCourse(name);
  return !course || missingPrevCourses(course, completedCourses).length === 0;
}
import { invalidateStudentViews } from "@/lib/dataCache";

/** The student's instrument (Keyboard / Guitar / Drums) from instrument, course or course label. */
function studentInstrument(d: Record<string, unknown>): string {
  const text = [d.instrument, d.course, Array.isArray(d.instruments) ? d.instruments.join(" ") : d.instruments, courseLabel(d)]
    .filter(v => typeof v === "string").join(" ").toLowerCase();
  return COURSE_INSTRUMENTS.find(i => text.includes(i.toLowerCase())) ?? "";
}
import { useAuth } from "@/hooks/useAuth";
import { doc, getDoc } from "firebase/firestore";
import { db } from "@/config/firebase";
import {
  getLessonsForStudent,
  getProgressByStudent,
  markItemCompleted,
  calcLessonPercent,
} from "@/services/lesson/lesson.service";
import {
  updateLessonTitle,
  updateLessonItem,
  deleteLessonItem,
  deleteLesson,
} from "@/services/admin/delete.service";
import type { Lesson, LessonItem, StudentLessonProgress } from "@/types/lesson";

// ─── Page ──────────────────────────────────────────────────────────────────────

export default function StudentSyllabusPage({
  params,
}: {
  params: { studentId: string };
}) {
  const { studentId } = params;
  return (
    <ProtectedRoute allowedRoles={[ROLES.SUPER_ADMIN, ROLES.ADMIN, ROLES.TEACHER, ROLES.STUDENT]}>
      <StudentSyllabusContent studentId={studentId} />
    </ProtectedRoute>
  );
}

// ─── Types ───────────────────────────────────────────────────────────────────

interface LessonWithItems extends Lesson {
  items: LessonItem[];
}

interface StudentMeta {
  name:            string;
  admissionNumber: string;
  wing?:           string;
  /** Keyboard / Guitar / Drums — "" when not set. */
  instrument?:     string;
  /** One of the 9 courses ("Introduction to Guitar") — "" when not set. */
  course?:         string;
  completedCourses?: unknown;
}

// ─── No syllabus yet → pick one from the library (Series 1, Series 2, …) ────
function SyllabusChoice({ studentId, wing, course, instrument, completedCourses, onLinked }: { studentId: string; wing: string; course: string; instrument: string; completedCourses: unknown; onLinked: () => void }) {
  const { user, role } = useAuth();
  const [fullLibrary, setLibrary] = useState<SavedSyllabus[] | null>(null);
  const allLibrary = fullLibrary && fullLibrary.filter(x => syllabusUnlocked(x.name, completedCourses));
  const lockedCount = (fullLibrary?.length ?? 0) - (allLibrary?.length ?? 0);
  // Series = versions of the student's own course (Introduction to Guitar - 1,
  // - 2, …). If none exist: unlocked syllabi of their instrument, else all unlocked.
  const sameCourse = fullLibrary && course
    ? fullLibrary.filter(x => syllabusCourse(x.name)?.label === course) : [];
  const sameInstrument = allLibrary && instrument
    ? allLibrary.filter(x => x.name.toLowerCase().includes(instrument.toLowerCase())) : [];
  const library = !fullLibrary ? null
    : sameCourse.length ? sameCourse
    : sameInstrument.length ? sameInstrument
    : allLibrary;
  const [picked,  setPicked]  = useState<string | null>(null);
  const [saving,  setSaving]  = useState(false);
  const [err,     setErr]     = useState("");
  useEffect(() => {
    listSyllabi(wing || WINGS.ROL_PLUS)
      .then(list => setLibrary(list.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))))
      .catch(() => setLibrary([]));
  }, [wing]);

  async function assign() {
    const syl = library?.find(x => x.id === picked);
    if (!syl || !user) return;
    setSaving(true); setErr("");
    try {
      await linkSyllabusToStudent(syl, studentId, user.uid, (role ?? ROLES.TEACHER) as Role, false);
      invalidateStudentViews();
      onLinked();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not assign the syllabus.");
      setSaving(false);
    }
  }

  const subtitle = sameCourse.length ? `${course} series`
    : sameInstrument.length ? `${instrument} syllabi`
    : "All syllabi";
  const ready = !!picked && !saving;

  return (
    <div style={{ maxWidth: 640, margin: "12px auto 4px" }}>
      {/* Sub-header: title + which list is showing */}
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", padding: "14px 16px", borderRadius: 14, background: "#f8fafc", border: "1px solid #eef2f7" }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: 16, fontWeight: 800, color: "#111827", letterSpacing: "-0.01em" }}>Choose a syllabus</div>
          <div style={{ fontSize: 12.5, color: "#6b7280", marginTop: 3 }}>
            <span style={{ fontWeight: 700, color: "#4338ca" }}>{subtitle}</span> · Which series is this student on?
          </div>
        </div>
      </div>

      {library === null ? (
        <div style={{ fontSize: 13, color: "#9ca3af", textAlign: "center", padding: "28px 0" }}>Loading…</div>
      ) : library.length === 0 ? (
        <div style={{ fontSize: 13, color: "#6b7280", textAlign: "center", padding: "28px 16px", marginTop: 14, borderRadius: 12, border: "1px dashed #e5e7eb" }}>
          No syllabi yet — create one in Syllabus → Create Syllabus.
        </div>
      ) : (
        <>
          <div role="radiogroup" aria-label="Syllabi"
            style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))", gap: 12, marginTop: 16 }}>
            {library!.map(syl => {
              const on = picked === syl.id;
              const n = syl.lessons.length;
              return (
                <button key={syl.id} type="button" role="radio" aria-checked={on} onClick={() => setPicked(syl.id)}
                  className="transition-all hover:-translate-y-px hover:shadow-md"
                  style={{ position: "relative", display: "flex", alignItems: "center", gap: 12, textAlign: "left",
                           padding: "16px 16px", borderRadius: 12, cursor: "pointer", fontFamily: "inherit",
                           border: on ? "2px solid #4f46e5" : "1px solid #e5e7eb",
                           margin: on ? 0 : 1,
                           background: on ? "#eef2ff" : "#fff",
                           boxShadow: on ? "0 0 0 4px rgba(79,70,229,0.12)" : "0 1px 2px rgba(16,24,40,0.05)" }}>
                  <span aria-hidden style={{ flexShrink: 0, width: 38, height: 38, borderRadius: 10, display: "inline-flex", alignItems: "center", justifyContent: "center",
                                             fontSize: 18, background: on ? "#4f46e5" : "#f1f5f9", color: on ? "#fff" : "#4338ca" }}>
                    {on ? "✓" : "📘"}
                  </span>
                  <span style={{ minWidth: 0, flex: 1 }}>
                    <span style={{ display: "block", fontSize: 14.5, fontWeight: 700, color: on ? "#3730a3" : "#111827", lineHeight: 1.3 }}>{syl.name}</span>
                    <span style={{ display: "inline-block", marginTop: 6, fontSize: 11.5, fontWeight: 700, borderRadius: 999, padding: "2px 9px",
                                   background: on ? "#e0e7ff" : "#f1f5f9", color: on ? "#4338ca" : "#475569" }}>
                      {n} lesson{n === 1 ? "" : "s"}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>

          {lockedCount > 0 && (
            <div style={{ display: "flex", alignItems: "flex-start", gap: 8, marginTop: 14, padding: "10px 12px", borderRadius: 10,
                          background: "#f8fafc", border: "1px solid #eef2f7", fontSize: 12.5, color: "#475569", lineHeight: 1.45 }}>
              <span aria-hidden style={{ flexShrink: 0, width: 18, height: 18, borderRadius: 999, background: "#e0e7ff", color: "#4338ca",
                                         fontSize: 11, fontWeight: 800, display: "inline-flex", alignItems: "center", justifyContent: "center" }}>i</span>
              <span>Intermediate and Advanced appear once the earlier course is marked complete.</span>
            </div>
          )}
          {err && <div style={{ fontSize: 13, color: "#dc2626", marginTop: 12 }}>{err}</div>}

          {/* Action footer */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap",
                        marginTop: 18, paddingTop: 16, borderTop: "1px solid #f1f5f9" }}>
            <span style={{ fontSize: 12.5, color: ready ? "#3730a3" : "#9ca3af", fontWeight: ready ? 600 : 500 }}>
              {picked ? `Selected: ${library!.find(x => x.id === picked)?.name ?? ""}` : "Select a syllabus to continue"}
            </span>
            <button type="button" disabled={!ready} onClick={assign}
              className={ready ? "transition-colors hover:bg-indigo-700" : undefined}
              style={{ height: 42, padding: "0 24px", borderRadius: 10, border: "none", fontSize: 14, fontWeight: 700, fontFamily: "inherit",
                       background: ready ? "#4f46e5" : "#e5e7eb", color: ready ? "#fff" : "#9ca3af",
                       boxShadow: ready ? "0 6px 16px -6px rgba(79,70,229,0.6)" : "none",
                       cursor: ready ? "pointer" : "not-allowed" }}>
              {saving ? "Assigning…" : "Assign syllabus"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

// ─── Content ─────────────────────────────────────────────────────────────────

export function StudentSyllabusContent({ studentId, hideBackBar, viewOnly, onStatus }: {
  studentId: string; hideBackBar?: boolean; viewOnly?: boolean;
  /** After each load: the student's course label and whether the syllabus picker is showing. */
  onStatus?: (s: { course: string; choosing: boolean }) => void;
}) {
  const { user, role } = useAuth();
  const isMobile       = useIsMobile();
  const router          = useRouter();

  // Admins/teachers arrive here from the Students list (usually via the
  // student's full profile page) — send them back to that profile. Students
  // viewing their own syllabus have no Students list to return to, so send
  // them to their own dashboard instead.
  const isStaff = role === "admin" || role === "founder" || role === "teacher";
  function goBack() {
    if (isStaff) router.push(`/dashboard/students/${studentId}?tab=syllabus`);
    else router.push("/dashboard");
  }
  const backBar = hideBackBar ? null : (
    <div style={s.backBar}>
      <button onClick={goBack} style={s.backBtn}>
        ← {isStaff ? "Back to Students" : "Back to Dashboard"}
      </button>
    </div>
  );

  const [lessons, setLessons]               = useState<LessonWithItems[]>([]);
  const [progressMap, setProgressMap]        = useState<Record<string, StudentLessonProgress>>({});
  const [student, setStudent]               = useState<StudentMeta | null>(null);
  const [loading, setLoading]               = useState(true);
  const [error, setError]                   = useState<string | null>(null);
  const [activeLessonId, setActiveLessonId] = useState<string | null>(null);

  // Edit state
  const [editLessonTarget, setEditLessonTarget] = useState<LessonWithItems | null>(null);
  const [editItemTarget, setEditItemTarget]     = useState<{ item: LessonItem; lessonId: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [assignedData, allProgress, userSnap] = await Promise.all([
        getLessonsForStudent(studentId),
        getProgressByStudent(studentId),
        getDoc(doc(db, "users", studentId)),
      ]);

      setLessons(assignedData.lessons);
      onStatus?.({
        course: userSnap.exists() ? courseLabel(userSnap.data()) : "",
        choosing: assignedData.lessons.length === 0 && !viewOnly,
      });

      // Build progress map keyed by itemId
      const pMap: Record<string, StudentLessonProgress> = {};
      allProgress.forEach(p => { pMap[p.itemId] = p; });
      setProgressMap(pMap);

      if (userSnap.exists()) {
        const d = userSnap.data();
        setStudent({
          name:            (d.displayName as string) ?? (d.name as string) ?? "Unknown",
          admissionNumber: (d.admissionNumber as string) ?? "—",
          wing:            (d.wing as string) ?? undefined,
          instrument:      studentInstrument(d),
          course:          findCourse(courseLabel(d) || d.course)?.label ?? "",
          completedCourses: d.completedCourses ?? [],
        });
      }

      if (assignedData.lessons.length > 0 && !activeLessonId) {
        setActiveLessonId(assignedData.lessons[0]!.id);
      }
    } catch {
      setError("Failed to load syllabus.");
    } finally {
      setLoading(false);
    }
  }, [studentId, activeLessonId]);

  useEffect(() => { load(); }, [studentId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (loading) return <>{backBar}<div style={s.state}>Loading syllabus…</div></>;
  if (error)   return <>{backBar}<div style={{ ...s.state, color: "#dc2626" }}>{error}</div></>;

  if (lessons.length === 0) {
    if (viewOnly) {
      return (
        <>
          {backBar}
          <div style={gs.empty}>
            <div style={gs.emptyIcon}>🎵</div>
            <div style={gs.emptyTitle}>No modules assigned yet</div>
            <div style={gs.emptySub}>Check back soon — your learning journey will show up here once your teacher assigns a syllabus!</div>
          </div>
        </>
      );
    }
    return (
      <>
        {backBar}
        <SyllabusChoice studentId={studentId} wing={student?.wing ?? ""} course={student?.course ?? ""} instrument={student?.instrument ?? ""} completedCourses={student?.completedCourses ?? []} onLinked={load} />
      </>
    );
  }

  // ── View-only, gamified rendering (Student Detail Page > Syllabus tab) ──────
  // Strictly read-only: no Mark Done, no edit/delete icons, no admin controls.
  if (viewOnly) {
    return (
      <>
        {backBar}
        <SyllabusJourneyView lessons={lessons} progressMap={progressMap} studentName={student?.name ?? ""} />
      </>
    );
  }

  const activeLesson = lessons.find(l => l.id === activeLessonId) ?? lessons[0]!;

  // Overall progress
  const totalItems = lessons.reduce((sum, l) => sum + l.items.length, 0);
  const completedItems = lessons.reduce((sum, l) =>
    sum + l.items.filter(i => progressMap[i.id]?.completed).length, 0
  );
  const progressPct = totalItems > 0 ? Math.round((completedItems / totalItems) * 100) : 0;

  // Check if current user is teacher/admin (can add attempts)
  const canModify = role === "admin" || role === "founder" || role === "teacher";

  return (
    <div>
      {/* Edit Lesson Modal */}
      {editLessonTarget && (
        <EditLessonModal
          lesson={editLessonTarget}
          onClose={() => setEditLessonTarget(null)}
          onSaved={() => { setEditLessonTarget(null); load(); }}
        />
      )}
      {/* Edit Item Modal */}
      {editItemTarget && (
        <EditItemModal
          item={editItemTarget.item}
          lessonId={editItemTarget.lessonId}
          teacherId={user?.uid ?? ""}
          teacherRole={role ?? "admin"}
          onClose={() => setEditItemTarget(null)}
          onSaved={() => { setEditItemTarget(null); load(); }}
        />
      )}

      {backBar}

      {/* Student header */}
      <div style={s.header}>
        <div>
          <h1 style={s.heading}>Quest</h1>
          {student && (
            <div style={s.studentMeta}>
              <span style={s.studentName}>{student.name}</span>
              <span style={s.admNo}>{student.admissionNumber}</span>
            </div>
          )}
        </div>
        <div style={s.progressChip}>
          <span style={s.progressNum}>{completedItems}/{totalItems}</span>
          <span style={s.progressLabel}> items completed</span>
          <div style={s.progressBarOuter}>
            <div style={{ ...s.progressBarInner, width: `${progressPct}%` }} />
          </div>
        </div>
      </div>

      {/* Lesson tabs — horizontal strip on mobile */}
      {isMobile ? (
        <div style={s.tabStrip}>
          {lessons.map(lesson => {
            const total     = lesson.items.length;
            const completed = lesson.items.filter(i => progressMap[i.id]?.completed).length;
            const active    = lesson.id === activeLesson.id;
            return (
              <button
                key={lesson.id}
                style={{ ...s.tabChip, ...(active ? s.tabChipActive : {}) }}
                onClick={() => setActiveLessonId(lesson.id)}
              >
                <span style={s.tabChipTitle}>{lesson.title}</span>
                <span style={s.tabChipMeta}>{completed}/{total}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      <div style={isMobile ? s.mobileLayout : s.layout}>
        {/* Lesson sidebar — desktop only */}
        {!isMobile && (
          <div style={s.sidebar}>
            {lessons.map(lesson => {
              const total     = lesson.items.length;
              const completed = lesson.items.filter(i => progressMap[i.id]?.completed).length;
              const active    = lesson.id === activeLesson.id;
              return (
                <button
                  key={lesson.id}
                  style={{ ...s.lessonTab, ...(active ? s.lessonTabActive : {}) }}
                  onClick={() => setActiveLessonId(lesson.id)}
                >
                  <div style={s.lessonTabTitle}>{lesson.title}</div>
                  <div style={s.lessonTabMeta}>
                    {completed}/{total} done
                    {completed === total && total > 0 && <span style={s.doneCheck}> ✓</span>}
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {/* Items panel */}
        <div style={s.panel}>
          <div style={s.panelHeader}>
            <div style={s.panelTitle}>{activeLesson.title}</div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={s.panelCount}>{activeLesson.items.length} items</span>
              {canModify && (
                <>
                  <button onClick={() => setEditLessonTarget(activeLesson)} style={s.editIconBtn} title="Edit lesson title">
                    ✏
                  </button>
                  <button onClick={async () => {
                    if (!confirm(`Delete lesson "${activeLesson.title}" and all its items?`)) return;
                    const res = await deleteLesson(activeLesson.id, user?.uid ?? "", role as import("@/types").Role ?? "admin");
                    if (res.success) { load(); } else { alert(res.error); }
                  }} style={s.deleteIconBtn} title="Delete lesson">
                    🗑
                  </button>
                </>
              )}
            </div>
          </div>
          <div style={s.itemList}>
            {activeLesson.items.map(item => (
              <ItemCard
                key={item.id}
                item={item}
                progress={progressMap[item.id] ?? null}
                lessonId={activeLesson.id}
                studentId={studentId}
                canModify={canModify}
                teacherId={user?.uid ?? ""}
                teacherRole={role ?? "teacher"}
                onUpdated={load}
                onEdit={canModify ? () => setEditItemTarget({ item, lessonId: activeLesson.id }) : undefined}
                onDelete={canModify ? async () => {
                  if (!confirm(`Delete item "${item.title}"?`)) return;
                  const res = await deleteLessonItem(item.id, user?.uid ?? "", role as import("@/types").Role ?? "admin");
                  if (res.success) load(); else alert(res.error);
                } : undefined}
              />
            ))}
          </div>
        </div>
      </div>

      {/* ── Progress Overview ── */}
      <div style={s.poSectionTitle}>Progress Overview</div>
      <div style={s.poList}>
        {lessons.map(lesson => {
          const items      = lesson.items;
          const pct        = calcLessonPercent(items, progressMap);
          const allDone    = items.length > 0 && items.every(i => progressMap[i.id]?.completed);
          const anyStarted = items.some(i => (progressMap[i.id]?.totalAttempts ?? 0) > 0);
          const status     = allDone ? "completed" : anyStarted ? "in_progress" : "locked";
          return (
            <div key={lesson.id} style={s.poRow}>
              <div style={s.poLeft}>
                <SyllabusStatusIcon status={status} />
                <div>
                  <div style={s.poTitle}>{lesson.title}</div>
                  <div style={s.poSub}>{items.length} activities</div>
                </div>
              </div>
              <div style={s.poRight}>
                <div style={s.poPct}>{pct}%</div>
                <div style={s.poBarTrack}>
                  <div style={{ ...s.poBarFill, width: `${pct}%`, background: allDone ? "#16a34a" : anyStarted ? "#f59e0b" : "#d1d5db" }} />
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* ── Attempts Tracker ── */}
      <div style={s.poSectionTitle}>Attempts Tracker — {activeLesson.title}</div>
      <div style={s.atCard}>
        {activeLesson.items.length === 0 ? (
          <div style={s.atEmpty}>No activities in this lesson.</div>
        ) : (
          activeLesson.items.map(item => {
            const prog     = progressMap[item.id];
            const attempts = prog?.totalAttempts ?? 0;
            const done     = prog?.completed ?? false;
            const tc       = { concept: { bg: "#dbeafe", fg: "#1d4ed8" }, exercise: { bg: "#fef3c7", fg: "#b45309" }, songsheet: { bg: "#f3e8ff", fg: "#7c3aed" } }[item.type] ?? { bg: "#f3f4f6", fg: "#374151" };
            return (
              <div key={item.id} style={s.atRow}>
                <div style={s.atLeft}>
                  <span style={{ ...s.atBadge, background: tc.bg, color: tc.fg }}>{item.type}</span>
                  <span style={s.atTitle}>{item.title}</span>
                </div>
                <div style={s.atRight}>
                  {done ? (
                    <span style={s.atDone}>✔ Completed</span>
                  ) : (
                    <span style={s.atCount}>{attempts}/{item.maxAttempts} attempts</span>
                  )}
                  <div style={s.atDots}>
                    {Array.from({ length: item.maxAttempts }).map((_, i) => (
                      <div key={i} style={{ ...s.atDot, background: done ? "#16a34a" : i < attempts ? "#4f46e5" : "#e5e7eb" }} />
                    ))}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

// ─── Syllabus Journey View (view-only, gamified) ────────────────────────────
// Used only when StudentSyllabusContent is rendered with viewOnly — strictly
// read-only, no Mark Done / edit / delete controls, redesigned to feel warm
// and motivating rather than like an admin working tool.

const MODULE_STATUS: Record<"completed" | "in_progress" | "upcoming", { bg: string; fg: string; border: string; label: string }> = {
  completed:   { bg: "#dcfce7", fg: "#15803d", border: "#86efac", label: "✅ Completed" },
  in_progress: { bg: "#fef3c7", fg: "#b45309", border: "#fde68a", label: "🚀 In Progress" },
  upcoming:    { bg: "#e0e7ff", fg: "#4338ca", border: "#c7d2fe", label: "⭐ Upcoming" },
};

const ITEM_TYPE_STYLE: Record<string, { bg: string; fg: string }> = {
  concept:   { bg: "#dbeafe", fg: "#1d4ed8" },
  exercise:  { bg: "#fef3c7", fg: "#b45309" },
  songsheet: { bg: "#f3e8ff", fg: "#7c3aed" },
};

function SyllabusJourneyView({ lessons, progressMap, studentName }: {
  lessons: LessonWithItems[]; progressMap: Record<string, StudentLessonProgress>; studentName: string;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(lessons[0]?.id ?? null);

  const totalItems     = lessons.reduce((sum, l) => sum + l.items.length, 0);
  const completedItems = lessons.reduce((sum, l) => sum + l.items.filter(i => progressMap[i.id]?.completed).length, 0);
  const pct             = totalItems > 0 ? Math.round((completedItems / totalItems) * 100) : 0;

  const R = 52, CIRC = 2 * Math.PI * 52;

  const badges = [
    { key: "start", emoji: "🌱", label: "Getting Started",   earned: completedItems > 0 },
    { key: "half",  emoji: "🔥", label: "Halfway Hero",       earned: pct >= 50 },
    { key: "champ", emoji: "🏆", label: "Syllabus Champion",  earned: pct === 100 && totalItems > 0 },
  ];

  return (
    <div>
      {/* Hero header */}
      <div style={gs.hero}>
        <div style={gs.heroRing}>
          <svg viewBox="0 0 120 120" width={104} height={104}>
            <circle cx={60} cy={60} r={R} fill="none" stroke="rgba(255,255,255,0.35)" strokeWidth={12} />
            <circle
              cx={60} cy={60} r={R} fill="none" stroke="#fff" strokeWidth={12}
              strokeDasharray={CIRC} strokeDashoffset={CIRC * (1 - pct / 100)}
              strokeLinecap="round" transform="rotate(-90 60 60)"
              style={{ transition: "stroke-dashoffset 0.6s ease" }}
            />
          </svg>
          <div style={gs.heroPct}>{pct}%</div>
        </div>
        <div style={{ flex: 1, minWidth: 200 }}>
          <div style={gs.heroTitle}>🎶 {studentName ? `${studentName}'s` : "Your"} Learning Journey</div>
          <div style={gs.heroSub}>{completedItems} of {totalItems} activities completed</div>
          <div style={gs.badgeRow}>
            {badges.map(b => (
              <span key={b.key} style={{ ...gs.badge, ...(b.earned ? gs.badgeEarned : gs.badgeLocked) }}>
                {b.emoji} {b.label}
              </span>
            ))}
          </div>
        </div>
      </div>

      {/* Modules */}
      <div style={gs.modulesTitle}>Your Modules</div>
      <div style={{ display: "flex", flexDirection: "column" as const, gap: 12 }}>
        {lessons.map(lesson => {
          const items       = lesson.items;
          const lPct        = calcLessonPercent(items, progressMap);
          const allDone     = items.length > 0 && items.every(i => progressMap[i.id]?.completed);
          const anyProgress = items.some(i => progressMap[i.id]?.completed || (progressMap[i.id]?.totalAttempts ?? 0) > 0);
          const status: "completed" | "in_progress" | "upcoming" = allDone ? "completed" : anyProgress ? "in_progress" : "upcoming";
          const ms          = MODULE_STATUS[status];
          const expanded    = expandedId === lesson.id;
          return (
            <div key={lesson.id} style={{ ...gs.moduleCard, borderColor: expanded ? ms.border : "#f0eaff" }}>
              <button onClick={() => setExpandedId(expanded ? null : lesson.id)} style={gs.moduleHeader}>
                <div style={gs.moduleLeft}>
                  <div style={{ ...gs.moduleEmoji, background: ms.bg }}>{status === "completed" ? "🎉" : status === "in_progress" ? "🎵" : "🎼"}</div>
                  <div style={{ minWidth: 0 }}>
                    <div style={gs.moduleTitle}>{lesson.title}</div>
                    <div style={gs.moduleSub}>{items.length} activities</div>
                  </div>
                </div>
                <div style={gs.moduleRight}>
                  <span style={{ ...gs.statusChip, background: ms.bg, color: ms.fg, border: `1px solid ${ms.border}` }}>{ms.label}</span>
                  <span style={gs.chevron}>{expanded ? "▾" : "▸"}</span>
                </div>
              </button>
              <div style={gs.moduleBarTrack}>
                <div style={{ ...gs.moduleBarFill, width: `${lPct}%`, background: status === "completed" ? "#16a34a" : status === "in_progress" ? "#f59e0b" : "#c7d2fe" }} />
              </div>
              {expanded && (
                <div style={gs.itemGrid}>
                  {items.length === 0 ? (
                    <div style={gs.moduleSub}>No activities in this module yet.</div>
                  ) : items.map(item => {
                    const done = progressMap[item.id]?.completed ?? false;
                    const tc   = ITEM_TYPE_STYLE[item.type] ?? { bg: "#f3f4f6", fg: "#374151" };
                    return (
                      <div key={item.id} style={{ ...gs.miniItem, ...(done ? gs.miniItemDone : {}) }}>
                        <span style={gs.miniCheck}>{done ? "✅" : "⬜"}</span>
                        <span style={gs.miniTitle}>{item.title}</span>
                        <span style={{ ...gs.miniType, background: tc.bg, color: tc.fg }}>{item.type}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function SyllabusStatusIcon({ status }: { status: "completed" | "in_progress" | "locked" }) {
  if (status === "completed")  return <span style={{ fontSize: 16, flexShrink: 0, color: "#16a34a" }}>✔</span>;
  if (status === "in_progress") return <span style={{ fontSize: 16, flexShrink: 0, color: "#f59e0b" }}>🔄</span>;
  return <span style={{ fontSize: 16, flexShrink: 0, color: "#9ca3af" }}>🔒</span>;
}

// ─── Item Card ────────────────────────────────────────────────────────────────

function ItemCard({
  item,
  progress,
  lessonId,
  studentId,
  canModify,
  teacherId,
  teacherRole,
  onUpdated,
  onEdit,
  onDelete,
}: {
  item:         LessonItem;
  progress:     StudentLessonProgress | null;
  lessonId:     string;
  studentId:    string;
  canModify:    boolean;
  teacherId:    string;
  teacherRole:  string;
  onUpdated:    () => void;
  onEdit?:      () => void;
  onDelete?:    () => void;
}) {
  const [busy, setBusy]     = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const isCompleted = progress?.completed ?? false;

  async function handleComplete() {
    if (!canModify) return;
    setBusy(true);
    setErrMsg(null);
    try {
      await markItemCompleted(
        studentId,
        lessonId,
        item.id,
        teacherId,
        teacherRole as import("@/types").Role,
      );
      onUpdated();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrMsg(msg);
    } finally {
      setBusy(false);
    }
  }

  const typeColor: Record<string, { bg: string; fg: string }> = {
    concept:   { bg: "rgba(167,139,250,0.15)", fg: "#c4b5fd" },
    exercise:  { bg: "rgba(110,231,183,0.15)", fg: "#6ee7b7" },
    songsheet: { bg: "rgba(226,185,111,0.15)", fg: "#e2b96f" },
  };
  const tc = typeColor[item.type] ?? { bg: "rgba(255,255,255,0.07)", fg: "#94a3b8" };

  return (
    <div style={{ ...s.itemCard, ...(isCompleted ? s.itemCardDone : {}) }}>
      {/* Top row */}
      <div style={s.itemTop}>
        <span style={{ ...s.typeBadge, background: tc.bg, color: tc.fg }}>
          {item.type}
        </span>
        <span style={s.orderBadge}>#{item.order}</span>
        {isCompleted && <span style={s.completedBadge}>✓ Completed</span>}
        <div style={{ marginLeft: "auto", display: "flex", gap: 5 }}>
          {onEdit && (
            <button onClick={onEdit} style={s.editIconBtn} title="Edit item">✏</button>
          )}
          {onDelete && (
            <button onClick={onDelete} style={s.deleteIconBtn} title="Delete item">🗑</button>
          )}
        </div>
      </div>

      {/* Title */}
      <div style={s.itemTitle}>{item.title}</div>

      {/* Analytics */}
      {progress?.firstAttemptDate && (
        <div style={s.analyticsRow}>
          <span style={s.analyticChip}>Started {progress.firstAttemptDate}</span>
          {progress.completionDate && (
            <span style={s.analyticChip}>
              Completed {progress.completionDate.slice(0, 10)}
            </span>
          )}
        </div>
      )}

      {/* Error */}
      {errMsg && <div style={s.errMsg}>{errMsg}</div>}

      {/* Actions — teachers/admins only, and only when not completed */}
      {canModify && !isCompleted && (
        <div style={s.itemActions}>
          <button
            onClick={handleComplete}
            disabled={busy}
            style={{
              ...s.doneBtn,
              opacity: busy ? 0.5 : 1,
              cursor:  busy ? "not-allowed" : "pointer",
            }}
          >
            Mark Done
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Edit Lesson Modal ────────────────────────────────────────────────────────

function EditLessonModal({ lesson, onClose, onSaved }: {
  lesson:  { id: string; title: string };
  onClose: () => void;
  onSaved: () => void;
}) {
  const [title, setTitle] = useState(lesson.title);
  const [busy, setBusy]   = useState(false);
  const [err, setErr]     = useState("");

  async function handleSave() {
    if (!title.trim()) { setErr("Title cannot be empty."); return; }
    setBusy(true);
    const res = await updateLessonTitle(lesson.id, title);
    if (res.success) onSaved();
    else { setErr(res.error ?? "Failed to save."); setBusy(false); }
  }

  return (
    <div style={s.modalOverlay} onClick={onClose}>
      <div style={s.modalBox} onClick={e => e.stopPropagation()}>
        <div style={s.modalHeader}>
          <div style={s.heading}>Edit Lesson Title</div>
          <button onClick={onClose} style={s.modalCloseBtn}>✕</button>
        </div>
        <div style={{ padding: "16px 20px" }}>
          <label style={s.modalLabel}>Lesson Title</label>
          <input value={title} onChange={e => { setTitle(e.target.value); setErr(""); }}
            style={{ ...s.modalInput, borderColor: err ? "#fca5a5" : "#d1d5db" }} />
          {err && <div style={s.modalErr}>{err}</div>}
          <div style={s.modalFooter}>
            <button onClick={onClose} style={s.modalCancelBtn}>Cancel</button>
            <button onClick={handleSave} disabled={busy}
              style={{ ...s.modalSaveBtn, opacity: busy ? 0.6 : 1 }}>
              {busy ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Edit Item Modal ──────────────────────────────────────────────────────────

function EditItemModal({ item, lessonId, teacherId, teacherRole, onClose, onSaved }: {
  item:        LessonItem;
  lessonId:    string;
  teacherId:   string;
  teacherRole: string;
  onClose:     () => void;
  onSaved:     () => void;
}) {
  const [title, setTitle] = useState(item.title);
  const [type, setType]   = useState<"concept" | "exercise" | "songsheet">(item.type as "concept" | "exercise" | "songsheet");
  const [busy, setBusy]   = useState(false);
  const [err, setErr]     = useState("");

  async function handleSave() {
    if (!title.trim()) { setErr("Title cannot be empty."); return; }
    setBusy(true);
    const res = await updateLessonItem(item.id, { title, type });
    if (res.success) onSaved();
    else { setErr(res.error ?? "Failed to save."); setBusy(false); }
  }

  return (
    <div style={s.modalOverlay} onClick={onClose}>
      <div style={s.modalBox} onClick={e => e.stopPropagation()}>
        <div style={s.modalHeader}>
          <div style={s.heading}>Edit Item</div>
          <button onClick={onClose} style={s.modalCloseBtn}>✕</button>
        </div>
        <div style={{ padding: "16px 20px" }}>
          <label style={s.modalLabel}>Item Title</label>
          <input value={title} onChange={e => { setTitle(e.target.value); setErr(""); }}
            style={{ ...s.modalInput, borderColor: err ? "#fca5a5" : "#d1d5db" }} />
          <label style={{ ...s.modalLabel, marginTop: 12 }}>Type</label>
          <select value={type} onChange={e => setType(e.target.value as "concept" | "exercise" | "songsheet")} style={s.modalInput}>
            <option value="concept">Concept</option>
            <option value="exercise">Exercise</option>
            <option value="songsheet">Songsheet</option>
          </select>
          {err && <div style={s.modalErr}>{err}</div>}
          <div style={s.modalFooter}>
            <button onClick={onClose} style={s.modalCancelBtn}>Cancel</button>
            <button onClick={handleSave} disabled={busy}
              style={{ ...s.modalSaveBtn, opacity: busy ? 0.6 : 1 }}>
              {busy ? "Saving…" : "Save Changes"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Styles (light-background safe — explicit hex only) ───────────────────────

const s: Record<string, React.CSSProperties> = {
  state: {
    padding:      "56px 16px",
    textAlign:    "center",
    fontSize:     13,
    color:        "#6b7280",
    background:   "#fff",
    borderRadius: 12,
  },

  empty: {
    display:        "flex",
    flexDirection:  "column",
    alignItems:     "center",
    padding:        "72px 16px",
    textAlign:      "center",
    background:     "#fff",
  },
  emptyIcon:  { fontSize: 48, marginBottom: 14 },
  emptyTitle: { fontSize: 20, fontWeight: 700, color: "#111111", marginBottom: 10 },
  emptySub:   { fontSize: 13, color: "#6b7280", maxWidth: 420, lineHeight: 1.6 },
  importLink: {
    display:        "inline-block",
    background:     "#4f46e5",
    color:          "#fff",
    padding:        "9px 18px",
    borderRadius:   8,
    fontSize:       13,
    fontWeight:     700,
    textDecoration: "none",
  },

  backBar: { marginBottom: 14 },
  backBtn: {
    display:      "inline-flex",
    alignItems:   "center",
    gap:          6,
    background:   "#fff",
    border:       "1px solid #e5e7eb",
    borderRadius: 8,
    padding:      "7px 14px",
    fontSize:     13,
    fontWeight:   600,
    color:        "#374151",
    cursor:       "pointer",
  },

  // Page header
  header: {
    display:        "flex",
    alignItems:     "flex-start",
    justifyContent: "space-between",
    marginBottom:   20,
    flexWrap:       "wrap" as const,
    gap:            14,
  },
  heading:     { fontSize: 24, fontWeight: 700, color: "#111111", margin: 0 },
  studentMeta: { display: "flex", gap: 10, alignItems: "center", marginTop: 6 },
  studentName: { fontSize: 14, fontWeight: 600, color: "#111111" },
  admNo: {
    fontSize:     11,
    fontFamily:   "monospace",
    background:   "#fef3c7",
    color:        "#92400e",
    padding:      "3px 10px",
    borderRadius: 99,
    border:       "1px solid #fde68a",
    fontWeight:   700,
  },

  // Progress chip
  progressChip: { textAlign: "right" as const },
  progressNum:  { fontSize: 26, fontWeight: 800, color: "#111111", display: "block", lineHeight: 1.1 },
  progressLabel:{ fontSize: 11, color: "#6b7280" },
  progressBarOuter: {
    height:       5,
    background:   "#e5e7eb",
    borderRadius: 99,
    width:        "100%",
    minWidth:     120,
    maxWidth:     160,
    marginTop:    8,
    overflow:     "hidden",
  },
  progressBarInner: {
    height:     "100%",
    background: "#4f46e5",
    borderRadius: 99,
    transition: "width 0.4s ease",
  },

  layout:      { display: "flex", gap: 16, alignItems: "flex-start" },
  mobileLayout:{ display: "flex", flexDirection: "column" as const, gap: 12 },

  // Mobile tab strip
  tabStrip: {
    display:       "flex",
    gap:           6,
    overflowX:     "auto" as const,
    paddingBottom: 10,
    marginBottom:  10,
  },
  tabChip: {
    flexShrink:     0,
    background:     "#f3f4f6",
    border:         "1px solid #e5e7eb",
    borderRadius:   20,
    padding:        "7px 14px",
    cursor:         "pointer",
    textAlign:      "left" as const,
    display:        "flex",
    flexDirection:  "column" as const,
    gap:            2,
  },
  tabChipActive: {
    background:   "#ede9fe",
    borderColor:  "#a78bfa",
  },
  tabChipTitle: { fontSize: 12, fontWeight: 600, color: "#111111", whiteSpace: "nowrap" as const },
  tabChipMeta:  { fontSize: 10, color: "#6b7280" },

  // Lesson sidebar
  sidebar: { width: 228, flexShrink: 0, display: "flex", flexDirection: "column" as const, gap: 4 },
  lessonTab: {
    background:   "#fff",
    border:       "1px solid #e5e7eb",
    borderRadius: 8,
    padding:      "11px 14px",
    textAlign:    "left" as const,
    cursor:       "pointer",
    width:        "100%",
  },
  lessonTabActive: {
    background:  "#ede9fe",
    borderColor: "#a78bfa",
  },
  lessonTabTitle: { fontSize: 13, fontWeight: 600, color: "#111111", marginBottom: 3 },
  lessonTabMeta:  { fontSize: 11, color: "#6b7280" },
  doneCheck:      { color: "#16a34a", fontWeight: 700 },

  panel:       { flex: 1, minWidth: 0 },
  panelHeader: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 },
  panelTitle:  { fontSize: 17, fontWeight: 700, color: "#111111" },
  panelCount:  { fontSize: 12, color: "#6b7280" },

  itemList: { display: "flex", flexDirection: "column" as const, gap: 10 },

  // Item card
  itemCard: {
    background:   "#fff",
    border:       "1px solid #e5e7eb",
    borderRadius: 12,
    padding:      "18px 22px",
    boxShadow:    "0 1px 3px rgba(0,0,0,0.06)",
  },
  itemCardDone: {
    background:  "#f0fdf4",
    borderColor: "#86efac",
    boxShadow:   "0 1px 4px rgba(22,163,74,0.10)",
  },
  itemTop:     { display: "flex", alignItems: "center", gap: 8, marginBottom: 7 },
  typeBadge:   { fontSize: 10, fontWeight: 800, borderRadius: 99, padding: "3px 10px", textTransform: "capitalize" as const, letterSpacing: "0.04em" },
  orderBadge:  { fontSize: 11, color: "#9ca3af", fontFamily: "monospace" },
  completedBadge: {
    fontSize:     10,
    fontWeight:   800,
    background:   "#dcfce7",
    color:        "#16a34a",
    borderRadius: 99,
    padding:      "3px 10px",
    border:       "1px solid #86efac",
  },

  itemTitle: { fontSize: 14, fontWeight: 600, color: "#111111", marginBottom: 12 },

  analyticsRow: { display: "flex", gap: 8, flexWrap: "wrap" as const, marginBottom: 10 },
  analyticChip: {
    fontSize:     11,
    color:        "#6b7280",
    background:   "#f3f4f6",
    borderRadius: 99,
    padding:      "3px 10px",
    border:       "1px solid #e5e7eb",
  },

  errMsg: { fontSize: 12, color: "#dc2626", marginBottom: 8, padding: "6px 10px", background: "#fef2f2", borderRadius: 6, border: "1px solid #fecaca" },

  // Edit / delete icon buttons
  editIconBtn:   { background: "#fef9c3", color: "#92400e", border: "1px solid #fde68a", borderRadius: 5, padding: "3px 8px", fontSize: 11, fontWeight: 700, cursor: "pointer" },
  deleteIconBtn: { background: "#fee2e2", color: "#dc2626", border: "1px solid #fca5a5", borderRadius: 5, padding: "3px 8px", fontSize: 11, fontWeight: 700, cursor: "pointer" },

  // Edit modal
  modalOverlay:    { position: "fixed" as const, inset: 0, background: "rgba(0,0,0,0.4)", zIndex: 2000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 },
  modalBox:        { background: "#fff", borderRadius: 12, width: "100%", maxWidth: 420, boxShadow: "0 16px 48px rgba(0,0,0,0.18)", overflow: "hidden" },
  modalHeader:     { display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 20px", borderBottom: "1px solid #e5e7eb" },
  modalCloseBtn:   { background: "none", border: "none", fontSize: 16, cursor: "pointer", color: "#9ca3af", padding: 4 },
  modalLabel:      { display: "block", fontSize: 11, fontWeight: 700, color: "#374151", textTransform: "uppercase" as const, letterSpacing: "0.04em", marginBottom: 6 },
  modalInput:      { width: "100%", padding: "8px 10px", border: "1px solid #d1d5db", borderRadius: 6, fontSize: 13, outline: "none", background: "#fff", color: "#111", boxSizing: "border-box" as const },
  modalErr:        { fontSize: 12, color: "#dc2626", marginTop: 6 },
  modalFooter:     { display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 18 },
  modalCancelBtn:  { background: "#f3f4f6", color: "#374151", border: "1px solid #e5e7eb", padding: "7px 16px", borderRadius: 7, fontSize: 12, fontWeight: 600, cursor: "pointer" },
  modalSaveBtn:    { background: "#4f46e5", color: "#fff", border: "none", padding: "7px 18px", borderRadius: 7, fontSize: 12, fontWeight: 700, cursor: "pointer" },

  // Item actions
  itemActions: {
    display:    "flex",
    gap:        8,
    marginTop:  6,
    alignItems: "center",
    flexWrap:   "wrap" as const,
  },
  doneBtn: {
    background:    "#16a34a",
    color:         "#fff",
    border:        "none",
    padding:       "7px 16px",
    borderRadius:  8,
    fontSize:      12,
    fontWeight:    800,
    cursor:        "pointer",
    letterSpacing: "0.02em",
  },

  // ── Progress Overview ─────────────────────────────────────────────────────
  poSectionTitle: {
    fontSize: 12, fontWeight: 700, color: "#6b7280",
    textTransform: "uppercase" as const, letterSpacing: "0.06em",
    marginBottom: 10, marginTop: 28,
  },
  poList: { background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, overflow: "hidden" },
  poRow:  { display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 20px", borderBottom: "1px solid #f3f4f6", gap: 12 },
  poLeft: { display: "flex", alignItems: "center", gap: 12, flex: 1, minWidth: 0 },
  poRight:{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0 },
  poTitle:{ fontSize: 13, fontWeight: 600, color: "#111111", whiteSpace: "nowrap" as const, overflow: "hidden", textOverflow: "ellipsis" },
  poSub:  { fontSize: 11, color: "#9ca3af", marginTop: 1 },
  poPct:  { fontSize: 12, fontWeight: 700, color: "#4f46e5", minWidth: 32, textAlign: "right" as const },
  poBarTrack: { width: 100, height: 6, background: "#e5e7eb", borderRadius: 99, overflow: "hidden", flexShrink: 0 },
  poBarFill:  { height: "100%", borderRadius: 99, transition: "width 0.3s ease" },

  // ── Attempts Tracker ──────────────────────────────────────────────────────
  atCard:  { background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, overflow: "hidden" },
  atRow:   { display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 20px", borderBottom: "1px solid #f3f4f6", gap: 12, flexWrap: "wrap" as const },
  atLeft:  { display: "flex", alignItems: "center", gap: 10, flex: 1, minWidth: 0 },
  atRight: { display: "flex", alignItems: "center", gap: 12, flexShrink: 0 },
  atBadge: { display: "inline-block", padding: "2px 10px", borderRadius: 99, fontSize: 11, fontWeight: 600, flexShrink: 0, textTransform: "capitalize" as const },
  atTitle: { fontSize: 13, color: "#111111", fontWeight: 500 },
  atDone:  { fontSize: 12, fontWeight: 600, color: "#16a34a", background: "#dcfce7", borderRadius: 6, padding: "2px 10px" },
  atCount: { fontSize: 12, color: "#6b7280", fontWeight: 500, minWidth: 70, textAlign: "right" as const },
  atDots:  { display: "flex", alignItems: "center", gap: 4 },
  atDot:   { width: 10, height: 10, borderRadius: "50%" },
  atEmpty: { padding: "20px", fontSize: 13, color: "#9ca3af" },
};

// ─── Gamified view-only styles ──────────────────────────────────────────────

const gs: Record<string, React.CSSProperties> = {
  empty: {
    display: "flex", flexDirection: "column" as const, alignItems: "center",
    padding: "72px 16px", textAlign: "center" as const,
    background: "linear-gradient(135deg, #fdf4ff, #eef2ff)", borderRadius: 16,
  },
  emptyIcon:  { fontSize: 48, marginBottom: 14 },
  emptyTitle: { fontSize: 19, fontWeight: 800, color: "#3730a3", marginBottom: 8 },
  emptySub:   { fontSize: 13, color: "#6b7280", maxWidth: 380, lineHeight: 1.6 },

  hero: {
    display: "flex", alignItems: "center", gap: 24, flexWrap: "wrap" as const,
    background: "linear-gradient(135deg, #7c3aed, #4f46e5)",
    borderRadius: 18, padding: "26px 28px", marginBottom: 26,
    boxShadow: "0 10px 30px rgba(79,70,229,0.25)",
  },
  heroRing: { position: "relative" as const, width: 104, height: 104, flexShrink: 0 },
  heroPct: {
    position: "absolute" as const, inset: 0, display: "flex", alignItems: "center", justifyContent: "center",
    fontSize: 24, fontWeight: 900, color: "#fff",
  },
  heroTitle: { fontSize: 20, fontWeight: 800, color: "#fff", marginBottom: 4 },
  heroSub:   { fontSize: 13, color: "rgba(255,255,255,0.85)", marginBottom: 14 },
  badgeRow:  { display: "flex", gap: 8, flexWrap: "wrap" as const },
  badge:     { fontSize: 11, fontWeight: 700, borderRadius: 99, padding: "6px 12px" },
  badgeEarned: { background: "rgba(255,255,255,0.95)", color: "#4f46e5" },
  badgeLocked: { background: "rgba(255,255,255,0.15)", color: "rgba(255,255,255,0.65)" },

  modulesTitle: {
    fontSize: 13, fontWeight: 800, color: "#374151",
    textTransform: "uppercase" as const, letterSpacing: "0.06em", marginBottom: 12,
  },

  moduleCard: {
    background: "#fff", border: "2px solid #f0eaff", borderRadius: 14,
    overflow: "hidden", transition: "border-color 0.15s",
  },
  moduleHeader: {
    display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12,
    width: "100%", padding: "16px 18px", background: "none", border: "none",
    cursor: "pointer", textAlign: "left" as const, font: "inherit",
  },
  moduleLeft:  { display: "flex", alignItems: "center", gap: 12, minWidth: 0, flex: 1 },
  moduleEmoji: { width: 40, height: 40, borderRadius: 12, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 19 },
  moduleTitle: { fontSize: 14.5, fontWeight: 700, color: "#111827", whiteSpace: "nowrap" as const, overflow: "hidden", textOverflow: "ellipsis" },
  moduleSub:   { fontSize: 12, color: "#9ca3af", marginTop: 2 },
  moduleRight: { display: "flex", alignItems: "center", gap: 10, flexShrink: 0 },
  statusChip:  { fontSize: 11, fontWeight: 800, borderRadius: 99, padding: "5px 12px", whiteSpace: "nowrap" as const },
  chevron:     { fontSize: 13, color: "#9ca3af" },
  moduleBarTrack: { height: 6, background: "#f3f4f6", margin: "0 18px 16px" },
  moduleBarFill:  { height: "100%", borderRadius: 99, transition: "width 0.4s ease" },

  itemGrid: { display: "flex", flexDirection: "column" as const, gap: 8, padding: "0 18px 18px" },
  miniItem: {
    display: "flex", alignItems: "center", gap: 10, background: "#fafafa",
    border: "1px solid #f3f4f6", borderRadius: 10, padding: "10px 14px",
  },
  miniItemDone: { background: "#f0fdf4", borderColor: "#bbf7d0" },
  miniCheck: { fontSize: 15, flexShrink: 0 },
  miniTitle: { fontSize: 13, fontWeight: 600, color: "#111827", flex: 1, minWidth: 0 },
  miniType:  { fontSize: 10, fontWeight: 700, borderRadius: 99, padding: "3px 9px", textTransform: "capitalize" as const, flexShrink: 0 },
};
