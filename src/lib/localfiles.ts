// Which files that Git leaves out come along into a new worktree. They are kept as rules (names, `*` allowed; with a `/` it is a path), but
// chosen by ticking what is really there. No runtime imports, so `node --test` can run it directly.

import type { RepoFiles } from "./types";

/** Files that look like local configuration: offered, whether a rule has them or not. */
export const LOOK_FOR = [".env*", "*.env", "*.local", "*.local.*", "*-local.*", "local.settings.json", "*secret*", "*credential*", "*.pem", "*.key", "*.p12", "*.pfx", "*.jks", "*.keystore"];

const glob = (pattern: string, text: string) => new RegExp(`^${pattern.trim().replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i").test(text);
const nameOf = (rel: string) => rel.slice(rel.lastIndexOf("/") + 1);
const isPath = (rule: string) => rule.includes("/");
/** Same rule as `wtops::matches_any`. */
const has = (rule: string, rel: string) => !!rule.trim() && glob(rule, isPath(rule) ? rel : nameOf(rel));

export interface LocalFile {
  name: string;
  /** where it is: the repository, and the folder in it when it is not at its top */
  places: { repo: string; dir: string }[];
  on: boolean;
}

/** One line for a name, whatever number of repositories has it; and one for a name that was written down and is nowhere yet. */
export function localFiles(found: RepoFiles[], rules: string[], usual: string[]): LocalFile[] {
  const rows = new Map<string, LocalFile>();
  for (const { repo, files } of found)
    for (const rel of files) {
      const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
      const by = rules.filter((r) => has(r, rel));
      // (what lies in a hidden folder belongs to tools and old copies, unless its path was written down)
      if (dir.split("/").some((d) => d.startsWith(".")) && !by.some(isPath)) continue;
      const key = nameOf(rel).toLowerCase();
      const row = rows.get(key) ?? { name: nameOf(rel), places: [], on: false };
      row.places.push({ repo, dir });
      row.on ||= by.length > 0;
      rows.set(key, row);
    }
  const all = found.flatMap((r) => r.files);
  for (const rule of rules) if (!usual.includes(rule) && !all.some((rel) => has(rule, rel)) && !rows.has(rule.toLowerCase())) rows.set(rule.toLowerCase(), { name: rule, places: [], on: true });
  return [...rows.values()];
}

/** The rules once this name is ticked or not. A rule with a `*` that had it is replaced by the other names it stood for. */
export function tick(rules: string[], rows: LocalFile[], name: string, on: boolean): string[] {
  if (on) return rules.some((r) => !isPath(r) && glob(r, name)) ? rules : [...rules, name];
  const row = rows.find((r) => r.name === name);
  const rels = (r: LocalFile) => (r.places.length ? r.places.map((p) => (p.dir ? `${p.dir}/${r.name}` : r.name)) : [r.name]);
  const mine = row ? rels(row) : [name];
  const gone = (rule: string) => rule === name || mine.some((rel) => has(rule, rel));
  const out = rules.filter((r) => !gone(r));
  for (const other of rows) if (other !== row && other.on && !rels(other).some((rel) => out.some((r) => has(r, rel)))) out.push(other.name);
  return out;
}
