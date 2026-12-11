"use client";

// =============================================================================
// Edit Center — teacher pop-up (My Classes + Faculty Suite), both wings.
//
//   • Details: name (rename cascades via updateCenter), label, location.
//   • Schedule: day pills + start / end time → daysOfWeek, startTime, endTime
//     and the display timeSlot ("Tue/Fri 17:00–18:00").
//   • Students: Remove = Inactive straight away (no approval; user decision
//     2026-12-11); Add = the Centres page's Add Students picker, same writes.
// Centre lists on both pages are live (onSnapshot), so the card and Today's
// Classes update by themselves; onSaved reloads the caller's student list.
// =============================================================================

import { useEffect, useState } from "react";
import {
  arrayRemove, arrayUnion, collection, doc, getDoc, getDocs, query, serverTimestamp,
  updateDoc, where, writeBatch,
} from "firebase/firestore";
import { db } from "@/services/firebase/firebase";
import { useAuth } from "@/hooks/useAuth";
import { updateCenter } from "@/services/center/center.service";
import { enforceSingleActiveCentre } from "@/services/student/singleCentre.service";
import { logAction } from "@/services/audit/audit.service";
import { invalidateStudentViews } from "@/lib/dataCache";
import { isCurrentlyActiveStudent } from "@/lib/activeStudents";
import { wingOf } from "@/lib/wing";
import { ROLES } from "@/config/constants";
import { AddStudentsModal, type PickedStudent } from "@/app/dashboard/centers/_shared";
import type { CenterBatch, Role, Wing } from "@/types";

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;
type Day = (typeof DAYS)[number];

interface RosterRow { uid: string; name: string; admissionNo: string; course: string; status: string }

function buildTimeSlot(days: string[], start: string, end: string): string {
  const time = start && end ? `${start}–${end}` : start || end;
  return [days.join("/"), time].filter(Boolean).join(" ");
}

/** Days + times from the centre doc, else parsed from timeSlot ("Tue/Fri 17:00–18:00"). */
function scheduleOf(c: Record<string, unknown>): { days: Day[]; start: string; end: string } {
  const norm = (d: unknown) => DAYS.find(x => x.toLowerCase() === String(d).slice(0, 3).toLowerCase());
  let days = (Array.isArray(c.daysOfWeek) ? c.daysOfWeek : []).map(norm).filter(Boolean) as Day[];
  let start = String(c.startTime ?? ""), end = String(c.endTime ?? "");
  const slot = String(c.timeSlot ?? "");
  if (!days.length) days = (slot.match(/[A-Za-z]{3}/g) ?? []).map(norm).filter(Boolean) as Day[];
  if (!start) {
    const t = slot.match(/(\d{1,2}:\d{2})\s*[–-]\s*(\d{1,2}:\d{2})/);
    if (t) { start = t[1].padStart(5, "0"); end = t[2].padStart(5, "0"); }
  }
  return { days: DAYS.filter(d => days.includes(d)), start, end };
}

export default function EditCenterModal({ centreId, onClose, onSaved }: {
  centreId: string;
  onClose: () => void;
  /** After any save (details, schedule, students). */
  onSaved?: () => void;
}) {
  const { user, role } = useAuth();
  const [loading, setLoading] = useState(true);
  const [err,     setErr]     = useState("");
  const [msg,     setMsg]     = useState("");
  const [wing,    setWing]    = useState<Wing | undefined>();
  const [batches, setBatches] = useState<CenterBatch[]>([]);
  const [name,     setName]     = useState("");
  const [subtitle, setSubtitle] = useState("");
  const [location, setLocation] = useState("");
  const [days,     setDays]     = useState<Day[]>([]);
  const [start,    setStart]    = useState("");
  const [end,      setEnd]      = useState("");
  const [saving,   setSaving]   = useState(false);
  const [roster,   setRoster]   = useState<RosterRow[]>([]);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [busyUid,  setBusyUid]  = useState<string | null>(null);
  const [showAdd,  setShowAdd]  = useState(false);

  async function loadRoster() {
    const snap = await getDocs(query(collection(db, "users"), where("role", "==", "student"), where("centerId", "==", centreId)));
    setRoster(snap.docs
      .filter(d => isCurrentlyActiveStudent(d.data()) || d.data().status === "on_break")
      .map(d => {
        const u = d.data();
        return {
          uid: d.id, name: String(u.displayName ?? u.name ?? "—"),
          admissionNo: String(u.admissionNumber ?? u.admissionNo ?? ""),
          course: String(u.course ?? u.instrument ?? ""), status: String(u.status ?? "active"),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name)));
  }

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const snap = await getDoc(doc(db, "centers", centreId));
        if (!snap.exists()) throw new Error("Centre not found.");
        const c = snap.data();
        if (!live) return;
        setWing(wingOf(c) as Wing);
        setBatches((c.batches as CenterBatch[] | undefined) ?? []);
        setName(String(c.name ?? ""));
        setSubtitle(String(c.subtitle ?? ""));
        setLocation(String(c.location ?? ""));
        const sch = scheduleOf(c);
        setDays(sch.days); setStart(sch.start); setEnd(sch.end);
        await loadRoster();
      } catch (e) {
        if (live) setErr(e instanceof Error ? e.message : "Could not load the centre.");
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [centreId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !showAdd) { e.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose, showAdd]);

  const done = (text: string) => { setMsg(text); invalidateStudentViews(); onSaved?.(); };

  async function saveDetails() {
    if (!name.trim()) { setErr("Centre name is required."); return; }
    if (start && end && end <= start) { setErr("End time must be after the start time."); return; }
    setSaving(true); setErr(""); setMsg("");
    try {
      await updateCenter(centreId, {
        name: name.trim(), subtitle: subtitle.trim(), location: location.trim(),
        timeSlot: buildTimeSlot(days, start, end),
      });
      // Not in updateCenter's whitelist — same direct patch the Centres page uses.
      await updateDoc(doc(db, "centers", centreId), { daysOfWeek: days, startTime: start, endTime: end, updatedAt: serverTimestamp() });
      logAction({ action: "CENTRE_EDITED_BY_TEACHER", initiatorId: user?.uid ?? "", initiatorRole: (role ?? ROLES.TEACHER) as Role,
        approverId: null, approverRole: null, reason: null,
        metadata: { centreId, name: name.trim(), timeSlot: buildTimeSlot(days, start, end) } });
      done("Centre saved.");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Save failed.");
    } finally {
      setSaving(false);
    }
  }

  /** Remove = Inactive at this centre, straight away. */
  async function removeStudent(st: RosterRow) {
    setBusyUid(st.uid); setErr(""); setMsg("");
    try {
      await updateDoc(doc(db, "users", st.uid), {
        status: "inactive", studentStatus: "inactive",
        inactivatedAt: new Date().toISOString(), inactivatedBy: user?.uid ?? null,
        inactivationReason: "Removed from centre by teacher",
        updatedAt: serverTimestamp(),
      });
      await updateDoc(doc(db, "centers", centreId), { studentUids: arrayRemove(st.uid), updatedAt: serverTimestamp() });
      logAction({ action: "STUDENT_REMOVED_FROM_CENTRE", initiatorId: user?.uid ?? "", initiatorRole: (role ?? ROLES.TEACHER) as Role,
        approverId: null, approverRole: null, reason: null, metadata: { studentId: st.uid, studentName: st.name, centreId } });
      setRoster(prev => prev.filter(x => x.uid !== st.uid));
      setConfirmRemove(null);
      done(`${st.name} removed (now Inactive).`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not remove the student.");
    } finally {
      setBusyUid(null);
    }
  }

  /** Same writes as the Centres page's Add Students: Active here, roster mirrors, one active centre. */
  async function addStudents(picked: PickedStudent[], deactivate: { uid: string; name: string }[]) {
    const batch = writeBatch(db);
    picked.forEach(p => {
      const b = batches.find(x => x.id === p.batchId);
      batch.update(doc(db, "users", p.uid), {
        centerId: centreId, centre: name, batchId: b ? b.id : null, batch: b ? b.name : null,
        status: "active", studentStatus: "active", updatedAt: serverTimestamp(),
      });
      if (p.fromCenterId && p.fromCenterId !== centreId) {
        batch.update(doc(db, "centers", p.fromCenterId), { studentUids: arrayRemove(p.uid) });
      }
    });
    if (picked.length) batch.update(doc(db, "centers", centreId), { studentUids: arrayUnion(...picked.map(p => p.uid)), updatedAt: serverTimestamp() });
    await batch.commit();
    await Promise.all(picked.map(p => enforceSingleActiveCentre({
      uid: p.uid, admissionNo: p.admissionNo, wing: wing ?? "", targetCenterId: centreId,
    }).catch(e => console.error("[edit centre] single-centre check:", e))));
    // Unticked current students → removed directly (teacher decision 2026-12-11).
    for (const d of deactivate) {
      const row = roster.find(r => r.uid === d.uid);
      if (row) await removeStudent(row);
    }
    await loadRoster();
    setShowAdd(false);
    done(picked.length ? `${picked.length} student${picked.length === 1 ? "" : "s"} added.` : "Students updated.");
  }

  const label: React.CSSProperties = { fontSize: 12, fontWeight: 700, color: "#6b7280", textTransform: "uppercase", letterSpacing: "0.05em", display: "block", marginBottom: 6 };
  const input: React.CSSProperties = { width: "100%", height: 40, border: "1px solid #d1d5db", borderRadius: 8, padding: "0 12px", fontSize: 14, boxSizing: "border-box", fontFamily: "inherit", color: "#111827", background: "#fff" };
  const card: React.CSSProperties = { border: "1px solid #eef2f7", borderRadius: 12, padding: 18, background: "#fff" };

  return (
    <div onClick={onClose}
      style={{ position: "fixed", inset: 0, background: "rgba(15,23,42,0.5)", zIndex: 950, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
      {showAdd && (
        <div onClick={e => e.stopPropagation()}>
          <AddStudentsModal
            wing={wing} centerId={centreId} centerName={name} batches={batches}
            excludeUids={new Set()} canApprove
            onClose={() => setShowAdd(false)} onAssign={addStudents} />
        </div>
      )}
      <div onClick={e => e.stopPropagation()}
        style={{ background: "#f8fafc", borderRadius: 16, width: "100%", maxWidth: 760, maxHeight: "92dvh", display: "flex", flexDirection: "column", boxShadow: "0 24px 64px rgba(0,0,0,0.25)", overflow: "hidden" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "16px 22px", background: "#fff", borderBottom: "1px solid #eef2f7" }}>
          <div>
            <div style={{ fontSize: 18, fontWeight: 700, color: "#111827" }}>Edit Center</div>
            <div style={{ fontSize: 12.5, color: "#6b7280" }}>{name || "…"}</div>
          </div>
          <button type="button" onClick={onClose}
            style={{ height: 34, padding: "0 14px", borderRadius: 8, border: "1px solid #e5e7eb", background: "#fff", color: "#374151", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
            Close ✕
          </button>
        </div>

        <div style={{ overflowY: "auto", padding: 20, display: "flex", flexDirection: "column", gap: 16 }}>
          {err && <div style={{ background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: 8, padding: "9px 12px", fontSize: 13 }}>{err}</div>}
          {msg && <div style={{ background: "#ecfdf5", border: "1px solid #a7f3d0", color: "#047857", borderRadius: 8, padding: "9px 12px", fontSize: 13 }}>{msg}</div>}
          {loading ? (
            <div style={{ textAlign: "center", padding: 40, color: "#9ca3af" }}>Loading…</div>
          ) : (
            <>
              <div style={card}>
                <div style={{ fontSize: 15, fontWeight: 700, color: "#111827", marginBottom: 14 }}>Center details</div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 14 }}>
                  <div><label style={label}>Center name</label><input style={input} value={name} onChange={e => setName(e.target.value)} /></div>
                  <div><label style={label}>Label (optional)</label><input style={input} value={subtitle} onChange={e => setSubtitle(e.target.value)} placeholder="e.g. Main Branch" /></div>
                  <div style={{ gridColumn: "1 / -1" }}><label style={label}>Location / notes</label><input style={input} value={location} onChange={e => setLocation(e.target.value)} placeholder="Address, room, contact…" /></div>
                </div>

                <div style={{ fontSize: 15, fontWeight: 700, color: "#111827", margin: "20px 0 12px" }}>Class days &amp; time</div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {DAYS.map(d => {
                    const on = days.includes(d);
                    return (
                      <button key={d} type="button" onClick={() => setDays(prev => on ? prev.filter(x => x !== d) : DAYS.filter(x => x === d || prev.includes(x)))}
                        style={{ minWidth: 56, height: 38, borderRadius: 999, fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "inherit",
                                 border: on ? "1.5px solid #4f46e5" : "1px solid #e5e7eb", background: on ? "#eef2ff" : "#fff", color: on ? "#4338ca" : "#374151" }}>
                        {d}
                      </button>
                    );
                  })}
                </div>
                <div style={{ display: "flex", gap: 14, marginTop: 14, flexWrap: "wrap", alignItems: "flex-end" }}>
                  <div style={{ width: 150 }}><label style={label}>Start</label><input type="time" style={input} value={start} onChange={e => setStart(e.target.value)} /></div>
                  <div style={{ width: 150 }}><label style={label}>End</label><input type="time" style={input} value={end} onChange={e => setEnd(e.target.value)} /></div>
                  <div style={{ fontSize: 13, color: "#4338ca", fontWeight: 600, paddingBottom: 10 }}>{buildTimeSlot(days, start, end) || "No schedule"}</div>
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 18 }}>
                  <button type="button" disabled={saving} onClick={saveDetails}
                    style={{ height: 40, padding: "0 22px", borderRadius: 8, border: "none", background: saving ? "#a5b4fc" : "#4f46e5", color: "#fff", fontSize: 14, fontWeight: 600, cursor: saving ? "not-allowed" : "pointer", fontFamily: "inherit" }}>
                    {saving ? "Saving…" : "Save details & schedule"}
                  </button>
                </div>
              </div>

              <div style={card}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
                  <div style={{ fontSize: 15, fontWeight: 700, color: "#111827" }}>Students ({roster.length})</div>
                  <button type="button" onClick={() => setShowAdd(true)}
                    style={{ height: 36, padding: "0 16px", borderRadius: 8, border: "1px solid #c7d2fe", background: "#eef2ff", color: "#4338ca", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
                    Add students
                  </button>
                </div>
                {roster.length === 0 ? (
                  <div style={{ fontSize: 13, color: "#9ca3af", padding: "12px 0" }}>No active students in this centre.</div>
                ) : roster.map(st => (
                  <div key={st.uid} style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 0", borderTop: "1px solid #f1f5f9" }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 14, fontWeight: 600, color: "#111827" }}>{st.name}</div>
                      <div style={{ fontSize: 12, color: "#9ca3af" }}>{[st.admissionNo, st.course, st.status === "on_break" ? "On break" : ""].filter(Boolean).join(" · ")}</div>
                    </div>
                    {confirmRemove === st.uid ? (
                      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                        <span style={{ fontSize: 12, color: "#b91c1c" }}>Remove &amp; make Inactive?</span>
                        <button type="button" disabled={busyUid === st.uid} onClick={() => removeStudent(st)}
                          style={{ height: 30, padding: "0 12px", borderRadius: 7, border: "none", background: "#dc2626", color: "#fff", fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
                          {busyUid === st.uid ? "…" : "Remove"}
                        </button>
                        <button type="button" onClick={() => setConfirmRemove(null)}
                          style={{ height: 30, padding: "0 10px", borderRadius: 7, border: "1px solid #e5e7eb", background: "#fff", color: "#374151", fontSize: 12, cursor: "pointer", fontFamily: "inherit" }}>
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <button type="button" onClick={() => setConfirmRemove(st.uid)}
                        style={{ height: 30, padding: "0 12px", borderRadius: 7, border: "1px solid #fecaca", background: "#fff", color: "#dc2626", fontSize: 12, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
                        Remove
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
