import { Check, Copy, RotateCw, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type ReactNode } from "react";
import { api } from "../../lib/api";
import { copyText } from "../../lib/clipboard";
import { useFocusTrap } from "../../lib/keys";
import { forgetPort } from "../../lib/ports";
import { t } from "../../lib/i18n";
import { still } from "../../lib/motion";
import { CUSTOM, defFromDraft, draftFromChoice, draftFromDef, endsByItself, restartDefaults, sameCommand, validateServiceDraft, type ServiceDraft } from "../../lib/project";
import { currentCommand } from "../../lib/status";
import { useStore } from "../../lib/store";
import type { CommandChoice, EnvironmentInfo, Launcher, ServiceDef, ServiceInfo, ServiceOptions } from "../../lib/types";
import { useEffective } from "../../lib/useEffective";
import { FieldError, Select, Skeleton, TextInput, Toggle, type SelectOption } from "../ui";
import { envTitle, isUp } from "./data";

const text = (e: unknown) => String(e instanceof Error ? e.message : e);
const SECRET = /PASSWORD|SECRET|TOKEN|KEY/i;
const EASE = "cubic-bezier(.2,.8,.2,1)";

/** The sheet is as high as what is in it, and goes to a new height instead of jumping there. */
function useSmoothHeight(box: React.RefObject<HTMLElement | null>) {
  const was = useRef(0);
  const run = useRef<Animation | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const seen = run.current ? el.offsetHeight : was.current;
    run.current?.cancel();
    run.current = null;
    const now = el.offsetHeight;
    was.current = now;
    if (!seen || Math.abs(seen - now) < 2 || still()) return;
    el.dataset.sizing = "";
    const a = el.animate([{ height: `${seen}px` }, { height: `${now}px` }], { duration: 240, easing: EASE });
    run.current = a;
    a.onfinish = a.oncancel = () => {
      if (run.current === a) run.current = null;
      if (!run.current) delete el.dataset.sizing;
    };
  });
}

/** One thing that can be set: what it is, a word about it, and where it is changed. */
export function Row({ label, note, htmlFor, children }: { label: ReactNode; note?: ReactNode; htmlFor?: string; children?: ReactNode }) {
  return (
    <div className="set-row">
      <label htmlFor={htmlFor}>
        {label}
        {note && <small>{note}</small>}
      </label>
      {children}
    </div>
  );
}

/**
 * The settings of a service, the only place for them: its command, its port, its variables. There is nothing to confirm: a choice is saved
 * when it is made, a text when its field is left. They belong to the project, so all copies have them. What does not matter for this service
 * (a restart its dev server does by itself) is not there.
 */
export function Settings({ env, s, name, onClose }: { env: EnvironmentInfo; s: ServiceInfo; name: string; onClose: () => void }) {
  const { projectId, projects, refresh, reloadProjects, notify, resetCommand, pinCommand, restartService, pending } = useStore();
  const def = projects.find((p) => p.id === projectId)?.repos.find((r) => r.name === s.repo)?.services[s.service];
  const [opts, setOpts] = useState<ServiceOptions | null>(null);
  const [launchers, setLaunchers] = useState<Launcher[]>([]);
  const [choices, setChoices] = useState<CommandChoice[] | null>(null);
  const [draft, setDraft] = useState<ServiceDraft | null>(def ? draftFromDef(def) : null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<"" | "now" | "later">("");
  const [files, setFiles] = useState((def?.restart_on_change ?? []).join(", "));
  const { cfg } = useEffective(env, s.key);
  const box = useRef<HTMLDivElement>(null);
  useFocusTrap(box);
  useSmoothHeight(box);
  // that it was saved is said for a moment, that it waits for a restart until it has had one
  useEffect(() => {
    if (saved !== "now") return;
    const timer = setTimeout(() => setSaved(""), 2000);
    return () => clearTimeout(timer);
  }, [saved]);

  useEffect(() => {
    if (!projectId) return;
    let on = true;
    Promise.all([api.serviceOptions(projectId, s.repo, s.service), api.listLaunchers()]).then(
      ([o, l]) => {
        if (!on) return;
        setOpts(o);
        setLaunchers(l);
      },
      (e) => on && setError(text(e)),
    );
    api.commandChoices(projectId, s.repo).then(
      (c) => on && setChoices(c),
      () => on && setChoices([]),
    );
    return () => void (on = false);
  }, [projectId, s.repo, s.service]);

  // it goes the way it came
  const leaving = useRef(false);
  const close = useCallback(() => {
    if (leaving.current) return;
    leaving.current = true;
    // (a field that is still being written in is left, which saves it)
    if (box.current?.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
    const el = box.current;
    if (!el || still()) return onClose();
    el.parentElement!.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 150, fill: "forwards" });
    el.animate([{ transform: "none" }, { transform: "scale(.97)" }], { duration: 150, easing: "ease-in", fill: "forwards" }).finished.then(onClose, onClose);
  }, [onClose]);
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || document.querySelector('[role="menu"], [role="listbox"]') || document.querySelectorAll('[role="dialog"]').length > 1) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, [close]);

  // one save after the other, each with what is there now (its port may have been put right in the meantime)
  const stored = () => useStore.getState().projects.find((p) => p.id === projectId)?.repos.find((r) => r.name === s.repo)?.services[s.service];
  const queue = useRef<Promise<void>>(Promise.resolve());
  const save = (next: ServiceDraft) => {
    if (Object.keys(validateServiceDraft(next)).length) return;
    queue.current = queue.current.then(async () => {
      const base = stored();
      if (!base || !projectId) return;
      // (the port has its own way: savePort)
      const now = draftFromDef(base);
      const made = defFromDraft({ ...next, port: now.port, owner: now.owner }, base);
      const was = defFromDraft(now, base);
      if (JSON.stringify(made) === JSON.stringify(was)) return;
      try {
        await api.saveService(projectId, s.repo, s.service, made);
        setError("");
        // what watches the files is told at once, everything else waits for the next start
        const rest = ({ restart_on_change: _, ...d }: ServiceDef) => JSON.stringify(d);
        const st = useStore.getState();
        const runs = st.view?.environments.some((e) => e.services.some((x) => x.repo === s.repo && x.service === s.service && isUp(x)));
        await reloadProjects();
        await refresh();
        setSaved((had) => (runs && rest(made) !== rest(was) ? "later" : had === "later" ? had : "now"));
      } catch (e) {
        setError(text(e));
      }
    });
  };
  const latest = useRef(draft);
  latest.current = draft;
  const edit = (patch: Partial<ServiceDraft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const choose = (patch: Partial<ServiceDraft>) => {
    if (!latest.current) return;
    const next = { ...latest.current, ...patch };
    latest.current = next;
    setDraft(next);
    save(next);
  };
  const leave = () => latest.current && save(latest.current);
  const enter = (e: React.KeyboardEvent<HTMLInputElement>) => e.key === "Enter" && !e.nativeEvent.isComposing && e.currentTarget.blur();
  const field = { onBlur: leave, onKeyDown: enter, spellCheck: false };

  // ---- the port: the one it answers on; what is written here is used from the next start ----
  const planned = s.next_port ?? s.port;
  const [port, setPort] = useState<string | null>(null);
  const [portSays, setPortSays] = useState<{ bad: boolean; text: string } | null>(null);
  const savePort = (typed: string) => {
    const n = typed.trim() ? Number(typed) : null;
    if (n === planned) return (setPort(null), setPortSays(null));
    if (n != null && !(/^\d+$/.test(typed.trim()) && n >= 1 && n <= 65535)) return setPortSays({ bad: true, text: t("端口需要是 1–65535 的整数") });
    queue.current = queue.current.then(async () => {
      const base = stored();
      if (!base || !projectId) return;
      const short = `${s.repo}/${s.service}`;
      try {
        // (one the program decided about is handed over first, there is nothing to ask before)
        const check = n != null && !s.single ? await api.checkServicePort(projectId, env.id, short, n) : null;
        if (check?.error) return setPortSays({ bad: true, text: check.error });
        // this is the only place that sets it: a variable that says otherwise goes
        const def: ServiceDef = { ...base, env: { ...base.env } };
        delete def.change_port;
        const name = opts?.port_control.kind === "env" ? opts.port_control.name : base.port_env;
        const over = !!name && def.env![name] != null && !def.env![name].includes("{{");
        if (over) delete def.env![name!];
        if (!Object.keys(def.env!).length) delete def.env;
        if (env.is_main && n != null) def.port = n;
        else if (env.is_main) delete def.port;
        forgetPort(s.key);
        if (JSON.stringify(def) !== JSON.stringify(base)) await api.saveService(projectId, s.repo, s.service, def);
        if (!env.is_main) await api.setServicePort(projectId, env.id, short, n);
        else if (s.port_source === "user") await api.setServicePort(projectId, env.id, short, null);
        await reloadProjects();
        await refresh();
        if (over) setDraft((d) => d && { ...d, env: d.env.filter((v) => v.k.trim() !== name) });
        setPort(null);
        setPortSays(check?.warnings.length ? { bad: false, text: check.warnings.join(" ") } : null);
        setSaved((had) => (isUp(s) ? "later" : had === "later" ? had : "now"));
      } catch (e) {
        setPortSays({ bad: true, text: text(e) });
      }
    });
  };
  const portField = () => {
    const fixed = s.single === "port_fixed" && s.port != null;
    const note =
      portSays ??
      (s.asked_port != null && s.next_port == null
        ? { bad: false, text: t("程序没有用 {asked}，实际在 {port} 上。它的端口写在自己的代码或配置里，要换就改那里", { asked: s.asked_port, port: s.port ?? "" }) }
        : fixed
          ? { bad: false, text: t("端口写在它自己的代码或配置里，这里只是显示。想从这里改：自己写命令，端口的位置写 {{port}}") }
          : !env.is_main
            ? { bad: false, text: t("只改 {name} 的端口，其它工作树各用各的", { name: envTitle(env) }) }
            : null);
    return {
      field: (
        <TextInput
          id="set-port"
          inputMode="numeric"
          className="font-mono"
          placeholder={t("没有")}
          readOnly={fixed}
          value={port ?? (planned != null ? String(planned) : "")}
          invalid={!!portSays?.bad}
          onChange={(e) => (setPort(e.target.value), setPortSays(null))}
          onBlur={() => port != null && savePort(port)}
          onKeyDown={enter}
        />
      ),
      note: note && (
        <small className={note.bad ? "bad" : undefined} role={note.bad ? "alert" : undefined} data-testid="port-note">
          {note.text}
        </small>
      ),
    };
  };

  /** what the command was before it is written by hand: when nothing is changed in it, it stays the chosen one */
  const chosen = useRef<{ from: ServiceDraft; cmd: string } | null>(null);
  const leaveCommand = () => {
    const c = chosen.current;
    chosen.current = null;
    if (c && latest.current?.cmd.trim() === c.cmd) edit({ launcher: c.from.launcher, script: c.from.script, cmd: c.from.cmd });
    else leave();
  };

  const command = (d: ServiceDraft, wrong?: string) => {
    const own = d.launcher === CUSTOM;
    const here = (choices ?? []).filter((c) => (c.def.cwd ?? "") === (def?.cwd ?? "") && (!endsByItself(c.def.script ?? "") || sameCommand(d, c)));
    const at = own ? here.findIndex((c) => sameCommand(d, c)) : [here.findIndex((c) => sameCommand(d, c)), here.findIndex((c) => c.label === s.shown_command)].find((i) => i >= 0) ?? -1;
    const options: SelectOption[] = [
      ...(at < 0 && !own ? [{ value: "now", label: s.shown_command }] : []),
      ...here.map((c, i) => ({ value: String(i), label: c.label })),
      { value: CUSTOM, label: <span className="font-sans">{t("自己写命令…")}</span>, text: t("自己写命令…") },
    ];
    return (
      <div className="set-cmd" data-own={own || undefined}>
        <Select
          id="set-way"
          aria-label={t("启动命令")}
          mono
          loading={!choices}
          value={at >= 0 ? String(at) : own ? CUSTOM : "now"}
          display={own ? "\u00a0" : undefined}
          options={options}
          onChange={(v) => {
            const c = here[Number(v)];
            if (c) return choose(draftFromChoice(c));
            if (v !== CUSTOM || own) return;
            // (a command of one's own begins as the one that was used)
            const cmd = here[at]?.cmd ?? (s.port != null ? s.default_command.split(String(s.port)).join("{{port}}") : s.default_command);
            chosen.current = { from: d, cmd: cmd.trim() };
            edit({ launcher: CUSTOM, cmd });
            // (after the list has given the focus back)
            setTimeout(() => (document.getElementById("set-cmd") as HTMLInputElement | null)?.focus(), 60);
          }}
        />
        {own && <TextInput id="set-cmd" className="font-mono" aria-label={t("启动命令")} value={d.cmd} invalid={!!wrong} onChange={(e) => edit({ cmd: e.target.value })} {...field} onBlur={leaveCommand} />}
      </div>
    );
  };

  /** The variables, with an empty line at the end: writing in it adds one. */
  const variables = (d: ServiceDraft) => {
    const rows = [...d.env, { k: "", v: "" }];
    const leaveRow = (e: React.FocusEvent<HTMLElement>) => {
      if (e.currentTarget.contains(e.relatedTarget) || !latest.current) return;
      choose({ env: latest.current.env.filter((v) => v.k.trim() || v.v) });
    };
    return rows.map((v, i) => {
      const put = (patch: Partial<typeof v>) => rows.map((x, j) => (j === i ? { ...x, ...patch } : x)).filter((x, j) => j < d.env.length || x.k || x.v);
      return (
        <div key={i} onBlur={leaveRow}>
          <TextInput
            aria-label={t("变量名")}
            className="font-mono"
            spellCheck={false}
            placeholder={t("变量名")}
            value={v.k}
            invalid={v.k.trim() ? !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.k.trim()) : !!v.v}
            onPaste={(e: ClipboardEvent<HTMLInputElement>) => {
              // KEY=VALUE, also with "export" and quotes
              const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(e.clipboardData.getData("text").trim());
              if (!m) return;
              e.preventDefault();
              edit({ env: put({ k: m[1], v: m[2].replace(/^(['"])(.*)\1$/, "$2") }) });
            }}
            onChange={(e) => edit({ env: put({ k: e.target.value }) })}
            onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && (e.currentTarget.nextElementSibling as HTMLElement).focus()}
          />
          <TextInput
            aria-label={t("值")}
            className="font-mono"
            spellCheck={false}
            placeholder={t("值")}
            value={v.v}
            onChange={(e) => edit({ env: put({ v: e.target.value }) })}
            // (on to the next one)
            onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && (e.currentTarget.parentElement!.nextElementSibling?.querySelector("input") ?? e.currentTarget)[i < d.env.length ? "focus" : "blur"]()}
          />
          {i < d.env.length && (
            <button
              type="button"
              className="ib"
              aria-label={t("删除这一行")}
              data-tip={t("删除")}
              onClick={() => {
                choose({ env: d.env.filter((_, j) => j !== i) });
                if (v.k) notify(t("已删除变量 {p0}", { p0: v.k }), "info", { label: t("撤销"), fn: () => latest.current && choose({ env: [...latest.current.env.slice(0, i), v, ...latest.current.env.slice(i)] }) });
              }}
            >
              <Trash2 />
            </button>
          )}
        </div>
      );
    });
  };

  const body = () => {
    if (!def || !draft) return null;
    if (!opts) return error ? null : <div className="late grid gap-3 pt-3">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-8" />)}</div>;
    const custom = draft.launcher === CUSTOM;
    const wrong = validateServiceDraft(draft);
    const usual = restartDefaults(draft.launcher, launchers);
    const spring = draft.launcher.startsWith("spring-boot");
    const watches = usual.length > 0 || draft.restart;
    const portBox = portField();
    const filled = (cfg?.env ?? []).filter((v) => v.source === "link");
    const unset = (cfg?.links ?? []).filter((l) => l.state === "not_in_env" && l.hint);
    return (
      <>
        <section>
          <div className="set-top">
            <label htmlFor={custom ? "set-cmd" : "set-way"}>{t("启动命令")}</label>
            <label htmlFor="set-port">{t("端口")}</label>
            {command(draft, wrong.cmd)}
            {portBox.field}
          </div>
          <FieldError>{wrong.cmd}</FieldError>
          {portBox.note}
          {custom && !wrong.cmd && s.single !== "port_fixed" && !draft.cmd.includes("{{port}}") && <small>{t("端口的位置写 {{port}}，启动时换成右边的端口")}</small>}
          {s.custom_command != null && (
            <div className="note">
              <p>
                {t("现在用的是你在终端里输入的命令")}
                <code>{currentCommand(s)}</code>
              </p>
              <button type="button" className="pill" onClick={() => void pinCommand(s.key)}>
                {t("以后都用它")}
              </button>
              <button type="button" className="pill" onClick={() => void resetCommand(s.key)}>
                {t("换回原来的")}
              </button>
            </div>
          )}
        </section>
        {(spring || watches) && <section>
          {spring && (
            <Row label="Profile" htmlFor="set-profile">
              <Select id="set-profile" aria-label="Spring profile" mono value={draft.profile} options={[{ value: "", label: t("不指定") }, ...opts.profiles.map((x) => ({ value: x, label: x }))]} onChange={(v) => choose({ profile: v })} />
            </Row>
          )}
          {watches && (
            <>
              <Row label={t("配置文件变了自动重启")} note={s.auto_restart?.paused ? <span className="bad">{t("重启后连续崩溃两次，已经暂停；手动启动后恢复")}</span> : undefined}>
                <Toggle
                  checked={draft.restart}
                  label={t("配置文件变了自动重启")}
                  onChange={(on) => {
                    const restartPatterns = on ? (def.restart_on_change?.length ? def.restart_on_change : usual) : [];
                    setFiles(restartPatterns.join(", "));
                    choose({ restart: on, restartPatterns });
                  }}
                />
              </Row>
              {draft.restart && (
                <div className="set-files" data-testid="restart-patterns">
                  <TextInput
                    aria-label={t("要留意的文件")}
                    className="font-mono"
                    placeholder={t("例如 .env 或 config/app*.yml")}
                    value={files}
                    invalid={!!wrong.restart}
                    onChange={(e) => (setFiles(e.target.value), edit({ restartPatterns: e.target.value.split(/[,，]/).map((x) => x.trim()).filter(Boolean) }))}
                    {...field}
                  />
                  <FieldError>{wrong.restart}</FieldError>
                </div>
              )}
            </>
          )}
        </section>}
        <section>
          <label>{t("环境变量")}</label>
          <div className="set-vars" data-testid="settings-env">
            {variables(draft)}
          </div>
          <FieldError>{wrong.env}</FieldError>
          {filled.length + unset.length > 0 && (
            <div className="set-filled" data-testid="filled">
              <small>{t("Kovra 自动填的")}</small>
              {filled.map((v) => (
                <div key={v.name}>
                  <code>{v.name}</code>
                  <Value name={v.name} value={v.value} />
                  <em>{t("{name} 的地址", { name: v.from ?? "" })}</em>
                </div>
              ))}
              {unset.map((l) => (
                <div key={l.env + l.service}>
                  <code>{l.env}</code>
                  <code className={l.hint!.warn ? "bad" : "low"}>{l.project_value ?? t("（未读取到）")}</code>
                  <em />
                  <p className={l.hint!.warn ? "bad" : ""}>{l.hint!.message}</p>
                </div>
              ))}
            </div>
          )}
        </section>
      </>
    );
  };
  const waits = (saved === "later" || s.next_port != null) && (s.status === "running" || s.status === "starting");
  return (
    <div className="set-shade" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div ref={box} className="set" role="dialog" aria-modal="true" aria-label={t("{name} 的设置", { name })} tabIndex={-1} data-testid="settings-sheet">
        <header>
          <h2>{t("{name} 的设置", { name })}</h2>
          {waits ? (
            <button
              type="button"
              className="pill"
              data-testid="settings-restart"
              disabled={!!pending[s.key]}
              onClick={() => {
                setSaved("");
                void restartService(s.key);
              }}
            >
              <RotateCw />
              {t("重启生效")}
            </button>
          ) : (
            <span role="status" data-testid="settings-said" data-state={saved || undefined}>
              {saved && (
                <>
                  <Check />
                  {saved === "later" ? t("已保存，重启后生效") : t("已保存")}
                </>
              )}
            </span>
          )}
          <button type="button" className="ib" data-testid="settings-close" aria-label={t("关闭")} onClick={close}>
            <X />
          </button>
        </header>
        <div className="set-in">
          {error && (
            <p role="alert" className="bad">
              {error}
            </p>
          )}
          {body()}
        </div>
      </div>
    </div>
  );
}

/** A value that is only read; what looks like a secret is shown when it is asked for. A press copies it. */
function Value({ name, value }: { name: string; value: string }) {
  const notify = useStore((s) => s.notify);
  const [shown, setShown] = useState(!SECRET.test(name));
  return (
    <button type="button" className="value" data-tip={shown ? t("复制值") : t("点击显示")} onClick={async () => (shown ? (await copyText(value)) && notify(t("已复制 {name} 的值", { name })) : setShown(true))}>
      <code>{shown ? value : "••••••••"}</code>
      {shown && <Copy size={12} />}
    </button>
  );
}
