
import type { EnvironmentInfo, ServiceInfo, ServiceStatus } from "./types";

// (not imported from status.ts: the logic tests load this file straight from Node, which wants explicit extensions)
const isActive = (s: ServiceStatus) => s === "starting" || s === "running";

/** The status strip of the process table. */
export type StatusFilter = "all" | "running" | "starting" | "crashed" | "stopped";

export type Bucket = Exclude<StatusFilter, "all">;

export interface ProcRow {
  env: EnvironmentInfo;
  s: ServiceInfo;
}

/**
 * Which counter a process belongs to. Four buckets only (the global status bar counts the same): a process that an external
 * program runs is "stopped" here (Kovra does not run it); one that waits for an upstream is counted with the starting ones.
 */
export function bucketOf(s: Pick<ServiceInfo, "status" | "blocked_by">, op?: "starting" | "stopping" | "restarting"): Bucket {
  if (op === "starting" || op === "restarting") return "starting";
  if (s.status === "crashed" || s.blocked_by) return "crashed";
  if (s.status === "starting") return "starting";
  if (s.status === "running") return "running";
  return "stopped";
}

export interface Counts {
  all: number;
  running: number;
  starting: number;
  crashed: number;
  stopped: number;
}

export function countRows(rows: { s: ServiceInfo }[], pending: Record<string, "starting" | "stopping" | "restarting"> = {}): Counts {
  const c: Counts = { all: rows.length, running: 0, starting: 0, crashed: 0, stopped: 0 };
  for (const r of rows) c[bucketOf(r.s, pending[r.s.key])]++;
  return c;
}

/** Every process of the given environments, in the order of the environments. */
export function allRows(envs: EnvironmentInfo[]): ProcRow[] {
  return envs.flatMap((env) => env.services.map((s) => ({ env, s })));
}

/** How much an environment needs attention: crashed first, then starting, then the rest (stable inside each step). */
export function attention(rows: { s: ServiceInfo }[], pending: Record<string, "starting" | "stopping" | "restarting"> = {}): 0 | 1 | 2 {
  const b = rows.map((r) => bucketOf(r.s, pending[r.s.key]));
  return b.includes("crashed") ? 0 : b.includes("starting") ? 1 : 2;
}

export interface Group {
  env: EnvironmentInfo;
  rows: ProcRow[];
}

/** The groups of the table: attention first, then the order of the environments; only the processes that pass the status filter. */
export function groupRows(envs: EnvironmentInfo[], filter: StatusFilter, pending: Record<string, "starting" | "stopping" | "restarting"> = {}): Group[] {
  const groups = envs.map((env) => ({ env, rows: env.services.map((s) => ({ env, s })), att: attention(env.services.map((s) => ({ s })), pending) }));
  const order = groups.map((g, i) => ({ g, i })).sort((a, b) => a.g.att - b.g.att || a.i - b.i);
  return order
    .map(({ g }) => ({ env: g.env, rows: g.rows.filter((r) => filter === "all" || bucketOf(r.s, pending[r.s.key]) === filter) }))
    .filter((g) => g.rows.length > 0);
}

/** Default fold state of a group: all stopped or all fine = folded, the others open. A user's choice wins. */
export function defaultCollapsed(rows: { s: ServiceInfo }[]): boolean {
  if (!rows.length) return true;
  const b = rows.map((r) => bucketOf(r.s));
  return b.every((x) => x === "stopped") || b.every((x) => x === "running");
}

export function fmtBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(n / 1024 ** 2))} MB`;
}

/** `1.2% · 96 MB`; a process that does not run (or has no sample yet) shows an em dash. */
export function fmtUsage(s: Pick<ServiceInfo, "status" | "cpu_pct" | "mem_bytes">): string {
  if (!isActive(s.status as ServiceStatus) || (s.cpu_pct == null && s.mem_bytes == null)) return "—";
  const cpu = s.cpu_pct == null ? "—" : `${s.cpu_pct >= 10 ? Math.round(s.cpu_pct) : s.cpu_pct.toFixed(1)}%`;
  return s.mem_bytes == null ? cpu : `${cpu} · ${fmtBytes(s.mem_bytes)}`;
}
