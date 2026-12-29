/**
 * What the picture needs beyond the open project: the environments of all the others, and for every worktree how many commits have not been
 * pushed and how many files not committed. Read quietly in the background, one thing after the other.
 */
import { create } from "zustand";
import { api } from "./api";
import { patchView, useStore } from "./store";
import { usage } from "./usage";
import type { EnvironmentsView, GitCommit, GitStatus } from "./types";

export interface GitCount {
  ahead: number;
  changes: number;
}
interface Shelf {
  views: Record<string, EnvironmentsView>;
  /** by worktree path */
  git: Record<string, GitCount>;
}
export const useShelf = create<Shelf>(() => ({ views: {}, git: {} }));

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const put = (id: string, view: EnvironmentsView) => {
  const { views } = useShelf.getState();
  // (what ran before the window looked: its last reading holds)
  for (const s of view.environments.flatMap((e) => e.services))
    if (s.status === "running" && !usage.held(s.key).length) usage.record(s.key, s.cpu_pct ?? 0, s.mem_bytes, Math.max(s.started_at_ms ?? 0, Date.now() - 60_000));
  if (!same(views[id], view)) useShelf.setState({ views: { ...views, [id]: view } });
};

let reading = false;
/** The projects that are not open. */
async function readOthers() {
  if (reading) return;
  reading = true;
  try {
    const { projects, projectId } = useStore.getState();
    for (const p of projects) {
      if (p.id === projectId) continue;
      try {
        put(p.id, await api.getEnvironments(p.id));
      } catch {
        /* its capsule keeps what was known; opening it says what is wrong */
      }
    }
  } finally {
    reading = false;
  }
}

let counting = false;
let again = false;
/** What has not been pushed: by the branch's upstream, or, while it has none yet, what a first push would take along. */
const firstPush = new Map<string, { head: string | null; commits: GitCommit[]; total: number }>();
export async function unpushed(projectId: string, path: string, s: GitStatus, want = false): Promise<{ commits: GitCommit[]; total: number }> {
  if (s.upstream) {
    const commits = want && s.ahead ? (await api.gitLog(projectId, path, "head", 0, Math.min(30, s.ahead))).commits.slice(0, s.ahead) : [];
    return { commits, total: s.ahead };
  }
  if (s.detached || !s.branch) return { commits: [], total: 0 };
  const had = firstPush.get(path);
  if (had && had.head === s.head) return had;
  let now = { head: s.head, commits: [] as GitCommit[], total: 0 };
  try {
    const p = await api.gitPushPreview(projectId, path);
    if (p.remotes.length) now = { head: s.head, commits: p.commits.slice(0, 30), total: p.total };
  } catch {
    /* no remote: there is nowhere to push to */
  }
  firstPush.set(path, now);
  return now;
}

/** Commits and files of the open project's worktrees. */
export async function countGit() {
  if (counting) {
    again = true;
    return;
  }
  counting = true;
  try {
    do {
      again = false;
      const { projectId, view, home } = useStore.getState();
      if (!projectId || !view || home) break;
      const paths = [...new Set(view.environments.flatMap((e) => e.members.map((m) => m.worktree)).filter((x): x is string => !!x))];
      for (const path of paths) {
        try {
          const s = await api.gitStatus(projectId, path);
          const next = { ahead: (await unpushed(projectId, path, s)).total, changes: s.entries.filter((e) => e.kind !== "ignored").length };
          const { git } = useShelf.getState();
          if (!same(git[path], next)) useShelf.setState({ git: { ...git, [path]: next } });
        } catch {
          /* not a repository any more, or busy: the beads stay as they were */
        }
      }
    } while (again);
  } finally {
    counting = false;
  }
}

let on = false;
export function initShelf() {
  if (on) return;
  on = true;
  void api.on("service-status", (ev) => {
    const id = ev.key.split("::")[0];
    const { views } = useShelf.getState();
    if (views[id]) useShelf.setState({ views: { ...views, [id]: patchView(views[id], ev) } });
  });
  void api.on("envs-changed", (e) => {
    if (e.project_id === useStore.getState().projectId) return void countGit();
    void api.getEnvironments(e.project_id).then(
      (v) => put(e.project_id, v),
      () => undefined,
    );
  });
  void api.on("git-changed", () => void countGit());
  useStore.subscribe((st, was) => {
    if (st.projectId && st.view && st.view !== was.view) put(st.projectId, st.view);
    if (st.projects !== was.projects) void readOthers();
    if ((st.projectId !== was.projectId || st.home !== was.home || (!!st.view && !was.view)) && !st.home) void countGit();
  });
  void readOthers();
  void countGit();
  const visible = () => document.visibilityState === "visible";
  window.addEventListener("focus", () => (void readOthers(), void countGit()));
  setInterval(() => visible() && void readOthers(), 20_000);
  setInterval(() => visible() && void countGit(), 6_000);
}
