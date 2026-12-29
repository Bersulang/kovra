/** Things that are done once: what a project offers, and how the last runs went. */
import { create } from "zustand";
import { api } from "./api";
import { logStore } from "./logmodel";
import { useStore } from "./store";
import type { TaskDef, TaskStatus } from "./types";
import { t } from "./i18n";

interface Tasks {
  /** what each project offers */
  choices: Record<string, TaskDef[]>;
  /** the last run of each, by key */
  runs: Record<string, TaskStatus>;
  /** the one whose output is on screen (its id) */
  open: string | null;
  /** the service whose scripts are on screen (its key) */
  of: string | null;
  run: (id: string, env: string) => Promise<void>;
}

export const useTasks = create<Tasks>((set, get) => ({
  choices: {},
  runs: {},
  open: null,
  of: null,
  async run(id, env) {
    const pid = useStore.getState().projectId;
    if (!pid) return;
    begin();
    try {
      const s = await api.runTask(pid, env, id);
      if (!get().runs[s.key] || get().runs[s.key].started_at_ms < s.started_at_ms) set((st) => ({ runs: { ...st.runs, [s.key]: s } }));
    } catch (e) {
      useStore.getState().notify(String(e instanceof Error ? e.message : e), "error");
    }
  },
}));

let on = false;
function begin() {
  if (on) return;
  on = true;
  void api.on("task-status", (s) => {
    if (s.state === "running") logStore.startRunAt(s.key, s.from_seq);
    useTasks.setState((st) => ({ runs: { ...st.runs, [s.key]: s } }));
  });
  void api.taskRuns().then(
    (list) => {
      useTasks.setState((st) => ({ runs: { ...Object.fromEntries(list.map((s) => [s.key, s])), ...st.runs } }));
      for (const s of list)
        void api.taskLogs(s.key).then((l) => {
          logStore.load(s.key, l);
          logStore.startRunAt(s.key, s.from_seq);
        });
    },
    () => undefined,
  );
}

/** Reads what the project offers. */
export async function taskList(project: string) {
  begin();
  try {
    const list = await api.listTasks(project);
    useTasks.setState((st) => ({ choices: { ...st.choices, [project]: list } }));
  } catch {
    /* nothing to offer */
  }
}

/** the run of a task that was started last, in whichever row */
export function lastRun(project: string, id: string, runs: Record<string, TaskStatus>): TaskStatus | undefined {
  return Object.values(runs)
    .filter((r) => r.project_id === project && r.id === id)
    .sort((a, b) => b.started_at_ms - a.started_at_ms)[0];
}

export function took(s: TaskStatus): string {
  const sec = ((s.ended_at_ms ?? Date.now()) - s.started_at_ms) / 1000;
  return sec < 60 ? t("{n} 秒", { n: sec.toFixed(1) }) : t("{m} 分 {s} 秒", { m: Math.floor(sec / 60), s: Math.round(sec % 60) });
}
