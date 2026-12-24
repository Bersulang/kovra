import { useHighlight } from "../lib/highlight";
import { SynText } from "./SynText";
import { ArrowDown, ArrowLeft, ArrowUp, Check, ChevronDown, FileX, GitMerge as MergeIcon, RotateCcw, TriangleAlert, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { fmtBytes, splitPath } from "../lib/gitchanges";
import { accept, acceptAll, align, anchors, applyNonConflicting, build, edit, ignore, navigation, remainingConflicts, resetChunk, textOf, TooComplex, type Chunk, type MergeState, type Side } from "../lib/merge3";
import { KIND_TEXT } from "../lib/gitstash";
import { openConflicts, resolveFiles } from "../lib/gitstashactions";
import { ask, useGitUi } from "../lib/gitstore";
import { UNSAVED_MERGE, useStore } from "../lib/store";
import type { GitConflictSides } from "../lib/types";
import { Button } from "./Button";
import { MenuButton } from "./Menu";
import { Skeleton } from "./ui";
import { paren, t, tr } from "../lib/i18n";

const ROW = 20;
const OVERSCAN = 10;
const GUTTER = 52;
/** Below this width the three panes do not fit: the result and one side are shown. */
const WIDE = 920; // the merge tool sits beside the 240 px sidebar: a 1200 px window (944 px of main area) still gets the three panes
const msg = (e: unknown) => String(e instanceof Error ? e.message : e);
const lf = (text: string | null) => (text ?? "").replace(/\r\n/g, "\n");

const tint = (c: string, pct: number) => `color-mix(in srgb, var(${c}) ${pct}%, transparent)`;
const COLOR = { conflict: "--git-conflict", ours: "--git-modified", theirs: "--git-added", same: "--muted" } as const;

/** The colour of a block: conflicts red, what one side changed blue (left) or green (right), the same change on both grey. */
const colorOf = (c: Chunk): string => (c.kind === "conflict" ? COLOR.conflict : c.kind === "ours" ? COLOR.ours : c.kind === "theirs" ? COLOR.theirs : COLOR.same);
/** An open conflict is shown strongly; what is settled is faint. */
const strength = (c: Chunk, settled: boolean) => (c.kind === "conflict" && !settled ? 22 : 11);

interface Props {
  projectId: string;
  path: string;
  file: string;
  /** names of the two sides (the operation decides) */
  names: { ours: string; theirs: string; note: string | null };
  op: string | null;
  onClose: () => void;
}

/** A pane of a version that cannot be edited: lines, the blocks marked, the buttons of the gutter next to it. */
function SidePane({ lines, file, chunks, side, settledOf, cur, scroller, onScroll, label, name }: { lines: string[]; file: string; chunks: Chunk[]; side: Side; settledOf: (c: Chunk) => boolean; cur: number | null; scroller: React.RefObject<HTMLDivElement | null>; onScroll: (e: React.UIEvent<HTMLDivElement>) => void; label: string; name: string }) {
  const [view, setView] = useState({ top: 0, height: 400 });
  const hl = useHighlight(lines.join("\n"), file);
  const own = useRef<HTMLDivElement | null>(null);
  const set = (el: HTMLDivElement | null) => {
    own.current = el;
    (scroller as React.MutableRefObject<HTMLDivElement | null>).current = el;
  };
  useLayoutEffect(() => {
    const el = own.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setView((v) => ({ ...v, height: el.clientHeight })));
    setView({ top: el.scrollTop, height: el.clientHeight });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const marks = useMemo(() => {
    const m: (Chunk | null)[] = new Array(lines.length).fill(null);
    for (const c of chunks) if (c.s[side] !== "none") for (let i = c[side][0]; i < c[side][1]; i++) m[i] = c;
    return m;
  }, [lines.length, chunks, side]);
  const start = Math.max(0, Math.floor(view.top / ROW) - OVERSCAN);
  const end = Math.min(lines.length, Math.ceil((view.top + view.height) / ROW) + OVERSCAN);
  const digits = String(lines.length).length;
  return (
    <div
      ref={set}
      tabIndex={0}
      role="region"
      aria-label={t("{label}：{name}（只读）", { label, name })}
      data-testid={`merge-${side}`}
      onScroll={(e) => {
        setView({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight });
        onScroll(e);
      }}
      className="dscroll nobar min-h-0 min-w-0 flex-1 outline-none"
    >
      <div style={{ height: lines.length * ROW, minWidth: "100%", width: "max-content", position: "relative" }}>
        <div style={{ position: "absolute", top: start * ROW, left: 0, right: 0 }}>
          {lines.slice(start, end).map((text, k) => {
            const i = start + k;
            const c = marks[i];
            const settled = c ? settledOf(c) : false;
            return (
              <div key={i} className="dl" data-testid="merge-line" style={{ background: c ? tint(colorOf(c), strength(c, settled) + (c.id === cur ? 10 : 0)) : undefined }}>
                <span className="dn shrink-0 select-none text-right text-faint" style={{ width: digits * 7.4 + 16, paddingRight: 8 }}>
                  {i + 1}
                </span>
                <span className="dt"><SynText text={text} runs={hl.lines?.[i]} /></span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/**
 * The three-way merge tool, filling the Git page: my version (read only) on the left, the result in
 * the middle (a text box: it can be edited), their version on the right, connected by bands. Blocks are accepted, appended or ignored from
 * the gutters; F7 / Shift+F7 walk the conflicts; 应用 writes the result and marks the file as resolved.
 */
export function GitMerge({ projectId, path, file, names, op, onClose }: Props) {
  const [sides, setSides] = useState<GitConflictSides | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ms, setMs] = useState<MergeState | null>(null);
  /** the blocks the merge started with: while they are the present ones nothing was done that could be lost */
  const [fresh, setFresh] = useState<Chunk[] | null>(null);
  const dirty = !!ms && ms.chunks !== fresh;
  const [ws, setWs] = useState(false);
  const [cur, setCur] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [width, setWidth] = useState(1200);
  const [bodyH, setBodyH] = useState(400);
  const [narrow, setNarrow] = useState<Side>("ours");
  const [scrolls, setScrolls] = useState<[number, number, number]>([0, 0, 0]);
  const [resultScrollLeft, setResultScrollLeft] = useState(0);
  const resHl = useHighlight(ms ? ms.lines.join("\n") : null, file);
  const root = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const left = useRef<HTMLDivElement | null>(null);
  const right = useRef<HTMLDivElement | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const lock = useRef(false);

  // the tool has the focus from the start (Esc works before the text has been read)
  useEffect(() => root.current?.focus({ preventScroll: true }), []);

  // ---- reading the three versions ----
  const make = useCallback((s: GitConflictSides, ignoreWs: boolean) => build(lf(s.base), lf(s.ours), lf(s.theirs), { ignoreWs }), []);
  useEffect(() => {
    let alive = true;
    setSides(null);
    setMs(null);
    setError(null);
    api
      .gitConflictSides(projectId, path, file)
      .then((s) => {
        if (!alive) return;
        setSides(s);
        if (!s.mergeable) return;
        try {
          const m = make(s, false);
          setMs(m);
          setFresh(m.chunks);
          const first = navigation(m)[0];
          setCur(first ?? null);
          setTimeout(() => area.current?.focus({ preventScroll: true }));
        } catch (e) {
          setError(e instanceof TooComplex ? e.message : msg(e));
        }
      })
      .catch((e) => alive && setError(msg(e)));
    return () => {
      alive = false;
    };
  }, [projectId, path, file, make]);

  // ---- measuring ----
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    setWidth(el.clientWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBodyH(el.clientHeight));
    setBodyH(el.clientHeight);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ms]);
  const wide = width >= WIDE;
  const showLeft = wide || narrow === "ours";
  const showRight = wide || narrow === "theirs";

  // ---- the model ----
  const anc = useMemo(() => (ms ? anchors(ms) : []), [ms]);
  const remaining = ms ? remainingConflicts(ms) : 0;
  const settledOf = useCallback((c: Chunk) => (c.kind !== "conflict" ? true : c.manual || c.s.ours === "applied" || c.s.theirs === "applied" || (c.s.ours === "ignored" && c.s.theirs === "ignored")), []);
  const change = setMs;
  // whatever leaves the tool asks first
  const setUnsaved = useStore((s) => s.setUnsaved);
  useEffect(() => {
    if (!dirty) return;
    setUnsaved(UNSAVED_MERGE, { title: t("放弃合并的修改？"), body: t("{file} 的合并结果还没有应用，离开后会丢失。", { file }), discard: () => useGitUi.getState().setMerge(null) });
    return () => setUnsaved(UNSAVED_MERGE, null);
  }, [dirty, file, setUnsaved]);

  // ---- scrolling the three panes together ----
  const panes = () => [left.current, area.current, right.current] as const;
  const follow = (from: 0 | 1 | 2, top: number) => {
    if (lock.current || !anc.length) return;
    const a = align(anc, from, top / ROW);
    lock.current = true;
    panes().forEach((p, k) => {
      if (p && k !== from) p.scrollTop = a[k] * ROW;
    });
    // (a frame, not a timer: the panes' own scroll events must have arrived before the lock is released)
    requestAnimationFrame(() => {
      lock.current = false;
      setScrolls(panes().map((p) => p?.scrollTop ?? 0) as [number, number, number]);
    });
    setScrolls(panes().map((p, k) => (k === from ? top : (p?.scrollTop ?? 0))) as [number, number, number]);
  };
  const reveal = (id: number) => {
    const c = ms?.chunks[id];
    const ta = area.current;
    if (!c || !ta) return;
    const y = c.result[0] * ROW;
    ta.scrollTop = Math.max(0, y - ta.clientHeight / 3);
    follow(1, ta.scrollTop);
  };
  // after a change the panes are lined up again around where the result is
  useEffect(() => {
    const ta = area.current;
    if (ta && ms) follow(1, ta.scrollTop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms?.chunks, narrow, wide]);

  // ---- actions ----
  const act = (kind: "accept" | "ignore", id: number, side: Side) => {
    if (!ms) return;
    setCur(id);
    change(kind === "accept" ? accept(ms, id, side) : ignore(ms, id, side));
  };
  const step = (dir: 1 | -1) => {
    if (!ms) return;
    const ids = navigation(ms);
    if (!ids.length) return;
    const at = cur == null ? -1 : ids.findIndex((i) => i >= cur);
    let next: number;
    if (dir === 1) next = cur != null && ids.includes(cur) ? ids[(ids.indexOf(cur) + 1) % ids.length] : ids.find((i) => cur == null || i > cur) ?? ids[0];
    else next = cur != null && ids.includes(cur) ? ids[(ids.indexOf(cur) - 1 + ids.length) % ids.length] : [...ids].reverse().find((i) => cur == null || i < cur) ?? ids[ids.length - 1];
    void at;
    setCur(next);
    reveal(next);
  };
  const applyAll = async (side: Side) => {
    if (!ms) return;
    const who = side === "ours" ? t("我的") : t("他们的");
    if (dirty && !(await ask({ title: t("全部接受{who}？", { who }), body: t("结果会整个换成「{who}」的版本，已经做的选择和手动修改都会丢失。", { who }), confirmLabel: t("全部接受{who}", { who }), danger: true }))) return;
    change(acceptAll(ms, side));
    setCur(null);
  };
  const toggleWs = async (v: boolean) => {
    if (!sides) return;
    if (dirty && !(await ask({ title: t("重新比较？"), body: t("改变「忽略空白」要重新计算差异，已经做的选择和手动修改会丢失。"), confirmLabel: t("重新比较"), danger: true }))) return;
    try {
      const m = make(sides, v);
      setWs(v);
      setMs(m);
      setFresh(m.chunks);
      setCur(navigation(m)[0] ?? null);
    } catch (e) {
      setError(msg(e));
    }
  };
  const close = async () => {
    if (busy) return;
    if (dirty && !(await ask({ title: t("放弃合并的修改？"), body: t("这个文件的合并结果还没有应用，关闭后会丢失。"), confirmLabel: t("放弃修改"), cancelLabel: t("继续合并"), danger: true }))) {
      setTimeout(() => area.current?.focus({ preventScroll: true }));
      return;
    }
    useGitUi.getState().setMerge(null);
    onClose();
    openConflicts(path);
  };
  const submit = async () => {
    if (!ms || !sides || busy) return;
    if (remaining > 0 && !(await ask({ title: t("仍有 {remaining} 处冲突", { remaining }), body: t("还有 {remaining} 处冲突没有解决，仍按现在的结果标记为已解决吗？", { remaining }), confirmLabel: t("仍然标记为已解决"), cancelLabel: t("继续合并"), danger: true }))) return;
    setBusy(true);
    const text = textOf(ms);
    const left = await resolveFiles(path, [{ path: file, action: "content", content: sides.eol === "crlf" ? text.replace(/\n/g, "\r\n") : text }], op);
    setBusy(false);
    if (left == null) return;
    useGitUi.getState().setMerge(null);
    if (left.length) openConflicts(path);
  };
  const takeWhole = async (action: "ours" | "theirs") => {
    if (busy) return;
    setBusy(true);
    const left = await resolveFiles(path, [{ path: file, action }], op);
    setBusy(false);
    if (left == null) return;
    useGitUi.getState().setMerge(null);
    if (left.length) openConflicts(path);
  };

  // ---- keys: F7, Alt+arrows on the current block, Esc, Ctrl+Enter ----
  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "F7" && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      step(e.shiftKey ? -1 : 1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      void close();
    } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void submit();
    } else if (e.altKey && !e.ctrlKey && (e.key === "ArrowLeft" || e.key === "ArrowRight") && cur != null) {
      e.preventDefault();
      act(e.shiftKey ? "ignore" : "accept", cur, e.key === "ArrowLeft" ? "ours" : "theirs");
    }
  };

  const { dir, name } = splitPath(file);
  const head = (
    <div className="flex min-h-[44px] shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line bg-panel px-3 py-1.5">
      <Button variant="icon" aria-label={t("返回冲突列表")} title={t("返回冲突列表（Esc）")} data-testid="merge-back" onClick={() => void close()}>
        <ArrowLeft size={15} />
      </Button>
      <span className="flex min-w-0 shrink items-baseline gap-2" title={file}>
        <MergeIcon size={14} className="shrink-0 self-center text-muted" aria-hidden />
        <b className="gfile truncate text-[13px] font-semibold" data-kind="conflicted">
          {name}
        </b>
        {dir && <span className="min-w-0 truncate text-[12px] text-faint">{dir}</span>}
      </span>
      {sides && (
        <span className="shrink-0 rounded border border-line px-1.5 text-[11px] leading-[18px] text-muted" data-testid="merge-kind">
          {KIND_TEXT[sides.kind]}
        </span>
      )}
      {ms && (
        <span className={`shrink-0 text-[12px]  ${remaining ? "text-err" : "text-ok"}`} data-testid="merge-remaining" data-n={remaining} role="status">
          {remaining ? t("还有 {remaining} 处冲突", { remaining }) : t("没有未解决的冲突")}
        </span>
      )}
      <span className="min-w-0 flex-1" />
      {ms && (
        <>
          <div className="flex shrink-0 items-center">
            <Button variant="icon" aria-label={t("上一个冲突")} title={t("上一个冲突")} kbd="Shift+F7" data-testid="merge-prev" onClick={() => step(-1)}>
              <ArrowUp size={14} />
            </Button>
            <Button variant="icon" aria-label={t("下一个冲突")} title={t("下一个冲突")} kbd="F7" data-testid="merge-next" onClick={() => step(1)}>
              <ArrowDown size={14} />
            </Button>
          </div>
          <MenuButton
            label={t("应用所有不冲突的更改")}
            data-testid="merge-apply-menu"
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-lg border border-line bg-panel px-2.5 text-[12px] hover:bg-sel"
            align="start"
            items={[
              { id: "noconf-ours", label: t("应用左边（我的）不冲突的更改"), onSelect: () => change(applyNonConflicting(ms, "ours")) },
              { id: "noconf-theirs", label: t("应用右边（他们的）不冲突的更改"), onSelect: () => change(applyNonConflicting(ms, "theirs")) },
              { id: "noconf-both", label: t("应用所有不冲突的更改"), onSelect: () => change(applyNonConflicting(ms, "both")) },
            ]}
          >
            {t("应用不冲突的更改")}
            <ChevronDown size={12} aria-hidden />
          </MenuButton>
          <Button className="!h-7 shrink-0" data-testid="merge-all-ours" onClick={() => void applyAll("ours")}>
            {t("全部接受我的")}
          </Button>
          <Button className="!h-7 shrink-0" data-testid="merge-all-theirs" onClick={() => void applyAll("theirs")}>
            {t("全部接受他们的")}
          </Button>
          <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[12px] text-muted hover:text-fg" data-tip={t("忽略行首行尾和连续空白的差异")}>{tr("{input}忽略空白", { input: <input type="checkbox" data-testid="merge-ws" checked={ws} onChange={(e) => void toggleWs(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" /> })}</label>
          {!wide && (
            <div role="radiogroup" aria-label={t("另一边显示哪个版本")} className="inline-flex shrink-0 rounded-lg bg-[var(--idle-bg)] p-0.5" data-testid="merge-side-toggle">
              {(["ours", "theirs"] as const).map((v) => (
                <button key={v} type="button" role="radio" aria-checked={narrow === v} data-testid={`merge-show-${v}`} onClick={() => setNarrow(v)} className={`h-6 rounded-md px-2.5 text-[12px] transition-colors ${narrow === v ? "bg-panel  shadow-sm" : "text-muted hover:text-fg"}`}>
                  {v === "ours" ? t("我的") : t("他们的")}
                </button>
              ))}
            </div>
          )}
          <Button className="!h-7 shrink-0" data-testid="merge-cancel" kbd="Esc" onClick={() => void close()}>
            {t("取消")}
          </Button>
          <Button variant="primary" className="!h-7 shrink-0" data-testid="merge-apply" busy={busy} kbd="Ctrl+Enter" onClick={() => void submit()}>
            {t("应用")}
          </Button>
        </>
      )}
    </div>
  );

  // ---- a file the tool cannot open ----
  if (sides && !sides.mergeable) {
    const oursDeleted = sides.kind === "deleted_by_us";
    const theirsDeleted = sides.kind === "deleted_by_them";
    const delete_ = (side: Side) => (side === "ours" ? oursDeleted : theirsDeleted) || sides.kind === "both_deleted";
    const label = (side: Side) => (sides.binary ? (side === "ours" ? t("接受我的") : t("接受他们的")) : delete_(side) ? t("删除文件") : oursDeleted || theirsDeleted ? t("保留文件") : side === "ours" ? t("接受我的") : t("接受他们的"));
    return (
      <div ref={root} tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel outline-none" data-testid="git-merge" data-mode="whole" onKeyDown={onKey}>
        {head}
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-8 text-center" data-testid="merge-whole">
          <span className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--idle-bg)]">
            <FileX size={22} className="text-faint" />
          </span>
          <div className="text-[14px] font-semibold">{sides.binary ? t("二进制文件，不能逐块合并") : t("这个冲突只能整个选一边")}</div>
          <p className="m-0 max-w-[520px] text-[13px] leading-5 text-muted">{sides.reason}</p>
          {sides.binary && (
            <p className="m-0 text-[12px] text-faint">{tr("我的 {p0} · 他们的 {p1}", { p0: sides.sizes[1] != null ? fmtBytes(sides.sizes[1]) : t("无"), p1: sides.sizes[2] != null ? fmtBytes(sides.sizes[2]) : t("无") })}</p>
          )}
          <div className="mt-2 flex gap-2">
            <Button data-testid="whole-ours" busy={busy} onClick={() => void takeWhole("ours")} autoFocus>
              {label("ours")}
              <span className="ml-1 text-faint">{paren(names.ours, false)}</span>
            </Button>
            <Button data-testid="whole-theirs" busy={busy} onClick={() => void takeWhole("theirs")}>
              {label("theirs")}
              <span className="ml-1 text-faint">{paren(names.theirs, false)}</span>
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (error)
    return (
      <div ref={root} tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel outline-none" data-testid="git-merge" data-mode="error" onKeyDown={onKey}>
        {head}
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-8 text-center" data-testid="merge-error">
          <TriangleAlert size={22} className="text-err" />
          <p className="m-0 max-w-[560px] whitespace-pre-line text-[13px] text-muted">{error}</p>
          <div className="mt-2 flex gap-2">
            <Button onClick={() => void takeWhole("ours")}>{t("整个接受我的")}</Button>
            <Button onClick={() => void takeWhole("theirs")}>{t("整个接受他们的")}</Button>
          </div>
        </div>
      </div>
    );

  if (!ms || !sides)
    return (
      <div ref={root} tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel outline-none" data-testid="git-merge" data-mode="loading" aria-busy onKeyDown={onKey}>
        {head}
        <div className="space-y-2 p-4">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <Skeleton key={i} className={`h-3.5 ${["w-2/3", "w-1/2", "w-3/4", "w-2/5", "w-3/5", "w-1/3"][i]}`} />
          ))}
        </div>
      </div>
    );

  // ---- the panes ----
  const docs = ms.docs;
  const resultDigits = String(ms.lines.length).length;
  const numW = resultDigits * 7.4 + 22;
  const synOn = !!resHl.lines && resHl.lines.length === ms.lines.length;
  const bands = ms.chunks.map((c) => {
    const col = colorOf(c);
    const settled = settledOf(c);
    const rt = c.result[0] * ROW - scrolls[1];
    const rb = Math.max(c.result[1] * ROW - scrolls[1], rt + 2);
    return { c, col, settled, rt, rb };
  });
  const sideBand = (side: Side, w: number) =>
    bands
      .filter(({ c }) => c.s[side] !== "none")
      .map(({ c, col, settled, rt, rb }) => {
        const s = side === "ours" ? scrolls[0] : scrolls[2];
        const lt = c[side][0] * ROW - s;
        const lb = Math.max(c[side][1] * ROW - s, lt + 2);
        if (Math.max(lb, rb) < -10 || Math.min(lt, rt) > bodyH + 10) return null;
        // (left gutter: side on the left, result on the right; right gutter: the other way round)
        const [a0, a1, b0, b1] = side === "ours" ? [lt, lb, rt, rb] : [rt, rb, lt, lb];
        const d = `M0,${a0} C${w / 2},${a0} ${w / 2},${b0} ${w},${b0} L${w},${b1} C${w / 2},${b1} ${w / 2},${a1} 0,${a1} Z`;
        const strong = c.kind === "conflict" && !settled;
        return <path key={`${c.id}${side}`} d={d} data-testid="merge-band" data-kind={c.kind} data-side={side} style={{ fill: tint(col, strong ? 24 : 12), stroke: tint(col, strong ? 70 : 35), strokeWidth: c.id === cur ? 2 : 1 }} />;
      });
  /** the buttons of a block in the gutter next to a side: » / « take it, × drops it */
  const sideButtons = (side: Side) =>
    bands
      .filter(({ c }) => c.s[side] !== "none" && c.kind !== "same")
      .map(({ c }) => {
        const s = side === "ours" ? scrolls[0] : scrolls[2];
        const y = c[side][0] * ROW - s;
        if (y < -ROW || y > bodyH) return null;
        const st = c.s[side];
        const other: Side = side === "ours" ? "theirs" : "ours";
        const append = !c.manual && c.s[other] === "applied" && st !== "applied";
        const who = side === "ours" ? t("我的") : t("他们的");
        const Arrow = side === "ours" ? "»" : "«";
        return (
          <div key={`${c.id}${side}`} className={`absolute flex gap-0.5 ${side === "ours" ? "left-1" : "right-1 flex-row-reverse"}`} style={{ top: y + 1 }} data-testid="merge-actions" data-chunk={c.id} data-side={side}>
            {st === "applied" ? (
              <button type="button" data-testid="merge-undo" aria-label={t("撤销{who}的这一处", { who })} data-tip={t("撤销：把{who}的这一处从结果里去掉", { who })} onClick={() => act("ignore", c.id, side)} className="flex h-[18px] w-[18px] items-center justify-center rounded border border-line bg-panel text-ok hover:bg-sel">
                <Check size={12} />
              </button>
            ) : (
              <>
                <button type="button" data-testid="merge-accept" aria-label={t("{p0}{who}的这一处", { p0: append ? t("追加") : t("接受"), who })} data-tip={t("{p0}{who}的这一处（Alt+{p2}）", { p0: append ? t("追加") : t("接受"), who, p2: side === "ours" ? "←" : "→" })} onClick={() => act("accept", c.id, side)} className="flex h-[18px] min-w-[18px] items-center justify-center rounded border border-line bg-panel px-0.5 text-[12px] font-semibold leading-none hover:bg-sel">
                  {append ? "+" : ""}
                  {Arrow}
                </button>
                {st === "pending" && (
                  <button type="button" data-testid="merge-ignore" aria-label={t("忽略{who}的这一处", { who })} data-tip={t("忽略{who}的这一处（Alt+Shift+{p1}）", { who, p1: side === "ours" ? "←" : "→" })} onClick={() => act("ignore", c.id, side)} className="flex h-[18px] w-[18px] items-center justify-center rounded border border-line bg-panel text-muted hover:bg-sel hover:text-fg">
                    <X size={11} />
                  </button>
                )}
              </>
            )}
          </div>
        );
      });

  const resultHighlights = bands.map(({ c, col, settled }) => {
    const empty = c.result[0] === c.result[1];
    return (
      <div
        key={c.id}
        data-testid="merge-result-block"
        data-chunk={c.id}
        data-kind={c.kind}
        data-settled={settled}
        data-cur={c.id === cur}
        style={{ position: "absolute", left: 0, right: 0, top: c.result[0] * ROW, height: empty ? 2 : (c.result[1] - c.result[0]) * ROW, background: tint(col, empty ? 60 : strength(c, settled) + (c.id === cur ? 10 : 0)), borderTop: c.id === cur ? `1px solid ${tint(col, 60)}` : undefined, borderBottom: c.id === cur ? `1px solid ${tint(col, 60)}` : undefined }}
      />
    );
  });

  const gutter = (side: Side) => (
    <div className="relative shrink-0 overflow-hidden border-x border-line bg-panel2" style={{ width: GUTTER }} data-testid={`merge-gutter-${side}`} aria-hidden={false}>
      <svg width={GUTTER} height={bodyH} className="absolute inset-0" aria-hidden>
        {sideBand(side, GUTTER)}
      </svg>
      {sideButtons(side)}
    </div>
  );

  const label = (text: string, sub: string, side?: Side) => (
    <div className="flex h-[26px] min-w-0 flex-1 items-center gap-2 border-b border-line bg-panel2 px-3 text-[12px]" data-testid={side ? `merge-head-${side}` : "merge-head-result"}>
      <span className="shrink-0 ">{text}</span>
      <span className="min-w-0 truncate font-mono text-[12px] text-muted" title={sub}>
        {sub}
      </span>
    </div>
  );

  return (
    <div ref={root} tabIndex={-1} className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel outline-none" data-testid="git-merge" data-mode={wide ? "three" : "two"} onKeyDown={onKey}>
      {head}
      <div className="flex shrink-0">
        {showLeft && label(t("我的"), names.ours, "ours")}
        {showLeft && <div style={{ width: GUTTER }} className="shrink-0 border-b border-x border-line bg-panel2" />}
        {label(t("结果"), t("可以直接编辑"))}
        {showRight && <div style={{ width: GUTTER }} className="shrink-0 border-b border-x border-line bg-panel2" />}
        {showRight && label(t("他们的"), names.theirs, "theirs")}
      </div>
      <div ref={body} className="flex min-h-0 flex-1">
        {showLeft && <SidePane file={file} lines={docs.ours} chunks={ms.chunks} side="ours" settledOf={settledOf} cur={cur} scroller={left} onScroll={(e) => follow(0, e.currentTarget.scrollTop)} label={t("我的")} name={names.ours} />}
        {showLeft && gutter("ours")}
        <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden bg-panel" data-testid="merge-result-wrap">
          <div style={{ position: "absolute", left: 0, right: 0, top: 0, transform: `translateY(${-scrolls[1]}px)`, height: ms.lines.length * ROW }} aria-hidden>
            {resultHighlights}
          </div>
          {resHl.lines && resHl.lines.length === ms.lines.length && (
            <div aria-hidden className="pointer-events-none absolute inset-y-0 right-0 overflow-hidden" style={{ left: numW }}>
              <div style={{ position: "absolute", left: 0, top: 0, transform: `translate(${-resultScrollLeft}px, ${-scrolls[1]}px)`, paddingLeft: 8 }} data-testid="merge-result-syn" className="whitespace-pre font-mono text-[12px] leading-[20px] [tab-size:4]">
                {resHl.lines.map((r, i) => (
                  <div key={i} style={{ height: ROW }}>
                    <SynText text={ms.lines[i] ?? ""} runs={r} />
                  </div>
                ))}
              </div>
            </div>
          )}
          <div aria-hidden className="pointer-events-none absolute inset-y-0 left-0 select-none overflow-hidden border-r border-line bg-panel text-right font-mono text-[12px] leading-[20px] text-faint" style={{ width: numW }}>
            <div style={{ transform: `translateY(${-scrolls[1]}px)` }}>
              {ms.lines.map((_, i) => (
                <div key={i} className="pr-2" style={{ height: ROW }}>
                  {i + 1}
                </div>
              ))}
            </div>
          </div>
          <textarea
            ref={area}
            data-testid="merge-result"
            aria-label={t("合并结果（可以编辑）")}
            value={textOf(ms)}
            spellCheck={false}
            wrap="off"
            onChange={(e) => change(edit(ms, e.target.value))}
            onScroll={(e) => {
              setResultScrollLeft(e.currentTarget.scrollLeft);
              follow(1, e.currentTarget.scrollTop);
            }}
            style={{ paddingLeft: numW + 8, height: "100%" }}
            className={`absolute inset-0 block w-full resize-none border-0 bg-transparent py-0 pr-2 font-mono text-[12px] leading-[20px] outline-none [tab-size:4] ${synOn ? "text-transparent caret-[var(--text)]" : "text-fg"}`}
          />
        </div>
        {showRight && gutter("theirs")}
        {showRight && <SidePane file={file} lines={docs.theirs} chunks={ms.chunks} side="theirs" settledOf={settledOf} cur={cur} scroller={right} onScroll={(e) => follow(2, e.currentTarget.scrollTop)} label={t("他们的")} name={names.theirs} />}
      </div>
      <div className="flex h-[22px] shrink-0 items-center gap-3 border-t border-line bg-panel2 px-3 text-[12px] text-faint" data-testid="merge-footer">
        <span>{tr("共 {chunksCount} 处更改，{n} 处冲突", { chunksCount: ms.chunks.length, n: ms.chunks.filter((c) => c.kind === "conflict").length })}</span>
        <span className="min-w-0 flex-1 truncate">{t("F7 / Shift+F7 切换冲突 · Alt+←/→ 接受我的 / 他们的 · Alt+Shift+←/→ 忽略 · Ctrl+Enter 应用")}</span>
        {ms.chunks.some((c) => c.manual) && (
          <button type="button" className="inline-flex items-center gap-1 text-muted hover:text-fg" data-testid="merge-reset-cur" onClick={() => cur != null && change(resetChunk(ms, cur))} disabled={cur == null} data-tip={t("把当前这一处恢复成基础版本")}>
            <RotateCcw size={11} /> {t("重置当前")}
          </button>
        )}
      </div>
    </div>
  );
}
