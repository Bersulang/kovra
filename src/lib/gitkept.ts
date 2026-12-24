// Local changes that an operation (checkout, update, merge, rebase, pick) set aside in a stash and that did not come back: which stash of
// which worktree holds them, what the notifications say about them, and the way back. The stash is known by its hash, never by its place.

import { api } from "./api";
import { stashName, stashNote, type SetAside } from "./gitstash";
import { applyStash } from "./gitstashactions";
import { forgetKept, keep, keptOf } from "./gitstore";
import { useStore, type ToastItem } from "./store";
import type { GitStashEntry } from "./types";
import { t } from "./i18n.ts";

const st = () => useStore.getState();
const msg = (e: unknown) => String(e instanceof Error ? e.message : e);
type Actions = NonNullable<ToastItem["actions"]>;

/** The stash that holds the worktree's local changes, `null` when there is none (any more: it was applied or dropped somewhere else). */
export async function findKept(pid: string, path: string): Promise<GitStashEntry | null> {
  if (!keptOf(path)) return null;
  const list = await api.gitStashList(pid, path);
  for (let sha = keptOf(path); sha; sha = keptOf(path)) {
    const e = list.find((x) => x.sha === sha);
    if (e) return e;
    forgetKept(path, sha);
  }
  return null;
}

/** 恢复本地更改: take them out of the stash. */
export async function restoreKept(pid: string, path: string, sha: string): Promise<void> {
  try {
    const status = await api.gitStatus(pid, path);
    if (status.operation) return st().notify(t("还有没结束的操作（合并、变基等）：先继续或中止它，再恢复本地更改"), "error");
    const e = (await api.gitStashList(pid, path)).find((x) => x.sha === sha);
    if (!e) {
      forgetKept(path, sha);
      return st().notify(t("{stash} 已经不在了，可能已经恢复过", { stash: stashName(sha) }));
    }
    await applyStash(path, e, { pop: true }, pid);
  } catch (e) {
    st().notify(msg(e), "error");
  }
}

const restore = (path: string, sha: string): Actions => {
  const pid = st().projectId;
  return pid ? [{ label: t("恢复本地更改"), primary: true, fn: () => void restoreKept(pid, path, sha) }] : [];
};

export interface LocalChanges {
  /** what to add to the notification's text */
  note: string;
  /** they did not come back: the notification is not a plain success */
  kept: boolean;
  actions: Actions;
}

/**
 * What became of the local changes that an operation set aside. `back`: the words for "they are back"; `waits`: the operation waits for the
 * user (they can be restored when it is over).
 */
export function localChanges(path: string, o: SetAside, back = "", waits = false): LocalChanges {
  if (o.stash_kept && o.stash_sha && !o.stash_conflict) keep(path, o.stash_sha);
  const kept = !!(o.stash_kept || o.stash_conflict);
  return { note: stashNote(o, back, waits), kept, actions: kept && !waits && !o.stash_conflict && o.stash_sha ? restore(path, o.stash_sha) : [] };
}

/** The same at the end of an operation that had waited for the user: also what was set aside when it started. */
export async function localChangesAfter(path: string, o: SetAside): Promise<LocalChanges> {
  const pid = st().projectId;
  if (o.stash_kept || !pid) return localChanges(path, o);
  const e = await findKept(pid, path).catch(() => null);
  return e ? localChanges(path, { stash_kept: true, stash_sha: e.sha }) : { note: "", kept: false, actions: [] };
}
