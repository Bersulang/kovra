const pad = (n: number, w = 2) => String(n).padStart(w, "0");

export function formatClock(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function platformInfo(): { isMac: boolean; label: string; mod: string } {
  const q = new URLSearchParams(window.location.search).get("platform");
  const isMac = q ? q === "mac" || q === "macos" : /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
  const isWin = q ? q === "windows" || q === "win" : /Win/i.test(navigator.platform || navigator.userAgent);
  return { isMac, label: isMac ? "macOS" : isWin ? "Windows" : "Linux", mod: isMac ? "⌘" : "Ctrl+" };
}

/** `Ctrl K` / `⌘ K`: the keys of a shortcut as the key caps show them. */
export function keys(...k: string[]): string {
  const mac = platformInfo().isMac;
  return k.map((x) => (x === "Ctrl" ? (mac ? "⌘" : "Ctrl") : x === "Shift" && mac ? "⇧" : x)).join(" ");
}
