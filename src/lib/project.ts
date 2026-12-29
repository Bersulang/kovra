// Logic without UI: adding a project, the new-environment dialog, the service settings form.
// No runtime imports, so `node --test` can run it directly (Node 22.18+ runs TypeScript).

import type { CommandChoice, EffectiveLink, Launcher, LinkMode, NewEnvForm, PortControl, Project, ProjectSettings, Repo, RepoInspection, ServiceDef } from "./types";
import { colon, labels, t } from "./i18n.ts";

export const CUSTOM = "custom";

export const DEFAULT_SETTINGS: ProjectSettings = {
  dir_pattern: "{repo}_{env}",
  branch_pattern: "feature/{env}",
  copy_files: [".env", ".env.*", "application-local.*", "config.local.*", "local.settings.json"],
  auto_prepare: true,
  last_repos: null,
  base_branches: {},
};

// ---- paths and names ------------------------------------------------------------------------

export const samePath = (a: string, b: string) => {
  const n = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return n(a) === n(b);
};

const segments = (p: string) => p.replace(/\\/g, "/").split("/").filter(Boolean);

/** Name of a new project: the repository name, or the folder the repositories share. */
export function autoProjectName(repos: { name: string; path: string }[]): string {
  if (!repos.length) return "";
  let name = repos[0].name;
  if (repos.length > 1) {
    const parents = repos.map((r) => segments(r.path).slice(0, -1));
    const first = parents[0];
    let n = first.length;
    for (const p of parents) {
      let i = 0;
      while (i < n && i < p.length && p[i].toLowerCase() === first[i].toLowerCase()) i++;
      n = i;
    }
    const last = n > 0 ? first[n - 1] : "";
    if (last && !/^[A-Za-z]:$/.test(last)) name = last;
  }
  return name.slice(0, 24);
}

export function uniqueName(name: string, existing: string[]): string {
  const taken = new Set(existing.map((n) => n.trim().toLowerCase()));
  let out = name;
  for (let i = 2; taken.has(out.toLowerCase()); i++) {
    const suffix = ` ${i}`;
    out = name.slice(0, 24 - suffix.length) + suffix;
  }
  return out;
}

export function validateProjectName(name: string, existing: string[]): string | null {
  const text = name.trim();
  if (!text) return t("项目名称不能为空");
  if (text.length > 24) return t("项目名称最长 24 个字符");
  if (existing.some((n) => n.trim().toLowerCase() === text.toLowerCase())) return t("已经有同名的项目");
  return null;
}

// ---- adding a project -----------------------------------------------------------------------

/** What the user picked: a repository, with the result of looking inside it. */
export interface Candidate {
  path: string;
  name: string;
  inspection?: RepoInspection;
  error?: string;
  /** tick in the "选择仓库" list */
  checked: boolean;
}

/** Detection found at least one service to run (from presets or a `.kovra.yaml`). */
export const isRecognised = (ins: RepoInspection) => Object.keys(ins.services).length > 0;

/** Repos whose start method the user has to choose. */
export function unrecognised(items: Candidate[]): Candidate[] {
  return items.filter((c) => c.checked && c.inspection && !isRecognised(c.inspection));
}

/** The user's answer for one unrecognised repository. */
export interface Answer {
  /** a preset id, CUSTOM, "skip" (do not run this repository) or "" (not answered yet) */
  launcher: string;
  cmd: string;
  port: string;
}

export const SKIP = "skip";

export function validateAnswer(a: Answer): string | null {
  if (!a.launcher) return t("请选择启动方式");
  if (a.launcher === SKIP) return null;
  if (a.launcher === CUSTOM) {
    if (!a.cmd.trim()) return t("请填写启动命令");
    if (a.port.trim() && !/^\d+$/.test(a.port.trim())) return t("端口需要是 1–65535 的整数");
    const p = Number(a.port);
    if (a.port.trim() && (p < 1 || p > 65535)) return t("端口需要是 1–65535 的整数");
  }
  return null;
}

/** Service name of a single-service repository: `web` for frontends, `api` for the rest. */
export function defaultServiceName(l: Launcher | undefined): string {
  return l?.category === "frontend" ? "web" : "api";
}

/** The answer that keeps what detection found ("添加服务" lets a recognised repository be changed too). */
export const AUTO = "auto";

/**
 * The repositories to save for the ticked candidates (adding a project, adding repositories to one). `built` is what the backend
 * produced for each chosen preset. A recognised repository keeps its detected services unless the answer names another start
 * method; an unrecognised one needs an answer, and "skip" leaves it out.
 */
export function buildRepos(items: Candidate[], answers: Record<string, Answer>, launchers: Launcher[], built: Record<string, ServiceDef>): Repo[] {
  const repos: Repo[] = [];
  for (const c of items.filter((x) => x.checked && x.inspection)) {
    const ins = c.inspection!;
    const a = answers[c.path];
    let services: Record<string, ServiceDef> = { ...ins.services };
    const override = !!a && !!a.launcher && a.launcher !== AUTO;
    if (!isRecognised(ins) || override) {
      if (!a || !a.launcher || a.launcher === AUTO || a.launcher === SKIP) continue;
      if (a.launcher === CUSTOM) {
        const def: ServiceDef = { launcher: CUSTOM, cmd: a.cmd.trim() };
        if (a.port.trim()) def.port = Number(a.port);
        services = { api: def };
      } else {
        const l = launchers.find((x) => x.id === a.launcher);
        services = { [defaultServiceName(l)]: built[c.path] ?? { launcher: a.launcher } };
      }
    }
    repos.push({ name: (c.name || ins.name).trim(), path: ins.path, services });
  }
  return repos;
}

/** Assemble the project to save. `built` is what the backend produced for the chosen preset. */
export function buildProjectDraft(
  name: string,
  items: Candidate[],
  answers: Record<string, Answer>,
  launchers: Launcher[],
  built: Record<string, ServiceDef>,
): Project {
  return { id: "", name: name.trim(), repos: spreadPorts(buildRepos(items, answers, launchers, built)), settings: { ...DEFAULT_SETTINGS } };
}

/**
 * Services of a new project that have the same port by default (two times 3000) get ports next to each other, so that they can run together.
 * One whose port Kovra cannot hand over keeps it.
 */
export function spreadPorts(repos: Repo[]): Repo[] {
  const movable = (d: ServiceDef) => d.change_port !== false && (!!d.port_env || !!d.cmd?.includes("{{port}}") || (!!d.launcher && d.launcher !== CUSTOM));
  const all = repos.flatMap((r) => Object.values(r.services));
  const used = new Set<number>();
  for (const d of all) if (d.port && !movable(d)) used.add(d.port);
  return repos.map((r) => ({
    ...r,
    services: Object.fromEntries(
      Object.entries(r.services).map(([k, d]) => {
        if (!d.port || !movable(d)) return [k, d];
        let port = d.port;
        while (used.has(port) || (port !== d.port && all.some((o) => o.port === port))) port++;
        used.add(port);
        return [k, port === d.port ? d : { ...d, port }];
      }),
    ),
  }));
}

// ---- adding services to a project ----------------------------

/** A repository name that is free: `shop`, `shop-2`, `shop-3`. */
export function uniqueRepoName(name: string, taken: string[]): string {
  const used = new Set(taken.map((n) => n.trim().toLowerCase()));
  let out = name;
  for (let i = 2; used.has(out.toLowerCase()); i++) out = `${name}-${i}`;
  return out;
}

/**
 * Give the repositories that were just found (`before`: the paths that were in the list already) names that are free: two folders
 * may have the same one. `skip` leaves one as it is. Returns the list and whether a name had to change.
 */
export function nameFound(list: Candidate[], before: Candidate[], project: string[] = [], skip: (c: Candidate) => boolean = () => false): { list: Candidate[]; renamed: boolean } {
  const taken = [...project, ...before.filter((c) => c.checked).map((c) => c.name)];
  const had = new Set(before.map((c) => c.path));
  let renamed = false;
  const out = list.map((c) => {
    if (had.has(c.path) || !c.inspection || skip(c)) return c;
    const name = uniqueRepoName(c.inspection.name, taken);
    if (name !== c.inspection.name) renamed = true;
    taken.push(name);
    return { ...c, name };
  });
  return { list: out, renamed };
}

export function validateRepoName(name: string, taken: string[]): string | null {
  const text = name.trim();
  if (!text) return t("仓库名不能为空");
  if (/[/\\]|::/.test(text)) return t("仓库名不能包含 / \\ ::");
  if (taken.some((n) => n.trim().toLowerCase() === text.toLowerCase())) return t("项目里已经有同名的仓库");
  return null;
}

/** The repository of the project this one already is (the same directory, or another worktree of it), if any. */
export function repoInProject(ins: { path: string; worktrees: { path: string }[] }, repos: { name: string; path: string }[]): string | null {
  const hit = repos.find((r) => samePath(r.path, ins.path) || ins.worktrees.some((w) => samePath(w.path, r.path)));
  return hit?.name ?? null;
}

/** Only letters, digits, `-` and `_` (the backend's rule). */
export function validateServiceName(name: string, taken: string[]): string | null {
  const text = name.trim();
  if (!text) return t("服务名不能为空");
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return t("服务名只能包含字母、数字、- 和 _");
  if (taken.some((n) => n.toLowerCase() === text.toLowerCase())) return t("这个仓库里已经有同名的服务");
  return null;
}

/** The working directory is relative to the repository: no drive, no leading slash, no `..`. Empty is fine. */
export function validateServiceCwd(cwd: string): string | null {
  const text = cwd.trim();
  if (!text) return null;
  if (/^[A-Za-z]:|^[\\/]/.test(text) || text.split(/[\\/]/).includes("..")) return t("要写成仓库里的文件夹（相对仓库的路径），例如 server");
  return null;
}

/** Empty is fine; otherwise 1–65535. */
export function validatePortText(port: string): string | null {
  const text = port.trim();
  if (!text) return null;
  const n = Number(text);
  return /^\d+$/.test(text) && n >= 1 && n <= 65535 ? null : t("端口需要是 1–65535 的整数");
}

/** The service of the project that already has this port (`repo/service`), if any: a warning, not an error. */
export function portTakenBy(repos: Repo[], port: number): string | null {
  for (const r of repos) for (const [n, d] of Object.entries(r.services)) if (d.port === port) return `${r.name}/${n}`;
  return null;
}

/** The ports that several of these services (of one environment) have: only one of them can run at a time. */
export function portClashes<S extends { port: number | null }>(services: S[]): { port: number; services: S[] }[] {
  const by = new Map<number, S[]>();
  for (const s of services) if (s.port != null) by.set(s.port, [...(by.get(s.port) ?? []), s]);
  return [...by].filter(([, l]) => l.length > 1).map(([port, l]) => ({ port, services: l }));
}

export interface NewServiceForm {
  repo: string;
  name: string;
  cmd: string;
  cwd: string;
  port: string;
}

export type NewServiceErrors = Partial<Record<keyof NewServiceForm, string>>;

export function validateNewService(f: NewServiceForm, repos: Repo[]): NewServiceErrors {
  const e: NewServiceErrors = {};
  const repo = repos.find((r) => r.name === f.repo);
  if (!repo) e.repo = t("请选择仓库");
  const nameErr = validateServiceName(f.name, Object.keys(repo?.services ?? {}));
  if (nameErr) e.name = nameErr;
  if (!f.cmd.trim()) e.cmd = t("请选择或填写启动命令");
  const cwdErr = validateServiceCwd(f.cwd);
  if (cwdErr) e.cwd = cwdErr;
  const portErr = validatePortText(f.port);
  if (portErr) e.port = portErr;
  return e;
}

/** The definition a filled-in "在现有仓库里加一个服务" form stands for. */
export function newServiceDef(f: NewServiceForm): ServiceDef {
  const def: ServiceDef = { launcher: CUSTOM, cmd: f.cmd.trim() };
  if (f.cwd.trim()) def.cwd = f.cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (f.port.trim()) def.port = Number(f.port.trim());
  return def;
}

// ---- new environment ------------------------------------------------------------------------

/** "{repo}_{env}" -> "web_682" */
export const renderPattern = (pattern: string, repo: string, env: string) => pattern.split("{repo}").join(repo).split("{env}").join(env);

/** `hidden`: the names of hidden environments, which are taken too. */
export function validateEnvName(name: string, taken: string[], hidden: string[] = []): string | null {
  const n = name.trim();
  if (!n) return t("请填写工作树名");
  if ([...n].length > 40) return t("工作树名最长 40 个字符");
  if (/^[.-]/.test(n) || n.endsWith(".")) return t("工作树名不能以 . 或 - 开头，不能以 . 结尾");
  if (!/^[\p{L}\p{N}._-]+$/u.test(n)) return t("工作树名只能包含字母、数字、中文、- _ .（不能有空格或 / \\ 等符号）");
  const same = (text: string) => text.trim().toLowerCase() === n.toLowerCase();
  if (taken.some(same)) return t("已经有同名的工作树");
  if (hidden.some(same)) return t("已经有同名的工作树，它被隐藏了。可以在项目设置里重新显示它，或者换一个名字");
  return null;
}

export function envPreview(form: NewEnvForm, name: string, repos: string[]): { repo: string; dir: string; branch: string }[] {
  const n = name.trim() || t("<工作树名>");
  return repos.map((r) => ({ repo: r, dir: renderPattern(form.dir_pattern, r, n), branch: renderPattern(form.branch_pattern, r, n) }));
}

// ---- service settings -----------------------------------------------------------------------

/** Who decides the service's port: Kovra assigns one per environment and passes it in, or the program picks it itself. */
export type PortOwner = "kovra" | "program";

export interface ServiceDraft {
  launcher: string;
  cmd: string;
  port: string;
  /** stored as `change_port: false` for "program" */
  owner: PortOwner;
  script: string;
  profile: string;
  env: { k: string; v: string }[];
  /** 「配置文件变动时自动重启」 is on */
  restart: boolean;
  /** the file patterns it watches (only while `restart`) */
  restartPatterns: string[];
  /** the variable the program reads its port from, only when it came with a chosen command (else the stored one stays) */
  portEnv?: string;
}

export function draftFromDef(def: ServiceDef): ServiceDraft {
  return {
    launcher: def.launcher ?? CUSTOM,
    cmd: def.cmd ?? "",
    port: def.port != null ? String(def.port) : "",
    owner: def.change_port === false ? "program" : "kovra",
    script: def.script ?? "",
    profile: def.profile ?? "",
    env: Object.entries(def.env ?? {}).map(([k, v]) => ({ k, v })),
    restart: def.restart_on_change != null,
    restartPatterns: def.restart_on_change ?? [],
  };
}

/** What the form says once a found command is chosen (a preset with its script, or a command that is written out). */
export function draftFromChoice(c: CommandChoice): Partial<ServiceDraft> {
  const launcher = c.def.launcher ?? CUSTOM;
  if (launcher !== CUSTOM) return { launcher, script: c.def.script ?? "", cmd: "" };
  return { launcher, script: "", cmd: c.def.cmd ?? c.cmd, ...(c.def.port_env ? { portEnv: c.def.port_env } : {}) };
}

const ONCE = /^(pre|post)?(build|test|lint|check|format|fmt|type-?check|types|tsc|clean|prepare|setup|install|release|publish|deploy|coverage|e2e|codegen|generate|migrate|seed)(?![a-z])/i;
/** A script that does something and ends (a build, tests) is nothing a service is started with, unless it says that it keeps on. */
export const endsByItself = (script: string) => ONCE.test(script) && !/watch|serve|start|dev/i.test(script);

/** Is this found command the one the form has? */
export function sameCommand(d: Pick<ServiceDraft, "launcher" | "script" | "cmd">, c: CommandChoice): boolean {
  const o = draftFromChoice(c);
  return d.launcher === o.launcher && (d.launcher === CUSTOM ? d.cmd.trim() === o.cmd!.trim() : d.script === o.script);
}

/** What a hand-written command watches when 「配置文件变动时自动重启」 is switched on (`cfgwatch::DOTENV`; presets bring their own list). */
export const GENERIC_RESTART_PATTERNS = [".env", ".env.*"];

/** The patterns the setting starts with for a launch method (empty: the dev server reads its configuration again itself). */
export function restartDefaults(launcher: string, launchers: { id: string; restart_patterns?: string[] }[]): string[] {
  if (launcher === CUSTOM) return GENERIC_RESTART_PATTERNS;
  return launchers.find((l) => l.id === launcher)?.restart_patterns ?? GENERIC_RESTART_PATTERNS;
}

/** Why a file pattern cannot be used (null: it can). Same rules as `cfgwatch::pattern_error`. */
export function restartPatternError(p: string): string | null {
  const s = p.trim().replace(/\\/g, "/");
  if (!s) return null;
  if (s.startsWith("/") || s.includes(":")) return t("“{p}”要写成相对于服务工作目录的路径", { p });
  if (s.includes("**")) return t("“{p}”：不支持 **，请写出具体的子目录", { p });
  const segs = s.split("/");
  if (segs.some((x) => x === "" || x === "." || x === "..")) return t("“{p}”：路径里不能有空段、. 或 ..", { p });
  if (segs.slice(0, -1).some((x) => x.includes("*"))) return t("“{p}”：* 只能用在文件名里", { p });
  return null;
}

/**
 * Apply the form to the stored definition (fields the form does not show — such as `port_env`, `links`, and `wait_for` — are preserved untouched).
 * Who decides the port is the form's own choice: "program" is stored as `change_port: false`, "kovra" removes it.
 */
export function defFromDraft(d: ServiceDraft, base: ServiceDef): ServiceDef {
  const out: ServiceDef = { ...base, launcher: d.launcher };
  if (d.launcher === CUSTOM) out.cmd = d.cmd.trim();
  else delete out.cmd;
  if (d.port.trim()) out.port = Number(d.port);
  else delete out.port;
  if (d.portEnv) out.port_env = d.portEnv;
  if (d.owner === "program") out.change_port = false;
  else delete out.change_port;
  if (d.script) out.script = d.script;
  else delete out.script;
  if (d.profile) out.profile = d.profile;
  else delete out.profile;
  const env: Record<string, string> = {};
  for (const { k, v } of d.env) if (k.trim()) env[k.trim()] = v;
  if (Object.keys(env).length) out.env = env;
  else delete out.env;
  if (d.restart) out.restart_on_change = d.restartPatterns.map((p) => p.trim()).filter(Boolean);
  else delete out.restart_on_change;
  return out;
}

/**
 * What the form changed (`mine` against `from`, what it was filled with), on top of `to`, the definition as it is now: somebody
 * else may have changed it meanwhile (the page's header, the project file). A field changed on both sides is the form's.
 * The launch method and its command are one field; the environment variables are looked at one by one.
 */
export function rebaseDraft(from: ServiceDraft, mine: ServiceDraft, to: ServiceDraft): ServiceDraft {
  const out = { ...to };
  const take = <K extends keyof ServiceDraft>(...keys: K[]) => {
    if (keys.some((k) => JSON.stringify(mine[k]) !== JSON.stringify(from[k]))) for (const k of keys) out[k] = mine[k];
  };
  take("launcher", "cmd");
  take("port");
  take("owner");
  take("script");
  take("profile");
  take("restart", "restartPatterns");
  if (JSON.stringify(mine.env) !== JSON.stringify(from.env)) {
    const was = new Map(from.env.map((x) => [x.k.trim(), x.v]));
    const names = new Set(mine.env.map((x) => x.k.trim()));
    const now = new Map(to.env.map((x) => [x.k, x.v]));
    // the form's rows in their order: untouched ones have today's value (or are gone, when they were removed meanwhile)
    const rows = mine.env.flatMap(({ k, v }) => {
      const n = k.trim();
      if (was.get(n) !== v) return [{ k, v }];
      return now.has(n) ? [{ k, v: now.get(n)! }] : [];
    });
    // and what appeared meanwhile
    out.env = [...rows, ...to.env.filter((x) => !was.has(x.k) && !names.has(x.k))];
  }
  return out;
}

export type ServiceErrors = Partial<Record<"port" | "cmd" | "env" | "restart", string>>;

/** Validation of the service settings form. */
export function validateServiceDraft(d: ServiceDraft): ServiceErrors {
  const e: ServiceErrors = {};
  if (d.port.trim()) {
    const p = Number(d.port);
    if (!/^\d+$/.test(d.port.trim()) || p < 1 || p > 65535) e.port = t("端口需要是 1–65535 的整数");
  }
  if (d.launcher === CUSTOM && !d.cmd.trim()) e.cmd = t("请填写启动命令");
  const names = d.env.map((x) => x.k.trim()).filter(Boolean);
  if (d.env.some((x) => x.k.trim() && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(x.k.trim()))) e.env = t("环境变量名只能包含字母、数字和下划线");
  else if (new Set(names).size !== names.length) e.env = t("环境变量名重复");
  const bad = d.restart ? d.restartPatterns.map(restartPatternError).find(Boolean) : null;
  if (bad) e.restart = bad;
  return e;
}

/** The name of an extra variable edited in the variables table: null when it is fine. `others` are the other extra variables' names. */
export function validateVarName(name: string, others: string[]): string | null {
  const n = name.trim();
  if (!n) return t("变量名不能为空");
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) return t("变量名只能包含字母、数字和下划线");
  if (others.includes(n)) return t("已经有变量 {n}", { n });
  return null;
}

/** The definition with its extra variables replaced (the key is dropped when there are none). */
export function withEnv(def: ServiceDef, env: Record<string, string>): ServiceDef {
  const out: ServiceDef = { ...def };
  if (Object.keys(env).length) out.env = env;
  else delete out.env;
  return out;
}

export const LINK_MODE_LABEL: Record<LinkMode, string> = labels({ replace: "替换", append: "追加" });

/** Mode of a link; links stored without one are "replace". */
export const linkMode = (l: { mode?: LinkMode }): LinkMode => l.mode ?? "replace";

/** What a connection does in an environment, in words (service settings and the variables page). */
export function linkResultText(l: EffectiveLink): { text: string; set: boolean } {
  switch (l.state) {
    case "set":
      return { text: t("设置为 {p0}", { p0: l.value ?? "" }), set: true };
    case "same":
      return { text: t("与项目配置相同，不设置"), set: false };
    case "no_value":
      return { text: t("没有读到项目配置里这个变量的值，不设置（追加需要原来的列表）"), set: false };
    case "not_in_env":
      return { text: t("对方服务不在这个工作树里，不设置，按项目配置去连"), set: false };
    default:
      return { text: t("对方服务没有端口，不设置"), set: false };
  }
}

export function portControlText(pc: PortControl): string {
  switch (pc.kind) {
    case "env":
      return t("程序通过环境变量 {name} 读取端口", { name: pc.name });
    case "arg":
      return t("通过命令行参数传入端口");
    default:
      return t("没有设置端口变量，端口无法从外部指定");
  }
}

/** The warning that the frontend has no recognised connection to the backend. */

// ---- branches ----------------------------------------------------------

/** The last segment of a path (a directory name). */
export const dirName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p;

/** One repository's place in an environment: which directory it runs from and on which branch. */
export interface SourceRow {
  repo: string;
  kind: "main" | "worktree" | "absent";
  /** the directory the code comes from (null when the repository is not in the environment) */
  path: string | null;
  /** its directory name; "主目录" is the label used for `kind === "main"` */
  dir: string;
  branch: string | null;
  /** only for a directory of its own: the switch target */
  switchable: boolean;
  /** Kovra is switching it right now */
  switching: boolean;
  /** the repository's own services that are up (they restart on a switch) */
  running: string[];
}

interface EnvLike {
  is_main: boolean;
  members: { repo: string; worktree: string | null; branch: string | null; leftover?: string | null; switching?: boolean }[];
  services: { repo: string; service: string; branch: string | null; worktree: string; status: string }[];
}

/** One row per repository (the branch column of the services table, the sidebar tags), in repository order. */
export function sourceRows(env: EnvLike): SourceRow[] {
  return env.members.map((m) => {
    const svcs = env.services.filter((s) => s.repo === m.repo);
    const running = svcs.filter((s) => s.status === "starting" || s.status === "running").map((s) => `${m.repo}/${s.service}`);
    if (env.is_main) {
      return { repo: m.repo, kind: "main", path: m.worktree, dir: t("主目录"), branch: m.branch, switchable: !!m.worktree, switching: !!m.switching, running };
    }
    if (!m.worktree) {
      return {
        repo: m.repo,
        kind: "absent",
        path: null,
        dir: m.leftover ? t("没有删干净：{dir}", { dir: dirName(m.leftover) }) : t("不在这个工作树里"),
        branch: null,
        switchable: false,
        switching: false,
        running: [],
      };
    }
    return { repo: m.repo, kind: "worktree", path: m.worktree, dir: dirName(m.worktree), branch: m.branch, switchable: true, switching: !!m.switching, running };
  });
}

/**
 * Second line of a sidebar entry: the branch when every repository of its own is on the same one,
 * else the first repository's branch and how many of the others are elsewhere (`+2`); `all` is the hover text. Repositories
 * that are not in the environment do not count.
 */
export function branchSummary(env: EnvLike): { text: string; more: number; all: string } {
  const own = sourceRows(env).filter((r) => r.kind !== "absent");
  const left = env.members.flatMap((m) => m.leftover ?? []);
  if (!own.length) return { text: left.length ? t("没有删干净") : t("没有工作树"), more: 0, all: left.join("\n") };
  const name = (b: string | null) => b ?? "(detached)";
  const first = name(own[0].branch);
  return { text: first, more: own.filter((r) => name(r.branch) !== first).length, all: own.map((r) => `${r.repo}${colon()}${name(r.branch)}`).join("\n") };
}

/** A few of the checks `git check-ref-format` makes, so that obvious mistakes are caught before asking git. */
export function validateBranchName(name: string, existing: string[]): string | null {
  const n = name.trim();
  if (!n) return t("请填写新分支的名字");
  if (n !== name) return t("分支名开头和结尾不能有空格");
  if (/\s/.test(n)) return t("分支名不能含空格");
  if (/[~^:?*[\\]/.test(n) || n.includes("..") || n.includes("@{") || /[\x00-\x1f\x7f]/.test(n)) return t("分支名不能含 ~ ^ : ? * [ \\ .. @{ 这些字符");
  if (n.startsWith("-") || n.startsWith("/") || n.endsWith("/") || n.endsWith(".") || n.endsWith(".lock") || n.includes("//")) return t("分支名不合法（不能以 - / 开头，不能以 / . .lock 结尾，不能含 //）");
  if (n === "@" || n === "HEAD") return t("分支名不合法");
  if (existing.includes(n)) return t("已经有名为 {n} 的分支，请换一个名字，或直接切换到它", { n });
  return null;
}

/** Case-insensitive substring filter over branch names. */
export function filterBranches<T extends { name: string }>(list: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  return q ? list.filter((b) => b.name.toLowerCase().includes(q)) : list;
}

/** "已在 <目录> 中使用" */
export const usedInText = (label: string) => t("已在 {label} 中使用", { label });

/** Short description of what `git status --porcelain` lists: "2 处（1 个已跟踪文件，1 个未跟踪文件）". */
export function dirtySummary(lines: string[]): string {
  const untracked = lines.filter((l) => l.startsWith("??")).length;
  const tracked = lines.length - untracked;
  if (!lines.length) return t("没有");
  if (!untracked) return t("{linesCount} 处", { linesCount: lines.length });
  if (!tracked) return t("{linesCount} 个未跟踪的新文件", { linesCount: lines.length });
  return t("{linesCount} 处（{tracked} 个已跟踪文件，{untracked} 个未跟踪文件）", { linesCount: lines.length, tracked, untracked });
}
