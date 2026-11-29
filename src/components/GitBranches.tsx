import { openMergeDialog, openRebaseDialog } from "../lib/gittoolactions";
import { Check, ChevronDown, ChevronRight, GitBranch, LoaderCircle, Plus, Search, Star, Tag, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { checkout, deleteBranch, deleteRemoteBranch, integrate, keyFor, openCompare, openPush, updateBranch } from "../lib/gitactions";
import { buildRows, commitTip, entryName, highlight, loadFolded, loadStars, saveFolded, saveStars, starKeyOf, submenuFor, type BranchEntry, type MenuSpec, type PopRow } from "../lib/gitbranches";
import { useGitUi } from "../lib/gitstore";
import type { GitBranches, GitRemoteBranch, GitTagInfo } from "../lib/types";
import { branchFromTag, checkoutTag, compareTag, openTagDelete, openTagPush } from "../lib/gitadvanced";
import { copyText } from "../lib/clipboard";
import { filterTags, sortTags, tagMenu } from "../lib/gittags";
import { anchorOf, Popup } from "./popup";
import { useStore } from "../lib/store";
import { Skeleton } from "./ui";
import { lang, t, tr } from "../lib/i18n";

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);

function ls(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

type Row = PopRow | { kind: "action"; key: string; id: "new" | "ref" | "newNamed"; label: string; kbd?: string } | { kind: "tag"; key: string; tag: GitTagInfo };

const isBranch = (r: Row | undefined): r is Extract<PopRow, { kind: "branch" }> => r?.kind === "branch";
const isTag = (r: Row | undefined): r is Extract<Row, { kind: "tag" }> => r?.kind === "tag";
const TAGS_KEY = "grp:tags";

/**
 * The branch button on top of the Git page and the popup behind it: search, recent / local / remote
 * groups, folders by prefix, stars, ahead / behind, a submenu per branch. The focus stays in the search field; arrows move through the rows.
 */
export function BranchChip({ path, repo, branch, head, busy, stopAt }: { path: string; repo: string; branch: string | null; head: string | null; busy: boolean; /** a rebase waits at this commit (short hash) */ stopAt?: string | null }) {
  const open = useGitUi((s) => s.popupOpen);
  const setPopup = useGitUi((s) => s.setPopup);
  const btn = useRef<HTMLButtonElement>(null);
  const label = busy ? t("切换中…") : stopAt ? t("变基中（停在 {stopAt}）", { stopAt }) : (branch ?? (head ? `HEAD ${head}` : "(detached HEAD)"));
  const [anchor, setAnchor] = useState<ReturnType<typeof anchorOf> | null>(null);
  // the popup hangs under the button (set when it opens; the button may mount after the request, e.g. Ctrl+Shift+`)
  useLayoutEffect(() => {
    setAnchor(open && btn.current ? anchorOf(btn.current) : null);
  }, [open]);
  const close = useCallback(
    (focus = true) => {
      setPopup(false);
      if (focus) setTimeout(() => btn.current?.focus({ preventScroll: true }));
    },
    [setPopup],
  );
  return (
    <>
      <button
        ref={btn}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("{repo} 的分支：{p1}，点击打开分支弹窗", { repo, p1: branch ?? "detached HEAD" })}
        disabled={busy}
        onClick={() => setPopup(!open)}
        title={t("{path}\n点击打开分支弹窗", { path })}
        data-kbd="Ctrl+Shift+`"
        data-testid="branch-chip"
        data-stop={stopAt ?? undefined}
        className={`chip !flex min-w-0 max-w-[260px] !flex-initial cursor-pointer text-left disabled:cursor-wait ${open ? "!border-pine !text-fg" : "hover:!border-line2 hover:!text-fg"}`}
      >
        {busy ? <LoaderCircle size={12} className="spin shrink-0" /> : <GitBranch size={12} className="shrink-0" />}
        <span className="min-w-0 truncate" data-testid="branch-chip-name">
          {label}
        </span>
        <ChevronDown size={12} className={`shrink-0 text-faint transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {open && anchor && <BranchPopup anchor={anchor} trigger={btn.current} path={path} repo={repo} onClose={close} />}
    </>
  );
}

function BranchPopup({ anchor, trigger, path, repo, onClose }: { anchor: ReturnType<typeof anchorOf>; trigger: Element | null; path: string; repo: string; onClose: (focus?: boolean) => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const key = keyFor(path);
  const [info, setInfo] = useState<GitBranches | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [stars, setStars] = useState(() => loadStars(ls(), key));
  const [folded, setFolded] = useState(() => loadFolded(ls()));
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [sub, setSub] = useState<{ key: string; active: number } | null>(null);
  const [tags, setTags] = useState<GitTagInfo[]>([]);
  const [tagsOpen, setTagsOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const listEl = useRef<HTMLDivElement>(null);
  const listId = useId();
  const now = useMemo(() => Date.now(), []);

  useEffect(() => {
    let alive = true;
    api
      .gitBranches(pid, path)
      .then((i) => alive && setInfo(i))
      .catch((e) => alive && setError(msg(e)));
    api
      .gitTags(pid, path)
      .then((found) => alive && setTags(found))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pid, path]);

  const q = query.trim();
  const rows: Row[] = useMemo(() => {
    const out: Row[] = [];
    if (!info) return out;
    out.push({ kind: "action", key: "act:new", id: "new", label: t("新建分支…"), kbd: "Ctrl+Alt+N" });
    out.push({ kind: "action", key: "act:ref", id: "ref", label: t("签出标签或修订…") });
    const list = buildRows(info, { query, stars, collapsed: folded });
    if (q && !list.some((r) => r.kind === "branch")) out.push({ kind: "action", key: "act:newNamed", id: "newNamed", label: t("新建分支 '{q}'…", { q }) });
    out.push(...list);
    // the tags: sorted by version, collapsed until asked for (or searched)
    const shownTags = filterTags(sortTags(tags, "version"), q);
    if (shownTags.length) {
      const open = !!q || tagsOpen;
      out.push({ kind: "group", key: TAGS_KEY, label: t("标签"), count: shownTags.length, open, depth: 0 });
      if (open) for (const tag of shownTags) out.push({ kind: "tag", key: `tag:${tag.name}`, tag: tag });
    }
    return out;
  }, [info, query, stars, folded, q, tags, tagsOpen, lang()]);
  const stops = useMemo(() => rows.filter((r) => r.kind !== "empty"), [rows]);
  // the active row: the one the user moved to, else the first branch (not an action), as in a search box that offers a result
  const active = stops.find((r) => r.key === activeKey) ?? stops.find((r) => r.kind === "branch") ?? stops[0];
  const at = Math.max(0, stops.findIndex((r) => r.key === active?.key));
  useEffect(() => {
    listEl.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeKey, info]);

  const cur = info?.current ?? info?.head ?? "HEAD";
  const curRef = info?.current ?? info?.head ?? "HEAD";
  const toggleFold = (k: string) => {
    if (k === TAGS_KEY) return setTagsOpen((v) => !v);
    setFolded((f) => {
      const n = new Set(f);
      if (!n.delete(k)) n.add(k);
      saveFolded(ls(), n);
      return n;
    });
  };
  const toggleStar = (e: BranchEntry) => {
    setStars((s) => {
      const n = new Set(s);
      const k = starKeyOf(e);
      if (!n.delete(k)) n.add(k);
      saveStars(ls(), key, n);
      return n;
    });
  };

  const run = (e: BranchEntry, id: string) => {
    const x = entryName(e);
    const remote = e.kind === "remote";
    const fullRemote = remote ? (e.b as GitRemoteBranch).name : x;
    onClose(false);
    switch (id) {
      case "checkout":
        return void checkout(path, remote ? { kind: "remote", target: x } : { kind: "local", target: x });
      case "newFrom":
        return useGitUi.getState().setDialog({ kind: "newBranch", path, base: x });
      case "checkoutRebase":
        return void integrate(path, { kind: "checkout_rebase", target: x, base: curRef }, t("签出并变基"));
      case "compare":
        return openCompare(path, "branch", x, cur);
      case "diffWorktree":
        return openCompare(path, "worktree", x, cur);
      case "rebaseOnto":
        return void integrate(path, { kind: "rebase", target: fullRemote }, t("变基"));
      case "merge":
        return void integrate(path, { kind: "merge", target: fullRemote }, t("合并"));
      case "mergeDialog":
        return openMergeDialog(path, fullRemote);
      case "rebaseDialog":
        return openRebaseDialog(path, e.kind === "local" && e.b.current ? undefined : fullRemote);
      case "update":
        return void updateBranch(path, x, e.kind === "local" && e.b.current);
      case "push":
        return openPush(path, x);
      case "rename":
        return useGitUi.getState().setDialog({ kind: "rename", path, name: x, hasUpstream: e.kind === "local" && !!e.b.upstream });
      case "delete":
        return void deleteBranch(path, x, cur);
      case "deleteRemote":
        return void deleteRemoteBranch(path, x);
    }
  };

  const doAction = (id: "new" | "ref" | "newNamed") => {
    onClose(false);
    const d = useGitUi.getState();
    if (id === "ref") d.setDialog({ kind: "checkoutRef", path });
    else d.setDialog({ kind: "newBranch", path, name: id === "newNamed" ? q : undefined });
  };

  const menuFor = (r: Extract<PopRow, { kind: "branch" }>): MenuSpec[] => submenuFor(r.entry, { cur, detached: !!info?.detached });
  const tagMenuFor = (r: Extract<Row, { kind: "tag" }>): MenuSpec[] => {
    const entries = tagMenu({ name: r.tag.name, cur, sha: r.tag.sha, remotes: info?.remotes ?? [], detachedAt: info?.detached ? (info.head ? tags.find((tag) => tag.sha.startsWith(info.head!))?.sha ?? null : null) : null });
    const out: MenuSpec[] = [];
    let g = -1;
    for (const e of entries) {
      if (g >= 0 && e.group !== g) out.push({ id: `sep${e.group}`, label: "", separator: true });
      g = e.group;
      out.push({ id: e.id, label: e.label, disabled: e.disabled, why: e.why, danger: e.danger });
    }
    return out;
  };
  const runTag = (tag: GitTagInfo, id: string) => {
    onClose(false);
    switch (id) {
      case "checkout":
        return void checkoutTag(path, tag.name);
      case "new-branch":
        return branchFromTag(path, tag.name);
      case "compare":
        return compareTag(path, tag.name, cur);
      case "push":
        return openTagPush(path, tag.name);
      case "delete":
        return openTagDelete(path, tag.name);
      case "copy":
        return void copyText(tag.name).then((ok) => ok && useStore.getState().notify(t("已复制 {name}", { name: tag.name })));
    }
  };
  const menuOfRow = (r: Row | undefined): MenuSpec[] => (isBranch(r) ? menuFor(r) : isTag(r) ? tagMenuFor(r) : []);
  const enter = (r: Row | undefined) => {
    if (!r) return;
    if (r.kind === "action") return doAction(r.id);
    if (r.kind === "group" || r.kind === "folder") return toggleFold(r.key);
    if (isTag(r)) return setSub({ key: r.key, active: firstEnabled(tagMenuFor(r)) });
    if (r.kind !== "branch") return;
    const e = r.entry;
    const blocked = e.kind === "local" && !!e.b.used_in;
    if ((e.kind === "local" && e.b.current) || blocked) return setSub({ key: r.key, active: firstEnabled(menuFor(r)) });
    run(e, "checkout");
  };

  const move = (to: number) => {
    const next = stops[Math.max(0, Math.min(stops.length - 1, to))];
    if (next) setActiveKey(next.key);
  };

  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const k = e.key;
    const el = e.currentTarget;
    const atEnd = el.selectionStart === el.value.length && el.selectionEnd === el.value.length;
    const atStart = el.selectionStart === 0 && el.selectionEnd === 0;
    // the submenu has the keys while it is open
    if (sub && (isBranch(active) || isTag(active))) {
      const items = menuOfRow(active);
      const usable = items.map((it, i) => ({ it, i })).filter(({ it }) => !it.separator && !it.disabled);
      const go = (d: 1 | -1) => {
        const j = usable.findIndex((u) => u.i === sub.active);
        const n = usable[(j + d + usable.length) % usable.length];
        if (n) setSub({ key: sub.key, active: n.i });
      };
      if (k === "ArrowDown") (e.preventDefault(), go(1));
      else if (k === "ArrowUp") (e.preventDefault(), go(-1));
      else if (k === "Home") (e.preventDefault(), usable[0] && setSub({ key: sub.key, active: usable[0].i }));
      else if (k === "End") (e.preventDefault(), usable.length && setSub({ key: sub.key, active: usable[usable.length - 1].i }));
      else if (k === "ArrowLeft") (e.preventDefault(), setSub(null));
      else if (k === "Enter") {
        e.preventDefault();
        const it = items[sub.active];
        if (it && !it.disabled && !it.separator) (isTag(active) ? runTag(active.tag, it.id) : run(active.entry, it.id));
      } else if (k === "Tab") (e.preventDefault(), onClose());
      return;
    }
    if (k === "ArrowDown") (e.preventDefault(), move(at + 1));
    else if (k === "ArrowUp") (e.preventDefault(), move(at - 1));
    else if (k === "PageDown") (e.preventDefault(), move(at + 8));
    else if (k === "PageUp") (e.preventDefault(), move(at - 8));
    else if (k === "Home") (e.preventDefault(), move(0));
    else if (k === "End") (e.preventDefault(), move(stops.length - 1));
    else if (k === "Enter") (e.preventDefault(), enter(active));
    else if (k === "ArrowRight" && atEnd && active) {
      e.preventDefault();
      if (isBranch(active)) setSub({ key: active.key, active: firstEnabled(menuFor(active)) });
      else if (isTag(active)) setSub({ key: active.key, active: firstEnabled(tagMenuFor(active)) });
      else if ((active.kind === "group" || active.kind === "folder") && !active.open) toggleFold(active.key);
    } else if (k === "ArrowLeft" && atStart && active && (active.kind === "group" || active.kind === "folder") && active.open && !q) {
      e.preventDefault();
      toggleFold(active.key);
    } else if (k === "Tab") (e.preventDefault(), onClose());
    else if (e.altKey && !e.ctrlKey && k.toLowerCase() === "s" && isBranch(active)) (e.preventDefault(), toggleStar(active.entry));
    else if ((e.ctrlKey || e.metaKey) && e.altKey && e.code === "KeyN") (e.preventDefault(), doAction("new"));
  };

  const subRow = sub && (isBranch(active) || isTag(active)) && active.key === sub.key ? active : null;

  return (
    <Popup
      anchor={anchor}
      ignore={trigger}
      onClose={() => onClose(true)}
      onEscape={() => (sub ? setSub(null) : onClose(true))}
      panelRef={root}
      role="dialog"
      aria-label={t("{repo} 的分支", { repo })}
      className="flex w-[440px] max-w-[92vw] max-h-[70vh] flex-col !overflow-visible"
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
        <Search size={14} className="shrink-0 text-muted" aria-hidden />
        <input
          ref={input}
          autoFocus
          role="combobox"
          aria-label={t("搜索分支")}
          aria-expanded
          aria-controls={listId}
          aria-activedescendant={active ? `${listId}-${active.key}` : undefined}
          value={query}
          onChange={(e) => (setQuery(e.target.value), setActiveKey(null), setSub(null))}
          onKeyDown={onKey}
          placeholder={info ? t("搜索分支（共 {p0} 个）", { p0: info.local.length + info.remote.filter((r) => !r.local).length }) : t("搜索分支")}
          data-testid="branch-search"
          className="h-6 min-w-0 flex-1 bg-transparent font-mono text-[13px] outline-none placeholder:font-sans placeholder:text-faint"
        />
      </div>
      <div ref={listEl} id={listId} role="tree" aria-label={t("分支")} aria-busy={!info && !error} className="min-h-0 flex-1 overflow-y-auto py-1" data-testid="branch-list">
        {!info && !error && (
          <div className="space-y-2 px-3 py-2.5" data-testid="branch-skeleton">
            <Skeleton className="h-3.5 w-3/4" />
            <Skeleton className="h-3.5 w-1/2" />
            <Skeleton className="h-3.5 w-2/3" />
          </div>
        )}
        {error && (
          <div role="alert" className="flex items-start gap-2 whitespace-pre-line px-3 py-3 text-[13px] text-err">
            <TriangleAlert size={14} className="mt-0.5 shrink-0" /> <span className="min-w-0 [overflow-wrap:anywhere]">{error}</span>
          </div>
        )}
        {info?.detached && !q && (
          <div className="px-3 py-1.5 text-[12px] text-muted" data-testid="branch-detached">{tr("现在不在任何分支上（detached HEAD，{head}）", { head: info.head })}</div>
        )}
        {rows.map((r) => {
          const on = r.key === active?.key;
          const id = `${listId}-${r.key}`;
          if (r.kind === "action")
            return (
              <div
                key={r.key}
                id={id}
                role="treeitem"
                aria-selected={on}
                aria-level={1}
                data-active={on || undefined}
                data-testid="branch-action"
                data-action={r.id}
                onMouseMove={() => setActiveKey(r.key)}
                onClick={() => doAction(r.id)}
                className={`mx-1 flex cursor-default items-center gap-2 rounded-lg px-2.5 py-1.5 text-[13px]  text-pine dark:text-sprout ${on ? "bg-hover" : ""}`}
              >
                {r.id === "ref" ? <Tag size={14} /> : <Plus size={14} />}
                <span className="min-w-0 flex-1 truncate">{r.label}</span>
                {r.kbd && <span className="shrink-0 font-mono text-[11px] font-normal text-faint">{r.kbd}</span>}
              </div>
            );
          if (r.kind === "tag")
            return (
              <div
                key={r.key}
                id={id}
                role="treeitem"
                aria-level={2}
                aria-selected={on}
                data-active={on || undefined}
                data-testid="tag-row"
                data-tag={r.tag.name}
                data-tip={`${r.tag.annotated ? t("附注标签") : t("轻量标签")} · ${r.tag.sha.slice(0, 7)} · ${r.tag.subject}`}
                onMouseMove={() => (on ? undefined : setActiveKey(r.key))}
                onClick={() => setSub({ key: r.key, active: firstEnabled(tagMenuFor(r)) })}
                onContextMenu={(ev) => {
                  ev.preventDefault();
                  setActiveKey(r.key);
                  setSub({ key: r.key, active: firstEnabled(tagMenuFor(r)) });
                }}
                style={{ paddingLeft: 26 }}
                className={`flex cursor-default items-center gap-1.5 pr-2 text-[13px] ${on ? "bg-hover" : ""}`}
              >
                <Tag size={12} className="shrink-0 text-warn" aria-hidden />
                <span className="min-w-0 shrink-0 max-w-[45%] truncate py-[5px] font-mono">
                  {highlight(r.tag.name, q).map((s, i) => (s.hit ? <b key={i} className="font-bold text-fg underline decoration-pine/50 decoration-2 underline-offset-2">{s.text}</b> : <span key={i}>{s.text}</span>))}
                </span>
                <span className="min-w-0 flex-1 truncate text-[12px] text-faint">{r.tag.subject}</span>
                <span className="shrink-0 font-mono text-[11px] text-faint">{r.tag.sha.slice(0, 7)}</span>
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={t("{name} 的更多操作", { name: r.tag.name })}
                  data-testid="tag-more"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    setActiveKey(r.key);
                    setSub(sub?.key === r.key ? null : { key: r.key, active: firstEnabled(tagMenuFor(r)) });
                  }}
                  className={`flex h-6 w-5 shrink-0 items-center justify-center rounded text-muted hover:bg-sel hover:text-fg ${on ? "" : "opacity-0"}`}
                >
                  <ChevronRight size={13} />
                </button>
              </div>
            );
          if (r.kind === "empty")
            return (
              <div key={r.key} className="px-3 py-2.5 text-[13px] text-muted" data-testid="branch-empty">
                {r.text}
              </div>
            );
          if (r.kind === "group" || r.kind === "folder")
            return (
              <div
                key={r.key}
                id={id}
                role="treeitem"
                aria-level={r.depth + 1}
                aria-expanded={r.open}
                aria-selected={on}
                data-active={on || undefined}
                data-testid={r.kind === "group" ? "branch-group" : "branch-folder"}
                data-key={r.key}
                onMouseMove={() => setActiveKey(r.key)}
                onClick={() => !q && toggleFold(r.key)}
                style={{ paddingLeft: 12 + r.depth * 14 }}
                className={`flex cursor-default items-center gap-1 pr-3 ${r.kind === "group" ? "pb-0.5 pt-1.5 text-[11px]  tracking-wide text-faint" : "py-[3px] text-[13px] text-muted"} ${on ? "bg-hover" : ""}`}
              >
                <ChevronRight size={12} className={`shrink-0 transition-transform ${r.open ? "rotate-90" : ""}`} aria-hidden />
                <span className={`min-w-0 truncate ${r.kind === "folder" ? "font-mono" : ""}`}>{r.label}</span>
                <span className="shrink-0 tabular-nums text-faint">{r.count}</span>
              </div>
            );
          const e = r.entry;
          const local = e.kind === "local" ? e.b : null;
          const blocked = !!local?.used_in;
          const isCur = !!local?.current;
          return (
            <div
              key={r.key}
              id={id}
              role="treeitem"
              aria-level={r.depth + 1}
              aria-selected={on}
              aria-current={isCur ? "true" : undefined}
              aria-disabled={blocked || undefined}
              data-active={on || undefined}
              data-testid="branch-row"
              data-branch={e.b.name}
              data-kind={e.kind}
              data-current={isCur || undefined}
              data-blocked={blocked || undefined}
              data-starred={r.starred || undefined}
              data-tip={blocked ? t("{name} 已在 {label} 中使用：{path}。同一个分支不能同时在两个目录签出", { name: e.b.name, label: local!.used_in!.label, path: local!.used_in!.path }) : commitTip(e, now)}
              onMouseMove={() => (on ? undefined : setActiveKey(r.key))}
              onClick={() => (isCur || blocked ? setSub({ key: r.key, active: firstEnabled(menuFor(r)) }) : run(e, "checkout"))}
              onContextMenu={(ev) => {
                ev.preventDefault();
                setActiveKey(r.key);
                setSub({ key: r.key, active: firstEnabled(menuFor(r)) });
              }}
              style={{ paddingLeft: 8 + r.depth * 14 }}
              className={`flex cursor-default items-center gap-1.5 pr-2 text-[13px] ${on ? "bg-hover" : ""} ${blocked ? "text-faint" : ""}`}
            >
              <button
                type="button"
                tabIndex={-1}
                aria-label={r.starred ? t("取消收藏 {name}", { name: e.b.name }) : t("收藏 {name}", { name: e.b.name })}
                aria-pressed={r.starred}
                data-testid="branch-star"
                data-tip={r.starred ? t("取消收藏") : t("收藏（置顶）")}
                data-kbd="Alt+S"
                onClick={(ev) => (ev.stopPropagation(), toggleStar(e))}
                className={`flex h-6 w-5 shrink-0 items-center justify-center rounded ${r.starred ? "text-[var(--warn-fg,#b0701a)]" : "text-faint/60 hover:text-muted"}`}
              >
                <Star size={13} fill={r.starred ? "currentColor" : "none"} />
              </button>
              <span className="flex h-6 w-3.5 shrink-0 items-center justify-center">{isCur && <Check size={13} className="text-ok" aria-hidden />}</span>
              <span className={`min-w-0 flex-1 truncate py-[5px] font-mono ${isCur ? "font-semibold" : ""} ${blocked ? "line-through decoration-faint/60" : ""}`}>
                {highlight(r.label, q).map((s, i) => (s.hit ? <b key={i} className="font-bold text-fg underline decoration-pine/50 decoration-2 underline-offset-2">{s.text}</b> : <span key={i}>{s.text}</span>))}
              </span>
              {isCur && <span className="shrink-0 text-[11px] text-ok">{t("当前")}</span>}
              {local && local.upstream && !local.gone && (local.ahead > 0 || local.behind > 0) && (
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted" data-testid="branch-counts" data-tip={t("领先上游 {ahead} 个提交，落后 {behind} 个", { ahead: local.ahead, behind: local.behind })}>
                  {local.ahead > 0 && `↑${local.ahead}`}
                  {local.ahead > 0 && local.behind > 0 && " "}
                  {local.behind > 0 && `↓${local.behind}`}
                </span>
              )}
              {local?.gone && <span className="shrink-0 text-[11px] text-warn" data-tip={t("上游分支已经被删除")}>{t("上游已删除")}</span>}
              {blocked && <span className="shrink-0 text-[11px] text-muted">{tr("在 {span} 中", { span: <span className="font-mono">{local!.used_in!.label}</span> })}</span>}
              <button
                type="button"
                tabIndex={-1}
                aria-label={t("{name} 的更多操作", { name: e.b.name })}
                data-testid="branch-more"
                onClick={(ev) => {
                  ev.stopPropagation();
                  setActiveKey(r.key);
                  setSub(sub?.key === r.key ? null : { key: r.key, active: firstEnabled(menuFor(r)) });
                }}
                className={`flex h-6 w-5 shrink-0 items-center justify-center rounded text-muted hover:bg-sel hover:text-fg ${on ? "" : "opacity-0"} `}
              >
                <ChevronRight size={13} />
              </button>
            </div>
          );
        })}
      </div>
      <div className="shrink-0 border-t border-line px-3 py-1 text-[11px] text-faint" data-testid="branch-hint">
        {t("↑↓ 选择 · Enter 签出 · → 菜单 · Alt+S 收藏 · Esc 关闭")}
      </div>
      {subRow && <Submenu name={isTag(subRow) ? subRow.tag.name : subRow.entry.b.name} items={menuOfRow(subRow)} sub={sub!} listEl={listEl} onPick={(id) => (isTag(subRow) ? runTag(subRow.tag, id) : run(subRow.entry, id))} onHover={(i) => setSub({ key: subRow.key, active: i })} />}
    </Popup>
  );
}

const firstEnabled = (items: MenuSpec[]) => Math.max(0, items.findIndex((i) => !i.separator && !i.disabled));

/** The submenu of a branch: to the right of its row (to the left when there is no room), kept inside the window. */
function Submenu({ name, items, sub, listEl, onPick, onHover }: { name: string; items: MenuSpec[]; sub: { key: string; active: number }; listEl: React.RefObject<HTMLDivElement | null>; onPick: (id: string) => void; onHover: (i: number) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left?: number; right?: number; top: number } | null>(null);
  useLayoutEffect(() => {
    // (the popup is the parent: its ref callback is not attached yet while this runs on the first render)
    const b = box.current;
    const r = b?.parentElement;
    const rowEl = listEl.current?.querySelector<HTMLElement>('[data-active="true"][data-testid="branch-row"], [data-active="true"][data-testid="tag-row"]');
    if (!r || !rowEl || !b) return;
    const rr = r.getBoundingClientRect();
    const er = rowEl.getBoundingClientRect();
    const w = b.offsetWidth;
    const h = b.offsetHeight;
    const roomRight = window.innerWidth - rr.right - 8;
    const top = Math.max(8 - rr.top, Math.min(er.top - rr.top - 4, window.innerHeight - 8 - h - rr.top));
    setPos(roomRight >= w || rr.left < w + 8 ? { left: rr.width - 2, top } : { right: rr.width - 2, top });
  }, [name, listEl, items.length]);
  return (
    <div
      ref={box}
      role="menu"
      aria-label={t("{name} 的操作", { name })}
      data-testid="branch-submenu"
      style={{ top: pos?.top ?? 0, left: pos?.left, right: pos?.right, visibility: pos ? "visible" : "hidden" }}
      className="pop absolute z-[81] w-[280px] rounded-xl border border-line bg-panel p-1 shadow-[var(--shadow-2)]"
    >
      {items.map((it, i) =>
        it.separator ? (
          <div key={it.id} role="separator" className="my-1 border-t border-line" />
        ) : (
          <button
            key={it.id}
            type="button"
            role="menuitem"
            tabIndex={-1}
            aria-disabled={it.disabled || undefined}
            data-menu-id={it.id}
            data-active={i === sub.active || undefined}
            data-tip={it.disabled ? it.why : undefined}
            onMouseMove={() => !it.disabled && onHover(i)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => !it.disabled && onPick(it.id)}
            className={`flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-[13px] ${it.disabled ? "cursor-not-allowed opacity-45" : ""} ${it.danger ? "text-err" : ""} ${i === sub.active ? "bg-hover" : ""}`}
          >
            <span className="min-w-0 flex-1 truncate">{it.label}</span>
          </button>
        ),
      )}
    </div>
  );
}

