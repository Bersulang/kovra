import { macKbdIf } from "../lib/i18n";
import { Info } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { t } from "../lib/i18n";

interface Tip {
  text: string;
  kbd?: string;
  rect: DOMRect;
}

const DELAY = 500;

/**
 * One tooltip for the whole window. Any element with `data-tip` (and optionally `data-kbd` for the shortcut) or the
 * plain `title` attribute gets it: 500 ms after the pointer rests on it, at once when the keyboard focuses it.
 * `title` is taken over (moved to `data-tip`, and to `aria-label` on a button without text) so that the system
 * tooltip never shows up next to this one.
 */
export function TooltipHost() {
  const [tip, setTip] = useState<Tip | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let current: Element | null = null;
    let hiddenAt = 0;
    let shown = false;

    const clear = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const hide = () => {
      clear();
      if (shown) hiddenAt = Date.now();
      shown = false;
      current = null;
      setTip(null);
    };
    const adopt = (el: Element) => {
      const title = el.getAttribute("title");
      if (title == null) return;
      el.removeAttribute("title");
      if (!el.hasAttribute("data-tip") || el.getAttribute("data-tip-adopted") === "1") {
        el.setAttribute("data-tip", title);
        el.setAttribute("data-tip-adopted", "1");
      }
      const interactive = el.matches("button, a, [role=button]");
      if (interactive && !el.hasAttribute("aria-label") && !(el.textContent ?? "").trim()) el.setAttribute("aria-label", title);
    };
    const find = (target: EventTarget | null) => (target instanceof Element ? target.closest("[data-tip],[title]") : null);
    const show = (el: Element) => {
      const text = el.getAttribute("data-tip");
      if (!text || !document.contains(el)) return;
      shown = true;
      setTip({ text, kbd: el.getAttribute("data-kbd") ?? undefined, rect: el.getBoundingClientRect() });
    };
    const start = (el: Element, delay: number) => {
      clear();
      if (delay <= 0) show(el);
      else timer = setTimeout(() => show(el), delay);
    };

    const over = (e: MouseEvent) => {
      const el = find(e.target);
      if (el === current) return;
      const wasShown = shown;
      hide();
      if (!el) return;
      adopt(el);
      current = el;
      // moving from one tip to the next one is instant
      start(el, wasShown || Date.now() - hiddenAt < 300 ? 0 : DELAY);
    };
    const out = (e: MouseEvent) => {
      if (current && !(e.relatedTarget instanceof Node && current.contains(e.relatedTarget))) hide();
    };
    const focus = (e: FocusEvent) => {
      const el = find(e.target);
      if (!el || !(e.target as Element).matches(":focus-visible")) return;
      adopt(el);
      current = el;
      start(el, 0);
    };
    window.addEventListener("mouseover", over);
    window.addEventListener("mouseout", out);
    window.addEventListener("focusin", focus);
    window.addEventListener("focusout", hide);
    window.addEventListener("mousedown", hide, true);
    window.addEventListener("keydown", hide, true);
    window.addEventListener("wheel", hide, { passive: true, capture: true });
    window.addEventListener("blur", hide);
    return () => {
      clear();
      window.removeEventListener("mouseover", over);
      window.removeEventListener("mouseout", out);
      window.removeEventListener("focusin", focus);
      window.removeEventListener("focusout", hide);
      window.removeEventListener("mousedown", hide, true);
      window.removeEventListener("keydown", hide, true);
      window.removeEventListener("wheel", hide, true);
      window.removeEventListener("blur", hide);
    };
  }, []);

  useLayoutEffect(() => {
    const el = box.current;
    if (!tip || !el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const r = tip.rect;
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 6) top = Math.max(6, r.top - 6 - h);
    const left = Math.min(Math.max(6, r.left + r.width / 2 - w / 2), window.innerWidth - w - 6);
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
    el.style.visibility = "visible";
  }, [tip]);

  if (!tip) return null;
  return createPortal(
    <div ref={box} role="tooltip" className="tip" style={{ left: 0, top: 0, visibility: "hidden" }}>
      <span>{tip.text}</span>
      {tip.kbd && <kbd>{macKbdIf(tip.kbd)}</kbd>}
    </div>,
    document.body,
  );
}

/** The ⓘ that carries the details a line of text left out. Focusable, so the keyboard reaches it too. */
export function InfoTip({ text, className = "" }: { text: string; label?: string; className?: string }) {
  // the words are in `aria-description`, not in the name, so that a field whose label they repeat is still found by its label
  const described = { "aria-description": text };
  return (
    <span tabIndex={0} role="img" aria-label={t("说明")} {...described} data-tip={text} data-info="true" className={`inline-flex shrink-0 cursor-help items-center align-middle text-faint hover:text-fg ${className}`}>
      <Info size={13} aria-hidden />
    </span>
  );
}
