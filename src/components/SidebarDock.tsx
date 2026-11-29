import { useEffect, useRef, useState } from "react";
import { isMac } from "../lib/platform";
import { useStore } from "../lib/store";
import { Sidebar } from "./Sidebar";
import { t } from "../lib/i18n";

export const SIDEBAR_MIN = 180;
export const SIDEBAR_MAX = 420;
/** Dragging past the minimum width to below this width and holding briefly collapses the sidebar (like Codex / VS Code). */
export const SIDEBAR_COLLAPSE = 90;
/** How long the pointer must stay below SIDEBAR_COLLAPSE before collapsing, so a fast leftward flick never hides the sidebar by accident. */
export const SIDEBAR_COLLAPSE_DELAY = 260;
const clamp = (w: number) => Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w)));

// The folded sidebar floats over the page while the pointer rests on the left edge or the 侧栏 button, and goes away a moment after it
// leaves both (so the pointer can travel from the button to the panel).
let openTimer: ReturnType<typeof setTimeout> | null = null;
let closeTimer: ReturnType<typeof setTimeout> | null = null;
let suppressPeekUntil = 0;
const clearTimers = () => {
  if (openTimer) clearTimeout(openTimer);
  if (closeTimer) clearTimeout(closeTimer);
  openTimer = closeTimer = null;
};
export function peekEnter(delay = 120) {
  clearTimers();
  if (Date.now() < suppressPeekUntil) return;
  const st = useStore.getState();
  if (!st.sidebarHidden || st.sidebarPeek) return;
  openTimer = setTimeout(() => useStore.getState().setSidebarPeek(true), delay);
}
export function peekLeave(delay = 260) {
  clearTimers();
  if (!useStore.getState().sidebarPeek) return;
  closeTimer = setTimeout(() => useStore.getState().setSidebarPeek(false), delay);
}

/**
 * The sidebar column: as wide as the user dragged it (the handle on its right edge; a double click goes back to the default), or,
 * folded away with Ctrl+B / the 侧栏 button, a strip on the left edge that brings it up as a floating panel.
 */
export function SidebarDock() {
  const { sidebarHidden, setSidebarHidden, sidebarWidth, setSidebarWidth, sidebarPeek, setSidebarPeek } = useStore();
  const box = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const [arming, setArming] = useState(false);
  const [collapsing, setCollapsing] = useState(false);

  useEffect(() => {
    if (!sidebarPeek) return;
    const f = (e: KeyboardEvent) => e.key === "Escape" && setSidebarPeek(false);
    window.addEventListener("keydown", f);
    return () => window.removeEventListener("keydown", f);
  }, [sidebarPeek, setSidebarPeek]);
  useEffect(() => clearTimers, []);

  const width = sidebarWidth != null ? { width: sidebarWidth } : undefined;
  const widthClass = sidebarWidth != null ? "" : "w-[240px] max-[1000px]:w-[188px]";

  // macOS (like Codex): no floating peek and no edge strip. The one toggle stays beside the traffic lights (MacChrome), and the
  // sidebar slides its width to 0 and back; its content keeps its width meanwhile, so nothing reflows during the slide.
  if (isMac) return <MacDock box={box} hidden={sidebarHidden} width={width} widthClass={widthClass} dragging={dragging} arming={arming} onPointerDown={(e) => onPointerDown(e)} onKeyDown={(e) => onKeyDown(e)} onReset={() => setSidebarWidth(null)} />;

  if (sidebarHidden)
    return (
      <>
        <div aria-hidden data-testid="sidebar-edge" className="fixed bottom-0 left-0 top-10 z-30 w-2" onMouseEnter={() => peekEnter()} onMouseLeave={() => peekLeave()} />
        {sidebarPeek && (
          <div
            data-testid="sidebar-peek"
            className={`peek fixed bottom-1 left-1 top-10 z-40 rounded-[10px] shadow-[var(--shadow-3)] ${widthClass}`}
            style={width}
            onMouseEnter={() => peekEnter()}
            onMouseLeave={() => peekLeave()}
          >
            <Sidebar />
          </div>
        )}
      </>
    );

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || !box.current) return;
    e.preventDefault();
    const handle = e.currentTarget;
    const left = box.current.getBoundingClientRect().left;
    const startWidth = useStore.getState().sidebarWidth;
    let collapsed = false;
    let collapseTimer: ReturnType<typeof setTimeout> | null = null;
    let done = false;
    const cancelArm = () => {
      if (collapseTimer) {
        clearTimeout(collapseTimer);
        collapseTimer = null;
      }
      setArming(false);
    };
    handle.setPointerCapture(e.pointerId);
    setDragging(true);
    document.body.style.cursor = "col-resize";
    const move = (ev: PointerEvent) => {
      const raw = ev.clientX - left;
      if (raw < SIDEBAR_COLLAPSE) {
        // clamp to minimum while arming; only snap shut after staying below the threshold for SIDEBAR_COLLAPSE_DELAY
        if (!collapsed && !collapseTimer) {
          setSidebarWidth(SIDEBAR_MIN);
          setArming(true);
          collapseTimer = setTimeout(() => {
            collapseTimer = null;
            if (done) return;
            collapsed = true;
            setArming(false);
            setCollapsing(true);
          }, SIDEBAR_COLLAPSE_DELAY);
        }
      } else {
        cancelArm();
        if (collapsed) {
          collapsed = false;
          setCollapsing(false);
        }
        setSidebarWidth(clamp(raw));
      }
    };
    const up = () => {
      if (done) return;
      done = true;
      cancelArm();
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("lostpointercapture", up);
      document.body.style.cursor = "";
      setDragging(false);
      setCollapsing(false);
      if (collapsed) {
        clearTimers();
        suppressPeekUntil = Date.now() + 400;
        setSidebarWidth(startWidth);
        setSidebarHidden(true);
      }
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("lostpointercapture", up);
  }
  function onKeyDown(e: React.KeyboardEvent) {
    const now = box.current?.getBoundingClientRect().width ?? 240;
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      if (e.key === "ArrowLeft" && now <= SIDEBAR_MIN) {
        setSidebarHidden(true);
        return;
      }
      setSidebarWidth(clamp(now + (e.key === "ArrowRight" ? 16 : -16)));
    } else if (e.key === "Home" || e.key === "Enter") {
      e.preventDefault();
      setSidebarWidth(null);
    }
  }

  return (
    <div
      ref={box}
      className={
        collapsing
          ? "relative -mr-1 h-full w-0 shrink-0 overflow-hidden select-none"
          : `relative h-full shrink-0 transition-opacity duration-[var(--dur-3)] ${widthClass} ${dragging ? "select-none" : ""} ${arming ? "opacity-60" : ""}`
      }
      style={collapsing ? undefined : width}
      data-testid="sidebar-dock"
    >
      <Sidebar />
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t("调整侧栏宽度")}
        aria-valuemin={SIDEBAR_MIN}
        aria-valuemax={SIDEBAR_MAX}
        aria-valuenow={Math.round(sidebarWidth ?? box.current?.getBoundingClientRect().width ?? 240)}
        tabIndex={0}
        data-testid="sidebar-resizer"
        data-dragging={dragging || undefined}
        onPointerDown={onPointerDown}
        onDoubleClick={() => setSidebarWidth(null)}
        onKeyDown={onKeyDown}
        className="group/rs absolute -right-[5px] bottom-2 top-2 z-20 flex w-[6px] cursor-col-resize justify-center outline-none"
      >
        <span className="h-full w-[2px] rounded-full bg-transparent transition-colors delay-150 duration-[var(--dur-2)] group-hover/rs:bg-[var(--focus)] group-focus-visible/rs:bg-[var(--focus)] group-data-[dragging]/rs:bg-[var(--focus)] group-data-[dragging]/rs:delay-0" />
      </div>
    </div>
  );
}

/** The macOS sidebar column: flush with the window's edges, on the window's own glass. */
function MacDock({
  box,
  hidden,
  width,
  widthClass,
  dragging,
  arming,
  onPointerDown,
  onKeyDown,
  onReset,
}: {
  box: React.RefObject<HTMLDivElement | null>;
  hidden: boolean;
  width: { width: number } | undefined;
  widthClass: string;
  dragging: boolean;
  arming: boolean;
  onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
  onKeyDown: (e: React.KeyboardEvent) => void;
  onReset: () => void;
}) {
  const sidebarWidth = useStore((s) => s.sidebarWidth);
  return (
    <div
      ref={box}
      data-testid="sidebar-dock"
      data-hidden={hidden || undefined}
      data-dragging={dragging || undefined}
      aria-hidden={hidden || undefined}
      inert={hidden || undefined}
      className={`mac-dock relative h-full shrink-0 ${hidden ? "" : widthClass} ${dragging ? "select-none" : ""} ${arming ? "opacity-60" : ""}`}
      style={hidden ? { width: 0 } : width}
    >
      {/* the content keeps the open width while the column slides */}
      <div className={`h-full ${widthClass}`} style={width}>
        <Sidebar />
      </div>
      {!hidden && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={t("调整侧栏宽度")}
          aria-valuemin={SIDEBAR_MIN}
          aria-valuemax={SIDEBAR_MAX}
          aria-valuenow={Math.round(sidebarWidth ?? box.current?.getBoundingClientRect().width ?? 240)}
          tabIndex={0}
          data-testid="sidebar-resizer"
          data-dragging={dragging || undefined}
          onPointerDown={onPointerDown}
          onDoubleClick={onReset}
          onKeyDown={onKeyDown}
          className="group/rs absolute -right-[3px] bottom-0 top-0 z-20 flex w-[6px] cursor-col-resize justify-center outline-none"
        >
          <span className="h-full w-[2px] bg-transparent transition-colors delay-150 duration-[var(--dur-2)] group-hover/rs:bg-[var(--focus)] group-focus-visible/rs:bg-[var(--focus)] group-data-[dragging]/rs:bg-[var(--focus)] group-data-[dragging]/rs:delay-0" />
        </div>
      )}
    </div>
  );
}
