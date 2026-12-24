import { Check, ChevronDown, FolderPlus, PanelLeft, Plus, Search, SquarePen } from "lucide-react";
import { useEffect, useState } from "react";
import { useTermFocus } from "../lib/hooks";
import { keys } from "../lib/format";
import { useStore } from "../lib/store";
import { closeWindow, hasWindowControls, minimize, showSystemMenu, startDragging, toggleMaximize, watchMaximized } from "../lib/window";
import { isMac } from "../lib/platform";
import { Button } from "./Button";
import { LogoTile } from "./Logo";
import { MenuButton } from "./Menu";
import { peekEnter, peekLeave } from "./SidebarDock";
import { t } from "../lib/i18n";

/** Mouse down on empty bar space drags the window, a double click maximises / restores it (buttons and fields are left alone). */
export function dragProps() {
  if (!hasWindowControls) return {};
  return {
    onMouseDown: (e: React.MouseEvent) => {
      if (e.button !== 0 || (e.target as Element).closest("button, input, a, [role=menuitem], [data-nodrag]")) return;
      if (e.detail === 2) void toggleMaximize();
      else void startDragging();
    },
  };
}

const WC = "flex h-10 w-[46px] items-center justify-center text-fg outline-none hover:bg-[var(--wc-hover)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus)]";

export function WindowControls() {
  const [max, setMax] = useState(false);
  useEffect(() => watchMaximized(setMax), []);
  return (
    <div className="ml-1 flex shrink-0" data-testid="window-controls" role="group" aria-label={t("窗口控制")}>
      <button type="button" aria-label={t("最小化")} title={t("最小化")} data-testid="wc-min" onClick={() => void minimize()} className={WC}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M0 5.5h10" stroke="currentColor" strokeWidth="1" fill="none" />
        </svg>
      </button>
      <button type="button" aria-label={max ? t("还原") : t("最大化")} title={max ? t("还原") : t("最大化")} data-testid="wc-max" data-state={max ? "maximized" : "normal"} onClick={() => void toggleMaximize()} className={WC}>
        {max ? (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
            <path d="M2.5 2.5V.5h7v7h-2M.5 2.5h7v7h-7z" stroke="currentColor" strokeWidth="1" fill="none" />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
            <rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" strokeWidth="1" fill="none" />
          </svg>
        )}
      </button>
      <button type="button" aria-label={t("关闭")} title={t("关闭")} data-testid="wc-close" onClick={() => void closeWindow()} className={`${WC} hover:!bg-[var(--wc-close-hover)] hover:!text-white`}>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M0 0l10 10M10 0L0 10" stroke="currentColor" strokeWidth="1" fill="none" />
        </svg>
      </button>
    </div>
  );
}

/**
 * The integrated header: project, search, new environment and, inside
 * Tauri, the window buttons. It is a div with role=banner (the pages keep the first header element).
 */
export function TitleBar() {
  return isMac ? <MacTitleBar /> : <WinTitleBar />;
}

/**
 * The project switcher: a menu of the projects, project settings and 添加项目. On macOS it heads the open sidebar (`place:
 * "sidebar"`, like ChatGPT / Codex) and moves to the toolbar only while the sidebar is folded away.
 */
export function ProjectMenu({ mac, place = "toolbar" }: { mac?: boolean; place?: "toolbar" | "sidebar" }) {
  const { projects, projectId, selectProject, setAddProject, setProjectSettings } = useStore();
  const project = projects.find((p) => p.id === projectId);
  return (
    <MenuButton
      label={t("切换项目")}
      align="start"
      items={[
        ...projects.map((p) => ({
          id: `p-${p.id}`,
          label: p.name,
          icon: p.id === projectId ? <Check size={14} /> : undefined,
          onSelect: () => {
            if (p.id === projectId) return;
            useStore.getState().guard(() => void selectProject(p.id));
          },
        })),
        { separator: true },
        { id: "project-settings", label: t("项目设置"), icon: <SquarePen size={14} />, onSelect: () => setProjectSettings(true) },
        { id: "add-project", label: t("添加项目"), icon: <FolderPlus size={14} />, onSelect: () => setAddProject(true) },
      ]}
      className={
        !mac
          ? "flex h-7 max-w-[220px] shrink-0 items-center gap-2 rounded-md px-1.5 text-left hover:bg-hover"
          : place === "sidebar"
            ? "mac-title flex h-9 w-full min-w-0 items-center gap-2.5 rounded-lg px-2 text-left outline-none hover:bg-hover focus-visible:shadow-[0_0_0_3px_var(--focus)]"
            : "mac-title flex h-8 max-w-[260px] shrink-0 items-center gap-2 rounded-lg px-2 text-left outline-none hover:bg-hover focus-visible:shadow-[0_0_0_3px_var(--focus)]"
      }
    >
      <LogoTile size={mac ? (place === "sidebar" ? 22 : 20) : 18} />
      <span className={`min-w-0 truncate font-semibold ${mac ? "text-[15px] tracking-[-0.01em]" : "text-[13px]"}`} data-testid="project-name">
        {project?.name ?? t("项目")}
      </span>
      <span className="sr-only">{project ? t("{reposCount} 个仓库", { reposCount: project.repos.length }) : ""}</span>
      <ChevronDown size={13} className="shrink-0 text-faint" />
    </MenuButton>
  );
}

/** Show / hide the sidebar (⌘B); while it is hidden, resting on it lets the sidebar float in. */
export function SidebarToggle({ className }: { className: string }) {
  const { sidebarHidden, setSidebarHidden } = useStore();
  return (
    <button
      type="button"
      data-testid="sidebar-toggle"
      aria-label={sidebarHidden ? t("显示侧栏") : t("隐藏侧栏")}
      aria-pressed={!sidebarHidden}
      data-tip={sidebarHidden ? t("显示侧栏") : t("隐藏侧栏")}
      data-kbd={keys("Ctrl", "B")}
      onClick={() => setSidebarHidden(!sidebarHidden)}
      onMouseEnter={() => !isMac && sidebarHidden && peekEnter()}
      onMouseLeave={() => !isMac && sidebarHidden && peekLeave()}
      className={className}
    >
      <PanelLeft size={isMac ? 17 : 16} strokeWidth={isMac ? 1.75 : 2} />
    </button>
  );
}

/**
 * macOS: a unified toolbar right of the sidebar. The traffic lights belong to the sidebar pane; while the sidebar is folded away
 * they sit at the start of this row, so the row leaves room for them. The project reads as the window's title, the actions
 * are glass capsules on the right (where a Mac toolbar puts search).
 */
function MacTitleBar() {
  const { projects, setPaletteOpen, setNewEnv, sidebarHidden } = useStore();
  const inTerm = useTermFocus();
  const has = projects.length > 0;
  // with the sidebar folded away the row starts under the traffic lights and the toggle (MacChrome): it leaves room for both
  const left = !has ? "var(--mac-lights-end)" : sidebarHidden ? "var(--mac-chrome-end)" : "14px";
  return (
    <div
      role="banner"
      data-testid="titlebar"
      className="mac-toolbar flex shrink-0 select-none items-center gap-2 pr-[var(--mac-inset)]"
      style={{ height: "var(--mac-toolbar)", paddingLeft: left }}
      {...dragProps()}
    >
      {/* the project heads the sidebar while it is open; folded away, it reads as the window's title here */}
      {has && sidebarHidden && <ProjectMenu mac />}
      <span className="min-w-0 flex-1" />
      {has && (
        <button type="button" className="mac-capsule shrink-0 text-[13px]" title={t("新建环境 ({keys})", { keys: keys("Ctrl", "N") })} aria-label={t("新建环境")} data-testid="new-env-btn" onClick={() => setNewEnv(true)}>
          <Plus size={14} strokeWidth={2.2} /> <span className="lbl">{t("新建环境")}</span>
        </button>
      )}
      {has && (
        <button
          type="button"
          data-testid="palette-trigger"
          aria-label={t("搜索或执行命令")}
          onClick={() => setPaletteOpen(true)}
          className="mac-capsule w-[280px] min-w-0 shrink text-left max-[1000px]:w-[200px]"
          style={{ color: "var(--chrome-muted)" }}
        >
          <Search size={14} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">{t("搜索或执行命令")}</span>
          <span className="shrink-0 text-[12px] tracking-[0.04em]" data-testid="palette-keys">
            {inTerm ? keys("Ctrl", "Shift", "P") : keys("Ctrl", "K")}
          </span>
        </button>
      )}
    </div>
  );
}

/**
 * macOS: the window's own corner, like Codex: the traffic lights (drawn by the system) and, right after them, the one sidebar
 * toggle. It is fixed: it never moves whether the sidebar is open, folded away or sliding, so there is never a second toggle
 * to hit. The strip drags the window like a title bar.
 */
export function MacChrome() {
  const has = useStore((s) => s.projects.length > 0);
  return (
    <div data-testid="mac-chrome" className="fixed left-0 top-0 z-[35] flex select-none items-center" style={{ height: "var(--mac-toolbar)", paddingLeft: "var(--mac-lights-end)" }} {...dragProps()}>
      {has && <SidebarToggle className="mac-icon-btn" />}
    </div>
  );
}

function WinTitleBar() {
  const { projects, projectId, selectProject, setAddProject, setProjectSettings, setPaletteOpen, setNewEnv, sidebarHidden, setSidebarHidden } = useStore();
  const project = projects.find((p) => p.id === projectId);
  const inTerm = useTermFocus();
  // Alt+Space opens the system menu of the window (a window without a native frame has none of its own)
  useEffect(() => {
    if (!hasWindowControls) return;
    const f = (e: KeyboardEvent) => {
      if (e.altKey && e.code === "Space" && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault();
        void showSystemMenu();
      }
    };
    window.addEventListener("keydown", f);
    return () => window.removeEventListener("keydown", f);
  }, []);
  const has = projects.length > 0;
  return (
    <div role="banner" data-testid="titlebar" className="flex h-10 shrink-0 select-none items-center gap-1 pl-1.5" {...dragProps()}>
      {has && (
        <button
          type="button"
          data-testid="sidebar-toggle"
          aria-label={sidebarHidden ? t("显示侧栏") : t("隐藏侧栏")}
          aria-pressed={!sidebarHidden}
          data-tip={sidebarHidden ? t("显示侧栏") : t("隐藏侧栏")}
          data-kbd={keys("Ctrl", "B")}
          onClick={() => setSidebarHidden(!sidebarHidden)}
          onMouseEnter={() => sidebarHidden && peekEnter()}
          onMouseLeave={() => sidebarHidden && peekLeave()}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted outline-none hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-[var(--focus)]"
        >
          <PanelLeft size={16} />
        </button>
      )}
      {has && (
        <MenuButton
          label={t("切换项目")}
          align="start"
          items={[
            ...projects.map((p) => ({
              id: `p-${p.id}`,
              label: p.name,
              icon: p.id === projectId ? <Check size={14} /> : undefined,
              onSelect: () => {
                if (p.id === projectId) return;
                useStore.getState().guard(() => void selectProject(p.id));
              },
            })),
            { separator: true },
            { id: "project-settings", label: t("项目设置"), icon: <SquarePen size={14} />, onSelect: () => setProjectSettings(true) },
            { id: "add-project", label: t("添加项目"), icon: <FolderPlus size={14} />, onSelect: () => setAddProject(true) },
          ]}
          className="flex h-7 max-w-[220px] shrink-0 items-center gap-2 rounded-md px-1.5 text-left hover:bg-hover"
        >
          <LogoTile size={18} />
          <span className="min-w-0 truncate text-[13px] font-semibold" data-testid="project-name">
            {project?.name ?? t("项目")}
          </span>
          <span className="sr-only">{project ? t("{reposCount} 个仓库", { reposCount: project.repos.length }) : ""}</span>
          <ChevronDown size={13} className="shrink-0 text-faint" />
        </MenuButton>
      )}
      <span className="min-w-0 flex-1" />
      {has && (
        <button
          type="button"
          data-testid="palette-trigger"
          aria-label={t("搜索或执行命令")}
          onClick={() => setPaletteOpen(true)}
          className="flex h-7 w-[360px] min-w-0 shrink items-center gap-2 rounded-lg bg-hover px-2.5 text-left outline-none hover:bg-sel focus-visible:outline-2 focus-visible:outline-[var(--focus)] max-[1000px]:w-[240px]"
          style={{ color: "var(--text2)" }}
        >
          <Search size={13} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">{t("搜索或执行命令")}</span>
          <span className="shrink-0 text-[11px]" data-testid="palette-keys">
            {inTerm ? keys("Ctrl", "Shift", "P") : keys("Ctrl", "K")}
          </span>
        </button>
      )}
      <span className="min-w-0 flex-1" />
      {has && (
        <Button className="hdr-btn shrink-0 !h-7" data-nodrag title={t("新建环境 ({keys})", { keys: keys("Ctrl", "N") })} aria-label={t("新建环境")} data-testid="new-env-btn" onClick={() => setNewEnv(true)}>
          <Plus size={13} /> <span className="lbl">{t("新建环境")}</span>
        </Button>
      )}
      {hasWindowControls ? <WindowControls /> : <span className="w-2 shrink-0" />}
    </div>
  );
}
