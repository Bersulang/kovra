import { useState } from "react";
import { t } from "../lib/i18n";
import { fileInError } from "../lib/linkify";
import { useStore } from "../lib/store";
import * as termhub from "../lib/termhub";
import type { UnreadableProject } from "../lib/types";
import { Button } from "./Button";
import { Notice } from "./ErrorBoundary";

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
