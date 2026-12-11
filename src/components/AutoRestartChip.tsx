import { RefreshCw } from "lucide-react";
import { useNow } from "../lib/hooks";
import { ago } from "../lib/status";
import type { ServiceInfo } from "../lib/types";
import { list, t } from "../lib/i18n";

/** The tooltip of the chip: what is watched, the last automatic restart, a pause. */
export function autoRestartTip(s: ServiceInfo, now: number): string {
  const ar = s.auto_restart;
  if (!ar) return "";
  const lines = [t("配置文件变动时自动重启：{patterns}", { patterns: ar.patterns.length ? list(ar.patterns) : t("（没有文件模式）") })];
  if (ar.last_restart_ms != null) lines.push(t("上次自动重启：{ago}（{files}）", { ago: ago(ar.last_restart_ms, now), files: list(ar.last_files) }));
  if (ar.paused) lines.push(t("自动重启后连续崩溃两次，已暂停。手动启动服务后恢复。"));
  return lines.join("\n");
}

/**
 * 「改动自动重启」: a small muted chip on the service page and in its row when 「配置文件变动时自动重启」 is on; the patterns are in
 * its tooltip. 「已暂停」 when it crashed twice right after automatic restarts.
 */
export function AutoRestartChip({ s, compact = false }: { s: ServiceInfo; compact?: boolean }) {
  const now = useNow(compact ? 60_000 : 10_000);
  const ar = s.auto_restart;
  if (!ar) return null;
  const tone = ar.paused ? "border-[var(--warn-bd)] bg-[var(--warn-bg)] text-warn" : "border-line bg-hover text-muted";
  return (
    <span
      data-testid={compact ? "row-auto-restart" : "svc-auto-restart"}
      data-paused={ar.paused ? "true" : "false"}
      data-tip={autoRestartTip(s, now)}
      aria-label={autoRestartTip(s, now)}
      className={`inline-flex shrink-0 cursor-help items-center gap-1 whitespace-nowrap rounded-[4px] border px-1.5 py-px text-[11px] ${tone}`}
    >
      <RefreshCw size={10} className="shrink-0" aria-hidden />
      {!compact && <span className="max-[1000px]:hidden">{t("改动自动重启")}</span>}
      {compact && !ar.paused && <span className="max-[1200px]:hidden">{t("改动自动重启")}</span>}
      {ar.paused && <span>{t("已暂停")}</span>}
    </span>
  );
}
