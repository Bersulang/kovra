import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { shortCmd } from "../lib/external";
import { displayName } from "../lib/status";
import { useStore } from "../lib/store";
import type { PortHolder } from "../lib/types";
import { Button } from "./Button";
import { Modal } from "./ui";
import { t, tr } from "../lib/i18n";

type Choice = "kill" | "port" | "skip";

/**
 * The one dialog behind every port fix: who holds the port, and three ways out: end it and
 * start, use another port, leave it. The fix bar of a crashed process and its ExtBar both come here.
 */
export function PortConflictDialog({ svcKey, initialChoice }: { svcKey: string; initialChoice?: "kill" | "port" }) {
  const { view, projectId, setPortFix, blocked, takeOver, startService, notify } = useStore();
  const env = view?.environments.find((e) => e.services.some((s) => s.key === svcKey));
  const s = env?.services.find((x) => x.key === svcKey);
  const [holder, setHolder] = useState<PortHolder | null | undefined>(undefined);
  const [alt, setAlt] = useState<number | null>(null);
  const [altDone, setAltDone] = useState(false);
  const [choice, setChoice] = useState<Choice>(initialChoice ?? "kill");
  const [busy, setBusy] = useState(false);
  const port = s?.port ?? null;
  const close = () => setPortFix(null);
  useEffect(() => {
    if (port == null) return;
    let live = true;
    void api.lookupPort(port).then((h) => live && setHolder(h)).catch(() => live && setHolder(null));
    return () => {
      live = false;
    };
  }, [port]);
  // the first free port after this one that the backend accepts for the service
  const envId = env?.id ?? null;
  const svcShort = s ? `${s.repo}/${s.service}` : null;
  useEffect(() => {
    if (!envId || !svcShort || port == null || !projectId) return;
    let live = true;
    setAlt(null);
    setAltDone(false);
    void (async () => {
      try {
        const maxPort = Math.min(65535, port + 11);
        for (let p = port + 1; p <= maxPort; p++) {
          try {
            const c = await api.checkServicePort(projectId, envId, svcShort, p);
            if (!c.error) {
              if (live) setAlt(p);
              return;
            }
          } catch {
            /* try the next */
          }
        }
      } finally {
        if (live) setAltDone(true);
      }
    })();
    return () => {
      live = false;
    };
  }, [envId, svcShort, port, projectId]);
  const held = holder ?? blocked[svcKey]?.process ?? null;
  const name = env && s ? displayName(s, env.services) : "";
  const opts: { id: Choice; label: string; desc: string; off?: boolean }[] = [
    { id: "kill", label: t("接管端口并启动"), desc: t("结束占用端口 {p0} 的进程及其子进程，再启动 {name}", { p0: port ?? "", name }), off: !held },
    { id: "port", label: alt != null ? t("改用端口 {alt}", { alt }) : t("改用其它端口"), desc: alt != null ? t("将 {name} 改到空闲端口 {alt} 启动，不影响当前进程", { name, alt }) : t("改用其它空闲端口启动"), off: alt == null },
    { id: "skip", label: t("暂不处理"), desc: t("关闭弹窗，保持现状") },
  ];
  const curOff = choice !== "skip" && !!opts.find((o) => o.id === choice)?.off;
  useEffect(() => {
    if (!curOff) return;
    if (choice === "kill" && (holder === undefined || (!held && !altDone))) return;
    if (choice === "port" && (!altDone || (alt == null && holder === undefined))) return;
    const firstEnabled = opts.find((o) => !o.off)?.id ?? "skip";
    if (firstEnabled !== choice) setChoice(firstEnabled);
  }, [curOff, choice, holder, altDone, held, alt]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!env || !s || port == null) return null;
  const apply = async () => {
    setBusy(true);
    try {
      if (choice === "kill" && holder) await takeOver(svcKey, { pid: holder.pid, created_at: holder.created_at }, "kill");
      else if (choice === "kill" && blocked[svcKey]) await takeOver(svcKey, { pid: blocked[svcKey].process.pid, created_at: blocked[svcKey].process.created_at }, "kill");
      else if (choice === "port" && alt != null) {
        const err = await useStore.getState().setServicePort(env.id, s, alt, false);
        if (err) {
          notify(err, "error");
          return;
        }
        await startService(svcKey);
      }
      close();
    } catch (e) {
      notify(String(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      title={t("端口 {port} 被占用", { port })}
      width={520}
      onClose={close}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={close}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="portfix-apply" busy={busy} disabled={choice === "skip" ? false : opts.find((o) => o.id === choice)?.off} onClick={() => (choice === "skip" ? close() : void apply())}>
            {choice === "skip" ? t("确定") : choice === "kill" ? t("接管并启动") : t("改端口并启动")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4" data-testid="portfix">
        <p className="m-0 text-[13px] leading-6 text-muted">{tr("{b} 需要端口 {span}，当前被以下进程占用。", { b: <b className="text-fg">{name}</b>, span: <span className="font-mono">{port}</span> })}</p>
        <div className="rounded-lg bg-subtle px-3 py-2 text-[13px]" data-testid="portfix-holder">
          {held ? (
            <>
              <div className="flex items-baseline gap-2">
                <span>{held.name}</span>
                <span className="font-mono text-[12px] text-faint">PID {held.pid}</span>
              </div>
              <div className="mt-0.5 truncate font-mono text-[12px] text-muted" title={held.cmdline ?? undefined}>
                {held.cmdline ? shortCmd(held.cmdline) : t("（无权限读取命令行）")}
              </div>
            </>
          ) : holder === undefined ? (
            <span className="text-muted">{t("正在查找占用进程…")}</span>
          ) : (
            <span className="text-muted">{t("未检测到占用进程，可直接重新启动。")}</span>
          )}
        </div>
        <div role="radiogroup" aria-label={t("处理方式")} className="space-y-1">
          {opts.map((o) => (
            <label key={o.id} className={`flex cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2 ${choice === o.id ? "bg-accent-bg" : "hover:bg-hover"} ${o.off ? "opacity-50" : ""}`}>
              <input type="radio" name="portfix" className="mt-0.5" checked={choice === o.id} disabled={o.off} onChange={() => setChoice(o.id)} data-choice={o.id} />
              <span className="min-w-0">
                <span className="block text-[13px]">{o.label}</span>
                <span className="block text-[12px] text-muted">{o.desc}</span>
              </span>
            </label>
          ))}
        </div>
      </div>
    </Modal>
  );
}
