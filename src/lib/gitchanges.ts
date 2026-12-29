// The change list of the Git page: groups, the directory tree, the checkbox model, the message
// history. No runtime imports of the app, so `node --test` can run it directly.

import type { GitStatusEntry } from "./types";
import { labels, t } from "./i18n.ts";

export type Group = "changes" | "untracked" | "held" | "ignored";

export const GROUPS: { id: Group; label: string }[] = [
  { id: "changes", get label() { return t("这次提交"); } },
  { id: "untracked", get label() { return t("未跟踪的文件"); } },
  { id: "held", get label() { return t("先不提交"); } },
  { id: "ignored", get label() { return t("已忽略的文件"); } },
];

export const groupOf = (e: GitStatusEntry): Group => (e.kind === "untracked" ? "untracked" : e.kind === "ignored" ? "ignored" : "changes");

export const bare = (p: string) => p.replace(/\/+$/, "");

export function splitPath(p: string): { dir: string; name: string } {
  const s = bare(p);
  const i = s.lastIndexOf("/");
  return i < 0 ? { dir: "", name: s } : { dir: s.slice(0, i), name: s.slice(i + 1) };
}

export const KIND_LABEL: Record<GitStatusEntry["kind"], string> = labels({
  modified: "修改§状态",
  added: "新增§状态",
  deleted: "删除§状态",
  renamed: "重命名§状态",
  untracked: "未跟踪",
  conflicted: "冲突§状态",
  ignored: "已忽略",
});

/** Conflicted and ignored files cannot be committed. */
export const checkable = (e: GitStatusEntry) => e.kind !== "conflicted" && e.kind !== "ignored";

/** Tracked changes are included at first, untracked files are not (they have to be asked for). */
export const defaultChecked = (e: GitStatusEntry) => e.kind !== "untracked" && checkable(e);

/** The staged-and-changed-again case, in words (the list shows the merged result, like IDEA). */
export function entryTip(e: GitStatusEntry): string {
  const staged = e.index !== "." && e.index !== "?" && e.index !== "!";
  const wt = e.worktree !== "." && e.worktree !== "?" && e.worktree !== "!";
  const lines = [e.from ? `${e.from} → ${e.path}` : e.path, KIND_LABEL[e.kind] + (e.kind === "renamed" && e.score != null ? t("（相似度 {score}%）", { score: e.score }) : "")];
  if (e.kind === "conflicted") lines.push(t("有冲突：先解决冲突，再标记为已解决"));
  else if (staged && wt) lines.push(t("已暂存，工作区里又有更改：按暂存加工作区的合并结果显示"));
  else if (staged) lines.push(t("已暂存"));
  return lines.join("\n");
}

/** The rule of a .gitignore that means this very file or folder (`[slug]`, `*`, `?` and a space at the end are more than text there). */
export const ignorePattern = (e: Pick<GitStatusEntry, "path">) => `/${e.path.replace(/[\\*?[]/g, "\\$&").replace(/ $/, "\\ ")}`;

/** The absolute path of `rel` (a path as git writes it) in the worktree `root`, with the separators of the system the root is on. */
export function absPath(root: string, rel: string): string {
  const dir = root.replace(/[\\/]+$/, "");
  const file = bare(rel);
  return root.startsWith("/") && !root.startsWith("//") ? `${dir}/${file}` : `${dir}\\${file}`.replace(/\//g, "\\");
}

export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// ---- the list -------------------------------------------------------------------------------------

export type ListRow =
  | { type: "group"; key: string; group: Group; label: string; files: GitStatusEntry[]; collapsed: boolean }
  | { type: "dir"; key: string; label: string; depth: number; files: GitStatusEntry[]; collapsed: boolean }
  | { type: "file"; key: string; depth: number; entry: GitStatusEntry; flat: boolean };

interface Node {
  name: string;
  path: string;
  dirs: Map<string, Node>;
  files: GitStatusEntry[];
}

const byName = (a: string, b: string) => a.localeCompare(b, "zh-Hans-CN", { sensitivity: "base", numeric: true });

function insert(root: Node, e: GitStatusEntry) {
  const { dir } = splitPath(e.path);
  let n = root;
  for (const seg of dir ? dir.split("/") : []) {
    let c = n.dirs.get(seg);
    if (!c) {
      c = { name: seg, path: n.path ? `${n.path}/${seg}` : seg, dirs: new Map(), files: [] };
      n.dirs.set(seg, c);
    }
    n = c;
  }
  n.files.push(e);
}

function allFiles(n: Node): GitStatusEntry[] {
  return [...n.files, ...[...n.dirs.values()].flatMap(allFiles)];
}

/**
 * The rows of the list: a row per group, then (per group) the directories and files, or a flat list. A directory that only holds one
 * directory is joined with it (`src/views/order`). `collapsed` holds the keys of the rows that are folded.
 */
export function buildList(entries: GitStatusEntry[], opts: { flat: boolean; collapsed: ReadonlySet<string>; held?: ReadonlySet<string> }): ListRow[] {
  const rows: ListRow[] = [];
  for (const g of GROUPS) {
    const files = entries.filter((e) => (e.kind !== "conflicted" && opts.held?.has(e.path) ? "held" : groupOf(e)) === g.id);
    if (!files.length) continue;
    const key = `g:${g.id}`;
    const collapsed = opts.collapsed.has(key);
    rows.push({ type: "group", key, group: g.id, label: g.label, files, collapsed });
    if (collapsed) continue;
    if (opts.flat) {
      [...files]
        .sort((a, b) => byName(splitPath(a.path).name, splitPath(b.path).name) || byName(a.path, b.path))
        .forEach((entry) => rows.push({ type: "file", key: `f:${entry.path}`, depth: 1, entry, flat: true }));
      continue;
    }
    const root: Node = { name: "", path: "", dirs: new Map(), files: [] };
    files.forEach((e) => insert(root, e));
    const walk = (n: Node, depth: number) => {
      for (const d of [...n.dirs.values()].sort((a, b) => byName(a.name, b.name))) {
        // join a chain of directories that hold nothing but one directory
        let cur = d;
        let label = d.name;
        while (cur.files.length === 0 && cur.dirs.size === 1) {
          cur = [...cur.dirs.values()][0];
          label += `/${cur.name}`;
        }
        const dk = `d:${g.id}:${cur.path}`;
        const folded = opts.collapsed.has(dk);
        rows.push({ type: "dir", key: dk, label, depth, files: allFiles(cur), collapsed: folded });
        if (!folded) walk(cur, depth + 1);
      }
      [...n.files]
        .sort((a, b) => byName(splitPath(a.path).name, splitPath(b.path).name))
        .forEach((entry) => rows.push({ type: "file", key: `f:${entry.path}`, depth, entry, flat: false }));
    };
    walk(root, 1);
  }
  return rows;
}

/** Every key that can be folded in the list (for 全部折叠). */
export function foldableKeys(entries: GitStatusEntry[]): string[] {
  const all = buildList(entries, { flat: false, collapsed: new Set() });
  return all.filter((r) => r.type !== "file").map((r) => r.key);
}

// ---- the checkbox model ----------------------------------------------------------------------------

/** `partial`: for a file with only some of its blocks ticked: the blocks that are in (`on`) of `total`, and the diff they belong to. */
export interface Selection {
  checked: Record<string, boolean>;
  partial: Record<string, { sig: string; on: number[]; total: number }>;
}

export type Check = "none" | "some" | "all";

export function fileCheck(path: string, sel: Selection): Check {
  if (!sel.checked[path]) return "none";
  const p = sel.partial[path];
  if (!p) return "all";
  return p.on.length === 0 ? "none" : p.on.length >= p.total ? "all" : "some";
}

export function filesCheck(files: GitStatusEntry[], sel: Selection): Check {
  const usable = files.filter(checkable);
  if (!usable.length) return "none";
  const states = usable.map((e) => fileCheck(e.path, sel));
  if (states.every((s) => s === "all")) return "all";
  if (states.every((s) => s === "none")) return "none";
  return "some";
}

/** The files the next commit includes: checked, committable, and still there. */
export function includedFiles(entries: GitStatusEntry[], sel: Selection): GitStatusEntry[] {
  return entries.filter((e) => checkable(e) && fileCheck(e.path, sel) !== "none");
}

/** Is the change of the file (or part of it) in the index? */
export const isStaged = (e: GitStatusEntry) => checkable(e) && !".?!".includes(e.index);

/**
 * What a commit takes while a merge is in progress: git commits the whole index then, so every staged file is in, whatever its tick says,
 * and there are no single blocks. A file with some blocks ticked that is not staged stays out (it was not asked for as a whole).
 */
export function mergeSelection(sel: Selection, entries: GitStatusEntry[]): Selection {
  const checked: Record<string, boolean> = {};
  for (const e of entries) checked[e.path] = isStaged(e) || fileCheck(e.path, sel) === "all";
  return { checked, partial: {} };
}

/** Tick or untick files; a file ticked as a whole has no partial selection. */
export function setFiles(sel: Selection, files: GitStatusEntry[], on: boolean): Selection {
  const checked = { ...sel.checked };
  const partial = { ...sel.partial };
  for (const e of files) {
    if (!checkable(e)) continue;
    checked[e.path] = on;
    delete partial[e.path];
  }
  return { checked, partial };
}

/**
 * Tick or untick one block of a file. Unticking the last block unticks the file, ticking all of them makes it a whole one; ticking a
 * block of an unticked file includes that block only.
 */
export function setBlock(sel: Selection, path: string, block: number, on: boolean, ids: number[], sig: string): Selection {
  const cur = sel.partial[path];
  const had = cur && cur.sig === sig ? new Set(cur.on) : sel.checked[path] ? new Set(ids) : new Set<number>();
  if (on) had.add(block);
  else had.delete(block);
  const checked = { ...sel.checked };
  const partial = { ...sel.partial };
  if (had.size === 0) {
    checked[path] = false;
    delete partial[path];
  } else if (had.size >= ids.length) {
    checked[path] = true;
    delete partial[path];
  } else {
    checked[path] = true;
    partial[path] = { sig, on: [...had].sort((a, b) => a - b), total: ids.length };
  }
  return { checked, partial };
}

/** The blocks of a file that are ticked: all of them unless a partial selection of this very diff says otherwise. */
export function blocksOn(sel: Selection, path: string, ids: number[], sig: string): Set<number> {
  if (!sel.checked[path]) return new Set();
  const p = sel.partial[path];
  return p && p.sig === sig ? new Set(p.on) : new Set(ids);
}

/** After the status changed: new tracked files are ticked, files that are gone are forgotten, what the user decided stays. */
export function reconcile(sel: Selection, seen: ReadonlySet<string>, entries: GitStatusEntry[]): { sel: Selection; seen: Set<string> } {
  const checked: Record<string, boolean> = {};
  const partial: Selection["partial"] = {};
  const now = new Set<string>();
  for (const e of entries) {
    now.add(e.path);
    if (seen.has(e.path) && e.path in sel.checked) checked[e.path] = sel.checked[e.path];
    else checked[e.path] = defaultChecked(e);
    if (sel.partial[e.path] && checked[e.path]) partial[e.path] = sel.partial[e.path];
  }
  return { sel: { checked, partial }, seen: now };
}

// ---- the message -------------------------------------------------------------------------------------

export const SUBJECT_MAX = 72;
export const HISTORY_MAX = 20;
export const HISTORY_KEY = "kovra.git.messages";

export const subjectTooLong = (msg: string) => [...(msg.split("\n")[0] ?? "")].length > SUBJECT_MAX;

export function pushHistory(list: string[], msg: string): string[] {
  const m = msg.trim();
  if (!m) return list;
  return [m, ...list.filter((x) => x !== m)].slice(0, HISTORY_MAX);
}

export function loadHistory(storage: Pick<Storage, "getItem"> | null): string[] {
  try {
    const v = JSON.parse(storage?.getItem(HISTORY_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, HISTORY_MAX) : [];
  } catch {
    return [];
  }
}

export function saveHistory(storage: Pick<Storage, "setItem"> | null, list: string[]) {
  try {
    storage?.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, HISTORY_MAX)));
  } catch {
    /* no storage: the list lives until the window closes */
  }
}

/** The first line of a message for a toast. */
export const subjectOf = (msg: string) => (msg.split("\n")[0] ?? "").trim();

/** `1 个文件` / `3 个文件`, and what is excluded. */
export const filesText = (n: number) => t("{n} 个文件", { n });
