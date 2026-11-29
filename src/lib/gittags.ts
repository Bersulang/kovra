// Logic of tags, remotes and "compare any two refs" without UI: version sorting, the tag menu and what makes
// an item grey, completion of refs, and the checks of the remotes dialog that need no git. No runtime imports, so `node --test` can run it directly.

import type { GitTagInfo, GitTagRemote } from "./types";
import { sep, t } from "./i18n.ts";

/** `v1.10.0-rc.1` -> [1, 10, 0] and the rest; null when the name has no number at all. */
export function versionParts(name: string): { nums: number[]; pre: string } | null {
  const m = /(\d+(?:\.\d+)*)(.*)$/.exec(name.replace(/^[^\d]*?(?=\d)/, ""));
  if (!m) return null;
  return { nums: m[1].split(".").map(Number), pre: m[2] };
}

/** Higher version first; a pre-release (`-rc.1`) comes after its release; names without a number go last, newest first. */
export function compareVersionsDesc(a: GitTagInfo, b: GitTagInfo): number {
  const x = versionParts(a.name);
  const y = versionParts(b.name);
  if (x && !y) return -1;
  if (!x && y) return 1;
  if (!x || !y) return b.time - a.time || a.name.localeCompare(b.name);
  const n = Math.max(x.nums.length, y.nums.length);
  for (let i = 0; i < n; i++) {
    const d = (y.nums[i] ?? 0) - (x.nums[i] ?? 0);
    if (d) return d;
  }
  if (x.pre !== y.pre) {
    if (!x.pre) return -1;
    if (!y.pre) return 1;
    return y.pre.localeCompare(x.pre, undefined, { numeric: true });
  }
  return b.time - a.time || a.name.localeCompare(b.name);
}

export type TagSort = "version" | "date";

export function sortTags(tags: GitTagInfo[], mode: TagSort): GitTagInfo[] {
  const l = tags.slice();
  return mode === "version" ? l.sort(compareVersionsDesc) : l.sort((a, b) => b.time - a.time || a.name.localeCompare(b.name));
}

export function filterTags(tags: GitTagInfo[], q: string): GitTagInfo[] {
  const text = q.trim().toLowerCase();
  return text ? tags.filter((x) => x.name.toLowerCase().includes(text) || x.subject.toLowerCase().includes(text) || x.sha.startsWith(text)) : tags;
}

// ---------------------------------------------------------------------------------------------
// the tag menu
// ---------------------------------------------------------------------------------------------

export interface TagEntry {
  id: "checkout" | "new-branch" | "compare" | "push" | "delete" | "copy";
  label: string;
  group: number;
  disabled?: boolean;
  why?: string;
  danger?: boolean;
}

/** The menu of a tag (the branch popup and the tag pills of the log): what it offers and why an item is grey. */
export function tagMenu(input: { name: string; cur: string; detachedAt?: string | null; sha: string; remotes: string[]; busy?: string | null }): TagEntry[] {
  const { name, cur, sha, remotes, busy } = input;
  const e = (id: TagEntry["id"], label: string, group: number, why?: string | null, danger?: boolean): TagEntry => ({ id, label, group, ...(why ? { disabled: true, why } : {}), ...(danger ? { danger: true } : {}) });
  return [
    e("checkout", t("签出（detached HEAD）"), 0, input.detachedAt === sha ? t("已经签出了这个标签") : busy),
    e("new-branch", t("基于此新建分支…"), 0),
    e("compare", t("与当前（{cur}）比较", { cur }), 1),
    e("push", t("推送到远程…"), 2, remotes.length ? null : t("这个仓库没有远程仓库")),
    e("delete", t("删除标签 {name}…", { name }), 2, null, true),
    e("copy", t("复制名称"), 3),
  ];
}

/** The text of the confirmation of deleting a tag and what is said about the remotes that were asked. */
export function deleteTagText(name: string, remotes: GitTagRemote[] | null): { body: string; withRemote: GitTagRemote[]; unknown: GitTagRemote[] } {
  const withRemote = (remotes ?? []).filter((r) => r.has === true);
  const unknown = (remotes ?? []).filter((r) => r.has === null);
  const body = t("本地的标签 {name} 会被删除。标签指向的提交不受影响。", { name });
  return { body, withRemote, unknown };
}

export function tagDeleteDone(name: string, deleted: string[], failed: [string, string][]): string {
  const where = deleted.length ? t("，并从 {p0} 删除", { p0: deleted.join(sep()) }) : "";
  const bad = failed.length ? t("；{p0} 上没能删除", { p0: failed.map(([r]) => r).join(sep()) }) : "";
  return t("已删除标签 {name}{where}{bad}", { name, where, bad });
}

// ---------------------------------------------------------------------------------------------
// completion of refs (compare any two refs)
// ---------------------------------------------------------------------------------------------

export interface RefChoice {
  name: string;
  kind: "branch" | "remote" | "tag";
  sub?: string;
}

/** Branches, remote branches and tags that match `q`: prefix matches first, at most `limit`. */
export function refSuggestions(all: RefChoice[], q: string, limit = 50): RefChoice[] {
  const text = q.trim().toLowerCase();
  if (!text) return all.slice(0, limit);
  const pre = all.filter((r) => r.name.toLowerCase().startsWith(text));
  const inside = all.filter((r) => !r.name.toLowerCase().startsWith(text) && r.name.toLowerCase().includes(text));
  return [...pre, ...inside].slice(0, limit);
}

/** Why `x` cannot be sent to the backend at all (an empty field, an option, spaces); `null` when only git can say if it exists. */
export function refShapeError(x: string): string | null {
  const text = x.trim();
  if (!text) return t("请填写分支、标签或提交");
  if (text.startsWith("-")) return t("不能以 - 开头");
  if (/\s/.test(text) || /[\u0000-\u001f]/.test(text)) return t("不能包含空格或控制字符");
  if (text.includes(":")) return t("不能包含 :");
  return null;
}

// ---------------------------------------------------------------------------------------------
// remotes
// ---------------------------------------------------------------------------------------------

/** An address with a password (`https://user:pass@host/…`) or a long token as the user name. */
export function hasCredentials(url: string): boolean {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url.trim());
  if (!m) return false;
  const at = m[1].lastIndexOf("@");
  if (at < 0) return false;
  const user = m[1].slice(0, at);
  return user.includes(":") || (user.length >= 20 && /^[A-Za-z0-9_-]+$/.test(user));
}

/** The address without what is before the `@` (for the advice "去掉用户名和密码"). */
export function stripCredentials(url: string): string {
  return url.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]*@/i, "$1");
}

/** The name a remote can have, as far as the window can tell without git (git checks the rest). */
export function remoteNameError(name: string, others: string[], ignore?: string): string | null {
  if (!name.trim()) return t("请填写名称");
  if (name !== name.trim() || /[\s\u0000-\u001f~^:?*[\\/@{]/.test(name) || name.startsWith("-") || name.startsWith(".") || name.endsWith(".") || name.includes("..")) return t("名称里不能有空格、斜杠和 ~ ^ : ? * [ \\ @ {，也不能以 - 或 . 开头");
  if (name !== ignore && others.includes(name)) return t("已经有名为 {name} 的远程仓库", { name });
  return null;
}

export function remoteUrlError(url: string): string | null {
  if (!url.trim()) return t("请填写地址");
  if (url !== url.trim()) return t("地址前后不能有空白");
  if (url.startsWith("-")) return t("地址不能以 - 开头");
  if (/^[a-z0-9]+::/i.test(url)) return t("不支持 ext:: 这类远程助手地址（它可以执行命令）");
  return null;
}
