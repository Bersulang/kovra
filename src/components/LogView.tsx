import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowDownToLine, ArrowUp, Copy, FileText, Filter, Flag, Search, Sparkles, SquareTerminal, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { platformInfo } from "../lib/format";
import { isImeKey } from "../lib/keys";
import { linkify, resolveFile } from "../lib/linkify";
import {
  formatClock,
  formatErrorAiContext,
  formatSliceAiContext,
  groupErrors,
  type ErrorBlock,
  type LogMarker,
  type ServiceMeta,
} from "../lib/logai";
import { logStore, stripAnsi, type Entry } from "../lib/logmodel";
import { useStore } from "../lib/store";
import { Button } from "./Button";
import { useMenu, type MenuItem } from "./Menu";
import { t } from "../lib/i18n";

type Level = "all" | "error" | "warn" | "info";
const ROW = 22;
const MERGED_CAP = 4000;

type DisplayItem = { kind: "entry"; entry: Entry } | { kind: "marker"; marker: LogMarker };

/** Clickable URLs and `file:line` stack-frame links inside a single log line. */
export function RichLogText({ text, cwd, className = "" }: { text: string; cwd?: string; className?: string }) {
  const notify = useStore((s) => s.notify);
  const pieces = useMemo(() => linkify(text), [text]);
  if (pieces.length === 1 && !pieces[0].url && !pieces[0].file) {
    return <span className={className}>{text}</span>;
  }
  return (
    <span className={className}>
      {pieces.map((p, i) => {
        if (p.url) {
          return (
            <button
              key={i}
              type="button"
              onClick={(ev) => {
                ev.stopPropagation();
                void api.openUrl(p.url!);
              }}
              className="inline cursor-pointer p-0 font-mono text-inherit underline decoration-current/40 underline-offset-2 hover:text-accent hover:decoration-accent"
            >
              {p.text}
            </button>
          );
        }
        if (p.file && p.line != null && cwd) {
          const abs = resolveFile(p.file, cwd);
          return (
            <button
              key={i}
              type="button"
              title={t("打开 {abs}:{line}", { abs, line: p.line })}
              onClick={(ev) => {
                ev.stopPropagation();
                void api
                  .openFileAt(abs, p.line!, p.col)
                  .then((where) => notify(where === "vscode" ? t("已在 VS Code 中打开 {file}:{line}", { file: p.file, line: p.line }) : t("已在资源管理器中定位 {file}", { file: p.file })))
                  .catch((err) => notify(String(err), "error"));
              }}
              className="inline cursor-pointer p-0 font-mono text-inherit underline decoration-current/40 underline-offset-2 hover:text-accent hover:decoration-accent"
            >
              {p.text}
            </button>
          );
        }
        return <span key={i}>{p.text}</span>;
      })}
    </span>
  );
}

/**
 * The structured log of one process, or the merged log of several: search, a level filter
 * with the error count, jump to the previous / next error, follow the end, clickable stack-frame links, timeline markers, and
 * one-click AI debug context copy.
 */
export function LogView({
  keys,
  names,
  meta,
  colors,
  markers,
  focusEntryId,
  onEntryFocused,
  onOpenService,
  onFocusService,
  toolbarExtra,
  footer,
  testid = "log-view",
  onClear,
}: {
  keys: string[];
  names: Record<string, string>;
  meta?: Record<string, ServiceMeta>;
  colors?: Record<string, string>;
  markers?: LogMarker[];
  /** an entry to go to (「定位日志」); `onEntryFocused` says that it was dealt with, so that it is asked for once */
  focusEntryId?: { id: number; seq: number } | null;
  onEntryFocused?: () => void;
  onOpenService?: (key: string) => void;
  onFocusService?: (key: string) => void;
  toolbarExtra?: React.ReactNode;
  footer?: React.ReactNode;
  testid?: string;
  onClear?: () => void;
}) {
  const version = useSyncExternalStore(logStore.subscribe, logStore.getVersion);
  const notify = useStore((s) => s.notify);
  const logMenu = useMenu(t("日志"));
  const [level, setLevel] = useState<Level>("all");
  const [q, setQ] = useState("");
  const [searching, setSearching] = useState(false);
  const [follow, setFollow] = useState(true);
  // the error that was jumped to, by its id: the rows move up as soon as the list is full
  const [curId, setCurId] = useState<number | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const merged = keys.length > 1;

  const all = useMemo(() => {
    void version;
    if (keys.length === 1) return logStore.lines(keys[0]);
    const out: Entry[] = [];
    for (const k of keys) out.push(...logStore.lines(k).slice(-MERGED_CAP));
    out.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
    return out.slice(-MERGED_CAP);
  }, [keys, version]);

  const errorBlocks = useMemo(() => groupErrors(all), [all]);
  const blockByEntryId = useMemo(() => {
    const m = new Map<number, ErrorBlock>();
    for (const b of errorBlocks) for (const l of b.lines) m.set(l.id, b);
    return m;
  }, [errorBlocks]);

  const errors = useMemo(() => all.filter((e) => e.level === "error" && e.text.trim()).length, [all]);
  const warns = useMemo(() => all.filter((e) => e.level === "warn").length, [all]);
  const needle = q.trim().toLowerCase();
  const filteredEntries = useMemo(
    () => all.filter((e) => (level === "all" || (level === "info" ? e.level == null : e.level === level)) && (!needle || stripAnsi(e.text).toLowerCase().includes(needle))),
    [all, level, needle],
  );

  const items: DisplayItem[] = useMemo(() => {
    if (!markers?.length) return filteredEntries.map((entry) => ({ kind: "entry", entry }));
    const sortedMarkers = [...markers].sort((a, b) => a.ts - b.ts);
    const out: DisplayItem[] = [];
    let mi = 0;
    for (const entry of filteredEntries) {
      while (mi < sortedMarkers.length && sortedMarkers[mi].ts <= entry.ts) {
        out.push({ kind: "marker", marker: sortedMarkers[mi++] });
      }
      out.push({ kind: "entry", entry });
    }
    while (mi < sortedMarkers.length) {
      out.push({ kind: "marker", marker: sortedMarkers[mi++] });
    }
    return out;
  }, [filteredEntries, markers]);

  const errIdx = useMemo(
    () => items.flatMap((it, i) => (it.kind === "entry" && it.entry.level === "error" && it.entry.text.trim() ? [i] : [])),
    [items],
  );

  const cur = useMemo(() => (curId == null ? -1 : items.findIndex((it) => it.kind === "entry" && it.entry.id === curId)), [items, curId]);
  const entryIdAt = (i: number) => (items[i].kind === "entry" ? (items[i] as { entry: Entry }).entry.id : null);

  const virt = useVirtualizer({ count: items.length, getScrollElement: () => scroller.current, estimateSize: () => ROW, overscan: 24 });

  // follow the end while new lines come in
  useEffect(() => {
    if (follow && items.length) virt.scrollToIndex(items.length - 1, { align: "end" });
  }, [items.length, follow]); // eslint-disable-line react-hooks/exhaustive-deps

  const jump = (dir: 1 | -1) => {
    if (!errIdx.length) return;
    const at = errIdx.indexOf(cur);
    const next = at < 0 ? (dir > 0 ? 0 : errIdx.length - 1) : (at + dir + errIdx.length) % errIdx.length;
    setFollow(false);
    setCurId(entryIdAt(errIdx[next]));
    virt.scrollToIndex(errIdx[next], { align: "center" });
  };
  useEffect(() => setCurId(null), [level, needle]);
  // Jump to a specific entry when requested by the Error Summary view (runs after level/needle reset so setCurId wins).
  const handledFocusSeq = useRef(0);
  useEffect(() => {
    if (!focusEntryId || handledFocusSeq.current === focusEntryId.seq) return;
    const idx = items.findIndex((it) => it.kind === "entry" && it.entry.id === focusEntryId.id);
    if (idx >= 0) {
      handledFocusSeq.current = focusEntryId.seq;
      setFollow(false);
      setCurId(focusEntryId.id);
      setTimeout(() => virt.scrollToIndex(idx, { align: "center" }), 0);
      onEntryFocused?.();
      return;
    }
    if (all.some((e) => e.id === focusEntryId.id) && (level !== "all" || q !== "")) {
      if (level !== "all") setLevel("all");
      if (q !== "") setQ("");
    } else {
      handledFocusSeq.current = focusEntryId.seq;
      onEntryFocused?.();
    }
  }, [focusEntryId, items, all, level, q]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (searching) setTimeout(() => input.current?.focus());
  }, [searching]);
  const onKey = (e: React.KeyboardEvent) => {
    if (isImeKey(e.nativeEvent)) return;
    if (e.key === "Escape" && searching) {
      setSearching(false);
      setQ("");
    } else if (e.key === "Enter" && e.target === input.current) {
      e.preventDefault();
      jump(e.shiftKey ? -1 : 1);
    }
  };
  // Ctrl+F and F8 work wherever the focus is while the log is on screen (it is on the tab after a click on 日志), like the
  // terminal's search does
  const pageKey = useRef<(e: KeyboardEvent) => void>(() => undefined);
  pageKey.current = (e) => {
    if (e.defaultPrevented || e.altKey || document.querySelector('[role="dialog"]')) return;
    const mod = platformInfo().isMac ? e.metaKey : e.ctrlKey;
    if (mod && !e.shiftKey && e.key.toLowerCase() === "f") {
      e.preventDefault();
      setSearching(true);
      input.current?.select();
    } else if (e.key === "F8") {
      e.preventDefault();
      jump(e.shiftKey ? -1 : 1);
    }
  };
  useEffect(() => {
    const f = (e: KeyboardEvent) => pageKey.current(e);
    window.addEventListener("keydown", f);
    return () => window.removeEventListener("keydown", f);
  }, []);
  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < ROW * 1.5;
    if (!atEnd && follow) setFollow(false);
  };

  const resolvedMeta = useMemo<Record<string, ServiceMeta>>(() => {
    if (meta) return meta;
    const fallback: Record<string, ServiceMeta> = {};
    for (const k of keys) fallback[k] = { key: k, name: names[k] ?? k, envName: "" };
    return fallback;
  }, [meta, keys, names]);

  const copyBlockForAi = async (block: ErrorBlock) => {
    const md = formatErrorAiContext(block, all, resolvedMeta);
    if (await copyText(md)) notify(t("已复制报错上下文，可直接粘贴给 AI"));
  };

  const openLogMenu = (ev: React.MouseEvent, entry?: Entry) => {
    ev.preventDefault();
    ev.stopPropagation();
    const selected = window.getSelection()?.toString().trim() ?? "";
    const block = entry ? blockByEntryId.get(entry.id) : undefined;
    const menuItems: MenuItem[] = [
      {
        id: "log-copy-sel",
        label: t("复制选中内容"),
        icon: <Copy size={13} />,
        hidden: !selected,
        onSelect: async () => {
          if (await copyText(selected)) notify(t("已复制选中日志"));
        },
      },
      {
        id: "log-copy-line",
        label: t("复制当前行"),
        icon: <Copy size={13} />,
        hidden: !entry,
        onSelect: async () => {
          if (entry && (await copyText(stripAnsi(entry.text)))) notify(t("已复制当前行"));
        },
      },
      {
        id: "log-copy-ai",
        label: t("复制上下文给 AI"),
        icon: <Sparkles size={13} className="text-accent" />,
        hidden: !entry,
        onSelect: async () => {
          if (!entry) return;
          if (block) return void copyBlockForAi(block);
          const idx = filteredEntries.findIndex((x) => x.id === entry.id);
          const slice = idx >= 0 ? filteredEntries.slice(Math.max(0, idx - 10), idx + 11) : [entry];
          const md = formatSliceAiContext(slice, resolvedMeta, t("日志行上下文"));
          if (await copyText(md)) notify(t("已复制此行上下文，可直接粘贴给 AI"));
        },
      },
      { separator: true },
      {
        id: "log-focus-svc",
        label: t("只看 {p0}", { p0: entry ? (names[entry.key] ?? entry.key) : t("此服务") }),
        icon: <Filter size={13} />,
        hidden: !entry || !merged || !onFocusService,
        onSelect: () => entry && onFocusService?.(entry.key),
      },
      {
        id: "log-open-term",
        label: t("打开服务终端"),
        icon: <SquareTerminal size={13} />,
        hidden: !entry || !onOpenService,
        onSelect: () => entry && onOpenService?.(entry.key),
      },
      { separator: true },
      {
        id: "log-copy-all",
        label: t("复制全部可见日志"),
        icon: <FileText size={13} />,
        disabled: !filteredEntries.length,
        onSelect: async () => {
          if (await copyText(filteredEntries.map((x) => stripAnsi(x.text)).join("\n"))) notify(t("已复制当前可见日志"));
        },
      },
      {
        id: "log-clear",
        label: t("清空日志"),
        icon: <Trash2 size={13} />,
        hidden: !onClear,
        onSelect: () => onClear?.(),
      },
    ];
    logMenu.open({ x: ev.clientX, y: ev.clientY }, menuItems);
  };

  const copyToolbarAi = async () => {
    const curItem = cur >= 0 ? items[cur] : undefined;
    if (curItem?.kind === "entry") {
      const b = blockByEntryId.get(curItem.entry.id);
      if (b) return void copyBlockForAi(b);
    }
    if (markers?.length) {
      const last = markers[markers.length - 1];
      const after = filteredEntries.filter((e) => e.ts >= last.ts);
      if (after.length) {
        const md = formatSliceAiContext(after, resolvedMeta, t("标记「{label}」之后的日志", { label: last.label }));
        if (await copyText(md)) notify(t("已复制标记后的 {afterCount} 行日志上下文给 AI", { afterCount: after.length }));
        return;
      }
    }
    if (errorBlocks.length) {
      return void copyBlockForAi(errorBlocks[errorBlocks.length - 1]);
    }
    if (!filteredEntries.length) return;
    const md = formatSliceAiContext(filteredEntries, resolvedMeta, merged ? t("跨服务日志上下文") : t("服务日志上下文"));
    if (await copyText(md)) notify(t("已复制日志上下文，可直接粘贴给 AI"));
  };

  const aiTip =
    cur >= 0 && items[cur]?.kind === "entry" && blockByEntryId.has((items[cur] as { kind: "entry"; entry: Entry }).entry.id)
      ? t("复制当前选中报错及前后上下文（Markdown，可直接贴给 AI）")
      : markers?.length
        ? t("复制最新标记之后的日志上下文给 AI")
        : errorBlocks.length
          ? t("复制最近一条报错及前后上下文给 AI（含同时间窗跨服务日志）")
          : t("复制当前筛选日志的 Markdown 摘要给 AI");

  const seg = (id: Level, label: string, n?: number) => (
    <button
      key={id}
      type="button"
      role="radio"
      aria-checked={level === id}
      data-on={level === id || undefined}
      data-level={id}
      onClick={() => setLevel(id)}
      className={`gi inline-flex h-6 items-center gap-1 rounded-md px-2.5 text-[12px] outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus)] ${level === id ? "text-fg" : "text-muted hover:bg-hover hover:text-fg"}`}
    >
      {label}
      {n != null && n > 0 && <span className={`tnum ${id === "error" ? "text-err" : id === "warn" ? "text-warn" : "text-faint"}`}>{n}</span>}
    </button>
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid={testid} onKeyDown={onKey}>
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line px-5" role="toolbar" aria-label={t("日志工具")}>
        <div role="radiogroup" aria-label={t("级别")} data-glide="pill" className="flex items-center gap-0.5">
          {seg("all", t("全部"))}
          {seg("error", t("错误"), errors)}
          {seg("warn", t("警告"), warns)}
          {seg("info", t("信息"))}
        </div>
        <span aria-hidden className="h-4 w-px bg-line2" />
        <Button variant="icon" className="!h-6 !w-6" disabled={!errIdx.length} why={t("没有错误行")} title={t("上一个错误 (Shift+F8)")} aria-label={t("上一个错误")} data-testid="log-prev" onClick={() => jump(-1)}>
          <ArrowUp size={13} className={errIdx.length ? "text-err" : ""} />
        </Button>
        <Button variant="icon" className="!h-6 !w-6" disabled={!errIdx.length} why={t("没有错误行")} title={t("下一个错误 (F8)")} aria-label={t("下一个错误")} data-testid="log-next" onClick={() => jump(1)}>
          <ArrowDown size={13} className={errIdx.length ? "text-err" : ""} />
        </Button>
        {errors > 0 && (
          <span data-testid="error-count" className="shrink-0 rounded-full bg-[var(--bad-bg)] px-1.5 font-mono text-[11px] text-err tnum" title={t("{errorBlocksCount} 组报错（{errors} 行）", { errorBlocksCount: errorBlocks.length, errors })}>
            {cur >= 0 && errIdx.includes(cur) ? t("错误 {p0} / {errIdxCount}", { p0: errIdx.indexOf(cur) + 1, errIdxCount: errIdx.length }) : errors}
          </span>
        )}
        <span className="flex-1" />
        {toolbarExtra}
        <Button
          className="!h-6 shrink-0 !px-2 !text-[12px]"
          disabled={!filteredEntries.length}
          why={t("还没有可复制的日志")}
          data-testid="log-copy-ai"
          data-tip={aiTip}
          onClick={() => void copyToolbarAi()}
        >
          <Sparkles size={12} className="text-accent" />
          {t("复制给 AI")}
        </Button>
        {searching ? (
          <label className="relative shrink-0">
            <Search size={12} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-faint" />
            <input ref={input} value={q} onChange={(e) => setQ(e.target.value)} data-testid="log-search" aria-label={t("搜索日志")} placeholder={t("搜索日志")} className="h-6 w-[190px] rounded-md border border-line2 bg-panel pl-6 pr-6 text-[12px] outline-none placeholder:text-faint focus:border-accent" />
            <button type="button" aria-label={t("关闭搜索")} onClick={() => (setSearching(false), setQ(""))} className="absolute right-1 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-faint hover:text-fg">
              <X size={11} />
            </button>
          </label>
        ) : (
          <Button variant="icon" className="!h-6 !w-6" title={t("搜索日志")} data-kbd={`${platformInfo().mod}F`} aria-label={t("搜索日志")} data-testid="log-search-open" onClick={() => setSearching(true)}>
            <Search size={13} />
          </Button>
        )}
        <Button variant="icon" className="!h-6 !w-6" aria-pressed={follow} title={t("跟随末尾")} aria-label={t("跟随末尾")} data-testid="log-follow" data-pressed={follow || undefined} onClick={() => setFollow((f) => !f)}>
          <ArrowDownToLine size={13} className={follow ? "text-accent" : ""} />
        </Button>
        <Button
          variant="icon"
          className="!h-6 !w-6"
          title={t("复制原始日志")}
          aria-label={t("复制日志")}
          onClick={() => void copyText(filteredEntries.map((e) => stripAnsi(e.text)).join("\n")).then((ok) => ok && notify(t("已复制当前可见日志")))}
        >
          <Copy size={13} />
        </Button>
        {onClear && (
          <Button variant="icon" className="!h-6 !w-6" title={t("清空")} aria-label={t("清空日志")} onClick={onClear}>
            <Trash2 size={13} />
          </Button>
        )}
      </div>
      <div ref={scroller} onScroll={onScroll} onContextMenu={(ev) => openLogMenu(ev)} tabIndex={0} role="log" aria-label={t("日志")} data-testid="log-lines" className="min-h-0 flex-1 overflow-auto bg-panel font-mono text-[12px] outline-none">
        {items.length === 0 ? (
          <div className="px-5 py-8 text-center font-sans text-[13px] text-muted" data-testid="log-empty">
            {all.length === 0 ? t("还没有输出") : t("没有符合条件的行")}
          </div>
        ) : (
          <div style={{ height: virt.getTotalSize(), minWidth: "100%", width: "max-content", position: "relative" }}>
            {virt.getVirtualItems().map((v) => {
              const it = items[v.index];
              if (it.kind === "marker") {
                return (
                  <div
                    key={`m-${it.marker.id}`}
                    data-testid="log-marker"
                    className="absolute left-0 right-0 flex items-center gap-2 px-4 font-sans text-[11px] text-accent"
                    style={{ top: 0, height: ROW, transform: `translateY(${v.start}px)` }}
                  >
                    <span className="h-px flex-1 bg-accent/30" />
                    <Flag size={11} className="shrink-0" aria-hidden />
                    <span className="shrink-0 font-semibold">{it.marker.label}</span>
                    <span className="shrink-0 font-mono text-faint tnum">{formatClock(it.marker.ts)}</span>
                    <span className="h-px flex-1 bg-accent/30" />
                  </div>
                );
              }
              const e = it.entry;
              const isCur = v.index === cur;
              const block = e.level === "error" ? blockByEntryId.get(e.id) : undefined;
              const color = colors?.[e.key];
              const plain = stripAnsi(e.text);
              return (
                <div
                  key={e.id}
                  data-level={e.level ?? "info"}
                  data-cur={isCur || undefined}
                  onContextMenu={(ev) => openLogMenu(ev, e)}
                  className={`group/ll absolute left-0 right-0 flex items-center gap-3 whitespace-pre px-4 ${e.level === "error" ? "bg-[var(--bad-bg)]" : e.level === "warn" ? "bg-[var(--warn-bg)]" : "hover:bg-hover"} ${isCur ? "outline outline-2 -outline-offset-2 outline-[var(--focus)]" : ""}`}
                  style={{ top: 0, height: ROW, transform: `translateY(${v.start}px)` }}
                >
                  {e.level === "error" && <span aria-hidden className="absolute bottom-0 left-0 top-0 w-[2px] bg-[var(--bad-solid)]" />}
                  <span className="shrink-0 text-faint tnum">{formatClock(e.ts)}</span>
                  <span className={`w-[34px] shrink-0 text-[11px] ${e.level === "error" ? "text-err" : e.level === "warn" ? "text-warn" : "text-faint"}`}>
                    {e.level === "error" ? t("错误§级别") : e.level === "warn" ? t("警告§级别") : t("信息§级别")}
                  </span>
                  {merged && (
                    <button
                      type="button"
                      disabled={!onOpenService}
                      onClick={() => onOpenService?.(e.key)}
                      title={onOpenService ? t("打开 {p0}", { p0: names[e.key] ?? e.key }) : undefined}
                      className="inline-flex w-[132px] shrink-0 items-center gap-1.5 truncate text-left font-sans text-[12px] text-muted hover:text-fg hover:underline disabled:cursor-default disabled:no-underline"
                    >
                      {color && <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ background: color }} />}
                      <span className="min-w-0 truncate">{names[e.key] ?? e.key}</span>
                    </button>
                  )}
                  <RichLogText text={plain} cwd={resolvedMeta[e.key]?.cwd} className={e.level === "error" ? "text-err" : "text-fg"} />
                  {block && (
                    <button
                      type="button"
                      onClick={(ev) => {
                        ev.stopPropagation();
                        void copyBlockForAi(block);
                      }}
                      title={t("复制这段报错及前后上下文给 AI")}
                      className="sticky right-3 ml-auto inline-flex h-[18px] shrink-0 items-center gap-1 rounded border border-line2 bg-panel px-1.5 font-sans text-[11px] text-fg opacity-0 transition-opacity hover:border-accent hover:text-accent focus-visible:opacity-100 group-hover/ll:opacity-100"
                    >
                      <Sparkles size={10} className="text-accent" />
                      {t("复制给 AI")}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
      {footer}
      {logMenu.node}
    </div>
  );
}
