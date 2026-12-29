// The port that is shown is the port the program answers on. Kovra gives a program a port; most take it, some have one written into their code
// or configuration. What the backend sees a run listen on (`listening_elsewhere`) wins over what was planned, whoever decided it.
// No runtime imports, so `node --test` can run it directly.

import type { EnvironmentsView, ServiceInfo } from "./types";

/** A run of a service: the port it was given, and the one it has. */
interface Run {
  at: number;
  asked: number;
  port: number;
  seen: boolean;
}
const runs = new Map<string, Run>();

/** What a program did with the port it was given last time, for the time in which nothing runs: `asked` is what is still planned. */
type Learned = Record<string, { asked: number; port: number }>;
const KEY = "kovra.ports";
let learned: Learned | null = null;
const known = (): Learned => {
  if (learned) return learned;
  try {
    learned = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Learned;
  } catch {
    learned = {};
  }
  return learned;
};
function learn(key: string, v: Learned[string] | null) {
  const all = known();
  if (JSON.stringify(all[key] ?? null) === JSON.stringify(v)) return;
  if (v) all[key] = v;
  else delete all[key];
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    /* it is learned again at the next run */
  }
}

/** Ports that are opened for debuggers, never for the program itself. */
const DEBUG = new Set([5005, 5678, 9229, 9230]);

/** The one of these ports that is the program's: the one its output names, else the only (or lowest) one that is no helper. */
export function mainPort(ports: number[], said: (port: number) => boolean): number | null {
  const own = ports.filter((p) => !DEBUG.has(p));
  const fixed = own.filter((p) => p < 49152);
  return own.find(said) ?? (fixed.length ? Math.min(...fixed) : own.length === 1 ? own[0] : null);
}

export interface Follow {
  key: string;
  /** the port it was given */
  asked: number;
  port: number;
  /** its output names the port: no doubt about it */
  sure: boolean;
}
/** What the store adds: what a run printed, and what is done once it is clear that a program has a port of its own. */
export const portHooks: { said: (key: string, port: number) => boolean; follow: (f: Follow) => void } = { said: () => false, follow: () => undefined };

const at = (s: ServiceInfo, port: number, planned: number): ServiceInfo => {
  const { planned_port: _, next_port: __, asked_port: ___, ...rest } = s;
  const run = runs.get(s.key);
  return {
    ...rest,
    port,
    url: s.url && s.port !== port ? s.url.replace(`:${s.port}`, `:${port}`) : s.url,
    ...(port !== planned ? { planned_port: planned } : {}),
    ...(run && port !== planned && planned !== run.asked ? { next_port: planned } : {}),
    ...(run && run.asked !== run.port ? { asked_port: run.asked } : {}),
  };
};

function real(s: ServiceInfo): ServiceInfo {
  // (a row that was settled before has its plan in `planned_port`)
  const planned = s.planned_port ?? s.port;
  if (planned == null) return s;
  const past = known()[s.key];
  const own = past?.asked === planned ? past.port : planned;
  if (s.status === "external") {
    runs.delete(s.key);
    const ports = s.external?.ports ?? [];
    const port = !ports.length || ports.includes(planned) ? planned : (mainPort(ports, () => false) ?? planned);
    return at(s, port, planned);
  }
  if ((s.status !== "running" && s.status !== "starting") || s.started_at_ms == null) {
    runs.delete(s.key);
    return at(s, own, planned);
  }
  let run = runs.get(s.key);
  if (run?.at !== s.started_at_ms) {
    run = { at: s.started_at_ms, asked: planned, port: own, seen: false };
    runs.set(s.key, run);
  }
  if (s.status === "running" && !run.seen) {
    const ports = s.listening_elsewhere ?? [];
    if (!ports.length || ports.includes(run.asked)) {
      // it took what it was given
      run.port = run.asked;
      if (past) learn(s.key, null);
    } else {
      const named = (p: number) => portHooks.said(s.key, p);
      const port = mainPort(ports, named);
      if (port != null) {
        run.seen = true;
        run.port = port;
        learn(s.key, { asked: run.asked, port });
        const f = { key: s.key, asked: run.asked, port, sure: named(port) };
        queueMicrotask(() => portHooks.follow(f));
      }
    }
  }
  return at(s, run.port, planned);
}

/** It did open the port it was given after all, only later than the others. */
export function tookIt(key: string) {
  const run = runs.get(key);
  if (run) run.port = run.asked;
  learn(key, null);
}

/** What the program did before says nothing any more: another port was chosen for it. */
export const forgetPort = (key: string) => learn(key, null);

/** The view with the ports as they are. */
export function realPorts(view: EnvironmentsView): EnvironmentsView {
  return { ...view, environments: view.environments.map((e) => ({ ...e, services: e.services.map(real) })) };
}
