import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowUpToLine,
  ListOrdered,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FileText,
  FileDiff,
  GitBranch,
  GitCommitHorizontal,
  GitCompareArrows,
  GitGraph as GitGraphIcon,
  Hash,
  Eye,
  Pencil,
  RefreshCw,
  LocateFixed,
  Layers,
  Trash2,
  FileDown,
  Search,
  SearchX,
  Tag,
  TriangleAlert,
  Undo2,
  X,
  CornerUpLeft,
  Download,
  RotateCcw,
  Cherry,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { applyChanges, getVersions, openBranchFiles, openDropCommits, openPatchCreate, openSquash } from "../lib/gittoolactions";
import { GOTO_LIMIT, gotoCandidates, isHashLike } from "../lib/gittools";
import { setGotoHandler } from "./GitToolDialogs";
import { api } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { absPath } from "../lib/gitchanges";
import { commitMatches, envsByBranch, formatCommitDate, formatCommitFull, layoutGraph, nextMatch, refPills, shortHash, type RefPill } from "../lib/gitgraph";
import {
  clickSel,
  effectiveFilter,
  filterKey,
  filterRequest,
  HIGHLIGHT_LABEL,
  highlightFlags,
  isFiltered,
  keepSel,
  loadFilter,
  menuModel,
  moveSel,
  NO_SEL,
  saveFilter,
  selectedCommits,
  type HighlightMode,
  type LogFilterState,
  type Sel,
} from "../lib/gitlog";
import { branchFromTag, checkoutTag, compareTag, openRebase, openTagDelete, openTagPush } from "../lib/gitadvanced";
import { tagMenu as tagMenuModel } from "../lib/gittags";
import { setTagMenuHandler } from "./GitGraphParts";
import { openView } from "../lib/gitactions";
import { checkoutCommit, cherryPick, compareLocal, compareTwo, newBranchHere, newTagHere, openCommitDiff, openReset, openReword, openRevertMerge, pushUpTo, revertCommits, undoCommit } from "../lib/gitlogactions";
import { repoFailure, useGitUi } from "../lib/gitstore";
import { useStore } from "../lib/store";
import type { GitAuthors, GitCommit, GitFile, GitLogFacts, GitLogPage, GitRef } from "../lib/types";
import { Button } from "./Button";
import { type FileActions, SelectionDetail } from "./GitGraphFiles";
import { CommitDetail, GraphCell, graphWidth, Marked, MergeMark, Pills, ROW_H } from "./GitGraphParts";
import { LogFilters } from "./GitLogFilters";
import { RefDiff } from "./GitRefParts";
import { MenuButton, useMenu, type MenuItem } from "./Menu";
import type { Anchor } from "./popup";
import { Modal, Skeleton } from "./ui";
import { t, tr } from "../lib/i18n";

/** Commits per request. */
const PAGE = 300;
const DATE_W = 104;
const AUTHOR_W = 100;
const HASH_W = 68;
const MIN_DETAIL = 110;

interface Data {
  commits: GitCommit[];
  refs: GitRef[];
  head: { hash: string | null; branch: string | null; detached: boolean };
  more: boolean;
  empty: boolean;
}

const dataOf = (p: GitLogPage): Data => ({ commits: p.commits, refs: p.refs, head: { hash: p.head, branch: p.head_branch, detached: p.detached }, more: p.more, empty: p.empty });

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);
const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

function ls(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

/** What a failed read says, in words: not a repository, gone, or something else. */
function describe(error: string): { title: string; hint: string } {
  const kind = repoFailure(error);
  if (kind === "not-repo") return { title: t("这个目录不是 git 仓库"), hint: t("里面没有 git 历史，可能是 .git 被删除了。") };
  if (kind === "gone") return { title: t("这个仓库现在不可用"), hint: error };
  return { title: t("读不到提交历史"), hint: error };
}

const ICONS: Record<string, ReactNode> = {
  "copy-hash": <Copy size={14} />,
  "copy-short": <Hash size={14} />,
  "copy-subject": <FileText size={14} />,
  checkout: <Download size={14} />,
  "new-branch": <GitBranch size={14} />,
  "new-tag": <Tag size={14} />,
  "cherry-pick": <Cherry size={14} />,
  revert: <Undo2 size={14} />,
  reset: <RotateCcw size={14} />,
  undo: <CornerUpLeft size={14} />,
  reword: <Pencil size={14} />,
  rebase: <ListOrdered size={14} />,
  "push-upto": <ArrowUpToLine size={14} />,
  squash: <Layers size={14} />,
  "drop-commits": <Trash2 size={14} />,
  "make-patch": <FileDown size={14} />,
  "compare-local": <GitCompareArrows size={14} />,
  "open-diff": <FileDiff size={14} />,
  "compare-two": <GitCompareArrows size={14} />,
};

/**
 * 日志: the history of a repository of the project, the second tab of the Git page. A table of commits (graph,
 * message with its refs, date, author, hash) that loads page by page, filters (branch, author, date, path), a detail panel for the selected commit(s),
 * search, keyboard, and the context menu with what can be done to commits.
 * The repository and directory come from the page's selector (the page remounts it when they change).
 */
export function GitGraphView({ repo, path, head: statusHead }: { repo: string; path: string; head: string | null }) {
  const projectId = useStore((s) => s.projectId)!;
  const view = useStore((s) => s.view);
  const notify = useStore((s) => s.notify);
  const logTick = useGitUi((s) => s.logTick);
  const logFocus = useGitUi((s) => s.logFocus);

  const [filter, setFilterState] = useState<LogFilterState>(() => loadFilter(ls(), filterKey(projectId, repo)));
  const setFilter = useCallback(
    (f: LogFilterState) => {
      setFilterState(f);
      saveFilter(ls(), filterKey(projectId, repo), f);
    },
    [projectId, repo],
  );
  const req = useMemo(() => filterRequest(filter), [filter]);
  const reqKey = JSON.stringify(req);
  const reqRef = useRef(req);
  reqRef.current = req;
  const filtered = isFiltered(filter);
  const eff = effectiveFilter(filter);
  // with an author or date filter the commits that stay are not neighbours any more: no lines to draw between them
  const flat = eff.authors.length > 0 || eff.preset !== "none";

  const [query, setQuery] = useState("");
  const [data, setData] = useState<Data | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [sel, setSel] = useState<Sel>(NO_SEL);
  const [detailOpen, setDetailOpen] = useState(true);
  const [detailH, setDetailH] = useState(210);
  const [fileView, setFileView] = useState<{ file: GitFile; left: { rev: string; label: string }; right: { rev: string | null; label: string } } | null>(null);
  const sized = useRef(false);
  const [sbw, setSbw] = useState(0);
  const body = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const seq = useRef(0);
  /** the page that is being read */
  const busyMore = useRef<Promise<void> | null>(null);
  const moreFailed = useRef(false);
  /** the list itself is being read */
  const busyFirst = useRef(false);
  /** the row that was at the top of the table before the list was read again, and where it was */
  const anchor = useRef<{ order: string[]; at: number; off: number } | null>(null);
  const dataRef = useRef<Data | null>(null);
  dataRef.current = data;
  const menu = useMenu(t("提交"));
  const now = useMemo(() => Date.now(), []);

  // the table has the focus when the page opens (arrows work at once); the focus trap only moves it when it is elsewhere
  useEffect(() => {
    scroller.current?.focus({ preventScroll: true });
  }, []);

  // ---- reading ----
  // `new`: nothing is shown until it is there; `filter`: what is shown stays until then; `again`: the same list as before, as far as it was loaded
  const first = useCallback(
    async (mode: "new" | "filter" | "again") => {
      const my = ++seq.current;
      const keep = mode !== "new";
      busyFirst.current = true;
      setLoading(true);
      setError(null);
      setMoreError(null);
      if (!keep) setData(null);
      try {
        const r = reqRef.current;
        const next = dataOf(await api.gitLog(projectId, path, r.scope, 0, PAGE, r.filter));
        // (down to the last commit that was there: new ones push it further down)
        const old = mode === "again" ? (dataRef.current?.commits ?? []) : [];
        const have = new Set(next.commits.map((c) => c.hash));
        while (my === seq.current && next.more && (next.commits.length < old.length || (next.commits.length < old.length + PAGE && old.length > 0 && !have.has(old[old.length - 1].hash)))) {
          const p = await api.gitLog(projectId, path, r.scope, next.commits.length, PAGE, r.filter);
          const add = p.commits.filter((c) => !have.has(c.hash));
          for (const c of add) have.add(c.hash);
          next.commits = [...next.commits, ...add];
          next.more = p.more && add.length > 0;
        }
        if (my !== seq.current) return;
        const el = scroller.current;
        // (at the very top the new commits are what is to be seen)
        anchor.current = mode === "again" && el && el.scrollTop > 0 && dataRef.current ? { order: dataRef.current.commits.map((c) => c.hash), at: Math.floor(el.scrollTop / ROW_H), off: el.scrollTop % ROW_H } : null;
        setData(next);
      } catch (e) {
        if (my !== seq.current) return;
        setError(msg(e));
        if (!keep) setData(null);
      } finally {
        if (my === seq.current) {
          busyFirst.current = false;
          setLoading(false);
        }
      }
    },
    [projectId, path, reqKey], // eslint-disable-line react-hooks/exhaustive-deps
  );
  // a filter changed: the list is read again (what was there stays until the new one is, so that nothing flickers)
  const filterRead = useRef(false);
  useEffect(() => {
    void first(filterRead.current ? "filter" : "new");
    filterRead.current = true;
  }, [first]);
  // something wrote to the repository (a commit, a reset, a fetch ...) or HEAD moved: read again, keep the selection
  const lastHead = useRef(statusHead);
  const lastTick = useRef(logTick);
  useEffect(() => {
    // (HEAD going from "not read yet" to a hash is no move)
    const moved = lastHead.current != null && lastHead.current !== statusHead;
    const ticked = lastTick.current !== logTick;
    lastHead.current = statusHead;
    lastTick.current = logTick;
    if (moved || ticked) void first("again");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logTick, statusHead]);

  const more = useCallback((): Promise<void> => {
    const d = dataRef.current;
    if (busyMore.current) return busyMore.current;
    if (!d || !d.more) return Promise.resolve();
    setLoadingMore(true);
    setMoreError(null);
    moreFailed.current = false;
    const my = seq.current;
    const run = async () => {
      try {
        const r = reqRef.current;
        const p = await api.gitLog(projectId, path, r.scope, d.commits.length, PAGE, r.filter);
        if (my !== seq.current) return;
        setData((cur) => {
          if (!cur) return cur;
          const have = new Set(cur.commits.map((c) => c.hash));
          return { ...cur, commits: [...cur.commits, ...p.commits.filter((c) => !have.has(c.hash))], more: p.more && p.commits.length > 0, refs: p.refs };
        });
      } catch (e) {
        moreFailed.current = true;
        if (my === seq.current) setMoreError(msg(e));
      } finally {
        busyMore.current = null;
        setLoadingMore(false);
      }
    };
    return (busyMore.current = run());
  }, [projectId, path, reqKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---- authors, the highlight ----
  const [authors, setAuthors] = useState<GitAuthors | null>(null);
  const authorsAsked = useRef(false);
  const loadAuthors = useCallback(() => {
    if (authorsAsked.current) return;
    authorsAsked.current = true;
    api
      .gitLogAuthors(projectId, path)
      .then(setAuthors)
      .catch(() => {
        authorsAsked.current = false;
      });
  }, [projectId, path]);
  useEffect(() => {
    if (filter.highlight === "mine" || filter.authors.length) loadAuthors();
  }, [filter.highlight, filter.authors.length, loadAuthors]);
  const [unique, setUnique] = useState<Set<string> | null>(null);
  useEffect(() => {
    if (filter.highlight !== "branch") return;
    let alive = true;
    api
      .gitLogUnique(projectId, path)
      .then((l) => alive && setUnique(new Set(l)))
      .catch(() => alive && setUnique(null));
    return () => {
      alive = false;
    };
  }, [filter.highlight, projectId, path, data?.head.hash, logTick]);

  // ---- what the table shows ----
  const commits = data?.commits ?? [];
  const layout = useMemo(() => layoutGraph(flat ? commits.map((c) => ({ hash: c.hash, parents: [] as string[] })) : commits), [data?.commits, flat]); // eslint-disable-line react-hooks/exhaustive-deps
  const envs = useMemo(() => envsByBranch(view?.environments ?? [], repo), [view, repo]);
  const pillMap = useMemo(() => (data ? refPills(data.refs, data.head, envs) : new Map<string, RefPill[]>()), [data, envs]);
  const indexOf = useMemo(() => new Map(commits.map((c, i) => [c.hash, i])), [data?.commits]); // eslint-disable-line react-hooks/exhaustive-deps
  const order = useMemo(() => commits.map((c) => c.hash), [data?.commits]); // eslint-disable-line react-hooks/exhaustive-deps
  const q = query.trim();
  const hits = useMemo(() => commits.map((c) => commitMatches(c, q)), [data?.commits, q]); // eslint-disable-line react-hooks/exhaustive-deps
  const hitCount = q ? hits.filter(Boolean).length : 0;
  const hl = useMemo(() => highlightFlags(filter.highlight, commits, unique, authors?.me ?? null), [filter.highlight, data?.commits, unique, authors]); // eslint-disable-line react-hooks/exhaustive-deps
  const picked = useMemo(() => selectedCommits(commits, sel), [data?.commits, sel]); // eslint-disable-line react-hooks/exhaustive-deps
  const pickedSet = useMemo(() => new Set(sel.picks), [sel]);
  const selIndex = sel.cursor != null ? (indexOf.get(sel.cursor) ?? -1) : -1;
  const gw = graphWidth(layout.width);
  const count = commits.length + (data?.more ? 1 : 0);

  const virt = useVirtualizer({ count, getScrollElement: () => scroller.current, estimateSize: () => ROW_H, overscan: 14 });
  const items = virt.getVirtualItems();
  const lastIndex = items.length ? items[items.length - 1].index : -1;
  useEffect(() => {
    if (data?.more && !moreError && lastIndex >= commits.length - 30) void more();
    // (`loadingMore`: a page that was dropped because the list was read again is asked for again)
  }, [lastIndex, commits.length, data?.more, moreError, more, loadingMore]);
  // the list was read again: the row that was at the top is there again (or the next one that still exists), whatever came in above it
  useLayoutEffect(() => {
    const a = anchor.current;
    anchor.current = null;
    if (!a || !scroller.current) return;
    for (let i = a.at; i < a.order.length; i++) {
      const at = indexOf.get(a.order[i]);
      if (at == null) continue;
      scroller.current.scrollTop = at * ROW_H + (i === a.at ? a.off : 0);
      return;
    }
  }, [indexOf]);

  // after a read: what is still there stays selected
  useEffect(() => {
    setSel((s) => (s.picks.length ? keepSel(s, order) : s));
  }, [order]);

  // about 200 px, but never more than 42 % of the space: a small window keeps rows to look at
  useLayoutEffect(() => {
    if (sized.current || !body.current) return;
    sized.current = true;
    setDetailH(Math.max(MIN_DETAIL, Math.min(210, Math.round(body.current.clientHeight * 0.42))));
  }, []);

  // the scroll bar takes width from the rows but not from the header: the header leaves the same gap
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const measure = () => setSbw(el.offsetWidth - el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [data?.commits.length, loading]);

  const clearFilter = () => setFilter({ ...filter, branches: [], authors: [], preset: "none", from: "", to: "", paths: [] });

  // ---- selection ----
  /** Select just this row (search, jumps, the new hash of a reworded commit). */
  const select = useCallback(
    (i: number, opts: { detail?: boolean; focus?: boolean } = {}) => {
      const c = dataRef.current?.commits[i];
      if (!c) return;
      setSel(moveSel(NO_SEL, dataRef.current!.commits.map((x) => x.hash), c.hash, false));
      if (opts.detail) setDetailOpen(true);
      virt.scrollToIndex(i, { align: "auto" });
      if (opts.focus) scroller.current?.focus({ preventScroll: true });
    },
    [virt],
  );

  // the panel opening or growing takes room from the table: the selected row stays in view
  useEffect(() => {
    if (selIndex >= 0) virt.scrollToIndex(selIndex, { align: "auto" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailOpen, detailH]);

  // typing in the search jumps to the first match when the selection is not one
  useEffect(() => {
    if (!q || !commits.length) return;
    if (selIndex >= 0 && hits[selIndex]) return;
    const i = nextMatch(hits, -1, 1);
    if (i >= 0) select(i);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, commits.length === 0]);

  const jump = async (hash: string) => {
    // a commit that is on a page not loaded yet: load pages until it is there
    for (;;) {
      const d = dataRef.current;
      if (!d) return;
      const i = d.commits.findIndex((c) => c.hash === hash);
      if (i >= 0) return select(i, { detail: true });
      const actions = filtered ? [{ label: t("清除过滤"), primary: true, fn: () => (clearFilter(), useGitUi.getState().focusLogCommit(path, hash)) }] : undefined;
      if (!d.more) return notify(t("这个提交不在当前范围里"), "error", undefined, { actions });
      if (d.commits.length >= GOTO_LIMIT) return notify(t("读了 {commitsCount} 个提交还没有找到“{text}”", { commitsCount: d.commits.length, text: shortHash(hash) }), "error", undefined, { actions });
      await more();
      await new Promise((r) => setTimeout(r, 0));
      // (the table says so)
      if (moreFailed.current) return;
    }
  };
  // a commit that was asked for (from an annotation or a file's history, the reworded one under its new hash)
  useEffect(() => {
    if (!logFocus || norm(logFocus.path) !== norm(path) || !data || loading || busyFirst.current) return;
    useGitUi.setState({ logFocus: null });
    void jump(logFocus.hash);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logFocus, data, loading, path]);

  // ---- go to a hash, branch or tag (Ctrl+G, the button of the toolbar) ----
  const filterRef = useRef(filter);
  filterRef.current = filter;
  useEffect(() => {
    const target = (text: string): string | null => {
      const d = dataRef.current;
      const str = text.trim();
      if (isHashLike(str)) return str.toLowerCase();
      const r = d?.refs.find((x) => x.name === str) ?? d?.refs.find((x) => x.name.toLowerCase() === str.toLowerCase());
      return r?.target ?? null;
    };
    setGotoHandler({
      complete: (q) => {
        const d = dataRef.current;
        return gotoCandidates(q, (d?.refs ?? []).map((r) => ({ name: r.name, kind: r.kind === "local" ? "branch" : r.kind, target: r.target })), (d?.commits ?? []).map((c) => c.hash));
      },
      go: async (text) => {
        let want = target(text);
        if (!want) {
          // not among the refs of the log: ask git what it is (a tag or branch that the filter hides, a longer expression)
          try {
            const info = await api.gitResolveRef(projectId, path, text);
            if (!info.ok) return info.error ?? t("找不到“{text}”", { text });
            want = info.hash;
          } catch (e) {
            return msg(e);
          }
        }
        if (!want) return t("找不到“{text}”", { text });
        for (;;) {
          const d = dataRef.current;
          if (!d) return t("日志还没有读好");
          const i = d.commits.findIndex((c) => c.hash.startsWith(want!));
          if (i >= 0) {
            select(i, { detail: true, focus: true });
            return null;
          }
          if (!d.more) return t("“{text}”不在当前显示的范围里（可能被过滤器、或者当前分支 / 所有分支的范围排除了）", { text });
          if (d.commits.length >= GOTO_LIMIT) {
            const isRef = !isHashLike(text);
            notify(t("读了 {commitsCount} 个提交还没有找到“{text}”", { commitsCount: d.commits.length, text }), "info", undefined, {
              life: 12_000,
              actions: isRef ? [{ label: t("按这个引用筛选"), primary: true, fn: () => setFilter({ ...filterRef.current, branches: [text.trim()] }) }] : undefined,
            });
            return t("读了 {GOTO_LIMIT} 个提交还没有找到“{text}”：它离得太远。{p2}", { GOTO_LIMIT, text, p2: isRef ? t("可以按这个引用筛选日志。") : t("试试按分支筛选。") });
          }
          await more();
          await new Promise((r) => setTimeout(r, 0));
          if (moreFailed.current) return t("读不到提交历史");
        }
      },
    });
    return () => setGotoHandler(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, path, more, select]);
  const openGoto = useCallback(() => useGitUi.getState().setDialog({ kind: "gotoRef", path }), [path]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "g" || e.isComposing) return;
      if (document.querySelector('[role="dialog"], [data-popup]')) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest(".xterm") || target?.closest("input, textarea")) return;
      e.preventDefault();
      openGoto();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openGoto]);

  // ---- the context menu ----
  const menuSeq = useRef(0);
  const copy = async (text: string, what: string) => void ((await copyText(text)) && notify(what));

  const buildItems = (ps: GitCommit[], facts: GitLogFacts | null): MenuItem[] => {
    const curName = facts?.branch ?? data?.head.branch ?? shortHash(facts?.head ?? data?.head.hash ?? "");
    const entries = menuModel({ commits: ps, facts, cur: curName });
    const hashes = ps.map((c) => c.hash);
    const by = new Map(commits.map((c) => [c.hash, c]));
    const one = ps[0];
    const run: Record<string, () => void> = {
      "copy-hash": () => void copy(hashes.join("\n"), hashes.length > 1 ? t("已复制 {hashesCount} 个哈希", { hashesCount: hashes.length }) : t("已复制 {p0}", { p0: hashes[0] })),
      "copy-short": () => void copy(hashes.map(shortHash).join("\n"), hashes.length > 1 ? t("已复制 {hashesCount} 个短哈希", { hashesCount: hashes.length }) : t("已复制 {shortHash}", { shortHash: shortHash(hashes[0]) })),
      "copy-subject": () => void copy(ps.map((c) => c.subject).join("\n"), t("已复制提交消息")),
      checkout: () => void checkoutCommit(path, one.hash),
      "new-branch": () => newBranchHere(path, one.hash),
      "new-tag": () => newTagHere(path, one.hash),
      "cherry-pick": () => void cherryPick(path, hashes),
      revert: () => (ps.length === 1 && one.parents.length > 1 ? openRevertMerge(path, one.hash, one.parents.map((p) => ({ hash: p, subject: by.get(p)?.subject ?? "" }))) : void revertCommits(path, hashes)),
      reset: () => openReset(path, one.hash),
      undo: () => void undoCommit(path),
      reword: () => void openReword(path, one.hash),
      rebase: () => openRebase(path, one.hash),
      "push-upto": () => pushUpTo(path, one.hash),
      squash: () => openSquash(path, [...hashes].reverse()),
      "drop-commits": () => openDropCommits(path, [...hashes].reverse()),
      "make-patch": () => openPatchCreate(path, { kind: "commits", hashes: [...hashes].reverse() }),
      "compare-local": () => compareLocal(path, one.hash),
      "open-diff": () => openCommitDiff(path, one.hash),
      "compare-two": () => compareTwo(path, ps[1].hash, ps[0].hash),
    };
    const out: MenuItem[] = [];
    let group = -1;
    for (const e of entries) {
      if (group >= 0 && e.group !== group) out.push({ separator: true });
      group = e.group;
      out.push({ id: e.id, label: e.label, icon: ICONS[e.id] ?? <GitCommitHorizontal size={14} />, disabled: e.disabled, why: e.why, danger: e.danger, onSelect: run[e.id], kbd: e.id === "copy-hash" ? "Ctrl+C" : e.id === "open-diff" ? "Ctrl+D" : undefined });
    }
    return out;
  };

  /** Open the menu of `ps`: what the backend says about them is asked first (a moment), so that grey items are right from the start. */
  // right click on a tag pill: the same menu as in the branch popup
  useEffect(() => {
    setTagMenuHandler((name, ev) => {
      const tagRef = data?.refs.find((r) => r.kind === "tag" && r.name === name);
      const cur = data?.head.branch ?? shortHash(data?.head.hash ?? "");
      const remotes = [...new Set((data?.refs ?? []).filter((r) => r.kind === "remote").map((r) => r.name.split("/")[0]))];
      const entries = tagMenuModel({ name, cur, sha: tagRef?.target ?? "", remotes, detachedAt: data?.head.detached ? data.head.hash : null });
      const run: Record<string, () => void> = {
        checkout: () => void checkoutTag(path, name),
        "new-branch": () => branchFromTag(path, name),
        compare: () => compareTag(path, name, cur),
        push: () => openTagPush(path, name),
        delete: () => openTagDelete(path, name),
        copy: () => void copy(name, t("已复制 {name}", { name })),
      };
      const out: MenuItem[] = [];
      let g = -1;
      for (const e of entries) {
        if (g >= 0 && e.group !== g) out.push({ separator: true });
        g = e.group;
        out.push({ id: e.id, label: e.label, disabled: e.disabled, why: e.why, danger: e.danger, onSelect: run[e.id] });
      }
      menu.open({ x: ev.clientX, y: ev.clientY }, out);
    });
    return () => setTagMenuHandler(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, path]);

  const openMenu = async (anchor: Anchor, ps: GitCommit[]) => {
    const my = ++menuSeq.current;
    let facts: GitLogFacts | null = null;
    try {
      facts = await Promise.race([api.gitLogFacts(projectId, path, ps.map((c) => c.hash)), new Promise<null>((r) => setTimeout(() => r(null), 2500))]);
    } catch {
      facts = null;
    }
    if (my !== menuSeq.current) return;
    menu.open(anchor, buildItems(ps, facts));
  };

  const diffOfSelection = () => {
    if (picked.length === 1) openCommitDiff(path, picked[0].hash);
    else if (picked.length === 2) compareTwo(path, picked[1].hash, picked[0].hash);
    else notify(t("请选一个提交，或者选两个来比较"), "error");
  };

  // ---- files of the detail panel ----
  /** `from`: the oldest commit of a selection whose changes are listed as one (`SelectionDetail` lists files only for commits on one line). */
  const fileActions = (left: { rev: string; label: string }, right: { rev: string; label: string }, from: string | null = null): FileActions => ({
    open: (f) => setFileView({ file: f, left, right }),
    // (the file has the same name on both sides: a rename or an addition was between the commit and its parent)
    compareLocal: (f) => setFileView({ file: { ...f, from: null, status: f.status === "D" ? "A" : "M" }, left: right, right: { rev: null, label: t("工作区") } }),
    editor: (f) =>
      void api
        .openFileAt(absPath(path, f.path), 1)
        .then((w) => notify(w === "vscode" ? t("已在 VS Code 中打开") : t("没有找到 VS Code，已在资源管理器中定位")))
        .catch((e) => notify(msg(e), "error")),
    copyPaths: (fs) => void copy(fs.map((f) => f.path).join("\n"), fs.length > 1 ? t("已复制 {n} 个路径", { n: fs.length }) : t("已复制路径")),
    view: (f) => openView(path, { kind: "file", file: f.path, rev: f.status === "D" ? left.rev : right.rev }),
    annotate: (f) => openView(path, { kind: "file", file: f.path, rev: f.status === "D" ? left.rev : right.rev, annotate: true }),
    history: (f) => openView(path, { kind: "history", file: f.path, rev: null, now: f.path }),
    pickChanges: (fs) => void applyChanges(path, right.rev ?? "", fs.map((f) => f.path), "pick", from),
    revertChanges: (fs) => void applyChanges(path, right.rev ?? "", fs.map((f) => f.path), "revert", from),
    getVersion: (fs) => void getVersions(path, right.rev ?? "", fs.map((f) => ({ file: f.path, rev_path: f.path })), shortHash(right.rev ?? "")),
    compareBranch: (fs) => openBranchFiles(path, fs.map((f) => f.path), "compare"),
    getFromBranch: (fs) => openBranchFiles(path, fs.map((f) => f.path), "get"),
  });

  const onTableKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    const n = commits.length;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c" && picked.length) {
      e.preventDefault();
      void copy(picked.map((c) => c.hash).join("\n"), picked.length > 1 ? t("已复制 {pickedCount} 个哈希", { pickedCount: picked.length }) : t("已复制 {hash}", { hash: picked[0].hash }));
      return;
    }
    if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "d") {
      e.preventDefault();
      diffOfSelection();
      return;
    }
    if (mod || e.altKey) return;
    const page = Math.max(1, Math.floor((scroller.current?.clientHeight ?? 300) / ROW_H) - 1);
    const go = (i: number) => {
      e.preventDefault();
      if (!n) return;
      const k = Math.min(Math.max(i, 0), n - 1);
      setSel((s) => moveSel(s, order, commits[k].hash, e.shiftKey));
      setDetailOpen(true);
      virt.scrollToIndex(k, { align: "auto" });
    };
    if (e.key === "ArrowDown") go(selIndex < 0 ? 0 : selIndex + 1);
    else if (e.key === "ArrowUp") go(selIndex < 0 ? 0 : selIndex - 1);
    else if (e.key === "PageDown") go(selIndex < 0 ? page : selIndex + page);
    else if (e.key === "PageUp") go(selIndex < 0 ? 0 : selIndex - page);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(n - 1);
    else if (e.key === "Enter") {
      e.preventDefault();
      if (selIndex < 0 && n) select(0, { detail: true });
      else setDetailOpen(true);
    } else if (e.key === "Escape" && sel.picks.length > 1 && sel.cursor) {
      // Esc takes the selection back to the one commit the keyboard is on
      e.stopPropagation();
      setSel(moveSel(NO_SEL, order, sel.cursor, false));
    } else if (selIndex >= 0 && (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) {
      e.preventDefault();
      const r = scroller.current?.querySelector(`[data-index="${selIndex}"]`)?.getBoundingClientRect();
      void openMenu({ x: (r?.left ?? 200) + 80, y: (r?.bottom ?? 200) - 6 }, picked.length ? picked : [commits[selIndex]]);
    }
  };

  const onSearchKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      const i = nextMatch(hits, selIndex, e.shiftKey ? -1 : 1);
      if (i >= 0) select(i);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      // back to the table
      e.preventDefault();
      scroller.current?.focus({ preventScroll: true });
      onTableKey(e);
    }
  };

  const step = (dir: 1 | -1) => {
    const i = nextMatch(hits, selIndex, dir);
    if (i >= 0) select(i);
  };

  // ---- the divider between the table and the detail panel ----
  const drag = (e: React.PointerEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = detailH;
    const max = () => Math.max(MIN_DETAIL, (body.current?.clientHeight ?? 500) - 120);
    const mv = (ev: PointerEvent) => setDetailH(Math.min(max(), Math.max(MIN_DETAIL, startH + (startY - ev.clientY))));
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
  };

  const showDetail = detailOpen && picked.length > 0;
  const failure = error && !data ? describe(error) : null;
  const pos = q && selIndex >= 0 && hits[selIndex] ? hits.slice(0, selIndex + 1).filter(Boolean).length : 0;
  const cols = `${gw}px minmax(0,1fr) ${DATE_W}px ${AUTHOR_W}px ${HASH_W}px`;
  const closeDetail = () => {
    setDetailOpen(false);
    scroller.current?.focus({ preventScroll: true });
  };
  const scopeAll = filter.branches.length === 0;
  const scopeHead = filter.branches.length === 1 && filter.branches[0] === "HEAD";

  return (
    <>
      <div
        data-testid="gg-view"
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
            e.preventDefault();
            search.current?.focus();
            search.current?.select();
          } else if (e.key === "Escape" && query) {
            // Esc first clears the search
            e.stopPropagation();
            setQuery("");
            scroller.current?.focus({ preventScroll: true });
          }
        }}
        className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel"
      >
        {/* toolbar */}
        <div className="flex shrink-0 items-center gap-2 border-b border-line bg-panel2 px-4 py-2 max-[1000px]:gap-1.5 max-[1000px]:px-3" data-testid="gg-toolbar">
          <div role="radiogroup" aria-label={t("范围")} data-glide="card" className="inline-flex shrink-0 rounded-lg bg-[var(--idle-bg)] p-0.5">
            {(["all", "head"] as const).map((v) => {
              const on = v === "all" ? scopeAll : scopeHead;
              return (
                <button
                  key={v}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  data-testid={`gg-scope-${v}`}
                  data-tip={v === "all" ? t("所有本地分支、远程分支和标签") : t("只看当前签出位置（HEAD）能到达的提交")}
                  onClick={() => setFilter({ ...filter, branches: v === "all" ? [] : ["HEAD"] })}
                  data-on={on || undefined}
                  className={`gi h-6 rounded-md px-2.5 text-[12px] max-[1000px]:px-2 ${on ? "text-fg" : "text-muted hover:text-fg"}`}
                >
                  {v === "all" ? t("所有分支") : t("当前分支")}
                </button>
              );
            })}
          </div>
          <LogFilters filter={filter} onChange={setFilter} refs={data?.refs ?? []} projectId={projectId} path={path} authors={authors} loadAuthors={loadAuthors} />
          <div className="relative min-w-[96px] flex-[0_1_220px]">
            <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-faint" aria-hidden />
            <input
              ref={search}
              aria-label={t("搜索提交")}
              data-testid="gg-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onSearchKey}
              placeholder={t("搜索消息、作者或哈希")}
              className={`h-7 w-full rounded-lg border border-line bg-panel pl-7 text-[13px] outline-none placeholder:text-faint focus:border-pine ${query ? "pr-7" : "pr-2.5"}`}
            />
            {query && (
              <button
                type="button"
                aria-label={t("清除搜索")}
                onClick={() => {
                  setQuery("");
                  search.current?.focus();
                }}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-faint hover:bg-sel hover:text-fg"
              >
                <X size={12} />
              </button>
            )}
          </div>
          {q && (
            <>
              <span className="shrink-0 text-[12px] tabular-nums text-muted" data-testid="gg-count" aria-live="polite">
                {hitCount === 0 ? t("没有匹配") : pos ? `${pos} / ${hitCount}` : t("{hitCount} 个匹配", { hitCount })}
              </span>
              <div className="flex shrink-0 items-center">
                <Button variant="icon" aria-label={t("上一个")} title={t("上一个（Shift+Enter）")} disabled={hitCount === 0} onClick={() => step(-1)}>
                  <ChevronUp size={15} />
                </Button>
                <Button variant="icon" aria-label={t("下一个")} title={t("下一个（Enter）")} disabled={hitCount === 0} onClick={() => step(1)}>
                  <ChevronDown size={15} />
                </Button>
              </div>
              {data?.more && (
                <button type="button" onClick={() => void more()} disabled={loadingMore} className="shrink-0 text-[12px] text-pine hover:underline disabled:opacity-50 dark:text-sprout" data-tip={t("只在已经加载的提交里搜索，点这里继续加载")}>
                  {loadingMore ? t("加载中…") : t("加载更多")}
                </button>
              )}
            </>
          )}
          <span className="min-w-0 flex-1" />
          {filtered && (
            <button type="button" data-testid="gg-filter-clear" onClick={clearFilter} className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-[12px] text-pine hover:bg-hover dark:text-sprout">
              <X size={12} /> {t("清除过滤")}
            </button>
          )}
          {data && !data.empty && (
            <span className="shrink-0 text-[12px] tabular-nums text-faint max-[1000px]:hidden" data-testid="gg-loaded">{tr("已加载 {commitsCount} 条{p1}", { commitsCount: commits.length, p1: data.more ? t("，到底时继续加载") : "" })}</span>
          )}
          <MenuButton
            label={t("高亮")}
            data-testid="gg-highlight"
            data-mode={filter.highlight}
            data-tip={t("高亮：{p0}", { p0: HIGHLIGHT_LABEL[filter.highlight] })}
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md ${filter.highlight !== "none" ? "bg-[var(--ok-bg)] text-pine dark:text-sprout" : "text-muted hover:bg-sel hover:text-fg"}`}
            items={[
              { heading: t("高亮") },
              ...(["none", "branch", "mine"] as HighlightMode[]).map((m) => ({
                id: `hl-${m}`,
                label: HIGHLIGHT_LABEL[m],
                icon: filter.highlight === m ? <Check size={14} /> : undefined,
                onSelect: () => setFilter({ ...filter, highlight: m }),
              })),
            ]}
          >
            <Eye size={15} />
          </MenuButton>
          <Button variant="icon" aria-label={t("跳到哈希、分支或标签")} data-tip={t("跳到哈希、分支或标签")} kbd="Ctrl+G" data-testid="gg-goto" onClick={openGoto}>
            <LocateFixed size={15} />
          </Button>
          <Button variant="icon" aria-label={t("刷新")} title={t("刷新")} data-testid="gg-refresh" busy={loading && !!data} disabled={loading && !data} onClick={() => void first("again")}>
            <RefreshCw size={15} />
          </Button>
        </div>
        {error && data && (
          <div role="alert" className="flex shrink-0 items-center gap-2 border-b border-[var(--err-bd)] bg-[var(--err-bg)] px-4 py-1.5 text-[12px] text-err" data-testid="gg-error-banner">
            <TriangleAlert size={13} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate" title={error}>{tr("刷新失败：{error}", { error })}</span>
          </div>
        )}

        <div ref={body} className="flex min-h-0 flex-1 flex-col">
          {/* column header */}
          <div className="grid h-8 shrink-0 items-center gap-x-2.5 border-b border-line bg-panel2 pl-3 text-[12px]  text-muted" style={{ gridTemplateColumns: cols, paddingRight: 12 + sbw }} aria-hidden>
            <span>{t("图")}</span>
            <span>{t("描述")}</span>
            <span>{t("日期")}</span>
            <span>{t("作者")}</span>
            <span>{t("提交")}</span>
          </div>

          {/* rows */}
          <div
            ref={scroller}
            role="listbox"
            aria-label={t("提交列表")}
            aria-multiselectable="true"
            aria-busy={loading}
            aria-activedescendant={sel.cursor ? `gg-row-${sel.cursor}` : undefined}
            tabIndex={0}
            data-testid="gg-scroller"
            onKeyDown={onTableKey}
            className="relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden outline-none"
          >
            {loading && !data && (
              <div aria-hidden data-testid="gg-skeleton">
                {Array.from({ length: 14 }, (_, i) => (
                  <div key={i} className="grid items-center gap-x-2.5 pl-3 pr-3" style={{ gridTemplateColumns: cols, height: ROW_H }}>
                    <span className="flex justify-start pl-[5px]">
                      <Skeleton className="h-2.5 w-2.5 !rounded-full" />
                    </span>
                    <Skeleton className={`h-3 ${["w-3/5", "w-2/5", "w-1/2", "w-3/4", "w-1/3"][i % 5]}`} />
                    <Skeleton className="h-3 w-16" />
                    <Skeleton className="h-3 w-12" />
                    <Skeleton className="h-3 w-12" />
                  </div>
                ))}
              </div>
            )}
            {failure && (
              <Placeholder icon={<TriangleAlert size={22} className="text-err" />} title={failure.title} testid="gg-error">
                <p className="m-0 max-w-[560px] whitespace-pre-line font-mono text-[12px] text-muted [overflow-wrap:anywhere]">{failure.hint}</p>
                <div className="mt-3 flex items-center gap-2">
                  <Button onClick={() => void first("new")}>
                    <RefreshCw size={14} /> {t("重试")}
                  </Button>
                  {filtered && (
                    <Button data-testid="gg-error-clear" onClick={clearFilter}>
                      <X size={14} /> {t("清除过滤")}
                    </Button>
                  )}
                </div>
              </Placeholder>
            )}
            {data?.empty && (
              <Placeholder icon={<GitGraphIcon size={22} className="text-faint" />} title={t("这个仓库还没有任何提交")} testid="gg-empty">
                <p className="m-0 text-[13px] text-muted">{t("提交之后，历史会显示在这里。")}</p>
              </Placeholder>
            )}
            {data && !data.empty && commits.length === 0 && (
              <Placeholder icon={<SearchX size={22} className="text-faint" />} title={filtered ? t("没有符合过滤条件的提交") : t("当前范围里没有提交")} testid="gg-empty">
                {filtered ? (
                  <Button className="mt-2" data-testid="gg-empty-clear" onClick={clearFilter}>
                    <X size={14} /> {t("清除过滤")}
                  </Button>
                ) : (
                  <p className="m-0 text-[13px] text-muted">{t("试试切换到「所有分支」。")}</p>
                )}
              </Placeholder>
            )}
            {data && commits.length > 0 && (
              <div style={{ height: virt.getTotalSize(), position: "relative", minWidth: 560 }}>
                {items.map((it) => {
                  if (it.index >= commits.length) {
                    return (
                      <div key="more" className="absolute left-0 flex w-full items-center justify-center gap-2 text-[12px] text-muted" style={{ top: 0, height: ROW_H, transform: `translateY(${it.start}px)` }} data-testid="gg-more-row">
                        {moreError ? (
                          <>
                            <TriangleAlert size={13} className="text-err" />
                            <span className="truncate text-err" title={moreError}>{tr("加载失败：{moreError}", { moreError })}</span>
                            <button type="button" className="text-pine hover:underline dark:text-sprout" onClick={() => void more()}>
                              {t("重试")}
                            </button>
                          </>
                        ) : (
                          <>
                            <RefreshCw size={12} className="spin" /> {t("正在加载更多…")}
                          </>
                        )}
                      </div>
                    );
                  }
                  const c = commits[it.index];
                  const row = layout.rows[it.index];
                  const pills = pillMap.get(c.hash) ?? [];
                  const hit = !!q && hits[it.index];
                  const isHead = data.head.hash === c.hash;
                  const on = pickedSet.has(c.hash);
                  return (
                    <div
                      key={c.hash}
                      id={`gg-row-${c.hash}`}
                      role="option"
                      aria-selected={on}
                      data-testid="gg-row"
                      data-index={it.index}
                      data-hash={c.hash}
                      data-hit={hit || undefined}
                      data-dim={!!q && !hit}
                      data-hl={hl ? (hl[it.index] ? "on" : "off") : undefined}
                      data-sel={on}
                      onClick={(e) => {
                        const plain = !(e.ctrlKey || e.metaKey || e.shiftKey);
                        setSel((s) => clickSel(s, order, c.hash, { ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey }));
                        if (plain) setDetailOpen(true);
                        virt.scrollToIndex(it.index, { align: "auto" });
                        scroller.current?.focus({ preventScroll: true });
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        // a row inside the selection keeps it (the menu is about all of them); another row becomes the selection
                        const inside = pickedSet.has(c.hash);
                        if (!inside) setSel(moveSel(NO_SEL, order, c.hash, false));
                        scroller.current?.focus({ preventScroll: true });
                        void openMenu({ x: e.clientX, y: e.clientY }, inside ? picked : [c]);
                      }}
                      className="grow absolute left-0 grid w-full cursor-default select-none items-center gap-x-2.5 pl-3 pr-3 text-[13px]"
                      style={{ top: 0, height: ROW_H, transform: `translateY(${it.start}px)`, gridTemplateColumns: cols }}
                    >
                      <GraphCell row={row} width={gw} head={isHead} />
                      <div className="flex min-w-0 items-center gap-1.5">
                        {pills.length > 0 && <Pills pills={pills} color={row.color} />}
                        <span className="min-w-0 truncate" title={c.subject} data-testid="gg-subject">
                          <Marked text={c.subject} query={q} />
                        </span>
                        {c.parents.length > 1 && <MergeMark parents={c.parents.length} />}
                      </div>
                      <span className="truncate tabular-nums text-muted" data-tip={formatCommitFull(c.time)}>
                        {formatCommitDate(c.time, now)}
                      </span>
                      <span className="truncate text-muted" title={`${c.author} <${c.email}>`}>
                        {c.author}
                      </span>
                      <span className="font-mono text-[12px] text-faint">{shortHash(c.hash)}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* detail */}
          {showDetail && (
            <>
              <div
                role="separator"
                aria-orientation="horizontal"
                aria-label={t("调整详情高度")}
                tabIndex={0}
                onPointerDown={drag}
                onKeyDown={(e) => {
                  if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                    e.preventDefault();
                    setDetailH((h) => Math.max(MIN_DETAIL, h + (e.key === "ArrowUp" ? 24 : -24)));
                  }
                }}
                data-testid="gg-resizer"
                className="group relative z-10 -my-[3px] h-[7px] shrink-0 cursor-row-resize touch-none outline-none"
              >
                <span className="absolute inset-x-0 top-[3px] h-px bg-line transition-colors group-hover:bg-pine group-focus-visible:bg-pine" />
              </div>
              <div className="flex shrink-0 flex-col overflow-hidden bg-panel" style={{ height: detailH }}>
                {picked.length === 1 ? (
                  <CommitDetail
                    key={picked[0].hash}
                    projectId={projectId}
                    path={path}
                    commit={picked[0]}
                    pills={pillMap.get(picked[0].hash) ?? []}
                    color={layout.rows[indexOf.get(picked[0].hash) ?? 0]?.color ?? 0}
                    onJump={(h) => void jump(h)}
                    onClose={closeDetail}
                    actions={fileActions({ rev: `${picked[0].hash}^`, label: t("{shortHash} 的父提交", { shortHash: shortHash(picked[0].hash) }) }, { rev: picked[0].hash, label: shortHash(picked[0].hash) })}
                  />
                ) : (
                  <SelectionDetail
                    projectId={projectId}
                    path={path}
                    commits={picked}
                    onClose={closeDetail}
                    actions={fileActions({ rev: `${picked[picked.length - 1].hash}^`, label: t("{shortHash} 的父提交", { shortHash: shortHash(picked[picked.length - 1].hash) }) }, { rev: picked[0].hash, label: shortHash(picked[0].hash) }, picked[picked.length - 1].hash)}
                  />
                )}
              </div>
            </>
          )}
        </div>
        {menu.node}
      </div>
      {fileView && (
        <Modal title={t("差异：{path}", { path: fileView.file.path })} width={920} onClose={() => setFileView(null)}>
          <div className="flex" style={{ height: "min(520px, 72vh)" }} data-testid="gg-file-diff">
            <RefDiff projectId={projectId} path={path} file={fileView.file} left={fileView.left} right={fileView.right} onClose={() => setFileView(null)} autoFocus />
          </div>
        </Modal>
      )}
    </>
  );
}

function Placeholder({ icon, title, testid, children }: { icon: React.ReactNode; title: string; testid: string; children: React.ReactNode }) {
  return (
    <div className="flex h-full min-h-[200px] flex-col items-center justify-center gap-1.5 px-8 text-center" data-testid={testid}>
      <span className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--idle-bg)]">{icon}</span>
      <div className="mt-1 text-[14px] font-semibold">{title}</div>
      {children}
    </div>
  );
}
