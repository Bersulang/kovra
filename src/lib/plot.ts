/** The curves of the process page as plain numbers and paths: no DOM and no store (the logic tests read it). */

/** ms since the epoch, percent of the whole machine (null: not known), bytes */
export type Point = [number, number | null, number];
export interface Run {
  from: number;
  /** null: it is running */
  to: number | null;
  end: "stopped" | "crashed" | null;
  code: number | null;
  /** the process that Kovra did not start */
  pid: number | null;
  points: Point[];
  errors: number[];
}
export type Measure = "cpu" | "mem";
export interface Dot {
  t: number;
  v: number;
}

/** the backend reads every 5 s; after a longer silence than this (the computer slept) the line breaks */
const SILENCE = 40_000;
export const EVERY = 5_000;

const valueOf = (p: Point, m: Measure) => (m === "cpu" ? p[1] : p[2]);

/**
 * The readings of a run between `from` and `to`, averaged so that no two are closer than `step` ms. The averages stand at fixed times: as the
 * window moves on, what was drawn keeps its shape.
 */
export function thin(run: Run, m: Measure, from: number, to: number, step: number): Dot[][] {
  const size = Math.max(EVERY, step);
  const out: Dot[][] = [];
  let part: Dot[] = [];
  let at = -1;
  let sum = 0;
  let n = 0;
  let last = 0;
  const flush = () => {
    if (n) part.push({ t: Math.min(last, (at + 1) * size), v: sum / n });
    sum = n = 0;
  };
  for (const p of run.points) {
    if (p[0] < from - size || p[0] > to) continue;
    const v = valueOf(p, m);
    if (v == null) continue;
    if (last && p[0] - last > Math.max(SILENCE, size * 2)) {
      flush();
      if (part.length) out.push(part);
      part = [];
    }
    const k = Math.floor(p[0] / size);
    if (k !== at) flush();
    at = k;
    sum += v;
    n++;
    last = p[0];
  }
  flush();
  if (part.length) out.push(part);
  return out;
}

/** A line through the points that never swings past them. */
export function smooth(pts: [number, number][]): string {
  let d = "";
  pts.forEach(([x, y], i) => {
    if (!i) return void (d = `M${x.toFixed(1)} ${y.toFixed(1)}`);
    const [a, b] = pts[i - 1];
    const m = ((a + x) / 2).toFixed(1);
    d += `C${m} ${b.toFixed(1)} ${m} ${y.toFixed(1)} ${x.toFixed(1)} ${y.toFixed(1)}`;
  });
  return d;
}

const MB = 1048576;
/** The upper end of the common scale: a round number that `max` fits under. */
export function topOf(max: number, m: Measure): number {
  if (m === "cpu") return [2, 5, 10, 20, 30, 50, 75].find((x) => x >= max) ?? 100;
  const steps = [50, 100, 200, 400, 600, 800, 1024, 2048, 3072, 4096, 6144, 8192, 12288, 16384, 24576, 32768, 65536];
  return (steps.find((x) => x * MB >= max) ?? Math.ceil(max / MB / 65536) * 65536) * MB;
}
export function bytes(n: number): string {
  const mb = n / MB;
  if (mb < 1000) return `${Math.round(mb)} MB`;
  const gb = mb / 1024;
  return `${gb >= 10 || Number.isInteger(gb) ? Math.round(gb) : gb.toFixed(1)} GB`;
}
export const percent = (n: number) => `${n >= 10 ? Math.round(n) : n.toFixed(1)}%`;
export const said = (v: number | null | undefined, m: Measure) => (v == null ? "" : m === "cpu" ? percent(v) : bytes(v));

/** Round times of day for the axis, at least `gap` ms apart. */
export function ticks(from: number, to: number, gap: number): number[] {
  const min = 60_000;
  const step = [min, 2 * min, 5 * min, 10 * min, 15 * min, 20 * min, 30 * min, 60 * min].find((s) => s >= gap) ?? 120 * min;
  // (round in the time of this place, also where it is half an hour off)
  const off = new Date(to).getTimezoneOffset() * min;
  const out: number[] = [];
  for (let x = Math.ceil((from - off) / step) * step + off; x <= to; x += step) out.push(x);
  return out;
}

/** `fresh` (what came since the last look) joined to what is known. */
export function join(known: Run[], fresh: Run[], old: number): Run[] {
  const out = [...known];
  for (const f of fresh) {
    const i = out.findIndex((r) => r.from === f.from && r.pid === f.pid);
    if (i < 0) {
      out.push(f);
      continue;
    }
    const k = out[i];
    const last = k.points[k.points.length - 1]?.[0] ?? 0;
    const lastErr = k.errors[k.errors.length - 1] ?? 0;
    out[i] = { ...f, points: [...k.points, ...f.points.filter((p) => p[0] > last)], errors: [...k.errors, ...f.errors.filter((e) => e > lastErr)] };
  }
  return out
    .filter((r) => r.to == null || r.to >= old)
    .map((r) => (r.points[0]?.[0] < old ? { ...r, points: r.points.filter((p) => p[0] >= old) } : r))
    .sort((a, b) => a.from - b.from);
}

/** The value of the drawn line at `at`: between two points it goes the way `smooth` draws it. */
export function onLine(parts: Dot[][], at: number): number | null {
  for (const g of parts) {
    if (!g.length || at < g[0].t || at > g[g.length - 1].t) continue;
    let i = 1;
    while (i < g.length && g[i].t < at) i++;
    if (i >= g.length) return g[g.length - 1].v;
    const a = g[i - 1];
    const b = g[i];
    const x = (at - a.t) / (b.t - a.t || 1);
    let lo = 0;
    let hi = 1;
    for (let k = 0; k < 14; k++) {
      const u = (lo + hi) / 2;
      if (1.5 * u * (1 - u) + u ** 3 < x) lo = u;
      else hi = u;
    }
    const e = lo * lo * (3 - 2 * lo);
    return a.v + (b.v - a.v) * e;
  }
  return null;
}

/** One thing of the stack: its readings, and where it lies on what is under it. */
export interface Layer {
  parts: Dot[][];
  shapes: { t: number; lo: number; hi: number }[][];
}
/** The value between two readings; null outside. */
function between(parts: Dot[][], at: number): number | null {
  for (const g of parts) {
    if (!g.length || at < g[0].t || at > g[g.length - 1].t) continue;
    let lo = 0;
    let hi = g.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (g[mid].t <= at) lo = mid;
      else hi = mid;
    }
    const [a, b] = [g[lo], g[hi]];
    return b.t === a.t ? b.v : a.v + ((b.v - a.v) * (at - a.t)) / (b.t - a.t);
  }
  return null;
}
/**
 * Lays the bands on each other, the first at the bottom. `list`: for each band the readings of each of its services. A band has a shape only
 * while one of them runs, so a start and a stop are upright edges.
 */
export function stack(list: Dot[][][][], from: number, to: number, step: number): { layers: Layer[]; max: number } {
  const size = Math.max(EVERY, step);
  const at = new Set<number>([from, to]);
  for (let x = Math.ceil(from / size) * size; x < to; x += size) at.add(x);
  for (const g of list.flat(2))
    if (g.length)
      for (const x of [g[0].t - 1, g[0].t, g[g.length - 1].t, g[g.length - 1].t + 1]) if (x >= from && x <= to) at.add(x);
  const ts = [...at].sort((a, b) => a - b);
  let base = ts.map(() => 0);
  const layers = list.map((services) => {
    const values = ts.map((x) => services.reduce<number | null>((sum, parts) => {
      const v = between(parts, x);
      return v == null ? sum : (sum ?? 0) + v;
    }, null));
    const shapes: Layer["shapes"] = [];
    const next = [...base];
    values.forEach((v, i) => {
      if (v == null) return;
      if (i === 0 || values[i - 1] == null) shapes.push([]);
      next[i] = base[i] + v;
      shapes[shapes.length - 1].push({ t: ts[i], lo: base[i], hi: next[i] });
    });
    base = next;
    const whole = ts.map((x, i) => ({ t: x, v: values[i] })).reduce<Dot[][]>((out, p, i) => {
      if (p.v == null) return out;
      if (i === 0 || values[i - 1] == null) out.push([]);
      out[out.length - 1].push({ t: p.t, v: p.v });
      return out;
    }, []);
    return { parts: whole, shapes };
  });
  return { layers, max: Math.max(0, ...base) };
}

/** Something that happened to a service: where, and what it used then. */
export interface RunEvent {
  t: number;
  kind: "started" | "restarted" | "stopped" | "crashed";
  cpu: number | null;
  mem: number | null;
}
/** What happened between `from` and `to`. A start right after an end is a restart, and that end is no stop of its own. */
export function eventsOf(runs: Run[], from: number, to: number): RunEvent[] {
  const out: RunEvent[] = [];
  runs.forEach((r, i) => {
    const again = i > 0 && runs[i - 1].to != null && r.from - runs[i - 1].to! < 15_000;
    out.push({ t: r.from, kind: again ? "restarted" : "started", cpu: r.points[0]?.[1] ?? null, mem: r.points[0]?.[2] ?? null });
    if (r.to == null) return;
    const next = runs[i + 1];
    if (r.end !== "crashed" && next && next.from - r.to < 15_000) return;
    const last = r.points[r.points.length - 1];
    out.push({ t: r.to, kind: r.end === "crashed" ? "crashed" : "stopped", cpu: last?.[1] ?? null, mem: last?.[2] ?? null });
  });
  return out.filter((e) => e.t >= from && e.t <= to);
}
