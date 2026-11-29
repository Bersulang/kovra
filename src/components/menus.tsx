import { ArrowUpRight, Cpu, Code, Copy, ExternalLink, EyeOff, FileText, FolderOpen, Hash, Pencil, Pin, Play, Plus, RotateCw, Settings as Cog, SlidersHorizontal, Square, SquareTerminal, Trash2, FolderCog, Eraser, Undo2 } from "lucide-react";
import { api } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { extKey } from "../lib/external";
import { sourceRows } from "../lib/project";
import { isActive } from "../lib/status";
import { useStore } from "../lib/store";
import * as termhub from "../lib/termhub";
import type { EnvironmentInfo, ServiceInfo } from "../lib/types";
import type { MenuItem } from "./Menu";
import { t } from "../lib/i18n";

const ic = (el: React.ReactNode) => el;
const sz = 14;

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
    title: t("重命名环境"),
    label: t("环境名"),
    value: env.name,
    confirmLabel: t("保存"),
    onSubmit: async (v) => {
      const text = v.trim();
      if (!text) return t("环境名不能为空");
      if ([...text].length > 60) return t("环境名最长 60 个字符");
      if (text === env.name) return null;
      const taken = [...(st.view?.environments ?? []).filter((e) => e.id !== env.id).map((e) => e.name), ...(st.view?.hidden ?? []).map((h) => h.name)];
      if (taken.some((n) => n.trim().toLowerCase() === text.toLowerCase())) return t("已经有同名的环境");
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

/** Menu of an environment: the sidebar's right click (`full` = false) and the header's "⋯" (`full` = true, with what the buttons do not cover). */
export function envMenu(env: EnvironmentInfo, opts: { full?: boolean } = {}): MenuItem[] {
  const st = useStore.getState();
  const anyActive = env.services.some((s) => isActive(s.status));
  const anyIdle = env.services.some((s) => !isActive(s.status));
  const busy = !!st.pending[`env:${env.id}`];
  const items: MenuItem[] = [];
  // in the header the buttons already are 全部启动 / 全部重启 (whichever fits) and 停止: the menu has the rest
  items.push({ id: "start", label: t("启动全部"), icon: ic(<Play size={sz} />), disabled: !anyIdle || busy, why: busy ? t("正在执行") : t("所有服务都在运行"), hidden: !!opts.full, onSelect: () => void st.startEnv(env.id) });
  items.push({ id: "stop", label: t("停止全部"), icon: ic(<Square size={sz - 2} />), disabled: !anyActive || busy, why: busy ? t("正在执行") : t("没有运行中的服务"), hidden: !!opts.full, onSelect: () => void st.stopEnv(env.id) });
  items.push({ id: "restart", label: t("重启全部"), icon: ic(<RotateCw size={sz} />), disabled: env.status === "stopped" || busy, why: busy ? t("正在执行") : t("没有运行中的服务"), hidden: !!opts.full && !anyIdle, onSelect: () => void st.restartEnv(env.id) });
  items.push({ separator: true });
  items.push(...openInItems(envDirs(env), t("这个环境里没有目录")));
  items.push({ separator: true });
  items.push({ id: "add-service", label: t("添加服务…"), icon: ic(<Plus size={sz} />), tip: t("给项目添加仓库或服务，所有环境都会多出它"), onSelect: () => st.setAddService(true) });
  if (!env.is_main) {
    items.push({ separator: true });
    items.push({ id: "rename", label: t("重命名…"), icon: ic(<Pencil size={sz} />), onSelect: () => promptRenameEnv(env) });
    items.push({ id: "adjust", label: t("调整仓库目录…"), icon: ic(<FolderCog size={sz} />), onSelect: () => st.setAdjustRepos(env.id) });
  }
  if (opts.full) {
    items.push({ separator: true });
    items.push({
      id: "project-file",
      label: t("在编辑器中打开项目文件"),
      icon: ic(<FileText size={sz} />),
      onSelect: async () => {
        if (!st.projectId) return;
        try {
          const p = await api.openConfig(st.projectId);
          if (!("__TAURI_INTERNALS__" in window)) st.notify(t("将用系统默认程序打开：{p}", { p }));
        } catch (e) {
          st.notify(String(e), "error");
        }
      },
    });
  }
  if (!env.is_main) {
    items.push({ separator: true });
    items.push({ id: "hide", label: t("从列表中隐藏"), icon: ic(<EyeOff size={sz} />), tip: t("不删除工作树，只是不再显示。可在项目设置里重新显示。"), onSelect: () => void st.hideEnv(env.id) });
    items.push({ id: "delete", label: t("删除环境…"), icon: ic(<Trash2 size={sz} />), danger: true, onSelect: () => st.setDeleteEnv(env.id) });
  }
  return items;
}

const SERVICE_OPEN: (s: ServiceInfo) => MenuItem[] = (s) => {
  const st = useStore.getState();
  const running = s.status === "running" && !!s.url;
  return s.url
    ? [
        { id: "open-url", label: t("打开地址"), icon: ic(<ExternalLink size={sz} />), disabled: !running, why: t("服务运行后可访问"), onSelect: () => void api.openUrl(s.url!) },
        {
          id: "copy-url",
          label: t("复制地址"),
          icon: ic(<Copy size={sz} />),
          onSelect: async () => {
            if (await copyText(s.url!)) st.notify(t("已复制 {url}", { url: s.url }));
          },
        },
      ]
    : [];
};

/** Menu of one service row (right click, menu key, Shift+F10). */
export function serviceMenu(s: ServiceInfo): MenuItem[] {
  const st = useStore.getState();
  const active = isActive(s.status);
  const pending = !!st.pending[s.key];
  const dir = s.worktree ? [s.worktree] : [];
  return [
    ...(s.status === "external" && s.external
      ? [
          { id: "takeover", label: t("接管"), icon: ic(<ArrowUpRight size={sz} />), disabled: pending, tip: t("结束外部进程，再用当前命令在 Kovra 的终端里启动"), onSelect: () => void st.takeOver(s.key, s.external!) },
          { id: "ext-details", label: t("查看外部进程"), icon: ic(<Cpu size={sz} />), onSelect: () => st.openExternal({ expand: extKey(s.external!) }) },
        ]
      : active
      ? [
          { id: "stop", label: t("停止"), icon: ic(<Square size={sz - 2} />), disabled: pending, onSelect: () => void st.stopService(s.key) },
          { id: "restart", label: t("重启"), icon: ic(<RotateCw size={sz} />), disabled: pending, onSelect: () => void st.restartService(s.key) },
        ]
      : [
          { id: "start", label: s.status === "crashed" ? t("重新启动") : t("启动"), icon: ic(<Play size={sz} />), disabled: pending || !!s.error, why: s.error ? t("仓库不可用") : undefined, onSelect: () => void st.startService(s.key) },
          { id: "restart", label: t("重启"), icon: ic(<RotateCw size={sz} />), disabled: pending || !!s.error, why: s.error ? t("仓库不可用") : undefined, onSelect: () => void st.restartService(s.key) },
        ]),
    { separator: true },
    { id: "reset-cmd", label: t("恢复默认命令"), icon: ic(<Undo2 size={sz} />), hidden: s.custom_command == null, onSelect: () => void st.resetCommand(s.key) },
    { id: "pin-cmd", label: t("设为固定启动命令"), icon: ic(<Pin size={sz} />), hidden: s.custom_command == null, onSelect: () => void st.pinCommand(s.key) },
    ...SERVICE_OPEN(s),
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
    ...openInItems(dir, t("没有可打开的目录")),
    { separator: true },
    { id: "env-vars", label: t("生效的环境变量"), icon: ic(<SlidersHorizontal size={sz} />), onSelect: () => st.openVarsModal(s.key) },
    { id: "settings", label: t("服务设置"), icon: ic(<Cog size={sz} />), onSelect: () => st.openService(s.key, "settings") },
  ] as MenuItem[];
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

/** "⋯" of the service page. */
export function serviceMoreMenu(s: ServiceInfo): MenuItem[] {
  const st = useStore.getState();
  const dir = s.worktree ? [s.worktree] : [];
  return [
    { id: "log-file", label: t("打开日志文件"), icon: ic(<FileText size={sz} />), onSelect: () => void openLogFile(s) },
    {
      id: "copy-all",
      label: t("复制全部输出"),
      icon: ic(<Copy size={sz} />),
      onSelect: async () => {
        const id = s.term ?? st.svcTerms[s.key];
        const h = id ? termhub.getHandle(id) : undefined;
        const text = h ? termhub.allText(h) : "";
        if (await copyText(text)) st.notify(t("已复制 {p0} 行输出", { p0: text ? text.split("\n").length : 0 }));
      },
    },
    { id: "clear", label: t("清屏"), icon: ic(<Eraser size={sz} />), onSelect: () => void st.clearLogs([s.key]) },
    { id: "env-vars", label: t("查看生效环境变量"), icon: ic(<SlidersHorizontal size={sz} />), onSelect: () => st.openVarsModal(s.key) },
    { separator: true },
    ...openInItems(dir, t("没有可打开的目录")),
    { separator: true },
    ...SERVICE_OPEN(s).filter((i) => i.id === "copy-url"),
    {
      id: "copy-pid",
      label: t("复制 PID"),
      icon: ic(<Hash size={sz} />),
      hidden: s.pid == null,
      onSelect: async () => {
        if (await copyText(String(s.pid))) st.notify(t("已复制 PID {pid}", { pid: s.pid }));
      },
    },
  ] as MenuItem[];
}
