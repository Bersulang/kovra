import { Cherry, Copy, Download, ExternalLink, Undo2, FileDiff, FileText, GitCompareArrows, History, ListTree, PanelBottomClose, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { shortHash } from "../lib/gitgraph";
import { linearRange } from "../lib/gitlog";
import { clickMulti, menuFiles } from "../lib/gittools";
import type { GitCommit, GitFile } from "../lib/types";
import { useMenu, type MenuItem } from "./Menu";
import { Skeleton } from "./ui";
import { t, tr } from "../lib/i18n";

export const STATUS: Record<string, { cls: string; label: string }> = {
  get A() { return { cls: "text-ok", label: t("新增§状态") }; },
  get M() { return { cls: "text-warn", label: t("修改§状态") }; },
  get D() { return { cls: "text-err", label: t("删除§状态") }; },
  get R() { return { cls: "text-ext", label: t("重命名§状态") }; },
  get C() { return { cls: "text-ext", label: t("复制§状态") }; },
  get T() { return { cls: "text-muted", label: t("类型变更") }; },
};

/** What the files of the detail panel can do (the log builds these for the commit or the selection that is shown). */
export interface FileActions {
  /** the read-only diff in the viewer (double click, Enter) */
  open: (f: GitFile) => void;
  /** the file as it is in the commit against the file in the worktree */
  compareLocal: (f: GitFile) => void;
  /** the current version in the editor */
  editor: (f: GitFile) => void;
  copyPath: (f: GitFile) => void;
  /**: the file viewer, Annotate, the history of the file */
  view?: (f: GitFile) => void;
  annotate?: (f: GitFile) => void;
  history?: (f: GitFile) => void;
  /**: what the commit did to the picked files, applied to / taken from the worktree (nothing is committed) */
  pickChanges?: (files: GitFile[]) => void;
  revertChanges?: (files: GitFile[]) => void;
  /** the version of the files in this commit, written into the worktree */
  getVersion?: (files: GitFile[]) => void;
  compareBranch?: (files: GitFile[]) => void;
  getFromBranch?: (files: GitFile[]) => void;
}

/** The changed files: a listbox (arrows, Enter opens the diff, double click too), with a context menu per file. */
export function DetailFiles({ files, actions }: { files: GitFile[]; actions: FileActions }) {
  const [at, setAt] = useState(0);
  const root = useRef<HTMLUListElement>(null);
  const menu = useMenu(t("文件"));
  useEffect(() => setAt(0), [files]);
  useEffect(() => {
    root.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [at]);
  const [picked, setPicked] = useState<string[]>([]);
  useEffect(() => setPicked([]), [files]);
  const items = (f: GitFile, many: GitFile[]): MenuItem[] => {
    const n = many.length;
    const suffix = n > 1 ? t("（{n} 个文件）", { n }) : "";
    const out: MenuItem[] = [];
    if (n === 1) out.push({ id: "diff", label: t("显示差异"), icon: <FileDiff size={14} />, kbd: "Enter", onSelect: () => actions.open(f) });
    if (actions.pickChanges) {
      out.push(
        { id: "pick-changes", label: t("优选所选更改{suffix}", { suffix }), icon: <Cherry size={14} />, onSelect: () => actions.pickChanges?.(many) },
        { id: "revert-changes", label: t("还原所选更改{suffix}", { suffix }), icon: <Undo2 size={14} />, onSelect: () => actions.revertChanges?.(many) },
        { id: "get-version", label: t("获取这个版本{suffix}", { suffix }), icon: <Download size={14} />, onSelect: () => actions.getVersion?.(many) },
      );
    }
    if (n === 1) out.push({ id: "local", label: t("与本地比较"), icon: <GitCompareArrows size={14} />, onSelect: () => actions.compareLocal(f) });
    if (actions.compareBranch) out.push({ id: "compare-branch", label: t("与分支比较…{suffix}", { suffix }), icon: <GitCompareArrows size={14} />, onSelect: () => actions.compareBranch?.(many) });
    if (actions.getFromBranch) out.push({ id: "get-branch", label: t("从分支获取…{suffix}", { suffix }), icon: <Download size={14} />, onSelect: () => actions.getFromBranch?.(many) });
    if (n === 1) {
      out.push({ id: "editor", label: t("在编辑器中打开（当前版本）"), icon: <ExternalLink size={14} />, onSelect: () => actions.editor(f) });
      if (actions.view)
        out.push(
          { separator: true },
          { id: "view", label: t("查看文件"), icon: <FileText size={14} />, onSelect: () => actions.view?.(f) },
          { id: "annotate", label: t("注解"), icon: <ListTree size={14} />, disabled: f.status === "D", why: t("文件在这个提交里被删除了"), onSelect: () => actions.annotate?.(f) },
          { id: "history", label: t("显示历史记录"), icon: <History size={14} />, onSelect: () => actions.history?.(f) },
        );
    }
    out.push({ separator: true }, { id: "copy-path", label: n > 1 ? t("复制路径（每行一个）") : t("复制路径"), icon: <Copy size={14} />, onSelect: () => many.forEach((x) => actions.copyPath(x)) });
    return out;
  };
  const cur = Math.max(0, Math.min(at, files.length - 1));
  const move = (to: number) => setAt(Math.max(0, Math.min(files.length - 1, to)));
  return (
    <>
      <ul
        ref={root}
        role="listbox"
        aria-label={t("更改的文件")}
        aria-multiselectable
        tabIndex={0}
        data-testid="gg-file-list"
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") (e.preventDefault(), move(cur + 1));
          else if (e.key === "ArrowUp") (e.preventDefault(), move(cur - 1));
          else if (e.key === "Home") (e.preventDefault(), move(0));
          else if (e.key === "End") (e.preventDefault(), move(files.length - 1));
          else if (e.key === "Enter" && files[cur]) (e.preventDefault(), actions.open(files[cur]));
          else if (files[cur] && (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) {
            e.preventDefault();
            const r = root.current?.querySelector('[aria-selected="true"]')?.getBoundingClientRect();
            menu.open({ x: (r?.left ?? 100) + 60, y: (r?.bottom ?? 100) - 4 }, items(files[cur], menuFiles(files, picked, files[cur])));
          }
        }}
        className="m-0 list-none p-0 outline-none focus-visible:[&>li[aria-selected=true]]:outline focus-visible:[&>li[aria-selected=true]]:outline-2 focus-visible:[&>li[aria-selected=true]]:-outline-offset-2 focus-visible:[&>li[aria-selected=true]]:outline-pine"
      >
        {files.map((f, i) => {
          const st = STATUS[f.status] ?? { cls: "text-muted", label: f.status };
          const cut = f.path.lastIndexOf("/");
          const dir = cut >= 0 ? f.path.slice(0, cut + 1) : "";
          const name = cut >= 0 ? f.path.slice(cut + 1) : f.path;
          return (
            <li
              key={`${f.path}:${i}`}
              role="option"
              aria-selected={i === cur || picked.includes(f.path)}
              className={`flex h-6 cursor-default items-center gap-2 px-4 text-[12px] ${i === cur || picked.includes(f.path) ? "bg-sel" : "hover:bg-hover"}`}
              data-testid="gg-file"
              data-status={f.status}
              data-path={f.path}
              onClick={(e) => {
                if (actions.pickChanges && (e.ctrlKey || e.metaKey || e.shiftKey)) {
                  setPicked(clickMulti(files.map((x) => x.path), files[cur]?.path ?? null, picked, f.path, { ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey }));
                  if (!e.shiftKey) setAt(i);
                  return;
                }
                setPicked([]);
                setAt(i);
              }}
              onDoubleClick={() => actions.open(f)}
              onContextMenu={(e) => {
                e.preventDefault();
                if (!picked.includes(f.path)) (setPicked([]), setAt(i));
                menu.open({ x: e.clientX, y: e.clientY }, items(f, menuFiles(files, picked, f)));
              }}
            >
              <span className={`w-4 shrink-0 text-center font-mono text-[11px] font-semibold ${st.cls}`} data-tip={st.label}>
                {f.status}
              </span>
              <span className="min-w-0 flex-1 truncate font-mono" data-tip={f.from ? `${f.from} → ${f.path}` : f.path}>
                <span className="text-faint">{dir}</span>
                {name}
                {f.from && <span className="text-faint"> ← {f.from}</span>}
              </span>
              {f.added == null ? (
                <span className="shrink-0 text-[11px] text-faint">{t("二进制")}</span>
              ) : (
                <span className="shrink-0 font-mono text-[11px]">
                  <span className="text-ok">+{f.added}</span> <span className="text-err">-{f.removed ?? 0}</span>
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {menu.node}
    </>
  );
}

/** Several commits are selected: how many, which, and (when they follow each other on one line) the files they change together. */
export function SelectionDetail({ projectId, path, commits, actions, onClose }: { projectId: string; path: string; commits: GitCommit[]; actions: FileActions; onClose: () => void }) {
  const range = linearRange(commits);
  const [files, setFiles] = useState<{ files: GitFile[]; total: number; truncated: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const key = range ? `${range.oldest}|${range.newest}` : "";
  useEffect(() => {
    setFiles(null);
    setError(null);
    if (!range) return;
    let alive = true;
    api
      .gitRevFiles(projectId, path, range.root ? null : `${range.oldest}^`, range.newest)
      .then((r) => alive && setFiles({ files: r.files, total: r.total_files, truncated: r.truncated }))
      .catch((e) => alive && setError(String(e instanceof Error ? e.message : e)));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, path, key]);
  return (
    <div className="flex min-h-0 flex-1" data-testid="gg-selection" data-count={commits.length}>
      <div className="flex w-[44%] min-w-[250px] max-w-[560px] shrink-0 flex-col border-r border-line">
        <div className="shrink-0 px-4 pb-1.5 pt-3 text-[13px] font-semibold" data-testid="gg-selection-title">{tr("已选 {commitsCount} 个提交", { commitsCount: commits.length })}</div>
        <ul className="m-0 min-h-0 flex-1 list-none overflow-y-auto px-2 pb-2">
          {commits.map((c) => (
            <li key={c.hash} className="flex h-6 items-center gap-2 px-2 text-[12px]" title={`${c.subject}\n${c.author}`}>
              <span className="w-[54px] shrink-0 font-mono text-[12px] text-faint">{shortHash(c.hash)}</span>
              <span className="min-w-0 flex-1 truncate">{c.subject}</span>
            </li>
          ))}
        </ul>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line px-4 text-[12px] text-muted">
          <span className=" text-fg">{t("合并后的更改文件")}</span>
          {files && <span data-testid="gg-selection-files-count">{tr("{total} 个", { total: files.total })}</span>}
          <span className="flex-1" />
          <button type="button" aria-label={t("收起详情")} data-tip={t("收起详情")} onClick={onClose} className="rounded-md p-1 text-muted hover:bg-hover hover:text-fg">
            <PanelBottomClose size={14} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto py-1" data-testid="gg-selection-files">
          {!range && (
            <div className="px-4 py-3 text-[13px] leading-5 text-muted" data-testid="gg-selection-note">
              {t("所选的提交不在一条线上（中间隔着别的提交，或者含有合并提交），更改文件不能合成一份列表。单选一个提交可以看它自己的更改。")}
            </div>
          )}
          {range && !files && !error && (
            <div className="space-y-2 px-4 py-2" aria-busy="true">
              <Skeleton className="h-3.5 w-3/4" />
              <Skeleton className="h-3.5 w-1/2" />
            </div>
          )}
          {error && (
            <div role="alert" className="flex items-start gap-2 px-4 py-3 text-[13px] text-err">
              <TriangleAlert size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1 whitespace-pre-line [overflow-wrap:anywhere]">{error}</span>
            </div>
          )}
          {files && files.files.length === 0 && <div className="px-4 py-3 text-[13px] text-muted">{t("这些提交加起来没有更改文件")}</div>}
          {files && files.files.length > 0 && <DetailFiles files={files.files} actions={actions} />}
          {files?.truncated && <div className="px-4 py-2 text-[12px] text-muted">{tr("只显示前 {filesCount} 个文件，共 {total} 个", { filesCount: files.files.length, total: files.total })}</div>}
        </div>
      </div>
    </div>
  );
}
