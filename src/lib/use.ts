/** What the running programs use: blocks by size, and which of them behave out of the ordinary. No DOM (the logic tests read it). */
import type { Point, Run } from "./plot";

export interface Block {
  id: string;
  /** percent of the whole */
  x: number;
  y: number;
  w: number;
  h: number;
}
/** Blocks whose areas are as the values, wide rather than tall (there are words in them). `shape`: width / height of the whole. Nothing gets smaller than what can be pressed. */
export function blocks(list: { id: string; v: number }[], shape: number): Block[] {
  const all = list.reduce((n, x) => n + Math.max(0, x.v), 0) || 1;
  const least = Math.min(0.062, 0.6 / Math.max(1, list.length));
  const cells = list.map((x) => ({ id: x.id, v: Math.max(x.v / all, least) })).sort((a, b) => b.v - a.v);
  const out: Block[] = [];
  const cut = (l: typeof cells, x: number, y: number, w: number, h: number) => {
    if (!l.length) return;
    if (l.length === 1) return void out.push({ id: l[0].id, x, y, w, h });
    const sum = l.reduce((n, c) => n + c.v, 0);
    let part = 0;
    let k = 0;
    while (k < l.length - 1 && (!k || part + l[k].v / 2 <= sum / 2)) part += l[k++].v;
    const f = part / sum;
    if (w * shape * 0.62 > h) {
      cut(l.slice(0, k), x, y, w * f, h);
      cut(l.slice(k), x + w * f, y, w * (1 - f), h);
    } else {
      cut(l.slice(0, k), x, y, w, h * f);
      cut(l.slice(k), x, y + h * f, w, h * (1 - f));
    }
  };
  cut(cells, 0, 0, 100, 100);
  return out;
}

const MIN = 60_000;
const MB = 1048576;
const mean = (p: Point[], i: 1 | 2) => p.reduce((n, x) => n + (x[i] ?? 0), 0) / p.length;

/**
 * It takes more and more memory: at least half as much again and 200 MB within the last half hour, and still growing. How it fills up in its
 * first minutes does not count.
 */
export function growing(run: Run | undefined, now: number): { minutes: number; bytes: number } | null {
  if (!run || run.to != null) return null;
  const from = Math.max(now - 30 * MIN, run.from + 3 * MIN);
  const inside = run.points.filter((p) => p[0] >= from);
  if (inside.length < 24 || now - inside[0][0] < 4 * MIN) return null;
  const part = (a: number, b: number) => inside.filter((p) => p[0] >= now - a && p[0] <= now - b);
  const [late, before] = [part(MIN, 0), part(6 * MIN, 5 * MIN)];
  if (!late.length) return null;
  const first = mean(inside.filter((p) => p[0] < inside[0][0] + 2 * MIN), 2);
  const end = mean(late, 2);
  if (end - first < Math.max(200 * MB, first / 2)) return null;
  if (before.length && end < mean(before, 2) * 1.02) return null;
  return { minutes: Math.round((now - inside[0][0]) / MIN), bytes: end - first };
}

/** It keeps at least one core busy and has for five minutes. `cores`: of this computer (the readings are parts of all of them). */
export function busy(run: Run | undefined, cores: number, now: number): { cores: number; minutes: number } | null {
  if (!run || run.to != null || !cores) return null;
  const full = 100 / cores;
  let since = now;
  let sum = 0;
  let n = 0;
  for (let i = run.points.length - 1; i >= 0; i--) {
    const [at, cpu] = run.points[i];
    if (cpu == null || cpu < full * 0.9) break;
    since = at;
    sum += cpu;
    n++;
  }
  if (now - since < 5 * MIN) return null;
  return { cores: Math.max(1, Math.round(sum / n / full)), minutes: Math.floor((now - since) / MIN) };
}
