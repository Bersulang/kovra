import { Check, Eye } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { api } from "../lib/api";
import { localFiles, LOOK_FOR, tick } from "../lib/localfiles";
import { DEFAULT_SETTINGS } from "../lib/project";
import { displayName } from "../lib/status";
import { useStore } from "../lib/store";
import type { ProjectSettings, RepoFiles } from "../lib/types";
import { comma } from "./shell/data";
import { Row } from "./shell/Settings";
import { FieldError, Modal, TextInput, Toggle } from "./ui";
import { t } from "../lib/i18n";

const text = (e: unknown) => String(e instanceof Error ? e.message : e);
const split = (s: string) => s.split(/[,，\n]/).map((x) => x.trim().replace(/\\/g, "/").replace(/^\.?\//, "")).filter(Boolean);

/**
 * 项目设置: its name, which local files a new worktree brings along (the ones that are there, to be ticked), whether missing dependencies are installed, and the worktrees that were hidden (when
 * there are some). Like the settings of a service nothing has to be confirmed. What is done with a project as a whole (removing it, opening
 * its file) is in its menu; the naming rules of worktrees are in the project file, a new worktree's dialog shows the names.
 */
export function ProjectSettingsDialog() {
  const { projectId, projects, view, setProjectSettings, reloadProjects, refresh } = useStore();
  const project = projects.find((p) => p.id === projectId);
  const s = project?.settings;
  const [name, setName] = useState(project?.name ?? "");
  const [nameError, setNameError] = useState("");
  const [rules, setRules] = useState(s?.copy_files ?? []);
  const [more, setMore] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(0);
  const [found, setFound] = useState<RepoFiles[] | null>(null);
  // (the lines stay where they are while they are ticked)
  const order = useRef<string[]>([]);
  const queue = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    if (!saved) return;
    const timer = setTimeout(() => setSaved(0), 2000);
    return () => clearTimeout(timer);
  }, [saved]);

  // what is there in the main directories; read again when a name is added that was not looked for
  const id = project?.id;
  const asked = [...new Set([...LOOK_FOR, ...rules])].join("\n");
  useEffect(() => {
    if (!id) return;
    let on = true;
    api.previewLocalFiles(id, asked.split("\n")).then(
      (r) => on && setFound(r),
      (e) => on && setError(text(e)),
    );
    return () => void (on = false);
  }, [id, asked]);
  if (!project || !s) return null;

  const run = (go: () => Promise<unknown>) => {
    queue.current = queue.current.then(async () => {
      try {
        await go();
        await reloadProjects();
        setError("");
        setSaved(Date.now());
      } catch (e) {
        setError(text(e));
      }
    });
  };
  const put = (patch: Partial<ProjectSettings>) =>
    run(() => api.saveProjectSettings(project.id, { ...(useStore.getState().projects.find((p) => p.id === project.id)?.settings ?? s), ...patch }));
  const rename = () => {
    const n = name.trim();
    const wrong = !n
      ? t("项目名称不能为空")
      : n.length > 24
        ? t("项目名称最长 24 个字符")
        : projects.some((p) => p.id !== project.id && p.name.trim().toLowerCase() === n.toLowerCase())
          ? t("已经有同名的项目")
          : "";
    setNameError(wrong);
    if (!wrong && n !== project.name) run(() => api.renameProject(project.id, n));
  };
  const choose = (next: string[]) => {
    setRules(next);
    put({ copy_files: next });
  };
  const add = () => {
    const names = split(more).filter((x) => !rules.includes(x));
    setMore("");
    if (names.length) choose([...rules, ...names]);
  };
  const close = () => {
    // (a field that is still being written in is left, which saves it)
    (document.activeElement as HTMLElement | null)?.blur?.();
    setProjectSettings(false);
  };
  const enter = (e: KeyboardEvent<HTMLInputElement>) => e.key === "Enter" && !e.nativeEvent.isComposing && e.currentTarget.blur();

  const files = localFiles(found ?? [], rules, DEFAULT_SETTINGS.copy_files);
  if (found && !order.current.length) order.current = [...files].sort((a, b) => Number(b.on) - Number(a.on)).map((f) => f.name);
  for (const f of files) if (found && !order.current.includes(f.name)) order.current.push(f.name);
  files.sort((a, b) => order.current.indexOf(a.name) - order.current.indexOf(b.name));
  const all = project.repos.map((r) => ({ repo: r.name, service: "" }));
  const placed = (p: { repo: string; dir: string }) => [all.length > 1 ? displayName({ repo: p.repo, service: "" }, all) : "", p.dir].filter(Boolean).join("/");
  const hidden = view?.hidden ?? [];
  return (
    <Modal
      title={t("项目设置")}
      width={460}
      onClose={close}
      badges={
        <span role="status" className="set-said" data-testid="project-said">
          {saved > 0 && (
            <>
              <Check size={14} />
              {t("已保存")}
            </>
          )}
        </span>
      }
    >
      <div className="set" data-in data-testid="project-settings">
        <div className="set-in">
          {error && (
            <p role="alert" className="bad">
              {error}
            </p>
          )}
          <section>
            <label htmlFor="proj-name">{t("名称§项目")}</label>
            <TextInput id="proj-name" value={name} invalid={!!nameError} spellCheck={false} onChange={(e) => (setName(e.target.value), setNameError(""))} onBlur={rename} onKeyDown={enter} />
            <FieldError>{nameError}</FieldError>
          </section>
          <section>
            <label htmlFor="more-files">
              {t("新工作树带上的文件")}
              <small>{t("Git 不管的本地配置，没有它们新工作树可能跑不起来")}</small>
            </label>
            <div className="set-picks" data-testid="copy-files">
              {files.map((f) => {
                const where = f.places.map(placed).filter(Boolean).join(comma());
                return (
                  <label key={f.name} data-file={f.name}>
                    <input type="checkbox" checked={f.on} onChange={(e) => choose(tick(rules, files, f.name, e.target.checked))} />
                    <code>{f.name}</code>
                    <span data-tip={where.length > 34 ? where : undefined}>{f.places.length ? where : t("现在没有这个文件")}</span>
                  </label>
                );
              })}
              <TextInput id="more-files" className="font-mono" spellCheck={false} aria-label={t("还要带上的文件")} placeholder={t("还要带上别的，写文件名")} value={more} onChange={(e) => setMore(e.target.value)} onBlur={add} onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && (e.preventDefault(), add())} />
            </div>
          </section>
          <section>
            <Row label={t("启动前自动安装依赖")} note={t("缺 node_modules 或 Python 虚拟环境时先装好")}>
              <Toggle checked={s.auto_prepare} label={t("启动前自动安装依赖")} onChange={(v) => put({ auto_prepare: v })} />
            </Row>
          </section>
          {hidden.length > 0 && (
            <section data-testid="hidden-envs">
              <label>{t("隐藏的工作树")}</label>
              {hidden.map((h) => (
                <Row key={h.id} label={h.name}>
                  <button type="button" className="pill" onClick={() => run(() => api.unhideEnv(project.id, h.id).then(refresh))}>
                    <Eye />
                    {t("重新显示")}
                  </button>
                </Row>
              ))}
            </section>
          )}
        </div>
      </div>
    </Modal>
  );
}
