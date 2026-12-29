/**
 * Motion. Three rules:
 *  1. At rest nothing moves but what is alive (a process that starts, the trace of one that runs).
 *  2. Things go from where they were to where they are: a selection glides, a row keeps its identity, a dialog comes from the press.
 *  3. A change of state is told once, on the thing that changed.
 *
 * Everything here animates with the Web Animations API on transform and opacity, after the DOM has already changed: no state waits for
 * an animation, a click works at once, and `prefers-reduced-motion` switches it all off.
 */
import { useLayoutEffect, type RefObject } from "react";

/** fast start, long soft landing */
export const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
const EASE_IN = "cubic-bezier(0.4, 0, 1, 1)";

const query = typeof window === "undefined" ? null : window.matchMedia("(prefers-reduced-motion: reduce)");
/** No motion wanted (or not possible). */
export const still = () => !!query?.matches || typeof Element === "undefined" || !Element.prototype.animate;

/** Where the pointer was last pressed: what a press opens comes from there. */
let press: { x: number; y: number; t: number } | null = null;
export const lastPress = (within = 900) => (press && performance.now() - press.t < within ? press : null);

/* ---------------------------------------------------------------- the gliding selection */

/**
 * `data-glide` on a group, `data-on` on its chosen item: the item draws the selection as its `::before` (index.css), and when the
 * choice moves the new one starts from the place and size of the old one. One observer for the whole app; nothing is measured before
 * a choice changes.
 */
function onChoice(records: MutationRecord[]) {
  if (still()) return;
  const now = new Map<Element, Element>();
  const was = new Map<Element, Element>();
  for (const r of records) {
    const el = r.target as HTMLElement;
    const group = el.closest("[data-glide]");
    if (!group) continue;
    const on = el.hasAttribute("data-on");
    if (on && r.oldValue === null) now.set(group, el);
    if (!on && r.oldValue !== null) was.set(group, el);
  }
  for (const [group, to] of now) {
    const from = was.get(group);
    if (!from?.isConnected) continue;
    const a = from.getBoundingClientRect();
    const b = to.getBoundingClientRect();
    if (!a.width || !b.width) continue;
    const line = (group as HTMLElement).dataset.glide === "line";
    to.animate(
      [
        { transform: `translate(${a.left - b.left}px, ${line ? a.bottom - b.bottom : a.top - b.top}px)`, width: `${a.width}px`, ...(line ? {} : { height: `${a.height}px` }) },
        { transform: "none", width: `${b.width}px`, ...(line ? {} : { height: `${b.height}px` }) },
      ],
      { duration: 280, easing: EASE, pseudoElement: "::before" },
    );
  }
}

export function initMotion() {
  window.addEventListener("pointerdown", (e) => (press = { x: e.clientX, y: e.clientY, t: performance.now() }), true);
  new MutationObserver(onChoice).observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ["data-on"], attributeOldValue: true });
}

/* ---------------------------------------------------------------- leaving */

/** A copy that only looks like `el`: nothing in it can be found, focused, read out or pressed. */
function shell(el: HTMLElement): HTMLElement {
  const c = el.cloneNode(true) as HTMLElement;
  const from = [el, ...el.querySelectorAll<HTMLElement>("*")];
  const to = [c, ...c.querySelectorAll<HTMLElement>("*")];
  for (let i = 0; i < to.length; i++) {
    const n = to[i];
    for (const a of [...n.attributes]) if (/^(id|role|name|for|tabindex|title)$|^(aria|data)-/.test(a.name) && !/^data-(tone|btn|on|glide|state|kind)$/.test(a.name)) n.removeAttribute(a.name);
    const src = from[i];
    if (src instanceof HTMLInputElement || src instanceof HTMLTextAreaElement) (n as HTMLInputElement).value = src.value;
  }
  c.setAttribute("aria-hidden", "true");
  c.setAttribute("inert", "");
  c.setAttribute("data-ghost", "");
  return c;
}

/** Too large to copy without a hitch: it just goes. */
const heavy = (el: Element) => el.getElementsByTagName("*").length > 1200;

function leave(el: HTMLElement, frames: Keyframe[], ms: number, z?: number) {
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height || heavy(el)) return;
  const layer = z ?? (Number(getComputedStyle(el).zIndex) || 0);
  const c = shell(el);
  Object.assign(c.style, { position: "fixed", left: `${r.left}px`, top: `${r.top}px`, right: "auto", bottom: "auto", width: `${r.width}px`, height: `${r.height}px`, margin: "0", minWidth: "0", maxWidth: "none", maxHeight: "none", transform: "none", translate: "none", animation: "none", pointerEvents: "none", zIndex: String(layer) });
  queueMicrotask(() => {
    // still there: React only ran the clean-up again (development), or the element moved
    if (el.isConnected) return;
    document.body.append(c);
    const a = c.animate(frames, { duration: ms, easing: EASE_IN, fill: "forwards" });
    const end = () => c.remove();
    a.onfinish = end;
    a.oncancel = end;
  });
}

const OUT: Record<"dialog" | "pop" | "scrim" | "palette", { frames: Keyframe[]; ms: number }> = {
  dialog: { frames: [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(6px) scale(0.98)" }], ms: 140 },
  palette: { frames: [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(-10px) scale(0.97)" }], ms: 130 },
  pop: { frames: [{ opacity: 1 }, { opacity: 0 }], ms: 90 },
  scrim: { frames: [{ opacity: 1 }, { opacity: 0 }], ms: 160 },
};

/** `ref` fades away when it is removed, instead of being gone from one frame to the next. */
export function useLeave(ref: RefObject<HTMLElement | null>, kind: keyof typeof OUT, z?: number) {
  useLayoutEffect(() => {
    const el = ref.current;
    return () => {
      if (el?.isConnected && !still()) leave(el, OUT[kind].frames, OUT[kind].ms, z);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/** The scrim of a dialog leaves on its own (without the dialog that sits in it). */
export function useScrimLeave(ref: RefObject<HTMLElement | null>, z: number) {
  useLayoutEffect(() => {
    const el = ref.current;
    return () => {
      if (!el?.isConnected || still()) return;
      const c = document.createElement("div");
      c.setAttribute("data-ghost", "");
      Object.assign(c.style, { position: "fixed", inset: "0", background: getComputedStyle(el).backgroundColor, pointerEvents: "none", zIndex: String(z) });
      queueMicrotask(() => {
        if (el.isConnected) return;
        document.body.append(c);
        c.animate(OUT.scrim.frames, { duration: OUT.scrim.ms, fill: "forwards" }).onfinish = () => c.remove();
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

/* ---------------------------------------------------------------- the same thing on another page */



/* ---------------------------------------------------------------- a list that changes */

export type Places = Map<string, { r: DOMRect; el: HTMLElement }>;

export function placesOf(box: HTMLElement): Places {
  const out: Places = new Map();
  for (const el of box.querySelectorAll<HTMLElement>("[data-flip]")) out.set(el.dataset.flip!, { r: el.getBoundingClientRect(), el });
  return out;
}

/** After a list changed: what stayed glides to its new place, what is new comes in, what is gone fades where it was. */
export function playList(box: HTMLElement, before: Places) {
  const view = box.getBoundingClientRect();
  const visible = (r: DOMRect) => r.bottom > view.top && r.top < view.bottom;
  const after = placesOf(box);
  if (after.size > 150 || before.size > 150) return;
  let fresh = 0;
  for (const [id, { r, el }] of after) {
    const old = before.get(id);
    if (old) {
      const dx = old.r.left - r.left;
      const dy = old.r.top - r.top;
      if ((Math.abs(dx) > 1 || Math.abs(dy) > 1) && (visible(r) || visible(old.r))) el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 320, easing: EASE });
    } else if (visible(r)) el.animate([{ opacity: 0, transform: "translateY(-6px)" }, { opacity: 1, transform: "none" }], { duration: 260, delay: Math.min(fresh++ * 22, 180), easing: EASE, fill: "backwards" });
  }
  for (const [id, { r, el }] of before) {
    if (after.has(id) || r.top < view.top || r.bottom > view.bottom || heavy(el)) continue;
    const c = shell(el);
    Object.assign(c.style, { position: "fixed", left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, margin: "0", translate: "none", animation: "none", pointerEvents: "none", zIndex: "1" });
    document.body.append(c);
    c.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 100, easing: "ease-out", fill: "forwards" }).onfinish = () => c.remove();
  }
}

/* ---------------------------------------------------------------- a state that changed */

/** Told once, on the dot: a run that came up blooms, a crash jolts, a stop settles. */
export function signal(el: HTMLElement, tone: string) {
  if (still()) return;
  const bloom = (colour: string, ms: number) => el.animate([{ boxShadow: `0 0 0 0 color-mix(in srgb, var(${colour}) 60%, transparent)` }, { boxShadow: "0 0 0 10px transparent" }], { duration: ms, easing: "ease-out" });
  if (tone === "ok") {
    el.animate([{ transform: "scale(0.3)" }, { transform: "scale(1.25)", offset: 0.55 }, { transform: "scale(1)" }], { duration: 420, easing: "ease-out" });
    bloom("--ok-solid", 900);
  } else if (tone === "bad") {
    el.animate([0, -3, 3, -2, 2, 0].map((x) => ({ transform: `translateX(${x}px)` })), { duration: 340, easing: "linear" });
    bloom("--bad-solid", 700);
  } else if (tone === "idle") el.animate([{ transform: "scale(1.35)", opacity: 0.4 }, { transform: "none", opacity: 1 }], { duration: 260, easing: EASE });
}

/* ---------------------------------------------------------------- light and dark */

type ViewTransitionDoc = Document & { startViewTransition?: (f: () => void) => { ready: Promise<void>; finished: Promise<void> } };

/** The other theme spreads from where it was chosen (where the engine can do that; elsewhere it just changes). */
export function changeTheme(apply: () => void) {
  const doc = document as ViewTransitionDoc;
  const at = lastPress(1500);
  if (still() || !doc.startViewTransition || !at || document.hidden) return apply();
  document.documentElement.classList.add("theme-spread");
  const done = () => document.documentElement.classList.remove("theme-spread");
  const vt = doc.startViewTransition(apply);
  vt.finished.then(done, done);
  vt.ready.then(
    () => {
      const far = Math.hypot(Math.max(at.x, innerWidth - at.x), Math.max(at.y, innerHeight - at.y));
      document.documentElement.animate({ clipPath: [`circle(0 at ${at.x}px ${at.y}px)`, `circle(${far}px at ${at.x}px ${at.y}px)`] }, { duration: 460, easing: "cubic-bezier(0.4, 0, 0.2, 1)", pseudoElement: "::view-transition-new(root)" });
    },
    () => undefined,
  );
}
