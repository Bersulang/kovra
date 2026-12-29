// Pure logic for the upgraded Logs module: error stack grouping, cross-service AI debug context formatting,
// timeline markers, and deterministic per-service colors. No runtime/DOM imports so node tests can import it directly.

import { classify, stripAnsi, type Entry, type Level } from "./logmodel";
import type { DiskLogFile, EnvironmentInfo, ServiceInfo } from "./types";
import { paren, t } from "./i18n.ts";

export interface LogMarker {
  id: number;
  ts: number;
  label: string;
}

export interface ServiceMeta {
  key: string;
  name: string;
  envName: string;
  branch?: string | null;
  port?: number | null;
  status?: string;
  exitCode?: number | null;
  cmd?: string;
  cwd?: string;
}

export interface ErrorBlock {
  id: string;
  key: string;
  ts: number;
  headline: string;
  /** First and last indices inside the sorted entries array passed to `groupErrors`. */
  startIndex: number;
  endIndex: number;
  lines: Entry[];
}

export interface DiskLogLine {
  index: number;
  text: string;
  level: Level | null;
}

export interface DiskErrorBlock {
  id: string;
  startIndex: number;
  endIndex: number;
  headline: string;
  lines: DiskLogLine[];
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

export function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** Deterministic theme-safe lane color CSS variable (`--lane-0` .. `--lane-7`, defined for both light & dark themes). */
export function serviceColorVar(key: string, orderedKeys: string[]): string {
  const idx = orderedKeys.indexOf(key);
  if (idx >= 0) return `var(--lane-${idx % 8})`;
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return `var(--lane-${h % 8})`;
}

const HEADLINE_RE = /(\w+Exception:?\s|\w+Error:?\s|EADDRINUSE|ECONNREFUSED|ENOTFOUND|already in use|Caused by:|failed to (compile|start|load|connect|resolve|bind|listen)|ERROR\b|FATAL\b|ERR!)/i;

function pickHeadline(lines: { text: string }[]): string {
  const nonEmpty = lines.map((l) => stripAnsi(l.text).trim()).filter((text) => text && !/^[-=~_*#]{3,}$/.test(text));
  if (!nonEmpty.length) return t("(空错误行)");
  // Prefer the root exception / concrete error line over generic "Traceback (most recent call last):" or stack frames "at ..."
  for (let i = nonEmpty.length - 1; i >= 0; i--) {
    const text = nonEmpty[i];
    if (HEADLINE_RE.test(text) && !/^(at\s+|File\s+")/.test(text)) return text;
  }
  return nonEmpty[0];
}

/**
 * Group consecutive error lines from the same service (within `gapMs`, default 2.5s) into structured error blocks.
 * Works on both single-service lists and time-merged multi-service timelines.
 */
export function groupErrors(entries: Entry[], gapMs = 2500): ErrorBlock[] {
  const blocks: ErrorBlock[] = [];
  const openByKey = new Map<string, ErrorBlock>();

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.level !== "error") {
      // A non-error line from the same service closes its active error block.
      openByKey.delete(e.key);
      continue;
    }
    const clean = stripAnsi(e.text).trim();
    const cur = openByKey.get(e.key);
    const lastTs = cur ? cur.lines[cur.lines.length - 1].ts : 0;
    if (cur && e.ts - lastTs <= gapMs) {
      cur.lines.push(e);
      cur.endIndex = i;
      continue;
    }
    if (!clean) continue;
    const block: ErrorBlock = {
      id: `${e.key}:${e.id}`,
      key: e.key,
      ts: e.ts,
      headline: clean,
      startIndex: i,
      endIndex: i,
      lines: [e],
    };
    blocks.push(block);
    openByKey.set(e.key, block);
  }

  for (const b of blocks) b.headline = pickHeadline(b.lines);
  return blocks;
}

/** Classify raw lines read from a disk `.log` file and group consecutive error stacks. */
export function parseDiskLog(rawLines: string[]): { lines: DiskLogLine[]; errors: DiskErrorBlock[] } {
  const lines: DiskLogLine[] = [];
  let prev: Level | null = null;
  for (let i = 0; i < rawLines.length; i++) {
    const text = stripAnsi(rawLines[i]);
    const level = classify(text, prev);
    prev = level;
    lines.push({ index: i, text, level });
  }
  const errors: DiskErrorBlock[] = [];
  let cur: DiskErrorBlock | null = null;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.level !== "error") {
      cur = null;
      continue;
    }
    if (cur) {
      cur.lines.push(l);
      cur.endIndex = i;
    } else if (l.text.trim()) {
      cur = { id: `disk:${i}`, startIndex: i, endIndex: i, headline: l.text.trim(), lines: [l] };
      errors.push(cur);
    }
  }
  for (const b of errors) b.headline = pickHeadline(b.lines);
  return { lines, errors };
}

/** Build metadata map for every service in the current environments view. */
export function buildServiceMeta(
  envs: EnvironmentInfo[],
  labelOf: (s: ServiceInfo, all: ServiceInfo[]) => string,
  cmdOf: (s: ServiceInfo) => string,
): Record<string, ServiceMeta> {
  const map: Record<string, ServiceMeta> = {};
  for (const env of envs) {
    for (const s of env.services) {
      map[s.key] = {
        key: s.key,
        name: labelOf(s, env.services),
        envName: env.name,
        branch: s.branch,
        port: s.port,
        status: s.status,
        exitCode: s.exit_code,
        cmd: cmdOf(s),
        cwd: s.worktree,
      };
    }
  }
  return map;
}

function metaLine(m: ServiceMeta | undefined, fallbackKey: string): string {
  if (!m) return `\`${fallbackKey}\``;
  const bits = [t("工作树：{envName}", { envName: m.envName })];
  if (m.branch) bits.push(t("分支：`{branch}`", { branch: m.branch }));
  if (m.port != null) bits.push(t("端口：`{port}`", { port: m.port }));
  if (m.status === "crashed") bits.push(m.exitCode != null ? t("状态：已崩溃（退出码 {exitCode}）", { exitCode: m.exitCode }) : t("状态：已崩溃"));
  else if (m.status === "running") bits.push(t("状态：运行中"));
  return `\`${m.name}\`${paren(bits.join(" · "))}`;
}

export interface AiContextOptions {
  /** Lines of the same service before the error block (default 12). */
  before?: number;
  /** Lines of the same service after the error block (default 6). */
  after?: number;
  /** Include other services' logs within ±crossWindowMs of the error (default 3000ms; 0 disables). */
  crossWindowMs?: number;
  /** Max cross-service lines (default 20). */
  crossCap?: number;
}

/**
 * Format an error block + surrounding context + optional cross-service correlation into a clean, token-efficient
 * Markdown snippet ready to paste directly into Claude Code / Codex / Cursor.
 */
export function formatErrorAiContext(
  block: ErrorBlock,
  allEntries: Entry[],
  meta: Record<string, ServiceMeta>,
  opts: AiContextOptions = {},
): string {
  const before = opts.before ?? 12;
  const after = opts.after ?? 6;
  const crossWindowMs = opts.crossWindowMs ?? 3000;
  const crossCap = opts.crossCap ?? 20;

  const m = meta[block.key];
  const out: string[] = [t("### 报错排错上下文"), ""];
  out.push(t("- **服务**：{metaLine}", { metaLine: metaLine(m, block.key) }));
  if (m?.cmd) out.push(t("- **启动命令**：`{cmd}`", { cmd: m.cmd }));
  if (m?.cwd) out.push(t("- **目录**：`{cwd}`", { cwd: m.cwd }));
  out.push(t("- **时间**：`{formatClock}`", { formatClock: formatClock(block.ts) }));
  out.push("");
  out.push(t("#### 报错与堆栈"));
  out.push("```");
  out.push(...block.lines.map((l) => stripAnsi(l.text)));
  out.push("```");

  // Same-service surrounding lines (excluding the error block itself)
  const same = allEntries.filter((e) => e.key === block.key);
  const firstId = block.lines[0]?.id;
  const lastId = block.lines[block.lines.length - 1]?.id;
  const sStart = same.findIndex((e) => e.id === firstId);
  const sEnd = same.findIndex((e) => e.id === lastId);
  if (sStart >= 0 && sEnd >= sStart) {
    const pre = same.slice(Math.max(0, sStart - before), sStart);
    const post = same.slice(sEnd + 1, sEnd + 1 + after);
    if (pre.length || post.length) {
      out.push("");
      out.push(t("#### 同服务前后上下文（前 {preCount} 行 / 后 {postCount} 行）", { preCount: pre.length, postCount: post.length }));
      out.push("```");
      for (const l of pre) out.push(`${formatClock(l.ts)} ${stripAnsi(l.text)}`);
      out.push(t("... [上方报错位置] ..."));
      for (const l of post) out.push(`${formatClock(l.ts)} ${stripAnsi(l.text)}`);
      out.push("```");
    }
  }

  // Cross-service logs within ±crossWindowMs
  if (crossWindowMs > 0) {
    const endTs = block.lines[block.lines.length - 1]?.ts ?? block.ts;
    const minTs = block.ts - crossWindowMs;
    const maxTs = endTs + crossWindowMs;
    const cross = allEntries
      .filter((e) => e.key !== block.key && e.ts >= minTs && e.ts <= maxTs && stripAnsi(e.text).trim())
      .slice(-crossCap);
    if (cross.length) {
      out.push("");
      out.push(t("#### 同时间窗其它服务日志（±{p0}s）", { p0: Math.round(crossWindowMs / 1000) }));
      out.push("```");
      for (const l of cross) {
        const tag = meta[l.key]?.name ?? l.key;
        out.push(`${formatClock(l.ts)} [${tag}] ${stripAnsi(l.text)}`);
      }
      out.push("```");
    }
  }

  return out.join("\n");
}

/**
 * Format all logs captured after a timeline marker (or the tail of currently filtered logs) as a concise AI prompt snippet.
 */
export function formatSliceAiContext(
  entries: Entry[],
  meta: Record<string, ServiceMeta>,
  title: string,
  cap = 150,
): string {
  const slice = entries.filter((e) => stripAnsi(e.text).trim()).slice(-cap);
  const keys = [...new Set(slice.map((e) => e.key))];
  const multi = keys.length > 1;
  const out: string[] = [`### ${title}`, ""];
  if (keys.length) {
    out.push(t("- **涉及服务**："));
    for (const k of keys) out.push(`  - ${metaLine(meta[k], k)}`);
  }
  if (entries.length > slice.length) {
    out.push(t("- **说明**：已截取最近 {sliceCount} 行（共 {entriesCount} 行）", { sliceCount: slice.length, entriesCount: entries.length }));
  }
  out.push("");
  out.push("```");
  for (const l of slice) {
    const tag = multi ? `[${meta[l.key]?.name ?? l.key}] ` : "";
    const lvl = l.level === "error" ? "ERROR " : l.level === "warn" ? "WARN  " : "";
    out.push(`${formatClock(l.ts)} ${lvl}${tag}${stripAnsi(l.text)}`);
  }
  out.push("```");
  return out.join("\n");
}

/** Format an error block (or full tail) from a persisted disk `.log` file as an AI debug snippet. */
export function formatDiskAiContext(file: DiskLogFile, lines: DiskLogLine[], block?: DiskErrorBlock, before = 12, after = 6): string {
  const runLabel = file.archive === 0 ? t("最新运行") : file.archive === 1 ? t("上次运行") : t("前 {archive} 次运行", { archive: file.archive });
  const svc = file.service && file.service !== file.repo ? `${file.repo}/${file.service}` : file.repo;
  const out: string[] = [
    t("### 历史日志排错上下文"),
    "",
    t("- **服务**：`{svc}`（工作树：{env} · {runLabel}）", { svc, env: file.env, runLabel }),
    t("- **日志文件**：`{path}`", { path: file.path }),
    "",
  ];
  if (block) {
    out.push(t("#### 报错与堆栈"));
    out.push("```");
    out.push(...block.lines.map((l) => l.text));
    out.push("```");
    const pre = lines.slice(Math.max(0, block.startIndex - before), block.startIndex);
    const post = lines.slice(block.endIndex + 1, block.endIndex + 1 + after);
    if (pre.length || post.length) {
      out.push("");
      out.push(t("#### 前后上下文（前 {preCount} 行 / 后 {postCount} 行）", { preCount: pre.length, postCount: post.length }));
      out.push("```");
      for (const l of pre) out.push(l.text);
      out.push(t("... [上方报错位置] ..."));
      for (const l of post) out.push(l.text);
      out.push("```");
    }
  } else {
    const tail = lines.slice(-150);
    out.push(t("#### 日志内容（最近 {tailCount} 行）", { tailCount: tail.length }));
    out.push("```");
    out.push(...tail.map((l) => l.text));
    out.push("```");
  }
  return out.join("\n");
}
