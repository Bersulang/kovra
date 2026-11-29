import { Cpu, GitBranch, Plus, ScrollText, Settings as Cog, Workflow } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { changelogUnseen } from "../lib/changelog";
import { extBadge } from "../lib/external";
import { keys } from "../lib/format";
import { groupErrors } from "../lib/logai";
import { logStore } from "../lib/logmodel";
import { branchSummary } from "../lib/project";
import { ENV_STATUS_LABEL, envMeta, envTone } from "../lib/status";
import { useStore } from "../lib/store";
import { useUpdate } from "../lib/updates";
import type { EnvironmentInfo } from "../lib/types";
import { Dot } from "./Dot";
import { contextProps, useMenu } from "./Menu";
import { envMenu, promptRenameEnv } from "./menus";
import { Skeleton } from "./ui";
import { t } from "../lib/i18n";
import { isMac } from "../lib/platform";
import { ProjectMenu, dragProps } from "./TitleBar";

const KBD = "ml-auto shrink-0 rounded-[4px] border border-line2 px-[5px] text-[11px] leading-[16px] text-faint";
const NAV = "flex h-7 w-full items-center gap-2 rounded-md px-2.5 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus)]";

/**
 * The sidebar: the four places (进程 / 日志 / 外部进程 / Git) and the environments as a compact
 * filter list: a click shows only that environment's processes in the table, the same click again clears it. ↑ ↓ move between the rows.
 */
export function Sidebar() {
  const { projects, view, selectedEnv, envFilter, toggleEnvFilter, setNewEnv, external, projectId, externalPage, openExternal, gitPage, openGit, logsPage, openLogs, openProcesses, sel, setSettingsOpen, settingsOpen } = useStore();
  // a changelog entry newer than the last one opened: a dot on 设置 until 更新日志 is looked at
  const [fresh, setFresh] = useState(changelogUnseen);
  useEffect(() => {
    if (!settingsOpen) setFresh(changelogUnseen());
  }, [settingsOpen]);
  // a newer version found (in the background or by 检查更新) shares the dot
  const updateReady = useUpdate((u) => u.phase === "available" || u.phase === "downloading" || u.phase === "installing");
  const dot = fresh || updateReady;
  const side = useRef<HTMLElement>(null);
  const { open, node } = useMenu(t("环境菜单"));
  const single = (projects.find((p) => p.id === projectId)?.repos.length ?? 0) <= 1;
  const envs = view?.environments ?? [];
  const logVersion = useSyncExternalStore(logStore.subscribe, logStore.getVersion);
  const badge = useMemo(() => extBadge(external.filter((p) => p.project_id === projectId)), [external, projectId]);
  const svcKeysSig = envs.flatMap((e) => e.services.map((s) => s.key)).join("|");
  const logErrors = useMemo(() => {
    void logVersion;
    if (!svcKeysSig) return 0;
    let n = 0;
    for (const k of svcKeysSig.split("|")) {
      n += groupErrors(logStore.lines(k)).length;
    }
    return n;
  }, [svcKeysSig, logVersion]);
  const total = envs.reduce((n, e) => n + e.services.length, 0);
  const onService = !!selectedEnv && (sel[selectedEnv] ?? "").startsWith("s:");
  const home = !externalPage && !gitPage && !logsPage && !onService;

  const onKey = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;
    if (!target.matches("[data-nav]") || e.altKey || e.ctrlKey || e.metaKey) return;
    const rows = [...(side.current?.querySelectorAll<HTMLElement>("[data-nav]") ?? [])];
    const i = rows.indexOf(target);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      rows[e.key === "Home" ? 0 : rows.length - 1]?.focus();
    } else if ((e.key === "Enter" || e.key === " ") && target.tagName !== "BUTTON") {
      e.preventDefault();
      target.click();
    }
  };

  return (
    <aside ref={side} onKeyDown={onKey} className="flex h-full w-full flex-col overflow-hidden rounded-[10px] bg-side px-1.5 py-2" data-testid="sidebar">
      {isMac && (
        // the traffic lights and the sidebar toggle (MacChrome, fixed) sit over this row; it drags the window like a title bar
        <>
          <div className="-mx-2 h-[var(--mac-toolbar)] shrink-0" data-testid="sidebar-titlebar" {...dragProps()} />
          {/* the project heads the sidebar (ChatGPT / Codex): its name and the switcher, the pages below it */}
          <div className="mb-2 shrink-0" data-testid="sidebar-project">
            <ProjectMenu mac place="sidebar" />
          </div>
        </>
      )}
      <nav aria-label={t("页面")} className="flex flex-col gap-px">
        <button type="button" data-nav data-testid="nav-processes" aria-current={home ? "page" : undefined} onClick={() => openProcesses()} className={`${NAV} ${home ? "bg-sel" : "hover:bg-hover"}`}>
          <Workflow size={15} className="shrink-0 text-muted" />
          <span className="flex-1">{t("进程")}</span>
          <span className="text-[12px] text-faint tnum" data-testid="nav-processes-count">{total}</span>
        </button>
        <button type="button" data-nav data-testid="nav-logs" aria-current={logsPage ? "page" : undefined} onClick={() => openLogs()} className={`${NAV} ${logsPage ? "bg-sel" : "hover:bg-hover"}`}>
          <ScrollText size={15} className="shrink-0 text-muted" />
          <span className="flex-1">{t("日志")}</span>
          {logErrors > 0 && (
            <span
              data-testid="logs-error-badge"
              aria-label={t("{logErrors} 组报错", { logErrors })}
              title={t("{logErrors} 组报错", { logErrors })}
              className="min-w-[18px] rounded-full bg-[var(--bad-bg)] px-1.5 text-center text-[11px] leading-[18px] text-err tnum"
            >
              {logErrors}
            </span>
          )}
        </button>
        <button type="button" data-nav data-testid="ext-entry" aria-current={externalPage ? "page" : undefined} onClick={() => openExternal()} className={`${NAV} ${externalPage ? "bg-sel" : "hover:bg-hover"}`}>
          <Cpu size={15} className="shrink-0 text-muted" />
          <span className="flex-1">{t("外部进程")}</span>
          {badge.n > 0 && (
            <span
              data-testid="ext-badge"
              data-tone={badge.tone ?? undefined}
              aria-label={t("{n} 个外部进程", { n: badge.n })}
              className={`min-w-[18px] rounded-full px-1.5 text-center text-[11px] leading-[18px] ${badge.tone === "bad" ? "bg-[var(--bad-bg)] text-err" : "bg-[var(--hover)] text-muted"}`}
            >
              {badge.n}
            </span>
          )}
        </button>
        <button
          type="button"
          data-nav
          data-testid="git-entry"
          aria-current={gitPage ? "page" : undefined}
          onClick={() => (gitPage ? useStore.getState().openProcesses() : openGit("commit"))}
          className={`${NAV} ${gitPage ? "bg-sel" : "hover:bg-hover"}`}
        >
          <GitBranch size={15} className="shrink-0 text-muted" />
          <span className="flex-1">Git</span>
          <span className={KBD}>{keys("Alt", "0")}</span>
        </button>
      </nav>

      <div className="mt-3 flex items-center px-2.5 py-1 text-[12px] text-faint">
        <span>{single ? t("工作树") : t("环境")}</span>
        <button type="button" aria-label={t("新建环境")} title={t("新建环境 ({keys})", { keys: keys("Ctrl", "N") })} onClick={() => setNewEnv(true)} className="-mr-1 ml-auto flex h-5 w-5 items-center justify-center rounded-[4px] text-faint hover:bg-hover hover:text-fg">
          <Plus size={14} />
        </button>
      </div>

      <nav aria-label={t("环境列表")} aria-busy={!view} className="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto">
        {!view &&
          [0, 1, 2].map((i) => (
            <div key={i} className="shrink-0 px-2.5 py-1.5" data-testid="env-skeleton">
              <Skeleton className="h-3.5 w-2/3" />
            </div>
          ))}
        {envs.map((e, i) => (
          <EnvItem key={e.id} env={e} index={i} filtered={envFilter === e.id} onToggle={() => toggleEnvFilter(e.id)} openMenu={open} />
        ))}
      </nav>
      {node}

      <div className="mt-1 border-t border-line pt-1.5">
        <button
          type="button"
          data-nav
          data-testid="settings-btn"
          aria-label={t("设置")}
          title={t("设置 ({keys})", { keys: keys("Ctrl", ",") })}
          onClick={() => setSettingsOpen(true, dot ? "about" : undefined)}
          className={`${NAV} text-muted hover:bg-hover hover:text-fg`}
        >
          <Cog size={15} className="shrink-0" />
          <span className="flex-1">{t("设置")}</span>
          {dot && <span data-testid="settings-fresh" className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" title={updateReady ? t("有新版本可以更新") : t("更新日志有新内容")} />}
          <span className={KBD.replace("ml-auto ", "")}>{keys("Ctrl", ",")}</span>
        </button>
      </div>
    </aside>
  );
}

function EnvItem({ env, index, filtered, onToggle, openMenu }: { env: EnvironmentInfo; index: number; filtered: boolean; onToggle: () => void; openMenu: ReturnType<typeof useMenu>["open"] }) {
  const { pending } = useStore();
  const op = pending[`env:${env.id}`];
  const ctx = contextProps(openMenu, () => envMenu(env));
  const sum = branchSummary(env);
  return (
    <div data-env-block={env.id}>
      <button
        type="button"
        onClick={onToggle}
        aria-pressed={filtered}
        data-env={env.id}
        data-nav
        data-testid="env-row"
        data-tip={`${env.name}${index < 9 ? ` · ${keys("Ctrl", String(index + 1))}` : ""}`}
        onDoubleClick={() => !env.is_main && promptRenameEnv(env)}
        className={`flex h-7 w-full items-center gap-2 rounded-md px-2.5 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus)] ${filtered ? "bg-accent-bg2" : "hover:bg-hover"}`}
        {...ctx}
      >
        <Dot tone={envTone(env, op)} data-testid="env-dot" data-status={env.status} data-tip={ENV_STATUS_LABEL[env.status]} />
        <span className="min-w-0 flex-1 truncate" data-testid="env-name">
          {env.name}
        </span>
        <span className="sr-only">{ENV_STATUS_LABEL[env.status]}</span>
        <span className="shrink-0 text-[12px] text-faint tnum" data-testid="env-meta">
          {envMeta(env, op)}
        </span>
        {/* the branch of the environment: not drawn in the compact list (it is in the group header), kept for screen readers and the tooltip */}
        <span className="sr-only" data-testid="branch-line" data-tip={sum.all || undefined}>
          {sum.text}
          {sum.more > 0 && <span data-testid="branch-more">+{sum.more}</span>}
        </span>
      </button>
    </div>
  );
}
