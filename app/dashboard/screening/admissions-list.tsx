"use client";

// Extracted from ./page.tsx so both the ROL+ Screening hub and the School of
// Music Admissions page can render the applications list.

import { claimAdmissionNo, releaseAdmissionNo } from "@/services/student/admissionLock.service";
import { setDoc } from "firebase/firestore";
import { Fragment, useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { collection, doc, getDoc, getDocs, addDoc, serverTimestamp, onSnapshot, updateDoc } from "firebase/firestore";
import { invalidateCache } from "@/lib/dataCache";
import { db } from "@/services/firebase/firebase";
import Link from "next/link";
import { ROLES, WINGS, WING_LABELS } from "@/config/constants";
import { useAuthContext } from "@/features/auth/AuthContext";
import { admissionNoBlockedMessage, canEnterAdmissionNo, checkAdmissionNo, cleanAdmissionNo } from "@/lib/admissionNumber";
import { useWing } from "@/hooks/useWing";
import {
  getAllAdmissions,
  getAdmissionsByTeacher,
  updateAdmission,
  deleteAdmission,
  moveAdmissionToWing,
} from "@/services/screening/screening.service";
import { AdmissionFormContent, OptionGroup, MultiOptionGroup, INSTRUMENT_OPTIONS } from "./admission-form";
import { findCourse, formatCourse, isCourseLevel, normalizeCourse } from "@/lib/course";
import { CourseSelect } from "@/components/students/CourseSelect";
import { generateAdmissionCardPDF, cardInstrument, fastTrackCardScreening, admissionDateYMD } from "@/lib/generateAdmissionCard";
import { MAX_TOTAL_MARKS, gradeForMarks, readScreeningMarks } from "@/lib/screeningQuestions";
import { findFastTrackScreeningByName } from "@/services/screening/screening.service";
import { PhotoCaptureModal } from "./photo-capture-modal";
import AdmissionFeeModal from "@/components/admissions/AdmissionFeeModal";
import { findEnrolmentMatch } from "@/services/dedup/dedup.service";
import { AdmissionFinalPhase, AdmNoPendingPill } from "@/components/admissions/AdmissionProgress";
import { mergeApplicationIntoStudent, mergeIntoStudent } from "@/services/screening/enroll.service";
import { ToastContainer } from "@/components/ui/Toast";
import { useToast } from "@/hooks/useToast";
import { NewAdmissionChoiceModal, ParentQrModal } from "@/components/admissions/ParentModals";
import { canLeadWing } from "@/lib/elevatedAccount";
import { TRANSFER_NOTE_MAX, isMovedToEnquiry } from "@/lib/enquiry";
import { moveAdmissionToEnquiry } from "@/services/enquiry/enquiry.service";
import { monthLabel, monthOf } from "@/components/admissions/AdmissionsFunnelBar";

const s: Record<string, React.CSSProperties> = {
  card: {
    background: "#fff", border: "1px solid rgba(0,0,0,0.07)", borderRadius: 18,
    padding: 24, boxShadow: "0 1px 3px rgba(0,0,0,0.05), 0 4px 14px rgba(0,0,0,0.03)",
  },
  sectionTitle: { fontSize: 16, fontWeight: 700, color: "#111", marginBottom: 18 },
  field: { marginBottom: 18 },
  label: { fontSize: 13, fontWeight: 600, color: "#374151", display: "block", marginBottom: 6 },
  input: {
    width: "100%", boxSizing: "border-box", border: "1.5px solid #f0f0f0", borderRadius: 10,
    padding: "10px 13px", fontSize: 13, outline: "none", fontFamily: "inherit", color: "#111", background: "#fafafa",
  },
  primaryBtn: {
    padding: "11px 22px", borderRadius: 12, border: "none", background: "#4f46e5",
    color: "#fff", fontSize: 13, fontWeight: 700, cursor: "pointer",
  },
  secondaryBtn: {
    padding: "11px 22px", borderRadius: 12, border: "none", background: "#f3f4f6",
    color: "#6b7280", fontSize: 13, fontWeight: 700, cursor: "pointer",
  },
};

function EditAdmissionOverlay({
  record,
  centresList,
  onSave,
  onCancel,
}: {
  record:      Record<string, unknown>;
  centresList: { id: string; name: string }[];
  /** `mergeInto` = existing student uid the user confirmed merging this application into. */
  onSave:      (updated: Record<string, unknown>, mergeInto?: string) => Promise<void>;
  onCancel:    () => void;
}) {
  const { user } = useAuthContext();
  // Admission numbers are entered manually, and only by these roles.
  const canEditAdmNo = canEnterAdmissionNo(user?.role, rs(record.wing) || "rol_plus");
  function rs(v: unknown): string    { return typeof v === "string" ? v : ""; }
  function ra(v: unknown): string[]  { return Array.isArray(v) ? v.map(String) : []; }
  function rn(v: unknown): number | null { return typeof v === "number" ? v : null; }

  const dobParts = rs(record.dob).split("/");

  const [admissionNumber,    setAdmissionNumber]    = useState(rs(record.admissionNumber));
  const [fullName,           setFullName]           = useState(rs(record.fullName));
  const [age,                setAge]                = useState(rs(record.age));
  const [dobDD,              setDobDD]              = useState(dobParts[0] ?? "");
  const [dobMM,              setDobMM]              = useState(dobParts[1] ?? "");
  const [dobYYYY,            setDobYYYY]            = useState(dobParts[2] ?? "");
  const [parentName,         setParentName]         = useState(rs(record.parentName));
  const [workingStatus,      setWorkingStatus]      = useState(rs(record.workingStatus));
  const [schoolCompany,      setSchoolCompany]      = useState(rs(record.schoolCompany));
  const [phone,              setPhone]              = useState(rs(record.phone));
  const [email,              setEmail]              = useState(rs(record.email));
  const [address1,           setAddress1]           = useState(rs(record.address1));
  const [address2,           setAddress2]           = useState(rs(record.address2));
  const [centre,             setCentre]             = useState(() => { const raw = rs(record.centre); const found = centresList.find(c => c.id === raw); return found ? found.name : raw; });
  const [purposeOfLearning,  setPurposeOfLearning]  = useState(rs(record.purposeOfLearning));
  const [instrumentsToLearn, setInstrumentsToLearn] = useState<string[]>(ra(record.instrumentsToLearn));
  // Course Level (both wings): required; allows one instrument. Older records with
  // several instruments must be narrowed to one before saving.
  const [courseLevel,        setCourseLevel]        = useState(isCourseLevel(record.courseLevel) ? String(record.courseLevel) : "");
  const [previousExperience, setPreviousExperience] = useState(rs(record.previousExperience));
  const [instrumentsPlayed,  setInstrumentsPlayed]  = useState<string[]>(ra(record.instrumentsPlayed));
  const [musicalSkill,       setMusicalSkill]       = useState(rs(record.musicalSkill));
  const [howHeardAboutUs,    setHowHeardAboutUs]    = useState(rs(record.howHeardAboutUs));
  const [initialExperience,  setInitialExperience]  = useState<number | null>(rn(record.initialExperience));
  const [parentPartnerProgram, setParentPartnerProgram] = useState(rs(record.parentPartnerProgram));
  const [photoDataUrl,       setPhotoDataUrl]       = useState<string | null>(rs(record.photo) || null);

  const fileInputRef   = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const [saving,   setSaving]   = useState(false);
  const [saveErr,  setSaveErr]  = useState("");

  function compressImage(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        const MAX_W = 320, MAX_H = 420;
        const ratio = Math.min(MAX_W / img.width, MAX_H / img.height, 1);
        const w = Math.round(img.width * ratio);
        const h = Math.round(img.height * ratio);
        const canvas = document.createElement("canvas");
        canvas.width = w; canvas.height = h;
        canvas.getContext("2d")!.drawImage(img, 0, 0, w, h);
        URL.revokeObjectURL(url);
        resolve(canvas.toDataURL("image/jpeg", 0.75));
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("load failed")); };
      img.src = url;
    });
  }

  function handlePhotoFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    compressImage(file).then(setPhotoDataUrl).catch(() => {});
    e.target.value = "";
  }

  // Same name + same admission number as an existing student → confirm a merge
  // instead of blocking. A different name on that number is still blocked.
  const [mergeTarget, setMergeTarget] = useState<{ studentUid: string; studentName: string; admNo: string } | null>(null);

  async function handleSave(mergeInto?: string) {
    if (!fullName.trim() || !phone.trim() || saving) return;
    setSaving(true); setSaveErr("");
    try {
      const admNo   = admissionNumber.trim();
      const changed = admNo !== rs(record.admissionNumber).trim();
      if (canEditAdmNo && changed && admNo && !mergeInto) {
        const check = await checkAdmissionNo(admNo, fullName, rs(record.id));
        if (check.kind === "match") {
          setMergeTarget({ studentUid: check.studentUid, studentName: check.studentName || fullName.trim(), admNo });
          setSaving(false);
          return;
        }
        if (check.kind !== "free") throw new Error(admissionNoBlockedMessage(admNo, check));
      }
      await onSave({
        // Only the permitted roles may set it; record who did so it counts as manual entry.
        ...(canEditAdmNo && changed ? {
          admissionNumber:      admNo,
          admissionNoEnteredBy: admNo ? (user?.uid ?? "") : "",
          admissionNoEnteredAt: admNo ? new Date().toISOString() : "",
        } : {}),
        fullName: fullName.trim(), age: age.trim(),
        dob: `${dobDD}/${dobMM}/${dobYYYY}`,
        parentName: parentName.trim(), workingStatus, schoolCompany: schoolCompany.trim(),
        phone: phone.trim(), email: email.trim(),
        address1: address1.trim(), address2: address2.trim(), centre,
        purposeOfLearning, instrumentsToLearn, courseLevel, course, previousExperience,
        instrumentsPlayed, musicalSkill, howHeardAboutUs: howHeardAboutUs.trim(),
        initialExperience, parentPartnerProgram, photo: photoDataUrl ?? null,
      }, mergeInto);
    } catch (err) {
      setMergeTarget(null);
      setSaveErr(err instanceof Error ? err.message : "Failed to save.");
      setSaving(false);
    }
  }

  const courseOk = instrumentsToLearn.length === 1 && !!findCourse(formatCourse(courseLevel, instrumentsToLearn[0]));
  const course   = formatCourse(courseLevel, instrumentsToLearn[0]);
  const canSave  = fullName.trim().length > 0 && phone.trim().length > 0 && courseOk;

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 300, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "flex-start", justifyContent: "center", overflowY: "auto", padding: "24px 12px" }}>
      <div style={{ background: "#fff", borderRadius: 16, width: "100%", maxWidth: 640, boxShadow: "0 24px 64px rgba(0,0,0,0.2)" }}>
        {/* Header */}
        <div style={{ padding: "18px 24px", borderBottom: "1px solid #e5e7eb", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div style={{ fontSize: 16, fontWeight: 800, color: "#111" }}>✏️ Edit Application</div>
          <button onClick={onCancel} style={{ border: "none", background: "#f3f4f6", borderRadius: 6, padding: "5px 12px", cursor: "pointer", fontSize: 13, color: "#374151" }}>✕ Cancel</button>
        </div>

        {/* Body */}
        <div style={{ padding: "20px 24px", maxHeight: "72vh", overflowY: "auto", display: "flex", flexDirection: "column" as const, gap: 20 }}>
          {/* Admission Number */}
          <div style={{ background: "#eef2ff", border: "1px solid #c7d2fe", borderRadius: 10, padding: "14px 16px" }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: "#4338ca", marginBottom: 8 }}>Admission Number <span style={{ fontSize: 11, fontWeight: 400, color: "#6366f1" }}>(entered manually)</span></div>
            <input
              value={admissionNumber}
              readOnly={!canEditAdmNo}
              autoComplete="off"
              autoFocus={canEditAdmNo && !admissionNumber}
              onChange={e => setAdmissionNumber(cleanAdmissionNo(e.target.value))}
              placeholder={canEditAdmNo ? "Enter admission number" : "Not entered yet"}
              style={{ ...s.input, fontFamily: "monospace", fontSize: 15, fontWeight: 700, letterSpacing: "0.08em", color: "#4338ca", background: canEditAdmNo ? "#fff" : "#f3f4f6", maxWidth: 280 }}
            />
            {!admissionNumber.trim() && (
              <div style={{ fontSize: 11.5, color: "#4338ca", marginTop: 6, fontWeight: 600 }}>
                ⏱ Final phase — assign the admission number to complete enrollment.
                {!canEditAdmNo && " A Chief Teacher or Director enters it."}
              </div>
            )}
          </div>

          {/* Personal */}
          <div>
            <div style={{ fontSize: 13, fontWeight: 700, color: "#374151", marginBottom: 12 }}>Personal Information</div>
            <div style={{ display: "flex", gap: 10, marginBottom: 10 }}>
              <div style={{ flex: 3 }}>
                <label style={s.label}>Full Name *</label>
                <input value={fullName} onChange={e => setFullName(e.target.value)} style={s.input} />
              </div>
              <div style={{ flex: 1 }}>
                <label style={s.label}>Age</label>
                <input value={age} onChange={e => setAge(e.target.value)} type="number" min={0} style={s.input} />
              </div>
            </div>
            <div style={{ display: "flex", gap: 10, marginBottom: 10 }}>
              <div style={{ flex: 1 }}>
                <label style={s.label}>Date of Birth</label>
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <input value={dobDD} onChange={e => setDobDD(e.target.value)} placeholder="DD" maxLength={2} style={{ ...s.input, width: 48, textAlign: "center" as const, boxSizing: "border-box" as const }} />
                  <span style={{ color: "#9ca3af" }}>/</span>
                  <input value={dobMM} onChange={e => setDobMM(e.target.value)} placeholder="MM" maxLength={2} style={{ ...s.input, width: 48, textAlign: "center" as const, boxSizing: "border-box" as const }} />
                  <span style={{ color: "#9ca3af" }}>/</span>
                  <input value={dobYYYY} onChange={e => setDobYYYY(e.target.value)} placeholder="YYYY" maxLength={4} style={{ ...s.input, width: 68, textAlign: "center" as const, boxSizing: "border-box" as const }} />
                </div>
              </div>
              <div style={{ flex: 1.5 }}>
                <label style={s.label}>Parent / Guardian</label>
                <input value={parentName} onChange={e => setParentName(e.target.value)} style={s.input} />
              </div>
            </div>
            <div style={{ marginBottom: 10 }}>
              <label style={s.label}>Working Status</label>
              <OptionGroup options={["Student","Working","Part Time","Not Working"]} value={workingStatus} onChange={setWorkingStatus} />
            </div>
            <div>
              <label style={s.label}>School / Company</label>
              <input value={schoolCompany} onChange={e => setSchoolCompany(e.target.value)} style={s.input} />
            </div>
          </div>

          {/* Contact */}
          <div>
            <div style={{ fontSize: 13, fontWeight: 700, color: "#374151", marginBottom: 12 }}>Contact Information</div>
            <div style={{ display: "flex", gap: 10, marginBottom: 10 }}>
              <div style={{ flex: 1 }}>
                <label style={s.label}>Phone *</label>
                <input value={phone} onChange={e => setPhone(e.target.value)} type="tel" style={s.input} />
              </div>
              <div style={{ flex: 1 }}>
                <label style={s.label}>Email</label>
                <input value={email} onChange={e => setEmail(e.target.value)} type="email" style={s.input} />
              </div>
            </div>
            <div style={{ marginBottom: 10 }}>
              <label style={s.label}>Address Line 1</label>
              <input value={address1} onChange={e => setAddress1(e.target.value)} style={s.input} />
            </div>
            <div style={{ display: "flex", gap: 10 }}>
              <div style={{ flex: 2 }}>
                <label style={s.label}>Address Line 2</label>
                <input value={address2} onChange={e => setAddress2(e.target.value)} style={s.input} />
              </div>
              <div style={{ flex: 1 }}>
                <label style={s.label}>Centre</label>
                {centresList.length > 0 ? (
                  <select value={centre} onChange={e => setCentre(e.target.value)} style={{ ...s.input, cursor: "pointer" }}>
                    <option value="">— Select —</option>
                    {centresList.map(c => <option key={c.id} value={c.name}>{c.name}</option>)}
                  </select>
                ) : (
                  <input value={centre} onChange={e => setCentre(e.target.value)} style={s.input} />
                )}
              </div>
            </div>
          </div>

          {/* Musical */}
          <div>
            <div style={{ fontSize: 13, fontWeight: 700, color: "#374151", marginBottom: 12 }}>Musical Skills</div>
            <div style={{ marginBottom: 12 }}>
              <label style={s.label}>Purpose of Learning</label>
              <OptionGroup options={["Formal Music Learning","Skill Development","Entertainment"]} value={purposeOfLearning} onChange={setPurposeOfLearning} />
            </div>
            <div style={{ marginBottom: 12 }}>
              <label style={s.label}>Course <span style={{ color: "#dc2626" }}>*</span></label>
              <CourseSelect style={s.input} value={courseOk ? course : ""}
                onChange={c => { setInstrumentsToLearn([c.instrument]); setCourseLevel(c.level); }} />
              {!courseOk && (instrumentsToLearn.length > 0 || courseLevel) && (
                <div style={{ fontSize: 12, color: "#b45309", marginTop: 6 }}>
                  Previously chosen: {course || instrumentsToLearn.join(", ")} — pick one of the listed courses.
                </div>
              )}
            </div>
            <div style={{ marginBottom: 12 }}>
              <label style={s.label}>Previous Experience</label>
              <OptionGroup options={["Well-Trained","Average","No Previous Experience"]} value={previousExperience} onChange={setPreviousExperience} />
            </div>
            <div style={{ marginBottom: 12 }}>
              <label style={s.label}>Instruments Already Playing</label>
              <MultiOptionGroup options={["Guitar","Drums","Keyboard","None of the Above"]} values={instrumentsPlayed} onChange={setInstrumentsPlayed} />
            </div>
            <div style={{ marginBottom: 12 }}>
              <label style={s.label}>Musical Skill</label>
              <OptionGroup options={["Excellent","Average","Poor"]} value={musicalSkill} onChange={setMusicalSkill} />
            </div>
            <div style={{ marginBottom: 12 }}>
              <label style={s.label}>How Heard About Us</label>
              <input value={howHeardAboutUs} onChange={e => setHowHeardAboutUs(e.target.value)} style={s.input} />
            </div>
            <div style={{ marginBottom: 12 }}>
              <label style={s.label}>Initial Experience (/ 10)</label>
              <div style={{ display: "flex", gap: 5, flexWrap: "wrap" as const }}>
                {[1,2,3,4,5,6,7,8,9,10].map(n => (
                  <button key={n} type="button"
                    onClick={() => setInitialExperience(initialExperience === n ? null : n)}
                    style={{ width: 38, height: 38, borderRadius: 7, border: "none", cursor: "pointer", fontSize: 13,
                      background: initialExperience === n ? "#4f46e5" : "#f3f4f6",
                      color:      initialExperience === n ? "#fff" : "#374151",
                      fontWeight: initialExperience === n ? 800 : 500,
                    }}>
                    {n}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label style={s.label}>Parent Partner Program</label>
              <OptionGroup options={["Yes","No","Want to Know More"]} value={parentPartnerProgram} onChange={setParentPartnerProgram} />
            </div>
          </div>

          {/* Photo */}
          <div>
            <div style={{ fontSize: 13, fontWeight: 700, color: "#374151", marginBottom: 12 }}>Candidate Photo</div>
            <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={handlePhotoFile} />
            <input ref={fileInputRef}   type="file" accept="image/*"                       style={{ display: "none" }} onChange={handlePhotoFile} />
            <div style={{ display: "flex", gap: 16, alignItems: "flex-start" }}>
              <div style={{ width: 90, height: 112, flexShrink: 0, border: "2px dashed #d1d5db", borderRadius: 8, background: "#f9fafb", display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}>
                {photoDataUrl
                  ? <img src={photoDataUrl} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                  : <span style={{ fontSize: 26, color: "#d1d5db" }}>📷</span>}
              </div>
              <div style={{ display: "flex", flexDirection: "column" as const, gap: 8 }}>
                <button type="button" onClick={() => cameraInputRef.current?.click()} style={{ padding: "8px 14px", borderRadius: 7, border: "1px solid #4f46e5", background: "#ede9fe", color: "#4f46e5", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>📸 Take Photo</button>
                <button type="button" onClick={() => fileInputRef.current?.click()} style={{ padding: "8px 14px", borderRadius: 7, border: "1px solid #d1d5db", background: "#f9fafb", color: "#374151", fontSize: 13, fontWeight: 600, cursor: "pointer" }}>🖼️ Upload</button>
                {photoDataUrl && <button type="button" onClick={() => setPhotoDataUrl(null)} style={{ padding: "6px 14px", borderRadius: 7, border: "1px solid #fecaca", background: "#fef2f2", color: "#dc2626", fontSize: 12, cursor: "pointer" }}>Remove</button>}
              </div>
            </div>
          </div>

          {saveErr && <div style={{ background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 7, padding: "9px 13px", fontSize: 13, color: "#dc2626" }}>{saveErr}</div>}
        </div>

        {/* Footer */}
        <div style={{ padding: "14px 24px", borderTop: "1px solid #e5e7eb", display: "flex", justifyContent: "flex-end", gap: 10 }}>
          <button onClick={onCancel} style={s.secondaryBtn}>Cancel</button>
          <button onClick={() => handleSave()} disabled={!canSave || saving}
            style={{ ...s.primaryBtn, opacity: canSave && !saving ? 1 : 0.4, cursor: canSave && !saving ? "pointer" : "not-allowed" }}>
            {saving ? "Saving…" : "Save Changes"}
          </button>
        </div>
      </div>

      {mergeTarget && (
        <div style={{ position: "fixed", inset: 0, zIndex: 320, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div role="dialog" aria-modal="true" style={{ background: "#fff", borderRadius: 14, width: "100%", maxWidth: 440, padding: "20px 22px", boxShadow: "0 24px 64px rgba(0,0,0,0.25)" }}>
            <div style={{ fontSize: 15.5, fontWeight: 800, color: "#111", marginBottom: 8 }}>🔗 Matching Student Found</div>
            <div style={{ fontSize: 13.5, color: "#374151", lineHeight: 1.55 }}>
              <strong>{mergeTarget.studentName}</strong> (Admission No: <strong>{mergeTarget.admNo}</strong>) already exists in the system.
              Would you like to merge this update into the existing record?
            </div>
            <div style={{ fontSize: 12, color: "#6b7280", marginTop: 8 }}>
              Their profile is updated with these details; the admission fee receipt and screening move to them. Their name, admission number and fee set-up stay as they are.
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, marginTop: 18 }}>
              <button onClick={() => setMergeTarget(null)} disabled={saving} style={s.secondaryBtn}>Cancel</button>
              <button onClick={() => handleSave(mergeTarget.studentUid)} disabled={saving} style={{ ...s.primaryBtn, opacity: saving ? 0.6 : 1 }}>
                {saving ? "Merging…" : "Confirm & Merge Record"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Admission applications list ─────────────────────────────────────────────

// ─── School of Music application stages ───────────────────────────────────────
// Derived from what the application record actually holds: `photo`,
// `screeningId` (set when the wizard's Fast Track screening is saved) and
// `enrolledStudentId` (set on enrolment).
type StageAction = "photo" | "screen" | "fee" | "enroll" | null;
interface ApplicationStage { key: string; label: string; color: string; bg: string; action: StageAction; actionLabel: string }

/**
 * The admission number to show on an application — only one a person typed in
 * (School of Music form: admissionNoEnteredBy; ROL+ "Complete admission":
 * admissionNoManual). Generated / legacy numbers stay hidden; the card shows
 * the application date in their place.
 */
export function manualAdmissionNo(rec: Record<string, unknown>): string {
  const no = typeof rec.admissionNumber === "string" ? rec.admissionNumber.trim() : "";
  const manual = (typeof rec.admissionNoEnteredBy === "string" && rec.admissionNoEnteredBy !== "") || rec.admissionNoManual === true;
  return no && manual ? no : "";
}

export function getApplicationStage(rec: Record<string, unknown>): ApplicationStage {
  const has = (k: string) => typeof rec[k] === "string" && (rec[k] as string).length > 0;
  // Admission numbers are now typed in on the application form, so a number
  // alone doesn't mean enrolled. Legacy applications (before manual entry)
  // only got a number at enrolment — those have no admissionNoEnteredBy.
  if (has("enrolledStudentId") || (has("admissionNumber") && !has("admissionNoEnteredBy")))
    return { key: "enrolled", label: "Enrolled", color: "#374151", bg: "#f3f4f6", action: null, actionLabel: "" };
  const screened = has("screeningId");
  const photo    = has("photo");
  // The admission fee must be paid before enrolment is unlocked.
  if (screened && photo && !isAdmissionFeePaid(rec))
    return { key: "fee", label: "Admission Fee Pending", color: "#9a3412", bg: "#ffedd5", action: "fee", actionLabel: "💰 Record Admission Fee" };
  if (screened && photo)
    return { key: "ready", label: "Ready to Enroll", color: "#065f46", bg: "#d1fae5", action: "enroll", actionLabel: "🎓 Enroll Student" };
  if (screened)
    return { key: "screened", label: "Screening Complete (Photo Pending)", color: "#6b21a8", bg: "#f3e8ff", action: "photo", actionLabel: "📷 Take / Upload Photo" };
  if (photo)
    return { key: "photo", label: "Photo Captured", color: "#1e40af", bg: "#dbeafe", action: "screen", actionLabel: "🎹 Conduct Screening" };
  return { key: "submitted", label: "Application Submitted (Pending Photo)", color: "#92400e", bg: "#fef3c7", action: "photo", actionLabel: "📷 Take / Upload Photo" };
}

const STAGE_ORDER = ["submitted", "photo", "screened", "fee", "ready", "enrolled"];

/** Admission fee paid (a positive amount recorded) — required before enrolment. */
export function isAdmissionFeePaid(rec: Record<string, unknown>): boolean {
  return rec.admissionFeePaid === true && typeof rec.admissionFeeAmount === "number" && rec.admissionFeeAmount > 0;
}

/**
 * Admission-lifecycle rank used to order the applications grid — how many of
 * the four formalities are done: photo captured, screening evaluated,
 * admission fee paid, admission number entered (manually).
 *   4 → Ready to Enroll (top row) · 2–3 → part-way · 1 → one step done ·
 *   0 → just submitted. Enrolled applications (shown only with "Show
 *   enrolled") sit below everything at -1.
 */
export function getLifecycleRank(rec: Record<string, unknown>): number {
  if (getApplicationStage(rec).key === "enrolled") return -1;
  const has = (k: string) => typeof rec[k] === "string" && (rec[k] as string).length > 0;
  return [has("photo"), has("screeningId"), isAdmissionFeePaid(rec), !!manualAdmissionNo(rec)].filter(Boolean).length;
}

function FeeChip({ rec }: { rec: Record<string, unknown> }) {
  const paid = isAdmissionFeePaid(rec);
  return (
    <span title={paid ? "Admission fee paid" : "Admission fee not yet paid — required before enrolment"}
      style={{ display: "inline-block", fontSize: 10.5, fontWeight: 700, padding: "3px 9px", borderRadius: 99, lineHeight: 1.3,
        color: paid ? "#15803d" : "#9a3412", background: paid ? "#dcfce7" : "#fff7ed", border: `1px solid ${paid ? "#bbf7d0" : "#fed7aa"}` }}>
      {paid ? `Fee Paid · ₹${Number(rec.admissionFeeAmount ?? 0).toLocaleString("en-IN")}` : "Admission Fee Pending"}
    </span>
  );
}

function StageBadge({ stage }: { stage: ApplicationStage }) {
  return (
    <span style={{ display: "inline-block", fontSize: 10.5, fontWeight: 800, color: stage.color, background: stage.bg, padding: "3px 9px", borderRadius: 99, lineHeight: 1.3 }}>
      {stage.label}
    </span>
  );
}

// ─── Screening section of the applicant detail panel (School of Music) ───────
// Loads the Fast Track screening linked to the application (`screeningId`),
// falling back to the latest one saved under the child's name for
// applications screened before that link was recorded.
const GRADE_COLORS: Record<string, { fg: string; bg: string }> = {
  High:   { fg: "#15803d", bg: "#dcfce7" },
  Medium: { fg: "#92400e", bg: "#fef3c7" },
  Low:    { fg: "#991b1b", bg: "#fee2e2" },
};

/** A screening counts only when it holds actual marks — a link alone isn't enough. */
export function hasScreeningData(sc: Record<string, unknown> | null | undefined): boolean {
  if (!sc) return false;
  const r = readScreeningMarks(sc);
  return r.total !== null || r.marks.some(m => m !== null);
}

type LoadedScreening = { sc: (Record<string, unknown> & { id: string }) | null; loading: boolean; missingLink: boolean };

/**
 * Loads the screening behind an application: the linked `screeningId`, else
 * (screened before that link existed) the latest one under the child's name.
 * `missingLink` — the application points at a screening that no longer exists.
 */
function useApplicantScreening(rec: Record<string, unknown> | null, wing: string, enabled: boolean): LoadedScreening {
  const [state, setState] = useState<LoadedScreening>({ sc: null, loading: false, missingLink: false });
  const recId       = rec && typeof rec.id === "string" ? rec.id : "";
  const screeningId = rec && typeof rec.screeningId === "string" ? rec.screeningId : "";
  const fullName    = rec && typeof rec.fullName === "string" ? rec.fullName : "";

  useEffect(() => {
    if (!enabled || !recId) { setState({ sc: null, loading: false, missingLink: false }); return; }
    let live = true;
    setState({ sc: null, loading: true, missingLink: false });
    (async () => {
      try {
        let data: (Record<string, unknown> & { id: string }) | null = null;
        let missingLink = false;
        if (screeningId) {
          const snap = await getDoc(doc(db, "screenings", screeningId));
          if (snap.exists()) data = { ...(snap.data() as Record<string, unknown>), id: snap.id };
          else missingLink = true;
        } else if (fullName) {
          const found = await findFastTrackScreeningByName(fullName, wing);
          data = found ? ({ ...(found as unknown as Record<string, unknown>), id: found.id }) : null;
        }
        if (live) setState({ sc: data, loading: false, missingLink });
      } catch (err) {
        console.error("[ApplicantScreening] load error:", err);
        if (live) setState({ sc: null, loading: false, missingLink: false });
      }
    })();
    return () => { live = false; };
  }, [enabled, recId, screeningId, fullName, wing]);

  return state;
}

function ApplicantScreening({ sc, loading, onOpen, showStart = true }: {
  sc: Record<string, unknown> | null;
  loading: boolean;
  /** Opens the screening in the wizard (summary + Edit Assessment, or a new one). */
  onOpen: () => void;
  /** Offer "Conduct Screening" here — off when the header already shows it. */
  showStart?: boolean;
}) {
  const box: React.CSSProperties = { marginTop: 20, paddingTop: 16, borderTop: "1px solid #f1f5f9" };
  const heading = (right?: React.ReactNode) => (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 10 }}>
      <span style={{ fontSize: 10.5, fontWeight: 700, color: "#9ca3af", textTransform: "uppercase" as const, letterSpacing: "0.08em" }}>Screening</span>
      {right}
    </div>
  );
  const linkBtn: React.CSSProperties = { border: "none", background: "transparent", color: "#4f46e5", fontSize: 12.5, fontWeight: 700, cursor: "pointer", padding: 0, fontFamily: "inherit" };

  if (loading) return <div style={box}>{heading()}<div style={{ fontSize: 13, color: "#9ca3af" }}>Loading…</div></div>;

  if (!sc || !hasScreeningData(sc)) {
    return (
      <div style={box}>
        {heading(showStart ? <button onClick={onOpen} style={linkBtn}>Conduct Screening</button> : undefined)}
        <div style={{ fontSize: 13, color: "#9ca3af" }}>Not screened</div>
      </div>
    );
  }

  // Five sections out of 3, or three out of 5 for an older screening.
  const r = readScreeningMarks(sc);
  const when  = typeof sc.screenedAt === "string" ? new Date(sc.screenedAt) : null;
  const track = (sc.config as { track?: string } | undefined)?.track;
  const tile: React.CSSProperties = { flex: "1 1 0", minWidth: 64, borderRadius: 10, padding: "8px 6px", textAlign: "center" };

  return (
    <div style={box}>
      {heading(<button onClick={onOpen} style={linkBtn}>Edit</button>)}
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" as const }}>
        {r.labels.map((lbl, i) => {
          const m = r.marks[i];
          const g = m !== null ? gradeForMarks(m, r.outOf) : null;
          const c = g ? GRADE_COLORS[g] : null;
          return (
            <div key={lbl} title={g ? `${lbl} · ${g}` : lbl} style={{ ...tile, background: c?.bg ?? "#f8fafc", border: "1px solid #eef2f7" }}>
              <div style={{ fontSize: 16, fontWeight: 800, color: c?.fg ?? "#9ca3af" }}>{m ?? "—"}<span style={{ fontSize: 11, fontWeight: 600 }}>/{r.outOf}</span></div>
              <div style={{ fontSize: 10, color: "#6b7280", fontWeight: 600, marginTop: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{lbl}</div>
            </div>
          );
        })}
        <div title="Total" style={{ ...tile, background: "#eef2ff", border: "1px solid #c7d2fe" }}>
          <div style={{ fontSize: 16, fontWeight: 900, color: "#1e1b4b" }}>{r.total ?? "—"}<span style={{ fontSize: 11, fontWeight: 600 }}>/{MAX_TOTAL_MARKS}</span></div>
          <div style={{ fontSize: 10, color: "#3730a3", fontWeight: 700, marginTop: 1 }}>Total</div>
        </div>
      </div>
      <div style={{ fontSize: 12, color: "#6b7280", marginTop: 8 }}>
        {[
          when && !isNaN(when.getTime()) ? when.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "",
          track ?? "",
          typeof sc.academicGoals === "string" && sc.academicGoals ? sc.academicGoals : "",
          r.legacy ? "older rubric" : "",
        ].filter(Boolean).join(" · ")}
      </div>
    </div>
  );
}

// ─── Close icon (lucide shape, inline SVG) ──
function IconX() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M18 6 6 18" /><path d="m6 6 12 12" />
    </svg>
  );
}

/** Uploaded photo on an applicant card. Renders nothing without one (or if it can't load) — no placeholder, so a missing photo is obvious. */
function CandidateThumb({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return null;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)}
    className="h-24 w-24 shrink-0 rounded-xl border border-slate-200 object-cover object-[center_25%]" />;
}

export function AdmissionsList({
  onStartScreening,
  onNewAdmission,
  onResume,
  month,
  stageView,
}: {
  /** Admissions page sub-page: open applications only, or enrolled only. Unset = old behaviour (Show enrolled toggle). */
  stageView?: "applications" | "enrolled";
  /** With stageView: only forms submitted / students enrolled in this month ("2026-11"), as counted by the funnel bar. */
  month?: string | null;
  onStartScreening?: (name: string) => void;
  /** When set, the "＋ New Admission" buttons call this instead of a link/modal. */
  onNewAdmission?: () => void;
  /** When set (School of Music, inside the Admissions page), each card gets a
   *  "Continue →" button that hands the application back to the wizard. */
  onResume?: (rec: Record<string, unknown>, intent?: "screen" | "enroll") => void;
} = {}) {
  const { user }       = useAuthContext();
  const { wing }       = useWing();
  const [admissions,   setAdmissions]   = useState<Record<string, unknown>[]>([]);
  const [loading,      setLoading]      = useState(true);
  const [selected,     setSelected]     = useState<Record<string, unknown> | null>(null);
  const [editing,      setEditing]      = useState<Record<string, unknown> | null>(null);
  const [deleteId,     setDeleteId]     = useState<string | null>(null);
  const [deleteSubmitting, setDeleteSubmitting] = useState(false);
  const [movingId,     setMovingId]     = useState<string | null>(null);
  // "Move to Enquiries" (wing leaders): the application being moved + the note.
  const [enquiryFor,   setEnquiryFor]   = useState<Record<string, unknown> | null>(null);
  const [enquiryNote,  setEnquiryNote]  = useState("");
  const [enquiryBusy,  setEnquiryBusy]  = useState(false);
  const [enquiryErr,   setEnquiryErr]   = useState("");
  const canMoveToEnquiry = canLeadWing(user, wing);
  // Detail-panel action icons stay hidden until the header is hovered/focused,
  // or pinned open with the ••• button (touch screens have no hover).
  const [actionsOpen,  setActionsOpen]  = useState(false);
  useEffect(() => { setActionsOpen(false); }, [selected]);
  // Detail panel: the screening record is the single source of truth for
  // "screened" — the stepper, stage button and Screening section all read it.
  const screening = useApplicantScreening(selected, wing, !!onResume);
  const selectedEff = useMemo(() => {
    if (!selected || !onResume || screening.loading) return selected;
    return screening.sc && hasScreeningData(screening.sc)
      ? { ...selected, screeningId: str(selected.screeningId) || screening.sc.id }
      : { ...selected, screeningId: "" };
  }, [selected, onResume, screening]);
  // Screened before the link existed → record the link so cards and ranks agree.
  // A link to a screening that no longer exists is cleared.
  useEffect(() => {
    if (!selected || !onResume || screening.loading) return;
    const id = str(selected.id);
    const linked = str(selected.screeningId);
    let patch: Record<string, unknown> | null = null;
    if (!linked && screening.sc && hasScreeningData(screening.sc)) {
      patch = { screeningId: screening.sc.id, screenedAt: str(screening.sc.screenedAt) };
    } else if (linked && screening.missingLink) {
      patch = { screeningId: "", screenedAt: "" };
    }
    if (!id || !patch) return;
    const p = patch;
    updateAdmission(id, p)
      .then(() => {
        setAdmissions(prev => prev.map(a => str(a.id) === id ? { ...a, ...p } : a));
        setSelected(prev => prev && str(prev.id) === id ? { ...prev, ...p } : prev);
      })
      .catch(err => console.error("[admissions] sync screening link:", err));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screening]);
  // Application whose candidate photo is being captured (QR submissions arrive without one).
  const [photoFor,     setPhotoFor]     = useState<Record<string, unknown> | null>(null);
  // School of Music: enrolled applications stay on record (status Enrolled)
  // but are hidden from the working list unless asked for.
  const [showEnrolled, setShowEnrolled] = useState(false);
  const detailRef = useRef<HTMLDivElement>(null);
  const selectedId = selected ? String(selected.id ?? "") : "";
  useEffect(() => { setActionsOpen(false); }, [selectedId]);

  const otherWing      = wing === WINGS.SCHOOL_OF_MUSIC ? WINGS.ROL_PLUS : WINGS.SCHOOL_OF_MUSIC;
  const otherWingLabel = WING_LABELS[otherWing] ?? otherWing;
  const [centresList,  setCentresList]  = useState<{ id: string; name: string }[]>([]);
  const [showForm,     setShowForm]     = useState(false);
  // "+ New Admission" first asks: fill here, or show the parent QR code?
  const [showChoice,   setShowChoice]   = useState(false);
  const [showQr,       setShowQr]       = useState(false);
  const [pdfLoading,   setPdfLoading]   = useState<string | null>(null);

  // Screening lookup map: keyed by studentId and by lowercased studentName
  const [screeningMap, setScreeningMap] = useState<Map<string, Record<string, unknown>>>(new Map());

  // Complete-admission modal state
  const [completing,       setCompleting]       = useState<{ admission: Record<string, unknown>; screening: Record<string, unknown> } | null>(null);
  const [completingAdmNo,  setCompletingAdmNo]  = useState("");
  const [completingSaving, setCompletingSaving] = useState("");
  const [completingPhase,  setCompletingPhase]  = useState<"number" | "success" | "enroll">("number");
  const [enrollCentre,     setEnrollCentre]     = useState("");
  const [enrolling,        setEnrolling]        = useState(false);
  const [enrollErr,        setEnrollErr]        = useState("");
  // Date of Admission printed on the card — editable so a delayed admission
  // still carries the right date. Saved on the application as `admissionDate`.
  const [completingDate,   setCompletingDate]   = useState("");
  const completingId = completing ? str(completing.admission.id) : "";
  useEffect(() => {
    if (completing) setCompletingDate(admissionDateYMD(completing.admission));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [completingId]);
  const [cardDateFor,      setCardDateFor]      = useState<Record<string, unknown> | null>(null);
  const [cardDate,         setCardDate]         = useState("");
  const [cardDateSaving,   setCardDateSaving]   = useState(false);
  const { toasts, toast, remove: removeToast } = useToast();

  // Click / tap outside the expanded applicant detail card — or Escape — closes
  // it. Never while another layer is open on top of it (edit form, delete
  // confirm, photo capture, completion flow, new-admission pop-ups):
  // those own the click / Escape, and dismissing them must not also drop the
  // applicant underneath. Clicks on the applicant cards are left to their own
  // onClick (select / toggle), and clicks inside any dialog are ignored.
  const overlayOpen = !!(editing || deleteId || photoFor || completing || showForm || showChoice || showQr || enquiryFor || cardDateFor);
  useEffect(() => {
    if (!selectedId || overlayOpen) return;
    function onPointer(e: MouseEvent | TouchEvent) {
      const target = e.target as Element | null;
      if (!target || !target.isConnected) return;
      if (target === document.documentElement) return;                 // scrollbar drag
      if (detailRef.current?.contains(target)) return;
      if (target.closest("[data-applicant-card], [role='dialog'], [data-keep-detail-open]")) return;
      setSelected(null);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setSelected(null);
    }
    document.addEventListener("mousedown", onPointer);
    document.addEventListener("touchstart", onPointer, { passive: true });
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointer);
      document.removeEventListener("touchstart", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [selectedId, overlayOpen]);

  function closeCompleting() {
    setCompleting(null); setCompletingAdmNo(""); setCompletingPhase("number"); setEnrollCentre("");
  }

  function str(v: unknown): string   { return typeof v === "string" ? v : ""; }
  /** Parent (QR) submission still waiting for staff to take the candidate photo. */
  /** Runs the School of Music stage action for an application. */
  const [feeFor, setFeeFor] = useState<Record<string, unknown> | null>(null);

  function runStageAction(rec: Record<string, unknown>, action: StageAction) {
    if (action === "photo") setPhotoFor(rec);
    else if (action === "fee") setFeeFor(rec);
    else if (action === "screen" || action === "enroll") { if (action === "screen") setSelected(null); onResume?.(rec, action); }
  }

  const enrolledCount = onResume ? admissions.filter(a => getApplicationStage(a).key === "enrolled").length : 0;
  // Closest-to-enrolment first: lifecycle rank (see getLifecycleRank), then newest application.
  const visibleAdmissions = useMemo(() => {
    // A month shows exactly that month's records — for forms filled, enrolled ones included.
    const list = month
      ? admissions.filter(a => monthOf(stageView === "enrolled" ? a.enrolledAt : a.submittedAt) === month)
      : stageView === "enrolled"
      ? admissions.filter(a => getApplicationStage(a).key === "enrolled")
      : stageView === "applications"
      ? admissions.filter(a => getApplicationStage(a).key !== "enrolled")
      : onResume && !showEnrolled
      ? admissions.filter(a => getApplicationStage(a).key !== "enrolled")
      : admissions;
    return list
      .map(rec => ({ rec, rank: getLifecycleRank(rec) }))
      .sort((a, b) => b.rank - a.rank || str(b.rec.submittedAt).localeCompare(str(a.rec.submittedAt)))
      .map(x => x.rec);
  }, [admissions, onResume, showEnrolled, month, stageView]);
  // Month the card is filed under: enrolment date on Enrolled, else the application date.
  const monthGroups = useMemo(() => {
    const groups = new Map<string, Record<string, unknown>[]>();
    for (const rec of visibleAdmissions) {
      const key = stageView === "enrolled" ? (monthOf(rec.enrolledAt) || monthOf(rec.submittedAt)) : monthOf(rec.submittedAt);
      const g = groups.get(key); if (g) g.push(rec); else groups.set(key, [rec]);
    }
    // Newest month first; undated records last. Within a month the lifecycle order is kept.
    return [...groups.entries()].sort(([a], [b]) => (!a ? 1 : !b ? -1 : b.localeCompare(a))).map(([key, list]) => ({ key, list }));
  }, [visibleAdmissions, stageView]);

  // Cards glide to their new place when the order changes (FLIP), and a card
  // that just moved up a tier flashes green. Skipped for reduced-motion users.
  const cardEls   = useRef(new Map<string, HTMLDivElement>());
  const lastRects = useRef(new Map<string, DOMRect>());
  const lastRanks = useRef(new Map<string, number>());
  const orderKey  = visibleAdmissions.map(r => `${str(r.id)}:${getLifecycleRank(r)}`).join("|");
  useLayoutEffect(() => {
    const reduce = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const rects = new Map<string, DOMRect>();
    cardEls.current.forEach((el, id) => {
      const now = el.getBoundingClientRect();
      rects.set(id, now);
      const before = lastRects.current.get(id);
      const rank = getLifecycleRank(visibleAdmissions.find(r => str(r.id) === id) ?? {});
      const prevRank = lastRanks.current.get(id);
      if (!reduce && before && typeof el.animate === "function") {
        const dx = before.left - now.left, dy = before.top - now.top;
        if (dx || dy) el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 420, easing: "cubic-bezier(.2,.7,.2,1)" });
        if (prevRank !== undefined && rank > prevRank) {
          el.animate([{ boxShadow: "0 0 0 3px rgba(22,163,74,0.55)" }, { boxShadow: "0 0 0 0 rgba(22,163,74,0)" }], { duration: 1400, easing: "ease-out" });
        }
      }
      lastRanks.current.set(id, rank);
    });
    lastRects.current = rects;
  }, [orderKey]); // eslint-disable-line react-hooks/exhaustive-deps

  function photoPending(rec: Record<string, unknown>): boolean {
    return str(rec.photoStatus) === "pending" && !str(rec.photo);
  }
  /**
   * Where an application stands: how full and what colour the card's progress
   * bar is, plus the status and latest development shown on hover.
   */
  function cardProgress(rec: Record<string, unknown>): { pct: number; fill: string; label: string; detail: string } {
    const day = (v: unknown) => {
      const ymd = str(v).slice(0, 10);
      const d = /^\d{4}-\d{2}-\d{2}$/.test(ymd) ? new Date(`${ymd}T00:00:00`) : null;
      return d && !isNaN(d.getTime()) ? ` on ${d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" })}` : "";
    };
    const enrolled = { pct: 100, fill: "#6b7280", label: "Enrolled", detail: `Enrolled as a student${day(rec.enrolledAt)}` };
    if (onResume) {
      const { key, label } = getApplicationStage(rec);
      switch (key) {
        case "enrolled": return enrolled;
        case "ready": return { pct: 100, fill: "#16a34a", label,
          detail: `Admission fee paid (₹${(rec.admissionFeeAmount as number).toLocaleString("en-IN")})${day(rec.admissionFeeDate)}, awaiting ${manualAdmissionNo(rec) ? "enrollment" : "admission number"}` };
        case "fee":      return { pct: 75, fill: "#ea580c", label, detail: "Photo and screening done, awaiting admission fee" };
        case "screened": return { pct: 50, fill: "#9333ea", label, detail: "Screening done, awaiting photo" };
        case "photo":    return { pct: 50, fill: "#2563eb", label, detail: "Photo added, awaiting screening" };
        default:         return { pct: 25, fill: "#d97706", label: "Application Submitted", detail: `Form received${day(rec.submittedAt)}, awaiting photo` };
      }
    }
    if (str(rec.enrolledStudentId)) return enrolled;
    if (photoPending(rec))          return { pct: 25,  fill: "#dc2626", label: "Photo Pending",      detail: `Form received${day(rec.submittedAt)}, awaiting photo` };
    if (str(rec.admissionNumber))   return { pct: 100, fill: "#16a34a", label: "Ready to Enroll",    detail: "Admission number assigned, awaiting enrollment" };
    if (getScreening(rec))          return { pct: 75,  fill: "#9333ea", label: "Screening Complete", detail: "Screening done, awaiting admission number" };
    return { pct: 50, fill: "#d97706", label: "Awaiting Screening", detail: "Form received, awaiting screening" };
  }
  function arr(v: unknown): string[] { return Array.isArray(v) ? v.map(String) : []; }
  function num(v: unknown): number | null { return typeof v === "number" ? v : null; }

  function reload() {
    setLoading(true);
    (user?.role === ROLES.TEACHER && user.uid
      ? getAdmissionsByTeacher(user.uid)
      : getAllAdmissions()
    )
      .then(list => setAdmissions(list.filter(a => (typeof a.wing === "string" ? a.wing : "rol_plus") === wing && !isMovedToEnquiry(a))))
      .catch(() => {})
      .finally(() => setLoading(false));
  }

  // Re-fetch whenever the active wing changes — the founder's wing switcher
  // does not remount this component, so without this the list would keep
  // showing the wing that was active when it first mounted (and applications
  // just moved to the other wing would never appear).
  useEffect(() => {
    // Teachers only see their own applications — a one-off fetch is enough.
    if (user?.role === ROLES.TEACHER) {
      reload();
      return;
    }
    // Everyone else watches the collection live, so forms parents submit from
    // the QR code (/apply) pop into the list without a manual refresh.
    setLoading(true);
    return onSnapshot(
      collection(db, "admissions"),
      snap => {
        setAdmissions(snap.docs
          .map(d => d.data() as Record<string, unknown>)
          // Applications moved to Enquiries stay on file but leave the pipeline.
          .filter(a => (typeof a.wing === "string" ? a.wing : "rol_plus") === wing && !isMovedToEnquiry(a))
          .sort((a, b) => String(b.submittedAt ?? "").localeCompare(String(a.submittedAt ?? ""))));
        setLoading(false);
      },
      err => { console.error("[AdmissionsList] live admissions error:", err); reload(); },
    );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wing, user?.role]);

  useEffect(() => {
    getDocs(collection(db, "centers"))
      .then(snap => setCentresList(snap.docs.map(d => ({ id: d.id, name: (d.data().name as string) ?? d.id }))))
      .catch(() => {});
    // Build screening lookup map from all 3 instrument collections
    Promise.all(
      ["guitar-screenings", "keyboard-screenings", "drum-screenings"].map(col => getDocs(collection(db, col)))
    ).then(snaps => {
      const map = new Map<string, Record<string, unknown>>();
      for (const snap of snaps) {
        for (const d of snap.docs) {
          const data = d.data() as Record<string, unknown>;
          const sid  = typeof data.studentId   === "string" ? data.studentId   : "";
          const snam = typeof data.studentName === "string" ? data.studentName.toLowerCase() : "";
          if (sid)  map.set(sid,  data);
          if (snam) map.set(snam, data);
        }
      }
      setScreeningMap(map);
    }).catch(() => {});
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleSaveEdit(id: string, updated: Record<string, unknown>, mergeInto?: string) {
    await updateAdmission(id, updated);
    if (mergeInto) {
      // Confirmed "Matching Student Found" → fold this application into them.
      const rec = admissions.find(a => str(a.id) === id) ?? {};
      const centreName = str(updated.centre);
      const centreId = centresList.find(c => c.id === centreName || c.name === centreName)?.id ?? null;
      await mergeApplicationIntoStudent({
        application: { ...rec, ...updated }, admissionId: id, studentUid: mergeInto, centreId, by: user?.uid ?? "",
      });
      invalidateCache(`registry:${wing}:entries`);
      invalidateCache(`students:${wing}:students`);
      const linked = { ...updated, enrolledStudentId: mergeInto, mergedIntoExisting: true, status: "enrolled" };
      setAdmissions(prev => prev.map(a => str(a.id) === id ? { ...a, ...linked } : a));
      setSelected(prev => prev && str(prev.id) === id ? { ...prev, ...linked } : prev);
      setEditing(null);
      toast("Record successfully updated and merged into Registry.", "success");
      return;
    }
    // Already enrolled → push a (re)entered admission number onto the student
    // record too, so the centre roster / Registry pick it up and the student
    // is no longer flagged "Missing admission number".
    const rec = admissions.find(a => str(a.id) === id);
    const studentUid = rec ? str(rec.enrolledStudentId) : "";
    const admNo = typeof updated.admissionNumber === "string" ? updated.admissionNumber.trim() : "";
    if (studentUid && admNo && admNo !== str(rec?.admissionNumber).trim()) {
      await claimAdmissionNo(wing, admNo, studentUid);   // one student per number in the wing
      if (str(rec?.admissionNumber).trim()) void releaseAdmissionNo(wing, str(rec?.admissionNumber), studentUid);
      await updateDoc(doc(db, "users", studentUid), {
        admissionNumber: admNo, admissionNo: admNo, studentID: admNo,
        admissionNoAutoGenerated: false, updatedAt: serverTimestamp(),
      });
      invalidateCache(`registry:${wing}:entries`);
      invalidateCache(`students:${wing}:students`);
    }
    // …and the course, so Registry / centre rosters / My Classes show the new title.
    const course = str(updated.course);
    if (studentUid && course && (course !== str(rec?.course) || str(updated.courseLevel) !== str(rec?.courseLevel))) {
      await updateDoc(doc(db, "users", studentUid), {
        course, courseLevel: str(updated.courseLevel), instruments: arr(updated.instrumentsToLearn), updatedAt: serverTimestamp(),
      });
      invalidateCache(`registry:${wing}:entries`);
      invalidateCache(`students:${wing}:students`);
    }
    setAdmissions(prev => prev.map(a => str(a.id) === id ? { ...a, ...updated } : a));
    setSelected(prev => prev && str(prev.id) === id ? { ...prev, ...updated } : prev);
    setEditing(null);
  }

  async function handleDelete(id: string) {
    setDeleteSubmitting(true);
    try {
      await deleteAdmission(id);
      setAdmissions(prev => prev.filter(a => str(a.id) !== id));
      if (selected && str(selected.id) === id) setSelected(null);
      setDeleteId(null);
    } catch (err) {
      console.error("Delete failed:", err);
    } finally {
      setDeleteSubmitting(false);
    }
  }

  async function handleMove(id: string) {
    setMovingId(id);
    try {
      await moveAdmissionToWing(id, otherWing);
      // It now belongs to the other wing — drop it from this list.
      setAdmissions(prev => prev.filter(a => str(a.id) !== id));
      if (selected && str(selected.id) === id) setSelected(null);
    } catch (err) {
      console.error("Move failed:", err);
    } finally {
      setMovingId(null);
    }
  }

  /** Not enrolled yet → may be parked in Enquiries for follow-up. */
  function canMoveRec(rec: Record<string, unknown>): boolean {
    return canMoveToEnquiry && getApplicationStage(rec).key !== "enrolled" && !str(rec.enrolledStudentId);
  }
  function openMoveToEnquiry(rec: Record<string, unknown>) {
    setEnquiryFor(rec); setEnquiryNote(""); setEnquiryErr("");
  }
  async function handleMoveToEnquiry() {
    if (!enquiryFor) return;
    const id = str(enquiryFor.id);
    setEnquiryBusy(true); setEnquiryErr("");
    try {
      await moveAdmissionToEnquiry(id, enquiryNote.trim());
      // The live list drops it too; remove now so the card goes at once.
      setAdmissions(prev => prev.filter(a => str(a.id) !== id));
      if (selected && str(selected.id) === id) setSelected(null);
      toast((str(enquiryFor.fullName) || "Application") + " moved to Enquiries — Pending Follow-up.", "success");
      setEnquiryFor(null);
    } catch (err) {
      setEnquiryErr(err instanceof Error ? err.message : "Could not move the application.");
    } finally {
      setEnquiryBusy(false);
    }
  }

  function getScreening(rec: Record<string, unknown>): Record<string, unknown> | null {
    return screeningMap.get(str(rec.id))
        || screeningMap.get(str(rec.fullName).toLowerCase())
        || null;
  }

  /**
   * Screening for the admission card: the ROL+ instrument screening if there is
   * one, else the School of Music Fast Track screening — linked by
   * `screeningId`, or (screened before that link existed) the latest one
   * saved under the child's name.
   */
  async function cardScreening(admission: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const rolPlus = getScreening(admission);
    if (rolPlus) return rolPlus;
    let ft: Record<string, unknown> | null = null;
    const sid = str(admission.screeningId);
    if (sid) {
      const snap = await getDoc(doc(db, "screenings", sid));
      if (snap.exists()) ft = { ...(snap.data() as Record<string, unknown>), id: snap.id };
    } else if (str(admission.fullName)) {
      ft = (await findFastTrackScreeningByName(str(admission.fullName), wing)) as unknown as Record<string, unknown> | null;
    }
    return ft ? fastTrackCardScreening(ft, cardInstrument(admission.instrumentsToLearn)) : null;
  }

  /** Download card / form → first confirm (or edit) the Date of Admission. */
  function handleRedownload(admission: Record<string, unknown>) {
    setCardDate(admissionDateYMD(admission));
    setCardDateFor(admission);
  }

  async function downloadCardWithDate() {
    if (!cardDateFor || !cardDate || cardDateSaving) return;
    const id = str(cardDateFor.id);
    const updated = { ...cardDateFor, admissionDate: cardDate };
    setCardDateSaving(true);
    setPdfLoading(id);
    try {
      if (str(cardDateFor.admissionDate) !== cardDate) {
        await updateAdmission(id, { admissionDate: cardDate });
        setAdmissions(prev => prev.map(a => str(a.id) === id ? { ...a, admissionDate: cardDate } : a));
        setSelected(sel => sel && str(sel.id) === id ? { ...sel, admissionDate: cardDate } : sel);
      }
      await generateAdmissionCardPDF(updated, await cardScreening(updated));
      setCardDateFor(null);
    } catch (err) {
      console.error("PDF generation failed:", err);
    } finally {
      setCardDateSaving(false);
      setPdfLoading(null);
    }
  }

  async function handleCompleteAdmission() {
    if (!completing || completingAdmNo.length !== 11 || completingSaving) return;
    setCompletingSaving("saving");
    try {
      const id      = str(completing.admission.id);
      const date    = completingDate || admissionDateYMD(completing.admission);
      const updated = { ...completing.admission, admissionNumber: completingAdmNo, admissionNoManual: true, admissionDate: date };
      await updateAdmission(id, { admissionNumber: completingAdmNo, admissionNoManual: true, admissionDate: date });
      setAdmissions(prev => prev.map(a => str(a.id) === id ? updated : a));
      setCompletingSaving("downloading");
      await generateAdmissionCardPDF(updated, completing.screening);
      // Advance to success phase — keep modal open for enroll option
      setCompleting({ ...completing, admission: updated });
      setCompletingPhase("success");
    } catch (err) {
      console.error("Complete admission failed:", err);
    } finally {
      setCompletingSaving("");
    }
  }

  async function handleEnrollStudent() {
    if (!completing || !enrollCentre || enrolling) return;
    // Admission numbers are manual-only — never create a student without one.
    if (!str(completing.admission.admissionNumber).trim()) return;
    setEnrolling(true);
    setEnrollErr("");
    try {
      const adm = completing.admission;
      // Already in the Registry (this wing)? Merge into that student instead of
      // creating a duplicate — they keep their original admission number.
      const match = await findEnrolmentMatch(
        { name: str(adm.fullName), phone: str(adm.phone), dob: str(adm.dob), admissionNo: str(adm.admissionNumber) }, wing,
      );
      const studentDoc: Record<string, unknown> = {
        name:            str(adm.fullName),
        role:            "student",
        phone:           str(adm.phone),
        email:           str(adm.email),
        age:             str(adm.age),
        dob:             str(adm.dob),
        parentName:      str(adm.parentName),
        workingStatus:   str(adm.workingStatus),
        schoolCompany:   str(adm.schoolCompany),
        address1:        str(adm.address1),
        address2:        str(adm.address2),
        centre:          enrollCentre,
        admissionNumber: str(adm.admissionNumber),
        studentID:       str(adm.admissionNumber),
        instruments:     arr(adm.instrumentsToLearn),
        ...(str(adm.course) ? { course: str(adm.course), courseLevel: str(adm.courseLevel) } : {}),
        musicalSkill:    str(adm.musicalSkill),
        photo:           str(adm.photo) || null,
        wing,
        createdVia:      "import",
        createdAt:       serverTimestamp(),
      };
      if (match) {
        await mergeIntoStudent(match, studentDoc, { admissionId: str(adm.id), enrolledBy: user?.uid ?? "" });
      } else {
        // New student: reserve the admission number in this wing first (one student per number).
        const ref = doc(collection(db, "users"));
        await claimAdmissionNo(wing, str(adm.admissionNumber), ref.id);
        await setDoc(ref, { ...studentDoc, uid: ref.id });
      }
      await deleteAdmission(str(adm.id));
      setAdmissions(prev => prev.filter(a => str(a.id) !== str(adm.id)));
      // Enrolment done → the admission card downloads to this device. Never fail the enrolment over it.
      await generateAdmissionCardPDF(adm, completing.screening)
        .catch(e => console.error("Admission card PDF after enrolment:", e));
      closeCompleting();
      toast(match
        ? "Existing profile detected — enrollment completed & updated information merged into Registry."
        : `Student ${str(adm.fullName)} successfully enrolled!`, "success");
    } catch (err) {
      console.error("Enrollment failed:", err);
      setEnrollErr(err instanceof Error ? err.message : "Enrollment failed.");
    } finally {
      setEnrolling(false);
    }
  }

  if (loading) {
    return <div style={{ textAlign: "center", padding: "40px 0", color: "#9ca3af", fontSize: 13 }}>Loading…</div>;
  }

  const formModal = showForm ? (
    <div style={{ position: "fixed", inset: 0, zIndex: 500, background: "rgba(0,0,0,0.55)", overflowY: "auto", display: "flex", alignItems: "flex-start", justifyContent: "center", padding: "16px" }}>
      <div style={{ width: "100%", maxWidth: 640, borderRadius: 16, overflow: "hidden", boxShadow: "0 24px 64px rgba(0,0,0,0.25)", background: "#fff", margin: "20px 0" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "16px 20px", borderBottom: "1px solid #e5e7eb", background: "#f9fafb" }}>
          <div style={{ fontSize: 15, fontWeight: 800, color: "#111" }}>📋 New Admission Application</div>
          <button onClick={() => setShowForm(false)} style={{ background: "none", border: "none", fontSize: 20, cursor: "pointer", color: "#6b7280", lineHeight: 1, padding: 4 }}>✕</button>
        </div>
        <AdmissionFormContent onDone={() => { setShowForm(false); reload(); }} />
      </div>
    </div>
  ) : null;

  const newAdmissionModals = (
    <>
      {showChoice && (
        <NewAdmissionChoiceModal
          onClose={() => setShowChoice(false)}
          onDevice={() => { setShowChoice(false); setShowForm(true); }}
          onParentQr={() => { setShowChoice(false); setShowQr(true); }}
        />
      )}
      {showQr && <ParentQrModal wing={wing} allowEnquiry={false} onClose={() => setShowQr(false)} />}
    </>
  );

  if (admissions.length === 0 && !month) {
    return (
      <>
        {formModal}
        {newAdmissionModals}
        <div style={{ textAlign: "center", padding: "60px 24px", color: "#9ca3af" }}>
          <div style={{ fontSize: 40, marginBottom: 12 }}>📋</div>
          <div style={{ fontSize: 15, fontWeight: 700, color: "#374151", marginBottom: 6 }}>No applications yet</div>
          <div style={{ fontSize: 13, marginBottom: 24 }}>Submitted forms will appear here.</div>
          {onNewAdmission ? (
            <button onClick={onNewAdmission} style={s.primaryBtn}>
              + New Admission
            </button>
          ) : wing === WINGS.SCHOOL_OF_MUSIC ? (
            <Link href="/dashboard/admissions" style={{ ...s.primaryBtn, textDecoration: "none" }}>
              + New Admission
            </Link>
          ) : (
            <button onClick={() => setShowChoice(true)} style={s.primaryBtn}>
              + New Admission
            </button>
          )}
        </div>
      </>
    );
  }

  return (
    <div>
      <ToastContainer toasts={toasts} onRemove={removeToast} />
      {formModal}
      {newAdmissionModals}
      {/* Edit overlay */}
      {editing && (
        <EditAdmissionOverlay
          record={editing}
          centresList={centresList}
          onSave={async (updated, mergeInto) => { await handleSaveEdit(str(editing.id), updated, mergeInto); }}
          onCancel={() => setEditing(null)}
        />
      )}

      {/* Move to Enquiries confirmation */}
      {enquiryFor && (
        <div onClick={() => !enquiryBusy && setEnquiryFor(null)}
          style={{ position: "fixed", inset: 0, zIndex: 300, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div role="dialog" aria-modal="true" aria-labelledby="move-enq-title" onClick={e => e.stopPropagation()}
            style={{ background: "#fff", borderRadius: 14, padding: "24px 24px 20px", maxWidth: 440, width: "100%", boxShadow: "0 24px 64px rgba(0,0,0,0.2)", boxSizing: "border-box" }}>
            <div id="move-enq-title" style={{ fontSize: 16, fontWeight: 800, color: "#111", marginBottom: 4 }}>
              📇 Move {str(enquiryFor.fullName) || "this application"} to Enquiries?
            </div>
            <div style={{ fontSize: 13, color: "#6b7280", marginBottom: 14, lineHeight: 1.5 }}>
              It leaves the Admissions list and becomes a <strong>Pending Follow-up</strong> enquiry. The form, photo and screening stay on file, and you can restore the application from Enquiries at any time.
            </div>
            <label htmlFor="move-enq-note" style={{ ...s.label, marginBottom: 6 }}>Reason / follow-up note <span style={{ fontWeight: 400, color: "#9ca3af" }}>(optional)</span></label>
            <textarea id="move-enq-note" value={enquiryNote} maxLength={TRANSFER_NOTE_MAX} rows={3} autoFocus
              onChange={e => setEnquiryNote(e.target.value)}
              placeholder="e.g. No response since screening — call parent next week"
              style={{ ...s.input, resize: "vertical" as const, minHeight: 72 }} />
            {enquiryErr && (
              <div role="alert" style={{ marginTop: 10, background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 8, padding: "8px 12px", fontSize: 12.5, color: "#991b1b" }}>{enquiryErr}</div>
            )}
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 16, flexWrap: "wrap" as const }}>
              <button onClick={() => setEnquiryFor(null)} disabled={enquiryBusy} style={{ ...s.secondaryBtn, minWidth: 90 }}>Cancel</button>
              <button onClick={handleMoveToEnquiry} disabled={enquiryBusy}
                style={{ ...s.primaryBtn, background: "#d97706", minWidth: 150, opacity: enquiryBusy ? 0.6 : 1, cursor: enquiryBusy ? "not-allowed" : "pointer" }}>
                {enquiryBusy ? "Moving…" : "Move to Enquiries"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete confirmation overlay */}
      {deleteId && (
        <div style={{ position: "fixed", inset: 0, zIndex: 300, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
          <div style={{ background: "#fff", borderRadius: 14, padding: "28px 28px", maxWidth: 380, width: "100%", boxShadow: "0 24px 64px rgba(0,0,0,0.2)", textAlign: "center" as const }}>
            <div style={{ fontSize: 36, marginBottom: 10 }}>🗑️</div>
            <div style={{ fontSize: 16, fontWeight: 800, color: "#111", marginBottom: 6 }}>Delete Application?</div>
            <div style={{ fontSize: 13, color: "#6b7280", marginBottom: 22 }}>
              This will permanently remove the application. This action cannot be undone.
            </div>
            <div style={{ display: "flex", gap: 10, justifyContent: "center" }}>
              <button
                onClick={() => setDeleteId(null)}
                disabled={deleteSubmitting}
                style={{ ...s.secondaryBtn, minWidth: 90 }}
              >
                Cancel
              </button>
              <button
                onClick={() => handleDelete(deleteId)}
                disabled={deleteSubmitting}
                style={{ ...s.primaryBtn, background: "#dc2626", minWidth: 90, opacity: deleteSubmitting ? 0.6 : 1, cursor: deleteSubmitting ? "not-allowed" : "pointer" }}
              >
                {deleteSubmitting ? "Deleting…" : "Delete"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Date of Admission check before a card / form download ── */}
      {cardDateFor && (
        <div onClick={cardDateSaving ? undefined : () => setCardDateFor(null)}
          style={{ position: "fixed", inset: 0, zIndex: 1200, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
          <div role="dialog" aria-modal="true" aria-label="Date of admission" onClick={e => e.stopPropagation()}
            style={{ background: "#fff", borderRadius: 16, width: "100%", maxWidth: 380, padding: 22, boxShadow: "0 24px 64px rgba(0,0,0,0.25)", boxSizing: "border-box" as const }}>
            <div style={{ fontSize: 16, fontWeight: 800, color: "#111" }}>📄 {str(cardDateFor.admissionNumber) ? "Admission Card" : "Admission Form"}</div>
            <div style={{ fontSize: 12.5, color: "#6b7280", marginTop: 3 }}>{str(cardDateFor.fullName)}</div>
            <label style={{ fontSize: 13, fontWeight: 700, color: "#374151", display: "block", margin: "16px 0 8px" }}>Date of Admission</label>
            <input type="date" value={cardDate} max={admissionDateYMD({})} autoFocus
              onChange={e => setCardDate(e.target.value)}
              style={{ width: "100%", boxSizing: "border-box" as const, padding: "10px 14px", borderRadius: 10, border: "1px solid #d1d5db", fontSize: 14, color: "#111", fontFamily: "inherit" }} />
            <div style={{ fontSize: 11, color: "#9ca3af", marginTop: 6 }}>Change it if the admission was delayed · saved for next time</div>
            <div style={{ display: "flex", gap: 10, marginTop: 18 }}>
              <button onClick={() => setCardDateFor(null)} disabled={cardDateSaving} style={{ ...s.secondaryBtn, flex: 1 }}>Cancel</button>
              <button onClick={downloadCardWithDate} disabled={!cardDate || cardDateSaving}
                style={{ ...s.primaryBtn, flex: 2, opacity: cardDate && !cardDateSaving ? 1 : 0.5, cursor: cardDate && !cardDateSaving ? "pointer" : "not-allowed" }}>
                {cardDateSaving ? "Preparing PDF…" : "Download PDF"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Complete Admission modal (3 phases) ── */}
      {completing && (
        <div style={{ position: "fixed", inset: 0, zIndex: 400, background: "rgba(0,0,0,0.5)", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
          <div style={{ background: "#fff", borderRadius: 16, width: "100%", maxWidth: 460, boxShadow: "0 24px 64px rgba(0,0,0,0.25)" }}>

            {/* ─ PHASE 1: Enter admission number ─ */}
            {completingPhase === "number" && (<>
              <div style={{ background: "#16a34a", borderRadius: "16px 16px 0 0", padding: "18px 24px" }}>
                <div style={{ fontSize: 15, fontWeight: 800, color: "#fff" }}>✅ Complete Admission</div>
                <div style={{ fontSize: 12, color: "#bbf7d0", marginTop: 3 }}>{str(completing.admission.fullName)}</div>
              </div>
              <div style={{ padding: "14px 24px", background: "#f0fdf4", borderBottom: "1px solid #d1fae5" }}>
                {(() => {
                  const sc = completing.screening;
                  const cfg = sc.config as Record<string, unknown> | undefined;
                  return (
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" as const }}>
                      <span style={{ background: "#dcfce7", color: "#15803d", fontSize: 11, fontWeight: 700, padding: "3px 10px", borderRadius: 99 }}>
                        {str(sc.instrument).charAt(0).toUpperCase() + str(sc.instrument).slice(1)}
                      </span>
                      <span style={{ background: "#f3f4f6", color: "#374151", fontSize: 11, fontWeight: 600, padding: "3px 10px", borderRadius: 99 }}>
                        {str(sc.stream).replace(/-/g, " ").replace(/\b\w/g, c => c.toUpperCase())}
                      </span>
                      {cfg && str(cfg.track) && (
                        <span style={{ background: "#ede9fe", color: "#4f46e5", fontSize: 11, fontWeight: 700, padding: "3px 10px", borderRadius: 99 }}>
                          {str(cfg.track)}
                        </span>
                      )}
                    </div>
                  );
                })()}
              </div>
              <div style={{ padding: "24px 24px 20px" }}>
                <label style={{ fontSize: 13, fontWeight: 700, color: "#374151", display: "block", marginBottom: 8 }}>
                  Admission Number <span style={{ fontWeight: 400, color: "#9ca3af" }}>(11 digits)</span>
                </label>
                <input
                  value={completingAdmNo}
                  onChange={e => setCompletingAdmNo(e.target.value.replace(/\D/g, "").slice(0, 11))}
                  placeholder="00000000000"
                  maxLength={11}
                  autoFocus
                  style={{
                    width: "100%", boxSizing: "border-box" as const,
                    padding: "12px 16px", borderRadius: 10,
                    border: completingAdmNo.length === 11 ? "2px solid #16a34a" : completingAdmNo.length > 0 ? "2px solid #d97706" : "1px solid #d1d5db",
                    fontSize: 22, fontFamily: "monospace", fontWeight: 800,
                    letterSpacing: "0.18em", color: "#111", outline: "none",
                    background: completingAdmNo.length === 11 ? "#f0fdf4" : "#fff",
                  }}
                />
                <div style={{ display: "flex", justifyContent: "space-between", marginTop: 6 }}>
                  <span style={{ fontSize: 11, color: completingAdmNo.length === 11 ? "#16a34a" : "#9ca3af" }}>
                    {completingAdmNo.length}/11 digits{completingAdmNo.length === 11 ? " ✓" : ""}
                  </span>
                  {completingAdmNo.length > 0 && completingAdmNo.length < 11 && (
                    <span style={{ fontSize: 11, color: "#d97706" }}>{11 - completingAdmNo.length} more needed</span>
                  )}
                </div>
                <label style={{ fontSize: 13, fontWeight: 700, color: "#374151", display: "block", margin: "16px 0 8px" }}>
                  Date of Admission
                </label>
                <input type="date" value={completingDate} max={admissionDateYMD({})}
                  onChange={e => setCompletingDate(e.target.value)}
                  style={{ width: "100%", boxSizing: "border-box" as const, padding: "10px 14px", borderRadius: 10, border: "1px solid #d1d5db", fontSize: 14, color: "#111", fontFamily: "inherit" }} />
                <div style={{ fontSize: 11, color: "#9ca3af", marginTop: 6 }}>Printed on the admission card · change it if the admission was delayed</div>
              </div>
              <div style={{ padding: "0 24px 20px", display: "flex", gap: 10 }}>
                <button onClick={closeCompleting} disabled={!!completingSaving} style={{ ...s.secondaryBtn, flex: 1 }}>Cancel</button>
                <button
                  onClick={handleCompleteAdmission}
                  disabled={completingAdmNo.length !== 11 || !!completingSaving}
                  style={{ ...s.primaryBtn, flex: 2, background: "#16a34a", opacity: completingAdmNo.length === 11 && !completingSaving ? 1 : 0.45, cursor: completingAdmNo.length === 11 && !completingSaving ? "pointer" : "not-allowed" }}
                >
                  {completingSaving === "saving" ? "Saving…" : completingSaving === "downloading" ? "Generating PDF…" : "Save & Download PDF"}
                </button>
              </div>
            </>)}

            {/* ─ PHASE 2: Success — offer enroll ─ */}
            {completingPhase === "success" && (<>
              <div style={{ background: "#16a34a", borderRadius: "16px 16px 0 0", padding: "18px 24px" }}>
                <div style={{ fontSize: 15, fontWeight: 800, color: "#fff" }}>🎉 Admission Complete</div>
                <div style={{ fontSize: 12, color: "#bbf7d0", marginTop: 3 }}>{str(completing.admission.fullName)}</div>
              </div>
              <div style={{ padding: "28px 24px" }}>
                <div style={{ background: "#f0fdf4", border: "1px solid #d1fae5", borderRadius: 12, padding: "16px 20px", marginBottom: 20, textAlign: "center" as const }}>
                  <div style={{ fontSize: 12, color: "#6b7280", marginBottom: 4 }}>Admission Number</div>
                  <div style={{ fontSize: 22, fontFamily: "monospace", fontWeight: 800, color: "#15803d", letterSpacing: "0.14em" }}>
                    {str(completing.admission.admissionNumber)}
                  </div>
                </div>
                <div style={{ fontSize: 13, color: "#374151", marginBottom: 6 }}>
                  The Admission Card PDF has been downloaded. Would you like to enroll this student now?
                </div>
                <div style={{ fontSize: 12, color: "#9ca3af" }}>
                  Enrolling will add the student to the Students list and remove them from Applications.
                </div>
              </div>
              <div style={{ padding: "0 24px 24px", display: "flex", gap: 10 }}>
                <button onClick={closeCompleting} style={{ ...s.secondaryBtn, flex: 1 }}>Close</button>
                <button
                  onClick={() => setCompletingPhase("enroll")}
                  style={{ ...s.primaryBtn, flex: 2, background: "#4f46e5" }}
                >
                  Enroll Student →
                </button>
              </div>
            </>)}

            {/* ─ PHASE 3: Select centre & enroll ─ */}
            {completingPhase === "enroll" && (<>
              <div style={{ background: "#4f46e5", borderRadius: "16px 16px 0 0", padding: "18px 24px" }}>
                <div style={{ fontSize: 15, fontWeight: 800, color: "#fff" }}>🏫 Enroll Student</div>
                <div style={{ fontSize: 12, color: "#c7d2fe", marginTop: 3 }}>{str(completing.admission.fullName)}</div>
              </div>
              <div style={{ padding: "28px 24px" }}>
                {!str(completing.admission.admissionNumber).trim() && (
                  <div style={{ marginBottom: 16 }}>
                    <AdmissionFinalPhase rec={completing.admission} admNo="" onAssign={() => setCompletingPhase("number")} />
                  </div>
                )}
                <label style={{ fontSize: 13, fontWeight: 700, color: "#374151", display: "block", marginBottom: 10 }}>
                  Select Centre
                </label>
                {centresList.length > 0 ? (
                  <div style={{ display: "flex", flexDirection: "column" as const, gap: 8 }}>
                    {centresList.map(c => {
                      const sel = enrollCentre === c.id;
                      return (
                        <button key={c.id} onClick={() => setEnrollCentre(c.id)}
                          style={{ textAlign: "left", padding: "12px 16px", borderRadius: 10, cursor: "pointer", fontFamily: "inherit",
                            border: sel ? "2px solid #4f46e5" : "1px solid #e5e7eb",
                            background: sel ? "#ede9fe" : "#f9fafb",
                            display: "flex", alignItems: "center", gap: 10 }}>
                          <div style={{ width: 10, height: 10, borderRadius: "50%", flexShrink: 0,
                            background: sel ? "#4f46e5" : "#d1d5db", transition: "background 0.15s" }} />
                          <span style={{ fontSize: 13, fontWeight: sel ? 700 : 500, color: sel ? "#4f46e5" : "#374151" }}>
                            {c.name}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div style={{ padding: "16px", background: "#f9fafb", borderRadius: 10, fontSize: 13, color: "#9ca3af", textAlign: "center" as const }}>
                    No centres found in database.
                  </div>
                )}
              </div>
              {enrollErr && (
                <div role="alert" style={{ margin: "0 24px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 8, padding: "9px 12px", fontSize: 12.5, color: "#991b1b" }}>
                  ⛔ {enrollErr}
                </div>
              )}
              <div style={{ padding: "0 24px 24px", display: "flex", gap: 10 }}>
                <button onClick={() => setCompletingPhase("success")} disabled={enrolling} style={{ ...s.secondaryBtn, flex: 1 }}>← Back</button>
                <button
                  onClick={handleEnrollStudent}
                  disabled={!enrollCentre || enrolling || !str(completing.admission.admissionNumber).trim()}
                  style={{ ...s.primaryBtn, flex: 2, background: "#4f46e5", opacity: enrollCentre && !enrolling && str(completing.admission.admissionNumber).trim() ? 1 : 0.45, cursor: enrollCentre && !enrolling && str(completing.admission.admissionNumber).trim() ? "pointer" : "not-allowed" }}
                >
                  {enrolling ? "Enrolling…" : "Confirm Enrollment"}
                </button>
              </div>
            </>)}

          </div>
        </div>
      )}

      {/* ── Application details pop-up — fixed height, header fixed, body scrolls ── */}
      {selected && (() => {
        const id       = str(selected.id);
        const stage    = getApplicationStage(selectedEff!);
        const enrolled = stage.key === "enrolled";
        const paid     = isAdmissionFeePaid(selected);
        const admNo    = manualAdmissionNo(selected);
        const hasAdmNo = !!str(selected.admissionNumber);
        const screened = !!getScreening(selected) || !!str(selected.screeningId) || !!onResume;
        const pdfBusy  = pdfLoading === id;
        const moving   = movingId === id;
        const dmy = (iso: string) => { const d = new Date(iso); return isNaN(d.getTime()) ? "" : d.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }); };
        const centreName  = centresList.find(c => c.id === str(selected.centre))?.name ?? str(selected.centre);
        const instruments = arr(selected.instrumentsToLearn);
        const feeLine = paid ? [
          str(selected.admissionFeeMethod) === "Bank" ? "Bank Transfer" : str(selected.admissionFeeMethod),
          str(selected.admissionFeeReference) && `Ref ${str(selected.admissionFeeReference)}`,
          str(selected.admissionFeeDate) && dmy(`${str(selected.admissionFeeDate)}T00:00:00`),
        ].filter(Boolean).join(" · ") : "";
        const details = ([
          ["Email",          str(selected.email)],
          ["Status",         str(selected.workingStatus)],
          ["School / Co.",   str(selected.schoolCompany)],
          ["Address",        [str(selected.address1), str(selected.address2)].filter(Boolean).join(", ")],
          ["Purpose",        str(selected.purposeOfLearning)],
          ["Experience",     str(selected.previousExperience)],
          ["Plays",          arr(selected.instrumentsPlayed).join(", ")],
          ["Skill",          str(selected.musicalSkill)],
          ["Initial level",  num(selected.initialExperience) !== null ? `${num(selected.initialExperience)}/10` : ""],
          ["Heard via",      str(selected.howHeardAboutUs)],
          ["Parent partner", str(selected.parentPartnerProgram)],
          ["Fee paid",       feeLine],
        ] as [string, string][]).filter(([, v]) => v);
        const label = (t: string) => t.replace(/^[^A-Za-z]+/, "");   // action labels without their emoji
        const actBtn: React.CSSProperties = { padding: "8px 14px", borderRadius: 8, border: "none", fontSize: 12.5, fontWeight: 700, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap" };
        const k: React.CSSProperties = { fontSize: 10.5, fontWeight: 600, color: "#9ca3af", textTransform: "uppercase", letterSpacing: "0.06em" };
        const v: React.CSSProperties = { fontSize: 13.5, color: "#111827", fontWeight: 600, marginTop: 2, overflowWrap: "anywhere" };
        const menuItem = (text: string, onClick: () => void, opts: { danger?: boolean; disabled?: boolean } = {}) => (
          <button type="button" role="menuitem" disabled={opts.disabled}
            onClick={() => { setActionsOpen(false); onClick(); }}
            className="hover:bg-slate-50"
            style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 14px", border: "none", background: "transparent", fontSize: 13, fontWeight: 600, color: opts.danger ? "#dc2626" : "#374151", cursor: opts.disabled ? "default" : "pointer", opacity: opts.disabled ? 0.5 : 1, fontFamily: "inherit" }}>
            {text}
          </button>
        );
        return (
        <div style={{ position: "fixed", inset: 0, zIndex: 250, background: "rgba(15,23,42,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
        <div ref={detailRef} role="dialog" aria-modal="true" aria-label={`Application — ${str(selected.fullName) || "applicant"}`}
          className="flex h-[80vh] max-h-[760px] flex-col"
          style={{ width: "min(820px, 100%)", background: "#fff", border: "1px solid #e5e7eb", borderRadius: 16, overflow: "hidden", boxShadow: "0 24px 60px rgba(0,0,0,0.25)" }}>

          {/* Header — identity + overflow menu + close */}
          <div style={{ padding: "18px 20px 14px", borderBottom: "1px solid #f1f5f9", flexShrink: 0 }}>
            <div style={{ display: "flex", gap: 14, alignItems: "center" }}>
              <div style={{ width: 52, height: 64, flexShrink: 0, borderRadius: 8, overflow: "hidden", background: "#f3f4f6", border: "1px solid #e5e7eb" }}>
                {str(selected.photo) && <img src={str(selected.photo)} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />}
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 19, fontWeight: 800, color: "#111", letterSpacing: "-0.01em", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{str(selected.fullName) || "—"}</div>
                <div style={{ fontSize: 12.5, color: "#6b7280", marginTop: 3, display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {str(selected.submittedAt) && <span>{dmy(str(selected.submittedAt))}</span>}
                  {str(selected.applicationRef) && <span style={{ fontFamily: "monospace", fontWeight: 700 }}>{str(selected.applicationRef)}</span>}
                  {admNo && <span style={{ fontFamily: "monospace", fontWeight: 700, color: "#4f46e5" }}>{admNo}</span>}
                </div>
              </div>
              <div style={{ position: "relative", flexShrink: 0 }}>
                <button type="button" onClick={() => setActionsOpen(o => !o)} aria-haspopup="menu" aria-expanded={actionsOpen} aria-label="More actions" title="More actions"
                  className="hover:bg-slate-100"
                  style={{ border: "1px solid #e5e7eb", background: "#fff", borderRadius: 8, padding: "6px 10px", cursor: "pointer", fontSize: 14, fontWeight: 800, letterSpacing: 1, color: "#475569", lineHeight: 1 }}>
                  •••
                </button>
                {actionsOpen && (
                  <div role="menu" style={{ position: "absolute", right: 0, top: "calc(100% + 6px)", minWidth: 210, background: "#fff", border: "1px solid #e5e7eb", borderRadius: 10, boxShadow: "0 12px 32px rgba(0,0,0,0.14)", padding: "4px 0", zIndex: 5 }}>
                    {menuItem("Edit details", () => setEditing(selected))}
                    {(hasAdmNo || screened) && menuItem(pdfBusy ? "Preparing PDF…" : hasAdmNo ? "Admission card PDF" : "Form PDF", () => handleRedownload(selected), { disabled: pdfBusy })}
                    {canMoveRec(selected) && menuItem("Move to Enquiries", () => openMoveToEnquiry(selected))}
                    {menuItem(moving ? "Moving…" : `Move to ${otherWingLabel}`, () => handleMove(id), { disabled: moving })}
                    <div style={{ height: 1, background: "#f1f5f9", margin: "4px 0" }} />
                    {menuItem("Delete", () => setDeleteId(id), { danger: true })}
                  </div>
                )}
              </div>
              <button type="button" onClick={() => setSelected(null)} aria-label="Close" title="Close (Esc)"
                className="hover:bg-slate-100"
                style={{ border: "none", background: "transparent", borderRadius: 8, padding: 6, cursor: "pointer", lineHeight: 0, color: "#64748b", flexShrink: 0 }}>
                <IconX />
              </button>
            </div>

            {/* Status + actions strip — one pill each, one action each */}
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 14 }}>
              {onResume ? (
                <>
                  <StageBadge stage={stage} />
                  {!enrolled && stage.key !== "fee" && <FeeChip rec={selected} />}
                  <span style={{ flex: 1 }} />
                  {!enrolled && !paid && stage.action !== "fee" && (
                    <button onClick={() => setFeeFor(selected)} style={{ ...actBtn, background: "#fff7ed", color: "#9a3412", border: "1px solid #fed7aa" }}>Record Admission Fee</button>
                  )}
                  {!admNo && !enrolled && (
                    <button onClick={() => setEditing(selected)} disabled={!paid}
                      title={paid ? "Enter the admission number" : "Record the admission fee first"}
                      style={{ ...actBtn, background: paid ? "#eef2ff" : "#f1f5f9", color: paid ? "#3730a3" : "#94a3b8", border: `1px solid ${paid ? "#c7d2fe" : "#e2e8f0"}`, cursor: paid ? "pointer" : "not-allowed" }}>
                      Assign Admission Number
                    </button>
                  )}
                  {stage.action && (
                    <button onClick={() => runStageAction(selected, stage.action)} style={{ ...actBtn, background: stage.color, color: "#fff" }}>
                      {label(stage.actionLabel)}
                    </button>
                  )}
                </>
              ) : (
                <>
                  {(() => { const st = cardProgress(selected); return <span style={{ fontSize: 10.5, fontWeight: 800, color: st.fill, background: `${st.fill}1a`, padding: "3px 9px", borderRadius: 99 }}>{st.label}</span>; })()}
                  <span style={{ flex: 1 }} />
                  {!admNo && !enrolled && (
                    <button onClick={() => setEditing(selected)} style={{ ...actBtn, background: "#eef2ff", color: "#3730a3", border: "1px solid #c7d2fe" }}>Assign Admission Number</button>
                  )}
                  {photoPending(selected) ? (
                    <button onClick={() => setPhotoFor(selected)} style={{ ...actBtn, background: "#d97706", color: "#fff" }}>Take Photo</button>
                  ) : wing === WINGS.SCHOOL_OF_MUSIC ? (
                    <Link href="/dashboard/admissions" style={{ ...actBtn, background: "#4f46e5", color: "#fff", textDecoration: "none" }}>Admissions wizard</Link>
                  ) : (
                    <button onClick={() => { setSelected(null); onStartScreening?.(str(selected.fullName)); }} style={{ ...actBtn, background: "#4f46e5", color: "#fff" }}>Start Screening</button>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Body — scrolls inside the locked height */}
          <div key={id} className="transition-opacity duration-150"
            style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "18px 20px 22px" }}>
            {/* 3-column key facts */}
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, background: "#f8fafc", border: "1px solid #f1f5f9", borderRadius: 12, padding: "12px 14px" }}>
              <div>
                <div style={k}>Age / DOB</div>
                <div style={v}>{[str(selected.age), str(selected.dob)].filter(Boolean).join(" · ") || "—"}</div>
              </div>
              <div>
                <div style={k}>Contact</div>
                <div style={v}>{[str(selected.parentName), str(selected.phone)].filter(Boolean).join(" · ") || "—"}</div>
              </div>
              <div>
                <div style={k}>Centre / Course</div>
                <div style={v}>{[centreName, instruments.join(", ")].filter(Boolean).join(" · ") || "—"}</div>
                {str(selected.course)
                  ? <div style={{ fontSize: 12, color: "#4f46e5", fontWeight: 600, marginTop: 1 }}>{normalizeCourse(selected.course)}</div>
                  : <div style={{ fontSize: 12, color: "#b45309", marginTop: 1 }}>Course not set</div>}
              </div>
            </div>

            {/* Everything else — compact key-value pairs, only what's filled in */}
            {details.length > 0 && (
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: "10px 20px", marginTop: 16 }}>
                {details.map(([kk, vv]) => (
                  <div key={kk} style={{ display: "flex", gap: 10, alignItems: "baseline", minWidth: 0 }}>
                    <span style={{ ...k, minWidth: 96, flexShrink: 0 }}>{kk}</span>
                    <span style={{ fontSize: 13, color: "#374151", overflowWrap: "anywhere" }}>{vv}</span>
                  </div>
                ))}
              </div>
            )}

            {onResume && (
              <ApplicantScreening
                sc={screening.sc}
                loading={screening.loading}
                showStart={stage.action !== "screen" && !enrolled}
                onOpen={() => { setSelected(null); onResume(selectedEff!, "screen"); }}
              />
            )}
          </div>
        </div>
        </div>
        );
      })()}

      {/* ── Applications grid ── */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
        <div style={{ fontSize: 14, fontWeight: 700, color: "#111" }}>
          {stageView === "enrolled" ? "Enrolled" : month ? "Forms filled" : "Applications"}{month ? ` in ${monthLabel(month)}` : ""}
          <span style={{ fontSize: 12, color: "#9ca3af", fontWeight: 400, marginLeft: 8 }}>({visibleAdmissions.length})</span>
          {enrolledCount > 0 && !month && !stageView && (
            <button onClick={() => setShowEnrolled(v => !v)}
              style={{ marginLeft: 10, padding: "3px 10px", borderRadius: 99, border: "1px solid #e5e7eb", background: showEnrolled ? "#f3f4f6" : "#fff", color: "#6b7280", fontSize: 11, fontWeight: 600, cursor: "pointer" }}>
              {showEnrolled ? "Hide" : "Show"} enrolled ({enrolledCount})
            </button>
          )}
        </div>
        {onNewAdmission ? (
          <button onClick={onNewAdmission}
            style={{ ...s.primaryBtn, padding: "8px 16px", fontSize: 12 }}>
            + New Admission
          </button>
        ) : wing === WINGS.SCHOOL_OF_MUSIC ? (
          <Link href="/dashboard/admissions"
            style={{ ...s.primaryBtn, padding: "8px 16px", fontSize: 12, textDecoration: "none" }}>
            + New Admission
          </Link>
        ) : (
          <button onClick={() => setShowChoice(true)}
            style={{ ...s.primaryBtn, padding: "8px 16px", fontSize: 12 }}>
            + New Admission
          </button>
        )}
      </div>

      {(month || stageView) && visibleAdmissions.length === 0 && (
        <div style={{ padding: "36px 16px", textAlign: "center", fontSize: 13, color: "#9ca3af", background: "#fafafa", borderRadius: 14, border: "1px dashed #e5e7eb" }}>
          {stageView === "enrolled" ? "No enrollments" : month ? "No forms filled" : "No open applications"}{month ? ` in ${monthLabel(month)}` : ""}.
        </div>
      )}
      {/* Month sections, newest first — Applications by application date, Enrolled by enrolment date. */}
      <div style={{ display: "flex", flexDirection: "column", gap: 22 }}>
        {monthGroups.map(({ key, list }) => {
          const ready = stageView === "enrolled" ? 0 : list.filter(r => getLifecycleRank(r) === 4).length;
          const noun  = stageView === "enrolled" ? "Enrolled" : list.length === 1 ? "Application" : "Applications";
          return (
          <section key={key} aria-label={key ? monthLabel(key) : "No date"}>
            <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" as const, padding: "0 2px 8px", marginBottom: 10, borderBottom: "1px solid #f1f5f9" }}>
              <span style={{ fontSize: 16, fontWeight: 800, color: "#111827", letterSpacing: "-0.01em" }}>{key ? monthLabel(key) : "No date"}</span>
              <span style={{ fontSize: 13, color: "#6b7280", fontWeight: 600 }}>· {list.length} {noun}</span>
              {ready > 0 && <span style={{ fontSize: 12.5, color: "#065f46", fontWeight: 700 }}>· {ready} ready to enroll</span>}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 290px), 1fr))", gap: 12 }}>
              {list.map((rec, i) => {
                const isSelected = selected?.id === rec.id;
                const progress = cardProgress(rec);
                return (
                  <Fragment key={str(rec.id) || `${key}-${i}`}>
                <div
                  ref={el => { const id = str(rec.id); if (!id) return; if (el) cardEls.current.set(id, el); else cardEls.current.delete(id); }}
                  data-applicant-card
                  className={`group/applicant rounded-xl border p-4 transition-all duration-150 ${isSelected ? "border-indigo-600 ring-1 ring-indigo-600" : "border-slate-200/80 shadow-xs hover:border-slate-300 hover:shadow-sm"}`}
                  role="button" tabIndex={0}
                  aria-label={`${str(rec.fullName) || "Applicant"}. ${progress.label}: ${progress.detail}`}
                  onClick={() => setSelected(rec)}
                  onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setSelected(rec); } }}
                  style={{
                    background: isSelected ? "#f5f3ff" : "#fff", cursor: "pointer",
                    display: "flex", flexDirection: "column", gap: 12, position: "relative",
                  }}
                >
                  {/* Card face — photo (only when one is uploaded), name + progress bar; the status shows on hover and everything else lives in the pop-up. */}
                  {/* Fixed header height, so cards match with or without a photo. */}
                  <div className="flex h-24 items-center gap-4">
                    <CandidateThumb key={str(rec.photo)} src={str(rec.photo)} />
                    <div className="line-clamp-3 min-w-0 flex-1 text-lg leading-snug font-semibold break-words text-slate-900">{str(rec.fullName) || "—"}</div>
                  </div>
                  <div aria-hidden style={{ height: 6, borderRadius: 99, background: "rgba(148,163,184,0.28)", overflow: "hidden" }}>
                    <div style={{ width: `${progress.pct}%`, height: "100%", borderRadius: 99, background: progress.fill, transition: "width 0.4s ease, background-color 0.4s ease" }} />
                  </div>
                  {/* Floats above the card (absolute), so showing it never moves the layout. */}
                  <div aria-hidden
                    className="pointer-events-none invisible opacity-0 transition-opacity duration-150 group-hover/applicant:visible group-hover/applicant:opacity-100 group-focus-visible/applicant:visible group-focus-visible/applicant:opacity-100"
                    style={{
                      position: "absolute", left: 0, right: 0, bottom: "calc(100% + 6px)", zIndex: 30,
                      background: "#111827", color: "#f9fafb", border: "1px solid rgba(255,255,255,0.16)",
                      borderRadius: 8, padding: "8px 12px", fontSize: 12.5, lineHeight: 1.4,
                      boxShadow: "0 6px 20px rgba(0,0,0,0.22)",
                    }}>
                    <span style={{ fontWeight: 700 }}>{progress.label}</span> — {progress.detail}
                  </div>
                </div>
                      </Fragment>
                );
              })}
            </div>
          </section>
          );
        })}
      </div>

      {feeFor && (
        <AdmissionFeeModal
          application={feeFor}
          onClose={() => setFeeFor(null)}
          onPaid={fee => {
            const id = str(feeFor.id);
            setAdmissions(prev => prev.map(a => str(a.id) === id ? { ...a, ...fee } : a));
            setSelected(sel => sel && str(sel.id) === id ? { ...sel, ...fee } : sel);
          }}
          onDownloadCard={async rec => handleRedownload(rec)}
        />
      )}

      {photoFor && (
        <PhotoCaptureModal
          admissionId={str(photoFor.id)}
          name={str(photoFor.fullName)}
          onClose={() => setPhotoFor(null)}
          onSaved={photo => {
            const id = str(photoFor.id);
            const patch = { photo, photoStatus: "completed" };
            setAdmissions(prev => prev.map(a => str(a.id) === id ? { ...a, ...patch } : a));
            setSelected(sel => sel && str(sel.id) === id ? { ...sel, ...patch } : sel);
          }}
        />
      )}

    </div>
  );
}
