"use client";

// =============================================================================
// Wing 2 — Rol's School of Music — unified admissions wizard.
//
//   Step 1  Application   (reuses the ROL+ AdmissionFormContent)
//   Step 2  Screening     (reuses the Fast Track clinical protocol)
//   Step 3  Review & Enrol → creates the student, assigns the one shared
//                            wing syllabus (automatic — see lesson.service),
//                            downloads the admission card.
//
// Same system in both wings (ROL+ Music Academy and Rol's School of Music):
// every list, screening, question set, centre and student is scoped to the
// wing currently selected — nothing crosses between wings.
// =============================================================================

import { useEffect, useState } from "react";
import Link from "next/link";
import { doc, getDoc } from "firebase/firestore";
import { db } from "@/services/firebase/firebase";
import ProtectedRoute from "@/components/layout/ProtectedRoute";
import { LEGACY_SUPER_ADMIN_ROLE, ROLES, WINGS, WING_LABELS } from "@/config/constants";
import { CAPABILITIES } from "@/config/permissions";
import { useWing } from "@/hooks/useWing";
import EnrollStudentModal from "@/components/admissions/EnrollStudentModal";
import { ToastContainer } from "@/components/ui/Toast";
import { useToast } from "@/hooks/useToast";
import { updateAdmission, findFastTrackScreeningByName } from "@/services/screening/screening.service";
import { AdmissionFormContent } from "../screening/admission-form";
import { AdmissionsList } from "../screening/admissions-list";
import { NewAdmissionChoiceModal, ParentQrModal } from "@/components/admissions/ParentModals";
import { EnquiriesPanel } from "./enquiries";
import { ScreeningQuestionsModal } from "@/components/screening/ScreeningQuestionsModal";
import { SchoolInfoEditor } from "@/components/admissions/SchoolInfoEditor";
import { SchoolInfoPreview } from "@/components/admissions/SchoolInfoPreview";
import { AdmissionsSummaryStrip, monthKey, type FunnelKind } from "@/components/admissions/AdmissionsSummaryStrip";
import { useRoleHub } from "@/hooks/useRoleHub";
import { useAuth } from "@/hooks/useAuth";
import { canLeadWing } from "@/lib/elevatedAccount";
import EnquiryForm from "@/components/enquiry/EnquiryForm";
import { markEnquiryConverted, subscribeEnquiries, type Enquiry } from "@/services/enquiry/enquiry.service";
import { FastTrackContent, type FastTrackScreeningResult } from "../screening/fast-track/FastTrackContent";

const ACCENT = "#d97706";

// ─── Shared primitives ────────────────────────────────────────────────────────
const card: React.CSSProperties = {
  background: "#fff", border: "1px solid rgba(0,0,0,0.07)", borderRadius: 18,
  padding: 24, boxShadow: "0 1px 3px rgba(0,0,0,0.05), 0 4px 14px rgba(0,0,0,0.03)",
};
const btn: React.CSSProperties = {
  padding: "11px 22px", borderRadius: 12, border: "none",
  fontSize: 13, fontWeight: 700, cursor: "pointer", fontFamily: "inherit",
  display: "inline-flex", alignItems: "center", gap: 8,
};

// ─── Page shell ───────────────────────────────────────────────────────────────
export default function AdmissionsPage() {
  return (
    <ProtectedRoute
      allowedRoles={[ROLES.FOUNDER, ROLES.DIRECTOR, ROLES.CHIEF_TEACHER, ROLES.OFFICE_MANAGER, ROLES.TEACHER]}
      requiredCapability={CAPABILITIES.SCREENING_MANAGE}
    >
      <AdmissionsWizard />
    </ProtectedRoute>
  );
}

// ─── Stepper ──────────────────────────────────────────────────────────────────
function Stepper({ step }: { step: number }) {
  const steps = ["Application", "Screening", "Review & Enrol"];
  return (
    <div style={{ display: "flex", alignItems: "flex-start", marginBottom: 26 }}>
      {steps.map((l, i) => {
        const n = i + 1;
        const done = step > n;
        const active = step === n;
        return (
          <div key={n} style={{ display: "flex", alignItems: "flex-start", flex: 1 }}>
            <div style={{ display: "flex", flexDirection: "column", alignItems: "center", flex: 1 }}>
              <div style={{
                width: 34, height: 34, borderRadius: "50%",
                background: done || active ? ACCENT : "#f3f4f6",
                color: done || active ? "#fff" : "#9ca3af",
                display: "flex", alignItems: "center", justifyContent: "center",
                fontSize: 13, fontWeight: 700, flexShrink: 0,
                boxShadow: active ? "0 0 0 5px rgba(217,119,6,0.1)" : "none",
              }}>
                {done ? "✓" : n}
              </div>
              <div style={{ fontSize: 11, marginTop: 6, fontWeight: active ? 700 : 400, color: active ? ACCENT : done ? "#6b7280" : "#9ca3af", whiteSpace: "nowrap" }}>
                {l}
              </div>
            </div>
            {i < steps.length - 1 && (
              <div style={{ height: 2, width: 48, flexShrink: 0, alignSelf: "flex-start", marginTop: 16, background: done ? ACCENT : "#f0f0f0" }} />
            )}
          </div>
        );
      })}
    </div>
  );
}


// ─── Wizard ───────────────────────────────────────────────────────────────────
function AdmissionsWizard() {
  const { wing } = useWing();
  const WING = wing;   // the active wing — see header comment

  const [mode, setMode]             = useState<"list" | "wizard">("list");
  const [step, setStep]             = useState<1 | 2 | 3>(1);
  const [admissionId, setAdmissionId] = useState<string | null>(null);
  const [application, setApplication] = useState<Record<string, unknown> | null>(null);
  const [screening, setScreening]     = useState<FastTrackScreeningResult | null>(null);
  const [showQr, setShowQr]           = useState(false);
  // Which code the QR modal opens on — "enquiry" when launched from the
  // Enquiries drawer, otherwise the full admission form.
  const [qrTarget, setQrTarget]       = useState<"apply" | "enquiry" | null>(null);
  // Three sub-pages: Applications (open) · Enrolled · Enquiries.
  type SubPage = "applications" | "enrolled" | "enquiries";
  const [subPage, setSubPage] = useState<SubPage>("applications");
  const setShowEnquiries = (on: boolean) => { if (on) setSubPage("enquiries"); };
  // Monthly Summary: selected month + the card picked as a filter (null = none).
  // New Enquiries → the Enquiries popup scoped to the month; Forms Filled /
  // Enrollments → the applications list scoped to the month.
  const [funnelMonth, setFunnelMonth] = useState(() => monthKey(new Date()));
  const [funnelKind, setFunnelKind]   = useState<FunnelKind | null>(null);
  function selectFunnel(kind: FunnelKind | null) {
    setFunnelKind(kind);
    if (kind === "enquiries") setSubPage("enquiries");
    else if (kind === "enrolled") setSubPage("enrolled");
    else if (kind === "forms") setSubPage("applications");
  }
  function closeEnquiries() {
    setFunnelKind(k => (k === "enquiries" ? null : k));
  }
  function goSubPage(p: SubPage) {
    setSubPage(p);
    // A month filter belongs to its own sub-page; leaving it clears it.
    setFunnelKind(k => (k === "enquiries" && p !== "enquiries") || (k === "enrolled" && p !== "enrolled") || (k === "forms" && p !== "applications") ? null : k);
  }
  // "🎓 Enroll Student" → Student Enrollment & Batch Assignment modal.
  const [enrollFor, setEnrollFor] = useState<Record<string, unknown> | null>(null);
  const { toasts, toast, remove } = useToast();
  function enrolledToast(r: { name: string; centreName: string; merged: boolean }) {
    if (r.merged) {
      toast("Existing profile detected — enrollment completed & updated information merged into Registry.", "success");
      return;
    }
    toast(`Student ${r.name} successfully enrolled${r.centreName ? ` into ${r.centreName}` : ""}!`, "success");
  }
  const [newEnquiries, setNewEnquiries]   = useState(0);
  // Another wing's records → start unfiltered.
  useEffect(() => { setFunnelKind(null); }, [wing]);
  useEffect(() => {
    return subscribeEnquiries(
      WING,
      // New leads + applications parked for a follow-up call.
      list => setNewEnquiries(list.filter(e => e.status === "new" || e.status === "follow_up").length),
      () => setNewEnquiries(0),
    );
  }, [wing]);
  const [showNewChoice, setShowNewChoice] = useState(false);
  // Screening rubric editor — a pop-up from the ⚙ header icon (wing leaders only).
  const { user: me } = useAuth();
  const canEditQuestions = canLeadWing(me, WING);
  const [showSchoolInfo, setShowSchoolInfo] = useState(false);
  // School Info: editable only while acting in a leadership role of this wing
  // (ROL+ → Founder / Admin; School of Music → Founder / Admin / Director /
  // Chief Teacher). Anyone else — e.g. a Teacher, or a leader switched into
  // their Teacher role — gets the read-only parent preview.
  const { role: activeRole } = useRoleHub();
  const SCHOOL_INFO_EDITORS: string[] = WING === WINGS.ROL_PLUS
    ? [ROLES.FOUNDER, LEGACY_SUPER_ADMIN_ROLE, ROLES.ADMIN]
    : [ROLES.FOUNDER, LEGACY_SUPER_ADMIN_ROLE, ROLES.ADMIN, ROLES.DIRECTOR, ROLES.CHIEF_TEACHER];
  const canEditSchoolInfo = canEditQuestions && !!activeRole && SCHOOL_INFO_EDITORS.includes(activeRole);
  const [showQuestions, setShowQuestions] = useState(false);
  // Deep links: ?tab=enquiries opens the Enquiries drawer; ?tab=questions opens
  // the rubric editor (both were tabs once).
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get("tab");
    if (t === "enquiries") setShowEnquiries(true);
    else if (t === "questions" && canEditQuestions) setShowQuestions(true);
  }, [canEditQuestions]);
  // Step 1 toggle: full application vs. a quick enquiry (lead only).
  const [formKind, setFormKind]       = useState<"full" | "quick">("full");
  // Set by "Convert to admission" — pre-fills the full form, marked converted on submit.
  const [fromEnquiry, setFromEnquiry] = useState<Enquiry | null>(null);

  function resetWizard() {
    setStep(1); setAdmissionId(null); setApplication(null); setScreening(null);
    setFormKind("full"); setFromEnquiry(null);
  }

  function convertEnquiry(e: Enquiry) {
    closeEnquiries();
    resetWizard();
    setFromEnquiry(e);
    setMode("wizard");
  }


  // ── List view (default) ──────────────────────────────────────────────────
  if (mode === "list") {
    return (
      <div style={{ maxWidth: 1100, margin: "0 auto", padding: "0 0 60px" }}>
        <ToastContainer toasts={toasts} onRemove={remove} />
        {enrollFor && (
          <EnrollStudentModal
            application={enrollFor}
            admissionId={String(enrollFor.id ?? "")}
            onClose={() => setEnrollFor(null)}
            onEnrolled={r => { setEnrollFor(null); enrolledToast(r); }}
          />
        )}
        {showQr && (
          <ParentQrModal wing={WING}
            initialTarget={qrTarget ?? "apply"}
            onClose={() => { setShowQr(false); setQrTarget(null); }} />
        )}
        {showNewChoice && (
          <NewAdmissionChoiceModal
            onClose={() => setShowNewChoice(false)}
            onDevice={() => { setShowNewChoice(false); resetWizard(); setMode("wizard"); }}
            onParentQr={() => { setShowNewChoice(false); setQrTarget("apply"); setShowQr(true); }}
          />
        )}
        <div style={{ marginBottom: 18, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div>
            <div style={{ fontSize: 19, fontWeight: 900, color: "#78350f" }}>Admissions — {WING_LABELS[WING]}</div>
            <div style={{ fontSize: 12, color: "#92400e", opacity: 0.8, marginTop: 2 }}>
              One application · Fast Track screening · Syllabus by level &amp; instrument
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            {canEditQuestions && (
              <button type="button" onClick={() => setShowQuestions(true)}
                title="Edit Screening Rubric & Questions" aria-label="Edit Screening Rubric & Questions"
                className="transition-colors hover:bg-amber-50"
                style={{ ...btn, background: "#fff", color: "#b45309", border: "1.5px solid #fcd34d", padding: 9, lineHeight: 0 }}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <line x1="21" x2="14" y1="4" y2="4" /><line x1="10" x2="3" y1="4" y2="4" />
                  <line x1="21" x2="12" y1="12" y2="12" /><line x1="8" x2="3" y1="12" y2="12" />
                  <line x1="21" x2="16" y1="20" y2="20" /><line x1="12" x2="3" y1="20" y2="20" />
                  <line x1="14" x2="14" y1="2" y2="6" /><line x1="8" x2="8" y1="10" y2="14" /><line x1="16" x2="16" y1="18" y2="22" />
                </svg>
              </button>
            )}
            <button type="button" onClick={() => setShowSchoolInfo(true)}
              title={canEditSchoolInfo ? "Edit the School Info parents see after an enquiry" : "See the School Info parents see after an enquiry"}
              style={{ ...btn, background: "#fff", color: "#4f46e5", border: "1.5px solid #c7d2fe", padding: "9px 14px" }}>
              <span aria-hidden>ℹ️</span> School Info
            </button>
          </div>
        </div>
        {/* Monthly funnel — hidden for Teachers, who only see their own applications. */}
        {activeRole !== ROLES.TEACHER && (
          <AdmissionsSummaryStrip wing={WING}
            month={funnelMonth} onMonthChange={setFunnelMonth}
            active={funnelKind} onSelect={selectFunnel} />
        )}
        {/* Sub-pages */}
        <div role="tablist" aria-label="Admissions" style={{ display: "flex", gap: 4, padding: 4, borderRadius: 14, background: "#f5f0e6", margin: "4px 0 18px", width: "fit-content", maxWidth: "100%", overflowX: "auto" }}>
          {([["applications", "Applications"], ["enrolled", "Enrolled"], ["enquiries", "Enquiries"]] as const).map(([k, label]) => {
            const on = subPage === k;
            return (
              <button key={k} type="button" role="tab" aria-selected={on} onClick={() => goSubPage(k)}
                style={{ position: "relative", height: 40, padding: "0 20px", borderRadius: 10, border: "none", cursor: "pointer", fontFamily: "inherit",
                         fontSize: 14.5, fontWeight: on ? 800 : 600, whiteSpace: "nowrap",
                         background: on ? "#fff" : "transparent", color: on ? "#92400e" : "#78716c",
                         boxShadow: on ? "0 1px 4px rgba(120,53,15,0.15)" : "none" }}>
                {label}
                {k === "enquiries" && newEnquiries > 0 && (
                  <span aria-label={`${newEnquiries} new`} style={{ marginLeft: 8, minWidth: 20, height: 20, padding: "0 6px", boxSizing: "border-box", borderRadius: 999,
                    background: "#dc2626", color: "#fff", fontSize: 11, fontWeight: 800, display: "inline-flex", alignItems: "center", justifyContent: "center", verticalAlign: "middle" }}>
                    {newEnquiries > 99 ? "99+" : newEnquiries}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {subPage === "enquiries" && (
          <EnquiriesPanel
            wing={WING}
            monthFilter={funnelKind === "enquiries" ? { month: funnelMonth, onClear: () => setFunnelKind(null) } : null}
            onConvert={convertEnquiry}
            onShowQr={() => { setQrTarget("enquiry"); setShowQr(true); }}
            canRestore={canEditQuestions}
          />
        )}
        {showSchoolInfo && (canEditSchoolInfo
          ? <SchoolInfoEditor wing={WING} onClose={() => setShowSchoolInfo(false)} />
          : <SchoolInfoPreview wing={WING} onClose={() => setShowSchoolInfo(false)} />)}
        {showQuestions && (
          <ScreeningQuestionsModal wing={WING} onClose={() => {
            setShowQuestions(false);
            const url = new URL(window.location.href);
            if (url.searchParams.get("tab") === "questions") { url.searchParams.delete("tab"); window.history.replaceState(null, "", url); }
          }} />
        )}
        {subPage !== "enquiries" && <AdmissionsList
          stageView={subPage}
          funnel={funnelKind === "forms" || funnelKind === "enrolled"
            ? { kind: funnelKind, month: funnelMonth, onClear: () => setFunnelKind(null) }
            : null}
          onNewAdmission={() => setShowNewChoice(true)}
          onResume={async (rec, intent) => {
            if (intent === "enroll") { setEnrollFor(rec); return; }
            const recId = typeof rec.id === "string" ? rec.id : null;
            setApplication(rec);
            setAdmissionId(recId);
            setScreening(null);
            // Already screened → load the saved screening so it opens pre-filled
            // (read-only summary, "Edit Assessment" to change) instead of blank.
            let saved: FastTrackScreeningResult | null = null;
            try {
              if (typeof rec.screeningId === "string" && rec.screeningId) {
                const snap = await getDoc(doc(db, "screenings", rec.screeningId));
                if (snap.exists()) saved = { ...(snap.data() as Omit<FastTrackScreeningResult, "id">), id: snap.id };
              } else if (typeof rec.fullName === "string" && rec.fullName) {
                // Screened before the application recorded its screeningId —
                // find it by the child's name and link it for next time.
                const found = await findFastTrackScreeningByName(rec.fullName, WING);
                if (found) {
                  saved = found as FastTrackScreeningResult;
                  if (recId) {
                    updateAdmission(recId, { screeningId: found.id, screenedAt: found.screenedAt })
                      .catch(err => console.error("[admissions] link legacy screening:", err));
                  }
                }
              }
            } catch (err) {
              console.error("[admissions] load saved screening:", err);
            }
            setScreening(saved);
            // Opens the screening — its summary (Edit Assessment / Continue to
            // Enrol) when one exists. "Enroll Student" returned above (modal).
            setStep(2);
            setMode("wizard");
          }}
        />}
      </div>
    );
  }

  // ── Wizard view ──────────────────────────────────────────────────────────
  return (
    <div style={{ maxWidth: 900, margin: "0 auto", padding: "0 0 60px" }}>
      <button
        onClick={() => { resetWizard(); setMode("list"); }}
        style={{ ...btn, background: "transparent", color: "#6b7280", padding: "4px 0", marginBottom: 8 }}
      >
        ← All applications
      </button>

      {/* Header */}
      <div style={{
        background: "linear-gradient(135deg, #fffbeb, #fef9ee)",
        border: "1px solid #fde68a", borderRadius: 20, padding: "22px 28px", marginBottom: 22,
        display: "flex", alignItems: "center", gap: 14,
      }}>
        <div style={{ width: 42, height: 42, borderRadius: 12, background: ACCENT, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, flexShrink: 0 }}>📝</div>
        <div>
          <div style={{ fontSize: 19, fontWeight: 900, color: "#78350f" }}>New admission — {WING_LABELS[WING]}</div>
          <div style={{ fontSize: 12, color: "#92400e", opacity: 0.8, marginTop: 2 }}>
            One application · Fast Track screening · Syllabus by level &amp; instrument
          </div>
        </div>
      </div>

      <Stepper step={step} />

      {/* Step 1 — Application (or a quick enquiry instead) */}
      {step === 1 && !fromEnquiry && (
        <div style={{ display: "inline-flex", background: "#f3f4f6", borderRadius: 12, padding: 4, marginBottom: 14, gap: 4 }}>
          {([["full", "Full Admission Form"], ["quick", "Quick Enquiry Form"]] as const).map(([k, l]) => (
            <button key={k} onClick={() => setFormKind(k)} style={{
              padding: "8px 16px", borderRadius: 9, border: "none", cursor: "pointer", fontFamily: "inherit",
              fontSize: 13, fontWeight: 700,
              background: formKind === k ? "#fff" : "transparent",
              color: formKind === k ? "#92400e" : "#6b7280",
              boxShadow: formKind === k ? "0 1px 3px rgba(0,0,0,0.08)" : "none",
            }}>
              {l}
            </button>
          ))}
        </div>
      )}
      {step === 1 && fromEnquiry && (
        <div style={{ background: "#fef9ee", border: "1px solid #fde68a", borderRadius: 12, padding: "10px 14px", marginBottom: 14, fontSize: 13, color: "#92400e" }}>
          Converting enquiry for <strong>{fromEnquiry.studentName}</strong> — name, parent, phone, place and instrument are pre-filled.
        </div>
      )}
      {step === 1 && formKind === "quick" && !fromEnquiry && (
        <div style={card}>
          <EnquiryForm wing={WING} source="staff" onCreated={() => {
            resetWizard();
            setMode("list");
            setShowEnquiries(true);
          }} />
        </div>
      )}
      {step === 1 && (formKind === "full" || fromEnquiry) && (
        <div style={card}>
          <AdmissionFormContent
            key={fromEnquiry?.id ?? "blank"}
            minimal
            initial={fromEnquiry ? {
              studentName:        fromEnquiry.studentName,
              parentName:         fromEnquiry.parentName,
              phone:              fromEnquiry.phone,
              address1:           fromEnquiry.place,
              instrumentsToLearn: fromEnquiry.instrument ? [fromEnquiry.instrument] : [],
            } : undefined}
            onSubmitted={(id, data) => {
              if (fromEnquiry) {
                markEnquiryConverted(fromEnquiry.id, id).catch(err => console.error("[admissions] mark enquiry converted:", err));
              }
              setAdmissionId(id);
              setApplication(data);
              setStep(2);
            }}
          />
        </div>
      )}

      {/* Step 2 — Fast Track screening */}
      {step === 2 && (
        <FastTrackContent
          key={screening?.id ?? "new"}
          initial={screening}
          onUpdated={sc => setScreening(sc)}
          lockedStudentName={typeof application?.fullName === "string" ? application.fullName : ""}
          // Viewing a saved screening (opened from the list) → Back returns to
          // the applications list; mid-wizard → back to the application step.
          onBack={screening ? () => { resetWizard(); setMode("list"); } : () => setStep(1)}
          onSaved={(sc) => {
            setScreening(sc);
            setStep(3);
            if (admissionId) {
              updateAdmission(admissionId, { screeningId: sc.id, screenedAt: sc.screenedAt })
                .catch(err => console.error("[admissions] link screening to application:", err));
            }
          }}
        />
      )}

      {/* Step 3 — Review & Enrol */}
      {step === 3 && screening && (
        <button onClick={() => setStep(2)}
          style={{ ...btn, background: "transparent", color: "#4f46e5", padding: "0 0 10px" }}>
          ← View / edit screening
        </button>
      )}
      {step === 3 && application && screening && admissionId && (
        <div style={card}>
          <EnrollStudentModal
            inline
            application={{ ...application, id: admissionId }}
            admissionId={admissionId}
            screening={screening as unknown as Record<string, unknown> & { id: string }}
            onClose={() => setStep(2)}
            onEnrolled={r => { enrolledToast(r); resetWizard(); setMode("list"); }}
          />
        </div>
      )}
    </div>
  );
}
