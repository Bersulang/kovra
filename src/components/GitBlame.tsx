import { Copy, FileDiff, GitCommitHorizontal, History as HistoryIcon, ListTree } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { openCompare, openView } from "../lib/gitactions";
import { ageLevels, annoText, annoTip, BlameCache, blameKey, previousOf, runStarts } from "../lib/gitblame";
import { newOpId, useGitUi } from "../lib/gitstore";
import { useStore } from "../lib/store";
import type { GitBlame, GitBlameCommit } from "../lib/types";
import type { Anchor } from "./popup";
import { useMenu, type MenuItem } from "./Menu";
import { t } from "../lib/i18n";

const cache = new BlameCache(24);
const msg = (e: unknown) => String(e instanceof Error ? e.message : e);

export interface BlameState {
  status: "off" | "loading" | "ready" | "refused" | "error";
  data: GitBlame | null;
  error: string | null;
  /** how many lines the annotation was made for (a mismatch with the text hides the column) */
  lines: number;
  reload: () => void;
  cancel: () => void;
}

/**
 * `git blame` of one version of a file while `enabled`: in the background, cancellable, cached per
 * (file, version, whitespace), the worktree's entries dropped when the files change.
 */
export function useBlame(projectId: string, path: string, file: string, rev: string | null, ws: boolean, enabled: boolean): BlameState {
  const stamp = useGitUi((s) => s.tick);
  const key = blameKey(path, file, rev, ws);
  // (the worktree and HEAD move with what is committed)
  const volatile = rev === null || rev === "HEAD";
  const [state, setState] = useState<{ key: string; data: GitBlame | null; error: string | null; loading: boolean }>({ key: "", data: null, error: null, loading: false });
  const opId = useRef<string | null>(null);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const hit = tries === 0 ? cache.get(key, volatile ? null : rev, volatile ? stamp : 0) : null;
    if (hit) {
      setState({ key, data: hit, error: null, loading: false });
      return;
    }
    let alive = true;
    const id = newOpId();
    opId.current = id;
    setState((s) => ({ key, data: s.key === key ? s.data : null, error: null, loading: true }));
    api
      .gitBlame(projectId, path, file, rev, ws, id)
      .then((d) => {
        if (!alive) return;
        cache.set(key, volatile ? stamp : 0, d);
        setState({ key, data: d, error: null, loading: false });
      })
      .catch((e) => alive && setState({ key, data: null, error: msg(e), loading: false }));
    return () => {
      alive = false;
      if (opId.current === id) void api.gitCancel(id).catch(() => undefined);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key, volatile ? stamp : 0, tries, projectId]);
  const mine = state.key === key;
  const status: BlameState["status"] = !enabled ? "off" : !mine || state.loading ? "loading" : state.error ? "error" : state.data?.refused ? "refused" : state.data ? "ready" : "loading";
  return {
    status,
    data: mine ? state.data : null,
    error: mine ? state.error : null,
    lines: mine ? (state.data?.lines.length ?? 0) : 0,
    reload: () => setTries((n) => n + 1),
    cancel: () => {
      if (opId.current) void api.gitCancel(opId.current).catch(() => undefined);
    },
  };
}

/** What the cells of a column need: the model (levels, run starts) of one annotation. */
export function useAnnoModel(d: GitBlame | null) {
  return useMemo(() => {
    if (!d || d.refused) return null;
    return { starts: runStarts(d.lines), levels: ageLevels(d.commits) };
  }, [d]);
}

/** Hover, click and the context menu of the cells of a column; `node` goes somewhere in the component. */
export function useAnnoUi(path: string, file: string, rev: string | null) {
  const menu = useMenu(t("注解"));
  const [tip, setTip] = useState<{ c: GitBlameCommit; rect: DOMRect } | null>(null);
  const [hot, setHot] = useState<string | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const notify = useStore((s) => s.notify);
  const leave = useCallback(() => {
    window.clearTimeout(timer.current);
    setTip(null);
    setHot(null);
  }, []);
  const enter = useCallback((c: GitBlameCommit, el: HTMLElement) => {
    window.clearTimeout(timer.current);
    setHot(c.hash);
    timer.current = window.setTimeout(() => setTip({ c, rect: el.getBoundingClientRect() }), 320);
  }, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const toLog = useCallback(
    (c: GitBlameCommit) => {
      if (c.uncommitted) return;
      useStore.getState().setGitTab("log");
      useGitUi.getState().focusLogCommit(path, c.hash);
    },
    [path],
  );
  const items = (c: GitBlameCommit): MenuItem[] => {
    const prev = previousOf(c);
    return [
      { id: "copy-hash", label: t("复制哈希"), icon: <Copy size={14} />, disabled: c.uncommitted, why: t("这一行还没有提交"), onSelect: () => void copyText(c.hash).then((ok) => ok && notify(t("已复制 {hash}", { hash: c.hash }))) },
      { id: "show-changes", label: t("显示这个提交的更改（新标签）"), icon: <FileDiff size={14} />, disabled: c.uncommitted, why: t("这一行还没有提交"), onSelect: () => openCompare(path, "commit", c.hash, "", { label: c.hash.slice(0, 7) }) },
      { id: "annotate-prev", label: t("注解上一个版本"), icon: <ListTree size={14} />, disabled: prev.rev === null, why: prev.rev === null ? prev.why : undefined, onSelect: () => prev.rev && openView(path, { kind: "file", file: prev.file, rev: prev.rev, annotate: true }) },
      { id: "in-log", label: t("在日志中查看"), icon: <GitCommitHorizontal size={14} />, disabled: c.uncommitted, why: t("这一行还没有提交"), onSelect: () => toLog(c) },
      { separator: true },
      { id: "history", label: t("显示这个文件的历史"), icon: <HistoryIcon size={14} />, onSelect: () => openView(path, { kind: "history", file, rev: null, now: file }) },
    ];
  };
  void rev;
  const open = (a: Anchor, c: GitBlameCommit) => {
    leave();
    menu.open(a, items(c));
  };
  const node = (
    <>
      {menu.node}
      {tip && !menu.isOpen && <AnnoTipView c={tip.c} rect={tip.rect} />}
    </>
  );
  return { enter, leave, hot, toLog, open, node };
}

function AnnoTipView({ c, rect }: { c: GitBlameCommit; rect: DOMRect }): ReactNode {
  const tip = annoTip(c);
  const w = 380;
  const left = Math.max(8, Math.min(window.innerWidth - w - 8, rect.right + 6));
  const below = rect.bottom + 6 + 120 < window.innerHeight;
  return createPortal(
    <div role="tooltip" data-testid="anno-tip" style={{ position: "fixed", left, top: below ? rect.top : undefined, bottom: below ? undefined : window.innerHeight - rect.bottom, width: w, zIndex: 80 }} className="pointer-events-none rounded-lg border border-line2 bg-panel px-3 py-2 text-[12px] shadow-[var(--pop-shadow)]">
      <div className="whitespace-pre-wrap break-words ">{tip.title}</div>
      {tip.meta.map((m, i) => (
        <div key={i} className={`mt-0.5 break-all text-[12px] text-muted ${i === 2 ? "font-mono" : ""}`}>
          {m}
        </div>
      ))}
      {!c.uncommitted && <div className="mt-1 text-[11px] text-faint">{t("单击在日志中查看，右键更多")}</div>}
    </div>,
    document.body,
  );
}

/** One cell of the annotation column. Only the first line of a run of one commit carries the text. */
export function AnnoCell({ c, level, start, ui }: { c: GitBlameCommit; level: number; start: boolean; ui: ReturnType<typeof useAnnoUi> }) {
  const anno = annoText(c);
  return (
    <div
      className="anno"
      data-testid="anno-cell"
      data-start={start}
      data-level={level}
      data-hash={c.hash}
      data-hover={ui.hot === c.hash}
      onMouseEnter={(e) => ui.enter(c, e.currentTarget)}
      onMouseLeave={ui.leave}
      onClick={() => ui.toLog(c)}
      onContextMenu={(e) => {
        e.preventDefault();
        ui.open({ x: e.clientX, y: e.clientY }, c);
      }}
    >
      {start && (
        <>
          {anno.hash && <span className="ah">{anno.hash}</span>}
          <span className="aa">{anno.author}</span>
          {anno.date && <span className="ad">{anno.date}</span>}
        </>
      )}
    </div>
  );
}
