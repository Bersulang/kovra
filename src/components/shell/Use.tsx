import { ArrowUpRight, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatClock } from "../../lib/format";
import { history, KEPT } from "../../lib/history";
import { t } from "../../lib/i18n";
import { bytes, onLine, percent, said, smooth, thin, ticks, type Measure, type Run } from "../../lib/plot";
import { useStore } from "../../lib/store";
import type { ExternalProc, ServiceInfo } from "../../lib/types";
import { blocks, busy, growing } from "../../lib/use";
import { killTargetOf, useKillConfirm } from "../ExternalKill";
import { contextProps, useMenu } from "../Menu";
import { serviceMenu } from "../menus";
import { Actions } from "./Actions";
import { comma, glide, lastRun, usageNow, useHistoryTick, useLook } from "./data";

/** Something that runs: a service, or a program that is none and holds a port of one. */
export interface Runner {
  id: string;
  name: string;
  /** where it belongs, in a few words */
  of: string;
  port: number | null;
  s?: ServiceInfo;
  p?: ExternalProc;
}
const valueOf = (r: Runner, m: Measure): number | null => (r.s ? usageNow(r.s)[m] : m === "mem" ? (r.p?.mem ?? null) : null);
const runOf = (r: Runner): Run | undefined => (r.s ? lastRun(r.s.key) : undefined);
const CORES = typeof navigator === "undefined" ? 0 : navigator.hardwareConcurrency || 0;

/** What is out of the ordinary about it, as a fact. */
export function oddOf(r: Runner, m: Measure): string {
  const now = Date.now();
  if (m === "mem") {
    const g = growing(runOf(r), now);
    return g ? t("{m} 分钟涨了 {n}，还在涨", { m: g.minutes, n: bytes(g.bytes) }) : "";
  }
  const b = busy(runOf(r), CORES, now);
  return b ? t("占满 {n} 个核心 {m} 分钟了", { n: b.cores, m: b.minutes }) : "";
}

const W = 300;
const partsOf = (key: string | undefined, m: Measure, from: number, to: number, count: number) =>
  (key ? history.of(key) : []).filter((x) => (x.to ?? to) > from).flatMap((run) => thin(run, m, from, to, (to - from) / count).map((p) => ({ p, live: run.to == null })));
/** The most that any of these services used in that time: the upper end of a scale they share. */
export const mostOf = (keys: string[], m: Measure, from: number, to: number, count = 90) => Math.max(m === "cpu" ? 2 : 1, ...keys.flatMap((k) => partsOf(k, m, from, to, count).flatMap((x) => x.p.map((d) => d.v)))) * 1.05;
/** The readings of one program as a line over that time. `top`: the end of the scale, else its own; `now`: what it uses this moment, where the line ends. */
export function Area({ of, m, id, from, to, top: shared, now, count = 90 }: { of: string | undefined; m: Measure; id: string; from: number; to: number; top?: number; now?: number | null; count?: number }) {
  const parts = partsOf(of, m, from, to, count);
  if (!parts.length) return null;
  const top = shared ?? mostOf([of!], m, from, to, count);
  const at = (d: { t: number; v: number }): [number, number] => [Math.max(0, ((d.t - from) / (to - from)) * W), 100 - (d.v / top) * 100];
  return (
    <svg viewBox={`0 0 ${W} 100`} preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--l)" stopOpacity=".3" />
          <stop offset="1" stopColor="var(--l)" stopOpacity=".02" />
        </linearGradient>
      </defs>
      {parts.map(({ p, live }, i) => {
        const pts = p.map(at);
        if (live && i === parts.length - 1 && to - p[p.length - 1].t < 45_000) {
          const end = pts[pts.length - 1];
          const y = now == null ? end[1] : 100 - (now / top) * 100;
          // (a reading of a moment ago gives way to this one: both would make an upright stroke)
          if (W - end[0] < (W / count) * 0.8) pts.pop();
          pts.push([W, y]);
        }
        if (pts.length < 2) return null;
        const d = smooth(pts);
        return (
          <g key={i} opacity={live ? 1 : 0.45}>
            <path d={`${d}V100H${pts[0][0].toFixed(1)}Z`} fill={`url(#${id})`} stroke="none" />
            <path d={d} vectorEffect="non-scaling-stroke" />
          </g>
        );
      })}
    </svg>
  );
}

/** What everything uses: a block is as large as its share, the line in it is how that came about. One that behaves out of the ordinary stands out. */
export function Use({ list, onOpen }: { list: Runner[]; onOpen: (r: Runner) => void }) {
  const tick = useHistoryTick();
  const { measure, setMeasure } = useLook();
  const [at, setAt] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 900, h: 460 });
  const menu = useMenu(t("服务菜单"));
  useLayoutEffect(() => {
    const el = box.current!;
    const o = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    o.observe(el);
    return () => o.disconnect();
  }, []);
  const to = Date.now();
  // no longer than something has run
  const from = useMemo(() => {
    const first = Math.min(...list.flatMap((r) => (r.s ? history.of(r.s.key).map((x) => x.points[0]?.[0] ?? x.from) : [])), to - 90_000);
    return Math.max(to - KEPT, first);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list, tick]);
  const sum = (m: Measure) => list.reduce((n, r) => n + (valueOf(r, m) ?? 0), 0);
  const odd = (m: Measure) => list.some((r) => oddOf(r, m));
  const sorted = [...list].sort((a, b) => (valueOf(b, measure) ?? 0) - (valueOf(a, measure) ?? 0));
  const one = list.find((r) => r.id === at);
  const laid = blocks(list.map((r) => ({ id: r.id, v: valueOf(r, measure) ?? 0 })), size.w / Math.max(1, size.h));
  const go = (id: string | null) => glide(() => setAt(id));
  useEffect(() => {
    if (!at) return;
    const h = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector('[role="dialog"], [role="menu"]')) return;
      e.preventDefault();
      glide(() => setAt(null));
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [at]);
  const right = (r: Runner) => (r.s ? contextProps((a) => void useStore.getState().withProject(r.s!.key, () => menu.open(a, serviceMenu(r.s!))), () => []).onContextMenu : undefined);
  return (
    <div className="use">
      <div className="fg" role="radiogroup" aria-label={t("看什么")} data-testid="figures">
        {(["mem", "cpu"] as const).map((m) => (
          <button key={m} type="button" role="radio" aria-checked={measure === m} onClick={() => measure !== m && glide(() => setMeasure(m))}>
            <b>{m === "mem" ? bytes(sum(m)) : percent(sum(m))}</b>
            {m === "mem" ? t("内存") : "CPU"}
            {odd(m) && <i className="od" role="img" aria-label={t("有异常")} data-tip={t("有异常")} />}
          </button>
        ))}
      </div>
      <div className="tm" ref={box} data-testid="blocks">
        {one ? (
          <Big r={one} m={measure} from={from} to={to} onClose={() => go(null)} onOpen={() => onOpen(one)} />
        ) : (
          list.map((r) => {
            const b = laid.find((x) => x.id === r.id)!;
            const w = (b.w / 100) * size.w;
            const h = (b.h / 100) * size.h;
            const what = oddOf(r, measure);
            const small = h < 118 || w < 190;
            return (
              <button
                key={r.id}
                type="button"
                data-testid="block"
                data-key={r.id}
                data-vt={r.id}
                data-odd={what ? "" : undefined}
                data-small={small || undefined}
                data-flat={h < 76 || undefined}
                style={{ left: `calc(${b.x}% + 4px)`, top: `calc(${b.y}% + 4px)`, width: `calc(${b.w}% - 8px)`, height: `calc(${b.h}% - 8px)` }}
                onClick={() => go(r.id)}
                onContextMenu={right(r)}
              >
                <Area of={r.s?.key} m={measure} id={`a-${r.id.replace(/\W/g, "_")}`} from={from} to={to} />
                <b>{r.name}</b>
                <span>{what || [r.of, r.port].filter((x) => x != null && x !== "").join(comma())}</span>
                <em>{said(valueOf(r, measure), measure)}</em>
              </button>
            );
          })
        )}
      </div>
      {one && (
        <div className="rest">
          {sorted
            .filter((r) => r !== one)
            .map((r) => (
              <button key={r.id} type="button" data-vt={r.id} data-odd={oddOf(r, measure) ? "" : undefined} onClick={() => go(r.id)} onContextMenu={right(r)}>
                <Area of={r.s?.key} m={measure} id={`r-${r.id.replace(/\W/g, "_")}`} from={from} to={to} />
                <b>{r.name}</b>
                <em>{said(valueOf(r, measure), measure)}</em>
              </button>
            ))}
        </div>
      )}
      {menu.node}
    </div>
  );
}

/** One of them alone, with a scale: what it used at any moment. */
function Big({ r, m, from, to, onClose, onOpen }: { r: Runner; m: Measure; from: number; to: number; onClose: () => void; onOpen: () => void }) {
  const [x, setX] = useState<number | null>(null);
  const kill = useKillConfirm();
  const what = oddOf(r, m);
  const parts = (r.s ? history.of(r.s.key) : []).flatMap((run) => thin(run, m, from, to, (to - from) / 90));
  const top = Math.max(m === "cpu" ? 2 : 1, ...parts.flatMap((p) => p.map((d) => d.v))) * 1.05;
  const step = [0.5, 1, 2, 5, 10, 20, 25, 50].find((s) => top / s <= 5) ?? 50;
  const stepMb = [10, 25, 50, 100, 250, 500, 1024, 2048, 4096, 8192, 16384].find((s) => top / 1048576 / s <= 5) ?? 32768;
  const unit = m === "cpu" ? step : stepMb * 1048576;
  const lines: number[] = [];
  for (let v = unit; v < top * 0.98; v += unit) lines.push(v);
  const at = x == null ? null : from + x * (to - from);
  const v = at == null ? null : onLine(parts, at);
  return (
    <div className="big" data-vt={r.id} data-odd={what ? "" : undefined} data-testid="big">
      <div className="bh">
        <div>
          <h2>{r.name}</h2>
          <p>{what ? <b>{what}</b> : [r.of, r.port].filter((y) => y != null && y !== "").join(comma())}</p>
        </div>
        <em>{said(valueOf(r, m), m)}</em>
        {r.s ? (
          <>
            <button type="button" className="pill" data-testid="to-output" onClick={onOpen}>
              {t("看输出")}
              <ArrowUpRight />
            </button>
            <Actions s={r.s} open={false} />
          </>
        ) : (
          <button type="button" className="pill" onClick={(e) => r.p && kill.ask(e.currentTarget, killTargetOf(r.p))}>
            {t("结束")}
          </button>
        )}
        <button type="button" className="ib" aria-label={t("关闭")} data-kbd="Esc" data-tip={t("关闭")} onClick={onClose}>
          <X />
        </button>
      </div>
      {parts.length ? (
        <>
          <div
            className="gr"
            onPointerMove={(e) => {
              const b = e.currentTarget.getBoundingClientRect();
              setX(Math.max(0, Math.min(1, (e.clientX - b.left) / b.width)));
            }}
            onPointerLeave={() => setX(null)}
          >
            {lines.map((y) => (
              <i key={y} style={{ bottom: `${(y / top) * 100}%` }}>
                <span>{said(y, m)}</span>
              </i>
            ))}
            <Area of={r.s?.key} m={m} id="a-big" from={from} to={to} />
            {at != null && (
              <div className="hv" data-left={x! > 0.75 || undefined} style={{ left: `${x! * 100}%` }}>
                <span>
                  {formatClock(at).slice(0, 5)}　{v == null ? t("没有运行") : said(v, m)}
                </span>
              </div>
            )}
          </div>
          <div className="axx">
            {ticks(from, to, (to - from) / 6)
              .map((y) => [y, ((y - from) / (to - from)) * 100] as const)
              .filter(([, p]) => p > 3 && p < 95)
              .map(([y, p]) => (
                <span key={y} style={{ left: `${p}%` }}>
                  {formatClock(y).slice(0, 5)}
                </span>
              ))}
          </div>
        </>
      ) : (
        <p className="nothing">{t("它不是 Kovra 里的服务，没有以前的用量")}</p>
      )}
      {kill.node}
    </div>
  );
}
