import { NextRequest, NextResponse } from "next/server";
import { FieldValue } from "firebase-admin/firestore";
import { adminAuth, adminDb, adminStorage } from "@/services/firebase/firebase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const TZ = "Asia/Kolkata";
const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const LEADERSHIP = new Set(["founder", "super_admin", "admin", "director", "chief_teacher"]);

function indiaParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    weekday: "long",
  }).formatToParts(date);
  return Object.fromEntries(parts.filter(p => p.type !== "literal").map(p => [p.type, p.value]));
}
function indiaDate(p: Record<string,string>) { return `${p.year}-${p.month}-${p.day}`; }
function str(v: unknown) { return typeof v === "string" ? v.trim() : ""; }

async function authenticate(req: NextRequest) {
  const header = req.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) throw new Error("UNAUTHENTICATED");
  const decoded = await adminAuth().verifyIdToken(header.slice(7));
  const userSnap = await adminDb().doc(`users/${decoded.uid}`).get();
  if (!userSnap.exists || userSnap.data()?.status !== "active") throw new Error("UNAUTHENTICATED");
  return { uid: decoded.uid, user: userSnap.data() ?? {} };
}
function authError(error: unknown) {
  if (error instanceof Error && (error.message === "UNAUTHENTICATED" || error.message.includes("Firebase ID token"))) {
    return NextResponse.json({ error: "Please sign in again." }, { status: 401 });
  }
  return null;
}
async function staffProfile(uid: string) {
  const db = adminDb();
  const byUid = await db.collection("staffProfiles").where("authUid", "==", uid).limit(1).get();
  if (!byUid.empty) return { id: byUid.docs[0].id, ...byUid.docs[0].data() };
  const direct = await db.doc(`staffProfiles/${uid}`).get();
  return direct.exists ? { id: direct.id, ...direct.data() } : null;
}

/** GET returns the signed-in staff member's current-day attendance requirement/status. */
export async function GET(req: NextRequest) {
  try {
    const caller = await authenticate(req);
    const profile = await staffProfile(caller.uid);
    if (!profile) return NextResponse.json({ error: "Your staff profile is not linked to this login. Please contact the Staff Secretary." }, { status: 404 });
    const parts = indiaParts();
    const date = indiaDate(parts);
    const scheduleSnap = await adminDb().collection("staffWeeklyOffSchedules")
      .where("staffId", "==", profile.id).get();
    const schedule = scheduleSnap.docs.map(d => d.data()).find(s =>
      str(s.dayOfWeek) === parts.weekday &&
      str(s.effectiveFrom) <= date &&
      (!s.effectiveTo || str(s.effectiveTo) >= date)
    );
    const attendanceSnap = await adminDb().doc(`staffAttendance/${profile.id}_${date}`).get();
    return NextResponse.json({
      staff: { id: profile.id, displayName: str(profile.displayName) || str(caller.user.displayName) },
      date, weekday: parts.weekday, serverTime: `${parts.hour}:${parts.minute}`,
      weekOff: !!schedule,
      attendance: attendanceSnap.exists ? attendanceSnap.data() : null,
      photoRequired: !schedule && !attendanceSnap.exists,
    });
  } catch (error) {
    const response = authError(error); if (response) return response;
    console.error("Staff attendance GET failed", error);
    return NextResponse.json({ error: "Unable to load today's attendance." }, { status: 500 });
  }
}

/** POST accepts one selfie and creates an immutable first-login record using server time. */
export async function POST(req: NextRequest) {
  try {
    const caller = await authenticate(req);
    const profile = await staffProfile(caller.uid);
    if (!profile) return NextResponse.json({ error: "Your staff profile is not linked to this login." }, { status: 404 });
    const form = await req.formData();
    const photo = form.get("photo");
    if (!(photo instanceof File)) return NextResponse.json({ error: "Please capture a selfie before logging in." }, { status: 400 });
    if (!["image/jpeg", "image/png", "image/webp"].includes(photo.type) || photo.size <= 0 || photo.size > MAX_PHOTO_BYTES) {
      return NextResponse.json({ error: "Photo must be JPG, PNG or WebP and no larger than 5 MB." }, { status: 400 });
    }

    const parts = indiaParts();
    const date = indiaDate(parts);
    const time = `${parts.hour}:${parts.minute}`;
    const scheduleSnap = await adminDb().collection("staffWeeklyOffSchedules")
      .where("staffId", "==", profile.id).get();
    const weekOff = scheduleSnap.docs.map(d => d.data()).some(s =>
      str(s.dayOfWeek) === parts.weekday &&
      str(s.effectiveFrom) <= date &&
      (!s.effectiveTo || str(s.effectiveTo) >= date)
    );
    if (weekOff) return NextResponse.json({ error: "Today is your assigned weekly off. No photo or login is required." }, { status: 409 });

    const db = adminDb();
    const attendanceRef = db.doc(`staffAttendance/${profile.id}_${date}`);
    const existing = await attendanceRef.get();
    if (existing.exists) return NextResponse.json({ error: "Today's login has already been recorded.", attendance: existing.data() }, { status: 409 });

    const permissionSnap = await db.collection("staffLateLoginPermissions")
      .where("staffId", "==", profile.id).where("date", "==", date).where("status", "==", "approved").limit(1).get();
    const permission = permissionSnap.empty ? null : permissionSnap.docs[0];
    const permittedTime = permission ? str(permission.data().permittedTime) : "";
    const status = permission
      ? (time <= permittedTime ? "on_time_permission" : "late_permission_exceeded")
      : (time <= "10:30" ? "on_time" : "late");

    const bucket = adminStorage().bucket(process.env.FIREBASE_STORAGE_BUCKET);
    const photoPath = `staff-attendance/${profile.id}/${date}.jpg`;
    const file = bucket.file(photoPath);
    await file.save(Buffer.from(await photo.arrayBuffer()), {
      resumable: false, contentType: photo.type,
      metadata: { cacheControl: "private, max-age=0, no-transform" },
      preconditionOpts: { ifGenerationMatch: 0 },
    });

    try {
      await db.runTransaction(async tx => {
        const snap = await tx.get(attendanceRef);
        if (snap.exists) throw new Error("ALREADY_RECORDED");
        tx.create(attendanceRef, {
          staffId: profile.id, date, loginAt: FieldValue.serverTimestamp(),
          loginTime: time, timezone: TZ, status, photoPath,
          permissionId: permission?.id ?? null,
          createdBy: caller.uid, createdAt: FieldValue.serverTimestamp(),
        });
      });
    } catch (error) {
      await file.delete({ ignoreNotFound: true }).catch(() => undefined);
      if (error instanceof Error && error.message === "ALREADY_RECORDED") {
        return NextResponse.json({ error: "Today's login has already been recorded." }, { status: 409 });
      }
      throw error;
    }

    return NextResponse.json({ success: true, date, loginTime: time, status });
  } catch (error) {
    const response = authError(error); if (response) return response;
    console.error("Staff attendance POST failed", error);
    return NextResponse.json({ error: "Unable to record attendance. Please try again or contact the Staff Secretary." }, { status: 500 });
  }
}
