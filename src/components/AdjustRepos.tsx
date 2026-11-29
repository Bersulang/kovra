import { TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { dirName } from "../lib/project";
import { isActive } from "../lib/status";
import { useStore } from "../lib/store";
import type { EnvironmentInfo, WorktreeOption } from "../lib/types";
import { Button } from "./Button";
import { InfoTip, Modal, Select } from "./ui";
import { paren, sep, t, tr } from "../lib/i18n";

const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/**
 * 调整仓库目录 (right click on an environment): for each repository the environment uses one of its worktrees,
 * or leaves the repository out of the environment. The result is remembered.
 */
export function AdjustRepos({ env }: { env: EnvironmentInfo }) {
  const { projectId, setAdjustRepos, refresh, notify } = useStore();
  const [wts, setWts] = useState<Record<string, WorktreeOption[]>>({});
  /** repo -> undefined (unchanged) | "" (not in this environment) | path */
  const [pending, setPending] = useState<Record<string, string | undefined>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = () => setAdjustRepos(null);

  useEffect(() => {
    if (!projectId) return;
    let alive = true;
    for (const m of env.members) {
      api
        .repoWorktrees(projectId, m.repo)
        .then((list) => alive && setWts((w) => ({ ...w, [m.repo]: list })))
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
  }, [projectId, env.members]);

  const changed = Object.entries(pending).filter(([, v]) => v !== undefined);
  const current = (repo: string, wt: string | null) => (pending[repo] === undefined ? (wt ?? "") : pending[repo]!);
  const ownCount = env.members.filter((m) => current(m.repo, m.worktree) !== "").length;
  const runningAffected = changed.flatMap(([repo]) => env.services.filter((s) => s.repo === repo && isActive(s.status)));

  const save = async () => {
    if (!projectId) return;
    if (ownCount === 0) return setError(t("环境至少要有一个自己的工作树。不想要这个环境，请用“从列表中隐藏”或“删除环境”。"));
    setBusy(true);
    setError(null);
    try {
      for (const [repo, v] of changed) await api.setMember(projectId, env.id, repo, v ? v : null);
      await refresh();
      notify(runningAffected.length ? t("已保存。{p0} 正在运行，重启后才会使用新的工作树", { p0: [...new Set(runningAffected.map((s) => s.repo))].join(sep()) }) : t("已保存"));
      close();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t("调整仓库目录 · {name}", { name: env.name })}
      width={600}
      onClose={close}
      footer={
        <>
          <span className="mr-auto text-[12px] text-muted">{changed.length ? t("有改动尚未保存") : t("改动会被记住，优先于自动归组")}</span>
          <Button onClick={close}>{t("取消")}</Button>
          <Button variant="primary" disabled={busy || !changed.length} onClick={() => void save()}>
            {t("保存")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4">
        <p className="m-0 flex items-center gap-1.5 text-[13px] text-muted">
          {t("每个仓库用哪个目录运行")} <InfoTip text={t("选这个仓库在本环境用哪个工作树；不放进来的仓库不会随环境启动。")} />
        </p>
        <ul className="m-0 list-none space-y-2.5 p-0">
          {env.members.map((m) => {
            const list = wts[m.repo] ?? [];
            const value = current(m.repo, m.worktree);
            const p = pending[m.repo];
            const services = env.services.filter((s) => s.repo === m.repo);
            const active = services.some((s) => isActive(s.status));
            return (
              <li key={m.repo} className="rounded-xl border border-line bg-panel px-4 py-3" data-repo={m.repo}>
                <div className="flex items-center gap-3">
                  <span className="w-28 shrink-0 truncate text-[14px] font-semibold" title={m.repo}>
                    {m.repo}
                  </span>
                  <div className="min-w-0 flex-1">
                    <Select
                      aria-label={t("{repo} 使用的目录", { repo: m.repo })}
                      mono
                      value={value}
                      onChange={(v) => {
                        const base = m.worktree ?? "";
                        setPending((x) => ({ ...x, [m.repo]: norm(v) === norm(base) ? undefined : v }));
                      }}
                      options={[
                        { value: "", label: t("不在这个环境里"), text: t("不在这个环境里") },
                        ...list.map((w) => ({
                          value: w.path,
                          label: `${dirName(w.path)}${paren(w.branch ?? "detached")}${w.is_main_dir ? t(" · 主目录") : ""}`,
                          hint: w.used_by && norm(w.path) !== norm(m.worktree ?? "") ? t("{used_by} 在用", { used_by: w.used_by }) : undefined,
                        })),
                        ...(value && !list.some((w) => norm(w.path) === norm(value)) ? [{ value, label: dirName(value) }] : []),
                      ]}
                    />
                  </div>
                </div>
                {m.worktree && m.single_omitted.length > 0 && p === undefined && (
                  <p className="mb-0 mt-2 flex items-center gap-1.5 text-[12px] text-muted">{tr("{p0} 为固定端口，所有环境共用主环境里的这一份 {infoTip}", { p0: m.single_omitted.map((o) => o.service).join(sep()), infoTip: <InfoTip text={t("其他环境不会重复启动该服务，这里的工作树只用于修改代码。")} /> })}</p>
                )}
                {active && p !== undefined && (
                  <p className="mb-0 mt-2 flex items-center gap-1.5 text-[12px] text-warn">{tr("{triangleAlert}  {p1} 正在运行：保存后需要重启才会使用新的目录。", { triangleAlert: <TriangleAlert size={13} />, p1: services.filter((s) => isActive(s.status)).map((s) => s.service).join(sep()) })}</p>
                )}
              </li>
            );
          })}
        </ul>
        {error && (
          <div role="alert" className="rounded-xl border border-[var(--err-bd)] bg-[var(--err-bg)] px-3.5 py-2.5 text-[13px] text-err">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}
