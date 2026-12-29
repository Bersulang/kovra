import { openMergeDialog, openPatchApply, openRebaseDialog, openShelve } from "../lib/gittoolactions";
import { ArrowUpRight, Boxes, Cpu, Download, FolderPlus, GitBranch, GitCommitHorizontal, GitGraph, Play, Plus, RotateCw, Settings as Cog, Square, SquareTerminal, FileText, CornerDownLeft, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { portQuery } from "../lib/external";
import { openPush, updateProject } from "../lib/gitactions";
import { runSync, useGitUi } from "../lib/gitstore";
import { openStash } from "../lib/gitstashactions";
import { keys } from "../lib/format";
import { isImeKey, useEscape } from "../lib/keys";
import { EASE, still, useLeave, useScrimLeave } from "../lib/motion";
import { loadRecent, pushRecent, rank, saveRecent } from "../lib/palette";
import { sourceRows } from "../lib/project";
import { displayName, envTone, isActive, serviceTone, type DotTone } from "../lib/status";
import { takePaletteReturn, useStore } from "../lib/store";
import { Dot } from "./Dot";
import { openLogFile } from "./menus";
import { useTasks } from "../lib/tasks";
import { labels, lang, t } from "../lib/i18n";

type Group = "project" | "proc" | "batch" | "jump" | "action";
const GROUP_LABEL = labels({ project: "项目", proc: "服务", batch: "批量", jump: "前往", action: "操作" });

interface Cmd {
  id: string;
  group: Group;
  label: string;
  icon?: ReactNode;
  tone?: DotTone;
  /** the shortcut the command also has */
  keys?: string;
  /** a command that opens a service: which one (the palette lists the open environment's first) */
  opens?: string;
  run: () => void;
}

const ORDER: Group[] = ["project", "proc", "jump", "batch", "action"];
const ic = 13;

/** Everything the palette can do right now, from what is on screen: services, environments and the few global actions. */
function useCommands(): Cmd[] {
  /** the row whose sheet is open: what is run once runs there */
  const sheetEnv = () => {
    const s = useStore.getState();
    const cur = s.selectedEnv ? (s.sel[s.selectedEnv] ?? "") : "";
    return cur.startsWith("s:") ? s.selectedEnv : null;
  };
  const choices = useTasks((s) => s.choices);
  const { projects, view, selectedEnv, sel, projectId, termTab, tabs, gitPage, logsPage, externalPage } = useStore();
  const st = useStore.getState;
  const out: Cmd[] = [];
  if (view && projectId) {
    const envs = view.environments;
    const here = envs.find((e) => e.id === selectedEnv);
    const open = (envId: string, key: string) => () => {
      st().selectEnv(envId);
      st().openService(key);
    };
    envs.forEach((e, i) => {
      const ctrlN = i < 9 ? keys("Ctrl", String(i + 1)) : undefined;
      const cur = e.id === selectedEnv;
      out.push({ id: `env:open:${e.id}`, group: "jump", label: e.name, tone: envTone(e), keys: ctrlN, run: () => st().openEnv(e.id) });
      const anyIdle = e.services.some((s) => !isActive(s.status));
      const anyActive = e.services.some((s) => isActive(s.status));
      out.push({ id: `env:start:${e.id}`, group: "batch", label: t("全部启动 {name}", { name: e.name }), icon: <Play size={ic} />, keys: cur ? keys("Ctrl", "Shift", "S") : undefined, run: () => void st().startEnv(e.id) });
      if (anyActive) out.push({ id: `env:stop:${e.id}`, group: "batch", label: t("全部停止 {name}", { name: e.name }), icon: <Square size={ic - 2} />, keys: cur ? keys("Ctrl", "Shift", "X") : undefined, run: () => void st().stopEnv(e.id) });
      if (!anyIdle || anyActive) out.push({ id: `env:restart:${e.id}`, group: "batch", label: t("全部重启 {name}", { name: e.name }), icon: <RotateCw size={ic} />, keys: cur ? keys("Ctrl", "Shift", "R") : undefined, run: () => void st().restartEnv(e.id) });
      for (const r of sourceRows(e).filter((x) => x.kind !== "absent")) {
        const svc = e.services.find((s) => s.repo === r.repo);
        if (!svc) continue;
        out.push({
          id: `branch:${e.id}:${r.repo}`,
          group: "jump",
          label: t("切换 {name} 中 {displayName} 的分支…", { name: e.name, displayName: displayName(svc, e.services) }),
          icon: <GitBranch size={ic} />,
          run: () => {
            st().openEnv(e.id);
            st().setBranchRequest(r.repo);
          },
        });
      }
      for (const s of e.services) {
        const name = e.is_main ? displayName(s, e.services) : `${e.name} / ${displayName(s, e.services)}`;
        const tone = serviceTone(s.status);
        out.push({ id: `svc:open:${e.id}:${s.key}`, group: "proc", label: name, tone, opens: `${e.id}
${s.key}`, run: open(e.id, s.key) });
        if (s.status === "external" && s.external) {
          const ext = s.external;
          out.push({ id: `svc:takeover:${s.key}`, group: "proc", label: t("接管 {name}", { name }), icon: <ArrowUpRight size={ic} />, tone, run: () => void st().takeOver(s.key, ext) });
          continue;
        }
        if (isActive(s.status)) out.push({ id: `svc:stop:${s.key}`, group: "proc", label: t("停止 {name}", { name }), tone, run: () => void st().stopService(s.key) });
        else out.push({ id: `svc:start:${s.key}`, group: "proc", label: t("启动 {name}", { name }), tone, run: () => void st().startService(s.key) });
        out.push({ id: `svc:restart:${s.key}`, group: "proc", label: t("重启 {name}", { name }), tone, run: () => void st().restartService(s.key) });
      }
    });
    for (const task of choices[projectId] ?? []) out.push({ id: `task:${task.id}`, group: "action", label: t("运行 {name}", { name: `${task.repo} ${task.name}` }), icon: <Play size={ic} />, run: () => void useTasks.getState().run(task.id, sheetEnv() ?? envs[0]?.id ?? "") });
    out.push({ id: "act:logs", group: "jump", label: t("日志"), icon: <FileText size={ic} />, run: () => st().openLogs() });
    out.push({ id: "act:new-env", group: "action", label: t("新建工作树"), icon: <FolderPlus size={ic} />, keys: keys("Ctrl", "N"), run: () => st().setNewEnv(true) });
    out.push({ id: "act:add-service", group: "action", label: t("添加服务…"), icon: <Plus size={ic} />, run: () => st().setAddService(true) });
    out.push({ id: "act:external", group: "action", label: t("端口"), icon: <Cpu size={ic} />, run: () => st().openExternal() });
    out.push({
      id: "act:kill-port",
      group: "action",
      label: t("结束占用端口的进程…"),
      icon: <Cpu size={ic} />,
      run: () =>
        st().askPrompt({
          title: t("结束占用端口的进程"),
          label: t("端口号"),
          value: "",
          confirmLabel: t("查找"),
          onSubmit: (v) => {
            const port = portQuery(v);
            if (port == null) return t("请输入 1–65535 的端口号");
            st().openExternal({ query: String(port) });
            return null;
          },
        }),
    });
    const graphRow = here ? sourceRows(here).find((r) => r.kind !== "absent" && r.path) : undefined;
    const graphRepo = graphRow?.repo ?? useStore.getState().projects.find((p) => p.id === projectId)?.repos[0]?.name;
    if (graphRepo) {
      // Git: the page, on where it was last (else on the repository of the open environment)
      const git = (tab: "commit" | "log", then?: () => void) => () => {
        const go = () => {
          if (tab === "commit") useGitUi.getState().focusMessage();
          then?.();
        };
        if (st().gitPage) st().openGit(tab, undefined, undefined, go);
        else st().openGit(tab, graphRepo, graphRow?.path ?? undefined, go);
      };
      out.push({ id: "act:git-commit", group: "action", label: t("Git: 提交…"), icon: <GitCommitHorizontal size={ic} />, keys: keys("Alt", "0"), run: git("commit") });
      out.push({ id: "act:git-log", group: "action", label: t("Git: 日志…"), icon: <GitGraph size={ic} />, keys: keys("Alt", "9"), run: git("log") });
      // the branch commands act on the worktree the page shows (the page is opened first)
      const onPage = (fn: (path: string) => void) =>
        git("commit", () => {
          const g = st().gitPage;
          if (g) fn(g.path);
        });
      out.push({ id: "act:git-branches", group: "action", label: t("Git: 分支…"), icon: <GitBranch size={ic} />, keys: keys("Ctrl", "Shift", "`"), run: onPage(() => useGitUi.getState().setPopup(true)) });
      out.push({ id: "act:git-newbranch", group: "action", label: t("Git: 新建分支…"), icon: <GitBranch size={ic} />, run: onPage((path) => useGitUi.getState().setDialog({ kind: "newBranch", path })) });
      out.push({ id: "act:git-stash", group: "action", label: t("Git: 储藏更改…"), icon: <GitBranch size={ic} />, run: onPage((path) => openStash(path)) });
      out.push({ id: "act:git-compare", group: "action", label: t("Git: 比较…"), icon: <GitGraph size={ic} />, run: onPage((path) => useGitUi.getState().setDialog({ kind: "compareRefs", path })) });
      out.push({ id: "act:git-remotes", group: "action", label: t("Git: 管理远程仓库…"), icon: <GitBranch size={ic} />, run: onPage((path) => useGitUi.getState().setDialog({ kind: "remotes", path })) });
      out.push({ id: "act:git-merge", group: "action", label: t("Git: 合并…"), icon: <GitBranch size={ic} />, run: onPage((path) => openMergeDialog(path)) });
      out.push({ id: "act:git-rebase", group: "action", label: t("Git: 变基…"), icon: <GitBranch size={ic} />, run: onPage((path) => openRebaseDialog(path)) });
      out.push({ id: "act:git-apply-patch", group: "action", label: t("Git: 应用补丁…"), icon: <GitGraph size={ic} />, run: onPage((path) => openPatchApply(path)) });
      out.push({ id: "act:git-shelve", group: "action", label: t("Git: 搁置更改…"), icon: <GitGraph size={ic} />, run: onPage((path) => openShelve(path, [])) });
      out.push({ id: "act:git-stash-list", group: "action", label: t("Git: 储藏列表"), icon: <GitGraph size={ic} />, run: git("commit", () => st().setGitTab("stash")) });
      out.push({ id: "act:git-fetch", group: "action", label: t("Git: 获取"), icon: <Download size={ic} />, run: onPage((path) => void runSync("fetch", path)) });
      out.push({ id: "act:git-update", group: "action", label: t("Git: 更新项目…"), icon: <GitBranch size={ic} />, keys: keys("Ctrl", "T"), run: onPage((path) => void updateProject(path)) });
      out.push({ id: "act:git-push", group: "action", label: t("Git: 推送…"), icon: <GitBranch size={ic} />, keys: keys("Ctrl", "Shift", "K"), run: onPage((path) => openPush(path)) });
      out.push({ id: "act:git-console", group: "action", label: t("Git: 打开 Git 控制台"), icon: <SquareTerminal size={ic} />, run: git("commit", () => useGitUi.getState().setConsole(true)) });
    }
    const cur = sel[selectedEnv ?? ""] ?? "";
    const onServicePage = !gitPage && !logsPage && !externalPage;
    const service = cur.startsWith("s:") ? here?.services.find((s) => s.key === cur.slice(2)) : undefined;
    if (service) {
      const name = displayName(service, here!.services);
      out.push({ id: `act:new-term:${service.key}`, group: "action", label: t("在 {name} 中新开终端", { name }), icon: <SquareTerminal size={ic} />, keys: onServicePage ? keys("Ctrl", "Shift", "`") : undefined, run: () => void st().openTerminal(service.key) });
      const extra = termTab[service.key];
      if (extra && (tabs[service.key] ?? "terminal") === "terminal") out.push({ id: `act:close-term:${service.key}`, group: "action", label: t("关闭 {name} 的当前终端", { name }), icon: <X size={ic} />, keys: onServicePage ? keys("Ctrl", "Shift", "W") : undefined, run: () => void st().closeTerminal(extra) });
      out.push({ id: `act:log:${service.key}`, group: "action", label: t("打开 {name} 的日志文件", { name }), icon: <FileText size={ic} />, run: () => void openLogFile(service) });
    }
  }
  for (const p of projects) out.push({ id: `proj:${p.id}`, group: "project", label: p.name, icon: <Boxes size={ic} />, run: () => void st().selectProject(p.id) });
  out.push({ id: "act:add-project", group: "action", label: t("添加项目"), icon: <FolderPlus size={ic} />, run: () => st().setAddProject(true) });
  out.push({ id: "act:settings", group: "action", label: t("打开设置"), icon: <Cog size={ic} />, keys: keys("Ctrl", ","), run: () => st().setSettingsOpen(true) });
  return out;
}

/** 命令面板: a centred layer, 560 px wide. ↑ ↓ choose, Enter runs, Esc closes. */
export function CommandPalette() {
  const setPaletteOpen = useStore((s) => s.setPaletteOpen);
  const all = useCommands();
  const [q, setQ] = useState("");
  const [at, setAt] = useState(0);
  const [recent, setRecent] = useState(() => loadRecent(safeStorage()));
  const box = useRef<HTMLDivElement>(null);
  const [before] = useState(() => ({ current: takePaletteReturn() ?? (document.activeElement as HTMLElement | null) }));
  const close = () => setPaletteOpen(false);
  useEscape(close);
  // the search field of the title bar opens into the palette
  const scrim = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useLeave(panel, "palette", 60);
  useScrimLeave(scrim, 59);
  useLayoutEffect(() => {
    const el = panel.current;
    const from = document.querySelector('[data-testid="search"]')?.getBoundingClientRect();
    if (!el || !from || still()) return;
    const to = el.getBoundingClientRect();
    const side = (x: number) => `${Math.max(0, x)}px`;
    el.animate(
      [
        { opacity: 0.6, transform: `translateY(${from.top - to.top}px)`, clipPath: `inset(0 ${side(to.right - from.right)} ${side(to.height - from.height)} ${side(from.left - to.left)} round 17px)` },
        { opacity: 1, offset: 0.35 },
        { opacity: 1, transform: "none", clipPath: "inset(-90px -90px -90px -90px round 26px)" },
      ],
      { duration: 300, easing: EASE },
    );
  }, []);

  useEffect(() => {
    const prev = before.current;
    return () => {
      // the focus goes back to where it was (the terminal, the tree)
      setTimeout(() => {
        const a = document.activeElement;
        if (prev && document.contains(prev) && (!a || a === document.body)) prev.focus({ preventScroll: true });
      });
    };
  }, []);

  const envNow = useStore((s) => s.selectedEnv ?? "");
  const shown = useMemo(() => {
    const byId = new Map(all.map((c) => [c.id, c]));
    if (q.trim()) return rank(all, q, recent).slice(0, 60);
    // nothing typed: what was used last, then the way into every environment and the actions
    const rec = recent.map((id) => byId.get(id)).filter((c): c is Cmd => !!c).slice(0, 5);
    const rest = all.filter((c) => !rec.includes(c) && (c.group === "action" || c.group === "project" || c.id.startsWith("env:open:") || c.opens?.startsWith(`${envNow}
`)));
    return [...rec, ...rest].slice(0, 40);
  }, [all, q, recent, envNow]);

  const recentSet = useMemo(() => new Set(q.trim() ? [] : recent.slice(0, 5)), [q, recent]);
  // grouped: 最近 first (empty query), then 服务 / 工作树 / 动作
  const sections = useMemo(() => {
    const recentRows = shown.filter((c) => recentSet.has(c.id));
    const rows = shown.filter((c) => !recentSet.has(c.id));
    const out: { name: string; items: Cmd[] }[] = [];
    if (recentRows.length) out.push({ name: t("最近"), items: recentRows });
    for (const g of ORDER) {
      const items = rows.filter((c) => c.group === g);
      if (items.length) out.push({ name: GROUP_LABEL[g], items });
    }
    return out;
  }, [shown, recentSet, lang()]);
  const flat = sections.flatMap((s) => s.items);
  const active = Math.min(at, Math.max(flat.length - 1, 0));

  useEffect(() => {
    box.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active, flat.length]);

  const run = (c: Cmd | undefined) => {
    if (!c) return;
    const next = pushRecent(recent, c.id);
    setRecent(next);
    saveRecent(safeStorage(), next);
    close();
    c.run();
  };

  let n = -1;
  return (
    <div ref={scrim} className="backdrop fixed inset-0 z-[60] bg-[var(--scrim)]" data-testid="palette-scrim" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("命令面板")}
        data-testid="palette"
        ref={panel} className="absolute left-1/2 top-[70px] w-[560px] max-w-[calc(100vw-32px)] -translate-x-1/2 overflow-hidden rounded-2xl bg-raised shadow-[var(--pop-shadow)]"
      >
        <input
          autoFocus
          aria-label={t("命令")}
          aria-controls="palette-list"
          aria-activedescendant={flat[active] ? `pal-${active}` : undefined}
          placeholder={t("输入命令或名称，例如：重启 web")}
          value={q}
          onChange={(e) => (setQ(e.target.value), setAt(0))}
          onKeyDown={(e) => {
            if (isImeKey(e.nativeEvent)) return;
            if (e.key === "ArrowDown") (e.preventDefault(), setAt((i) => Math.min(i + 1, flat.length - 1)));
            else if (e.key === "ArrowUp") (e.preventDefault(), setAt((i) => Math.max(i - 1, 0)));
            else if (e.key === "Enter") (e.preventDefault(), run(flat[active]));
          }}
          className="w-full border-0 border-b border-line bg-transparent px-5 py-4 text-[15px] text-fg outline-none placeholder:text-faint focus-visible:outline-none"
        />
        <div ref={box} id="palette-list" role="listbox" aria-label={t("命令")} className="max-h-[min(420px,60vh)] overflow-y-auto px-2 pb-2">
          {flat.length === 0 && <div className="px-4 py-6 text-center text-[13px] text-faint">{t("没有匹配的命令")}</div>}
          {sections.map((sec) => (
            <div key={sec.name} role="group" aria-label={sec.name}>
              <div className="px-3 pb-1 pt-3 text-[11px] text-faint">{sec.name}</div>
              {sec.items.map((c) => {
                const i = ++n;
                const on = i === active;
                return (
                  <div
                    key={c.id}
                    id={`pal-${i}`}
                    role="option"
                    aria-selected={on}
                    data-active={on || undefined}
                    data-cmd={c.id}
                    onMouseMove={() => setAt(i)}
                    onClick={() => run(c)}
                    className={`flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 ${on ? "bg-sel" : ""}`}
                  >
                    <span className="flex w-4 shrink-0 items-center justify-center text-muted">{c.tone ? <Dot tone={c.tone} /> : (c.icon ?? <SquareTerminal size={ic} />)}</span>
                    <span className="min-w-0 flex-1 truncate">{c.label}</span>
                    {on ? (
                      <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-faint">{c.keys ? <span className="mr-1">{c.keys}</span> : null}<CornerDownLeft size={11} /> Enter</span>
                    ) : (
                      c.keys && <span className="shrink-0 text-[11px] text-faint">{c.keys}</span>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function safeStorage(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

