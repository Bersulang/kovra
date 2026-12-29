/** Files that were changed for this computer only: they stay out of the commits until they are put back in. Kept for each worktree. */
import { create } from "zustand";

const KEY = "kovra.git.hold";
const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const load = (): Record<string, string[]> => {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "{}") as Record<string, unknown>;
    return Object.fromEntries(Object.entries(v).filter((e): e is [string, string[]] => Array.isArray(e[1])));
  } catch {
    return {};
  }
};
export const useHold = create<{ held: Record<string, string[]> }>(() => ({ held: load() }));

const NONE: ReadonlySet<string> = new Set();
const sets = new WeakMap<string[], ReadonlySet<string>>();
export function heldOf(held: Record<string, string[]>, path: string): ReadonlySet<string> {
  const l = held[norm(path)];
  if (!l?.length) return NONE;
  if (!sets.has(l)) sets.set(l, new Set(l));
  return sets.get(l)!;
}
export function hold(path: string, files: string[], on: boolean) {
  const { held } = useHold.getState();
  const now = new Set(held[norm(path)] ?? []);
  for (const f of files) if (on) now.add(f); else now.delete(f);
  const next = { ...held, [norm(path)]: [...now] };
  if (!now.size) delete next[norm(path)];
  useHold.setState({ held: next });
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* it is only not remembered */
  }
}
