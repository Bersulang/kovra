import { FileDiff, GitBranch, Layers, Play, RefreshCw, Trash2, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { relTime } from "../lib/gitbranches";
import { filesSummary, groupFiles, smartLabel } from "../lib/gitstash";
import { applyStash, clearStashes, dropStash, openStash } from "../lib/gitstashactions";
import { useGitUi } from "../lib/gitstore";
import type { GitStashEntry, GitStashFile, GitStashFiles, GitStatus } from "../lib/types";
import { Button } from "./Button";
import { FileList, RefDiff } from "./GitRefParts";
import { contextProps, useMenu } from "./Menu";
import { Skeleton } from "./ui";
import { GitShelf } from "./GitShelf";
import { locale, paren, t, tr } from "../lib/i18n";

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);
const full = (time: number) => new Date(time * 1000).toLocaleString(locale(), { hour12: false });

/**
 * The 储藏 tab: the stashes of the repository on the left, the files of the chosen one (tracked, staged,
 * untracked) and a read-only diff of the chosen file on the right, 弹出 / 应用… / 基于储藏新建分支… / 删除 for the chosen stash, 清空.
 */
function StashPart({ projectId, path, status, rev }: { projectId: string; path: string; status: GitStatus; rev: number }) {
  const stashTick = useGitUi((s) => s.stashTick);
  const [list, setList] = useState<GitStashEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [data, setData] = useState<GitStashFiles | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [file, setFile] = useState<GitStashFile | null>(null);
  const [tries, setTries] = useState(0);
  const listEl = useRef<HTMLUListElement>(null);
  const menu = useMenu(t("储藏"));
  const now = useMemo(() => Date.now(), [list]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- the list ----
  useEffect(() => {
    let alive = true;
    api
      .gitStashList(projectId, path)
      .then((l) => {
        if (!alive) return;
        setList(l);
        setError(null);
        // the chosen stash stays chosen; when it is gone the one that took its place is
        setSel((cur) => (cur && l.some((e) => e.sha === cur) ? cur : (l[0]?.sha ?? null)));
      })
      .catch((e) => alive && setError(msg(e)));
    return () => {
      alive = false;
    };
  }, [projectId, path, rev, stashTick, tries]);
  const entry = list?.find((e) => e.sha === sel) ?? null;
  const at = list && entry ? list.indexOf(entry) : -1;

  // ---- the files of the chosen stash ----
  const load = useCallback(() => {
    if (!sel) return;
    let alive = true;
    setData(null);
    setFile(null);
    setFileError(null);
    api
      .gitStashFiles(projectId, path, sel)
      .then((d) => {
        if (!alive) return;
        setData(d);
        setFile(d.files[0] ?? null);
      })
      .catch((e) => alive && setFileError(msg(e)));
    return () => {
      alive = false;
    };
  }, [projectId, path, sel]);
  useEffect(() => load(), [load]);

  const hasChanges = status.entries.some((e) => e.kind !== "ignored" && e.kind !== "conflicted");

  const doDrop = async (e: GitStashEntry) => {
    const gone = await dropStash(path, e, data && data.entry.sha === e.sha ? new Set(data.files.map((f) => f.path)).size : null);
    if (gone) setTimeout(() => listEl.current?.focus({ preventScroll: true }));
  };
  const itemsFor = (e: GitStashEntry) => [
    { id: "pop", label: t("弹出"), icon: <Play size={14} />, onSelect: () => void applyStash(path, e, { pop: true }) },
    { id: "apply", label: t("应用…"), onSelect: () => useGitUi.getState().setDialog({ kind: "unstash", path, sha: e.sha }) },
    { id: "branch", label: t("基于储藏新建分支…"), icon: <GitBranch size={14} />, onSelect: () => useGitUi.getState().setDialog({ kind: "stashBranch", path, sha: e.sha, message: e.message }) },
    { separator: true },
    { id: "copy", label: t("复制名称"), onSelect: () => void copyText(e.name) },
    { separator: true },
    { id: "drop", label: t("删除…"), icon: <Trash2 size={14} />, danger: true, onSelect: () => void doDrop(e) },
  ];

  const header = (
    <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line bg-panel px-3">
      <Button className="!h-7" data-testid="stash-new" disabled={!hasChanges} why={t("没有可储藏的更改")} onClick={() => openStash(path)}>
        <Layers size={14} /> {t("储藏更改…")}
      </Button>
      <span className="min-w-0 flex-1" />
      <span className="text-[12px] text-muted" data-testid="stash-count">
        {list ? t("{listCount} 个储藏", { listCount: list.length }) : ""}
      </span>
      <Button className="!h-7 !text-err" data-testid="stash-clear" disabled={!list?.length} why={t("没有储藏")} onClick={() => void clearStashes(path, list?.length ?? 0)}>
        <Trash2 size={13} /> {t("清空")}
      </Button>
    </div>
  );

  if (error)
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="stash-tab">
        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-8 text-center" data-testid="stash-error">
          <TriangleAlert size={22} className="text-err" />
          <div className="mt-1 text-[14px] font-semibold">{t("读不到储藏列表")}</div>
          <p className="m-0 max-w-[560px] whitespace-pre-line font-mono text-[12px] text-muted [overflow-wrap:anywhere]">{error}</p>
          <Button className="mt-3" onClick={() => setTries((n) => n + 1)}>
            <RefreshCw size={14} /> {t("重试")}
          </Button>
        </div>
      </div>
    );
  if (!list)
    return (
      <div className="flex min-w-0 flex-1" aria-busy="true" data-testid="stash-skeleton">
        <div className="w-[300px] shrink-0 space-y-3 border-r border-line p-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
        <div className="flex-1" />
      </div>
    );
  if (!list.length)
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="stash-tab">
        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-8 text-center" data-testid="stash-empty">
          <span className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--idle-bg)] text-faint">
            <Layers size={22} />
          </span>
          <div className="mt-1 text-[14px] font-semibold">{t("没有储藏")}</div>
          <p className="m-0 max-w-[380px] text-[13px] leading-5 text-muted">{t("储藏能先收起未提交的更改，让工作区变干净，之后随时取回。")}</p>
          <Button className="mt-3" variant="primary" data-testid="stash-new" disabled={!hasChanges} why={t("没有可储藏的更改")} onClick={() => openStash(path)}>
            <Layers size={14} /> {t("储藏更改…")}
          </Button>
        </div>
      </div>
    );

  const move = (to: number) => {
    const e = list[Math.max(0, Math.min(list.length - 1, to))];
    if (e) setSel(e.sha);
  };
  const groups = data ? groupFiles(data.files) : [];
  const leftOf = entry ? { rev: entry.base, label: t("储藏基于的提交 {p0}", { p0: entry.base.slice(0, 7) }) } : { rev: "", label: "" };
  const rightOf = (f: GitStashFile) => {
    const r = f.group === "tracked" ? entry!.sha : f.group === "index" ? entry!.index_sha : entry!.untracked_sha;
    return { rev: r, label: t("储藏里的{p0}", { p0: f.group === "tracked" ? t("版本§储藏") : f.group === "index" ? t("暂存版本") : t("未跟踪文件") }) };
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="stash-tab">
      {header}
      <div className="flex min-h-0 min-w-0 flex-1">
        <ul
          ref={listEl}
          role="listbox"
          aria-label={t("储藏")}
          aria-activedescendant={entry ? `stash-${entry.index}` : undefined}
          tabIndex={0}
          data-testid="stash-list"
          {...contextProps(menu.open, () => (entry ? itemsFor(entry) : []))}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") (e.preventDefault(), move(at + 1));
            else if (e.key === "ArrowUp") (e.preventDefault(), move(at - 1));
            else if (e.key === "Home") (e.preventDefault(), move(0));
            else if (e.key === "End") (e.preventDefault(), move(list.length - 1));
            else if (e.key === "Delete" && entry) (e.preventDefault(), void doDrop(entry));
            else if (e.key === "Enter" && entry) (e.preventDefault(), listEl.current?.closest("[data-testid=stash-tab]")?.querySelector<HTMLElement>('[data-testid="stash-groups"] [role="listbox"]')?.focus());
            else contextProps(menu.open, () => (entry ? itemsFor(entry) : [])).onKeyDown(e);
          }}
          className="m-0 w-[300px] shrink-0 list-none overflow-y-auto border-r border-line p-1 outline-none max-[1000px]:w-[250px] focus-visible:[&>li[aria-selected=true]]:outline focus-visible:[&>li[aria-selected=true]]:outline-2 focus-visible:[&>li[aria-selected=true]]:-outline-offset-2 focus-visible:[&>li[aria-selected=true]]:outline-pine"
        >
          {list.map((e) => {
            const on = e.sha === sel;
            const smart = smartLabel(e);
            return (
              <li
                key={e.sha}
                id={`stash-${e.index}`}
                role="option"
                aria-selected={on}
                data-testid="stash-row"
                data-sha={e.sha}
                data-name={e.name}
                data-smart={smart ? "true" : undefined}
                data-tip={t("{full} · 基于 {p1}", { full: full(e.time), p1: e.base.slice(0, 7) })}
                onClick={() => {
                  setSel(e.sha);
                  listEl.current?.focus({ preventScroll: true });
                }}
                onContextMenu={(ev) => {
                  ev.preventDefault();
                  setSel(e.sha);
                  menu.open({ x: ev.clientX, y: ev.clientY }, itemsFor(e));
                }}
                className={`flex cursor-default flex-col gap-0.5 rounded-lg px-2.5 py-1.5 ${on ? "bg-sel" : "hover:bg-hover"}`}
              >
                <span className="flex items-center gap-1.5 text-[13px]">
                  <span className="min-w-0 flex-1 truncate " title={e.message}>
                    {e.message}
                  </span>
                  {smart && (
                    <span className="shrink-0 rounded border border-[var(--warn-bd)] bg-[var(--warn-bg)] px-1 text-[11px] leading-[15px] text-warn" data-testid="stash-smart" data-tip={t("签出、更新、合并、变基时 Kovra 自动留下的储藏，可以在这里找回")}>
                      {smart}
                    </span>
                  )}
                </span>
                <span className="flex items-center gap-1.5 text-[12px] text-muted">
                  <span className="shrink-0 font-mono text-[11px] text-faint">{e.name}</span>
                  <span className="min-w-0 flex-1 truncate">{e.branch ?? "detached HEAD"}</span>
                  <span className="shrink-0 tabular-nums text-faint">{relTime(e.time, now)}</span>
                </span>
              </li>
            );
          })}
        </ul>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel">
          {entry && (
            <div className="flex min-h-[40px] shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3 py-1.5" data-testid="stash-actions">
              <span className="min-w-0 flex-1 truncate text-[13px] " title={entry.raw}>
                {entry.message}
              </span>
              <Button className="!h-7 shrink-0" variant="primary" data-testid="stash-pop" kbd="" onClick={() => void applyStash(path, entry, { pop: true })} title={t("应用并删除这个储藏")}>
                {t("弹出")}
              </Button>
              <Button className="!h-7 shrink-0" data-testid="stash-apply" onClick={() => useGitUi.getState().setDialog({ kind: "unstash", path, sha: entry.sha })} title={t("应用，可以选择恢复暂存区、应用后是否删除")}>
                {t("应用…")}
              </Button>
              <Button className="!h-7 shrink-0" data-testid="stash-branch" onClick={() => useGitUi.getState().setDialog({ kind: "stashBranch", path, sha: entry.sha, message: entry.message })}>
                <GitBranch size={13} /> {t("新建分支…")}
              </Button>
              <Button className="!h-7 shrink-0 !text-err" data-testid="stash-drop" onClick={() => void doDrop(entry)}>
                <Trash2 size={13} /> {t("删除")}
              </Button>
            </div>
          )}
          {fileError ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-8 text-center" data-testid="stash-files-error">
              <TriangleAlert size={20} className="text-err" />
              <p className="m-0 max-w-[480px] whitespace-pre-line font-mono text-[12px] text-muted">{fileError}</p>
            </div>
          ) : !data ? (
            <div className="space-y-2 p-4" aria-busy="true">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-1/2" />
            </div>
          ) : (
            <>
              <div className="flex max-h-[38%] min-h-[88px] shrink-0 flex-col overflow-y-auto border-b border-line" data-testid="stash-groups">
                <div className="sticky top-0 z-[1] flex h-7 shrink-0 items-center border-b border-line bg-panel px-3 text-[12px] text-muted" data-testid="stash-summary">
                  {filesSummary(data.files)}
                </div>
                {groups.map((g) => (
                  <section key={g.group} aria-label={g.label} data-testid="stash-group" data-group={g.group}>
                    <div className="px-3 pb-0.5 pt-1.5 text-[11px]  text-faint">
                      {g.label}{paren(String(g.files.length))}
                    </div>
                    <FileList files={g.files} selected={file?.group === g.group ? file.path : null} onSelect={(f) => setFile(f as GitStashFile)} onOpen={(f) => setFile(f as GitStashFile)} openOn="click" testid={`stash-files-${g.group}`} label={g.label} />
                  </section>
                ))}
                {data.truncated && <div className="px-3 py-2 text-[12px] text-muted">{tr("只显示前 {filesCount} 个文件", { filesCount: data.files.length })}</div>}
              </div>
              {file && entry ? (
                <RefDiff key={`${file.group}:${file.path}`} projectId={projectId} path={path} file={file} left={leftOf} right={rightOf(file)} onClose={() => setFile(null)} />
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-8 text-center text-muted" data-testid="stash-placeholder">
                  <FileDiff size={22} className="text-faint" />
                  <div className="text-[13px]">{t("选择一个文件查看差异")}</div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {menu.node}
    </div>
  );
}

/**
 * The 储藏与搁置 tab: two parts, 储藏 (git stash) and 搁置 (the shelf of Kovra: selected files or blocks, kept outside the repository), switched
 * at the top. It opens on the stashes.
 */
export function GitStash({ projectId, path, status, rev }: { projectId: string; path: string; status: GitStatus; rev: number }) {
  const [part, setPart] = useState<"stash" | "shelf">(() => (useGitUi.getState().wantShelf ? "shelf" : "stash"));
  const wantShelf = useGitUi((s) => s.wantShelf);
  useEffect(() => {
    if (!wantShelf) return;
    setPart("shelf");
    useGitUi.setState({ wantShelf: false });
  }, [wantShelf]);
  const [shelfN, setShelfN] = useState<number | null>(null);
  const tick = useGitUi((s) => s.stashTick);
  // the count of shelved items is known without opening the part (and a first visit goes to the part that has something)
  useEffect(() => {
    let alive = true;
    void api.gitShelfList(projectId, path).then((l) => {
      if (!alive) return;
      setShelfN(l.length);
    }).catch(() => undefined);
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, path, rev, tick]);
  const tab = (id: "stash" | "shelf", label: string, n: number | null) => (
    <button
      key={id}
      type="button"
      role="tab"
      aria-selected={part === id}
      data-testid={`part-${id}`}
      onClick={() => setPart(id)}
      className={`inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-[13px] ${part === id ? "bg-sel  text-fg" : "text-muted hover:bg-hover hover:text-fg"}`}
    >
      {label}
      {n ? <span className="tabular-nums text-faint">{n}</span> : null}
    </button>
  );
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="stash-shelf-tab" data-part={part}>
      <div role="tablist" aria-label={t("储藏与搁置")} className="flex h-9 shrink-0 items-center gap-1 border-b border-line bg-panel2 px-3">
        {tab("stash", t("储藏"), status.stash_count)}
        {tab("shelf", t("搁置"), shelfN)}
        <span className="min-w-0 flex-1" />
        <span className="hidden truncate text-[12px] text-faint min-[1100px]:inline" data-testid="stash-vs-shelf">
          {t("搁置可以只收选中的文件或块，不碰暂存区，存在 Kovra 自己的目录里")}
        </span>
      </div>
      {part === "stash" ? <StashPart projectId={projectId} path={path} status={status} rev={rev} /> : <GitShelf projectId={projectId} path={path} status={status} rev={rev} onCount={setShelfN} />}
    </div>
  );
}
