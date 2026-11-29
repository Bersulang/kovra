import type { EnvStatus, ServiceInfo, ServiceRuntime, ServiceStatus, SingleReason } from "./types";
import { colon, labels, sentences, t } from "./i18n.ts";

export const SERVICE_STATUS_LABEL: Record<ServiceStatus, string> = labels({
  not_started: "未启动",
  starting: "启动中",
  running: "运行中",
  stopped: "已停止",
  crashed: "已崩溃",
  external: "外部运行中",
});

export const ENV_STATUS_LABEL: Record<EnvStatus, string> = labels({
  stopped: "全部停止§状态",
  partial: "部分运行",
  running: "全部运行",
  crashed: "有异常",
});

export const isActive = (s: ServiceStatus) => s === "starting" || s === "running";

/** Same rule as the Rust side (`aggregate_status`). Only the environment's own services count. */
export function aggregateStatus(own: ServiceRuntime[]): EnvStatus {
  if (own.some((r) => r.status === "crashed" || r.blocked_by)) return "crashed";
  if (own.every((r) => r.status === "not_started" || r.status === "stopped")) return "stopped";
  // a service that an external process runs counts as running
  if (own.every((r) => r.status === "running" || r.status === "external")) return "running";
  return "partial";
}

/** Label used in messages (toasts, the crash banner): the name of the list, `api` or `api · worker`. */
export function serviceLabel(s: ServiceInfo, all: ServiceInfo[]): string {
  return displayName(s, all);
}

export const SINGLE_LABEL = () => t("共用主环境");

/** The three parts of the explanation shown wherever the "共用主环境" tag appears. */
export function singleExplain(r: SingleReason, basis?: string | null): { basis: string; consequence: string; fix: string } {
  return {
    basis: basis?.trim() || (r === "port_fixed" ? t("端口固定，无法从外部切换端口") : t("已设为「固定端口（单实例）」")),
    consequence: t("所有环境共用主环境里的这一份，其他环境不会重复启动"),
    fix: r === "port_fixed" ? t("可在启动命令里写 {{port}}，或在项目配置文件中指定 port_env 以支持多环境并行") : t("在服务设置里改为「自动分配端口」即可支持多环境并行"),
  };
}

/** One-sentence form of [singleExplain] (hover text). */
export function singleReasonText(r: SingleReason, basis?: string | null): string {
  const e = singleExplain(r, basis);
  return `${SINGLE_LABEL()}${colon()}${sentences([e.basis, e.consequence, e.fix])}`;
}

const FRONTEND_RE = /(?:^|[-_./])(front(?:end)?|web|ui|client|admin|console|app)(?:$|[-_./])/i;

/**
 * The service that "open frontend" should point at: the first one whose launch preset is a frontend one (Vite, Next ...);
 * only a service without a known category (a hand-written command) is guessed from its name.
 */
export function frontendService(services: ServiceInfo[]): ServiceInfo | undefined {
  const withUrl = services.filter((s) => s.url);
  return (
    withUrl.find((s) => s.category === "frontend") ??
    withUrl.find((s) => !s.category && (FRONTEND_RE.test(s.service) || FRONTEND_RE.test(s.repo))) ??
    withUrl[withUrl.length - 1]
  );
}

/** Ports of the environment's services as "8001" or "5183–8011". */
export function portRange(services: ServiceInfo[]): string | null {
  const ports = services.filter((s) => s.port).map((s) => s.port as number);
  if (!ports.length) return null;
  const lo = Math.min(...ports);
  const hi = Math.max(...ports);
  return lo === hi ? `${lo}` : `${lo}–${hi}`;
}

/** Repos the environment has a worktree of. */
export function ownRepos(env: { members: { repo: string; worktree: string | null }[] }): string[] {
  return env.members.filter((m) => m.worktree).map((m) => m.repo);
}

/** Repos that are not in the environment (no worktree of them). */
export function absentRepos(env: { members: { repo: string; worktree: string | null }[] }): string[] {
  return env.members.filter((m) => !m.worktree).map((m) => m.repo);
}

const SEP = /[_\-. ]/;

/** Longest prefix of `a` and `b` that ends at a separator (`acme_shop_`), or "". */
function sharedPrefix(a: string, b: string): string {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let cut = i;
  while (cut > 0 && !SEP.test(a[cut - 1])) cut--;
  return a.slice(0, cut);
}

/**
 * The prefix that repository names have in common: of the prefixes that end at a separator and
 * are shared by at least two repositories, the one that most repositories have (the longest on a tie). "" when there is none.
 */
export function commonPrefix(repos: string[]): string {
  const names = [...new Set(repos)];
  let best = "";
  let bestCount = 1;
  for (let i = 0; i < names.length; i++)
    for (let j = i + 1; j < names.length; j++) {
      const p = sharedPrefix(names[i], names[j]);
      if (p.length < 3) continue;
      const count = names.filter((n) => n.startsWith(p)).length;
      if (count > bestCount || (count === bestCount && p.length > best.length)) {
        best = p;
        bestCount = count;
      }
    }
  return best;
}

/** A repository's name without the prefix the repositories share, unless too little is left (fewer than 3 characters). */
export function shortRepo(repo: string, prefix: string): string {
  return prefix && repo.startsWith(prefix) && repo.length - prefix.length >= 3 ? repo.slice(prefix.length) : repo;
}

/** The services of one project (or environment): the repositories in it, for [commonPrefix]. */
export const reposOf = (all: { repo: string }[]) => all.map((x) => x.repo);

/**
 * The name shown in the list and the toolbar: the repository without the shared prefix (`api`, `web`), and the service
 * after it only when the repository has several (`api · worker`). The hover text is [fullName].
 */
export function displayName(s: { repo: string; service: string }, all: { repo: string; service: string }[]): string {
  const base = shortRepo(s.repo, commonPrefix(reposOf(all)));
  return all.filter((x) => x.repo === s.repo).length > 1 ? `${base} · ${s.service}` : base;
}

/** The whole name (hover text). */
export function fullName(s: { repo: string; service: string }, all: { repo: string; service: string }[]): string {
  return all.filter((x) => x.repo === s.repo).length > 1 ? `${s.repo} · ${s.service}` : s.repo;
}

/** Name of a row in the services table (kept for the places that want the whole name): the repository, plus the service only when it has several. */
export const rowName = fullName;

/** The command the service runs now: the one the user ran by hand, else Kovra's own. */
export const currentCommand = (s: Pick<ServiceInfo, "custom_command" | "default_command">) => s.custom_command ?? s.default_command;
/** The command as the UI shows it: without the port arguments Kovra adds (a command typed by hand stays as typed). */
export const shownCommand = (s: Pick<ServiceInfo, "custom_command" | "shown_command">) => s.custom_command ?? s.shown_command;

/** "未启动" / "启动中" / "运行中" / "已停止" / "已退出（1）" / "已崩溃": the words next to the address. */
export function stateWord(s: Pick<ServiceInfo, "status" | "exit_code">): string {
  if (s.status === "stopped" && s.exit_code != null) return t("已退出（{exit_code}）", { exit_code: s.exit_code });
  return SERVICE_STATUS_LABEL[s.status];
}

// ---- the sidebar and the cards ---------------------------------------------------------------------------

const SHELL_SHORT: Record<string, string> = { pwsh: "pwsh", powershell: "powershell", cmd: "cmd", "git-bash": "bash" };

/** The short name of a shell in the tab of a terminal ("pwsh"). */
export const shellShort = (id: string) => SHELL_SHORT[id] ?? id;

/** Names of the tabs of a service's extra terminals, in the order they were opened: the shell's name, with a number from the second of the same name on ("pwsh", "pwsh 2"). */
export function termTitles(bases: string[]): string[] {
  const seen = new Map<string, number>();
  return bases.map((b) => {
    const n = (seen.get(b) ?? 0) + 1;
    seen.set(b, n);
    return n === 1 ? b : `${b} ${n}`;
  });
}

/** "刚刚" / "2 分钟前" / "3 小时前" / "2 天前". */
export function ago(ms: number, now: number): string {
  const s = Math.max(0, Math.floor((now - ms) / 1000));
  if (s < 60) return t("刚刚");
  if (s < 3600) return t("{p0} 分钟前", { p0: Math.floor(s / 60) });
  if (s < 86400) return t("{p0} 小时前", { p0: Math.floor(s / 3600) });
  return t("{p0} 天前", { p0: Math.floor(s / 86400) });
}

/** What a crashed service says in the sidebar and on its card: "退出 1 · 2 分钟前", or "已退出" when the code is unknown (cmd). */
export function crashLine(s: Pick<ServiceInfo, "exit_code" | "exited_at_ms">, now: number): string {
  const when = s.exited_at_ms ? ` · ${ago(s.exited_at_ms, now)}` : "";
  return s.exit_code != null ? t("退出 {exit_code}{when}", { exit_code: s.exit_code, when }) : t("已退出{when}", { when });
}

/** Hours without a leading zero: 2:14:08. */
export function longUptime(fromMs: number, nowMs: number): string {
  const s = Math.max(0, Math.floor((nowMs - fromMs) / 1000));
  const p = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(s / 3600)}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}

/** `run`: starting (a pulsing yellow dot). `ext`: run by an external process (a blue ring). */
export type DotTone = "ok" | "bad" | "warn" | "idle" | "run" | "ext";

/** The dot of a service. `op` is what a click has already set going. */
export function serviceTone(status: ServiceStatus, op?: "starting" | "stopping" | "restarting"): DotTone {
  if (op === "restarting" || (op === "starting" && status !== "running") || (op === "stopping" && (status === "running" || status === "starting"))) return "run";
  if (status === "running") return "ok";
  if (status === "external") return "ext";
  if (status === "crashed") return "bad";
  if (status === "starting") return "run";
  return "idle";
}

type EnvRows = { services: Pick<ServiceInfo, "status" | "blocked_by">[] };

/** The dot of an environment: green all running, pulsing yellow starting, yellow some running, red a crash, hollow not running. */
export function envTone(env: EnvRows, op?: "starting" | "stopping" | "restarting"): DotTone {
  const rows = env.services;
  if (rows.some((s) => s.status === "crashed" || s.blocked_by)) return "bad";
  if (op === "starting" || op === "restarting" || rows.some((s) => s.status === "starting")) return "run";
  const up = (s: { status: ServiceStatus }) => s.status === "running" || s.status === "external";
  if (rows.length && rows.every(up)) return "ok";
  if (rows.some(up)) return "warn";
  return "idle";
}

/** Right side of an environment row: "3/3" running, "启动中", or "未运行". */
export function envMeta(env: EnvRows, op?: "starting" | "stopping" | "restarting"): string {
  const run = env.services.filter((s) => s.status === "running" || s.status === "external").length;
  if (op === "starting" || op === "restarting" || env.services.some((s) => s.status === "starting")) return t("启动中");
  if (run === 0) return t("未运行");
  return `${run}/${env.services.length}`;
}

/** What a click has already set going, shown before the backend says so (optimistic). */
export function shownStatus(status: ServiceStatus, pending?: "starting" | "stopping" | "restarting"): { status: ServiceStatus | "stopping" | "restarting"; label: string } {
  const active = status === "starting" || status === "running";
  if (pending === "stopping" && active) return { status: "stopping", label: t("停止中") };
  if (pending === "restarting") return { status: "restarting", label: t("重启中") };
  if (pending === "starting" && !active) return { status: "starting", label: SERVICE_STATUS_LABEL.starting };
  return { status, label: SERVICE_STATUS_LABEL[status] };
}

/** 00:12 under an hour, 1:05:09 above (the state chip of a service page). */
export function shortUptime(fromMs: number, nowMs: number): string {
  const s = Math.max(0, Math.floor((nowMs - fromMs) / 1000));
  const p = (n: number) => String(n).padStart(2, "0");
  return s < 3600 ? `${p(Math.floor(s / 60))}:${p(s % 60)}` : `${Math.floor(s / 3600)}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
}
