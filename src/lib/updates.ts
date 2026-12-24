// In-app updates: the state of 设置 → 关于 → 检查更新 and the quiet check some seconds after start.
// The work is done by the backend (check_update / install_update); the browser demo answers them too (?update=…).

import { create } from "zustand";
import { api, isTauri } from "./api";
import { t } from "./i18n";
import { useStore } from "./store";
import type { UpdateInfo } from "./types";
import { BACKGROUND_DELAY_MS, checkDue, percentOf } from "./updatecheck";

export type UpdatePhase = "idle" | "checking" | "uptodate" | "available" | "downloading" | "installing" | "error";

interface UpdateUi {
  phase: UpdatePhase;
  /** the newer version, from `available` on */
  info: UpdateInfo | null;
  /** download progress, whole percent; null while the size is unknown */
  percent: number | null;
  error: string | null;
  /** what failed, so that 重试 repeats it */
  failed: "check" | "install" | null;
  check: () => Promise<void>;
  install: () => Promise<void>;
}

const LAST_KEY = "kovra.update.checked";
const lastCheck = (): number | null => {
  try {
    const v = localStorage.getItem(LAST_KEY);
    return v === null ? null : Number(v);
  } catch {
    return null;
  }
};
const markChecked = () => {
  try {
    localStorage.setItem(LAST_KEY, String(Date.now()));
  } catch {
    /* no storage: the check just runs every start */
  }
};

const busy = (p: UpdatePhase) => p === "checking" || p === "downloading" || p === "installing";

export const useUpdate = create<UpdateUi>((set, get) => ({
  phase: "idle",
  info: null,
  percent: null,
  error: null,
  failed: null,
  async check() {
    if (busy(get().phase)) return;
    set({ phase: "checking", error: null, failed: null });
    try {
      const r = await api.checkUpdate();
      markChecked();
      set(r.available ? { phase: "available", info: r.available } : { phase: "uptodate", info: null });
    } catch (e) {
      set({ phase: "error", error: String(e), failed: "check" });
    }
  },
  async install() {
    const { phase, info } = get();
    if (!info || (phase !== "available" && phase !== "error")) return;
    // an update restarts Kovra, which stops the services: ask first when some are running
    const running = await api.runningSummary().then((s) => s.count, () => 0);
    if (running > 0) {
      const go = await new Promise<boolean>((resolve) =>
        useStore.getState().askConfirm({
          title: t("更新并重启 Kovra？"),
          body: t("更新会重启 Kovra，正在运行的 {n} 个服务会被停止。", { n: running }),
          confirmLabel: t("更新并重启"),
          onConfirm: () => resolve(true),
          onCancel: () => resolve(false),
        }),
      );
      if (!go) return;
    }
    // …and before unsaved work goes with the window
    if (!(await new Promise<boolean>((done) => useStore.getState().guard(() => done(true), () => done(false))))) return;
    set({ phase: "downloading", percent: null, error: null, failed: null });
    const off = await api.on("update-progress", (p) => {
      if (get().phase !== "downloading") return;
      const percent = p.total ? percentOf(p.downloaded, p.total) : null;
      // the whole file is there: the installer takes over from here
      set(p.total && p.downloaded >= p.total ? { phase: "installing", percent: 100 } : { percent });
    });
    try {
      await api.installUpdate();
      // (the real app has exited by now; the demo stays here)
      set({ phase: "installing", percent: 100 });
    } catch (e) {
      set({ phase: "error", error: String(e), failed: "install" });
    } finally {
      off();
    }
  },
}));

let notified: string | null = null;
let scheduled = false;

/** The quiet check: some seconds after start, when the setting is on and the last check is over a day old. No toast on errors. */
export function scheduleBackgroundCheck(): void {
  if (scheduled) return;
  scheduled = true;
  // (the demo can shorten the wait for its tests: ?updatedelay=ms)
  const demo = Number(new URLSearchParams(window.location.search).get("updatedelay"));
  const delay = !isTauri && demo > 0 ? demo : BACKGROUND_DELAY_MS;
  setTimeout(() => void backgroundCheck(), delay);
}

async function backgroundCheck(): Promise<void> {
  const st = useStore.getState();
  if (!st.settings?.auto_check_updates || !checkDue(lastCheck(), Date.now())) return;
  if (busy(useUpdate.getState().phase)) return;
  try {
    const r = await api.checkUpdate();
    markChecked();
    if (!r.available || busy(useUpdate.getState().phase)) return;
    useUpdate.setState({ phase: "available", info: r.available, error: null, failed: null });
    // once per version and run
    if (notified === r.available.version) return;
    notified = r.available.version;
    useStore.getState().notify(t("Kovra v{version} 可以更新了", { version: r.available.version }), "info", { label: t("查看"), fn: () => useStore.getState().setSettingsOpen(true, "about") }, { life: 15_000 });
  } catch {
    /* quiet: the next start (or 检查更新) tries again */
  }
}
