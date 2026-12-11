"use client";

// Enquiries tab on /dashboard/admissions — quick prospect leads (from staff or
// the parent QR code) with Mark contacted / Convert to admission actions.
// The list is a live Firestore subscription, so "Online Lead" submissions from
// the public /enquiry page show up under Open as soon as a parent sends one.

import { useEffect, useMemo, useState } from "react";
import EnquiryForm from "@/components/enquiry/EnquiryForm";
import {
  subscribeEnquiries, markEnquiryContacted, restoreAdmissionFromEnquiry, recordEnquiryFollowUp,
  type Enquiry, type EnquiryStatus,
} from "@/services/enquiry/enquiry.service";
import { useAuth } from "@/hooks/useAuth";
import { formatPhone } from "@/lib/enquiry";
import { monthLabel, monthOf } from "@/components/admissions/AdmissionsSummaryStrip";

/** Monthly Summary "New Enquiries" card: leads created in `month` ("2026-11"). */
export interface EnquiryMonthFilter { month: string; onClear: () => void }

const ACCENT = "#d97706";

const STATUS_STYLE: Record<EnquiryStatus, { label: string; color: string; bg: string }> = {
  new:       { label: "New",       color: "#b45309", bg: "#fef3c7" },
  follow_up: { label: "Pending Follow-up", color: "#be123c", bg: "#ffe4e6" },
  contacted: { label: "Contacted", color: "#1d4ed8", bg: "#dbeafe" },
  converted: { label: "Converted", color: "#15803d", bg: "#dcfce7" },
};

/** When it was filled in: the application's date for leads moved from Admissions, else the enquiry's. Sorting + month grouping use this. */
function filledOn(e: Enquiry): string {
  return (e.source === "admission" && e.applicationDate) ? e.applicationDate : e.createdAt;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function fmtDate(iso: string): string {
  const d = new Date(iso);
  return isNaN(d.getTime()) ? "" : `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

const pill = (active: boolean): React.CSSProperties => ({
  padding: "6px 13px", borderRadius: 999, fontSize: 12, fontWeight: 700, cursor: "pointer",
  fontFamily: "inherit", border: active ? `1.5px solid ${ACCENT}` : "1px solid #e5e7eb",
  background: active ? "#fef9ee" : "#fff", color: active ? "#92400e" : "#6b7280",
});
const actionBtn: React.CSSProperties = {
  padding: "7px 12px", borderRadius: 9, fontSize: 12, fontWeight: 700, cursor: "pointer",
  fontFamily: "inherit", display: "inline-flex", alignItems: "center", gap: 5,
};

export function EnquiriesPanel({ wing, onConvert, onShowQr, showFormInitially = false, canRestore = false, inModal = false, monthFilter = null }: {
  wing: string;
  /** Same rule as the summary card: non-application leads created that month. */
  monthFilter?: EnquiryMonthFilter | null;
  /** Inside the centred popup: controls stay pinned, only the lead list scrolls. */
  inModal?: boolean;
  /** Wing leaders: may restore an application that was moved here. */
  canRestore?: boolean;
  /** Hand the lead to the full admission form. */
  onConvert: (enquiry: Enquiry) => void;
  /** Opens the parent QR modal on the Quick Enquiry code. */
  onShowQr?: () => void;
  showFormInitially?: boolean;
}) {
  const [items, setItems]       = useState<Enquiry[]>([]);
  const [loading, setLoading]   = useState(true);
  const [err, setErr]           = useState("");
  const [filter, setFilter]     = useState<EnquiryStatus | "open" | "all">(monthFilter ? "all" : "open");
  const [showForm, setShowForm] = useState(showFormInitially);
  const [busyId, setBusyId]     = useState<string | null>(null);
  const [flash, setFlash]       = useState("");
  // Enquiry whose details are open in the pop-up (list rows show name · date · place).
  const [openId, setOpenId]     = useState<string | null>(null);
  const openEnq = openId ? items.find(x => x.id === openId) ?? null : null;
  useEffect(() => {
    if (!openId) return;
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") { ev.stopPropagation(); setOpenId(null); } };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [openId]);

  useEffect(() => {
    setLoading(true);
    setErr("");
    return subscribeEnquiries(
      wing,
      list => { setItems(list); setLoading(false); },
      e => { setErr(e.message || "Could not load enquiries."); setLoading(false); },
    );
  }, [wing]);

  const month = monthFilter?.month ?? "";
  const base = useMemo(() => month
    ? items.filter(e => e.source !== "admission" && monthOf(e.createdAt) === month)
    : items, [items, month]);

  const counts = useMemo(() => ({
    new:       base.filter(e => e.status === "new").length,
    follow_up: base.filter(e => e.status === "follow_up").length,
    contacted: base.filter(e => e.status === "contacted").length,
    converted: base.filter(e => e.status === "converted").length,
  }), [base]);

  const shown = useMemo(() => base.filter(e =>
    filter === "all" ? true : filter === "open" ? e.status !== "converted" : e.status === filter,
  ).sort((a, b) => String(filledOn(b)).localeCompare(String(filledOn(a)))), [base, filter]);   // newest filled first

  // Call / follow-up from the enquiry pop-up: counted + dated on the enquiry.
  const { user: me } = useAuth();
  async function handleFollowUp(e: Enquiry, kind: "call" | "other") {
    try {
      const entry = await recordEnquiryFollowUp(e, kind, { uid: me?.uid ?? "", name: me?.displayName ?? null });
      setItems(list => list.map(x => x.id === e.id ? {
        ...x, followUps: [...(x.followUps ?? []), entry], followUpCount: (x.followUpCount ?? 0) + 1, lastFollowUpAt: entry.at,
        ...(x.status === "new" || x.status === "follow_up" ? { status: "contacted" as const, contactedAt: entry.at } : {}),
      } : x));
    } catch (er) {
      setErr(er instanceof Error ? er.message : "Could not record the follow-up.");
    }
  }

  async function handleContacted(e: Enquiry) {
    setBusyId(e.id);
    try {
      await markEnquiryContacted(e.id);
      setItems(list => list.map(x => x.id === e.id ? { ...x, status: "contacted", contactedAt: new Date().toISOString() } : x));
    } catch (er) {
      setErr(er instanceof Error ? er.message : "Could not update the enquiry.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleRestore(e: Enquiry) {
    setBusyId(e.id);
    setErr("");
    try {
      await restoreAdmissionFromEnquiry(e.id);
      setFlash(`${e.studentName}'s application is back in Admissions with all its data.`);
      setTimeout(() => setFlash(""), 4000);
    } catch (er) {
      setErr(er instanceof Error ? er.message : "Could not restore the application.");
    } finally {
      setBusyId(null);
    }
  }

  const controls = (
    <>
      {/* Quick enquiry form */}
      <div style={{ background: "#fff", border: "1px solid rgba(0,0,0,0.07)", borderRadius: 18, padding: showForm ? 22 : "14px 20px", marginBottom: inModal ? 12 : 16 }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
          <div>
            <div style={{ fontSize: 15, fontWeight: 800, color: "#111" }}>Quick enquiry</div>
            <div style={{ fontSize: 12, color: "#6b7280", marginTop: 2 }}>Capture a lead in seconds — convert it to a full admission later.</div>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {onShowQr && (
              <button onClick={onShowQr} style={{ ...actionBtn, background: "#fff", color: "#b45309", border: "1.5px solid #fcd34d", padding: "9px 14px" }}>
                <span aria-hidden>📱</span> Enquiry QR code
              </button>
            )}
            <button onClick={() => setShowForm(v => !v)} style={{ ...actionBtn, background: showForm ? "#f3f4f6" : ACCENT, color: showForm ? "#374151" : "#fff", border: "none", padding: "9px 16px" }}>
              {showForm ? "Hide form" : "+ New enquiry"}
            </button>
          </div>
        </div>
        {showForm && (
          <div style={{ marginTop: 18 }}>
            <EnquiryForm wing={wing} source="staff" onCreated={() => {
              setFlash("Enquiry saved.");
              setTimeout(() => setFlash(""), 2500);
            }} />
          </div>
        )}
        {flash && <div style={{ marginTop: 10, fontSize: 13, color: "#15803d", fontWeight: 600 }}>✓ {flash}</div>}
      </div>

      {monthFilter && (
        <div role="status" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", marginBottom: 10, padding: "8px 12px 8px 14px", borderRadius: 12, background: "#eef2ff", border: "1px solid #c7d2fe", color: "#3730a3", fontSize: 13 }}>
          <span aria-hidden>📇</span>
          <span>Filtered: <b>New enquiries</b> in <b>{monthLabel(monthFilter.month)}</b><span style={{ opacity: 0.75 }}> · {base.length}</span></span>
          <button type="button" onClick={() => { setFilter("open"); monthFilter.onClear(); }}
            style={{ marginLeft: "auto", padding: "5px 12px", borderRadius: 999, border: "1px solid currentColor", background: "#fff", color: "inherit", fontSize: 12, fontWeight: 700, cursor: "pointer", fontFamily: "inherit" }}>
            ✕ Clear filter
          </button>
        </div>
      )}
      {/* Filters */}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: inModal ? 0 : 12 }}>
        <button style={pill(filter === "open")} onClick={() => setFilter("open")}>Open ({counts.new + counts.follow_up + counts.contacted})</button>
        <button style={pill(filter === "new")} onClick={() => setFilter("new")}>New ({counts.new})</button>
        {counts.follow_up > 0 && (
          <button style={pill(filter === "follow_up")} onClick={() => setFilter("follow_up")}>Follow-up ({counts.follow_up})</button>
        )}
        <button style={pill(filter === "contacted")} onClick={() => setFilter("contacted")}>Contacted ({counts.contacted})</button>
        <button style={pill(filter === "converted")} onClick={() => setFilter("converted")}>Converted ({counts.converted})</button>
        <button style={pill(filter === "all")} onClick={() => setFilter("all")}>All ({base.length})</button>
      </div>

      {err && (
        <div style={{ background: "#fef2f2", border: "1px solid #fecaca", borderRadius: 10, padding: "9px 13px", fontSize: 13, color: "#dc2626", marginBottom: inModal ? 0 : 12, marginTop: inModal ? 10 : 0 }}>{err}</div>
      )}
    </>
  );

  const list = (
    <>
      {/* Lead list */}
      {loading ? (
        <div style={{ padding: 30, textAlign: "center", fontSize: 13, color: "#9ca3af" }}>Loading enquiries…</div>
      ) : shown.length === 0 ? (
        <div style={{ padding: "36px 16px", textAlign: "center", fontSize: 13, color: "#9ca3af", background: "#fafafa", borderRadius: 14, border: "1px dashed #e5e7eb" }}>
          {month && base.length === 0 ? `No new enquiries in ${monthLabel(month)}.` : items.length === 0 ? "No enquiries yet. Add one above or share the parent QR code." : "Nothing in this filter."}
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: inModal ? 12 : 10 }}>
          {Object.entries(shown.reduce<Record<string, Enquiry[]>>((g, x) => {
            const m = monthOf(filledOn(x)) || "—";
            (g[m] ??= []).push(x);
            return g;
          }, {})).sort(([a], [b]) => b.localeCompare(a)).map(([m, list]) => (
            // Month heading, the count under it, then that month's enquiries.
            <section key={m} style={{ display: "flex", flexDirection: "column", gap: inModal ? 10 : 8, marginTop: 6 }}>
              <div style={{ padding: "2px 2px 4px" }}>
                <div style={{ fontSize: 16, fontWeight: 800, color: "#111827", letterSpacing: "-0.01em" }}>{m === "—" ? "No date" : monthLabel(m)}</div>
                <div style={{ fontSize: 12.5, color: "#6b7280", fontWeight: 600, marginTop: 2 }}>{list.length} enquir{list.length === 1 ? "y" : "ies"}</div>
              </div>
              {list.map(e => (
                // Name · date · place only — everything else opens in the detail pop-up.
                <button key={e.id} type="button" onClick={() => setOpenId(e.id)}
                  className="transition-shadow hover:shadow-md"
                  style={{ textAlign: "left", background: "#fff", border: "1px solid rgba(0,0,0,0.07)", borderRadius: 14, padding: inModal ? "16px 20px" : "13px 16px", display: "flex", alignItems: "center", gap: 14, cursor: "pointer", fontFamily: "inherit", width: "100%" }}>
                  <span style={{ flex: 1, minWidth: 0, fontSize: 15, fontWeight: 700, color: "#111", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{e.studentName}</span>
                  <span style={{ fontSize: 12.5, color: "#6b7280", whiteSpace: "nowrap" }}>{fmtDate(filledOn(e))}</span>
                  <span style={{ fontSize: 12.5, color: "#374151", fontWeight: 600, minWidth: 90, textAlign: "right", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 180 }}>{e.place || "—"}</span>
                </button>
              ))}
            </section>
          ))}
        </div>
      )}
      {openEnq && (() => {
        const e = openEnq;
        const st = STATUS_STYLE[e.status] ?? STATUS_STYLE.new;
        return (
          <div onClick={() => setOpenId(null)}
            style={{ position: "fixed", inset: 0, zIndex: 1300, background: "rgba(15,23,42,0.5)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}>
            <div onClick={ev => ev.stopPropagation()} style={{ width: "100%", maxWidth: 560, maxHeight: "90dvh", overflowY: "auto", borderRadius: 14, boxShadow: "0 24px 64px rgba(0,0,0,0.25)", position: "relative" }}>
              <button type="button" onClick={() => setOpenId(null)} aria-label="Close"
                style={{ position: "absolute", top: 12, right: 12, zIndex: 1, height: 30, padding: "0 10px", borderRadius: 8, border: "1px solid #e5e7eb", background: "#fff", color: "#374151", fontSize: 12.5, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
                ✕
              </button>
              <div style={{ background: "#fff", borderRadius: 14, padding: "20px 22px", display: "flex", gap: inModal ? 18 : 14, alignItems: "center", flexWrap: "wrap" }}>
                <div style={{ flex: "1 1 240px", minWidth: 0 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 15, fontWeight: 800, color: "#111" }}>{e.studentName}</span>
                    <span style={{ fontSize: 11, fontWeight: 700, color: st.color, background: st.bg, borderRadius: 999, padding: "2px 9px" }}>{st.label}</span>
                    {e.source === "admission" && (
                      <span title="Moved here from an incomplete admission application — its full record is kept"
                        style={{ fontSize: 11, fontWeight: 700, color: "#4338ca", background: "#e0e7ff", borderRadius: 999, padding: "2px 9px" }}>
                        📝 From application{e.applicationRef ? ` ${e.applicationRef}` : ""}
                      </span>
                    )}
                    {e.source === "qr" && (
                      <span title="Submitted by a parent from their phone (QR code / enquiry link)" style={{ fontSize: 11, fontWeight: 700, color: "#6d28d9", background: "#ede9fe", borderRadius: 999, padding: "2px 9px" }}>📱 Online Lead</span>
                    )}
                  </div>
                  <div style={{ fontSize: 12.5, color: "#4b5563", marginTop: 4 }}>
                    Parent: {e.parentName} · <a href={`tel:+91${e.phone}`} style={{ color: "#4f46e5", fontWeight: 600, textDecoration: "none" }}>{formatPhone(e.phone)}</a>
                  </div>
                  <div style={{ fontSize: 12, color: "#9ca3af", marginTop: 3 }}>
                    {[e.place, e.instrument || null, fmtDate(filledOn(e))].filter(Boolean).join(" · ")}
                  </div>
                  {e.source === "admission" && <MovedApplicationInfo e={e} />}
                  {/* Call from here + follow-up record (count and dates) */}
                  <div style={{ marginTop: 14, padding: "12px 14px", borderRadius: 12, background: "#f8fafc", border: "1px solid #eef2f7" }}>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <a href={`tel:+91${e.phone}`} onClick={() => { handleFollowUp(e, "call"); }}
                        style={{ display: "inline-flex", alignItems: "center", gap: 6, height: 40, padding: "0 18px", borderRadius: 10, background: "#16a34a", color: "#fff", fontSize: 14, fontWeight: 700, textDecoration: "none" }}>
                        📞 Call {formatPhone(e.phone)}
                      </a>
                      <button type="button" onClick={() => handleFollowUp(e, "other")}
                        title="Followed up another way (WhatsApp, in person…)"
                        style={{ height: 40, padding: "0 14px", borderRadius: 10, border: "1px solid #d1d5db", background: "#fff", color: "#374151", fontSize: 13, fontWeight: 600, cursor: "pointer", fontFamily: "inherit" }}>
                        + Log follow-up
                      </button>
                    </div>
                    <div style={{ fontSize: 12.5, color: "#374151", fontWeight: 700, marginTop: 10 }}>
                      Follow-ups: {e.followUpCount ?? e.followUps?.length ?? 0}
                    </div>
                    {(e.followUps ?? []).length > 0 && (
                      <ol style={{ margin: "6px 0 0", paddingLeft: 20, fontSize: 12, color: "#4b5563", lineHeight: 1.7 }}>
                        {[...(e.followUps ?? [])].sort((x, y) => y.at.localeCompare(x.at)).map((f, i) => (
                          <li key={f.at + i}>
                            {new Date(f.at).toLocaleString("en-IN", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" })}
                            {" · "}{f.kind === "call" ? "Call" : "Follow-up"}{f.byName ? ` · ${f.byName}` : ""}
                          </li>
                        ))}
                      </ol>
                    )}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  {(e.status === "new" || e.status === "follow_up") && (
                    <button disabled={busyId === e.id} onClick={() => handleContacted(e)}
                      style={{ ...actionBtn, background: "#fff", color: "#1d4ed8", border: "1px solid #bfdbfe", opacity: busyId === e.id ? 0.6 : 1 }}>
                      ☎ Mark contacted
                    </button>
                  )}
                  {e.source === "admission" && e.admissionId ? (
                    e.status !== "converted" ? (
                      canRestore ? (
                        <button disabled={busyId === e.id} onClick={() => handleRestore(e)}
                          title="Put the application back in Admissions — form, photo and screening intact"
                          style={{ ...actionBtn, background: "#4f46e5", color: "#fff", border: "none", opacity: busyId === e.id ? 0.6 : 1 }}>
                          {busyId === e.id ? "Restoring…" : "↩ Restore application"}
                        </button>
                      ) : null
                    ) : (
                      <span style={{ fontSize: 12, color: "#15803d", fontWeight: 600 }}>
                        ✓ Restored to Admissions{e.convertedAt ? ` ${fmtDate(e.convertedAt)}` : ""}
                      </span>
                    )
                  ) : e.status !== "converted" ? (
                    <button onClick={() => onConvert(e)}
                      style={{ ...actionBtn, background: ACCENT, color: "#fff", border: "none" }}>
                      Convert to admission →
                    </button>
                  ) : (
                    <span style={{ fontSize: 12, color: "#15803d", fontWeight: 600 }}>
                      ✓ Application created{e.convertedAt ? ` ${fmtDate(e.convertedAt)}` : ""}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      })()}
    </>
  );

  if (!inModal) return <div>{controls}{list}</div>;
  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      {/* Pinned: Quick enquiry + filter tabs. With the form open it can
          scroll on its own so the list never disappears. */}
      <div style={{
        flexShrink: 0, padding: "16px 24px 14px", borderBottom: "1px solid #eee",
        ...(showForm ? { maxHeight: "50vh", overflowY: "auto" as const } : {}),
      }}>
        {controls}
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: 24 }}>
        {list}
      </div>
    </div>
  );
}

/** Context for a lead moved over from an application: what was done, why it moved. */
function MovedApplicationInfo({ e }: { e: Enquiry }) {
  const a = e.applicationSummary ?? {};
  const facts = [
    a.age ? `Age ${a.age}` : null,
    a.course || (a.instruments?.length ? a.instruments.join(", ") : null),
    e.applicationDate ? `Applied ${fmtDate(e.applicationDate)}` : null,
  ].filter(Boolean).join(" · ");
  const steps: [string, boolean | undefined][] = [["Photo", a.hasPhoto], ["Screening", a.screened], ["Fee", a.feePaid]];
  return (
    <div style={{ marginTop: 8, background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 10, padding: "8px 10px", fontSize: 12, color: "#475569" }}>
      {facts && <div>{facts}</div>}
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: facts ? 5 : 0 }}>
        {steps.map(([label, done]) => (
          <span key={label} style={{ fontSize: 11, fontWeight: 700, borderRadius: 999, padding: "1px 8px", color: done ? "#15803d" : "#9ca3af", background: done ? "#dcfce7" : "#f3f4f6" }}>
            {done ? "✓" : "–"} {label}
          </span>
        ))}
      </div>
      {e.transferNote && <div style={{ marginTop: 6, color: "#334155" }}>“{e.transferNote}”</div>}
      <div style={{ marginTop: 4, fontSize: 11, color: "#94a3b8" }}>
        Moved {e.movedAt ? fmtDate(e.movedAt) : ""}{e.movedByName ? ` by ${e.movedByName}` : ""} · full application kept on file
      </div>
    </div>
  );
}

/**
 * Centred popup holding the whole enquiry workflow (form, filters, Mark
 * contacted / Convert, enquiry QR). Opened from the "Enquiries" header button
 * on /dashboard/admissions, both wings. Title, Quick enquiry buttons and the
 * filter tabs stay pinned; only the lead list scrolls. Closes on ✕, a click
 * on the backdrop, or Escape.
 */
export function EnquiriesDrawer({ wing, onClose, onConvert, onShowQr, canRestore, monthFilter = null }: {
  wing: string;
  monthFilter?: EnquiryMonthFilter | null;
  canRestore?: boolean;
  onClose: () => void;
  onConvert: (enquiry: Enquiry) => void;
  onShowQr?: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    // Keep the page behind still while the popup is open.
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [onClose]);

  return (
    <>
      <style>{`@keyframes enqFade{from{opacity:0}to{opacity:1}}@keyframes enqPop{from{opacity:0;transform:translateY(8px) scale(0.98)}to{opacity:1;transform:none}}`}</style>
      <div onClick={onClose} style={{
        position: "fixed", inset: 0, zIndex: 900, background: "rgba(0,0,0,0.4)",
        backdropFilter: "blur(4px)", WebkitBackdropFilter: "blur(4px)",
        display: "flex", alignItems: "center", justifyContent: "center", padding: 16,
        animation: "enqFade 0.2s ease",
      }}>
        <div role="dialog" aria-modal="true" aria-label="Enquiries" onClick={e => e.stopPropagation()} style={{
          width: "100%", maxWidth: 896, maxHeight: "88vh", display: "flex", flexDirection: "column",
          background: "#faf9f7", borderRadius: 16, overflow: "hidden",
          boxShadow: "0 25px 60px rgba(0,0,0,0.28)", animation: "enqPop 0.22s cubic-bezier(0.4,0,0.2,1)",
        }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "16px 24px", borderBottom: "1px solid #eee", background: "#fff", flexShrink: 0 }}>
            <div>
              <div style={{ fontSize: 18, fontWeight: 900, color: "#78350f" }}>Enquiries</div>
              <div style={{ fontSize: 12, color: "#92400e", opacity: 0.8, marginTop: 2 }}>Leads from staff and the parent QR code</div>
            </div>
            <button onClick={onClose} aria-label="Close" style={{ background: "#f3f4f6", border: "none", width: 34, height: 34, borderRadius: 999, fontSize: 16, cursor: "pointer", color: "#6b7280", lineHeight: 1 }}>✕</button>
          </div>
          <EnquiriesPanel wing={wing} onConvert={onConvert} onShowQr={onShowQr} canRestore={canRestore} inModal monthFilter={monthFilter} />
        </div>
      </div>
    </>
  );
}
