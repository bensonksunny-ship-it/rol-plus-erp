"use client";

// Syllabus → General → "+ Create Syllabus" (and ✎ Edit on a saved one). Name a
// syllabus, add lessons, and type or paste topics (from Word or Excel) into an
// SL No | Topics table per lesson. Saved to the syllabus library of the active
// wing — not tied to any centre or student; it's linked to a student later
// (LinkSyllabusModal). Both wings.

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { parsePastedTopics, isMultiTopicPaste } from "@/lib/pasteTopics";
import {
  createSyllabus, updateSyllabus,
  type SavedSyllabus, type SyllabusLessonDef, type SyllabusScope,
} from "@/services/syllabus/syllabusLibrary.service";
import type { Role, Wing } from "@/types";
import { WING_LABELS } from "@/config/constants";
import type { LessonItemType } from "@/types/lesson";

// ─── Draft shape ──────────────────────────────────────────────────────────────

interface TopicRow   { key: string; sl: string; topic: string }
interface LessonDraft {
  key:    string;
  number: string;
  title:  string;
  type:   LessonItemType;     // always "concept" — a plain syllabus has no item kinds
  rows:   TopicRow[];
}

let seq = 0;
const k = () => `k${++seq}`;
const blankRow    = (): TopicRow => ({ key: k(), sl: "", topic: "" });
const blankLesson = (n: number): LessonDraft =>
  ({ key: k(), number: String(n), title: "", type: "concept", rows: [blankRow(), blankRow(), blankRow()] });
const toDraft = (l: SyllabusLessonDef): LessonDraft => ({
  key: k(), number: String(l.number), title: l.title, type: l.type,
  rows: [...l.topics.map(t => ({ key: k(), sl: String(t.sl), topic: t.topic })), blankRow()],
});


export default function CreateSyllabusModal({
  wing, userId, role, initial, onClose, onSaved,
}: {
  wing:     string;
  userId:   string;
  role:     Role;
  /** A saved syllabus to edit; omitted → create a new one. */
  initial?: SavedSyllabus;
  onClose:  () => void;
  onSaved:  (name: string, created: boolean) => void;
}) {
  const editing = !!initial;
  const [name, setName]       = useState(initial?.name ?? "");
  // Wing scope: new syllabi default to this wing only; editing keeps the saved scope.
  const ownWing               = initial?.wing ?? wing;
  const [scope, setScope]     = useState<SyllabusScope>(initial?.scope ?? "wing");
  const [lessons, setLessons] = useState<LessonDraft[]>(() =>
    initial?.lessons.length ? [...initial.lessons].sort((a, b) => a.number - b.number).map(toDraft) : [blankLesson(1)]);
  const [saving, setSaving]   = useState(false);
  const [errors, setErrors]   = useState<string[]>([]);
  const [confirmClose, setConfirmClose] = useState(false);
  const [pristine]            = useState(() => JSON.stringify({ name, scope, lessons: lessons.map(l => [l.number, l.title, l.type, l.rows.map(r => [r.sl, r.topic])]) }));
  const bodyRef = useRef<HTMLDivElement>(null);

  // ── Editing helpers ─────────────────────────────────────────────────────────
  const dirty = JSON.stringify({ name, scope, lessons: lessons.map(l => [l.number, l.title, l.type, l.rows.map(r => [r.sl, r.topic])]) }) !== pristine;
  const patchLesson = (key: string, p: Partial<LessonDraft>) =>
    setLessons(ls => ls.map(l => (l.key === key ? { ...l, ...p } : l)));
  const patchRows = (key: string, fn: (rows: TopicRow[]) => TopicRow[]) =>
    setLessons(ls => ls.map(l => (l.key === key ? { ...l, rows: fn(l.rows) } : l)));
  const focusTopic = (rowKey: string) =>
    requestAnimationFrame(() => bodyRef.current?.querySelector<HTMLInputElement>(`[data-topic="${rowKey}"]`)?.focus());

  function addLesson() {
    setLessons(ls => {
      const used = ls.map(l => Number(l.number)).filter(Number.isFinite);
      return [...ls, blankLesson(Math.max(0, ...used) + 1)];
    });
    requestAnimationFrame(() => bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight, behavior: "smooth" }));
  }

  function onTopicPaste(lessonKey: string, rowIdx: number, e: React.ClipboardEvent<HTMLInputElement>) {
    const text = e.clipboardData.getData("text/plain");
    if (!isMultiTopicPaste(text)) return;               // one plain topic → normal paste
    const parsed = parsePastedTopics(text);
    if (parsed.length === 0) return;
    e.preventDefault();
    const incoming = parsed.map(p => ({ key: k(), sl: p.sl != null ? String(p.sl) : "", topic: p.topic }));
    patchRows(lessonKey, rows => {
      const next = [...rows];
      const replaceCurrent = !next[rowIdx]?.topic.trim();
      next.splice(rowIdx + (replaceCurrent ? 0 : 1), replaceCurrent ? 1 : 0, ...incoming);
      // Drop empty filler rows left below the pasted block.
      while (next.length > 1 && !next[next.length - 1].topic.trim() && !next[next.length - 1].sl) next.pop();
      return [...next, blankRow()];
    });
    setErrors([]);
  }

  function onTopicKey(lessonKey: string, rows: TopicRow[], idx: number, e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      const nr = blankRow();
      patchRows(lessonKey, rs => { const n = [...rs]; n.splice(idx + 1, 0, nr); return n; });
      focusTopic(nr.key);
    } else if (e.key === "Backspace" && !rows[idx].topic && rows.length > 1) {
      e.preventDefault();
      patchRows(lessonKey, rs => rs.filter((_, i) => i !== idx));
      focusTopic(rows[Math.max(0, idx - 1)].key);
    }
  }

  const renumber = (lessonKey: string) => patchRows(lessonKey, rs => rs.map(r => ({ ...r, sl: "" })));

  // ── Validation + save ───────────────────────────────────────────────────────
  const counts = useMemo(() => ({
    lessons: lessons.filter(l => l.rows.some(r => r.topic.trim())).length,
    topics:  lessons.reduce((n, l) => n + l.rows.filter(r => r.topic.trim()).length, 0),
  }), [lessons]);

  function build(): { defs: SyllabusLessonDef[]; problems: string[] } {
    const problems: string[] = [];
    const defs: SyllabusLessonDef[] = [];
    if (!name.trim()) problems.push("Give the syllabus a name.");
    const seen = new Set<number>();
    const used = lessons.filter(l => l.title.trim() || l.rows.some(r => r.topic.trim()));
    if (used.length === 0) problems.push("Add at least one lesson with topics.");
    used.forEach((l, i) => {
      const label = l.title.trim() ? `"${l.title.trim()}"` : `Lesson ${l.number || i + 1}`;
      const num = Number(l.number);
      if (!Number.isInteger(num) || num < 1) problems.push(`${label}: lesson number must be 1 or more.`);
      else if (seen.has(num)) problems.push(`Lesson number ${num} is used twice.`);
      seen.add(num);
      if (!l.title.trim()) problems.push(`Lesson ${l.number || i + 1}: add a lesson title.`);
      const topics = l.rows
        .map((r, idx) => ({ topic: r.topic.trim(), idx, order: r.sl.trim() ? Number(r.sl) : idx + 1 }))
        .filter(r => r.topic);
      if (topics.length === 0) problems.push(`${label}: add at least one topic.`);
      topics.sort((a, b) => a.order - b.order || a.idx - b.idx);
      defs.push({ number: num, title: l.title.trim(), type: l.type, topics: topics.map(t => ({ sl: t.order, topic: t.topic })) });
    });
    return { defs: defs.sort((a, b) => a.number - b.number), problems };
  }

  async function save() {
    const { defs, problems } = build();
    if (problems.length) { setErrors(problems); return; }
    setSaving(true); setErrors([]);
    try {
      const input = { name: name.trim(), wing: ownWing, scope, lessons: defs };
      if (initial) await updateSyllabus(initial.id, input, userId, role);
      else         await createSyllabus(input, userId, role);
      onSaved(input.name, !editing);
      onClose();
    } catch (err) {
      setErrors([err instanceof Error ? err.message : String(err)]);
    } finally {
      setSaving(false);
    }
  }

  // ── Close (guarded when there's unsaved work) ──────────────────────────────
  const tryClose = () => { if (dirty && !confirmClose) { setConfirmClose(true); return; } onClose(); };
  const tryCloseRef = useRef(tryClose);
  tryCloseRef.current = tryClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") tryCloseRef.current(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => { if (confirmClose) { const t = setTimeout(() => setConfirmClose(false), 4000); return () => clearTimeout(t); } }, [confirmClose]);

  // ── Render ──────────────────────────────────────────────────────────────────
  return createPortal(
    <div style={c.backdrop} onMouseDown={e => { if (e.target === e.currentTarget) tryClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={editing ? "Edit Syllabus" : "Create Syllabus"} style={c.dialog}>
        <div style={c.header}>
          <div>
            <div style={c.kicker}>📖 Syllabus</div>
            <div style={c.title}>{editing ? "Edit Syllabus" : "Create Syllabus"}</div>
          </div>
          <button type="button" onClick={tryClose} style={c.x} aria-label="Close">✕</button>
        </div>

        <div ref={bodyRef} style={c.body}>
          <section style={c.section}>
            <label style={c.label} htmlFor="syl-name">Syllabus Name</label>
            <input id="syl-name" autoFocus value={name} onChange={e => setName(e.target.value)}
              placeholder="e.g. Keyboard — Term 1" style={{ ...c.input, fontSize: 16, fontWeight: 600 }} />
            {editing && initial!.linkedStudentIds.length > 0 && (
              <div style={c.hint}>
                Linked to {initial!.linkedStudentIds.length} student{initial!.linkedStudentIds.length > 1 ? "s" : ""}. Changes here apply to students you link from now on; lessons already linked stay as they are.
              </div>
            )}
          </section>

          <section style={c.section}>
            <div style={c.label}>Wing Scope</div>
            <div role="radiogroup" aria-label="Wing scope" style={{ display: "inline-flex", gap: 4, padding: 4, borderRadius: 12, background: "#f1f5f9", border: "1px solid #e2e8f0" }}>
              {([
                { v: "wing" as const, label: `${WING_LABELS[ownWing as Wing] ?? "This wing"} only`, icon: "🏠" },
                { v: "both" as const, label: "Both Wings", icon: "🌐" },
              ]).map(o => {
                const on = scope === o.v;
                return (
                  <button key={o.v} type="button" role="radio" aria-checked={on} onClick={() => setScope(o.v)}
                    style={{
                      border: "none", borderRadius: 9, padding: "8px 16px", fontSize: 13.5, fontWeight: 700, cursor: "pointer",
                      background: on ? (o.v === "both" ? "linear-gradient(135deg,#0891b2,#2563eb)" : "linear-gradient(135deg,#4f46e5,#7c3aed)") : "transparent",
                      color: on ? "#fff" : "#475569", boxShadow: on ? "0 3px 10px rgba(79,70,229,0.25)" : "none",
                    }}>
                    {o.icon} {o.label}
                  </button>
                );
              })}
            </div>
          </section>

          {lessons.map(l => (
            <section key={l.key} style={c.lesson}>
              <div style={c.lessonHead}>
                <label style={c.lessonNo}>
                  <span style={{ fontSize: 11, fontWeight: 700, color: "#6366f1" }}>LESSON</span>
                  <input value={l.number} inputMode="numeric" aria-label="Lesson number"
                    onChange={e => patchLesson(l.key, { number: e.target.value.replace(/[^\d]/g, "") })}
                    style={{ ...c.input, width: 56, textAlign: "center", fontWeight: 800, padding: "8px 6px" }} />
                </label>
                <input value={l.title} onChange={e => patchLesson(l.key, { title: e.target.value })}
                  placeholder="Lesson title, e.g. Getting to know the keyboard" style={{ ...c.input, flex: 1, minWidth: 200, fontWeight: 600 }} />
                {lessons.length > 1 && (
                  <button type="button" onClick={() => setLessons(ls => ls.filter(x => x.key !== l.key))} style={c.ghostDanger} title="Remove this lesson">Remove</button>
                )}
              </div>

              <div style={c.table}>
                <div style={c.thead}>
                  <span>SL No</span>
                  <span style={{ display: "flex", justifyContent: "space-between" }}>
                    Topics
                    {l.rows.some(r => r.sl) && <button type="button" onClick={() => renumber(l.key)} style={c.linkBtn}>Renumber 1, 2, 3…</button>}
                  </span>
                  <span />
                </div>
                {l.rows.map((r, ri) => (
                  <div key={r.key} style={c.tr}>
                    <input value={r.sl} placeholder={String(ri + 1)} inputMode="numeric" aria-label="SL No"
                      onChange={e => patchRows(l.key, rs => rs.map(x => (x.key === r.key ? { ...x, sl: e.target.value.replace(/[^\d]/g, "") } : x)))}
                      style={c.slInput} />
                    <input data-topic={r.key} value={r.topic} aria-label="Topic"
                      placeholder={ri === 0 ? "Type a topic, or paste a list from Word / Excel" : ""}
                      onChange={e => patchRows(l.key, rs => rs.map(x => (x.key === r.key ? { ...x, topic: e.target.value } : x)))}
                      onPaste={e => onTopicPaste(l.key, ri, e)}
                      onKeyDown={e => onTopicKey(l.key, l.rows, ri, e)}
                      style={c.topicInput} />
                    <button type="button" aria-label="Remove topic" tabIndex={-1}
                      onClick={() => patchRows(l.key, rs => (rs.length > 1 ? rs.filter(x => x.key !== r.key) : [blankRow()]))}
                      style={c.rowX}>✕</button>
                  </div>
                ))}
              </div>
              <button type="button" onClick={() => { const nr = blankRow(); patchRows(l.key, rs => [...rs, nr]); focusTopic(nr.key); }} style={c.addRow}>
                + Add topic
              </button>
            </section>
          ))}

          <button type="button" onClick={addLesson} style={c.addLesson}>+ Add Lesson</button>
        </div>

        <div style={c.footer}>
          {errors.length > 0 && (
            <div style={c.errors} role="alert">
              {errors.slice(0, 6).map((e, i) => <div key={i}>• {e}</div>)}
              {errors.length > 6 && <div>…and {errors.length - 6} more</div>}
            </div>
          )}
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <span style={{ fontSize: 13, color: "#475569", fontWeight: 600 }}>
              {counts.lessons} lesson{counts.lessons !== 1 ? "s" : ""} · {counts.topics} topic{counts.topics !== 1 ? "s" : ""}
            </span>
            <span style={{ flex: 1 }} />
            <button type="button" onClick={tryClose} style={{ ...c.cancel, ...(confirmClose ? { color: "#dc2626", borderColor: "#fecaca", background: "#fef2f2" } : {}) }}>
              {confirmClose ? "Discard changes?" : "Cancel"}
            </button>
            <button type="button" onClick={save} disabled={saving} style={{ ...c.primary, ...(saving ? { opacity: 0.6, cursor: "not-allowed" } : {}) }}>
              {saving ? "Saving…" : editing ? "✓ Save Changes" : "✓ Create Syllabus"}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────

const c: Record<string, React.CSSProperties> = {
  backdrop:  { position: "fixed", inset: 0, background: "rgba(15,23,42,0.55)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center", padding: 16 },
  dialog:    { background: "#fff", color: "#0f172a", width: "min(960px, 100%)", maxHeight: "92vh", borderRadius: 16, display: "flex", flexDirection: "column", boxShadow: "0 24px 60px rgba(0,0,0,0.25)", overflow: "hidden" },
  header:    { display: "flex", justifyContent: "space-between", alignItems: "center", padding: "18px 24px", background: "linear-gradient(135deg,#4f46e5,#7c3aed)", color: "#fff" },
  kicker:    { fontSize: 11, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", opacity: 0.85 },
  title:     { fontSize: 20, fontWeight: 800 },
  x:         { background: "rgba(255,255,255,0.18)", border: "none", color: "#fff", width: 34, height: 34, borderRadius: 8, fontSize: 15, cursor: "pointer" },
  body:      { padding: "20px 24px", overflowY: "auto", flex: 1 },
  section:   { marginBottom: 18 },
  label:     { display: "block", fontSize: 11, fontWeight: 700, color: "#64748b", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 6 },
  input:     { border: "1px solid #cbd5e1", borderRadius: 8, padding: "10px 12px", fontSize: 14, width: "100%", boxSizing: "border-box", background: "#fff", color: "#0f172a", outline: "none" },
  select:    { border: "1px solid #cbd5e1", borderRadius: 8, padding: "9px 10px", fontSize: 14, background: "#fff", color: "#0f172a" },
  chip:      { border: "1px solid #e2e8f0", background: "#f8fafc", color: "#334155", borderRadius: 999, padding: "7px 14px", fontSize: 13, fontWeight: 600, cursor: "pointer" },
  chipOn:    { border: "2px solid #4f46e5", background: "#eef2ff", color: "#3730a3", padding: "6px 13px" },
  hint:      { marginTop: 8, fontSize: 12.5, color: "#64748b" },
  lesson:    { border: "1px solid #e2e8f0", borderRadius: 12, padding: 14, marginBottom: 14, background: "#fcfcff" },
  lessonHead:{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 12 },
  lessonNo:  { display: "flex", flexDirection: "column", alignItems: "center", gap: 2 },
  table:     { border: "1px solid #e2e8f0", borderRadius: 10, overflow: "hidden", background: "#fff" },
  thead:     { display: "grid", gridTemplateColumns: "80px 1fr 36px", background: "#f1f5f9", fontSize: 11.5, fontWeight: 800, color: "#475569", textTransform: "uppercase", letterSpacing: "0.05em", padding: "8px 10px", gap: 8 },
  tr:        { display: "grid", gridTemplateColumns: "80px 1fr 36px", borderTop: "1px solid #f1f5f9", alignItems: "center", gap: 8, padding: "2px 10px" },
  slInput:   { border: "1px solid transparent", borderRadius: 6, padding: "8px 6px", fontSize: 14, textAlign: "center", fontWeight: 700, color: "#334155", background: "#f8fafc", width: "100%", boxSizing: "border-box" },
  topicInput:{ border: "1px solid transparent", borderRadius: 6, padding: "9px 8px", fontSize: 14, width: "100%", boxSizing: "border-box", background: "transparent", color: "#0f172a" },
  rowX:      { border: "none", background: "transparent", color: "#94a3b8", cursor: "pointer", fontSize: 13 },
  linkBtn:   { border: "none", background: "transparent", color: "#4f46e5", fontSize: 11.5, fontWeight: 700, cursor: "pointer", textTransform: "none", letterSpacing: 0 },
  addRow:    { marginTop: 8, border: "none", background: "transparent", color: "#4f46e5", fontSize: 13, fontWeight: 700, cursor: "pointer", padding: "4px 2px" },
  addLesson: { width: "100%", border: "2px dashed #c7d2fe", background: "#f5f7ff", color: "#4338ca", borderRadius: 12, padding: "12px", fontSize: 14, fontWeight: 800, cursor: "pointer" },
  ghostDanger:{ border: "1px solid #fecaca", background: "#fff", color: "#dc2626", borderRadius: 8, padding: "7px 12px", fontSize: 12.5, fontWeight: 600, cursor: "pointer" },
  footer:    { borderTop: "1px solid #e2e8f0", padding: "14px 24px", background: "#f8fafc" },
  errors:    { background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: 8, padding: "8px 12px", fontSize: 13, marginBottom: 10, lineHeight: 1.5 },
  cancel:    { border: "1px solid #cbd5e1", background: "#fff", color: "#334155", borderRadius: 8, padding: "10px 18px", fontSize: 14, fontWeight: 600, cursor: "pointer" },
  primary:   { border: "none", background: "linear-gradient(135deg,#4f46e5,#7c3aed)", color: "#fff", borderRadius: 8, padding: "10px 22px", fontSize: 14, fontWeight: 800, cursor: "pointer" },
};
