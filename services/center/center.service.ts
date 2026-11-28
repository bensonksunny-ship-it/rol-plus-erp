import {
  collection,
  doc,
  addDoc,
  getDocs,
  getDoc,
  getDocFromServer,
  setDoc,
  updateDoc,
  arrayUnion,
  arrayRemove,
  serverTimestamp,
  query,
  where,
  writeBatch,
} from "firebase/firestore";
import { db } from "@/services/firebase/firebase";
import { DEFAULT_WING } from "@/config/constants";
import { inWing, wingOf } from "@/lib/wing";
import type { CenterBatch, Wing } from "@/types";
import type { Center, CreateCenterInput, UpdateCenterInput } from "@/types/center";

const COLLECTION = "centers";

/** Every teacher who takes a class at the centre: the centre teacher plus each batch teacher. */
export function centreTeacherUids(teacherUid: string | undefined, batches: CenterBatch[] | undefined): Set<string> {
  const uids = new Set<string>();
  if (teacherUid) uids.add(teacherUid);
  for (const b of batches ?? []) if (b.teacherUid) uids.add(b.teacherUid);
  return uids;
}

/**
 * Keep users.centerIds in step with a centre's teacher assignments: teachers no
 * longer assigned lose the centre, newly assigned ones gain it. Best-effort per
 * teacher — the teacher portal also matches centres by teacherUid directly.
 */
async function syncTeacherCentreIds(centreId: string, prev: Set<string>, next: Set<string>, caller: string) {
  const writes: Promise<void>[] = [];
  for (const uid of prev) {
    if (next.has(uid)) continue;
    writes.push(updateDoc(doc(db, "users", uid), { centerIds: arrayRemove(centreId), updatedAt: serverTimestamp() })
      .catch(err => console.warn(`[center.service] ${caller}: failed to remove ${centreId} from teacher ${uid}:`, err)));
  }
  for (const uid of next) {
    if (prev.has(uid)) continue;
    writes.push(updateDoc(doc(db, "users", uid), { centerIds: arrayUnion(centreId), updatedAt: serverTimestamp() })
      .catch(err => console.warn(`[center.service] ${caller}: failed to add ${centreId} to teacher ${uid}:`, err)));
  }
  await Promise.all(writes);
}

/** Auto-increment counter for CTR001, CTR002… */
async function getNextCenterSeq(): Promise<number> {
  const ref  = doc(db, "counters", "center_global");
  const snap = await getDoc(ref);
  const next = snap.exists() ? (snap.data().seq as number) + 1 : 1;
  await setDoc(ref, { seq: next }, { merge: true });
  return next;
}

function padCode(n: number, width: number) {
  return String(n).padStart(width, "0");
}

/**
 * Create a new center. Returns the created Center with its auto-generated ID and centerCode.
 * Side-effect: adds the new centerId to teacher.centerIds so the teacher can see the centre.
 */
export async function createCenter(data: CreateCenterInput): Promise<Center> {
  const seq        = await getNextCenterSeq();
  const centerCode = `CTR${padCode(seq, 3)}`;

  const ref = await addDoc(collection(db, COLLECTION), {
    centerCode,
    name:        data.name,
    subtitle:    data.subtitle ?? "",
    classType:   data.classType === "personal" ? "personal" : "group",
    ...(data.billingMode ? { billingMode: data.billingMode } : {}),
    ...(data.feeCycle    ? { feeCycle:    data.feeCycle }    : {}),
    location:    data.location,
    timeSlot:    data.timeSlot,
    teacherUid:  data.teacherUid,
    studentUids: data.studentUids ?? [],
    status:      data.status,
    wing:        data.wing ?? DEFAULT_WING,
    monthlyFee:  data.monthlyFee ?? 0,
    batches:     data.batches ?? [],
    demoClassDate:  data.demoClassDate  ?? "",
    firstClassDate: data.firstClassDate ?? "",
    createdAt:   serverTimestamp(),
    updatedAt:   serverTimestamp(),
  });

  const snap = await getDocFromServer(ref);
  if (!snap.exists()) {
    throw new Error("CENTER_CREATE_FAILED: document not found after write");
  }

  // Sync: add this centerId to the centre teacher's and every batch teacher's
  // centerIds array. arrayUnion is idempotent — safe even if already present.
  await syncTeacherCentreIds(ref.id, new Set(), centreTeacherUids(data.teacherUid, data.batches), "createCenter");

  return { id: snap.id, ...snap.data() } as Center;
}

/**
 * Get all centers from Firestore (server read, no cache).
 * Pass `wing` to scope to one music school (legacy docs with no `wing` field
 * count as the default wing).
 */
export async function getCenters(wing?: Wing): Promise<Center[]> {
  const snap = await getDocs(collection(db, COLLECTION));
  const all  = snap.docs.map(d => ({ id: d.id, ...d.data() }) as Center);
  return wing ? all.filter(c => inWing(c, wing)) : all;
}

/**
 * Get a single center by ID (server read, no cache).
 */
export async function getCenterById(id: string): Promise<Center> {
  const ref  = doc(db, COLLECTION, id);
  const snap = await getDocFromServer(ref);

  if (!snap.exists()) {
    throw new Error(`CENTER_NOT_FOUND: no center with id "${id}"`);
  }

  return { id: snap.id, ...snap.data() } as Center;
}

export interface CenterRenameResult {
  from: string;
  to: string;
  /** Student records whose stored centre name was updated (or linked by id). */
  students: number;
  /** Admission applications whose centre name was updated. */
  applications: number;
}

/**
 * Cascade a centre rename. Everything keyed by `centerId` (attendance,
 * transactions, rosters, finance) resolves the name live and needs nothing;
 * this rewrites the places that store the centre *name* as text:
 *   users.centre       — registry imports / registry edits / centre assigns
 *                        (free-text records matching the old name are also
 *                        linked to the centre by id so they don't orphan)
 *   admissions.centre  — the application form stores the chosen centre's name
 */
export async function cascadeCenterRename(
  id: string, oldName: string, newName: string, wing: Wing,
): Promise<CenterRenameResult> {
  const oldKey = oldName.trim().toLowerCase();
  const writes: { ref: ReturnType<typeof doc>; data: Record<string, unknown> }[] = [];
  let students = 0, applications = 0;

  const [userSnap, admSnap] = await Promise.all([
    getDocs(query(collection(db, "users"), where("role", "==", "student"))),
    getDocs(collection(db, "admissions")),
  ]);

  userSnap.docs.forEach(d => {
    const st = d.data();
    const centre = typeof st.centre === "string" ? st.centre : "";
    const cid    = typeof st.centerId === "string" ? st.centerId : "";
    if (cid === id) {
      // Linked by id: only refresh a stored name (some records keep the id in `centre`).
      if (centre && centre !== id && centre !== newName) {
        writes.push({ ref: d.ref, data: { centre: newName, updatedAt: serverTimestamp() } });
        students++;
      }
    } else if (!cid && centre.trim().toLowerCase() === oldKey && inWing(st, wing)) {
      writes.push({ ref: d.ref, data: { centre: newName, centerId: id, updatedAt: serverTimestamp() } });
      students++;
    }
  });

  admSnap.docs.forEach(d => {
    const a = d.data();
    const centre = typeof a.centre === "string" ? a.centre : "";
    if (centre.trim().toLowerCase() === oldKey && wingOf(a) === wing) {
      writes.push({ ref: d.ref, data: { centre: newName } });
      applications++;
    }
  });

  for (let i = 0; i < writes.length; i += 450) {
    const batch = writeBatch(db);
    writes.slice(i, i + 450).forEach(w => batch.update(w.ref, w.data));
    await batch.commit();
  }
  return { from: oldName, to: newName, students, applications };
}

/**
 * Update a center by ID. Only updates provided fields.
 * Side-effects:
 *  - when the centre teacher or a batch teacher changes, removes centerId from
 *    teachers no longer assigned and adds it to newly assigned ones' centerIds —
 *    keeps teacher ↔ student visibility consistent.
 *  - when the name changes, cascades it to records that store the name (see
 *    cascadeCenterRename) and returns what was updated.
 */
export async function updateCenter(id: string, data: UpdateCenterInput): Promise<CenterRenameResult | null> {
  const ref = doc(db, COLLECTION, id);

  // Read current state before writing so we can diff the teacherUid / name change.
  const existing = await getDocFromServer(ref);
  const prevTeacherUid = existing.exists()
    ? ((existing.data().teacherUid as string) ?? "")
    : "";
  const prevBatches = existing.exists()
    ? ((existing.data().batches as CenterBatch[] | undefined) ?? [])
    : [];
  const prevName = existing.exists() ? String(existing.data().name ?? "") : "";
  const prevWing = (existing.exists() ? wingOf(existing.data()) : DEFAULT_WING) as Wing;

  // Only canonical fields are allowed — no spread, no unknown keys
  const payload: Record<string, unknown> = { updatedAt: serverTimestamp() };
  if (data.name        !== undefined) payload.name        = data.name;
  if (data.location    !== undefined) payload.location    = data.location;
  if (data.subtitle    !== undefined) payload.subtitle    = data.subtitle;
  if (data.classType   !== undefined) payload.classType   = data.classType === "personal" ? "personal" : "group";
  if (data.billingMode !== undefined) payload.billingMode = data.billingMode === "postpay" ? "postpay" : "prepay";
  if (data.feeCycle    !== undefined) payload.feeCycle    = data.feeCycle === "per_class" ? "per_class" : "monthly";
  if (data.timeSlot    !== undefined) payload.timeSlot    = data.timeSlot;
  if (data.teacherUid  !== undefined) payload.teacherUid  = data.teacherUid;
  if (data.studentUids !== undefined) payload.studentUids = data.studentUids;
  if (data.status      !== undefined) payload.status      = data.status;
  if (data.monthlyFee  !== undefined) payload.monthlyFee  = data.monthlyFee;
  if (data.batches     !== undefined) payload.batches     = data.batches;
  if (data.demoClassDate  !== undefined) payload.demoClassDate  = data.demoClassDate;
  if (data.firstClassDate !== undefined) payload.firstClassDate = data.firstClassDate;

  await updateDoc(ref, payload);

  // Sync teacher.centerIds when the centre teacher or any batch teacher changes.
  if (data.teacherUid !== undefined || data.batches !== undefined) {
    await syncTeacherCentreIds(
      id,
      centreTeacherUids(prevTeacherUid, prevBatches),
      centreTeacherUids(data.teacherUid ?? prevTeacherUid, data.batches ?? prevBatches),
      "updateCenter",
    );
  }

  const newName = data.name?.trim();
  if (newName && prevName && newName !== prevName.trim()) {
    return cascadeCenterRename(id, prevName, newName, prevWing);
  }
  return null;
}

// ─── ROL+ centre fee setup → students ─────────────────────────────────────────

export interface CentreFeeSetup {
  classType:    "group" | "personal";
  billingMode?: "prepay" | "postpay";
  feeCycle?:    "monthly" | "per_class";
}

/**
 * ROL+ (Wing 1) only. Copies a centre's Class type and, when set, Prepay/Postpay
 * and Monthly/Per class onto every student assigned to it. Fee AMOUNTS
 * (monthlyFee / feePerClass) are never touched. Returns how many were updated.
 * Only called when the admin ticks "Also apply to students in this centre".
 */
export async function applyCentreFeeSetupToStudents(centerId: string, setup: CentreFeeSetup): Promise<number> {
  const snap = await getDocs(query(collection(db, "users"), where("centerId", "==", centerId), where("role", "==", "student")));
  const patch: Record<string, unknown> = {
    classType: setup.classType === "personal" ? "personal" : "group",
    updatedAt: new Date().toISOString(),
  };
  if (setup.billingMode) patch.billingMode = setup.billingMode;
  if (setup.feeCycle)    patch.feeCycle    = setup.feeCycle;
  const docs = snap.docs.filter(d => wingOf(d.data()) !== "school_of_music");   // never Wing 2
  for (let i = 0; i < docs.length; i += 450) {
    const batch = writeBatch(db);
    docs.slice(i, i + 450).forEach(d => batch.update(d.ref, patch));
    await batch.commit();
  }
  return docs.length;
}
