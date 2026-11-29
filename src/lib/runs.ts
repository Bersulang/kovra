// The runs of commands in a terminal: how a run looks and what it says. No runtime imports,
// so that `node --test` can run it directly.
import { t } from "./i18n.ts";

/** What the shell integration told about a run: when it began, and how it ended (`code` null: the shell did not say). */
export interface RunFacts {
  at: number | null;
  end: { code: number | null; at: number | null } | null;
  /** Kovra knows the service was stopped (Ctrl+C, the stop button): a program that exits with 1 on Ctrl+C (npm does) is a stop all the same */
  stopped?: boolean;
}

/** run: still going · ok: exit 0 · bad: a non-zero exit · stop: ended by Ctrl+C, or the exit code is not known. */
export type RunState = "run" | "ok" | "bad" | "stop";

/** Exit codes of a command that was interrupted with Ctrl+C: STATUS_CONTROL_C_EXIT (as a signed or unsigned number) and 130. */
export const isInterrupt = (code: number | null) => code === 130 || code === -1073741510 || code === 3221225786;

export function runState(r: Pick<RunFacts, "end" | "stopped">): RunState {
  if (!r.end) return "run";
  const c = r.end.code;
  if (c == null || isInterrupt(c) || (r.stopped && c !== 0)) return "stop";
  return c === 0 ? "ok" : "bad";
}

const pad = (n: number) => String(n).padStart(2, "0");

/** 10:41 */
export function clockHM(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 不到 1 秒 / 12 秒 / 38 分钟 / 2 小时 5 分钟 */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 1) return t("不到 1 秒");
  if (s < 60) return t("{s} 秒", { s });
  const m = Math.floor(s / 60);
  if (m < 60) return t("{m} 分钟", { m });
  const h = Math.floor(m / 60);
  return m % 60 ? t("{h} 小时 {p1} 分钟", { h, p1: m % 60 }) : t("{h} 小时", { h });
}

/**
 * The words on a run's row: the time it started ("10:41") and, once it ended, how ("✓ 正常停止 · 38 分钟" / "✕ 退出 1" / "■ 已停止").
 * The command itself is on the row (the prompt line), so the label does not repeat it; it is the hover text.
 */
export function runLabel(r: RunFacts, kind: "service" | "shell"): { start: string; end: string } {
  const start = r.at != null ? clockHM(r.at) : "";
  const st = runState(r);
  if (st === "run") return { start, end: "" };
  const took = r.at != null && r.end?.at != null ? ` · ${duration(r.end.at - r.at)}` : "";
  if (st === "bad") return { start, end: t("✕ 退出 {code}", { code: r.end!.code }) };
  if (st === "stop") return { start, end: t("■ 已停止{took}", { took }) };
  return { start, end: `✓ ${kind === "service" ? t("正常停止") : t("完成")}${took}` };
}
