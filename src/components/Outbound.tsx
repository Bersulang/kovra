import { TriangleAlert } from "lucide-react";
import { useNow } from "../lib/hooks";
import { ago, isActive } from "../lib/status";
import type { EnvironmentInfo, OutboundLink, ServiceInfo } from "../lib/types";
import { InfoTip } from "./ui";
import { t } from "../lib/i18n";

// Where a service's requests actually go (`ServiceInfo.outbound`): what the backend saw in the connection table, not a guess
// from the repository's files. Only the warning names a file, and only when the backend found the literal proxy target there.

/** 「dev 环境」, but 「主环境」 stays as it is. */
function envWord(name: string): string {
  return /环境$/.test(name) ? name : t("{name} 环境", { name });
}

/** 「→ backend/api · dev」, 「→ :5432 postgres.exe」. */
export function linkLabel(l: OutboundLink): string {
  if (l.target) return `→ ${l.target} · ${l.target_env_name ?? l.target_env ?? ""}`;
  return `→ :${l.port}${l.external?.name ? ` ${l.external.name}` : ""}`;
}

/** What the link means, in a sentence: the warning for `wrong_env`, the facts otherwise. */
export function linkTip(l: OutboundLink, own: EnvironmentInfo): string {
  if (!l.target) return l.external ? t("请求发到了 {name}（PID {pid}，端口 {port}），它不是 Kovra 启动的服务", { name: l.external.name, pid: l.external.pid, port: l.port }) : `:${l.port}`;
  const env = envWord(l.target_env_name ?? l.target_env ?? "");
  if (l.wrong_env) {
    const vars = { env, target: l.target, own: envWord(own.name) };
    return l.hardcoded
      ? t("请求发到了 {env}的 {target}，而 {own}有自己的 {target}。检查 {file} 第 {line} 行的转发地址", { ...vars, file: l.hardcoded.file, line: l.hardcoded.line })
      : t("请求发到了 {env}的 {target}，而 {own}有自己的 {target}。检查开发服务器的转发地址", vars);
  }
  if (l.borrowed) return t("这个环境没有 {target}，请求发到了 {env}的那一份（端口 {port}）", { target: l.target, env, port: l.port });
  return t("请求发到了 {env}的 {target}（端口 {port}）", { env, target: l.target, port: l.port });
}

/** The warning first: it is what the row has to show when there is little room. */
const ordered = (links: OutboundLink[]) => [...links].sort((a, b) => Number(b.wrong_env) - Number(a.wrong_env) || a.port - b.port);

/** On a process row: one compact chip per link (at most two, then 「+N」), the warning in the warning colour. */
export function OutboundChips({ env, s }: { env: EnvironmentInfo; s: ServiceInfo }) {
  const links = ordered(s.outbound ?? []);
  if (!links.length) return null;
  const shown = links.slice(0, 2);
  const rest = links.slice(2);
  return (
    <span className="flex min-w-0 shrink-[3] items-center gap-1 overflow-hidden" data-testid="row-outbound">
      {shown.map((l) => (
        <span
          key={l.port}
          data-testid="outbound-chip"
          data-port={l.port}
          data-wrong-env={l.wrong_env ? "true" : undefined}
          data-tip={linkTip(l, env)}
          aria-label={l.wrong_env ? t("不是本环境的 {target}", { target: l.target ?? "" }) : undefined}
          className={`inline-flex min-w-0 max-w-[190px] items-center gap-0.5 rounded-[4px] px-1 text-[11px] leading-[16px] ${l.wrong_env ? "bg-[var(--warn-bg)] text-warn" : "bg-hover text-muted"}`}
        >
          {l.wrong_env && <TriangleAlert size={10} className="shrink-0" aria-hidden />}
          <span className="min-w-0 truncate">{linkLabel(l)}</span>
        </span>
      ))}
      {rest.length > 0 && (
        <span data-testid="outbound-more" data-tip={rest.map((l) => `${linkLabel(l)}\n${linkTip(l, env)}`).join("\n\n")} className="shrink-0 rounded-[4px] bg-hover px-1 text-[11px] leading-[16px] text-muted tnum">
          +{rest.length}
        </span>
      )}
    </span>
  );
}

/** 「刚刚」 for the last few seconds, then 「12 秒前」. */
function seen(ms: number, now: number): string {
  const s = Math.max(0, Math.floor((now - ms) / 1000));
  if (s < 5) return t("刚刚");
  if (s < 60) return t("{s} 秒前", { s });
  return ago(ms, now);
}

/** 「实际请求」 next to the service's links: every port the service's processes are connected to, and when that was last seen. */
export function OutboundList({ env, s }: { env: EnvironmentInfo; s: ServiceInfo }) {
  const now = useNow(1000);
  if (!isActive(s.status)) return null;
  const links = ordered(s.outbound ?? []);
  return (
    <section data-testid="outbound-list">
      <div className="flex items-center gap-1.5">
        <span className="text-[13px] font-semibold">{t("实际请求")}</span>
        <InfoTip text={t("这个服务的进程正连着的本机端口，以及那里监听的是谁。Kovra 每隔几秒看一次系统的连接表；60 秒没再看到的就不列了。")} />
      </div>
      {links.length === 0 ? (
        <p className="m-0 mt-2 text-[12px] text-faint" data-testid="outbound-empty">
          {t("还没有看到这个服务向本机其它端口发请求。")}
        </p>
      ) : (
        <ul className="m-0 mt-2 list-none divide-y divide-line overflow-hidden rounded-lg border border-line p-0">
          {links.map((l) => (
            <li key={l.port} className="px-3.5 py-2 text-[13px]" data-outbound-port={l.port} data-wrong-env={l.wrong_env ? "true" : undefined}>
              <div className="flex min-w-0 items-center gap-2">
                <span className={`min-w-0 truncate font-mono text-[12px] ${l.wrong_env ? "text-warn" : "text-fg"}`}>{linkLabel(l)}</span>
                {l.target && <span className="shrink-0 font-mono text-[12px] text-faint">:{l.port}</span>}
                {l.external && <span className="shrink-0 text-[12px] text-faint">PID {l.external.pid}</span>}
                {l.wrong_env && (
                  <span className="chip shrink-0 !px-2 !py-0 !text-[11px]" data-tone="warn">
                    {t("不是本环境的 {target}", { target: l.target ?? "" })}
                  </span>
                )}
                {l.borrowed && (
                  <span className="shrink-0 rounded-[4px] bg-hover px-1 text-[11px] leading-[16px] text-muted">{t("共用主环境")}</span>
                )}
                <span className="ml-auto shrink-0 text-[12px] text-faint tnum" data-testid="outbound-seen">
                  {seen(l.last_seen_ms, now)}
                </span>
              </div>
              {l.wrong_env && (
                <div className="mt-1 flex items-start gap-1.5 text-[12px] text-warn" data-testid="outbound-warning">
                  <TriangleAlert size={13} className="mt-px shrink-0" />
                  <span>{linkTip(l, env)}</span>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
