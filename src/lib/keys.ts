import { useEffect, useRef, type RefObject } from "react";

// ---- keys that belong to an input method ----------------------------------------------------------------

/** How long after the end of a composition an Enter still counts as the one that ended it (nobody presses it again that fast). */
const IME_ENTER_MS = 40;

/** `timeStamp` of the last `compositionend` in the page. */
let composedAt = -Infinity;
if (typeof window !== "undefined") window.addEventListener("compositionend", (e) => (composedAt = e.timeStamp), true);

/**
 * Whether a key press belongs to the input method (choosing a candidate, confirming what was typed) and not to the page. WebKit
 * ends the composition before it reports the Enter that confirmed it: `isComposing` is false by then, only the key code (229) or
 * the moment tells. `endedAt` is for the tests.
 */
export function isImeKey(e: Pick<KeyboardEvent, "key" | "keyCode" | "isComposing" | "timeStamp">, endedAt = composedAt): boolean {
  return e.isComposing || e.keyCode === 229 || (e.key === "Enter" && e.timeStamp - endedAt < IME_ENTER_MS);
}

// ---- Esc closes only the top-most thing (menu > dialog / drawer > ...) --------------------------------

interface Entry {
  id: number;
  fn: () => void;
}
const stack: Entry[] = [];
let seq = 0;
let listening = false;

function onKey(e: KeyboardEvent) {
  if (e.key !== "Escape" || !stack.length || isImeKey(e)) return;
  e.stopPropagation();
  e.preventDefault();
  stack[stack.length - 1].fn();
}

/** While `active`, Esc calls `fn`, but only for the most recently registered entry. */
export function useEscape(fn: () => void, active = true) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (!active) return;
    if (!listening) {
      listening = true;
      window.addEventListener("keydown", onKey, true);
    }
    const entry: Entry = { id: ++seq, fn: () => ref.current() };
    stack.push(entry);
    return () => {
      const i = stack.findIndex((x) => x.id === entry.id);
      if (i >= 0) stack.splice(i, 1);
    };
  }, [active]);
}

// ---- focus --------------------------------------------------------------------------------------------

const TABBABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), [role="combobox"]:not([disabled]), [tabindex]:not([tabindex="-1"])';

const visible = (el: HTMLElement) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";

export function tabbables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(TABBABLE)].filter(visible);
}

/**
 * Dialog focus handling: the first input (else the container) gets the focus when it opens, Tab stays inside,
 * and the element that had the focus before comes back when it closes.
 */
export function useFocusTrap(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const before = document.activeElement as HTMLElement | null;
    const first = root.querySelector<HTMLElement>('input:not([type="checkbox"]):not([type="radio"]):not([disabled]), textarea:not([disabled]), [role="combobox"]:not([disabled])');
    if (!root.contains(document.activeElement)) (first && visible(first) ? first : root).focus({ preventScroll: true });
    const onTab = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const list = tabbables(root);
      if (!list.length) {
        e.preventDefault();
        return;
      }
      const a = document.activeElement as HTMLElement | null;
      const i = a ? list.indexOf(a) : -1;
      if (e.shiftKey ? i <= 0 : i === -1 || i === list.length - 1) {
        e.preventDefault();
        list[e.shiftKey ? list.length - 1 : 0].focus();
      }
    };
    root.addEventListener("keydown", onTab);
    return () => {
      root.removeEventListener("keydown", onTab);
      // after the dialog is gone: give the focus back to what opened it
      setTimeout(() => {
        const a = document.activeElement;
        if (before && document.contains(before) && (!a || a === document.body)) before.focus({ preventScroll: true });
      });
    };
  }, [ref]);
}

/** Enter in a text field of a dialog presses its primary button (not inside a <form>, which submits by itself). */
export function submitOnEnter(root: HTMLElement | null, e: React.KeyboardEvent) {
  if (e.key !== "Enter" || e.defaultPrevented || e.shiftKey || isImeKey(e.nativeEvent)) return;
  const t = e.target as HTMLElement;
  if (t.tagName !== "INPUT" || t.closest("form") || (t as HTMLInputElement).type === "checkbox" || (t as HTMLInputElement).type === "radio") return;
  const primary = root?.querySelector<HTMLButtonElement>("button[data-primary]:not([disabled])");
  if (primary) {
    e.preventDefault();
    primary.click();
  }
}
