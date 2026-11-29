// Logic of Annotate without UI: which line starts a run of one commit, the age colours, the text of a
// cell and its tooltip, the cache of what `git blame` returned, the find and go-to-line of the file viewer. No runtime imports, so
// `node --test` can run it directly.

import type { GitBlame, GitBlameCommit } from "./types";
import { t } from "./i18n.ts";

export const shortHash = (h: string) => h.slice(0, 7);
const pad = (n: number) => String(n).padStart(2, "0");

/** `MM/DD` this year, else `YYYY/MM/DD` (the column is narrow: no time of day). */
export function annoDate(time: number, nowMs: number = Date.now()): string {
  const d = new Date(time * 1000);
  if (d.getFullYear() === new Date(nowMs).getFullYear()) return `${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

export function fullTime(time: number): string {
  const d = new Date(time * 1000);
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Does line `i` start a run of lines of the same commit? Only the first line of a run carries the text. */
export function runStarts(lines: number[]): boolean[] {
  return lines.map((c, i) => i === 0 || lines[i - 1] !== c);
}

/** How many lines of the run that starts at `i` (to centre nothing, to tell how tall the hover area is). */
export function runLength(lines: number[], i: number): number {
  let n = 1;
  while (i + n < lines.length && lines[i + n] === lines[i]) n++;
  return n;
}

export const AGE_LEVELS = 6;

/**
 * The colour level of each commit by its time among the commits of this file: the newest gets `AGE_LEVELS - 1`, the oldest 0 (IDEA's
 * gradient). Not committed lines are `-1` (their own colour). One commit only: the middle level.
 */
export function ageLevels(commits: GitBlameCommit[]): number[] {
  const times = commits.filter((c) => !c.uncommitted).map((c) => c.time);
  const min = Math.min(...times);
  const max = Math.max(...times);
  return commits.map((c) => {
    if (c.uncommitted) return -1;
    if (!(max > min)) return Math.floor(AGE_LEVELS / 2);
    return Math.min(AGE_LEVELS - 1, Math.floor(((c.time - min) / (max - min)) * AGE_LEVELS));
  });
}

/** The text of the first line of a run: `abc1234 · Alice · 06/01`; not committed lines say so. */
export function annoText(c: GitBlameCommit, nowMs: number = Date.now()): { hash: string; author: string; date: string } {
  if (c.uncommitted) return { hash: "", author: t("未提交"), date: "" };
  return { hash: shortHash(c.hash), author: c.author, date: annoDate(c.time, nowMs) };
}

/** The hover text: the commit message's first line, author with e-mail, time, hash. */
export function annoTip(c: GitBlameCommit): { title: string; meta: string[] } {
  if (c.uncommitted) return { title: t("还没有提交的更改"), meta: [t("这一行是工作区里的修改，还没有提交")] };
  return { title: c.summary || t("（没有消息）"), meta: [`${c.author} <${c.email}>`, fullTime(c.time), c.hash] };
}

/** The parent version the 注解上一个版本 goes to; `null` with the reason when there is none. */
export function previousOf(c: GitBlameCommit): { rev: string; file: string } | { rev: null; why: string } {
  if (c.uncommitted) return { rev: null, why: t("这一行还没有提交") };
  if (c.previous && c.previous_path) return { rev: c.previous, file: c.previous_path };
  if (c.boundary) return { rev: null, why: t("这是文件最早的版本") };
  return { rev: null, why: t("这个提交之前文件不存在") };
}

// ---------------------------------------------------------------------------------------------
// the cache: (file, version, ignore whitespace) -> what git blame said, until the files change
// ---------------------------------------------------------------------------------------------

export const blameKey = (path: string, file: string, rev: string | null, ws: boolean) => `${path.replace(/\\/g, "/").toLowerCase()}\u0000${file}\u0000${rev ?? ""}\u0000${ws ? "w" : ""}`;

/** The cache of the window. A version of a commit never changes; the worktree's file is dropped when the files change (`stamp`). */
export class BlameCache {
  private map = new Map<string, { stamp: number; data: GitBlame }>();
  private max: number;
  constructor(max = 24) {
    this.max = max;
  }
  get(key: string, rev: string | null, stamp: number): GitBlame | null {
    const e = this.map.get(key);
    if (!e) return null;
    if (rev === null && e.stamp !== stamp) {
      this.map.delete(key);
      return null;
    }
    // (most recently used last)
    this.map.delete(key);
    this.map.set(key, e);
    return e.data;
  }
  set(key: string, stamp: number, data: GitBlame) {
    this.map.delete(key);
    this.map.set(key, { stamp, data });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
  }
  clear() {
    this.map.clear();
  }
  get size() {
    return this.map.size;
  }
}

// ---------------------------------------------------------------------------------------------
// the viewer: find and go to line
// ---------------------------------------------------------------------------------------------

export interface Match {
  line: number;
  start: number;
  end: number;
}

/** Every match of `query` in `lines` (0-based line, column range), not overlapping. */
export function findMatches(lines: string[], query: string, caseSensitive: boolean, limit = 5000): Match[] {
  if (!query) return [];
  const q = caseSensitive ? query : query.toLowerCase();
  const out: Match[] = [];
  for (let i = 0; i < lines.length && out.length < limit; i++) {
    const text = caseSensitive ? lines[i] : lines[i].toLowerCase();
    let from = 0;
    for (;;) {
      const at = text.indexOf(q, from);
      if (at < 0) break;
      out.push({ line: i, start: at, end: at + q.length });
      from = at + Math.max(1, q.length);
      if (out.length >= limit) break;
    }
  }
  return out;
}

/** The next (1) or previous (-1) match after `current` (an index into the matches, -1: none yet), wrapping around. */
export function stepMatch(count: number, current: number, dir: 1 | -1): number {
  if (!count) return -1;
  if (current < 0) return dir === 1 ? 0 : count - 1;
  return (current + dir + count) % count;
}

/** The first match at or after the line `from` (0-based), else the first one. */
export function firstMatchFrom(matches: Match[], from: number): number {
  if (!matches.length) return -1;
  const i = matches.findIndex((m) => m.line >= from);
  return i < 0 ? 0 : i;
}

/** What was typed into "跳到行": a line number inside the file (1-based), or why not. */
export function parseLine(text: string, total: number): { line: number } | { error: string } {
  const str = text.trim();
  if (!str) return { error: t("输入行号") };
  if (!/^\d+$/.test(str)) return { error: t("行号只能是数字") };
  const n = Number(str);
  if (n < 1) return { error: t("行号从 1 开始") };
  if (n > total) return { error: t("文件只有 {total} 行", { total }) };
  return { line: n };
}

/** The lines of a text (the last line break does not start an empty line). */
export function splitLines(text: string): string[] {
  if (!text) return [];
  const l = text.split("\n").map((s) => (s.endsWith("\r") ? s.slice(0, -1) : s));
  if (l.length && l[l.length - 1] === "" && text.endsWith("\n")) l.pop();
  return l;
}

/** The text of a view tab: `<file name>` or `<file name> @ <short hash>`. */
export function viewTitle(file: string, rev: string | null, kind: "file" | "history" = "file"): string {
  const name = file.split("/").pop() ?? file;
  if (kind === "history") return t("历史：{name}", { name });
  return rev ? `${name} @ ${shortHash(rev)}` : name;
}

/** `true` when the file has the same name in the text of a view tab, to tell two of them apart (the title carries the folder then). */
export function viewLabel(file: string, rev: string | null, kind: "file" | "history", others: { file: string; rev: string | null; kind: string }[]): string {
  const text = viewTitle(file, rev, kind);
  const clash = others.some((o) => o.kind === kind && viewTitle(o.file, o.rev, kind) === text && o.file !== file);
  if (!clash) return text;
  const parts = file.split("/");
  return parts.length > 1 ? `${text} (${parts[parts.length - 2]})` : text;
}
