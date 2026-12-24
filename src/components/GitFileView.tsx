import { openBranchFiles } from "../lib/gittoolactions";
import { Download, GitCompareArrows } from "lucide-react";
import { useHighlight } from "../lib/highlight";
import { lineText, type HlLine } from "../lib/highlightcore";
import { ArrowDown, ArrowUp, CaseSensitive, ExternalLink, FileX, History as HistoryIcon, ListTree, Search, TriangleAlert, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { openView } from "../lib/gitactions";
import { absPath } from "../lib/gitchanges";
import { findMatches, firstMatchFrom, parseLine, shortHash, splitLines, stepMatch, type Match } from "../lib/gitblame";
import { useGitUi, type ViewTab } from "../lib/gitstore";
import { useStore } from "../lib/store";
import type { GitFileView } from "../lib/types";
import { Button, Spinner } from "./Button";
import { AnnoCell, useAnnoModel, useAnnoUi, useBlame } from "./GitBlame";
import { Skeleton } from "./ui";
import { t, tr } from "../lib/i18n";

const ROW = 20;
const OVERSCAN = 12;
const msg = (e: unknown) => String(e instanceof Error ? e.message : e);
const fmtBytes = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(0)} KB` : `${n} B`);

function Center({ icon, title, testid, children }: { icon: React.ReactNode; title: string; testid: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-8 text-center" data-testid={testid}>
      <span className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--idle-bg)]">{icon}</span>
      <div className="mt-1 text-[14px] font-semibold">{title}</div>
      {children}
    </div>
  );
}

/** Text of a line with the syntax coloured (`runs`) and the matches of the find marked (the current match stronger). */
function Marked({ text, matches, cur, runs }: { text: string; matches: { m: Match; i: number }[]; cur: number; runs?: HlLine }) {
  if (!matches.length && !runs) return <>{text || " "}</>;
  const base: HlLine = runs && lineText(runs) === text ? runs : [[null, text]];
  const out: React.ReactNode[] = [];
  let off = 0;
  let k = 0;
  for (const [cls, str] of base) {
    // cut the run where a match begins or ends
    let at = 0;
    while (at < str.length) {
      const abs = off + at;
      const hit = matches.find(({ m }) => m.end > abs && m.start < off + str.length);
      let end = str.length;
      let mk: { m: Match; i: number } | undefined;
      if (hit && hit.m.start <= abs) {
        mk = hit;
        end = Math.min(str.length, hit.m.end - off);
      } else if (hit) end = Math.min(str.length, hit.m.start - off);
      const piece = str.slice(at, end);
      const span = cls ? <span className={`syn-${cls}`}>{piece}</span> : <>{piece}</>;
      out.push(
        mk ? (
          <mark key={k++} data-testid="find-mark" data-cur={mk.i === cur ? "true" : undefined} className={`rounded-[2px] ${mk.i === cur ? "bg-[var(--warn)] text-[var(--on-accent)]" : "bg-[color-mix(in_srgb,var(--warn)_35%,transparent)] text-inherit"}`}>
            {span}
          </mark>
        ) : (
          <span key={k++}>{span}</span>
        ),
      );
      at = end;
    }
    off += str.length;
  }
  return <>{out}</>;
}

/**
 * The read-only file viewer: monospace text with line numbers, Ctrl+F find, Ctrl+G go to line,
 * and Annotate (the author of each line, coloured by age) in a column left of the line numbers.
 */
export function GitFileViewer({ projectId, path, tab }: { projectId: string; path: string; tab: ViewTab }) {
  const notify = useStore((s) => s.notify);
  const [data, setData] = useState<GitFileView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [annotate, setAnnotate] = useState(!!tab.annotate);
  const [ws, setWs] = useState(false);
  const [find, setFind] = useState<{ q: string; cs: boolean; at: number } | null>(null);
  const [goto, setGoto] = useState<string | null>(null);
  const [gotoErr, setGotoErr] = useState<string | null>(null);
  const [view, setView] = useState({ top: 0, height: 400 });
  const [flash, setFlash] = useState<number | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLElement>(null);
  const findInput = useRef<HTMLInputElement>(null);
  const gotoInput = useRef<HTMLInputElement>(null);

  // ---- reading ----
  useEffect(() => {
    setData(null);
  }, [projectId, path, tab.file, tab.rev]);
  // the file of the worktree is read again when something changed there (what is shown stays until the new text is there)
  const tick = useGitUi((s) => (tab.rev === null ? s.tick : 0));
  useEffect(() => {
    let alive = true;
    setError(null);
    api
      .gitFileView(projectId, path, tab.file, tab.rev)
      .then((d) => alive && setData((was) => (was && JSON.stringify(was) === JSON.stringify(d) ? was : d)))
      .catch((e) => alive && setError(msg(e)));
    return () => {
      alive = false;
    };
  }, [projectId, path, tab.file, tab.rev, tick]);
  useEffect(() => {
    if (tab.annotate) setAnnotate(true);
  }, [tab.annotate]);

  const lines = useMemo(() => (data ? splitLines(data.text) : []), [data]);
  const hl = useHighlight(data && data.exists && !data.binary && !data.too_large && !data.note ? data.text : null, tab.file);
  const text = !!data && data.exists && !data.binary && !data.too_large && !data.note;
  const blame = useBlame(projectId, path, tab.file, tab.rev, ws, annotate && text);
  const model = useAnnoModel(blame.data);
  const showCol = annotate && !!blame.data && !blame.data.refused && !!model && blame.lines === lines.length;
  const mismatch = annotate && !!blame.data && !blame.data.refused && blame.lines !== lines.length && lines.length > 0;
  const ui = useAnnoUi(path, tab.file, tab.rev);

  // ---- find ----
  const matches = useMemo(() => (find ? findMatches(lines, find.q, find.cs) : []), [find?.q, find?.cs, lines]); // eslint-disable-line react-hooks/exhaustive-deps
  const byLine = useMemo(() => {
    const m = new Map<number, { m: Match; i: number }[]>();
    matches.forEach((x, i) => m.set(x.line, [...(m.get(x.line) ?? []), { m: x, i }]));
    return m;
  }, [matches]);
  const cur = find && matches.length ? Math.min(find.at, matches.length - 1) : -1;

  const reveal = useCallback((line: number) => {
    const p = scroller.current;
    if (!p) return;
    const y = line * ROW;
    if (y < p.scrollTop + ROW || y > p.scrollTop + p.clientHeight - ROW * 3) p.scrollTop = Math.max(0, y - p.clientHeight / 3);
  }, []);
  useEffect(() => {
    if (cur >= 0) reveal(matches[cur].line);
  }, [cur, matches, reveal]);

  const openFind = () => {
    const sel = window.getSelection()?.toString();
    setFind((f) => ({ q: sel && !sel.includes("\n") ? sel : (f?.q ?? ""), cs: f?.cs ?? false, at: 0 }));
    setTimeout(() => (findInput.current?.focus(), findInput.current?.select()), 0);
  };
  const closeFind = () => {
    setFind(null);
    setTimeout(() => scroller.current?.focus({ preventScroll: true }), 0);
  };
  const step = (dir: 1 | -1) => setFind((f) => (f && matches.length ? { ...f, at: stepMatch(matches.length, cur, dir) } : f));
  const change = (q: string, cs = find?.cs ?? false) => {
    const m = findMatches(lines, q, cs);
    const first = firstMatchFrom(m, Math.floor((scroller.current?.scrollTop ?? 0) / ROW));
    setFind({ q, cs, at: Math.max(0, first) });
  };

  // ---- go to line ----
  const openGoto = () => {
    setGoto("");
    setGotoErr(null);
    setTimeout(() => gotoInput.current?.focus(), 0);
  };
  const doGoto = () => {
    const r = parseLine(goto ?? "", lines.length);
    if ("error" in r) return setGotoErr(r.error);
    setGoto(null);
    setGotoErr(null);
    setFlash(r.line - 1);
    reveal(r.line - 1);
    setTimeout(() => scroller.current?.focus({ preventScroll: true }), 0);
    window.setTimeout(() => setFlash((f) => (f === r.line - 1 ? null : f)), 1600);
  };
  useEffect(() => {
    if (tab.line && lines.length) {
      setFlash(tab.line - 1);
      setTimeout(() => reveal(tab.line! - 1), 0);
    }
  }, [tab.line, lines.length, reveal]);

  // ---- measuring ----
  const measure = useCallback(() => {
    const p = scroller.current;
    if (p) setView({ top: p.scrollTop, height: p.clientHeight });
  }, []);
  useLayoutEffect(measure, [measure, lines.length, text]);
  useEffect(() => {
    const p = scroller.current;
    if (!p) return;
    const ro = new ResizeObserver(measure);
    ro.observe(p);
    return () => ro.disconnect();
  }, [measure, text, lines.length]);
  const start = Math.max(0, Math.floor(view.top / ROW) - OVERSCAN);
  const end = Math.min(lines.length, Math.ceil((view.top + view.height) / ROW) + OVERSCAN);
  const gw = String(Math.max(lines.length, 1)).length * 7.4 + 16;
  const maxCols = useMemo(() => lines.reduce((m, l) => Math.max(m, l.length + (l.split("\t").length - 1) * 3), 20), [lines]);

  const name = tab.file.split("/").pop() ?? tab.file;
  const dir = tab.file.includes("/") ? tab.file.slice(0, tab.file.lastIndexOf("/") + 1) : "";
  const openEditor = () => void api.openFileAt(absPath(path, tab.file), 1).catch((e) => notify(msg(e), "error"));

  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "f" && text) (e.preventDefault(), openFind());
    else if (mod && e.key.toLowerCase() === "g" && text) (e.preventDefault(), openGoto());
    else if (e.key === "F3" && find && text) (e.preventDefault(), step(e.shiftKey ? -1 : 1));
    else if (e.key === "Escape" && (find || goto !== null)) {
      e.preventDefault();
      e.stopPropagation();
      if (goto !== null) setGoto(null);
      else closeFind();
      setTimeout(() => scroller.current?.focus({ preventScroll: true }), 0);
    }
  };

  const body = (() => {
    if (error && !data)
      return (
        <Center icon={<TriangleAlert size={22} className="text-err" />} title={t("读不到这个文件")} testid="file-error">
          <p className="m-0 max-w-[520px] whitespace-pre-line font-mono text-[12px] text-muted [overflow-wrap:anywhere]">{error}</p>
        </Center>
      );
    if (!data)
      return (
        <div className="space-y-2 p-4" aria-busy data-testid="file-skeleton">
          {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
            <Skeleton key={i} className={`h-3.5 ${["w-2/3", "w-1/2", "w-3/4", "w-2/5", "w-3/5", "w-1/3", "w-1/2", "w-2/3"][i]}`} />
          ))}
        </div>
      );
    if (!data.exists)
      return (
        <Center icon={<FileX size={22} className="text-faint" />} title={tab.rev ? t("这个版本里没有 {name}", { name }) : t("工作区里没有 {name}", { name })} testid="file-missing">
          <p className="m-0 text-[13px] text-muted">{tab.rev ? t("它在这个提交里不存在（可能还没有创建，或已经被删除）。") : t("文件已被删除或移走。")}</p>
        </Center>
      );
    if (data.binary)
      return (
        <Center icon={<FileX size={22} className="text-faint" />} title={data.note ? t("{note}，不显示内容", { note: data.note }) : t("二进制文件，不显示内容")} testid="file-binary">
          <p className="m-0 text-[13px] text-muted">{fmtBytes(data.size)}</p>
          {!tab.rev && (
            <Button className="mt-2" onClick={openEditor}>
              <ExternalLink size={14} /> {t("在编辑器中打开")}
            </Button>
          )}
        </Center>
      );
    if (data.too_large)
      return (
        <Center icon={<FileX size={22} className="text-faint" />} title={t("文件太大（{fmtBytes}），不显示内容", { fmtBytes: fmtBytes(data.size) })} testid="file-large">
          <p className="m-0 text-[13px] text-muted">{t("超过 2 MB 的文件不在这里渲染。")}</p>
          {!tab.rev && (
            <Button className="mt-2" onClick={openEditor}>
              <ExternalLink size={14} /> {t("在编辑器中打开")}
            </Button>
          )}
        </Center>
      );
    if (data.note)
      return <Center icon={<FileX size={22} className="text-faint" />} title={t("{note}，不显示内容", { note: data.note })} testid="file-note" />;
    if (!lines.length)
      return (
        <Center icon={<FileX size={22} className="text-faint" />} title={t("空文件")} testid="file-empty">
          <p className="m-0 text-[13px] text-muted">{t("这个文件没有任何内容。")}</p>
        </Center>
      );
    return (
      <div ref={scroller} tabIndex={0} aria-label={t("{name} 的内容", { name })} data-testid="file-text" onScroll={measure} className="dscroll min-h-0 min-w-0 flex-1 outline-none">
        <div style={{ height: lines.length * ROW, width: `calc(${(showCol ? 196 : 0) + gw + 14}px + ${maxCols + 6}ch)`, minWidth: "100%", position: "relative" }}>
          <div style={{ position: "absolute", top: start * ROW, left: 0, right: 0 }}>
            {lines.slice(start, end).map((l, k) => {
              const i = start + k;
              const c = showCol && blame.data ? blame.data.commits[blame.data.lines[i]] : null;
              return (
                <div key={i} className="dl" data-testid="file-row" data-line={i + 1} data-flash={flash === i ? "true" : undefined} style={flash === i ? { background: "color-mix(in srgb, var(--accent) 16%, var(--panel))" } : undefined}>
                  <div className="dg">
                    {c && model && <AnnoCell c={c} level={model.levels[blame.data!.lines[i]]} start={model.starts[i]} ui={ui} />}
                    <span className="dn" style={{ width: gw }}>
                      {i + 1}
                    </span>
                  </div>
                  <div className="dt">
                    <Marked text={l} matches={byLine.get(i) ?? []} cur={cur} runs={hl.lines?.[i]} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  })();

  return (
    <section ref={root} tabIndex={-1} aria-label={t("{file} 的内容", { file: tab.file })} data-testid="git-file" data-annotate={showCol ? "on" : "off"} onKeyDown={onKey} className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-panel outline-none">
      <div className="flex min-h-[38px] shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line bg-panel px-3 py-1">
        <span className="flex min-w-0 shrink items-baseline gap-2" title={tab.file}>
          <b className="truncate text-[13px] font-semibold">{name}</b>
          <span className="min-w-0 truncate text-[12px] text-faint">{dir}</span>
        </span>
        <span className="shrink-0 rounded border border-line px-1.5 text-[11px] leading-[18px] text-muted" data-testid="file-rev" title={tab.rev ?? undefined}>
          {tab.rev ? `@ ${shortHash(tab.rev)}` : t("工作区")}
        </span>
        {text && (
          <span className="shrink-0 text-[12px] tabular-nums text-faint" data-testid="file-lines">{tr("{linesCount} 行", { linesCount: lines.length })}</span>
        )}
        <span className="min-w-0 flex-1" />
        {text && (
          <>
            {annotate && (
              <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[12px] text-muted hover:text-fg" data-tip={t("注解时忽略空白的更改（git blame -w）")}>{tr("{input}忽略空白", { input: <input type="checkbox" data-testid="file-blame-ws" checked={ws} onChange={(e) => setWs(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" /> })}</label>
            )}
            <button
              type="button"
              data-testid="file-annotate"
              aria-pressed={annotate}
              onClick={() => setAnnotate((v) => !v)}
              data-tip={annotate ? t("关闭注解") : t("注解：显示每一行是谁在什么时候改的（git blame）")}
              className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md border px-2 text-[13px] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pine ${annotate ? "border-pine bg-[var(--accent-bg,var(--sel))] text-fg" : "border-line2 text-muted hover:bg-sel hover:text-fg"}`}
            >
              <ListTree size={14} /> {t("注解")}
            </button>
            <Button variant="icon" aria-label={t("查找")} title={t("查找")} kbd="Ctrl+F" data-testid="file-find-btn" onClick={openFind}>
              <Search size={14} />
            </Button>
            <Button className="!h-7 shrink-0" aria-label={t("跳到行")} title={t("跳到行")} kbd="Ctrl+G" data-testid="file-goto-btn" onClick={openGoto}>
              {t("行")}
            </Button>
          </>
        )}
        <Button variant="icon" aria-label={t("显示历史记录")} title={t("显示这个文件的历史")} data-testid="file-history" onClick={() => openView(path, { kind: "history", file: tab.file, rev: null, now: tab.file })}>
          <HistoryIcon size={14} />
        </Button>
        {!tab.rev && (
          <>
            <Button variant="icon" aria-label={t("与分支比较")} title={t("与分支比较…")} data-testid="file-compare-branch" disabled={!data?.exists} onClick={() => openBranchFiles(path, [tab.file], "compare")}>
              <GitCompareArrows size={14} />
            </Button>
            <Button variant="icon" aria-label={t("从分支获取")} title={t("从分支获取…（把工作区里的这个文件换成那个分支上的版本）")} data-testid="file-get-branch" disabled={!data?.exists} onClick={() => openBranchFiles(path, [tab.file], "get")}>
              <Download size={14} />
            </Button>
          </>
        )}
        {!tab.rev && (
          <Button variant="icon" aria-label={t("在编辑器中打开")} title={t("在编辑器中打开")} disabled={!data?.exists} onClick={openEditor}>
            <ExternalLink size={14} />
          </Button>
        )}
      </div>
      {find && (
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line bg-panel2 px-3" data-testid="file-findbar" role="search">
          <Search size={13} className="shrink-0 text-faint" aria-hidden />
          <input
            ref={findInput}
            value={find.q}
            aria-label={t("查找")}
            placeholder={t("查找")}
            data-testid="file-find-input"
            onChange={(e) => change(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") (e.preventDefault(), step(e.shiftKey ? -1 : 1));
              else if (e.key === "Escape") (e.preventDefault(), e.stopPropagation(), closeFind());
            }}
            className="h-7 min-w-0 flex-1 rounded-md border border-line2 bg-panel px-2 text-[13px] outline-none focus:border-pine"
          />
          <span className="w-[72px] shrink-0 text-right text-[12px] tabular-nums text-muted" data-testid="file-find-count" aria-live="polite">
            {find.q ? (matches.length ? `${cur + 1} / ${matches.length}` : t("没有结果")) : ""}
          </span>
          <Button variant="icon" aria-label={t("区分大小写")} title={t("区分大小写")} aria-pressed={find.cs} data-testid="file-find-case" className={find.cs ? "!bg-sel !text-fg" : ""} onClick={() => change(find.q, !find.cs)}>
            <CaseSensitive size={15} />
          </Button>
          <Button variant="icon" aria-label={t("上一个")} title={t("上一个")} kbd="Shift+Enter" disabled={!matches.length} data-testid="file-find-prev" onClick={() => step(-1)}>
            <ArrowUp size={14} />
          </Button>
          <Button variant="icon" aria-label={t("下一个")} title={t("下一个")} kbd="Enter" disabled={!matches.length} data-testid="file-find-next" onClick={() => step(1)}>
            <ArrowDown size={14} />
          </Button>
          <Button variant="icon" aria-label={t("关闭查找")} title={t("关闭")} kbd="Esc" onClick={closeFind}>
            <X size={14} />
          </Button>
        </div>
      )}
      {goto !== null && (
        <form
          className="flex h-9 shrink-0 items-center gap-2 border-b border-line bg-panel2 px-3"
          data-testid="file-gotobar"
          onSubmit={(e) => {
            e.preventDefault();
            doGoto();
          }}
        >
          <span className="shrink-0 text-[13px] text-muted">{t("跳到行")}</span>
          <input
            ref={gotoInput}
            value={goto}
            inputMode="numeric"
            aria-label={t("行号")}
            aria-invalid={!!gotoErr}
            placeholder={`1 – ${lines.length}`}
            data-testid="file-goto-input"
            onChange={(e) => (setGoto(e.target.value), setGotoErr(null))}
            onKeyDown={(e) => {
              if (e.key === "Escape") (e.preventDefault(), e.stopPropagation(), setGoto(null), setTimeout(() => scroller.current?.focus({ preventScroll: true }), 0));
            }}
            className={`h-7 w-[120px] rounded-md border bg-panel px-2 text-[13px] tabular-nums outline-none focus:border-pine ${gotoErr ? "border-err" : "border-line2"}`}
          />
          <span className="min-w-0 flex-1 truncate text-[12px] text-err" data-testid="file-goto-error" role="alert">
            {gotoErr}
          </span>
          <Button type="submit" className="!h-7" data-testid="file-goto-ok">
            {t("跳转")}
          </Button>
          <Button variant="icon" aria-label={t("关闭")} type="button" onClick={() => setGoto(null)}>
            <X size={14} />
          </Button>
        </form>
      )}
      {annotate && text && blame.status === "loading" && (
        <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line bg-panel2 px-3 text-[12px] text-muted" data-testid="blame-loading" role="status">
          <Spinner size={13} className="text-pine" />
          <span className="min-w-0 flex-1">{t("正在注解…")}</span>
          <Button className="!h-6" data-testid="blame-cancel" onClick={() => (blame.cancel(), setAnnotate(false))}>
            {t("取消")}
          </Button>
        </div>
      )}
      {annotate && text && blame.status === "refused" && (
        <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line bg-[var(--warn-bg,var(--panel2))] px-3 text-[12px]" data-testid="blame-refused" role="status">
          <TriangleAlert size={13} className="shrink-0 text-warn" />
          <span className="min-w-0 flex-1 truncate" title={blame.data?.refused ?? ""}>
            {blame.data?.refused}
          </span>
        </div>
      )}
      {annotate && text && blame.status === "error" && (
        <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line bg-panel2 px-3 text-[12px]" data-testid="blame-error" role="alert">
          <TriangleAlert size={13} className="shrink-0 text-err" />
          <span className="min-w-0 flex-1 truncate" title={blame.error ?? ""}>{tr("注解失败：{error}", { error: blame.error })}</span>
          <Button className="!h-6" onClick={blame.reload}>
            {t("重试")}
          </Button>
        </div>
      )}
      {mismatch && (
        <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line bg-panel2 px-3 text-[12px]" data-testid="blame-mismatch" role="status">
          <TriangleAlert size={13} className="shrink-0 text-warn" />
          <span className="min-w-0 flex-1 truncate">{t("文件刚刚改变了，注解和内容对不上")}</span>
          <Button className="!h-6" onClick={blame.reload}>
            {t("重新注解")}
          </Button>
        </div>
      )}
      {hl.note && (
        <div className="flex h-7 shrink-0 items-center border-b border-line bg-panel2 px-3 text-[12px] text-faint" data-testid="hl-note" role="status">
          {hl.note}
        </div>
      )}
      {body}
      {ui.node}
    </section>
  );
}
