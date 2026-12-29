import { t } from "../../lib/i18n";
import { isActive } from "../../lib/status";
import { useStore } from "../../lib/store";
import type { EnvironmentInfo, ServiceInfo } from "../../lib/types";
import { linkTip } from "../Outbound";

/** What has to be known about the service before its output is read, with the way out of it; nothing when all is well. */
export function Notes({ env, s }: { env: EnvironmentInfo; s: ServiceInfo }) {
  const { blocked, setPortFix, restartService, pending, takeOver } = useStore();
  const wrong = (s.outbound ?? []).find((l) => l.wrong_env);
  const held = blocked[s.key];
  const busy = !!pending[s.key];
  return (
    <>
      {held && (
        <div className="note" data-testid="held">
          <p>{t("端口 {port} 被 {name} 占用，没有启动。", { port: held.port, name: held.process.name })}</p>
          <button type="button" className="pill" disabled={busy} data-testid="ext-kill-start" onClick={() => void takeOver(s.key, held.process, "kill")}>
            {t("结束它再启动")}
          </button>
          {!s.single && (
            <button type="button" className="pill" disabled={busy} onClick={() => setPortFix(s.key)}>
              {t("换个端口启动")}
            </button>
          )}
        </div>
      )}
      {wrong && (
        <div className="note" data-testid="astray">
          <p>{linkTip(wrong, env)}</p>
        </div>
      )}
      {s.env_stale && isActive(s.status) && (
        <div className="note" data-testid="env-stale">
          <p>{t("环境变量有改动，重启后生效")}</p>
          <button type="button" className="pill" disabled={busy} onClick={() => void restartService(s.key)}>
            {t("重启")}
          </button>
        </div>
      )}
    </>
  );
}
