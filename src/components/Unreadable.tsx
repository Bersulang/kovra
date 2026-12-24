import { Check, FolderPlus, SquarePen, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { t } from "../lib/i18n";
import { fileInError } from "../lib/linkify";
import { useStore } from "../lib/store";
import * as termhub from "../lib/termhub";
import type { UnreadableProject } from "../lib/types";
import { Button } from "./Button";
import { Notice } from "./ErrorBoundary";
import type { MenuItem } from "./Menu";

// A project whose file cannot be read: it stays in the list, says what is wrong, and the others work.

/** The items of the project switcher (title bar, macOS sidebar). */
export function useProjectItems(): MenuItem[] {
  const { projects, unreadable, projectId, selectProject, setAddProject, setProjectSettings } = useStore();
  const bad = new Set(unreadable.map((u) => u.id));
  const open = (id: string) => () => (id === projectId ? undefined : void selectProject(id));
  return [
    ...projects.filter((p) => !bad.has(p.id)).map((p) => ({ id: `p-${p.id}`, label: p.name, icon: p.id === projectId ? <Check size={14} /> : undefined, onSelect: open(p.id) })),
    ...unreadable.map((u) => ({ id: `p-${u.id}`, label: t("{name}（文件读不出来）", { name: u.name }), icon: <TriangleAlert size={14} className="text-warn" />, onSelect: open(u.id) })),
    { separator: true },
    { id: "project-settings", label: t("项目设置"), icon: <SquarePen size={14} />, disabled: !!projectId && bad.has(projectId), onSelect: () => setProjectSettings(true) },
    { id: "add-project", label: t("添加项目"), icon: <FolderPlus size={14} />, onSelect: () => setAddProject(true) },
  ];
}

function Actions({ p, small }: { p: UnreadableProject; small?: boolean }) {
  const { reloadProjects } = useStore();
  const [busy, setBusy] = useState(false);
  const at = fileInError(p.error);
  const retry = async () => {
    setBusy(true);
    await reloadProjects();
    setBusy(false);
  };
  const cls = small ? "!h-6" : undefined;
  return (
    <>
      <Button className={cls} variant={small ? undefined : "primary"} data-testid="unreadable-open" title={p.path} onClick={() => termhub.hub.onOpenFile?.(p.path, at?.line ?? 1, at?.col)}>
        {t("打开这个文件")}
      </Button>
      <Button className={cls} busy={busy} data-testid="unreadable-retry" onClick={() => void retry()}>
        {t("重试")}
      </Button>
    </>
  );
}

/** Instead of the pages of a project that could not be read when it was opened. */
export function UnreadablePage({ p }: { p: UnreadableProject }) {
  return (
    <main data-testid="unreadable-page" className="flex h-full min-w-0 flex-1 flex-col bg-panel">
      <Notice title={t("项目“{name}”的文件读不出来", { name: p.name })} detail={p.error} actions={<Actions p={p} />}>
        {t("多半是格式写错了，或者没有存成 UTF-8。改好并保存后，这里会自动恢复；其它项目不受影响。")}
      </Notice>
    </main>
  );
}

/** Above the pages of a project whose file broke while it was open: what is shown is what was read before. */
export function UnreadableBar({ p }: { p: UnreadableProject }) {
  return (
    <div role="alert" data-testid="unreadable-bar" className="flex min-h-9 shrink-0 items-center gap-2 border-b border-line bg-[var(--warn-bg)] px-4 py-1.5 text-[12px]">
      <TriangleAlert size={14} className="shrink-0 text-warn" aria-hidden />
      <span className="min-w-0 flex-1" title={p.error}>
        {t("项目文件读不出来，这里显示的是改动之前的内容。正在运行的服务不受影响，但改好之前不能启动服务。")}
      </span>
      <Actions p={p} small />
    </div>
  );
}
