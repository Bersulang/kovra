import { ArrowUpRight } from "lucide-react";
import { useNow } from "../lib/hooks";
import { extKey, shortCmd, spanText } from "../lib/external";
import { currentCommand, displayName, shownCommand } from "../lib/status";
import { useStore } from "../lib/store";
import type { EnvironmentInfo, ServiceInfo } from "../lib/types";
import { Button } from "./Button";
import { killTargetOf, useKillConfirm } from "./ExternalKill";
import { sep, t, tr } from "../lib/i18n";

/**
 * The blue bar above the terminal of a service that an external process runs: who, what
 * 接管 does (it uses the service's current command, not the command line of the process), and the buttons. When a start was held
 * back by such a process the title says so and the button is 「结束并启动」.
 */
export function ExtBar({ env, s }: { env: EnvironmentInfo; s: ServiceInfo }) {
  const { external, blocked, takeOver, openExternal, pending } = useStore();
  const now = useNow(30_000);
  const kill = useKillConfirm();
  const held = blocked[s.key];
  // the full record from the list (the row only carries the short one)
  const ref = s.external;
  const proc = held?.process ?? external.find((p) => ref && p.pid === ref.pid && p.created_at === ref.created_at);
  if (!ref && !held) return null;
  const pid = held?.process.pid ?? ref!.pid;
  const created = held?.process.created_at ?? ref!.created_at;
  const name = held?.process.name ?? ref!.name;
  const cmdline = held?.process.cmdline ?? ref!.cmdline;
  const source = held?.process.source ?? ref!.source;
  const ports = held?.process.ports ?? ref!.ports;
  const cmd = currentCommand(s);
  const label = displayName(s, env.services);
  const busy = pending[s.key] === "starting";
  const act = (how: "take" | "kill") => void takeOver(s.key, { pid, created_at: created }, how);
  return (
    <div role="region" aria-label={t("外部进程")} data-testid="ext-bar" data-variant={held ? "blocked" : "external"} className="mx-5 mt-3.5 flex shrink-0 items-start gap-3 rounded-[10px] border border-[color-mix(in_srgb,var(--ext)_35%,transparent)] bg-ext-bg px-3.5 py-3 max-[1000px]:mx-4">
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-panel text-ext">
        <ArrowUpRight size={16} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="mb-[3px] " data-testid="ext-bar-title">
          {held ? t("端口 {port} 被外部进程占用，未能启动", { port: held.port }) : t("{label} 正由外部进程运行，无法查看输出", { label })}
        </div>
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-[13px] leading-[1.6] text-muted" data-testid="ext-bar-detail">
          <span className="shrink-0 font-mono">
            {name} {pid}
          </span>
          <span className="shrink-0">·</span>
          <span className="min-w-[120px] max-w-full truncate font-mono" title={cmdline ?? undefined} data-testid="ext-bar-cmd">
            {cmdline ? shortCmd(cmdline) : t("无权限读取命令行")}
          </span>
          <span className="shrink-0">·</span>
          <span className="shrink-0" data-testid="ext-bar-source">
            {source}
          </span>
          <span className="shrink-0">·</span>
          <span className="shrink-0">{tr("已运行 {spanText}", { spanText: spanText(created, now) })}</span>
          {ports.length > 0 && (
            <>
              <span className="shrink-0">·</span>
              <span className="shrink-0">{tr("监听端口 {span}", { span: <span className="font-mono">{ports.join(sep())}</span> })}</span>
            </>
          )}
        </div>
        <div className="min-w-0 text-[13px] leading-[1.6] text-muted" data-testid="ext-bar-plan" title={cmd}>{tr("接管会结束该进程，并改用 {span} 在下方终端启动。", { span: <span className="font-mono text-fg">{shownCommand(s) || t("（没有命令）")}</span> })}</div>
      </div>
      <div className="flex shrink-0 gap-1.5">
        {held ? (
          <Button variant="primary" className="!h-7" busy={busy} disabled={busy} data-testid="ext-kill-start" onClick={() => act("kill")}>
            {t("接管并启动")}
          </Button>
        ) : (
          <>
            <Button variant="primary" className="!h-7" busy={busy} disabled={busy} data-testid="ext-takeover" onClick={() => act("take")}>
              {t("接管")}
            </Button>
            <Button
              className="!h-7 !text-err"
              disabled={busy || !proc}
              why={busy ? undefined : t("正在读取进程信息，请稍候")}
              data-testid="ext-only-kill"
              onClick={(e) => proc && kill.ask(e.currentTarget, killTargetOf(proc))}
            >
              {t("仅结束")}
            </Button>
          </>
        )}
        <Button className="!h-7" data-testid="ext-details" onClick={() => openExternal({ expand: extKey({ pid, created_at: created }) })}>
          {t("详情")}
        </Button>
      </div>
      {kill.node}
    </div>
  );
}
