"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import {
  addDoc,
  collection,
  getDocs,
  query,
  serverTimestamp,
  updateDoc,
  where,
  doc,
} from "firebase/firestore";
import { db } from "@/services/firebase/firebase";
import { useAuth } from "@/hooks/useAuth";
import { ROLES } from "@/config/constants";
import { CAPABILITIES } from "@/config/permissions";
import {
  STAFF_DAYS,
  type StaffDay,
  type StaffProfile,
  type WeeklyOffSchedule,
} from "@/features/staff-connect/types";
import { getIndiaDate } from "@/features/staff-connect/date-utils";

type Tab = "staff" | "weekoffs";

const inputStyle: React.CSSProperties = {
  width: "100%", minHeight: 42, padding: "9px 12px",
  border: "1px solid var(--color-border)", borderRadius: 9,
  background: "var(--color-surface-2)", color: "var(--color-text-primary)",
  font: "inherit",
};

const buttonStyle: React.CSSProperties = {
  minHeight: 40, padding: "9px 14px", border: 0, borderRadius: 9,
  background: "var(--color-accent)", color: "#111", fontWeight: 800,
};

function dayBefore(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const value = new Date(Date.UTC(y, m - 1, d - 1));
  return [value.getUTCFullYear(), String(value.getUTCMonth() + 1).padStart(2, "0"), String(value.getUTCDate()).padStart(2, "0")].join("-");
}

export default function StaffConnectPage() {
  const { user, loading, capabilities } = useAuth();
  const canManage = !!user && (
    user.role === ROLES.FOUNDER ||
    user.role === ROLES.ADMIN ||
    user.role === ROLES.DIRECTOR ||
    user.role === ROLES.CHIEF_TEACHER ||
    capabilities.has(CAPABILITIES.STAFF_VIEW)
  );

  const [tab, setTab] = useState<Tab>("staff");
  const [staff, setStaff] = useState<StaffProfile[]>([]);
  const [schedules, setSchedules] = useState<WeeklyOffSchedule[]>([]);
  const [busy, setBusy] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [department, setDepartment] = useState("");
  const [authUid, setAuthUid] = useState("");
  const [joiningDate, setJoiningDate] = useState(getIndiaDate());

  const [selectedStaff, setSelectedStaff] = useState("");
  const [selectedDay, setSelectedDay] = useState<StaffDay>("Sunday");
  const [effectiveFrom, setEffectiveFrom] = useState(getIndiaDate());

  const load = useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      const [staffSnap, scheduleSnap] = await Promise.all([
        getDocs(query(collection(db, "staffProfiles"), where("isActive", "==", true))),
        getDocs(collection(db, "staffWeeklyOffSchedules")),
      ]);
      const staffRows = staffSnap.docs.map((item) => ({ id: item.id, ...item.data() } as StaffProfile));
      const scheduleRows = scheduleSnap.docs.map((item) => ({ id: item.id, ...item.data() } as WeeklyOffSchedule));
      staffRows.sort((a, b) => a.displayName.localeCompare(b.displayName));
      setStaff(staffRows);
      setSchedules(scheduleRows);
      if (!selectedStaff && staffRows[0]) setSelectedStaff(staffRows[0].id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to load staff records.");
    } finally {
      setBusy(false);
    }
  }, [selectedStaff]);

  useEffect(() => {
    if (canManage) void load();
  }, [canManage, load]);

  const currentSchedules = useMemo(() => {
    const today = getIndiaDate();
    return schedules.filter((s) => s.effectiveFrom <= today && (!s.effectiveTo || s.effectiveTo >= today));
  }, [schedules]);

  const weeklyOffFor = (staffId: string) =>
    currentSchedules.find((s) => s.staffId === staffId)?.dayOfWeek ?? "Not assigned";

  async function createStaff(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!user || !name.trim()) return;
    setSaving(true); setError(""); setNotice("");
    try {
      await addDoc(collection(db, "staffProfiles"), {
        displayName: name.trim(),
        email: email.trim() || null,
        department: department.trim() || null,
        authUid: authUid.trim() || null,
        joiningDate,
        isActive: true,
        createdBy: user.uid,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      setName(""); setEmail(""); setDepartment(""); setAuthUid("");
      setNotice("Staff profile added.");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not add staff profile.");
    } finally { setSaving(false); }
  }

  async function assignWeekOff(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!user || !selectedStaff || !effectiveFrom) return;
    setSaving(true); setError(""); setNotice("");
    try {
      const active = schedules.filter((s) =>
        s.staffId === selectedStaff &&
        s.effectiveFrom <= effectiveFrom &&
        (!s.effectiveTo || s.effectiveTo >= effectiveFrom)
      );
      const futureSchedules = schedules.filter((s) => s.staffId === selectedStaff && s.effectiveFrom > effectiveFrom);
      if (futureSchedules.length > 0) {
        throw new Error("A future weekly-off schedule already exists. Choose an effective date after the latest scheduled change.");
      }
      for (const previous of active) {
        if (previous.effectiveFrom < effectiveFrom) {
          await updateDoc(doc(db, "staffWeeklyOffSchedules", previous.id), {
            effectiveTo: dayBefore(effectiveFrom),
            updatedAt: serverTimestamp(),
            updatedBy: user.uid,
          });
        } else {
          throw new Error("A schedule already starts on this date. Choose a later effective date.");
        }
      }
      await addDoc(collection(db, "staffWeeklyOffSchedules"), {
        staffId: selectedStaff,
        dayOfWeek: selectedDay,
        effectiveFrom,
        effectiveTo: null,
        assignedBy: user.uid,
        createdAt: serverTimestamp(),
      });
      setNotice("Weekly off schedule assigned.");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not assign weekly off.");
    } finally { setSaving(false); }
  }

  if (loading || busy) {
    return <div style={{ padding: 28, color: "var(--color-text-secondary)" }}>Loading Staff Connect…</div>;
  }

  if (!canManage) {
    return <div style={{ padding: 28 }}><h1>Access restricted</h1><p>Your ERP account does not have permission to manage staff records.</p></div>;
  }

  return (
    <div style={{ width: "100%", maxWidth: 1120, margin: "0 auto", paddingBottom: 32 }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 16, flexWrap: "wrap", marginBottom: 22 }}>
        <div>
          <div style={{ color: "var(--color-accent)", fontSize: 11, fontWeight: 800, letterSpacing: ".12em", textTransform: "uppercase" }}>ROL's Plus ERP</div>
          <h1 style={{ fontSize: 26, fontWeight: 850, marginTop: 5 }}>ROL Staff Connect</h1>
          <p style={{ color: "var(--color-text-secondary)", marginTop: 5 }}>Staff directory and individual weekly-off schedules.</p>
        </div>
        <div style={{ padding: "8px 12px", borderRadius: 10, border: "1px solid var(--color-border)", background: "var(--color-surface)", fontSize: 12, color: "var(--color-text-secondary)" }}>
          Reporting time <strong style={{ color: "var(--color-text-primary)" }}>10:30 AM IST</strong>
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(170px,1fr))", gap: 12, marginBottom: 18 }}>
        {[
          ["Active staff", staff.length, "var(--color-info)"],
          ["Week-off assigned", staff.filter((s) => weeklyOffFor(s.id) !== "Not assigned").length, "var(--color-success)"],
          ["Week-off pending", staff.filter((s) => weeklyOffFor(s.id) === "Not assigned").length, "var(--color-warning)"],
        ].map(([label, value, color]) => (
          <div key={String(label)} style={{ padding: 16, border: "1px solid var(--color-border)", borderRadius: 13, background: "var(--color-surface)" }}>
            <div style={{ fontSize: 12, color: "var(--color-text-secondary)" }}>{label}</div>
            <div style={{ fontSize: 28, fontWeight: 850, color: String(color), marginTop: 5 }}>{value}</div>
          </div>
        ))}
      </div>

      <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
        {(["staff", "weekoffs"] as Tab[]).map((value) => (
          <button key={value} onClick={() => setTab(value)} style={{ ...buttonStyle, background: tab === value ? "var(--color-accent)" : "var(--color-surface-2)", color: tab === value ? "#111" : "var(--color-text-primary)", border: "1px solid var(--color-border)" }}>
            {value === "staff" ? "Staff Directory" : "Weekly Off Schedule"}
          </button>
        ))}
      </div>

      {error && <div role="alert" style={{ padding: 12, marginBottom: 12, borderRadius: 9, background: "var(--color-danger-dim)", color: "var(--color-danger)" }}>{error}</div>}
      {notice && <div role="status" style={{ padding: 12, marginBottom: 12, borderRadius: 9, background: "var(--color-success-dim)", color: "var(--color-success)" }}>{notice}</div>}

      {tab === "staff" ? (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,300px),1fr))", gap: 16 }}>
          <section style={{ padding: 18, border: "1px solid var(--color-border)", borderRadius: 14, background: "var(--color-surface)" }}>
            <h2 style={{ fontSize: 16, fontWeight: 800, marginBottom: 14 }}>Add staff member</h2>
            <form onSubmit={createStaff} style={{ display: "grid", gap: 11 }}>
              <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Full name<input required value={name} onChange={(e) => setName(e.target.value)} style={inputStyle} placeholder="Staff member name" /></label>
              <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Email (optional)<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} style={inputStyle} placeholder="name@example.com" /></label>
              <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Department<input value={department} onChange={(e) => setDepartment(e.target.value)} style={inputStyle} placeholder="e.g. Administration" /></label>
              <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Staff login UID (optional)<input value={authUid} onChange={(e) => setAuthUid(e.target.value)} style={inputStyle} placeholder="Firebase Auth UID" /></label>
              <p style={{ fontSize: 11, color: "var(--color-text-secondary)" }}>Link the staff member’s existing ERP login UID so they can use selfie attendance.</p>
              <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Joining date<input type="date" required value={joiningDate} onChange={(e) => setJoiningDate(e.target.value)} style={inputStyle} /></label>
              <button type="submit" disabled={saving} style={buttonStyle}>{saving ? "Saving…" : "Add staff member"}</button>
            </form>
          </section>

          <section style={{ padding: 18, border: "1px solid var(--color-border)", borderRadius: 14, background: "var(--color-surface)" }}>
            <h2 style={{ fontSize: 16, fontWeight: 800, marginBottom: 14 }}>Staff directory <span style={{ color: "var(--color-text-muted)", fontWeight: 500 }}>({staff.length})</span></h2>
            {staff.length === 0 ? <p style={{ color: "var(--color-text-secondary)", fontSize: 13 }}>No staff profiles added yet.</p> : (
              <div style={{ display: "grid", gap: 9 }}>
                {staff.map((person) => (
                  <div key={person.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: 12, border: "1px solid var(--color-border-subtle)", borderRadius: 10 }}>
                    <div><div style={{ fontWeight: 750 }}>{person.displayName}</div><div style={{ fontSize: 12, color: "var(--color-text-secondary)" }}>{person.department || person.email || "Staff"}</div></div>
                    <span style={{ fontSize: 11, padding: "4px 8px", borderRadius: 99, background: "var(--color-info-dim)", color: "var(--color-info)", whiteSpace: "nowrap" }}>Off: {weeklyOffFor(person.id)}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,320px),1fr))", gap: 16 }}>
          <section style={{ padding: 18, border: "1px solid var(--color-border)", borderRadius: 14, background: "var(--color-surface)" }}>
            <h2 style={{ fontSize: 16, fontWeight: 800, marginBottom: 6 }}>Assign individual weekly off</h2>
            <p style={{ fontSize: 12, color: "var(--color-text-secondary)", marginBottom: 14 }}>The assigned day repeats every week. No selfie or attendance login is required on that day.</p>
            <form onSubmit={assignWeekOff} style={{ display: "grid", gap: 11 }}>
              <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Staff member
                <select required value={selectedStaff} onChange={(e) => setSelectedStaff(e.target.value)} style={inputStyle}>
                  {staff.map((person) => <option key={person.id} value={person.id}>{person.displayName}</option>)}
                </select>
              </label>
              <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Weekly off day
                <select value={selectedDay} onChange={(e) => setSelectedDay(e.target.value as StaffDay)} style={inputStyle}>
                  {STAFF_DAYS.map((day) => <option key={day} value={day}>{day}</option>)}
                </select>
              </label>
              <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Effective from
                <input type="date" required value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} style={inputStyle} />
              </label>
              <button type="submit" disabled={saving || staff.length === 0} style={buttonStyle}>{saving ? "Saving…" : "Save weekly off"}</button>
            </form>
          </section>

          <section style={{ padding: 18, border: "1px solid var(--color-border)", borderRadius: 14, background: "var(--color-surface)" }}>
            <h2 style={{ fontSize: 16, fontWeight: 800, marginBottom: 14 }}>Current weekly roster</h2>
            {staff.map((person) => (
              <div key={person.id} style={{ display: "flex", justifyContent: "space-between", gap: 10, padding: "11px 0", borderBottom: "1px solid var(--color-border-subtle)" }}>
                <span style={{ fontWeight: 650 }}>{person.displayName}</span>
                <strong style={{ color: "var(--color-accent)" }}>{weeklyOffFor(person.id)}</strong>
              </div>
            ))}
          </section>
        </div>
      )}
    </div>
  );
}
