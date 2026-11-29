import { macKbdIf } from "../lib/i18n";
import { Info } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { anchorOf, Popup, type Anchor } from "./popup";

export interface MenuItem {
  id?: string;
  label?: string;
  icon?: ReactNode;
  onSelect?: () => void;
  disabled?: boolean;
  /** why it cannot be used (hover text of a disabled item) */
  why?: string;
  danger?: boolean;
  kbd?: string;
  /** small text at the right edge ("主目录") */
  hint?: string;
  /** explanation shown on hover (an ⓘ at the right edge) */
  tip?: string;
  /** a caption, not an item */
  heading?: string;
  /** custom non-button row (e.g. color swatch picker), receives menu close callback */
  render?: (close: () => void) => ReactNode;
  separator?: boolean;
  hidden?: boolean;
}

/** Drop the hidden items and the separators that would stand at an end or twice in a row. */
export function cleanItems(items: MenuItem[]): MenuItem[] {
  const out: MenuItem[] = [];
  for (const it of items.filter((i) => !i.hidden)) {
    if (it.separator && (out.length === 0 || out[out.length - 1].separator)) continue;
    out.push(it);
  }
  while (out.length && out[out.length - 1].separator) out.pop();
  return out;
}

/**
 * A menu (context menu or the "⋯" menu). Keyboard: Up / Down / Home / End, Enter or Space picks, Esc closes
 * and gives the focus back to where it was, letters jump to an item, Tab closes.
 */
export function Menu({ anchor, items, onClose, label, align = "start", ignore }: { anchor: Anchor; items: MenuItem[]; onClose: () => void; label: string; align?: "start" | "end"; ignore?: Element | null }) {
  const list = useMemo(() => cleanItems(items), [items]);
  const usable = list.map((it, i) => ({ it, i })).filter(({ it }) => !it.separator && !it.heading && !it.render && !it.disabled);
  const [active, setActive] = useState(usable[0]?.i ?? -1);
  // only the keyboard scrolls the active item into view: a hovering mouse moves the highlight, and a menu taller than the window must not
  // scroll under the pointer (that moved the item the pointer was about to click)
  const byKey = useRef(false);
  const setByKey = (i: number) => {
    byKey.current = true;
    setActive(i);
  };
  const box = useRef<HTMLDivElement>(null);
  const typed = useRef({ s: "", at: 0 });
  const before = useRef<HTMLElement | null>(document.activeElement as HTMLElement | null);

  useEffect(() => {
    box.current?.focus({ preventScroll: true });
    const prev = before.current;
    return () => {
      // the menu is gone: the focus goes back to what had it (the row or button the menu belongs to)
      setTimeout(() => {
        const a = document.activeElement;
        if (prev && document.contains(prev) && (!a || a === document.body)) prev.focus({ preventScroll: true });
      });
    };
  }, []);
  useEffect(() => {
    if (!byKey.current) return;
    byKey.current = false;
    box.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const step = (dir: 1 | -1) => {
    if (!usable.length) return;
    const at = usable.findIndex((u) => u.i === active);
    setByKey(usable[(at + dir + usable.length) % usable.length].i);
  };
  const run = (i: number) => {
    const it = list[i];
    if (!it || it.disabled || it.separator || it.heading) return;
    onClose();
    it.onSelect?.();
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") (e.preventDefault(), step(1));
    else if (e.key === "ArrowUp") (e.preventDefault(), step(-1));
    else if (e.key === "Home") (e.preventDefault(), usable[0] && setByKey(usable[0].i));
    else if (e.key === "End") (e.preventDefault(), usable.length && setByKey(usable[usable.length - 1].i));
    else if (e.key === "Enter" || e.key === " ") (e.preventDefault(), run(active));
    else if (e.key === "Tab") (e.preventDefault(), onClose());
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const now = Date.now();
      typed.current.s = now - typed.current.at > 700 ? e.key : typed.current.s + e.key;
      typed.current.at = now;
      const q = typed.current.s.toLowerCase();
      const hit = usable.find(({ it }) => (it.label ?? "").toLowerCase().startsWith(q));
      if (hit) setByKey(hit.i);
    }
  };

  return (
    <Popup anchor={anchor} onClose={onClose} align={align} ignore={ignore} panelRef={box} tabIndex={-1} onKeyDown={onKey} role="menu" aria-label={label} className="min-w-[200px] max-w-[320px] p-1">
      {list.map((it, i) =>
        it.separator ? (
          <div key={`s${i}`} role="separator" className="my-1 border-t border-line" />
        ) : it.heading ? (
          <div key={`h${i}`} className="px-2.5 pb-0.5 pt-1.5 text-[11px]  text-faint">
            {it.heading}
          </div>
        ) : it.render ? (
          <div key={it.id ?? `r${i}`}>{it.render(onClose)}</div>
        ) : (
          <button
            key={it.id ?? it.label}
            type="button"
            role="menuitem"
            tabIndex={-1}
            aria-disabled={it.disabled || undefined}
            data-active={i === active || undefined}
            data-menu-id={it.id}
            data-tip={it.disabled ? it.why : it.tip}
            onMouseMove={() => !it.disabled && setActive(i)}
            onClick={() => run(i)}
            className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1 text-left text-[13px] ${it.disabled ? "cursor-not-allowed opacity-45" : ""} ${it.danger ? "text-err" : ""} ${i === active ? "bg-accent-bg2" : ""}`}
          >
            <span className={`flex w-4 shrink-0 items-center justify-center ${it.danger ? "" : "text-muted"}`}>{it.icon}</span>
            <span className="min-w-0 flex-1 truncate">{it.label}</span>
            {it.tip && <Info size={12} className="shrink-0 text-faint" aria-hidden />}
            {it.hint && <span className="ml-2 shrink-0 text-[11px] text-faint">{it.hint}</span>}
            {it.kbd && <span className="ml-3 shrink-0 font-mono text-[11px] text-faint">{macKbdIf(it.kbd)}</span>}
          </button>
        ),
      )}
    </Popup>
  );
}

/** For the right-click menus of rows: `open(anchor, items)`, and render `node` somewhere in the component. */
export function useMenu(label: string) {
  const [state, setState] = useState<{ anchor: Anchor; items: MenuItem[] } | null>(null);
  const close = useCallback(() => setState(null), []);
  const open = useCallback((anchor: Anchor, items: MenuItem[]) => setState({ anchor, items }), []);
  const node = state ? <Menu anchor={state.anchor} items={state.items} onClose={close} label={label} /> : null;
  return { open, close, node, isOpen: !!state };
}

/** The props that make an element open `items` on right click, the menu key and Shift+F10. */
export function contextProps(open: (a: Anchor, items: MenuItem[]) => void, items: () => MenuItem[]) {
  return {
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      open({ x: e.clientX, y: e.clientY }, items());
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
        e.preventDefault();
        const r = e.currentTarget.getBoundingClientRect();
        open({ x: r.left + Math.min(40, r.width / 2), y: r.bottom - Math.min(10, r.height / 2) }, items());
      }
    },
  };
}

/** A button that toggles a menu under itself (the header's "⋯"). */
export function MenuButton({ items, label, children, className = "", align = "end", arrowOpens = true, ...rest }: { items: MenuItem[]; label: string; children: ReactNode; className?: string; align?: "start" | "end"; arrowOpens?: boolean } & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "onClick">) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const anchor = useMemo(() => (open && btn.current ? anchorOf(btn.current) : null), [open]);
  return (
    <>
      <button
        {...rest}
        ref={btn}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (arrowOpens && e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
          }
        }}
        className={className}
      >
        {children}
      </button>
      {anchor && <Menu anchor={anchor} items={items} onClose={() => setOpen(false)} label={label} align={align} ignore={btn.current} />}
    </>
  );
}
