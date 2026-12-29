import { ArrowDown, ArrowUp, Copy, Eraser, FileText, History, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { api } from "../../lib/api";
import { answerOf, askOf, type Ask } from "../../lib/ask";
import { copyText } from "../../lib/clipboard";
import { formatClock, keys } from "../../lib/format";
import { t } from "../../lib/i18n";
import { resolveFile } from "../../lib/linkify";
import { formatErrorAiContext, type ServiceMeta } from "../../lib/logai";
import { logStore } from "../../lib/logmodel";
import { useLooks } from "../../lib/look";
import { currentCommand, displayName, shownCommand } from "../../lib/status";
import { useStore } from "../../lib/store";
import * as termhub from "../../lib/termhub";
import type { EnvironmentInfo, ServiceInfo, TaskStatus } from "../../lib/types";
import { currentRun } from "../../output/readable";
import { Output, type Counts, type Kind } from "../../output/view";
import type { MenuItem } from "../Menu";
import { openLogFile } from "../menus";
import { hm } from "./data";

const NONE: Counts = { req: 0, err: 0, warn: 0, srcs: [], plain: false };

/**
 * The lines of one key, and above them what can be picked out of them: only kinds that are there are offered. `base`: where its requests go.
 * `end`: what is said below the last line. `below`: what stands at the end of the lines and is not a line.
 */
function Lines({ id, cmd, cwd, meta, base, end, fix, mend, onRaw, head, below, finding, onFinding }: { id: string; cmd: string; cwd: string; meta: ServiceMeta; base?: string | null; end: string; fix: () => string | null; mend: () => void; onRaw?: () => void; head?: React.ReactNode; below?: React.ReactNode; finding: boolean; onFinding: (on: boolean) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [out, setOut] = useState<Output | null>(null);
  const [has, setHas] = useState<Counts>(NONE);
  const [kind, setKind] = useState<Kind>("all");
  const [src, setSrc] = useState("");
  const [atEnd, setAtEnd] = useState(true);
  const look = useLooks((s) => s.out);
  const version = useSyncExternalStore(logStore.subscribe, logStore.getVersion);
  const from = logStore.runStart(id);
  const live = useRef({ fix, mend, meta, cwd, base, onRaw });
  live.current = { fix, mend, meta, cwd, base, onRaw };
  useEffect(() => {
    const o = new Output(box.current!, {
      url: (u) => void api.openUrl(u),
      file: (file, line, col) => termhub.hub.onOpenFile?.(resolveFile(file, live.current.cwd), line, col),
      copy: (e) => copyText(formatErrorAiContext({ id: String(e.id), key: id, ts: e.ts, headline: e.head, startIndex: 0, endIndex: 0, lines: e.lines }, logStore.lines(id), { [id]: live.current.meta })),
      curl: (r) => {
        const to = live.current.base;
        if (!to && !/^https?:/.test(r.path)) return null;
        const url = /^https?:/.test(r.path) ? r.path : to!.replace(/\/$/, "") + r.path;
        return () => copyText(`curl${r.method === "GET" ? "" : ` -X ${r.method}`} "${url}"`);
      },
      mend: () => live.current.mend(),
      fix: () => live.current.fix(),
      raw: () => live.current.onRaw?.(),
    });
    o.onCounts = setHas;
    o.onFollow = setAtEnd;
    setOut(o);
    return () => {
      o.destroy();
      setOut(null);
    };
  }, [id]);
  useEffect(() => out?.setLook(look), [out, look]);
  // the button on the last error depends on how the service is
  const said = fix() ?? "";
  useEffect(() => {
    const lines = logStore.lines(id);
    out?.show(currentRun(from ? lines.filter((l) => l.seq >= from) : lines, cmd), cmd, said, end);
  }, [out, id, version, from, cmd, said, end]);
  // what is no longer there cannot be all that is shown
  const kindNow = kind !== "all" && !has[kind] ? "all" : kind;
  const srcNow = has.srcs.includes(src) ? src : "";
  useEffect(() => out?.filter(kindNow, srcNow), [out, kindNow, srcNow]);
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key !== "F8" || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (out?.step(e.shiftKey ? -1 : 1)) e.preventDefault();
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [out]);
  // only what is there can be picked out; pressed again, everything is back
  const kinds = ([["req", t("请求"), has.req], ["err", t("报错"), has.err], ["warn", t("警告"), has.warn]] as [Kind, string, number][]).filter(([, , n]) => n > 0);
  return (
    <>
      <div className="kinds" data-testid="output-bar" role="toolbar" aria-label={t("输出")}>
        {head}
        {kinds.map(([k, text, n]) => (
          <button key={k} type="button" data-testid={`kind-${k}`} data-kind={k} aria-pressed={kindNow === k} onClick={() => setKind(kindNow === k ? "all" : k)}>
            {text}
            <b>{n}</b>
          </button>
        ))}
        {has.srcs.length > 1 && (
          <>
            {kinds.length > 0 && <i />}
            {has.srcs.map((x) => (
              <button key={x} type="button" aria-pressed={srcNow === x} onClick={() => setSrc(srcNow === x ? "" : x)}>
                {x}
              </button>
            ))}
          </>
        )}
        <span className="flex-1" />
        {finding && <Find out={out} version={version} onClose={() => onFinding(false)} />}
      </div>
      <div ref={box} className="lgbox" data-testid="output" />
      {out && below && createPortal(below, out.slot)}
      {!atEnd && (
        <button type="button" className="newest" data-testid="to-end" onClick={() => out?.end()}>
          <ArrowDown />
          {t("最新")}
        </button>
      )}
    </>
  );
}

export type View = "logs" | "terminal" | "scripts";
/** What a service shows: its output line by line, its terminal itself (colours, and it can be typed into), and the scripts of its code. */
export function Views({ at, terminal = true, scripts, onPick }: { at: View; terminal?: boolean; scripts: boolean; onPick: (v: View) => void }) {
  const all: [View, string, string][] = [["logs", "readable", t("输出")]];
  if (terminal) all.push(["terminal", "raw", t("终端")]);
  if (scripts) all.push(["scripts", "scripts", t("脚本")]);
  return (
    <span className="seg" role="group">
      {all.map(([v, id, text]) => (
        <button key={v} type="button" data-testid={id} aria-pressed={at === v} onClick={() => at !== v && onPick(v)}>
          {text}
        </button>
      ))}
    </span>
  );
}

/** Finding in the output: how many, and from one to the next. */
function Find({ out, version, onClose }: { out: Output | null; version: number; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [n, setN] = useState(0);
  const [at, setAt] = useState(0);
  const find = (text: string) => {
    setQ(text);
    const found = out?.find(text) ?? 0;
    setN(found);
    setAt(found);
  };
  const go = (d: number) => setAt(out?.next(d) ?? 0);
  useEffect(() => () => void out?.find(""), [out]);
  void version;
  return (
    <div className="find" data-testid="find">
      <Search />
      <input
        autoFocus
        value={q}
        placeholder={t("搜索输出")}
        aria-label={t("搜索输出")}
        spellCheck={false}
        onChange={(e) => find(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          }
          if (e.key === "Enter") go(e.shiftKey ? -1 : 1);
        }}
      />
      {q.trim() && <span>{n ? `${at} / ${n}` : t("没有找到")}</span>}
      <button type="button" className="ib" aria-label={t("上一处")} disabled={!n} onClick={() => go(-1)}>
        <ArrowUp />
      </button>
      <button type="button" className="ib" aria-label={t("下一处")} disabled={!n} onClick={() => go(1)}>
        <ArrowDown />
      </button>
      <button type="button" className="ib" aria-label={t("关闭")} data-kbd="Esc" onClick={onClose}>
        <X />
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// a program that waits for an answer
// ---------------------------------------------------------------------------------------------

/** What its terminal asks right now: it stands there unchanged for a moment. */
export function useAsk(s: ServiceInfo): { ask: Ask; answer: (value: string) => void } | null {
  const [ask, setAsk] = useState<Ask | null>(null);
  const done = useRef("");
  const seen = useRef("");
  const on = (s.status === "running" || s.status === "starting") && !!s.term;
  useEffect(() => {
    setAsk(null);
    if (!on || !s.term) return;
    const h = termhub.termFor(s.term, "service", s.worktree);
    const look = () => {
      if (document.hidden) return;
      const b = h.term.buffer.active;
      const y = b.baseY + b.cursorY;
      const lines: string[] = [];
      for (let i = Math.max(0, y - 18); i < b.length && i < b.baseY + h.term.rows; i++) lines.push(b.getLine(i)?.translateToString(true) ?? "");
      const now = lines.join("\n");
      const still = now === seen.current;
      seen.current = now;
      const got = still && now !== done.current ? askOf(lines) : null;
      setAsk((was) => (JSON.stringify(was) === JSON.stringify(got) ? was : got));
    };
    look();
    const timer = setInterval(look, 500);
    return () => clearInterval(timer);
  }, [on, s.term, s.worktree]);
  if (!ask || !on) return null;
  return {
    ask,
    answer(value) {
      done.current = seen.current;
      setAsk(null);
      void api.writeTerminal(s.term!, answerOf(ask, value));
    },
  };
}

function Question({ ask, onAnswer }: { ask: Ask; onAnswer: (value: string) => void }) {
  const [text, setText] = useState("");
  const now = useRef(formatClock(Date.now()));
  return (
    <div className="qa" data-testid="ask" data-kind={ask.kind}>
      <time>{now.current}</time>
      <div>
        <p>{ask.q}</p>
        {ask.kind === "yn" ? (
          <div className="yn">
            <button type="button" className="pill" data-main onClick={() => onAnswer("y")}>
              Yes
            </button>
            <button type="button" className="pill" onClick={() => onAnswer("n")}>
              No
            </button>
          </div>
        ) : ask.kind === "list" ? (
          <div className="op">
            {ask.options!.map((o, i) => (
              <button key={i} type="button" data-now={i === ask.at || undefined} onClick={() => onAnswer(o)}>
                <i>{i + 1}</i>
                {o}
              </button>
            ))}
          </div>
        ) : (
          <form
            className="tx"
            onSubmit={(e) => {
              e.preventDefault();
              onAnswer(text);
            }}
          >
            <input type={ask.kind === "secret" ? "password" : "text"} autoComplete="off" spellCheck={false} aria-label={ask.q} value={text} onChange={(e) => setText(e.target.value)} />
            <button type="submit" aria-label={t("发送")}>
              <ArrowUp />
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

/** What it printed the last time, from its file: Kovra has been closed since, or the service has not run yet in this window. */
const files = new Map<string, Promise<{ id: string; at: number } | null>>();
async function readLast(s: ServiceInfo): Promise<{ id: string; at: number } | null> {
  const [project, env] = s.key.split("::");
  const all = await api.listProjectLogFiles(project);
  const f = all.filter((x) => x.env === env && x.repo === s.repo && x.service === s.service && x.size_bytes > 0).sort((a, b) => a.archive - b.archive)[0];
  if (!f) return null;
  const { lines } = await api.readLogFile(f.path, 2000);
  if (!lines.some((l) => l.trim())) return null;
  const id = `last ${s.key}`;
  // (the file has no times)
  logStore.load(id, lines.map((text, i) => ({ seq: i + 1, ts_ms: 0, text })));
  return { id, at: f.modified_ms };
}
function useLastOutput(s: ServiceInfo, wanted: boolean) {
  const [got, setGot] = useState<{ id: string; at: number } | null>(null);
  useEffect(() => {
    if (!wanted) return setGot(null);
    let on = true;
    if (!files.has(s.key)) files.set(s.key, readLast(s).catch(() => null));
    void files.get(s.key)!.then((x) => on && setGot(x));
    return () => void (on = false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.key, wanted]);
  return got;
}

/** What a service prints: read while it runs, after it broke, and after it was stopped. */
export function ServiceOutput({ env, s, head, onRaw, finding, onFinding }: { env: EnvironmentInfo; s: ServiceInfo; head: React.ReactNode; onRaw: () => void; finding: boolean; onFinding: (on: boolean) => void }) {
  const { blocked, setPortFix } = useStore();
  useSyncExternalStore(logStore.subscribe, logStore.getVersion);
  const asked = useAsk(s);
  const lines = logStore.lines(s.key);
  const from = logStore.runStart(s.key);
  const some = lines.some((l) => l.seq >= from && l.text.trim());
  const down = s.status === "crashed";
  const err = down ? (logStore.lastError(s.key)?.text ?? s.reason ?? "") : "";
  const held = blocked[s.key];
  const port = down && !!s.port && (!!held || /EADDRINUSE|already in use|address already|占用|Only one usage of each socket/i.test(err));
  const name = displayName(s, env.services);
  const meta = useMemo<ServiceMeta>(
    () => ({ key: s.key, name, envName: env.is_main ? t("主目录") : env.name, branch: s.branch, port: s.port, status: s.status, exitCode: s.exit_code, cmd: currentCommand(s), cwd: s.worktree }),
    [s, name, env.name, env.is_main],
  );
  const mend = () => setPortFix(s.key);
  const idle = s.status === "not_started" || s.status === "stopped";
  const old = useLastOutput(s, idle && !some);
  const id = some ? s.key : old?.id;
  const question = asked && <Question key={asked.ask.q} ask={asked.ask} onAnswer={asked.answer} />;
  if (!id)
    return question ? (
      <div className="lgbox alone">{question}</div>
    ) : (
      <div className="void" data-testid="no-output">
        <h2>{idle ? t("还没有启动过") : down ? t("没有启动起来") : t("还没有输出")}</h2>
        <p>{down ? (s.reason ?? s.error ?? t("它没有打印任何内容")) : idle ? (s.error ?? t("启动后，它的输出会出现在这里")) : t("它在运行，还没有打印任何内容")}</p>
        <code>{shownCommand(s)}</code>
      </div>
    );
  return (
    <Lines
      key={id}
      id={id}
      cmd={shownCommand(s)}
      cwd={s.worktree}
      meta={meta}
      base={s.url ?? (s.port != null ? `http://localhost:${s.port}` : null)}
      end={old && !some ? t("这是上次的输出，{time} 停止", { time: hm(old.at) }) : idle ? t("已停止，上面是这一次的输出") : ""}
      fix={() => (down && !held && port ? t("换个端口启动") : null)}
      mend={mend}
      onRaw={onRaw}
      head={head}
      below={question}
      finding={finding}
      onFinding={onFinding}
    />
  );
}

/** What can be done with the output as a whole. */
export function outputMenu(s: ServiceInfo): MenuItem[] {
  const { notify, clearLogs, openLogs } = useStore.getState();
  const lines = logStore.lines(s.key);
  const some = lines.length > 0;
  return [
    {
      id: "copy-all",
      label: t("复制全部输出"),
      icon: <Copy size={14} />,
      disabled: !some,
      onSelect: async () => {
        if (await copyText(lines.map((l) => l.text).join("\n"))) notify(t("已复制 {p0} 行输出", { p0: lines.length }));
      },
    },
    { id: "log-file", label: t("打开日志文件"), icon: <FileText size={14} />, onSelect: () => void openLogFile(s) },
    { id: "older", label: t("以前的输出"), icon: <History size={14} />, onSelect: () => openLogs("history") },
    { id: "clear", label: t("清空"), icon: <Eraser size={14} />, disabled: !some, onSelect: () => void clearLogs([s.key]) },
  ];
}

/** What something that is done once has printed. */
export function TaskOutput({ run }: { run: TaskStatus }) {
  const [finding, setFinding] = useState(false);
  const meta: ServiceMeta = { key: run.key, name: run.name, envName: run.env, cmd: run.cmd, exitCode: run.exit_code };
  const cwd = useStore((s) => s.view?.environments.find((e) => e.id === run.env)?.members.find((m) => m.repo === run.id.split(":")[0])?.worktree) ?? "";
  useFindKey(setFinding);
  return <Lines id={run.key} cmd={run.cmd} cwd={cwd} meta={meta} end="" fix={() => null} mend={() => undefined} finding={finding} onFinding={setFinding} />;
}

/** Ctrl+F looks in the output. */
export function useFindKey(open: (on: boolean) => void, on = true) {
  const now = useRef(open);
  now.current = open;
  useEffect(() => {
    if (!on) return;
    const h = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "f" || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      e.preventDefault();
      now.current(true);
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [on]);
}
export const FIND_KEY = () => keys("Ctrl", "F");
