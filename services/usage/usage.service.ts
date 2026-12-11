// =============================================================================
// Staff app usage — how long staff actually use the app.
//   One doc per (staff, day, wing, role) in `staff_usage`:
//     { uid, name, role, wing, date: "YYYY-MM-DD", seconds, sessions, lastSeen }
//   The dashboard layout calls startUsageTracking(): every minute the tab is
//   visible AND the person did something in the last 5 minutes, 60 s are added.
//   A "session" is counted on opening the app and on coming back after 30+ min.
//   Read by the Founder Suite (Staff App Usage). Students/parents/members and
//   the Founder are not tracked.
// =============================================================================

import { doc, increment, serverTimestamp, setDoc } from "firebase/firestore";
import { db } from "@/services/firebase/firebase";

export const USAGE_COLLECTION = "staff_usage";
const TICK_MS = 60_000;
const IDLE_MS = 5 * 60_000;
const NEW_SESSION_GAP_MS = 30 * 60_000;
const UNTRACKED = new Set(["student", "merged_student", "parent", "member", "founder", "super_admin"]);

export interface UsageDoc {
  uid: string; name: string; role: string; wing: string; date: string;
  seconds: number; sessions: number;
}

const localDate = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export function isTrackedRole(role: string | null | undefined): boolean {
  return !!role && !UNTRACKED.has(role);
}

/** Starts the heartbeat; returns a stop function. */
export function startUsageTracking(who: { uid: string; name: string; role: string; wing: string }): () => void {
  if (!isTrackedRole(who.role)) return () => {};
  let lastInput = Date.now();
  let lastBeat = 0;            // last time time was counted (ms)
  const write = (addSeconds: number, newSession: boolean) => {
    const date = localDate();
    const id = `${who.uid}__${date}__${who.wing}__${who.role}`;
    setDoc(doc(db, USAGE_COLLECTION, id), {
      uid: who.uid, name: who.name, role: who.role, wing: who.wing, date,
      seconds: increment(addSeconds),
      sessions: increment(newSession ? 1 : 0),
      lastSeen: serverTimestamp(),
    }, { merge: true }).catch(err => console.warn("[usage] write failed:", err));
  };
  const active = () => document.visibilityState === "visible" && Date.now() - lastInput < IDLE_MS;

  // Opening the app = a session (only one per 30 min across reloads).
  const key = `usage:lastBeat:${who.uid}`;
  let prev = 0;
  try { prev = Number(localStorage.getItem(key) || 0); } catch { /* private mode */ }
  const opening = Date.now() - prev > NEW_SESSION_GAP_MS;
  write(0, opening);
  lastBeat = Date.now();

  const beat = () => {
    if (!active()) return;
    const now = Date.now();
    const resumed = now - lastBeat > NEW_SESSION_GAP_MS;
    write(TICK_MS / 1000, resumed);
    lastBeat = now;
    try { localStorage.setItem(key, String(now)); } catch { /* ignore */ }
  };
  const onInput = () => {
    const wasIdle = Date.now() - lastInput >= IDLE_MS;
    lastInput = Date.now();
    if (wasIdle && Date.now() - lastBeat > NEW_SESSION_GAP_MS) { write(0, true); lastBeat = Date.now(); }
  };
  const events = ["pointerdown", "keydown", "scroll", "touchstart", "mousemove"] as const;
  events.forEach(e => window.addEventListener(e, onInput, { passive: true }));
  document.addEventListener("visibilitychange", onInput);
  const timer = window.setInterval(beat, TICK_MS);
  return () => {
    window.clearInterval(timer);
    events.forEach(e => window.removeEventListener(e, onInput));
    document.removeEventListener("visibilitychange", onInput);
  };
}
