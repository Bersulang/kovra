import { ChevronRight, ExternalLink, FileText, MoreHorizontal, Play, RotateCw, Search, Square, TriangleAlert, X } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import { api } from "../lib/api";
import { useNow } from "../lib/hooks";
import { logStore } from "../lib/logmodel";
import { bucketOf, countRows, defaultCollapsed, fmtUsage, groupRows, type Bucket, type Group, type ProcRow, type StatusFilter } from "../lib/procs";
import { branchSummary } from "../lib/project";
import { crashLine, currentCommand, displayName, shownCommand, frontendService, isActive, serviceTone, shortUptime, shownStatus, fullName } from "../lib/status";
import { useStore } from "../lib/store";
import { useEnvsMissingFiles } from "../lib/useMissing";
import type { EnvironmentInfo, ServiceInfo } from "../lib/types";
import { AutoRestartChip } from "./AutoRestartChip";
import { Button } from "./Button";
import { Dot } from "./Dot";
import { contextProps, MenuButton, useMenu } from "./Menu";
import { envMenu, serviceMenu } from "./menus";
import { Notices } from "./Notices";
import { OutboundChips } from "./Outbound";
import { AddServiceButton, MissingFilesButton, SingleNote } from "./Overview";
import { PortButton, PortClash, UserPin } from "./PortControl";
import { sep, t, tr } from "../lib/i18n";

const COLS = "grid items-center gap-x-3 px-3 [grid-template-columns:120px_minmax(180px,2.2fr)_minmax(76px,0.6fr)_minmax(88px,0.7fr)_minmax(128px,0.9fr)_124px] max-[1000px]:[grid-template-columns:112px_minmax(110px,2fr)_minmax(64px,1fr)_112px]";
const HIDE_NARROW = "max-[1000px]:hidden";

const STATUS_TABS: { id: StatusFilter; label: string }[] = [
  { id: "all", get label() { return t("全部"); } },
  { id: "running", get label() { return t("运行中"); } },
  { id: "starting", get label() { return t("启动中"); } },
  { id: "crashed", get label() { return t("已崩溃"); } },
  { id: "stopped", get label() { return t("已停止"); } },
];
const TONE: Record<Bucket, "ok" | "run" | "bad" | "idle"> = { running: "ok", starting: "run", crashed: "bad", stopped: "idle" };

/**
 * The home page: one table of every process of every environment, grouped by
 * environment with the ones that need attention first, a status strip, and a fix bar under a crashed process.
 */
export function ProcessHome() {
  const { view, envFilter, statusFilter, setStatusFilter, groupBy, setGroupBy, pending, setEnvFilter, collapsed, setCollapsed } = useStore();
  const [q, setQ] = useState("");
  const all = view?.environments ?? [];
  const scope = envFilter ? all.filter((e) => e.id === envFilter) : all;
  const text = q.trim().toLowerCase();
  const matches = (r: ProcRow) => !text || `${fullName(r.s, r.env.services)} ${currentCommand(r.s)} ${r.s.port ?? ""} ${r.env.name}`.toLowerCase().includes(text);
  // the status counts follow the environment filter and the text, not the status strip itself
  const scoped = scope.map((e) => ({ ...e, services: e.services.filter((s) => matches({ env: e, s })) }));
  const counts = countRows(scoped.flatMap((e) => e.services.map((s) => ({ s }))), pending);
  const groups = groupRows(scoped.map((e) => all.find((x) => x.id === e.id) ?? e).map((e, i) => ({ ...e, services: scoped[i].services })), statusFilter, pending);
  // an environment that is not fully deleted has no processes left, and has to be seen to
  if (!filtering(text, statusFilter)) for (const e of scope) if (e.members.some((m) => m.leftover) && !groups.some((g) => g.env.id === e.id)) groups.push({ env: e, rows: [] });
  const procCount = all.reduce((n, e) => n + e.services.length, 0);
  const filterEnv = envFilter ? all.find((e) => e.id === envFilter) : undefined;
  const missingEnvs = useEnvsMissingFiles(scope);

  return (
    <section aria-label={t("进程")} data-testid="overview" data-page="processes" className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-panel">
      <header className="flex h-[52px] shrink-0 flex-nowrap items-center gap-3 px-5 max-[1000px]:px-4">
        <h1 className="m-0 shrink-0 text-[16px] font-semibold" data-testid="page-title">
          {t("进程")}
        </h1>
        <span className="min-w-0 truncate text-[12px] text-faint" data-testid="page-sub">{tr("{allCount} 个环境 · {procCount} 个进程", { allCount: all.length, procCount })}</span>
        <span className="flex-1" />
        {filterEnv && (
          <button type="button" data-testid="env-filter-chip" onClick={() => setEnvFilter(null)} className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-accent-bg px-2 text-[12px] text-accent hover:bg-accent-bg2" aria-label={t("取消只看 {name}", { name: filterEnv.name })}>{tr("只看 {name}  {x}", { name: filterEnv.name, x: <X size={12} /> })}</button>
        )}
        <label className="relative shrink-0">
          <Search size={13} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-faint" />
          <input value={q} onChange={(e) => setQ(e.target.value)} data-testid="proc-filter" aria-label={t("筛选进程")} placeholder={t("筛选进程或命令")} className="h-7 w-[200px] rounded-md border border-line2 bg-panel pl-7 pr-2 text-[13px] outline-none placeholder:text-faint focus:border-accent max-[1000px]:w-[140px]" />
        </label>
      </header>

      <div className="flex h-9 shrink-0 items-center gap-1 px-4 max-[1000px]:px-3" role="group" aria-label={t("按状态筛选")} data-testid="status-strip">
        {STATUS_TABS.map((tab) => {
          const on = statusFilter === tab.id;
          return (
            <button key={tab.id} type="button" aria-pressed={on} data-filter={tab.id} onClick={() => setStatusFilter(on && tab.id !== "all" ? "all" : tab.id)} className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[13px] outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus)] ${on ? "bg-sel text-fg" : "text-muted hover:bg-hover hover:text-fg"}`}>
              {tab.id !== "all" && <Dot tone={TONE[tab.id]} />}
              {tab.label}
              <span className="text-[12px] text-faint tnum" data-testid={`count-${tab.id}`}>
                {counts[tab.id]}
              </span>
            </button>
          );
        })}
        <span className="flex-1" />
        <div role="radiogroup" aria-label={t("分组")} className="inline-flex shrink-0 items-center gap-0.5 text-[12px]">
          {(
            [
              ["env", t("按环境")],
              ["none", t("不分组")],
            ] as const
          ).map(([v, l]) => (
            <button key={v} type="button" role="radio" aria-checked={groupBy === v} onClick={() => setGroupBy(v)} className={`h-6 rounded-md px-2 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus)] ${groupBy === v ? "bg-sel text-fg" : "text-muted hover:bg-hover"}`}>
              {l}
            </button>
          ))}
        </div>
      </div>

      <div className={`${COLS} h-8 shrink-0 border-b border-line text-[12px] text-faint`} aria-hidden>
        <span>{t("状态")}</span>
        <span>{t("进程")}</span>
        <span>{t("端口")}</span>
        <span className={HIDE_NARROW}>{t("运行时长")}</span>
        <span className={HIDE_NARROW}>{t("CPU / 内存")}</span>
        <span />
      </div>

      <div className={`min-h-0 flex-1 overflow-y-auto px-1.5 ${missingEnvs.length > 0 ? "pb-14" : "pb-3"}`} data-testid="svc-list" role="list" aria-label={t("进程")}>
        {groups.length === 0 && (
          <div className="px-4 py-10 text-center text-[13px] text-muted" data-testid="proc-empty">
            {all.length === 0 ? t("还没有环境") : text || statusFilter !== "all" ? t("没有符合条件的进程") : t("这个环境里没有进程")}
          </div>
        )}
        {groupBy === "env"
          ? groups.map((g) => <GroupBlock key={g.env.id} g={g} full={all.find((e) => e.id === g.env.id) ?? g.env} folded={filtering(text, statusFilter) || !!envFilter || groups.length === 1 ? (collapsed[g.env.id] ?? false) : (collapsed[g.env.id] ?? (!g.env.members.some((m) => m.leftover) && defaultCollapsed(g.env.services.map((s) => ({ s })))))} onFold={(v) => setCollapsed(g.env.id, v)} single={!!envFilter} />)
          : groups.length > 0 && <FlatRows groups={groups} all={all} />}
      </div>
      <MissingFilesButton entries={missingEnvs} />
    </section>
  );
}

const filtering = (text: string, f: StatusFilter) => !!text || f !== "all";

function FlatRows({ groups, all }: { groups: Group[]; all: EnvironmentInfo[] }) {
  return (
    <div>
      {groups.flatMap((g) => g.rows).map((r) => (
        <Row key={r.s.key + r.s.repo + r.s.service} env={all.find((e) => e.id === r.env.id) ?? r.env} s={r.s} showEnv />
      ))}
    </div>
  );
}

function GroupBlock({ g, full, folded, onFold, single }: { g: Group; full: EnvironmentInfo; folded: boolean; onFold: (v: boolean) => void; single: boolean }) {
  const { startEnv, stopEnv, restartEnv, pending } = useStore();
  const env = full;
  const op = pending[`env:${env.id}`];
  const rows = g.rows;
  const c = countRows(rows, pending);
  const anyActive = env.services.some((s) => isActive(s.status));
  const canStart = env.services.some((s) => !isActive(s.status));
  const front = frontendService(env.services);
  const canOpen = !!front && front.status === "running" && !!front.url;
  const sum = branchSummary(env);
  return (
    <section aria-label={t("环境 {name}", { name: env.name })} data-testid="env-group" data-env-id={env.id} data-folded={folded || undefined} className="mt-1.5">
      <div className="group/gh flex h-10 items-center gap-2 rounded-md bg-subtle px-2">
        <button type="button" aria-expanded={!folded} aria-label={`${folded ? t("展开") : t("折叠")} ${env.name}`} onClick={() => onFold(!folded)} data-testid="group-toggle" className="flex h-7 min-w-0 items-center gap-1.5 rounded-md px-1 text-left outline-none hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus)]">
          <ChevronRight size={14} className={`shrink-0 text-faint transition-transform duration-[var(--dur-2)] ${folded ? "" : "rotate-90"}`} />
          <span className="truncate font-semibold" data-testid="env-title">
            {env.name}
          </span>
          <span className="max-w-[180px] truncate font-mono text-[12px] text-faint" data-testid="group-branch" data-tip={sum.all || undefined}>
            {sum.text}
            {sum.more > 0 && <span data-testid="branch-more"> +{sum.more}</span>}
          </span>
        </button>
        <span className="flex min-w-0 flex-1 items-center gap-2.5 truncate text-[12px] text-muted" data-testid="group-summary">
          {(["crashed", "starting", "running", "stopped"] as const).map((b) => c[b] > 0 && (
            <span key={b} className="inline-flex shrink-0 items-center gap-1 tnum">
              <Dot tone={TONE[b]} />
              {c[b]}
              <span className="sr-only"> {b === "crashed" ? t("已崩溃") : b === "starting" ? t("启动中") : b === "running" ? t("运行中") : t("已停止")}</span>
            </span>
          ))}
        </span>
        <span className="flex shrink-0 items-center gap-0.5">
          <Button variant="icon" className="!h-7 !w-7" disabled={!canOpen} why={canOpen ? undefined : t("前端未运行")} title={canOpen ? t("打开前端 {url}", { url: front!.url }) : undefined} aria-label={t("打开前端")} onClick={() => front?.url && void api.openUrl(front.url!)}>
            <ExternalLink size={14} />
          </Button>
          <Button variant="icon" className="!h-7 !w-7" busy={op === "stopping"} disabled={!anyActive || (!!op && op !== "stopping")} why={!anyActive ? t("没有运行中的服务") : undefined} title={t("全部停止")} aria-label={t("全部停止")} onClick={() => void stopEnv(env.id)}>
            <Square size={12} fill="currentColor" />
          </Button>
          {canStart ? (
            <Button variant="icon" className="!h-7 !w-7 !text-accent" busy={op === "starting"} disabled={!!op && op !== "starting"} title={t("全部启动")} aria-label={t("全部启动")} onClick={() => void startEnv(env.id)}>
              <Play size={14} fill="currentColor" />
            </Button>
          ) : (
            <Button variant="icon" className="!h-7 !w-7" busy={op === "restarting"} disabled={!!op && op !== "restarting"} title={t("全部重启")} aria-label={t("全部重启")} onClick={() => void restartEnv(env.id)}>
              <RotateCw size={14} />
            </Button>
          )}
          <MenuButton label={t("更多")} items={envMenu(env, { full: true })} title={t("更多")} data-testid="env-more" className="flex h-7 w-7 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-fg">
            <MoreHorizontal size={16} />
          </MenuButton>
        </span>
      </div>
      {!folded && (
        <div>
          <div className="mx-0.5 mb-0.5 mt-1 flex flex-col gap-1 empty:hidden">
            <Notices env={env} />
          </div>
          {rows.map((r) => (
            <Row key={r.s.key + r.s.repo + r.s.service} env={env} s={r.s} />
          ))}
          <div className="px-2">
            <SingleNote env={env} />
            {single && <AddServiceButton />}
          </div>
        </div>
      )}
    </section>
  );
}

/**
 * One process. It states what Kovra itself knows (its settings, the process, the port); no marks guessed from reading the
 * repository's files (a connection's address in `.env`, a port written into a script), which may be wrong for any other project.
 */
function Row({ env, s, showEnv }: { env: EnvironmentInfo; s: ServiceInfo; showEnv?: boolean }) {
  const { openService, startService, stopService, restartService, pending, takeOver } = useStore();
  const now = useNow(1000);
  const op = pending[s.key];
  const act = isActive(s.status);
  const shown = shownStatus(s.status, op);
  const name = displayName(s, env.services);
  const whole = fullName(s, env.services);
  const crashed = s.status === "crashed" && !op;
  const ext = s.status === "external" && !op ? s.external : null;
  const bucket = bucketOf(s, op);
  const open = () => openService(s.key);
  const { open: openMenu, node: menuNode } = useMenu(t("进程菜单"));
  const ctx = contextProps(openMenu, () => serviceMenu(s));
  const stop = (e: React.MouseEvent) => e.stopPropagation();
  const icon = "!h-7 !w-7";
  const cmd = shownCommand(s);
  const fullCmd = currentCommand(s);
  const uptime = s.status === "running" && !op && s.started_at_ms ? shortUptime(s.started_at_ms, now) : "—";
  return (
    <div>
      <div
        role="listitem"
        aria-label={t("{whole} 的行", { whole })}
        tabIndex={0}
        data-row="service"
        data-row-key={s.key}
        data-key={s.key}
        data-repo={s.repo}
        data-service={s.service}
        data-name={whole}
        data-pid={s.pid ?? undefined}
        data-port={s.port ?? undefined}
        data-status={s.status}
        data-bucket={bucket}
        data-tip={`${whole}${s.pid != null ? ` · PID ${s.pid}` : ""}${ext ? t(" · 外部运行中：{name}（PID {pid}）· {source}", { name: ext.name, pid: ext.pid, source: ext.source }) : ""}`}
        onClick={open}
        onContextMenu={ctx.onContextMenu}
        onKeyDown={(e) => {
          ctx.onKeyDown(e);
          if (e.target === e.currentTarget && e.key === "Enter") open();
        }}
        className={`group/row ${COLS} relative mx-0.5 mt-px min-h-[44px] cursor-pointer rounded-md py-1 outline-none hover:bg-hover focus-visible:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus)] ${crashed ? "bg-[var(--bad-bg)] hover:bg-[var(--bad-bg)]" : ""}`}
      >
        {crashed && <span aria-hidden className="absolute bottom-2 left-0 top-2 w-[2px] rounded-full bg-[var(--bad-solid)]" />}
        <span className="flex min-w-0 items-center gap-2">
          <Dot tone={serviceTone(s.status, op)} />
          <span className={`min-w-0 truncate ${crashed ? "text-err" : ext ? "text-ext" : bucket === "stopped" ? "text-muted" : ""}`} data-testid="row-state">
            {ext ? t("外部运行中") : s.blocked_by && !crashed ? t("等待上游") : crashed && s.exit_code != null ? t("{label} · 退出 {exit_code}", { label: shown.label, exit_code: s.exit_code }) : shown.label}
          </span>
        </span>
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-1.5 leading-[18px]">
            <span className={`min-w-0 truncate ${s.outbound?.length ? "shrink-0 max-w-[60%]" : ""}`} title={whole} data-testid="row-name">
              {name}
            </span>
            {showEnv && <span className="shrink-0 rounded-[4px] bg-hover px-1 text-[11px] text-muted">{env.name}</span>}
            <AutoRestartChip s={s} compact />
            <OutboundChips env={env} s={s} />
          </div>
          <div className="truncate font-mono text-[11px] leading-[14px] text-faint" data-testid="row-cmd" title={fullCmd}>
            {cmd}
          </div>
        </div>
        <div onClick={stop}>
          {s.port != null && act && s.single !== "setting" && (s.listening_elsewhere ?? []).some((p) => p !== s.port) ? (
            <span className="inline-flex cursor-help items-center gap-1 px-1.5 py-0.5 font-mono text-[13px] text-warn" data-cell="port" data-testid="row-port-elsewhere" data-tip={t("设置里是 {port}，进程实际在 {p1} 上监听。打开服务页可以改用这个端口", { port: s.port, p1: (s.listening_elsewhere ?? []).filter((p) => p !== s.port).join(sep()) })}>
              <TriangleAlert size={12} className="shrink-0" />
              {(s.listening_elsewhere ?? []).filter((p) => p !== s.port)[0]}
            </span>
          ) : s.port != null ? (
            <PortButton env={env} s={s} className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[13px] text-muted hover:bg-hover hover:text-fg" data-cell="port">
              {s.port}
              <UserPin s={s} />
              <PortClash env={env} s={s} />
            </PortButton>
          ) : (
            <span className="px-1.5 text-faint" aria-label={t("没有端口")}>
              —
            </span>
          )}
        </div>
        <span className={`${HIDE_NARROW} text-[13px] text-muted tnum`} data-testid="row-uptime">
          {uptime}
        </span>
        <span className={`${HIDE_NARROW} font-mono text-[12px] text-muted tnum`} data-testid="row-usage">
          {fmtUsage(s)}
        </span>
        <div className="flex items-center justify-end gap-0.5" onClick={stop}>
          {s.status === "external" && s.external ? (
            <Button variant="soft" className="!h-7 !border-[var(--ext-bd)] !bg-ext-bg !text-ext" busy={op === "starting"} disabled={!!op} title={t("结束外部进程，改由 Kovra 启动该服务")} aria-label={t("接管 {name}", { name })} data-testid="row-takeover" onClick={() => void takeOver(s.key, s.external!)}>
              {t("接管")}
            </Button>
          ) : act ? (
            <>
              <Button variant="icon" className={icon} busy={op === "restarting"} disabled={!!s.error || (!!op && op !== "restarting")} title={t("重启")} onClick={() => void restartService(s.key)} aria-label={t("重启 {name}", { name })}>
                <RotateCw size={14} />
              </Button>
              <Button variant="icon" className={icon} busy={op === "stopping"} disabled={!!op && op !== "stopping"} title={t("停止")} onClick={() => void stopService(s.key)} aria-label={t("停止 {name}", { name })}>
                <Square size={12} fill="currentColor" />
              </Button>
            </>
          ) : (
            <Button variant="icon" className={`${icon} !text-accent`} busy={op === "starting"} disabled={!!s.error || (!!op && op !== "starting")} why={s.error ? t("仓库不可用，无法启动") : undefined} title={t("启动")} onClick={() => void startService(s.key)} aria-label={t("启动 {name}", { name })}>
              <Play size={14} fill="currentColor" />
            </Button>
          )}
          <button type="button" onClick={() => openService(s.key, "logs")} aria-label={t("打开 {name} 的日志", { name })} title={t("打开日志")} data-testid="row-open" className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted outline-none hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-[var(--focus)]">
            <FileText size={15} />
          </button>
        </div>
      </div>
      {crashed && <FixBar env={env} s={s} now={now} />}
      {menuNode}
    </div>
  );
}

/** Under a crashed process: what happened and the ways out (all port fixes go through the one port-conflict dialog). */
function FixBar({ env, s, now }: { env: EnvironmentInfo; s: ServiceInfo; now: number }) {
  const { openService, setPortFix, blocked } = useStore();
  void env;
  // only the crash reason reads the logs, so only this bar follows new output
  useSyncExternalStore(logStore.subscribe, logStore.getVersion);
  const held = blocked[s.key];
  const err = logStore.lastError(s.key)?.text.trim() || s.reason || "";
  const portIssue = !!s.port && (!!held || /EADDRINUSE|already in use|address already|端口.*占用|Errno 98|Errno 10048|占用/.test(err));
  const reason = held ? t("端口 {port} 被 {name}（PID {pid}）占用，未能启动", { port: held.port, name: held.process.name, pid: held.process.pid }) : portIssue ? t("端口 {port} 已被占用，{crashLine}", { port: s.port, crashLine: crashLine(s, now) }) : err || crashLine(s, now);
  return (
    <div data-testid="fix-bar" role="group" aria-label={t("崩溃处理")} className="mx-2 mb-1 mt-px flex min-h-9 items-center gap-2 rounded-md bg-[var(--bad-bg)] px-3 py-1.5 text-[12px]">
      <TriangleAlert size={13} className="shrink-0 text-err" />
      <span className="min-w-0 flex-1 truncate text-err" data-testid="row-reason" data-tip={err || reason}>
        {reason}
      </span>
      {portIssue && (
        <>
          <Button className="!h-6" data-testid="fix-kill" onClick={() => setPortFix({ key: s.key, choice: "kill" })}>
            {t("接管端口")}
          </Button>
          <Button className="!h-6" data-testid="fix-port" onClick={() => setPortFix({ key: s.key, choice: "port" })}>
            {t("改用其它端口")}
          </Button>
        </>
      )}
      <Button className="!h-6" data-testid="fix-log" onClick={() => openService(s.key, "logs")}>
        {t("查看日志")}
      </Button>
    </div>
  );
}
