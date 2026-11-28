// Syllabus library — syllabi made in Syllabus → "+ Create Syllabus".
//
// A saved syllabus belongs to a wing only: no centre, no student. Its scope is
// "wing" (only the wing it was made in) or "both" (listed in both wings). It is linked
// to a student later ("Link to student"), which copies its lessons + topics
// into that student's own lessons through the same writer as the Excel import
// (bulkImportLessons), stamped with syllabusId/syllabusName. Editing the
// syllabus afterwards does not change lessons already linked. Both wings.

import {
  addDoc, arrayUnion, collection, deleteDoc, doc, getDocs, query,
  serverTimestamp, updateDoc, where,
} from "firebase/firestore";
import { db } from "@/services/firebase/firebase";
import { logAction } from "@/services/audit/audit.service";
import { bulkImportLessons, type ImportResult } from "@/services/lesson/lesson.service";
import type { Role } from "@/types";
import type { ExcelImportRow, LessonItemType } from "@/types/lesson";

const LIBRARY = "syllabus_library";

export interface SyllabusTopic  { sl: number; topic: string }
export interface SyllabusLessonDef {
  number: number;
  title:  string;
  type:   LessonItemType;
  topics: SyllabusTopic[];   // in SL No order
}
/** "wing" = only the wing it was made in · "both" = shared by both wings. */
export type SyllabusScope = "wing" | "both";

export interface SavedSyllabus {
  id:               string;
  name:             string;
  wing:             string;   // the wing it was made in
  scope:            SyllabusScope;
  lessons:          SyllabusLessonDef[];
  linkedStudentIds: string[];
  createdBy:        string;
  createdAt?:       unknown;
  updatedAt?:       unknown;
}
export type SyllabusInput = Pick<SavedSyllabus, "name" | "wing" | "scope" | "lessons">;

/** Syllabi visible in `wing`: its own wing-only ones + every "both wings" one. */
export async function listSyllabi(wing: string): Promise<SavedSyllabus[]> {
  const [own, shared] = await Promise.all([
    getDocs(query(collection(db, LIBRARY), where("wing", "==", wing))),
    getDocs(query(collection(db, LIBRARY), where("scope", "==", "both"))),
  ]);
  const byId = new Map<string, SavedSyllabus>();
  for (const d of [...own.docs, ...shared.docs]) {
    byId.set(d.id, { linkedStudentIds: [], lessons: [], scope: "wing", ...d.data(), id: d.id } as unknown as SavedSyllabus);
  }
  return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export async function createSyllabus(input: SyllabusInput, userId: string, role: Role): Promise<string> {
  const ref = await addDoc(collection(db, LIBRARY), {
    ...input, linkedStudentIds: [], createdBy: userId,
    createdAt: serverTimestamp(), updatedAt: serverTimestamp(),
  });
  logAction({ action: "SYLLABUS_CREATED", initiatorId: userId, initiatorRole: role, approverId: null, approverRole: null, reason: null,
    metadata: { syllabusId: ref.id, name: input.name, wing: input.wing, scope: input.scope, lessons: input.lessons.length } });
  return ref.id;
}

export async function updateSyllabus(id: string, input: SyllabusInput, userId: string, role: Role): Promise<void> {
  await updateDoc(doc(db, LIBRARY, id), { name: input.name, scope: input.scope, lessons: input.lessons, updatedAt: serverTimestamp() });
  logAction({ action: "SYLLABUS_UPDATED", initiatorId: userId, initiatorRole: role, approverId: null, approverRole: null, reason: null,
    metadata: { syllabusId: id, name: input.name, scope: input.scope, lessons: input.lessons.length } });
}

/** Removes the syllabus only — lessons already linked to students stay. */
export async function deleteSyllabus(syl: SavedSyllabus, userId: string, role: Role): Promise<void> {
  await deleteDoc(doc(db, LIBRARY, syl.id));
  logAction({ action: "SYLLABUS_DELETED", initiatorId: userId, initiatorRole: role, approverId: null, approverRole: null, reason: null,
    metadata: { syllabusId: syl.id, name: syl.name, linkedStudents: syl.linkedStudentIds.length } });
}

/** Copy the syllabus's lessons into one student's lessons. */
export async function linkSyllabusToStudent(
  syl: SavedSyllabus, studentUid: string, userId: string, role: Role, overwrite: boolean,
): Promise<ImportResult> {
  const rows: ExcelImportRow[] = syl.lessons.flatMap(l =>
    [...l.topics].sort((a, b) => a.sl - b.sl).map(t => ({
      lessonNumber: l.number, lessonName: l.title, itemType: l.type, itemTitle: t.topic,
    })),
  );
  const res = await bulkImportLessons(
    rows, { centerId: null, studentId: studentUid, wing: null }, userId, role, overwrite,
    { syllabusId: syl.id, syllabusName: syl.name },
  );
  if (res.created > 0) {
    await updateDoc(doc(db, LIBRARY, syl.id), { linkedStudentIds: arrayUnion(studentUid), updatedAt: serverTimestamp() });
    logAction({ action: "SYLLABUS_LINKED", initiatorId: userId, initiatorRole: role, approverId: null, approverRole: null, reason: null,
      metadata: { syllabusId: syl.id, name: syl.name, studentUid, lessonsCreated: res.created, skipped: res.skipped } });
  }
  return res;
}
