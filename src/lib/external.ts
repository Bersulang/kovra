// Logic of the external processes page: filters, counts, texts. No runtime imports, so
// that `node --test` can run it directly.

import type { ExternalProc, SourceKind, TreeProc } from "./types";
import { sep, t } from "./i18n.ts";

/** The name of a listed process: with its id the start time makes it unique (ids are reused). */
export const extKey = (p: { pid: number; created_at: number }) => `${p.pid}:${p.created_at}`;

export type ExtFilter = "all" | "port" | "ghost" | "bg";

export const EXT_FILTERS: { id: ExtFilter; label: string }[] = [
  { id: "all", get label() { return t("全部"); } },
  { id: "port", get label() { return t("占用服务端口"); } },
  { id: "ghost", get label() { return t("幽灵"); } },
  { id: "bg", get label() { return t("后台运行"); } },
];

/** A process that holds the port of a service is "占用服务端口"; a process whose parent exited is a ghost (it can be both at once); any other is "后台运行". */
export const holdsPort = (p: ExternalProc) => p.services.length > 0;

/** Does the process belong to the segment? A ghost holding a service port appears in both 「占用服务端口」 and 「幽灵」 so the 幽灵 tab matches 「结束所有幽灵进程 (n)」. */
export function inFilter(p: ExternalProc, f: ExtFilter): boolean {
  return f === "all" || (f === "port" && holdsPort(p)) || (f === "ghost" && p.ghost) || (f === "bg" && !p.ghost && !holdsPort(p));
}

/** The counts behind the segments. */
export function extCounts(items: ExternalProc[]): Record<ExtFilter, number> {
  const n = (f: ExtFilter) => items.filter((p) => inFilter(p, f)).length;
  return { all: items.length, port: n("port"), ghost: n("ghost"), bg: n("bg") };
}

/** A plain number that can be a port: what the "按端口查找" row looks up. */
export function portQuery(q: string): number | null {
  const text = q.trim();
  if (!/^\d{1,5}$/.test(text)) return null;
  const n = Number(text);
  return n >= 1 && n <= 65535 ? n : null;
}

/** The search box: port (exactly), PID, image name, command line, repository, source. Several words all have to match. */
export function matchesQuery(p: ExternalProc, q: string): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [p.name, p.cmdline ?? "", p.dir?.repo ?? "", p.dir?.worktree ?? "", p.source, ...p.services.map((s) => s.service)].join("\n").toLowerCase();
  return words.every((w) => (/^\d+$/.test(w) ? p.ports.includes(Number(w)) || String(p.pid).includes(w) : hay.includes(w)));
}

/** The sidebar badge: red when something is a ghost or holds a service port, grey when everything just runs in the background. */
export function extBadge(items: ExternalProc[]): { n: number; tone: "bad" | "mute" | null } {
  if (!items.length) return { n: 0, tone: null };
  return { n: items.length, tone: items.some((p) => p.ghost || holdsPort(p)) ? "bad" : "mute" };
}

/** 不到 1 分钟 / 25 分钟 / 3 小时 / 2 天 */
export function spanText(fromMs: number, nowMs: number): string {
  const s = Math.max(0, Math.floor((nowMs - fromMs) / 1000));
  if (s < 60) return t("不到 1 分钟");
  if (s < 3600) return t("{p0} 分钟", { p0: Math.floor(s / 60) });
  if (s < 86400) return t("{p0} 小时", { p0: Math.floor(s / 3600) });
  return t("{p0} 天", { p0: Math.floor(s / 86400) });
}

/** 186 MB / 1.2 GB */
export function memText(bytes: number): string {
  const mb = bytes / 1048576;
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.max(1, Math.round(mb))} MB`;
}

/** Who started it, in two or three words (the row of an overview: 「外部运行中 · Claude Code」). */
export function actorOf(kind: SourceKind, source: string): string {
  switch (kind) {
    case "claude":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "vscode":
      return "VS Code";
    case "cursor":
      return "Cursor";
    case "windsurf":
      return "Windsurf";
    case "jetbrains":
      return "JetBrains";
    case "windows_terminal":
      return "Windows Terminal";
    default:
      return source;
  }
}

/** The title of the toast for a process that has just taken the port of a service. */
export function appearedTitle(kind: SourceKind, source: string, service: string): string {
  if (kind === "claude" || kind === "codex") return t("{actorOf} 在后台启动了 {service}", { actorOf: actorOf(kind, source), service });
  if (kind === "vscode" || kind === "cursor" || kind === "windsurf" || kind === "jetbrains") return t("{actorOf} 终端里启动了 {service}", { actorOf: actorOf(kind, source), service });
  return t("外部进程占用了 {service} 的端口", { service });
}

/** The kinds that are AI tools (the kill question says what happens to their command). */
export const isAi = (k: SourceKind) => k === "claude" || k === "codex";

/** Title and body of the question before a process tree is ended; `count` is what the red button says. */
export function killQuestion(p: { name: string; pid: number; tree: TreeProc[]; source_kind: SourceKind; source: string }): { title: string; body: string; count: number } {
  const kids = Math.max(0, p.tree.length - 1);
  const parts = [kids ? t("将一并结束它的 {kids} 个子进程。", { kids }) : t("仅结束该进程（无子进程）。")];
  if (isAi(p.source_kind)) parts.push(t("由 {actorOf} 启动，结束后其命令会中断。", { actorOf: actorOf(p.source_kind, p.source) }));
  return { title: t("结束 {name}（{pid}）？", { name: p.name, pid: p.pid }), body: parts.join(""), count: p.tree.length };
}

/** A command line without the folder of the program: `"C:\\Program Files\\nodejs\\node.exe" vite.js` reads `node vite.js` (the whole line stays in the hover text). */
export function shortCmd(cmd: string): string {
  const m = /^\s*(?:"([^"]+)"|(\S+))([\s\S]*)$/.exec(cmd);
  const prog = m?.[1] ?? m?.[2];
  if (!m || !prog || !/[\\/]/.test(prog)) return cmd;
  return `${(prog.split(/[\\/]/).pop() ?? prog).replace(/\.exe$/i, "")}${m[3]}`;
}

/** The tag after the name: 占用 api 端口 / 幽灵 / 后台运行. `name` shows a service the way the lists do. */
export function extTag(p: ExternalProc, name: (s: { repo: string; service: string }) => string): { text: string; tone: "port" | "ghost" | "mute" } {
  if (p.services.length) {
    const more = p.services.length > 1 ? t(" 等 {servicesCount} 个服务", { servicesCount: p.services.length }) : "";
    return { text: t("占用 {name}{more} 端口", { name: name(p.services[0]), more }), tone: "port" };
  }
  return p.ghost ? { text: t("幽灵"), tone: "ghost" } : { text: t("后台运行"), tone: "mute" };
}

/** The 目录 column: 「api（主目录）」 / 「web · 682-login 工作树」. `short` shortens the repository name the way the lists do. */
export function dirText(p: ExternalProc, short: (repo: string) => string): string | null {
  if (!p.dir) return null;
  return p.dir.worktree ? t("{short} · {worktree} 工作树", { short: short(p.dir.repo), worktree: p.dir.worktree }) : t("{short}（主目录）", { short: short(p.dir.repo) });
}

/** The process tree in a line: 「node.exe 30412 → esbuild.exe 30520」 (at most `max` below the first). */
export function treeText(tree: TreeProc[], max = 6): string {
  if (!tree.length) return "";
  const [root, ...kids] = tree;
  const shown = kids.slice(0, max).map((k) => `${k.name} ${k.pid}`);
  const more = kids.length > max ? t("等 {kidsCount} 个", { kidsCount: kids.length }) : "";
  return kids.length ? `${root.name} ${root.pid} → ${shown.join(sep())}${more}` : `${root.name} ${root.pid}`;
}
