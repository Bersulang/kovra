import { FileText, MoreHorizontal, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { forgetServices } from "../lib/forget";
import { useStore } from "../lib/store";
import type { ProjectSettings, RepoFiles } from "../lib/types";
import { Button } from "./Button";
import { MenuButton } from "./Menu";
import { FieldError, InfoTip, Modal, TextInput, Toggle } from "./ui";
import { t, tr } from "../lib/i18n";

/**
 * 项目设置: the name, which local files a new environment copies, the pre-start installation switch, hidden environments
 * (only when there are some). The naming rules of branches and directories are not here: a new environment's dialog
 * shows the names and lets the user change them; the project file still holds the rules.
 */
export function ProjectSettingsDialog() {
  const { projectId, projects, view, setProjectSettings, reloadProjects, refresh, askConfirm, notify } = useStore();
  const project = projects.find((p) => p.id === projectId);
  const close = () => setProjectSettings(false);
  const [name, setName] = useState(project?.name ?? "");
  const [s, setS] = useState<ProjectSettings | null>(project?.settings ?? null);
  const [copy, setCopy] = useState((project?.settings.copy_files ?? []).join("\n"));
  const [custom, setCustom] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [preview, setPreview] = useState<RepoFiles[] | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);

  // "新建环境时会复制": what the rules select in the main directories (re-read shortly after each edit)
  useEffect(() => {
    if (!project) return;
    const patterns = copy.split("\n").map((l) => l.trim()).filter(Boolean);
    let alive = true;
    const timer = setTimeout(() => {
      api
        .previewLocalFiles(project.id, patterns)
        .then((r) => alive && (setPreview(r), setPreviewError(null)))
        .catch((e) => alive && setPreviewError(String(e instanceof Error ? e.message : e)));
    }, 250);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [project, copy]);

  useEffect(() => {
    if (project && !s) {
      setS(project.settings);
      setCopy(project.settings.copy_files.join("\n"));
    }
  }, [project, s]);
  if (!project || !s) return null;

  const hidden = view?.hidden ?? [];
  const rescan = async () => {
    setScanning(true);
    try {
      const n = await api.rescanLinks(project.id);
      await reloadProjects();
      notify(n ? t("找到 {n} 个指向其它服务的变量，相关服务重启后生效", { n }) : t("没有找到指向其它服务的变量"));
    } catch (e) {
      notify(String(e instanceof Error ? e.message : e), "error");
    } finally {
      setScanning(false);
    }
  };

  const save = async () => {
    setError(null);
    if (!name.trim()) return setError(t("项目名称不能为空"));
    if (name.trim().length > 24) return setError(t("项目名称最长 24 个字符"));
    if (projects.some((p) => p.id !== project.id && p.name.trim().toLowerCase() === name.trim().toLowerCase())) return setError(t("已经有同名的项目"));
    setBusy(true);
    try {
      const files = copy.split("\n").map((l) => l.trim()).filter(Boolean);
      await api.saveProjectSettings(project.id, { ...s, copy_files: files });
      if (name.trim() !== project.name) await api.renameProject(project.id, name.trim());
      await reloadProjects();
      notify(t("已保存"));
      close();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  const remove = () =>
    askConfirm({
      title: t("移除项目“{name}”？", { name: project.name }),
      body: t("只删除 Kovra 的项目文件，不动仓库和工作树。有服务在运行时不能移除。"),
      confirmLabel: t("移除"),
      danger: true,
      onConfirm: async () => {
        try {
          const keys = (view?.environments ?? []).flatMap((e) => e.services.map((s) => s.key));
          await api.deleteProject(project.id);
          close();
          await reloadProjects();
          forgetServices(keys);
          notify(t("已移除“{name}”", { name: project.name }));
        } catch (e) {
          notify(String(e instanceof Error ? e.message : e), "error");
        }
      },
    });

  return (
    <Modal
      title={t("项目设置")}
      width={620}
      onClose={close}
      footer={
        <>
          <MenuButton
            label={t("更多")}
            align="start"
            title={t("更多")}
            items={[
              {
                id: "open-file",
                label: t("在编辑器中打开项目文件"),
                icon: <FileText size={14} />,
                onSelect: async () => {
                  try {
                    const p = await api.openConfig(project.id);
                    if (!("__TAURI_INTERNALS__" in window)) notify(t("将用系统默认程序打开：{p}", { p }));
                  } catch (e) {
                    notify(String(e instanceof Error ? e.message : e), "error");
                  }
                },
              },
              { separator: true },
              { id: "remove", label: t("移除项目…"), icon: <Trash2 size={14} />, danger: true, onSelect: remove },
            ]}
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-panel hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pine"
          >
            <MoreHorizontal size={16} />
          </MenuButton>
          <span className="flex-1" />
          <Button onClick={close}>{t("取消")}</Button>
          <Button variant="primary" disabled={busy} onClick={() => void save()}>
            {t("保存")}
          </Button>
        </>
      }
    >
      <div className="space-y-5 px-5 py-4">
        <section>
          <label htmlFor="proj-name" className="mb-1.5 block text-[13px] ">
            {t("项目名称")}
          </label>
          <TextInput id="proj-name" value={name} onChange={(e) => setName(e.target.value)} />
        </section>

        <section className="border-t border-line pt-4" aria-label={t("新建环境时复制的文件")}>
          <div className="flex items-center gap-1.5 text-[13px] font-semibold">{tr("新建环境时会复制： {infoTip}{button}", { infoTip: <InfoTip text={t("只复制被 git 忽略的本地配置（如 .env.local），不复制 node_modules、.venv、dist 这类目录。")} />, button: <button type="button" aria-expanded={custom} onClick={() => setCustom((c) => !c)} className="ml-auto text-[12px] font-normal text-pine hover:underline dark:text-sprout">
              {custom ? t("收起规则") : t("自定义规则")}
            </button> })}</div>
          <div className="mt-2 rounded-xl border border-line bg-panel2 px-3 py-2.5" data-testid="copy-preview">
            {previewError && <p className="m-0 text-[12px] text-err">{previewError}</p>}
            {!preview && !previewError && <p className="m-0 text-[12px] text-muted">{t("正在读取…")}</p>}
            {preview && (
              <ul className="m-0 list-none space-y-1.5 p-0">
                {preview.map((p) => (
                  <li key={p.repo} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-[13px]" data-repo={p.repo}>
                    <span className="w-28 shrink-0 truncate " title={p.repo}>
                      {p.repo}
                    </span>
                    {p.files.length ? (
                      <span className="flex min-w-0 flex-1 flex-wrap gap-1.5">
                        {p.files.map((f) => (
                          <span key={f} className="rounded-md border border-line bg-panel px-1.5 py-px font-mono text-[12px]">
                            {f}
                          </span>
                        ))}
                      </span>
                    ) : (
                      <span className="text-[12px] text-muted">{t("没有匹配的文件")}</span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
          {custom && (
            <div className="mt-3">
              <label htmlFor="copy-files" className="mb-1 flex items-center gap-1.5 text-[12px] text-muted">
                {t("规则（每行一个，可以用 * 通配）")}
              </label>
              <textarea
                id="copy-files"
                rows={4}
                value={copy}
                placeholder={t("例如 .env.local")}
                onChange={(e) => setCopy(e.target.value)}
                className="w-full rounded-lg border border-line bg-panel px-2.5 py-1.5 font-mono text-[13px] outline-none placeholder:text-faint focus:border-pine"
              />
            </div>
          )}
        </section>

        <section className="border-t border-line pt-4" aria-label={t("启动前准备")}>
          <div className="flex items-center gap-4">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[13px] ">{t("启动前自动安装缺少的依赖")}</div>
              <p className="m-0 text-[12px] text-muted">{t("缺 node_modules 或 Python 虚拟环境时先自动安装")}</p>
            </div>
            <Toggle checked={s.auto_prepare} onChange={(v) => setS({ ...s, auto_prepare: v })} label={t("启动前自动安装缺少的依赖")} />
          </div>
        </section>

        <section className="border-t border-line pt-4" aria-label={t("服务之间的连接")}>
          <div className="flex items-center gap-4">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[13px] ">{t("服务之间的连接")}</div>
              <p className="m-0 text-[12px] text-muted">{t("从配置文件里重新找出哪些环境变量指向其它服务，例如接口地址和 WebSocket 地址")}</p>
            </div>
            <Button variant="soft" data-testid="rescan-links" busy={scanning} onClick={() => void rescan()}>
              {t("重新识别")}
            </Button>
          </div>
        </section>

        {hidden.length > 0 && (
          <section className="border-t border-line pt-4" aria-label={t("已隐藏的环境")}>
            <h3 className="m-0 mb-2 text-[13px] font-semibold">{t("已隐藏的环境")}</h3>
            <ul className="m-0 list-none space-y-1 p-0">
              {hidden.map((h) => (
                <li key={h.id} className="flex items-center gap-3 rounded-lg border border-line px-3 py-1.5">
                  <span className="min-w-0 flex-1 truncate font-mono text-[13px]">{h.name}</span>
                  <Button
                    variant="soft"
                    onClick={async () => {
                      try {
                        await api.unhideEnv(project.id, h.id);
                        await refresh();
                      } catch (e) {
                        notify(String(e instanceof Error ? e.message : e), "error");
                      }
                    }}
                  >
                    {t("重新显示")}
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        )}
        <FieldError>{error}</FieldError>
      </div>
    </Modal>
  );
}
