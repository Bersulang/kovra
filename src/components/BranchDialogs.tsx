import { FolderGit2, GitBranch, Info, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import { dirName, dirtySummary, validateBranchName } from "../lib/project";
import { useStore, type MissingAsk, type SwitchAsk, type SwitchFail } from "../lib/store";
import type { BranchList } from "../lib/types";
import { Button } from "./Button";
import { branchOptions, FieldError, Modal, Select, TextInput } from "./ui";
import { sep, t, tr } from "../lib/i18n";

const Path = ({ children }: { children: string }) => (
  <span className="break-all font-mono text-[12px]" title={children}>
    {children}
  </span>
);

/** "新建分支…": a name and a base; creates the branch in this directory and switches to it (`git switch -c <name> <base>`). */
export function NewBranchDialog() {
  const { newBranch, setNewBranch, projectId, switchBranch, view } = useStore();
  const [list, setList] = useState<BranchList | null>(null);
  const [name, setName] = useState("");
  const [base, setBase] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!newBranch || !projectId) return;
    let alive = true;
    api
      .listBranches(projectId, newBranch.repo, newBranch.worktree)
      .then((l) => {
        if (!alive) return;
        setList(l);
        setBase((b) => b || l.current || l.branches.find((x) => !x.remote)?.name || "");
      })
      .catch((e) => alive && setError(String(e instanceof Error ? e.message : e)));
    return () => {
      alive = false;
    };
  }, [newBranch, projectId]);

  const locals = useMemo(() => (list?.branches ?? []).filter((b) => !b.remote).map((b) => b.name), [list]);
  if (!newBranch) return null;
  const env = view?.environments.find((e) => e.id === newBranch.env);
  const where = env?.is_main ? t("主目录") : dirName(newBranch.worktree);
  const close = () => setNewBranch(null);
  const nameError = name ? validateBranchName(name, locals) : null;

  const submit = async () => {
    const bad = validateBranchName(name, locals);
    if (bad) return setError(bad);
    if (!base) return setError(t("请选择新分支的基准"));
    setBusy(true);
    setError(null);
    try {
      const err = await switchBranch(newBranch, { branch: name.trim(), create: true, base }, true);
      if (err) setError(err);
      else close();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t("新建分支")}
      width={500}
      onClose={close}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={close}>{t("取消")}</Button>
          <Button variant="primary" disabled={busy || !list} onClick={() => void submit()}>
            {t("创建并切换")}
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
        <div className="flex items-center gap-2 rounded-xl border border-line bg-panel2 px-3 py-2 text-[13px]">
          <FolderGit2 size={15} className="shrink-0 text-muted" />
          <span className="min-w-0">{tr("在 {b} 的 {span} 里创建，并切换过去", { b: <b>{newBranch.repo}</b>, span: <span className="font-mono">{where}</span> })}</span>
        </div>
        <div>
          <label htmlFor="new-branch-name" className="mb-1.5 block text-[13px] ">
            {t("新分支名")}
          </label>
          <TextInput id="new-branch-name" autoFocus className="font-mono" placeholder={t("例如 feature/export")} value={name} invalid={!!nameError} onChange={(e) => (setName(e.target.value), setError(null))} />
          <FieldError>{nameError}</FieldError>
        </div>
        <div>
          <label htmlFor="new-branch-base" className="mb-1.5 block text-[13px] ">
            {t("基于")}
          </label>
          <Select
            id="new-branch-base"
            mono
            searchable
            loading={!list}
            disabled={!list}
            value={base}
            onChange={setBase}
            placeholder={t("正在读取分支…")}
            options={branchOptions([list?.current ?? "", ...locals, ...(list?.branches ?? []).filter((b) => b.remote).map((b) => b.name)], { current: list?.current })}
          />
          <p className="m-0 mt-1 text-[12px] text-muted">{tr("相当于 {span}", { span: <span className="font-mono">git switch -c {name.trim() || t("<新分支>")} {base || t("<基准>")}</span> })}</p>
        </div>
        {error && !nameError && (
          <div role="alert" className="whitespace-pre-line rounded-xl border border-[var(--err-bd)] bg-[var(--err-bg)] px-3.5 py-2.5 text-[13px] text-err">
            {error}
          </div>
        )}
      </form>
    </Modal>
  );
}

/** Before a switch that disturbs something: uncommitted changes, running services. */
export function SwitchConfirm({ ask }: { ask: SwitchAsk }) {
  const { dismissSwitch, confirmSwitch, view } = useStore();
  const { target, req, pre } = ask;
  const env = view?.environments.find((e) => e.id === target.env);
  const where = env?.is_main ? t("主目录") : dirName(target.worktree);
  const shown = pre.dirty.slice(0, 8);
  const label = req.create ? t("新建 {branch}", { branch: req.branch }) : req.branch;
  return (
    <Modal
      title={
        <>{tr("切换 {repo} 到 {span}？", { repo: target.repo, span: <span className="font-mono">{label}</span> })}</>
      }
      width={560}
      onClose={dismissSwitch}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={dismissSwitch}>{t("取消")}</Button>
          <Button variant="primary" onClick={() => void confirmSwitch()}>
            {pre.dirty.length ? t("仍然切换") : t("切换并重启")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4">
        <div className="text-[13px] text-muted">{tr("目录：{span} · {path}", { span: <span className="font-mono text-fg">{where}</span>, path: <Path>{target.worktree}</Path> })}</div>
        {pre.dirty.length > 0 && (
          <div role="alert" className="rounded-xl border border-[var(--warn-bd)] bg-[var(--warn-bg)] px-3.5 py-3 text-[13px] text-warn" data-testid="dirty-warning">
            <div className="flex items-start gap-2">
              <TriangleAlert size={16} className="mt-0.5 shrink-0" />
              <div className="min-w-0 leading-5">
                <div className="font-semibold">{tr("这个目录有未提交的更改：{dirtySummary}", { dirtySummary: dirtySummary(pre.dirty) })}</div>
                <ul className="m-0 mt-1 list-none space-y-0.5 p-0 font-mono text-[12px] text-fg/85">
                  {shown.map((l) => (
                    <li key={l} className="truncate" title={l}>
                      {l}
                    </li>
                  ))}
                  {pre.dirty.length > shown.length && <li className="text-muted">{tr("…共 {dirtyCount} 项", { dirtyCount: pre.dirty.length })}</li>}
                </ul>
                <div className="mt-1.5">{t("未提交的更改会带到新分支；若与目标分支冲突会取消切换，不会丢失更改。")}</div>
              </div>
            </div>
          </div>
        )}
        {pre.running.length > 0 && (
          <div className="rounded-xl border border-line bg-panel2 px-3.5 py-3 text-[13px]" data-testid="restart-notice">
            <div className="flex items-start gap-2">
              <Info size={16} className="mt-0.5 shrink-0 text-muted" />
              <div className="min-w-0 leading-5">
                <div>{tr("运行中的服务（{span}）将在切换后{b}；若切换失败会自动恢复运行。", { span: <span className="font-mono">{pre.running.join(sep())}</span>, b: <b>{t("自动重启")}</b> })}</div>
              </div>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

/** git (or a check before it) refused: its words, unchanged. */
export function SwitchFailDialog({ fail }: { fail: SwitchFail }) {
  const { dismissSwitchFail, view } = useStore();
  const env = view?.environments.find((e) => e.id === fail.target.env);
  const where = env?.is_main ? t("主目录") : dirName(fail.target.worktree);
  return (
    <Modal
      title={
        <>{tr("无法切换到 {span}", { span: <span className="font-mono">{fail.branch}</span> })}</>
      }
      width={600}
      onClose={dismissSwitchFail}
      footer={
        <>
          <span className="flex-1" />
          <Button variant="primary" onClick={dismissSwitchFail}>
            {t("知道了")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4">
        <div className="text-[13px] text-muted">
          {fail.target.repo} · <span className="font-mono text-fg">{where}</span>
        </div>
        <pre role="alert" data-testid="switch-error" className="m-0 max-h-[280px] overflow-auto whitespace-pre-wrap break-words rounded-xl border border-[var(--err-bd)] bg-[var(--err-bg)] px-3.5 py-3 font-mono text-[12px] leading-5 text-err">
          {fail.message}
        </pre>
        <p className="m-0 flex items-start gap-2 text-[13px] leading-5 text-muted">
          <GitBranch size={15} className="mt-0.5 shrink-0" />
          <span>{t("未修改任何文件，服务已恢复运行。请先提交或暂存冲突的更改后再切换。")}</span>
        </p>
      </div>
    </Modal>
  );
}

/** Before starting an environment whose worktrees lack local configuration files the main directories have. */
export function MissingFilesDialog({ ask }: { ask: MissingAsk }) {
  const { dismissMissing, confirmMissing, view } = useStore();
  const env = view?.environments.find((e) => e.id === ask.env);
  const total = ask.items.reduce((n, i) => n + i.files.length, 0);
  return (
    <Modal
      title={t("缺少本地配置文件")}
      width={580}
      onClose={dismissMissing}
      footer={
        <>
          <span className="mr-auto text-[12px] text-muted">{t("已存在的同名文件不会被覆盖")}</span>
          <Button onClick={dismissMissing}>{t("取消")}</Button>
          <Button onClick={() => void confirmMissing(false)}>{t("直接启动")}</Button>
          <Button variant="primary" onClick={() => void confirmMissing(true)}>
            {t("复制并启动")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4">
        <div className="flex items-start gap-2 rounded-xl border border-[var(--warn-bd)] bg-[var(--warn-bg)] px-3.5 py-3 text-[13px] text-warn">
          <TriangleAlert size={16} className="mt-0.5 shrink-0" />
          <div className="leading-5">{tr("环境 {b} 的工作树缺少主目录里的 {total} 个本地配置文件（被 git 忽略，不会自动带入），直接启动可能失败。", { b: <b className="font-mono">{env?.name ?? ask.env}</b>, total })}</div>
        </div>
        <ul className="m-0 list-none space-y-2 p-0" data-testid="missing-list">
          {ask.items.map((i) => (
            <li key={i.repo} className="rounded-lg border border-line bg-panel2 px-3 py-2 text-[13px]">
              <div className="flex flex-wrap items-baseline gap-2">
                <span className="font-semibold">{i.repo}</span>
                {i.worktree && <span className="font-mono text-[12px] text-muted">{dirName(i.worktree)}</span>}
              </div>
              <div className="mt-1 flex flex-wrap gap-1.5">
                {i.files.map((f) => (
                  <span key={f} className="rounded-md border border-line bg-panel px-1.5 py-px font-mono text-[12px]">
                    {f}
                  </span>
                ))}
              </div>
            </li>
          ))}
        </ul>
      </div>
    </Modal>
  );
}
