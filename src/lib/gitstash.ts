// Texts and small decisions of the stash tab, the conflict list and the merge tool.
// No UI imports, so `node --test` can run it directly.

import type { GitConflictKind, GitOpDetail, GitStashEntry, GitStashFile } from "./types";
import { labels, paren, sep, t } from "./i18n.ts";

export const KIND_TEXT: Record<GitConflictKind, string> = labels({
  both_modified: "双方修改",
  both_added: "双方新增",
  deleted_by_us: "我方删除",
  deleted_by_them: "他方删除",
  both_deleted: "双方删除",
  added_by_us: "我方新增",
  added_by_them: "他方新增",
});

/** Smart operations of Kovra leave stashes whose message starts with `Kovra `: the badge says which one. */
export function smartLabel(e: Pick<GitStashEntry, "smart" | "message">): string | null {
  if (!e.smart) return null;
  const m = /^Kovra (\S+)/.exec(e.message);
  return m ? m[1] : "Kovra";
}

export const GROUP_TEXT: Record<GitStashFile["group"], string> = labels({ tracked: "已跟踪的更改", index: "暂存的更改", untracked: "未跟踪的文件" });

/** The files of a stash by group, in the order tracked, staged, untracked (empty groups left out). */
export function groupFiles(files: GitStashFile[]): { group: GitStashFile["group"]; label: string; files: GitStashFile[] }[] {
  return (["tracked", "index", "untracked"] as const).map((g) => ({ group: g, label: GROUP_TEXT[g], files: files.filter((f) => f.group === g) })).filter((g) => g.files.length);
}

/** What `我的` and `他们的` are called, for the operation in progress (none: a stash that was applied with conflicts). */
export function sideNames(op: string | null, d: Pick<GitOpDetail, "target" | "branch" | "applying"> | null | undefined, branch: string | null): { ours: string; theirs: string; note: string | null } {
  const cur = d?.branch ?? branch ?? t("当前分支");
  if (op === "merge") return { ours: cur, theirs: d?.target ?? t("被合并的分支"), note: null };
  if (op === "rebase") return { ours: d?.target ?? t("变基的目标"), theirs: d?.applying ?? t("正在应用的提交"), note: t("变基时「我的」是正在变基到的分支，「他们的」是正在应用的提交（和 IDEA 一样，两边是反过来的）") };
  if (op === "cherry-pick") return { ours: cur, theirs: d?.applying ?? d?.target ?? t("被优选的提交"), note: null };
  if (op === "revert") return { ours: cur, theirs: t("还原 {p0}", { p0: d?.applying ?? d?.target ?? t("提交") }), note: null };
  if (op === "am") return { ours: cur, theirs: d?.applying ?? t("要应用的补丁"), note: null };
  return { ours: cur, theirs: t("储藏"), note: null };
}

/** What an operation did with the local changes that were in its way (the fields every outcome has). */
export interface SetAside {
  stashed?: boolean;
  /** putting them back left conflicts in files */
  stash_conflict?: boolean;
  /** they are still in the stash, for whatever reason; `stash_sha` names it */
  stash_kept?: boolean;
  stash_sha?: string | null;
}

/** "储藏 1a2b3c4": a stash as the texts name it (its number changes, its hash does not). */
export const stashName = (sha?: string | null) => (sha ? t("储藏 {sha}", { sha: sha.slice(0, 7) }) : t("储藏列表"));

/**
 * What the notification of an operation adds about the local changes. `back`: the words for changes that came back; `waits`: the operation
 * waits for the user.
 */
export function stashNote(o: SetAside, back: string, waits = false): string {
  const stash = stashName(o.stash_sha);
  if (o.stash_conflict) return t("。本地更改恢复时有冲突：储藏保留着（{stash}），冲突的文件在更改列表里", { stash });
  if (o.stash_kept) return waits ? t("。本地更改先收在{stash}里，结束后可以恢复", { stash }) : t("。本地更改没有放回工作区，它们在{stash}里", { stash });
  if (!o.stashed) return "";
  return waits ? t("。本地更改由 git 收着，变基结束时自动放回") : back;
}

/** The line of the state bar for conflicts that no merge / rebase / cherry-pick is behind. */
export const stashConflictText = (n: number) => (n ? t("有 {n} 个文件有冲突（没有进行中的合并或变基，比如应用储藏之后）：解决并标记为已解决即可，储藏仍然保留", { n }) : t("冲突已解决：储藏仍然保留，确认无误后可以在「储藏」标签里删除它"));

/** "3 个文件" with the groups it holds spelled out when there is more than one. */
export function filesSummary(files: GitStashFile[]): string {
  const n = (g: string) => files.filter((f) => f.group === g).length;
  const parts = [n("tracked") && t("{n} 个已跟踪", { n: n("tracked") }), n("index") && t("{n} 个暂存", { n: n("index") }), n("untracked") && t("{n} 个未跟踪", { n: n("untracked") })].filter(Boolean);
  const paths = new Set(files.map((f) => f.path)).size;
  return t("{paths} 个文件{p1}", { paths, p1: parts.length > 1 ? paren(parts.join(sep())) : "" });
}
