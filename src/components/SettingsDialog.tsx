import { Bot, Check, Copy, Database, Download, RefreshCw, ExternalLink, FolderOpen, GitBranch, Globe, Info, MessageCircle, SlidersHorizontal, SquareTerminal, Star, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { api } from "../lib/api";
import { CHANGE_KIND_LABEL, RELEASES, SITE_URL, markChangelogSeen } from "../lib/changelog";
import { AGENT_SNIPPET_EN, AGENT_SNIPPET_ZH, MCP_SETUP } from "../lib/agentsnippet";
import { copyText } from "../lib/clipboard";
import { ISSUES_URL, LICENSE_URL, REPO_URL, siteUrl } from "../lib/links";
import { platformInfo } from "../lib/format";
import { useGitUi } from "../lib/gitstore";
import { isMac } from "../lib/platform";
import { useStore, type SettingsTab } from "../lib/store";
import { TERM_FONT } from "../lib/termhub";
import type { AppInfo, Autostart, CliInfo, CloseBehavior } from "../lib/types";
import { Button, Spinner } from "./Button";
import { useUpdate } from "../lib/updates";
import { notesFor } from "../lib/updatecheck";
import { LogoTile } from "./Logo";
import { Modal, Segmented, Select, Toggle } from "./ui";
import { colon, lang, t, tr } from "../lib/i18n";

const TABS: { id: SettingsTab; label: string; icon: ReactNode }[] = [
  { id: "general", get label() { return t("通用"); }, icon: <SlidersHorizontal size={15} /> },
  { id: "terminal", get label() { return t("终端"); }, icon: <SquareTerminal size={15} /> },
  { id: "git", label: "Git", icon: <GitBranch size={15} /> },
  { id: "ai", get label() { return t("AI 工具"); }, icon: <Bot size={15} /> },
  { id: "data", get label() { return t("数据"); }, icon: <Database size={15} /> },
  { id: "about", get label() { return t("关于"); }, icon: <Info size={15} /> },
];

/**
 * Settings, drawn like the app itself: the sidebar (title, sections, the version at its foot) on the left; on the
 * right the section's title and, on a quiet canvas, its settings in grouped cards — every section the same way.
 * Every change is saved at once, so there is no 完成: Esc, ✕ or a click outside closes it.
 * 通用 (appearance, starting at login, closing the window), 终端, Git, AI 工具 (the `kovra` command line, MCP, a text for
 * AGENTS.md), 数据 (where Kovra keeps its files) and 关于.
 */
export function SettingsDialog() {
  const { settings, setSettingsOpen, settingsTab } = useStore();
  // an unknown section (an old link) opens 通用
  const [tab, setTab] = useState<SettingsTab>(TABS.some((it) => it.id === settingsTab) ? settingsTab : "general");
  const [info, setInfo] = useState<AppInfo | null>(null);
  useEffect(() => void api.appInfo().then(setInfo).catch(() => undefined), []);
  useEffect(() => {
    if (tab === "about") markChangelogSeen();
  }, [tab]);
  if (!settings) return null;
  const close = () => setSettingsOpen(false);
  const current = TABS.find((it) => it.id === tab)!;

  const onNavKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const i = TABS.findIndex((it) => it.id === tab);
    const next = TABS[(i + (e.key === "ArrowDown" ? 1 : TABS.length - 1)) % TABS.length].id;
    setTab(next);
    setTimeout(() => document.querySelector<HTMLElement>(`[data-settings-tab="${next}"]`)?.focus(), 0);
  };

  return (
    <Modal title={t("设置")} width={860} onClose={close} bare>
      <div className="settings-shell flex h-[580px] max-h-[calc(100vh-48px)] min-h-0">
        <aside className="flex w-[200px] shrink-0 flex-col border-r border-line bg-side px-2.5 pb-3 pt-4 max-[760px]:w-[150px]">
          <h2 className="m-0 px-2.5 pb-3 text-[15px] font-semibold tracking-[-0.01em]">{t("设置")}</h2>
          <nav role="tablist" aria-label={t("设置分区")} aria-orientation="vertical" onKeyDown={onNavKey} className="flex flex-col gap-px">
            {TABS.map((it) => (
              <button
                key={it.id}
                type="button"
                role="tab"
                id={`settings-tab-${it.id}`}
                aria-selected={tab === it.id}
                aria-controls="settings-panel"
                tabIndex={tab === it.id ? 0 : -1}
                data-settings-tab={it.id}
                onClick={() => setTab(it.id)}
                className={`flex h-8 items-center gap-2.5 rounded-md px-2.5 text-left text-[13px] outline-none transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus)] ${tab === it.id ? "bg-sel font-medium text-fg" : "text-muted hover:bg-hover hover:text-fg"}`}
              >
                <span className={`shrink-0 ${tab === it.id ? "text-fg" : ""}`}>{it.icon}</span>
                <span className="truncate">{it.label}</span>
              </button>
            ))}
          </nav>
          <div className="mt-auto flex items-center gap-2 px-2.5 text-[12px] text-faint">
            <LogoTile size={16} />
            <span className="truncate">Kovra {info?.version ?? ""}</span>
          </div>
        </aside>

        <section className="flex min-w-0 flex-1 flex-col bg-[var(--set-canvas)]">
          <header className="flex h-[56px] shrink-0 items-center gap-2 pl-8 pr-3">
            <h3 className="m-0 text-[16px] font-semibold tracking-[-0.01em]">{current.label}</h3>
            <button type="button" aria-label={t("关闭")} data-tip={t("关闭")} onClick={close} className="ml-auto grid h-8 w-8 place-items-center rounded-md text-muted hover:bg-hover hover:text-fg">
              <X size={16} />
            </button>
          </header>
          <div id="settings-panel" role="tabpanel" aria-labelledby={`settings-tab-${tab}`} className="min-h-0 flex-1 overflow-y-auto px-8 pb-8 pt-1" data-testid={`settings-${tab}`}>
            {tab === "general" && <General />}
            {tab === "terminal" && <Terminal />}
            {tab === "git" && <GitSection />}
            {tab === "ai" && <AiTools />}
            {tab === "data" && <Data info={info} />}
            {tab === "about" && <About info={info} />}
          </div>
        </section>
      </div>
    </Modal>
  );
}

function useCommit() {
  const { updateSettings, notify } = useStore();
  return async (patch: Parameters<typeof updateSettings>[0]) => {
    const e = await updateSettings(patch);
    if (e) notify(e, "error");
    return e;
  };
}

/** A group: a small title (and an action on its right) over a card whose rows are split by hairlines. */
function Group({ title, action, note, children, testid, flush }: { title?: ReactNode; action?: ReactNode; note?: ReactNode; children: ReactNode; testid?: string; flush?: boolean }) {
  return (
    <section className="mt-6 first:mt-0" data-testid={testid}>
      {(title || action) && (
        <div className="mb-2 flex min-h-6 items-center gap-2 px-1">
          {title && <h4 className="m-0 flex items-center gap-2 text-[12px] font-medium text-muted">{title}</h4>}
          {action && <div className="ml-auto flex items-center">{action}</div>}
        </div>
      )}
      {flush ? children : <div className="divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-[var(--set-card)]">{children}</div>}
      {note && <div className="mt-2 px-1 text-[12px] text-muted">{note}</div>}
    </section>
  );
}

/** A row of a group: the label and its explanation on the left, the control on the right. */
function Row({ label, desc, htmlFor, children, testid }: { label: ReactNode; desc?: ReactNode; htmlFor?: string; children?: ReactNode; testid?: string }) {
  return (
    <div className="flex min-h-[52px] items-center gap-4 px-4 py-2.5" data-testid={testid}>
      <div className="min-w-0 flex-1">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="block text-[13px] text-fg">
            {label}
          </label>
        ) : (
          <div className="text-[13px] text-fg">{label}</div>
        )}
        {desc && <div className="mt-0.5 text-[12px] leading-[1.5] text-muted">{desc}</div>}
      </div>
      {children != null && <div className="shrink-0">{children}</div>}
    </div>
  );
}

/** One choice of a group that is a radio group: the mark, the title and its explanation, the whole row clickable. */
function RadioRow({ checked, onSelect, title, desc }: { checked: boolean; onSelect: () => void; title: string; desc?: string }) {
  return (
    <button type="button" role="radio" aria-checked={checked} onClick={onSelect} className="flex w-full items-center gap-3 px-4 py-2.5 text-left outline-none transition-colors hover:bg-hover focus-visible:bg-hover">
      <span className={`flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full border transition-colors ${checked ? "border-accent bg-accent text-white" : "border-[var(--idle-bd)]"}`}>
        {checked && <Check size={11} strokeWidth={3.2} />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] text-fg">{title}</span>
        {desc && <span className="mt-0.5 block text-[12px] text-muted">{desc}</span>}
      </span>
    </button>
  );
}

function General() {
  const settings = useStore((s) => s.settings)!;
  const notify = useStore((s) => s.notify);
  const commit = useCommit();
  const [auto, setAuto] = useState<Autostart | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => void api.getAutostart().then(setAuto).catch(() => setAuto({ supported: false, enabled: false, hidden: false, other_exe: null })), []);

  const setStart = async (enabled: boolean, hidden: boolean) => {
    setBusy(true);
    try {
      setAuto(await api.setAutostart(enabled, hidden));
    } catch (e) {
      notify(t("开机自启没有改成：{e}", { e: String(e) }), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Group title={t("外观")}>
        <Row label={t("主题")}>
          <div className="w-[252px]">
            <Segmented value={settings.theme} onChange={(v) => void commit({ theme: v })} options={[{ value: "system", label: t("跟随系统") }, { value: "light", label: t("浅色") }, { value: "dark", label: t("深色") }]} />
          </div>
        </Row>
        {/* each language is named in itself, so it can be found whatever the interface shows; until one is picked
            (first run) the app starts in the system's language, which shows as chosen here */}
        <Row label={t("语言")} testid="settings-language">
          <div className="w-[168px]">
            <Segmented value={lang()} onChange={(v) => void commit({ language: v })} options={[{ value: "zh", label: "中文" }, { value: "en", label: "English" }]} />
          </div>
        </Row>
      </Group>

      <Group
        title={t("启动§设置")}
        testid="settings-startup"
        note={
          <>
            {auto && !auto.supported && <span>{t("这个系统上暂不支持开机自启。")}</span>}
            {auto?.other_exe && (
              <span className="text-warn" data-testid="autostart-other">
                {tr("现在登记的是另一个 Kovra（{other_exe}）。关掉再打开开机自启，就会换成这一个。", { other_exe: auto.other_exe })}
              </span>
            )}
          </>
        }
      >
        <Row label={t("开机自启")} desc={t("登录 {label} 后自动打开 Kovra", { label: platformInfo().label })}>
          <Toggle checked={!!auto?.enabled} onChange={(v) => !busy && auto?.supported && void setStart(v, v && !!auto?.hidden)} label={t("开机自启")} />
        </Row>
        {auto?.enabled && (
          <Row label={t("启动后只留在托盘")} desc={t("开机时不弹出窗口，点托盘图标再打开")}>
            <Toggle checked={auto.hidden} onChange={(v) => !busy && void setStart(true, v)} label={t("启动后只留在托盘")} />
          </Row>
        )}
        <Row label={t("自动检查更新")} desc={t("启动后在后台检查，有新版本时提醒你")}>
          <Toggle checked={settings.auto_check_updates} onChange={(v) => void commit({ auto_check_updates: v })} label={t("自动检查更新")} />
        </Row>
      </Group>

      <Group title={t("关闭窗口时")}>
        <div role="radiogroup" aria-label={t("关闭窗口时")} className="divide-y divide-line">
          {(
            [
              ["ask", t("先询问我"), t("关闭窗口时弹出确认，可在对话框里记住选择")],
              ["minimize_to_tray", t("最小化到托盘"), t("窗口收起，服务继续在后台运行")],
              ["stop_and_exit", t("直接退出"), t("停止所有环境的服务后退出")],
            ] as [CloseBehavior, string, string][]
          ).map(([v, title, d]) => (
            <RadioRow key={v} checked={settings.close_behavior === v} onSelect={() => void commit({ close_behavior: v })} title={title} desc={d} />
          ))}
        </div>
      </Group>
    </>
  );
}

function Terminal() {
  const { settings, shells } = useStore();
  const commit = useCommit();
  // the size under the pointer in the open list (the preview follows it before anything is chosen)
  const [peek, setPeek] = useState<number | null>(null);
  useEffect(() => {
    if (!shells) void api.listShells().then((s) => useStore.setState({ shells: s })).catch(() => undefined);
  }, [shells]);
  if (!settings) return null;
  const list = shells?.shells ?? [];
  const shellNow = settings.default_shell && list.some((s) => s.id === settings.default_shell) ? settings.default_shell : (shells?.default ?? "");
  return (
    <>
      <Group title={t("终端")}>
        <Row label={t("字体大小")} htmlFor="term-font">
          <div className="w-[120px]">
            <Select
              id="term-font"
              aria-label={t("终端字体大小")}
              value={String(settings.terminal_font_size)}
              onChange={(v) => void commit({ terminal_font_size: Number(v) })}
              onActive={(v) => setPeek(v == null ? null : Number(v))}
              options={[12, 13, 14, 15, 16, 17, 18].map((n) => ({ value: String(n), label: `${n} px` }))}
            />
          </div>
        </Row>
        <Row label={t("默认 shell")} desc={t("新开终端时使用")} htmlFor="default-shell">
          <div className="w-[200px]">
            <Select
              id="default-shell"
              aria-label={t("默认 shell")}
              value={shellNow}
              loading={!shells}
              disabled={list.length === 0}
              onChange={(v) => void commit({ default_shell: v })}
              options={list.map((s) => ({ value: s.id, label: s.name }))}
            />
          </div>
        </Row>
      </Group>
      <Group title={t("预览")} flush>
        <TermPreview size={peek ?? settings.terminal_font_size} shell={shellNow} />
      </Group>
    </>
  );
}

function GitSection() {
  const syntax = useGitUi((s) => s.syntax);
  const setPrefs = useGitUi((s) => s.setPrefs);
  return (
    <Group title={t("差异与文件")}>
      <Row label={t("语法高亮")} desc={t("按文件类型着色（超过 1 MB 的文件不着色）")}>
        <Toggle checked={syntax} onChange={(v) => setPrefs({ syntax: v })} label={t("语法高亮")} />
      </Row>
    </Group>
  );
}

/** 复制, which says 已复制 for 1.5 s once the text is on the clipboard. */
function CopyButton({ text, label, testid }: { text: string; label: string; testid?: string }) {
  const notify = useStore((s) => s.notify);
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const id = setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(id);
  }, [done]);
  return (
    <Button
      aria-label={label}
      data-testid={testid}
      data-copied={done || undefined}
      className="h-6 px-2 text-[12px]"
      onClick={async () => {
        if (await copyText(text)) setDone(true);
        else notify(t("没能写入剪贴板"), "error");
      }}
    >
      {done ? <Check size={13} className="text-ok" /> : <Copy size={13} />}
      {done ? t("已复制") : t("复制")}
    </Button>
  );
}

/** Code to copy as it is: mono, selectable, wrapped. */
function CodeBlock({ children, testid, tall }: { children: string; testid?: string; tall?: boolean }) {
  return (
    <pre data-testid={testid} className={`m-0 overflow-auto whitespace-pre-wrap rounded-md border border-line bg-subtle px-3 py-2 font-mono text-[12px] leading-[1.6] text-fg [overflow-wrap:anywhere] ${tall ? "max-h-[300px]" : ""}`}>
      {children}
    </pre>
  );
}

/**
 * AI 工具: the `kovra` command line (where it is, whether a new terminal finds it) and the local API it talks to, how AI
 * coding tools start it as an MCP server, and a text for a repository's AGENTS.md / CLAUDE.md. Facts only; the one thing it
 * changes is the user's Path, and only when asked (「加入 PATH」, what the installer does).
 */
function AiTools() {
  const notify = useStore((s) => s.notify);
  const [cli, setCli] = useState<CliInfo | null>(null);
  useEffect(() => void api.cliInfo().then(setCli).catch(() => setCli({ path: null, on_path: false, api_port: null })), []);
  const [adding, setAdding] = useState(false);
  // what the installer does, for an install whose Path entry was removed: only this folder is added, nothing else changes
  const addToPath = async () => {
    setAdding(true);
    try {
      setCli(await api.cliAddToPath());
      notify(t("已加入 PATH：重新打开终端或 AI 编程工具后生效"), "info");
    } catch (e) {
      notify(String(e), "error");
    } finally {
      setAdding(false);
    }
  };
  const isEn = lang() === "en";
  // a document for the user's repository, in the interface language: not run through t()
  const snippet = isEn ? AGENT_SNIPPET_EN : AGENT_SNIPPET_ZH;
  const open = (url: string) => void api.openUrl(url).catch((e) => notify(String(e), "error"));
  const fact = "grid grid-cols-[112px_1fr] gap-3 px-4 py-2.5 text-[12.5px]";
  return (
    <>
      <Group
        testid="ai-cli"
        title={t("命令行")}
        action={
          <button type="button" onClick={() => open(siteUrl("/docs/ai-agents/", isEn))} className="inline-flex items-center gap-1 rounded px-1 text-[12px] text-muted hover:text-fg" data-testid="ai-docs">
            {t("完整用法")}
            <ExternalLink size={11} />
          </button>
        }
        note={t("kovra status、kovra restart <服务> --wait、kovra logs <服务> --errors：在工作树目录里运行，看到的就是这个环境")}
      >
        <div className={fact} data-testid="ai-cli-path" data-installed={cli ? String(!!cli.path) : undefined}>
          <span className="font-mono text-muted">kovra</span>
          <span className="min-w-0">
            {!cli ? (
              "…"
            ) : cli.path ? (
              <>
                <span className="text-fg">{t("已安装")}</span>
                <code className="mt-0.5 block truncate font-mono text-[12px] text-faint" title={cli.path}>
                  {cli.path}
                </code>
                <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-muted" data-testid="ai-cli-onpath" data-on-path={String(cli.on_path)}>
                  {cli.on_path ? t("已加入 PATH，新打开的终端里可以直接运行 kovra") : t("不在 PATH 中，可以用上面的完整路径运行")}
                  {!cli.on_path && (
                    <Button onClick={() => void addToPath()} busy={adding} data-testid="ai-cli-addpath">
                      {t("加入 PATH")}
                    </Button>
                  )}
                </span>
              </>
            ) : (
              <span className="text-muted">{isMac ? t("macOS 版暂时还没有附带命令行") : t("这个版本没有附带命令行（开发版）")}</span>
            )}
          </span>
        </div>
        <div className={fact} data-testid="ai-api">
          <span className="text-muted">{t("本地接口")}</span>
          <span className="min-w-0">{!cli ? "…" : cli.api_port != null ? t("运行中 · 127.0.0.1:{port}", { port: cli.api_port }) : <span className="text-muted">{t("没有启动")}</span>}</span>
        </div>
      </Group>

      <Group testid="ai-mcp" title={t("接入 AI 编程工具")} note={cli && !cli.path ? <span data-testid="ai-mcp-needs-cli">{t("需要先安装带命令行的 Kovra")}</span> : undefined}>
        <p className="m-0 px-4 py-3 text-[12.5px] leading-[1.55] text-muted">{t("Kovra 以 MCP 服务器的方式提供同样的能力；在你用的工具里运行下面的命令")}</p>
        {MCP_SETUP.map((m) => (
          <div key={m.id} className="px-4 py-3" data-testid={`mcp-${m.id}`}>
            <div className="mb-2 flex min-h-6 items-center gap-2">
              <span className="text-[13px] text-fg">{m.name}</span>
              {m.file && <span className="truncate text-[12px] text-muted">{t("写入 {file}", { file: m.file })}</span>}
              <span className="ml-auto shrink-0">
                <CopyButton text={m.code} label={t("复制 {name}", { name: m.name })} testid={`copy-${m.id}`} />
              </span>
            </div>
            <CodeBlock>{m.code}</CodeBlock>
          </div>
        ))}
      </Group>

      <Group testid="ai-snippet" title={t("给 agent 的说明")}>
        <div className="px-4 py-3">
          <div className="mb-2 flex items-start gap-3">
            <p className="m-0 min-w-0 flex-1 text-[12.5px] leading-[1.55] text-muted">{t("把这段话放进仓库的 AGENTS.md 或 CLAUDE.md，agent 就知道服务由 Kovra 管理。Kovra 不会自己改你的仓库。")}</p>
            <span className="shrink-0">
              <CopyButton text={snippet} label={t("复制说明")} testid="copy-snippet" />
            </span>
          </div>
          <CodeBlock testid="agent-snippet" tall>
            {snippet}
          </CodeBlock>
        </div>
      </Group>
    </>
  );
}

function PathRow({ label, desc, path, onOpen, testid }: { label: string; desc?: string; path: string | undefined; onOpen: () => void; testid: string }) {
  return (
    <Row
      testid={testid}
      label={label}
      desc={
        <>
          {desc && <span className="block">{desc}</span>}
          <code className="mt-0.5 block truncate font-mono text-[12px] text-faint" title={path}>
            {path ?? t("正在读取…")}
          </code>
        </>
      }
    >
      <Button disabled={!path} onClick={onOpen} aria-label={t("打开{label}", { label })}>
        <FolderOpen size={14} />
        {t("打开")}
      </Button>
    </Row>
  );
}

function Data({ info }: { info: AppInfo | null }) {
  const notify = useStore((s) => s.notify);
  const open = (p: string | undefined) => p && void api.openIn("explorer", [p]).catch((e) => notify(String(e), "error"));
  return (
    <Group title={t("数据位置")} note={t("所有数据只保存在这台电脑上。")}>
      <PathRow testid="data-dir" label={t("数据目录")} desc={t("所有数据的根目录，备份或迁移时复制整个目录即可")} path={info?.data_dir} onOpen={() => open(info?.data_dir)} />
      <PathRow testid="data-projects" label={t("项目文件")} path={info?.projects_dir} onOpen={() => open(info?.projects_dir)} />
      <PathRow testid="data-logs" label={t("服务日志")} path={info?.logs_dir} onOpen={() => open(info?.logs_dir)} />
      <PathRow testid="data-settings" label={t("设置文件")} path={info?.settings_file} onOpen={() => info && void api.reveal(info.settings_file).catch((e) => notify(String(e), "error"))} />
    </Group>
  );
}

/** GitHub's mark (lucide has no brand icons). */
function GitHubMark() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden className="shrink-0">
                <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
              </svg>
  );
}

/** Under the version: check for updates, and what the check said (a new version has its own card below). */
/**
 * 检查更新 as a button, first in the row under the version (the way desktop apps put it): the button itself says where
 * the check is — 正在检查…, 已是最新版本 (click checks again), 更新到 v{version} once a newer one is found (primary;
 * click downloads and installs), its progress, or 重试 after an error (the message shows under the row).
 */
function UpdateButton() {
  const { phase, info, percent, failed, check, install } = useUpdate();
  const ver = info?.version ?? "";
  let el: ReactNode;
  if (phase === "checking")
    el = (
      <Button disabled data-testid="update-checking">
        <Spinner size={13} />
        {t("正在检查…")}
      </Button>
    );
  else if (phase === "uptodate")
    el = (
      <Button onClick={() => void check()} data-testid="update-uptodate" data-tip={t("再次检查")}>
        <Check size={14} className="text-ok" />
        {t("已是最新版本")}
      </Button>
    );
  else if (phase === "available")
    el = (
      <Button variant="primary" onClick={() => void install()} data-testid="update-install">
        <Download size={14} />
        {t("更新到 v{version}", { version: ver })}
      </Button>
    );
  else if (phase === "downloading")
    el = (
      <Button variant="primary" disabled data-testid="update-downloading">
        <Spinner size={13} />
        {percent == null ? t("正在下载…") : t("正在下载 {percent}%", { percent })}
      </Button>
    );
  else if (phase === "installing")
    el = (
      <Button variant="primary" disabled data-testid="update-installing-btn">
        <Spinner size={13} />
        {t("正在安装…")}
      </Button>
    );
  else if (phase === "error")
    el = (
      <Button variant={failed === "install" ? "primary" : undefined} onClick={() => void (failed === "install" ? install() : check())} data-testid="update-retry">
        <RefreshCw size={14} />
        {t("重试")}
      </Button>
    );
  else
    el = (
      <Button onClick={() => void check()} data-testid="update-check">
        <RefreshCw size={14} />
        {t("检查更新")}
      </Button>
    );
  return (
    <span className="contents" data-testid="update-status" data-phase={phase}>
      {el}
    </span>
  );
}

/** A check that failed: the short reason, under the buttons (重试 is the button itself). */
function UpdateCheckError() {
  const { phase, failed, error } = useUpdate();
  if (phase !== "error" || failed !== "check") return null;
  return (
    <p className="m-0 mt-2.5 text-[12px] text-err" data-testid="update-error">
      {error}
    </p>
  );
}

/**
 * A newer version: what is in it (the feed's notes in the interface language, or a link to the changelog when the feed has
 * none, so the card is never an empty box), and only once 更新 was clicked the progress, then the installer taking over.
 */
function UpdateCard() {
  const { phase, info, percent, error, failed } = useUpdate();
  const notify = useStore((s) => s.notify);
  if (!info || phase === "checking" || phase === "uptodate" || phase === "idle" || (phase === "error" && failed !== "install")) return null;
  const isEn = lang() === "en";
  const notes = notesFor(info.notes, isEn);
  const openChangelog = () => void api.openUrl(siteUrl("/changelog/", isEn)).catch((e) => notify(String(e), "error"));
  return (
    <div className="mb-6">
      <Group title={t("发现新版本 v{version}", { version: info.version })} testid="update-card">
        <div className="px-4 py-3">
          {notes ? (
            <div className="overflow-y-auto whitespace-pre-wrap text-[12.5px] leading-[1.55] text-fg" style={{ maxHeight: "calc(6 * 1.55em)" }} data-testid="update-notes">
              {notes}
            </div>
          ) : (
            <button type="button" onClick={openChangelog} className="inline-flex items-center gap-1 rounded text-[12.5px] text-muted hover:text-fg" data-testid="update-notes-link">
              {t("查看这一版的更新内容")}
              <ExternalLink size={12} />
            </button>
          )}
          {phase === "downloading" && (
            <div className="mt-3" data-testid="update-progress" data-percent={percent ?? ""}>
              <div className="h-1 overflow-hidden rounded-full bg-hover" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}>
                <div className="h-full rounded-full bg-accent transition-[width] duration-150" style={{ width: `${percent ?? 0}%` }} />
              </div>
            </div>
          )}
          {phase === "installing" && (
            <div className="mt-3 inline-flex items-center gap-1.5 text-[12.5px] text-muted" data-testid="update-installing">
              <Spinner size={13} />
              {t("正在安装，Kovra 将重新启动…")}
            </div>
          )}
          {phase === "error" && (
            <div className="mt-3 text-[12px] text-err" data-testid="update-error">
              {error}
            </div>
          )}
        </div>
      </Group>
    </div>
  );
}

/**
 * 关于: who Kovra is (the mark, the name, what it is for, the version) and where to find it, then what changed in this
 * version and the runtime for a bug report, in the same grouped cards as every other section.
 */
function About({ info }: { info: AppInfo | null }) {
  const notify = useStore((s) => s.notify);
  const isEn = lang() === "en";
  const latest = RELEASES[0];
  const webviewLabel = platformInfo().label === "Windows" ? "WebView2" : "WebView";
  const diag = info
    ? [`Kovra ${info.version}`, t("系统：{os}", { os: info.os }), `${webviewLabel}${colon()}${info.webview ?? t("未知")}`, t("程序：{exe}", { exe: info.exe }), t("数据目录：{data_dir}", { data_dir: info.data_dir })].join("\n")
    : "";
  const open = (url: string) => void api.openUrl(url).catch((e) => notify(String(e), "error"));
  const env: [string, ReactNode][] = [
    [t("系统"), info?.os ?? "…"],
    [t("程序位置"), <span className="font-mono" title={info?.exe}>{info?.exe ?? "…"}</span>],
  ];
  const kindCls = (k: string) => (k === "new" ? "bg-accent-bg2 text-accent" : k === "fixed" ? "bg-[var(--ok-bg)] text-ok" : "bg-hover text-muted");
  return (
    <>
      {/* identity */}
      <div className="flex flex-col items-center pb-7 pt-1 text-center">
        <div className="rounded-[18px] shadow-[0_10px_28px_-12px_rgba(0,0,0,0.45)]">
          <LogoTile size={72} />
        </div>
        <h2 className="m-0 mt-4 text-[22px] font-semibold tracking-[-0.02em]">Kovra</h2>
        <p className="m-0 mt-1 text-[13px] text-muted">{t("为并行开发准备的本地进程管理器")}</p>
        <div className="mt-3 flex items-center gap-2 text-[12px] text-muted" data-testid="about-version">
          <span className="rounded-full border border-line bg-[var(--set-card)] px-2.5 py-0.5 font-mono text-fg">v{info?.version ?? "…"}</span>
          <span className="tnum text-faint">{latest.date}</span>
        </div>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          <UpdateButton />
          <Button onClick={() => open(siteUrl("/", isEn))} data-testid="about-website">
            <Globe size={14} />
            {t("官方网站")}
          </Button>
          <Button onClick={() => open(ISSUES_URL)} data-testid="about-feedback">
            <MessageCircle size={14} />
            {t("反馈问题")}
          </Button>
        </div>
        <UpdateCheckError />
      </div>

      <UpdateCard />

      {/* a sincere ask for a Star, always there: its button is also the way to the source */}
        <div className="mb-6 flex items-center gap-2.5 rounded-[10px] border py-2.5 pl-3.5 pr-2.5" style={{ background: "var(--warn-bg)", borderColor: "var(--warn-bd)" }} data-testid="about-star">
          <Star size={17} className="shrink-0" style={{ color: "var(--warn-solid)", fill: "var(--warn-solid)" }} />
          <span className="min-w-0 flex-1 text-[13px] leading-[1.5] text-fg [text-wrap:balance]">{t("Kovra 对你有帮助的话，欢迎到 GitHub 点个 Star 支持一下")}</span>
          <Button onClick={() => open(REPO_URL)} data-testid="about-source">
            <GitHubMark />
            {t("去点 Star")}
          </Button>
        </div>

      {/* what is new in this version */}
      <Group
        testid="changelog"
        title={
          <>
            {t("近期更新")}
            <span className="font-mono text-fg">v{latest.version}</span>
            <span className="rounded-[4px] bg-accent-bg2 px-1.5 text-[11px] leading-[17px] text-accent">{t("最新")}</span>
          </>
        }
        action={
          SITE_URL && (
            <button type="button" onClick={() => open(siteUrl("/changelog/", isEn))} className="inline-flex items-center gap-1 rounded px-1 text-[12px] text-muted hover:text-fg" data-testid="changelog-all">
              {t("完整更新日志")}
              <ExternalLink size={11} />
            </button>
          )
        }
      >
        {latest.changes.slice(0, 4).map((c) => (
          <div key={c.text} className="flex items-start gap-2.5 px-4 py-2.5 text-[13px] leading-[1.55]" data-kind={c.kind}>
            <span className={`mt-[1px] shrink-0 rounded-[4px] px-1.5 text-[11px] leading-[18px] ${kindCls(c.kind)}`}>{CHANGE_KIND_LABEL[c.kind]}</span>
            <span className="min-w-0 text-fg">{t(c.text)}</span>
          </div>
        ))}
      </Group>

      {/* the runtime, for a bug report */}
      <Group
        testid="about-env"
        title={t("运行环境")}
        action={
          <button
            type="button"
            disabled={!info}
            data-testid="copy-diag"
            aria-label={t("复制诊断信息")}
            className="inline-flex items-center gap-1 rounded px-1 text-[12px] text-muted hover:text-fg disabled:opacity-50"
            onClick={async () => {
              const ok = await copyText(diag);
              notify(ok ? t("诊断信息已复制，可以直接贴进问题反馈") : t("没能写入剪贴板"), ok ? "info" : "error");
            }}
          >
            <Copy size={12} />
            {t("复制诊断信息")}
          </button>
        }
      >
        {env.map(([k, v]) => (
          <div key={k} className="grid grid-cols-[112px_1fr] gap-3 px-4 py-2.5 text-[12.5px]">
            <span className="text-muted">{k}</span>
            <span className="min-w-0 truncate">{v}</span>
          </div>
        ))}
      </Group>

      <footer className="pt-6 text-center text-[11.5px] text-faint">
        <button type="button" onClick={() => open(LICENSE_URL)} className="text-faint underline-offset-2 hover:text-fg hover:underline">
          {t("MIT 开源许可")}
        </button>
        <span aria-hidden> · </span>
        <span>© 2026 Bersulang</span>
      </footer>
    </>
  );
}

/**
 * A small terminal at `size`: the title bar, the prompt of the default shell, a run with its marker, a dev server's start-up
 * and an error line, in the terminal's own font, line height and colours (the same tokens as the real one).
 */
function TermPreview({ size, shell }: { size: number; shell: string }) {
  const c = (n: number) => ({ color: `var(--ansi-${n})` });
  const dim = { color: "var(--ansi-8)" };
  const bash = shell === "git-bash";
  const Line = ({ children, style, className = "" }: { children: ReactNode; style?: React.CSSProperties; className?: string }) => (
    <div className={`overflow-hidden text-ellipsis whitespace-pre pl-[22px] pr-3 ${className}`} style={style}>
      {children}
    </div>
  );
  return (
    <div className="overflow-hidden rounded-[10px] border border-line" data-testid="term-font-preview" data-size={size} aria-hidden>
      <div className="flex h-7 items-center gap-1.5 border-b border-line bg-subtle px-2.5 text-[12px] text-muted">
        <SquareTerminal size={13} className="shrink-0" />
        <span>{bash ? "bash" : "pwsh"}</span>
        <span className="text-faint">· web</span>
        <span className="flex-1" />
        <span className="font-mono text-faint">{size} px</span>
      </div>
      <div className="whitespace-pre py-2" style={{ background: "var(--term)", color: "var(--term-text)", fontFamily: TERM_FONT, fontSize: size, lineHeight: 1.25 }}>
        {bash ? (
          <>
            <Line>
              <span style={c(2)}>you@dev</span> <span style={c(5)}>UCRT64</span> <span style={c(3)}>~/code/web</span> <span style={c(6)}>(main)</span>
            </Line>
            <Line>$ npm run dev</Line>
          </>
        ) : (
          <Line>
            <span style={c(2)}>PS C:\code\web&gt;</span> npm run dev
          </Line>
        )}
        {/* the marker of a run, as the terminal draws it */}
        <div className="relative mx-0 my-1 flex items-center pl-[22px] pr-3">
          <span className="absolute left-[8px] h-[7px] w-[7px] rounded-full" style={{ background: "var(--ansi-2)" }} />
          <span className="h-px flex-1 bg-[var(--line)]" />
          <span className="ml-2 font-sans text-[11px] text-faint">14:51</span>
        </div>
        <Line>
          {"  "}
          <span style={{ ...c(2), fontWeight: 700 }}>VITE</span> <span style={c(2)}>v5.4.2</span> <span style={dim}>ready in</span> <b>368</b> <span style={dim}>ms</span>
        </Line>
        <Line> </Line>
        <Line>
          {"  "}
          <span style={c(2)}>➜</span> <b>Local</b>:{"   "}
          <span style={c(6)}>
            http://localhost:<b>5173</b>/
          </span>
        </Line>
        <Line style={dim}>
          {"  "}➜ <b>Network</b>: use --host to expose
        </Line>
        <Line>
          <span style={dim}>14:51:08</span> <span style={{ ...c(6), fontWeight: 700 }}>[vite]</span> <span style={c(2)}>hmr update</span> <span style={dim}>{t("/src/views/订单列表.vue")}</span>
        </Line>
        <Line className="py-px" style={{ background: "var(--bad-bg)" }}>
          <span style={dim}>14:51:12</span> <span style={{ ...c(1), fontWeight: 700 }}>[vite]</span> <span style={c(1)}>{t("Internal server error: 找不到模块 \"@/api/pay\"")}</span>
        </Line>
      </div>
    </div>
  );
}
