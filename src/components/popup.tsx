import { useEffect, useLayoutEffect, useRef, type CSSProperties, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { useEscape } from "../lib/keys";
import { useLeave } from "../lib/motion";

/** Where a popup hangs: under (or over) an element, or at a point (context menu). */
export type Anchor = { rect: DOMRect } | { x: number; y: number };

export const anchorOf = (el: Element): Anchor => ({ rect: el.getBoundingClientRect() });

const MARGIN = 8;

function place(el: HTMLElement, anchor: Anchor, align: "start" | "end", matchWidth: boolean) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  el.style.maxHeight = "";
  if ("rect" in anchor && matchWidth) el.style.minWidth = `${Math.round(anchor.rect.width)}px`;
  const w = el.offsetWidth;
  let h = el.offsetHeight;
  let left: number;
  let top: number;
  if ("rect" in anchor) {
    const r = anchor.rect;
    left = align === "end" ? r.right - w : r.left;
    const below = vh - r.bottom - MARGIN - 4;
    const above = r.top - MARGIN - 4;
    if (h > below && above > below) {
      // more room above
      if (h > above) {
        el.style.maxHeight = `${above}px`;
        h = above;
      }
      top = r.top - 4 - h;
    } else {
      if (h > below) {
        el.style.maxHeight = `${below}px`;
        h = below;
      }
      top = r.bottom + 4;
    }
  } else {
    left = anchor.x;
    top = anchor.y;
    if (top + h > vh - MARGIN) top = Math.max(MARGIN, anchor.y - h);
    if (top + h > vh - MARGIN) {
      el.style.maxHeight = `${vh - 2 * MARGIN}px`;
      top = MARGIN;
    }
  }
  left = Math.min(Math.max(MARGIN, left), Math.max(MARGIN, vw - w - MARGIN));
  // it unfolds from the corner it hangs by
  const a = "rect" in anchor ? { x: align === "end" ? anchor.rect.right : anchor.rect.left, y: anchor.rect.top } : anchor;
  el.style.setProperty("--origin", `${a.x > left + w / 2 ? "right" : "left"} ${top < a.y ? "bottom" : "top"}`);
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
}

/**
 * A floating panel in a portal (so that no overflow of a table, dialog or drawer clips it). Closes on a press outside,
 * on scroll of anything else, on window resize and on Esc (only the top-most popup / dialog gets the Esc).
 */
export function Popup({
  anchor,
  onClose,
  onEscape,
  children,
  className = "",
  align = "start",
  matchWidth = false,
  ignore,
  panelRef,
  style,
  ...aria
}: {
  anchor: Anchor;
  onClose: () => void;
  /** what Esc does (default: close) */
  onEscape?: () => void;
  children: ReactNode;
  className?: string;
  align?: "start" | "end";
  matchWidth?: boolean;
  /** the trigger: pressing it must not count as "outside" (it toggles by itself) */
  ignore?: Element | null;
  panelRef?: Ref<HTMLDivElement>;
  style?: CSSProperties;
  role?: string;
  "aria-label"?: string;
  tabIndex?: number;
  onKeyDown?: (e: React.KeyboardEvent) => void;
  id?: string;
}) {
  const el = useRef<HTMLDivElement | null>(null);
  useEscape(onEscape ?? onClose);
  useLeave(el, "pop", 95);

  useLayoutEffect(() => {
    const node = el.current;
    if (!node) return;
    const go = () => place(node, anchor, align, matchWidth);
    go();
    const ro = new ResizeObserver(go);
    ro.observe(node);
    return () => ro.disconnect();
  }, [anchor, align, matchWidth]);

  useEffect(() => {
    const down = (e: MouseEvent) => {
      const t = e.target as Node;
      if (el.current?.contains(t) || (ignore && ignore.contains(t))) return;
      onClose();
    };
    // what moves the trigger moves the popup away from it: close then. Other scrolling (the log following its end) is none of its business.
    const scroll = (e: Event) => {
      const t = e.target;
      if (!(t instanceof Node) || el.current?.contains(t)) return;
      if (t === document || (ignore && t.contains(ignore))) onClose();
    };
    // the user turning the wheel somewhere else means "I am done here"
    const wheel = (e: Event) => {
      if (!el.current?.contains(e.target as Node)) onClose();
    };
    window.addEventListener("mousedown", down, true);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("wheel", wheel, { passive: true, capture: true });
    window.addEventListener("resize", onClose);
    return () => {
      window.removeEventListener("mousedown", down, true);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("wheel", wheel, true);
      window.removeEventListener("resize", onClose);
    };
  }, [onClose, ignore]);

  return createPortal(
    <div
      {...aria}
      ref={(n) => {
        el.current = n;
        if (typeof panelRef === "function") panelRef(n);
        else if (panelRef) (panelRef as { current: HTMLDivElement | null }).current = n;
      }}
      className={`pop fixed z-[95] overflow-auto rounded-[10px] bg-raised shadow-[var(--shadow-2)] outline-none ${className}`}
      // off screen until it is measured and placed (still focusable, unlike a hidden element)
      style={{ left: -9999, top: 0, ...style }}
    >
      {children}
    </div>,
    document.body,
  );
}
