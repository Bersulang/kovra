import { ArrowDown, ArrowUp, ChevronsUpDown, ExternalLink, FileX, GitCompareArrows, ListTree, LoaderCircle, Pencil, TriangleAlert, Undo2, X } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { api } from "../lib/api";
import { buildRows, computeDiff, revertBlock, splitLines, stats, textSig, type Cell, type DiffModel, type Row } from "../lib/diffmodel";
import { absPath, blocksOn, fmtBytes, KIND_LABEL, setBlock, splitPath, type Selection } from "../lib/gitchanges";
import { lineText, overlay, type HlLine } from "../lib/highlightcore";
import { useHighlight } from "../lib/highlight";
import { ask, useGitUi } from "../lib/gitstore";
import { UNSAVED_DIFF, useStore } from "../lib/store";
import type { GitFileDiff, GitStatusEntry } from "../lib/types";
import { Button } from "./Button";
import { AnnoCell, useAnnoModel, useAnnoUi, useBlame } from "./GitBlame";
import { Skeleton } from "./ui";
import { t, tr } from "../lib/i18n";

const ROW = 20;
const OVERSCAN = 12;
/** Below this width the side-by-side view has no room: the unified one is shown. */
const NARROW = 560;
/** Below this width of the diff pane the toolbar keeps one line: the text of its buttons goes, the icons and the tooltips stay. */
const COMPACT = 760;

export interface DiffHandle {
  /** Go to the next (1) or previous (-1) change. `false` when there is none that way. */
  step: (dir: 1 | -1) => boolean;
  focus: () => void;
}

interface Props {
  projectId: string;
  path: string;
  entry: GitStatusEntry;
  /** changes when the status changed: the diff is read again */
  reloadKey: string;
  sel: Selection;
  onSel: (s: Selection) => void;
  /** why the file goes into the commit whole or not at all at the moment (a merge is in progress) */
  wholeOnly?: string;
  jump: "first" | "last" | null;
  onJumped: () => void;
  /** the file was saved or a block reverted: the status changes */
  onChanged: () => void;
  /** the editor opened or closed */
  onEditing?: (editing: boolean) => void;
  onClose: () => void;
  onResolve: () => void;
  /** take the focus as soon as the diff is shown (a double click, Ctrl+D, Enter) */
  autoFocus: boolean;
  onFocused: () => void;
  handle: RefObject<DiffHandle | null>;
  /** a file between two revisions (the push dialog, compare tabs): nothing can be ticked or edited, the two sides are named */
  readOnly?: { load: () => Promise<GitFileDiff>; left: string; right: string };
  /** Annotate of each side: the file and version that side shows (`rev` null: the worktree) */
  annotate?: { left: { file: string; rev: string | null } | null; right: { file: string; rev: string | null } | null };
}

const ANNO_W = 196;

const isText = (d: GitFileDiff) => !d.binary && !d.too_large && !d.note;
const digits = (n: number) => String(Math.max(n, 1)).length;
const msg = (e: unknown) => String(e instanceof Error ? e.message : e);

function Banner({ tone = "info", children, testid }: { tone?: "info" | "warn" | "err"; children: React.ReactNode; testid?: string }) {
  const c = { info: "bg-panel2 text-muted", warn: "bg-[var(--warn-bg)] text-warn", err: "bg-[var(--err-bg)] text-err" }[tone];
  return (
    <div data-testid={testid} role={tone === "err" ? "alert" : "status"} className={`flex shrink-0 items-center gap-2 border-b border-line px-3 py-1.5 text-[12px] ${c}`}>
      {children}
    </div>
  );
}

/** The syntax-coloured lines of the two sides of the diff (`null`: plain). */
const HlCtx = createContext<{ l: HlLine[] | null; r: HlLine[] | null }>({ l: null, r: null });

/** One line of text, with the words that changed marked and the syntax coloured (`side`: which version the line number counts in). */
function Text({ cell, tone, side }: { cell: Cell; tone: "add" | "del" | "ctx"; side: "l" | "r" }) {
  const segs = cell.segs;
  const hl = useContext(HlCtx)[side]?.[cell.no - 1];
  // (after a refresh the colours are those of the text before for a moment)
  const pieces = hl && lineText(hl) === cell.text ? overlay(hl, segs) : null;
  const wordCls = tone === "add" ? "dw-add" : "dw-del";
  return (
    <>
      {pieces ? pieces.map((s, i) => <span key={i} className={`${s.cls ? `syn-${s.cls}` : ""} ${s.changed ? wordCls : ""}`.trim() || undefined}>{s.text}</span>) : segs ? segs.map((s, i) => (s.changed ? <span key={i} className={tone === "add" ? "dw-add" : "dw-del"}>{s.text}</span> : <span key={i}>{s.text}</span>)) : cell.text}
      {cell.noEol && <span className="ml-3 select-none font-sans text-[11px] text-faint">{t("（末尾没有换行符）")}</span>}
    </>
  );
}

/** Why the worktree's file cannot be edited in the window (`null`: it can). */
function editWhy(d: GitFileDiff | null, kind: GitStatusEntry["kind"], tooComplex: boolean): string | null {
  if (d?.note) return t("{note}，不能在这里编辑", { note: d.note });
  if (!d || d.binary || d.too_large || tooComplex) return t("这个文件不能在这里编辑");
  if (!d.new_exists || kind === "deleted") return t("文件已被删除");
  // (a text box knows one kind of line break only: saving would change lines that were not edited)
  if (d.eol_new === "mixed" || /\r(?!\n)/.test(d.new_text)) return t("文件里混用了几种换行符，在这里保存会把它们改成一种。请在编辑器里改");
  if (d.eol_changed) return t("换行符变了，不能在这里编辑");
  return null;
}

/**
 * The diff viewer: side by side or unified, line numbers, word highlights, folded unchanged lines,
 * F7 / Shift+F7, the ticks of the blocks for a partial commit, the worktree side editable.
 */
export function GitDiff({ projectId, path, entry, reloadKey, sel, onSel, wholeOnly, jump, onJumped, onChanged, onEditing, onClose, onResolve, autoFocus, onFocused, handle, readOnly, annotate }: Props) {
  const mode = useGitUi((s) => s.diffMode);
  const ws = useGitUi((s) => s.ignoreWs);
  const setPrefs = useGitUi((s) => s.setPrefs);
  const notify = useStore((s) => s.notify);
  const [data, setData] = useState<GitFileDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [cur, setCur] = useState<number | null>(null);
  /** the file is being edited; `base`: its text when the edit started: what is saved replaces this and nothing newer */
  const [edit, setEdit] = useState<{ base: string; crlf: boolean } | null>(null);
  const editing = !!edit;
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [width, setWidth] = useState(900);
  const [view, setView] = useState({ top: 0, height: 400 });
  const root = useRef<HTMLElement>(null);
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const lock = useRef(false);
  const fileKey = `${entry.path}\u0000${entry.from ?? ""}`;
  const lastKey = useRef("");
  const lastPath = useRef("");
  const seq = useRef(0);
  const jumpRef = useRef(jump);
  jumpRef.current = jump;
  // ---- Annotate of the two sides ----
  const srcL = annotate ? annotate.left : entry.kind === "added" || entry.kind === "untracked" ? null : { file: entry.from ?? entry.path, rev: "HEAD" as string | null };
  const srcR = annotate ? annotate.right : entry.kind === "deleted" ? null : { file: entry.path, rev: null as string | null };
  const [annoOn, setAnnoOn] = useState({ l: false, r: false });
  const wsAnno = useGitUi((s) => s.ignoreWs);
  const lOk = !!srcL && !!data?.old_exists && !!data && !data.binary && !data.too_large && !data.note;
  const rOk = !!srcR && !!data?.new_exists && !!data && !data.binary && !data.too_large && !data.note;
  const blL = useBlame(projectId, path, srcL?.file ?? "", srcL?.rev ?? null, wsAnno, annoOn.l && lOk);
  const blR = useBlame(projectId, path, srcR?.file ?? "", srcR?.rev ?? null, wsAnno, annoOn.r && rOk);
  const mdL = useAnnoModel(blL.data);
  const mdR = useAnnoModel(blR.data);
  const uiL = useAnnoUi(path, srcL?.file ?? "", srcL?.rev ?? null);
  const uiR = useAnnoUi(path, srcR?.file ?? "", srcR?.rev ?? null);

  // ---- reading ----
  useEffect(() => {
    const my = ++seq.current;
    const fresh = lastKey.current !== fileKey;
    lastKey.current = fileKey;
    if (fresh) {
      setData(null);
      setCur(null);
      setExpanded(new Set());
    }
    // (a file that became a renamed one meanwhile is still the one being edited)
    if (lastPath.current !== entry.path) setEdit(null);
    lastPath.current = entry.path;
    setLoading(true);
    setError(null);
    (readOnly ? readOnly.load() : api.gitFileDiff(projectId, path, entry.path, entry.from))
      .then((d) => seq.current === my && setData(d))
      .catch((e) => seq.current === my && setError(msg(e)))
      .finally(() => seq.current === my && setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, path, entry.path, entry.from, fileKey, reloadKey]);

  // ---- the model ----
  const text = !!data && isText(data);
  const hlOld = useHighlight(data && text ? data.old_text : null, entry.from ?? entry.path);
  const hlNew = useHighlight(data && text ? data.new_text : null, entry.path);
  const hlValue = useMemo(() => ({ l: hlOld.lines, r: hlNew.lines }), [hlOld.lines, hlNew.lines]);
  const exact = useMemo(() => (data && text ? computeDiff(data.old_text, data.new_text) : null), [data, text]);
  const model: DiffModel | null = useMemo(() => (ws && data && text ? computeDiff(data.old_text, data.new_text, { ignoreWs: true }) : exact), [ws, data, text, exact]);
  const sig = data && text ? textSig(data.old_text, data.new_text) : "";
  const effMode: "side" | "unified" = width < NARROW ? "unified" : mode;
  const rows: Row[] = useMemo(() => (model ? buildRows(model, effMode, expanded) : []), [model, effMode, expanded]);
  const blocks = model?.blocks ?? [];
  const st = model ? stats(model) : null;
  const ids = exact?.blocks.map((b) => b.id) ?? [];
  const partialOk = !readOnly && !wholeOnly && !!exact && entry.kind === "modified" && !data?.eol_changed && !ws && ids.length > 0;
  const partialWhy = !exact || readOnly ? "" : entry.kind === "conflicted" ? t("有冲突的文件要先解决冲突") : entry.kind !== "modified" ? t("{p0}的文件只能整个提交", { p0: KIND_LABEL[entry.kind] }) : wholeOnly ? wholeOnly : data?.eol_changed ? t("换行符变了，只能整个提交这个文件") : ws ? t("忽略空白时不能按块勾选") : "";
  const on = useMemo(() => (partialOk ? blocksOn(sel, entry.path, ids, sig) : new Set<number>()), [partialOk, sel, entry.path, ids.join(","), sig]); // eslint-disable-line react-hooks/exhaustive-deps
  const noEdit = readOnly ? null : editWhy(data, entry.kind, text && !exact);
  const canEdit = !readOnly && !noEdit;
  const maxNo = Math.max(model?.old.length ?? 0, model?.new.length ?? 0);
  const gw = digits(maxNo) * 7.4 + 16;
  const maxCols = useMemo(() => {
    let m = 20;
    for (const r of rows) {
      if (r.type === "fold") continue;
      const cells = r.type === "ctx" ? [r.l, r.r] : [r.l, r.r];
      for (const c of cells) if (c) m = Math.max(m, c.text.length + (c.text.split("\t").length - 1) * 3 + (c.noEol ? 14 : 0));
    }
    return m;
  }, [rows]);
  const colL = annoOn.l && !!blL.data && !blL.data.refused && !!mdL;
  const colR = annoOn.r && !!blR.data && !blR.data.refused && !!mdR;
  const annoCols = effMode === "unified" ? (colL || colR ? ANNO_W : 0) : 0;
  const contentW = `calc(${(effMode === "unified" ? gw * 2 + 22 + 14 : gw + 22 + 14) + annoCols + (effMode === "side" ? ANNO_W : 0)}px + ${maxCols + 6}ch)`;

  // ---- measuring ----
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    setWidth(el.clientWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const measure = useCallback(() => {
    const p = right.current ?? left.current;
    if (p) setView({ top: p.scrollTop, height: p.clientHeight });
  }, []);
  useLayoutEffect(measure, [measure, rows.length, effMode, loading, editing]);
  useEffect(() => {
    const p = right.current ?? left.current;
    if (!p) return;
    const ro = new ResizeObserver(measure);
    ro.observe(p);
    return () => ro.disconnect();
  }, [measure, effMode, rows.length, editing, text]);

  const onScroll = (from: "l" | "r") => (e: React.UIEvent<HTMLDivElement>) => {
    const a = e.currentTarget;
    const b = from === "l" ? right.current : left.current;
    if (b && !lock.current) {
      lock.current = true;
      b.scrollTop = a.scrollTop;
      b.scrollLeft = a.scrollLeft;
      requestAnimationFrame(() => (lock.current = false)); // after the panes' scroll events, which a timer can beat
    }
    setView({ top: a.scrollTop, height: a.clientHeight });
  };

  const start = Math.max(0, Math.floor(view.top / ROW) - OVERSCAN);
  const end = Math.min(rows.length, Math.ceil((view.top + view.height) / ROW) + OVERSCAN);

  // ---- going to a change ----
  const rowOf = useCallback((id: number) => rows.findIndex((r) => r.type === "chg" && r.block === id && r.first), [rows]);
  const reveal = useCallback(
    (id: number) => {
      const i = rowOf(id);
      if (i < 0) return;
      const p = right.current ?? left.current;
      if (!p) return;
      const y = i * ROW;
      if (y < p.scrollTop + ROW || y > p.scrollTop + p.clientHeight - ROW * 4) p.scrollTop = Math.max(0, y - p.clientHeight / 3);
    },
    [rowOf],
  );
  useImperativeHandleLike(handle, {
    step: (dir) => {
      if (!blocks.length) return false;
      const at = cur == null ? -1 : blocks.findIndex((b) => b.id === cur);
      const next = at < 0 ? (dir === 1 ? 0 : blocks.length - 1) : at + dir;
      if (next < 0 || next >= blocks.length) return false;
      setCur(blocks[next].id);
      reveal(blocks[next].id);
      return true;
    },
    focus: () => (right.current ?? left.current)?.focus({ preventScroll: true }),
  });
  // a freshly opened file shows its first (or, coming back with Shift+F7, its last) change
  useEffect(() => {
    if (!model || !blocks.length || cur != null) return;
    const id = jumpRef.current === "last" ? blocks[blocks.length - 1].id : blocks[0].id;
    setCur(id);
    setTimeout(() => reveal(id));
    if (jumpRef.current) onJumped();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, cur]);

  // asked to take the focus: when there is something to focus (the text, or the notice for a binary file)
  useEffect(() => {
    // (the data of the file that was open before is not what to focus)
    if (!autoFocus || !data || data.path !== entry.path || editing) return;
    const p = right.current ?? left.current;
    (p ?? root.current)?.focus({ preventScroll: true });
    onFocused();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFocus, data, editing, rows.length]);

  // ---- ticks and edits ----
  const toggleBlock = (id: number, v: boolean) => onSel(setBlock(sel, entry.path, id, v, ids, sig));
  const reload = () => {
    const my = ++seq.current;
    setLoading(true);
    return api
      .gitFileDiff(projectId, path, entry.path, entry.from)
      .then((d) => {
        if (seq.current === my) setData(d);
      })
      .finally(() => {
        if (seq.current === my) setLoading(false);
      });
  };
  const revert = async (id: number) => {
    if (!exact || !data) return;
    const ok = await ask({ title: t("还原这一块？"), body: t("这一块的更改会从 {path} 里撤销，文件直接被改写，不能撤销。", { path: entry.path }), confirmLabel: t("还原"), danger: true });
    if (!ok) return;
    try {
      const o = await api.gitWriteFile(projectId, path, entry.path, revertBlock(exact, id), data.new_text);
      await reload();
      onChanged();
      if (o.status === "changed") notify(t("{name} 刚刚被别的程序改过，这一块没有还原。差异已经刷新，请再看一遍", { name: splitPath(entry.path).name }), "error");
    } catch (e) {
      notify(msg(e), "error");
      setLoading(false);
    }
  };
  /** the text as the text box has it: `\n` only */
  const boxed = (d: { text: string; crlf: boolean }) => (d.crlf ? d.text.replace(/\r\n/g, "\n") : d.text);
  const editFrom = (d: GitFileDiff) => {
    const crlf = d.eol_new === "crlf";
    setEdit({ base: d.new_text, crlf });
    setDraft(boxed({ text: d.new_text, crlf }));
  };
  const startEdit = () => {
    if (data && canEdit) editFrom(data);
  };
  const dirty = !!edit && draft !== boxed({ text: edit.base, crlf: edit.crlf });
  /** another program changed the file since the edit started */
  const outside = !!edit && !!data && !saving && (!data.new_exists || !isText(data) || data.new_text !== edit.base);
  // nothing typed yet: go on with the new content
  useEffect(() => {
    if (!outside || dirty || !data) return;
    if (canEdit) editFrom(data);
    else setEdit(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outside, dirty, data]);
  // whatever leaves the editor asks first
  const setUnsaved = useStore((s) => s.setUnsaved);
  useEffect(() => {
    if (!dirty) return;
    setUnsaved(UNSAVED_DIFF, { title: t("放弃未保存的修改？"), body: t("{path} 里的修改还没有保存，离开后会丢失。", { path: entry.path }), discard: () => setEdit(null) });
    return () => setUnsaved(UNSAVED_DIFF, null);
  }, [dirty, entry.path, setUnsaved]);
  useEffect(() => {
    if (!editing) return;
    onEditing?.(true);
    return () => onEditing?.(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);
  /** `over`: the content on the disk that the user agreed to replace (`null`: whatever is there). */
  const save = async (over: string | null | undefined = edit?.base) => {
    if (!edit || saving) return;
    setSaving(true);
    try {
      const text = edit.crlf ? draft.replace(/\n/g, "\r\n") : draft;
      const o = await api.gitWriteFile(projectId, path, entry.path, text, over);
      if (o.status === "changed") {
        await reload();
        notify(t("没有保存：{name} 在编辑期间被别的程序改过。在编辑器上方选择重新载入，还是用你的内容覆盖", { name: splitPath(entry.path).name }), "error", undefined, { life: 12_000 });
        return;
      }
      setEdit({ ...edit, base: text });
      setData((d) => d && { ...d, new_exists: true, new_text: text });
      await reload();
      onChanged();
      notify(t("已保存 {name}", { name: splitPath(entry.path).name }));
    } catch (e) {
      notify(msg(e), "error");
      setLoading(false);
    } finally {
      setSaving(false);
    }
  };
  const overwrite = async () => {
    if (!data) return;
    const ok = await ask({ title: t("用你的内容覆盖？"), body: t("{path} 在你编辑期间被别的程序改过。覆盖后，那些更改会丢失，不能撤销。", { path: entry.path }), confirmLabel: t("覆盖"), danger: true });
    // (it replaces what is on the disk now; one more change by then is asked about again)
    if (ok) await save(isText(data) && data.new_exists ? data.new_text : null);
  };
  const reloadEdit = () => {
    if (data && canEdit) editFrom(data);
    else setEdit(null);
  };
  const stopEdit = async () => {
    if (dirty && !(await ask({ title: t("放弃未保存的修改？"), body: t("编辑器里的修改还没有保存。"), confirmLabel: t("放弃修改"), cancelLabel: t("继续编辑"), danger: true }))) {
      setTimeout(() => root.current?.querySelector("textarea")?.focus());
      return;
    }
    setEdit(null);
    setTimeout(() => (right.current ?? left.current)?.focus({ preventScroll: true }));
  };

  const { dir, name } = splitPath(entry.path);
  const modeChanged = !!entry.mode_head && !!entry.mode_wt && entry.mode_head !== entry.mode_wt && entry.mode_head !== "000000" && entry.mode_wt !== "000000";
  const openEditor = () => void api.openFileAt(absPath(path, entry.path), 1).catch((e) => notify(msg(e), "error"));

  // ---- one row ----
  const gutter = (c: Cell | undefined, extra?: React.ReactNode) => (
    <span className="dn" style={{ width: gw }}>
      {c?.no ?? ""}
      {extra}
    </span>
  );
  /** the annotation cell of a line of the left (old) or right (new) side; blank where there is nothing to say (keeps the text aligned) */
  const annoOf = (side: "l" | "r", c: Cell | undefined, force = false) => {
    const on = side === "l" ? colL : colR;
    if (!on && !force) return null;
    const bl = side === "l" ? blL.data : blR.data;
    const md = side === "l" ? mdL : mdR;
    const ui = side === "l" ? uiL : uiR;
    const idx = c && bl && md ? bl.lines[c.no - 1] : undefined;
    const com = idx !== undefined && bl ? bl.commits[idx] : undefined;
    if (!com || !md || idx === undefined) return <div className="anno" data-level="" data-testid="anno-blank" style={{ background: "var(--panel)", cursor: "default" }} />;
    return <AnnoCell c={com} level={md.levels[idx]} start={md.starts[c!.no - 1]} ui={ui} />;
  };
  const checkCell = (r: Row) =>
    r.type === "chg" && r.first && partialOk ? (
      <span className="dcheck">
        <input
          type="checkbox"
          data-testid="hunk-check"
          data-block={r.block}
          checked={on.has(r.block)}
          onChange={(e) => toggleBlock(r.block, e.target.checked)}
          aria-label={t("提交第 {p0} 处更改", { p0: blocks.findIndex((b) => b.id === r.block) + 1 })}
          title={t("包含在本次提交里")}
          className="h-3.5 w-3.5 accent-[var(--accent)]"
        />
      </span>
    ) : (
      <span className="dcheck" />
    );
  const undoBtn = (r: Row) =>
    !readOnly && r.type === "chg" && r.first && (entry.kind === "modified" || entry.kind === "conflicted") && exact && !ws ? (
      <button type="button" data-testid="hunk-revert" aria-label={t("还原这一块")} data-tip={t("还原这一块")} onClick={() => void revert(r.block)} className="dact flex h-[18px] w-[18px] items-center justify-center self-center rounded text-muted hover:bg-sel hover:text-fg">
        <Undo2 size={12} />
      </button>
    ) : null;
  /** the slot of the 还原 button: every row of the right pane has it, so that the text stays aligned */
  const undoSlot = (r: Row) => <span className="flex w-[22px] shrink-0 items-center justify-center">{undoBtn(r)}</span>;
  const fold = (r: Extract<Row, { type: "fold" }>) => (
    <button key={`f${r.id}`} type="button" data-testid="diff-fold" className="dl-fold" style={{ height: ROW }} onClick={() => setExpanded((s) => new Set(s).add(r.id))}>
      <span>{tr("{chevronsUpDown}展开 {hidden} 行未更改的内容", { chevronsUpDown: <ChevronsUpDown size={12} aria-hidden />, hidden: r.hidden })}</span>
    </button>
  );
  // a block that is not ticked is dimmed: it stays out of the commit
  const rowProps = (r: Row) => ({ "data-cur": r.type === "chg" && r.block === cur ? "true" : undefined, "data-off": r.type === "chg" && partialOk && !on.has(r.block) ? "true" : undefined, "data-testid": "diff-row" as const });
  const tOf = (c: Cell | undefined, kind: "del" | "add") => (c ? kind : "empty");

  const renderLeft = (r: Row, i: number) => {
    if (r.type === "fold") return fold(r);
    if (r.type === "ctx")
      return (
        <div key={i} className="dl" {...rowProps(r)}>
          <div className="dg">
            {checkCell(r)}
            {annoOf("l", r.l)}
            {gutter(r.l)}
            <span className="dm" />
          </div>
          <div className="dt">
            <Text cell={r.l} tone="ctx" side="l" />
          </div>
        </div>
      );
    return (
      <div key={i} className="dl" data-t={tOf(r.l, "del")} {...rowProps(r)}>
        <div className="dg">
          {checkCell(r)}
          {annoOf("l", r.l)}
          {gutter(r.l)}
          <span className="dm">{r.l ? "−" : ""}</span>
        </div>
        <div className="dt">{r.l && <Text cell={r.l} tone="del" side="l" />}</div>
      </div>
    );
  };
  const renderRight = (r: Row, i: number) => {
    if (r.type === "fold") return fold(r);
    if (r.type === "ctx")
      return (
        <div key={i} className="dl" {...rowProps(r)}>
          <div className="dg">
            {annoOf("r", r.r)}
            {gutter(r.r)}
            <span className="dm" />
            {undoSlot(r)}
          </div>
          <div className="dt">
            <Text cell={r.r} tone="ctx" side="r" />
          </div>
        </div>
      );
    return (
      <div key={i} className="dl" data-t={tOf(r.r, "add")} {...rowProps(r)}>
        <div className="dg">
          {annoOf("r", r.r)}
          {gutter(r.r)}
          <span className="dm">{r.r ? "+" : ""}</span>
          {undoSlot(r)}
        </div>
        <div className="dt">{r.r && <Text cell={r.r} tone="add" side="r" />}</div>
      </div>
    );
  };
  const renderUnified = (r: Row, i: number) => {
    if (r.type === "fold") return fold(r);
    const kind = r.type === "ctx" ? undefined : r.l ? "del" : "add";
    return (
      <div key={i} className="dl" data-t={kind} {...rowProps(r)}>
        <div className="dg">
          {checkCell(r)}
          {colL || colR ? (r.type !== "ctx" && r.l && !r.r ? annoOf("l", r.l, colL || colR) : annoOf("r", r.r, colL || colR)) : null}
          {gutter(r.type === "ctx" ? r.l : r.l)}
          {gutter(r.type === "ctx" ? r.r : r.r)}
          <span className="dm">{kind === "del" ? "−" : kind === "add" ? "+" : ""}</span>
          {undoSlot(r)}
        </div>
        <div className="dt">{r.type === "ctx" ? <Text cell={r.r} tone="ctx" side="r" /> : r.l ? <Text cell={r.l} tone="del" side="l" /> : <Text cell={r.r!} tone="add" side="r" />}</div>
      </div>
    );
  };

  const pane = (ref: RefObject<HTMLDivElement | null>, render: (r: Row, i: number) => React.ReactNode, from: "l" | "r", extra = "") => (
    <div ref={ref} tabIndex={0} onScroll={onScroll(from)} data-testid={from === "l" ? "diff-left" : "diff-right"} className={`dscroll min-h-0 min-w-0 flex-1 outline-none ${extra}`} aria-label={from === "l" ? (readOnly?.left ?? t("旧版本")) : (readOnly?.right ?? t("工作区"))}>
      <div style={{ height: rows.length * ROW, width: contentW, minWidth: "100%", position: "relative" }}>
        <div style={{ position: "absolute", top: start * ROW, left: 0, right: 0 }}>{rows.slice(start, end).map((r, k) => render(r, start + k))}</div>
      </div>
    </div>
  );

  // ---- what the body shows ----
  const empty = !!data && text && model != null && blocks.length === 0;
  const body = (() => {
    // (whatever became of the file meanwhile: what was typed stays on screen)
    if (editing)
      return <Editor draft={draft} setDraft={setDraft} onSave={() => void save()} onExit={() => void stopEdit()} saving={saving} dirty={dirty} />;
    if (error && !data) {
      return (
        <Center icon={<TriangleAlert size={22} className="text-err" />} title={t("读不到这个文件的差异")} testid="diff-error">
          <p className="m-0 max-w-[520px] whitespace-pre-line font-mono text-[12px] text-muted [overflow-wrap:anywhere]">{error}</p>
        </Center>
      );
    }
    if (!data)
      return (
        <div className="space-y-2 p-4" aria-busy data-testid="diff-skeleton">
          {[0, 1, 2, 3, 4, 5, 6].map((i) => (
            <Skeleton key={i} className={`h-3.5 ${["w-2/3", "w-1/2", "w-3/4", "w-2/5", "w-3/5", "w-1/3", "w-1/2"][i]}`} />
          ))}
        </div>
      );
    if (data.binary)
      return (
        <Center icon={<FileX size={22} className="text-faint" />} title={data.note ? t("{note}，不显示差异", { note: data.note }) : t("二进制文件，不显示差异")} testid="diff-binary">
          <p className="m-0 text-[13px] text-muted">
            {data.old_exists ? fmtBytes(data.old_size) : t("新文件")} → {data.new_exists ? fmtBytes(data.new_size) : t("已删除")}
          </p>
          <Button className="mt-2" onClick={openEditor} disabled={!data.new_exists}>
            <ExternalLink size={14} /> {t("在编辑器中打开")}
          </Button>
        </Center>
      );
    if (data.too_large)
      return (
        <Center icon={<FileX size={22} className="text-faint" />} title={t("文件太大（{fmtBytes}），不显示差异", { fmtBytes: fmtBytes(Math.max(data.old_size, data.new_size)) })} testid="diff-large">
          <p className="m-0 text-[13px] text-muted">{t("超过 2 MB 不显示，但仍可以勾选、提交和回滚。")}</p>
          <Button className="mt-2" onClick={openEditor} disabled={!data.new_exists}>
            <ExternalLink size={14} /> {t("在编辑器中打开")}
          </Button>
        </Center>
      );
    if (data.note)
      return (
        <Center icon={<FileX size={22} className="text-faint" />} title={t("{note}，不显示差异", { note: data.note })} testid="diff-note">
          <p className="m-0 text-[13px] text-muted">{t("它仍然可以勾选和提交。")}</p>
        </Center>
      );
    if (exact === null)
      return (
        <Center icon={<TriangleAlert size={22} className="text-warn" />} title={t("这个文件的差异太复杂，没有显示")} testid="diff-complex">
          <p className="m-0 text-[13px] text-muted">{t("差异计算超时。仍可以整个提交，或在编辑器里查看。")}</p>
        </Center>
      );
    if (empty)
      return (
        <Center icon={<GitCompareArrows size={22} className="text-faint" />} title={ws ? t("忽略空白后没有差异") : t("没有内容差异")} testid="diff-empty">
          <p className="m-0 text-[13px] text-muted">{modeChanged ? t("只有文件权限变了。") : data.eol_changed ? t("只有换行符变了。") : ws ? t("关掉「忽略空白」可以看到空白的更改。") : readOnly ? t("这个文件在两边的内容一样。") : t("这个文件和 HEAD 的内容一样。")}</p>
        </Center>
      );
    return effMode === "unified" ? (
      <div className="flex min-h-0 flex-1" data-testid="diff-unified">
        {pane(right, renderUnified, "r")}
      </div>
    ) : (
      <div className="flex min-h-0 flex-1" data-testid="diff-side">
        {pane(left, renderLeft, "l", "nobar")}
        <div className="w-px shrink-0 bg-line" />
        {pane(right, renderRight, "r")}
      </div>
    );
  })();

  return (
    <HlCtx.Provider value={hlValue}>
    <section ref={root} tabIndex={-1} aria-label={t("{path} 的差异", { path: entry.path })} data-testid="git-diff" data-mode={effMode} data-loaded={data?.path ?? ""} className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel outline-none">
      <div className="flex h-[38px] shrink-0 flex-nowrap items-center gap-2 overflow-hidden border-b border-line bg-panel px-3" data-testid="diff-toolbar" data-compact={width < COMPACT || undefined}>
        <span className="flex min-w-0 shrink items-baseline gap-2" title={entry.from ? `${entry.from} → ${entry.path}` : entry.path}>
          <b className="gfile truncate text-[13px] font-semibold" data-kind={entry.kind}>
            {name}
          </b>
          <span className="min-w-0 truncate text-[12px] text-faint">{entry.from ? `${entry.from} →` : dir}</span>
        </span>
        <span className="shrink-0 rounded border border-line px-1.5 text-[11px] leading-[18px] text-muted" data-testid="diff-kind">
          {KIND_LABEL[entry.kind]}
        </span>
        {st && (
          <span className="shrink-0 font-mono text-[12px] tabular-nums" data-testid="diff-stats">
            <span className="text-[var(--git-added)]">+{st.added}</span> <span className="text-[var(--git-conflict)]">−{st.removed}</span>
          </span>
        )}
        {loading && data && <LoaderCircle size={13} className="spin shrink-0 text-faint" aria-label={t("正在刷新")} />}
        <span className="min-w-0 flex-1" />
        {text && !editing && exact && (
          <>
            {partialOk ? (
              <span className="shrink-0 text-[12px] text-faint" data-testid="diff-ticks">
                {width < COMPACT ? `${on.size}/${ids.length}` : t("已勾选 {size} / {idsCount} 处", { size: on.size, idsCount: ids.length })}
              </span>
            ) : (
              partialWhy && (
                <span className="shrink-0 text-[12px] text-faint" data-tip={partialWhy}>
                  {t("只能整个提交 ⓘ")}
                </span>
              )
            )}
            <div className="flex shrink-0 items-center">
              <Button variant="icon" aria-label={t("上一处更改")} title={t("上一处更改")} kbd="Shift+F7" disabled={!blocks.length} data-testid="diff-prev" onClick={() => handle.current?.step(-1)}>
                <ArrowUp size={14} />
              </Button>
              <Button variant="icon" aria-label={t("下一处更改")} title={t("下一处更改")} kbd="F7" disabled={!blocks.length} data-testid="diff-next" onClick={() => handle.current?.step(1)}>
                <ArrowDown size={14} />
              </Button>
            </div>
            {([["l", t("左"), lOk, t("旧版本")], ["r", t("右"), rOk, readOnly ? t("新版本") : t("工作区")]] as const).map(([k, zh, ok, what]) => (
              <button
                key={k}
                type="button"
                data-testid={`diff-annotate-${k}`}
                aria-pressed={annoOn[k]}
                disabled={!ok}
                onClick={() => setAnnoOn((a) => ({ ...a, [k]: !a[k] }))}
                data-tip={ok ? t("{p0}{zh}侧（{what}）的注解", { p0: annoOn[k] ? t("关闭") : t("打开"), zh, what }) : t("{zh}侧没有可以注解的版本", { zh })}
                className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-1.5 text-[12px] transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pine disabled:cursor-not-allowed disabled:opacity-45 ${annoOn[k] ? "border-pine bg-[var(--accent-bg,var(--sel))] text-fg" : "border-line2 text-muted hover:bg-sel hover:text-fg"}`}
              >
                <ListTree size={13} /> {width < COMPACT ? <span className="sr-only">{tr("{zh}注解", { zh })}</span> : t("{zh}注解", { zh })}
              </button>
            ))}
            <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[12px] text-muted hover:text-fg" data-tip={t("忽略行首行尾和连续空白的差异")}>
              <input type="checkbox" data-testid="diff-ws" checked={ws} onChange={(e) => setPrefs({ ignoreWs: e.target.checked })} />
              {width < COMPACT ? <span>{tr("空白{span}", { span: <span className="sr-only">{t("：忽略空白")}</span> })}</span> : t("忽略空白")}
            </label>
            <div role="radiogroup" aria-label={t("显示方式")} className="inline-flex shrink-0 rounded-lg bg-[var(--hover)] p-0.5">
              {(["side", "unified"] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  role="radio"
                  aria-checked={effMode === v}
                  data-testid={`diff-mode-${v}`}
                  disabled={v === "side" && width < NARROW}
                  data-tip={v === "side" && width < NARROW ? t("窗口太窄，已改用统一视图") : undefined}
                  onClick={() => setPrefs({ diffMode: v })}
                  className={`h-6 rounded-md px-2.5 text-[12px] transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${effMode === v ? "bg-panel text-fg ring-1 ring-[var(--line2)]" : "text-muted hover:text-fg"}`}
                >
                  {v === "side" ? t("并排") : t("统一")}
                </button>
              ))}
            </div>
          </>
        )}
        {readOnly ? (
          <Button variant="icon" aria-label={t("关闭差异")} title={t("关闭差异")} data-testid="diff-close" onClick={onClose}>
            <X size={14} />
          </Button>
        ) : editing ? (
          <>
            <span className="shrink-0 text-[12px] text-muted" data-testid="edit-state">
              {dirty ? t("● 有未保存的修改") : t("编辑工作区的文件")}
            </span>
            <Button variant="primary" className="!h-7" data-testid="edit-save" busy={saving} disabled={!dirty} kbd="Ctrl+S" onClick={() => void save()}>
              {t("保存")}
            </Button>
            <Button className="!h-7" data-testid="edit-done" kbd="Esc" onClick={() => void stopEdit()}>
              {t("完成")}
            </Button>
          </>
        ) : (
          <>
            <Button variant="icon" aria-label={t("编辑工作区的文件")} title={noEdit ?? t("编辑工作区的文件")} data-testid="diff-edit" disabled={!canEdit} onClick={startEdit}>
              <Pencil size={14} />
            </Button>
            <Button variant="icon" aria-label={t("在编辑器中打开")} title={t("在编辑器中打开")} disabled={!data?.new_exists} onClick={openEditor}>
              <ExternalLink size={14} />
            </Button>
            <Button variant="icon" aria-label={t("关闭差异")} title={t("关闭差异")} data-testid="diff-close" onClick={onClose}>
              <X size={14} />
            </Button>
          </>
        )}
      </div>
      {readOnly && (
        <div className="flex shrink-0 items-center gap-3 border-b border-line bg-panel2 px-3 py-1 text-[12px] text-muted" data-testid="diff-sides">
          <span className="min-w-0 truncate" title={readOnly.left}>{tr("左：{span}", { span: <span className="font-mono text-fg">{readOnly.left}</span> })}</span>
          <span className="min-w-0 truncate" title={readOnly.right}>{tr("右：{span}", { span: <span className="font-mono text-fg">{readOnly.right}</span> })}</span>
        </div>
      )}
      {!readOnly && entry.kind === "conflicted" && (
        <Banner tone="err" testid="banner-conflict">
          <TriangleAlert size={13} className="shrink-0" />
          <span className="min-w-0 flex-1">{t("文件有冲突。解决后标记为已解决，才能提交。")}</span>
          <Button className="!h-6 shrink-0" onClick={onResolve}>
            {t("标记为已解决")}
          </Button>
        </Banner>
      )}
      {entry.kind === "renamed" && (
        <Banner testid="banner-rename">{tr("重命名：{span} → {span2}{p2}", { span: <span className="font-mono">{entry.from}</span>, span2: <span className="font-mono">{entry.path}</span>, p2: entry.score != null && t(" · 相似度 {score}%", { score: entry.score }) })}</Banner>
      )}
      {modeChanged && (
        <Banner testid="banner-mode">{tr("文件权限变化：{span} → {span2}", { span: <span className="font-mono">{entry.mode_head}</span>, span2: <span className="font-mono">{entry.mode_wt}</span> })}</Banner>
      )}
      {data?.eol_changed && (
        <Banner tone="warn" testid="banner-eol">{tr("换行符变化：{eolName} → {eolName2}。这个文件只能整个提交。", { eolName: eolName(data.eol_old), eolName2: eolName(data.eol_new) })}</Banner>
      )}
      {outside && dirty && (
        <Banner tone="warn" testid="banner-outside">
          <TriangleAlert size={13} className="shrink-0" />
          <span className="min-w-0 flex-1">{data?.new_exists ? t("{name} 在编辑期间被别的程序改过。", { name }) : t("{name} 在编辑期间被删除了。", { name })}</span>
          <Button className="!h-6 shrink-0" data-testid="outside-reload" onClick={reloadEdit}>
            {data?.new_exists ? t("重新载入（放弃我的修改）") : t("关闭（放弃我的修改）")}
          </Button>
          <Button className="!h-6 shrink-0" data-testid="outside-overwrite" onClick={() => void overwrite()}>
            {t("用我的内容覆盖…")}
          </Button>
        </Banner>
      )}
      {error && data && (
        <Banner tone="err">
          <TriangleAlert size={13} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate" title={error}>{tr("刷新失败：{error}", { error })}</span>
        </Banner>
      )}
      {([["l", t("左"), annoOn.l, blL], ["r", t("右"), annoOn.r, blR]] as const).map(([k, zh, on, bl]) =>
        on && (bl.status === "loading" || bl.status === "refused" || bl.status === "error") ? (
          <div key={k} className="flex h-8 shrink-0 items-center gap-2 border-b border-line bg-panel2 px-3 text-[12px]" data-testid={`diff-blame-${bl.status}`} role={bl.status === "error" ? "alert" : "status"}>
            {bl.status === "loading" ? <LoaderCircle size={13} className="spin shrink-0 text-pine" /> : <TriangleAlert size={13} className={`shrink-0 ${bl.status === "error" ? "text-err" : "text-warn"}`} />}
            <span className="min-w-0 flex-1 truncate" title={bl.error ?? bl.data?.refused ?? ""}>{tr("{zh}侧：{p1}", { zh, p1: bl.status === "loading" ? t("正在注解…") : bl.status === "refused" ? bl.data?.refused : t("注解失败：{error}", { error: bl.error }) })}</span>
            {bl.status === "loading" ? (
              <Button className="!h-6" onClick={() => (bl.cancel(), setAnnoOn((a) => ({ ...a, [k]: false })))}>
                {t("取消")}
              </Button>
            ) : bl.status === "error" ? (
              <Button className="!h-6" onClick={bl.reload}>
                {t("重试")}
              </Button>
            ) : null}
          </div>
        ) : null,
      )}
      {uiL.node}
      {uiR.node}
      {body}
    </section>
    </HlCtx.Provider>
  );
}

const eolName = (k: string) => ({ lf: "LF", crlf: "CRLF", mixed: t("混用"), none: t("无") })[k] ?? k;

function Center({ icon, title, testid, children }: { icon: React.ReactNode; title: string; testid: string; children?: React.ReactNode }) {
  return (
    <div className="flex min-h-[160px] flex-1 flex-col items-center justify-center gap-1.5 px-8 text-center" data-testid={testid}>
      <span className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--idle-bg)]">{icon}</span>
      <div className="mt-1 text-[14px] font-semibold">{title}</div>
      {children}
    </div>
  );
}

/** The worktree's file as text, with line numbers; Ctrl+S saves, Esc leaves. */
function Editor({ draft, setDraft, onSave, onExit, saving, dirty }: { draft: string; setDraft: (s: string) => void; onSave: () => void; onExit: () => void; saving: boolean; dirty: boolean }) {
  const area = useRef<HTMLTextAreaElement>(null);
  const nums = useRef<HTMLDivElement>(null);
  const n = Math.max(1, splitLines(draft).length + (draft.endsWith("\n") ? 1 : 0));
  useEffect(() => area.current?.focus({ preventScroll: true }), []);
  return (
    <div className="flex min-h-0 flex-1 bg-panel" data-testid="diff-editor">
      <div ref={nums} aria-hidden className="shrink-0 select-none overflow-hidden border-r border-line bg-panel py-1 text-right font-mono text-[12px] leading-[20px] text-faint" style={{ width: digits(n) * 7.4 + 22 }}>
        {Array.from({ length: n }, (_, i) => (
          <div key={i} className="pr-2">
            {i + 1}
          </div>
        ))}
      </div>
      <textarea
        ref={area}
        aria-label={t("文件内容")}
        value={draft}
        spellCheck={false}
        wrap="off"
        readOnly={saving}
        onChange={(e) => setDraft(e.target.value)}
        onScroll={(e) => nums.current && (nums.current.scrollTop = e.currentTarget.scrollTop)}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "s") {
            e.preventDefault();
            e.stopPropagation();
            if (dirty) onSave();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onExit();
          }
        }}
        className="min-h-0 min-w-0 flex-1 resize-none border-0 bg-panel px-2 py-1 font-mono text-[12px] leading-[20px] text-fg outline-none [tab-size:4]"
      />
    </div>
  );
}

/** `ref.current = handle`, kept up to date every render (the parent calls it from key handlers). */
function useImperativeHandleLike<T>(ref: RefObject<T | null>, value: T) {
  useEffect(() => {
    ref.current = value;
  });
}
