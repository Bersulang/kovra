// In-app updates: the state of 设置 → 关于 → 检查更新, and the quiet work behind 自动更新: it asks some seconds after start and then once an
// hour, downloads what is newer, and leaves 重启更新 in the side bar until it is pressed. Nothing is installed without that press.
// The work is done by the backend (check_update / download_update / install_update); the browser demo answers them too (?update=…).

import { create } from "zustand";
import { api, isTauri } from "./api";
import { t } from "./i18n";
import { useStore } from "./store";
import type { UpdateInfo } from "./types";
import { BACKGROUND_DELAY_MS, checkDue, percentOf, TICK_MS } from "./updatecheck";

/** `ready`: it is downloaded and verified, only the restart is missing */
export type UpdatePhase = "idle" | "checking" | "uptodate" | "available" | "downloading" | "ready" | "installing" | "error";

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
  /** gets the newer version and does not install it; a failure is quiet (the next look tries again) */
  download: () => Promise<void>;
  install: () => Promise<void>;
}

const auto = () => !!useStore.getState().settings?.auto_check_updates;
const busy = (p: UpdatePhase) => p === "checking" || p === "downloading" || p === "installing";
/** the last check of this run that was answered */
let last: number | null = null;

export const useUpdate = create<UpdateUi>((set, get) => {
  /** Runs `work` while the progress is shown. */
  const watched = async (work: () => Promise<unknown>, whole: () => void) => {
    const off = await api.on("update-progress", (p) => {
      if (get().phase !== "downloading") return;
      set({ percent: p.total ? percentOf(p.downloaded, p.total) : null });
      if (p.total && p.downloaded >= p.total) whole();
    });
    try {
      await work();
    } finally {
      off();
    }
  };
  return {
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
        last = Date.now();
        set(r.available ? { phase: "available", info: r.available } : { phase: "uptodate", info: null });
        if (r.available && auto()) void get().download();
      } catch (e) {
        set({ phase: "error", error: String(e), failed: "check" });
      }
    },
    async download() {
      if (!get().info || get().phase !== "available") return;
      set({ phase: "downloading", percent: null, error: null, failed: null });
      try {
        await watched(() => api.downloadUpdate(), () => undefined);
        set({ phase: "ready", percent: null });
      } catch {
        // (the button still gets it by hand, and says then what is wrong)
        set({ phase: "available", percent: null });
      }
    },
    async install() {
      const { phase, info } = get();
      if (!info || (phase !== "available" && phase !== "ready" && phase !== "error")) return;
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
      if (busy(get().phase)) return;
      set({ phase: get().phase === "ready" ? "installing" : "downloading", percent: null, error: null, failed: null });
      try {
        // the whole file is there: the installer takes over from here
        await watched(() => api.installUpdate(), () => set({ phase: "installing", percent: 100 }));
        // (the real app has exited by now; the demo stays here)
        set({ phase: "installing", percent: 100 });
      } catch (e) {
        set({ phase: "error", error: String(e), failed: "install" });
      }
    },
  };
});

let scheduled = false;

/** 自动更新: some seconds after start, then for as long as Kovra runs. No message on errors: the next look tries again. */
export function scheduleBackgroundCheck(): void {
  if (scheduled) return;
  scheduled = true;
  // (the demo can shorten the wait for its tests: ?updatedelay=ms)
  const demo = Number(new URLSearchParams(window.location.search).get("updatedelay"));
  const delay = !isTauri && demo > 0 ? demo : BACKGROUND_DELAY_MS;
  setTimeout(() => {
    void look();
    setInterval(() => void look(), TICK_MS);
    // back from sleep, back on the network, the window is opened from the tray, the setting is switched on
    window.addEventListener("online", () => void look());
    document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && void look());
    let was = auto();
    useStore.subscribe(() => {
      const is = auto();
      if (is && !was) void look();
      was = is;
    });
  }, delay);
}

let looking = false;
async function look(): Promise<void> {
  const u = useUpdate.getState();
  if (looking || !auto() || busy(u.phase)) return;
  looking = true;
  try {
    if (checkDue(last, Date.now())) {
      const r = await api.checkUpdate();
      last = Date.now();
      const now = useUpdate.getState();
      if (busy(now.phase)) return;
      if (!r.available) {
        if (now.info) useUpdate.setState({ phase: "idle", info: null, error: null, failed: null });
        return;
      }
      // (what is downloaded stays good until there is a still newer one)
      if (now.phase !== "ready" || now.info?.version !== r.available.version) useUpdate.setState({ phase: "available", info: r.available, error: null, failed: null });
    }
    await useUpdate.getState().download();
  } catch {
    /* quiet */
  } finally {
    looking = false;
  }
}
