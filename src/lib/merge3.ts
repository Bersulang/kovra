// The three-way merge behind the merge tool of the Git page: the blocks (diff3) of two versions
// against their common base, the result that is built from them, what accepting, ignoring or appending a side does to it, and how a
// manual edit of the result keeps the blocks in place. No UI imports, so `node --test` can run it directly.
//
// Texts are split at `\n` and joined again with it, so `join(split(t)) === t` for every text (a final line break is an empty last line).
// Line endings other than `\n` are the caller's business: the window normalizes CRLF to LF before and writes CRLF back after.
//
// The blocks follow git's (xdiff) rules: changes of the two sides that overlap or touch form one block; a block changed by one side is taken
// from it; a block both sides changed in the same way is taken once; any other is a conflict. So "auto-merge, conflicts taken from ours"
// is `git merge-file --ours`, from theirs `--theirs`, ours then theirs `--union`, and without conflicts it is the plain merge.

import { diffArrays } from "diff";
import { t } from "./i18n.ts";

export type Side = "ours" | "theirs";
/** What became of the change of one side: `none` (the side did not change the block), `pending`, `applied` or `ignored`. */
export type SideState = "none" | "pending" | "applied" | "ignored";
/** `ours` / `theirs`: only that side changed the block; `same`: both changed it the same way; `conflict`: they differ. */
export type ChunkKind = "ours" | "theirs" | "same" | "conflict";
/** Line indexes, the end excluded. */
export type Range = [number, number];

export interface Chunk {
  id: number;
  kind: ChunkKind;
  /** the block in each version, and where it is in the result now */
  base: Range;
  ours: Range;
  theirs: Range;
  result: Range;
  s: { ours: SideState; theirs: SideState };
  /** the sides whose lines make up the result of the block, in this order (empty: the base lines, or the user's own text) */
  order: Side[];
  /** the user typed in the block: it counts as settled */
  manual: boolean;
}

export interface Docs {
  base: string[];
  ours: string[];
  theirs: string[];
}

export interface MergeState {
  docs: Docs;
  chunks: Chunk[];
  /** the result */
  lines: string[];
}

export const splitText = (text: string): string[] => text.split("\n");
export const joinText = (l: string[]): string => l.join("\n");
export const textOf = (s: MergeState): string => joinText(s.lines);

/** The diff took too long: the file is too different to merge line by line. */
export class TooComplex extends Error {
  constructor() {
    super(t("两个版本相差太大，没法逐行合并"));
  }
}

interface Hunk {
  bs: number;
  be: number;
  ss: number;
  se: number;
}

const wsKey = (s: string) => s.replace(/\s+/g, " ").trim();

function hunksOf(base: string[], side: string[], key: (s: string) => string, timeout: number): Hunk[] {
  const parts = diffArrays(base.map(key), side.map(key), { timeout });
  if (!parts) throw new TooComplex();
  const out: Hunk[] = [];
  let bi = 0;
  let si = 0;
  let cur: Hunk | null = null;
  for (const p of parts) {
    const n = p.count ?? p.value.length;
    if (!p.added && !p.removed) {
      if (cur) out.push(cur);
      cur = null;
      bi += n;
      si += n;
      continue;
    }
    cur ??= { bs: bi, be: bi, ss: si, se: si };
    if (p.removed) {
      cur.be += n;
      bi += n;
    } else {
      cur.se += n;
      si += n;
    }
  }
  if (cur) out.push(cur);
  return out;
}

interface Group {
  bs: number;
  be: number;
  o: Hunk[];
  t: Hunk[];
}

/** The groups of overlapping or touching hunks of the two sides, in order. */
function groupsOf(ho: Hunk[], ht: Hunk[]): Group[] {
  const all = [...ho.map((h) => ({ h, side: "o" as const })), ...ht.map((h) => ({ h, side: "t" as const }))].sort((a, b) => a.h.bs - b.h.bs || a.h.be - b.h.be);
  const groups: Group[] = [];
  for (const { h, side } of all) {
    const last = groups[groups.length - 1];
    if (last && h.bs <= last.be) {
      last.be = Math.max(last.be, h.be);
      last[side].push(h);
    } else groups.push({ bs: h.bs, be: h.be, o: side === "o" ? [h] : [], t: side === "t" ? [h] : [] });
  }
  return groups;
}

const delta = (hs: Hunk[]) => hs.reduce((n, h) => n + (h.se - h.ss) - (h.be - h.bs), 0);
const slice = (l: string[], r: Range) => l.slice(r[0], r[1]);
const same = (a: string[], b: string[], ws: boolean) => a.length === b.length && a.every((x, i) => (ws ? wsKey(x) === wsKey(b[i]) : x === b[i]));

export interface BuildOptions {
  /** `all` (default): the changes that do not conflict are in the result; `none`: the result is the base, nothing is applied */
  autoApply?: "all" | "none";
  ignoreWs?: boolean;
  /** ms the line diff may take */
  timeout?: number;
}

/** The blocks of `ours` and `theirs` against `base`, and the first result. Throws `TooComplex`. */
export function build(base: string, ours: string, theirs: string, opts: BuildOptions = {}): MergeState {
  const docs: Docs = { base: splitText(base), ours: splitText(ours), theirs: splitText(theirs) };
  const ws = !!opts.ignoreWs;
  const key = ws ? wsKey : (s: string) => s;
  const timeout = opts.timeout ?? 4000;
  const groups = groupsOf(hunksOf(docs.base, docs.ours, key, timeout), hunksOf(docs.base, docs.theirs, key, timeout));
  const auto = (opts.autoApply ?? "all") === "all";
  const lines: string[] = [];
  const chunks: Chunk[] = [];
  let bi = 0;
  let oOff = 0;
  let tOff = 0;
  groups.forEach((g, id) => {
    // what lies between the blocks is the same in all three versions (the text of ours is kept: it is the one that differs by blanks)
    lines.push(...docs.ours.slice(bi + oOff, g.bs + oOff));
    bi = g.be;
    const od = delta(g.o);
    const td = delta(g.t);
    const ours: Range = [g.bs + oOff, g.be + oOff + od];
    const theirs: Range = [g.bs + tOff, g.be + tOff + td];
    oOff += od;
    tOff += td;
    const oLines = slice(docs.ours, ours);
    const tLines = slice(docs.theirs, theirs);
    const kind: ChunkKind = g.o.length && g.t.length ? (same(oLines, tLines, ws) ? "same" : "conflict") : g.o.length ? "ours" : "theirs";
    const start = lines.length;
    const s: Chunk["s"] = { ours: g.o.length ? "pending" : "none", theirs: g.t.length ? "pending" : "none" };
    let order: Side[] = [];
    if (auto && kind !== "conflict") {
      if (kind === "theirs") {
        lines.push(...tLines);
        s.theirs = "applied";
        order = ["theirs"];
      } else {
        lines.push(...oLines);
        s.ours = "applied";
        if (kind === "same") s.theirs = "applied";
        order = ["ours"];
      }
    } else lines.push(...docs.base.slice(g.bs, g.be));
    chunks.push({ id, kind, base: [g.bs, g.be], ours, theirs, result: [start, lines.length], s, order, manual: false });
  });
  lines.push(...docs.ours.slice(bi + oOff));
  return { docs, chunks, lines };
}

// ---------------------------------------------------------------------------------------------
// what is left to do
// ---------------------------------------------------------------------------------------------

/** A conflict is settled when a side was applied, both were ignored, or the user typed in it. The other kinds are never open conflicts. */
export function isSettled(c: Chunk): boolean {
  if (c.kind !== "conflict") return true;
  return c.manual || c.s.ours === "applied" || c.s.theirs === "applied" || (c.s.ours === "ignored" && c.s.theirs === "ignored");
}

export const remainingConflicts = (s: MergeState): number => s.chunks.filter((c) => !isSettled(c)).length;
export const conflictCount = (s: MergeState): number => s.chunks.filter((c) => c.kind === "conflict").length;

/** A change of a side that has not been applied yet (pending or ignored), which can still be taken. */
const takeable = (c: Chunk, side: Side) => c.s[side] === "pending" || c.s[side] === "ignored";

/** The blocks `F7` goes through: the open conflicts, else every block that still has a change to take, else all. */
export function navigation(s: MergeState): number[] {
  const open = s.chunks.filter((c) => !isSettled(c));
  if (open.length) return open.map((c) => c.id);
  const todo = s.chunks.filter((c) => takeable(c, "ours") || takeable(c, "theirs"));
  return (todo.length ? todo : s.chunks).map((c) => c.id);
}

// ---------------------------------------------------------------------------------------------
// accepting, ignoring, appending
// ---------------------------------------------------------------------------------------------

const other = (side: Side): Side => (side === "ours" ? "theirs" : "ours");

/** Put `lines` in place of the result lines of block `id`, moving the blocks after it. */
function setResult(s: MergeState, id: number, lines: string[]): MergeState {
  const c = s.chunks[id];
  const [rs, re] = c.result;
  const d = lines.length - (re - rs);
  const next = [...s.lines.slice(0, rs), ...lines, ...s.lines.slice(re)];
  const chunks = s.chunks.map((x) => (x.id === id ? { ...x, result: [rs, rs + lines.length] as Range } : x.id > id ? { ...x, result: [x.result[0] + d, x.result[1] + d] as Range } : x));
  return { docs: s.docs, chunks, lines: next };
}

function patch(s: MergeState, id: number, p: Partial<Chunk>): MergeState {
  return { ...s, chunks: s.chunks.map((c) => (c.id === id ? { ...c, ...p } : c)) };
}

const linesOf = (s: MergeState, c: Chunk, side: Side) => slice(s.docs[side], c[side]);

/** The result a block has from the sides that are applied, in the order they were applied. */
function composed(s: MergeState, c: Chunk, order: Side[]): string[] {
  return order.length ? order.flatMap((side) => linesOf(s, c, side)) : s.docs.base.slice(c.base[0], c.base[1]);
}

/**
 * Take the change of `side` for block `id` (`»` / `«`). When the other side is applied (and the user has not typed in the block) the lines
 * are appended after it, otherwise they replace the result of the block.
 */
export function accept(s: MergeState, id: number, side: Side): MergeState {
  const c = s.chunks[id];
  if (!c || c.s[side] === "none") return s;
  const o = other(side);
  const append = !c.manual && c.kind !== "same" && c.s[o] === "applied" && !c.order.includes(side);
  const order: Side[] = append ? [...c.order, side] : [side];
  const next = setResult(s, id, composed(s, c, order));
  // (a block both sides changed the same way is one change: both are applied with it)
  const oState: SideState = c.kind === "same" ? "applied" : append ? c.s[o] : c.s[o] === "applied" ? "pending" : c.s[o];
  return patch(next, id, { order, manual: false, s: { ...c.s, [side]: "applied", [o]: oState } as Chunk["s"] });
}

/** Dismiss the change of `side` (`×`): its lines leave the result, the block keeps what the other side gave (or the base). */
export function ignore(s: MergeState, id: number, side: Side): MergeState {
  const c = s.chunks[id];
  if (!c || c.s[side] === "none") return s;
  let next = s;
  let order = c.order;
  if (c.s[side] === "applied" && !c.manual) {
    order = c.order.filter((x) => x !== side);
    next = setResult(s, id, composed(s, c, order));
  }
  const bothSame = c.kind === "same";
  return patch(next, id, { order, s: { ...c.s, [side]: "ignored", ...(bothSame ? { [other(side)]: "ignored" } : {}) } });
}

/** Back to the base lines with every change pending (`↺`). */
export function resetChunk(s: MergeState, id: number): MergeState {
  const c = s.chunks[id];
  if (!c) return s;
  const next = setResult(s, id, s.docs.base.slice(c.base[0], c.base[1]));
  return patch(next, id, { order: [], manual: false, s: { ours: c.s.ours === "none" ? "none" : "pending", theirs: c.s.theirs === "none" ? "none" : "pending" } });
}

/** `应用所有不冲突的更改`: take the changes only one side made (and the ones both made the same way). */
export function applyNonConflicting(s: MergeState, which: "ours" | "theirs" | "both"): MergeState {
  let cur = s;
  for (const c of s.chunks) {
    const now = cur.chunks[c.id];
    if (now.manual) continue;
    if (now.kind === "same" && now.s.ours !== "applied") cur = accept(cur, c.id, "ours");
    else if (now.kind === "ours" && which !== "theirs" && now.s.ours !== "applied") cur = accept(cur, c.id, "ours");
    else if (now.kind === "theirs" && which !== "ours" && now.s.theirs !== "applied") cur = accept(cur, c.id, "theirs");
  }
  return cur;
}

/** `全部接受我的 / 他们的`: the result is that version, whole. Every change of the other side is ignored. */
export function acceptAll(s: MergeState, side: Side): MergeState {
  const o = other(side);
  const chunks = s.chunks.map((c): Chunk => ({
    ...c,
    result: [...c[side]] as Range,
    manual: false,
    order: c.s[side] === "none" ? [] : [side],
    s: { [side]: c.s[side] === "none" ? "none" : "applied", [o]: c.s[o] === "none" ? "none" : "ignored" } as Chunk["s"],
  }));
  return { docs: s.docs, chunks, lines: [...s.docs[side]] };
}

// ---------------------------------------------------------------------------------------------
// typing in the result
// ---------------------------------------------------------------------------------------------

/**
 * The result was edited (the new lines come from the text box). The edit is found as what lies between the common start and end of the old
 * and new lines; blocks it touches grow to cover it and count as settled by hand, blocks after it move, the others stay.
 */
export function edit(s: MergeState, text: string): MergeState {
  const now = splitText(text);
  const old = s.lines;
  if (now.length === old.length && now.every((l, i) => l === old[i])) return s;
  let p = 0;
  while (p < old.length && p < now.length && old[p] === now[p]) p++;
  let q = 0;
  while (q < old.length - p && q < now.length - p && old[old.length - 1 - q] === now[now.length - 1 - q]) q++;
  // the replaced region: old [p, e) became new [p, n)
  const e = old.length - q;
  const n = now.length - q;
  const d = n - e;
  let first = true;
  const chunks = s.chunks.map((c): Chunk => {
    const [rs, re] = c.result;
    // a block is touched when the edit overlaps its lines (an empty block: when the edit replaced the place it is at)
    const touched = rs < re ? p < re && rs < e : p < rs && rs < e;
    if (touched) {
      // the first block it touches takes the new lines; the others keep what lay after the edit
      const mine = first;
      first = false;
      return { ...c, result: [mine ? Math.min(rs, p) : Math.max(rs, e) + d, Math.max(re, e) + d], manual: true };
    }
    return re <= p ? c : { ...c, result: [rs + d, re + d] };
  });
  return { docs: s.docs, chunks, lines: now };
}

// ---------------------------------------------------------------------------------------------
// the three panes side by side
// ---------------------------------------------------------------------------------------------

/** Lines of the left, result and right pane that belong together: the start of the document, both ends of every block, the end. */
export type Anchor = [number, number, number];

export function anchors(s: MergeState): Anchor[] {
  const a: Anchor[] = [[0, 0, 0]];
  for (const c of s.chunks) {
    a.push([c.ours[0], c.result[0], c.theirs[0]]);
    a.push([c.ours[1], c.result[1], c.theirs[1]]);
  }
  a.push([s.docs.ours.length, s.lines.length, s.docs.theirs.length]);
  return a;
}

/** The line of the other panes that sits at `line` (may be fractional) of pane `from` (0 left, 1 result, 2 right), by the anchors. */
export function align(a: Anchor[], from: 0 | 1 | 2, line: number): Anchor {
  let i = 0;
  while (i < a.length - 2 && a[i + 1][from] <= line) i++;
  const lo = a[i];
  const hi = a[Math.min(i + 1, a.length - 1)];
  const span = hi[from] - lo[from];
  const f = span > 0 ? Math.min(1, Math.max(0, (line - lo[from]) / span)) : 0;
  const at = (k: 0 | 1 | 2) => (k === from ? line : lo[k] + f * (hi[k] - lo[k]));
  return [at(0), at(1), at(2)];
}
