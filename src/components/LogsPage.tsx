import { ArrowUpRight, CheckCircle2, ChevronDown, ChevronRight, Flag, History, ScrollText, Sparkles, Terminal, TriangleAlert, X } from "lucide-react";
import { useMemo, useState, useSyncExternalStore } from "react";
import { copyText } from "../lib/clipboard";
import {
  buildServiceMeta,
  formatClock,
  formatErrorAiContext,
  groupErrors,
  serviceColorVar,
  type ErrorBlock,
  type LogMarker,
  type ServiceMeta,
} from "../lib/logai";
import { logStore, stripAnsi, type Entry } from "../lib/logmodel";
import { allRows } from "../lib/procs";
import { commonPrefix, currentCommand, shortRepo } from "../lib/status";
import { useStore } from "../lib/store";
import type { ServiceInfo } from "../lib/types";
import { Button } from "./Button";
import { LogsHistory } from "./LogsHistory";
import { LogView, RichLogText } from "./LogView";
import { Select } from "./Select";
import { t, tr } from "../lib/i18n";

type Mode = "live" | "errors" | "history";

const MERGED_CAP = 4000;
let markerSeq = 0;
let focusSeq = 0;

/**
 * 「日志」: unified debugging hub combining:
 * 1) Cross-service merged live timeline with multi-select colored service pills & timeline markers,
 * 2) Grouped error summary cards with one-click 「复制给 AI」 context export (stack + same-service & cross-service context),
 * 3) Persisted disk log history across runs.
 */
export function LogsPage() {
  const { view, envFilter, projectId, openService, notify } = useStore();
  const version = useSyncExternalStore(logStore.subscribe, logStore.getVersion);
  const [mode, setMode] = useState<Mode>("live");
  const [env, setEnv] = useState<string>(envFilter ?? "");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [markers, setMarkers] = useState<LogMarker[]>([]);
  const [focusEntryId, setFocusEntryId] = useState<{ id: number; seq: number } | null>(null);
  const [crossContext, setCrossContext] = useState(true);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const envs = view?.environments ?? [];
  const everyRow = useMemo(() => allRows(envs), [envs]);
  const repoPrefix = useMemo(() => commonPrefix(everyRow.map((r) => r.s.repo)), [everyRow]);
  const shortSvc = (s: Pick<ServiceInfo, "repo" | "service">, envServices: Pick<ServiceInfo, "repo" | "service">[]) => {
    const base = shortRepo(s.repo, repoPrefix);
    return envServices.filter((x) => x.repo === s.repo).length > 1 ? `${base} · ${s.service}` : base;
  };

  const rows = useMemo(() => everyRow.filter((r) => !env || r.env.id === env), [everyRow, env]);
  const allKeys = useMemo(() => rows.map((r) => r.s.key), [rows]);
  const activeKeys = useMemo(() => {
    if (!selected.size) return allKeys;
    const picked = allKeys.filter((k) => selected.has(k));
    return picked.length ? picked : allKeys;
  }, [allKeys, selected]);

  const showEnvTag = envs.length > 1 && !env;
  const shortNames = useMemo(() => Object.fromEntries(everyRow.map((r) => [r.s.key, shortSvc(r.s, r.env.services)])), [everyRow, repoPrefix]); // eslint-disable-line react-hooks/exhaustive-deps
  const envNames = useMemo(() => Object.fromEntries(everyRow.map((r) => [r.s.key, r.env.name])), [everyRow]);
  const names = useMemo(
    () => Object.fromEntries(everyRow.map((r) => [r.s.key, `${shortNames[r.s.key]}${showEnvTag ? ` · ${r.env.name}` : ""}`])),
    [everyRow, shortNames, showEnvTag],
  );
  const meta = useMemo(() => buildServiceMeta(envs, shortSvc, currentCommand), [envs, repoPrefix]); // eslint-disable-line react-hooks/exhaustive-deps
  const colors = useMemo(() => Object.fromEntries(allKeys.map((k) => [k, serviceColorVar(k, allKeys)])), [allKeys]);

  // All entries across the currently active services (for error summary & AI cross-service correlation)
  const mergedEntries = useMemo(() => {
    void version;
    const out: Entry[] = [];
    for (const k of activeKeys) out.push(...logStore.lines(k).slice(-MERGED_CAP));
    out.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
    return out.slice(-MERGED_CAP);
  }, [activeKeys, version]);

  const errorBlocks = useMemo(() => groupErrors(mergedEntries), [mergedEntries]);
  const errorsByKey = useMemo(() => {
    void version;
    const counts: Record<string, number> = {};
    for (const k of allKeys) {
      const blocks = groupErrors(logStore.lines(k));
      if (blocks.length) counts[k] = blocks.length;
    }
    return counts;
  }, [allKeys, version]);

  // Standard multi-select: empty = 全部; clicking a service when in 全部 focuses it, clicking another adds it, unselecting all returns to 全部.
  const toggleService = (key: string) => {
    setSelected((prev) => {
      if (!prev.size) return new Set([key]);
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      if (next.size >= allKeys.length) return new Set();
      return next;
    });
  };

  const addMarker = () => {
    setMarkers((prev) => [...prev, { id: ++markerSeq, ts: Date.now(), label: t("标记 #{p0}", { p0: prev.length + 1 }) }]);
  };

  const copyErrorForAi = async (block: ErrorBlock) => {
    const md = formatErrorAiContext(block, mergedEntries, meta, { crossWindowMs: crossContext ? 3000 : 0 });
    if (await copyText(md)) notify(t("已复制报错上下文，可直接粘贴给 AI"));
  };

  const copyAllErrorsForAi = async () => {
    const latest = [...errorBlocks].reverse().slice(0, 5);
    if (!latest.length) return;
    const body = latest
      .map((b, i) => t("## 报错 {p0}\n\n{formatErrorAiContext}", { p0: i + 1, formatErrorAiContext: formatErrorAiContext(b, mergedEntries, meta, { before: 8, after: 4, crossWindowMs: crossContext ? 3000 : 0, crossCap: 10 }) }))
      .join("\n\n---\n\n");
    if (await copyText(body)) notify(t("已复制最近 {latestCount} 组报错上下文给 AI", { latestCount: latest.length }));
  };

  const locateInTimeline = (block: ErrorBlock) => {
    const id = block.lines[0]?.id;
    setMode("live");
    setFocusEntryId(id != null ? { id, seq: ++focusSeq } : null);
  };

  const isAll = selected.size === 0;

  return (
    <section aria-label={t("日志")} data-testid="logs-page" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-panel">
      <header className="flex h-[52px] shrink-0 items-center gap-3 px-5 max-[1000px]:px-4">
        <h1 className="m-0 shrink-0 text-[16px] font-semibold" data-testid="page-title">
          {t("日志")}
        </h1>
        <div role="tablist" aria-label={t("日志视图")} className="inline-flex items-center gap-0.5 rounded-lg bg-hover p-0.5">
          {(
            [
              ["live", t("实时日志"), ScrollText, 0],
              ["errors", t("报错摘要"), TriangleAlert, errorBlocks.length],
              ["history", t("历史日志"), History, 0],
            ] as const
          ).map(([id, label, Icon, count]) => {
            const on = mode === id;
            return (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={on}
                data-testid={`logs-tab-${id}`}
                onClick={() => setMode(id)}
                className={`inline-flex h-6 items-center gap-1.5 rounded-md px-2.5 text-[12px] outline-none transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus)] ${
                  on ? "bg-panel text-fg shadow-[var(--shadow-1)] ring-1 ring-[var(--line)]" : "text-muted hover:text-fg"
                }`}
              >
                <Icon size={12} className={id === "errors" && count > 0 ? "text-err" : "text-muted"} aria-hidden />
                <span>{label}</span>
                {count > 0 && (
                  <span className="rounded-full bg-[var(--bad-bg)] px-1.5 font-mono text-[10px] font-semibold leading-[15px] text-err tnum">
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <span className="flex-1" />
        {mode !== "history" && (
          <div className="w-[156px] shrink-0">
            <Select
              value={env}
              onChange={(v) => {
                setEnv(v);
                setSelected(new Set());
              }}
              options={[{ value: "", label: t("所有环境") }, ...envs.map((e) => ({ value: e.id, label: e.name }))]}
              aria-label={t("环境")}
            />
          </div>
        )}
      </header>

      {mode !== "history" && allKeys.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line px-5 pb-2 pt-0.5 max-[1000px]:px-4" data-testid="logs-service-strip">
          <button
            type="button"
            aria-pressed={isAll}
            data-testid="logs-svc-all"
            onClick={() => setSelected(new Set())}
            className={`inline-flex h-6 items-center rounded-md px-2 text-[12px] transition-colors outline-none focus-visible:outline-2 focus-visible:outline-[var(--focus)] ${
              isAll ? "bg-sel font-semibold text-fg" : "text-muted hover:bg-hover hover:text-fg"
            }`}
          >
            {t("全部")}
          </button>
          <span aria-hidden className="h-3.5 w-px bg-line2" />
          {allKeys.map((k) => {
            const picked = selected.has(k);
            const errs = errorsByKey[k] ?? 0;
            const envTag = showEnvTag ? envNames[k] : "";
            return (
              <button
                key={k}
                type="button"
                aria-pressed={picked}
                data-testid="logs-svc-chip"
                data-tip={isAll ? t("只看 {p0}", { p0: names[k] ?? k }) : picked ? t("取消选择 {p0}", { p0: names[k] ?? k }) : t("加入 {p0}", { p0: names[k] ?? k })}
                onClick={() => toggleService(k)}
                className={`inline-flex h-6 max-w-[240px] items-center gap-1.5 rounded-md border px-2 text-[12px] transition-colors outline-none focus-visible:outline-2 focus-visible:outline-[var(--focus)] ${
                  picked
                    ? "border-accent/50 bg-accent-bg text-fg"
                    : isAll
                      ? "border-line2 bg-panel text-muted hover:bg-hover hover:text-fg"
                      : "border-line bg-subtle text-faint hover:bg-hover hover:text-muted"
                }`}
              >
                <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ background: colors[k] }} />
                <span className="shrink-0">{shortNames[k] ?? k}</span>
                {envTag && <span className="min-w-0 max-w-[96px] truncate text-[11px] text-faint">{envTag}</span>}
                {errs > 0 && (
                  <span className="shrink-0 rounded-full bg-[var(--bad-bg)] px-1 font-mono text-[10px] leading-[15px] text-err tnum">
                    {errs}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {mode === "live" && (
        <LogView
          keys={activeKeys}
          names={names}
          meta={meta}
          colors={colors}
          markers={markers}
          focusEntryId={focusEntryId}
          onEntryFocused={() => setFocusEntryId(null)}
          onOpenService={(k) => openService(k, "terminal")}
          onFocusService={(k) => setSelected(new Set([k]))}
          testid="merged-log"
          toolbarExtra={
            <div className="flex shrink-0 items-center gap-1">
              <Button
                className="!h-6 !px-2 !text-[12px]"
                data-testid="log-add-marker"
                data-tip={t("在当前时间点插入一条分隔标记，便于联调对比并复制标记后的日志给 AI")}
                onClick={addMarker}
              >
                <Flag size={11} />
                {t("插入标记")}
              </Button>
              {markers.length > 0 && (
                <Button
                  variant="icon"
                  className="!h-6 !w-6"
                  title={t("清除所有标记")}
                  aria-label={t("清除标记")}
                  onClick={() => setMarkers([])}
                >
                  <X size={12} />
                </Button>
              )}
            </div>
          }
        />
      )}

      {mode === "errors" && (
        <ErrorSummaryView
          blocks={errorBlocks}
          meta={meta}
          colors={colors}
          names={names}
          crossContext={crossContext}
          onToggleCross={setCrossContext}
          expanded={expanded}
          onToggleExpand={(id, next) => setExpanded((e) => ({ ...e, [id]: next }))}
          onCopyBlock={copyErrorForAi}
          onCopyAll={copyAllErrorsForAi}
          onLocate={locateInTimeline}
          onOpenService={(k) => openService(k, "terminal")}
          onGoLive={() => setMode("live")}
          onGoHistory={() => setMode("history")}
        />
      )}

      {mode === "history" && <LogsHistory projectId={projectId} envs={envs} />}
    </section>
  );
}

function ErrorSummaryView({
  blocks,
  meta,
  colors,
  names,
  crossContext,
  onToggleCross,
  expanded,
  onToggleExpand,
  onCopyBlock,
  onCopyAll,
  onLocate,
  onOpenService,
  onGoLive,
  onGoHistory,
}: {
  blocks: ErrorBlock[];
  meta: Record<string, ServiceMeta>;
  colors: Record<string, string>;
  names: Record<string, string>;
  crossContext: boolean;
  onToggleCross: (v: boolean) => void;
  expanded: Record<string, boolean>;
  onToggleExpand: (id: string, next: boolean) => void;
  onCopyBlock: (b: ErrorBlock) => Promise<void>;
  onCopyAll: () => Promise<void>;
  onLocate: (b: ErrorBlock) => void;
  onOpenService: (key: string) => void;
  onGoLive: () => void;
  onGoHistory: () => void;
}) {
  const newestFirst = useMemo(() => [...blocks].reverse(), [blocks]);
  const svcCount = useMemo(() => new Set(blocks.map((b) => b.key)).size, [blocks]);

  if (!newestFirst.length) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center" data-testid="logs-errors-empty">
        <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--ok-bg)] text-ok">
          <CheckCircle2 size={20} />
        </span>
        <div className="text-[14px] font-semibold text-fg">{t("当前没有报错")}</div>
        <p className="m-0 max-w-[360px] text-[12px] text-muted">
          {t("服务运行中产生的报错与堆栈会自动聚合到这里，支持一键复制带上下文的 Markdown 给 AI 排查。")}
        </p>
        <div className="mt-1 flex items-center gap-2">
          <Button onClick={onGoLive}>{t("查看实时日志")}</Button>
          <Button onClick={onGoHistory}>{t("查看历史日志")}</Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="logs-errors-view">
      <div className="flex h-9 shrink-0 items-center gap-3 border-b border-line px-5 text-[12px] max-[1000px]:px-4">
        <span className="text-muted">{tr("共 {b} 组报错 · 涉及 {svcCount} 个服务", { b: <b className="text-err tnum">{blocks.length}</b>, svcCount })}</span>
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-muted">
          <input type="checkbox" checked={crossContext} onChange={(e) => onToggleCross(e.target.checked)} />
          <span>{t("复制时附带 ±3s 跨服务关联日志")}</span>
        </label>
        <span className="flex-1" />
        <Button className="!h-6 !px-2.5 !text-[12px]" data-testid="errors-copy-all-ai" onClick={() => void onCopyAll()}>
          <Sparkles size={12} className="text-accent" />
          {t("复制全部报错给 AI")}
        </Button>
      </div>
      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-5 py-3 max-[1000px]:px-4">
        {newestFirst.map((b, idx) => {
          const m = meta[b.key];
          const isOpen = expanded[b.id] ?? idx < 2;
          const multiLine = b.lines.length > 1;
          return (
            <article
              key={b.id}
              data-testid="error-card"
              className="relative overflow-hidden rounded-lg border border-line bg-panel"
            >
              <span aria-hidden className="absolute bottom-0 left-0 top-0 w-[3px] bg-[var(--bad-solid)]" />
              <div className="flex flex-wrap items-center gap-2 border-b border-line bg-[color-mix(in_srgb,var(--bad-bg)_55%,var(--panel))] py-2 pl-3.5 pr-3">
                <span aria-hidden className="h-2 w-2 shrink-0 rounded-full" style={{ background: colors[b.key] ?? "var(--bad-solid)" }} />
                <span className="font-semibold text-fg">{names[b.key] ?? m?.name ?? b.key}</span>
                {m?.port != null && <span className="font-mono text-[11px] text-faint">:{m.port}</span>}
                {m?.branch && <span className="max-w-[160px] truncate font-mono text-[11px] text-faint">{m.branch}</span>}
                <span className="text-[11px] text-faint tnum">{formatClock(b.ts)}</span>
                <span className="rounded bg-[var(--bad-bg)] px-1.5 font-mono text-[11px] text-err tnum">{tr("{linesCount} 行", { linesCount: b.lines.length })}</span>
                <span className="flex-1" />
                <Button
                  className="!h-6 !border-transparent !bg-accent-bg !px-2 !text-[12px] !text-accent hover:!bg-accent-bg2"
                  data-testid="error-copy-ai"
                  onClick={() => void onCopyBlock(b)}
                >
                  <Sparkles size={12} />
                  {t("复制给 AI")}
                </Button>
                <Button className="!h-6 !px-2 !text-[12px]" onClick={() => onLocate(b)} title={t("在实时日志中定位该报错")}>
                  <ArrowUpRight size={12} />
                  {t("定位日志")}
                </Button>
                <Button variant="icon" className="!h-6 !w-6" onClick={() => onOpenService(b.key)} title={t("打开该服务终端")} aria-label={t("打开服务终端")}>
                  <Terminal size={13} />
                </Button>
              </div>
              <div className="py-2.5 pl-3.5 pr-3">
                <div className="font-mono text-[12px] leading-5 text-err">
                  <RichLogText text={b.headline} cwd={m?.cwd} />
                </div>
                {multiLine && (
                  <div className="mt-1.5">
                    <button
                      type="button"
                      onClick={() => onToggleExpand(b.id, !isOpen)}
                      className="inline-flex items-center gap-1 text-[12px] text-muted hover:text-fg"
                    >
                      {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      {isOpen ? t("收起完整堆栈") : t("展开完整堆栈（共 {linesCount} 行）", { linesCount: b.lines.length })}
                    </button>
                    {isOpen && (
                      <pre className="m-0 mt-1.5 max-h-[260px] overflow-auto rounded-md bg-subtle px-3 py-2 font-mono text-[12px] leading-[18px] text-fg">
                        {b.lines.map((l) => (
                          <div key={l.id} className="whitespace-pre">
                            <RichLogText text={stripAnsi(l.text)} cwd={m?.cwd} />
                          </div>
                        ))}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}
