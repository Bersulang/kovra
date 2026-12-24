import { FileText, Plus, SlidersHorizontal, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type ClipboardEvent, type ReactNode } from "react";
import { api } from "../lib/api";
import { CUSTOM, defFromDraft, draftFromDef, portStatus, rebaseDraft, restartDefaults, restartPatternError, validateServiceDraft, type ServiceDraft } from "../lib/project";
import { submitOnEnter } from "../lib/keys";
import { useStore } from "../lib/store";
import type { EnvironmentInfo, Launcher, ServiceInfo, ServiceOptions } from "../lib/types";
import { Button } from "./Button";
import { RemoveServiceDialog } from "./RemoveServiceDialog";
import { FieldError, InfoTip, RadioCard, Select, Skeleton, TextInput, Toggle, type SelectOption } from "./ui";
import { t } from "../lib/i18n";

/**
 * The 设置 tab of a service page:
 * - 启动 (compact 启动方式 + npm 脚本 / Spring profile + 自定义命令)
 * - 端口 (自动分配端口 / 固定端口单实例 + 默认端口)
 * - 环境变量 (custom KEY=VALUE with KEY=VALUE paste auto-split & quick link to effective values)
 * - 自动重启 (「配置文件变动时自动重启」 and the file patterns it watches, filled with the launch method's defaults)
 * - Footer utility actions: 打开项目 YAML 配置文件 + 从项目中移除服务
 */
export function ServiceSettingsTab({ s }: { s: ServiceInfo; env: EnvironmentInfo }) {
  const { projectId, projects, view, refresh, reloadProjects, notify, setUnsaved, openVarsModal } = useStore();
  const project = projects.find((p) => p.id === projectId);
  const repoName = s.repo;
  const svcName = s.service;
  const def = project?.repos.find((r) => r.name === repoName)?.services[svcName];
  const [opts, setOpts] = useState<ServiceOptions | null>(null);
  const [launchers, setLaunchers] = useState<Launcher[]>([]);
  const [draft, setDraft] = useState<ServiceDraft | null>(null);
  const initial = useRef("");
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const dirty = !!draft && JSON.stringify(draft) !== initial.current;
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const defRef = useRef(def);
  defRef.current = def;
  const defSig = def ? JSON.stringify(def) : "";
  const loadedKey = useRef("");
  const loadedDefSig = useRef("");

  // the store asks "放弃修改？" before another tab / page replaces this one
  const cancelRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!dirty) return;
    setUnsaved("service-settings", { title: t("放弃修改？"), body: t("当前服务的设置尚未保存，离开后修改会丢失。"), discard: () => cancelRef.current() });
    return () => setUnsaved("service-settings", null);
  }, [dirty, setUnsaved]);

  /** 取消: back to what is saved. */
  const cancel = () => {
    if (def) {
      const d = draftFromDef(def);
      initial.current = JSON.stringify(d);
      loadedDefSig.current = defSig;
      setDraft(d);
    }
    setTried(false);
    setError(null);
  };
  cancelRef.current = cancel;

  useEffect(() => {
    const curDef = defRef.current;
    if (!projectId || !curDef) return;
    const target = `${projectId}|${repoName}|${svcName}`;
    const targetChanged = loadedKey.current !== target;
    // Never wipe unsaved edits when a background reloadProjects() refreshes the same service.
    if (!targetChanged && dirtyRef.current) return;
    if (!targetChanged && loadedDefSig.current === defSig && opts) return;
    let alive = true;
    void Promise.all([api.serviceOptions(projectId, repoName, svcName), api.listLaunchers()])
      .then(([o, ls]) => {
        if (!alive) return;
        setOpts(o);
        setLaunchers(ls);
        if (!targetChanged && dirtyRef.current) return;
        const freshDef = defRef.current ?? curDef;
        const d = draftFromDef(freshDef);
        loadedKey.current = target;
        loadedDefSig.current = JSON.stringify(freshDef);
        initial.current = JSON.stringify(d);
        setDraft(d);
      })
      .catch((e) => alive && setError(String(e instanceof Error ? e.message : e)));
    return () => {
      alive = false;
    };
  }, [projectId, repoName, svcName, defSig]); // eslint-disable-line react-hooks/exhaustive-deps

  const running = view?.environments.some((e) => e.services.some((x) => x.repo === repoName && x.service === svcName && (x.status === "running" || x.status === "starting")));

  if (!def || !project) return null;
  if (!draft || !opts) {
    return (
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[720px] space-y-4 px-6 py-5" aria-busy={!error}>
          {error ? (
            <div role="alert" className="rounded-xl border border-[var(--err-bd)] bg-[var(--err-bg)] px-3.5 py-2.5 text-[13px] text-err">
              {error}
            </div>
          ) : (
            <>
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-8 w-60" />
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-20 w-full" />
            </>
          )}
        </div>
      </div>
    );
  }

  const set = (patch: Partial<ServiceDraft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const spec = launchers.find((l) => l.id === draft.launcher);
  const custom = draft.launcher === CUSTOM;
  const scriptMode = spec?.port_mode === "script";
  const errors = validateServiceDraft(draft);
  const portFacts = {
    presetEnv: !custom && spec?.port_mode === "env" ? spec.port_env : !custom && scriptMode && opts.port_control.kind === "env" ? opts.port_control.name : null,
    viaArg: !custom && (spec?.port_mode === "arg" || (scriptMode && opts.port_control.kind === "arg")),
    forcedSingle: opts.single === "setting",
  };
  const status = portStatus(draft, portFacts, def.port_env ?? "");
  const jsLauncher = spec?.group === "JavaScript / TypeScript";
  const springLauncher = draft.launcher.startsWith("spring-boot");
  const launcherOptions: SelectOption[] = [...launchers.map((l) => ({ value: l.id, label: l.name, group: l.group })), { value: CUSTOM, label: t("自定义命令"), group: t("其它") }];
  const restartDefaultList = restartDefaults(draft.launcher, launchers);
  const selfReloads = restartDefaultList.length === 0;
  /** Switched on: the saved list when there is one, else the defaults of the launch method. */
  const toggleRestart = (on: boolean) => set(on ? { restart: true, restartPatterns: def.restart_on_change?.length ? def.restart_on_change : restartDefaultList } : { restart: false, restartPatterns: [] });

  const save = async () => {
    setTried(true);
    if (Object.keys(errors).length) return;
    setBusy(true);
    setError(null);
    try {
      const before: ServiceDraft = JSON.parse(initial.current);
      const nextDef = defFromDraft(rebaseDraft(before, draft, draftFromDef(def)), def);
      await api.saveService(projectId!, repoName, svcName, nextDef);
      // 自动重启 applies to a running service at once (the watcher is rebuilt); every other setting waits for the next start
      const withoutRestart = (d: object) => JSON.stringify({ ...d, restart: null, restartPatterns: null });
      const restartChanged = JSON.stringify([before.restart, before.restartPatterns]) !== JSON.stringify([draft.restart, draft.restartPatterns]);
      const onlyRestart = restartChanged && withoutRestart(before) === withoutRestart(draft);
      // the form shows what was saved (with what was changed elsewhere), and what was typed since
      const saved = draftFromDef(nextDef);
      initial.current = JSON.stringify(saved);
      loadedDefSig.current = JSON.stringify(nextDef);
      dirtyRef.current = false;
      setDraft((d) => (d ? rebaseDraft(draft, d, saved) : d));
      setUnsaved("service-settings", null);
      await reloadProjects();
      await refresh();
      notify(
        !running
          ? t("已保存")
          : onlyRestart
            ? t("已保存，自动重启已对运行中的服务生效")
            : restartChanged
              ? t("已保存。自动重启已生效，其他设置在下次启动时才会用上")
              : t("已保存。正在运行的服务在下次启动时才会用新设置"),
      );
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  const removeEnvRow = (i: number) => {
    const row = draft.env[i];
    set({ env: draft.env.filter((_, j) => j !== i) });
    notify(t("已删除变量 {p0}", { p0: row.k || t("（空）") }), "info", {
      label: t("撤销"),
      fn: () => setDraft((d) => (d ? { ...d, env: [...d.env.slice(0, i), row, ...d.env.slice(i)] } : d)),
    });
  };

  /** Support pasting `KEY=VALUE` or `export KEY="VALUE"` into the variable name field. */
  const onEnvNamePaste = (i: number, e: ClipboardEvent<HTMLInputElement>) => {
    const raw = e.clipboardData.getData("text").trim();
    const eq = raw.indexOf("=");
    if (eq > 0 && !raw.includes("\n")) {
      const left = raw.slice(0, eq).trim().replace(/^export\s+/, "");
      const right = raw.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, "$2");
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(left)) {
        e.preventDefault();
        set({
          env: draft.env.map((x, j) => (j === i ? { k: left, v: x.v || right } : x)),
        });
      }
    }
  };

  const openProjectFile = async () => {
    try {
      const p = await api.openConfig(projectId!);
      if (!("__TAURI_INTERNALS__" in window)) notify(t("将用系统默认程序打开：{p}", { p }));
    } catch (e) {
      notify(String(e instanceof Error ? e.message : e), "error");
    }
  };

  return (
    <div ref={root} className="flex min-h-0 flex-1 flex-col" data-testid="settings-tab" onKeyDown={(e) => submitOnEnter(root.current, e)}>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[720px] space-y-6 px-6 py-5">
          <Section title={t("启动§设置")} tip={custom ? t("自定义启动命令。命令里可写 {{port}}，Kovra 会自动替换为各环境端口。") : undefined}>
            <div className="space-y-3">
              <div className="flex items-center gap-3">
                <label className="w-20 shrink-0 text-[13px] text-fg" htmlFor="svc-launcher">
                  {t("启动方式")}
                </label>
                <div className="w-[240px]">
                  <Select id="svc-launcher" aria-label={t("启动方式")} value={draft.launcher} options={launcherOptions} onChange={(v) => set({ launcher: v })} />
                </div>
              </div>
              {custom && (
                <div className="flex items-start gap-3">
                  <label className="mt-1.5 w-20 shrink-0 text-[13px] text-fg" htmlFor="svc-cmd">
                    {t("启动命令")}
                  </label>
                  <div className="min-w-0 max-w-[460px] flex-1">
                    <TextInput id="svc-cmd" aria-label={t("启动命令")} className="font-mono" placeholder={t("例如 node server.js 或 python run.py --port {{port}}")} value={draft.cmd} invalid={tried && !!errors.cmd} onChange={(e) => set({ cmd: e.target.value })} />
                    <FieldError>{tried ? errors.cmd : undefined}</FieldError>
                  </div>
                </div>
              )}
              {jsLauncher && opts.scripts.length > 0 && (
                <div className="flex items-center gap-3">
                  <label className="flex w-20 shrink-0 items-center gap-1 text-[13px] text-fg" htmlFor="svc-script">
                    {t("npm 脚本")} <InfoTip text={t("执行 package.json 中 scripts 里的哪条命令；自动选择时默认依次找 dev、start。")} />
                  </label>
                  <div className="w-[240px]">
                    <Select id="svc-script" aria-label={t("npm 脚本")} value={draft.script} onChange={(v) => set({ script: v })} options={[{ value: "", label: t("自动选择") }, ...opts.scripts.map((sc) => ({ value: sc, label: sc }))]} mono />
                  </div>
                </div>
              )}
              {springLauncher && (
                <div className="flex items-center gap-3">
                  <label className="flex w-20 shrink-0 items-center gap-1 text-[13px] text-fg" htmlFor="svc-profile">
                    Profile <InfoTip text={t("指定 Spring Boot 的 application-<profile> 配置文件；“不指定”时使用默认配置。")} />
                  </label>
                  <div className="w-[240px]">
                    <Select id="svc-profile" aria-label="Spring profile" value={draft.profile} onChange={(v) => set({ profile: v })} options={[{ value: "", label: t("不指定") }, ...opts.profiles.map((p) => ({ value: p, label: p }))]} mono />
                  </div>
                </div>
              )}
            </div>
          </Section>

          <Section title={t("端口")}>
            <div role="radiogroup" aria-label={t("端口模式")} className="mb-3.5 grid gap-2.5 [grid-template-columns:repeat(auto-fit,minmax(240px,1fr))]" data-testid="port-owner">
              <RadioCard
                checked={draft.owner === "kovra"}
                onSelect={() => set({ owner: "kovra" })}
                title={t("自动分配端口（推荐）")}
                desc={t("每个环境自动分配独立端口，支持多环境同时运行")}
              />
              <RadioCard
                checked={draft.owner === "program"}
                onSelect={() => set({ owner: "program" })}
                title={t("固定端口（单实例）")}
                desc={t("端口由程序代码决定，所有环境共用主环境里的这一份，其他环境不会重复启动")}
              />
            </div>
            <div className="flex items-center gap-3">
              <label htmlFor="svc-port" className="w-20 shrink-0 text-[13px] text-fg">
                {draft.owner === "program" ? t("固定端口") : t("默认端口")}
              </label>
              <TextInput id="svc-port" inputMode="numeric" className="!w-[110px] font-mono" placeholder="1–65535" value={draft.port} invalid={!!errors.port} onChange={(e) => set({ port: e.target.value })} />
              <InfoTip text={draft.owner === "program" ? t("其它服务通过这个端口访问它；若程序实际监听了其他端口会自动同步。") : t("主环境优先使用此端口，新建其他环境时从该端口往上自动分配空闲端口。")} />
            </div>
            <FieldError>{errors.port}</FieldError>
            <p className={`m-0 mt-2 text-[12px] ${status.multi || draft.owner === "program" ? "text-muted" : "text-warn"}`} data-testid="port-status" data-multi={status.multi ? "true" : "false"}>
              {status.text}
            </p>
          </Section>

          <Section
            title={t("环境变量")}
            tip={t("启动时注入当前服务，优先于系统环境变量，不改仓库中的 .env 文件。支持在变量名框里直接粘贴 KEY=VALUE。")}
            aside={
              <Button variant="soft" className="!h-7 !px-2.5 !text-[12px]" data-testid="settings-open-vars" onClick={() => openVarsModal(s.key)}>
                <SlidersHorizontal size={12} /> {t("查看生效值")}
              </Button>
            }
          >
            {draft.env.length > 0 && (
              <div className="space-y-1.5">
                {draft.env.map((row, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <TextInput
                      aria-label={t("变量名")}
                      className="!w-[210px] font-mono"
                      placeholder={t("变量名（可粘贴 KEY=VALUE）")}
                      value={row.k}
                      onPaste={(e) => onEnvNamePaste(i, e)}
                      onChange={(e) => set({ env: draft.env.map((x, j) => (j === i ? { ...x, k: e.target.value } : x)) })}
                    />
                    <TextInput
                      aria-label={t("值")}
                      className="font-mono"
                      placeholder={t("值")}
                      value={row.v}
                      onChange={(e) => set({ env: draft.env.map((x, j) => (j === i ? { ...x, v: e.target.value } : x)) })}
                    />
                    <Button variant="icon" aria-label={t("删除这一行")} title={t("删除这一行")} onClick={() => removeEnvRow(i)}>
                      <Trash2 size={14} />
                    </Button>
                  </div>
                ))}
              </div>
            )}
            <FieldError>{tried ? errors.env : undefined}</FieldError>
            <Button variant="soft" className={draft.env.length > 0 ? "mt-2" : ""} onClick={() => set({ env: [...draft.env, { k: "", v: "" }] })}>
              <Plus size={13} /> {t("添加变量")}
            </Button>
          </Section>

          <Section title={t("自动重启§设置")} tip={t("很多开发服务器只在启动时读一次配置文件（uvicorn、Django 只看 .py，Spring Boot、node server.js、Go 什么都不看）。打开后，这些文件变了 Kovra 会替你重启服务。")}>
            <div className="flex items-center gap-3" data-testid="restart-toggle-row">
              <Toggle checked={draft.restart} onChange={toggleRestart} label={t("配置文件变动时自动重启")} />
              <span className="text-[13px] text-fg">{t("配置文件变动时自动重启")}</span>
            </div>
            {selfReloads && (
              <p className="m-0 mt-2 text-[12px] text-muted" data-testid="restart-self-reload">
                {t("Vite / Next 会自己重新读取 .env，一般不需要")}
              </p>
            )}
            {draft.restart && (
              <div className="mt-3" data-testid="restart-patterns">
                {draft.restartPatterns.length > 0 && (
                  <div className="space-y-1.5">
                    {draft.restartPatterns.map((p, i) => (
                      <div key={i} className="flex items-center gap-2">
                        <TextInput
                          aria-label={t("文件模式")}
                          className="!w-[360px] font-mono"
                          placeholder={t("例如 .env 或 config/app*.yml")}
                          value={p}
                          invalid={tried && !!restartPatternError(p)}
                          onChange={(e) => set({ restartPatterns: draft.restartPatterns.map((x, j) => (j === i ? e.target.value : x)) })}
                        />
                        <Button variant="icon" aria-label={t("删除这一行")} title={t("删除这一行")} onClick={() => set({ restartPatterns: draft.restartPatterns.filter((_, j) => j !== i) })}>
                          <Trash2 size={14} />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
                <FieldError>{tried ? errors.restart : undefined}</FieldError>
                <Button variant="soft" className={draft.restartPatterns.length > 0 ? "mt-2" : ""} onClick={() => set({ restartPatterns: [...draft.restartPatterns, ""] })}>
                  <Plus size={13} /> {t("添加文件模式")}
                </Button>
                <p className="m-0 mt-2 text-[12px] text-muted" data-testid="restart-help">
                  {t("服务运行时，这些文件的内容一变，Kovra 就重启它。路径相对服务的工作目录，* 匹配文件名中的任意字符；只看列出的目录，不含子目录。")}
                </p>
              </div>
            )}
          </Section>

          <section data-section={t("移除")} className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
            <Button className="!h-7 !px-2.5 !text-[12px]" title={t("打开项目 YAML 文件，可编辑底层高级配置")} onClick={() => void openProjectFile()}>
              <FileText size={13} /> {t("在编辑器中打开项目文件")}
            </Button>
            <span className="flex-1" />
            <Button variant="soft" data-testid="remove-service" className="shrink-0 !text-err" onClick={() => setRemoving(true)}>
              <Trash2 size={13} /> {t("从项目中移除这个服务…")}
            </Button>
          </section>
          {removing && <RemoveServiceDialog repo={repoName} service={svcName} onClose={() => setRemoving(false)} />}
          {error && (
            <div role="alert" className="rounded-xl border border-[var(--err-bd)] bg-[var(--err-bg)] px-3.5 py-2.5 text-[13px] text-err">
              {error}
            </div>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2 border-t border-line bg-panel px-5 py-2.5" data-testid="settings-footer">
        <span className={`mr-auto truncate text-[12px] ${dirty ? "text-warn" : "text-faint"}`}>{dirty ? t("有改动尚未保存") : running ? (draft.restart ? t("运行中：自动重启已生效，其他设置在下次启动时生效") : t("运行中，设置在下次启动时生效")) : t("对该仓库的所有环境生效")}</span>
        <Button onClick={cancel} disabled={!dirty || busy}>
          {t("取消")}
        </Button>
        <Button variant="primary" busy={busy} onClick={() => void save()}>
          {t("保存")}
        </Button>
      </div>
    </div>
  );
}

function Section({ title, tip, aside, children }: { title: string; tip?: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section data-section={title}>
      <div className="mb-2.5 flex items-center gap-1.5">
        <h3 className="m-0 text-[13px] font-semibold">{title}</h3>
        {tip && <InfoTip text={tip} label={title} />}
        <span className="ml-auto">{aside}</span>
      </div>
      {children}
    </section>
  );
}
