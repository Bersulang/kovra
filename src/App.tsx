import { scheduleBackgroundCheck } from "./lib/updates";
import { useEffect, useRef, useState } from "react";
import { AddProject } from "./components/AddProject";
import { MissingFilesDialog, NewBranchDialog, SwitchConfirm, SwitchFailDialog } from "./components/BranchDialogs";
import { CloseConfirm, ConflictDialog, DeleteEnvDialog, GlobalConfirm, PromptDialog } from "./components/Dialogs";
import { ExtBatchDialog, ExtConflictDialog } from "./components/ExternalKill";
import { ExternalPage } from "./components/ExternalPage";
import { EmptyState } from "./components/EmptyState";
import { AdjustRepos } from "./components/AdjustRepos";
import { CommandPalette } from "./components/CommandPalette";
import { GitPage } from "./components/GitPage";
import { Main } from "./components/Main";
import { Button } from "./components/Button";
import { ErrorBoundary, PlainScreen } from "./components/ErrorBoundary";
import { AddServiceDialog } from "./components/AddServiceDialog";
import { NewEnvDialog } from "./components/NewEnvDialog";
import { ProjectSettingsDialog } from "./components/ProjectSettings";
import { SettingsDialog } from "./components/SettingsDialog";
import { SidebarDock } from "./components/SidebarDock";
import { MacChrome, TitleBar } from "./components/TitleBar";
import { LogsPage } from "./components/LogsPage";
import { PortConflictDialog } from "./components/PortConflictDialog";
import { EffectiveVarsModal } from "./components/VarsTab";
import { Toasts } from "./components/Toasts";
import { TooltipHost } from "./components/Tooltip";
import { UnreadablePage } from "./components/Unreadable";
import { Skeleton } from "./components/ui";
import * as termhub from "./lib/termhub";
import { fileInError } from "./lib/linkify";
import { openView } from "./lib/gitactions";
import { initGitEvents, useGitUi } from "./lib/gitstore";
import { api, isTauri } from "./lib/api";
import { sourceRows } from "./lib/project";
import { useShortcuts } from "./lib/shortcuts";
import { useStore, type SettingsTab } from "./lib/store";
import { resolveLang, setLang, t } from "./lib/i18n";
import { initMacMenu, isMac } from "./lib/platform";
import { useUpdate } from "./lib/updates";

const params = new URLSearchParams(window.location.search);
const themeParam = params.get("theme");

function useTheme() {
  const pref = useStore((s) => s.settings?.theme);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const want = themeParam === "dark" || themeParam === "light" ? themeParam : (pref ?? "system");
      const dark = want === "dark" || (want === "system" && mq.matches);
      document.documentElement.dataset.theme = dark ? "dark" : "light";
      // the title bar follows (null = whatever the system says)
      void api.setWindowTheme(want === "system" ? null : dark ? "dark" : "light");
      requestAnimationFrame(termhub.retheme);
    };
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [pref]);
}

/**
 * The interface language (设置 → 通用 → 语言). It is set while the root renders, before anything below it reads a text,
 * and the root re-renders on every change of the settings: a new language reaches the whole tree at once, no restart.
 */
function useLanguage() {
  const pref = useStore((s) => s.settings?.language);
  const [system, setSystem] = useState<string | null>(null);
  useEffect(() => void api.systemLanguage().then(setSystem).catch(() => undefined), []);
  // until the settings are read, the first guess of i18n.ts stands (the demo's data is built in it)
  if (pref) setLang(resolveLang(pref, system));
}

/** What the main area shows while the environments are being read: the shape of the page, not an empty space. */
function EnvSkeleton() {
  return (
    <main className="flex h-full min-w-0 flex-1 flex-col" aria-busy="true" aria-label={t("正在读取环境")} data-testid="env-skeleton">
      <div className="flex items-center gap-3 border-b border-line bg-panel px-5 py-3.5">
        <Skeleton className="h-6 w-40" />
        <Skeleton className="h-6 w-20 !rounded-full" />
        <span className="flex-1" />
        <Skeleton className="h-8 w-24" />
        <Skeleton className="h-8 w-24" />
      </div>
      <div className="grid gap-3.5 px-6 py-5 [grid-template-columns:repeat(auto-fill,minmax(280px,1fr))]">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-[220px] !rounded-xl" />
        ))}
      </div>
    </main>
  );
}

/**
 * Screenshots / demos only (mock mode): `?open=new-env|add-project|adjust-repos|project-settings|delete-env|settings|palette|close-confirm|conflict|external|ext-batch|external-conflict|git-graph|git` (`ggrepo=<repo>` picks the repository; `git` shows the commit tab, `gittab=log` the log; `gitfile=<path>` opens the diff of a file; `gittab=stash`, `gitdialog=conflicts|stash`, `mergefile=<path>`),
 * and `?svc=<repo>/<service>&tab=terminal|vars|settings&adv=1` shows a service page of the environment `env`.
 */
function useDemoOpen(ready: boolean, hasView: boolean) {
  const done = useRef(false);
  useEffect(() => {
    const what = params.get("open");
    const svc = params.get("svc");
    if (isTauri || (!what && !svc) || done.current || !ready || !hasView) return;
    done.current = true;
    const s = useStore.getState();
    if (svc) {
      const tab = params.get("tab");
      const row = s.view?.environments.find((e) => e.id === s.selectedEnv)?.services.find((x) => `${x.repo}/${x.service}` === svc);
      if (row) {
        s.openService(row.key, tab === "settings" ? "settings" : "terminal", params.get("adv") === "1");
        if (tab === "vars") s.openVarsModal(row.key);
      }
    }
    if (what === "new-env") s.setNewEnv(true);
    else if (what === "add-project") s.setAddProject(true);
    else if (what === "add-service") s.setAddService(true);
    else if (what === "adjust-repos") s.setAdjustRepos(s.selectedEnv);
    else if (what === "project-settings") s.setProjectSettings(true);
    else if (what === "delete-env") s.setDeleteEnv(s.selectedEnv);
    else if (what === "settings") s.setSettingsOpen(true, (params.get("stab") as SettingsTab | null) ?? undefined);
    else if (what === "palette") s.setPaletteOpen(true);
    else if (what === "git-graph" || what === "git") {
      const env = s.view?.environments.find((e) => e.id === s.selectedEnv);
      const rows = env ? sourceRows(env).filter((r) => r.kind !== "absent" && r.path) : [];
      const want = params.get("ggrepo");
      const row = rows.find((r) => r.repo === want) ?? rows[0];
      if (row) {
        const wantTab = params.get("gittab");
        s.openGit(what === "git-graph" || wantTab === "log" ? "log" : wantTab === "stash" ? "stash" : "commit", row.repo, row.path ?? undefined);
        // `gitdialog=conflicts|stash`, `mergefile=<path>`: the conflict list, the stash dialog, the merge tool of a file
        const dlg = params.get("gitdialog");
        const mergeFile = params.get("mergefile");
        if (dlg === "conflicts") useGitUi.getState().setDialog({ kind: "conflicts", path: row.path ?? "" });
        else if (dlg === "stash") useGitUi.getState().setDialog({ kind: "stash", path: row.path ?? "" });
        else if (dlg === "remotes" || dlg === "compareRefs") useGitUi.getState().setDialog({ kind: dlg, path: row.path ?? "" });
        //: `gitdialog=merge|rebaseOnto[&target=<ref>]|shelve|patchApply|patchCreate[&files=a,b]|gotoRef`
        else if (dlg === "merge" || dlg === "rebaseOnto") useGitUi.getState().setDialog({ kind: dlg, path: row.path ?? "", target: params.get("target") ?? undefined });
        else if (dlg === "shelve") useGitUi.getState().setDialog({ kind: "shelve", path: row.path ?? "", files: (params.get("files") ?? "").split(",").filter(Boolean) });
        else if (dlg === "patchApply") useGitUi.getState().setDialog({ kind: "patchApply", path: row.path ?? "" });
        else if (dlg === "continueDirty") useGitUi.getState().setDialog({ kind: "continueDirty", path: row.path ?? "", files: ["src/api/client.ts", "src/store/user.ts"], stop: t("4be1c7a feat: 订单导出 CSV") });
        else if (dlg === "gotoRef") useGitUi.getState().setDialog({ kind: "gotoRef", path: row.path ?? "" });
        else if (dlg === "patchCreate") useGitUi.getState().setDialog({ kind: "patchCreate", path: row.path ?? "", source: { kind: "changes", files: (params.get("files") ?? "src/views/Order.vue,src/utils/format.ts").split(",") } });
        // `viewfile=<path>[&annotate=1][&viewrev=<hash>]`, `viewhist=<path>`: the file viewer and the history of a file
        const vf = params.get("viewfile");
        const vh = params.get("viewhist");
        if (vf) openView(row.path ?? "", { kind: "file", file: vf, rev: params.get("viewrev"), annotate: params.get("annotate") === "1" });
        if (vh) openView(row.path ?? "", { kind: "history", file: vh, rev: null, now: vh });
        if (mergeFile) useGitUi.getState().setMerge({ path: row.path ?? "", file: mergeFile });
        const file = params.get("gitfile");
        if (file) useGitUi.getState().patchWt(row.path ?? "", { openFile: file });
      }
    }
    else if (what === "close-confirm")
      useStore.setState({
        closeConfirm: {
          count: 4,
          services: [
            { key: "demo::682-login::web/web", status: "running" },
            { key: "demo::pay-page::image-api/api", status: "starting" },
            { key: "demo::main::image-api/api", status: "running" },
            { key: "demo::main::auth/api", status: "running" },
          ],
        },
      });
    else if (what === "conflict")
      useStore.setState({
        conflict: {
          env: "682-login",
          restart: false,
          conflicts: [{ worktree: "C:\\Users\\demo\\code\\web", env: t("主环境"), services: ["web/web"] }],
        },
      });
    else if (what === "external-conflict")
      void api.listExternal().then((items) =>
        useStore.setState({ extConflict: { env: "main", restart: false, blocks: items.filter((p) => p.services.length).map((p) => ({ key: p.services[0].key, service: p.services[0].service, port: p.services[0].port, process: p })) } }),
      );
    else if (what === "external") s.openExternal();
    else if (what === "ext-batch") void api.listExternal().then((items) => s.setExtBatch(items.filter((p) => p.ghost)));
  }, [ready, hasView]);
}

export default function App() {
  const { ready, fatal, projects, unreadable, projectId, view, selectedEnv, init, addProject, newEnv, addService, adjustRepos, paletteOpen, projectSettings, deleteEnv, settingsOpen, closeConfirm, conflict, extConflict, extBatch, externalPage, confirm, prompt, switchAsk, switchFail, newBranch, missingAsk, gitPage, logsPage, portFix, varsModalKey, sel, tabs } = useStore();
  const setAddProject = useStore((s) => s.setAddProject);
  const sidebarHidden = useStore((s) => s.sidebarHidden);
  useTheme();
  useLanguage();
  useEffect(() => {
    void init();
  }, [init]);
  useDemoOpen(ready, !!view || projects.length === 0);
  const none = projects.length + unreadable.length === 0;
  const broken = unreadable.find((u) => u.id === projectId);
  useEffect(() => {
    if (ready) scheduleBackgroundCheck();
  }, [ready]);
  useEffect(() => initGitEvents(), []);

  // Suppress native WebView2 browser context menu everywhere except editable text inputs
  useEffect(() => {
    const onCtx = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      const target = e.target;
      if (target instanceof HTMLElement && target.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')) return;
      e.preventDefault();
    };
    window.addEventListener("contextmenu", onCtx);
    return () => window.removeEventListener("contextmenu", onCtx);
  }, []);

  useShortcuts();
  // macOS: the menu bar's items without a key of their own
  useEffect(
    () =>
      initMacMenu((id) => {
        const st = useStore.getState();
        if (id === "about") st.setSettingsOpen(true, "about");
        else if (id === "updates") (st.setSettingsOpen(true, "about"), void useUpdate.getState().check());
        else if (id === "add-project") st.setAddProject(true);
        else if (!st.projectId || !st.projects.length) return;
        else if (id === "nav-processes") st.openProcesses();
        else if (id === "nav-logs") st.openLogs();
        else if (id === "nav-external") st.openExternal();
        else if (id === "nav-git") st.openGit("commit");
      }),
    [],
  );

  if (!ready) return <div className="flex h-full items-center justify-center text-muted">{t("正在加载…")}</div>;
  const badFile = fatal ? fileInError(fatal) : null;
  if (fatal)
    return (
      <>
        <PlainScreen
          testid="fatal"
          title={t("无法读取数据")}
          detail={fatal}
          actions={
            <>
              <Button variant="primary" data-testid="fatal-retry" onClick={() => void init()}>
                {t("重试")}
              </Button>
              {badFile && (
                <Button data-testid="fatal-open" title={badFile.file} onClick={() => termhub.hub.onOpenFile?.(badFile.file, badFile.line, badFile.col)}>
                  {t("打开这个文件")}
                </Button>
              )}
            </>
          }
        >
          {badFile ? t("Kovra 的一个数据文件读不出来，多半是格式写错了。改好这个文件，再点「重试」。") : null}
        </PlainScreen>
        {closeConfirm && <CloseConfirm summary={closeConfirm} />}
        <Toasts />
      </>
    );

  const env = view?.environments.find((e) => e.id === selectedEnv);
  const adjustEnv = adjustRepos ? view?.environments.find((e) => e.id === adjustRepos) : undefined;
  // going to another page tries again after one that failed to draw
  const where = [projectId, gitPage?.tab, gitPage?.path, externalPage, logsPage, env?.id, env && sel[env.id], env && tabs[(sel[env.id] ?? "").slice(2)]].join("|");
  const page = (
    <div className={`island flex min-w-0 flex-1 ${gitPage ? "" : "overflow-hidden rounded-[10px] bg-panel"}`}>
      <ErrorBoundary area="page" resetKey={where}>
        {gitPage ? (
          <GitPage key={projectId ?? ""} />
        ) : externalPage ? (
          <ExternalPage />
        ) : logsPage ? (
          <LogsPage key={projectId ?? ""} />
        ) : env ? (
          <Main key={env.id} env={env} />
        ) : view ? (
          <main className="flex flex-1 items-center justify-center text-muted">{t("这个项目里还没有可用的环境（仓库路径可能失效了）。")}</main>
        ) : broken ? (
          <UnreadablePage p={broken} />
        ) : (
          <EnvSkeleton />
        )}
      </ErrorBoundary>
    </div>
  );
  const empty = (
    <div className="island flex min-w-0 flex-1 overflow-hidden rounded-[10px] bg-panel">
      <EmptyState onCreate={() => setAddProject(true)} />
    </div>
  );
  return (
    <div className={`flex h-full bg-app ${isMac ? "flex-row" : "flex-col"}`} data-testid="app-shell">
      {isMac ? (
        // macOS (like Codex): the sidebar runs the full height on the window's glass, flush with its edges; the page column
        // (toolbar on top) fills the rest. The traffic lights and the one sidebar toggle stay put in the corner (MacChrome).
        <>
          {!none && <SidebarDock />}
          <div className="mac-content flex min-w-0 flex-1 flex-col" data-canvas={gitPage ? "" : undefined} data-flush={none || sidebarHidden ? "" : undefined}>
            <TitleBar />
            <div className="mac-page flex min-h-0 flex-1">{none ? empty : page}</div>
          </div>
          <MacChrome />
        </>
      ) : (
        <>
          <TitleBar />
          <div className="flex min-h-0 flex-1 gap-1 px-1 pb-1">
            {none ? (
              empty
            ) : (
              <>
                <SidebarDock />
                {page}
              </>
            )}
          </div>
        </>
      )}

      {addProject && <AddProject onClose={() => setAddProject(false)} />}
      {newEnv && projectId && <NewEnvDialog />}
      {addService && <AddServiceDialog />}
      {adjustEnv && <AdjustRepos key={adjustEnv.id} env={adjustEnv} />}
      {projectSettings && <ProjectSettingsDialog />}
      {deleteEnv && <DeleteEnvDialog envId={deleteEnv} />}
      {settingsOpen && <SettingsDialog />}
      {paletteOpen && <CommandPalette />}
      {portFix && (
        <PortConflictDialog
          key={typeof portFix === "string" ? portFix : portFix.key}
          svcKey={typeof portFix === "string" ? portFix : portFix.key}
          initialChoice={typeof portFix === "string" ? undefined : portFix.choice}
        />
      )}
      {varsModalKey && <EffectiveVarsModal svcKey={varsModalKey} />}
      {closeConfirm && <CloseConfirm summary={closeConfirm} />}
      {conflict && <ConflictDialog env={conflict.env} conflicts={conflict.conflicts} restart={conflict.restart} />}
      {extConflict && <ExtConflictDialog env={extConflict.env} blocks={extConflict.blocks} />}
      {extBatch && <ExtBatchDialog procs={extBatch} />}
      {newBranch && <NewBranchDialog key={newBranch.worktree} />}
      {switchAsk && <SwitchConfirm ask={switchAsk} />}
      {switchFail && <SwitchFailDialog fail={switchFail} />}
      {missingAsk && <MissingFilesDialog ask={missingAsk} />}
      {confirm && <GlobalConfirm />}
      {prompt && <PromptDialog key={prompt.title + prompt.value} />}
      <Toasts />
      <TooltipHost />
    </div>
  );
}
