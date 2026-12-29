/** What the pages of the shell are made of: the projects with their copies (the main directory and the worktrees), and what can be done with a service of any of them. */
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { create } from "zustand";
import { api } from "../../lib/api";
import { spanText } from "../../lib/external";
import { formatClock } from "../../lib/format";
import { history } from "../../lib/history";
import { still } from "../../lib/motion";
import type { Measure, Run } from "../../lib/plot";
import { useShelf } from "../../lib/shelf";
import { displayName } from "../../lib/status";
import { useStore } from "../../lib/store";
import { useTrees } from "../../lib/trees";
import type { EnvironmentInfo, EnvironmentsView, ServiceInfo } from "../../lib/types";
import { lang, t } from "../../lib/i18n";
import { treeTitle } from "../../lib/worktrees";

export const comma = () => (lang() === "en" ? ", " : "，");

const read = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const write = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* it is only not remembered */
  }
};

export interface Lane {
  s: ServiceInfo;
  name: string;
  env: EnvironmentInfo;
}

/** Its name among the others (all from one repository: the repository's name in front of every one would say nothing). */
export function nameOf(s: { repo: string; service: string }, all: { repo: string; service: string }[]): string {
  return all.length > 1 && all.every((x) => x.repo === s.repo) ? s.service : displayName(s, all);
}
/** "shop_web" in the project "shop" is "web": what every name begins with says nothing. */
export function brief(name: string, project: string, others: string[]): string {
  const cut = (n: string) => (project.length > 1 && n.toLowerCase().startsWith(project.toLowerCase()) && /^[-_. /]/.test(n.slice(project.length)) ? n.slice(project.length + 1) : n);
  const own = cut(name);
  return own && others.filter((o) => cut(o) === own).length < 2 ? own : name;
}
/** "主目录", or what a worktree is about. */
export function envTitle(e: Pick<EnvironmentInfo, "is_main" | "name" | "members">): string {
  if (e.is_main) return t("主目录");
  const title = treeTitle(e, useTrees.getState().facts);
  return "in" in title ? t("{dir} 里的改动", { dir: title.in }) : title.text;
}

/** The copies of every project, the open one as it is right now. */
export function useViews(): Record<string, EnvironmentsView> {
  const views = useShelf((s) => s.views);
  const id = useStore((s) => s.projectId);
  const view = useStore((s) => s.view);
  return id && view ? { ...views, [id]: view } : views;
}

/** "运行了 52 分钟" */
export const upFor = (since: number, now: number) => (now - since < 60_000 ? t("刚启动") : t("运行了 {span}", { span: spanText(since, now) }));

/** It runs, whoever started it. */
export const isUp = (s: ServiceInfo) => s.status === "running" || s.status === "starting" || s.status === "external";
/** The services of a copy. In every copy of a project (`view`) a service is called the same, also where it is the only one. */
export function lanesOf(env: EnvironmentInfo, view?: EnvironmentsView | null): Lane[] {
  const main = view?.environments.find((e) => e.is_main)?.services ?? [];
  const all = [...main, ...env.services.filter((s) => !main.some((m) => m.repo === s.repo && m.service === s.service))];
  const project = useStore.getState().projects.find((p) => p.id === env.services[0]?.key.split("::")[0])?.name ?? "";
  const names = all.map((x) => nameOf(x, all));
  return env.services.map((s) => ({ s, env, name: brief(nameOf(s, all), project, names) }));
}
/** What it uses now: Kovra's own reading is the freshest, one of a program from outside is in its history. */
export function usageNow(s: ServiceInfo): { cpu: number | null; mem: number | null } {
  if (!isUp(s)) return { cpu: null, mem: null };
  const runs = history.of(s.key);
  const last = runs[runs.length - 1];
  const p = last && last.to == null ? last.points[last.points.length - 1] : undefined;
  if (s.status === "external") return { cpu: p?.[1] ?? null, mem: p?.[2] ?? null };
  return { cpu: s.cpu_pct ?? p?.[1] ?? null, mem: s.mem_bytes ?? p?.[2] ?? null };
}
export const lastRun = (key: string): Run | undefined => {
  const runs = history.of(key);
  return runs[runs.length - 1];
};

const get = useStore.getState;
export const act = {
  start: (key: string) => void get().withProject(key, () => void get().startService(key)),
  stop: (key: string) => void get().withProject(key, () => void get().stopService(key)),
  restart: (key: string) => void get().withProject(key, () => void get().restartService(key)),
  mend: (key: string) => void get().withProject(key, () => get().setPortFix(key)),
  open: (url: string) => void api.openUrl(url),
  stopTask: (key: string) => void api.stopTask(key),
};

interface Look {
  measure: Measure;
  /** minutes; null: all there is */
  range: number | null;
  /** the page a service was opened from, when that is not its copy */
  from: "procs" | null;
  /** projects whose copies are listed at the side */
  open: Record<string, boolean>;
  /** by project: its services in the order the user has put them */
  order: Record<string, string[]>;
  setFrom: (from: "procs" | null) => void;
  setMeasure: (m: Measure) => void;
  setRange: (n: number | null) => void;
  setOrder: (project: string, names: string[]) => void;
  toggle: (id: string, on?: boolean) => void;
}
/** How the user likes to look at it. */
export const useLook = create<Look>((set, now) => ({
  measure: read("kovra.measure") === "cpu" ? "cpu" : "mem",
  range: [5, 30].find((x) => String(x) === read("kovra.range")) ?? null,
  open: JSON.parse(read("kovra.open") || "{}") as Record<string, boolean>,
  order: JSON.parse(read("kovra.order") || "{}") as Record<string, string[]>,
  from: null,
  setFrom: (from) => set({ from }),
  setMeasure: (measure) => (write("kovra.measure", measure), set({ measure })),
  setRange: (range) => (write("kovra.range", String(range ?? "")), set({ range })),
  setOrder(project, names) {
    const order = { ...now().order };
    if (names.length) order[project] = names;
    else delete order[project];
    write("kovra.order", JSON.stringify(order));
    set({ order });
  },
  toggle(id, on) {
    const open = { ...now().open, [id]: on ?? !now().open[id] };
    write("kovra.open", JSON.stringify(open));
    set({ open });
  },
}));

/** Counts up with every reading, so that what is made from the history is made again. */
export function useHistoryTick(): number {
  const [n, setN] = useState(0);
  useEffect(() => history.subscribe(() => setN((x) => x + 1)), []);
  return n;
}

// ---------------------------------------------------------------------------------------------
// what ran last
// ---------------------------------------------------------------------------------------------

/** key -> when that run began, when it was last seen running */
type Seen = Record<string, [number, number]>;
let seen: Seen | null = null;
const lastSeen = (): Seen => {
  if (!seen)
    try {
      seen = JSON.parse(read("kovra.last") || "{}") as Seen;
    } catch {
      seen = {};
    }
  return seen;
};
/** Remembered beyond the end of Kovra: tomorrow the same ones are wanted again. */
export function noteRunning(views: Record<string, EnvironmentsView>) {
  const up = Object.values(views).flatMap((v) => v.environments.flatMap((e) => e.services.filter(isUp)));
  if (!up.length) return;
  const now = Date.now();
  const next = { ...lastSeen() };
  for (const s of up) next[s.key] = [s.external?.created_at ?? s.started_at_ms ?? next[s.key]?.[0] ?? now, now];
  seen = next;
  write("kovra.last", JSON.stringify(next));
}
/** What still ran when the last of these services stopped, and from when to when. */
export function ranLast(services: ServiceInfo[]): { list: ServiceInfo[]; from: number; to: number } | null {
  const all = lastSeen();
  const known = services.filter((s) => all[s.key] && !s.error);
  if (!known.length) return null;
  const endOf = (s: ServiceInfo) => Math.min(all[s.key][1], lastRun(s.key)?.to ?? Infinity);
  const to = Math.max(...known.map(endOf));
  // (they were stopped together, though one by one)
  const list = known.filter((s) => endOf(s) > to - 60_000);
  return { list, from: Math.min(...list.map((s) => all[s.key][0])), to };
}

/** Starts services of any copies, one copy after the other (the store acts on the open project). */
export async function startAll(services: ServiceInfo[]) {
  const byCopy = new Map<string, ServiceInfo[]>();
  for (const s of services) {
    const k = s.key.split("::").slice(0, 2).join("::");
    byCopy.set(k, [...(byCopy.get(k) ?? []), s]);
  }
  for (const [copy, list] of byCopy) {
    await get().withProject(copy, () => undefined);
    const env = get().view?.environments.find((e) => e.id === copy.split("::")[1]);
    if (!env) continue;
    if (env.services.every((s) => list.some((x) => x.key === s.key))) await get().startEnv(env.id);
    else await Promise.all(list.map((s) => get().startService(s.key)));
  }
}
/** Stops everything that Kovra itself runs. */
export async function stopAll(views: Record<string, EnvironmentsView>) {
  for (const [project, v] of Object.entries(views))
    for (const e of v.environments)
      if (e.services.some((s) => s.status === "running" || s.status === "starting")) {
        await get().withProject(`${project}::${e.id}`, () => undefined);
        await get().stopEnv(e.id);
      }
}

/** What started this one, when that is still known (what started it may be gone since). */
export function starterOf(e: { source: string; name: string }): string | null {
  const gone = /^(?:父进程已退出|Parent exited)(?:\s?[（(](?:原为|was) (.+?)[）)])?$/.exec(e.source);
  // ("Codex 后台命令" is Codex)
  return gone ? (gone[1] ?? null) : e.source.replace(/ (?:后台终端|后台命令|background terminal|background command)$/, "") || e.name;
}
/** In a few words how a service is. */
export function stateOf(s: ServiceInfo): { text: string; bad?: boolean } {
  const st = get();
  const op = st.pending[s.key];
  if (op === "stopping") return { text: t("正在停止") };
  if (op === "restarting") return { text: t("正在重启") };
  if (op === "starting" || s.status === "starting") return { text: s.reason ?? t("正在启动") };
  if (isUp(s)) {
    const since = s.external?.created_at ?? s.started_at_ms;
    return { text: since ? upFor(since, Date.now()) : t("在运行") };
  }
  const held = st.blocked[s.key];
  if (held) return { text: t("端口 {port} 被 {name} 占用", { port: held.port, name: held.process.name }), bad: true };
  const end = lastRun(s.key)?.to ?? s.exited_at_ms ?? null;
  if (s.status === "crashed") return { text: end ? t("{time} 崩溃", { time: hm(end) }) : t("已崩溃"), bad: true };
  if (s.error) return { text: s.error, bad: true };
  return { text: end ? t("{time} 停止", { time: hm(end) }) : t("没有启动") };
}
/** "13:33", with the day when it was not today */
export function hm(ms: number): string {
  const time = formatClock(ms).slice(0, 5);
  const day = new Date(ms);
  return day.toDateString() === new Date().toDateString() ? time : `${day.getMonth() + 1}/${day.getDate()} ${time}`;
}

/** Changes the page while everything with a `data-vt` (one name on both sides) goes from its old place to its new one. */
export function glide(change: () => void) {
  const doc = document as Document & { startViewTransition?: (f: () => void) => { finished: Promise<void> } };
  if (still() || !doc.startViewTransition || document.hidden) return change();
  const name = (on: boolean) => {
    for (const el of document.querySelectorAll<HTMLElement>("[data-vt]")) el.style.viewTransitionName = on ? `vt-${el.dataset.vt!.replace(/[^\w-]/g, "_")}` : "";
  };
  const root = document.documentElement;
  name(true);
  root.classList.add("gliding");
  const done = () => {
    root.classList.remove("gliding");
    name(false);
  };
  doc
    .startViewTransition(() => {
      flushSync(change);
      name(true);
    })
    .finished.then(done, done);
}

/**
 * Changes the page while what stands for `key` on both sides (`data-morph`, its `data-part`) goes from its old place to its new one: the pressed
 * row becomes the page, and the page goes back into its row.
 */
export function morph(key: string, change: () => void) {
  const doc = document as Document & { startViewTransition?: (f: () => void) => { finished: Promise<void> } };
  if (still() || !doc.startViewTransition || document.hidden) return change();
  const root = document.documentElement;
  const name = (on: boolean) => {
    const used = new Set<string>();
    for (const el of document.querySelectorAll<HTMLElement>("[data-morph]")) {
      const part = el.dataset.part ?? "";
      el.style.viewTransitionName = on && el.dataset.morph === key && !used.has(part) ? part : "";
      used.add(el.dataset.morph === key ? part : "");
    }
  };
  name(true);
  root.classList.add("morphing");
  const done = () => {
    root.classList.remove("morphing");
    name(false);
  };
  doc
    .startViewTransition(() => {
      name(false);
      flushSync(change);
      name(true);
    })
    .finished.then(done, done);
}
