/** What the services did in the last two hours, as the backend wrote it down (src-tauri/src/history.rs). */
import { api } from "./api";
import { join, type Run } from "./plot";

export const KEPT = 2 * 60 * 60_000;
const EVERY = 5_000;

let runs = new Map<string, Run[]>();
let version = 0;
let upTo: number | null = null;
const subs = new Set<() => void>();
const NONE: Run[] = [];

export const history = {
  subscribe(f: () => void) {
    subs.add(f);
    return () => void subs.delete(f);
  },
  getVersion: () => version,
  of: (key: string): Run[] => runs.get(key) ?? NONE,
};

let reading = false;
let again = false;
async function read() {
  if (reading) return void (again = true);
  reading = true;
  try {
    const at = Date.now();
    const list = await api.usageHistory(upTo);
    const old = at - KEPT;
    const next = upTo == null ? new Map<string, Run[]>() : new Map(runs);
    for (const { key, runs: fresh } of list) next.set(key, join(next.get(key) ?? [], fresh, old));
    runs = next;
    // (a little overlap: a reading that was being taken while the answer was put together is not lost; `join` keeps each once)
    upTo = at - 2_000;
    version++;
    for (const f of subs) f();
  } catch {
    /* the next look finds it */
  } finally {
    reading = false;
    if (again) {
      again = false;
      void read();
    }
  }
}

let on = false;
export function initHistory() {
  if (on) return;
  on = true;
  void read();
  setInterval(() => document.visibilityState === "visible" && void read(), EVERY);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && void read());
  // a start, a stop and a crash show at once
  const was = new Map<string, string>();
  void api.on("service-status", (ev) => {
    if (was.get(ev.key) === ev.status) return;
    was.set(ev.key, ev.status);
    setTimeout(() => void read(), 60);
  });
  void api.on("external-changed", () => void setTimeout(() => void read(), 60));
}
