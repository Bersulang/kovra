import { Pin, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { isImeKey } from "../lib/keys";
import { portClashes } from "../lib/project";
import { isActive, serviceLabel } from "../lib/status";
import { useStore } from "../lib/store";
import type { EnvironmentInfo, PortCheck, ServiceInfo } from "../lib/types";
import { Button } from "./Button";
import { anchorOf, Popup } from "./popup";
import { labels, list, t } from "../lib/i18n";

/** Where the number came from, in the popover's words. */
const SOURCE: Record<ServiceInfo["port_source"], string> = labels({ user: "你指定的", default: "项目默认端口", auto: "自动分配" });

/** What the box says when the text is not a whole number (anything that is one goes to the backend, which knows the rest). */
const NOT_A_PORT = () => t("端口必须是 1–65535 的整数");

/**
 * The port of a service as a button: a click opens the port popover. `children` is what the
 * button shows (`:8011`); `className` styles it.
 */
export function PortButton({ env, s, className, children, ...rest }: { env: EnvironmentInfo; s: ServiceInfo; className?: string; children: React.ReactNode } & Record<`data-${string}`, string | undefined>) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const anchor = useMemo(() => (open && btn.current ? anchorOf(btn.current) : null), [open]);
  const close = (focus = true) => {
    setOpen(false);
    if (focus) setTimeout(() => btn.current?.focus({ preventScroll: true }));
  };
  return (
    <>
      <button
        ref={btn}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("{repo}/{service} 的端口 {port}，点击修改", { repo: s.repo, service: s.service, port: s.port })}
        data-testid="port-button"
        data-source={s.port_source}
        title={s.single === "setting" ? t("固定端口：所有环境共用主环境这一份，可在服务设置里改") : s.single ? t("Kovra 没法把端口传给这个程序，端口改不了") : t("{p0}，点击修改", { p0: SOURCE[s.port_source] })}
        onClick={(e) => (e.stopPropagation(), open ? close(false) : setOpen(true))}
        className={className}
        {...rest}
      >
        {children}
      </button>
      {anchor && <PortPopover env={env} s={s} anchor={anchor} onClose={close} ignore={btn.current} />}
    </>
  );
}

/** A small pin after a port the user chose. */
export const UserPin = ({ s }: { s: ServiceInfo }) => (s.port_source === "user" ? <Pin size={10} className="shrink-0 text-pine" aria-label={t("你指定的端口")} /> : null);

/** A warning mark after a port that another service of the environment has too: started together, one of them fails. */
export function PortClash({ env, s }: { env: EnvironmentInfo; s: ServiceInfo }) {
  const others = portClashes(env.services).find((c) => c.port === s.port)?.services.filter((x) => x.key !== s.key) ?? [];
  if (!others.length) return null;
  const text = t("{names} 也用端口 {port}，不能同时运行。点端口可以换一个", { names: list(others.map((x) => serviceLabel(x, env.services))), port: s.port });
  return (
    <span data-testid="port-clash" data-tip={text} role="img" aria-label={text} className="inline-flex shrink-0">
      <TriangleAlert size={12} className="text-warn" />
    </span>
  );
}

/** Say it after services were added (nothing is changed: the ports are the ones the projects are configured with). */
export function warnPortClashes() {
  const st = useStore.getState();
  const main = st.view?.environments.find((e) => e.is_main);
  for (const c of portClashes(main?.services ?? [])) {
    const names = list(c.services.map((x) => serviceLabel(x, main!.services)));
    st.notify(t("{names} 的默认端口都是 {port}，不能同时运行。点其中一个的端口，换成别的", { names, port: c.port }), "error");
  }
}

function PortPopover({ env, s, anchor, onClose, ignore }: { env: EnvironmentInfo; s: ServiceInfo; anchor: ReturnType<typeof anchorOf>; onClose: (focus?: boolean) => void; ignore: Element | null }) {
  const { setServicePort, openService } = useStore();
  const short = `${s.repo}/${s.service}`;
  const [text, setText] = useState(String(s.port ?? ""));
  const [check, setCheck] = useState<PortCheck | null>(null);
  const [fail, setFail] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const running = isActive(s.status);
  const locked = !!s.single;
  const typed = text.trim();
  const whole = /^\d{1,7}$/.test(typed);
  const same = whole && Number(typed) === s.port;

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  // the backend judges the number (conflicts, occupied, privileged); asked a moment after the last key
  useEffect(() => {
    setFail(null);
    if (locked || !whole) return setCheck(null);
    let stale = false;
    const timer = setTimeout(() => {
      const pid = useStore.getState().projectId;
      if (!pid) return;
      api.checkServicePort(pid, env.id, short, Number(typed)).then(
        (c) => !stale && setCheck(c),
        (e) => !stale && setCheck({ error: String(e instanceof Error ? e.message : e), warnings: [] }),
      );
    }, 120);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [typed, whole, locked, env.id, short]);

  const error = locked ? null : !typed ? NOT_A_PORT() : !whole ? NOT_A_PORT() : (check?.error ?? null);
  const pending = !locked && whole && check == null;
  const canSave = !locked && !error && !pending && !saving && !(same && s.port_source === "user");

  const save = async (port: number | null, restart: boolean) => {
    setSaving(true);
    const e = await setServicePort(env.id, s, port, restart);
    setSaving(false);
    if (e) setFail(e);
    else onClose(false);
  };

  const main = env.is_main;
  const toSettings = () => {
    onClose(false);
    openService(s.key, "settings");
    // the field is there once the tab has rendered
    setTimeout(() => document.getElementById("svc-port")?.focus(), 120);
  };

  return (
    <Popup
      anchor={anchor}
      onClose={() => onClose(true)}
      ignore={ignore}
      role="dialog"
      aria-label={t("{short} 的端口", { short })}
      className="w-[300px] max-w-[88vw] p-3.5"
      onKeyDown={(e) => {
        if (e.key === "Enter" && !isImeKey(e.nativeEvent) && !locked && canSave && (e.target as HTMLElement).tagName === "INPUT") {
          e.preventDefault();
          void save(Number(typed), running);
        }
      }}
    >
      <div data-testid="port-popover">
        <div className="mb-2 text-[13px] font-semibold">{t("端口")}</div>
        <input
          ref={input}
          aria-label={t("端口")}
          aria-invalid={!!error}
          data-testid="port-input"
          inputMode="numeric"
          disabled={locked}
          value={text}
          onChange={(e) => setText(e.target.value)}
          className={`h-8 w-full rounded-md border bg-subtle px-2.5 font-mono text-[13px] text-fg outline-none disabled:cursor-not-allowed disabled:text-faint ${error ? "border-[var(--bad)] focus-visible:!outline-[var(--bad)]" : "border-line2 focus:border-pine"}`}
        />
        {s.single ? (
          <p className="m-0 mt-2 text-[12px] text-muted" data-testid="port-note">
            {s.single === "setting"
              ? t("固定端口：所有环境共用主环境这一份。想每个环境各跑一份，在服务设置里改成「自动分配端口」")
              : t("Kovra 没法把端口传给这个程序，所有环境共用主环境这一份。在启动命令里端口号的位置写 {{port}}，就能每个环境各跑一份")}
          </p>
        ) : (
          <p className="m-0 mt-2 text-[12px] text-faint" data-testid="port-source">
            {SOURCE[s.port_source]}
          </p>
        )}
        {error && (
          <p className="m-0 mt-1.5 text-[12px] text-err" role="alert" data-testid="port-error">
            {error}
          </p>
        )}
        {!error && check?.warnings.map((w) => (
          <p key={w} className="m-0 mt-1.5 text-[12px] text-warn" data-testid="port-warning">
            {w}
          </p>
        ))}
        {fail && (
          <p className="m-0 mt-1.5 text-[12px] text-err" role="alert" data-testid="port-error">
            {fail}
          </p>
        )}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {s.single ? (
            <button type="button" data-testid="port-goto-settings" onClick={toSettings} className="text-[13px]  text-pine hover:underline">
              {s.single === "setting" ? t("前往端口设置") : t("前往服务设置")}
            </button>
          ) : running ? (
            <>
              <Button variant="primary" className="!h-[30px]" data-testid="port-save-restart" busy={saving} disabled={!canSave} onClick={() => void save(Number(typed), true)}>
                {t("保存并重启")}
              </Button>
              <Button className="!h-[30px]" data-testid="port-save" disabled={!canSave} onClick={() => void save(Number(typed), false)}>
                {t("保存，下次启动生效")}
              </Button>
            </>
          ) : (
            <Button variant="primary" className="!h-[30px]" data-testid="port-save" busy={saving} disabled={!canSave} onClick={() => void save(Number(typed), false)}>
              {t("保存")}
            </Button>
          )}
        </div>
        {!locked && s.port_source === "user" && (
          <button type="button" data-testid="port-restore" disabled={saving} onClick={() => void save(null, false)} className="mt-2.5 block text-[13px] text-muted hover:text-fg hover:underline">
            {main ? t("恢复项目默认") : t("恢复自动分配")}
          </button>
        )}
      </div>
    </Popup>
  );
}
