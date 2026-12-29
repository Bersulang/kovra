// What a worktree is about, for a list in which most of them were made by an AI tool: such a one has a name that says nothing (a random one, or
// none at all), so its title comes from what was done in it. No runtime imports, so `node --test` can run it directly.

/** What Git tells about one worktree of a repository. */
export interface TreeFacts {
  /** its last commit (Unix seconds) */
  at: number | null;
  /** the title of its last own commit; null: it has none, or was not asked */
  subject: string | null;
  /** the folder in which all of its changes are */
  top: string | null;
}

const PREFIX = /^(feature|feat|fix|bugfix|hotfix|chore|release|refactor|task|dev)\//i;
/** Same as `envs::strip_branch_prefix`. */
export const stripPrefix = (branch: string) => (PREFIX.test(branch) ? branch.replace(PREFIX, "") || branch : branch);
const dirOf = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? p;

/** A name a tool made up: `worktree-bright-running-fox`, `claude/gallant-knuth-1a2b3c`, a bare hash. */
export const madeUp = (branch: string) => /^(worktree-|claude\/|codex\/|cursor\/)([a-z]+-){1,2}[a-z0-9]+$/.test(branch) || /^[0-9a-f]{4,40}$/.test(branch);

/** Its title, or `in` for "the changes in this folder": the name the user gave, a branch that says something, the last commit, the folder. */
export function treeTitle(env: { name: string; members: { worktree: string | null; branch: string | null }[] }, facts: Record<string, TreeFacts | undefined>): { text: string } | { in: string } {
  const own = env.members.filter((m) => m.worktree);
  const auto = own.some((m) => (m.branch ? stripPrefix(m.branch) === env.name : dirOf(m.worktree!) === env.name));
  if (!auto || own.some((m) => m.branch && !madeUp(m.branch))) return { text: env.name };
  const known = own.map((m) => facts[m.worktree!]).filter((f): f is TreeFacts => !!f);
  const said = [...known].sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).find((f) => f.subject)?.subject;
  if (said) return { text: said };
  const top = known.find((f) => f.top)?.top;
  return top ? { in: top } : { text: env.name };
}

/** The deepest folder (two levels at most) that holds every one of these files. */
export function topOf(paths: string[]): string | null {
  if (!paths.length) return null;
  const first = paths[0].split("/").slice(0, -1);
  let n = first.length;
  for (const p of paths) {
    const d = p.split("/").slice(0, -1);
    let i = 0;
    while (i < n && d[i] === first[i]) i++;
    n = i;
  }
  return n ? first.slice(0, Math.min(n, 2)).join("/") : null;
}

/** The branches a worktree may have been made from: the one the main directory is on and the usual ones, of those that exist. */
export function baseNames(main: string | null, branches: string[], own: string | null): string[] {
  const usual = ["main", "master", "develop", "dev", "trunk"];
  const all = [...(main ? [main] : []), ...usual.flatMap((b) => [b, `origin/${b}`])];
  return [...new Set(all)].filter((b) => b !== own && branches.includes(b));
}
