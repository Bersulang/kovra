// Mock backend used when the page runs outside Tauri (browser, screenshots).
// Scenes via URL: ?ext=1 (three external processes)  ?ext=appear (one of them shows up a moment after start)  ?scene=empty  ?project=notes  ?lines=100000 (log flood)  ?theme=dark  ?platform=windows
//                 ?update=available|none|error|slow (what 设置 → 关于 → 检查更新 finds: v1.0.1 / nothing / a failure / the answer takes 3 s; none by default)  ?updatedelay=ms (the quiet check after start waits ms instead of 8 s)
//                 ?picker=parent|unknown|error (what the folder picker answers in "添加项目")  ?addfail=1 (添加服务 is refused by the backend)
//                 ?cli=none|offpath (设置 → AI 工具: a build without the kovra command line / one whose folder is not on PATH)

import { aggregateStatus } from "./status";
import { platformInfo } from "./format";
import type { Run } from "./plot";
import { usage } from "./usage";
import { mockReadText, mockSaveText } from "./mockgittools";
import type {
  GitLogFilter,
  ShellInfo,
  TermInfo,
  BranchList,
  AffectedService,
  EffectiveLink,
  PortChange,
  PortCheck,
  EffectiveService,
  EnvironmentInfo,
  EnvironmentsView,
  EventMap,
  ExternalBlock,
  ExternalChoice,
  ExternalProc,
  KillItem,
  Launcher,
  LinkMode,
  LogLine,
  NewEnvForm,
  NewEnvRepo,
  OutboundLink,
  PortHolder,
  Project,
  CommandChoice,
  LocalCandidate,
  RepoCandidates,
  RepoFiles,
  RepoFound,
  RepoInspection,
  ServiceDef,
  ServiceInfo,
  ServiceOptions,
  ServiceRuntime,
  Settings,
  StartEnvResult,
  StartServiceResult,
  SingleReason,
  SwitchPreflight,
  SwitchRequest,
  SwitchResult,
  LinkHint,
  Worktree,
  WorktreeOption,
} from "./types";
import type { Backend } from "./api";
import { buildHistory, historyDetail, historyPage, type History } from "./mockgit";
import type { BranchHooks } from "./mockgitbranch";
import { mockGitCancel, mockGitConsole, mockGitConsoleClear, mockGitWork } from "./mockgitwork";
import { ZE } from "./mockl";

const q = new URLSearchParams(typeof window !== "undefined" ? window.location.search : "");
const SCENE = q.get("scene") ?? "default";
const FLOOD = Math.max(0, Number(q.get("lines") ?? 0) || 0);
const MAIN = "main";
// read each time: the demo backend answers in the language of the moment, like the real one
const mainName = () => ZE("主目录", "Main");
// ?backendLink=0: the demo frontend has no recognised connection to the backend (the warning about it)
const BACKEND_LINK = q.get("backendLink") !== "0";
// ?logdemo=1: pay-page's frontend logs emoji lines and a download progress bar that is redrawn in place (a `\r` line)
const LOG_DEMO = q.get("logdemo") === "1";
// ?missing=1: 684-refund's worktrees lack local configuration files the main directory has (the prompt before starting)
const MISSING = q.get("missing") === "1";
// with ?missing=1 the worktrees also lack config-looking files the copy list does not name (offered unticked by 补齐)
const MOCK_EXTRA_LOCAL: Record<string, string[]> = { web: [".npmrc"], "image-api": ["config/secrets.dev.json", "certs/dev.pem"] };
// ?worker=1: image-api runs a second service (a queue worker without a port): the row names then read "image-api · worker"
const WORKER = q.get("worker") === "1";
/** ?autorestart=1: 「配置文件变动时自动重启」 is on for image-api (main: restarted a few minutes ago, and a toast; 684-refund: paused after two quick crashes) */
const AUTO_RESTART = q.get("autorestart") === "1";
// stopping a real process takes a moment: the demo does too, so that "停止中" can be seen
const STOP_MS = 350;
// ?slow=800: reading the environments and the branch list takes that long (to see the skeletons)
const SLOW = Math.max(0, Number(q.get("slow") ?? 0) || 0);
// ?addfail=1: 添加服务 fails in the backend (the error stays in the dialog)
const ADD_FAIL = q.get("addfail") === "1";
// ?outbound=1: the running services send requests: pay-page's frontend to the main environment's image-api although
// pay-page runs its own (a proxy target written into vite.config.ts), 682-login's frontend to the main one it borrows
const OUTBOUND = q.get("outbound") === "1";
// ?gitlog=empty|notrepo|error: what the git graph finds in every repository; ?gitslow=800: its answers take that long; ?gitpage=50: pages of at most 50 commits
const GIT_LOG = q.get("gitlog");
const GIT_SLOW = Math.max(0, Number(q.get("gitslow") ?? 0) || 0);
const GIT_PAGE = Math.max(0, Number(q.get("gitpage") ?? 0) || 0);

// ---- the model (a small mirror of the Rust planner) -----------------------------------------

interface MWorktree {
  path: string;
  branch: string | null;
  /** the commit a detached HEAD is on (a checked out commit; absent: the history's default one) */
  head?: string;
  /** `git status --porcelain` lines */
  dirty?: string[];
  /** local configuration files of the main directory this worktree lacks */
  missing?: string[];
  /** files copied with the 补齐 dialog (no longer offered) */
  copied?: string[];
}
interface MRepo {
  name: string;
  path: string;
  services: Record<string, ServiceDef>;
  worktrees: MWorktree[];
  /** local branches that are checked out nowhere */
  extra?: string[];
  /** remote-tracking branches without a local branch */
  remote?: string[];
  /** git-ignored local files of the main directory */
  localFiles?: string[];
}
interface MEnv {
  /** what is left of a deleted worktree, by repository */
  leftover?: Record<string, string>;
  id: string;
  name: string;
  /** repo -> worktree path (null/absent: the repository is not in this environment) */
  members: Record<string, string | null>;
  hidden?: boolean;
  source: "auto" | "record";
}
interface MProject {
  id: string;
  name: string;
  repos: MRepo[];
  envs: MEnv[];
  ports: Record<string, number>;
  /** ports the user chose: `<env>|<repo/service>` -> port (the main environment included) */
  userPorts: Record<string, number>;
  settings: Project["settings"];
}

const SETTINGS: Project["settings"] = {
  dir_pattern: "{repo}_{env}",
  branch_pattern: "feature/{env}",
  copy_files: [".env", ".env.*", "application-local.*", "config.local.*", "local.settings.json"],
  auto_prepare: true,
  last_repos: null,
  base_branches: {},
};

const C = "C:\\Users\\demo\\code";

const demo: MProject = {
  id: "demo",
  name: "Demo",
  repos: [
    {
      name: "web",
      path: `${C}\\web`,
      services: {
        web: {
          launcher: "vite",
          port: 3000,
          port_env: "VITE_DEV_PORT",
          links: [
            ...(BACKEND_LINK ? [{ env: "VITE_API_PROXY_TARGET", service: "image-api/api", auto: true, mode: "replace" as const }] : []),
            { env: "VITE_AUTH_SERVICE_PROXY_TARGET", service: "auth/api", auto: true, mode: "replace" },
          ],
        },
      },
      worktrees: [
        { path: `${C}\\web`, branch: "fix/683-order-page" },
        { path: `${C}\\web_682`, branch: "feature/682-login" },
        { path: `${C}\\web_pay`, branch: "feature/pay-page", dirty: [" M src/views/Pay.vue", "?? notes.md"] },
        { path: `${C}\\web_684`, branch: "feature/684-refund", missing: MISSING ? [".env.local"] : [] },
        { path: `${C}\\web_686`, branch: "feature/686-search" },
      ],
      extra: ["main", "develop", "release/2.3", "feature/refactor-auth"],
      remote: ["origin/feature/export", "origin/hotfix/1.9.1"],
      localFiles: [".env.local", ".env.development.local", "packages/admin/.env.local"],
    },
    {
      name: "image-api",
      path: `${C}\\image-api`,
      services: {
        api: {
          launcher: "python-script",
          port: 8001,
          port_env: "IMAGE_API_PORT",
          ...(AUTO_RESTART ? { restart_on_change: [".env", ".env.*"] } : {}),
          links: [
            // a comma-separated list of allowed origins: the project's list stays, this environment's frontend is added
            { env: "AUTH_ALLOWED_ORIGINS", service: "web/web", auto: true, mode: "append" },
            { env: "AUTH_SERVICE_BASE_URL", service: "auth/api", auto: true, mode: "replace" },
          ],
        },
        ...(WORKER ? { worker: { launcher: "python-script", cmd: "python worker.py" } as ServiceDef } : {}),
      },
      worktrees: [
        { path: `${C}\\image-api`, branch: "main" },
        { path: `${C}\\image-api_pay`, branch: "feature/pay-page" },
        { path: `${C}\\image-api_684`, branch: "feature/684-refund", missing: MISSING ? [".env", "application-local.yml"] : [] },
      ],
      extra: ["develop", "release/2.3"],
      remote: ["origin/feature/thumbnails"],
      localFiles: [".env", "application-local.yml"],
    },
    {
      name: "auth",
      path: `${C}\\auth`,
      services: { api: { launcher: "custom", cmd: "python run.py", port: 8000 } },
      worktrees: [
        { path: `${C}\\auth`, branch: "main" },
        { path: `${C}\\auth_686`, branch: "feature/686-search" },
      ],
      extra: ["develop"],
      localFiles: [".env"],
    },
  ],
  envs: [
    { id: "682-login", name: "682-login", source: "auto", members: { web: `${C}\\web_682`, "image-api": null, auth: null } },
    { id: "pay-page", name: "pay-page", source: "auto", members: { web: `${C}\\web_pay`, "image-api": `${C}\\image-api_pay`, auth: null } },
    { id: "684-refund", name: "684-refund", source: "auto", members: { web: `${C}\\web_684`, "image-api": `${C}\\image-api_684`, auth: null } },
    { id: "686-search", name: "686-search", source: "auto", members: { web: `${C}\\web_686`, "image-api": null, auth: `${C}\\auth_686` } },
  ],
  ports: {},
  userPorts: {},
  settings: { ...SETTINGS, last_repos: ["web", "image-api"] },
};

const notes: MProject = {
  id: "notes",
  name: "Notes",
  repos: [
    {
      name: "notes-site",
      path: `${C}\\notes-site`,
      services: { web: { launcher: "next", port: 3000 } },
      worktrees: [
        { path: `${C}\\notes-site`, branch: "main" },
        { path: `${C}\\notes-site_dark`, branch: "feature/dark-mode" },
        { path: `${C}\\notes-site_typo`, branch: "fix/typo" },
        { path: `${C}\\notes-site_scratch`, branch: null },
      ],
      extra: ["develop", "feature/toc"],
      remote: ["origin/feature/rss"],
    },
  ],
  envs: [
    { id: "dark-mode", name: "dark-mode", source: "auto", members: { "notes-site": `${C}\\notes-site_dark` } },
    { id: "typo", name: "typo", source: "auto", members: { "notes-site": `${C}\\notes-site_typo` } },
    { id: "notes-site-scratch", name: "notes-site_scratch", source: "auto", members: { "notes-site": `${C}\\notes-site_scratch` } },
  ],
  ports: {},
  userPorts: {},
  settings: { ...SETTINGS },
};

/** ?project=longnames: repositories with very long names (the list must cope) */
const longnames: MProject = {
  id: "longnames",
  name: "Acme Studio",
  repos: [
    {
      name: "acme_studio_web_admin_console",
      path: `${C}\\acme_studio_web_admin_console`,
      services: { web: { launcher: "vite", port: 3000, port_env: "VITE_DEV_PORT" } },
      worktrees: [
        { path: `${C}\\acme_studio_web_admin_console`, branch: "main" },
        { path: `${C}\\acme_studio_web_admin_console_682`, branch: "feature/682-order-export-with-a-very-long-branch-name" },
      ],
      extra: ["develop"],
    },
    {
      name: "acme_studio_media_api",
      path: `${C}\\acme_studio_media_api`,
      services: { api: { launcher: "python-script", port: 8001, port_env: "MEDIA_API_PORT" }, worker: { launcher: "python-script", cmd: "python worker.py" } },
      worktrees: [
        { path: `${C}\\acme_studio_media_api`, branch: "main" },
        { path: `${C}\\acme_studio_media_api_682`, branch: "feature/682-order-export-with-a-very-long-branch-name" },
      ],
      extra: ["develop"],
    },
    { name: "auth", path: `${C}\\auth`, services: { api: { launcher: "custom", cmd: "python run.py", port: 8000 } }, worktrees: [{ path: `${C}\\auth`, branch: "main" }] },
  ],
  envs: [{ id: "682-export", name: "682-export", source: "auto", members: { acme_studio_web_admin_console: `${C}\\acme_studio_web_admin_console_682`, acme_studio_media_api: `${C}\\acme_studio_media_api_682`, auth: null } }],
  ports: {},
  userPorts: {},
  settings: { ...SETTINGS },
};

/** ?project=many: projects in several languages, as somebody has them after a year (service: command, port, whether it runs) */
type Many = [id: string, services: [name: string, cmd: string, port: number | null, on: boolean][]];
const MANY: Many[] = [
  ["shop", [["storefront", "npm run dev", 5173, true], ["orders", "go run ./cmd/orders", 8080, true], ["mailer", "bundle exec sidekiq", null, true]]],
  ["ledger", [["api", "cargo run", 3040, true], ["console", "pnpm dev", 5174, false]]],
  ["atlas", [["tiles", "./gradlew bootRun", 8090, true]]],
  ["blog", [["site", "hugo server", 1313, false]]],
  ["invoice-api", [["api", "dotnet watch", 5100, false]]],
  ["photo-sorter", [["app", "python main.py", 7000, false]]],
  ["weather", [["web", "npm start", 3006, false], ["proxy", "deno task dev", 8787, false]]],
  ["playground", [["app", "bun dev", 3007, false]]],
  ["chat", [["phoenix", "mix phx.server", 4000, false]]],
  ["resume", [["site", "npm run dev", 4321, false]]],
];
// (&few=3: only the first three · &out=1: what runs was started elsewhere, one service of each · &off=1: nothing runs)
if (q.get("few")) MANY.splice(Number(q.get("few")));
if (q.get("off") || q.get("out")) MANY.forEach(([, l]) => l.forEach((s, i) => (s[3] = !!q.get("out") && i === 0)));
const many: MProject[] = MANY.map(([id, list]) => ({
  id,
  name: id,
  repos: list.map(([name, cmd, port]) => ({
    name,
    path: `${C}\\${id}\\${name}`,
    services: { [name]: { launcher: "custom", cmd, ...(port ? { port } : {}) } },
    worktrees: [{ path: `${C}\\${id}\\${name}`, branch: "main" }],
  })),
  envs: [],
  ports: {},
  userPorts: {},
  settings: { ...SETTINGS },
}));
const MANY_LINES: Record<string, string[]> = {
  storefront: ["VITE v6.0.3  ready in 412 ms", "  ➜  Local:   http://localhost:5173/", "[vite] hmr update /src/pages/Cart.tsx"],
  orders: ['{"level":"info","ts":1735100000.1,"msg":"listening","addr":":8080"}', '{"level":"info","msg":"order placed","id":9120,"total":"42.00"}', '{"level":"error","ts":1735100007.4,"caller":"store/pool.go:41","msg":"connect: connection refused","addr":"127.0.0.1:5432"}', '{"level":"info","msg":"order placed","id":9121,"total":"18.50"}'],
  mailer: ["2026-12-25T10:00:00.000Z pid=812 INFO: Booted Rails 8.0", "2026-12-25T10:00:03.000Z pid=812 class=ReceiptJob INFO: start", "2026-12-25T10:00:03.400Z pid=812 class=ReceiptJob INFO: done"],
  api: ["    Finished `dev` profile [unoptimized + debuginfo] target(s) in 0.31s", "     Running `target\\debug\\ledger.exe`", "GET /accounts 200", "GET /accounts 200", "GET /accounts/7 200"],
  tiles: ["Started TilesApplication in 2.1 seconds (process running for 2.5)", "GET /tiles/6/33/22.png 200"],
};

/** ?scene=tour: a project on a good day, for the pictures of the README and the website */
if (SCENE === "tour") {
  demo.name = "Shop";
  demo.envs = demo.envs.filter((e) => e.id !== "684-refund").sort((x) => (x.id === "pay-page" ? -1 : 1));
  for (const r of demo.repos) r.worktrees = r.worktrees.filter((w) => !w.path.endsWith("_684"));
}

/** line numbers of what is done once */
let taskSeq = 0;
const projects: MProject[] = SCENE === "empty" ? [] : q.get("project") === "notes" ? [notes, demo] : q.get("project") === "many" ? many : q.get("project") === "longnames" ? [longnames, demo, notes] : [demo, notes];

const keyOf = (pid: string, env: string, short: string) => `${pid}::${env}::${short}`;
const proj = (id: string) => projects.find((p) => p.id === id);

/** What the "只能运行一份" verdict rests on (mirror of `single_basis` in envs.rs). */
function singleBasisOf(def: ServiceDef, reason: SingleReason): string {
  if (reason === "setting") return ZE("项目文件里设置了 change_port: false", "The project file sets change_port: false");
  return ZE(`服务设置里没有端口环境变量，启动命令里也没有 {{port}}，端口 ${def.port} 无法为其它工作树更换`, `The service has no port variable and its start command has no {{port}}, so port ${def.port} can't change for other environments`);
}

function singleOf(def: ServiceDef): SingleReason | null {
  if (!def.port) return null;
  if (def.change_port === false) return "setting";
  const control = def.port_env || (def.cmd ?? "").includes("{{port}}") || (def.launcher && def.launcher !== "custom" && !def.port_env && def.launcher !== "python-script");
  return control ? null : "port_fixed";
}

/** Port of an own service of a non-main environment: default + 10 per environment, remembered; what the user chose is never handed out. */
function portFor(p: MProject, env: MEnv, short: string, def: ServiceDef): number | null {
  if (!def.port) return null;
  const k = `${env.id}|${short}`;
  if (p.ports[k] == null) {
    const used = new Set([...Object.values(p.ports), ...Object.values(p.userPorts)]);
    let n = def.port + 10;
    while (used.has(n)) n += 10;
    p.ports[k] = n;
  }
  return p.ports[k];
}

function branchOf(r: MRepo, path: string): string | null {
  return r.worktrees.find((w) => w.path === path)?.branch ?? null;
}

function buildEnv(p: MProject, env: MEnv | null): EnvironmentInfo {
  const isMain = env === null;
  const e = env ?? { id: MAIN, name: mainName(), members: {}, source: "auto" as const };
  const services: ServiceInfo[] = [];
  const members: EnvironmentInfo["members"] = [];
  for (const r of p.repos) {
    const path = isMain ? r.path : (e.members[r.name] ?? null);
    const own = Object.entries(r.services).map(([name, def]) => {
      const single = singleOf(def);
      return { name, def, single, basis: single ? singleBasisOf(def, single) : null };
    });
    // a repository without a worktree is not in the environment
    members.push({
      repo: r.name,
      worktree: path,
      branch: path ? branchOf(r, path) : null,
      leftover: env?.leftover?.[r.name] ?? null,
      switching: !!path && mockSwitching.has(path),
    });
    if (!path) continue;
    for (const s of own) {
      const short = `${r.name}/${s.name}`;
      const chosen = !s.single && s.def.port ? p.userPorts[`${e.id}|${short}`] : undefined;
      const port = chosen ?? (isMain || s.single || path === r.path ? (s.def.port ?? null) : portFor(p, e as MEnv, short, s.def));
      const wt = path;
      const rowKey = keyOf(p.id, e.id, short);
      // held by a process Kovra did not start, and not run by Kovra: "外部运行中"
      const held = isActiveKey(rowKey) || EXT_STALE ? undefined : heldBy(rowKey);
      services.push({
        ...(runtime.get(rowKey) ?? blank()),
        ...(held ? { status: "external" as const } : {}),
        ...mockUsage(rowKey, (runtime.get(rowKey) ?? blank()).status, true),
        // ?elsewhere=1: the main image-api picked its own port (it listens on 24101, not on the configured one)
        ...(q.get("elsewhere") === "1" && isMain && short === "image-api/api" && (runtime.get(rowKey) ?? blank()).status === "running" && port !== 24101 ? { listening_elsewhere: [24101] } : {}),
        // ?elsewhere=wt: the web of a worktree has its port written into it, the same as in the main directory
        ...(q.get("elsewhere") === "wt" && e.id === "682-login" && short === "web/web" && runtime.get(rowKey)?.status === "running" && port !== 3000 ? { listening_elsewhere: [3000] } : {}),
        external: held ? { pid: held.pid, created_at: held.created_at, name: held.name, cmdline: held.cmdline, source: held.source, source_kind: held.source_kind, ports: held.ports } : null,
        key: rowKey,
        repo: r.name,
        service: s.name,
        single: s.single,
        single_basis: s.basis,
        category: LAUNCHERS.find((x) => x.id === s.def.launcher)?.category ?? null,
        branch: branchOf(r, wt),
        worktree: wt,
        port,
        port_source: chosen != null ? "user" : isMain || s.single || path === r.path ? "default" : "auto",
        url: port ? `http://localhost:${port}` : null,
        wait_for: s.def.wait_for ?? [],
        error: null,
        default_command: assemble(p, r.name, s.name, port),
        shown_command: assemble(p, r.name, s.name, null, true),
        env_stale: stale.has(keyOf(p.id, e.id, short)) || (q.get("stale") === "1" && e.id === "682-login" && short === "web/web"),
        auto_restart: s.def.restart_on_change ? { patterns: s.def.restart_on_change, paused: autoPaused.has(rowKey), last_restart_ms: autoLast.get(rowKey)?.at ?? null, last_files: autoLast.get(rowKey)?.files ?? [] } : null,
        outbound: OUTBOUND && isActiveKey(rowKey) ? mockOutbound(p, e.id, short) : [],
      });
    }
  }
  const own = services;
  return {
    id: e.id,
    name: e.name,
    is_main: isMain,
    source: isMain ? "main" : e.source,
    status: aggregateStatus(own),
    members,
    services,
    last_active_ms: Math.max(0, ...own.map((s) => s.started_at_ms ?? s.exited_at_ms ?? 0)),
  };
}

/** 「配置文件变动时自动重启」: services paused after two quick crashes (a start clears it), and the last automatic restart. */
const autoPaused = new Set<string>();
const autoLast = new Map<string, { at: number; files: string[] }>();

/** Where a running demo service sends its requests (?outbound=1), as the backend's connection table would show it. */
function mockOutbound(p: MProject, env: string, short: string): OutboundLink[] {
  if (p.id !== "demo") return [];
  const now = Date.now();
  const to = (target: string, port: number, ago: number, extra: Partial<OutboundLink> = {}): OutboundLink => ({
    port,
    target_key: keyOf(p.id, MAIN, target),
    target,
    target_env: MAIN,
    target_env_name: mainName(),
    external: null,
    last_seen_ms: now - ago,
    wrong_env: false,
    borrowed: false,
    hardcoded: null,
    ...extra,
  });
  if (env === "pay-page" && short === "web/web")
    return [
      to("image-api/api", 8001, 1_000, { wrong_env: true, hardcoded: { file: "vite.config.ts", line: 14, url: "http://localhost:8001", port: 8001 } }),
      to("auth/api", 8000, 12_000, { borrowed: true }),
    ];
  if (env === "682-login" && short === "web/web") return [to("image-api/api", 8001, 2_000, { borrowed: true }), to("auth/api", 8000, 21_000, { borrowed: true })];
  if (env === MAIN && short === "image-api/api") return [{ ...to("", 5432, 4_000), target_key: null, target: null, target_env: null, target_env_name: null, external: { pid: 6120, name: "postgres.exe" } }];
  return [];
}

/** Services whose terminal still has the variables from before a port changed ("环境变量已变更"); a start clears it. */
const stale = new Set<string>();

// ---- external processes ---------------------------------------
// ?ext=1: three external processes. ?ext=appear: the one that holds image-api's port shows up a moment later.

const EXT_MODE = q.get("ext");
// ?extstale=1: the rows do not know yet that a process holds the port (starting is still held back: screenshots of the blocked bar)
const EXT_STALE = q.get("extstale") === "1";
const mockExt: ExternalProc[] = [];
/** Programs that hold ports that have nothing to do with the project (the lookup row of the page). */
const OUTSIDE: Record<number, { pid: number; name: string; cmd: string; protect?: string }> = {
  3306: { pid: 4321, name: "mysqld.exe", cmd: '"C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqld.exe" --defaults-file="C:\\ProgramData\\MySQL\\my.ini"' },
  445: { pid: 4, name: "System", cmd: "", protect: ZE("这是系统进程，不能结束。", "This is a system process and can't be killed.") },
};
const MIN = 60_000;

function extProc(o: Partial<ExternalProc> & Pick<ExternalProc, "pid" | "name" | "created_at" | "tree">): ExternalProc {
  return { exe: null, cmdline: null, cwd: null, unreadable: false, project_id: "demo", ports: [], ghost: false, ghost_reason: null, services: [], dir: null, source: "", source_kind: "other", mem: o.tree.reduce((n, t) => n + t.mem, 0), appeared: false, ...o };
}

const MB = 1048576;
function extPython(now: number): ExternalProc {
  return extProc({
    pid: 12840,
    name: "python.exe",
    created_at: now - 25 * MIN,
    exe: "C:\\Python312\\python.exe",
    cmdline: "python run.py --reload",
    cwd: `${C}\\image-api`,
    ports: [8001],
    services: [{ key: keyOf("demo", MAIN, "image-api/api"), env: MAIN, env_name: mainName(), service: "image-api/api", repo: "image-api", port: 8001 }],
    dir: { repo: "image-api", path: `${C}\\image-api`, worktree: null },
    source: ZE("Claude Code 后台终端", "Claude Code background terminal"),
    source_kind: "claude",
    tree: [
      { pid: 12840, name: "python.exe", created_at: now - 25 * MIN, mem: 38 * MB },
      { pid: 12871, name: "python.exe", created_at: now - 25 * MIN + 900, mem: 30 * MB },
      { pid: 12902, name: "python.exe", created_at: now - 25 * MIN + 1400, mem: 28 * MB },
    ],
  });
}
function extVite(now: number): ExternalProc {
  return extProc({
    pid: 30412,
    name: "node.exe",
    created_at: now - 2 * 86_400_000,
    exe: "C:\\Program Files\\nodejs\\node.exe",
    cmdline: '"C:\\Program Files\\nodejs\\node.exe" node_modules/vite/bin/vite.js --port 5180',
    cwd: `${C}\\web_682`,
    ports: [5180],
    ghost: true,
    ghost_reason: ZE("启动它的 VS Code 终端已经结束，它没有随之退出，还占着端口 5180。", "The VS Code terminal that started it has ended, but it didn't exit with it and still holds port 5180."),
    dir: { repo: "web", path: `${C}\\web_682`, worktree: "682-login" },
    source: ZE("父进程已退出（原为 VS Code 终端）", "Parent exited (was a VS Code terminal)"),
    source_kind: "vscode",
    tree: [
      { pid: 30412, name: "node.exe", created_at: now - 2 * 86_400_000, mem: 150 * MB },
      { pid: 30520, name: "esbuild.exe", created_at: now - 2 * 86_400_000 + 2100, mem: 36 * MB },
    ],
  });
}
function extJava(now: number): ExternalProc {
  return extProc({
    pid: 22108,
    name: "java.exe",
    created_at: now - 8 * MIN,
    exe: "C:\\Program Files\\Java\\jdk-21\\bin\\java.exe",
    cmdline: "java -jar target/demo-0.0.1.jar --server.port=9090",
    cwd: `${C}\\image-api`,
    ports: [9090],
    dir: { repo: "image-api", path: `${C}\\image-api`, worktree: null },
    source: ZE("Codex 后台命令", "Codex background command"),
    source_kind: "codex",
    tree: [{ pid: 22108, name: "java.exe", created_at: now - 8 * MIN, mem: 412 * MB }],
  });
}

function seedExternal() {
  const now = Date.now();
  if (EXT_MODE === "1") mockExt.push(extPython(now), extVite(now), extJava(now));
  else if (EXT_MODE === "appear") {
    mockExt.push(extVite(now), extJava(now));
    setTimeout(() => {
      mockExt.unshift({ ...extPython(Date.now()), appeared: true, created_at: Date.now() - 4000, tree: extPython(Date.now()).tree.map((t) => ({ ...t, created_at: Date.now() - 4000 })) });
      pushExternal();
    }, 1500);
  }
}

const heldBy = (key: string) => mockExt.find((x) => x.services.some((v) => v.key === key));
const sortedExt = () => [...mockExt].sort((a, b) => Number(b.services.length > 0) - Number(a.services.length > 0) || Number(b.ghost) - Number(a.ghost) || b.created_at - a.created_at);

/** The window is told that the list (and with it the rows of the environments) changed. */
function pushExternal() {
  emit("external-changed", { items: sortedExt() });
  emit("envs-changed", { project_id: "demo" });
}

function endExternal(proc: ExternalProc): KillItem[] {
  mockExt.splice(mockExt.indexOf(proc), 1);
  pushExternal();
  return [...proc.tree].reverse().map((t) => ({ pid: t.pid, name: t.name, result: "ended" as const, message: null }));
}

const blockOf = (key: string, port: number | null): ExternalBlock | null => {
  const proc = heldBy(key);
  return proc && port != null ? { key, service: key.split("::")[2], port, process: proc } : null;
};

const defOf = (p: MProject, s: { repo: string; service: string }) => p.repos.find((r) => r.name === s.repo)?.services[s.service];

function view(p: MProject): EnvironmentsView {
  const envs = [buildEnv(p, null), ...p.envs.filter((e) => !e.hidden).map((e) => buildEnv(p, e))];
  const [main, ...rest] = envs;
  rest.sort((a, b) => b.last_active_ms - a.last_active_ms || a.name.localeCompare(b.name));
  return { environments: [main, ...rest], hidden: p.envs.filter((e) => e.hidden).map((e) => ({ id: e.id, name: e.name })) };
}

// ---- state ----------------------------------------------------------------------------------

const mockSwitching = new Set<string>();
const runtime = new Map<string, ServiceRuntime>();
const logs = new Map<string, { lines: LogLine[]; seq: number }>();
const epochs = new Map<string, number>();
const listeners = new Map<string, Set<(p: never) => void>>();
const LOGCAP = Math.max(10000, FLOOD);
// the demo (and every test that drives it) is Chinese unless the page asks: ?lang=en / ?lang=system
const LANG_PARAM = q.get("lang");
let settings: Settings = { theme: "system", language: LANG_PARAM === "en" || LANG_PARAM === "system" ? LANG_PARAM : "zh", close_behavior: "ask", terminal_font_size: 13, default_shell: null, auto_check_updates: true };
// 设置 → 通用 → 开机自启 (?autostart=on / hidden / other)
let mockAutostart: { supported: boolean; enabled: boolean; hidden: boolean; other_exe: string | null } = {
  supported: true,
  enabled: q.get("autostart") === "on" || q.get("autostart") === "hidden" || q.get("autostart") === "other",
  hidden: q.get("autostart") === "hidden",
  other_exe: q.get("autostart") === "other" ? "D:\\old\\Kovra\\kovra.exe" : null,
};

/** Demo CPU / memory of a running service (stable per key, so that screenshots and checks do not flicker). `history`: also give it
 * the last 5 minutes for the service page's charts, made up from the key (the same curve every time), ending at these values. */
function mockUsage(key: string, status: ServiceRuntime["status"], history = false): { cpu_pct?: number | null; mem_bytes?: number | null } {
  if (status !== "running" && status !== "starting") return {};
  let h = 7;
  for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const now = status === "starting" ? { cpu_pct: null, mem_bytes: (40 + (h % 50)) * 1048576 } : { cpu_pct: Math.round((0.3 + (h % 47) / 10) * 10) / 10, mem_bytes: (62 + (h % 420)) * 1048576 };
  if (history && status === "running" && !usageSeeded.has(key)) {
    usageSeeded.add(key);
    const end = Date.now();
    const n = 150;
    const samples = Array.from({ length: n }, (_, i) => {
      const f = i / (n - 1);
      // a few bursts of work on an idle base, and memory that settles after start-up
      const burst = Math.max(0, Math.sin(f * 9 + (h % 7)) * Math.sin(f * 23 + (h % 5))) * (6 + (h % 9));
      const cpu = i === n - 1 ? now.cpu_pct! : Math.round((now.cpu_pct! * (0.6 + 0.4 * Math.abs(Math.sin(f * 41 + h))) + burst) * 10) / 10;
      const mem = i === n - 1 ? now.mem_bytes : Math.round(now.mem_bytes * (0.82 + 0.18 * (1 - Math.exp(-f * 4))) + Math.sin(f * 17 + h) * 2 * 1048576);
      return { t: end - (n - 1 - i) * 2000, cpu, mem };
    });
    usage.seed(key, samples);
  }
  return now;
}
const usageSeeded = new Set<string>();
let updateReady = false;

// ---- usage_history: when the demo's services ran, with readings made up from the key and the time (the same ones every time)
type DemoRun = Omit<Run, "points" | "errors">;
const demoRuns = new Map<string, DemoRun[]>();
function noteRun(key: string, rt: ServiceRuntime) {
  const list = demoRuns.get(key) ?? [];
  const open = list.find((r) => r.to == null);
  const up = rt.status === "running" || rt.status === "starting";
  if (up && !open) list.push({ from: rt.started_at_ms ?? Date.now(), to: null, end: null, code: null, pid: null });
  if (!up && open) Object.assign(open, { to: rt.exited_at_ms ?? Date.now(), end: rt.status === "crashed" ? "crashed" : "stopped", code: rt.exit_code });
  if (!up && !list.length && rt.exited_at_ms) list.push({ from: rt.exited_at_ms - 18 * 60_000, to: rt.exited_at_ms, end: rt.status === "crashed" ? "crashed" : "stopped", code: rt.exit_code, pid: null });
  if (list.length) demoRuns.set(key, list);
}
function demoHistory(since: number | null): { key: string; runs: Run[] }[] {
  for (const [key, rt] of runtime) noteRun(key, rt);
  const outside = mockExt.flatMap((p) => p.services.map((s) => ({ key: s.key, run: { from: p.created_at, to: null, end: null, code: null, pid: p.pid } as DemoRun, mem: p.mem })));
  const now = Date.now();
  const make = (key: string, r: DemoRun, mem?: number): Run => {
    let h = 7;
    for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    const base = 0.3 + (h % 47) / 10;
    const size = mem ?? (62 + (h % 420)) * 1048576;
    const points: Run["points"] = [];
    const errors: number[] = [];
    const end = r.to ?? now;
    for (let t = Math.ceil(Math.max(r.from, now - 2 * 3600_000, since ?? 0) / 5000) * 5000; t <= end; t += 5000) {
      if (since != null && t <= since) continue;
      const age = (t - r.from) / 1000;
      const x = t / 1000;
      const wave = Math.sin(x / (37 + (h % 11))) * Math.sin(x / (90 + (h % 29)));
      const cpu = base * (0.6 + 0.3 * Math.abs(Math.sin(x / 13 + h))) + Math.max(0, wave - 0.55) * (12 + (h % 9)) + (age < 40 ? 9 * (1 - age / 40) : 0);
      points.push([t, Math.round(cpu * 10) / 10, Math.round(size * (0.9 + 0.06 * Math.sin(x / 700 + h) - 0.35 * Math.exp(-age / 45)))]);
      if (h % 5 === 1 && Math.floor(x / 5) % 173 === h % 173) errors.push(t);
    }
    if (r.end === "crashed" && (since == null || end > since)) errors.push(end - 300);
    return { ...r, points, errors };
  };
  const out = new Map<string, Run[]>();
  for (const [key, list] of demoRuns) out.set(key, list.filter((r) => r.to == null || r.to >= (since ?? now - 2 * 3600_000)).map((r) => make(key, r)));
  for (const o of outside) out.set(o.key, [...(out.get(o.key) ?? []), make(o.key, o.run, o.mem)]);
  return [...out].filter(([, r]) => r.length).map(([key, runs]) => ({ key, runs }));
}
const blank = (): ServiceRuntime => ({ status: "not_started", pid: null, started_at_ms: null, exited_at_ms: null, exit_code: null, blocked_by: null, reason: null, term: null, custom_command: null });

function emit<K extends keyof EventMap>(event: K, payload: EventMap[K]) {
  listeners.get(event)?.forEach((cb) => cb(payload as never));
}

function setRt(key: string, patch: Partial<ServiceRuntime>) {
  const next = { ...(runtime.get(key) ?? blank()), ...patch };
  noteRun(key, next as ServiceRuntime);
  runtime.set(key, next);
  emit("service-status", { key, ...next });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rnd = (a: number, b: number) => Math.floor(a + Math.random() * (b - a + 1));

/**
 * A service prints lines: into its log (the record: the crash banner and the unread counts read it) and into its terminal (or the
 * history the terminal starts with). `silent`: the window is not told (the history before it looked).
 */
function pushLog(key: string, items: { text: string; ts?: number; stream?: "stdout" | "stderr" }[], silent = false) {
  const buf = logs.get(key) ?? { lines: [], seq: 0 };
  logs.set(key, buf);
  const out: LogLine[] = items.map((it) => ({ seq: ++buf.seq, ts_ms: it.ts ?? Date.now(), text: it.text.replace(/\x1b\[[0-9;]*m/g, "") }));
  buf.lines.push(...out);
  if (buf.lines.length > LOGCAP) buf.lines.splice(0, buf.lines.length - LOGCAP);
  if (!silent && out.length) emit("log-batch", { key, lines: out });
  rawOut(key, items.map((it) => `${it.text}\r\n`).join(""), silent);
}

/** a service that dies with an error line, for the checks (the toast and the red row) */
(window as unknown as { __mockCrash?: (key: string, code?: number) => void }).__mockCrash = (key, code = 3) => {
  pushLog(key, [{ text: "ERROR boom", stream: "stderr" }]);
  setRt(key, { status: "crashed", pid: null, started_at_ms: null, exited_at_ms: Date.now(), exit_code: code });
};

/** a line written by a service, for the checks */
(window as unknown as { __mockLog?: (key: string, text: string, stream?: "stdout" | "stderr") => void }).__mockLog = (key, text, stream = "stdout") => pushLog(key, [{ text, stream }]);

/** an event of the backend, for the checks */
(window as unknown as { __mockEmit?: typeof emit }).__mockEmit = (event, payload) => emit(event, payload);

/** raw bytes a service writes to its terminal (escape sequences), for the checks */
(window as unknown as { __mockRaw?: (key: string, data: string) => void }).__mockRaw = (key, data) => rawOut(key, data);

/** what the window sent to the shells, for the checks */
const typed: string[] = [];
(window as unknown as { __mockTyped?: string[] }).__mockTyped = typed;

/** Bytes into the terminal of a service, or into the history it will start with. */
function rawOut(key: string, data: string, silent = false) {
  const t = svcTerms.get(key);
  if (t && !silent) termOut(t, data);
  else if (t) {
    t.scroll += data;
    t.end += data.length;
  } else scrolls.set(key, (scrolls.get(key) ?? "") + data);
}

// ---- log templates --------------------------------------------------------------------------

const G = (s: string) => `\x1b[32m${s}\x1b[0m`;
const Y = (s: string) => `\x1b[33m${s}\x1b[0m`;
const R = (s: string) => `\x1b[31m${s}\x1b[0m`;
const D = (s: string) => `\x1b[2m${s}\x1b[0m`;
const B = (s: string) => `\x1b[1m${s}\x1b[0m`;

type Kind = "web" | "api" | "auth";
const kindOf = (short: string): Kind => (short.startsWith("auth/") ? "auth" : short.startsWith("image-api/") ? "api" : "web");

function startLines(kind: Kind, port: number, full: boolean, pid: number): string[] {
  if (kind === "web") {
    return [
      `${G(B("VITE"))} v5.4.2  ${D("ready in")} ${B("368")} ms`,
      `  ${G("➜")}  ${B("Local")}:   \x1b[36mhttp://localhost:${B(String(port))}/\x1b[0m`,
      `  ${G("➜")}  ${D("Network: use --host to expose")}`,
    ].slice(0, full ? 3 : 1);
  }
  const name = kind === "api" ? "image-api" : "auth";
  const a = [
    `${G("INFO")}:     Started server process [${pid}]`,
    `${G("INFO")}:     Waiting for application startup.`,
    `${G("INFO")}:     ${name}: connected to redis://127.0.0.1:6379`,
  ];
  if (full) a.push(`${G("INFO")}:     Application startup complete.`, `${G("INFO")}:     Uvicorn running on ${B(`http://0.0.0.0:${port}`)} (Press CTRL+C to quit)`);
  return a;
}

const LIVE: Record<Kind, (port: number) => string[]> = {
  web: () => [
    "[vite] hmr update /src/views/Login.vue",
    "[vite] hmr update /src/styles/base.css (32 modules)",
    "[vite] page reload src/views/Login.vue (hmr boundary not found)",
    `${Y("[vite]")} http proxy: /auth/session -> http://127.0.0.1:8000`,
  ],
  api: () => [
    `${G("INFO")}:     127.0.0.1:51234 - "GET /api/images?page=1 HTTP/1.1" 200 OK`,
    `${G("INFO")}:     127.0.0.1:51236 - "POST /api/images/thumbnail HTTP/1.1" 200 OK`,
    `${Y("WARNING")}:  slow thumbnail render (412 ms)`,
    `${G("INFO")}:     127.0.0.1:51240 - "GET /api/images/9931 HTTP/1.1" 200 OK`,
  ],
  auth: () => [
    `${G("INFO")}:     127.0.0.1:52001 - "POST /auth/token HTTP/1.1" 200 OK`,
    `${G("INFO")}:     127.0.0.1:52003 - "GET /auth/me HTTP/1.1" 200 OK`,
    `${Y("WARNING")}:  token refresh for user 10231 (ttl 900s)`,
  ],
};

function crashLines(port: number, ts: number): { text: string; ts: number; stream: "stderr" }[] {
  const e = (text: string, dt = 1) => ({ text, ts: ts + dt, stream: "stderr" as const });
  return [
    e(ZE(`${R("ERROR")}:    [Errno 10048] error while attempting to bind on address ('0.0.0.0', ${port}): 通常每个套接字地址只允许使用一次。`, `${R("ERROR")}:    [Errno 10048] error while attempting to bind on address ('0.0.0.0', ${port}): only one usage of each socket address is normally permitted.`), 0),
    e("Traceback (most recent call last):"),
    e('  File "run.py", line 12, in <module>'),
    e("    uvicorn.run(app, host=\"0.0.0.0\", port=port)"),
    e('  File "site-packages\\uvicorn\\main.py", line 587, in run'),
    e("    server.run()"),
    e("OSError: [Errno 10048] error while attempting to bind on address"),
  ];
}

// ---- seeding --------------------------------------------------------------------------------

function seed() {
  if (SCENE === "empty") return;
  const now = Date.now();
  if (q.get("project") === "many") {
    for (const [id, list] of MANY)
      list.forEach(([name, cmd, , on], i) => {
        const key = keyOf(id, MAIN, `${name}/${name}`);
        if (!on) return;
        runtime.set(key, { ...blank(), status: q.get("out") ? "external" : "running", pid: 50000 + i, started_at_ms: now - 12 * 60_000 });
        rawOut(key, `${E}[32mPS ${C}${BS}${id}${BS}${name}>${E}[0m ${cmd}${CRLF}`, true);
        pushLog(key, (MANY_LINES[name] ?? []).map((text, k) => ({ text, ts: now - 12 * 60_000 + k * 40_000 })), true);
      });
    return;
  }
  // `typed`: the directory and the line that was typed into the service's terminal, which the terminal still shows
  const run = (key: string, kind: Kind, port: number, pid: number, ago: number, status: ServiceRuntime["status"] = "running", typed?: [string, string]) => {
    runtime.set(key, { ...blank(), status, pid, started_at_ms: now - ago });
    if (typed) rawOut(key, `${E}[32mPS ${typed[0]}>${E}[0m ${typed[1]}${oscStart(typed[1])}${CRLF}`, true);
    pushLog(key, startLines(kind, port, status === "running", pid).map((text, i) => ({ text, ts: now - ago + i * 500 })), true);
  };
  // demo: the main environment's backend and auth run
  // (not with ?ext: there a process of an AI tool holds its port, so Kovra's own copy does not run)
  if (!EXT_MODE) run(keyOf("demo", MAIN, "image-api/api"), "api", 8001, 41207, 18 * 60_000, "running", [`${C}${BS}image-api`, "python run.py"]);
  run(keyOf("demo", MAIN, "auth/api"), "auth", 8000, 41390, 18 * 60_000, "running", [`${C}${BS}auth`, "python run.py"]);
  runtime.set(keyOf("demo", MAIN, "web/web"), { ...blank(), status: "stopped", exited_at_ms: now - 25 * 60_000 });
  rawOut(keyOf("demo", MAIN, "web/web"), `${E}[32mPS ${C}${BS}web>${E}[0m npm run dev -- --port 3000${oscStart("npm run dev -- --port 3000")}${CRLF}`, true);
  pushLog(keyOf("demo", MAIN, "web/web"), startLines("web", 3000, true, 40111).map((text, i) => ({ text, ts: now - 40 * 60_000 + i * 500 })), true);
  rawOut(keyOf("demo", MAIN, "web/web"), `^C${CRLF}${oscEnd(INTERRUPTED)}`, true);
  // 682-login: own frontend running (no backend or auth in it)
  run(keyOf("demo", "682-login", "web/web"), "web", 3010, 48190, 22 * 60_000, "running", [`${C}${BS}web_682`, "npm run dev -- --port 3010"]);
  pushLog(keyOf("demo", "682-login", "web/web"), LIVE.web(8001).map((text, i) => ({ text, ts: now - 90_000 + i * 15_000 })), true);
  // pay-page: own frontend running, own backend still starting
  run(keyOf("demo", "pay-page", "web/web"), "web", 3020, 50112, 7 * 60_000, "running", [`${C}${BS}web_pay`, "npm run dev -- --port 3020"]);
  run(keyOf("demo", "pay-page", "image-api/api"), "api", 8011, 50230, 12_000, "starting", [`${C}${BS}image-api_pay`, "python run.py"]);
  // a compiler error with a file and a line (clickable in the log), on pay-page's frontend
  pushLog(
    keyOf("demo", "pay-page", "web/web"),
    [
      { text: `${R("ERROR")} [vite] Internal server error: Failed to resolve import "@/api/pay" from "src/views/Pay.vue:42:7"`, ts: now - 65_000, stream: "stderr" },
      { text: `    at TransformContext.error (${C}\\web_pay\\node_modules\\vite\\dist\\node\\chunks\\dep.js:44:12)`, ts: now - 64_900, stream: "stderr" },
    ],
    true,
  );
  if (LOG_DEMO) {
    const web = keyOf("demo", "pay-page", "web/web");
    pushLog(web, [
      { text: ZE(`${G("INFO")}  ✅ 数据库迁移完成（3 个文件）`, `${G("INFO")}  ✅ Database migrations done (3 files)`), ts: now - 9000 },
      { text: ZE(`${G("INFO")}  🚀 服务已启动：http://localhost:3020 🎉`, `${G("INFO")}  🚀 Server started: http://localhost:3020 🎉`), ts: now - 8000 },
      { text: ZE(`${Y("WARN")}  ⚠️ 缓存未命中，回源耗时 312ms`, `${Y("WARN")}  ⚠️ Cache miss, origin fetch took 312ms`), ts: now - 7000 },
      { text: ZE(`${R("ERROR")} ❌ 支付回调验签失败 🔥 请检查密钥`, `${R("ERROR")} ❌ Payment callback signature check failed 🔥 check the key`), ts: now - 6000, stream: "stderr" },
      { text: ZE("emoji 😀 🐍 ☕ 中文 日本語 한국어 done", "emoji 😀 🐍 ☕ ünïcödé 한국어 done"), ts: now - 5000 },
    ], true);
    // a progress bar that redraws its line with a carriage return, as a real terminal shows it
    rawOut(web, ZE("下载 0%", "Downloading 0%"), true);
    [[10, 2200], [40, 2800], [70, 3400], [100, 4000]].forEach(([n, at]) => {
      setTimeout(() => rawOut(web, n === 100 ? ZE(`${String.fromCharCode(13)}${E}[2K下载 100% ✔${CRLF}`, `${String.fromCharCode(13)}${E}[2KDownloading 100% ✔${CRLF}`) : ZE(`${String.fromCharCode(13)}${E}[2K下载 ${n}%`, `${String.fromCharCode(13)}${E}[2KDownloading ${n}%`)), at);
    });
  }
  if (SCENE === "tour") {
    for (const m of [runtime, logs]) for (const k of [...m.keys()]) if (!k.endsWith("682-login::web/web")) m.delete(k);
    run(keyOf("demo", MAIN, "auth/api"), "auth", 8000, 41390, 126 * 60_000);
    run(keyOf("demo", MAIN, "web/web"), "web", 3000, 40111, 126 * 60_000);
    run(keyOf("demo", MAIN, "image-api/api"), "api", 8001, 41207, 126 * 60_000);
    run(keyOf("demo", "pay-page", "image-api/api"), "api", 8011, 50230, 24 * 60_000);
    run(keyOf("demo", "pay-page", "web/web"), "web", 3020, 50112, 24 * 60_000);
    pushLog(keyOf("demo", "pay-page", "image-api/api"), LIVE.api(8011).map((text, i) => ({ text, ts: now - 200_000 + i * 31_000 })), true);
    return;
  }
  // 684-refund: own backend crashed (the port was taken by something else)
  const t = now - 3 * 60_000;
  runtime.set(keyOf("demo", "684-refund", "image-api/api"), { ...blank(), status: "crashed", exit_code: 1, exited_at_ms: t + 1500 });
  rawOut(keyOf("demo", "684-refund", "image-api/api"), `${E}[32mPS ${C}${BS}image-api_684>${E}[0m python run.py${oscStart("python run.py")}${CRLF}`, true);
  pushLog(keyOf("demo", "684-refund", "image-api/api"), [...startLines("api", 8021, false, 51022).map((text, i) => ({ text, ts: t + i * 400 })), ...crashLines(8021, t + 1400)], true);
  rawOut(keyOf("demo", "684-refund", "image-api/api"), oscEnd(1), true);
  if (AUTO_RESTART) {
    // main: restarted by itself 4 minutes ago, and once more right after the window opens (the toast)
    const main = keyOf("demo", MAIN, "image-api/api");
    autoLast.set(main, { at: now - 4 * 60_000, files: [".env"] });
    pushLog(main, [{ text: ZE("[Kovra] .env 已变动，重启服务", "[Kovra] .env changed, restarting"), ts: now - 4 * 60_000 }], true);
    setTimeout(() => {
      autoLast.set(main, { at: Date.now(), files: [".env", ".env.local"] });
      pushLog(main, [{ text: ZE("[Kovra] .env、.env.local 已变动，重启服务", "[Kovra] .env, .env.local changed, restarting"), ts: Date.now() }]);
      emit("service-auto-restart", { key: main, files: [".env", ".env.local"], paused: false });
      emit("envs-changed", { project_id: "demo" });
    }, 1500);
    // 684-refund: the new .env broke it twice in a row: paused
    const refund = keyOf("demo", "684-refund", "image-api/api");
    autoPaused.add(refund);
    autoLast.set(refund, { at: t + 1000, files: [".env"] });
    pushLog(
      refund,
      [
        { text: ZE("[Kovra] .env 已变动，重启服务", "[Kovra] .env changed, restarting"), ts: t + 1000 },
        { text: ZE("[Kovra] 自动重启后连续崩溃，已暂停自动重启", "[Kovra] Crashed twice right after automatic restarts; automatic restart is paused"), ts: t + 1600 },
      ],
      true,
    );
  }
  // pre-compute the remembered ports of the seeded environments
  buildEnv(demo, demo.envs[0]);
  buildEnv(demo, demo.envs[1]);
  buildEnv(demo, demo.envs[2]);
  buildEnv(notes, notes.envs[0]);
  // notes: the dark-mode environment runs
  run(keyOf("notes", "dark-mode", "notes-site/web"), "web", 3010, 33001, 4 * 60_000, "running", [`${C}${BS}notes-site_dark`, "npm run dev -- --port 3010"]);
  // the long-named project: the main environment runs
  run(keyOf("longnames", MAIN, "acme_studio_web_admin_console/web"), "web", 3000, 20101, 9 * 60_000, "running", [`${C}${BS}acme_studio_web_admin_console`, "npm run dev -- --port 3000"]);
  run(keyOf("longnames", MAIN, "acme_studio_media_api/api"), "api", 8001, 20102, 9 * 60_000, "running", [`${C}${BS}acme_studio_media_api`, "python run.py"]);
  run(keyOf("longnames", MAIN, "auth/api"), "auth", 8000, 20103, 9 * 60_000, "running", [`${C}${BS}auth`, "python run.py"]);
  buildEnv(longnames, longnames.envs[0]);

  // a few very long lines (JSON payloads, stack traces) to exercise line wrapping
  {
    const api = keyOf("demo", "pay-page", "image-api/api");
    const json = JSON.stringify({ event: "image.created", id: "A-20931", variants: [{ size: 256, fmt: "webp" }, { size: 1024, fmt: "webp" }, { size: 2048, fmt: "jpeg" }], owner: { id: 10231, name: "Li Lei", tags: ["vip", "beta", "newsletter"] }, storage: { bucket: "images-dev", prefix: "2026/11/11", region: "cn-east-1" } });
    pushLog(api, [
      { text: `${Y("WARNING")}:  payload ${json}`, ts: now - 6000 },
      { text: `${R("ERROR")}:    request failed: httpx.ConnectError: [Errno 111] Connection refused for url "http://127.0.0.1:8000/auth/verify?token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMDIzMSIsImV4cCI6MTc2MDAwMDAwMH0"`, ts: now - 4000, stream: "stderr" },
      { text: "  File \"site-packages/httpx/_transports/default.py\", line 101, in map_httpcore_exceptions raise mapped_exc(message) from exc", ts: now - 3990, stream: "stderr" },
    ], true);
  }
  if (FLOOD > 0) flood(FLOOD, now);
}

function flood(n: number, now: number) {
  const keys = [keyOf("demo", "pay-page", "web/web"), keyOf("demo", "pay-page", "image-api/api"), keyOf("demo", MAIN, "auth/api")];
  const kinds: Kind[] = ["web", "api", "auth"];
  const start = now - 6 * 3600_000;
  const step = (5 * 3600_000) / n;
  const batches = keys.map(() => [] as { text: string; ts: number; stream?: "stdout" | "stderr" }[]);
  for (let i = 0; i < n; i++) {
    const k = i % 3;
    const ts = Math.floor(start + i * step);
    if (i > 0 && i % 997 === 0) {
      for (const l of crashLines(8011, ts)) batches[k].push(l);
      continue;
    }
    const l = LIVE[kinds[k]](8001);
    batches[k].push({ text: l[i % l.length], ts });
  }
  keys.forEach((k, i) => pushLog(k, batches[i], true));
}

// ---- orchestration (simplified model of the Rust supervisor) --------------------------------

const isActiveKey = (key: string) => {
  const s = runtime.get(key)?.status;
  return s === "starting" || s === "running";
};

// ---- terminals: every service is a terminal, and so is whatever the user opens (a tiny pretend shell) ----------------------

const SHELLS: ShellInfo[] = [
  { id: "pwsh", name: "PowerShell 7", path: "C:\\Program Files\\PowerShell\\7\\pwsh.exe" },
  { id: "powershell", name: "Windows PowerShell", path: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" },
  { id: "cmd", name: ZE("命令提示符 (cmd)", "Command Prompt (cmd)"), path: "C:\\Windows\\System32\\cmd.exe" },
  { id: "git-bash", name: "Git Bash", path: "C:\\Program Files\\Git\\bin\\bash.exe" },
];
interface MTerm {
  info: TermInfo;
  vars: Record<string, string>;
  line: string;
  timer: ReturnType<typeof setInterval> | null;
  stop: () => void;
  /** the service this is the shell of */
  key?: string;
  scroll: string;
  end: number;
}
const terms = new Map<string, MTerm>();
let termSeq = 0;
const E = "\x1b";
const BS = String.fromCharCode(92);
const CRLF = String.fromCharCode(13, 10);
const BEL = String.fromCharCode(7);

/** The shell integration of PowerShell (OSC 633): the command line, its start and its end with the exit code. */
const oscStart = (cmd: string) => `${E}]633;E;${btoa(String.fromCharCode(...new TextEncoder().encode(cmd)))}${BEL}${E}]633;C${BEL}`;
const oscEnd = (code: number) => `${E}]633;D;${code}${BEL}`;
/** what the shell reports when Ctrl+C ends a program (STATUS_CONTROL_C_EXIT) */
const INTERRUPTED = -1073741510;

function promptOf(t: MTerm) {
  return t.info.shell === "cmd" ? `\r\n${t.info.cwd}>` : t.info.shell === "git-bash" ? `\r\n${E}[32mdemo@PC ${E}[33m${t.info.cwd.replace(/\\/g, "/")}${E}[0m\r\n$ ` : `${E}[32mPS ${t.info.cwd}>${E}[0m `;
}

/** Output of a terminal: kept (a terminal shown later has its history) and sent. */
function termOut(t: MTerm, data: string) {
  t.scroll += data;
  t.end += data.length;
  emit("term-output", { id: t.info.id, data, end: t.end });
}

/** What a service's terminal shows before anything is typed: the history (`scrolls`), then the prompt unless something runs. */
const scrolls = new Map<string, string>();
const svcTerms = new Map<string, MTerm>();

const PS_PATH = (path: string) => path.replace(/\//g, "\\");

function svcTerm(key: string): MTerm {
  let t = svcTerms.get(key);
  if (t) return t;
  const [pid, env, short] = key.split("::");
  const p = proj(pid)!;
  const [repo] = short.split("/");
  const service = short.split("/")[1];
  const info0 = view(p).environments.flatMap((e) => e.services).find((s) => s.key === key);
  const eff = effective(p, env).filter((x) => x.repo === repo);
  const id = `m${++termSeq}`;
  const vars: Record<string, string> = {};
  for (const s of eff) for (const v of s.env) if (!(v.name in vars)) vars[v.name] = v.value;
  // the same shell a new terminal gets (the default one, else the first found), like the backend
  const sh = SHELLS.find((x) => x.id === settings.default_shell) ?? SHELLS[0];
  const info: TermInfo = { id, shell: sh.id, shell_name: sh.name, pid: rnd(3000, 9000), cwd: PS_PATH(info0?.worktree ?? `${C}\\${repo}`), cols: 120, rows: 30, exited: false, owner: key };
  t = { info, vars, line: "", timer: null, stop: () => t && t.timer && clearInterval(t.timer), key, scroll: "", end: 0 };
  void service;
  const past = scrolls.get(key) ?? "";
  t.scroll = past;
  t.end = past.length;
  // a running service shows what it printed; otherwise a prompt waits
  if (!isActiveKey(key)) {
    const first = past ? "" : sh.id === "cmd" ? ZE(`Microsoft Windows [版本 10.0.19045.6466]\r\n(c) Microsoft Corporation。保留所有权利。\r\n`, `Microsoft Windows [Version 10.0.19045.6466]\r\n(c) Microsoft Corporation. All rights reserved.\r\n`) : "";
    t.scroll += first + promptOf(t).replace(/^\r\n/, past ? "" : "");
    t.end = t.scroll.length;
  }
  terms.set(id, t);
  svcTerms.set(key, t);
  setRt(key, { term: id });
  return t;
}

const defaultCmd = (key: string): string => {
  const [pid] = key.split("::");
  const p = proj(pid)!;
  const s = view(p).environments.flatMap((e) => e.services).find((x) => x.key === key);
  return s?.default_command ?? "";
};

/** What Kovra assembles for a service. */
/** `bare`: without the port arguments (ServiceInfo.shown_command) */
function assemble(p: MProject, repo: string, service: string, port: number | null, bare = false): string {
  const def = p.repos.find((r) => r.name === repo)?.services[service];
  if (def?.cmd) return bare ? withoutPortArgs(def.cmd) : def.cmd;
  switch (def?.launcher) {
    case "vite":
    case "next":
      return bare ? "npm run dev" : `npm run dev -- --port ${port ?? 3000}`;
    case "python-script":
      return "python run.py";
    default:
      return "npm run dev";
  }
}

/** envs::without_port_args */
function withoutPortArgs(cmd: string): string {
  const out: string[] = [];
  for (const t of cmd.split(/\s+/).filter(Boolean)) {
    if (/\{\{\s*port\s*\}\}/.test(t)) {
      const prev = out[out.length - 1];
      if (!t.startsWith("-") && prev && prev.startsWith("-") && !prev.includes("=") && prev !== "--" && (/^-p$/i.test(prev) || /^--urls$/i.test(prev) || /port/i.test(prev))) out.pop();
      continue;
    }
    out.push(t);
  }
  while (out[out.length - 1] === "--") out.pop();
  return out.join(" ");
}

function createTerm(pid: string, env: string, service: string, shell: string | null, cols: number, rows: number): TermInfo {
  const p = proj(pid)!;
  const eff = effective(p, env).find((x) => `${x.repo}/${x.service}` === service);
  if (!eff) throw ZE(`工作树里没有服务 ${service}`, `No service ${service} in the environment`);
  const sh = SHELLS.find((x) => x.id === shell) ?? SHELLS[0];
  const id = `m${++termSeq}`;
  const vars: Record<string, string> = {};
  for (const v of eff.env) vars[v.name] = v.value;
  const info: TermInfo = { id, shell: sh.id, shell_name: sh.name, pid: rnd(3000, 9000), cwd: eff.cwd.replace(/\//g, "\\"), cols, rows, exited: false, owner: null };
  const t: MTerm = { info, vars, line: "", timer: null, stop: () => t.timer && clearInterval(t.timer), scroll: "", end: 0 };
  terms.set(id, t);
  setTimeout(() => termOut(t, (sh.id === "cmd" ? ZE(`Microsoft Windows [版本 10.0.19045.6466]\r\n(c) Microsoft Corporation。保留所有权利。\r\n`, `Microsoft Windows [Version 10.0.19045.6466]\r\n(c) Microsoft Corporation. All rights reserved.\r\n`) : sh.id === "git-bash" ? "" : `${E}[2mPowerShell 7.4.6${E}[0m\r\n`) + promptOf(t)), 30);
  return info;
}

/** A line typed into a shell (user terminals and service terminals alike); the answer, and the prompt after it. */
function runLine(t: MTerm, cmd: string): string {
  const c = cmd.trim();
  const out: string[] = [];
  const echo = /^echo\s+(.*)$/i.exec(c);
  if (!c) return promptOf(t).replace(/^\r\n/, "");
  const ps = t.info.shell !== "cmd" && t.info.shell !== "git-bash";
  // PowerShell reports the end of a command with its exit code, in front of the next prompt
  let code = 0;
  if (echo) {
    const text = echo[1].replace(/%(\w+)%/g, (_m, n: string) => t.vars[n] ?? `%${n}%`).replace(/\$env:(\w+)/gi, (_m, n: string) => t.vars[n] ?? "");
    out.push(text.replace(/^["']|["']$/g, ""));
  } else if (/^\$env:(\w+)$/i.test(c)) out.push(t.vars[/^\$env:(\w+)$/i.exec(c)![1]] ?? "");
  else if (/^git status/.test(c)) out.push("On branch feature/pay-page", "Your branch is up to date with 'origin/feature/pay-page'.", "", `${E}[32mnothing to commit, working tree clean${E}[0m`);
  else if (/^npm -v/.test(c)) out.push("10.9.2");
  else if (/RawUI\.WindowSize|mode con/.test(c)) out.push(`W=${t.info.cols} H=${t.info.rows}`);
  else if (/^ping -t/.test(c)) {
    let n = 0;
    out.push(ZE("正在 Ping 127.0.0.1 具有 32 字节的数据:", "Pinging 127.0.0.1 with 32 bytes of data:"));
    t.timer = setInterval(() => termOut(t, ZE(`来自 127.0.0.1 的回复: 字节=32 时间<1ms TTL=128 (${++n})\r\n`, `Reply from 127.0.0.1: bytes=32 time<1ms TTL=128 (${++n})\r\n`)), 400);
    return out.join("\r\n") + "\r\n";
  } else if (/^(cls|clear)$/i.test(c)) return `${E}[2J${E}[H` + promptOf(t).replace(/^\r\n/, "");
  else {
    code = 1;
    out.push(ZE(`${c.split(/\s+/)[0]} : 无法将“${c.split(/\s+/)[0]}”项识别为 cmdlet、函数、脚本文件或可运行程序的名称。`, `${c.split(/\s+/)[0]} : The term '${c.split(/\s+/)[0]}' is not recognized as the name of a cmdlet, function, script file, or operable program.`));
  }
  return out.join("\r\n") + "\r\n" + (ps ? oscEnd(code) : "") + promptOf(t);
}

/** A start command (an `npm run dev ...`, `python run.py`, `uvicorn ...`): the demo pretends it runs. */
const START_LIKE = /^(npm|pnpm|yarn|python|uvicorn|node|java|mvn|\.\\mvnw)\b.*(dev|start|run|serve|uvicorn|\.py|\.js|spring-boot)/i;

function writeTerm(id: string, data: string): null {
  const t = terms.get(id);
  if (!t) throw ZE("这个终端已经关闭", "This terminal is closed");
  typed.push(data);
  for (const ch of data) {
    if (ch === "\x03") {
      if (t.key && isActiveKey(t.key)) {
        // the user pressed Ctrl+C in a service's terminal: that is a stop, not a crash
        void stopKey(t.key);
      } else if (t.timer) {
        clearInterval(t.timer);
        t.timer = null;
        termOut(t, `^C\r\n${t.info.shell === "cmd" ? "" : oscEnd(INTERRUPTED)}${promptOf(t)}`);
      } else termOut(t, "^C\r\n" + promptOf(t).replace(/^\r\n/, ""));
      t.line = "";
    } else if (ch === "\r") {
      const cmd = t.line;
      t.line = "";
      const ps = t.info.shell !== "cmd" && t.info.shell !== "git-bash";
      const mark = ps && cmd.trim() ? oscStart(cmd.trim()) : "";
      if (!t.key && cmd.trim() === "exit") {
        // the shell ends: the window drops the tab
        t.info.exited = true;
        emit("term-exit", { id: t.info.id, code: 0 });
        continue;
      }
      if (t.key && cmd.trim() === "exit" && !isActiveKey(t.key)) {
        // the shell of a service ends: it has none until somebody asks for one
        t.info.exited = true;
        svcTerms.delete(t.key);
        scrolls.delete(t.key);
        emit("term-exit", { id: t.info.id, code: 0 });
        setRt(t.key, { term: null });
        continue;
      }
      if (t.key && START_LIKE.test(cmd.trim()) && !isActiveKey(t.key)) {
        // the user types a start command: it runs, its port begins to listen, so it is the service's current command
        termOut(t, `${mark}\r\n`);
        void runByHand(t.key, cmd.trim());
      } else termOut(t, `${mark}\r\n${runLine(t, cmd)}`);
    } else if (ch === "\x7f") {
      if (t.line) {
        t.line = t.line.slice(0, -1);
        termOut(t, "\b \b");
      }
    } else if (ch >= " " && !data.startsWith(E)) {
      t.line += ch;
      termOut(t, ch);
    }
  }
  return null;
}

async function startEnvKeys(pid: string, env: string, skip: ReadonlySet<string> = new Set()) {
  const p = proj(pid)!;
  const v = view(p).environments.find((e) => e.id === env)!;
  const gen = epochs.get(`${pid}::${env}`) ?? 0;
  const keys = new Map<string, number | null>();
  for (const s of v.services) if (!skip.has(s.key)) keys.set(s.key, s.port);
  await Promise.all([...keys].map(([k, port]) => launch(p, k, port, `${pid}::${env}`, gen)));
}

/** 全部启动: services whose ports external processes hold are asked about first (`choice`: end them, or leave them). */
async function startEnvChecked(pid: string, env: string, choice?: ExternalChoice): Promise<StartEnvResult> {
  const v = view(proj(pid)!).environments.find((e) => e.id === env)!;
  const blocks = v.services.filter((s) => !isActiveKey(s.key)).map((s) => blockOf(s.key, s.port)).filter((b): b is ExternalBlock => !!b);
  if (blocks.length && !choice) return { started: false, conflicts: [], external: blocks };
  if (choice === "kill") {
    for (const b of blocks) if (mockExt.includes(b.process)) endExternal(b.process);
    await sleep(300);
  }
  void startEnvKeys(pid, env, new Set(choice === "skip" ? blocks.map((b) => b.key) : []));
  return { started: true, conflicts: [], external: [] };
}

/** Lines the service prints: into its log, and into its terminal. */
function say(key: string, lines: string[]) {
  pushLog(key, lines.map((text) => ({ text })));
}

/** Kovra types the start command into the terminal (the current one: the user's, else the assembled one). */
async function launch(p: MProject, key: string, port: number | null, epoch: string, gen: number, typed?: string) {
  if (isActiveKey(key)) return;
  const short = key.split("::")[2];
  const rt0 = runtime.get(key);
  const t = svcTerm(key);
  stale.delete(key);
  const cmd = typed ?? rt0?.custom_command ?? defaultCmd(key);
  const prepare = p.settings.auto_prepare && short.startsWith("web/") && q.get("prepare") !== "0" && !installed.has(key);
  if (prepare) installed.add(key);
  const line = prepare ? `pnpm install; if ($?) { ${cmd} }` : cmd;
  const pid = rnd(30000, 60000);
  setRt(key, { ...blank(), term: t.info.id, custom_command: rt0?.custom_command ?? null, status: "starting", pid: null, started_at_ms: Date.now() });
  t.line = "";
  termOut(t, `${line}${t.info.shell === "cmd" ? "" : oscStart(line)}\r\n`);
  if (prepare) {
    await sleep(500);
    say(key, ["Packages: +312", "Done in 6.4s"]);
  }
  setRt(key, { pid });
  say(key, startLines(kindOf(short), port ?? 0, false, pid));
  await sleep(1500);
  if ((epochs.get(epoch) ?? 0) !== gen) return;
  setRt(key, { status: "running" });
  say(key, startLines(kindOf(short), port ?? 0, true, pid).slice(1));
}
const installed = new Set<string>();

/** The user typed a start command into a service's terminal: it runs; the port begins to listen, so it becomes the current command. */
async function runByHand(key: string, cmd: string) {
  const p = proj(key.split("::")[0])!;
  const short = key.split("::")[2];
  const s = view(p).environments.flatMap((e) => e.services).find((x) => x.key === key);
  const pid = rnd(30000, 60000);
  setRt(key, { ...blank(), term: svcTerm(key).info.id, custom_command: runtime.get(key)?.custom_command ?? null, status: "starting", pid, started_at_ms: Date.now() });
  say(key, startLines(kindOf(short), s?.port ?? 0, false, pid));
  await sleep(900);
  if (!isActiveKey(key)) return;
  const def = s?.default_command ?? "";
  setRt(key, { status: "running", custom_command: cmd === def ? null : cmd });
  say(key, startLines(kindOf(short), s?.port ?? 0, true, pid).slice(1));
}

async function stopKey(key: string) {
  if (!isActiveKey(key)) {
    setRt(key, { blocked_by: null });
    return;
  }
  const t = svcTerm(key);
  // Ctrl+C: the terminal shows it and is back at its prompt
  termOut(t, `^C\r\n${t.info.shell === "cmd" ? "" : oscEnd(INTERRUPTED)}${promptOf(t)}`);
  setRt(key, { status: "stopped", pid: null, started_at_ms: null, exited_at_ms: Date.now(), exit_code: null });
}

function liveTick() {
  const now = Date.now();
  for (const [key, rt] of runtime) {
    if (rt.status !== "running" || Math.random() > 0.55) continue;
    // (the progress-bar demo owns that terminal: a line of its own in the middle of the bar would only confuse it)
    if (LOG_DEMO && key === keyOf("demo", "pay-page", "web/web")) continue;
    const short = key.split("::")[2];
    const arr = LIVE[kindOf(short)](8001);
    pushLog(key, [{ text: arr[rnd(0, arr.length - 1)], ts: now }]);
  }
  const pay = keyOf("demo", "pay-page", "image-api/api");
  const rt = runtime.get(pay);
  if (rt?.status === "starting" && rt.started_at_ms && now - rt.started_at_ms > 30_000 && !epochs.has("demo::pay-page")) {
    setRt(pay, { status: "running" });
    say(pay, startLines("api", 8011, true, rt.pid ?? 1).slice(1));
  }
}

// ---- add project / launchers ----------------------------------------------------------------

const LAUNCHER_PORT: Record<string, [string | null, number, "env" | "arg" | "script"]> = {};
const L = (id: string, name: string, group: string, category: Launcher["category"], port_env: string | null, default_port: number, cmd: string, mode?: "script"): Launcher => {
  LAUNCHER_PORT[id] = [port_env, default_port, mode ?? (port_env ? "env" : "arg")];
  return { id, name, group, category, port_mode: mode ?? (port_env ? "env" : "arg"), port_env, default_port, cmd, restart_patterns: mockRestartPatterns(id) };
};
/** What 「配置文件变动时自动重启」 starts with per preset (as `cfgwatch::restart_patterns_for`). */
function mockRestartPatterns(id: string): string[] {
  if (id.startsWith("spring-boot")) return ["src/main/resources/application*.yml", "src/main/resources/application*.yaml", "src/main/resources/application*.properties", ".env"];
  if (["vite", "next", "nuxt", "astro", "remix", "umi"].includes(id)) return [];
  return [".env", ".env.*"];
}
const JAVA = "Java";
const PY = "Python";
const JS = "JavaScript / TypeScript";
const GO = "Go";
const DOTNET = ".NET";
const RUBY = "Ruby";
const PHP = "PHP";
const RUST = "Rust";
const LAUNCHERS: Launcher[] = [
  L("spring-boot-maven", "Spring Boot · Maven", JAVA, "backend", "SERVER_PORT", 8080, "mvn spring-boot:run"),
  L("spring-boot-gradle", "Spring Boot · Gradle", JAVA, "backend", "SERVER_PORT", 8080, "gradle bootRun"),
  L("quarkus-maven", "Quarkus · Maven", JAVA, "backend", "QUARKUS_HTTP_PORT", 8080, "mvn quarkus:dev"),
  L("quarkus-gradle", "Quarkus · Gradle", JAVA, "backend", "QUARKUS_HTTP_PORT", 8080, "gradle quarkusDev"),
  L("micronaut", "Micronaut", JAVA, "backend", "MICRONAUT_SERVER_PORT", 8080, "mvn mn:run"),
  L("django", "Django", PY, "backend", null, 8000, "python manage.py runserver {{port}}"),
  L("fastapi", "FastAPI", PY, "backend", null, 8000, "python -m uvicorn main:app --reload --port {{port}}"),
  L("flask", "Flask", PY, "backend", null, 5000, "python -m flask run --port {{port}}"),
  L("streamlit", "Streamlit", PY, "backend", null, 8501, "python -m streamlit run app.py --server.port {{port}}"),
  L("uvicorn", "ASGI · Uvicorn", PY, "backend", null, 8000, "python -m uvicorn main:app --port {{port}}"),
  L("python-script", ZE("Python 脚本", "Python script"), PY, "backend", null, 8000, "python run.py", "script"),
  L("go", "Go", GO, "backend", "PORT", 8080, "go run ."),
  L("dotnet", ".NET (ASP.NET Core)", DOTNET, "backend", null, 5000, "dotnet run --urls http://127.0.0.1:{{port}}"),
  L("rails", "Ruby on Rails", RUBY, "backend", null, 3000, "bin/rails server -p {{port}}"),
  L("laravel", "PHP Laravel", PHP, "backend", null, 8000, "php artisan serve --port={{port}}"),
  L("rust", "Rust (actix-web / axum / rocket / warp)", RUST, "backend", "PORT", 8080, "cargo run"),
  L("vite", "Vite", JS, "frontend", null, 5173, "npm run dev -- --port {{port}}"),
  L("next", "Next.js", JS, "frontend", null, 3000, "npm run dev -- -p {{port}}"),
  L("nuxt", "Nuxt", JS, "frontend", null, 3000, "npm run dev -- --port {{port}}"),
  L("cra", "Create React App", JS, "frontend", "PORT", 3000, "npm run start"),
  L("vue-cli", "Vue CLI", JS, "frontend", null, 8080, "npm run serve -- --port {{port}}"),
  L("angular", "Angular", JS, "frontend", null, 4200, "npm run start -- --port {{port}}"),
  L("astro", "Astro", JS, "frontend", null, 4321, "npm run dev -- --port {{port}}"),
  L("remix", "Remix", JS, "frontend", "PORT", 3000, "npm run dev"),
  L("umi", "Umi", JS, "frontend", "PORT", 8000, "npm run dev"),
  L("nestjs", "NestJS", JS, "backend", "PORT", 3000, "npm run start:dev"),
  L("node", ZE("Node 服务", "Node service"), JS, "backend", "PORT", 3000, "npm run dev"),
];

const PRESET = {
  shop: "C:\\Users\\demo\\work\\shop",
  web: "C:\\Users\\demo\\work\\shop\\shop-web",
  api: "C:\\Users\\demo\\work\\shop\\shop-api",
  auth: "C:\\Users\\demo\\work\\shop\\shop-auth",
  legacy: "C:\\Users\\demo\\work\\legacy-tool",
  notGit: "C:\\Users\\demo\\design-system\\packages\\tokens",
  /** a repository called `auth` that is not the project's own `auth` (the name clash of 添加服务) */
  clash: "C:\\Users\\demo\\work\\other\\auth",
};

let pickerCalls = 0;
/** Mock of the system folder picker. ?picker=parent|unknown|error|twins (two folders with the same name) */
export async function mockPickFolders(): Promise<string[]> {
  pickerCalls++;
  const mode = q.get("picker");
  if (mode === "parent") return [PRESET.shop];
  if (mode === "twins") return [`${C}\\auth`, PRESET.clash];
  if (mode === "error") return [PRESET.notGit, PRESET.web];
  if (mode === "unknown") return [PRESET.legacy, PRESET.web];
  return pickerCalls === 1 ? [PRESET.web, PRESET.api, PRESET.auth] : [PRESET.notGit];
}

const wtOf = (path: string, branch: string): Worktree => ({ path: path.replace(/\\/g, "/"), head: "3f9c2d1a7b6e5d4c3b2a1908f7e6d5c4b3a29180", branch, bare: false, detached: false, prunable: false });

function findRepos(path: string): RepoFound[] {
  if (path === PRESET.shop) return [PRESET.web, PRESET.api, PRESET.auth].map((p) => ({ name: p.split("\\").pop()!, path: p }));
  if ([PRESET.web, PRESET.api, PRESET.auth, PRESET.legacy, PRESET.clash].includes(path) || inspectKnown(path)) return [{ name: path.split("\\").pop()!, path }];
  if (path === PRESET.notGit) return [];
  throw ZE(`目录不存在：${path}`, `Folder does not exist: ${path}`);
}

/** The inspection of a repository (or one of its worktrees) a mock project already has: the real one finds the same repository again. */
function inspectKnown(path: string): RepoInspection | null {
  const norm = (x: string) => x.replace(/\\/g, "/").toLowerCase();
  for (const p of projects) {
    for (const r of p.repos) {
      const w = r.worktrees.find((x) => norm(x.path) === norm(path));
      if (!w) continue;
      const matched: RepoInspection["matched"] = {};
      for (const [n, d] of Object.entries(r.services)) {
        const l = LAUNCHERS.find((x) => x.id === d.launcher);
        if (l) matched[n] = { launcher: l.id, category: l.category };
      }
      return { name: dirOf(w.path), path: w.path, worktrees: r.worktrees.map((x) => wtOf(x.path, x.branch ?? "main")), kind: Object.values(r.services)[0]?.launcher ?? "unknown", services: structuredClone(r.services), matched };
    }
  }
  return null;
}

function inspect(path: string): RepoInspection {
  const one = (name: string, id: string, svc: string, def: ServiceDef): RepoInspection => {
    const l = LAUNCHERS.find((x) => x.id === id);
    return { name, path, worktrees: [wtOf(path, "main")], kind: id, services: { [svc]: def }, matched: l ? { [svc]: { launcher: id, category: l.category } } : {} };
  };
  if (path === PRESET.web) return one("shop-web", "vite", "web", { launcher: "vite", port: 3000, port_env: "VITE_DEV_PORT" });
  if (path === PRESET.api) return one("shop-api", "python-script", "api", { launcher: "python-script", port: 8001, port_env: "SHOP_API_PORT" });
  if (path === PRESET.auth) return { ...one("shop-auth", "kovra", "api", { launcher: "custom", cmd: "python run.py", port: 8000 }), matched: {} };
  if (path === PRESET.clash) return one("auth", "python-script", "api", { launcher: "python-script", port: 8002, port_env: "AUTH_PORT" });
  const known = inspectKnown(path);
  if (known) return known;
  if (path === PRESET.legacy) return { name: "legacy-tool", path, worktrees: [wtOf(path, "main")], kind: "unknown", services: {}, matched: {} };
  if (path === PRESET.notGit) throw ZE("所选目录不是 git 仓库的根目录。最近的上级仓库：C:\\Users\\demo\\design-system", "The chosen folder isn't the root of a git repository. The nearest repository above it: C:\\Users\\demo\\design-system");
  throw ZE(`目录不存在：${path}`, `Folder does not exist: ${path}`);
}

function launcherDef(id: string, cwd = ""): ServiceDef {
  const [port_env, port] = LAUNCHER_PORT[id] ?? [null, 8000];
  const def: ServiceDef = { launcher: id, port };
  if (port_env) def.port_env = port_env;
  if (cwd) def.cwd = cwd;
  return def;
}

// ---- command surface ------------------------------------------------------------------------

/** The value of a variable in the project's own configuration files (what the program reads when started by hand). */
const PROJECT_VALUES: Record<string, { value: string; file: string }> = {
  "web/web|VITE_API_PROXY_TARGET": { value: "http://127.0.0.1:8001", file: "vite.config.ts" },
  "web/web|VITE_AUTH_SERVICE_PROXY_TARGET": { value: "http://127.0.0.1:8000", file: "vite.config.ts" },
  "image-api/api|AUTH_ALLOWED_ORIGINS": { value: "http://127.0.0.1:3000,http://localhost:3000,http://192.0.2.10:3000", file: ".env" },
  "image-api/api|AUTH_SERVICE_BASE_URL": { value: "http://127.0.0.1:8000", file: ".env" },
};

/** The same value as read from one environment's own worktree (`<env>|<repo/service>|<variable>`): 686-search still points at an old backend port. */
const WORKTREE_VALUES: Record<string, { value: string; file: string }> = {
  "686-search|web/web|VITE_API_PROXY_TARGET": { value: "http://127.0.0.1:8002", file: ".env.development" },
};

const normUrl = (u: string) => u.trim().replace(/\/+$/, "");

/** Port of an address such as `http://127.0.0.1:8000/api` (mirror of `url_port` in envs.rs, the common cases). */
function urlPort(v: string): number | null {
  const m = /^(?:([a-z]+):\/\/)?(?:[^/@]*@)?(\[[^\]]*\]|[^/:?#]*)(?::(\d+))?/i.exec(v.trim());
  if (!m) return null;
  if (m[3]) return Number(m[3]);
  const scheme = m[1]?.toLowerCase();
  return scheme === "http" || scheme === "ws" ? 80 : scheme === "https" || scheme === "wss" ? 443 : null;
}

/** Mirror of `link_hint` in envs.rs: where a connection whose target is not in the environment ends up. */
function linkHint(label: string, value: string | undefined, main: ServiceInfo | undefined): LinkHint {
  const unknown: LinkHint = { kind: "unknown", warn: false, message: ZE("按项目配置，Kovra 不设置", "As the project configures it; Kovra doesn't set it") };
  const cfg = value != null ? urlPort(value) : null;
  if (cfg == null) return unknown;
  if (!main || main.port == null) return { ...unknown, config_port: cfg };
  const up = main.status === "running" || main.status === "starting" || main.status === "external";
  if (main.port !== cfg) return { kind: "other_port", warn: true, message: ZE(`配置指向端口 ${cfg}，但主目录的 ${label} 现在在端口 ${main.port}`, `The configuration points to port ${cfg}, but ${label} in the main environment is on port ${main.port} now`), config_port: cfg, main_port: main.port };
  if (up) return { kind: "running", warn: false, message: ZE(`请求会发到主目录的 ${label}（端口 ${cfg}，运行中）`, `Requests go to ${label} in the main environment (port ${cfg}, running)`), config_port: cfg, main_port: main.port };
  return { kind: "stopped", warn: true, message: ZE(`主目录的 ${label} 没在运行（配置指向端口 ${cfg}）`, `${label} in the main environment isn't running (the configuration points to port ${cfg})`), config_port: cfg, main_port: main.port };
}

/** Mirror of `link_value` in envs.rs. */
function linkValue(mode: LinkMode, host: string, port: number, current?: string): Pick<EffectiveLink, "state" | "value"> {
  if (mode === "replace") {
    const v = `http://${host}:${port}`;
    return current != null && normUrl(current) === v ? { state: "same" } : { state: "set", value: v };
  }
  if (current == null) return { state: "no_value" };
  const items: string[] = [];
  for (const it of current.split(",").map((x) => x.trim()).filter(Boolean)) if (!items.some((x) => normUrl(x) === normUrl(it))) items.push(it);
  let added = false;
  for (const h of ["localhost", "127.0.0.1"]) {
    const a = `http://${h}:${port}`;
    if (!items.some((x) => normUrl(x) === a)) {
      items.push(a);
      added = true;
    }
  }
  return added ? { state: "set", value: items.join(",") } : { state: "same" };
}

const ENCODING_VARS: [string, string][] = [
  ["PYTHONUTF8", "1"],
  ["PYTHONIOENCODING", "utf-8"],
  ["FORCE_COLOR", "1"],
  ["CLICOLOR_FORCE", "1"],
  ["PY_COLORS", "1"],
  ["UVICORN_USE_COLORS", "1"],
  ["SPRING_OUTPUT_ANSI_ENABLED", "ALWAYS"],
  ["JAVA_TOOL_OPTIONS", "-Dstdout.encoding=UTF-8 -Dstderr.encoding=UTF-8 -Dsun.stdout.encoding=UTF-8 -Dsun.stderr.encoding=UTF-8"],
];

function effective(p: MProject, envId: string): EffectiveService[] {
  const v = view(p);
  const env = v.environments.find((e) => e.id === envId) ?? v.environments[0];
  return env.services.map((s): EffectiveService => {
    const def = defOf(p, s) ?? {};
    const owner = env;
    const main = v.environments[0];
    // the name in the lists: the repository, plus the service when the repository has several
    const labelOf = (short: string) => {
      const [repo, svc] = short.split("/");
      return main.services.filter((x) => x.repo === repo).length > 1 ? `${repo} · ${svc}` : repo;
    };
    const vars: EffectiveService["env"] = [];
    for (const [k, val] of Object.entries(def.env ?? {})) vars.push({ name: k, value: val, source: "service" });
    if (def.profile) vars.push({ name: "SPRING_PROFILES_ACTIVE", value: def.profile, source: "service" });
    const links: EffectiveLink[] = [];
    for (const l of def.links ?? []) {
      const t = owner.services.find((x) => `${x.repo}/${x.service}` === l.service);
      const mode = l.mode ?? "replace";
      const cur = WORKTREE_VALUES[`${envId}|${s.repo}/${s.service}|${l.env}`] ?? PROJECT_VALUES[`${s.repo}/${s.service}|${l.env}`];
      // the target is not in this environment: nothing is set, and the project's value is explained instead
      const r = !t ? ({ state: "not_in_env" } as Pick<EffectiveLink, "state" | "value">) : t.port ? linkValue(mode, l.host ?? "127.0.0.1", t.port, cur?.value) : ({ state: "no_port" } as Pick<EffectiveLink, "state" | "value">);
      if (r.value != null) vars.push({ name: l.env, value: r.value, source: "link", from: l.service, mode });
      const hint = !t && mode === "replace" ? { hint: linkHint(labelOf(l.service), cur?.value, main.services.find((x) => `${x.repo}/${x.service}` === l.service)) } : {};
      links.push({ env: l.env, service: l.service, mode, ...r, ...(cur ? { project_value: cur.value, project_file: cur.file } : {}), ...hint });
    }
    if (def.port_env && s.port) vars.push({ name: def.port_env, value: String(s.port), source: "kovra" });
    vars.push({ name: "KOVRA_ENV", value: owner.id, source: "generic" });
    // UTF-8 / colour variables of the backend (process/encoding.rs); explicit values win
    for (const [n, v] of ENCODING_VARS) if (!vars.some((x) => x.name === n)) vars.push({ name: n, value: v, source: "generic" });
    if (s.port) vars.push({ name: "KOVRA_PORT", value: String(s.port), source: "generic" });
    return {
      key: s.key,
      repo: s.repo,
      service: s.service,
      cmd: def.cmd ?? "",
      custom: !def.launcher || def.launcher === "custom",
      cwd: s.worktree,
      worktree: s.worktree,
      port: s.port,
      url: s.url,
      wait_for: s.wait_for,
      ready_log: null,
      env: vars,
      links,
    };
  });
}

function options(p: MProject, repo: string, service: string): ServiceOptions {
  const def = p.repos.find((r) => r.name === repo)?.services[service];
  if (!def) throw ZE(`服务 ${repo}/${service} 不存在`, `Service ${repo}/${service} does not exist`);
  const control: ServiceOptions["port_control"] = def.port_env ? { kind: "env", name: def.port_env } : (def.cmd ?? "").includes("{{port}}") || (def.launcher && !["custom", "python-script"].includes(def.launcher)) ? { kind: "arg" } : { kind: "none" };
  const l = LAUNCHERS.find((x) => x.id === def.launcher);
  const single = singleOf(def);
  return {
    single,
    single_basis: single ? singleBasisOf(def, single) : null,
    scripts: l?.group === JS ? ["dev", "build", "preview", "start:local", "lint"] : [],
    profiles: def.launcher?.startsWith("spring-boot") ? ["dev", "local", "test"] : [],
    port_control: control,
    can_change_port: control.kind !== "none",
    default_port: def.port ?? null,
    category: l?.category ?? null,
  };
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function newForm(p: MProject): NewEnvForm {
  return {
    repos: p.repos.map((r) => {
      const defs = Object.values(r.services);
      const single = defs.length > 0 && defs.every((d) => singleOf(d));
      const first = single ? singleOf(defs[0]) : null;
      const basis = first ? singleBasisOf(defs[0], first) : null;
      return {
        repo: r.name,
        selectable: true,
        reason: single ? ZE(`只能运行一份：${basis}`, `Single instance only: ${basis}`) : null,
        single: first,
        basis,
        selected: p.settings.last_repos ? p.settings.last_repos.includes(r.name) : !single,
        base: p.settings.base_branches[r.name] ?? "main",
        branches: ["main", "develop", ...r.worktrees.map((w) => w.branch).filter((b): b is string => !!b && b !== "main"), ...(r.remote ?? [])],
      };
    }),
    dir_pattern: p.settings.dir_pattern,
    branch_pattern: p.settings.branch_pattern,
  };
}

function genericProject(draft: Project): MProject {
  const base = slug(draft.name) || "project";
  let id = base;
  for (let n = 2; projects.some((x) => x.id === id); n++) id = `${base}-${n}`;
  return {
    id,
    name: draft.name,
    repos: draft.repos.map((r) => ({ ...r, services: structuredClone(r.services), worktrees: [{ path: r.path, branch: "main" }] })),
    envs: [],
    ports: {},
    userPorts: {},
    settings: { ...SETTINGS },
  };
}

const toProject = (p: MProject): Project => ({
  id: p.id,
  name: p.name,
  repos: p.repos.map((r) => ({ name: r.name, path: r.path, services: r.services })),
  envs: p.envs.map((e) => ({ id: e.id, name: e.name, hidden: e.hidden, members: e.members })),
  settings: p.settings,
});

const dirOf = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path;

/** `*` and `?` wildcards, case-insensitive (mirror of `glob_match` in wtops.rs). */
function globMatch(pattern: string, text: string): boolean {
  const re = new RegExp("^" + pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "i");
  return re.test(text);
}

function branchList(r: MRepo, w: MWorktree): BranchList {
  const used = (branch: string) => {
    const o = r.worktrees.find((x) => x.branch === branch && x.path !== w.path);
    return o ? { path: o.path, label: o.path === r.path ? ZE("主目录", "main folder") : dirOf(o.path), is_main_dir: o.path === r.path } : null;
  };
  const locals = [...new Set([...r.worktrees.map((x) => x.branch).filter((b): b is string => !!b), ...(r.extra ?? [])])];
  return {
    worktree: w.path,
    current: w.branch,
    detached: !w.branch,
    branches: [
      ...locals.map((name) => ({ name, remote: false, local_name: name, current: name === w.branch, used_in: used(name) })),
      ...(r.remote ?? []).map((name) => ({ name, remote: true, local_name: name.replace(/^[^/]+\//, ""), current: false, used_in: null })),
    ],
  };
}

/** Services of every environment that run in `path`. */
function servicesIn(p: MProject, repo: string, path: string): ServiceInfo[] {
  const out: ServiceInfo[] = [];
  for (const e of view(p).environments) for (const s of e.services) if (s.repo === repo && s.worktree === path && !out.some((o) => o.key === s.key)) out.push(s);
  return out;
}

/** What git says when changes are in the way (the mock treats `release/2.3` as the conflicting branch). */
const CONFLICT_BRANCH = "release/2.3";

async function mockSwitch(p: MProject, repo: string, worktree: string, req: SwitchRequest): Promise<SwitchResult> {
  const r = p.repos.find((x) => x.name === repo);
  const w = r?.worktrees.find((x) => x.path === worktree);
  if (!r || !w) throw ZE(`${worktree} 不是 ${repo} 的工作树`, `${worktree} is not a worktree of ${repo}`);
  const branch = req.branch.trim();
  if (!branch) throw ZE("请选择或填写分支名", "Choose or enter a branch name");
  let target = branch;
  if (req.create) {
    if (branchList(r, w).branches.some((b) => !b.remote && b.name === branch)) throw ZE(`已经有名为 ${branch} 的分支，请换一个名字，或直接切换到它`, `A branch named ${branch} already exists; pick another name, or switch to it`);
  } else if (req.remote) {
    target = branch.replace(/^[^/]+\//, "");
  } else {
    if (w.branch === branch) return { branch, changed: false, restarted: [] };
    const other = r.worktrees.find((x) => x.branch === branch && x.path !== w.path);
    if (other) throw ZE(`分支 ${branch} 已在 ${other.path === r.path ? ZE("主目录", "main folder") : dirOf(other.path)} 中使用（${other.path}），同一个分支不能同时在两个目录签出。`, `Branch ${branch} is in use in ${other.path === r.path ? "the main folder" : dirOf(other.path)} (${other.path}); a branch can't be checked out in two folders at once.`);
  }
  const running = servicesIn(p, repo, worktree).filter((s) => isActiveKey(s.key));
  mockSwitching.add(worktree);
  emit("envs-changed", { project_id: p.id });
  try {
    for (const s of running) await stopKey(s.key);
    await sleep(900);
    if (w.dirty?.length && target === CONFLICT_BRANCH) {
      throw `error: Your local changes to the following files would be overwritten by checkout:\n\tsrc/views/Pay.vue\nPlease commit your changes or stash them before you switch branches.\nAborting`;
    }
    if (req.create) (r.extra ??= []).push(branch);
    else if (req.remote) r.remote = (r.remote ?? []).filter((x) => x !== branch);
    w.branch = target;
    if (!req.create && !req.remote && r.extra) r.extra = r.extra.filter((x) => x !== target);
  } finally {
    // back to the state before the switch, also when it failed
    for (const s of running) {
      const gen = epochs.get(`${p.id}::${s.key.split("::")[1]}`) ?? 0;
      void launch(p, s.key, s.port, `${p.id}::${s.key.split("::")[1]}`, gen);
    }
    mockSwitching.delete(worktree);
    emit("envs-changed", { project_id: p.id });
  }
  return { branch: target, changed: true, restarted: running.map((s) => `${s.repo}/${s.service}`) };
}

// ---- ports the user chooses (mirror of ports.rs) ---------------------------------------------

/** Programs that "listen" on a port in the demo (the occupied-port warning). */
const BUSY_PORTS: Record<number, [string, number]> = { 5432: ["postgres.exe", 4012], 6379: ["redis-server.exe", 7788], 9229: ["node.exe", 1234] };

function checkPort(p: MProject, envId: string, short: string, port: number): PortCheck {
  const v = view(p);
  const e = v.environments.find((x) => x.id === envId);
  if (!e) return { error: ZE(`工作树 ${envId} 不存在`, `Environment ${envId} does not exist`), warnings: [] };
  const s = e.services.find((x) => `${x.repo}/${x.service}` === short);
  if (!s) return { error: ZE(`服务 ${short} 不存在`, `Service ${short} does not exist`), warnings: [] };
  if (s.single) return { error: ZE("这个服务没有设置端口变量，Kovra 无法更改它的端口", "This service has no port variable, so Kovra can't change its port"), warnings: [] };
  if (s.port == null) return { error: ZE("这个服务没有可以指定的端口", "This service has no port to set"), warnings: [] };
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: ZE("端口必须是 1–65535 的整数", "The port must be a whole number from 1 to 65535"), warnings: [] };
  for (const o of v.environments) {
    const t = o.services.find((x) => x.key !== s.key && x.port === port);
    if (t) return { error: ZE(`已被 ${o.name} / ${t.service} 使用`, `Already used by ${o.name} / ${t.service}`), warnings: [] };
  }
  const warnings: string[] = [];
  if (port < 1024) warnings.push(ZE("系统端口可能需要管理员权限", "System ports may need administrator rights"));
  const busy = BUSY_PORTS[port];
  if (busy && !(isActiveKey(s.key) && s.port === port)) warnings.push(ZE(`正被 ${busy[0]}（PID ${busy[1]}）占用，启动时会失败`, `Held by ${busy[0]} (PID ${busy[1]}); starting will fail`));
  return { error: null, warnings };
}

/** What every service that connects to `targetKey` would get, per service key. */
function linkedSnapshot(p: MProject, targetKey: string): Map<string, { env: string; envName: string; short: string; vars: string }> {
  const out = new Map<string, { env: string; envName: string; short: string; vars: string }>();
  for (const e of view(p).environments) {
    const eff = effective(p, e.id);
    for (const s of e.services) {
      const links = defOf(p, s)?.links ?? [];
      if (!links.some((l) => e.services.find((x) => `${x.repo}/${x.service}` === l.service)?.key === targetKey)) continue;
      out.set(s.key, { env: e.id, envName: e.name, short: `${s.repo}/${s.service}`, vars: JSON.stringify(eff.find((x) => x.key === s.key)?.env ?? []) });
    }
  }
  return out;
}

function setPort(p: MProject, envId: string, short: string, port: number | null): PortChange {
  const check = port == null ? checkPort(p, envId, short, 1024) : checkPort(p, envId, short, port);
  if (check.error) throw check.error;
  const target = view(p).environments.find((e) => e.id === envId)!.services.find((x) => `${x.repo}/${x.service}` === short)!;
  const before = linkedSnapshot(p, target.key);
  const k = `${envId}|${short}`;
  delete p.ports[k];
  if (port == null) delete p.userPorts[k];
  else p.userPorts[k] = port;
  const after = linkedSnapshot(p, target.key);
  const affected: AffectedService[] = [];
  for (const [key, a] of after) {
    if (before.get(key)?.vars === a.vars) continue;
    affected.push({ key, env: a.env, env_name: a.envName, service: a.short, running: isActiveKey(key) });
    if (svcTerms.has(key)) stale.add(key);
  }
  if (svcTerms.has(target.key)) stale.add(target.key);
  emit("envs-changed", { project_id: p.id });
  const now = view(p).environments.find((e) => e.id === envId)!.services.find((x) => `${x.repo}/${x.service}` === short)!;
  return { port: now.port, source: now.port_source, warnings: port == null ? [] : check.warnings, affected };
}

function allKeysOf(p: MProject, envId: string): string[] {
  return view(p).environments.find((e) => e.id === envId)?.services.map((s) => s.key) ?? [];
}

// ---- git graph ------------------------------------------------------------------------------

const histories = new Map<string, History>();
const historyOf = (r: MRepo): History => {
  let h = histories.get(r.name);
  if (!h) {
    const names = (r.worktrees.map((w) => w.branch).filter(Boolean) as string[]).concat(r.extra ?? []);
    const size = r.name === "web" ? 200 : r.name === "notes-site" ? 90 : r.name === "auth" ? 45 : 70;
    h = buildHistory({ name: r.name, local: [...new Set(names)], remote: r.remote ?? [], size }, Date.now());
    // origin/main and origin/develop exist in every demo repository
    for (const n of ["main", "develop"]) if (!h.refs.some((x) => x.name === `origin/${n}`)) {
      const local = h.refs.find((x) => x.kind === "local" && x.name === n);
      if (local) h.refs.push({ name: `origin/${n}`, kind: "remote", target: local.target });
    }
    histories.set(r.name, h);
  }
  return h;
};

const gitNorm = (x: string) => x.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();
const samePath = (a: string, b: string) => gitNorm(a) === gitNorm(b);

async function mockGit(cmd: string, p: MProject, a: Record<string, unknown>): Promise<unknown> {
  const path = a.repoPath as string;
  const r = p.repos.find((x) => samePath(x.path, path) || x.worktrees.some((w) => samePath(w.path, path)));
  if (!r) throw ZE(`${path} 不是这个项目的仓库或工作树`, `${path} is not a repository or worktree of this project`);
  if (GIT_SLOW) await sleep(GIT_SLOW);
  if (GIT_LOG === "notrepo") throw ZE("这个目录不是 git 仓库", "This folder is not a git repository");
  if (GIT_LOG === "error") throw ZE("fatal: 无法读取仓库：index file corrupt", "fatal: index file corrupt");
  const h = historyOf(r);
  const w = r.worktrees.find((x) => samePath(x.path, path));
  const branch = w ? w.branch : "main";
  const refHead = branch ? h.refs.find((x) => x.kind === "local" && x.name === branch)?.target : undefined;
  const head = { hash: refHead ?? w?.head ?? h.detachedAt, branch: refHead ? branch : null };
  if (cmd === "git_commit_detail") return historyDetail(h, a.hash as string);
  if (GIT_LOG === "empty") return { commits: [], refs: [], head: null, head_branch: null, detached: false, more: false, empty: true };
  const limit = GIT_PAGE ? Math.min(a.limit as number, GIT_PAGE) : (a.limit as number);
  return historyPage(h, a.scope as "all" | "head", head, a.skip as number, limit, (a.filter as GitLogFilter | null) ?? null);
}

/** The commands of the Git page (status, diff, commit ...): the repository and worktree are checked like the backend does. */
async function mockGitCmd(cmd: string, p: MProject, a: Record<string, unknown>): Promise<unknown> {
  const path = a.path as string;
  const r = p.repos.find((x) => samePath(x.path, path) || x.worktrees.some((w) => samePath(w.path, path)));
  if (!r) throw ZE(`${path} 不是这个项目的仓库或工作树`, `${path} is not a repository or worktree of this project`);
  if (GIT_SLOW) await sleep(GIT_SLOW);
  if (GIT_LOG === "notrepo") throw ZE("这个目录不是 git 仓库", "This folder is not a git repository");
  if (GIT_LOG === "error") throw ZE("fatal: 无法读取仓库：index file corrupt", "fatal: index file corrupt");
  const w = r.worktrees.find((x) => samePath(x.path, path));
  const dir = w?.path ?? r.path;
  const hooks: BranchHooks = {
    repo: r.name,
    locals: () => {
      const names = [...new Set([...r.worktrees.map((x) => x.branch).filter((b): b is string => !!b), ...(r.extra ?? [])])];
      return names.map((name) => {
        const o = r.worktrees.find((x) => x.branch === name && x.path !== dir);
        return { name, used_in: o ? { path: o.path, label: o.path === r.path ? ZE("主目录", "main folder") : dirOf(o.path) } : null };
      });
    },
    remoteOnly: () => r.remote ?? [],
    current: () => (w ? w.branch : "main"),
    setBranch: (name) => {
      if (!w) return;
      const old = w.branch;
      // the branch we leave stays in the list when no other worktree has it
      if (old && old !== name && !r.worktrees.some((x) => x !== w && x.branch === old) && !(r.extra ?? []).includes(old)) (r.extra ??= []).push(old);
      w.branch = name;
      if (name && r.extra) r.extra = r.extra.filter((x) => x !== name);
      if (name) r.remote = (r.remote ?? []).filter((x) => x !== `origin/${name}`);
    },
    addLocal: (name) => void ((r.extra ??= []).includes(name) || r.extra.push(name)),
    removeLocal: (name) => void (r.extra = (r.extra ?? []).filter((x) => x !== name)),
    renameLocal: (from, to) => {
      r.extra = (r.extra ?? []).map((x) => (x === from ? to : x));
      for (const x of r.worktrees) if (x.branch === from) x.branch = to;
    },
    removeRemote: (name) => void (r.remote = (r.remote ?? []).filter((x) => x !== name)),
    commits: (skip, n) => {
      const h = historyOf(r);
      const head = hooks.headHash();
      return historyPage(h, "head", { hash: head, branch: w ? w.branch : "main" }, skip, Math.max(n, 0)).commits;
    },
    changed: () => emit("envs-changed", { project_id: p.id }),
    history: () => historyOf(r),
    headHash: () => {
      const h = historyOf(r);
      return h.refs.find((x) => x.kind === "local" && x.name === (w ? w.branch : "main"))?.target ?? w?.head ?? h.detachedAt;
    },
    setDetachedHead: (hash) => {
      if (w) w.head = hash ?? undefined;
    },
  };
  return mockGitWork(cmd, { path: dir, branch: w ? w.branch : "main", running: () => servicesIn(p, r.name, dir).filter((s) => isActiveKey(s.key)).map((s) => `${s.repo}/${s.service}`), emit, hooks }, a);
}

const unreadableNow = () => (window as unknown as { __mockUnreadable?: Record<string, string> }).__mockUnreadable ?? {};

async function handle(cmd: string, a: Record<string, unknown>): Promise<unknown> {
  const pid = (a.projectId ?? a.id) as string;
  switch (cmd) {
    case "list_projects": {
      // window.__mockUnreadable = { demo: "why" }: the files of these projects cannot be read
      const bad = unreadableNow();
      return {
        projects: projects.filter((p) => !bad[p.id]).map(toProject),
        unreadable: projects.filter((p) => bad[p.id]).map((p) => ({ id: p.id, name: p.name, path: `C:\\Users\\demo\\.kovra\\projects\\${p.id}.yaml`, error: bad[p.id] })),
      };
    }
    case "settings_notice":
      return (window as unknown as { __mockSettingsNotice?: string }).__mockSettingsNotice ?? null;
    case "get_project": {
      const p = proj(a.id as string);
      if (!p) throw ZE(`项目 ${a.id} 不存在`, `Project ${a.id} does not exist`);
      return toProject(p);
    }
    case "create_project": {
      const p = genericProject(a.project as Project);
      // links between the repositories are recognised by the real backend; the mock finds the typical one
      const web = p.repos.find((r) => r.services.web?.launcher === "vite");
      const api = p.repos.find((r) => r.services.api && r.name !== web?.name);
      if (web && api) web.services.web.links = [{ env: "VITE_API_PROXY_TARGET", service: `${api.name}/api`, auto: true, mode: "replace" }];
      projects.push(p);
      return toProject(p);
    }
    case "rename_project": {
      const p = proj(a.id as string);
      if (p) p.name = a.name as string;
      return null;
    }
    case "delete_project": {
      const at = projects.findIndex((p) => p.id === a.id);
      if (at >= 0) projects.splice(at, 1);
      return null;
    }
    case "save_service": {
      const p = proj(a.projectId as string);
      const r = p?.repos.find((x) => x.name === a.repo);
      if (!r) throw ZE("仓库不存在", "The repository does not exist");
      r.services[a.service as string] = a.def as ServiceDef;
      emit("envs-changed", { project_id: p!.id });
      return null;
    }
    case "add_repos": {
      if (ADD_FAIL) throw ZE("无法写入项目文件：磁盘已满（演示）", "Couldn't write the project file: the disk is full (demo)");
      const p = proj(pid);
      if (!p) throw ZE(`项目 ${pid} 不存在`, `Project ${pid} does not exist`);
      const list = a.repos as { name: string; path: string; services: Record<string, ServiceDef> }[];
      if (!list.length) throw ZE("请至少添加一个仓库", "Add at least one repository");
      const norm = (x: string) => x.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
      for (const r of list) {
        const name = r.name.trim();
        if (!name || /[/\\]|::/.test(name)) throw ZE(`仓库名“${name}”不合法（不能为空，不能包含 / \\ ::）`, `The repository name “${name}” is invalid (it can't be empty or contain / \\ ::)`);
        const known = p.repos.find((o) => norm(o.path) === norm(r.path) || o.worktrees.some((w) => norm(w.path) === norm(r.path)));
        if (known) throw ZE(`${r.path} 已在项目里（仓库 ${known.name}）`, `${r.path} is already in the project (repository ${known.name})`);
        if (p.repos.some((o) => o.name.toLowerCase() === name.toLowerCase())) throw ZE(`项目里已经有名为 ${name} 的仓库，请换一个名字`, `The project already has a repository named ${name}; pick another name`);
      }
      for (const [i, r] of list.entries()) {
        if (list.some((o, j) => j > i && o.name.trim().toLowerCase() === r.name.trim().toLowerCase())) throw ZE(`要添加的仓库里有两个叫 ${r.name.trim()} 的，请换一个名字`, `Two of the repositories to add are named ${r.name.trim()}; rename one`);
      }
      for (const r of list) {
        const services = structuredClone(r.services);
        for (const d of Object.values(services)) if (d.launcher && d.launcher !== "custom") delete d.cmd;
        p.repos.push({ name: r.name.trim(), path: r.path, services, worktrees: [{ path: r.path, branch: "main" }] });
      }
      emit("envs-changed", { project_id: p.id });
      return toProject(p);
    }
    case "usage_history":
      return demoHistory(a.since == null ? null : Number(a.since));
    case "nearby_projects": {
      if (q.get("near") === "0") return [];
      const near = (name: string, kinds: string[], services = 1, paths = [`${C}\\${name}`], parts = [name]) => ({ name, paths, kinds, services, parts, touched_ms: Date.now() });
      // (these three can really be added in the demo)
      return [near("travel", ["Vite", "Python"], 2, [PRESET.web, PRESET.api], ["web", "image-api"]), near("recipes", ["Go"], 1, [PRESET.auth]), near("garden", ["Next.js"]), near("tax-tool", ["Rust"]), near("photo-wall", ["Rails"]), near("radio", ["Spring Boot"], 3, undefined, ["gateway", "player", "stations"])];
    }
    case "list_tasks":
      return a.projectId === "demo"
        ? [
            { id: "web:test", repo: "web", name: "test", cmd: "npm run test", cwd: "", from: "package.json" },
            { id: "web:build", repo: "web", name: "build", cmd: "npm run build", cwd: "", from: "package.json" },
            { id: "image-api:test", repo: "image-api", name: "test", cmd: "pytest", cwd: "", from: "" },
            { id: "auth:migrate", repo: "auth", name: "migrate", cmd: "python manage.py migrate", cwd: "", from: "" },
          ]
        : [];
    case "task_runs":
      return [];
    case "task_logs":
      return [];
    case "stop_task":
      return null;
    case "run_task": {
      const id = String(a.id);
      const key = `${a.projectId}::${a.env}::task:${id}`;
      const base = { key, project_id: String(a.projectId), env: String(a.env), id, name: id.split(":")[1], cmd: id.split(":")[1] === "build" ? "npm run build" : "npm run test", exit_code: null as number | null, started_at_ms: Date.now(), ended_at_ms: null as number | null, from_seq: taskSeq + 1 };
      const say = (text: string) => emit("log-batch", { key, lines: [{ seq: ++taskSeq, ts_ms: Date.now(), text }] });
      emit("task-status", { ...base, state: "running" });
      setTimeout(() => say(" RUN  v2.1.8"), 300);
      setTimeout(() => say(" ✓ src/cart.test.ts (12 tests) 48ms"), 900);
      setTimeout(() => say(id === "auth:migrate" ? "django.db.utils.OperationalError: could not connect to server" : " Tests  12 passed (12)"), 1700);
      setTimeout(() => emit("task-status", { ...base, state: id === "auth:migrate" ? "failed" : "done", exit_code: id === "auth:migrate" ? 1 : 0, ended_at_ms: Date.now() }), 1900);
      return { ...base, state: "running" };
    }
    case "command_choices": {
      // what the backend's detection would offer: the repository's own services, then scripts and entry files
      const p = proj(pid);
      const r = p?.repos.find((x) => x.name === a.repo);
      if (!p || !r) throw ZE(`仓库 ${a.repo} 不存在`, `Repository ${a.repo} does not exist`);
      const out: CommandChoice[] = Object.entries(r.services).map(([name, d]) => ({
        label: withoutPortArgs(d.cmd || (d.script ? `npm run ${d.script}` : d.launcher === "python-script" ? "python run.py" : `npm run dev`)),
        cmd: d.cmd || (d.script ? `npm run ${d.script}` : d.launcher === "python-script" ? "python run.py" : d.launcher === "vite" ? "npm run dev -- --port {{port}}" : `npm run dev`),
        group: ZE("识别到的服务", "Detected services"),
        name,
        def: structuredClone(d),
      }));
      const extra: Record<string, CommandChoice[]> = {
        "image-api": [
          { label: ".venv\\Scripts\\python.exe worker.py", cmd: ".venv\\Scripts\\python.exe worker.py", group: ZE("Python 入口文件", "Python entry files"), name: "worker", def: { launcher: "custom", cmd: ".venv\\Scripts\\python.exe worker.py" } },
          { label: ".venv\\Scripts\\python.exe scheduler.py", cmd: ".venv\\Scripts\\python.exe scheduler.py", group: ZE("Python 入口文件", "Python entry files"), name: "scheduler", def: { launcher: "custom", cmd: ".venv\\Scripts\\python.exe scheduler.py", port: 9300, port_env: "SCHEDULER_PORT" } },
        ],
        web: [
          { label: "npm run storybook", cmd: "npm run storybook", group: ZE("package.json 脚本", "package.json scripts"), name: "storybook", def: { launcher: "node", script: "storybook", port: 6006 } },
          { label: "npm run mock", cmd: "npm run mock", group: ZE("package.json 脚本", "package.json scripts"), name: "mock", def: { launcher: "node", script: "mock" } },
          { label: "npm run dev", cmd: "npm run dev -- --port {{port}}", group: ZE("admin/package.json 脚本", "admin/package.json scripts"), name: "dev", def: { launcher: "vite", script: "dev", cwd: "admin", port: 5180 } },
        ],
      };
      await sleep(150);
      return [...out, ...(extra[r.name] ?? [])];
    }
    case "add_service": {
      if (ADD_FAIL) throw ZE("无法写入项目文件：磁盘已满（演示）", "Couldn't write the project file: the disk is full (demo)");
      const p = proj(pid);
      const r = p?.repos.find((x) => x.name === a.repo);
      if (!p || !r) throw ZE(`仓库 ${a.repo} 不存在`, `Repository ${a.repo} does not exist`);
      const name = a.service as string;
      const def = structuredClone(a.def as ServiceDef);
      if (!/^[A-Za-z0-9_-]+$/.test(name)) throw ZE("服务名只能包含字母、数字、- 和 _", "The service name may contain only letters, digits, - and _");
      if (!(def.cmd ?? "").trim() && (!def.launcher || def.launcher === "custom")) throw ZE("请填写启动命令", "Enter a start command");
      if (Object.keys(r.services).some((k) => k.toLowerCase() === name.toLowerCase())) throw ZE(`${r.name} 里已经有名为 ${name} 的服务`, `${r.name} already has a service named ${name}`);
      r.services[name] = { ...def, launcher: def.launcher ?? "custom" };
      emit("envs-changed", { project_id: p.id });
      return null;
    }
    case "remove_service": {
      const p = proj(pid);
      const r = p?.repos.find((x) => x.name === a.repo);
      const name = a.service as string;
      if (!p || !r || !r.services[name]) throw ZE(`服务 ${a.repo}/${name} 不存在`, `Service ${a.repo}/${name} does not exist`);
      const short = `${r.name}/${name}`;
      for (const k of [keyOf(p.id, MAIN, short), ...p.envs.map((e) => keyOf(p.id, e.id, short))]) await stopKey(k);
      delete r.services[name];
      const empty = Object.keys(r.services).length === 0;
      const dropRepo = empty && !!a.removeRepo;
      if (dropRepo) {
        p.repos = p.repos.filter((x) => x !== r);
        for (const e of p.envs) delete e.members[r.name];
      }
      for (const o of p.repos) {
        for (const d of Object.values(o.services)) {
          d.links = (d.links ?? []).filter((l) => l.service !== short);
          if (d.wait_for) d.wait_for = d.wait_for.filter((w) => w !== short);
        }
      }
      for (const k of Object.keys(p.ports)) if (k.endsWith(`|${short}`)) delete p.ports[k];
      for (const k of Object.keys(p.userPorts)) if (k.endsWith(`|${short}`)) delete p.userPorts[k];
      emit("envs-changed", { project_id: p.id });
      return { repo_removed: dropRepo, repo_empty: empty };
    }
    case "save_project_settings": {
      const p = proj(a.projectId as string);
      const s = a.settings as Project["settings"];
      if (!s.dir_pattern.includes("{env}") || !s.branch_pattern.includes("{env}")) throw ZE("命名规则里需要包含 {env}，否则不同工作树会重名", "The naming pattern needs {env}, or environments would get the same names");
      if (p) p.settings = s;
      return null;
    }
    case "rescan_links":
      return 2;
    case "service_options":
      return options(proj(a.projectId as string)!, a.repo as string, a.service as string);
    case "find_repos":
      return findRepos(a.path as string);
    case "inspect_repo":
      return inspect(a.path as string);
    case "list_launchers":
      return LAUNCHERS;
    case "launcher_service":
      return launcherDef(a.id as string, (a.cwd as string) ?? "");
    case "get_environments": {
      const p = proj(a.projectId as string);
      if (!p) throw ZE(`项目 ${a.projectId} 不存在`, `Project ${a.projectId} does not exist`);
      const why = unreadableNow()[p.id];
      if (why) throw why;
      return view(p);
    }
    case "new_env_form":
      return newForm(proj(pid)!);
    case "create_env": {
      const p = proj(pid)!;
      const name = (a.name as string).trim();
      const repos = a.repos as NewEnvRepo[];
      if (p.envs.some((e) => e.name === name)) throw ZE(`已经有名为“${name}”的工作树`, `An environment named “${name}” already exists`);
      if (!repos.length) throw ZE("请至少勾选一个仓库", "Check at least one repository");
      await sleep(400);
      const members: Record<string, string | null> = {};
      for (const r of p.repos) {
        const picked = repos.find((x) => x.repo === r.name);
        if (picked) {
          const path = `C:\\Users\\demo\\code\\${p.settings.dir_pattern.replace("{repo}", r.name).replace("{env}", name)}`;
          r.worktrees.push({ path, branch: p.settings.branch_pattern.replace("{env}", name).replace("{repo}", r.name) });
          members[r.name] = path;
        } else members[r.name] = null;
      }
      p.settings.last_repos = repos.map((x) => x.repo);
      p.envs.push({ id: slug(name) || "env", name, members, source: "record" });
      emit("envs-changed", { project_id: p.id });
      return { id: slug(name) || "env", warnings: [] };
    }
    case "rename_env": {
      const e = proj(pid)!.envs.find((x) => x.id === a.env);
      if (e) e.name = a.name as string;
      return null;
    }
    case "hide_env":
    case "unhide_env": {
      const e = proj(pid)!.envs.find((x) => x.id === a.env);
      if (e) e.hidden = cmd === "hide_env";
      emit("envs-changed", { project_id: pid });
      return null;
    }
    case "delete_env": {
      const p = proj(pid)!;
      for (const k of allKeysOf(p, a.env as string)) await stopKey(k);
      if (a.removeWorktrees) {
        const at = p.envs.findIndex((e) => e.id === a.env);
        if (at >= 0) {
          const env = p.envs[at];
          // window.__mockHeld = "web": a program uses a file in the worktree of that repository
          const held = (window as unknown as { __mockHeld?: string }).__mockHeld;
          const dir = held ? (env.members[held] ?? env.leftover?.[held]) : null;
          if (held && dir) {
            env.members = Object.fromEntries(p.repos.map((r) => [r.name, null]));
            env.leftover = { [held]: dir };
            emit("envs-changed", { project_id: p.id });
            throw ZE(`工作树没有删干净，剩下的部分还留在列表里，处理好以后可以再删除一次。\n${held}：目录 ${dir} 里还有文件没能删除`, `The environment isn't fully deleted.\n${held}: some files in ${dir} couldn't be deleted`);
          }
          for (const r of p.repos) r.worktrees = r.worktrees.filter((w) => w.path !== env.members[r.name]);
          p.envs.splice(at, 1);
        }
      } else {
        const e = p.envs.find((x) => x.id === a.env);
        if (e) e.hidden = true;
      }
      emit("envs-changed", { project_id: p.id });
      return null;
    }
    case "set_member": {
      const p = proj(pid)!;
      const e = p.envs.find((x) => x.id === a.env);
      if (e) e.members[a.repo as string] = (a.worktree as string | null) ?? null;
      emit("envs-changed", { project_id: p.id });
      return null;
    }
    case "repo_worktrees": {
      const p = proj(pid)!;
      const r = p.repos.find((x) => x.name === a.repo)!;
      return r.worktrees.map(
        (w): WorktreeOption => ({
          path: w.path,
          branch: w.branch,
          detached: !w.branch,
          is_main_dir: w.path === r.path,
          used_by: p.envs.find((e) => e.members[r.name] === w.path)?.name ?? (w.path === r.path ? mainName() : null),
        }),
      );
    }
    case "list_branches": {
      const p = proj(pid)!;
      const r = p.repos.find((x) => x.name === a.repo);
      const w = r?.worktrees.find((x) => x.path === a.worktree);
      if (!r || !w) throw ZE(`${a.worktree} 不是 ${a.repo} 的工作树`, `${a.worktree} is not a worktree of ${a.repo}`);
      await sleep(120);
      return branchList(r, w);
    }
    case "switch_preflight": {
      const p = proj(pid)!;
      const r = p.repos.find((x) => x.name === a.repo);
      const w = r?.worktrees.find((x) => x.path === a.worktree);
      if (!r || !w) throw ZE(`${a.worktree} 不是 ${a.repo} 的工作树`, `${a.worktree} is not a worktree of ${a.repo}`);
      const running = servicesIn(p, r.name, w.path).filter((s) => isActiveKey(s.key));
      const pre: SwitchPreflight = { dirty: w.dirty ?? [], running: running.map((s) => `${s.repo}/${s.service}`) };
      return pre;
    }
    case "switch_branch":
      return mockSwitch(proj(pid)!, a.repo as string, a.worktree as string, a.request as SwitchRequest);
    case "git_log":
    case "git_commit_detail":
      return mockGit(cmd, proj(pid)!, a);
    case "git_status":
    case "git_file_diff":
    case "git_write_file":
    case "git_running":
    case "git_discard":
    case "git_delete_untracked":
    case "git_ignore":
    case "git_resolve":
    case "git_last_commit":
    case "git_commit":
    case "git_sync":
    case "git_branches":
    case "git_check_branch_name":
    case "git_resolve_ref":
    case "git_checkout":
    case "git_branch_rename":
    case "git_branch_delete":
    case "git_branch_restore":
    case "git_remote_branch_delete":
    case "git_update_branch":
    case "git_update_project":
    case "git_integrate":
    case "git_op_abort":
    case "git_op_continue":
    case "git_push_preview":
    case "git_push":
    case "git_compare":
    case "git_compare_worktree":
    case "git_ref_diff":
    case "git_log_authors":
    case "git_log_facts":
    case "git_log_unique":
    case "git_tracked_paths":
    case "git_pick":
    case "git_reset_plan":
    case "git_reset":
    case "git_undo_commit":
    case "git_reword":
    case "git_check_tag_name":
    case "git_tag_create":
    case "git_rev_files":
    case "git_compare_commits":
    case "git_op_skip":
    case "git_stash_list":
    case "git_stash_files":
    case "git_stash_push":
    case "git_stash_apply":
    case "git_stash_branch":
    case "git_stash_drop":
    case "git_stash_store":
    case "git_stash_clear":
    case "git_conflicts":
    case "git_conflict_sides":
    case "git_conflict_resolve":
    case "git_file_view":
    case "git_blame":
    case "git_file_history":
    case "git_file_restore":
    case "git_rebase_plan":
    case "git_rebase":
    case "git_tags":
    case "git_tag_remotes":
    case "git_tag_delete":
    case "git_tag_restore":
    case "git_tag_push":
    case "git_remotes":
    case "git_remote_check":
    case "git_remote_add":
    case "git_remote_rename":
    case "git_remote_set_url":
    case "git_remote_remove":
    case "git_rebase_plan_range":
    case "git_range_count":
    case "git_shelf_list":
    case "git_shelf_create":
    case "git_shelf_diff":
    case "git_shelf_patch":
    case "git_shelf_restore":
    case "git_shelf_delete":
    case "git_shelf_undelete":
    case "git_shelf_rename":
    case "git_patch_create":
    case "git_patch_commits":
    case "git_patch_check":
    case "git_patch_apply":
    case "git_apply_changes":
    case "git_get_versions":
    case "git_undo_apply":
    case "git_message_history":
    case "git_compare_paths":
      return mockGitCmd(cmd, proj(pid)!, a);
    case "git_save_text":
      return mockSaveText(String(a.dest), String(a.text));
    case "git_read_text":
      return mockReadText(String(a.src));
    case "git_cancel":
      return mockGitCancel(a.opId as string);
    case "git_watch":
    case "git_unwatch":
      return null;
    case "git_console":
      return mockGitConsole();
    case "git_console_clear":
      mockGitConsoleClear();
      return null;
    case "missing_local_files":
    case "sync_local_files": {
      const p = proj(pid)!;
      const env = p.envs.find((e) => e.id === a.env);
      const out: RepoFiles[] = [];
      for (const r of p.repos) {
        const path = env?.members[r.name];
        const w = path ? r.worktrees.find((x) => x.path === path) : undefined;
        if (!w || w.path === r.path || !w.missing?.length || (cmd === "sync_local_files" && a.repo && a.repo !== r.name)) continue;
        out.push({ repo: r.name, worktree: w.path, files: [...w.missing] });
        if (cmd === "sync_local_files") w.missing = [];
      }
      await sleep(cmd === "sync_local_files" ? 250 : 30);
      return out;
    }
    case "scan_local_files": {
      const p = proj(pid)!;
      const env = p.envs.find((e) => e.id === a.env);
      const out: RepoCandidates[] = [];
      for (const r of p.repos) {
        const path = env?.members[r.name];
        const w = path ? r.worktrees.find((x) => x.path === path) : undefined;
        if (!w || w.path === r.path) continue;
        const extra = (MISSING ? (MOCK_EXTRA_LOCAL[r.name] ?? []) : []).filter((f) => !w.copied?.includes(f));
        const files: LocalCandidate[] = [
          ...(w.missing ?? []).map((f) => ({ path: f, size: 180 + f.length * 37, suggested: true })),
          ...extra.map((f) => ({ path: f, size: 900 + f.length * 53, suggested: false })),
        ];
        out.push({ repo: r.name, worktree: w.path, files });
      }
      await sleep(120);
      return out;
    }
    case "copy_chosen_local_files": {
      const p = proj(pid)!;
      const env = p.envs.find((e) => e.id === a.env);
      const out: RepoFiles[] = [];
      for (const pick of a.picks as { repo: string; files: string[] }[]) {
        const r = p.repos.find((x) => x.name === pick.repo);
        const path = r && env?.members[r.name];
        const w = path ? r!.worktrees.find((x) => x.path === path) : undefined;
        if (!w) throw ZE(`${pick.repo} 不在这个工作树里`, `${pick.repo} is not in this environment`);
        w.missing = (w.missing ?? []).filter((f) => !pick.files.includes(f));
        w.copied = [...(w.copied ?? []), ...pick.files];
        out.push({ repo: pick.repo, worktree: w.path, files: pick.files });
      }
      await sleep(250);
      return out;
    }
    case "preview_local_files": {
      const p = proj(pid)!;
      const pats = (a.patterns as string[]).map((x) => x.trim()).filter(Boolean);
      return p.repos.map((r): RepoFiles => ({ repo: r.name, worktree: null, files: (r.localFiles ?? []).filter((f) => pats.some((g) => globMatch(g, f))) }));
    }
    case "get_effective_config":
      return effective(proj(pid)!, a.env as string);
    case "project_file_path":
      return `C:\\Users\\demo\\.kovra\\projects\\${pid}.yaml`;
    case "open_config":
      return a.repo ? `C:\\Users\\demo\\code\\${a.repo}\\.kovra.yaml` : `C:\\Users\\demo\\.kovra\\projects\\${pid}.yaml`;
    case "close_choice":
      return null;
    case "app_info":
      return {
        version: "1.0.0",
        debug_build: false,
        exe: "C:\\Users\\demo\\AppData\\Local\\Kovra\\kovra.exe",
        data_dir: "C:\\Users\\demo\\.kovra",
        projects_dir: "C:\\Users\\demo\\.kovra\\projects",
        logs_dir: "C:\\Users\\demo\\.kovra\\logs",
        settings_file: "C:\\Users\\demo\\.kovra\\settings.json",
        os: ZE("Windows 10（版本 19045.6456，x86_64）", "Windows 10 (build 19045.6456, x86_64)"),
        webview: "158.0.4370.33",
      };
    case "check_update": {
      const mode = q.get("update") ?? "none";
      if (mode === "slow") await sleep(3000);
      if (mode === "error") throw ZE("无法连接更新服务器，请检查网络", "Couldn't reach the update server. Check your network");
      // the feed's format (scripts/release-notes.mjs): the Chinese notes, a line of ---, the English ones; nonotes: an empty feed
      const notes = mode === "nonotes" ? "" : "- 修复了切换分支后服务偶尔不重启的问题\n- 日志页的搜索更快了\n\n---\n\n- Fixed services sometimes not restarting after a branch switch\n- Searching the log page is faster";
      const available = mode === "available" || mode === "slow" || mode === "nonotes" || mode === "nodownload" ? { version: "1.0.1", date: "2026-12-05", notes } : null;
      return { current: "1.0.0", available };
    }
    case "download_update": {
      if (q.get("update") === "nodownload") throw ZE("下载或读取更新失败，请检查网络后重试", "Downloading the update failed. Check your network and try again");
      for (let i = 1; i <= 10; i++) {
        await sleep(120);
        emit("update-progress", { downloaded: i * 2_000_000, total: 20_000_000 });
      }
      updateReady = true;
      return null;
    }
    case "install_update": {
      if (updateReady) return null;
      // ~3 s of progress, then it stays on 正在安装 (the real app exits here; the page must neither reload nor close)
      for (let i = 1; i <= 20; i++) {
        await sleep(150);
        emit("update-progress", { downloaded: i * 1_000_000, total: 20_000_000 });
      }
      return null;
    }
    case "cli_info":
      // ?cli=none: a build without the command line (the dev build), and the local API not started
      return q.get("cli") === "none"
        ? { path: null, on_path: false, api_port: null }
        : { path: "C:\\Users\\demo\\AppData\\Local\\Kovra\\bin\\kovra.exe", on_path: q.get("cli") !== "offpath", api_port: 51234 };
    case "cli_add_to_path":
      return { path: "C:\\Users\\demo\\AppData\\Local\\Kovra\\bin\\kovra.exe", on_path: true, api_port: 51234 };
    case "get_autostart":
      return { ...mockAutostart };
    case "set_autostart":
      if (q.get("autostartfail") === "1") throw ZE("写入注册表失败（Software\\Microsoft\\Windows\\CurrentVersion\\Run，错误 5）", "Couldn't write the registry (Software\\Microsoft\\Windows\\CurrentVersion\\Run, error 5)");
      mockAutostart = { supported: true, enabled: !!a.enabled, hidden: !!a.enabled && !!a.hidden, other_exe: null };
      return { ...mockAutostart };
    case "tools_info":
      return { vscode: q.get("novscode") !== "1", terminal: q.get("terminal") === "powershell" ? "powershell" : "wt" };
    case "open_in":
      return a.kind === "explorer" ? "explorer" : a.kind === "vscode" ? "vscode" : q.get("terminal") === "powershell" ? "powershell" : "wt";
    case "open_file_at":
      return q.get("novscode") === "1" ? "explorer" : "vscode";
    case "start_env":
      return startEnvChecked(pid, a.env as string, a.external as ExternalChoice | undefined);
    case "list_external":
    case "refresh_external":
      return sortedExt();
    case "kill_external": {
      const proc = mockExt.find((x) => x.pid === a.pid && x.created_at === a.createdAt);
      if (proc) return endExternal(proc);
      // a program outside the project that a port lookup found
      const outside = Object.entries(OUTSIDE).find(([, o]) => o.pid === a.pid && !o.protect);
      if (!outside) throw ZE("这个进程不在外部进程列表里（可能已经退出），没有结束它", "This process isn't in the external process list (it may have exited); it wasn't killed");
      delete OUTSIDE[Number(outside[0])];
      return [{ pid: outside[1].pid, name: outside[1].name, result: "ended" as const, message: null }];
    }
    case "lookup_port": {
      const o = OUTSIDE[a.port as number];
      if (!o) return null;
      const holder: PortHolder = { port: a.port as number, pid: o.pid, created_at: Date.now() - 3 * 86_400_000, name: o.name, cmdline: o.cmd || null, tree: [{ pid: o.pid, name: o.name, created_at: Date.now() - 3 * 86_400_000, mem: 380 * MB }], protected: o.protect ?? null };
      return holder;
    }
    case "take_over": {
      const p = proj(pid)!;
      const key = keyOf(pid, a.env as string, a.service as string);
      const proc = mockExt.find((x) => x.pid === a.pid && x.created_at === a.createdAt && x.services.some((v) => v.key === key));
      if (!proc) throw ZE(`这个进程已经不占用 ${a.service} 的端口了，请刷新后再试`, `This process no longer holds the port of ${a.service}; refresh and try again`);
      if (isActiveKey(key)) throw ZE(`${a.service} 已经在 Kovra 里运行了`, `${a.service} is already running in Kovra`);
      const ended = endExternal(proc);
      await sleep(400);
      const svc = view(p).environments.flatMap((e) => e.services).find((x) => x.key === key);
      void launch(p, key, svc?.port ?? null, `${pid}::${a.env}`, epochs.get(`${pid}::${a.env}`) ?? 0);
      return { ended };
    }
    case "stop_env":
    case "restart_env": {
      const p = proj(pid)!;
      epochs.set(`${pid}::${a.env}`, (epochs.get(`${pid}::${a.env}`) ?? 0) + 1);
      await sleep(STOP_MS);
      for (const k of allKeysOf(p, a.env as string)) await stopKey(k);
      if (cmd === "restart_env") return startEnvChecked(pid, a.env as string, a.external as ExternalChoice | undefined);
      return null;
    }
    case "start_service":
    case "restart_service": {
      const key = a.key as string;
      const [projectId, env, short] = key.split("::");
      const p = proj(projectId)!;
      if (cmd === "restart_service") {
        await sleep(STOP_MS);
        await stopKey(key);
      }
      const svc = view(p).environments.flatMap((e) => e.services).find((s) => s.key === key);
      const held = blockOf(key, svc?.port ?? null);
      if (held) {
        if (cmd === "restart_service") throw ZE(`端口 ${held.port} 被 ${held.process.name}（PID ${held.process.pid}）占用，没有启动`, `Port ${held.port} is held by ${held.process.name} (PID ${held.process.pid}); not started`);
        return { started: false, blocked_by_external: held } satisfies StartServiceResult;
      }
      // a start ends a pause of 「配置文件变动时自动重启」
      if (autoPaused.delete(key)) emit("envs-changed", { project_id: projectId });
      void launch(p, key, svc?.port ?? null, `${projectId}::${env}`, epochs.get(`${projectId}::${env}`) ?? 0);
      void short;
      return cmd === "restart_service" ? null : ({ started: true, blocked_by_external: null } satisfies StartServiceResult);
    }
    case "stop_service": {
      const [projectId, env] = (a.key as string).split("::");
      epochs.set(`${projectId}::${env}`, (epochs.get(`${projectId}::${env}`) ?? 0) + 1);
      await sleep(STOP_MS);
      await stopKey(a.key as string);
      return null;
    }
    case "get_logs": {
      const buf = logs.get(a.key as string);
      if (!buf) return [];
      const limit = (a.limit as number) ?? 1000;
      const after = a.afterSeq as number | undefined;
      return after == null ? buf.lines.slice(-limit) : buf.lines.filter((l) => l.seq > after).slice(0, limit);
    }
    case "clear_logs": {
      const buf = logs.get(a.key as string);
      if (buf) buf.lines = [];
      return null;
    }
    case "ensure_service_terminal": {
      const key = a.key as string;
      const had = svcTerms.has(key);
      const t = svcTerm(key);
      if (!had) {
        t.info.cols = a.cols as number;
        t.info.rows = a.rows as number;
      }
      return { id: t.info.id, shell: t.info.shell, shell_name: t.info.shell_name, cols: t.info.cols, rows: t.info.rows, created: !had };
    }
    case "term_snapshot": {
      const t = terms.get(a.id as string);
      if (!t) throw ZE("这个终端已经关闭", "This terminal is closed");
      return { data: t.scroll, end: t.end };
    }
    case "reset_service_command": {
      setRt(a.key as string, { custom_command: null });
      return null;
    }
    case "pin_service_command": {
      const key = a.key as string;
      const cmd = runtime.get(key)?.custom_command;
      if (!cmd) throw ZE("当前用的就是默认命令", "This is already the default command");
      const [projectId, , short] = key.split("::");
      const [repo, service] = short.split("/");
      const def = proj(projectId)?.repos.find((r) => r.name === repo)?.services[service];
      if (def) {
        def.launcher = "custom";
        def.cmd = cmd;
      }
      setRt(key, { custom_command: null });
      emit("envs-changed", { project_id: projectId });
      return cmd;
    }
    case "list_shells":
      return { shells: SHELLS, default: settings.default_shell && SHELLS.some((x) => x.id === settings.default_shell) ? settings.default_shell : SHELLS[0].id, windows_build: platformInfo().isMac ? null : 19045 };
    case "create_terminal":
      return createTerm(a.projectId as string, a.env as string, a.service as string, (a.shell as string | null) ?? settings.default_shell, a.cols as number, a.rows as number);
    case "check_service_port":
      return checkPort(proj(pid)!, a.env as string, a.service as string, a.port as number);
    case "set_service_port":
      return setPort(proj(pid)!, a.env as string, a.service as string, (a.port as number | null) ?? null);
    case "write_terminal":
      return writeTerm(a.id as string, a.data as string);
    case "resize_terminal": {
      const t = terms.get(a.id as string);
      if (t) {
        t.info.cols = a.cols as number;
        t.info.rows = a.rows as number;
      }
      return null;
    }
    case "close_terminal":
      terms.get(a.id as string)?.stop();
      terms.delete(a.id as string);
      return null;
    case "list_terminals":
      return [...terms.values()].map((t) => t.info);
    case "log_file_path": {
      const [projectId, env, short] = (a.key as string).split("::");
      return `C:\\Users\\demo\\.kovra\\logs\\${projectId}\\${env}\\${short.replace("/", "__")}.log`;
    }
    case "list_project_log_files": {
      const p = proj(a.projectId as string);
      if (!p) return [];
      const now = Date.now();
      const files: { path: string; env: string; repo: string; service: string; archive: number; size_bytes: number; modified_ms: number }[] = [];
      for (const [k, { lines }] of logs.entries()) {
        if (!k.startsWith(`${p.id}::`) || !lines.length) continue;
        const [, env, short] = k.split("::");
        const [repo, service = ""] = (short ?? "").split("/");
        const text = lines.map((l) => l.text).join("\n");
        files.push({
          path: `C:\\Users\\demo\\.kovra\\logs\\${p.id}\\${env}\\${repo}__${service}.log`,
          env,
          repo,
          service,
          archive: 0,
          size_bytes: text.length,
          modified_ms: lines[lines.length - 1]?.ts_ms ?? now,
        });
      }
      // also include one sample previous-run crash archive for demo/mock testing
      if (p.id === "demo") {
        files.push({
          path: `C:\\Users\\demo\\.kovra\\logs\\demo\\684-refund\\image-api__api.1.log`,
          env: "684-refund",
          repo: "image-api",
          service: "api",
          archive: 1,
          size_bytes: 612,
          modified_ms: now - 25 * 60_000,
        });
      }
      files.sort((x, y) => y.modified_ms - x.modified_ms || x.archive - y.archive);
      return files;
    }
    case "read_log_file": {
      const path = String(a.path ?? "");
      const tail = Number(a.tailLines ?? 5000);
      if (path.endsWith("image-api__api.1.log")) {
        const lines = [
          "INFO:     Started server process [21408]",
          "INFO:     Waiting for application startup.",
          "INFO:     Application startup complete.",
          "ERROR:    Exception in ASGI application",
          "Traceback (most recent call last):",
          '  File "src/app.py", line 84, in refund_handler',
          "    resp = await gateway.refund(order_id)",
          "TimeoutError: payment gateway did not respond within 5000ms",
          "INFO:     Shutting down",
        ];
        return { path, lines: lines.slice(-tail), total_lines: lines.length, truncated: lines.length > tail, size_bytes: lines.join("\n").length };
      }
      for (const [k, { lines: ls }] of logs.entries()) {
        const [projectId, env, short] = k.split("::");
        const expect = `C:\\Users\\demo\\.kovra\\logs\\${projectId}\\${env}\\${short.replace("/", "__")}.log`;
        if (expect === path) {
          const lines = ls.map((l) => l.text);
          return { path, lines: lines.slice(-tail), total_lines: lines.length, truncated: lines.length > tail, size_bytes: lines.join("\n").length };
        }
      }
      return { path, lines: [], total_lines: 0, truncated: false, size_bytes: 0 };
    }
    case "get_settings":
      return settings;
    case "save_settings":
      settings = a.settings as Settings;
      return null;
    case "system_language":
      return typeof navigator === "undefined" ? "zh-CN" : (navigator.languages?.[0] ?? navigator.language);
    case "running_summary": {
      const services = [...runtime.entries()].filter(([k]) => isActiveKey(k)).map(([key, r]) => ({ key, status: r.status }));
      return { count: services.length, services };
    }
    case "quit_app":
    case "set_unsaved":
      return null;
    default:
      throw ZE(`演示模式不支持命令 ${cmd}`, `The demo doesn't support the command ${cmd}`);
  }
}

let started = false;
function boot() {
  if (started) return;
  started = true;
  seed();
  seedExternal();
  setInterval(liveTick, 1500);
  // ?extbranch=1: the user switches web_pay to another branch in a terminal a few seconds after start-up (no event)
  if (q.get("extbranch") === "1") {
    setTimeout(() => {
      const w = demo.repos[0].worktrees.find((x) => x.path.endsWith("web_pay"));
      if (w) w.branch = "hotfix/pay-typo";
    }, 1500);
  }
  // ?discover=1: a worktree is created "in a terminal" a few seconds after start-up (automatic discovery)
  if (q.get("discover") === "1") {
    setTimeout(() => {
      demo.repos[0].worktrees.push({ path: `${C}\\web_700`, branch: "feature/700-search" });
      demo.envs.push({ id: "700-search", name: "700-search", source: "auto", members: { web: `${C}\\web_700`, "image-api": null, auth: null } });
    }, 2500);
  }
}

const FORMLAG = Number(q.get("formlag")) || 0;
let formCalls = 0;

/** The arguments each command was last called with, for the checks. */
const lastCalls: Record<string, Record<string, unknown>> = {};
(window as unknown as { __mockCalls?: typeof lastCalls }).__mockCalls = lastCalls;
/** Commands that fail, for the checks: `window.__mockFail = { list_projects: "why" }` (set before the page loads, or while it runs). */
const failOf = (cmd: string) => (window as unknown as { __mockFail?: Record<string, string> }).__mockFail?.[cmd];

export const mockBackend: Backend = {
  call: async <T>(cmd: string, args: Record<string, unknown> = {}) => {
    boot();
    // ?formlag=N: every second answer of the new-environment form takes N ms longer (development builds ask twice: React StrictMode)
    const lag = cmd === "new_env_form" && FORMLAG && ++formCalls % 2 === 0 ? FORMLAG : 0;
    await sleep((SLOW && (cmd === "get_environments" || cmd === "list_branches") ? SLOW : 20) + lag);
    lastCalls[cmd] = args;
    const why = failOf(cmd);
    if (why) throw why;
    return (await handle(cmd, args)) as T;
  },
  on: async (event, cb) => {
    boot();
    let set = listeners.get(event);
    if (!set) listeners.set(event, (set = new Set()));
    set.add(cb as (p: never) => void);
    return () => set.delete(cb as (p: never) => void);
  },
};
