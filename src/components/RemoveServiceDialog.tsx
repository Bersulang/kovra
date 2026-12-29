import { useState } from "react";
import { api } from "../lib/api";
import { msg } from "../lib/ingest";
import { useStore } from "../lib/store";
import { Button } from "./Button";
import { Modal } from "./ui";
import { t, tr } from "../lib/i18n";

/**
 * 从项目中移除这个服务: every environment loses it, files and worktrees stay, a running service is stopped
 * first. When it is the last service of its repository the question whether the repository goes with it is asked in the same dialog.
 */
export function RemoveServiceDialog({ repo, service, onClose }: { repo: string; service: string; onClose: () => void }) {
  const { projectId, projects, view, reloadProjects, refresh, setUnsaved, notify } = useStore();
  const project = projects.find((p) => p.id === projectId);
  const last = Object.keys(project?.repos.find((r) => r.name === repo)?.services ?? {}).length === 1;
  const [alsoRepo, setAlsoRepo] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = (view?.environments ?? []).filter((e) => e.services.some((s) => s.repo === repo && s.service === service && (s.status === "running" || s.status === "starting"))).length;

  const remove = async () => {
    if (!projectId) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.removeService(projectId, repo, service, last && alsoRepo);
      // the page of the removed service goes: nothing left to guard in its settings
      setUnsaved("service-settings", null);
      await reloadProjects();
      await refresh();
      useStore.getState().select("");
      notify(r.repo_removed ? t("已从项目中移除 {repo}/{service} 和仓库 {repo}", { repo, service }) : t("已从项目中移除 {repo}/{service}", { repo, service }));
      onClose();
    } catch (e) {
      setError(msg(e));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t("从项目中移除这个服务？")}
      width={460}
      onClose={() => !busy && onClose()}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose} disabled={busy}>
            {t("取消")}
          </Button>
          <Button variant="primary" className="btn-danger" busy={busy} onClick={() => void remove()}>
            {t("移除")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4 text-[13px] leading-6 text-fg/90" data-testid="remove-service-dialog">
        <p className="m-0">{tr("将从所有工作树中移除 {span}，不影响本地文件、工作树和分支。", { span: <span className="font-mono font-semibold">
            {repo}/{service}
          </span> })}</p>
        {running > 0 && <p className="m-0 text-warn">{tr("当前有 {running} 个工作树正在运行该服务，移除前会自动停止。", { running })}</p>}
        {last && (
          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-line bg-panel2 px-3.5 py-2.5" data-testid="remove-repo-too">
            <input type="checkbox" checked={alsoRepo} onChange={(e) => setAlsoRepo(e.target.checked)} className="mt-1 h-4 w-4 shrink-0 accent-[var(--accent)]" />
            <span className="min-w-0 text-[13px] leading-5">
              <span className="block ">{tr("同时移除仓库 {repo}", { repo })}</span>
              <span className="block text-muted">{t("这是该仓库的最后一个服务；不勾选则保留仓库，不影响本地文件。")}</span>
            </span>
          </label>
        )}
        {error && (
          <div role="alert" className="whitespace-pre-line rounded-xl border border-[var(--err-bd)] bg-[var(--err-bg)] px-3.5 py-2.5 text-[13px] text-err">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}
