import { Archive, GitMerge, GitPullRequestArrow, Layers, Pause, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { abortOperation, continueOperation, skipOperation } from "../lib/gitactions";
import { continueRebase, modifyStoppedCommit } from "../lib/gittoolactions";
import { stateText } from "../lib/gitbranches";
import { stashConflictText } from "../lib/gitstash";
import { openConflicts } from "../lib/gitstashactions";
import { findKept, restoreKept } from "../lib/gitkept";
import { opName } from "../lib/gitlog";
import { ask, forgetKept, offerMessage, useGitUi, useKept } from "../lib/gitstore";
import { useStore } from "../lib/store";
import type { GitStashEntry, GitStatus } from "../lib/types";
import { Button } from "./Button";
import { t } from "../lib/i18n";

/** The commit message git prepared for a merge, without its `#` comment lines. */
export const mergeMessage = (m: string | null | undefined) =>
  (m ?? "")
    .split("\n")
    .filter((l) => !l.startsWith("#"))
    .join("\n")
    .trim();

/**
 * The local changes that an operation set aside and that are not back in the files: which stash has them, and (once nothing is in progress)
 * the button that brings them back. While a rebase holds them itself, it only says so.
 */
export function LocalChangesBar({ path, status }: { path: string; status: GitStatus }) {
  const pid = useStore((s) => s.projectId);
  const sha = useKept(path);
  const [entry, setEntry] = useState<GitStashEntry | null>(null);
  const [busy, setBusy] = useState(false);
  // (it can be applied or dropped anywhere: the list says whether it is still there)
  useEffect(() => {
    if (!pid || !sha) return setEntry(null);
    let live = true;
    void findKept(pid, path).then(
      (e) => live && setEntry(e),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [pid, path, sha, status]);
  const op = status.operation;
  const held = op === "rebase" && !!status.op_detail?.autostash;
  const conflicts = status.entries.some((e) => e.kind === "conflicted");
  const here = entry && entry.sha === sha ? entry : null;
  if (!held && !here) return null;
  const text = held
    ? t("本地更改由 git 收着，变基结束时自动放回工作区")
    : op
      ? t("本地更改收在储藏“{message}”（{hash}）里，{op}结束后可以恢复", { message: here!.message, hash: here!.sha.slice(0, 7), op: opName(op) })
      : t("本地更改没有放回工作区，它们在储藏“{message}”（{hash}）里", { message: here!.message, hash: here!.sha.slice(0, 7) });
  return (
    <div role="status" data-testid="git-kept-bar" data-sha={here?.sha} className="flex min-h-[34px] shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-panel2 px-5 py-1 text-[13px] max-[1000px]:px-4">
      <Archive size={14} className="shrink-0 text-muted" aria-hidden />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{text}</span>
      {here && !op && pid && (
        <>
          <Button className="!h-7 shrink-0" data-testid="kept-restore" busy={busy} disabled={conflicts} why={conflicts ? t("先解决有冲突的文件") : undefined} onClick={() => (setBusy(true), void restoreKept(pid, path, here.sha).finally(() => setBusy(false)))}>
            {t("恢复本地更改")}
          </Button>
          <Button className="!h-7 shrink-0" data-testid="kept-dismiss" data-tip={t("不再提示。储藏保留着，随时可以在「储藏与搁置」标签里应用")} onClick={() => forgetKept(path, here.sha)}>
            {t("暂不恢复")}
          </Button>
        </>
      )}
    </div>
  );
}

/**
 * The bar under the page header while a merge, rebase or cherry-pick is in progress, whoever started it:
 * what is going on, how many files still have conflicts, 中止 and 继续.
 */
export function GitStateBar({ path, status }: { path: string; status: GitStatus }) {
  const op = status.operation;
  const d = status.op_detail;
  const setGitTab = useStore((s) => s.setGitTab);
  const notify = useStore((s) => s.notify);
  const continueTick = useGitUi((s) => s.continueTick);
  const cont = useRef<HTMLButtonElement>(null);
  const conflictsNow = status.entries.filter((e) => e.kind === "conflicted").length;
  // the last conflict was settled: 继续 is the next thing to do. The status and the dialog that was open change under it, and whatever
  // has the focus may vanish with them (the focus falls to the page): for a moment it is taken to 继续 whenever nothing has it
  useEffect(() => {
    if (continueTick && !conflictsNow) cont.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [continueTick, conflictsNow]);
  useEffect(() => {
    if (!continueTick) return;
    const until = Date.now() + 2500;
    const id = setInterval(() => {
      const b = cont.current;
      const a = document.activeElement;
      if (Date.now() > until) return clearInterval(id);
      if (!b || b.disabled || a === b) return;
      if (!a || a === document.body) b.focus({ preventScroll: true });
    }, 100);
    return () => clearInterval(id);
  }, [continueTick]);
  const busy = useGitUi((s) => Object.values(s.ops).some((o) => o.path.replace(/\\/g, "/").toLowerCase() === path.replace(/\\/g, "/").toLowerCase()));
  const conflicts = conflictsNow;
  // conflicts with no operation behind them: a stash that was applied with conflicts
  if (!op && !conflicts) return null;
  if (!op)
    return (
      <div role="status" aria-live="polite" data-testid="git-state-bar" data-op="stash" data-conflicts={conflicts} className="flex min-h-[38px] shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--err-bd)] bg-[var(--err-bg)] px-5 py-1.5 text-[13px] text-err max-[1000px]:px-4">
        <Layers size={15} className="shrink-0" aria-hidden />
        <span className="min-w-0 flex-1  [overflow-wrap:anywhere]" data-testid="git-state-text">
          {stashConflictText(conflicts)}
        </span>
        <Button className="!h-7 shrink-0" variant="primary" data-testid="state-resolve" onClick={() => openConflicts(path)}>
          {t("解决…")}
        </Button>
      </div>
    );
  const detail = d ?? { kind: op, target: null, branch: status.branch, step: 0, total: 0, message: null };
  const merge = op === "merge";
  const go = () => {
    if (merge) {
      // a merge is finished with a commit: the message git prepared is put in the commit panel
      const text = mergeMessage(detail.message) || `Merge ${detail.target ?? "branch"} into ${detail.branch ?? "HEAD"}`;
      if (!offerMessage(path, text)) notify(t("提交面板里已有消息，没有换掉它；合并的消息在「提交消息历史」里"));
      setGitTab("commit", () => useGitUi.getState().focusMessage());
    } else if (op === "rebase") void continueRebase(path);
    else void continueOperation(path);
  };
  const why = conflicts ? t("还有 {conflicts} 个文件有冲突：在更改列表里解决后标记为已解决", { conflicts }) : undefined;
  const stop = op === "rebase" && !conflicts ? (d?.stop ?? null) : null;
  // at a stop, 跳过 throws the changes that are not committed away: asked first
  const dirtyFiles = status.entries.filter((e) => e.kind !== "untracked" && e.kind !== "ignored").length;
  const skip = async () => {
    if (stop && dirtyFiles) {
      const ok = await ask({ title: t("跳过并丢弃工作区的更改？"), body: t("工作区里有 {dirtyFiles} 个文件的更改还没有提交，跳过会把它们丢弃（保留 {short} 这个提交），然后继续变基。想保留它们，请先「修改这个提交」或提交。", { dirtyFiles, short: stop.short }), confirmLabel: t("丢弃并跳过"), danger: true });
      if (!ok) return;
    }
    await skipOperation(path);
  };
  const Icon = stop ? Pause : merge ? GitMerge : op === "revert" ? Undo2 : GitPullRequestArrow;
  const canSkip = op === "cherry-pick" || op === "revert" || op === "rebase" || op === "am";
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="git-state-bar"
      data-op={op}
      data-stop={stop?.kind}
      data-conflicts={conflicts}
      className={`flex min-h-[38px] shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b px-5 py-1.5 text-[13px] max-[1000px]:px-4 ${conflicts ? "border-[var(--err-bd)] bg-[var(--err-bg)] text-err" : "border-[var(--warn-bd)] bg-[var(--warn-bg)] text-warn"}`}
    >
      <Icon size={15} className="shrink-0" aria-hidden />
      <span className="min-w-0 flex-1  [overflow-wrap:anywhere]" data-testid="git-state-text">
        {stateText(detail, conflicts)}
      </span>
      {conflicts > 0 && (
        <Button className="!h-7 shrink-0 !bg-panel" data-testid="state-resolve" onClick={() => openConflicts(path)}>
          {t("解决…")}
        </Button>
      )}
      {stop?.kind === "edit" && (
        <Button className="!h-7 shrink-0 !bg-panel" data-testid="state-modify" disabled={busy} data-tip={t("打开提交页并勾上「修正上一次提交」，消息已填好")} onClick={() => void modifyStoppedCommit(path)}>
          {t("修改这个提交")}
        </Button>
      )}
      <Button className="!h-7 shrink-0 !border-[var(--err-bd)] !bg-panel !text-err hover:!bg-[var(--err-bg)]" data-testid="state-abort" disabled={busy} onClick={() => void abortOperation(path, op)}>
        {t("中止")}
      </Button>
      {canSkip && (
        <Button className="!h-7 shrink-0 !bg-panel" data-testid="state-skip" disabled={busy} data-tip={stop ? t("丢弃工作区里还没有提交的更改，保留这个提交，继续下一个") : t("放弃这一个提交，继续下一个")} onClick={() => void skip()}>
          {t("跳过")}
        </Button>
      )}
      <Button ref={cont} className="!h-7 shrink-0" variant="primary" data-testid="state-continue" disabled={busy || conflicts > 0} why={why} onClick={go}>
        {merge ? t("继续（去提交）") : t("继续")}
      </Button>
    </div>
  );
}
