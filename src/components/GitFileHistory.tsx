import { openBranchFiles, takeVersions } from "../lib/gittoolactions";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowRight, Copy, DownloadCloud, FileDiff, GitCommitHorizontal, ListTree, RefreshCw, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { ask, useGitUi, type ViewTab } from "../lib/gitstore";
import { openCompare, openView } from "../lib/gitactions";
import { formatCommitDate, formatCommitFull, shortHash } from "../lib/gitgraph";
import { clickSel, moveSel, NO_SEL, type Sel } from "../lib/gitlog";
import { useStore } from "../lib/store";
import type { GitFile, GitFileHistoryEntry } from "../lib/types";
import { Button } from "./Button";
import { useMenu, type MenuItem } from "./Menu";
import { RefDiff } from "./GitRefParts";
import { Skeleton } from "./ui";
import { labels, lang, t } from "../lib/i18n";

// (mock mode only: `histpage=<n>` makes the pages small so that paging can be tried)
const PAGE = (() => {
  try {
    return Number(new URLSearchParams(window.location.search).get("histpage")) || 60;
  } catch {
    return 60;
  }
})();
const ROW = 28;
const msg = (e: unknown) => String(e instanceof Error ? e.message : e);
const STATUS: Record<string, string> = labels({ A: "新增§状态", M: "修改§状态", D: "删除§状态", R: "重命名§状态", C: "复制§状态" });

/**
 * The history of one file: the commits that changed it (`git log --follow`, renames marked),
 * paged and virtualised; under it the change of the selected version against the one before, or the two versions that are selected.
 */
export function GitFileHistory({ projectId, path, tab }: { projectId: string; path: string; tab: ViewTab }) {
  const notify = useStore((s) => s.notify);
  const file = tab.now ?? tab.file;
  const [entries, setEntries] = useState<GitFileHistoryEntry[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<Sel>(NO_SEL);
  const [tries, setTries] = useState(0);
  const [split, setSplit] = useState(0.42);
  const tick = useGitUi((s) => s.logTick);
  const scroller = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const loadingMore = useRef(false);
  const menu = useMenu(t("版本"));
  const now = useMemo(() => Date.now(), []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    api
      .gitFileHistory(projectId, path, file, 0, PAGE)
      .then((h) => {
        if (!alive) return;
        setEntries(h.entries);
        setMore(h.has_more);
        setSel((s) => (s.picks.length && h.entries.some((e) => e.hash === s.cursor) ? s : h.entries[0] ? { anchor: h.entries[0].hash, cursor: h.entries[0].hash, picks: [h.entries[0].hash] } : NO_SEL));
      })
      .catch((e) => alive && setError(msg(e)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [projectId, path, file, tries, tick]);

  const loadMore = useCallback(async () => {
    if (loadingMore.current || !more) return;
    loadingMore.current = true;
    try {
      const h = await api.gitFileHistory(projectId, path, file, entries.length, PAGE);
      setEntries((l) => [...l, ...h.entries.filter((e) => !l.some((x) => x.hash === e.hash))]);
      setMore(h.has_more);
    } catch (e) {
      notify(msg(e), "error");
    } finally {
      loadingMore.current = false;
    }
  }, [projectId, path, file, entries.length, more, notify]);

  const v = useVirtualizer({ count: entries.length + (more ? 1 : 0), getScrollElement: () => scroller.current, estimateSize: () => ROW, overscan: 8 });
  const items = v.getVirtualItems();
  useEffect(() => {
    const last = items[items.length - 1];
    if (last && more && last.index >= entries.length - 1) void loadMore();
  }, [items, more, entries.length, loadMore]);

  const order = useMemo(() => entries.map((e) => e.hash), [entries]);
  const by = useMemo(() => new Map(entries.map((e) => [e.hash, e])), [entries]);
  const picked = sel.picks.map((h) => by.get(h)).filter((e): e is GitFileHistoryEntry => !!e);
  const curIdx = sel.cursor ? order.indexOf(sel.cursor) : -1;

  const select = (hash: string, mods: { ctrl?: boolean; shift?: boolean }) => setSel((s) => clickSel(s, order, hash, mods));
  const moveTo = (i: number, extend: boolean) => {
    const e = entries[Math.max(0, Math.min(entries.length - 1, i))];
    if (!e) return;
    setSel((s) => moveSel(s, order, e.hash, extend));
    v.scrollToIndex(Math.max(0, Math.min(entries.length - 1, i)), { align: "auto" });
  };

  // ---- the diff of the selection ----
  const diff = useMemo(() => {
    if (picked.length === 1) {
      const e = picked[0];
      const from = e.old_path ?? e.path;
      const f: GitFile = { status: e.status, path: e.path, from: e.old_path, added: null, removed: null };
      return { file: f, left: { rev: `${e.hash}^`, label: t("{shortHash}^（上一个版本）", { shortHash: shortHash(e.hash) }) }, right: { rev: e.hash as string | null, label: `${shortHash(e.hash)} ${e.subject}` }, key: `${e.hash}|${from}` };
    }
    if (picked.length === 2) {
      const [newer, older] = picked[0].time >= picked[1].time && order.indexOf(picked[0].hash) < order.indexOf(picked[1].hash) ? [picked[0], picked[1]] : [picked[1], picked[0]];
      const f: GitFile = { status: "M", path: newer.path, from: older.path !== newer.path ? older.path : null, added: null, removed: null };
      return { file: f, left: { rev: older.hash, label: `${shortHash(older.hash)} ${older.subject}` }, right: { rev: newer.hash as string | null, label: `${shortHash(newer.hash)} ${newer.subject}` }, key: `${older.hash}|${newer.hash}` };
    }
    return null;
  }, [picked, order, lang()]);

  // ---- actions ----
  const restore = async (e: GitFileHistoryEntry) => {
    if (e.status === "D") return notify(t("这个提交删除了文件，没有内容可以取回"), "error");
    // (the file can have been edited since the history was read, and while the question is open)
    const isDirty = () => api.gitFileHistory(projectId, path, file, 0, 1).then((h) => h.dirty);
    const question = (dirty: boolean) => ask({
      title: t("获取 {shortHash} 的版本？", { shortHash: shortHash(e.hash) }),
      body: t("{file} 的内容会被换成提交 {shortHash}（{subject}）里的版本。{p3}", { file, shortHash: shortHash(e.hash), subject: e.subject, p3: dirty ? t("\n\n这个文件现在有没提交的更改，它们会被覆盖（完成后的通知里可以撤销）。") : t("\n\n更改会出现在更改列表里，不会自动提交。") }),
      confirmLabel: t("获取这个版本"),
      danger: dirty,
    });
    try {
      let dirty = await isDirty();
      for (;;) {
        if (!(await question(dirty))) return;
        const now = await isDirty();
        if (now === dirty || !now) break;
        dirty = now;
      }
      if (await takeVersions(path, e.hash, [{ file, rev_path: e.path }], shortHash(e.hash))) setTries((n) => n + 1);
    } catch (er) {
      notify(msg(er), "error");
    }
  };
  const toLog = (e: GitFileHistoryEntry) => {
    useStore.getState().setGitTab("log", () => useGitUi.getState().focusLogCommit(path, e.hash));
  };
  const items2 = (e: GitFileHistoryEntry): MenuItem[] => {
    const many = picked.length > 1 && picked.some((p) => p.hash === e.hash);
    const why = many ? t("只能对单个版本使用（现在选了 {pickedCount} 个）", { pickedCount: picked.length }) : undefined;
    return [
      { id: "changes", label: t("显示这个提交的全部更改"), icon: <FileDiff size={14} />, disabled: many, why, onSelect: () => openCompare(path, "commit", e.hash, "", { label: shortHash(e.hash) }) },
      { id: "restore", label: t("获取这个版本…"), icon: <DownloadCloud size={14} />, disabled: many || e.status === "D", why: why ?? (e.status === "D" ? t("这个提交删除了文件") : undefined), onSelect: () => void restore(e) },
      { id: "annotate", label: t("注解这个版本"), icon: <ListTree size={14} />, disabled: many || e.status === "D", why: why ?? (e.status === "D" ? t("这个提交删除了文件") : undefined), onSelect: () => openView(path, { kind: "file", file: e.path, rev: e.hash, annotate: true }) },
      { id: "branch-cmp", label: t("与分支比较…"), icon: <FileDiff size={14} />, disabled: many, why, onSelect: () => openBranchFiles(path, [tab.now ?? tab.file], "compare") },
      { id: "branch-get", label: t("从分支获取…"), icon: <DownloadCloud size={14} />, disabled: many, why, onSelect: () => openBranchFiles(path, [tab.now ?? tab.file], "get") },
      { id: "log", label: t("在日志中查看"), icon: <GitCommitHorizontal size={14} />, disabled: many, why, onSelect: () => toLog(e) },
      { separator: true },
      { id: "copy", label: many ? t("复制哈希（每行一个）") : t("复制哈希"), icon: <Copy size={14} />, kbd: "Ctrl+C", onSelect: () => void copyText(many ? picked.map((p) => p.hash).join("\n") : e.hash).then((ok) => ok && notify(t("已复制哈希"))) },
    ];
  };
  const openMenuAt = (a: { x: number; y: number }, e: GitFileHistoryEntry) => {
    const inside = sel.picks.includes(e.hash);
    if (!inside) setSel({ anchor: e.hash, cursor: e.hash, picks: [e.hash] });
    menu.open(a, items2(e));
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || !entries.length) return;
    const ext = e.shiftKey;
    if (e.key === "ArrowDown") (e.preventDefault(), moveTo(curIdx + 1, ext));
    else if (e.key === "ArrowUp") (e.preventDefault(), moveTo(curIdx - 1, ext));
    else if (e.key === "PageDown") (e.preventDefault(), moveTo(curIdx + 10, ext));
    else if (e.key === "PageUp") (e.preventDefault(), moveTo(curIdx - 10, ext));
    else if (e.key === "Home") (e.preventDefault(), moveTo(0, ext));
    else if (e.key === "End") (e.preventDefault(), moveTo(entries.length - 1, ext));
    else if (e.key === "Escape" && picked.length > 1) (e.preventDefault(), e.stopPropagation(), setSel(curIdx >= 0 ? { anchor: order[curIdx], cursor: order[curIdx], picks: [order[curIdx]] } : NO_SEL));
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && picked.length) (e.preventDefault(), void copyText(picked.map((p) => p.hash).join("\n")).then((ok) => ok && notify(t("已复制哈希"))));
    else if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      const cur = entries[curIdx];
      const r = scroller.current?.getBoundingClientRect();
      if (cur) menu.open({ x: (r?.left ?? 200) + 80, y: (r?.top ?? 200) + 60 }, items2(cur));
    }
  };

  const drag = (ev: React.PointerEvent) => {
    const el = box.current;
    if (!el) return;
    ev.preventDefault();
    const r = el.getBoundingClientRect();
    const move = (e: PointerEvent) => setSplit(Math.max(0.18, Math.min(0.75, (e.clientY - r.top) / r.height)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  if (error && !entries.length)
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-8 text-center" data-testid="history-error">
        <TriangleAlert size={22} className="text-err" />
        <div className="mt-1 text-[14px] font-semibold">{t("读不到这个文件的历史")}</div>
        <p className="m-0 max-w-[560px] whitespace-pre-line font-mono text-[12px] text-muted [overflow-wrap:anywhere]">{error}</p>
        <Button className="mt-3" onClick={() => setTries((n) => n + 1)}>
          <RefreshCw size={14} /> {t("重试")}
        </Button>
      </div>
    );

  return (
    <div ref={box} className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="git-history" data-count={entries.length}>
      <div className="flex min-h-0 flex-col" style={{ flexBasis: `${split * 100}%`, flexGrow: 0, flexShrink: 0 }}>
        <div className="flex h-7 shrink-0 items-center gap-2 border-b border-line bg-panel2 px-3 text-[12px] text-muted">
          <span className="w-[96px] shrink-0">{t("日期")}</span>
          <span className="w-[96px] shrink-0">{t("作者")}</span>
          <span className="min-w-0 flex-1">{t("消息")}</span>
          <span className="w-[54px] shrink-0">{t("提交")}</span>
        </div>
        {loading && !entries.length ? (
          <div className="space-y-2 px-3 py-2.5" aria-busy="true" data-testid="history-skeleton">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className={`h-3.5 ${["w-3/4", "w-1/2", "w-2/3", "w-3/5"][i]}`} />
            ))}
          </div>
        ) : !entries.length ? (
          <div className="px-3 py-3 text-[13px] text-muted" data-testid="history-empty">
            {t("这个文件还没有提交历史（它可能是新建的，还没有提交过）。")}
          </div>
        ) : (
          <div ref={scroller} role="listbox" aria-label={t("文件的版本")} aria-multiselectable tabIndex={0} data-testid="history-list" onKeyDown={onKey} className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:[&_[aria-selected=true]]:outline focus-visible:[&_[aria-selected=true]]:outline-2 focus-visible:[&_[aria-selected=true]]:-outline-offset-2 focus-visible:[&_[aria-selected=true]]:outline-pine">
            <div style={{ height: v.getTotalSize(), position: "relative" }}>
              {items.map((it) => {
                const e = entries[it.index];
                if (!e)
                  return (
                    <div key="more" style={{ position: "absolute", top: it.start, height: ROW, left: 0, right: 0 }} className="flex items-center px-3 text-[12px] text-faint" data-testid="history-more">
                      {t("正在加载更多…")}
                    </div>
                  );
                const on = sel.picks.includes(e.hash);
                return (
                  <div
                    key={e.hash}
                    role="option"
                    aria-selected={on}
                    data-testid="history-row"
                    data-hash={e.hash}
                    data-status={e.status}
                    style={{ position: "absolute", top: it.start, height: ROW, left: 0, right: 0 }}
                    onClick={(ev) => select(e.hash, { ctrl: ev.ctrlKey || ev.metaKey, shift: ev.shiftKey })}
                    onDoubleClick={() => openCompare(path, "commit", e.hash, "", { label: shortHash(e.hash) })}
                    onContextMenu={(ev) => {
                      ev.preventDefault();
                      openMenuAt({ x: ev.clientX, y: ev.clientY }, e);
                    }}
                    title={`${e.subject}\n${e.author} <${e.email}> · ${formatCommitFull(e.time)}${e.old_path ? t("\n重命名：{old_path} → {path}", { old_path: e.old_path, path: e.path }) : ""}`}
                    className={`flex items-center gap-2 px-3 text-[12px] ${on ? "bg-sel" : "hover:bg-hover"}`}
                  >
                    <span className="w-[96px] shrink-0 tabular-nums text-muted">{formatCommitDate(e.time, now)}</span>
                    <span className="w-[96px] shrink-0 truncate text-muted">{e.author}</span>
                    <span className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span className="min-w-0 truncate">{e.subject}</span>
                      {e.status !== "M" && (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded border border-line px-1 text-[11px] leading-[16px] text-muted" data-testid="history-status" data-tip={e.old_path ? `${e.old_path} → ${e.path}` : STATUS[e.status]}>
                          {STATUS[e.status] ?? e.status}
                          {e.old_path && (
                            <>
                              <span className="max-w-[140px] truncate font-mono">{e.old_path.split("/").pop()}</span>
                              <ArrowRight size={10} aria-hidden />
                            </>
                          )}
                        </span>
                      )}
                    </span>
                    <span className="w-[54px] shrink-0 font-mono text-[12px] text-faint">{shortHash(e.hash)}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
      <div role="separator" aria-orientation="horizontal" aria-label={t("调整列表和差异的高度")} data-testid="history-split" onPointerDown={drag} className="h-1 shrink-0 cursor-row-resize border-y border-line bg-panel2 hover:bg-sel" />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {diff ? (
          <RefDiff key={diff.key} projectId={projectId} path={path} file={diff.file} left={diff.left} right={diff.right} onClose={() => setSel((s) => (s.cursor ? { anchor: s.cursor, cursor: s.cursor, picks: [s.cursor] } : NO_SEL))} />
        ) : (
          <div className="flex flex-1 items-center justify-center px-8 text-center text-[13px] text-muted" data-testid="history-placeholder">
            {picked.length > 2 ? t("选了 {pickedCount} 个版本。选一个版本看它的更改，选两个版本比较它们。", { pickedCount: picked.length }) : t("选一个版本看它的更改，Ctrl 或 Shift 再选一个可以比较两个版本。")}
          </div>
        )}
      </div>
      {menu.node}
    </div>
  );
}
