import { ArrowDown, ArrowUp, CaseSensitive, Check, ChevronDown, ChevronUp, ClipboardPaste, Copy, Eraser, ExternalLink, FileText, MoreHorizontal, Pencil, Pin, Play, Plus, Regex, RotateCw, Search, SlidersHorizontal, Sparkles, Square, TextSelect, Trash2, TriangleAlert, Undo2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api } from "../lib/api";
import { copyText, readClipboardText } from "../lib/clipboard";
import { platformInfo } from "../lib/format";
import { useNow } from "../lib/hooks";
import { isImeKey } from "../lib/keys";
import { logStore } from "../lib/logmodel";
import { sourceRows } from "../lib/project";
import { ago, crashLine, currentCommand, displayName, shownCommand, fullName, isActive, shortUptime, shownStatus, stateWord, shellShort, termTitles } from "../lib/status";
import { useStore, type PendingOp, type ServiceTab, type TermColor } from "../lib/store";
import * as termhub from "../lib/termhub";
import { useEffective } from "../lib/useEffective";
import type { EffectiveService, EnvironmentInfo, ServiceInfo, ShellList } from "../lib/types";
import { BranchPicker } from "./BranchPicker";
import { AutoRestartChip } from "./AutoRestartChip";
import { ExtBar } from "./ExtBar";
import { ElsewhereChip, UsageChip } from "./UsageChart";
import { LogView } from "./LogView";
import { Button } from "./Button";
import { MenuButton, useMenu, type MenuItem } from "./Menu";
import { serviceMoreMenu } from "./menus";
import { ServiceSettingsTab } from "./ServiceSettings";
import { PortButton, PortClash, UserPin } from "./PortControl";
import { InfoTip } from "./ui";
import { t, tr } from "../lib/i18n";

const SHELL_TIP = () => t("额外终端的目录和环境变量与这个服务一致：端口、其它服务的地址都和服务运行时相同。");

/** VS Code-style subtle terminal tab color dots. */
const TERM_COLOR_HEX: Record<TermColor, string> = {
  blue: "#3b82f6",
  green: "#22c55e",
  amber: "#f59e0b",
  purple: "#a855f7",
  red: "#ef4444",
};
const TERM_COLOR_LIST: { id: TermColor | null; label: string; hex?: string }[] = [
  { id: null, get label() { return t("默认无色"); } },
  { id: "blue", get label() { return t("蓝色"); }, hex: TERM_COLOR_HEX.blue },
  { id: "green", get label() { return t("绿色"); }, hex: TERM_COLOR_HEX.green },
  { id: "amber", get label() { return t("琥珀"); }, hex: TERM_COLOR_HEX.amber },
  { id: "purple", get label() { return t("紫色"); }, hex: TERM_COLOR_HEX.purple },
  { id: "red", get label() { return t("红色"); }, hex: TERM_COLOR_HEX.red },
];

/** The page header: one row, always. What does not fit is cut with an ellipsis, never wrapped. */
const HEADER = "flex min-h-[48px] shrink-0 flex-nowrap items-center gap-2.5 overflow-hidden px-5 py-1.5 max-[1000px]:gap-2 max-[1000px]:px-4";

/** The main area when a service is chosen: header, tabs and the terminal (its own or an extra one), the variables or the settings. */
export function ServicePage({ env, s }: { env: EnvironmentInfo; s: ServiceInfo }) {
  const { svcTerms, ensureServiceTerm, tabs, termTab, terms, showTerm, setTab, blocked, openVarsModal, openTerminal, closeTerminal, clearLogs, termLabels, termColors, setTermLabel, setTermColor } = useStore();
  const [editingTab, setEditingTab] = useState<string | null>(null);
  const tabMenu = useMenu(t("终端标签"));
  // a service page opens on its terminal (the service's shell: what it prints, live, and where to type); 日志 is one click away
  const tab: ServiceTab = tabs[s.key] ?? "terminal";
  // the extra terminals of this service, and the one shown (the service's own when none is chosen)
  const extra = useMemo(() => terms.filter((term) => term.service === s.key), [terms, s.key]);
  const shown = extra.find((term) => term.info.id === termTab[s.key]);
  const ownShown = tab === "terminal" && !shown;
  const termId = (s.term && !termhub.hasEnded(s.term) ? s.term : null) ?? svcTerms[s.key] ?? null;
  const shellName = useStore((st) => (termId ? st.shellNames[termId] : undefined));
  const shellId = useStore((st) => (termId ? st.shellIds[termId] : undefined));
  // until the service's shell has answered, its tab is named after the shell it will get (the default one): no 「终端」 that turns into 「bash」
  const plannedShell = useStore((st) => defaultShellId(st.shells, st.settings));
  // a shell exists as soon as the service is looked at: what is shown is a prompt, not a black screen
  useEffect(() => {
    if ((!termId || !shellName) && !s.error) void ensureServiceTerm(s.key);
  }, [s.key, termId, shellName, s.error, ensureServiceTerm]);
  // after an `exit` the terminal stays as it is while it is looked at (Enter opens a new shell: termhub); left and opened again, it
  // is a new one. (Not at once: a shell that cannot run would be started over and over.)
  const lastTerm = useRef(termId);
  lastTerm.current = termId;
  useEffect(() => {
    if (!ownShown) return;
    if (lastTerm.current && termhub.hasEnded(lastTerm.current) && !s.error) void ensureServiceTerm(s.key);
    return () => {
      if (lastTerm.current && termhub.hasEnded(lastTerm.current)) termhub.disposeTerm(lastTerm.current);
    };
  }, [s.key, ownShown]); // eslint-disable-line react-hooks/exhaustive-deps
  const handle = useMemo(
    () => (termId && (!termhub.hasEnded(termId) || (ownShown && termhub.getHandle(termId))) ? termhub.termFor(termId, "service", s.worktree) : null),
    [termId, ownShown], // eslint-disable-line react-hooks/exhaustive-deps
  );
  if (handle) {
    handle.cwd = s.worktree;
    handle.shell = shellId ?? null;
    handle.startHint = s.status === "running" || s.status === "starting" ? s.started_at_ms : null;
  }
  // what Kovra knows about how the last run ended: stopped (not crashed) says that a non-zero exit code was Ctrl+C
  useEffect(() => {
    if (handle && s.status === "stopped") termhub.markStopped(handle);
  }, [handle, s.status, s.exited_at_ms]);
  // every terminal tab is named after its shell, the service's own first: bash, bash 2, …
  const [ownTitle, ...titles] = termTitles([shellShort(shellId ?? plannedShell ?? "") || t("终端"), ...extra.map((term) => term.base)]);
  const shownHandle = useMemo(
    () => (shown ? termhub.termFor(shown.info.id, "shell", shown.info.cwd, { cols: shown.info.cols, rows: shown.info.rows }) : handle),
    [shown?.info.id, handle], // eslint-disable-line react-hooks/exhaustive-deps
  );
  if (shown && shownHandle) shownHandle.shell = shown.info.shell;
  const { cfg } = useEffective(env, s.key);
  const search = useSearch(shownHandle);
  const errs = useErrors(shownHandle);
  useSyncExternalStore(logStore.subscribe, logStore.getVersion);
  const logN = logStore.count(s.key);
  const hasLinkWarn = !!cfg?.links.some((l) => l.state === "not_in_env" && l.hint?.warn);
  // requests that reach another environment's instance of a service this environment runs itself (the list is in the variables window)
  const wrongEnv = (s.outbound ?? []).some((l) => l.wrong_env);
  const onTerm = tab === "terminal";
  const strip = "-mb-px flex h-full items-center border-b-2 px-0 outline-none";
  const inStrip = "flex shrink-0 items-center border-b-2 px-0 outline-none";
  // the tab that is shown scrolls into view in a strip that is too narrow for them all
  const stripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    stripRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [shown?.info.id, extra.length, onTerm]);
  const on = "border-accent text-fg";
  const off = "border-transparent text-muted hover:text-fg";
  const ownTabKey = `own:${s.key}`;
  const ownDisplay = termLabels[ownTabKey] || ownTitle;
  const ownColor = termColors[ownTabKey];

  const startRename = (tabKey: string) => {
    // wait a frame so closing a context menu doesn't pull focus away from the inline input
    requestAnimationFrame(() => setEditingTab(tabKey));
  };

  const openTabMenu = (
    e: React.MouseEvent,
    opts: { tabKey: string; isExtra: boolean; extraId?: string; targetShell?: string; targetHandle: termhub.Handle | null },
  ) => {
    e.preventDefault();
    e.stopPropagation();
    const hasCustom = !!termLabels[opts.tabKey];
    const currentColor = termColors[opts.tabKey] ?? null;
    const otherExtras = extra.filter((x) => x.info.id !== opts.extraId);
    const items: MenuItem[] = [
      { id: "rename", label: t("重命名"), icon: <Pencil size={13} />, hint: t("双击"), onSelect: () => startRename(opts.tabKey) },
      { id: "reset-name", label: t("恢复默认名称"), icon: <Undo2 size={13} />, hidden: !hasCustom, onSelect: () => setTermLabel(opts.tabKey, "") },
      {
        id: "term-color",
        render: (close) => (
          <div className="flex items-center gap-2 px-2.5 py-1.5 text-[12px] text-muted">
            <span className="shrink-0">{t("标记颜色")}</span>
            <div className="ml-auto flex items-center gap-1.5">
              {TERM_COLOR_LIST.map((c) => {
                const active = currentColor === c.id;
                return (
                  <button
                    key={c.id ?? "none"}
                    type="button"
                    title={c.label}
                    aria-label={t("标记颜色：{label}", { label: c.label })}
                    aria-pressed={active}
                    onClick={() => {
                      setTermColor(opts.tabKey, c.id);
                      close();
                    }}
                    className={`flex h-4 w-4 items-center justify-center rounded-full border transition-transform hover:scale-110 ${active ? "ring-2 ring-accent ring-offset-1 ring-offset-panel" : ""} ${c.hex ? "border-transparent" : "border-line2 bg-panel text-faint"}`}
                    style={c.hex ? { background: c.hex } : undefined}
                  >
                    {active && <Check size={10} className={c.hex ? "text-white" : "text-fg"} strokeWidth={3} />}
                  </button>
                );
              })}
            </div>
          </div>
        ),
      },
      { separator: true },
      { id: "dup-term", label: t("新建同类终端"), icon: <Plus size={14} />, onSelect: () => void openTerminal(s.key, opts.targetShell ?? null) },
      {
        id: "clear-term",
        label: t("清屏"),
        icon: <Eraser size={13} />,
        disabled: !opts.targetHandle,
        onSelect: () => {
          if (opts.targetHandle) termhub.clearTerm(opts.targetHandle);
          if (!opts.isExtra) void clearLogs([s.key]);
        },
      },
      { separator: true },
      { id: "close-term", label: t("关闭终端"), icon: <X size={13} />, hidden: !opts.isExtra, onSelect: () => opts.extraId && void closeTerminal(opts.extraId) },
      {
        id: "close-others",
        label: t("关闭其它终端"),
        icon: <Trash2 size={13} />,
        hidden: otherExtras.length === 0,
        onSelect: () => otherExtras.forEach((x) => void closeTerminal(x.info.id)),
      },
    ];
    tabMenu.open({ x: e.clientX, y: e.clientY }, items);
  };

  return (
    <section aria-label={t("服务页")} data-testid="workspace" data-tab={tab} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-panel">
      <ServiceHeader env={env} s={s} />
      <ServiceFacts s={s} />
      <div role="tablist" aria-label={t("服务页标签")} data-testid="tabs" className="flex h-[34px] shrink-0 items-center gap-[18px] border-b border-line px-5 max-[1000px]:gap-3.5 max-[1000px]:px-4">
        <div ref={stripRef} className="flex h-[35px] min-w-0 shrink items-stretch gap-3.5 self-start overflow-x-auto overflow-y-hidden [scrollbar-width:none] max-[1000px]:gap-3 [&::-webkit-scrollbar]:hidden" data-testid="term-tabs">
          <button type="button" role="tab" aria-selected={tab === "logs"} data-tab="logs" onClick={() => setTab(s.key, "logs")} className={`${inStrip} ${tab === "logs" ? on : off}`}>{tr("日志{p0}", { p0: logN > 0 && <span className="ml-[5px] text-[11px] text-faint tnum" data-testid="log-count">{logN}</span> })}</button>
          {editingTab === ownTabKey ? (
            <span className={`${inStrip} ${onTerm && !shown ? on : off}`}>
              {ownColor && <span aria-hidden className="mr-1.5 h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: TERM_COLOR_HEX[ownColor] }} />}
              <TermRenameInput
                initial={ownDisplay}
                placeholder={ownTitle}
                onCommit={(v) => {
                  setTermLabel(ownTabKey, v === ownTitle ? "" : v);
                  setEditingTab(null);
                }}
                onCancel={() => setEditingTab(null)}
              />
            </span>
          ) : (
            <button
              type="button"
              role="tab"
              aria-selected={onTerm && !shown}
              data-tab="terminal"
              data-term-tab=""
              onClick={() => showTerm(s.key, "")}
              onDoubleClick={() => startRename(ownTabKey)}
              onContextMenu={(e) => openTabMenu(e, { tabKey: ownTabKey, isExtra: false, targetShell: shellId ?? plannedShell, targetHandle: handle })}
              title={t("运行这个服务的终端{p0}\n{p1}\n双击或右键可重命名", { p0: shellName ? ` · ${shellName}` : "", p1: cfg?.cwd ?? s.worktree })}
              className={`${inStrip} gap-1.5 ${onTerm && !shown ? on : off}`}
            >
              {ownColor && <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: TERM_COLOR_HEX[ownColor] }} />}
              <span className="max-w-[140px] truncate">{ownDisplay}</span>
            </button>
          )}
          {extra.map((term, i) => {
            const label = termLabels[term.info.id] || titles[i];
            const color = termColors[term.info.id];
            const h = termhub.getHandle(term.info.id) ?? null;
            return (
              <span
                key={term.info.id}
                onContextMenu={(e) => openTabMenu(e, { tabKey: term.info.id, isExtra: true, extraId: term.info.id, targetShell: term.info.shell, targetHandle: h })}
                className={`group/tab ${inStrip} gap-1.5 ${onTerm && shown === term ? on : off}`}
              >
                {color && <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: TERM_COLOR_HEX[color] }} />}
                {editingTab === term.info.id ? (
                  <TermRenameInput
                    initial={label}
                    placeholder={titles[i]}
                    onCommit={(v) => {
                      setTermLabel(term.info.id, v === titles[i] ? "" : v);
                      setEditingTab(null);
                    }}
                    onCancel={() => setEditingTab(null)}
                  />
                ) : (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={onTerm && shown === term}
                    data-term-tab={term.info.id}
                    title={t("{label} · {shell_name}\n{cwd}\n双击或右键可重命名", { label, shell_name: term.info.shell_name, cwd: term.info.cwd })}
                    onClick={() => showTerm(s.key, term.info.id)}
                    onDoubleClick={() => startRename(term.info.id)}
                    className="max-w-[140px] truncate outline-none"
                  >
                    {label}
                  </button>
                )}
                {editingTab !== term.info.id && (
                  <button
                    type="button"
                    aria-label={t("关闭 {label}", { label })}
                    title={t("关闭终端 ({mod}Shift+W)", { mod: platformInfo().mod })}
                    data-close-term={term.info.id}
                    onClick={() => void closeTerminal(term.info.id)}
                    className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-faint opacity-0 outline-none hover:bg-sel hover:text-fg focus-visible:opacity-100 group-hover/tab:opacity-100"
                  >
                    <X size={11} />
                  </button>
                )}
              </span>
            );
          })}
        </div>
        {tabMenu.node}
        <NewTerminal s={s} />
        <span aria-hidden className="h-4 w-px shrink-0 bg-line2" />
        <button type="button" role="tab" aria-selected={tab === "settings"} data-tab="settings" onClick={() => setTab(s.key, "settings")} className={`${strip} shrink-0 ${tab === "settings" ? on : off}`}>
          {t("设置")}
        </button>
        <span className="ml-auto flex shrink-0 items-center gap-0.5">
          {onTerm && (
            <>
              <Button variant="icon" aria-pressed={search.open} title={t("搜索输出")} data-kbd={`${platformInfo().mod}F`} aria-label={t("搜索输出")} onClick={search.toggle}>
                <Search size={14} />
              </Button>
              <Button variant="icon" disabled={!errs} why={t("没有错误行")} title={t("上一个错误")} aria-label={t("上一个错误")} onClick={() => shownHandle && termhub.jumpError(shownHandle, -1)}>
                <ArrowUp size={14} className={errs ? "text-err" : ""} />
              </Button>
              <Button variant="icon" disabled={!errs} why={t("没有错误行")} title={t("下一个错误")} aria-label={t("下一个错误")} onClick={() => shownHandle && termhub.jumpError(shownHandle, 1)}>
                <ArrowDown size={14} className={errs ? "text-err" : ""} />
              </Button>
              {errs > 0 && (
                <span data-testid="error-count" className="ml-0.5 rounded-full bg-[var(--err-bg)] px-1.5 font-mono text-[11px] text-err" title={t("{errs} 处错误", { errs })}>
                  {errs}
                </span>
              )}
            </>
          )}
          <Button
            variant="icon"
            data-testid="open-vars-btn"
            data-wrong-env={wrongEnv ? "true" : undefined}
            title={wrongEnv ? t("查看生效环境变量和实际请求（有请求发到了其它环境的同名服务）") : hasLinkWarn ? t("查看生效环境变量（存在未映射的关联服务提醒）") : t("查看生效环境变量")}
            aria-label={t("查看生效环境变量")}
            onClick={() => openVarsModal(s.key)}
            className="relative"
          >
            <SlidersHorizontal size={14} />
            {(hasLinkWarn || wrongEnv) && <span aria-hidden className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-[var(--warn)]" />}
          </Button>
          <MenuButton label={t("更多")} title={t("更多")} items={serviceMoreMenu(s)} className="flex h-7 w-7 items-center justify-center rounded-md text-muted hover:bg-sel hover:text-fg">
            <MoreHorizontal size={15} />
          </MenuButton>
        </span>
      </div>
      {onTerm && (s.status === "external" || blocked[s.key]) && <ExtBar env={env} s={s} />}
      {tab === "logs" && (
        <LogView
          keys={[s.key]}
          names={{ [s.key]: displayName(s, env.services) }}
          meta={{
            [s.key]: {
              key: s.key,
              name: displayName(s, env.services),
              envName: env.name,
              branch: s.branch,
              port: s.port,
              status: s.status,
              exitCode: s.exit_code,
              cmd: currentCommand(s),
              cwd: s.worktree,
            },
          }}
          onClear={() => logStore.clear(s.key)}
          footer={<ExitLine s={s} />}
        />
      )}
      {onTerm && (
        <>
          <TermHost
            handle={shownHandle}
            search={search}
            focusOnOpen={!!shown}
            envName={env.name}
            svc={s}
            svcName={displayName(s, env.services)}
            isOwn={!shown}
          />
          <StatusBar shell={shown ? shown.info.shell_name : shellName} cwd={shown ? shown.info.cwd : (cfg?.cwd ?? s.worktree)} cfg={cfg} onOpenVars={() => openVarsModal(s.key)}>
            {shown ? (
              <span className="ml-auto inline-flex shrink-0 items-center gap-1">
                <InfoTip text={SHELL_TIP()} />
              </span>
            ) : (
              s.env_stale && <StaleNote s={s} />
            )}
          </StatusBar>
        </>
      )}
      {tab === "settings" && <ServiceSettingsTab key={s.key} s={s} env={env} />}
    </section>
  );
}

/** The line under a finished run: when it ended, with what, and what that usually means. */
function ExitLine({ s }: { s: ServiceInfo }) {
  const now = useNow(1000);
  if (isActive(s.status) || s.exited_at_ms == null) return null;
  const crashed = s.status === "crashed";
  const last = logStore.lastError(s.key)?.text.trim() ?? "";
  const hint = !crashed ? "" : /EADDRINUSE|already in use|address already|占用/.test(last) ? t("端口被别的进程占着：结束它，或者给这个服务换一个端口。") : s.exit_code === 127 || /not found|不是内部或外部命令|ENOENT/.test(last) ? t("找不到要运行的命令：检查命令和依赖有没有装好。") : s.exit_code != null && s.exit_code !== 0 ? t("程序自己退出了：往上看最后几条错误。") : "";
  return (
    <div data-testid="exit-line" className={`flex shrink-0 items-center gap-2 border-t border-line px-5 py-1.5 text-[12px] ${crashed ? "bg-[var(--bad-bg)] text-err" : "text-muted"}`}>
      <span>{tr("进程已{p0}{p1} · {ago}", { p0: crashed ? t("崩溃") : t("停止"), p1: s.exit_code != null ? t("，退出码 {exit_code}", { exit_code: s.exit_code }) : "", ago: ago(s.exited_at_ms, now) })}</span>
      {hint && <span className="text-muted">· {hint}</span>}
    </div>
  );
}

/** The strip under the header: PID, running time, CPU / memory of the process tree; a crash says so with a fix button. */
function ServiceFacts({ s }: { s: ServiceInfo }) {
  const now = useNow(1000);
  const { setPortFix, blocked } = useStore();
  const crashed = s.status === "crashed";
  const err = crashed ? logStore.lastError(s.key)?.text.trim() || s.reason || "" : "";
  const portIssue = crashed && !!s.port && (!!blocked[s.key] || /EADDRINUSE|already in use|address already|占用/.test(err));
  return (
    <>
      {crashed && (
        <div role="alert" data-testid="crash-banner" className="mx-4 mt-1 flex items-center gap-2 rounded-md bg-[var(--bad-bg)] px-3 py-1.5 text-[12px] text-err">
          <TriangleAlert size={13} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate" data-tip={err || undefined}>
            {crashLine(s, now)}
            {err ? ` · ${err}` : ""}
          </span>
          {portIssue && (
            <Button className="!h-6" data-testid="banner-fix" onClick={() => setPortFix(s.key)}>
              {t("处理端口")}
            </Button>
          )}
        </div>
      )}
    </>
  );
}

/** The shell a new terminal gets: the one chosen in the settings while this machine has it, else the backend's default (the first found). */
function defaultShellId(shells: ShellList | null, settings: { default_shell?: string | null } | null): string | undefined {
  const list = shells?.shells ?? [];
  return settings?.default_shell && list.some((x) => x.id === settings.default_shell) ? settings.default_shell : (shells?.default ?? list[0]?.id);
}

/** 「＋」 opens an extra terminal with the default shell, 「⌄」 chooses the shell (only the ones this machine has). */
function NewTerminal({ s }: { s: ServiceInfo }) {
  const { openTerminal, shells, settings } = useStore();
  const list = shells?.shells ?? [];
  const current = defaultShellId(shells, settings);
  const items: MenuItem[] = [{ heading: t("新建终端") }, ...list.map((sh) => ({ id: `shell-${sh.id}`, label: sh.name, hint: sh.id === current ? t("默认") : undefined, onSelect: () => void openTerminal(s.key, sh.id) }))];
  return (
    <span className="flex shrink-0 items-center" data-testid="new-term">
      <button type="button" aria-label={t("新建终端")} title={t("新建终端 ({mod}Shift+`)", { mod: platformInfo().mod })} data-testid="new-term-btn" onClick={() => void openTerminal(s.key)} className="flex h-5 w-5 items-center justify-center rounded text-faint outline-none hover:bg-sel hover:text-fg focus-visible:outline-2 focus-visible:outline-pine">
        <Plus size={14} />
      </button>
      <MenuButton label={t("选择 Shell")} title={t("选择 Shell")} items={items} className="flex h-5 w-4 items-center justify-center rounded text-faint hover:bg-sel hover:text-fg" data-testid="new-term-menu">
        <ChevronDown size={12} />
      </MenuButton>
    </span>
  );
}

/** 「● 环境变量已变更，下次启动生效」: a click restarts the service (the shell is rebuilt with the new values). */
function StaleNote({ s }: { s: ServiceInfo }) {
  const { restartService, pending } = useStore();
  return (
    <button
      type="button"
      data-testid="env-stale"
      disabled={!!pending[s.key]}
      onClick={() => void restartService(s.key)}
      data-tip={t("环境变量改过了，这个终端还是旧值。点击重启以使用新值。")}
      className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-warn hover:underline"
    >
      <TriangleAlert size={12} /> {t("环境变量已变更，下次启动生效")}
    </button>
  );
}

/** The state of the service in words: 「未启动」「启动中」「运行中 00:12」「已停止」「已崩溃 (1)」. */
function StateChip({ s, op }: { s: ServiceInfo; op: PendingOp | undefined }) {
  const now = useNow(1000);
  const shown = shownStatus(s.status, op);
  const tone = shown.status === "crashed" ? "bad" : shown.status === "external" ? "ext" : shown.status === "running" ? "ok" : shown.status === "starting" || shown.status === "stopping" || shown.status === "restarting" ? "warn" : undefined;
  const running = s.status === "running" && !op && s.started_at_ms;
  const last = s.status === "crashed" ? logStore.lastError(s.key)?.text.trim() : undefined;
  const tip = s.status === "crashed" ? [s.reason, last, s.blocked_by ? t("{blocked_by} 在等它", { blocked_by: s.blocked_by }) : null].filter(Boolean).join("\n") || undefined : s.status === "starting" ? (s.reason ?? undefined) : undefined;
  return (
    <span className="chip" data-tone={tone} data-testid="state" data-status={shown.status} data-tip={tip}>
      {tone && <span className="dot" style={{ background: "currentColor", animation: tone === "warn" ? "dot-ping 1.2s infinite" : undefined }} />}
      <span>
        {running ? (
          <>{tr("运行中 {span}", { span: <span className="font-mono" data-testid="uptime">
              {shortUptime(s.started_at_ms!, now)}
            </span> })}</>
        ) : shown.status === "crashed" ? (
          s.exit_code != null ? t("已崩溃 ({exit_code})", { exit_code: s.exit_code }) : t("已崩溃")
        ) : shown.status === s.status ? (
          stateWord(s)
        ) : (
          shown.label
        )}
      </span>
    </span>
  );
}

/** The command the service runs ("▶ npm run dev -- --host", 「手动」 when typed by hand): a menu with 复制命令, 恢复默认命令, 设为固定启动命令. */
function CommandChip({ s }: { s: ServiceInfo }) {
  const { resetCommand, pinCommand, notify } = useStore();
  const cmd = currentCommand(s);
  const custom = s.custom_command != null;
  const items: MenuItem[] = [
    { heading: custom ? t("当前命令（你手动运行的）") : t("当前命令（Kovra 组装的）") },
    { id: "copy-cmd", label: t("复制命令"), icon: <Copy size={14} />, onSelect: async () => ((await copyText(cmd)) ? notify(t("已复制命令")) : undefined) },
    { separator: true },
    { id: "reset-cmd", label: t("恢复默认命令"), icon: <Undo2 size={14} />, disabled: !custom, why: t("现在用的就是默认命令"), tip: t("默认命令：{default_command}", { default_command: s.default_command }), onSelect: () => void resetCommand(s.key) },
    { id: "pin-cmd", label: t("设为该服务的固定启动命令"), icon: <Pin size={14} />, disabled: !custom, why: t("现在用的就是默认命令"), tip: t("保存到项目文件，以后每次都用这个命令启动。"), onSelect: () => void pinCommand(s.key) },
  ];
  return (
    <MenuButton
      label={t("当前命令")}
      title={t("当前命令：{cmd}{p1}", { cmd, p1: custom ? t("（你手动运行的）") : "" })}
      items={items}
      align="end"
      data-testid="command-chip"
      data-custom={custom ? "true" : undefined}
      className="flex h-[30px] min-w-[104px] max-w-[440px] shrink-[4] items-stretch overflow-hidden rounded-md border border-line2 bg-panel text-left font-mono text-[12px] hover:bg-hover focus-visible:outline-2 focus-visible:outline-pine"
    >
      <span className="flex min-w-0 flex-1 items-center gap-2 px-2.5">
        <Play size={10} fill="currentColor" className="shrink-0 text-pine" />
        <span className="min-w-0 truncate" data-testid="command-text">
          {shownCommand(s) || t("（没有命令）")}
        </span>
        {custom && <span className="shrink-0 rounded bg-accent-bg px-[5px] font-sans text-[11px] leading-[16px] text-pine">{t("手动")}</span>}
      </span>
      <span className="flex shrink-0 items-center border-l border-line2 px-2 text-muted">
        <ChevronDown size={13} />
      </span>
    </MenuButton>
  );
}

function ServiceHeader({ env, s }: { env: EnvironmentInfo; s: ServiceInfo }) {
  const { startService, stopService, restartService, pending, switching, openProcesses, takeOver } = useStore();
  const rows = sourceRows(env);
  const row = rows.find((r) => r.repo === s.repo);
  const op = pending[s.key];
  const act = isActive(s.status);
  const name = displayName(s, env.services);
  const whole = fullName(s, env.services);
  const wtKey = row?.path ? row.path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() : "";
  const switchingNow = !!row && (row.switching || (!!wtKey && !!switching[wtKey]));
  return (
    <div className={HEADER} data-testid="toolbar" data-kind="service">
      <div className="flex min-w-0 shrink items-center gap-1.5 text-[15px]" data-testid="crumb">
        <button type="button" data-testid="crumb-env" onClick={() => openProcesses()} title={t("回到进程表")} className="min-w-0 max-w-[160px] truncate text-faint hover:text-fg">
          {env.name}
        </button>
        <span className="text-faint">/</span>
        <h2 className="m-0 min-w-0 shrink-0 max-w-[170px] truncate text-[15px] font-semibold" title={whole} aria-label={whole} data-testid="svc-title">
          {name}
        </h2>
      </div>
      <StateChip s={s} op={op} />
      {row && (
        <span data-repo={row.repo} className="flex min-w-[96px] shrink-[2]">
          <BranchPicker env={env} row={row} busy={switchingNow} />
        </span>
      )}
      {s.port != null && (
        <span className="chip font-mono !gap-0 !px-0" data-testid="port-chip">
          <PortButton env={env} s={s} className="flex items-center gap-1 rounded-l-full py-0 pl-2.5 pr-1.5 hover:text-fg">
            <span className="font-sans max-[1000px]:hidden">{t("端口")}</span>
            {s.port}
            <UserPin s={s} />
            <PortClash env={env} s={s} />
          </PortButton>
          {s.url && s.status === "running" ? (
            <a href={s.url} data-testid="svc-url" onClick={(e) => (e.preventDefault(), void api.openUrl(s.url!))} className="flex items-center rounded-r-full border-l border-line2 py-0 pl-1.5 pr-2 hover:text-fg" title={t("在浏览器打开 {url}", { url: s.url })} aria-label={t("在浏览器打开 {url}", { url: s.url })}>
              <ExternalLink size={11} className="shrink-0" />
            </a>
          ) : (
            <span className="flex items-center border-l border-line2 py-0 pl-1.5 pr-2 text-faint" title={t("服务运行后可访问")} data-testid="svc-url-idle">
              <ExternalLink size={11} className="shrink-0" />
            </span>
          )}
        </span>
      )}
      <ElsewhereChip s={s} name={name} />
      <UsageChip s={s} />
      <AutoRestartChip s={s} />
      <span className="min-w-0 flex-1" />
      <CommandChip s={s} />
      {act && (
        <Button variant="icon" className="!h-[30px] !w-[30px] !border-line2" busy={op === "restarting"} disabled={!!s.error || (!!op && op !== "restarting")} why={s.error ? t("仓库不可用，无法重启") : undefined} title={t("重启（先 Ctrl+C，再打入当前命令）")} aria-label={t("重启 {name}", { name })} onClick={() => void restartService(s.key)}>
          <RotateCw size={14} />
        </Button>
      )}
      {s.status === "external" && s.external ? (
        <Button variant="primary" className="shrink-0 !h-[30px]" busy={op === "starting"} disabled={!!op} title={t("结束外部进程，再用当前命令在下面的终端里启动")} aria-label={t("接管 {name}", { name })} data-testid="header-takeover" onClick={() => void takeOver(s.key, s.external!)}>
          {t("接管")}
        </Button>
      ) : act ? (
        <Button variant="outline" className="shrink-0 !h-[30px]" busy={op === "stopping"} disabled={!!op && op !== "stopping"} title={t("停止（相当于在终端里按 Ctrl+C）")} aria-label={t("停止 {name}", { name })} onClick={() => void stopService(s.key)}>
          <Square size={11} fill="currentColor" /> {t("停止")}
        </Button>
      ) : (
        <Button variant="primary" className="shrink-0 !h-[30px]" busy={op === "starting"} disabled={!!s.error || (!!op && op !== "starting")} why={s.error ? t("仓库不可用，无法启动") : undefined} title={s.status === "crashed" ? t("重新启动（把当前命令打进终端）") : t("启动（把当前命令打进终端）")} aria-label={t("启动 {name}", { name })} onClick={() => void startService(s.key)}>
          <Play size={12} fill="currentColor" /> {t("启动")}
        </Button>
      )}
    </div>
  );
}

/** Number of errors marked in a terminal (kept current). */
function useErrors(h: termhub.Handle | null): number {
  const [n, setN] = useState(() => (h ? termhub.errorLines(h).length : 0));
  useEffect(() => {
    if (!h) return setN(0);
    const f = () => setN(termhub.errorLines(h).length);
    h.onChange.add(f);
    f();
    return () => void h.onChange.delete(f);
  }, [h]);
  return n;
}

/** The bar under the terminal (28 px): shell, directory and the variables that matter; what needs attention on the right. */
function StatusBar({ shell, cwd, cfg, onOpenVars, children }: { shell?: string; cwd: string; cfg?: EffectiveService | null; onOpenVars?: () => void; children?: React.ReactNode }) {
  const vars = (cfg?.env ?? []).filter((v) => v.source === "kovra" || v.source === "link").map((v) => `${v.name}=${v.value}`);
  return (
    <div data-testid="status-bar" className="flex h-7 shrink-0 items-center gap-4 border-t border-line bg-panel px-5 text-[12px] text-faint max-[1000px]:px-4">
      {shell && (
        <span className="shrink-0" data-testid="status-shell">
          {shell}
        </span>
      )}
      <span className="min-w-0 max-w-[40%] truncate" title={cwd} data-testid="status-cwd">
        {cwd}
      </span>
      {vars.length > 0 && (
        <button
          type="button"
          onClick={onOpenVars}
          className="min-w-0 flex-1 truncate text-left font-mono hover:text-fg"
          data-tip={t("{p0}\n\n点击查看全部生效环境变量", { p0: vars.join("\n") })}
          data-testid="status-vars"
        >
          {vars.join(" · ")}
        </button>
      )}
      {children}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// the terminal itself, with its search bar
// ---------------------------------------------------------------------------------------------

interface SearchState {
  open: boolean;
  toggle: () => void;
  close: () => void;
  show: () => void;
}

function useSearch(h: termhub.Handle | null): SearchState {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    termhub.hub.onSearchKey = (x) => {
      if (x === h) setOpen(true);
    };
    return () => {
      if (termhub.hub.onSearchKey) termhub.hub.onSearchKey = null;
    };
  }, [h]);
  // Ctrl+F anywhere on the page (not only with the focus in the terminal) opens the search of the terminal in front
  useEffect(() => {
    const f = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "f") return;
      if (document.querySelector('[role="dialog"]') || !document.querySelector('[data-testid="terminal"]')) return;
      e.preventDefault();
      setOpen(true);
    };
    window.addEventListener("keydown", f);
    return () => window.removeEventListener("keydown", f);
  }, []);
  return useMemo(() => ({ open, toggle: () => setOpen((o) => !o), close: () => setOpen(false), show: () => setOpen(true) }), [open]);
}

function TermRenameInput({ initial, placeholder, onCommit, onCancel }: { initial: string; placeholder: string; onCommit: (val: string) => void; onCancel: () => void }) {
  const [val, setVal] = useState(initial);
  const cancelled = useRef(false);
  return (
    <input
      autoFocus
      aria-label={t("重命名终端")}
      data-testid="term-rename-input"
      value={val}
      placeholder={placeholder}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setVal(e.target.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (isImeKey(e.nativeEvent)) return;
        if (e.key === "Enter") {
          e.preventDefault();
          onCommit(val);
        } else if (e.key === "Escape") {
          e.preventDefault();
          cancelled.current = true;
          onCancel();
        }
      }}
      onBlur={() => {
        if (!cancelled.current) onCommit(val);
      }}
      className="h-5 w-[108px] rounded border border-accent bg-panel px-1.5 text-[12px] text-fg outline-none placeholder:text-faint"
    />
  );
}

function TermHost({
  handle,
  search,
  focusOnOpen,
  envName,
  svc,
  svcName,
  isOwn,
}: {
  handle: termhub.Handle | null;
  search: SearchState;
  focusOnOpen: boolean;
  envName: string;
  svc: ServiceInfo;
  svcName: string;
  isOwn: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const { settings, notify, clearLogs } = useStore();
  const ctxMenu = useMenu(t("终端"));
  useEffect(() => {
    const el = box.current;
    if (!el || !handle) return;
    termhub.attach(handle, el);
    if (focusOnOpen) handle.term.focus();
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => termhub.refit(handle));
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf);
      termhub.detachAll(el);
    };
  }, [handle, focusOnOpen]);
  useEffect(() => {
    if (handle) termhub.refit(handle);
  }, [handle, settings?.terminal_font_size]);

  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!handle) return;
    const mod = platformInfo().mod;
    const sel = handle.term.getSelection();
    const items: MenuItem[] = [
      {
        id: "term-copy",
        label: t("复制"),
        icon: <Copy size={13} />,
        kbd: `${mod}C`,
        disabled: !sel,
        why: t("请先选中终端输出内容"),
        onSelect: async () => {
          if (await copyText(sel)) notify(t("已复制选中内容"));
          handle.term.clearSelection();
          handle.term.focus();
        },
      },
      {
        id: "term-paste",
        label: t("粘贴"),
        icon: <ClipboardPaste size={13} />,
        kbd: `${mod}V`,
        onSelect: async () => {
          const text = await readClipboardText();
          if (text == null) {
            notify(t("无法读取剪贴板，请按 {mod}V 粘贴", { mod }), "error");
          } else if (text) {
            handle.term.paste(text);
          }
          handle.term.focus();
        },
      },
      {
        id: "term-copy-ai",
        label: t("复制选中给 AI"),
        icon: <Sparkles size={13} className="text-accent" />,
        hidden: !sel,
        onSelect: async () => {
          const meta = [
            t("- 服务: `{svcName}`（{envName}）", { svcName, envName }),
            svc.branch ? t("- 分支: `{branch}`", { branch: svc.branch }) : null,
            svc.port != null ? t("- 端口: `{port}`", { port: svc.port }) : null,
            t("- 目录: `{cwd}`", { cwd: handle.cwd }),
          ]
            .filter(Boolean)
            .join("\n");
          const md = t("## 终端片段（{svcName}）\n\n{meta}\n\n```text\n{p2}\n```\n", { svcName, meta, p2: sel.trimEnd() });
          if (await copyText(md)) notify(t("已复制终端片段，可直接粘贴给 AI"));
          handle.term.focus();
        },
      },
      { separator: true },
      {
        id: "term-select-all",
        label: t("全选"),
        icon: <TextSelect size={13} />,
        onSelect: () => {
          handle.term.selectAll();
          handle.term.focus();
        },
      },
      {
        id: "term-copy-all",
        label: t("复制全部输出"),
        icon: <FileText size={13} />,
        onSelect: async () => {
          const text = termhub.allText(handle);
          if (await copyText(text)) notify(t("已复制 {p0} 行输出", { p0: text ? text.split("\n").length : 0 }));
          handle.term.focus();
        },
      },
      {
        id: "term-search",
        label: t("搜索输出"),
        icon: <Search size={13} />,
        kbd: `${mod}F`,
        onSelect: () => search.show(),
      },
      {
        id: "term-clear",
        label: t("清屏"),
        icon: <Eraser size={13} />,
        onSelect: () => {
          termhub.clearTerm(handle);
          if (isOwn) void clearLogs([svc.key]);
          handle.term.focus();
        },
      },
    ];
    ctxMenu.open({ x: e.clientX, y: e.clientY }, items);
  };

  return (
    <div className="relative min-h-0 flex-1 bg-[var(--term)]" onContextMenu={onContextMenu}>
      <div ref={box} data-testid="terminal" aria-label={t("终端")} className="absolute inset-0 overflow-hidden py-3 pl-[22px] pr-1.5" />
      {search.open && handle && <SearchBar h={handle} onClose={() => (search.close(), handle.term.focus())} />}
      {ctxMenu.node}
    </div>
  );
}

/** Colours of the matches the search marks: yellow on the light page, a darker yellow on the dark one. */
function matchColors() {
  return document.documentElement.dataset.theme === "dark"
    ? { matchBackground: "#5b4b1e", matchBorder: "#e2a93d", matchOverviewRuler: "#e2a93d", activeMatchBackground: "#7a6224", activeMatchBorder: "#f0c25f", activeMatchColorOverviewRuler: "#f0c25f" }
    : { matchBackground: "#ffe9a8", matchBorder: "#d9a520", matchOverviewRuler: "#d9a520", activeMatchBackground: "#ffcf5c", activeMatchBorder: "#b07d12", activeMatchColorOverviewRuler: "#b07d12" };
}

function SearchBar({ h, onClose }: { h: termhub.Handle; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [cs, setCs] = useState(false);
  const [re, setRe] = useState(false);
  const [res, setRes] = useState<{ index: number; count: number }>({ index: -1, count: 0 });
  const input = useRef<HTMLInputElement>(null);
  const opts = { caseSensitive: cs, regex: re, decorations: matchColors() };
  const broken = re && !termhub.validSearch(q, cs);
  /** Next / previous match. The add-on throws on an expression that is not valid (yet): it is not asked then. */
  const find = (dir: 1 | -1, incremental = false) => {
    if (!q || broken) {
      h.search.clearDecorations();
      setRes({ index: -1, count: 0 });
    } else if (dir > 0) h.search.findNext(q, { ...opts, incremental });
    else h.search.findPrevious(q, opts);
  };
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
    const d = h.search.onDidChangeResults((r) => setRes({ index: r.resultIndex, count: r.resultCount }));
    return () => {
      d.dispose();
      h.search.clearDecorations();
    };
  }, [h]);
  // (another terminal is another search: what was counted in the last one is not in this one)
  useEffect(() => {
    find(1, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [h, q, cs, re]);
  const bad = !!q && res.count === 0;
  const btn = "inline-flex h-6 w-6 items-center justify-center rounded text-muted hover:bg-sel hover:text-fg disabled:opacity-40";
  return (
    <div role="search" data-testid="term-search" className="absolute right-4 top-2 z-10 flex items-center gap-1 rounded-lg border border-line2 bg-panel px-1.5 py-1 font-sans text-[12px] text-fg shadow-[var(--shadow)]">
      <input
        ref={input}
        value={q}
        aria-label={t("搜索终端")}
        placeholder={t("搜索")}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (isImeKey(e.nativeEvent)) return;
          e.stopPropagation();
          if (e.key === "Enter") find(e.shiftKey ? -1 : 1);
          if (e.key === "Escape") onClose();
        }}
        className={`h-6 w-44 rounded border bg-subtle px-1.5 text-[13px] text-fg outline-none placeholder:text-faint ${bad ? "border-[var(--bad)]" : "border-line2 focus:border-pine"}`}
      />
      <span data-testid="search-count" className={`min-w-[44px] text-center text-[11px] ${broken ? "text-err" : "font-mono text-faint"}`}>
        {broken ? t("表达式无效") : q ? (res.count ? `${res.index + 1}/${res.count}` : t("无结果")) : ""}
      </span>
      <button type="button" aria-pressed={cs} aria-label={t("区分大小写")} title={t("区分大小写")} onClick={() => setCs((v) => !v)} className={`${btn} ${cs ? "!bg-accent-bg !text-pine" : ""}`}>
        <CaseSensitive size={15} />
      </button>
      <button type="button" aria-pressed={re} aria-label={t("正则表达式")} title={t("正则表达式")} onClick={() => setRe((v) => !v)} className={`${btn} ${re ? "!bg-accent-bg !text-pine" : ""}`}>
        <Regex size={15} />
      </button>
      <button type="button" aria-label={t("上一个")} title={t("上一个 (Shift+Enter)")} disabled={!res.count} onClick={() => find(-1)} className={btn}>
        <ChevronUp size={15} />
      </button>
      <button type="button" aria-label={t("下一个")} title={t("下一个 (Enter)")} disabled={!res.count} onClick={() => find(1)} className={btn}>
        <ChevronDown size={15} />
      </button>
      <button type="button" aria-label={t("关闭搜索")} title={t("关闭 (Esc)")} onClick={onClose} className={btn}>
        <X size={14} />
      </button>
    </div>
  );
}

