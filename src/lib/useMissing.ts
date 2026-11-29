import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import { useStore } from "./store";
import type { EnvironmentInfo, RepoFiles } from "./types";

export interface EnvMissing {
  env: EnvironmentInfo;
  repos: RepoFiles[];
  files: string[];
}

/** Local configuration files the worktree environments lack: re-read on focus and after copying. */
export function useEnvsMissingFiles(envs: EnvironmentInfo[]): EnvMissing[] {
  const projectId = useStore((s) => s.projectId);
  const localFilesVersion = useStore((s) => s.localFilesVersion);
  const [byEnv, setByEnv] = useState<Record<string, RepoFiles[]>>({});

  const targets = envs.filter((e) => !e.is_main);
  const sig = targets.map((e) => `${e.id}:${e.members.map((m) => m.worktree ?? "").join(",")}`).join("|");
  const idsRef = useRef<string[]>([]);
  idsRef.current = targets.map((e) => e.id);
  const seqRef = useRef(0);

  const load = useCallback(() => {
    const seq = ++seqRef.current;
    const ids = idsRef.current;
    if (!projectId || !ids.length) {
      setByEnv((prev) => (Object.keys(prev).length ? {} : prev));
      return;
    }
    void Promise.all(
      ids.map((id) =>
        api
          .missingLocalFiles(projectId, id)
          .then((repos) => [id, repos.filter((r) => r.files.length > 0)] as const)
          .catch(() => [id, [] as RepoFiles[]] as const),
      ),
    ).then((pairs) => {
      if (seqRef.current !== seq) return;
      const next: Record<string, RepoFiles[]> = {};
      for (const [id, repos] of pairs) if (repos.length) next[id] = repos;
      setByEnv(next);
    });
  }, [projectId]);

  useEffect(() => {
    setByEnv((prev) => (Object.keys(prev).length ? {} : prev));
  }, [projectId]);

  useEffect(() => {
    load();
  }, [load, sig, localFilesVersion]);

  useEffect(() => {
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [load]);

  return useMemo(
    () =>
      targets.flatMap((env) => {
        const repos = byEnv[env.id];
        if (!repos?.length) return [];
        const files = [...new Set(repos.flatMap((r) => r.files))];
        return files.length ? [{ env, repos, files }] : [];
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sig, byEnv, envs],
  );
}
