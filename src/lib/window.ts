import { isTauri } from "./api";

/** The window controls of the integrated title bar: only inside Tauri; the browser build has no window to control. */
export const hasWindowControls = isTauri;

async function win() {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  return getCurrentWindow();
}

export const minimize = async () => (await win()).minimize();
export const toggleMaximize = async () => (await win()).toggleMaximize();
/** Goes through the window's close request: the close-confirm flow, the tray and the direct exit are decided there (Rust side). */
export const closeWindow = async () => (await win()).close();
export const startDragging = async () => (await win()).startDragging();
export const isMaximized = async () => (await win()).isMaximized();

/** Calls `fn` with the maximised state now and whenever the window is resized. Returns the unsubscribe function. */
export function watchMaximized(fn: (max: boolean) => void): () => void {
  let off: (() => void) | null = null;
  let dead = false;
  void (async () => {
    const w = await win();
    const check = async () => {
      if (!dead) fn(await w.isMaximized());
    };
    await check();
    const u = await w.onResized(() => void check());
    if (dead) u();
    else off = u;
  })();
  return () => {
    dead = true;
    off?.();
  };
}

/** Alt+Space: the system menu (restore, move, size, minimise, maximise, close), drawn by Windows at the top left of the window. */
export async function showSystemMenu() {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("show_system_menu");
}
