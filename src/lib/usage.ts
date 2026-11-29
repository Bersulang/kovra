/**
 * The recent CPU / memory of each service (the service page's charts): the samples the backend reports with `service-status`
 * (every 2 s while the window is visible), the last 10 minutes of the current run. A new run starts a new history; a run that
 * ended keeps its history until the next one, so what happened before a crash can still be looked at.
 */

export interface Sample {
  /** ms since the epoch */
  t: number;
  /** percent of the whole machine */
  cpu: number | null;
  mem: number | null;
}

export const WINDOW_MS = 10 * 60_000;
const MAX = 400;

const hist = new Map<string, Sample[]>();
let version = 0;
const subs = new Set<() => void>();
const changed = () => {
  version++;
  for (const f of subs) f();
};

export const usage = {
  subscribe(f: () => void) {
    subs.add(f);
    return () => void subs.delete(f);
  },
  getVersion: () => version,
  /** The samples of `key` inside the window (oldest first). */
  of(key: string, now = Date.now()): Sample[] {
    const all = hist.get(key) ?? [];
    const from = now - WINDOW_MS;
    return all[0] && all[0].t >= from ? all : all.filter((s) => s.t >= from);
  },
  record(key: string, cpu: number | null | undefined, mem: number | null | undefined, t = Date.now()) {
    if (cpu == null && mem == null) return;
    const list = hist.get(key) ?? [];
    const last = list[list.length - 1];
    // the same reading again within a second (an event about something else): nothing new
    if (last && t - last.t < 1000 && last.cpu === (cpu ?? null) && last.mem === (mem ?? null)) return;
    list.push({ t, cpu: cpu ?? null, mem: mem ?? null });
    const from = t - WINDOW_MS;
    while (list.length > MAX || (list[0] && list[0].t < from)) list.shift();
    hist.set(key, list);
    changed();
  },
  /** A new run of `key`: the history starts again. */
  startRun(key: string) {
    if (hist.delete(key)) changed();
  },
  /** For the demo backend: a history made up beforehand. */
  seed(key: string, samples: Sample[]) {
    hist.set(key, samples.slice(-MAX));
    changed();
  },
};

export interface Summary {
  now: number | null;
  peak: number | null;
  avg: number | null;
  /** the first reading of the window (memory: how much it grew) */
  first: number | null;
}

export function summarize(samples: Sample[], pick: (s: Sample) => number | null): Summary {
  const v = samples.map(pick).filter((x): x is number => x != null);
  if (!v.length) return { now: null, peak: null, avg: null, first: null };
  return { now: v[v.length - 1], peak: Math.max(...v), avg: v.reduce((a, b) => a + b, 0) / v.length, first: v[0] };
}

/** "2.3%" / "14%": one decimal below 10. */
export const fmtPct = (n: number) => `${n >= 10 ? Math.round(n) : n.toFixed(1)}%`;
