// Looking into the folders the user picked: shared by 添加项目 and 添加服务 > 添加仓库.

import { api } from "./api";
import { CUSTOM, SKIP, AUTO, samePath, type Answer, type Candidate } from "./project";
import type { Launcher, RepoInspection, ServiceDef } from "./types";
import { sep, t } from "./i18n.ts";

export const msg = (e: unknown) => String(e instanceof Error ? e.message : e);

const lastSegment = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/**
 * Look into picked folders: the repositories found in them (each inspected), and what is wrong with the others. `current` is what
 * was found before (the same repository is never listed twice). `needsList` is true when the picks were not simply one
 * repository each, so that the user should look at the list before anything is created.
 */
export async function ingestPicks(picks: string[], current: Candidate[]): Promise<{ list: Candidate[]; needsList: boolean }> {
  const list = [...current];
  let needsList = false;
  const add = async (path: string) => {
    if (list.some((c) => samePath(c.path, path))) return;
    try {
      const ins = await api.inspectRepo(path);
      if (list.some((c) => samePath(c.path, ins.path))) return;
      list.push({ path: ins.path, name: ins.name, inspection: ins, checked: true });
    } catch (e) {
      list.push({ path, name: lastSegment(path), error: msg(e), checked: false });
    }
  };
  for (const pick of picks) {
    let found: { name: string; path: string }[] = [];
    try {
      found = await api.findRepos(pick);
    } catch (e) {
      list.push({ path: pick, name: lastSegment(pick), error: msg(e), checked: false });
      needsList = true;
      continue;
    }
    if (found.length === 0) {
      // not a repository and nothing below it: inspect_repo gives the useful message (nearest parent repository)
      await add(pick);
      needsList = true;
      continue;
    }
    if (found.length > 1 || !samePath(found[0].path, pick)) needsList = true;
    for (const f of found) await add(f.path);
  }
  return { list, needsList };
}

/** What the backend makes of each chosen preset (`launcher_service`), by repository path. */
export async function presetServices(items: Candidate[], answers: Record<string, Answer>): Promise<Record<string, ServiceDef>> {
  const built: Record<string, ServiceDef> = {};
  for (const c of items) {
    const a = answers[c.path];
    if (c.checked && c.inspection && a && a.launcher && a.launcher !== SKIP && a.launcher !== CUSTOM && a.launcher !== AUTO) built[c.path] = await api.launcherService(c.path, a.launcher);
  }
  return built;
}

/** What detection found in a repository, in words: "Vite"、".kovra.yaml"、"Maven（2 个服务）". */
export function describeCandidate(ins: RepoInspection, launchers: Launcher[]): string {
  if (ins.kind === "kovra") return ".kovra.yaml";
  const names = [...new Set(Object.values(ins.matched).map((m) => launchers.find((l) => l.id === m.launcher)?.name ?? m.launcher))];
  const n = Object.keys(ins.services).length;
  return (names.join(sep()) || ins.kind) + (n > 1 ? t("（{n} 个服务）", { n }) : "");
}
