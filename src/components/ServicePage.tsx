import { ArrowDown, ArrowUp, CaseSensitive, Check, ChevronDown, ChevronUp, ClipboardPaste, Copy, Eraser,  FileText, Pencil, Plus, Regex,  Search, Sparkles,  TextSelect, Trash2, Undo2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { copyText, readClipboardText } from "../lib/clipboard";
import { platformInfo } from "../lib/format";
import { isImeKey } from "../lib/keys";
import { logStore } from "../lib/logmodel";
import { displayName, shellShort, termTitles } from "../lib/status";
import { useStore,  type ServiceTab, type TermColor } from "../lib/store";
import * as termhub from "../lib/termhub";
import { useEffective } from "../lib/useEffective";
import type { EnvironmentInfo, ServiceInfo, ShellList } from "../lib/types";
import { Button } from "./Button";
import { MenuButton, useMenu, type MenuItem } from "./Menu";
import { t } from "../lib/i18n";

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

/** The terminals of a service: its own (what it prints, live, and where to type) and the ones opened beside it. */
export function Terminals({ env, s }: { env: EnvironmentInfo; s: ServiceInfo }) {
  const { svcTerms, ensureServiceTerm, tabs, termTab, terms, showTerm, openTerminal, closeTerminal, clearLogs, termLabels, termColors, setTermLabel, setTermColor } = useStore();
  const [editingTab, setEditingTab] = useState<string | null>(null);
  const tabMenu = useMenu(t("终端标签"));
  const tab: ServiceTab = tabs[s.key] ?? "logs";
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
  const onTerm = tab === "terminal";
  const inStrip = "gi flex shrink-0 items-center px-0 outline-none";
  // the tab that is shown scrolls into view in a strip that is too narrow for them all
  const stripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    stripRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }, [shown?.info.id, extra.length, onTerm]);
  const on = "text-fg";
  const off = "text-muted hover:text-fg";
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
      <div role="tablist" aria-label={t("服务页标签")} data-testid="tabs" data-glide="line" className="flex h-[36px] shrink-0 items-center gap-[18px] border-b border-line px-6 max-[1000px]:gap-3.5 max-[1000px]:px-4">
        <div ref={stripRef} className="flex h-[36px] min-w-0 shrink items-stretch gap-3.5 self-start overflow-x-auto overflow-y-hidden [scrollbar-width:none] max-[1000px]:gap-3 [&::-webkit-scrollbar]:hidden" data-testid="term-tabs">
          {editingTab === ownTabKey ? (
            <span data-on={(onTerm && !shown) || undefined} className={`${inStrip} ${onTerm && !shown ? on : off}`}>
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
              data-on={(onTerm && !shown) || undefined}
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
                data-on={(onTerm && shown === term) || undefined}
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
        </span>
      </div>
      {onTerm && (
        <>
          <TermHost handle={shownHandle} search={search} focusOnOpen={!!shown} envName={env.name} svc={s} svcName={displayName(s, env.services)} isOwn={!shown} />
        </>
      )}
    </section>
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

