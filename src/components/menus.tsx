import { Code, Copy, EyeOff, FileText, FolderCog, FolderOpen, Hash, Pencil, Play, Plus, RotateCw, Settings as Cog, Square, SquareTerminal, Trash2 } from "lucide-react";
import { api } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { forgetServices } from "../lib/forget";
import { sourceRows } from "../lib/project";
import { isActive } from "../lib/status";
import { useStore } from "../lib/store";
import type { EnvironmentInfo, ServiceInfo } from "../lib/types";
import type { MenuItem } from "./Menu";
import { t } from "../lib/i18n";

const ic = (el: React.ReactNode) => el;
const sz = 14;

/** The project's file, for what has no field in the settings. */
async function openProjectFile(id: string) {
  const { notify } = useStore.getState();
  try {
    const p = await api.openConfig(id);
    if (!("__TAURI_INTERNALS__" in window)) notify(t("将用系统默认程序打开：{p}", { p }));
  } catch (e) {
    notify(String(e instanceof Error ? e.message : e), "error");
  }
}

/** Take a project out of Kovra; its repositories and worktrees stay. */
function removeProject(id: string) {
  const st = useStore.getState();
  const name = st.projects.find((p) => p.id === id)?.name ?? "";
  st.askConfirm({
    title: t("移除项目“{name}”？", { name }),
    body: t("只删除 Kovra 的项目文件，不动仓库和工作树。有服务在运行时不能移除。"),
    confirmLabel: t("移除"),
    danger: true,
    onConfirm: async () => {
      const now = useStore.getState();
      try {
        const keys = (now.view?.environments ?? []).flatMap((e) => e.services.map((s) => s.key));
        await api.deleteProject(id);
        await now.reloadProjects();
        forgetServices(keys);
        now.notify(t("已移除“{name}”", { name }));
      } catch (e) {
        now.notify(String(e instanceof Error ? e.message : e), "error");
      }
    },
  });
}

/** What can be done with a project (right click on it, "⋯" in the bar). */
export function projectMenu(id: string): MenuItem[] {
  const st = useStore.getState();
  const broken = st.unreadable.some((u) => u.id === id);
  const at = (go: () => void) => () => void (st.projectId === id && st.view ? Promise.resolve(true) : st.selectProject(id)).then((ok) => ok && go());
  const g = useStore.getState;
  return [
    { id: "new-env", label: t("新建工作树"), icon: ic(<Plus size={sz} />), disabled: broken, onSelect: at(() => g().setNewEnv(true)) },
    { id: "add-service", label: t("添加服务…"), icon: ic(<Plus size={sz} />), disabled: broken, onSelect: at(() => g().setAddService(true)) },
    { separator: true },
    { id: "project-settings", label: t("项目设置"), icon: ic(<Cog size={sz} />), disabled: broken, onSelect: at(() => g().setProjectSettings(true)) },
    { id: "project-file", label: t("打开项目文件"), icon: ic(<FileText size={sz} />), onSelect: () => void openProjectFile(id) },
    { separator: true },
    { id: "remove-project", label: t("移除项目…"), icon: ic(<Trash2 size={sz} />), danger: true, disabled: broken, onSelect: at(() => removeProject(id)) },
  ];
}

/** The directories an environment runs from: its worktrees. */
export const envDirs = (env: EnvironmentInfo) => sourceRows(env).map((r) => r.path ?? "").filter(Boolean);
function openInItems(paths: string[], hasPaths: string): MenuItem[] {
  const st = useStore.getState();
  const none = paths.length === 0;
  return [
    { id: "open-explorer", label: t("在资源管理器中打开"), icon: ic(<FolderOpen size={sz} />), disabled: none, why: hasPaths, onSelect: () => void st.openIn("explorer", paths) },
    { id: "open-vscode", label: t("在 VS Code 中打开"), icon: ic(<Code size={sz} />), hidden: !st.tools?.vscode, disabled: none, why: hasPaths, onSelect: () => void st.openIn("vscode", paths) },
    { id: "open-terminal", label: t("在终端中打开"), icon: ic(<SquareTerminal size={sz} />), disabled: none, why: hasPaths, onSelect: () => void st.openIn("terminal", paths) },
  ];
}

/** Rename an environment (double click in the sidebar, or the menu). Only the display name changes. */
export function promptRenameEnv(env: EnvironmentInfo) {
  const st = useStore.getState();
  st.askPrompt({
    title: t("重命名工作树"),
    label: t("工作树名"),
    value: env.name,
    confirmLabel: t("保存"),
    onSubmit: async (v) => {
      const text = v.trim();
      if (!text) return t("工作树名不能为空");
      if ([...text].length > 60) return t("工作树名最长 60 个字符");
      if (text === env.name) return null;
      const taken = [...(st.view?.environments ?? []).filter((e) => e.id !== env.id).map((e) => e.name), ...(st.view?.hidden ?? []).map((h) => h.name)];
      if (taken.some((n) => n.trim().toLowerCase() === text.toLowerCase())) return t("已经有同名的工作树");
      try {
        await api.renameEnv(st.projectId!, env.id, text);
        await useStore.getState().refresh();
        useStore.getState().notify(t("已重命名为“{t}”", { t: text }));
        return null;
      } catch (e) {
        return String(e instanceof Error ? e.message : e);
      }
    },
  });
}

/** What can be done with a copy as a whole and is not on its page. */
export function envMenu(env: EnvironmentInfo): MenuItem[] {
  const st = useStore.getState();
  const own = env.services.filter((s) => isActive(s.status)).length;
  const idle = env.services.some((s) => !isActive(s.status) && s.status !== "external");
  const busy = !!st.pending[`env:${env.id}`];
  return [
    { id: "start", label: own ? t("启动其余的") : t("全部启动"), icon: ic(<Play size={sz} />), hidden: !idle, disabled: busy, onSelect: () => void st.startEnv(env.id) },
    { id: "restart", label: t("全部重启"), icon: ic(<RotateCw size={sz} />), hidden: !own, disabled: busy, onSelect: () => void st.restartEnv(env.id) },
    { id: "stop", label: t("全部停止"), icon: ic(<Square size={sz - 2} />), hidden: !own, disabled: busy, onSelect: () => void st.stopEnv(env.id) },
    { separator: true },
    ...openInItems(envDirs(env), t("这个工作树里没有目录")),
    ...(env.is_main
      ? []
      : ([
          { separator: true },
          { id: "rename", label: t("重命名…"), icon: ic(<Pencil size={sz} />), onSelect: () => promptRenameEnv(env) },
          { id: "adjust", label: t("调整仓库目录…"), icon: ic(<FolderCog size={sz} />), onSelect: () => st.setAdjustRepos(env.id) },
          { id: "hide", label: t("从列表中隐藏"), icon: ic(<EyeOff size={sz} />), tip: t("不删除工作树，只是不再显示。可在项目设置里重新显示。"), onSelect: () => void st.hideEnv(env.id) },
          { id: "delete", label: t("删除工作树…"), icon: ic(<Trash2 size={sz} />), danger: true, onSelect: () => st.setDeleteEnv(env.id) },
        ] as MenuItem[])),
  ];
}

/** Right click on a service: the same as on its page, without going there. */
export function serviceMenu(s: ServiceInfo): MenuItem[] {
  const st = useStore.getState();
  const active = isActive(s.status);
  const pending = !!st.pending[s.key];
  const ext = s.status === "external" ? s.external : null;
  const no = pending || !!s.error;
  return [
    { id: "takeover", label: t("用 Kovra 重启"), icon: ic(<RotateCw size={sz} />), hidden: !ext, disabled: pending, onSelect: () => void st.takeOver(s.key, ext!) },
    { id: "start", label: s.status === "crashed" ? t("重新启动") : t("启动"), icon: ic(<Play size={sz} />), hidden: active || !!ext, disabled: no, why: s.error ?? undefined, onSelect: () => void st.startService(s.key) },
    { id: "restart", label: t("重启"), icon: ic(<RotateCw size={sz} />), hidden: !active, disabled: no, onSelect: () => void st.restartService(s.key) },
    { id: "stop", label: t("停止"), icon: ic(<Square size={sz - 2} />), hidden: !active, disabled: pending, onSelect: () => void st.stopService(s.key) },
    { separator: true },
    {
      id: "copy-url",
      label: t("复制地址"),
      icon: ic(<Copy size={sz} />),
      hidden: !s.url,
      onSelect: async () => {
        if (await copyText(s.url!)) st.notify(t("已复制 {url}", { url: s.url }));
      },
    },
    {
      id: "copy-pid",
      label: t("复制 PID"),
      icon: ic(<Hash size={sz} />),
      hidden: s.pid == null,
      onSelect: async () => {
        if (await copyText(String(s.pid))) st.notify(t("已复制 PID {pid}", { pid: s.pid }));
      },
    },
    { separator: true },
    { id: "settings", label: t("服务设置"), icon: ic(<Cog size={sz} />), onSelect: () => st.openService(s.key, "settings") },
  ];
}

/** Show a service's log file in the file manager. */
export async function openLogFile(s: ServiceInfo) {
  const st = useStore.getState();
  try {
    const p = await api.logFilePath(s.key);
    await api.reveal(p);
    if (!("__TAURI_INTERNALS__" in window)) st.notify(t("日志文件：{p}", { p }));
  } catch (e) {
    st.notify(String(e), "error");
  }
}
