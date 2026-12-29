import { formatClock } from "../../lib/format";
import { history } from "../../lib/history";
import { t } from "../../lib/i18n";
import { eventsOf, type Measure, onLine, type RunEvent, said, thin } from "../../lib/plot";
import type { ServiceInfo } from "../../lib/types";
import { isUp, type Lane, usageNow } from "./data";
import { Area, mostOf, oddOf } from "./Use";

const DOTS = 60;
const HALF_HOUR = 30 * 60_000;

/** What the pictures of the list have in common: one time and one scale, so that they can be compared. */
export interface Scale {
  from: number;
  to: number;
  mem: number;
  cpu: number;
  /** the moment the pointer is on, in all of them; null: now */
  at: number | null;
}
/** The last half hour, or as long as anything has run. `x`: where the pointer is, from 0 to 1. */
export function scaleOf(lanes: Lane[], x: number | null): Scale {
  const to = Date.now();
  const from = Math.max(to - HALF_HOUR, Math.min(to - 3 * 60_000, ...lanes.flatMap((l) => history.of(l.s.key).map((r) => r.points[0]?.[0] ?? r.from))));
  const top = (m: Measure) => Math.max(mostOf(lanes.map((l) => l.s.key), m, from, to, DOTS), ...lanes.map((l) => (usageNow(l.s)[m] ?? 0) * 1.05));
  return { from, to, mem: top("mem"), cpu: top("cpu"), at: x == null || x > 0.995 ? null : from + x * (to - from) };
}

/** What it used at the moment that is looked at; null when it did not run then. */
export function usedAt(s: ServiceInfo, m: Measure, { from, to, at }: Scale): number | null {
  const now = usageNow(s)[m];
  if (at == null) return now;
  const runs = history.of(s.key);
  const parts = runs.flatMap((r) => thin(r, m, from, to, (to - from) / DOTS));
  const live = runs[runs.length - 1]?.to == null ? parts[parts.length - 1] : undefined;
  return live?.length && at > live[live.length - 1].t ? now : onLine(parts, at);
}

const says = (e: RunEvent) => {
  const time = formatClock(e.t).slice(0, 5);
  return e.kind === "crashed" ? t("{time} 崩溃", { time }) : e.kind === "stopped" ? t("{time} 停止", { time }) : e.kind === "restarted" ? t("{time} 重启", { time }) : t("{time} 启动", { time });
};

/** What one service uses, and how that came about. The line breaks where it did not run; a dot is a crash. */
export function Usage({ s, m, scale, onAt }: { s: ServiceInfo; m: Measure; scale: Scale; onAt: (x: number | null) => void }) {
  const { from, to, at } = scale;
  const top = scale[m];
  const v = usedAt(s, m, scale);
  const place = (time: number) => ((time - from) / (to - from)) * 100;
  const events = eventsOf(history.of(s.key), from, to);
  const near = at == null ? undefined : events.filter((e) => Math.abs(e.t - at) < (to - from) * 0.018).sort((a, b) => Math.abs(a.t - at) - Math.abs(b.t - at))[0];
  const what = at == null && isUp(s) ? oddOf({ id: s.key, name: "", of: "", port: null, s }, m) : "";
  return (
    <span className="use-of" data-odd={what ? "" : undefined} data-testid={`usage-${m}`}>
      <b data-tip={what || undefined}>
        {v != null && said(v, m)}
        {near ? <small data-bad={near.kind === "crashed" || undefined}>{says(near)}</small> : at != null && v == null ? <small>{t("没有运行")}</small> : what ? <small>{m === "mem" ? t("一直在涨") : t("一直很忙")}</small> : null}
      </b>
      <span
        className="ln"
        aria-hidden="true"
        onPointerMove={(e) => {
          const b = e.currentTarget.getBoundingClientRect();
          onAt(Math.max(0, Math.min(1, Math.round(((e.clientX - b.left) / b.width) * 200) / 200)));
        }}
        onPointerLeave={() => onAt(null)}
      >
        <Area of={s.key} m={m} id={`l-${m}-${s.key.replace(/\W/g, "_")}`} from={from} to={to} top={top} now={usageNow(s)[m]} count={DOTS} />
        {events.map((e) => e.kind === "crashed" && <i key={e.t} className="crash" style={{ left: `${place(e.t)}%`, top: `${100 - Math.min(1, (e[m] ?? 0) / top) * 100}%` }} />)}
        {at != null && <u style={{ left: `${place(at)}%` }} />}
        {v != null && <i style={{ left: `${at == null ? 100 : place(at)}%`, top: `${100 - Math.min(1, v / top) * 100}%` }} />}
      </span>
    </span>
  );
}

/** The heads of the two columns: what all of them use together, at the same moment. */
export function Totals({ lanes, scale }: { lanes: Lane[]; scale: Scale }) {
  const up = lanes.filter((l) => isUp(l.s));
  return (["mem", "cpu"] as const).map((m) => (
    <span key={m} data-testid={`total-${m}`}>
      {m === "mem" ? t("内存") : "CPU"}
      {up.length > 1 && <b data-tip={t("{n} 个服务一共", { n: up.length })}>{said(lanes.reduce((n, l) => n + (usedAt(l.s, m, scale) ?? 0), 0), m)}</b>}
      {m === "mem" && scale.at != null && <time>{formatClock(scale.at).slice(0, 5)}</time>}
    </span>
  ));
}
