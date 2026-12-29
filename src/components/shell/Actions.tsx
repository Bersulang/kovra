import { ArrowUpRight, Play, RotateCw, Square } from "lucide-react";
import { useState } from "react";
import { t } from "../../lib/i18n";
import { useStore } from "../../lib/store";
import type { EnvironmentInfo, ServiceInfo } from "../../lib/types";
import { Spinner } from "../Button";
import { killTargetOf, useKillConfirm } from "../ExternalKill";
import { act, isUp, nameOf, ranLast, startAll, stopAll, useViews } from "./data";

/** Open, restart, stop; or start, which is a different thing when something else holds the port. */
export function Actions({ s, main = false, small = false, open = true, icon = false }: { s: ServiceInfo; main?: boolean; small?: boolean; open?: boolean; icon?: boolean }) {
  const { pending, blocked, external } = useStore();
  const kill = useKillConfirm();
  const proc = s.external && external.find((p) => p.pid === s.external!.pid && p.created_at === s.external!.created_at);
  if (pending[s.key])
    return (
      <span className="wait">
        <Spinner size={15} />
      </span>
    );
  if (isUp(s))
    return (
      <>
        {open && s.url && (
          <button type="button" className="ib" aria-label={t("打开地址")} data-tip={t("打开地址")} onClick={() => act.open(s.url!)}>
            <ArrowUpRight />
          </button>
        )}
        {s.status !== "external" && (
          <button type="button" className="ib" aria-label={t("重启")} data-tip={t("重启")} onClick={() => act.restart(s.key)}>
            <RotateCw />
          </button>
        )}
        {(s.status !== "external" || proc) && (
          <button type="button" className="ib" data-testid="stop" aria-label={t("停止")} data-tip={t("停止")} onClick={(e) => (proc ? kill.ask(e.currentTarget, killTargetOf(proc)) : act.stop(s.key))}>
            <Square />
          </button>
        )}
        {kill.node}
      </>
    );
  const held = !!blocked[s.key] && !s.single;
  const what = held ? t("换个端口启动") : s.status === "crashed" ? t("重新启动") : t("启动");
  if (icon)
    return (
      <button type="button" className="ib" data-testid="start" disabled={!!s.error} aria-label={what} data-tip={s.error ?? what} onClick={() => (held ? act.mend(s.key) : act.start(s.key))}>
        {s.status === "crashed" && !held ? <RotateCw /> : <Play />}
      </button>
    );
  return (
    <button type="button" className="pill" data-testid="start" data-main={main || undefined} disabled={!!s.error} onClick={() => (held ? act.mend(s.key) : act.start(s.key))}>
      {held ? (
        t("换个端口启动")
      ) : (
        <>
          {!small && <Play />}
          {s.status === "crashed" ? t("重新启动") : t("启动")}
        </>
      )}
    </button>
  );
}

/** The one thing that is most likely wanted now, for all of these services together. `whole`: they are the ones of this copy. */
export function Main({ services, whole }: { services: ServiceInfo[]; whole?: EnvironmentInfo }) {
  const { pending, startEnv, stopEnv, blocked } = useStore();
  const views = useViews();
  const [busy, setBusy] = useState(false);
  const op = busy || (whole ? !!pending[`env:${whole.id}`] : services.some((s) => pending[s.key]));
  const own = services.filter((s) => s.status === "running" || s.status === "starting");
  const up = services.some(isUp);
  const held = services.find((s) => blocked[s.key]);
  const broke = services.filter((s) => s.status === "crashed" && !blocked[s.key]);
  const idle = services.filter((s) => !isUp(s) && !s.error);
  const last = up ? null : ranLast(services);
  const run = (go: () => Promise<unknown>) => {
    setBusy(true);
    void go().finally(() => setBusy(false));
  };
  const sameCopy = (s: ServiceInfo) => services.filter((x) => x.key.startsWith(`${s.key.split("::").slice(0, 2).join("::")}::`));
  let text = "";
  let go: () => Promise<unknown> = async () => undefined;
  let dark = true;
  let icon: React.ReactNode = <Play key="i" />;
  if (held) {
    text = t("换个端口启动");
    go = async () => act.mend(held.key);
  } else if (broke.length) {
    text = whole && broke.length === 1 ? t("重新启动") : broke.length === 1 ? t("重新启动 {name}", { name: nameOf(broke[0], sameCopy(broke[0])) }) : t("重新启动 {n} 个", { n: broke.length });
    icon = <RotateCw key="i" />;
    go = () => startAll(broke);
  } else if (!up && idle.length) {
    const some = last && (!whole || last.list.length < idle.length) ? last.list : null;
    text = some ? t("启动上次的 {n} 个", { n: some.length }) : idle.length === 1 ? t("启动") : t("全部启动");
    go = () => (some ? startAll(some) : whole ? startEnv(whole.id) : startAll(idle));
  } else if (own.length) {
    [text, dark, icon] = [t("全部停止"), false, null];
    go = () => (whole ? stopEnv(whole.id) : stopAll(views));
  } else if (whole && idle.length) {
    [text, dark] = [t("启动其余的"), false];
    go = () => startEnv(whole.id);
  }
  if (!text) return null;
  return (
    <button type="button" className="pill" data-testid="all" data-main={dark || undefined} disabled={op} onClick={() => run(go)}>
      {op ? <Spinner size={14} /> : icon}
      {text}
    </button>
  );
}
