import { ChevronDown, Ellipsis } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { buildRows, computeDiff, revertBlock, stats, textSig, type Cell, type DiffModel, type Row } from "../lib/diffmodel";
import { blocksOn, fmtBytes, setBlock, splitPath, type Selection } from "../lib/gitchanges";
import { ask, useGitUi } from "../lib/gitstore";
import { useHighlight } from "../lib/highlight";
import { lineText, overlay, type HlLine } from "../lib/highlightcore";
import { t } from "../lib/i18n";
import { useStore } from "../lib/store";
import type { GitFileDiff } from "../lib/types";
import { MenuButton, type MenuItem } from "./Menu";

export interface CardFile {
  path: string;
  from: string | null;
  /** only some of its places can be taken into the commit */
  parts: boolean;
  load: () => Promise<GitFileDiff>;
  menu?: () => MenuItem[];
  /** a few words in place of the lines (a conflict) */
  note?: { text: string; button: string; go: () => void };
}
interface Pick {
  sel: Selection;
  onSel: (s: Selection) => void;
  /** a place was undone: the files have changed */
  onChanged: () => void;
  onOpen: (path: string) => void;
}

/** more lines than this are not drawn at once; the file can be looked at alone */
const MANY = 1500;
const IMPORT = /^\s*(?:import\b|export\s+(?:\*|\{[^}]*\})\s+from\b|from\s+\S+\s+import\b|#\s*include\b|using\s+[\w.=\s]+;|use\s+[\w:{}*,\s]+;|require(?:_once)?\s*\(?["'])/;

/** All changed files one below the other, each with its changes; what is not looked at yet is not read yet. */
export function GitCards({ projectId, path, files, reloadKey, pick, focus }: { projectId: string; path: string; files: CardFile[]; reloadKey: string; pick?: Pick; focus: { path: string; n: number } | null }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focus) return;
    const el = box.current?.querySelector<HTMLElement>(`[data-card="${CSS.escape(focus.path)}"]`);
    el?.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }, [focus]);
  return (
    <div className="cards" ref={box} data-testid="git-cards" tabIndex={-1}>
      {files.map((f) => (
        <Card key={`${f.path}\n${f.from ?? ""}`} projectId={projectId} root={path} f={f} reloadKey={reloadKey} pick={pick} />
      ))}
    </div>
  );
}

function Card({ projectId, root, f, reloadKey, pick }: { projectId: string; root: string; f: CardFile; reloadKey: string; pick?: Pick }) {
  const { diffMode, ignoreWs, wrap, words, whole, noImports } = useGitUi();
  const notify = useStore((s) => s.notify);
  const [near, setNear] = useState(false);
  const [folded, setFolded] = useState(false);
  const [data, setData] = useState<GitFileDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState<Set<number>>(new Set());
  const [all, setAll] = useState(false);
  const box = useRef<HTMLElement>(null);
  const seq = useRef(0);
  const load = useRef(f.load);
  load.current = f.load;
  useEffect(() => {
    const o = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && setNear(true), { rootMargin: "800px" });
    o.observe(box.current!);
    return () => o.disconnect();
  }, []);
  useEffect(() => {
    if (!near || f.note) return;
    const my = ++seq.current;
    load.current().then(
      (d) => my === seq.current && (setData(d), setError(null)),
      (e) => my === seq.current && setError(String(e instanceof Error ? e.message : e)),
    );
  }, [near, reloadKey, f.path, f.note]);

  const text = !!data && !data.binary && !data.too_large && !data.note;
  const exact = useMemo(() => (data && text ? computeDiff(data.old_text, data.new_text) : null), [data, text]);
  const model: DiffModel | null = useMemo(() => (ignoreWs && data && text ? computeDiff(data.old_text, data.new_text, { ignoreWs: true }) : exact), [ignoreWs, data, text, exact]);
  const rows = useMemo(() => (model ? buildRows(model, diffMode, opened, whole ? 1e9 : undefined) : []), [model, diffMode, opened, whole]);
  const hlOld = useHighlight(data && text ? data.old_text : null, f.from ?? f.path);
  const hlNew = useHighlight(data && text ? data.new_text : null, f.path);
  const st = model ? stats(model) : null;
  const sig = data && text ? textSig(data.old_text, data.new_text) : "";
  const ids = useMemo(() => exact?.blocks.map((b) => b.id) ?? [], [exact]);
  const parts = !!pick && f.parts && !ignoreWs && !!exact && !data?.eol_changed && ids.length > 0;
  const on = parts ? blocksOn(pick.sel, f.path, ids, sig) : null;
  const undo = useCallback(
    async (id: number) => {
      if (!exact || !data || !pick) return;
      if (!(await ask({ title: t("撤回这一处？"), body: t("{path} 里的这一处会变回最近一次提交的样子。", { path: f.path }), confirmLabel: t("撤回"), danger: true }))) return;
      try {
        const o = await api.gitWriteFile(projectId, root, f.path, revertBlock(exact, id), data.new_text);
        if (o.status === "changed") notify(t("{name} 刚刚被别的程序改过，这一块没有还原。差异已经刷新，请再看一遍", { name: splitPath(f.path).name }), "error");
      } catch (e) {
        notify(String(e instanceof Error ? e.message : e), "error");
      }
      pick.onChanged();
    },
    [exact, data, pick, projectId, root, f.path, notify],
  );

  // the lines of a place, with what stands around it: a new part begins at every change
  const isImport = (r: Row) => r.type !== "fold" && [r.l, r.r].every((c) => !c || !c.text.trim() || IMPORT.test(c.text)) && [r.l, r.r].some((c) => c && c.text.trim());
  const shown = noImports ? rows.filter((r) => !isImport(r)) : rows;
  const cut = !all && shown.length > MANY ? shown.slice(0, MANY) : shown;
  const { dir, name } = splitPath(f.path);
  const empty = data && text && model && !model.blocks.length;
  return (
    <section ref={box} className="cd" data-card={f.path} data-folded={folded || undefined} data-testid="git-card">
      <header onClick={(e) => !(e.target as Element).closest("button, a, input") && setFolded(!folded)}>
        <button type="button" className="cvb" aria-expanded={!folded} aria-label={folded ? t("展开") : t("收起")} onClick={() => setFolded(!folded)}>
          <ChevronDown />
        </button>
        <b data-tip={f.path}>{name}</b>
        <span>{f.from ? `← ${f.from}` : dir}</span>
        <i />
        {st && st.added > 0 && <em className="p1">+{st.added}</em>}
        {st && st.removed > 0 && <em className="m1">−{st.removed}</em>}
        {f.menu && (
          <MenuButton items={f.menu()} label={t("更多")} className="ib">
            <Ellipsis />
          </MenuButton>
        )}
      </header>
      {!folded && (
        <div className="bd" data-wrap={wrap || undefined} data-words={words || undefined} data-mode={diffMode}>
          {f.note ? (
            <p className="said">
              {f.note.text}
              <button type="button" className="pill" data-main onClick={f.note.go}>
                {f.note.button}
              </button>
            </p>
          ) : error ? (
            <p className="said bad">{error}</p>
          ) : !data ? (
            <p className="said wait" aria-busy="true" />
          ) : data.note ? (
            <p className="said">{data.note}</p>
          ) : data.binary ? (
            <p className="said">{t("不是文字的文件，{a} → {b}", { a: data.old_exists ? fmtBytes(data.old_size) : t("没有"), b: data.new_exists ? fmtBytes(data.new_size) : t("没有") })}</p>
          ) : data.too_large || !model ? (
            <p className="said">
              {t("改动太多，这里不画出来")}
              {pick && (
                <button type="button" className="pill" onClick={() => pick.onOpen(f.path)}>
                  {t("单独打开")}
                </button>
              )}
            </p>
          ) : empty ? (
            <p className="said">{data.eol_changed ? t("只有换行符变了") : ignoreWs ? t("只有空白变了") : t("内容没有变")}</p>
          ) : (
            <>
              {placesOf(cut).map((g) => {
                const lines = g.rows.map((r, i) => <Line key={g.at + i} r={r} side={diffMode === "side"} l={hlOld.lines} n={hlNew.lines} onUnfold={(id) => setOpened(new Set(opened).add(id))} />);
                if (g.block == null || !pick) return lines;
                const block = g.block;
                const first = g.rows[0] as Extract<Row, { type: "chg" }>;
                const taken = !on || on.has(block);
                return (
                  <Place
                    key={`b${block}`}
                    taken={taken}
                    onTake={parts ? (v) => pick.onSel(setBlock(pick.sel, f.path, block, v, ids, sig)) : undefined}
                    onUndo={f.parts && !ignoreWs ? () => void undo(block) : undefined}
                    onOpen={() => void api.openFileAt(`${root}/${f.path}`, first.r?.no ?? first.l?.no ?? 1)}
                  >
                    {lines}
                  </Place>
                );
              })}
              {cut.length < shown.length && (
                <p className="said">
                  <button type="button" className="pill" onClick={() => setAll(true)}>
                    {t("再显示 {n} 行", { n: shown.length - cut.length })}
                  </button>
                </p>
              )}
              {!cut.some((r) => r.type === "chg") && noImports && <p className="said">{t("只改了 import")}</p>}
            </>
          )}
        </div>
      )}
    </section>
  );
}

/** The lines in parts: every changed place with its lines, and what stands between them. */
function placesOf(rows: Row[]): { at: number; block: number | null; rows: Row[] }[] {
  const out: { at: number; block: number | null; rows: Row[] }[] = [];
  rows.forEach((r, i) => {
    const block = r.type === "chg" ? r.block : null;
    const last = out[out.length - 1];
    if (last && last.block === block) last.rows.push(r);
    else out.push({ at: i, block, rows: [r] });
  });
  return out;
}

/**
 * One changed place. The mark at its left says that it goes into the commit; a press on it, or on the line numbers, takes it out (as in
 * GitHub Desktop). What else can be done with it comes with the pointer, over its first line, so that the code is not cut into pieces.
 */
function Place({ taken, onTake, onUndo, onOpen, children }: { taken: boolean; onTake?: (v: boolean) => void; onUndo?: () => void; onOpen: () => void; children: React.ReactNode }) {
  return (
    <div className="hk" data-testid="git-place" data-off={!taken || undefined} data-parts={onTake ? "" : undefined} onClick={onTake && ((e) => (e.target as Element).closest("i") && onTake(!taken))}>
      <div className="hkb">
        <span>
          {!taken && <em>{t("这次不提交")}</em>}
          {onTake && (
            <button type="button" data-back={!taken || undefined} data-testid="place-toggle" onClick={() => onTake(!taken)}>
              {taken ? t("不提交这一处") : t("加回来")}
            </button>
          )}
          {onUndo && (
            <button type="button" data-testid="place-undo" onClick={onUndo}>
              {t("撤回")}
            </button>
          )}
          <button type="button" data-testid="place-open" onClick={onOpen}>
            {t("打开文件")}
          </button>
        </span>
      </div>
      {onTake && <button type="button" className="mk" role="checkbox" aria-checked={taken} aria-label={t("提交这一处")} data-tip={taken ? t("会提交，点一下就不提交") : t("不会提交，点一下加回来")} data-testid="place-check" onClick={() => onTake(!taken)} />}
      {children}
    </div>
  );
}

function Words({ c, tone, hl }: { c: Cell; tone: string; hl: HlLine[] | null }) {
  const line = hl?.[c.no - 1];
  const pieces = line && lineText(line) === c.text ? overlay(line, c.segs) : null;
  const cls = tone === "add" ? "dw-add" : "dw-del";
  if (pieces) return pieces.map((s, i) => <span key={i} className={`${s.cls ? `syn-${s.cls}` : ""} ${s.changed ? cls : ""}`.trim() || undefined}>{s.text}</span>);
  return c.segs ? c.segs.map((s, i) => <span key={i} className={s.changed ? cls : undefined}>{s.text}</span>) : c.text;
}

function Line({ r, side, l, n, onUnfold }: { r: Row; side: boolean; l: HlLine[] | null; n: HlLine[] | null; onUnfold: (id: number) => void }) {
  if (r.type === "fold")
    return (
      <button type="button" className="fd" onClick={() => onUnfold(r.id)}>
        {t("展开 {n} 行没有改的", { n: r.hidden })}
      </button>
    );
  const chg = r.type === "chg";
  if (side)
    return (
      <div className="ln2">
        <div data-t={chg ? (r.l ? "del" : "none") : undefined}>
          <i>{r.l?.no}</i>
          <u>{r.l && <Words c={r.l} tone="del" hl={l} />}</u>
        </div>
        <div data-t={chg ? (r.r ? "add" : "none") : undefined}>
          <i>{r.r?.no}</i>
          <u>{r.r && <Words c={r.r} tone="add" hl={n} />}</u>
        </div>
      </div>
    );
  const c = r.r ?? r.l!;
  const t0 = chg ? (r.r ? "add" : "del") : undefined;
  return (
    <div className="ln1" data-t={t0}>
      <i>{r.l?.no}</i>
      <i>{r.r?.no}</i>
      <s>{t0 === "add" ? "+" : t0 === "del" ? "−" : ""}</s>
      <u>
        <Words c={c} tone={t0 ?? ""} hl={r.r ? n : l} />
      </u>
    </div>
  );
}
