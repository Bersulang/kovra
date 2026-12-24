import { useEffect } from "react";
import { platformInfo } from "./format";
import { ensureGit, openPush, updateProject } from "./gitactions";
import { useGitUi } from "./gitstore";
import { isImeKey } from "./keys";
import { useStore } from "./store";

/**
 * The window's shortcuts. With the focus in a terminal the terminal comes first: only Ctrl+1..9 and
 * Ctrl+Shift+<key> are taken from it (Ctrl+K and Ctrl+C are the shell's, so the palette opens with Ctrl+Shift+P there).
 * On macOS the shell has Ctrl and the app has ⌘: nothing is left to the terminal (the items of the menu bar arrive here as key
 * presses, whatever has the focus).
 */
export function useShortcuts() {
  useEffect(() => {
    const mac = platformInfo().isMac;
    const h = (e: KeyboardEvent) => {
      // Alt+0 and Alt+9: the Git page on 提交 and on 日志 (like IDEA's tool windows); not from a terminal, where Alt+digit is the shell's
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.isComposing && (e.code === "Digit0" || e.code === "Digit9")) {
        if ((e.target as Element | null)?.closest?.(".xterm") || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
        const st = useStore.getState();
        if (!st.projectId || !st.projects.length) return;
        e.preventDefault();
        if (e.code === "Digit0") {
          st.openGit("commit", undefined, undefined, () => useGitUi.getState().focusMessage());
        } else st.openGit("log");
        return;
      }
      if (e.altKey || isImeKey(e) || !(mac ? e.metaKey : e.ctrlKey)) return;
      const k = e.key.toLowerCase();
      const digit = !e.shiftKey && /^[1-9]$/.test(e.key);
      const inTerm = !!(e.target as Element | null)?.closest?.(".xterm");
      if (inTerm && !mac && !e.shiftKey && !digit) return;
      const st = useStore.getState();
      const palette = k === "p" ? e.shiftKey : k === "k" && !e.shiftKey;
      // a dialog is open: the shortcuts wait (the palette itself is the one thing that still toggles)
      const modal = document.querySelector('[role="dialog"][aria-modal="true"]:not([data-testid="palette"])');
      if (modal || (st.paletteOpen && !palette)) return;
      const go = (fn: () => void) => (e.preventDefault(), fn());
      if (palette) return go(() => st.setPaletteOpen(!st.paletteOpen));
      if (digit) {
        const env = st.view?.environments[Number(e.key) - 1];
        return env ? go(() => st.toggleEnvFilter(env.id)) : undefined;
      }
      // the Git branch commands (not from a terminal: the shell's keys): Ctrl+T update project, Ctrl+Shift+K push
      if (!inTerm && st.projectId && st.projects.length && !e.shiftKey && k === "t") {
        const p = ensureGit();
        return p ? go(() => void updateProject(p)) : undefined;
      }
      if (!inTerm && st.projectId && st.projects.length && e.shiftKey && k === "k") {
        const p = ensureGit();
        return p ? go(() => openPush(p)) : undefined;
      }
      // Ctrl+Shift+`: the branch popup on the Git page; where a service page is open it still opens a terminal (like VS Code), except from a terminal
      if (e.shiftKey && e.code === "Backquote" && !inTerm && st.projectId && st.projects.length) {
        const cur = st.selectedEnv ? (st.sel[st.selectedEnv] ?? "") : "";
        if (st.gitPage || !cur.startsWith("s:")) {
          ensureGit();
          return go(() => useGitUi.getState().setPopup(true));
        }
      }
      if (e.shiftKey) {
        const env = st.selectedEnv;
        if (!env) return;
        // the service whose page is open, and the extra terminal it shows (like VS Code: Ctrl+Shift+` opens one, Ctrl+Shift+W closes it)
        const cur = st.sel[env] ?? "";
        const svc = cur.startsWith("s:") ? cur.slice(2) : null;
        if (e.code === "Backquote") return svc ? go(() => void st.openTerminal(svc)) : undefined;
        if (k === "w") {
          const id = svc && (st.tabs[svc] ?? "terminal") === "terminal" ? st.termTab[svc] : undefined;
          return id ? go(() => void st.closeTerminal(id)) : undefined;
        }
        if (k === "s") return go(() => void st.startEnv(env));
        if (k === "x") return go(() => void st.stopEnv(env));
        if (k === "r") return go(() => void st.restartEnv(env));
        return;
      }
      if (e.key === ",") return go(() => st.setSettingsOpen(true));
      if (k === "n" && st.projectId && st.projects.length) return go(() => st.setNewEnv(true));
      // like VS Code: fold the sidebar away
      if (k === "b" && st.projectId && st.projects.length) return go(() => st.setSidebarHidden(!st.sidebarHidden));
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);
}
