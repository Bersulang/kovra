// The lane graph of the git graph dialog, as pure functions: which column a
// commit's dot sits in, which lines run through its row and which curves come in and go out. No DOM in here.

import type { GitCommit, GitRef } from "./types";
import { paren } from "./i18n.ts";

/** Number of colours of the lane palette (`--lane-0` .. `--lane-7` in index.css). */
export const LANE_COLORS = 8;

/** A line between a lane at the top (or bottom) edge of the row and the dot in the middle of it. */
export interface GraphSeg {
  /** column at the start; for `top` the lane the line comes from, for `bottom` the dot's own column */
  from: number;
  /** column at the end; for `top` the dot's column, for `bottom` the lane the line goes to */
  to: number;
  color: number;
}

export interface GraphRow {
  /** column of the commit's dot */
  col: number;
  color: number;
  /** lines from the top edge into the dot (children, and lanes that converge on this commit) */
  top: GraphSeg[];
  /** lines from the dot to the bottom edge (one per parent) */
  bottom: GraphSeg[];
  /** lanes that run straight through the row without touching the dot */
  pass: { col: number; color: number }[];
  /** number of columns this row uses */
  width: number;
  merge: boolean;
}

export interface GraphLayout {
  rows: GraphRow[];
  /** the widest row */
  width: number;
}

interface Lane {
  /** the commit this lane runs towards */
  hash: string;
  color: number;
}

/**
 * Assign lanes. `commits` are in topological order (a commit comes before its parents), as `git log --topo-order` prints them.
 *
 * - A commit takes the first lane that waits for it (a new lane when none does: a branch tip); the other lanes that wait for it
 *   converge on its dot and are freed.
 * - Its first parent continues in the same lane and colour; every other parent joins the lane that already waits for it, or
 *   opens a new lane (nearest free one to the right of the dot, else a new column) with the next colour of the palette.
 * - Freed columns are reused, and empty columns at the right end are dropped, so the graph is only as wide as it has to be.
 */
export function layoutGraph(commits: { hash: string; parents: string[] }[]): GraphLayout {
  const lanes: (Lane | null)[] = [];
  const rows: GraphRow[] = [];
  let width = 0;
  let nextColor = 0;
  const newColor = () => {
    // the next palette colour that no open lane uses (all in use: just the next one)
    for (let i = 0; i < LANE_COLORS; i++) {
      const c = (nextColor + i) % LANE_COLORS;
      if (!lanes.some((l) => l && l.color === c)) {
        nextColor = c + 1;
        return c;
      }
    }
    return nextColor++ % LANE_COLORS;
  };

  for (const c of commits) {
    const waiting = lanes.map((l, i) => (l && l.hash === c.hash ? i : -1)).filter((i) => i >= 0);
    let col: number;
    let color: number;
    if (waiting.length) {
      col = waiting[0];
      color = lanes[col]!.color;
    } else {
      col = lanes.indexOf(null);
      if (col < 0) col = lanes.length;
      color = newColor();
      lanes[col] = { hash: c.hash, color };
    }

    const top: GraphSeg[] = waiting.map((i) => ({ from: i, to: col, color: lanes[i]!.color }));
    const involved = new Set<number>(waiting);
    involved.add(col);
    const pass: GraphRow["pass"] = [];
    lanes.forEach((l, i) => {
      if (l && !involved.has(i)) pass.push({ col: i, color: l.color });
    });

    // the commit is done: its lane (and the lanes that converged on it) are free
    for (const i of waiting) lanes[i] = null;
    lanes[col] = null;

    const bottom: GraphSeg[] = [];
    c.parents.forEach((p, k) => {
      if (k === 0) {
        lanes[col] = { hash: p, color };
        bottom.push({ from: col, to: col, color });
        return;
      }
      let j = lanes.findIndex((l) => l && l.hash === p);
      if (j >= 0) {
        bottom.push({ from: col, to: j, color: lanes[j]!.color });
        return;
      }
      j = -1;
      for (let i = col + 1; i < lanes.length; i++) {
        if (!lanes[i]) {
          j = i;
          break;
        }
      }
      if (j < 0) j = lanes.length;
      const colr = newColor();
      lanes[j] = { hash: p, color: colr };
      bottom.push({ from: col, to: j, color: colr });
    });

    let w = Math.max(col + 1, ...top.map((s) => s.from + 1), ...bottom.map((s) => s.to + 1), ...pass.map((p) => p.col + 1));
    if (!Number.isFinite(w)) w = col + 1;
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    width = Math.max(width, w);
    rows.push({ col, color, top, bottom, pass, width: w, merge: c.parents.length > 1 });
  }
  return { rows, width };
}

// ---------------------------------------------------------------------------------------------
// the table around the graph
// ---------------------------------------------------------------------------------------------

/** Search: commit message, author name / email, or the start of the hash. An empty query matches everything. */
export function commitMatches(c: Pick<GitCommit, "hash" | "subject" | "author" | "email">, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return c.subject.toLowerCase().includes(q) || c.author.toLowerCase().includes(q) || c.email.toLowerCase().includes(q) || c.hash.startsWith(q);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** This year `MM/DD HH:mm`, otherwise `YYYY/MM/DD`. `time` is Unix seconds. */
export function formatCommitDate(time: number, nowMs: number = Date.now()): string {
  const d = new Date(time * 1000);
  if (d.getFullYear() === new Date(nowMs).getFullYear()) return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

/** `YYYY/MM/DD HH:mm:ss`: the hover text and the detail panel. */
export function formatCommitFull(time: number): string {
  const d = new Date(time * 1000);
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export const shortHash = (h: string) => h.slice(0, 7);

export interface RefPill {
  /** `head` is the checked-out position (a branch, or a detached HEAD), then branches, remote branches, tags */
  kind: "head" | "local" | "remote" | "tag";
  /** what the pill shows */
  label: string;
  /** the full name (hover text) */
  name: string;
  /** names of the environments whose worktree is on this branch */
  envs: string[];
}

export interface HeadInfo {
  hash: string | null;
  branch: string | null;
  detached: boolean;
}

const KIND_ORDER = { head: 0, local: 1, remote: 2, tag: 3 } as const;

/**
 * The pills of every commit: HEAD (the checked-out branch, shown as one pill with the HEAD mark; `HEAD <short hash>` when detached),
 * other local branches, remote branches, tags. `envsOf` maps a local branch to the environments whose worktree sits on it.
 */
export function refPills(refs: GitRef[], head: HeadInfo, envsOf: Record<string, string[]> = {}): Map<string, RefPill[]> {
  const map = new Map<string, RefPill[]>();
  const add = (hash: string, pill: RefPill) => {
    const l = map.get(hash);
    if (l) l.push(pill);
    else map.set(hash, [pill]);
  };
  for (const r of refs) {
    if (r.kind === "local" && !head.detached && head.branch === r.name) {
      add(r.target, { kind: "head", label: r.name, name: `HEAD → ${r.name}`, envs: envsOf[r.name] ?? [] });
    } else {
      add(r.target, { kind: r.kind, label: r.name, name: r.name, envs: r.kind === "local" ? (envsOf[r.name] ?? []) : [] });
    }
  }
  if (head.detached && head.hash) add(head.hash, { kind: "head", label: shortHash(head.hash), name: `HEAD${paren("detached")} ${head.hash}`, envs: [] });
  for (const [k, l] of map) map.set(k, l.map((p, i) => ({ p, i })).sort((a, b) => KIND_ORDER[a.p.kind] - KIND_ORDER[b.p.kind] || a.i - b.i).map((x) => x.p));
  return map;
}

/** Local branch -> names of the environments whose worktree of the repository sits on it. */
export function envsByBranch(envs: { name: string; members: { repo: string; worktree: string | null; branch: string | null }[] }[], repo: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const e of envs) {
    for (const m of e.members) {
      if (m.repo !== repo || !m.worktree || !m.branch) continue;
      const l = (out[m.branch] ??= []);
      if (!l.includes(e.name)) l.push(e.name);
    }
  }
  return out;
}

/** Index of the next (or, with `dir` -1, previous) match after `from`, wrapping around; -1 when nothing matches. */
export function nextMatch(matches: boolean[], from: number, dir: 1 | -1): number {
  const n = matches.length;
  const f = from < 0 ? (dir === 1 ? -1 : 0) : from;
  for (let k = 1; k <= n; k++) {
    const i = (((f + dir * k) % n) + n) % n;
    if (matches[i]) return i;
  }
  return -1;
}
