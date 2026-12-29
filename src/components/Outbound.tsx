import type { EnvironmentInfo, OutboundLink } from "../lib/types";
import { t } from "../lib/i18n";

// Where a service's requests actually go (`ServiceInfo.outbound`): what the backend saw in the connection table, not a guess
// from the repository's files. Only the warning names a file, and only when the backend found the literal proxy target there.

/** 「工作树 dev」, but 「主目录」 stays as it is. */
function envWord(name: string): string {
  return name === t("主目录") ? name : t("{name} 工作树", { name });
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
  if (l.borrowed) return t("这里没有单独的 {target}，请求去了{env}的那一份（端口 {port}）", { target: l.target, env, port: l.port });
  return t("请求发到了 {env}的 {target}（端口 {port}）", { env, target: l.target, port: l.port });
}


