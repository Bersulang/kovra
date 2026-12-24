import { Cherry, Download, FileDiff, GitCompareArrows, RefreshCw, TriangleAlert, Undo2 } from "lucide-react";
import { applyChanges, getVersions, openBranchFiles } from "../lib/gittoolactions";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import type { CompareTab } from "../lib/gitstore";
import type { GitCommit, GitFile } from "../lib/types";
import { FileText, History as HistoryIcon, ListTree } from "lucide-react";
import { openView } from "../lib/gitactions";
import { Button } from "./Button";
import { CommitList, FileList, ListSkeleton, RefDiff } from "./GitRefParts";
import type { MenuItem } from "./Menu";
import { paren, t, tr } from "../lib/i18n";

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);

interface Data {
  cur: string;
  /** the commit where `<cur>` and `<x>` parted: the old side of the files of `<cur>...<x>` */
  base?: string | null;
  only_x: GitCommit[];
  count_x: number;
  only_cur: GitCommit[];
  count_cur: number;
  files: GitFile[];
  total_files: number;
  truncated: boolean;
  /** a commit tab: the commit is a merge (its files are against the first parent) and its subject */
  merge?: boolean;
  subject?: string;
}

/**
 * A compare tab: `<x> ↔ <cur>` lists the commits each side has alone and the files of `<cur>...<x>`;
 * `<x> ↔ 工作区` lists the files that differ from the worktree. Clicking a file shows its read-only diff.
 */
export function GitCompare({ projectId, path, tab }: { projectId: string; path: string; tab: CompareTab }) {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState<GitFile | null>(null);
  const [open, setOpen] = useState<GitFile | null>(null);
  const [tries, setTries] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const worktree = tab.kind === "worktree";
  const commit = tab.kind === "commit";
  const xName = tab.label ?? tab.x;

  const load = useCallback(() => {
    let alive = true;
    setData(null);
    setError(null);
    (worktree
      ? (tab.paths?.length ? api.gitComparePaths(projectId, path, tab.x, tab.paths) : api.gitCompareWorktree(projectId, path, tab.x)).then((r): Data => ({ cur: t("工作区"), only_x: [], count_x: 0, only_cur: [], count_cur: 0, files: r.files, total_files: r.total_files, truncated: r.truncated }))
      : commit
        ? api.gitCommitDetail(projectId, path, tab.x).then((r): Data => ({ cur: "", only_x: [], count_x: 0, only_cur: [], count_cur: 0, files: r.files, total_files: r.total_files, truncated: r.truncated, merge: r.parents.length > 1, subject: r.message.split("\n", 1)[0] }))
        : tab.kind === "commits" || tab.kind === "refs"
          ? api.gitCompareCommits(projectId, path, tab.y ?? "", tab.x)
          : api.gitCompare(projectId, path, tab.x)
    )
      .then((d) => {
        if (!alive) return;
        setData(tab.kind === "refs" ? { ...d, cur: tab.y ?? d.cur } : d);
        // the first file is shown at once (the list keeps the focus, the arrows move through the files)
        const first = d.files[0] ?? null;
        setFile(first);
        setOpen(first);
        setTimeout(() => list.current?.querySelector<HTMLElement>('[role="listbox"]')?.focus({ preventScroll: true }));
      })
      .catch((e) => alive && setError(msg(e)));
    return () => {
      alive = false;
    };
  }, [projectId, path, tab.x, tab.y, tab.kind, tab.paths, worktree, commit]);
  useEffect(() => load(), [load, tries]);

  if (error)
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-8 text-center" data-testid="compare-error">
        <span className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--idle-bg)]">
          <TriangleAlert size={22} className="text-err" />
        </span>
        <div className="mt-1 text-[14px] font-semibold">{t("读不到比较的结果")}</div>
        <p className="m-0 max-w-[560px] whitespace-pre-line font-mono text-[12px] text-muted [overflow-wrap:anywhere]">{error}</p>
        <Button className="mt-3" onClick={() => setTries((n) => n + 1)}>
          <RefreshCw size={14} /> {t("重试")}
        </Button>
      </div>
    );
  if (!data)
    return (
      <div className="flex min-w-0 flex-1" aria-busy="true" data-testid="compare-skeleton">
        <div className="w-[280px] shrink-0 border-r border-line">
          <ListSkeleton />
        </div>
        <div className="flex-1" />
      </div>
    );

  const viewRev = (f: GitFile) => (worktree ? null : f.status === "D" ? left.rev : right.rev);
  // the version a file has on the commit / branch this tab is about (`x`; the compare of two refs: the newer side)
  const many = (picked: GitFile[]): MenuItem[] => {
    const versionRev = worktree ? tab.x : right.rev;
    const names = picked.map((p) => p.path);
    const n = picked.length;
    const suffix = n > 1 ? t("（{n} 个文件）", { n }) : "";
    const out: MenuItem[] = [];
    if (commit)
      out.push(
        { id: "pick-changes", label: t("优选所选更改{suffix}", { suffix }), icon: <Cherry size={14} />, onSelect: () => void applyChanges(path, tab.x, names, "pick") },
        { id: "revert-changes", label: t("还原所选更改{suffix}", { suffix }), icon: <Undo2 size={14} />, onSelect: () => void applyChanges(path, tab.x, names, "revert") },
      );
    if (versionRev) out.push({ id: "get-version", label: t("获取这个版本{suffix}", { suffix }), icon: <Download size={14} />, onSelect: () => void getVersions(path, versionRev, picked.map((p) => ({ file: p.path, rev_path: p.path })), xName) });
    out.push({ id: "compare-branch", label: t("与分支比较…{suffix}", { suffix }), icon: <GitCompareArrows size={14} />, onSelect: () => openBranchFiles(path, names, "compare") }, { id: "get-branch", label: t("从分支获取…{suffix}", { suffix }), icon: <Download size={14} />, onSelect: () => openBranchFiles(path, names, "get") });
    return out;
  };
  const fileMenu = (f: GitFile, picked: GitFile[] = [f]): MenuItem[] => picked.length > 1 ? many(picked) : [
    ...many(picked),
    { separator: true },
    { id: "view", label: t("查看文件"), icon: <FileText size={14} />, onSelect: () => openView(path, { kind: "file", file: f.path, rev: viewRev(f) }) },
    { id: "annotate", label: t("注解"), icon: <ListTree size={14} />, disabled: f.status === "D" && !worktree, why: t("文件在这一边被删除了"), onSelect: () => openView(path, { kind: "file", file: f.path, rev: viewRev(f), annotate: true }) },
    { id: "history", label: t("显示历史记录"), icon: <HistoryIcon size={14} />, onSelect: () => openView(path, { kind: "history", file: f.path, rev: null, now: f.path }) },
  ];
  const single = worktree || commit;
  const curLabel = worktree ? t("工作区") : data.cur;
  const left = worktree ? { rev: tab.x, label: xName } : commit ? { rev: `${tab.x}^`, label: `${xName}^` } : tab.kind === "commits" || tab.kind === "refs" ? { rev: tab.y ?? "", label: tab.kind === "refs" ? (tab.y ?? "") : data.cur } : data.base ? { rev: data.base, label: t("{short}（{cur} 和 {x} 的共同祖先）", { short: data.base.slice(0, 7), cur: data.cur, x: xName }) } : { rev: "HEAD", label: curLabel };
  const right = worktree ? { rev: null as string | null, label: t("工作区") } : { rev: tab.x, label: xName };
  const files = (
    <>
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line px-3 text-[12px] text-muted">
        <span className="min-w-0 truncate  text-fg" title={commit ? data.subject : undefined}>
          {worktree ? t("{xName} 与工作区不同的文件", { xName }) : commit ? t("{xName} 更改的文件", { xName }) : tab.kind === "commits" || tab.kind === "refs" ? t("{p0} → {xName} 的文件", { p0: tab.kind === "refs" ? tab.y : data.cur, xName }) : t("{cur}...{x} 的文件", { cur: data.cur, x: tab.x })}
        </span>
        <span className="shrink-0" data-testid="compare-files-count">{tr("{total_files} 个{p1}", { total_files: data.total_files, p1: data.merge ? t("（相对第一个父提交）") : "" })}</span>
        {worktree && (
          <span data-tip={t("只比较已被 git 跟踪的文件，未跟踪的新文件不在其中")} className="text-faint">
            ⓘ
          </span>
        )}
      </div>
      <div ref={list} className="min-h-0 flex-1 overflow-y-auto py-1" data-testid="compare-files">
        {data.files.length === 0 ? (
          <div className="px-3 py-3 text-[13px] text-muted">{worktree ? t("工作区和这个版本没有差别") : commit ? t("这个提交没有更改文件") : t("这两边的文件没有差别")}</div>
        ) : (
          <FileList files={data.files} selected={file?.path ?? null} onSelect={setFile} onOpen={(f) => (setFile(f), setOpen(f))} openOn="click" testid="compare-file-list" label={t("文件")} menu={(f, picked) => fileMenu(f, picked)} />
        )}
        {data.truncated && <div className="px-3 py-2 text-[12px] text-muted">{tr("只显示前 {filesCount} 个文件，共 {total_files} 个", { filesCount: data.files.length, total_files: data.total_files })}</div>}
      </div>
    </>
  );
  const section = (title: string, n: number, commits: GitCommit[], testid: string) => (
    <section className="flex min-h-0 flex-1 flex-col border-b border-line last:border-b-0" aria-label={title}>
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line px-3 text-[12px]">
        <span className="min-w-0 truncate " title={title}>
          {title}
        </span>
        <span className="shrink-0 tabular-nums text-muted" data-testid={`${testid}-count`}>
          {paren(String(n))}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto py-1" data-testid={testid}>
        <CommitList commits={commits} testid={`${testid}-list`} label={title} empty={t("没有")} />
        {n > commits.length && <div className="px-3 py-2 text-[12px] text-muted">{tr("只显示前 {commitsCount} 个，共 {n} 个", { commitsCount: commits.length, n })}</div>}
      </div>
    </section>
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1" data-testid="git-compare" data-kind={tab.kind}>
      {single ? (
        <div className="flex min-h-0 w-[300px] shrink-0 flex-col border-r border-line">{files}</div>
      ) : (
        <div className="flex min-h-0 w-[300px] shrink-0 flex-col border-r border-line max-[1000px]:w-[260px]">
          {section(t("{xName} 有、{cur} 没有", { xName, cur: data.cur }), data.count_x, data.only_x, "compare-only-x")}
          {section(t("{cur} 有、{xName} 没有", { cur: data.cur, xName }), data.count_cur, data.only_cur, "compare-only-cur")}
        </div>
      )}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel">
        {!single && <div className="flex max-h-[36%] min-h-[96px] shrink-0 flex-col border-b border-line">{files}</div>}
        {open ? (
          <RefDiff projectId={projectId} path={path} file={open} left={left} right={right} onClose={() => setOpen(null)} />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-8 text-center text-muted" data-testid="compare-placeholder">
            <FileDiff size={22} className="text-faint" />
            <div className="text-[13px]">{data.files.length ? t("选择一个文件查看差异") : t("没有可显示的差异")}</div>
          </div>
        )}
      </div>
    </div>
  );
}
