import { ClipboardPaste, FileDown, FolderOpen, Info, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { integrate } from "../lib/gitactions";
import {
  applyChanges,
  compareWithBranch,
  continueRebase,
  getFromBranch,
  patchFileName,
  patchSels,
  runMerge,
  runDropTail,
  runRewrite,
  runShelve,
  savePatch,
  ticked,
} from "../lib/gittoolactions";
import {
  dropProblem,
  dropsTail,
  dropRequest,
  dropSummary,
  MERGE_CHIPS,
  mergeCommand,
  mergeOptionWhy,
  noMergeOpts,
  noRebaseOpts,
  patchSummary,
  REBASE_CHIPS,
  rebaseCommand,
  rebaseOptionWhy,
  rebasePreview,
  selectedOf,
  shelfDefaultName,
  squashMessage,
  squashRequest,
  squashSummary,
  type GotoCandidate,
  type MergeOpts,
  type RebaseOpts,
} from "../lib/gittools";
import { useDebounced } from "./GitFormParts";
import { useGitUi, type GitDialog } from "../lib/gitstore";
import { useStore } from "../lib/store";
import type { GitPatchCheck, GitPatchFile, GitRebasePlan } from "../lib/types";
import { Button } from "./Button";
import { RefField, useRefChoices, useRefInfo } from "./GitCompareRefs";
import { Modal, Skeleton, TextInput } from "./ui";
import { sep, t, tr } from "../lib/i18n";

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);
const DANGER = "btn-danger";

const Warn = ({ children, testid }: { children: React.ReactNode; testid?: string }) => (
  <div className="flex items-start gap-2 rounded-xl border border-[var(--warn-bd)] bg-[var(--warn-bg)] px-3.5 py-2.5 text-[13px] leading-[1.5] text-warn" role="status" data-testid={testid}>
    <TriangleAlert size={15} className="mt-0.5 shrink-0" />
    <span className="min-w-0 flex-1">{children}</span>
  </div>
);

const ErrBox = ({ children }: { children: React.ReactNode }) => (
  <div role="alert" className="flex items-start gap-2 rounded-xl border border-[var(--err-bd)] bg-[var(--err-bg)] px-3.5 py-2.5 text-[13px] text-err">
    <TriangleAlert size={15} className="mt-0.5 shrink-0" />
    <span className="min-w-0 flex-1 whitespace-pre-line [overflow-wrap:anywhere]">{children}</span>
  </div>
);

function Chips<T extends string>({ items, on, why, toggle, label }: { items: { id: T; label: string; tip: string }[]; on: Record<T, boolean>; why: (id: T) => string | null; toggle: (id: T) => void; label: string }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-1.5">
      {items.map((c) => {
        const w = why(c.id);
        return (
          <button
            key={c.id}
            type="button"
            aria-pressed={on[c.id]}
            aria-disabled={!!w}
            data-testid={`chip-${c.id}`}
            data-tip={w ?? c.tip}
            onClick={() => !w && toggle(c.id)}
            className={`inline-flex h-7 items-center rounded-full border px-3 font-mono text-[12px] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pine ${w ? "cursor-not-allowed border-line text-faint opacity-60" : on[c.id] ? "border-pine bg-[var(--accent-bg,var(--sel))] text-fg" : "border-line2 text-muted hover:bg-sel hover:text-fg"}`}
          >
            {c.label}
          </button>
        );
      })}
    </div>
  );
}

// ---- squash / drop commits -------------------------------------------------------------------------------------------------

function usePlan(path: string, oldest: string) {
  const pid = useStore((s) => s.projectId) ?? "";
  const [plan, setPlan] = useState<GitRebasePlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api
      .gitRebasePlan(pid, path, oldest)
      .then((p) => alive && setPlan(p))
      .catch((e) => alive && setError(msg(e)));
    return () => {
      alive = false;
    };
  }, [pid, path, oldest]);
  return { plan, error };
}

function CommitRows({ rows }: { rows: { hash: string; short: string; subject: string; pushed: boolean }[] }) {
  return (
    <ul className="max-h-[150px] list-none overflow-y-auto rounded-lg border border-line p-0" data-testid="rewrite-commits">
      {rows.map((c) => (
        <li key={c.hash} className="flex h-7 items-center gap-2 px-3 text-[13px]">
          <span className="w-[54px] shrink-0 font-mono text-[12px] text-faint">{c.short}</span>
          <span className="min-w-0 flex-1 truncate" title={c.subject}>
            {c.subject}
          </span>
          {c.pushed && <span className="shrink-0 rounded border border-line px-1 text-[11px] text-muted">{t("已推送")}</span>}
        </li>
      ))}
    </ul>
  );
}

/** 压缩提交…: the selected commits become one; the message is edited here. */
export function SquashDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "squash" }>; onClose: () => void }) {
  const { plan, error } = usePlan(d.path, d.hashes[0]);
  const [text, setText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const picked = useMemo(() => (plan ? selectedOf(plan, d.hashes) : []), [plan, d.hashes]);
  useEffect(() => {
    if (plan && text == null) setText(squashMessage(selectedOf(plan, d.hashes)));
  }, [plan, text, d.hashes]);
  useEffect(() => {
    if (plan) setTimeout(() => area.current?.focus({ preventScroll: true }), 0);
  }, [plan]);
  const missing = plan && picked.length !== d.hashes.length ? t("所选的提交和分支上的对不上（分支动过了？），请关闭后重新选择") : null;
  const between = plan ? plan.commits.length - picked.length : 0;
  const sum = squashSummary(picked.length, picked.filter((c) => c.pushed).length);
  const why = !plan ? t("正在读取…") : missing ? missing : !(text ?? "").trim() ? t("消息不能是空的") : undefined;
  const go = async () => {
    if (!plan || why || busy) return;
    setBusy(true);
    onClose();
    await runRewrite(d.path, squashRequest(plan, d.hashes, (text ?? "").replace(/\s+$/, "")), t("压缩提交"));
  };
  return (
    <Modal
      title={t("压缩提交")}
      width={600}
      onClose={onClose}
      footer={
        <>
          <span className="min-w-0 flex-1 truncate text-[12px] text-muted" data-testid="squash-summary">
            {plan ? sum.text : ""}
          </span>
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="squash-ok" disabled={!!why} why={why} busy={busy} onClick={() => void go()}>
            {t("压缩")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4">
        {error && <ErrBox>{error}</ErrBox>}
        {!plan && !error && <Skeleton className="h-24 w-full" />}
        {plan && (
          <>
            <CommitRows rows={picked} />
            {between > 0 && (
              <p className="flex items-start gap-1.5 text-[12px] text-muted" data-testid="squash-gap">{tr("{info}所选提交不相邻：它们会被挪到最早那个提交的位置，其间的 {between} 个提交顺序不变。", { info: <Info size={13} className="mt-0.5 shrink-0" />, between })}</p>
            )}
            {sum.warn && <Warn testid="squash-pushed">{sum.warn}</Warn>}
            {missing && <ErrBox>{missing}</ErrBox>}
            <div>
              <label htmlFor="squash-msg" className="mb-1 block text-[12px] text-muted">
                {t("合并后的消息（预填了所选提交的消息，最早的在前）")}
              </label>
              <textarea
                ref={area}
                id="squash-msg"
                data-testid="squash-message"
                value={text ?? ""}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") (e.preventDefault(), void go());
                }}
                rows={8}
                spellCheck={false}
                className="block max-h-[260px] min-h-[120px] w-full resize-y rounded-lg border border-line bg-panel px-2.5 py-2 font-mono text-[13px] leading-[19px] outline-none focus:border-pine"
              />
              <p className="mt-1 text-[12px] text-faint">{t("Ctrl+Enter 确认。完成后可以在通知里撤销。")}</p>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

/** 删除提交: the selected commits disappear from the branch (asked once, in the colour of danger). */
export function DropCommitsDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "dropCommits" }>; onClose: () => void }) {
  const { plan, error } = usePlan(d.path, d.hashes[0]);
  const [busy, setBusy] = useState(false);
  const picked = useMemo(() => (plan ? selectedOf(plan, d.hashes) : []), [plan, d.hashes]);
  const problem = plan ? (picked.length !== d.hashes.length ? t("所选的提交和分支上的对不上（分支动过了？），请关闭后重新选择") : dropProblem(plan, d.hashes)) : null;
  const sum = dropSummary(picked.length, picked.filter((c) => c.pushed).length);
  const why = !plan ? t("正在读取…") : (problem ?? undefined);
  const go = async () => {
    if (!plan || why || busy) return;
    setBusy(true);
    onClose();
    if (dropsTail(plan, d.hashes)) await runDropTail(d.path, plan);
    else await runRewrite(d.path, dropRequest(plan, d.hashes), t("删除提交"));
  };
  return (
    <Modal
      title={d.hashes.length === 1 ? t("删除这个提交？") : t("删除这 {hashesCount} 个提交？", { hashesCount: d.hashes.length })}
      width={560}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" className={DANGER} data-primary data-testid="drop-ok" disabled={!!why} why={why} busy={busy} onClick={() => void go()}>
            {t("删除提交")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4">
        {error && <ErrBox>{error}</ErrBox>}
        {!plan && !error && <Skeleton className="h-20 w-full" />}
        {plan && (
          <>
            <p className="text-[13px] leading-6" data-testid="drop-summary">{tr("{text}。它们之后的提交会接到它们前面的提交上；有更改重叠时可能停在冲突上，状态条里可以继续或中止。", { text: sum.text })}</p>
            <CommitRows rows={picked} />
            {sum.warn && <Warn testid="drop-pushed">{sum.warn}</Warn>}
            {problem && <ErrBox>{problem}</ErrBox>}
            <p className="text-[12px] text-faint">{t("完成后可以在通知里撤销。")}</p>
          </>
        )}
      </div>
    </Modal>
  );
}

// ---- merge, rebase dialogs ------------------------------------------------------------------------------------------------------

/** 合并…: the branch to merge into the current one, and the options of `git merge` (IDEA's Modify options). */
export function MergeDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "merge" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const { choices, current } = useRefChoices(pid, d.path);
  const [target, setTarget] = useState(d.target ?? "");
  const [opts, setOpts] = useState<MergeOpts>(noMergeOpts);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const ref = useRefInfo(pid, d.path, target);
  const toggle = (id: keyof MergeOpts) => setOpts((o) => ({ ...o, [id]: !o[id] }));
  const cmd = mergeCommand(target, opts, message);
  const same = !!current && target.trim() === current;
  const why = !target.trim() ? t("填写要合并的分支") : ref.shape ? ref.shape : !ref.settled || !ref.info ? t("正在检查…") : !ref.info.ok ? t("找不到这个分支") : same ? t("不能把当前分支合并到它自己") : opts.message && !message.trim() ? t("填写合并消息，或取消 -m 消息") : undefined;
  const left = opts.squash || opts.no_commit;
  const go = async () => {
    if (why || busy) return;
    setBusy(true);
    onClose();
    await runMerge(d.path, { kind: "merge", target: target.trim(), no_ff: opts.no_ff, ff_only: opts.ff_only, squash: opts.squash, no_commit: opts.no_commit, message: opts.message ? message.trim() : null });
  };
  return (
    <Modal
      title={t("合并到 {p0}", { p0: current ?? t("当前分支") })}
      width={580}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="merge-ok" disabled={!!why} why={why} busy={busy} onClick={() => void go()}>
            {t("合并")}
          </Button>
        </>
      }
    >
      <form
        className="space-y-3.5 px-5 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          void go();
        }}
      >
        <RefField label={t("要合并进来的分支")} value={target} onChange={setTarget} choices={choices.filter((c) => c.kind !== "tag" || true)} info={ref.info} shape={ref.shape} testid="merge-target" autoFocus />
        <div>
          <div className="mb-1.5 text-[12px] text-muted">{t("选项")}</div>
          <Chips items={MERGE_CHIPS} on={opts} why={(id) => mergeOptionWhy(opts, id)} toggle={toggle} label={t("合并选项")} />
        </div>
        {opts.message && (
          <TextInput data-testid="merge-message" aria-label={t("合并消息")} placeholder={t("合并提交的消息")} value={message} onChange={(e) => setMessage(e.target.value)} />
        )}
        <div>
          <div className="mb-1 text-[12px] text-muted">{t("将执行")}</div>
          <code className="block overflow-x-auto whitespace-nowrap rounded-lg border border-line bg-subtle px-3 py-2 font-mono text-[12px]" data-testid="merge-command">
            {cmd}
          </code>
        </div>
        {left && (
          <p className="flex items-start gap-1.5 text-[12px] text-muted" data-testid="merge-note">
            <Info size={13} className="mt-0.5 shrink-0" />
            {opts.squash ? t("--squash：合并的更改留在工作区，不创建提交，也不记录这次合并；消息会预先填进提交页。") : t("--no-commit：合并完成但先不提交，结果留在工作区；在提交页检查后提交（页顶的状态条会提醒）。")}
          </p>
        )}
      </form>
    </Modal>
  );
}

/** 变基…: onto what, optionally from where (`--onto`), with the options; 交互式 goes on to the dialog of the interactive rebase. */
export function RebaseOntoDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "rebaseOnto" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const { choices, current } = useRefChoices(pid, d.path);
  const [onto, setOnto] = useState(d.target ?? "");
  const [from, setFrom] = useState("");
  const [useFrom, setUseFrom] = useState(false);
  const [opts, setOpts] = useState<RebaseOpts>(noRebaseOpts);
  const [count, setCount] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const a = useRefInfo(pid, d.path, onto);
  const b = useRefInfo(pid, d.path, useFrom ? from : "HEAD");
  const upstream = useFrom ? from.trim() : onto.trim();
  const dUp = useDebounced(upstream, 200);
  useEffect(() => {
    setCount(null);
    if (!dUp || (useFrom ? !b.ok : !a.ok)) return;
    let alive = true;
    api.gitRangeCount(pid, d.path, dUp, "HEAD").then((n) => alive && setCount(n)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pid, d.path, dUp, a.ok, b.ok, useFrom]);
  const toggle = (id: keyof RebaseOpts) => setOpts((o) => ({ ...o, [id]: !o[id] }));
  const same = !!current && onto.trim() === current;
  const why = !onto.trim() ? t("填写要变基到的分支") : a.shape ? a.shape : !a.settled || !a.info ? t("正在检查…") : !a.info.ok ? t("找不到这个分支") : same && !useFrom ? t("不能把当前分支变基到它自己") : useFrom && !from.trim() ? t("填写起点，或取消「指定起点」") : useFrom && !b.ok ? (b.shape ?? t("起点找不到")) : count === 0 ? t("没有要变基的提交") : undefined;
  const go = async () => {
    if (why || busy) return;
    setBusy(true);
    onClose();
    if (opts.interactive) useGitUi.getState().setDialog({ kind: "rebase", path: d.path, hash: "", upstream: upstream, onto: onto.trim() });
    else await integrate(d.path, { kind: "rebase", target: onto.trim(), upstream: useFrom ? from.trim() : null, rebase_merges: opts.rebase_merges, keep_empty: opts.keep_empty }, t("变基"));
  };
  return (
    <Modal
      title={t("变基 {p0}", { p0: current ?? t("当前分支") })}
      width={580}
      onClose={onClose}
      footer={
        <>
          <span className="min-w-0 flex-1 truncate text-[12px] text-muted" data-testid="rebase-preview">
            {rebasePreview(count, onto)}
          </span>
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="rebase-ok" disabled={!!why} why={why} busy={busy} onClick={() => void go()}>
            {opts.interactive ? t("下一步：排序…") : t("变基")}
          </Button>
        </>
      }
    >
      <form
        className="space-y-3.5 px-5 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          void go();
        }}
      >
        <RefField label={t("变基到（onto）")} value={onto} onChange={setOnto} choices={choices} info={a.info} shape={a.shape} testid="rebase-onto" autoFocus />
        <div>
          <label className="flex w-fit cursor-pointer items-center gap-2 text-[13px]">{tr("{input}从…开始（{span} 的起点）", { input: <input type="checkbox" data-testid="rebase-use-from" checked={useFrom} onChange={(e) => setUseFrom(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />, span: <span className="font-mono">--onto</span> })}</label>
          {useFrom && (
            <div className="mt-2">
              <RefField label={t("起点（这个提交之后的提交会被接过去）")} value={from} onChange={setFrom} choices={choices} info={b.info} shape={from.trim() ? b.shape : null} testid="rebase-from" />
            </div>
          )}
        </div>
        <div>
          <div className="mb-1.5 text-[12px] text-muted">{t("选项")}</div>
          <Chips items={REBASE_CHIPS} on={opts} why={(id) => rebaseOptionWhy(opts, id)} toggle={toggle} label={t("变基选项")} />
        </div>
        <div>
          <div className="mb-1 text-[12px] text-muted">{t("将执行")}</div>
          <code className="block overflow-x-auto whitespace-nowrap rounded-lg border border-line bg-subtle px-3 py-2 font-mono text-[12px]" data-testid="rebase-command">
            {rebaseCommand(onto, useFrom ? from : "", opts)}
          </code>
        </div>
      </form>
    </Modal>
  );
}

// ---- shelve ---------------------------------------------------------------------------------------------------------------------------

/** 搁置…: a name and the files (the ticked ones, or those it was opened on); they leave the worktree. */
export function ShelveDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "shelve" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const message = useGitUi((s) => s.per[d.path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()]?.message ?? "");
  const [files, setFiles] = useState<string[] | null>(d.files.length ? d.files : null);
  const [name, setName] = useState("");
  const [running, setRunning] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const touched = useRef(false);
  useEffect(() => {
    if (files) return;
    let alive = true;
    void ticked(d.path).then((f) => alive && setFiles(f));
    return () => {
      alive = false;
    };
  }, [files, d.path]);
  useEffect(() => {
    if (files && !touched.current) setName(shelfDefaultName(files, message));
  }, [files, message]);
  useEffect(() => {
    let alive = true;
    api.gitRunning(pid, d.path).then((r) => alive && setRunning(r)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pid, d.path]);
  const why = !files ? t("正在读取…") : !files.length ? t("没有选中要搁置的文件：先在提交页勾选，或在文件上点右键") : !name.trim() ? t("给它起个名字") : undefined;
  const go = async () => {
    if (why || busy || !files) return;
    setBusy(true);
    const item = await runShelve(d.path, name.trim(), files);
    if (item) onClose();
    else setBusy(false);
  };
  return (
    <Modal
      title={t("搁置更改")}
      width={520}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="shelve-ok" disabled={!!why} why={why} busy={busy} onClick={() => void go()}>
            {t("搁置")}
          </Button>
        </>
      }
    >
      <form
        className="space-y-3 px-5 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          void go();
        }}
      >
        <div>
          <label htmlFor="shelve-name" className="mb-1 block text-[12px] text-muted">
            {t("名称")}
          </label>
          <TextInput id="shelve-name" data-testid="shelve-name" autoFocus value={name} onChange={(e) => ((touched.current = true), setName(e.target.value))} placeholder={t("比如：登录页的实验")} />
        </div>
        <div>
          <div className="mb-1 text-[12px] text-muted">{files ? t("{filesCount} 个文件", { filesCount: files.length }) : t("文件")}</div>
          {!files ? (
            <Skeleton className="h-16 w-full" />
          ) : (
            <ul className="max-h-[150px] list-none overflow-y-auto rounded-lg border border-line p-0" data-testid="shelve-files">
              {files.map((f) => (
                <li key={f} className="flex h-6 items-center px-3 font-mono text-[12px]" title={f}>
                  <span className="min-w-0 truncate">{f}</span>
                </li>
              ))}
              {files.length === 0 && <li className="px-3 py-2 text-[13px] text-muted">{t("没有文件")}</li>}
            </ul>
          )}
        </div>
        <p className="text-[12px] leading-5 text-muted">
          {t("这些更改会从工作区移走，保存在 Kovra 自己的目录里（不进暂存区、不进 git 历史）。只勾选了一部分块的文件只搁置勾选的那些块。可以在「储藏与搁置」里恢复，全部或挑文件。")}
        </p>
        {running.length > 0 && (
          <p className="text-[12px] text-muted" data-testid="shelve-running">{tr("{p0} 正在这个工作树里运行：搁置会改工作区的文件，不会停止服务（和回滚更改一样）。", { p0: running.join(sep()) })}</p>
        )}
      </form>
    </Modal>
  );
}

// ---- patches --------------------------------------------------------------------------------------------------------------------------

/** The lines of a patch as a read-only preview (additions and deletions in their colours, at most 400 lines). */
function PatchPreview({ text, testid }: { text: string; testid: string }) {
  const lines = useMemo(() => text.split("\n"), [text]);
  const shown = lines.slice(0, 400);
  return (
    <pre className="max-h-[240px] overflow-auto rounded-lg border border-line bg-subtle px-3 py-2 font-mono text-[12px] leading-[17px]" data-testid={testid} tabIndex={0} aria-label={t("补丁预览")}>
      {shown.map((l, i) => (
        <div key={i} className={l.startsWith("+") && !l.startsWith("+++") ? "text-ok" : l.startsWith("-") && !l.startsWith("---") ? "text-err" : l.startsWith("@@") ? "text-ext" : l.startsWith("diff ") || l.startsWith("From ") ? "font-semibold" : "text-muted"}>
          {l || " "}
        </div>
      ))}
      {lines.length > shown.length && <div className="text-faint">{tr("… 还有 {p0} 行", { p0: lines.length - shown.length })}</div>}
    </pre>
  );
}

/** 创建补丁…: of the selected changes, of commits (`format-patch`) or of a shelved item; to a file or the clipboard. */
export function PatchCreateDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "patchCreate" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const notify = useStore((s) => s.notify);
  const [files, setFiles] = useState<GitPatchFile[] | null>(null);
  const [info, setInfo] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [single, setSingle] = useState(true);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    const src = d.source;
    const run = async () => {
      if (src.kind === "changes") {
        const sels = await patchSels(pid, d.path, src.files);
        const patch = await api.gitPatchCreate(pid, d.path, sels);
        setInfo(t("{files} 个文件{p1}", { files: patch.files, p1: patch.binary ? t("（{binary} 个二进制）", { binary: patch.binary }) : "" }));
        return [{ name: "changes.patch", text: patch.text }];
      }
      if (src.kind === "commits") {
        const l = await api.gitPatchCommits(pid, d.path, src.hashes);
        setInfo(t("{lCount} 个提交（git format-patch 的格式，可以用「应用补丁」作为提交应用）", { lCount: l.length }));
        return l;
      }
      const text = await api.gitShelfPatch(pid, d.path, src.id);
      setInfo(t("搁置项「{name}」的全部更改", { name: src.name }));
      return [{ name: `${src.name.replace(/[\\/:*?"<>|\s]+/g, "-") || "shelf"}.patch`, text: text }];
    };
    void run()
      .then((l) => alive && setFiles(l))
      .catch((e) => alive && setError(msg(e)));
    return () => {
      alive = false;
    };
  }, [pid, d.path, d.source]);
  const joined = files ? files.map((f) => f.text).join(files.length > 1 ? "" : "") : "";
  const many = d.source.kind === "commits" && (files?.length ?? 0) > 1;
  const defaultName = d.source.kind === "commits" ? (many && !single ? files![0].name : patchFileName(null, d.source.hashes.length === 1 ? d.source.hashes : undefined)) : d.source.kind === "shelf" ? (files?.[0]?.name ?? "shelf.patch") : "changes.patch";
  const copy = async () => {
    if (await copyText(joined)) {
      notify(t("补丁已复制到剪贴板"));
      onClose();
    } else {
      notify(t("无法写入剪贴板"), "error");
    }
  };
  const save = async () => {
    if (!files || busy) return;
    setBusy(true);
    try {
      if (many && !single) {
        const dest = await api.pickSaveFile(files[0].name);
        if (!dest) return;
        const dir = dest.replace(/[^\\/]*$/, "");
        for (const f of files) await api.gitSaveText(`${dir}${f.name}`, f.text);
        notify(t("已保存 {filesCount} 个补丁文件到 {dir}", { filesCount: files.length, dir }), "info", undefined, { life: 8000, actions: [{ label: t("在资源管理器中显示"), fn: () => void api.reveal(`${dir}${files[0].name}`) }] });
        onClose();
        return;
      }
      const dest = await savePatch(joined, defaultName);
      if (!dest) return;
      notify(t("补丁已保存到 {dest}", { dest }), "info", undefined, { life: 8000, actions: [{ label: t("在资源管理器中显示"), fn: () => void api.reveal(dest) }] });
      onClose();
    } catch (e) {
      notify(msg(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={t("创建补丁")}
      width={640}
      onClose={onClose}
      footer={
        <>
          <span className="min-w-0 flex-1 truncate text-[12px] text-muted" data-testid="patch-info">
            {files ? info : ""}
          </span>
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button data-testid="patch-copy" disabled={!files} why={files ? undefined : t("正在生成…")} onClick={() => void copy()}>
            {t("复制到剪贴板")}
          </Button>
          <Button variant="primary" data-primary data-testid="patch-save" disabled={!files} why={files ? undefined : t("正在生成…")} busy={busy} onClick={() => void save()}>
            <FileDown size={14} /> {t("保存为文件…")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4">
        {error && <ErrBox>{error}</ErrBox>}
        {!files && !error && <Skeleton className="h-24 w-full" />}
        {files && (
          <>
            {many && (
              <div role="radiogroup" aria-label={t("输出方式")} className="flex gap-4 text-[13px]">
                <label className="flex cursor-pointer items-center gap-1.5">{tr("{input} 合成一个文件", { input: <input type="radio" name="patch-out" data-testid="patch-single" checked={single} onChange={() => setSingle(true)} className="accent-[var(--accent)]" /> })}</label>
                <label className="flex cursor-pointer items-center gap-1.5">{tr("{input} 每个提交一个文件", { input: <input type="radio" name="patch-out" data-testid="patch-multi" checked={!single} onChange={() => setSingle(false)} className="accent-[var(--accent)]" /> })}</label>
              </div>
            )}
            <PatchPreview text={joined} testid="patch-preview" />
            <p className="text-[12px] text-faint">{t("补丁只保存在本机，不会上传。")}</p>
          </>
        )}
      </div>
    </Modal>
  );
}

const KIND_TEXT: Record<string, { t: string; cls: string }> = {
  get added() { return { t: t("新增§状态"), cls: "text-ok" }; },
  get modified() { return { t: t("修改§状态"), cls: "text-warn" }; },
  get deleted() { return { t: t("删除§状态"), cls: "text-err" }; },
  get renamed() { return { t: t("重命名§状态"), cls: "text-ext" }; },
};

/** 应用补丁…: a file or the clipboard; checked first (what it changes, whether it applies), then applied. */
export function PatchApplyDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "patchApply" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const notify = useStore((s) => s.notify);
  const [text, setText] = useState(d.text ?? "");
  const [check, setCheck] = useState<GitPatchCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [three, setThree] = useState(true);
  const [index, setIndex] = useState(false);
  const [asCommits, setAsCommits] = useState(false);
  const [busy, setBusy] = useState(false);
  const typed = useDebounced(text, 300);
  useEffect(() => {
    setCheck(null);
    setError(null);
    if (!typed.trim()) return;
    let alive = true;
    api
      .gitPatchCheck(pid, d.path, typed)
      .then((c) => alive && setCheck(c))
      .catch((e) => alive && setError(msg(e)));
    return () => {
      alive = false;
    };
  }, [pid, d.path, typed]);
  useEffect(() => {
    if (check && !check.mbox) setAsCommits(false);
  }, [check]);
  const settled = typed === text;
  const applies = !!check && (check.clean || (three && check.clean_3way) || asCommits);
  const why = !text.trim() ? t("粘贴补丁的内容，或从文件读取") : !settled || (!check && !error) ? t("正在检查…") : error ? t("补丁有问题") : !applies ? t("补丁不能干净地应用（打开「三方合并」也许可以）") : undefined;
  const fromFile = async () => {
    const p = await api.pickOpenFile();
    if (!p) return;
    try {
      setText(await api.gitReadText(p));
    } catch (e) {
      notify(msg(e), "error");
    }
  };
  const paste = async () => {
    try {
      setText(await navigator.clipboard.readText());
    } catch {
      notify(t("无法读取剪贴板：在文本框里按 Ctrl+V 粘贴"), "error");
    }
  };
  const go = async () => {
    if (why || busy) return;
    setBusy(true);
    try {
      const res = await api.gitPatchApply(pid, d.path, { text, three_way: three, index, as_commits: asCommits });
      const o = res.outcome;
      const s = useStore.getState();
      onClose();
      if (o.status === "conflict") {
        s.notify(asCommits ? t("应用补丁停在了冲突上：解决冲突后在页顶的状态条里继续，或跳过、中止{p0}", { p0: res.restarted.length ? t("（已重启 {p0}）", { p0: res.restarted.join(sep()) }) : "" }) : t("{conflictedCount} 个文件有冲突，冲突标记在文件里：在更改列表里解决", { conflictedCount: o.conflicted.length }), "error", undefined, { output: o.output, life: 12_000, actions: [{ label: t("查看更改"), fn: () => s.openGit("commit", undefined, d.path) }] });
      } else {
        s.notify(asCommits ? t("已作为 {commits} 个提交应用{p1}", { commits: o.commits, p1: res.restarted.length ? t("，已重启 {p0}", { p0: res.restarted.join(sep()) }) : "" }) : t("补丁已应用到工作区（{files} 个文件{p1}{p2}），没有提交", { files: o.files, p1: o.method === "3way" ? t("，三方合并") : o.method === "fuzz" ? t("，上下文有偏移") : "", p2: index ? t("，已暂存") : "" }), "info", undefined, {
          output: o.output,
          life: 12_000,
          actions: [
            ...(o.undo_id
              ? [
                  {
                    label: t("撤销"),
                    primary: true,
                    fn: () => {
                      void api
                        .gitUndoApply(pid, d.path, o.undo_id!)
                        .then(() => s.notify(t("已撤销补丁")))
                        .catch((e) => s.notify(msg(e), "error"))
                        .finally(() => useGitUi.getState().bump());
                    },
                  },
                ]
              : []),
            { label: t("去提交页"), fn: () => s.openGit("commit", undefined, d.path) },
          ],
        });
      }
      useGitUi.getState().bump();
      useGitUi.getState().bumpLog();
      void s.refresh();
    } catch (e) {
      notify(msg(e), "error");
      setBusy(false);
    }
  };
  return (
    <Modal
      title={t("应用补丁")}
      width={680}
      onClose={onClose}
      footer={
        <>
          <span className="min-w-0 flex-1 truncate text-[12px] text-muted" data-testid="patch-summary">
            {check ? patchSummary(check.files) : ""}
          </span>
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="patch-apply-ok" disabled={!!why} why={why} busy={busy} onClick={() => void go()}>
            {asCommits ? t("作为提交应用") : t("应用")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4">
        <div className="flex items-center gap-2">
          <Button data-testid="patch-from-file" onClick={() => void fromFile()}>
            <FolderOpen size={14} /> {t("从文件读取…")}
          </Button>
          <Button data-testid="patch-from-clipboard" onClick={() => void paste()}>
            <ClipboardPaste size={14} /> {t("从剪贴板粘贴")}
          </Button>
          <span className="min-w-0 flex-1 truncate text-right text-[12px] text-faint">{t("补丁内容只在本机，不上传")}</span>
        </div>
        <textarea
          data-testid="patch-text"
          aria-label={t("补丁内容")}
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={6}
          spellCheck={false}
          placeholder={t("把补丁（git diff 或 git format-patch 的输出）粘贴到这里")}
          className="block max-h-[220px] min-h-[96px] w-full resize-y rounded-lg border border-line bg-panel px-2.5 py-2 font-mono text-[12px] leading-[17px] outline-none focus:border-pine"
        />
        {error && <ErrBox>{error}</ErrBox>}
        {check && (
          <div data-testid="patch-check" data-clean={check.clean ? "yes" : check.clean_3way ? "3way" : "no"}>
            <ul className="max-h-[170px] list-none overflow-y-auto rounded-lg border border-line p-0" data-testid="patch-files">
              {check.files.map((f) => {
                const k = KIND_TEXT[f.kind] ?? { t: f.kind, cls: "text-muted" };
                return (
                  <li key={f.path} className="flex h-7 items-center gap-2 px-3 text-[13px]" data-kind={f.kind}>
                    <span className={`w-[48px] shrink-0 text-[12px]  ${k.cls}`}>{k.t}</span>
                    <span className="min-w-0 flex-1 truncate font-mono" title={f.from ? `${f.from} → ${f.path}` : f.path}>
                      {f.path}
                      {f.from && <span className="text-faint"> ← {f.from}</span>}
                    </span>
                    {f.binary ? (
                      <span className="shrink-0 text-[11px] text-faint">{t("二进制")}</span>
                    ) : (
                      <span className="shrink-0 font-mono text-[11px]">
                        <span className="text-ok">+{f.added ?? 0}</span> <span className="text-err">-{f.removed ?? 0}</span>
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
            <div className="mt-2 text-[13px]" data-testid="patch-state">
              {check.clean ? (
                <span className="text-ok">{t("可以干净地应用")}</span>
              ) : check.clean_3way ? (
                <span className="text-warn">{t("不能直接应用，用三方合并可以（可能留下冲突）")}</span>
              ) : asCommits ? (
                <span className="text-muted">{t("作为提交应用时会用三方合并，冲突会停在状态条上")}</span>
              ) : (
                <div className="space-y-1">
                  <span className="text-err">{t("不能干净地应用")}</span>
                  <pre className="whitespace-pre-wrap rounded-lg border border-line bg-subtle px-3 py-2 font-mono text-[12px] text-muted [overflow-wrap:anywhere]">{check.problem}</pre>
                </div>
              )}
            </div>
            {check.mbox && check.subjects.length > 0 && (
              <p className="mt-1 text-[12px] text-faint" data-testid="patch-subjects">{tr("包含 {subjectsCount} 个提交：{p1}{p2}", { subjectsCount: check.subjects.length, p1: check.subjects.slice(0, 3).join(" · "), p2: check.subjects.length > 3 ? " …" : "" })}</p>
            )}
          </div>
        )}
        <fieldset className="space-y-1.5 border-0 p-0">
          <legend className="mb-1 text-[12px] text-muted">{t("选项")}</legend>
          <label className="flex w-fit cursor-pointer items-center gap-2 text-[13px]">{tr("{input}三方合并（{span}）：直接应用不了时按补丁里的版本合并，冲突进冲突列表", { input: <input type="checkbox" data-testid="patch-three" checked={three} disabled={asCommits} onChange={(e) => setThree(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />, span: <span className="font-mono">--3way</span> })}</label>
          <label className="flex w-fit cursor-pointer items-center gap-2 text-[13px]">{tr("{input}同时暂存（{span}）", { input: <input type="checkbox" data-testid="patch-index" checked={index} disabled={asCommits} onChange={(e) => setIndex(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />, span: <span className="font-mono">--index</span> })}</label>
          <label className={`flex w-fit items-center gap-2 text-[13px] ${check?.mbox ? "cursor-pointer" : "text-faint"}`} data-tip={check?.mbox ? undefined : t("只有 git format-patch 格式的补丁可以作为提交应用")}>{tr("{input}作为提交应用（{span}）：保留作者和消息，要求工作区干净", { input: <input type="checkbox" data-testid="patch-commits" checked={asCommits} disabled={!check?.mbox} onChange={(e) => setAsCommits(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />, span: <span className="font-mono">git am --3way</span> })}</label>
        </fieldset>
      </div>
    </Modal>
  );
}

// ---- compare / get from a branch, 继续 with changes, go to a ref ----------------------------------------------------------------------

/** 与分支比较… / 从分支获取…: the branch (or tag) the files are compared with or taken from. */
export function BranchFilesDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "branchFiles" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const { choices } = useRefChoices(pid, d.path);
  const [ref, setRef] = useState("");
  const [busy, setBusy] = useState(false);
  const r = useRefInfo(pid, d.path, ref);
  const compare = d.mode === "compare";
  const shown = d.files.slice(0, 6).join(sep()) + (d.files.length > 6 ? t(" 等 {filesCount} 个文件", { filesCount: d.files.length }) : "");
  const why = !ref.trim() ? t("填写分支、标签或提交") : r.shape ? r.shape : !r.settled || !r.info ? t("正在检查…") : !r.info.ok ? t("找不到") : undefined;
  const go = async () => {
    if (why || busy) return;
    setBusy(true);
    const x = ref.trim();
    onClose();
    if (compare) await compareWithBranch(d.path, x, d.files);
    else await getFromBranch(d.path, x, d.files);
  };
  return (
    <Modal
      title={compare ? t("与分支比较") : t("从分支获取")}
      width={540}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="branch-files-ok" disabled={!!why} why={why} busy={busy} onClick={() => void go()}>
            {compare ? t("比较") : t("获取…")}
          </Button>
        </>
      }
    >
      <form
        className="space-y-3 px-5 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          void go();
        }}
      >
        <p className="truncate text-[13px] text-muted" title={d.files.join("\n")}>
          {shown}
        </p>
        <RefField label={compare ? t("和哪个分支、标签或提交比较") : t("从哪个分支、标签或提交获取")} value={ref} onChange={setRef} choices={choices} info={r.info} shape={r.shape} testid="branch-files-ref" autoFocus />
        <p className="text-[12px] text-faint">
          {compare ? t("左边是那个版本上的文件，右边是工作区；那边没有这个文件时会在比较里显示为新增。") : t("工作区里的这些文件会换成那个版本上的内容（先确认；没有提交的更改会被覆盖，之后可以撤销）。")}
        </p>
      </form>
    </Modal>
  );
}

/** 继续 at an edit stop with changes in the worktree: fold them into the commit, make a new commit, or cancel. */
export function ContinueDirtyDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "continueDirty" }>; onClose: () => void }) {
  const setGitTab = useStore((s) => s.setGitTab);
  const shown = d.files.slice(0, 8);
  return (
    <Modal
      title={t("工作区里有更改，怎么继续？")}
      width={540}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose} data-testid="dirty-cancel">
            {t("取消")}
          </Button>
          <span className="flex-1" />
          <Button
            data-testid="dirty-new-commit"
            onClick={() => {
              onClose();
              setGitTab("commit");
              useGitUi.getState().focusMessage();
            }}
          >
            {t("作为一个新提交…")}
          </Button>
          <Button
            variant="primary"
            data-primary
            data-testid="dirty-fold"
            onClick={() => {
              onClose();
              void continueRebase(d.path, true);
            }}
          >{tr("修正到 {p0} 里并继续", { p0: d.stop.split(" ")[0] })}</Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4 text-[13px] leading-6">
        <p className="m-0">{tr("变基停在 {stop}，工作区里这些文件的更改还没有提交，git 不会带着它们继续：", { stop: d.stop })}</p>
        <ul className="list-none rounded-lg border border-line p-0" data-testid="dirty-files">
          {shown.map((f) => (
            <li key={f} className="flex h-6 items-center px-3 font-mono text-[12px]">
              <span className="min-w-0 truncate">{f}</span>
            </li>
          ))}
          {d.files.length > shown.length && <li className="px-3 py-1 text-[12px] text-muted">{tr("还有 {p0} 个", { p0: d.files.length - shown.length })}</li>}
        </ul>
        <p className="text-[13px] text-muted">{tr("「修正」把这些更改并进 {p0} 这个提交（没有跟踪的新文件需要先在提交页勾选提交）；「新提交」打开提交页，提交后再点页顶的「继续」。", { p0: d.stop.split(" ")[0] })}</p>
      </div>
    </Modal>
  );
}

/** What the log registers for "go to": the candidates and the jump itself (it loads pages until the commit is there). */
export interface GotoHandler {
  complete: (q: string) => GotoCandidate[];
  go: (q: string) => Promise<string | null>;
}
let gotoHandler: GotoHandler | null = null;
export const setGotoHandler = (h: GotoHandler | null) => void (gotoHandler = h);

/** 跳到哈希 / 分支 / 标签 (Ctrl+G in the log): the text with completion; the log scrolls to the commit and selects it. */
export function GotoDialog({ onClose }: { d: Extract<GitDialog, { kind: "gotoRef" }>; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [at, setAt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = useMemo(() => gotoHandler?.complete(q) ?? [], [q]);
  useEffect(() => setAt(0), [q]);
  useEffect(() => setError(null), [q]);
  const go = async (text: string) => {
    if (!text.trim() || busy || !gotoHandler) return;
    setBusy(true);
    const e = await gotoHandler.go(text.trim());
    setBusy(false);
    if (e) setError(e);
    else onClose();
  };
  return (
    <Modal
      title={t("跳到哈希、分支或标签")}
      width={500}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="goto-ok" disabled={!q.trim()} why={t("输入哈希（前几位也行）、分支名或标签名")} busy={busy} onClick={() => void go(q)}>
            {t("跳转")}
          </Button>
        </>
      }
    >
      <div className="space-y-2 px-5 py-4">
        <input
          autoFocus
          role="combobox"
          aria-expanded={list.length > 0}
          aria-controls="goto-list"
          aria-label={t("哈希、分支或标签")}
          data-testid="goto-input"
          autoComplete="off"
          spellCheck={false}
          value={q}
          placeholder={t("哈希（前几位也行）、分支名、标签名")}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown") (e.preventDefault(), setAt((a) => Math.min(list.length - 1, a + 1)));
            else if (e.key === "ArrowUp") (e.preventDefault(), setAt((a) => Math.max(0, a - 1)));
            else if (e.key === "Tab" && list[at]) (e.preventDefault(), setQ(list[at].text));
            else if (e.key === "Enter") {
              e.preventDefault();
              e.stopPropagation();
              void go(list[at] && !/^[0-9a-f]{4,40}$/i.test(q.trim()) ? list[at].text : q);
            }
          }}
          className="h-9 w-full rounded-lg border border-line2 bg-panel px-3 font-mono text-[13px] outline-none focus:border-pine"
        />
        <ul id="goto-list" role="listbox" data-testid="goto-list" className="max-h-[220px] list-none overflow-y-auto rounded-lg border border-line p-0">
          {list.map((c, i) => (
            <li key={`${c.kind}:${c.text}`} role="option" aria-selected={i === at} data-testid="goto-option" onMouseEnter={() => setAt(i)} onClick={() => void go(c.text)} className={`flex h-7 cursor-pointer items-center gap-2 px-3 text-[13px] ${i === at ? "bg-sel" : ""}`}>
              <span className="min-w-0 flex-1 truncate font-mono">{c.text}</span>
              <span className="shrink-0 text-[11px] text-faint">{{ branch: t("分支§种类"), remote: t("远程分支§种类"), tag: t("标签§种类"), hash: t("提交§种类") }[c.kind]}</span>
            </li>
          ))}
          {list.length === 0 && <li className="px-3 py-2 text-[13px] text-muted">{q.trim() ? t("没有匹配的引用（按 Enter 会当作哈希或引用去找）") : t("没有引用")}</li>}
        </ul>
        {busy && <p className="text-[12px] text-muted">{t("正在查找（最多读取 5 000 个提交）…")}</p>}
        {error && (
          <div role="alert" className="text-[13px] text-err" data-testid="goto-error">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}

export { applyChanges };
