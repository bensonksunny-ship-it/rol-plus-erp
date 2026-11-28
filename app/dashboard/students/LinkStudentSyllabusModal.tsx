"use client";

// Students → student card ⋮ → "Link Syllabus": pick one or more saved syllabi
// of the student's wing and copy their lessons + topics into that student's
// lessons (same linkSyllabusToStudent the Syllabus page used). Lesson numbers
// the student already has are skipped unless "Replace" is ticked. Both wings.

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { collection, getDocs, query, where } from "firebase/firestore";
import { db } from "@/config/firebase";
import { WINGS } from "@/config/constants";
import { linkSyllabusToStudent, listSyllabi, type SavedSyllabus } from "@/services/syllabus/syllabusLibrary.service";
import type { Role } from "@/types";

export default function LinkStudentSyllabusModal({
  student, userId, role, onClose, onLinked,
}: {
  student:  { id: string; name: string; wing: string };
  userId:   string;
  role:     Role;
  onClose:  () => void;
  /** Called once per syllabus that added lessons. */
  onLinked: (syllabusName: string, created: number) => void;
}) {
  const wing = student.wing || WINGS.ROL_PLUS;
  const [library, setLibrary]   = useState<SavedSyllabus[] | null>(null);
  const [picked, setPicked]     = useState<Set<string>>(new Set());
  const [existing, setExisting] = useState<Set<number> | null>(null);
  const [overwrite, setOverwrite] = useState(false);
  const [saving, setSaving]     = useState(false);
  const [errors, setErrors]     = useState<string[]>([]);

  useEffect(() => {
    listSyllabi(wing).then(setLibrary).catch(() => setLibrary([]));
  }, [wing]);

  useEffect(() => {
    let live = true;
    getDocs(query(collection(db, "lessons"), where("studentId", "==", student.id)))
      .then(snap => live && setExisting(new Set(snap.docs.map(d => Number(d.data().lessonNumber)))))
      .catch(() => live && setExisting(new Set()));
    return () => { live = false; };
  }, [student.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !saving) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, saving]);

  const chosen  = useMemo(() => (library ?? []).filter(s => picked.has(s.id)), [library, picked]);
  const clashes = useMemo(() => {
    if (!existing) return [];
    const nums = new Set(chosen.flatMap(s => s.lessons.map(l => l.number)).filter(n => existing.has(n)));
    return Array.from(nums).sort((a, b) => a - b);
  }, [chosen, existing]);

  function toggle(id: string) {
    setErrors([]);
    setPicked(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  }

  async function link() {
    if (chosen.length === 0) { setErrors(["Pick at least one syllabus."]); return; }
    setSaving(true); setErrors([]);
    const errs: string[] = [];
    let anyAdded = false;
    for (const syl of chosen) {
      try {
        const res = await linkSyllabusToStudent(syl, student.id, userId, role, overwrite);
        if (res.created > 0) { anyAdded = true; onLinked(syl.name, res.created); }
        else if (res.errors.length === 0) errs.push(`${syl.name}: nothing added — ${student.name} already has those lesson numbers (tick "Replace" to overwrite).`);
        res.errors.forEach(e => errs.push(`${syl.name}: ${e}`));
      } catch (err) {
        errs.push(`${syl.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    setSaving(false);
    if (errs.length) setErrors(errs);
    else if (anyAdded) onClose();
  }

  return createPortal(
    <div style={l.backdrop} onMouseDown={e => { if (e.target === e.currentTarget && !saving) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={`Link syllabus to ${student.name}`} style={l.dialog}>
        <div style={l.header}>
          <div style={{ minWidth: 0 }}>
            <div style={l.kicker}>🔗 Link Syllabus</div>
            <div style={l.title}>{student.name}</div>
          </div>
          <button type="button" onClick={onClose} disabled={saving} style={l.x} aria-label="Close">✕</button>
        </div>

        <div style={l.body}>
          <div style={l.label}>Syllabi</div>
          {library === null ? (
            <div style={l.empty}>Loading syllabi…</div>
          ) : library.length === 0 ? (
            <div style={l.empty}>No saved syllabi for this wing yet. Create one on the Syllabus page first.</div>
          ) : (
            <div style={l.list}>
              {library.map(syl => {
                const on = picked.has(syl.id);
                const linked = syl.linkedStudentIds.includes(student.id);
                const topics = syl.lessons.reduce((n, x) => n + x.topics.length, 0);
                return (
                  <label key={syl.id} style={{ ...l.item, ...(on ? l.itemOn : {}) }}>
                    <input type="checkbox" checked={on} onChange={() => toggle(syl.id)} style={{ width: 16, height: 16, accentColor: "#4f46e5" }} />
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <span style={{ display: "block", fontWeight: 700, fontSize: 14 }}>{syl.name}</span>
                      <span style={{ fontSize: 12, color: "#64748b" }}>
                        {syl.lessons.length} lesson{syl.lessons.length !== 1 ? "s" : ""} · {topics} topic{topics !== 1 ? "s" : ""}
                      </span>
                    </span>
                    {linked && <span style={l.linked}>✓ Linked</span>}
                  </label>
                );
              })}
            </div>
          )}

          {chosen.length > 0 && (
            <div style={l.note}>
              {existing === null ? "Checking their lessons…"
                : clashes.length === 0
                  ? `${chosen.reduce((n, s) => n + s.lessons.length, 0)} lesson${chosen.reduce((n, s) => n + s.lessons.length, 0) !== 1 ? "s" : ""} will be added to ${student.name}.`
                  : <>
                      {student.name} already has Lesson {clashes.join(", ")}.
                      <label style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 6, color: "#b45309" }}>
                        <input type="checkbox" checked={overwrite} onChange={e => setOverwrite(e.target.checked)} />
                        Replace those{overwrite ? "" : " (otherwise they're skipped)"}
                      </label>
                    </>}
            </div>
          )}

          {errors.length > 0 && (
            <div style={l.errors} role="alert">{errors.slice(0, 6).map((e, i) => <div key={i}>• {e}</div>)}</div>
          )}
        </div>

        <div style={l.footer}>
          <button type="button" onClick={onClose} disabled={saving} style={l.cancel}>Cancel</button>
          <button type="button" onClick={link} disabled={saving || chosen.length === 0}
            style={{ ...l.primary, ...(saving || chosen.length === 0 ? { opacity: 0.55, cursor: "not-allowed" } : {}) }}>
            {saving ? "Linking…" : chosen.length > 1 ? `🔗 Link ${chosen.length} Syllabi` : "🔗 Link Syllabus"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

const l: Record<string, React.CSSProperties> = {
  backdrop: { position: "fixed", inset: 0, background: "rgba(15,23,42,0.55)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 },
  dialog:   { background: "#fff", color: "#0f172a", width: "min(520px, 100%)", maxHeight: "90vh", borderRadius: 16, display: "flex", flexDirection: "column", boxShadow: "0 24px 60px rgba(0,0,0,0.25)", overflow: "hidden" },
  header:   { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, padding: "16px 22px", background: "linear-gradient(135deg,#0ea5e9,#4f46e5)", color: "#fff" },
  kicker:   { fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", opacity: 0.85 },
  title:    { fontSize: 18, fontWeight: 800, overflowWrap: "anywhere" },
  x:        { background: "rgba(255,255,255,0.18)", border: "none", color: "#fff", width: 32, height: 32, borderRadius: 8, cursor: "pointer", flexShrink: 0 },
  body:     { padding: "18px 22px", overflowY: "auto" },
  label:    { fontSize: 11, fontWeight: 700, color: "#64748b", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 8 },
  empty:    { fontSize: 13, color: "#64748b", padding: "14px 0" },
  list:     { display: "flex", flexDirection: "column", gap: 8 },
  item:     { display: "flex", alignItems: "center", gap: 12, padding: "10px 12px", border: "1px solid #e2e8f0", borderRadius: 10, cursor: "pointer", background: "#fff" },
  itemOn:   { borderColor: "#a5b4fc", background: "#eef2ff" },
  linked:   { fontSize: 11, fontWeight: 700, color: "#15803d", background: "#dcfce7", borderRadius: 99, padding: "2px 8px", whiteSpace: "nowrap" },
  note:     { marginTop: 12, background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 8, padding: "10px 12px", fontSize: 13, color: "#334155", lineHeight: 1.5 },
  errors:   { marginTop: 12, background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: 8, padding: "8px 12px", fontSize: 13, lineHeight: 1.5 },
  footer:   { display: "flex", justifyContent: "flex-end", gap: 10, padding: "14px 22px", borderTop: "1px solid #e2e8f0", background: "#f8fafc" },
  cancel:   { border: "1px solid #cbd5e1", background: "#fff", color: "#334155", borderRadius: 8, padding: "10px 18px", fontSize: 14, fontWeight: 600, cursor: "pointer" },
  primary:  { border: "none", background: "linear-gradient(135deg,#0ea5e9,#4f46e5)", color: "#fff", borderRadius: 8, padding: "10px 20px", fontSize: 14, fontWeight: 800, cursor: "pointer" },
};
