import { Info, RefreshCw, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { dirText, extCounts, EXT_FILTERS, extKey, extTag, inFilter, matchesQuery, memText, portQuery, shortCmd, spanText, treeText, type ExtFilter } from "../lib/external";
import { useNow } from "../lib/hooks";
import { commonPrefix, displayName, shortRepo } from "../lib/status";
import { useStore } from "../lib/store";
import type { ExternalProc, PortHolder } from "../lib/types";
import { Button } from "./Button";
import { killTargetOf, useKillConfirm } from "./ExternalKill";
import { contextProps, useMenu } from "./Menu";
import type { MenuItem } from "./Menu";
import { sep, t, tr } from "../lib/i18n";

const HEADER = "flex min-h-16 shrink-0 flex-nowrap items-center gap-3 bg-panel pl-6 pr-5 pb-1 pt-2 max-[1000px]:px-4";

const TAG = { port: "bg-[var(--warn-bg)] text-warn", ghost: "bg-[var(--err-bg)] text-err", mute: "border border-line2 text-faint" } as const;

/** Menu of a row and of its details: copy the command, copy the PID, open the directory. */
function procMenu(p: ExternalProc): MenuItem[] {
  const st = useStore.getState();
  const dir = p.cwd ?? p.dir?.path;
  return [
    { id: "copy-cmd", label: t("复制命令"), disabled: !p.cmdline, why: t("读不到这个进程的命令行"), onSelect: async () => ((await copyText(p.cmdline ?? "")) ? st.notify(t("已复制命令")) : undefined) },
    { id: "copy-pid", label: t("复制 PID"), onSelect: async () => ((await copyText(String(p.pid))) ? st.notify(t("已复制 PID {pid}", { pid: p.pid })) : undefined) },
    { separator: true },
    { id: "open-dir", label: t("在资源管理器中打开目录"), disabled: !dir, why: t("读不到这个进程的工作目录"), onSelect: () => void st.openIn("explorer", dir ? [dir] : []) },
  ];
}

/**
 * The external processes page: the processes that belong to the
 * project and that Kovra did not start. Search and filter, select and end, unfold a row for the details, take a service over.
 */
export function ExternalPage() {
  const { external, projectId, projects, view, extRequest, setExtRequest, refreshExternal, setExtBatch, takeOver } = useStore();
  const now = useNow(10_000);
  const project = projects.find((p) => p.id === projectId);
  const items = useMemo(() => external.filter((p) => p.project_id === projectId), [external, projectId]);
  const [filter, setFilter] = useState<ExtFilter>("all");
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [lookupRev, setLookupRev] = useState(0);
  const kill = useKillConfirm(() => setLookupRev((n) => n + 1));
  const menu = useMenu(t("进程菜单"));
  const list = useRef<HTMLDivElement>(null);

  // what asked for the page (a 详情 button, the toast's 查看, the palette): unfold a row, or search for a port
  useEffect(() => {
    if (!extRequest) return;
    if (extRequest.query !== undefined) {
      setQuery(extRequest.query);
      setFilter("all");
    }
    if (extRequest.expand) {
      const k = extRequest.expand;
      setFilter("all");
      setOpen((o) => new Set(o).add(k));
      setTimeout(() => list.current?.querySelector(`[data-ext-key="${k}"]`)?.scrollIntoView({ block: "nearest" }));
    }
    setExtRequest(null);
  }, [extRequest, setExtRequest]);
  // a process that is gone is no longer selected or unfolded
  useEffect(() => {
    const live = new Set(items.map(extKey));
    const keep = (s: Set<string>) => (s.size && [...s].some((k) => !live.has(k)) ? new Set([...s].filter((k) => live.has(k))) : s);
    setPicked(keep);
    setOpen(keep);
  }, [items]);

  const prefix = useMemo(() => commonPrefix((project?.repos ?? []).map((r) => r.name)), [project]);
  const short = (repo: string) => shortRepo(repo, prefix);
  const svcs = view?.environments.find((e) => e.is_main)?.services ?? [];
  const svcName = (s: { repo: string; service: string }) => {
    const [repo, service] = s.service.split("/");
    return displayName({ repo: s.repo, service: service ?? repo }, svcs.length ? svcs : [{ repo: s.repo, service: service ?? repo }]);
  };

  const counts = extCounts(items);
  const shown = items.filter((p) => inFilter(p, filter) && matchesQuery(p, query)).sort((a, b) => Number(b.services.length > 0) - Number(a.services.length > 0));
  const envOf = (key: string) => {
    const id = key.split("::")[1];
    return view?.environments.find((e) => e.id === id)?.name ?? id ?? "";
  };
  const ghosts = items.filter((p) => p.ghost);
  const chosen = items.filter((p) => picked.has(extKey(p)));
  const port = portQuery(query);
  const allPicked = shown.length > 0 && shown.every((p) => picked.has(extKey(p)));
  const toggle = (set: Set<string>, k: string) => {
    const n = new Set(set);
    if (!n.delete(k)) n.add(k);
    return n;
  };

  return (
    <section aria-label={t("外部进程")} data-testid="external-page" className="page-in flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-panel">
      <header className={HEADER}>
        <h1 className="m-0 shrink-0 text-[20px] font-semibold leading-7 tracking-[-0.015em]">{t("外部进程")}</h1>
        <span className="min-w-0 truncate pt-1 text-[12px] text-faint max-[1000px]:hidden">{t("不是 Kovra 启动、但和这个项目有关的进程")}</span>
        <span className="min-w-0 flex-1" />
        <Button
          variant="icon"
          className="!h-[30px] !w-[30px]"
          title={t("立即刷新")}
          aria-label={t("立即刷新")}
          data-testid="ext-refresh"
          onClick={() => {
            setLookupRev((n) => n + 1);
            void refreshExternal();
          }}
        >
          <RefreshCw size={14} />
        </Button>
        {ghosts.length > 0 && (
          <Button className="!h-[30px] shrink-0 !text-err" data-testid="kill-ghosts" onClick={() => setExtBatch(ghosts)}>{tr("结束所有幽灵进程 ({ghostsCount})", { ghostsCount: ghosts.length })}</Button>
        )}
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-6 pb-5 pt-1 max-[1000px]:px-4">
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex h-8 w-[260px] max-w-full items-center gap-2 rounded-lg border border-transparent bg-hover px-2.5 text-faint transition-colors hover:bg-sel focus-within:border-line2 focus-within:bg-panel">
            <Search size={14} className="shrink-0" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("端口、PID、名称或命令")} aria-label={t("搜索外部进程")} data-testid="ext-search" className="min-w-0 flex-1 border-0 bg-transparent text-[13px] text-fg outline-none placeholder:text-faint focus-visible:outline-none" />
          </label>
          <div role="radiogroup" aria-label={t("筛选")} data-glide="pill" className="flex gap-0.5" data-testid="ext-filters">
            {EXT_FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                role="radio"
                aria-checked={filter === f.id}
                data-on={filter === f.id || undefined}
                data-filter={f.id}
                onClick={() => setFilter(f.id)}
                className={`gi h-8 rounded-lg px-3 text-[13px] ${filter === f.id ? "text-fg" : "text-muted hover:bg-hover hover:text-fg"}`}
              >
                {f.label} <span className="text-faint">{counts[f.id]}</span>
              </button>
            ))}
          </div>
          <span className="flex-1" />
          {chosen.length > 0 && (
            <>
              <span className="text-[12px] text-faint" data-testid="ext-picked">{tr("已选 {chosenCount} 个", { chosenCount: chosen.length })}</span>
              <Button className="!h-7 !border-[var(--bad)] !text-err" data-testid="kill-picked" onClick={() => setExtBatch(chosen)}>
                {t("结束选中")}
              </Button>
            </>
          )}
        </div>

        <div ref={list} role="list" aria-label={t("外部进程")} data-testid="ext-list" className="shrink-0 overflow-hidden bg-panel">
          <div className="ext-grid h-8 px-3.5 text-[12px] text-faint">
            <input type="checkbox" aria-label={t("全选")} checked={allPicked} onChange={() => setPicked(allPicked ? new Set() : new Set(shown.map(extKey)))} />
            <span>{t("进程")}</span>
            <span className="ext-dir">{t("目录")}</span>
            <span>{t("端口")}</span>
            <span>{t("来源")}</span>
            <span>{t("运行")}</span>
            <span />
          </div>
          {shown.map((p) => {
            const k = extKey(p);
            const tag = extTag(p, svcName);
            const dir = dirText(p, short);
            const isOpen = open.has(k);
            const svc = p.services[0];
            return (
              <div
                key={k}
                role="listitem"
                tabIndex={0}
                aria-expanded={isOpen}
                data-ext-key={k}
                data-pid={p.pid}
                data-ghost={p.ghost ? "true" : undefined}
                onClick={() => setOpen((o) => toggle(o, k))}
                {...contextProps(menu.open, () => procMenu(p))}
                onKeyDown={(e) => {
                  if (e.target === e.currentTarget && e.key === "Enter") setOpen((o) => toggle(o, k));
                  else contextProps(menu.open, () => procMenu(p)).onKeyDown(e);
                }}
                className="ext-grid cursor-pointer rounded-lg px-3.5 py-3 outline-none transition-colors duration-[var(--dur-1)] hover:bg-hover focus-visible:bg-hover"
              >
                <input type="checkbox" aria-label={t("选择 {name} {pid}", { name: p.name, pid: p.pid })} checked={picked.has(k)} onClick={(e) => e.stopPropagation()} onChange={() => setPicked((s) => toggle(s, k))} />
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-x-[7px] gap-y-0.5 ">
                    <span className="shrink-0" data-testid="ext-name">
                      {p.name}
                    </span>
                    <span className="shrink-0 font-mono text-[12px] font-normal text-faint">{p.pid}</span>
                    <span className={`shrink-0 whitespace-nowrap rounded px-[5px] text-[11px] font-normal leading-[17px] ${TAG[tag.tone]}`} data-testid="ext-tag" data-tone={tag.tone} title={p.services.length ? t("占用了 {p0} 的端口", { p0: p.services.map((x) => `${envOf(x.key)} / ${svcName(x)}`).join(sep()) }) : undefined}>
                      {tag.text}
                    </span>
                    {p.services.length > 0 && p.ghost && (
                      <span className={`shrink-0 whitespace-nowrap rounded px-[5px] text-[11px] font-normal leading-[17px] ${TAG.ghost}`} data-testid="ext-ghost-tag" data-tone="ghost" title={p.ghost_reason ?? undefined}>
                        {t("幽灵")}
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[12px] text-muted" title={p.cmdline ?? undefined} data-testid="ext-cmd">
                    {p.cmdline ? shortCmd(p.cmdline) : t("无权限读取")}
                  </div>
                  {dir && <div className="ext-inline-dir mt-0.5 truncate text-[12px] text-faint">{dir}</div>}
                </div>
                <div className="ext-dir truncate text-[12px] text-muted" title={p.dir?.path} data-testid="ext-dir">
                  {dir ?? "—"}
                </div>
                <div className="truncate font-mono text-[13px]" data-testid="ext-ports">
                  {p.ports.length ? p.ports.join(" ") : <span className="text-faint">—</span>}
                </div>
                <div className="line-clamp-2 text-[12px] leading-[1.35] text-muted" data-testid="ext-source">
                  {p.source}
                </div>
                <div className="text-[12px] text-muted">{spanText(p.created_at, now)}</div>
                <div className="flex justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
                  {svc && (
                    <Button variant="primary" className="!h-7" data-testid="ext-row-takeover" title={t("结束它，再在 Kovra 里启动 {svcName}", { svcName: svcName(svc) })} onClick={() => void takeOver(svc.key, p)}>
                      {t("接管")}
                    </Button>
                  )}
                  <Button className="!h-7 !text-err" data-testid="ext-row-kill" aria-label={t("结束 {name} {pid}", { name: p.name, pid: p.pid })} onClick={(e) => kill.ask(e.currentTarget, killTargetOf(p))}>
                    {t("结束")}
                  </Button>
                </div>
                {isOpen && (
                  <div
                    data-testid="ext-detail"
                    onClick={(e) => e.stopPropagation()}
                    onContextMenu={(e) => (e.preventDefault(), e.stopPropagation(), menu.open({ x: e.clientX, y: e.clientY }, procMenu(p)))}
                    className="col-span-full my-1 ml-10 grid cursor-default grid-cols-[90px_minmax(0,1fr)] gap-x-3 rounded-lg bg-subtle px-3.5 py-3 text-[12px] leading-[1.8] text-muted max-[1000px]:ml-6"
                  >
                    {p.services.length > 0 && (
                      <>
                        <b className=" text-faint">{t("占用端口")}</b>
                        <span data-testid="ext-blocks">{tr("{p0} 的端口 {p1} 被它占着，在 Kovra 里启动会失败", { p0: p.services.map((x) => `${envOf(x.key)} / ${svcName(x)}`).join(sep()), p1: p.ports.join(sep()) })}</span>
                      </>
                    )}
                    <b className=" text-faint">{t("工作目录")}</b>
                    <span className="select-text break-all font-mono">{p.cwd ?? t("无权限读取（需要以管理员身份运行 Kovra）")}</span>
                    <b className=" text-faint">{t("进程树")}</b>
                    <span data-testid="ext-tree">{tr("{treeText}（共 {treeCount} 个进程，内存 {memText}）", { treeText: treeText(p.tree), treeCount: p.tree.length, memText: memText(p.mem) })}</span>
                    {p.ghost && (
                      <>
                        <b className=" text-faint">{t("为什么是幽灵")}</b>
                        <span data-testid="ext-ghost-why">{p.ghost_reason}</span>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {shown.length === 0 && (
            <div className="px-6 py-10 text-center text-[13px] text-faint" data-testid="ext-empty">
              {items.length === 0 ? t("没有外部进程。VS Code 或 AI 工具在后台启动的、和这个项目有关的进程会出现在这里。") : t("没有符合条件的进程。")}
            </div>
          )}
        </div>

        {port != null && shown.length === 0 && <PortLookup port={port} rev={lookupRev} onAsk={kill.ask} />}

        <div className="flex items-center gap-1.5 text-[12px] text-faint">
          <Info size={13} className="shrink-0" />
          {t("只列出在本项目目录里运行、或占用本项目服务端口的进程；编辑器和 AI 工具自身、系统进程不会出现在这里。")}
        </div>
      </div>
      {kill.node}
      {menu.node}
    </section>
  );
}

/** 「:3306 被 mysqld.exe（PID 4321）占用 · 与本项目无关」: whoever holds a port, so that a conflict outside the project can be settled here too. */
function PortLookup({ port, rev, onAsk }: { port: number; rev: number; onAsk: (el: Element, target: ReturnType<typeof killTargetOf>) => void }) {
  const [holder, setHolder] = useState<PortHolder | null | undefined>(undefined);
  const prevPort = useRef(port);
  // asked again whenever the set of external processes changes (a process that was ended is gone)
  const listedSig = useStore((s) => s.external.map(extKey).join("|"));
  useEffect(() => {
    if (prevPort.current !== port) {
      prevPort.current = port;
      setHolder(undefined);
    }
    let live = true;
    const timer = setTimeout(() => {
      api.lookupPort(port).then(
        (h) => live && setHolder(h),
        () => live && setHolder(null),
      );
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [port, listedSig, rev]);
  if (holder === undefined) return null;
  return (
    <div data-testid="port-lookup" className="flex shrink-0 items-center gap-3 rounded-xl border border-line bg-panel px-4 py-3 text-[13px]">
      {holder ? (
        <>
          <span className="min-w-0 flex-1">{tr("端口 {span} 被 {b}（PID {pid}）占用 · {span2}{p4}{p5}", { span: <span className="font-mono">{port}</span>, b: <b className="">{holder.name}</b>, pid: holder.pid, span2: <span className="text-muted">{t("与本项目无关")}</span>, p4: holder.cmdline && (
              <span className="mt-0.5 block truncate font-mono text-[12px] text-muted" title={holder.cmdline}>
                {holder.cmdline}
              </span>
            ), p5: holder.protected && <span className="mt-0.5 block text-[12px] text-faint">{holder.protected}</span> })}</span>
          {!holder.protected && (
            <Button className="!h-7 !text-err" data-testid="port-lookup-kill" onClick={(e) => onAsk(e.currentTarget, { pid: holder.pid, created_at: holder.created_at, name: holder.name, tree: holder.tree, source_kind: "other", source: "", unrelated: true })}>
              {t("结束")}
            </Button>
          )}
        </>
      ) : (
        <span className="text-muted">{tr("没有程序在监听端口 {span}。", { span: <span className="font-mono">{port}</span> })}</span>
      )}
    </div>
  );
}
