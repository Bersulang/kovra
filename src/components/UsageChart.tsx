import { Cpu, MemoryStick, TriangleAlert } from "lucide-react";
import { api } from "../lib/api";
import { useStore } from "../lib/store";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useNow } from "../lib/hooks";
import { fmtBytes } from "../lib/procs";
import { isActive } from "../lib/status";
import type { ServiceInfo } from "../lib/types";
import { fmtPct, summarize, usage, WINDOW_MS, type Sample } from "../lib/usage";
import { anchorOf, Popup, type Anchor } from "./popup";
import { sep, t, tr } from "../lib/i18n";

type Pick = (s: Sample) => number | null;
const CPU: Pick = (s) => s.cpu;
const MEM: Pick = (s) => s.mem;
/** The shortest stretch of time a chart shows (a run that has just started is not squeezed into one corner). */
const MIN_SPAN = 2 * 60_000;

function useSamples(key: string): { samples: Sample[]; now: number } {
  useSyncExternalStore(usage.subscribe, usage.getVersion);
  const now = useNow(2000);
  return { samples: usage.of(key, now), now };
}

/** The time a chart covers: from its first sample (at least MIN_SPAN back, at most the whole window) to now. */
function domain(samples: Sample[], now: number): [number, number] {
  const first = samples[0]?.t ?? now;
  return [now - Math.min(WINDOW_MS, Math.max(MIN_SPAN, now - first)), now];
}

/** The top of the value axis: a little above the peak (CPU at least 5 %, so an idle process is a flat line near the bottom). */
function ceiling(values: number[], kind: "cpu" | "mem"): number {
  const peak = Math.max(0, ...values);
  if (kind === "cpu") return Math.max(5, peak * 1.2);
  return peak > 0 ? peak * 1.15 : 1;
}

/** The points of a line, the last value carried on to now (the backend only reports while the process runs). */
function pathOf(samples: Sample[], pick: Pick, now: number, w: number, h: number, kind: "cpu" | "mem", live: boolean) {
  const pts = samples.filter((s) => pick(s) != null);
  if (pts.length === 0) return null;
  const [t0, t1] = domain(samples, now);
  const top = ceiling(pts.map((s) => pick(s)!), kind);
  const x = (time: number) => ((time - t0) / (t1 - t0)) * w;
  const y = (v: number) => h - 1 - (v / top) * (h - 2);
  const xy = pts.map((s) => [x(s.t), y(pick(s)!)] as const);
  if (live) xy.push([w, xy[xy.length - 1][1]]);
  const line = xy.map(([a, b], i) => `${i ? "L" : "M"}${a.toFixed(1)},${b.toFixed(1)}`).join("");
  const area = `${line}L${xy[xy.length - 1][0].toFixed(1)},${h}L${xy[0][0].toFixed(1)},${h}Z`;
  return { line, area, top, x, y, t0, t1 };
}

/**
 * CPU / memory in the service page's header: just the numbers (and the PID on a wide window). Resting the pointer on them
 * opens the last 10 minutes as charts, which stay while the pointer is on them; a click pins them open. A service that is not
 * running shows the chip only while the history of its last run is there (what led to a crash).
 */
export function UsageChip({ s }: { s: ServiceInfo }) {
  const { samples, now } = useSamples(s.key);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [pinned, setPinned] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  const live = isActive(s.status);
  if (!live && samples.length === 0) return null;
  const cpu = live ? (s.cpu_pct ?? null) : null;
  const mem = live ? (s.mem_bytes ?? null) : null;
  const label = live ? t("{p0}CPU {p1} · 内存 {p2}", { p0: s.pid != null ? `PID ${s.pid} · ` : "", p1: cpu == null ? "—" : fmtPct(cpu), p2: mem == null ? "—" : fmtBytes(mem) }) : t("已停止，可以查看上一次运行的 CPU 和内存");
  const later = (f: () => void, ms: number) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(f, ms);
  };
  const enter = () => later(() => btn.current && setAnchor((a) => a ?? anchorOf(btn.current!)), 250);
  const leave = () => later(() => !pinned && setAnchor(null), 220);
  const close = () => {
    if (timer.current) clearTimeout(timer.current);
    setAnchor(null);
    setPinned(false);
  };
  return (
    <>
      <button
        ref={btn}
        type="button"
        data-testid="svc-usage"
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        aria-label={t("资源占用：{label}。悬停或点击查看最近 10 分钟", { label })}
        onMouseEnter={enter}
        onMouseLeave={leave}
        onClick={() => {
          if (pinned) return close();
          setPinned(true);
          setAnchor((a) => a ?? anchorOf(btn.current!));
        }}
        className={`chip shrink-0 !gap-2.5 font-mono tnum hover:text-fg ${anchor ? "!bg-sel" : ""} ${live ? "" : "opacity-70"}`}
      >
        {s.pid != null && live && (
          <span className="max-[1440px]:hidden" data-testid="svc-pid">
            <span className="font-sans text-faint">PID</span> {s.pid}
          </span>
        )}
        <span className="flex items-center gap-1" data-testid="svc-cpu">
          <Cpu size={12} className="shrink-0 text-faint max-[1000px]:hidden" aria-hidden />
          <span>{cpu == null ? "—" : fmtPct(cpu)}</span>
        </span>
        <span className="flex items-center gap-1 max-[1000px]:hidden" data-testid="svc-mem">
          <MemoryStick size={12} className="shrink-0 text-faint max-[1000px]:hidden" aria-hidden />
          <span>{mem == null ? "—" : fmtBytes(mem)}</span>
        </span>
      </button>
      {anchor && (
        <Popup anchor={anchor} onClose={close} ignore={btn.current} role="dialog" aria-label={t("资源占用")} className="w-[400px] max-w-[92vw] !p-0">
          <div className="p-3.5" onMouseEnter={() => timer.current && clearTimeout(timer.current)} onMouseLeave={leave}>
            <UsagePanel s={s} samples={samples} now={now} live={live} />
          </div>
        </Popup>
      )}
    </>
  );
}

const ago = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return t("现在");
  if (s < 60) return t("{s} 秒前", { s });
  const m = Math.floor(s / 60);
  return s % 60 >= 30 ? t("{m} 分 {p1} 秒前", { m, p1: s % 60 }) : t("{m} 分钟前", { m });
};

function UsagePanel({ s, samples, now, live }: { s: ServiceInfo; samples: Sample[]; now: number; live: boolean }) {
  const [t0] = domain(samples, now);
  return (
    <div className="flex flex-col gap-3" data-testid="usage-panel">
      <div className="flex items-baseline gap-2">
        <span className="text-[13px] font-semibold">{t("资源占用")}</span>
        <span className="text-[12px] text-faint">{tr("{p0} · 进程树合计", { p0: live ? t("最近 {p0} 分钟", { p0: Math.round((now - t0) / 60_000) }) : t("上一次运行") })}</span>
        <span className="flex-1" />
        {s.pid != null && live && <span className="font-mono text-[12px] text-muted">PID {s.pid}</span>}
      </div>
      {samples.length < 2 ? (
        <div className="py-6 text-center text-[12px] text-muted" data-testid="usage-empty">
          {t("正在采样…")}
        </div>
      ) : (
        <>
          <Chart title="CPU" kind="cpu" pick={CPU} samples={samples} now={now} live={live} fmt={fmtPct} />
          <Chart title={t("内存")} kind="mem" pick={MEM} samples={samples} now={now} live={live} fmt={fmtBytes} />
          <div className="flex justify-between font-mono text-[11px] text-faint">
            <span>{ago(now - t0)}</span>
            <span>{live ? t("现在") : t("停止时")}</span>
          </div>
        </>
      )}
    </div>
  );
}

function Chart({ title, kind, pick, samples, now, live, fmt }: { title: string; kind: "cpu" | "mem"; pick: Pick; samples: Sample[]; now: number; live: boolean; fmt: (n: number) => string }) {
  const w = 372;
  const h = 64;
  const p = pathOf(samples, pick, now, w, h, kind, live);
  const sum = summarize(samples, pick);
  const [hover, setHover] = useState<Sample | null>(null);
  const pts = samples.filter((x) => pick(x) != null);
  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!p || !pts.length) return;
    const r = e.currentTarget.getBoundingClientRect();
    const time = p.t0 + ((e.clientX - r.left) / r.width) * (p.t1 - p.t0);
    let best = pts[0];
    for (const x of pts) if (Math.abs(x.t - time) < Math.abs(best.t - time)) best = x;
    setHover(best);
  };
  const growth = kind === "mem" && sum.now != null && sum.first != null ? sum.now - sum.first : null;
  const shown = hover ? pick(hover) : sum.now;
  return (
    <div data-testid={`usage-chart-${kind}`}>
      <div className="mb-1 flex items-baseline gap-2 text-[12px]">
        <span className="text-muted">{title}</span>
        <span className="font-mono text-[13px] text-fg tnum">{shown == null ? "—" : fmt(shown)}</span>
        {hover && <span className="text-faint">{ago(now - hover.t)}</span>}
        <span className="flex-1" />
        {!hover && sum.peak != null && (
          <span className="font-mono text-[11px] text-faint tnum">{tr("峰值 {fmt}{p1}{p2}", { fmt: fmt(sum.peak), p1: kind === "cpu" && sum.avg != null ? t(" · 平均 {fmt}", { fmt: fmt(sum.avg) }) : "", p2: growth != null && Math.abs(growth) >= 1048576 ? ` · ${growth > 0 ? t("增长") : t("减少")} ${fmtBytes(Math.abs(growth))}` : "" })}</span>
        )}
      </div>
      <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} className="block max-w-full cursor-crosshair overflow-visible" onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label={t("{title}：当前 {p1}，峰值 {p2}", { title, p1: sum.now == null ? "—" : fmt(sum.now), p2: sum.peak == null ? "—" : fmt(sum.peak) })}>
        {p && (
          <>
            <line x1={0} x2={w} y1={0.5} y2={0.5} stroke="var(--line)" strokeDasharray="2 3" vectorEffect="non-scaling-stroke" />
            <text x={2} y={10} fontSize={10} fill="var(--faint)" className="font-mono">
              {fmt(p.top)}
            </text>
          </>
        )}
        <line x1={0} x2={w} y1={h - 0.5} y2={h - 0.5} stroke="var(--line2)" vectorEffect="non-scaling-stroke" />
        {p && (
          <>
            <path d={p.area} fill="color-mix(in srgb, var(--accent) 12%, transparent)" />
            <path d={p.line} fill="none" stroke="var(--accent)" strokeWidth={2} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
          </>
        )}
        {p && hover && pick(hover) != null && (
          <>
            <line x1={p.x(hover.t)} x2={p.x(hover.t)} y1={0} y2={h} stroke="var(--muted)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
            <circle cx={p.x(hover.t)} cy={p.y(pick(hover)!)} r={3.5} fill="var(--accent)" stroke="var(--panel)" strokeWidth={2} vectorEffect="non-scaling-stroke" />
          </>
        )}
      </svg>
    </div>
  );
}

/**
 * The service runs, but its processes listen on another port than the configured one (the program picks its port itself): a
 * warning chip in the header with 「改用 N」, which makes N the service's port (other services that connect to it follow).
 * Observed from the running processes, not guessed from the code.
 */
export function ElsewhereChip({ s, name }: { s: ServiceInfo; name: string }) {
  const { projectId, projects, view, reloadProjects, refresh, notify } = useStore();
  const [busy, setBusy] = useState(false);
  const ports = (s.listening_elsewhere ?? []).filter((p) => p !== s.port);
  // a fixed-port (single-instance) service follows its real port automatically
  if (!isActive(s.status) || !ports.length || s.port == null || s.single === "setting") return null;
  const port = ports[0];
  const def = projects.find((p) => p.id === projectId)?.repos.find((r) => r.name === s.repo)?.services[s.service];
  const ownerEnv = view?.environments.find((e) => e.services.some((x) => x.key === s.key));
  const useEnvPort = !!ownerEnv && (!ownerEnv.is_main || s.port_source === "user");
  /** `program`: switch to fixed-port (single-instance) mode so Kovra follows the real port; else adopt this port for the current scope */
  const adopt = async (program: boolean) => {
    setBusy(true);
    try {
      if (program) {
        if (!projectId || !def) return;
        await api.saveService(projectId, s.repo, s.service, { ...def, port, change_port: false });
        await reloadProjects();
        await refresh();
        notify(t("{name} 已设为固定端口（{port}），后续若程序改用其他端口将自动同步", { name, port }));
      } else if (useEnvPort && ownerEnv) {
        const err = await useStore.getState().setServicePort(ownerEnv.id, s, port, false);
        if (err) notify(err, "error");
      } else {
        if (!projectId || !def) return;
        await api.saveService(projectId, s.repo, s.service, { ...def, port });
        await reloadProjects();
        await refresh();
        notify(t("{name} 的端口已改为 {port}。连接它的服务重启后会用新地址", { name, port }));
      }
    } catch (e) {
      notify(String(e instanceof Error ? e.message : e), "error");
    } finally {
      setBusy(false);
    }
  };
  const tip =
    s.single === "port_fixed"
      ? t("设置里的端口是 {port}，但这个服务的进程实际在 {p1} 上监听。其它服务连接它时用的还是 {port}。\n改用：把端口设成 {port2}。\n设为固定端口：以后都以程序实际监听的端口为准（所有环境共用主环境这一份）。", { port: s.port, p1: ports.join(sep()), port2: port })
      : t("设置里的端口是 {port}，由 Kovra 分配，但这个服务的进程实际在 {p1} 上监听：程序没有使用传给它的端口。其它服务连接它时用的还是 {port}。\n改用：把端口设成 {port2}。\n设为固定端口：以后都以程序实际监听的端口为准（所有环境共用主环境这一份）。", { port: s.port, p1: ports.join(sep()), port2: port });
  return (
    <span className="chip shrink-0 !gap-1.5 !border-[var(--warn-bd)] !bg-[var(--warn-bg)] !pr-1 text-warn" data-testid="port-elsewhere" data-tip={tip}>
      <TriangleAlert size={12} className="shrink-0" aria-hidden />
      <span className="font-mono">{tr("实际端口 {p0}", { p0: ports.join(sep()) })}</span>
      <button type="button" disabled={busy || (!useEnvPort && !def)} onClick={() => void adopt(false)} data-testid="port-adopt" className="rounded-full bg-panel px-2 text-[12px] text-fg hover:bg-hover disabled:opacity-50">{tr("改用 {port}", { port })}</button>
      <button type="button" disabled={busy || !def} onClick={() => void adopt(true)} data-testid="port-to-program" className="rounded-full bg-panel px-2 text-[12px] text-fg hover:bg-hover disabled:opacity-50">
        {t("设为固定端口")}
      </button>
    </span>
  );
}
