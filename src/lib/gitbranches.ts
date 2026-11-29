// Logic of the branch popup and the branch operations without UI: the rows of the popup (groups,
// folders, stars, search), the submenu of a branch with the reasons for what is disabled, the texts of the notifications, remembered choices.
// No runtime imports, so `node --test` can run it directly.

import type { GitBranches, GitDepHint, GitLocalBranch, GitRemoteBranch, GitUpdateOutcome, GitUpdateMethod } from "./types";
import { colon, paren, sep, t } from "./i18n.ts";

/** Starred from the start (per repository, kept on this machine). */
export const DEFAULT_STARS = ["main", "master", "develop"];
/** Branches that are never force-pushed (the backend refuses too). */
export const PROTECTED = ["main", "master", "develop"];
export const isProtected = (name: string) => PROTECTED.includes(name);

export type BranchEntry = { kind: "local"; b: GitLocalBranch } | { kind: "remote"; b: GitRemoteBranch };

export type PopRow =
  | { kind: "group"; key: string; label: string; count: number; open: boolean; depth: number }
  | { kind: "folder"; key: string; label: string; depth: number; open: boolean; count: number }
  | { kind: "branch"; key: string; depth: number; entry: BranchEntry; label: string; starred: boolean; recent: boolean }
  | { kind: "empty"; key: string; text: string };

export const entryName = (e: BranchEntry) => e.b.name;

/** Does `name` match what was typed (every word of it, in any order, ignoring case)? */
export function matches(name: string, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const n = name.toLowerCase();
  return words.every((w) => n.includes(w));
}

/** `name` cut into runs, the ones that match a word of the query flagged (for the bold part). */
export function highlight(name: string, query: string): { text: string; hit: boolean }[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [{ text: name, hit: false }];
  const low = name.toLowerCase();
  const hit = new Array<boolean>(name.length).fill(false);
  for (const w of words) {
    let from = 0;
    for (;;) {
      const i = low.indexOf(w, from);
      if (i < 0) break;
      for (let k = i; k < i + w.length; k++) hit[k] = true;
      from = i + Math.max(1, w.length);
    }
  }
  const out: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < name.length; i++) {
    const last = out[out.length - 1];
    if (last && last.hit === hit[i]) last.text += name[i];
    else out.push({ text: name[i], hit: hit[i] });
  }
  return out;
}

interface Item {
  entry: BranchEntry;
  /** the name inside its group (a remote branch without its remote) */
  name: string;
}

/** Starred ones first, the rest as they come (latest commit first). */
function starFirst(items: Item[], stars: Set<string>, starKey: (i: Item) => string) {
  const s = items.filter((i) => stars.has(starKey(i)));
  return { starred: s, rest: items.filter((i) => !stars.has(starKey(i))) };
}

export interface RowOptions {
  query: string;
  stars: Set<string>;
  /** keys of the folded groups and folders */
  collapsed: Set<string>;
}

/** The rows of the popup. A search shows everything that matches, folders and groups open. */
export function buildRows(info: GitBranches, o: RowOptions): PopRow[] {
  const q = o.query.trim();
  const rows: PopRow[] = [];
  const open = (key: string) => !!q || !o.collapsed.has(key);
  const keep = (name: string) => !q || matches(name, q);

  const section = (group: string, label: string, items: Item[], depth: number, starKey: (i: Item) => string, rowKey: (i: Item) => string, recent = false) => {
    if (!items.length) return;
    const isOpen = open(group);
    rows.push({ kind: "group", key: group, label, count: items.length, open: isOpen, depth });
    if (!isOpen) return;
    const { starred, rest } = starFirst(items, o.stars, starKey);
    const leaf = (i: Item, d: number, label: string, isStar: boolean) => rows.push({ kind: "branch", key: rowKey(i), depth: d, entry: i.entry, label, starred: isStar, recent });
    for (const i of starred) leaf(i, depth + 1, i.name, true);
    if (recent) {
      for (const i of rest) leaf(i, depth + 1, i.name, false);
      return;
    }
    // `feature/x` and `feature/y` under a folder `feature/`
    const folders = new Map<string, Item[]>();
    for (const i of rest) {
      const at = i.name.indexOf("/");
      if (at > 0 && at < i.name.length - 1) {
        const f = i.name.slice(0, at);
        (folders.get(f) ?? folders.set(f, []).get(f)!).push(i);
      }
    }
    // folders and plain names in the order of their first branch
    const order: { folder?: string; item?: Item; at: number }[] = [];
    rest.forEach((i, idx) => {
      const at = i.name.indexOf("/");
      if (at > 0 && at < i.name.length - 1) {
        const f = i.name.slice(0, at);
        if (!order.some((x) => x.folder === f)) order.push({ folder: f, at: idx });
      } else order.push({ item: i, at: idx });
    });
    for (const x of order) {
      if (x.item) {
        leaf(x.item, depth + 1, x.item.name, false);
        continue;
      }
      const fkey = `${group}/${x.folder}`;
      const list = folders.get(x.folder!)!;
      const fopen = open(fkey);
      rows.push({ kind: "folder", key: fkey, label: `${x.folder}/`, depth: depth + 1, open: fopen, count: list.length });
      if (fopen) for (const i of list) leaf(i, depth + 2, i.name.slice(x.folder!.length + 1), false);
    }
  };

  const local: Item[] = info.local.filter((b) => keep(b.name)).map((b) => ({ entry: { kind: "local", b } as BranchEntry, name: b.name }));
  const byName = new Map(info.local.map((b) => [b.name, b]));
  const recent: Item[] = info.recent.filter((n) => byName.has(n) && keep(n)).map((n) => ({ entry: { kind: "local", b: byName.get(n)! } as BranchEntry, name: n }));
  // (a search lists every branch once, in its own group)
  if (!q) section("recent", t("最近"), recent, 0, (i) => `local:${i.name}`, (i) => `recent:${i.name}`, true);
  section("local", t("本地"), local, 0, (i) => `local:${i.name}`, (i) => `local:${i.name}`);
  const remotes = info.remotes.length ? info.remotes : [...new Set(info.remote.map((r) => r.remote))];
  const remoteItems = (rem: string): Item[] => info.remote.filter((r) => r.remote === rem && keep(r.name)).map((r) => ({ entry: { kind: "remote", b: r } as BranchEntry, name: r.short }));
  const total = remotes.reduce((n, r) => n + remoteItems(r).length, 0);
  if (total) {
    const ropen = open("remote");
    rows.push({ kind: "group", key: "remote", label: t("远程"), count: total, open: ropen, depth: 0 });
    if (ropen) {
      for (const rem of remotes) {
        const items = remoteItems(rem);
        if (!items.length) continue;
        // (one sub-group per remote, with the star of `origin/x` kept per full name)
        section(`remote:${rem}`, rem, items, 1, (i) => `remote:${(i.entry.b as GitRemoteBranch).name}`, (i) => `remote:${(i.entry.b as GitRemoteBranch).name}`);
      }
    }
  }
  if (!rows.length && q) rows.push({ kind: "empty", key: "empty", text: t("没有匹配的分支") });
  return rows;
}

// ---- the submenu of a branch --------------------------------------------------------------------

export interface MenuSpec {
  id: string;
  label: string;
  /** greyed out; `why` says why (shown on hover) */
  disabled?: boolean;
  why?: string;
  danger?: boolean;
  separator?: boolean;
}

export interface MenuContext {
  /** the name of the current branch, or the short hash of HEAD */
  cur: string;
  detached: boolean;
}

/** What can be done with a branch (`<x>` is the branch, `<cur>` the current one). */
export function submenuFor(e: BranchEntry, c: MenuContext): MenuSpec[] {
  const x = e.b.name;
  const detachedWhy = t("现在在 detached HEAD 上，没有当前分支可以合并或变基");
  const item = (id: string, label: string, extra: Partial<MenuSpec> = {}): MenuSpec => ({ id, label, ...extra });
  if (e.kind === "local" && e.b.current) {
    const up = e.b.upstream && !e.b.gone;
    return [
      item("newFrom", t("基于 '{x}' 新建分支…", { x })),
      item("update", t("更新"), { disabled: !up, why: up ? undefined : e.b.gone ? t("上游分支已经被删除") : t("这个分支还没有上游") }),
      item("push", t("推送…")),
      item("rename", t("重命名…")),
      { id: "sep0", label: "", separator: true },
      item("rebaseDialog", t("变基…"), { disabled: c.detached }),
    ];
  }
  if (e.kind === "local") {
    const b = e.b;
    const used = b.used_in ? t("{name} 已在 {label} 中使用，同一个分支不能同时在两个目录签出", { name: b.name, label: b.used_in.label }) : undefined;
    const up = b.upstream && !b.gone;
    return [
      item("checkout", t("签出"), { disabled: !!used, why: used }),
      item("newFrom", t("基于 '{x}' 新建分支…", { x })),
      item("checkoutRebase", t("签出并变基到 '{cur}'", { cur: c.cur }), { disabled: !!used, why: used }),
      { id: "sep1", label: "", separator: true },
      item("compare", t("与 '{cur}' 比较", { cur: c.cur })),
      item("diffWorktree", t("显示与工作区的差异")),
      { id: "sep2", label: "", separator: true },
      item("rebaseOnto", t("将 '{cur}' 变基到 '{x}'", { cur: c.cur, x }), { disabled: c.detached, why: c.detached ? detachedWhy : undefined }),
      item("merge", t("将 '{x}' 合并到 '{cur}'", { x, cur: c.cur }), { disabled: c.detached, why: c.detached ? detachedWhy : undefined }),
      item("mergeDialog", t("合并…"), { disabled: c.detached, why: c.detached ? detachedWhy : undefined }),
      item("rebaseDialog", t("变基…"), { disabled: c.detached, why: c.detached ? detachedWhy : undefined }),
      { id: "sep3", label: "", separator: true },
      item("update", t("更新（快进到上游）"), { disabled: !up, why: up ? undefined : b.gone ? t("上游分支已经被删除") : t("这个分支还没有上游") }),
      item("push", t("推送…")),
      item("rename", t("重命名…")),
      item("delete", t("删除"), { danger: true, disabled: !!used, why: used ? t("{name} 正在 {label} 中使用，不能删除", { name: b.name, label: b.used_in!.label }) : undefined }),
    ];
  }
  const dwhy = c.detached ? detachedWhy : undefined;
  return [
    item("checkout", e.b.local ? t("签出（本地分支 {local}）", { local: e.b.local }) : t("签出（创建同名的跟踪分支）")),
    item("newFrom", t("基于 '{x}' 新建分支…", { x })),
    { id: "sep1", label: "", separator: true },
    item("compare", t("与 '{cur}' 比较", { cur: c.cur })),
    item("diffWorktree", t("显示与工作区的差异")),
    { id: "sep2", label: "", separator: true },
    item("rebaseOnto", t("将 '{cur}' 变基到 '{x}'", { cur: c.cur, x }), { disabled: c.detached, why: dwhy }),
    item("merge", t("将 '{x}' 合并到 '{cur}'", { x, cur: c.cur }), { disabled: c.detached, why: dwhy }),
    item("mergeDialog", t("合并…"), { disabled: c.detached, why: dwhy }),
    item("rebaseDialog", t("变基…"), { disabled: c.detached, why: dwhy }),
    { id: "sep3", label: "", separator: true },
    item("deleteRemote", t("删除远程分支…"), { danger: true }),
  ];
}

// ---- remembered choices ---------------------------------------------------------------------------

type Store = Pick<Storage, "getItem" | "setItem"> | null;

export const repoKey = (projectId: string, repo: string) => `${projectId}::${repo}`;

export function loadStars(storage: Store, key: string): Set<string> {
  try {
    const raw = storage?.getItem(`kovra.git.stars.${key}`);
    if (raw == null) return new Set(DEFAULT_STARS.map((n) => `local:${n}`));
    const v = JSON.parse(raw);
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set(DEFAULT_STARS.map((n) => `local:${n}`));
  }
}

export function saveStars(storage: Store, key: string, stars: Set<string>) {
  try {
    storage?.setItem(`kovra.git.stars.${key}`, JSON.stringify([...stars]));
  } catch {
    /* not remembered */
  }
}

export function loadFolded(storage: Store): Set<string> {
  try {
    const v = JSON.parse(storage?.getItem("kovra.git.folded") ?? "[]");
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

export function saveFolded(storage: Store, folded: Set<string>) {
  try {
    storage?.setItem("kovra.git.folded", JSON.stringify([...folded]));
  } catch {
    /* not remembered */
  }
}

export function loadMethod(storage: Store, key: string): GitUpdateMethod | null {
  try {
    const v = storage?.getItem(`kovra.git.update.${key}`);
    return v === "merge" || v === "rebase" ? v : null;
  } catch {
    return null;
  }
}

export function saveMethod(storage: Store, key: string, m: GitUpdateMethod | null) {
  try {
    if (m) storage?.setItem(`kovra.git.update.${key}`, m);
    else (storage as Storage | null)?.removeItem?.(`kovra.git.update.${key}`);
  } catch {
    /* not remembered */
  }
}

// ---- texts ------------------------------------------------------------------------------------------

/** "获取完成：新增 1 个、更新 2 个、删除 1 个远程分支" */
export function fetchText(f: { new: number; updated: number; deleted: number } | null | undefined): string {
  if (!f) return t("已获取");
  const parts: string[] = [];
  if (f.new) parts.push(t("新增 {new} 个", { new: f.new }));
  if (f.updated) parts.push(t("更新 {updated} 个", { updated: f.updated }));
  if (f.deleted) parts.push(t("删除 {deleted} 个", { deleted: f.deleted }));
  return parts.length ? t("已获取：{p0}远程分支", { p0: parts.join(sep()) }) : t("已获取，没有新的内容");
}

/** The first line of the notification at the end of an update. */
export function updateText(o: GitUpdateOutcome): string {
  const how = o.method === "rebase" ? t("变基") : o.method === "ff" ? t("快进") : t("合并");
  if (o.conflicts) return t("更新遇到冲突（{how}），解决冲突后继续，或在页顶中止", { how });
  if (!o.sync.ok) return t("更新失败");
  if (o.up_to_date || (o.commits === 0 && o.files === 0)) return t("已经是最新");
  let text = t("更新了 {commits} 个提交、{files} 个文件", { commits: o.commits, files: o.files });
  if (o.stashed) text += o.stash_conflict ? t("；本地更改恢复时有冲突，储藏保留着") : t("；本地更改已先储藏、更新后恢复");
  return text;
}

/** "依赖文件变了：web/ui（package.json）。…" */
export function depsText(h: GitDepHint[]): string {
  const list = h.map((x) => `${x.service}${paren(x.files.map((f) => f.split("/").pop()).filter((v, i, a) => a.indexOf(v) === i).join(sep()))}`).join(sep());
  return t("依赖文件变了：{list}。Kovra 只在缺少依赖时自动安装，这次可能需要手动安装", { list });
}

/** The first install command of the hints, for 复制安装命令. */
export const installCommand = (h: GitDepHint[]): string | null => h.find((x) => x.install)?.install ?? null;

/** Files as the dialogs list them: at most `max`, then "还有 N 个". */
export function fileList(files: string[], max = 8): { shown: string[]; more: number } {
  return { shown: files.slice(0, max), more: Math.max(0, files.length - max) };
}

/** What the status bar says about a merge / rebase / cherry-pick in progress. */
export function stateText(d: { kind: string; target: string | null; branch: string | null; step: number; total: number; applying?: string | null; stop?: { kind: string; short: string; subject: string } | null }, conflicts: number): string {
  // a rebase that waits at an `edit` / `break`: nothing is in conflict, the user is asked to do something
  if (d.stop && !conflicts) return d.stop.kind === "edit" ? t("变基停在 {short} {subject}，供你修改{p2}", { short: d.stop.short, subject: d.stop.subject, p2: d.total ? t("（第 {step} / {total} 步）", { step: d.step, total: d.total }) : "" }) : t("变基在 {short} 之后暂停（break）{p1}", { short: d.stop.short, p1: d.total ? t("（第 {step} / {total} 步）", { step: d.step, total: d.total }) : "" });
  const n = conflicts ? t(" · {conflicts} 个文件有冲突", { conflicts }) : t(" · 冲突已解决");
  if (d.kind === "am") return t("正在应用补丁{p0}{p1}{n}", { p0: d.total ? t("，第 {step} / {total} 个", { step: d.step, total: d.total }) : "", p1: d.applying ? `${colon()}${d.applying}` : "", n });
  if (d.kind === "merge") return t("正在合并 '{p0}' 到 '{p1}'{n}", { p0: d.target ?? "?", p1: d.branch ?? "HEAD", n });
  if (d.kind === "rebase") return t("正在变基{p0}{p1}{n}", { p0: d.target ? t("到 '{target}'", { target: d.target }) : "", p1: d.total ? t("，第 {step} / {total} 个提交", { step: d.step, total: d.total }) : "", n });
  if (d.kind === "revert") return t("正在还原 {p0}{n}", { p0: d.target ?? t("提交"), n });
  return t("正在优选 {p0}{n}", { p0: d.target ?? t("提交"), n });
}

/** Name of the compare tab: "<x> ↔ <cur>" or "<x> ↔ 工作区". */
export const compareTitle = (x: string, other: string) => `${x} ↔ ${other}`;

/** The remote branch a push of `branch` to `target` ends up as, for the line on top of the push dialog. */
export const pushLine = (branch: string, remote: string, target: string) => `${branch} → ${remote} : ${target}`;

/** "刚刚", "5 分钟前", "3 小时前", "2 天前", "4 个月前", "2 年前". */
export function relTime(unixSeconds: number, nowMs: number): string {
  const s = Math.max(0, Math.floor(nowMs / 1000 - unixSeconds));
  if (s < 60) return t("刚刚");
  if (s < 3600) return t("{p0} 分钟前", { p0: Math.floor(s / 60) });
  if (s < 86400) return t("{p0} 小时前", { p0: Math.floor(s / 3600) });
  if (s < 86400 * 30) return t("{p0} 天前", { p0: Math.floor(s / 86400) });
  if (s < 86400 * 365) return t("{p0} 个月前", { p0: Math.floor(s / (86400 * 30)) });
  return t("{p0} 年前", { p0: Math.floor(s / (86400 * 365)) });
}

/** The star key of a branch entry (local `local:main`, remote `remote:origin/main`). */
export const starKeyOf = (e: BranchEntry) => `${e.kind}:${e.b.name}`;

/** The hover text of a branch row: the last commit. */
export function commitTip(e: BranchEntry, nowMs: number): string {
  return `${e.b.sha.slice(0, 7)} ${e.b.subject} · ${e.b.author} · ${relTime(e.b.time, nowMs)}`;
}
