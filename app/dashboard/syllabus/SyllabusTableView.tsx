"use client";

// Syllabus → card → "View": the whole syllabus as one spacious, colourful
// table in a large pop-up — SL No | Lesson | Topic, a navy header bar, one
// tinted banner per lesson, roomy rows with alternating/hover tints. Both wings.

import { useEffect } from "react";
import { createPortal } from "react-dom";
import type { SavedSyllabus } from "@/services/syllabus/syllabusLibrary.service";
import { WING_LABELS } from "@/config/constants";
import type { Wing } from "@/types";

/** Lesson banner tints, cycled per lesson. */
const LESSON_TINTS = [
  { bg: "#eef2ff", bar: "#6366f1", fg: "#3730a3" },
  { bg: "#ecfeff", bar: "#06b6d4", fg: "#155e75" },
  { bg: "#fdf2f8", bar: "#ec4899", fg: "#9d174d" },
  { bg: "#fffbeb", bar: "#f59e0b", fg: "#92400e" },
  { bg: "#ecfdf5", bar: "#10b981", fg: "#065f46" },
  { bg: "#f5f3ff", bar: "#8b5cf6", fg: "#5b21b6" },
];

export default function SyllabusTableView({
  syllabus, accent, canManage, onClose, onEdit,
}: {
  syllabus:  SavedSyllabus;
  /** The card's accent gradient, reused on the pop-up header. */
  accent:    string;
  canManage: boolean;
  onClose:   () => void;
  onEdit:    () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [onClose]);

  const lessons = [...syllabus.lessons].sort((a, b) => a.number - b.number);
  const topics  = lessons.reduce((n, l) => n + l.topics.length, 0);
  const linked  = syllabus.linkedStudentIds.length;

  return createPortal(
    <div style={v.backdrop} onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
      <style>{`
        .syl-row:nth-child(even) td { background: #f8faff; }
        .syl-row:hover td { background: #eef2ff; }
      `}</style>
      <div role="dialog" aria-modal="true" aria-label={syllabus.name} style={v.dialog}>
        <div style={{ ...v.header, background: accent }}>
          <div style={{ minWidth: 0 }}>
            <div style={v.kicker}>📖 Syllabus</div>
            <div style={v.title}>{syllabus.name}</div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
              <span style={v.chip}>{lessons.length} lesson{lessons.length !== 1 ? "s" : ""}</span>
              <span style={v.chip}>{topics} topic{topics !== 1 ? "s" : ""}</span>
              <span style={v.chip}>{syllabus.scope === "both" ? "🌐 Both Wings" : `🏠 ${WING_LABELS[syllabus.wing as Wing] ?? "This wing"}`}</span>
              {linked > 0 && <span style={v.chip}>🔗 {linked} student{linked > 1 ? "s" : ""}</span>}
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "flex-start", flexShrink: 0 }}>
            {canManage && <>
              <button type="button" onClick={onEdit} style={v.hBtn}>✎ Edit</button>
            </>}
            <button type="button" onClick={onClose} style={v.x} aria-label="Close">✕</button>
          </div>
        </div>

        <div style={v.body}>
          <table style={v.table}>
            <colgroup>
              <col style={{ width: 110 }} />
              <col style={{ width: "28%" }} />
              <col />
            </colgroup>
            <thead>
              <tr>
                <th style={{ ...v.th, textAlign: "center" }}>SL No</th>
                <th style={v.th}>Lesson</th>
                <th style={v.th}>Topic</th>
              </tr>
            </thead>
            {lessons.map((l, li) => {
              const t = LESSON_TINTS[li % LESSON_TINTS.length];
              return (
                <tbody key={l.number}>
                  <tr>
                    <td colSpan={3} style={{ ...v.banner, background: t.bg, borderLeft: `6px solid ${t.bar}`, color: t.fg }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                        <span style={{ ...v.lessonBadge, background: t.bar }}>Lesson {l.number}</span>
                        <span style={{ fontWeight: 800, fontSize: 16 }}>{l.title}</span>
                        <span style={{ marginLeft: "auto", fontSize: 12.5, fontWeight: 700, opacity: 0.8 }}>
                          {l.topics.length} topic{l.topics.length !== 1 ? "s" : ""}
                        </span>
                      </div>
                    </td>
                  </tr>
                  {l.topics.map((tp, ti) => (
                    <tr key={`${tp.sl}-${ti}`} className="syl-row">
                      <td style={{ ...v.td, textAlign: "center" }}>
                        <span style={{ ...v.sl, color: t.fg, background: t.bg }}>{tp.sl}</span>
                      </td>
                      <td style={{ ...v.td, color: "#64748b", fontWeight: 600 }}>{l.title}</td>
                      <td style={{ ...v.td, color: "#0f172a", fontWeight: 500 }}>{tp.topic}</td>
                    </tr>
                  ))}
                </tbody>
              );
            })}
          </table>
          {lessons.length === 0 && <div style={{ padding: 40, textAlign: "center", color: "#64748b" }}>This syllabus has no lessons yet.</div>}
        </div>
      </div>
    </div>,
    document.body,
  );
}

const v: Record<string, React.CSSProperties> = {
  backdrop:   { position: "fixed", inset: 0, background: "rgba(15,23,42,0.6)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 },
  dialog:     { background: "#fff", width: "min(1180px, 100%)", height: "min(92vh, 100%)", borderRadius: 18, display: "flex", flexDirection: "column", overflow: "hidden", boxShadow: "0 30px 80px rgba(0,0,0,0.3)" },
  header:     { display: "flex", justifyContent: "space-between", gap: 16, padding: "22px 28px", color: "#fff" },
  kicker:     { fontSize: 11, fontWeight: 800, letterSpacing: "0.1em", textTransform: "uppercase", opacity: 0.85 },
  title:      { fontSize: 24, fontWeight: 900, letterSpacing: "-0.01em", marginTop: 2 },
  chip:       { background: "rgba(255,255,255,0.2)", border: "1px solid rgba(255,255,255,0.35)", borderRadius: 999, padding: "4px 12px", fontSize: 12.5, fontWeight: 700 },
  hBtn:       { background: "rgba(255,255,255,0.16)", border: "1px solid rgba(255,255,255,0.5)", color: "#fff", borderRadius: 9, padding: "9px 14px", fontSize: 13, fontWeight: 700, cursor: "pointer" },
  hBtnSolid:  { background: "#fff", border: "none", color: "#312e81", borderRadius: 9, padding: "9px 14px", fontSize: 13, fontWeight: 800, cursor: "pointer" },
  x:          { background: "rgba(255,255,255,0.18)", border: "none", color: "#fff", width: 38, height: 38, borderRadius: 9, fontSize: 16, cursor: "pointer" },
  body:       { flex: 1, overflow: "auto", padding: "0 0 24px" },
  table:      { width: "100%", borderCollapse: "collapse", fontSize: 15 },
  th:         { position: "sticky", top: 0, zIndex: 1, background: "linear-gradient(90deg,#1e1b4b,#312e81)", color: "#fde68a", textAlign: "left", padding: "15px 20px", fontSize: 12.5, fontWeight: 800, letterSpacing: "0.08em", textTransform: "uppercase" },
  banner:     { padding: "14px 20px" },
  lessonBadge:{ color: "#fff", borderRadius: 999, padding: "4px 12px", fontSize: 12, fontWeight: 800, letterSpacing: "0.03em" },
  td:         { padding: "14px 20px", borderBottom: "1px solid #eef2f7", verticalAlign: "top", lineHeight: 1.55, background: "#fff", transition: "background 120ms" },
  sl:         { display: "inline-block", minWidth: 32, padding: "3px 8px", borderRadius: 8, fontWeight: 800, fontSize: 13.5 },
};
