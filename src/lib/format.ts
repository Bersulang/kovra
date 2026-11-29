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
  const MAC: Record<string, string> = { Ctrl: "⌘", Shift: "⇧", Alt: "⌥" };
  if (!mac) return k.join(" ");
  // the Mac writes the modifiers together, in the system's order (⌥ ⇧ ⌘), then the key: ⇧⌘P
  const order = ["Alt", "Shift", "Ctrl"];
  const mods = order.filter((m) => k.includes(m)).map((m) => MAC[m]);
  return mods.join("") + k.filter((x) => !order.includes(x)).join("");
}
