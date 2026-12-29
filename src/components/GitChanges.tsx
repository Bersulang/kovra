import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, CircleCheck, Copy, Ellipsis, ExternalLink, EyeOff, Eye, FileDiff, Folder, FolderOpen, FolderTree, GitBranch, List, RefreshCw, Trash2, Undo2, FileX, EyeClosed, Layers, GitMerge, FileText, ListTree, History, Archive, FileDown, GitCompareArrows, Download } from "lucide-react";
import { openBranchFiles, openPatchCreate, openShelve } from "../lib/gittoolactions";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { absPath, buildList, checkable, entryTip, filesCheck, fileCheck, foldableKeys, ignorePattern, includedFiles, isStaged, KIND_LABEL, mergeSelection, setFiles, splitPath, type Check, type ListRow } from "../lib/gitchanges";
import { formatCommitFull } from "../lib/gitgraph";
import { ask, opsOf, runSync, settleAmend, startAmend, useGitUi, useWt } from "../lib/gitstore";
import { openView } from "../lib/gitactions";
import { useStore } from "../lib/store";
import type { GitChangeRef, GitLastCommit, GitStatus, GitStatusEntry } from "../lib/types";
import { Button } from "./Button";
import { openConflicts, openStash } from "../lib/gitstashactions";
import { heldOf, hold, useHold } from "../lib/githold";
import { GitCards, type CardFile } from "./GitCards";
import { GitCommitPanel } from "./GitCommit";
import { GitDiff, type DiffHandle } from "./GitDiff";
import { MenuButton, useMenu, type MenuItem } from "./Menu";
import { sep, t, tr } from "../lib/i18n";

const ROW = 32;
const msg = (e: unknown) => String(e instanceof Error ? e.message : e);

/** A checkbox with the three states of the checkbox model (`some` = half ticked). */
export function TriCheck({ state, onChange, label, disabled, why, testid }: { state: Check; onChange: (v: boolean) => void; label: string; disabled?: boolean; why?: string; testid?: string }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = state === "some";
  }, [state]);
  return (
    <input
      ref={ref}
      type="checkbox"
      data-testid={testid}
      data-state={state}
      aria-label={label}
      aria-checked={state === "some" ? "mixed" : state === "all"}
      checked={state === "all"}
      disabled={disabled}
      data-tip={disabled ? why : undefined}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => onChange(e.target.checked)}
      className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)] disabled:opacity-40"
    />
  );
}

interface Props {
  projectId: string;
  path: string;
  status: GitStatus;
  /** bumped whenever the status was read again */
  rev: number;
  reload: () => void;
  onLog: () => void;
  /** the page asked for the message box to take the focus */
  focusTick: number;
}

/** 提交 tab: the change list with checkboxes on the left, the diff viewer on the right, the commit panel under the list. */
const NOTHING: ReadonlySet<string> = new Set();

export function GitChanges({ projectId, path, status, rev, reload, onLog, focusTick }: Props) {
  const wt = useWt(path);
  const { flat, showIgnored, listWidth, setPrefs, patchWt, reconcileWt } = useGitUi();
  const notify = useStore((s) => s.notify);
  const tools = useStore((s) => s.tools);
  const [cursor, setCursor] = useState<string | null>(null);
  const [last, setLast] = useState<GitLastCommit | null | undefined>(undefined);
  const [jump, setJump] = useState<"first" | "last" | null>(null);
  const [panelFocus, setPanelFocus] = useState(0);
  const [wantFocus, setWantFocus] = useState(false);
  /** the file in the diff is being edited */
  const [editing, setEditing] = useState(false);
  const menu = useMenu(t("文件菜单"));
  const root = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const diffHandle = useRef<DiffHandle | null>(null);

  const entries = useMemo(() => status.entries.filter((e) => showIgnored || e.kind !== "ignored"), [status.entries, showIgnored]);
  const committable = useMemo(() => entries.filter(checkable), [entries]);
  const held = heldOf(useHold((s) => s.held), path);
  const rows = useMemo(() => buildList(entries, { flat, collapsed: wt.collapsed, held }), [entries, flat, wt.collapsed, held]);
  /** the card that was asked for in the list */
  const [card, setCard] = useState<{ path: string; n: number } | null>(null);
  const [pulled, setPulled] = useState<GitStatusEntry | null>(null);
  // a file that is being edited stays open when it leaves the list (it was committed, or is as before again)
  const lastOpen = useRef<GitStatusEntry | undefined>(undefined);
  const listed = wt.openFile ? entries.find((e) => e.path === wt.openFile) : undefined;
  if (listed) lastOpen.current = listed;
  const open = listed ?? (editing && lastOpen.current?.path === wt.openFile ? lastOpen.current : undefined);
  // while a merge is in progress the staged files are in the commit, ticked or not (the ticks the user made are kept for later)
  const merging = status.operation === "merge";
  const sel = useMemo(() => (merging ? mergeSelection(wt.sel, status.entries) : wt.sel), [merging, wt.sel, status.entries]);
  const locked = (e: GitStatusEntry) => merging && isStaged(e);
  const included = useMemo(() => includedFiles(entries, sel), [entries, sel]);
  const tracked = useMemo(() => entries.filter((e) => e.kind !== "untracked" && e.kind !== "ignored"), [entries]);

  useEffect(() => reconcileWt(path, status.entries), [status.entries, path, reconcileWt]);
  // what is held back never goes into a commit by itself
  useEffect(() => {
    const inside = entries.filter((e) => held.has(e.path) && e.kind !== "conflicted" && fileCheck(e.path, wt.sel) !== "none");
    if (inside.length) patchWt(path, (s) => ({ sel: setFiles(s.sel, inside, false) }));
  }, [entries, held, wt.sel, path, patchWt]);
  /** 先不提交, or back into the commit */
  const setHeld = (files: GitStatusEntry[], on: boolean) => {
    const list = files.filter((e) => checkable(e) && !locked(e));
    hold(path, list.map((e) => e.path), on);
    patchWt(path, (s) => ({ sel: setFiles(s.sel, list, !on) }));
  };
  // the file whose diff is open is gone from the list: close the diff
  useEffect(() => {
    if (wt.openFile && !editing && !entries.some((e) => e.path === wt.openFile)) patchWt(path, { openFile: null });
  }, [entries, wt.openFile, editing, path, patchWt]);
  // the last commit: for 修正上一次提交 and the empty state
  useEffect(() => {
    let live = true;
    api
      .gitLastCommit(projectId, path)
      .then((l) => {
        if (!live) return;
        setLast(l);
        // (while an operation runs, a commit for one, the last commit is on its way)
        if (!opsOf(useGitUi.getState().ops, path).length && settleAmend(path, l)) notify(t("最近一次提交变了，已取消「修正上一次提交」，之前写的消息放回来了"));
      })
      .catch(() => live && setLast(null));
    return () => {
      live = false;
    };
  }, [projectId, path, status.head, rev, notify]);

  const virt = useVirtualizer({ count: rows.length, getScrollElement: () => scroller.current, estimateSize: () => ROW, overscan: 12 });
  const cursorIndex = cursor ? rows.findIndex((r) => r.key === cursor) : -1;

  const openFile = useCallback(
    (e: GitStatusEntry, opts: { focus?: boolean; jump?: "first" | "last" } = {}) => {
      const go = () => {
        patchWt(path, { openFile: e.path });
        setCursor(`f:${e.path}`);
        setJump(opts.jump ?? null);
        if (opts.focus) setWantFocus(true);
      };
      if (e.path === useGitUi.getState().wt(path).openFile) go();
      else useStore.getState().guard(go);
    },
    [path, patchWt],
  );
  const moveCursor = (i: number) => {
    const r = rows[Math.min(Math.max(i, 0), rows.length - 1)];
    if (!r) return;
    virt.scrollToIndex(rows.indexOf(r), { align: "auto" });
    if (r.type === "file") openFile(r.entry);
    else setCursor(r.key);
  };

  // ---- ticks ----
  const rowFiles = (r: ListRow): GitStatusEntry[] => (r.type === "file" ? [r.entry] : r.files);
  const rowCheck = (r: ListRow): Check => (r.type === "file" ? fileCheck(r.entry.path, sel) : filesCheck(r.files, sel));
  const tick = (r: ListRow, on: boolean) => {
    // ticked: it is wanted after all
    const back = on ? rowFiles(r).filter((e) => held.has(e.path)) : [];
    if (back.length) hold(path, back.map((e) => e.path), false);
    patchWt(path, (s) => ({ sel: setFiles(s.sel, rowFiles(r).filter((e) => !locked(e)), on) }));
  };
  const canTick = (e: GitStatusEntry) => checkable(e) && !locked(e);
  const lockWhy = (files: GitStatusEntry[]) => (files.some(locked) ? t("合并中：已暂存的更改都会进合并提交，不能取消勾选") : undefined);
  const toggleFold = (key: string, fold?: boolean) =>
    patchWt(path, (s) => {
      const c = new Set(s.collapsed);
      const want = fold ?? !c.has(key);
      if (want) c.add(key);
      else c.delete(key);
      return { collapsed: c };
    });

  // ---- discard, delete, ignore ----
  const refreshAll = () => {
    reload();
    void useStore.getState().refresh();
  };
  const discard = async (files: GitStatusEntry[]) => {
    const list = files.filter((e) => e.kind !== "untracked" && e.kind !== "ignored");
    if (!list.length) return;
    let running: string[] = [];
    try {
      running = await api.gitRunning(projectId, path);
    } catch (e) {
      notify(msg(e), "error");
      return;
    }
    const news = list.filter((e) => e.kind === "added").length;
    const renamed = list.filter((e) => e.kind === "renamed").length;
    const shown = list.slice(0, 8);
    const ok = await ask({
      title: list.length === 1 ? t("丢弃 {name} 的更改？", { name: splitPath(list[0].path).name }) : t("丢弃 {listCount} 个文件的更改？", { listCount: list.length }),
      danger: true,
      confirmLabel: t("回滚"),
      body: (
        <div className="flex flex-col gap-2.5">
          <p className="m-0">{t("这些文件会还原到最近一次提交的样子，包括已暂存的更改。不能撤销。")}</p>
          <ul className="m-0 max-h-[150px] list-none space-y-0.5 overflow-auto rounded-lg border border-line bg-panel2 p-2 font-mono text-[12px]" data-testid="discard-list">
            {shown.map((e) => (
              <li key={e.path} className="flex gap-2">
                <span className="w-9 shrink-0 text-faint">{KIND_LABEL[e.kind]}</span>
                <span className="min-w-0 truncate">{e.path}</span>
              </li>
            ))}
            {list.length > shown.length && <li className="text-faint">{tr("…另有 {p0} 个文件", { p0: list.length - shown.length })}</li>}
          </ul>
          {news > 0 && <p className="m-0 text-[12px] text-muted">{t("新增的文件只取消暂存，文件本身保留。")}</p>}
          {renamed > 0 && <p className="m-0 text-[12px] text-muted">{t("重命名的文件会还原成原来的名字，新名字的文件移到回收站。")}</p>}
          {running.length > 0 && (
            <p className="m-0 rounded-lg border border-[var(--warn-bd)] bg-[var(--warn-bg)] px-3 py-2 text-[13px] text-warn" data-testid="discard-running">{tr("{p0} 正在这个工作树里运行。操作前会先停止它们，完成后按原来的状态重新启动，避免读到半新半旧的文件。", { p0: running.join(sep()) })}</p>
          )}
        </div>
      ),
    });
    if (!ok) return;
    const items: GitChangeRef[] = list.map((e) => ({ path: e.path, from: e.from, kind: e.kind }));
    try {
      const r = await api.gitDiscard(projectId, path, items);
      notify(t("已丢弃 {count} 个文件的更改{p1}", { count: r.count, p1: r.restarted.length ? t("，已重启 {p0}", { p0: r.restarted.join(sep()) }) : "" }));
    } catch (e) {
      notify(msg(e), "error");
    }
    refreshAll();
  };
  const remove = async (files: GitStatusEntry[]) => {
    const list = files.filter((e) => e.kind === "untracked");
    if (!list.length) return;
    const ok = await ask({
      title: list.length === 1 ? t("删除 {name}？", { name: splitPath(list[0].path).name }) : t("删除 {listCount} 个未跟踪的文件？", { listCount: list.length }),
      danger: true,
      confirmLabel: t("移到回收站"),
      body: (
        <div className="flex flex-col gap-2">
          <p className="m-0">{tr("{p0}还没有被 git 跟踪，会被移到回收站，可以在回收站里还原。", { p0: list.length === 1 ? t("这个文件") : t("这些文件") })}</p>
          <ul className="m-0 max-h-[150px] list-none space-y-0.5 overflow-auto rounded-lg border border-line bg-panel2 p-2 font-mono text-[12px]">
            {list.slice(0, 8).map((e) => (
              <li key={e.path} className="truncate">
                {e.path}
              </li>
            ))}
            {list.length > 8 && <li className="text-faint">{tr("…另有 {p0} 个", { p0: list.length - 8 })}</li>}
          </ul>
        </div>
      ),
    });
    if (!ok) return;
    try {
      const n = await api.gitDeleteUntracked(projectId, path, list.map((e) => e.path));
      notify(t("已把 {n} 个文件移到回收站", { n }));
    } catch (e) {
      notify(msg(e), "error");
    }
    reload();
  };
  const ignore = async (e: GitStatusEntry) => {
    try {
      const added = await api.gitIgnore(projectId, path, ignorePattern(e));
      notify(added ? t("已添加到 .gitignore：{ignorePattern}", { ignorePattern: ignorePattern(e) }) : t("{ignorePattern} 已经在 .gitignore 里", { ignorePattern: ignorePattern(e) }));
    } catch (err) {
      notify(msg(err), "error");
    }
    reload();
  };
  const resolve = async (files: GitStatusEntry[]) => {
    try {
      await api.gitResolve(projectId, path, files.map((e) => e.path));
      notify(t("已标记 {filesCount} 个文件为已解决", { filesCount: files.length }));
    } catch (e) {
      notify(msg(e), "error");
    }
    reload();
  };
  const abs = (rel: string) => absPath(path, rel);

  const rowMenu = (r: ListRow): MenuItem[] => {
    if (r.type === "file") {
      const e = r.entry;
      const isTracked = e.kind !== "untracked" && e.kind !== "ignored";
      return [
        { id: "hold", label: held.has(e.path) ? t("放进这次提交") : t("先不提交"), hidden: !checkable(e) || locked(e), onSelect: () => setHeld([e], !held.has(e.path)) },
        { id: "diff", label: t("单独打开"), icon: <FileDiff size={14} />, kbd: "Ctrl+D", disabled: e.kind === "ignored", onSelect: () => openFile(e, { focus: true }) },
        { id: "discard", label: t("回滚…"), icon: <Undo2 size={14} />, kbd: "Ctrl+Alt+Z", hidden: !isTracked, danger: true, onSelect: () => void discard([e]) },
        { id: "delete", label: t("删除…"), icon: <Trash2 size={14} />, kbd: "Delete", hidden: e.kind !== "untracked", danger: true, onSelect: () => void remove([e]) },
        { id: "merge", label: t("解决冲突…"), icon: <GitMerge size={14} />, hidden: e.kind !== "conflicted", onSelect: () => openConflicts(path) },
        { id: "resolve", label: t("标记为已解决"), hidden: e.kind !== "conflicted", onSelect: () => void resolve([e]) },
        { id: "stash", label: t("储藏这些更改…"), icon: <Layers size={14} />, hidden: !isTracked || e.kind === "conflicted", onSelect: () => openStash(path, [e.path]) },
        { id: "shelve", label: t("搁置…"), icon: <Archive size={14} />, hidden: e.kind === "ignored" || e.kind === "conflicted" || e.path.endsWith("/"), onSelect: () => openShelve(path, [e.path]) },
        { id: "patch", label: t("创建补丁…"), icon: <FileDown size={14} />, hidden: e.kind === "ignored" || e.kind === "conflicted" || e.path.endsWith("/"), onSelect: () => openPatchCreate(path, { kind: "changes", files: [e.path] }) },
        { id: "branch-cmp", label: t("与分支比较…"), icon: <GitCompareArrows size={14} />, hidden: !isTracked || e.kind === "added", onSelect: () => openBranchFiles(path, [e.path], "compare") },
        { id: "branch-get", label: t("从分支获取…"), icon: <Download size={14} />, hidden: !isTracked || e.kind === "added" || e.kind === "conflicted", onSelect: () => openBranchFiles(path, [e.path], "get") },
        { id: "ignore", label: t("添加到 .gitignore"), icon: <EyeClosed size={14} />, hidden: e.kind !== "untracked", onSelect: () => void ignore(e) },
        { separator: true },
        { id: "view", label: t("查看文件"), icon: <FileText size={14} />, disabled: e.kind === "deleted" || e.kind === "ignored" || e.path.endsWith("/"), why: t("这个文件不能查看"), onSelect: () => openView(path, { kind: "file", file: e.path, rev: null }) },
        { id: "annotate", label: t("注解"), icon: <ListTree size={14} />, disabled: e.kind === "untracked" || e.kind === "ignored" || e.kind === "added" || e.kind === "deleted" || e.path.endsWith("/"), why: e.kind === "untracked" || e.kind === "added" ? t("还没有提交，没有可注解的历史") : t("这个文件不能注解"), onSelect: () => openView(path, { kind: "file", file: e.path, rev: null, annotate: true }) },
        { id: "history", label: t("显示历史记录"), icon: <History size={14} />, hidden: e.kind === "untracked" || e.kind === "ignored", onSelect: () => openView(path, { kind: "history", file: e.path, rev: null, now: e.path }) },
        { separator: true },
        { id: "reveal", label: t("在资源管理器中显示"), icon: <FolderOpen size={14} />, disabled: e.kind === "deleted", why: t("文件已被删除"), onSelect: () => void api.reveal(abs(e.path)).catch(() => useStore.getState().openIn("explorer", [path])) },
        { id: "copy", label: t("复制路径"), icon: <Copy size={14} />, onSelect: async () => void ((await copyText(abs(e.path))) && notify(t("已复制路径"))) },
        { id: "editor", label: tools?.vscode ? t("在 VS Code 中打开") : t("在编辑器中打开"), icon: <ExternalLink size={14} />, disabled: e.kind === "deleted" || e.kind === "ignored" || e.path.endsWith("/"), why: t("这个文件不能打开"), onSelect: () => void api.openFileAt(abs(e.path), 1).then((w) => notify(w === "vscode" ? t("已在 VS Code 中打开") : t("没有找到 VS Code，已在资源管理器中定位"))).catch((err) => notify(msg(err), "error")) },
      ];
    }
    const files = r.files;
    const trk = files.filter((e) => e.kind !== "untracked" && e.kind !== "ignored");
    const unt = files.filter((e) => e.kind === "untracked");
    return [
      { id: "hold", label: files.every((e) => held.has(e.path)) ? t("放进这次提交") : t("先不提交"), hidden: !files.some((e) => checkable(e)), onSelect: () => setHeld(files, !files.every((e) => held.has(e.path))) },
      { id: "check", label: t("勾选全部"), onSelect: () => tick(r, true), hidden: files.every((e) => !checkable(e)) },
      { id: "uncheck", label: t("取消勾选全部"), onSelect: () => tick(r, false), hidden: files.every((e) => !checkable(e)) },
      { id: "stash", label: t("储藏这些更改…"), icon: <Layers size={14} />, hidden: !files.some((e) => checkable(e)), onSelect: () => openStash(path, files.filter((e) => checkable(e)).map((e) => e.path)) },
      { id: "shelve", label: t("搁置这些更改…"), icon: <Archive size={14} />, hidden: !files.some((e) => checkable(e)), onSelect: () => openShelve(path, files.filter((e) => checkable(e)).map((e) => e.path)) },
      { id: "patch", label: t("为这些更改创建补丁…"), icon: <FileDown size={14} />, hidden: !files.some((e) => checkable(e)), onSelect: () => openPatchCreate(path, { kind: "changes", files: files.filter((e) => checkable(e)).map((e) => e.path) }) },
      { id: "branch-cmp", label: t("与分支比较…"), icon: <GitCompareArrows size={14} />, hidden: !trk.length, onSelect: () => openBranchFiles(path, trk.filter((e) => e.kind !== "added").map((e) => e.path), "compare") },
      { id: "branch-get", label: t("从分支获取…"), icon: <Download size={14} />, hidden: !trk.length, onSelect: () => openBranchFiles(path, trk.filter((e) => e.kind !== "added" && e.kind !== "conflicted").map((e) => e.path), "get") },
      { id: "fold", label: r.collapsed ? t("展开") : t("折叠"), onSelect: () => toggleFold(r.key) },
      { separator: true },
      { id: "discard", label: t("丢弃这 {trkCount} 个文件的更改…", { trkCount: trk.length }), icon: <Undo2 size={14} />, hidden: !trk.length, danger: true, onSelect: () => void discard(trk) },
      { id: "delete", label: t("删除这 {untCount} 个文件…", { untCount: unt.length }), icon: <Trash2 size={14} />, hidden: !unt.length, danger: true, onSelect: () => void remove(unt) },
    ];
  };

  // ---- keyboard on the list ----
  const onListKey = (ev: React.KeyboardEvent) => {
    if (ev.nativeEvent.isComposing) return;
    const r = cursorIndex >= 0 ? rows[cursorIndex] : undefined;
    const page = Math.max(1, Math.floor((scroller.current?.clientHeight ?? 300) / ROW) - 1);
    const go = (i: number) => (ev.preventDefault(), moveCursor(i));
    if (ev.ctrlKey || ev.metaKey) {
      if (ev.altKey && ev.key.toLowerCase() === "z" && r) {
        ev.preventDefault();
        void discard(rowFiles(r));
      } else if (!ev.altKey && ev.key.toLowerCase() === "d" && r?.type === "file") {
        ev.preventDefault();
        openFile(r.entry, { focus: true });
      }
      return;
    }
    if (ev.altKey) return;
    if (ev.key === "ArrowDown") go(cursorIndex < 0 ? 0 : cursorIndex + 1);
    else if (ev.key === "ArrowUp") go(cursorIndex < 0 ? 0 : cursorIndex - 1);
    else if (ev.key === "PageDown") go(cursorIndex + page);
    else if (ev.key === "PageUp") go(cursorIndex - page);
    else if (ev.key === "Home") go(0);
    else if (ev.key === "End") go(rows.length - 1);
    else if (ev.key === " " && r) {
      ev.preventDefault();
      if (rowFiles(r).some(canTick)) tick(r, rowCheck(r) !== "all");
    } else if (ev.key === "Enter" && r) {
      ev.preventDefault();
      if (r.type === "file") openFile(r.entry, { focus: true });
      else toggleFold(r.key);
    } else if (ev.key === "ArrowRight" && r && r.type !== "file" && r.collapsed) {
      ev.preventDefault();
      toggleFold(r.key, false);
    } else if (ev.key === "ArrowLeft" && r) {
      ev.preventDefault();
      if (r.type !== "file" && !r.collapsed) toggleFold(r.key, true);
      else {
        // up to the row that holds this one
        const depth = r.type === "group" ? 0 : r.depth;
        for (let i = cursorIndex - 1; i >= 0; i--) {
          const p = rows[i];
          if (p.type !== "file" && (p.type === "group" ? 0 : p.depth) < depth) return void moveCursor(i);
        }
      }
    } else if (ev.key === "Delete" && r) {
      ev.preventDefault();
      void remove(rowFiles(r));
    } else if (r && (ev.key === "ContextMenu" || (ev.shiftKey && ev.key === "F10"))) {
      ev.preventDefault();
      const el = scroller.current?.querySelector(`[data-key="${CSS.escape(r.key)}"]`)?.getBoundingClientRect();
      menu.open({ x: (el?.left ?? 200) + 60, y: (el?.bottom ?? 200) - 4 }, rowMenu(r));
    }
  };

  // F7 / Shift+F7: the next change, and at the end of the file the next file
  const onRootKey = (ev: React.KeyboardEvent) => {
    if (ev.key !== "F7" || ev.ctrlKey || ev.altKey || ev.metaKey) return;
    ev.preventDefault();
    const dir = ev.shiftKey ? -1 : 1;
    if (!open) {
      const files = rows.filter((r): r is Extract<ListRow, { type: "file" }> => r.type === "file");
      if (files.length) openFile((dir === 1 ? files[0] : files[files.length - 1]).entry, { jump: dir === 1 ? "first" : "last" });
      return;
    }
    if (diffHandle.current?.step(dir)) return;
    const files = rows.filter((r): r is Extract<ListRow, { type: "file" }> => r.type === "file");
    const at = files.findIndex((r) => r.entry.path === open.path);
    const next = files[at + dir];
    if (next) openFile(next.entry, { jump: dir === 1 ? "first" : "last" });
    else notify(dir === 1 ? t("已经是最后一处更改") : t("已经是第一处更改"));
  };

  // ---- the width of the list ----
  const drag = (ev: React.PointerEvent) => {
    ev.preventDefault();
    const x0 = ev.clientX;
    const w0 = listWidth;
    const max = () => Math.max(300, (root.current?.clientWidth ?? 1000) * 0.6);
    const mv = (e: PointerEvent) => setPrefs({ listWidth: Math.round(Math.min(max(), Math.max(260, w0 + e.clientX - x0))) });
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  };

  const allKeys = useMemo(() => foldableKeys(entries), [entries]);
  const empty = entries.length === 0 && !wt.amend && !open;

  if (empty) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 py-8" data-testid="changes-empty">
        <div className="flex w-full max-w-[460px] flex-col items-center text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-full bg-[var(--ok-bg)] text-ok">
            <CircleCheck size={24} />
          </span>
          <h2 className="mb-0 mt-3 text-[15px] font-semibold">{t("没有本地更改")}</h2>
          <p className="mb-0 mt-1 text-[13px] text-muted">{t("改动文件后，它们会自动出现在这里。")}</p>
          {last && (
            <div className="mt-5 w-full rounded-xl border border-line bg-panel px-4 py-3 text-left" data-testid="last-commit">
              <div className="text-[11px]  text-faint">{t("最近一次提交")}</div>
              <div className="mt-1 flex items-baseline gap-2">
                <code className="shrink-0 font-mono text-[12px] text-faint">{last.hash.slice(0, 7)}</code>
                <span className="min-w-0 truncate text-[13px] " title={last.subject}>
                  {last.subject}
                </span>
              </div>
              <div className="mt-0.5 flex items-center gap-2 text-[12px] text-muted">
                <span className="truncate">{last.author}</span>
                <span className="shrink-0">·</span>
                <span className="shrink-0">{formatCommitFull(last.time)}</span>
                {last.pushed && <span className="shrink-0 rounded border border-line px-1.5 text-[11px] leading-[17px] text-faint">{t("已推送")}</span>}
              </div>
            </div>
          )}
          <div className="mt-4 flex items-center gap-2">
            <Button onClick={onLog} data-testid="empty-log">
              <GitBranch size={14} /> {t("查看日志")}
            </Button>
            <Button onClick={() => void runSync("fetch", path)} data-testid="empty-fetch">
              <RefreshCw size={14} /> {t("获取")}
            </Button>
          </div>
          {last && (
            <button
              type="button"
              data-testid="empty-amend"
              onClick={() => {
                startAmend(path, last);
                setPanelFocus((n) => n + 1);
              }}
              className="mt-3 text-[13px] text-pine hover:underline dark:text-sprout"
            >
              {t("修正上一次提交…")}
            </button>
          )}
        </div>
      </div>
    );
  }

  const virtualItems = virt.getVirtualItems();
  // the files in the order of the list, whatever is folded there
  const cards: CardFile[] = buildList(entries, { flat, collapsed: NOTHING, held }).flatMap((r) =>
    r.type !== "file" || r.entry.kind === "ignored" || r.entry.path.endsWith("/")
      ? []
      : [
          {
            path: r.entry.path,
            from: r.entry.from ?? null,
            parts: r.entry.kind === "modified" && !merging && !held.has(r.entry.path),
            load: () => api.gitFileDiff(projectId, path, r.entry.path, r.entry.from),
            menu: () => rowMenu(r),
            note: r.entry.kind === "conflicted" ? { text: t("两边都改了同一处"), button: t("解决冲突…"), go: () => openConflicts(path) } : undefined,
          },
        ],
  );
  return (
    <div ref={root} onKeyDown={onRootKey} className="flex min-h-0 min-w-0 flex-1 gap-2" data-testid="changes">
      <div className="flex min-h-0 shrink-0 flex-col overflow-hidden sheet" style={{ width: listWidth }} data-testid="changes-left">
        <div className="gl-more">
          <MenuButton
            label={t("更多")}
            className="ib"
            data-testid="changes-more"
            items={[
              { id: "refresh", label: t("刷新"), icon: <RefreshCw size={14} />, onSelect: reload },
              { id: "group", label: flat ? t("按目录分组") : t("平铺显示"), icon: flat ? <FolderTree size={14} /> : <List size={14} />, onSelect: () => setPrefs({ flat: !flat }) },
              { id: "fold", label: wt.collapsed.size ? t("全部展开") : t("全部折叠"), icon: wt.collapsed.size ? <ChevronsUpDown size={14} /> : <ChevronsDownUp size={14} />, disabled: !allKeys.length, onSelect: () => patchWt(path, { collapsed: new Set(wt.collapsed.size ? [] : allKeys) }) },
              { id: "ignored", label: showIgnored ? t("不显示被忽略的文件") : t("显示被忽略的文件"), icon: showIgnored ? <EyeOff size={14} /> : <Eye size={14} />, onSelect: () => setPrefs({ showIgnored: !showIgnored }) },
              { separator: true },
              { id: "stash", label: t("储藏更改…"), icon: <Layers size={14} />, disabled: !tracked.length && !entries.some((e) => e.kind === "untracked"), onSelect: () => openStash(path) },
              { id: "shelve", label: t("搁置更改…（搁置勾选的文件或块）"), icon: <Archive size={14} />, disabled: !included.length, onSelect: () => openShelve(path, []) },
              { id: "patch", label: t("创建补丁…（勾选的文件或块）"), icon: <FileDown size={14} />, disabled: !included.length, onSelect: () => openPatchCreate(path, { kind: "changes", files: included.map((e) => e.path) }) },
              { separator: true },
              { id: "discard", label: t("回滚所有更改…"), icon: <Undo2 size={14} />, danger: true, disabled: !tracked.length, onSelect: () => void discard(tracked) },
            ]}
          >
            <Ellipsis />
          </MenuButton>
        </div>
        {status.truncated && (
          <div className="shrink-0 border-b border-line bg-[var(--warn-bg)] px-3 py-1 text-[12px] text-warn">{tr("更改太多，只显示前 {entriesCount} 个文件。", { entriesCount: status.entries.length })}</div>
        )}
        {status.operation === "merge" && (
          <div className="shrink-0 border-b border-line bg-panel2 px-3 py-1 text-[12px] text-muted" data-testid="op-merge">
            {t("正在合并")}
          </div>
        )}
        {/* list */}
        <div
          ref={scroller}
          role="tree"
          tabIndex={0}
          aria-label={t("更改的文件")}
          aria-activedescendant={cursor ? `gl-${cursor}` : undefined}
          data-testid="changes-list"
          onKeyDown={onListKey}
          onFocus={(e) => {
            if (e.target === e.currentTarget && !cursor && rows.length) setCursor(open ? `f:${open.path}` : rows[0].key);
          }}
          className="min-h-0 flex-1 overflow-y-auto outline-none"
        >
          <div style={{ height: virt.getTotalSize(), position: "relative" }}>
            {virtualItems.map((it) => {
              const r = rows[it.index];
              if (!r) return null;
              const isCur = r.key === cursor;
              const style = { position: "absolute" as const, top: 0, left: 0, width: "100%", height: ROW, transform: `translateY(${it.start}px)` };
              if (r.type === "group") {
                const st = filesCheck(r.files, sel);
                return (
                  <div
                    key={r.key}
                    id={`gl-${r.key}`}
                    role="treeitem"
                    aria-level={1}
                    aria-expanded={!r.collapsed}
                    data-key={r.key}
                    data-testid="gl-group"
                    data-group={r.group}
                    data-cur={isCur}
                    style={style}
                    onClick={() => (setCursor(r.key), toggleFold(r.key))}
                    onContextMenu={(e) => (e.preventDefault(), setCursor(r.key), menu.open({ x: e.clientX, y: e.clientY }, rowMenu(r)))}
                    className="grow2 flex items-center gap-1.5 bg-panel2 px-2 text-[12px]  text-muted"
                  >
                    {r.collapsed ? <ChevronRight size={14} className="shrink-0" /> : <ChevronDown size={14} className="shrink-0" />}
                    {r.group !== "ignored" && <TriCheck state={st} label={t("勾选{label}", { label: r.label })} testid="gl-check-group" disabled={!r.files.some(canTick)} why={lockWhy(r.files)} onChange={(v) => tick(r, v)} />}
                    <span className="truncate">{r.label}</span>
                    <span className="shrink-0 rounded-full bg-[var(--idle-bg)] px-1.5 text-[11px] leading-[17px] tabular-nums text-faint" data-testid="gl-count">
                      {r.files.length}
                    </span>
                  </div>
                );
              }
              if (r.type === "dir") {
                const st = filesCheck(r.files, sel);
                return (
                  <div
                    key={r.key}
                    id={`gl-${r.key}`}
                    role="treeitem"
                    aria-level={r.depth + 1}
                    aria-expanded={!r.collapsed}
                    data-key={r.key}
                    data-testid="gl-dir"
                    data-cur={isCur}
                    style={{ ...style, paddingLeft: 8 + r.depth * 14 }}
                    onClick={() => (setCursor(r.key), toggleFold(r.key))}
                    onContextMenu={(e) => (e.preventDefault(), setCursor(r.key), menu.open({ x: e.clientX, y: e.clientY }, rowMenu(r)))}
                    className="grow2 flex items-center gap-1.5 pr-2 text-[13px]"
                  >
                    {r.collapsed ? <ChevronRight size={14} className="shrink-0 text-faint" /> : <ChevronDown size={14} className="shrink-0 text-faint" />}
                    {r.files.every((e) => e.kind === "ignored") ? null : <TriCheck state={st} label={t("勾选 {label}", { label: r.label })} testid="gl-check-dir" disabled={!r.files.some(canTick)} why={lockWhy(r.files)} onChange={(v) => tick(r, v)} />}
                    {r.collapsed ? <Folder size={14} className="shrink-0 text-muted" /> : <FolderOpen size={14} className="shrink-0 text-muted" />}
                    <span className="min-w-0 truncate" title={r.label}>
                      {r.label}
                    </span>
                    <span className="shrink-0 text-[12px] tabular-nums text-faint">{r.files.length}</span>
                  </div>
                );
              }
              const e = r.entry;
              const { dir, name } = splitPath(e.path);
              const st = fileCheck(e.path, sel);
              const isOpen = open?.path === e.path;
              return (
                <div
                  key={r.key}
                  id={`gl-${r.key}`}
                  role="treeitem"
                  aria-level={r.depth + 1}
                  aria-selected={isOpen}
                  data-key={r.key}
                  data-testid="gl-file"
                  data-path={e.path}
                  data-kind={e.kind}
                  data-state={st}
                  data-cur={isCur}
                  data-open={isOpen}
                  data-tip={entryTip(e)}
                  style={{ ...style, paddingLeft: 8 + r.depth * 14 + (r.flat ? 0 : 14) }}
                  draggable={canTick(e)}
                  onDragStart={(ev) => {
                    ev.dataTransfer.effectAllowed = "move";
                    ev.dataTransfer.setData("text/plain", e.path);
                    setPulled(e);
                  }}
                  onDragEnd={() => setPulled(null)}
                  onClick={() => {
                    if (open) return openFile(e);
                    setCursor(r.key);
                    setCard({ path: e.path, n: Date.now() });
                  }}
                  onDoubleClick={() => (e.kind === "conflicted" ? openConflicts(path) : openFile(e, { focus: true }))}
                  onContextMenu={(ev) => (ev.preventDefault(), setCursor(r.key), menu.open({ x: ev.clientX, y: ev.clientY }, rowMenu(r)))}
                  className="grow2 flex items-center gap-1.5 pr-2 text-[13px]"
                >
                  {e.kind !== "ignored" && <TriCheck state={st} label={t("提交 {path}", { path: e.path })} testid="gl-check" disabled={!canTick(e)} why={e.kind === "conflicted" ? t("有冲突：先解决冲突并标记为已解决") : lockWhy([e])} onChange={(v) => tick(r, v)} />}
                  <span className="gfile min-w-0 truncate" data-kind={e.kind}>
                    {name}
                  </span>
                  {(r.flat || e.from) && dir && <span className="min-w-0 shrink truncate text-[12px] text-faint">{e.from ? `← ${e.from}` : dir}</span>}
                  <span className="min-w-0 flex-1" />
                  {e.index !== "." && e.worktree !== "." && e.kind !== "untracked" && e.kind !== "ignored" && e.kind !== "conflicted" && (
                    <span className="shrink-0 rounded border border-line px-1 text-[11px] leading-[14px] text-faint" aria-hidden>
                      {t("暂存+更改")}
                    </span>
                  )}
                  {e.kind === "conflicted" && <span className="shrink-0 text-[11px]  text-[var(--git-conflict)]">{t("冲突")}</span>}
                  {e.kind === "ignored" && <FileX size={12} className="shrink-0 text-faint" aria-hidden />}
                  <span className="sr-only">{KIND_LABEL[e.kind]}</span>
                </div>
              );
            })}
          </div>
        </div>
        {pulled && (
          <div
            className="drop"
            data-testid="hold-drop"
            onDragOver={(e) => (e.preventDefault(), (e.currentTarget.dataset.over = ""))}
            onDragLeave={(e) => delete e.currentTarget.dataset.over}
            onDrop={(e) => {
              e.preventDefault();
              setHeld([pulled], !held.has(pulled.path));
              setPulled(null);
            }}
          >
            {held.has(pulled.path) ? t("放到这里：放进这次提交") : t("放到这里：先不提交")}
          </div>
        )}
        <GitCommitPanel path={path} status={status} entries={committable} last={last ?? null} focusTick={focusTick + panelFocus} />
      </div>
      <div role="separator" aria-orientation="vertical" aria-label={t("调整列表宽度")} tabIndex={0} data-testid="changes-resizer" onPointerDown={drag} onKeyDown={(e) => (e.key === "ArrowLeft" || e.key === "ArrowRight") && (e.preventDefault(), setPrefs({ listWidth: Math.min(640, Math.max(260, listWidth + (e.key === "ArrowRight" ? 24 : -24))) }))} className="group relative z-10 -mx-2 w-2 shrink-0 cursor-col-resize touch-none outline-none">
        <span className="absolute inset-y-2 left-[3px] w-[2px] rounded-full bg-transparent transition-colors group-hover:bg-[var(--line-strong)] group-focus-visible:bg-pine" />
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden sheet">
      {open ? (
        <GitDiff
          key={path}
          projectId={projectId}
          path={path}
          entry={open}
          reloadKey={String(rev)}
          sel={sel}
          wholeOnly={merging ? t("合并时只能整个提交这个文件") : undefined}
          onSel={(sel) => patchWt(path, { sel })}
          jump={jump}
          onJumped={() => setJump(null)}
          onChanged={reload}
          onEditing={setEditing}
          onClose={() => {
            patchWt(path, { openFile: null });
            scroller.current?.focus({ preventScroll: true });
          }}
          onResolve={() => void resolve([open])}
          autoFocus={wantFocus}
          onFocused={() => setWantFocus(false)}
          handle={diffHandle}
        />
      ) : (
        <GitCards
          projectId={projectId}
          path={path}
          reloadKey={String(rev)}
          focus={card}
          pick={{ sel, onSel: (next) => patchWt(path, { sel: next }), onChanged: reload, onOpen: (p) => openFile(entries.find((e) => e.path === p)!, { focus: true }) }}
          files={cards}
        />
      )}
      </div>
      {menu.node}
    </div>
  );
}
