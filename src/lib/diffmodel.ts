// The line diff behind the Git page's diff viewer: lines with their line endings, change blocks,
// the rows of the side-by-side and unified views (folded unchanged regions, word-level highlights), and the unified diff
// of the blocks the user ticked (for `git apply --cached`). No UI imports, so `node --test` can run it directly.

import { diffArrays, diffWordsWithSpace } from "diff";

export interface Line {
  text: string;
  /** the line break that ended it; `""` for a last line without one */
  eol: "\n" | "\r\n" | "";
}

export function splitLines(text: string): Line[] {
  const out: Line[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const j = text.indexOf("\n", i);
    if (j < 0) {
      out.push({ text: text.slice(i), eol: "" });
      break;
    }
    if (j > i && text[j - 1] === "\r") out.push({ text: text.slice(i, j - 1), eol: "\r\n" });
    else out.push({ text: text.slice(i, j), eol: "\n" });
    i = j + 1;
  }
  return out;
}

export const joinLines = (lines: Line[]) => lines.map((l) => l.text + l.eol).join("");

/** A run of changed lines: `oldCount` lines of the old text became `newCount` lines of the new one (indexes from 0). */
export interface Block {
  id: number;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
}

export interface DiffModel {
  old: Line[];
  new: Line[];
  blocks: Block[];
}

const wsKey = (s: string) => s.replace(/\s+/g, " ").trim();
const keyOf = (l: Line, ignoreWs: boolean) => (ignoreWs ? wsKey(l.text) : l.eol === "" ? `${l.text}\u0000` : l.text);

/** The change blocks between two texts, or `null` when the diff is too costly to compute (it gave up after `timeout` ms). */
export function computeDiff(oldText: string, newText: string, opts: { ignoreWs?: boolean; timeout?: number } = {}): DiffModel | null {
  const o = splitLines(oldText);
  const n = splitLines(newText);
  const ws = !!opts.ignoreWs;
  const parts = diffArrays(
    o.map((l) => keyOf(l, ws)),
    n.map((l) => keyOf(l, ws)),
    { timeout: opts.timeout ?? 4000 },
  );
  if (!parts) return null;
  const blocks: Block[] = [];
  let oi = 0;
  let ni = 0;
  let cur: Block | null = null;
  for (const p of parts) {
    const count = p.count ?? p.value.length;
    if (!p.added && !p.removed) {
      if (cur) blocks.push(cur);
      cur = null;
      oi += count;
      ni += count;
      continue;
    }
    cur ??= { id: blocks.length, oldStart: oi, oldCount: 0, newStart: ni, newCount: 0 };
    if (p.removed) {
      cur.oldCount += count;
      oi += count;
    } else {
      cur.newCount += count;
      ni += count;
    }
  }
  if (cur) blocks.push(cur);
  return { old: o, new: n, blocks };
}

export function stats(m: DiffModel): { added: number; removed: number } {
  return { added: m.blocks.reduce((s, b) => s + b.newCount, 0), removed: m.blocks.reduce((s, b) => s + b.oldCount, 0) };
}

/** A fingerprint of the two texts: a selection of blocks only means something for the diff it was made on. */
export function textSig(a: string, b: string): string {
  let h = 0x811c9dc5;
  for (const s of [a, "\u0001", b]) {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  }
  return `${a.length}:${b.length}:${h.toString(36)}`;
}

// ---- word level --------------------------------------------------------------------------------

export interface Seg {
  text: string;
  changed: boolean;
}

/** The words that differ between two lines, or `null` when the lines have too little in common for it to help. */
export function wordSegs(a: string, b: string): { a: Seg[]; b: Seg[] } | null {
  if (a.length + b.length > 2000 || !a || !b) return null;
  const parts = diffWordsWithSpace(a, b);
  const same = parts.filter((p) => !p.added && !p.removed).reduce((s, p) => s + p.value.length, 0);
  if (same / Math.max(a.length, b.length) < 0.35) return null;
  const sa: Seg[] = [];
  const sb: Seg[] = [];
  for (const p of parts) {
    if (!p.added) sa.push({ text: p.value, changed: !!p.removed });
    if (!p.removed) sb.push({ text: p.value, changed: !!p.added });
  }
  return { a: sa, b: sb };
}

// ---- rows ---------------------------------------------------------------------------------------

export interface Cell {
  /** line number, from 1 */
  no: number;
  text: string;
  segs?: Seg[];
  /** the last line of the file has no line break */
  noEol?: boolean;
}

export type Row =
  | { type: "ctx"; l: Cell; r: Cell }
  /** side by side: a pair (or a line against nothing); unified: one row with one side */
  | { type: "chg"; block: number; first: boolean; l?: Cell; r?: Cell }
  | { type: "fold"; id: number; hidden: number };

/** Lines of context around a change, and the fewest hidden lines worth a fold. */
export const CONTEXT = 3;
const FOLD_MIN = 3;

const cell = (ls: Line[], i: number, segs?: Seg[]): Cell => ({ no: i + 1, text: ls[i].text, segs, noEol: ls[i].eol === "" || undefined });

/** The rows to draw. `expanded`: ids (`fold.id`) of the folds the user opened. Nothing but folds hide lines. */
export function buildRows(m: DiffModel, mode: "side" | "unified", expanded: ReadonlySet<number> = new Set(), context = CONTEXT): Row[] {
  const rows: Row[] = [];
  if (!m.blocks.length) return rows;
  const run = (oi: number, ni: number, len: number, first: boolean, last: boolean) => {
    if (len <= 0) return;
    const head = first ? 0 : context;
    const tail = last ? 0 : context;
    const hidden = len - head - tail;
    const ctx = (k: number): Row => ({ type: "ctx", l: cell(m.old, oi + k), r: cell(m.new, ni + k) });
    if (hidden < FOLD_MIN || expanded.has(oi)) {
      for (let k = 0; k < len; k++) rows.push(ctx(k));
      return;
    }
    for (let k = 0; k < head; k++) rows.push(ctx(k));
    rows.push({ type: "fold", id: oi, hidden });
    for (let k = len - tail; k < len; k++) rows.push(ctx(k));
  };
  let oi = 0;
  let ni = 0;
  m.blocks.forEach((b, bi) => {
    run(oi, ni, b.oldStart - oi, bi === 0, false);
    const pairs = Math.min(b.oldCount, b.newCount);
    const segs = Array.from({ length: pairs }, (_, k) => wordSegs(m.old[b.oldStart + k].text, m.new[b.newStart + k].text));
    let first = true;
    const add = (r: { l?: Cell; r?: Cell }) => {
      rows.push({ type: "chg", block: b.id, first, ...r });
      first = false;
    };
    if (mode === "side") {
      for (let k = 0; k < Math.max(b.oldCount, b.newCount); k++) {
        add({
          l: k < b.oldCount ? cell(m.old, b.oldStart + k, segs[k]?.a) : undefined,
          r: k < b.newCount ? cell(m.new, b.newStart + k, segs[k]?.b) : undefined,
        });
      }
    } else {
      for (let k = 0; k < b.oldCount; k++) add({ l: cell(m.old, b.oldStart + k, segs[k]?.a) });
      for (let k = 0; k < b.newCount; k++) add({ r: cell(m.new, b.newStart + k, segs[k]?.b) });
    }
    oi = b.oldStart + b.oldCount;
    ni = b.newStart + b.newCount;
  });
  run(oi, ni, m.old.length - oi, false, true);
  return rows;
}

/** Index of the first row of each block, in block order. */
export function blockRows(rows: Row[]): { block: number; row: number }[] {
  const out: { block: number; row: number }[] = [];
  rows.forEach((r, i) => {
    if (r.type === "chg" && r.first) out.push({ block: r.block, row: i });
  });
  return out;
}

// ---- partial commit: the patch of the ticked blocks ----------------------------------------------

/** git's C-style quoting for a path that has a quote, backslash or control character in it. */
function quotePath(p: string): string {
  if (!/["\\\t\n\r]/.test(p)) return p;
  return `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\t/g, "\\t").replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;
}

/**
 * The line break that lines of `from` get when they go into `into` (`null`: each keeps its own). Two texts of one kind each differ by the
 * autocrlf conversion only; where a side mixes both kinds, the break of a line is part of the line.
 */
function eolFor(into: Line[], from: Line[]): "\n" | "\r\n" | null {
  const kinds = (ls: Line[]) => new Set(ls.map((l) => l.eol).filter((e) => e !== ""));
  const to = kinds(into);
  if (to.size > 1 || kinds(from).size > 1) return null;
  return to.has("\r\n") ? "\r\n" : "\n";
}

/** A line added to a file whose text uses `eol`: git's autocrlf converts the worktree's endings to the index's, so does the patch. */
const withEol = (l: Line, eol: "\n" | "\r\n" | null): Line => (l.eol === "" || !eol ? l : { text: l.text, eol });

/**
 * The unified diff, against the old text (HEAD's), that applies only the ticked blocks (`git apply --cached`). Neighbouring blocks whose
 * contexts meet share one hunk. `null` when nothing is ticked.
 */
export function buildPatch(path: string, m: DiffModel, selected: ReadonlySet<number>, context = CONTEXT): string | null {
  const chosen = m.blocks.filter((b) => selected.has(b.id));
  if (!chosen.length) return null;
  const eol = eolFor(m.old, m.new);
  const groups: Block[][] = [];
  for (const b of chosen) {
    const g = groups[groups.length - 1];
    if (g) {
      const prev = g[g.length - 1];
      if (b.oldStart - (prev.oldStart + prev.oldCount) <= 2 * context) {
        g.push(b);
        continue;
      }
    }
    groups.push([b]);
  }
  const quoted = (side: "a" | "b") => quotePath(`${side}/${path}`);
  let out = `diff --git ${quoted("a")} ${quoted("b")}\n--- ${quoted("a")}\n+++ ${quoted("b")}\n`;
  let delta = 0;
  for (const g of groups) {
    const lines: string[] = [];
    const put = (prefix: " " | "-" | "+", l: Line, own: boolean) => {
      // a line of the old text keeps its own break; an added one takes the file's (when that has one)
      const e = own ? l.eol : (withEol(l, eol).eol);
      lines.push(`${prefix}${l.text}${e || "\n"}`);
      if (e === "") lines.push("\\ No newline at end of file\n");
    };
    const start = Math.max(0, g[0].oldStart - context);
    const last = g[g.length - 1];
    const stop = Math.min(m.old.length, last.oldStart + last.oldCount + context);
    let oldCount = 0;
    let newCount = 0;
    let at = start;
    for (const b of g) {
      for (; at < b.oldStart; at++) {
        put(" ", m.old[at], true);
        oldCount++;
        newCount++;
      }
      for (let k = 0; k < b.oldCount; k++) {
        put("-", m.old[b.oldStart + k], true);
        oldCount++;
      }
      for (let k = 0; k < b.newCount; k++) {
        put("+", m.new[b.newStart + k], false);
        newCount++;
      }
      at = b.oldStart + b.oldCount;
    }
    for (; at < stop; at++) {
      put(" ", m.old[at], true);
      oldCount++;
      newCount++;
    }
    const newStart = start + delta;
    out += `@@ -${oldCount === 0 ? start : start + 1},${oldCount} +${newCount === 0 ? newStart : newStart + 1},${newCount} @@\n${lines.join("")}`;
    delta += newCount - oldCount;
  }
  return out;
}

/** What the file in the index looks like after `buildPatch` with the same selection (the old text with those blocks applied). */
export function applySelected(m: DiffModel, selected: ReadonlySet<number>): string {
  const eol = eolFor(m.old, m.new);
  const out: Line[] = [];
  let oi = 0;
  for (const b of m.blocks) {
    out.push(...m.old.slice(oi, b.oldStart));
    if (selected.has(b.id)) out.push(...m.new.slice(b.newStart, b.newStart + b.newCount).map((l) => withEol(l, eol)));
    else out.push(...m.old.slice(b.oldStart, b.oldStart + b.oldCount));
    oi = b.oldStart + b.oldCount;
  }
  out.push(...m.old.slice(oi));
  return joinLines(out);
}

/** The new text with one block put back to what the old text had there. */
export function revertBlock(m: DiffModel, id: number): string {
  const b = m.blocks.find((x) => x.id === id);
  if (!b) return joinLines(m.new);
  const eol = eolFor(m.new, m.old);
  const back = m.old.slice(b.oldStart, b.oldStart + b.oldCount).map((l) => withEol(l, eol));
  // the last line of a file keeps being the last line: a break is added when something follows
  const after = m.new.slice(b.newStart + b.newCount);
  if (after.length && back.length && back[back.length - 1].eol === "") back[back.length - 1] = { ...back[back.length - 1], eol: eol ?? (m.new[b.newStart + b.newCount - 1]?.eol || after[0].eol || "\n") };
  return joinLines([...m.new.slice(0, b.newStart), ...back, ...after]);
}
