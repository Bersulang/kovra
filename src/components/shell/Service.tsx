import { ChevronDown, ChevronLeft, Ellipsis, GitCompare, Play, Search, SlidersHorizontal, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useNow } from "../../lib/hooks";
import { t } from "../../lib/i18n";
import { useShelf } from "../../lib/shelf";
import { useStore } from "../../lib/store";
import { lastRun as lastTask, took, useTasks } from "../../lib/tasks";
import { ago } from "../../lib/status";
import type { EnvironmentInfo, ServiceInfo, TaskDef, TaskStatus } from "../../lib/types";
import { ErrorBoundary } from "../ErrorBoundary";
import { MenuButton } from "../Menu";
import { RemoveServiceDialog } from "../RemoveServiceDialog";
import { Terminals } from "../ServicePage";
import { dragProps } from "../TitleBar";
import { Spinner } from "../ui";
import { Actions } from "./Actions";
import { act, envTitle, isUp, type Lane, morph, stateOf, useHistoryTick, useLook, starterOf } from "./data";
import { Notes } from "./Notes";
import { FIND_KEY, outputMenu, ServiceOutput, TaskOutput, useFindKey, type View, Views } from "./OutputView";
import { Address, toneOf } from "./Overview";
import { Settings } from "./Settings";

/** Esc goes back, unless something nearer has a use for it. */
function useBack(go: () => void) {
  const now = useRef(go);
  now.current = go;
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if ((e.target as Element | null)?.closest?.('input, textarea, select, [contenteditable="true"], .xterm')) return;
      if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) return;
      e.preventDefault();
      now.current();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, []);
}

/** One service: what it says. Its name, how it is and what can be done with it stand in one line above; its settings are one press away. */
export function ServicePage({ copy, lane, all }: { copy: EnvironmentInfo; lane: Lane; all: Lane[] }) {
  const { s, env } = lane;
  const { tabs, setTab, openEnv, openTrees, pick, goHome } = useStore();
  // (the services of the worktrees stand in one list)
  const tree = !copy.is_main;
  const { from, setFrom } = useLook();
  const tab = tabs[s.key] ?? "logs";
  const [finding, setFinding] = useState(false);
  const [removing, setRemoving] = useState(false);
  useNow(20_000);
  useHistoryTick();
  // the settings lie over what was looked at
  const under = useRef<"logs" | "terminal">("logs");
  if (tab !== "settings") under.current = tab;
  const elsewhere = s.status === "external";
  const choices = useTasks((x) => x.choices[s.key.split("::")[0]]);
  const defs = (choices ?? []).filter((d) => d.repo === s.repo);
  const scripts = useTasks((x) => x.of) === s.key && defs.length > 0;
  const raw = under.current === "terminal" && !elsewhere && !scripts;
  useFindKey(setFinding, !raw && !elsewhere && !scripts);
  const back = () =>
    morph(s.key, () => {
      if (from === "procs") goHome();
      else if (tree) void openTrees(s.key.split("::")[0]);
      else openEnv(copy.id);
      setFrom(null);
    });
  useBack(back);
  const changes = useShelf((x) => x.git[s.worktree]?.changes ?? 0);
  const says = stateOf(s);
  const up = isUp(s);
  const show = (v: View) => {
    setFinding(false);
    useTasks.setState({ of: v === "scripts" ? s.key : null });
    if (v !== "scripts") setTab(s.key, v);
  };
  const views = <Views at={scripts ? "scripts" : raw ? "terminal" : "logs"} terminal={!elsewhere} scripts={defs.length > 0} onPick={show} />;
  return (
    <>
      <header className="top crumb" {...dragProps()}>
            <button type="button" className="ib" data-testid="back" aria-label={t("返回")} data-tip={from === "procs" ? t("回到进程") : t("回到{name}", { name: tree ? t("工作树") : envTitle(copy) })} data-kbd="Esc" onClick={back}>
              <ChevronLeft />
            </button>
            {tree && (
              <span className="of-tree" data-testid="tree-title" data-tip={envTitle(copy).length > 40 ? envTitle(copy) : undefined}>
                {envTitle(copy)}
              </span>
            )}
            {tree && all.length === 1 ? (
              <span className="who">
                <b data-testid="page-title">{lane.name}</b>
              </span>
            ) : (
            <MenuButton
              label={t("换一个服务")}
              align="start"
              data-testid="siblings"
              className="who"
              items={all.map((l) => ({
                id: l.s.key,
                label: l.name,
                icon: <i className="dot" data-tone={toneOf(l.s)} />,
                onSelect: () => pick(copy.id, l.s.key, "logs"),
              }))}
            >
              <b data-testid="page-title" data-morph={s.key} data-part="service-name">
                {lane.name}
              </b>
              <ChevronDown />
            </MenuButton>
            )}
        <span className="how" data-testid="service-state">
          <i className="dot" data-tone={toneOf(s)} />
          <span className={says.bad ? "bad" : ""} data-tip={says.text.length > 24 ? says.text : undefined}>
            {says.text}
          </span>
        </span>
        {up && <Address s={s} />}
        <span className="flex-1" />
        {!raw && !elsewhere && !scripts && (
          <button type="button" className="ib" data-testid="find-open" aria-label={t("搜索输出")} data-tip={t("搜索输出")} data-kbd={FIND_KEY()} aria-pressed={finding} onClick={() => setFinding(!finding)}>
            <Search />
          </button>
        )}
        <Actions s={s} main open={false} />
        <MenuButton
          items={[{ id: "changes", label: t("看代码更改"), icon: <GitCompare size={14} />, hint: changes ? t("{n} 个文件", { n: changes }) : undefined, onSelect: () => useStore.getState().openGit("commit", s.repo, s.worktree) }, { separator: true }, ...(elsewhere ? [] : outputMenu(s)), { separator: true }, { id: "service-settings", label: t("服务设置"), icon: <SlidersHorizontal size={14} />, onSelect: () => setTab(s.key, "settings") }, { id: "remove-service", label: t("移除服务…"), icon: <Trash2 size={14} />, danger: true, onSelect: () => setRemoving(true) }]}
          label={t("更多")}
          className="ib"
          data-testid="service-more"
        >
          <Ellipsis />
        </MenuButton>
      </header>
      <div className="one" data-testid="service-page" data-raw={raw || undefined}>
        <div className="notes">
          <Notes env={env} s={s} />
        </div>
        <ErrorBoundary area="page" resetKey={`${s.key}|${raw}`}>
          {scripts ? (
            <>
              <div className="kinds">{views}</div>
              <Scripts env={env} project={s.key.split("::")[0]} defs={defs} />
            </>
          ) : elsewhere ? (
            <>
              {defs.length > 0 && <div className="kinds">{views}</div>}
              <Elsewhere s={s} />
            </>
          ) : raw ? (
            <>
              <div className="kinds">{views}</div>
              <Terminals env={env} s={s} />
            </>
          ) : (
            <ServiceOutput env={env} s={s} head={views} onRaw={() => show("terminal")} finding={finding} onFinding={setFinding} />
          )}
        </ErrorBoundary>
        {tab === "settings" && <Settings env={env} s={s} name={lane.name} onClose={() => setTab(s.key, under.current)} />}
        {removing && <RemoveServiceDialog repo={s.repo} service={s.service} onClose={() => setRemoving(false)} />}
      </div>
    </>
  );
}

/** What is run once in its code: tests, a build. Only the button runs one (it may be one that publishes); the line opens what it printed last. */
function Scripts({ env, project, defs }: { env: EnvironmentInfo; project: string; defs: TaskDef[] }) {
  const { runs, run } = useTasks();
  useNow(1000);
  const open = (id: string) => useTasks.setState({ open: id });
  return (
    <div className="scripts" data-testid="scripts">
      {defs.map((d) => {
        const last = lastTask(project, d.id, runs);
        const going = last?.state === "running";
        const said = !last ? "" : going ? t("正在运行") : last.state === "failed" ? t("失败，退出码 {code}", { code: last.exit_code ?? "?" }) : last.state === "done" ? t("成功，用了 {time}", { time: took(last) }) : t("已停止");
        return (
          <div key={d.id} className="script" data-testid="script" data-open={last ? "" : undefined} role={last ? "button" : undefined} tabIndex={last ? 0 : undefined} onClick={(e) => last && !(e.target as Element).closest("button") && open(d.id)} onKeyDown={(e) => last && e.target === e.currentTarget && e.key === "Enter" && open(d.id)}>
            <b>{d.name}</b>
            <code data-tip={d.cmd.length > 60 ? d.cmd : undefined}>{d.cmd}</code>
            <span data-state={last?.state}>
              {said}
              {last && !going && <em>{ago(last.ended_at_ms ?? last.started_at_ms, Date.now())}</em>}
            </span>
            {going ? (
              <button type="button" className="pill" onClick={() => act.stopTask(last.key)}>
                <Spinner size={14} />
                {t("停止")}
              </button>
            ) : (
              <button type="button" className="pill" data-testid="script-run" onClick={() => (void run(d.id, env.id), open(d.id))}>
                <Play />
                {t("运行§一次")}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Something else has started it: it runs, but what it prints is said there. */
function Elsewhere({ s }: { s: ServiceInfo }) {
  const { takeOver, pending } = useStore();
  const ref = s.external;
  if (!ref) return null;
  const by = starterOf(ref);
  return (
    <div className="void ex" data-testid="ext-bar">
      <p>
        {by ? t("它是 {source} 启动的，输出在那边。", { source: by }) : t("启动它的程序已经退出，它的输出这里看不到。")}
        <br />
        {t("用 Kovra 重启一次，之后就能在这里看。")}
      </p>
      <button type="button" className="pill" data-main disabled={!!pending[s.key]} data-testid="ext-takeover" onClick={() => void takeOver(s.key, { pid: ref.pid, created_at: ref.created_at }, "take")}>
        {t("用 Kovra 重启")}
      </button>
    </div>
  );
}

/** What something that is done once (tests, a build) prints. */
export function TaskPage({ env, run }: { env: EnvironmentInfo; run: TaskStatus }) {
  const again = useTasks((s) => s.run);
  const back = () => useTasks.setState({ open: null });
  useBack(back);
  useNow(1000);
  const going = run.state === "running";
  const said = run.state === "done" ? t("完成，用了 {time}", { time: took(run) }) : run.state === "failed" ? t("失败，退出码 {code}", { code: run.exit_code ?? "?" }) : run.state === "stopped" ? t("已停止") : t("已经运行 {time}", { time: took(run) });
  void env;
  return (
    <>
      <header className="top crumb" {...dragProps()}>
        <button type="button" className="ib" data-testid="back" aria-label={t("返回")} data-tip={t("返回")} data-kbd="Esc" onClick={back}>
          <ChevronLeft />
        </button>
        <span className="who">
          <b data-testid="page-title">{run.name}</b>
        </span>
        <span className="how">
          <i className="dot" data-tone={going ? "run" : run.state === "failed" ? "bad" : run.state === "done" ? "ok" : "idle"} />
          <span className={run.state === "failed" ? "bad" : ""}>{said}</span>
        </span>
        <span className="flex-1" />
        <button type="button" className="pill" data-main={!going || undefined} onClick={() => (going ? act.stopTask(run.key) : void again(run.id, run.env))}>
          {going ? t("停止") : t("再运行一次")}
        </button>
      </header>
      <div className="one" data-testid="task-page">
        <TaskOutput key={run.key} run={run} />
      </div>
    </>
  );
}
