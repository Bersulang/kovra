import { isTauri } from "./api";
import { platformInfo } from "./format";

/**
 * The macOS build is the same app in different clothes: a transparent page over native glass, the traffic lights in a
 * full-height sidebar, a unified toolbar and the menu bar. Everything that differs keys off `<html data-platform="mac">`
 * (layout in the components, colours / materials in mac.css), so the Windows build never changes.
 *
 * `data-glass` says what the window has behind the page:
 *  - `liquid`   macOS 26+: native Liquid Glass under the sidebar, vibrancy everywhere else (the page leaves both transparent)
 *  - `vibrancy` older macOS: vibrancy behind the page, the page draws the sidebar pane itself
 *  - `sim`      a browser preview (`?glass=sim`): a wallpaper stands in for the desktop, CSS draws all the glass
 *  - `none`     no native window (the mock UI in a browser): opaque surfaces
 */
export const isMac = platformInfo().isMac;

export type Glass = "liquid" | "vibrancy" | "sim" | "none";

let glass: Glass = "none";
export const glassKind = () => glass;

/** Set the attributes synchronously (before the first paint), then ask the window what glass it really has. */
export function initPlatform() {
  const root = document.documentElement;
  if (!isMac) return;
  root.dataset.platform = "mac";
  const q = new URLSearchParams(window.location.search).get("glass");
  glass = isTauri ? "vibrancy" : q === "sim" || q === "liquid" || q === "vibrancy" ? "sim" : "none";
  root.dataset.glass = glass;
  if (!isTauri) return;
  void (async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const info = await invoke<{ vibrancy: boolean; liquid: boolean; osMajor: number }>("mac_glass_info");
      glass = info.liquid ? "liquid" : info.vibrancy ? "vibrancy" : "none";
      root.dataset.glass = glass;
      root.dataset.os = String(info.osMajor);
      window.dispatchEvent(new Event("kovra-glass"));
    } catch {
      /* an older backend: keep the CSS-drawn glass */
    }
  })();
}

/** The sidebar pane's box (page px) for the native Liquid Glass under it, or null while it is folded away. */
export async function syncSidebarGlass(rect: { x: number; y: number; w: number; h: number; radius: number } | null) {
  if (!isTauri || glass !== "liquid") return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("mac_set_glass", { rect });
  } catch {
    /* the glass stays where it was */
  }
}

/** Menu bar items arrive as the key press they stand for, so that a menu item and its shortcut share one code path. */
export function initMacMenu(onAction: (id: string) => void) {
  if (!isTauri || !isMac) return () => {};
  let off: (() => void) | null = null;
  let dead = false;
  void (async () => {
    const { listen } = await import("@tauri-apps/api/event");
    const u = await listen<{ id: string; key: string | null; code: string | null; shift: boolean }>("menu", ({ payload }) => {
      if (payload.key && payload.code) {
        const target = (document.activeElement as HTMLElement | null) ?? document.body;
        target.dispatchEvent(new KeyboardEvent("keydown", { key: payload.key, code: payload.code, metaKey: true, shiftKey: payload.shift, bubbles: true, cancelable: true }));
      } else onAction(payload.id);
    });
    if (dead) u();
    else off = u;
  })();
  return () => {
    dead = true;
    off?.();
  };
}
