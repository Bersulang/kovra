import { FolderOpen } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { fmtBytes } from "../lib/gitchanges";
import { useStore } from "../lib/store";
import type { EnvironmentInfo, RepoCandidates } from "../lib/types";
import { Button } from "./Button";
import { Modal, Skeleton } from "./ui";
import { t, tr } from "../lib/i18n";

const keyOf = (repo: string, path: string) => `${repo}\u0000${path}`;

/**
 * 补齐配置文件: the git-ignored files of the main directories (.env, local settings, keys …) the environment's worktrees
 * lack. The ones the project's copy list names are ticked; the others (anything that looks like configuration) are
 * offered unticked. Nothing is ever overwritten.
 */
export function FillFilesDialog({ env, onClose }: { env: EnvironmentInfo; onClose: () => void }) {
  const { projectId, projects, notify, reloadProjects } = useStore();
  const project = projects.find((p) => p.id === projectId);
  const [repos, setRepos] = useState<RepoCandidates[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!projectId) return;
    let live = true;
    api
      .scanLocalFiles(projectId, env.id)
      .then((r) => {
        if (!live) return;
        setRepos(r);
        setPicked(new Set(r.flatMap((g) => g.files.filter((f) => f.suggested).map((f) => keyOf(g.repo, f.path)))));
      })
      .catch((e) => live && setError(String(e instanceof Error ? e.message : e)));
    return () => {
      live = false;
    };
  }, [projectId, env.id]);

  const all = useMemo(() => (repos ?? []).flatMap((g) => g.files.map((f) => ({ repo: g.repo, ...f, key: keyOf(g.repo, f.path) }))), [repos]);
  const chosen = all.filter((f) => picked.has(f.key));
  const extra = chosen.filter((f) => !f.suggested);
  const many = (repos?.length ?? 0) > 1;

  const toggle = (keys: string[], on: boolean) =>
    setPicked((s) => {
      const n = new Set(s);
      keys.forEach((k) => (on ? n.add(k) : n.delete(k)));
      return n;
    });

  const copy = async () => {
    if (!projectId || !chosen.length) return;
    setBusy(true);
    setError(null);
    try {
      const picks = (repos ?? []).map((g) => ({ repo: g.repo, files: chosen.filter((f) => f.repo === g.repo).map((f) => f.path) })).filter((p) => p.files.length);
      const done = await api.copyChosenLocalFiles(projectId, env.id, picks);
      const n = done.reduce((s, d) => s + d.files.length, 0);
      if (remember && extra.length && project) {
        const add = [...new Set(extra.map((f) => f.path))].filter((p) => !project.settings.copy_files.includes(p));
        if (add.length) {
          await api.saveProjectSettings(project.id, { ...project.settings, copy_files: [...project.settings.copy_files, ...add] });
          await reloadProjects();
        }
      }
      notify(n ? t("已从主目录复制 {n} 个文件{p1}", { n, p1: remember && extra.length ? t("，并记入了复制规则") : "" }) : t("这些文件已经在了，没有复制"));
      useStore.setState((s) => ({ localFilesVersion: s.localFilesVersion + 1 }));
      onClose();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t("从主目录补齐配置文件")}
      onClose={onClose}
      width={640}
      footer={
        <div className="flex w-full items-center gap-3">
          {extra.length > 0 ? (
            <label className="flex min-w-0 items-center gap-2 text-[12px] text-muted" data-testid="fill-remember">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              <span className="truncate">{tr("以后新建环境时也复制勾选的其它 {extraCount} 个文件", { extraCount: extra.length })}</span>
            </label>
          ) : (
            <span className="text-[12px] text-faint">{t("已存在的文件不会被覆盖")}</span>
          )}
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-testid="fill-ok" disabled={!chosen.length || busy} busy={busy} onClick={() => void copy()}>
            {chosen.length ? t("复制 {chosenCount} 个文件", { chosenCount: chosen.length }) : t("复制")}
          </Button>
        </div>
      }
    >
      <div className="px-5 py-4 text-[13px]" data-testid="fill-dialog">
        <p className="m-0 mb-3 text-muted">{tr("勾选要从主目录复制到「{name}」的本地配置文件（被 git 忽略，不会自动带入工作树）。", { name: env.name })}</p>
        {error && (
          <div role="alert" className="mb-3 rounded-md bg-[var(--bad-bg)] px-3 py-2 text-[12px] text-err">
            {error}
          </div>
        )}
        {!repos && !error && (
          <div className="space-y-2">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-7 w-full" />
            ))}
          </div>
        )}
        {repos && all.length === 0 && (
          <div className="rounded-lg border border-dashed border-line2 px-4 py-6 text-center text-faint" data-testid="fill-empty">
            {t("没有需要补齐的配置文件。")}
          </div>
        )}
        {repos && all.length > 0 && (
          <div className="overflow-hidden rounded-lg border border-line">
            {repos
              .filter((g) => g.files.length)
              .map((g) => (
                <RepoGroup key={g.repo} group={g} showHeader={many} picked={picked} onToggle={toggle} />
              ))}
          </div>
        )}
      </div>
    </Modal>
  );
}

function RepoGroup({ group, showHeader, picked, onToggle }: { group: RepoCandidates; showHeader: boolean; picked: Set<string>; onToggle: (keys: string[], on: boolean) => void }) {
  const { openIn } = useStore();
  const keys = group.files.map((f) => keyOf(group.repo, f.path));
  const n = keys.filter((k) => picked.has(k)).length;
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (box.current) box.current.indeterminate = n > 0 && n < keys.length;
  }, [n, keys.length]);
  return (
    <div className="border-t border-line first:border-t-0" data-fill-repo={group.repo}>
      <div className={`flex h-9 items-center gap-2.5 bg-subtle px-3 ${showHeader ? "" : "border-b border-line"}`}>
        <input ref={box} type="checkbox" aria-label={t("全选 {repo}", { repo: group.repo })} checked={n === keys.length} onChange={(e) => onToggle(keys, e.target.checked)} />
        <span className="shrink-0 font-semibold">{group.repo}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-faint" title={group.worktree}>
          → {group.worktree}
        </span>
        <button type="button" title={t("在资源管理器中打开工作树")} aria-label={t("打开工作树")} onClick={() => void openIn("explorer", [group.worktree])} className="shrink-0 rounded p-1 text-faint hover:bg-hover hover:text-fg">
          <FolderOpen size={13} />
        </button>
        <span className="shrink-0 text-[12px] text-faint tnum">
          {n}/{keys.length}
        </span>
      </div>
      <ul className="m-0 list-none p-0">
        {group.files.map((f) => {
          const k = keyOf(group.repo, f.path);
          return (
            <li key={k}>
              <label className="flex h-8 cursor-pointer items-center gap-2.5 px-3 pl-[34px] hover:bg-hover" data-fill-file={f.path}>
                <input type="checkbox" checked={picked.has(k)} onChange={(e) => onToggle([k], e.target.checked)} />
                <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]" title={f.path}>
                  {f.path}
                </span>
                {f.suggested && (
                  <span className="shrink-0 rounded-[4px] bg-accent-bg2 px-1.5 text-[11px] leading-[18px] text-accent" title={t("项目设置里的复制规则选中了它")}>
                    {t("复制规则")}
                  </span>
                )}
                <span className="w-16 shrink-0 text-right text-[12px] text-faint tnum">{fmtBytes(f.size)}</span>
              </label>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
