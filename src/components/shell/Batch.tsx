import { Play, RotateCw, Square } from "lucide-react";
import { useState } from "react";
import { t } from "../../lib/i18n";
import { useStore } from "../../lib/store";
import type { EnvironmentInfo, ServiceInfo } from "../../lib/types";
import { Spinner } from "../ui";
import { isUp, ranLast, startAll } from "./data";

/** Hands services that something else has started over to Kovra, one after the other (each is started again once). */
export async function takeAll(services: ServiceInfo[]) {
  for (const s of services) if (s.external) await useStore.getState().takeOver(s.key, { pid: s.external.pid, created_at: s.external.created_at }, "take");
}

/** What is done with several services at once: all of the copy, or the ticked ones (`some`). Every button names what it is for. */
export function Batch({ env, services, some, onDone }: { env: EnvironmentInfo; services: ServiceInfo[]; some: boolean; onDone: () => void }) {
  const { pending, external, startEnv, stopEnv, restartEnv, startService, stopService, restartService, setExtBatch } = useStore();
  const [busy, setBusy] = useState(false);
  const wait = busy || !!pending[`env:${env.id}`];
  const run = (go: () => Promise<unknown>) => {
    setBusy(true);
    void go().finally(() => (setBusy(false), some && onDone()));
  };
  const idle = services.filter((s) => !isUp(s) && !s.error);
  const own = services.filter((s) => s.status === "running" || s.status === "starting");
  const others = services.filter((s) => s.status === "external" && s.external);
  // stopped together a while ago: only these again
  const last = !some && !own.length && !others.length ? ranLast(services) : null;
  const again = last && last.list.length < idle.length ? last.list : null;
  const each = (list: ServiceInfo[], go: (key: string) => Promise<unknown>) => () => Promise.all(list.map((s) => go(s.key)));
  const stop = async () => {
    if (own.length) await (some ? each(own, stopService)() : stopEnv(env.id));
    // (what Kovra has not started is only ended after a question that lists it)
    const procs = others.flatMap((s) => external.filter((p) => p.pid === s.external!.pid && p.created_at === s.external!.created_at));
    if (procs.length) setExtBatch(procs);
  };
  const up = own.length + others.length;
  const start = some ? t("启动 {n} 个", { n: idle.length }) : again ? t("启动上次的 {n} 个", { n: again.length }) : up || idle.length < services.length ? t("启动其余 {n} 个", { n: idle.length }) : t("全部启动");
  return (
    <span className="batch" data-testid="batch">
      {idle.length > 0 && (
        <button type="button" className="pill" data-testid="all" data-main={!up || undefined} disabled={wait} onClick={() => run(() => (again ? startAll(again) : some ? each(idle, startService)() : startEnv(env.id)))}>
          {wait ? <Spinner size={14} /> : <Play />}
          {start}
        </button>
      )}
      {some && others.length > 0 && (
        <button type="button" className="pill" data-testid="batch-take" disabled={wait} data-tip={t("重启后能在这里看输出")} onClick={() => run(() => takeAll(others))}>
          <RotateCw />
          {t("用 Kovra 重启 {n} 个", { n: others.length })}
        </button>
      )}
      {own.length > 0 && (
        <button type="button" className="ib" data-testid="batch-restart" disabled={wait} aria-label={some ? t("重启 {n} 个", { n: own.length }) : t("全部重启")} data-tip={some ? t("重启 {n} 个", { n: own.length }) : t("全部重启")} onClick={() => run(some ? each(own, restartService) : () => restartEnv(env.id))}>
          <RotateCw />
        </button>
      )}
      {up > 0 && (
        <button type="button" className="ib" data-testid="batch-stop" disabled={wait} aria-label={some ? t("停止 {n} 个", { n: up }) : t("全部停止")} data-tip={some ? t("停止 {n} 个", { n: up }) : t("全部停止")} onClick={() => run(stop)}>
          <Square />
        </button>
      )}
    </span>
  );
}
