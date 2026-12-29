/** What was done in the worktrees of the open project, read when their list is looked at (and again when Git says that something changed). */
import { create } from "zustand";
import { api } from "./api";
import { useStore } from "./store";
import type { EnvironmentInfo } from "./types";
import { baseNames, madeUp, topOf, type TreeFacts } from "./worktrees";

const KEY = "kovra.trees";
function kept(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}
/** `at`: when each was worked on last. The list is put in order by it, only once all of them are read, so that no row jumps meanwhile. */
export const useTrees = create<{ facts: Record<string, TreeFacts>; at: Record<string, number> }>(() => ({ facts: {}, at: kept() }));

/** path -> what was found, as long as its head is the same */
const known = new Map<string, { head: string | null; f: TreeFacts }>();

async function readOne(project: string, path: string, branch: string | null, names: string[]): Promise<TreeFacts> {
  const st = await api.gitStatus(project, path);
  const had = known.get(path);
  if (had && had.head === st.head && (had.f.subject || (branch && !madeUp(branch)))) return had.f;
  const at = (await api.gitLog(project, path, "head", 0, 1)).commits[0]?.time ?? null;
  let f: TreeFacts = { at, subject: null, top: null };
  // its name says nothing: what was done in it since it was made?
  if (!branch || madeUp(branch)) {
    const all = await Promise.all(names.map((x) => api.gitCompare(project, path, x).catch(() => null)));
    // (the branch it is closest to is the one it came from)
    const from = all.filter((c) => !!c?.base).sort((a, b) => a!.count_cur - b!.count_cur)[0];
    const subject = from?.only_cur[0]?.subject ?? null;
    f = { at, subject, top: subject ? null : topOf(st.entries.filter((e) => e.kind !== "ignored").map((e) => e.path)) };
  }
  known.set(path, { head: st.head, f });
  return f;
}

let busy = false;
let again = false;
export async function readTrees(): Promise<void> {
  if (busy) return void (again = true);
  busy = true;
  try {
    do {
      again = false;
      const { projectId, projects, view } = useStore.getState();
      const project = projects.find((p) => p.id === projectId);
      if (!projectId || !project || !view) break;
      const main = view.environments.find((e) => e.is_main);
      const jobs = view.environments.filter((e) => !e.is_main).flatMap((e: EnvironmentInfo) => e.members.filter((m) => m.worktree).map((m) => ({ repo: m.repo, path: m.worktree!, branch: m.branch })));
      const branches = new Map<string, string[]>();
      // (only asked for the ones whose name says nothing)
      for (const repo of new Set(jobs.filter((j) => !j.branch || madeUp(j.branch)).map((j) => j.repo))) {
        const at = project.repos.find((r) => r.name === repo)?.path;
        const b = at ? await api.gitBranches(projectId, at).catch(() => null) : null;
        branches.set(repo, b ? [...b.local, ...b.remote].map((x) => x.name) : []);
      }
      const next = async () => {
        for (let j = jobs.shift(); j; j = jobs.shift()) {
          const names = baseNames(main?.members.find((m) => m.repo === j!.repo)?.branch ?? null, branches.get(j.repo) ?? [], j.branch);
          const f = await readOne(projectId, j.path, j.branch, names).catch(() => null);
          const { facts } = useTrees.getState();
          if (f && JSON.stringify(facts[j.path]) !== JSON.stringify(f)) useTrees.setState({ facts: { ...facts, [j.path]: f } });
        }
      };
      const paths = jobs.map((j) => j.path);
      await Promise.all([next(), next(), next(), next()]);
      const { facts, at } = useTrees.getState();
      const now = { ...at };
      for (const p of paths) now[p] = facts[p]?.at ?? 0;
      if (JSON.stringify(now) !== JSON.stringify(at)) {
        useTrees.setState({ at: now });
        try {
          localStorage.setItem(KEY, JSON.stringify(now));
        } catch {
          /* it is put in order again next time */
        }
      }
    } while (again);
  } finally {
    busy = false;
  }
}
