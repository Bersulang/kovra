import { ArrowDownLeft, ArrowUpRight, Check, EllipsisVertical, FileUp, FolderOpen, GitCompareArrows, GitFork, GitMerge as GitMergeIcon, ListOrdered, RefreshCw, SquareTerminal, TriangleAlert, X } from "lucide-react";
import { openMergeDialog, openPatchApply, openRebaseDialog } from "../lib/gittoolactions";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { closeCurrentTab, keyFor, openPush, updateProject } from "../lib/gitactions";
import { loadMethod, saveMethod } from "../lib/gitbranches";
import { cancelOp, opsOf, repoFailure, runSync, useGitUi } from "../lib/gitstore";
import { sourceRows } from "../lib/project";
import { useStore } from "../lib/store";
import type { GitUpdateMethod, GitStatus, WorktreeOption } from "../lib/types";
import { BranchChip } from "./GitBranches";
import { GitTabs } from "./GitTabs";
import { GitFileViewer } from "./GitFileView";
import { GitFileHistory } from "./GitFileHistory";
import { GitCompare } from "./GitCompare";
import { GitDialogs } from "./GitDialogs";
import { GitStateBar, LocalChangesBar } from "./GitStateBar";
import { keys } from "../lib/format";
import { Button, Spinner } from "./Button";
import { GitChanges } from "./GitChanges";
import { GitConsole } from "./GitConsole";
import { GitMerge } from "./GitMerge";
import { GitStash } from "./GitStash";
import { sideNames } from "../lib/gitstash";
import { GitGraphView } from "./GitGraph";
import { MenuButton } from "./Menu";
import { Select, Skeleton, type SelectOption } from "./ui";
import { colon, lang, t } from "../lib/i18n";

const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const NO_COMPARES: import("../lib/gitstore").CompareTab[] = [];
const NO_VIEWS: import("../lib/gitstore").ViewTab[] = [];
const msg = (e: unknown) => String(e instanceof Error ? e.message : e);

interface Target {
  path: string;
  repo: string;
  env: string;
  envName: string;
  branch: string | null;
}

/** What went wrong reading the status, in words. */
function describe(error: string): { title: string; hint: string } {
  const kind = repoFailure(error);
  if (kind === "not-repo") return { title: t("这个目录不是 git 仓库"), hint: t("里面没有 git 历史，可能是 .git 被删除了。") };
  if (kind === "gone") return { title: t("这个仓库现在不可用"), hint: error };
  return { title: t("读不到仓库的状态"), hint: error };
}

/** Every worktree the page can show: the ones of the environments (env · repository · branch), then the project's other worktrees. */
function useTargets(): Target[] {
  const view = useStore((s) => s.view);
  const projectId = useStore((s) => s.projectId);
  const project = useStore((s) => s.projects.find((p) => p.id === s.projectId));
  const [extra, setExtra] = useState<Record<string, WorktreeOption[]>>({});
  const envSig = (view?.environments ?? [])
    .map((e) => `${e.id}:${e.members.map((m) => `${m.repo}=${m.worktree ?? ""}`).join(",")}`)
    .join("|");
  useEffect(() => {
    if (!projectId || !project) return;
    let live = true;
    void Promise.all(project.repos.map((r) => api.repoWorktrees(projectId, r.name).then((w) => [r.name, w] as const, () => [r.name, []] as const))).then((l) => live && setExtra(Object.fromEntries(l)));
    return () => {
      live = false;
    };
  }, [projectId, project, envSig]);
  return useMemo(() => {
    const out: Target[] = [];
    const seen = new Set<string>();
    for (const e of view?.environments ?? []) {
      for (const r of sourceRows(e)) {
        if (r.kind === "absent" || !r.path || seen.has(norm(r.path))) continue;
        seen.add(norm(r.path));
        out.push({ path: r.path, repo: r.repo, env: e.id, envName: e.name, branch: r.branch });
      }
    }
    for (const r of project?.repos ?? []) {
      for (const w of extra[r.name] ?? []) {
        if (seen.has(norm(w.path))) continue;
        seen.add(norm(w.path));
        out.push({ path: w.path, repo: r.name, env: "", envName: t("其它工作树"), branch: w.branch });
      }
    }
    return out;
  }, [view, project, extra, lang()]);
}

const SEG =
  "inline-flex items-center gap-1.5 px-2.5 text-[13px] text-fg outline-none transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus)] disabled:cursor-default disabled:text-faint disabled:hover:bg-transparent";

/**
 * The Git page: in the main area. A selector for the worktree, the branch, what is ahead or behind and 获取 on top,
 * the tabs 提交 and 日志 under it.
 */
export function GitPage() {
  const page = useStore((s) => s.gitPage)!;
  const projectId = useStore((s) => s.projectId)!;
  const setGitTarget = useStore((s) => s.setGitTarget);
  const setGitTab = useStore((s) => s.setGitTab);
  const switching = useStore((s) => !!s.switching[norm(page.path)]);
  const { showIgnored, ops, tick, consoleOpen, setConsole, bump, focusTick } = useGitUi();
  const merge = useGitUi((s) => s.merge);
  const setMerge = useGitUi((s) => s.setMerge);
  const targets = useTargets();
  // (with the worktree it was read from: after a switch, what is known about the last one says nothing about this one)
  const [read, setRead] = useState<{ path: string; status: GitStatus | null; error: string | null } | null>(null);
  const status = read?.path === page.path ? read.status : null;
  const error = read?.path === page.path ? read.error : null;
  const [loading, setLoading] = useState(true);
  const [rev, setRev] = useState(0);
  const seq = useRef(0);
  // going to a tab or a worktree leaves the merge tool, which covers the page (`leaveGit` of the store has asked when that loses something)
  const nav = useRef(page);
  useEffect(() => {
    if (nav.current !== page) setMerge(null);
    nav.current = page;
  }, [page, setMerge]);
  const here = opsOf(ops, page.path);
  const op = here[0];

  // Ctrl+W closes the tab that is shown when it can be closed (not in a terminal or a text field of a dialog)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "w" || e.isComposing) return;
      if (document.querySelector('[role="dialog"], [data-popup]')) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest(".xterm")) return;
      if (closeCurrentTab(page.path)) e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [page.path]);

  // ---- the status ----
  useEffect(() => {
    const my = ++seq.current;
    setLoading(true);
    api
      .gitStatus(projectId, page.path, showIgnored)
      .then((s) => {
        if (my !== seq.current) return;
        setRead({ path: page.path, status: s, error: null });
        setRev((n) => n + 1);
      })
      .catch((e) => my === seq.current && setRead((r) => ({ path: page.path, status: r?.path === page.path ? r.status : null, error: msg(e) })))
      .finally(() => my === seq.current && setLoading(false));
  }, [projectId, page.path, showIgnored, tick]);

  // ---- watching the files while the page is there ----
  useEffect(() => {
    const path = page.path;
    void api.gitWatch(projectId, path).catch(() => undefined);
    // coming back to the window: what changed meanwhile
    const back = () => document.visibilityState === "visible" && bump();
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    return () => {
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
      void api.gitUnwatch(path).catch(() => undefined);
    };
  }, [projectId, page.path, bump]);
  // a branch switch finished (from the drop-down here, or elsewhere)
  const was = useRef(switching);
  useEffect(() => {
    if (was.current && !switching) bump();
    was.current = switching;
  }, [switching, bump]);

  const cur = targets.find((target) => norm(target.path) === norm(page.path));
  const options: SelectOption[] = targets.map((target) => ({ value: target.path, label: `${target.repo} · ${target.branch ?? "detached HEAD"}`, text: `${target.envName} ${target.repo} ${target.branch ?? ""}`, group: target.envName }));
  const branch = status ? status.branch : (cur?.branch ?? null);
  const failure = error && !status ? describe(error) : null;
  const busy = here.length > 0;
  const noUp = !!status && !status.upstream && !status.detached;
  // the way 更新项目 goes (asked the first time, then remembered per repository)
  const [methodTick, setMethodTick] = useState(0);
  const method = useMemo<GitUpdateMethod | null>(() => {
    void methodTick;
    try {
      return loadMethod(localStorage, keyFor(page.path));
    } catch {
      return null;
    }
  }, [methodTick, page.path]);
  const setMethodPref = (m: GitUpdateMethod | null) => {
    try {
      saveMethod(localStorage, keyFor(page.path), m);
    } catch {
      /* not remembered */
    }
    setMethodTick((n) => n + 1);
  };
  const compares = useGitUi((s) => s.compares[norm(page.path)]) ?? NO_COMPARES;
  const cmpTab = page.tab.startsWith("cmp:") ? compares.find((tab) => `cmp:${tab.id}` === page.tab) : undefined;
  const views = useGitUi((s) => s.views[norm(page.path)]) ?? NO_VIEWS;
  const viewTab = page.tab.startsWith("view:") ? views.find((tab) => `view:${tab.id}` === page.tab) : undefined;
  const tabId = cmpTab || viewTab || (!page.tab.startsWith("cmp:") && !page.tab.startsWith("view:")) ? page.tab : "commit";

  const pick = (path: string) => {
    const target = targets.find((x) => x.path === path);
    if (target) setGitTarget(target.repo, target.path);
  };

  /** 更新项目 / 推送 in the header's sync group, with the number of commits behind / ahead of the upstream. */
  const sync = (kind: "up" | "down") => {
    const n = kind === "up" ? status?.ahead : status?.behind;
    const label = kind === "up" ? t("推送") : t("更新项目");
    const firstPush = kind === "up" && !status?.upstream && !status?.detached;
    const tip = firstPush
      ? t("推送：将当前分支推送到远程并设置上游")
      : !status?.upstream
        ? t("这个分支还没有上游")
        : kind === "up"
          ? n
            ? t("推送：领先上游 {n} 个提交", { n })
            : t("没有要推送的提交")
          : n
            ? t("更新项目：落后上游 {n} 个提交，拉取并合并到本地", { n })
            : t("更新项目：拉取上游的新提交并合并到本地（目前没有落后的提交）");
    const off = busy || !!status?.operation || (kind === "down" ? !status?.upstream : status?.detached || (!!status?.upstream && !n));
    return (
      <button
        type="button"
        data-testid={kind === "up" ? "git-ahead" : "git-behind"}
        data-n={n ?? 0}
        disabled={off}
        data-tip={tip}
        data-kbd={kind === "up" ? keys("Ctrl", "Shift", "K") : keys("Ctrl", "T")}
        aria-label={`${label}${colon()}${tip}`}
        onClick={() => (kind === "up" ? openPush(page.path) : void updateProject(page.path))}
        className={SEG}
      >
        {kind === "up" ? <ArrowUpRight size={15} className={off ? "" : "text-ok"} /> : <ArrowDownLeft size={15} className={off ? "" : "text-accent"} />}
        <span className="max-[1000px]:hidden">{label}</span>
        {!!n && <span className="min-w-[18px] rounded-full bg-hover px-1.5 text-center text-[11px] font-medium leading-[18px] text-fg tabular-nums">{n}</span>}
      </button>
    );
  };

  // the merge tool of a conflicted file fills the page
  const mergeHere = merge && norm(merge.path) === norm(page.path) ? merge : null;
  const names = sideNames(status?.operation ?? null, status?.op_detail, status?.branch ?? null);

  return (
    <section aria-label="Git" data-testid="git-page" className="relative flex min-h-0 min-w-0 flex-1 flex-col gap-1 overflow-hidden">
      <div className="flex shrink-0 flex-col overflow-hidden rounded-[10px] bg-panel" data-testid="git-head">
      <header className="flex min-h-[48px] shrink-0 flex-nowrap items-center gap-3 px-4 py-1.5 max-[1000px]:gap-2 max-[1000px]:px-3">
        <h1 className="m-0 shrink-0 text-[15px] font-semibold">Git</h1>
        <div className="w-[300px] min-w-[150px] shrink" data-testid="git-target">
          <Select aria-label={t("仓库和工作树")} value={page.path} onChange={pick} options={options} searchable="auto" display={cur ? `${cur.envName} · ${cur.repo} · ${cur.branch ?? "detached HEAD"}` : page.repo} className="!h-8" />
        </div>
        <BranchChip path={page.path} repo={page.repo} branch={branch} head={status?.head ?? null} busy={switching} stopAt={status?.operation === "rebase" ? (status.op_detail?.stop?.short ?? null) : null} />
        {status ? (
          <div className="flex shrink-0 items-center gap-2" data-testid="git-sync-counts">
            <div role="group" aria-label={t("同步")} className="flex h-[30px] items-stretch divide-x divide-line2 overflow-hidden rounded-md border border-line2 bg-panel">
              {sync("down")}
              {sync("up")}
              <button type="button" className={SEG} data-testid="git-fetch" disabled={busy} data-tip={t("获取：下载远程的新提交和分支，不改动本地文件")} aria-label={t("获取")} onClick={() => void runSync("fetch", page.path)}>
                <RefreshCw size={14} />
                <span className="max-[1000px]:hidden">{t("获取")}</span>
              </button>
            </div>
            {noUp && (
              <span className="ml-1 text-[12px] text-faint" data-tip={t("这个分支还没有上游，第一次推送时会自动设置。")} data-testid="git-no-upstream">
                {t("无上游")}
              </span>
            )}
          </div>
        ) : loading ? (
          <Skeleton className="h-[30px] w-[220px]" />
        ) : null}
        <span className="min-w-0 flex-1" />
        <MenuButton
          label={t("更多")}
          className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-md text-muted hover:bg-sel hover:text-fg"
          data-testid="git-more"
          items={[
            { id: "console", label: t("Git 控制台"), icon: <SquareTerminal size={14} />, onSelect: () => setConsole(true) },
            { id: "refresh", label: t("刷新"), icon: <RefreshCw size={14} />, onSelect: bump },
            { separator: true },
            { id: "remotes", label: t("管理远程仓库…"), icon: <GitFork size={14} />, onSelect: () => useGitUi.getState().setDialog({ kind: "remotes", path: page.path }) },
            { id: "compare-refs", label: t("比较分支或提交…"), icon: <GitCompareArrows size={14} />, onSelect: () => useGitUi.getState().setDialog({ kind: "compareRefs", path: page.path }) },
            { id: "merge-dialog", label: t("合并…"), icon: <GitMergeIcon size={14} />, onSelect: () => openMergeDialog(page.path) },
            { id: "rebase-dialog", label: t("变基…"), icon: <ListOrdered size={14} />, onSelect: () => openRebaseDialog(page.path) },
            { id: "apply-patch", label: t("应用补丁…"), icon: <FileUp size={14} />, onSelect: () => openPatchApply(page.path) },
            { separator: true },
            { heading: t("更新项目的方式") },
            ...(["ask", "merge", "rebase"] as const).map((m) => ({
              id: `method-${m}`,
              label: m === "ask" ? t("每次询问") : m === "merge" ? t("合并（merge）") : t("变基（rebase）"),
              icon: (m === "ask" ? method === null : method === m) ? <Check size={14} /> : undefined,
              onSelect: () => setMethodPref(m === "ask" ? null : m),
            })),
            { separator: true },
            { id: "terminal", label: t("在终端里打开"), icon: <SquareTerminal size={14} />, onSelect: () => void useStore.getState().openIn("terminal", [page.path]) },
            { id: "explorer", label: t("在资源管理器中打开"), icon: <FolderOpen size={14} />, onSelect: () => void useStore.getState().openIn("explorer", [page.path]) },
          ]}
        >
          <EllipsisVertical size={16} />
        </MenuButton>
      </header>
      {mergeHere && (
        <div className="absolute inset-0 z-20 flex rounded-[10px] bg-panel">
          <GitMerge key={`${mergeHere.path}|${mergeHere.file}`} projectId={projectId} path={mergeHere.path} file={mergeHere.file} names={names} op={status?.operation ?? null} onClose={() => setMerge(null)} />
        </div>
      )}
      {status && <GitStateBar path={page.path} status={status} />}
      {status && <LocalChangesBar path={page.path} status={status} />}
      <GitTabs
        path={page.path}
        tabId={tabId}
        compares={compares}
        views={views}
        stashCount={status?.stash_count ?? 0}
        changeCount={status ? status.entries.filter((e) => e.kind !== "ignored" && e.kind !== "untracked").length > 0 ? status.entries.filter((e) => e.kind !== "ignored").length : 0 : 0}
      />
      </div>
      {op && (
        <div className="shrink-0 border-b border-line bg-panel" data-testid="git-op" role="status" aria-live="polite">
          <div className="flex h-8 items-center gap-2 px-4 text-[13px]">
            <Spinner size={13} className="text-pine" />
            <span className="shrink-0 ">{op.label}</span>
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-faint" data-testid="git-op-line">
              {op.line}
            </span>
            <Button className="!h-6 shrink-0" data-testid="git-op-cancel" onClick={() => cancelOp(op.id)}>
              <X size={13} /> {t("取消")}
            </Button>
          </div>
          <div className="indet" />
        </div>
      )}
      <div id="git-tabpanel" role="tabpanel" aria-labelledby={`git-tab-${tabId.startsWith("cmp:") ? "cmp" : tabId.startsWith("view:") ? "view" : tabId}`} className={`flex min-h-0 min-w-0 flex-1 ${tabId === "commit" ? "gap-1" : "overflow-hidden rounded-[10px] bg-panel"}`}>
        {viewTab ? (
          viewTab.kind === "history" ? (
            <GitFileHistory key={viewTab.id} projectId={projectId} path={page.path} tab={viewTab} />
          ) : (
            <GitFileViewer key={viewTab.id} projectId={projectId} path={page.path} tab={viewTab} />
          )
        ) : cmpTab ? (
          <GitCompare key={cmpTab.id} projectId={projectId} path={page.path} tab={cmpTab} />
        ) : tabId === "stash" ? (
          status ? (
            <GitStash key={page.path} projectId={projectId} path={page.path} status={status} rev={rev} />
          ) : (
            <div className="flex-1" aria-busy="true" />
          )
        ) : tabId === "log" ? (
          <GitGraphView key={page.path} repo={page.repo} path={page.path} head={status?.head ?? null} />
        ) : failure ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-8 text-center" data-testid="git-error">
            <span className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--idle-bg)]">
              <TriangleAlert size={22} className="text-err" />
            </span>
            <div className="mt-1 text-[14px] font-semibold">{failure.title}</div>
            <p className="m-0 max-w-[560px] whitespace-pre-line font-mono text-[12px] text-muted [overflow-wrap:anywhere]">{failure.hint}</p>
            <Button className="mt-3" onClick={bump}>
              <RefreshCw size={14} /> {t("重试")}
            </Button>
          </div>
        ) : !status ? (
          <div className="flex min-w-0 flex-1" aria-busy="true" data-testid="git-skeleton">
            <div className="w-[340px] shrink-0 space-y-2.5 border-r border-line p-4">
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <Skeleton key={i} className={`h-4 ${["w-3/4", "w-1/2", "w-2/3", "w-3/5", "w-1/3", "w-1/2"][i]}`} />
              ))}
            </div>
            <div className="flex-1" />
          </div>
        ) : (
          <GitChanges key={page.path} projectId={projectId} path={page.path} status={status} rev={rev} reload={bump} onLog={() => setGitTab("log")} focusTick={focusTick} />
        )}
      </div>
      {consoleOpen && <GitConsole />}
      <GitDialogs />
    </section>
  );
}
