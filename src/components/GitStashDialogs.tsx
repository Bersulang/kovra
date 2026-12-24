import { Info, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import { fileCheck, includedFiles } from "../lib/gitchanges";
import { applyStash, branchFromStash, openStash, stashPush } from "../lib/gitstashactions";
import { useWt, type GitDialog } from "../lib/gitstore";
import { useStore } from "../lib/store";
import type { GitNameCheck, GitStashEntry, GitStatus } from "../lib/types";
import { Button } from "./Button";
import { Err, useDebounced } from "./GitFormParts";
import { FieldError, Modal, TextInput } from "./ui";
import { sep, t, tr } from "../lib/i18n";

type D<K extends GitDialog["kind"]> = Extract<GitDialog, { kind: K }>;

const Check = ({ id, checked, onChange, children, disabled, why, testid }: { id: string; checked: boolean; onChange: (v: boolean) => void; children: React.ReactNode; disabled?: boolean; why?: string; testid: string }) => (
  <label htmlFor={id} data-tip={disabled ? why : undefined} className={`flex items-start gap-2 text-[13px] ${disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}>
    <input id={id} type="checkbox" data-testid={testid} checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 h-3.5 w-3.5 accent-[var(--accent)]" />
    <span className="min-w-0">{children}</span>
  </label>
);

/** 储藏更改: the message, untracked files, keeping the staged state, and only the files ticked in the commit tab. */
export function StashDialog({ d, onClose }: { d: D<"stash">; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const wt = useWt(d.path);
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [running, setRunning] = useState<string[]>([]);
  const [message, setMessage] = useState("");
  const [untracked, setUntracked] = useState(false);
  // (new files that were chosen by name are stashed as well)
  const asked = useMemo(() => (d.files ? new Set(d.files) : null), [d.files]);
  const [keep, setKeep] = useState(false);
  const [only, setOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    api.gitStatus(pid, d.path, false).then((s) => alive && setStatus(s)).catch(() => undefined);
    api.gitRunning(pid, d.path).then((r) => alive && setRunning(r)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pid, d.path]);
  const entries = useMemo(() => (status?.entries ?? []).filter((e) => e.kind !== "ignored"), [status]);
  const changed = entries.filter((e) => e.kind !== "untracked" && e.kind !== "conflicted");
  const untrackedFiles = entries.filter((e) => e.kind === "untracked");
  const ticked = useMemo(() => includedFiles(entries, wt.sel), [entries, wt.sel]);
  const partial = ticked.filter((e) => fileCheck(e.path, wt.sel) === "some");
  const could = [...changed, ...(untracked ? untrackedFiles : [])];
  const all = ticked.length > 0 && could.every((e) => ticked.includes(e));
  const chosen = asked ? entries.filter((e) => asked.has(e.path)) : only ? ticked.filter((e) => untracked || e.kind !== "untracked") : null;
  const nothing = !!status && (chosen && asked ? !chosen.length : !could.length);
  const onlyWhy = !ticked.length ? t("更改列表里没有勾选任何文件") : all ? t("所有更改都勾选了，不用再限制") : undefined;
  // (a rename is one change of two paths: half of it would leave the old name deleted)
  const paths = chosen?.flatMap((e) => (e.from ? [e.path, e.from] : [e.path])) ?? null;
  const submit = async () => {
    if (busy || nothing) return;
    setBusy(true);
    onClose();
    await stashPush(d.path, { message: message.trim() || null, include_untracked: asked ? !!chosen?.some((e) => e.kind === "untracked") : untracked, keep_index: keep, paths }, chosen?.length);
  };
  return (
    <Modal
      title={t("储藏更改")}
      width={500}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="stash-ok" busy={busy} disabled={!status || nothing || (!!chosen && !chosen.length)} why={nothing ? t("没有可储藏的更改") : only ? t("没有可储藏的文件") : undefined} onClick={() => void submit()}>
            {t("储藏")}
          </Button>
        </>
      }
    >
      <form
        className="space-y-3.5 px-5 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div>
          <label htmlFor="stash-msg" className="mb-1.5 block text-[13px] ">
            {t("消息")}
          </label>
          <TextInput id="stash-msg" autoFocus data-testid="stash-message" placeholder={t("可以留空，留空时 git 用当前提交的消息")} value={message} onChange={(e) => setMessage(e.target.value)} />
        </div>
        {asked && chosen && (
          <div data-testid="stash-files">
            <div className="mb-1 text-[13px]">{t("只储藏这 {n} 个文件的更改：", { n: chosen.length })}</div>
            <ul className="m-0 max-h-[130px] list-none space-y-0.5 overflow-auto rounded-lg border border-line bg-panel2 p-2 font-mono text-[12px]">
              {chosen.map((e) => (
                <li key={e.path} className="truncate" title={e.from ? `${e.from} → ${e.path}` : e.path}>
                  {e.path}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="space-y-2">
          {!asked && <Check id="stash-u" testid="stash-untracked" checked={untracked} onChange={setUntracked}>{tr("包含未跟踪的文件{p0}", { p0: untrackedFiles.length ? <span className="text-faint">{tr("（{untrackedFilesCount} 个）", { untrackedFilesCount: untrackedFiles.length })}</span> : null })}</Check>}
          <Check id="stash-k" testid="stash-keep" checked={keep} onChange={setKeep}>{tr("保留暂存区{span}", { span: <span className="text-faint">{t("（--keep-index：已暂存的更改留在原处，也进储藏）")}</span> })}</Check>
          {!asked && <Check id="stash-o" testid="stash-only" checked={only} onChange={setOnly} disabled={!!onlyWhy} why={onlyWhy}>{tr("只储藏勾选的文件{span}", { span: <span className="text-faint">{ticked.length ? t("（{tickedCount} 个）", { tickedCount: ticked.length }) : ""}</span> })}</Check>}
          {only && partial.length > 0 && (
            <p className="m-0 flex items-start gap-1.5 pl-5 text-[12px] leading-5 text-muted" data-testid="stash-partial">{tr("{info}{p1} 只勾选了部分块，储藏时按整个文件处理。", { info: <Info size={12} className="mt-1 shrink-0" aria-hidden />, p1: partial.map((e) => e.path).slice(0, 3).join(sep()) })}</p>
          )}
        </div>
        {nothing && !asked && (
          <p className="m-0 text-[12px] text-muted" data-testid="stash-nothing">{tr("没有可储藏的更改。{p0}", { p0: untrackedFiles.length ? t("勾选「包含未跟踪的文件」可以储藏未跟踪的文件。") : "" })}</p>
        )}
        {running.length > 0 && (
          <div className="flex items-start gap-2 rounded-xl border border-[var(--warn-bd)] bg-[var(--warn-bg)] px-3.5 py-2.5 text-[13px] text-warn" data-testid="stash-running">
            <TriangleAlert size={15} className="mt-0.5 shrink-0" aria-hidden />
            <span>{tr("{p0} 正在这个工作树里运行。储藏会撤掉更改，和手动改文件一样，服务不会自动重启。", { p0: running.join(sep()) })}</span>
          </div>
        )}
      </form>
    </Modal>
  );
}

/** 应用储藏…: restore the staged state, drop it afterwards (IDEA's Unstash). */
export function UnstashDialog({ d, onClose }: { d: D<"unstash">; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const [entry, setEntry] = useState<GitStashEntry | null>(null);
  const [index, setIndex] = useState(false);
  const [pop, setPop] = useState(!!d.pop);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api
      .gitStashList(pid, d.path)
      .then((l) => alive && setEntry(l.find((e) => e.sha === d.sha) ?? null))
      .catch((e) => alive && setError(String(e)));
    return () => {
      alive = false;
    };
  }, [pid, d.path, d.sha]);
  const go = () => {
    if (!entry) return;
    onClose();
    void applyStash(d.path, entry, { index, pop });
  };
  return (
    <Modal
      title={t("应用储藏")}
      width={480}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="unstash-ok" disabled={!entry} why={error ?? t("这个储藏已经不存在")} onClick={go}>
            {pop ? t("弹出") : t("应用")}
          </Button>
        </>
      }
    >
      <form
        className="space-y-3.5 px-5 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          go();
        }}
      >
        <div className="text-[13px]">
          <span className="font-mono text-[12px] text-muted">{entry?.name ?? ""}</span> <span className="">{entry?.message ?? d.sha.slice(0, 7)}</span>
        </div>
        <div className="space-y-2">
          <Check id="un-index" testid="unstash-index" checked={index} onChange={setIndex}>{tr("恢复暂存区{span}", { span: <span className="text-faint">{t("（--index：储藏时已暂存的更改仍然是已暂存）")}</span> })}</Check>
          <Check id="un-pop" testid="unstash-pop" checked={pop} onChange={setPop}>{tr("应用后删除这个储藏{span}", { span: <span className="text-faint">{t("（弹出）；有冲突时储藏会保留")}</span> })}</Check>
        </div>
        {error && <Err>{error}</Err>}
      </form>
    </Modal>
  );
}

/** 基于储藏新建分支…: the name is checked as it is typed. */
export function StashBranchDialog({ d, onClose }: { d: D<"stashBranch">; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const [name, setName] = useState("");
  const [check, setCheck] = useState<GitNameCheck | null>(null);
  const [running, setRunning] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const typed = useDebounced(name.trim(), 180);
  useEffect(() => {
    api.gitRunning(pid, d.path).then(setRunning).catch(() => undefined);
  }, [pid, d.path]);
  useEffect(() => {
    if (!typed) return setCheck(null);
    let alive = true;
    api.gitCheckBranchName(pid, d.path, typed).then((c) => alive && setCheck(c)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pid, d.path, typed]);
  const pending = name.trim() !== typed || (!!typed && !check);
  const error = !name.trim() ? null : check && !check.valid ? check.error : check?.exists ? t("已经有名为 {typed} 的分支", { typed }) : null;
  const ready = !!name.trim() && !busy && !pending && !!check?.valid && !check.exists;
  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    onClose();
    await branchFromStash(d.path, d.sha, name.trim());
  };
  return (
    <Modal
      title={t("基于储藏新建分支")}
      width={500}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="stashbranch-ok" busy={busy} disabled={!ready} onClick={() => void submit()}>
            {t("新建并签出")}
          </Button>
        </>
      }
    >
      <form
        className="space-y-3.5 px-5 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <p className="m-0 text-[13px] leading-5 text-muted">{tr("在储藏“{message}”所基于的提交上新建分支，签出它，并应用这个储藏（应用成功后储藏被删除）。", { message: d.message })}</p>
        <div>
          <label htmlFor="sb-name" className="mb-1.5 block text-[13px] ">
            {t("新分支名")}
          </label>
          <TextInput id="sb-name" autoFocus data-testid="stashbranch-name" className="font-mono" placeholder={t("例如 feature/pager")} value={name} invalid={!!error} onChange={(e) => setName(e.target.value)} />
          <div className="min-h-[18px]">
            <FieldError>{error}</FieldError>
            {!error && check?.valid && !check.exists && typed === name.trim() && <div className="mt-1 text-[12px] text-ok">{t("名称可用")}</div>}
          </div>
        </div>
        {running.length > 0 && (
          <div className="flex items-start gap-2 rounded-xl border border-[var(--warn-bd)] bg-[var(--warn-bg)] px-3.5 py-2.5 text-[13px] text-warn" data-testid="stashbranch-running">
            <TriangleAlert size={15} className="mt-0.5 shrink-0" aria-hidden />
            <span>{tr("{p0} 正在这个工作树里运行：签出会先停止它们，完成后按原来的状态重新启动。", { p0: running.join(sep()) })}</span>
          </div>
        )}
      </form>
    </Modal>
  );
}

/** 无法应用储藏: git refused because of local changes; says why and what to do about it. */
export function StashRefusedDialog({ d, onClose }: { d: D<"stashRefused">; onClose: () => void }) {
  const setGitTab = useStore((s) => s.setGitTab);
  return (
    <Modal
      title={t("无法应用储藏")}
      width={520}
      onClose={onClose}
      footer={
        <>
          <span className="mr-auto" />
          <Button
            data-testid="refused-stash"
            onClick={() => {
              onClose();
              openStash(d.path);
            }}
          >
            {t("先储藏当前更改…")}
          </Button>
          <Button
            data-testid="refused-commit"
            onClick={() => {
              onClose();
              setGitTab("commit");
            }}
          >
            {t("去提交")}
          </Button>
          <Button variant="primary" data-primary onClick={onClose}>
            {t("知道了")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4">
        <p className="m-0 text-[13px] leading-6">{tr("工作区里这些文件有没提交的更改，和储藏“{message}”要改的地方冲突，git 没有动任何文件，储藏仍然保留：", { message: d.message })}</p>
        {d.files.length > 0 && (
          <ul className="m-0 list-none space-y-0.5 rounded-lg border border-line bg-panel2 p-2 font-mono text-[12px]" data-testid="refused-files">
            {d.files.slice(0, 8).map((f) => (
              <li key={f} className="truncate">
                {f}
              </li>
            ))}
            {d.files.length > 8 && <li className="text-faint">{tr("还有 {p0} 个", { p0: d.files.length - 8 })}</li>}
          </ul>
        )}
        <p className="m-0 text-[13px] leading-5 text-muted">{t("先把当前的更改储藏或提交，再来应用这个储藏。")}</p>
        <details className="text-[12px] text-muted">
          <summary className="cursor-pointer select-none">{t("git 的原话")}</summary>
          <pre className="mt-1.5 max-h-[160px] overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-panel2 p-2 font-mono text-[12px]">{d.output}</pre>
        </details>
      </div>
    </Modal>
  );
}
