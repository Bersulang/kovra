import { PanelLeft } from "lucide-react";
import { useEffect } from "react";
import { keys } from "../../lib/format";
import { initHistory } from "../../lib/history";
import { t } from "../../lib/i18n";
import { isMac } from "../../lib/platform";
import { countGit, initShelf } from "../../lib/shelf";
import { useStore } from "../../lib/store";
import { taskList } from "../../lib/tasks";
import { useUpdate } from "../../lib/updates";
import { hasWindowControls, showSystemMenu } from "../../lib/window";
import { ErrorBoundary } from "../ErrorBoundary";
import { dragProps, WindowControls } from "../TitleBar";
import { UnreadablePage } from "../Unreadable";
import { noteRunning, useHistoryTick, useViews } from "./data";
import { CopyPage } from "./Overview";
import { ProcsPage, ToolPage } from "./Pages";
import { PickProject } from "./PickProject";
import { Side } from "./Side";
import { TreesPage } from "./Trees";

export type Page = "procs" | "git" | "logs" | "ports" | "copy" | "add";
const SIDE = { min: 200, max: 420, usual: 260 };

/** The edge between two columns: dragged, moved with the arrows, a double click goes back to the usual width. */
function Edge({ label, value, min, max, onChange, onReset }: { label: string; value: () => number; min: number; max: number; onChange: (w: number) => void; onReset: () => void }) {
  const set = (w: number) => onChange(Math.round(Math.min(max, Math.max(min, w))));
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      tabIndex={0}
      className="edge right"
      onDoubleClick={onReset}
      onKeyDown={(e) => {
        const d = e.key === "ArrowLeft" ? -16 : e.key === "ArrowRight" ? 16 : 0;
        if (!d) return;
        e.preventDefault();
        set(value() + d);
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const el = e.currentTarget;
        const x0 = e.clientX;
        const w0 = value();
        el.setPointerCapture(e.pointerId);
        el.dataset.dragging = "";
        const move = (ev: PointerEvent) => set(w0 + ev.clientX - x0);
        const up = () => {
          delete el.dataset.dragging;
          el.removeEventListener("pointermove", move);
        };
        el.addEventListener("pointermove", move);
        el.addEventListener("lostpointercapture", up, { once: true });
      }}
    />
  );
}

/** The window: the projects at the left, and the page. */
export function Shell() {
  const { projects, unreadable, projectId, view, home, gitPage, logsPage, externalPage, trees, selectedEnv, sidebarHidden, setSidebarHidden, sidebarWidth, setSidebarWidth } = useStore();
  const views = useViews();
  const waits = useUpdate((s) => s.phase === "ready");
  const none = projects.length + unreadable.length === 0;
  const page: Page = none ? "add" : home ? "procs" : gitPage ? "git" : logsPage ? "logs" : externalPage ? "ports" : "copy";
  const project = projects.find((p) => p.id === projectId);
  const broken = page === "copy" ? unreadable.find((u) => u.id === projectId) : undefined;
  const envs = (projectId && views[projectId]?.environments) || [];
  const env = envs.find((e) => e.id === selectedEnv) ?? (view ? envs[0] : undefined);

  useEffect(() => {
    initShelf();
    initHistory();
  }, []);
  useEffect(() => {
    if (projectId) void taskList(projectId);
  }, [projectId, projects]);
  // a commit made on the Git page shows at once
  useEffect(() => {
    if (page === "git") return () => void countGit();
  }, [page]);
  // Alt+Space: a window without a native frame has no system menu of its own
  useEffect(() => {
    if (!hasWindowControls || isMac) return;
    const f = (e: KeyboardEvent) => {
      if (!e.altKey || e.code !== "Space" || e.ctrlKey || e.metaKey || e.shiftKey) return;
      e.preventDefault();
      void showSystemMenu();
    };
    window.addEventListener("keydown", f);
    return () => window.removeEventListener("keydown", f);
  }, []);
  // what runs is remembered beyond this window
  const tick = useHistoryTick();
  useEffect(() => noteRunning(views), [views, tick]);

  return (
    <div className="shell" data-testid="shell" data-page={page} data-bare={sidebarHidden || undefined}>
      <div className="bar" role="banner" data-testid="titlebar" {...dragProps()} onContextMenu={(e) => e.target === e.currentTarget && hasWindowControls && !isMac && (e.preventDefault(), void showSystemMenu())}>
        {sidebarHidden && (
          <button type="button" className="ib" data-testid="sidebar-toggle" aria-label={t("显示侧栏")} data-tip={t("显示侧栏")} data-kbd={keys("Ctrl", "B")} onClick={() => setSidebarHidden(false)}>
            <PanelLeft />
            {waits && <i className="dot" data-tone="ok" />}
          </button>
        )}
        <span className="flex-1" />
        {hasWindowControls && !isMac && <WindowControls />}
      </div>
      <div className="dock" style={{ width: sidebarHidden ? 0 : (sidebarWidth ?? SIDE.usual) }} inert={sidebarHidden || undefined}>
        <div style={{ width: sidebarWidth ?? SIDE.usual }}>
          <Side page={page} />
        </div>
        {!sidebarHidden && <Edge label={t("调整侧栏宽度")} value={() => sidebarWidth ?? SIDE.usual} min={SIDE.min} max={SIDE.max} onChange={setSidebarWidth} onReset={() => setSidebarWidth(null)} />}
      </div>
      <main className="sheet-main">
        <div className="page">
          <ErrorBoundary area="page" resetKey={`${page}|${projectId ?? ""}`}>
            {page === "add" ? (
              <>
                <header className="top" {...dragProps()}>
                  <h1 data-testid="page-title">{t("添加项目")}</h1>
                </header>
                <div className="body">
                  <PickProject inline />
                </div>
              </>
            ) : page === "procs" ? (
              <ProcsPage />
            ) : broken ? (
              <UnreadablePage p={broken} />
            ) : page === "copy" ? (
              project && (trees ? <TreesPage key={project.id} project={project} /> : <CopyPage key={`${project.id}/${env?.id ?? ""}`} env={env} project={project} />)
            ) : (
              <ToolPage page={page} />
            )}
          </ErrorBoundary>
        </div>
      </main>
      {!none && <PickProject />}
    </div>
  );
}
