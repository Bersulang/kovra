import { GripVertical, Info, RotateCcw, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { runRebase } from "../lib/gitadvanced";
import { formatCommitDate, formatCommitFull } from "../lib/gitgraph";
import { ACTIONS, actionWhy, firstProblem, groupText as nextText, initialRows, isChanged, keyAction, messageOf, moveRow, moveTo, preview, previewText, problems, pushedWarning, setAction, squashGroups, type GroupText, type Row } from "../lib/gitrebase";
import type { GitDialog } from "../lib/gitstore";
import { useStore } from "../lib/store";
import type { GitRebaseAction, GitRebasePlan } from "../lib/types";
import { Button } from "./Button";
import { Err } from "./GitFormParts";
import { Modal, Select, Skeleton } from "./ui";
import { colon, sep, t, tr } from "../lib/i18n";

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);
const TONE: Record<GitRebaseAction, string> = { pick: "", reword: "text-pine", edit: "text-warn", squash: "text-ext", fixup: "text-ext", drop: "text-err" };

/**
 * 从这里开始交互式变基: the commits from the chosen one to HEAD, oldest first like the todo list of git.
 * Drag the grip or Alt+↑/↓ to reorder, P / R / S / F / D (or the drop-down) to set the action, reword in place, squash asks for the message.
 */
export function GitRebaseDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "rebase" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const [plan, setPlan] = useState<GitRebasePlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [step, setStep] = useState<"list" | "squash">("list");
  const [groupText, setGroupText] = useState<Record<string, GroupText>>({});
  /** the commits go onto another commit than the one they are on (`onto`): a rebase also when no row is changed */
  const [moves, setMoves] = useState(false);
  const [busy, setBusy] = useState(false);
  const [drag, setDrag] = useState<{ from: number; over: number } | null>(null);
  const [focusHash, setFocusHash] = useState<string | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const now = useMemo(() => Date.now(), []);

  useEffect(() => {
    let alive = true;
    (d.onto && d.upstream ? api.gitRebasePlanRange(pid, d.path, d.upstream, d.onto) : api.gitRebasePlan(pid, d.path, d.hash))
      .then((p) => {
        if (!alive) return;
        setPlan(p);
        setRows(initialRows(p));
        if (!p.onto) return;
        void api.gitResolveRef(pid, d.path, p.onto).then(
          (r) => alive && setMoves(!r.hash || !p.base?.startsWith(r.hash)),
          () => alive && setMoves(true),
        );
      })
      .catch((e) => alive && setError(msg(e)));
    return () => {
      alive = false;
    };
  }, [pid, d.path, d.hash, d.onto, d.upstream]);

  useEffect(() => {
    if (!focusHash) return;
    list.current?.querySelector<HTMLElement>(`[data-hash="${focusHash}"]`)?.focus({ preventScroll: false });
    setFocusHash(null);
  }, [focusHash, rows]);
  useEffect(() => {
    if (plan) setTimeout(() => list.current?.querySelector<HTMLElement>("li")?.focus({ preventScroll: true }), 0);
  }, [plan]);

  const probs = useMemo(() => problems(rows), [rows]);
  const problem = firstProblem(rows);
  const edited = plan ? isChanged(rows, plan.commits) : false;
  const changed = edited || moves;
  const pv = plan ? preview(rows, plan.commits) : null;
  const sg = useMemo(() => squashGroups(rows), [rows]);
  const warn = plan ? pushedWarning(plan) : null;

  const set = (i: number, a: GitRebaseAction) => setRows((r) => setAction(r, i, a));
  const editText = (i: number, text: string) => setRows((r) => r.map((x, k) => (k === i ? { ...x, text: text } : x)));
  const move = (i: number, dir: 1 | -1) => {
    setRows((r) => moveRow(r, i, dir));
    setFocusHash(rows[i]?.c.hash ?? null);
  };

  const onRowKey = (e: React.KeyboardEvent<HTMLLIElement>, i: number) => {
    if (e.target !== e.currentTarget || e.nativeEvent.isComposing) return;
    const li = e.currentTarget;
    if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      move(i, e.key === "ArrowUp" ? -1 : 1);
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      (e.key === "ArrowUp" ? li.previousElementSibling : li.nextElementSibling)?.dispatchEvent(new Event("focusrow"));
      ((e.key === "ArrowUp" ? li.previousElementSibling : li.nextElementSibling) as HTMLElement | null)?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      const items = li.parentElement?.querySelectorAll<HTMLElement>(":scope > li");
      if (items?.length) items[e.key === "Home" ? 0 : items.length - 1].focus();
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      const a = keyAction(e.key);
      if (a) {
        e.preventDefault();
        const why = actionWhy(rows, i, a);
        if (why) useStore.getState().notify(why, "error");
        else set(i, a);
        if (a === "reword" && !why) setTimeout(() => li.querySelector<HTMLTextAreaElement>("textarea")?.focus(), 0);
      }
    }
  };

  // ---- dragging by the grip (pointer events, so that it works the same with a mouse or a pen) ----
  const startDrag = (e: React.PointerEvent, from: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = list.current;
    if (!el) return;
    setDrag({ from, over: from });
    const at = (y: number) => {
      const items = [...el.querySelectorAll<HTMLElement>(":scope > li")];
      const i = items.findIndex((li) => {
        const r = li.getBoundingClientRect();
        return y < r.bottom;
      });
      return i < 0 ? items.length - 1 : i;
    };
    let over = from;
    const mv = (ev: PointerEvent) => {
      over = at(ev.clientY);
      setDrag({ from, over });
    };
    const up = () => {
      window.removeEventListener("pointermove", mv);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      setDrag(null);
      if (over !== from) {
        setRows((r) => moveTo(r, from, over));
        setFocusHash(rows[from]?.c.hash ?? null);
      }
    };
    window.addEventListener("pointermove", mv);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  const go = async () => {
    if (!plan || busy || problem || !changed) return;
    if (step === "list" && sg.length) {
      setGroupText(Object.fromEntries(sg.map((g) => [rows[g.head].c.hash, nextText(rows, g, groupText[rows[g.head].c.hash])])));
      setStep("squash");
      return;
    }
    setBusy(true);
    onClose();
    await runRebase(d.path, plan, rows, step === "squash" ? Object.fromEntries(Object.entries(groupText).map(([h, x]) => [h, x.text])) : {});
  };
  const squashEmpty = step === "squash" && sg.some((g) => !(groupText[rows[g.head].c.hash]?.text ?? "").trim());

  const footer = (
    <>
      {step === "list" ? (
        <>
          <Button data-testid="rebase-reset" disabled={!edited} why={!edited ? t("列表还是原来的样子") : undefined} onClick={() => setRows(plan ? initialRows(plan) : [])}>
            <RotateCcw size={14} /> {t("重置")}
          </Button>
          <span className="min-w-0 flex-1 truncate text-[12px] text-muted" data-testid="rebase-preview" aria-live="polite">
            {pv ? (edited ? previewText(pv) : moves ? t("{before} 个提交会接到 {onto} 后面", { before: pv.before, onto: plan?.onto }) : t("{before} 个提交，还没有更改", { before: pv.before })) : ""}
          </span>
        </>
      ) : (
        <>
          <Button data-testid="rebase-back" onClick={() => setStep("list")}>
            {t("返回")}
          </Button>
          <span className="min-w-0 flex-1 truncate text-[12px] text-muted">{t("合并后的消息：改完点「开始变基」")}</span>
        </>
      )}
      <Button onClick={onClose}>{t("取消")}</Button>
      <Button variant="primary" data-primary data-testid="rebase-start" busy={busy} disabled={!plan || !!problem || !changed || squashEmpty} why={!plan ? undefined : (problem ?? (!changed ? t("没有任何更改：顺序和动作都和现在一样") : squashEmpty ? t("消息不能是空的") : undefined)) || undefined} onClick={() => void go()}>
        {step === "list" && sg.length ? t("下一步：合并后的消息") : t("开始变基")}
      </Button>
    </>
  );

  return (
    <Modal title={t("交互式变基{p0}", { p0: plan?.branch ? `${colon()}${plan.branch}` : plan ? `${colon()}HEAD` : "" })} width={920} onClose={onClose} footer={footer}>
      {error ? (
        <div className="p-5" data-testid="rebase-error">
          <Err>{error}</Err>
        </div>
      ) : !plan ? (
        <div className="space-y-2 p-5" aria-busy data-testid="rebase-skeleton">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-7 w-full" />
          ))}
        </div>
      ) : step === "squash" ? (
        <div className="space-y-4 px-5 py-4" data-testid="rebase-squash">
          <p className="m-0 text-[13px] text-muted">{t("下面的提交会合并成一个，消息已按顺序拼好，可以直接改。")}</p>
          {sg.map((g, n) => {
            const h = rows[g.head].c.hash;
            return (
              <div key={h}>
                <label className="mb-1 flex items-center gap-2 text-[13px] " htmlFor={`rb-sq-${n}`}>
                  <span className="font-mono text-[12px] text-faint">{rows[g.head].c.short}</span>
                  <span className="min-w-0 truncate">{tr("合并 {p0} 个提交", { p0: g.members.length + 1 })}</span>
                </label>
                <textarea
                  id={`rb-sq-${n}`}
                  data-testid="rebase-squash-input"
                  rows={8}
                  autoFocus={n === 0}
                  value={groupText[h]?.text ?? ""}
                  spellCheck={false}
                  onChange={(e) => setGroupText((prev) => ({ ...prev, [h]: { ...prev[h], text: e.target.value } }))}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !squashEmpty) (e.preventDefault(), void go());
                  }}
                  className="w-full resize-y rounded-lg border border-line2 bg-panel px-3 py-2 font-mono text-[13px] leading-[1.5] outline-none focus:border-pine"
                />
              </div>
            );
          })}
        </div>
      ) : (
        <div className="flex flex-col" data-testid="rebase-list-box">
          {warn && (
            <div className="flex items-start gap-2 border-b border-line bg-[var(--warn-bg,var(--panel2))] px-5 py-2 text-[13px]" data-testid="rebase-pushed" role="status">
              <TriangleAlert size={14} className="mt-0.5 shrink-0 text-warn" />
              <span>{warn}</span>
            </div>
          )}
          {plan.dirty && (
            <div className="flex items-start gap-2 border-b border-line px-5 py-2 text-[13px] text-muted" data-testid="rebase-dirty">
              <Info size={14} className="mt-0.5 shrink-0" />
              <span>{t("有未提交的更改：变基时会先储藏它们，完成后恢复。")}</span>
            </div>
          )}
          <div className="flex items-center gap-3 border-b border-line bg-panel2 px-5 py-1.5 text-[12px] text-muted">
            <span className="w-4" />
            <span className="w-[104px] shrink-0">{t("动作")}</span>
            <span className="w-[56px] shrink-0">{t("提交")}</span>
            <span className="min-w-0 flex-1">{t("消息（最旧的在上，和 git 的列表一样）")}</span>
            <span className="w-[84px] shrink-0">{t("作者")}</span>
            <span className="w-[84px] shrink-0 text-right">{t("时间")}</span>
          </div>
          <ul ref={list} role="list" aria-label={t("要变基的提交")} data-testid="rebase-list" className="m-0 list-none p-0">
            {rows.map((r, i) => {
              const bad = probs[i];
              const target = drag && drag.over === i && drag.from !== i;
              return (
                <li
                  key={r.c.hash}
                  tabIndex={i === 0 ? 0 : -1}
                  data-testid="rebase-row"
                  data-hash={r.c.hash}
                  data-action={r.action}
                  data-index={i}
                  aria-label={`${r.c.short} ${r.c.subject}${sep()}${r.action}`}
                  onKeyDown={(e) => onRowKey(e, i)}
                  onFocus={(e) => e.currentTarget.parentElement?.querySelectorAll<HTMLElement>(":scope > li").forEach((x) => (x.tabIndex = x === e.currentTarget ? 0 : -1))}
                  className={`relative border-b border-line px-5 py-1 outline-none focus-visible:bg-sel focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-pine ${drag?.from === i ? "opacity-50" : ""} ${r.action === "drop" ? "bg-[var(--idle-bg)]" : ""}`}
                  style={target ? { boxShadow: `inset 0 ${drag!.over > drag!.from ? "-" : ""}2px 0 var(--accent)` } : undefined}
                >
                  <div className="flex items-center gap-3">
                    <span role="button" aria-label={t("拖动调整顺序")} data-tip={t("拖动调整顺序（Alt+↑ / Alt+↓）")} data-testid="rebase-grip" onPointerDown={(e) => startDrag(e, i)} className="flex h-6 w-4 shrink-0 cursor-grab touch-none items-center justify-center text-faint hover:text-fg active:cursor-grabbing">
                      <GripVertical size={14} />
                    </span>
                    <div className="w-[104px] shrink-0" data-testid="rebase-action-box">
                      <Select
                        aria-label={t("{short} 的动作", { short: r.c.short })}
                        value={r.action}
                        onChange={(v) => set(i, v as GitRebaseAction)}
                        mono
                        searchable={false}
                        className={`!h-7 ${TONE[r.action]}`}
                        options={ACTIONS.map((a) => {
                          const why = actionWhy(rows, i, a.id);
                          return { value: a.id, label: a.label, hint: why ? t("不可用") : `${a.id} · ${a.key}`, disabled: !!why, text: `${a.label} ${a.id}` };
                        })}
                      />
                    </div>
                    <span className="w-[56px] shrink-0 font-mono text-[12px] text-faint">{r.c.short}</span>
                    <span className={`min-w-0 flex-1 truncate text-[13px] ${r.action === "drop" ? "text-faint line-through" : ""}`} title={`${r.c.message}\n\n${r.c.email} · ${formatCommitFull(r.c.time)}`}>
                      {r.action === "reword" ? (r.text ?? r.c.message).split("\n")[0] : r.c.subject}
                      {r.c.pushed && (
                        <span className="ml-2 rounded border border-line px-1 text-[11px] text-muted" data-tip={t("这个提交已经推送")}>
                          {t("已推送")}
                        </span>
                      )}
                    </span>
                    <span className="w-[84px] shrink-0 truncate text-[12px] text-muted">{r.c.author}</span>
                    <span className="w-[84px] shrink-0 text-right text-[12px] tabular-nums text-faint">{formatCommitDate(r.c.time, now)}</span>
                  </div>
                  {bad && (
                    <div className="ml-[28px] mt-0.5 text-[12px] text-err" role="alert" data-testid="rebase-row-problem">
                      {bad}
                    </div>
                  )}
                  {r.action === "reword" && (
                    <div className="py-1 pl-[28px]">
                      <textarea
                        aria-label={t("{short} 的新消息", { short: r.c.short })}
                        data-testid="rebase-reword-input"
                        rows={Math.min(8, Math.max(3, messageOf(r).split("\n").length))}
                        value={messageOf(r)}
                        spellCheck={false}
                        onChange={(e) => editText(i, e.target.value)}
                        onKeyDown={(e) => {
                          // (letters typed here are the message, not the keys of the row)
                          e.stopPropagation();
                        }}
                        className="w-full resize-y rounded-md border border-line2 bg-panel px-2.5 py-1.5 font-mono text-[12px] leading-[1.5] outline-none focus:border-pine"
                      />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          <p className="m-0 px-5 py-2.5 text-[12px] text-faint">
            {t("焦点在一行上时：P 保留 · R 改消息 · E 停下来修改 · S 合并 · F 合并并丢掉消息 · D 删除 · Alt+↑/↓ 调整顺序。edit：变基停在那个提交上，改完在页顶的状态条里继续。")}
          </p>
        </div>
      )}
    </Modal>
  );
}
