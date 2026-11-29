import { useEffect, useState } from "react";
import { api } from "./api";
import { useStore } from "./store";
import type { EffectiveService, EnvironmentInfo } from "./types";

/**
 * What every service of the environment really gets (端口, 连接, 额外变量) and where it runs, with the hints of the connections whose
 * target is not in the environment: read again when the project is saved, a port or the stale flag of the environment changes, and
 * (non-main environments) when something the hints depend on changes in the main environment.
 */
export function useEffectiveAll(env: EnvironmentInfo): { list: EffectiveService[] | null; err: string | null } {
  const projectId = useStore((s) => s.projectId);
  const projects = useStore((s) => s.projects);
  const mainSig = useStore((s) => (env.is_main ? "" : (s.view?.environments.find((e) => e.is_main)?.services.map((x) => `${x.key}:${x.port}:${x.status}`).join("|") ?? "")));
  const [list, setList] = useState<EffectiveService[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const sig = env.services.map((s) => `${s.key}:${s.port}`).join("|");
  useEffect(() => {
    if (!projectId) return;
    let alive = true;
    api
      .getEffectiveConfig(projectId, env.id)
      .then((l) => alive && (setList(l), setErr(null)))
      .catch((e) => alive && setErr(String(e instanceof Error ? e.message : e)));
    return () => {
      alive = false;
    };
  }, [projectId, env.id, projects, sig, mainSig]);
  return { list, err };
}

/** The effective configuration of one service (the 环境变量 tab, the service settings). */
export function useEffective(env: EnvironmentInfo, key: string): { cfg: EffectiveService | null; err: string | null } {
  const { list, err } = useEffectiveAll(env);
  return { cfg: list?.find((c) => c.key === key) ?? null, err };
}
