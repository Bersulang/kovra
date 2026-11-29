import { useEffect, useMemo, useRef, useState } from "react";
import { clickMulti, menuFiles } from "../lib/gittools";
import { api } from "../lib/api";
import { formatCommitDate, formatCommitFull, shortHash } from "../lib/gitgraph";
import type { GitChangeKind, GitCommit, GitFile, GitFileDiff, GitStatusEntry } from "../lib/types";
import { GitDiff, type DiffHandle } from "./GitDiff";
import { useMenu, type MenuItem } from "./Menu";
import { Skeleton } from "./ui";
import { t } from "../lib/i18n";

const STATUS: Record<string, { cls: string; label: string }> = {
  get A() { return { cls: "text-[var(--git-added)]", label: t("新增§状态") }; },
  get M() { return { cls: "text-[var(--git-modified)]", label: t("修改§状态") }; },
  get D() { return { cls: "text-[var(--git-deleted)]", label: t("删除§状态") }; },
  get R() { return { cls: "text-[var(--git-renamed)]", label: t("重命名§状态") }; },
  get C() { return { cls: "text-[var(--git-renamed)]", label: t("复制§状态") }; },
  get T() { return { cls: "text-[var(--git-modified)]", label: t("类型变化") }; },
};

const KIND: Record<string, GitChangeKind> = { A: "added", M: "modified", D: "deleted", R: "renamed", C: "added", T: "modified" };

/** A changed file of a commit or a comparison as an entry the diff viewer takes. */
export const entryOf = (f: GitFile): GitStatusEntry => ({ path: f.path, from: f.from, index: ".", worktree: ".", kind: KIND[f.status] ?? "modified", mode_head: "", mode_wt: "", score: null });

/**
 * A list of changed files: arrows, Home / End, Enter; `openOn` says whether a click or a double click opens the diff of the file
 * (the selected one is shown either way). Focus stays on the list.
 */
export function FileList({
  files,
  selected,
  onSelect,
  onOpen,
  openOn,
  testid,
  label,
  menu,
}: {
  /** the menu of a file; `picked` are the files it works on (several when Ctrl / Shift picked more) */
  menu?: (f: GitFile, picked: GitFile[]) => MenuItem[];
  files: GitFile[];
  selected: string | null;
  onSelect: (f: GitFile) => void;
  onOpen: (f: GitFile) => void;
  openOn: "click" | "dblclick";
  testid: string;
  label: string;
}) {
  const root = useRef<HTMLUListElement>(null);
  const ctx = useMenu(t("文件"));
  const [picked, setPicked] = useState<string[]>([]);
  useEffect(() => setPicked([]), [files]);
  const at = Math.max(0, files.findIndex((f) => f.path === selected));
  useEffect(() => {
    root.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  const move = (to: number) => {
    const f = files[Math.max(0, Math.min(files.length - 1, to))];
    if (f) {
      onSelect(f);
      if (openOn === "click") onOpen(f);
    }
  };
  return (
    <>
    <ul
      ref={root}
      role="listbox"
      aria-label={label}
      aria-multiselectable={!!menu}
      tabIndex={0}
      data-testid={testid}
      onKeyDown={(e) => {
        if (e.key === "ArrowDown") (e.preventDefault(), move(at + 1));
        else if (e.key === "ArrowUp") (e.preventDefault(), move(at - 1));
        else if (e.key === "Home") (e.preventDefault(), move(0));
        else if (e.key === "End") (e.preventDefault(), move(files.length - 1));
        else if (e.key === "Enter" && files[at]) (e.preventDefault(), onOpen(files[at]));
        else if (menu && files[at] && (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) {
          e.preventDefault();
          const r = root.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.getBoundingClientRect();
          ctx.open({ x: (r?.left ?? 200) + 60, y: (r?.bottom ?? 200) - 4 }, menu(files[at], menuFiles(files, picked, files[at])));
        }
      }}
      className="m-0 list-none p-0 outline-none focus-visible:[&>li[aria-selected=true]]:outline focus-visible:[&>li[aria-selected=true]]:outline-2 focus-visible:[&>li[aria-selected=true]]:-outline-offset-2 focus-visible:[&>li[aria-selected=true]]:outline-pine"
    >
      {files.map((f) => {
        const st = STATUS[f.status] ?? { cls: "text-muted", label: f.status };
        const cut = f.path.lastIndexOf("/");
        const dir = cut >= 0 ? f.path.slice(0, cut + 1) : "";
        const name = cut >= 0 ? f.path.slice(cut + 1) : f.path;
        const sel = f.path === selected || picked.includes(f.path);
        return (
          <li
            key={f.path}
            role="option"
            aria-selected={sel}
            data-testid="ref-file"
            data-path={f.path}
            data-status={f.status}
            onClick={(e) => {
              if (menu && (e.ctrlKey || e.metaKey || e.shiftKey)) {
                setPicked(clickMulti(files.map((x) => x.path), selected, picked, f.path, { ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey }));
                if (!e.shiftKey) onSelect(f);
                return;
              }
              setPicked([]);
              onSelect(f);
              if (openOn === "click") onOpen(f);
            }}
            onDoubleClick={() => onOpen(f)}
            onContextMenu={menu ? (e) => (e.preventDefault(), picked.includes(f.path) || (setPicked([]), onSelect(f)), ctx.open({ x: e.clientX, y: e.clientY }, menu(f, menuFiles(files, picked, f)))) : undefined}
            className={`flex h-[26px] cursor-default items-center gap-2 px-3 text-[12px] ${sel ? "bg-sel" : "hover:bg-hover"}`}
          >
            <span className={`w-4 shrink-0 text-center font-mono text-[11px] font-semibold ${st.cls}`} data-tip={st.label}>
              {f.status}
            </span>
            <span className="min-w-0 flex-1 truncate font-mono" title={f.from ? `${f.from} → ${f.path}` : f.path}>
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
    {ctx.node}
    </>
  );
}

/** A list of commits (short hash, subject, author, time). */
export function CommitList({ commits, selected, onSelect, testid, label, empty, onOpen }: { commits: GitCommit[]; selected?: string | null; onSelect?: (c: GitCommit) => void; onOpen?: (c: GitCommit) => void; testid: string; label: string; empty?: string }) {
  const now = useMemo(() => Date.now(), []);
  const root = useRef<HTMLUListElement>(null);
  const at = Math.max(0, commits.findIndex((c) => c.hash === selected));
  useEffect(() => {
    root.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  if (!commits.length) return <div className="px-3 py-3 text-[13px] text-muted">{empty ?? t("没有提交")}</div>;
  const move = (to: number) => {
    const c = commits[Math.max(0, Math.min(commits.length - 1, to))];
    if (c) onSelect?.(c);
  };
  return (
    <ul
      ref={root}
      role="listbox"
      aria-label={label}
      tabIndex={onSelect ? 0 : -1}
      data-testid={testid}
      onKeyDown={(e) => {
        if (!onSelect) return;
        if (e.key === "ArrowDown") (e.preventDefault(), move(at + 1));
        else if (e.key === "ArrowUp") (e.preventDefault(), move(at - 1));
        else if (e.key === "Home") (e.preventDefault(), move(0));
        else if (e.key === "End") (e.preventDefault(), move(commits.length - 1));
        else if (e.key === "Enter" && commits[at]) (e.preventDefault(), onOpen?.(commits[at]));
      }}
      className="m-0 list-none p-0 outline-none focus-visible:[&>li[aria-selected=true]]:outline focus-visible:[&>li[aria-selected=true]]:outline-2 focus-visible:[&>li[aria-selected=true]]:-outline-offset-2 focus-visible:[&>li[aria-selected=true]]:outline-pine"
    >
      {commits.map((c) => {
        const sel = c.hash === selected;
        return (
          <li
            key={c.hash}
            role="option"
            aria-selected={sel}
            data-testid="ref-commit"
            data-hash={c.hash}
            onClick={() => onSelect?.(c)}
            onDoubleClick={() => onOpen?.(c)}
            title={`${c.subject}\n${c.author} · ${formatCommitFull(c.time)} · ${shortHash(c.hash)}`}
            className={`flex h-[26px] items-center gap-2 px-3 text-[12px] ${sel ? "bg-sel" : onSelect ? "hover:bg-hover" : ""}`}
          >
            <span className="w-[54px] shrink-0 font-mono text-[12px] text-faint">{shortHash(c.hash)}</span>
            <span className="min-w-0 flex-1 truncate">{c.subject}</span>
            <span className="max-w-[88px] shrink-0 truncate text-[12px] text-muted">{c.author}</span>
            <span className="w-[78px] shrink-0 text-right text-[12px] tabular-nums text-faint">{formatCommitDate(c.time, now)}</span>
          </li>
        );
      })}
    </ul>
  );
}

export const ListSkeleton = () => (
  <div className="space-y-2 px-3 py-2.5" aria-busy="true" data-testid="list-skeleton">
    <Skeleton className="h-3.5 w-3/4" />
    <Skeleton className="h-3.5 w-1/2" />
    <Skeleton className="h-3.5 w-2/3" />
  </div>
);

const NO_SEL = { checked: {}, partial: {} };
const noop = () => undefined;

/** The read-only diff of one file between two revisions (`right` null: the worktree). */
export function RefDiff({ projectId, path, file, left, right, onClose, autoFocus = false, load }: { projectId: string; path: string; file: GitFile; left: { rev: string; label: string }; right: { rev: string | null; label: string }; onClose: () => void; autoFocus?: boolean; /** another way to read the two sides (a shelved item); no Annotate then */ load?: () => Promise<GitFileDiff> }) {
  const handle = useRef<DiffHandle | null>(null);
  const entry = useMemo(() => entryOf(file), [file]);
  const key = `${left.rev}|${right.rev}|${file.path}`;
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1"
      onKeyDown={(e) => {
        // F7 / Shift+F7: the next / previous change (the files of the list are not stepped through here)
        if (e.key === "F7" && !e.ctrlKey && !e.altKey && !e.metaKey) {
          e.preventDefault();
          handle.current?.step(e.shiftKey ? -1 : 1);
        }
      }}
    >
    <GitDiff
      key={key}
      projectId={projectId}
      path={path}
      entry={entry}
      reloadKey={key}
      sel={NO_SEL}
      onSel={noop}
      jump={null}
      onJumped={noop}
      onChanged={noop}
      onClose={onClose}
      onResolve={noop}
      autoFocus={autoFocus}
      onFocused={noop}
      handle={handle}
      annotate={load ? undefined : { left: file.status === "A" ? null : { file: file.from ?? file.path, rev: left.rev }, right: file.status === "D" ? null : { file: file.path, rev: right.rev } }}
      readOnly={{ load: load ?? (() => api.gitRefDiff(projectId, path, file.path, file.from, left.rev, right.rev) as Promise<GitFileDiff>), left: left.label, right: right.label }}
    />
    </div>
  );
}
