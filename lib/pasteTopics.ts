// Topics pasted from Word or Excel → clean { sl, topic } rows for the
// Create Syllabus editor (SL No | Topics). Pure — no DOM, no React.
//
// What the clipboard's text/plain looks like:
//   • Excel: one line per row, cells split by TAB; a cell holding a line break
//     comes wrapped in double quotes ("Scales\nC major").
//   • Word table: same as Excel (rows by line, cells by TAB).
//   • Word numbered list: "1.\tIntro" / "1) Intro"; bullets: "·\tIntro", "• Intro".
//   • Plain lines: one topic per line.
// Blank lines, a header row ("SL No | Topics") and number-only rows are dropped.

export interface PastedTopic {
  /** The serial number the source carried, or null to auto-number. */
  sl:    number | null;
  topic: string;
}

const SL_HEADER    = /^(s\.?\s*l\.?\s*(no\.?|number)?|s\.?\s*no\.?|sr\.?\s*no\.?|serial(\s*no\.?)?|no\.?|#)$/i;
const TOPIC_HEADER = /^(topics?|topic\s*name|items?|item\s*title|lesson\s*topics?)$/i;
const NUMBER_CELL  = /^\(?(\d{1,4})(?:\.\d+)?[.):\]]?$/;
const BULLET_CELL  = /^[•●○◦▪■□►▸➢✓✔·*\-–—]+$/;
const LIST_PREFIX  = /^\s*(?:\(?(\d{1,4})[.):\]]|[•●○◦▪■□►▸➢✓✔·*\-–—])\s+(.+)$/;

/** TSV with Excel-style quoting → rows of cells. */
function splitRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const s = text.replace(/\r\n?/g, "\n");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c === "\n" ? " " : c;          // line break inside a cell → space
    } else if (c === '"' && cell.trim() === "") {
      quoted = true; cell = "";
    } else if (c === "\t") {
      row.push(cell); cell = "";
    } else if (c === "\n") {
      row.push(cell); rows.push(row); row = []; cell = "";
    } else {
      cell += c;
    }
  }
  row.push(cell); rows.push(row);
  return rows;
}

const tidy = (v: string) => v.replace(/ /g, " ").replace(/\s+/g, " ").trim();

export function parsePastedTopics(text: string): PastedTopic[] {
  const out: PastedTopic[] = [];
  splitRows(text).forEach((raw, idx) => {
    let cells = raw.map(tidy).filter(Boolean);
    if (cells.length === 0) return;

    // Header row: "SL No | Topics", "S.No | Topic", "Topics", …
    if (idx === 0 || out.length === 0) {
      const isHeader = cells.every(c => SL_HEADER.test(c) || TOPIC_HEADER.test(c));
      if (isHeader) return;
    }

    let sl: number | null = null;
    const num = NUMBER_CELL.exec(cells[0]);
    if (cells.length > 1 && num) { sl = Number(num[1]); cells = cells.slice(1); }
    else if (cells.length > 1 && BULLET_CELL.test(cells[0])) cells = cells.slice(1);

    let topic = cells.join(" — ");
    const pre = LIST_PREFIX.exec(topic);
    if (pre) { if (pre[1] && sl === null) sl = Number(pre[1]); topic = pre[2].trim(); }

    if (!topic || NUMBER_CELL.test(topic) || BULLET_CELL.test(topic)) return;   // number-only / bullet-only
    out.push({ sl, topic });
  });
  return out;
}

/** True when a paste should be split into rows rather than typed into one cell. */
export function isMultiTopicPaste(text: string): boolean {
  const t = text.replace(/\r\n?/g, "\n").trim();
  return /[\n\t]/.test(t) || LIST_PREFIX.test(t);
}
