import { TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { actorOf, extKey, isAi, killQuestion, shortCmd } from "../lib/external";
import { displayName } from "../lib/status";
import { useStore } from "../lib/store";
import type { ExternalBlock, ExternalProc, KillItem, SourceKind, TreeProc } from "../lib/types";
import { Button } from "./Button";
import { anchorOf, Popup, type Anchor } from "./popup";
import { Modal } from "./ui";
import { colon, paren, sep, t, tr } from "../lib/i18n";

/** What a "结束" asks about: a listed process, or the holder a port lookup found (`unrelated`: it has nothing to do with the project). */
export interface KillTarget {
  pid: number;
  created_at: number;
  name: string;
  tree: TreeProc[];
  source_kind: SourceKind;
  source: string;
  unrelated?: boolean;
}

export const killTargetOf = (p: ExternalProc): KillTarget => ({ pid: p.pid, created_at: p.created_at, name: p.name, tree: p.tree, source_kind: p.source_kind, source: p.source });

/** The red button of a question. */
export const DANGER = "!border-[var(--bad)] !bg-[var(--bad)] !text-[var(--on-accent)] hover:!opacity-90 disabled:hover:!bg-[var(--bad)]";

/** The processes that did not end, one line each (a reason in words: 「无权限（需要以管理员身份运行 Kovra）」). */
export function KillFailures({ items }: { items: KillItem[] }) {
  return (
    <ul className="m-0 list-none space-y-1 p-0 text-[12px]" data-testid="kill-failures">
      {items.map((i) => (
        <li key={i.pid} className="flex gap-1.5 text-err">
          <TriangleAlert size={13} className="mt-[3px] shrink-0" />
          <span className="min-w-0 break-words">
            {i.name}{paren(String(i.pid))}{colon()}{i.message ?? t("没有结束")}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** The small question that hangs on the 结束 button. */
function KillPopover({ target, anchor, ignore, onClose, onEnded }: { target: KillTarget; anchor: Anchor; ignore: Element | null; onClose: () => void; onEnded?: () => void }) {
  const endExternal = useStore((s) => s.endExternal);
  const q = killQuestion(target);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<KillItem[]>([]);
  // the keyboard answers it: Enter ends, Esc backs out
  useEffect(() => {
    document.querySelector<HTMLButtonElement>('[data-testid="kill-popover"] button[data-primary]')?.focus({ preventScroll: true });
  }, []);
  const go = async () => {
    setBusy(true);
    const r = await endExternal([target]);
    setBusy(false);
    if (r.failed.length) setFailed(r.failed);
    else {
      onEnded?.();
      onClose();
    }
  };
  return (
    <Popup anchor={anchor} onClose={onClose} align="end" ignore={ignore} role="dialog" aria-label={t("结束进程")} className="w-[330px] p-3.5 text-[13px]">
      <div data-testid="kill-popover">
        <div className="mb-1.5 ">{q.title}</div>
        {target.unrelated && <div className="mb-1.5  text-err">{t("该进程与当前项目无关，请确认后再结束。")}</div>}
        <div className="mb-3 leading-relaxed text-muted">{q.body}</div>
        {failed.length > 0 && (
          <div className="mb-3">
            <KillFailures items={failed} />
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="soft" onClick={onClose}>
            {failed.length ? t("关闭") : t("取消")}
          </Button>
          {!failed.length && (
            <Button variant="primary" className={DANGER} busy={busy} onClick={() => void go()}>{tr("结束 {count} 个进程", { count: q.count })}</Button>
          )}
        </div>
      </div>
    </Popup>
  );
}

/** `ask(button, target)` hangs the question on the button; render `node` anywhere in the component. */
export function useKillConfirm(onEnded?: () => void) {
  const [st, setSt] = useState<{ target: KillTarget; anchor: Anchor; el: Element } | null>(null);
  const close = useCallback(() => setSt(null), []);
  const ask = useCallback((el: Element, target: KillTarget) => setSt({ target, anchor: anchorOf(el), el }), []);
  const node = st ? <KillPopover key={extKey(st.target)} target={st.target} anchor={st.anchor} ignore={st.el} onClose={close} onEnded={onEnded} /> : null;
  return { ask, node };
}

/** One line of a list of processes in a dialog: name, pid, source, the command and how many processes go with it. */
function ProcLine({ p, extra }: { p: ExternalProc; extra?: ReactNode }) {
  const kids = p.tree.length - 1;
  return (
    <li className="rounded-lg border border-line bg-panel2 px-3 py-2 text-[13px]" data-testid="batch-item">
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="">{p.name}</span>
        <span className="font-mono text-[12px] text-faint">{p.pid}</span>
        <span className="min-w-0 flex-1 truncate text-muted">{p.source}</span>
        {kids > 0 && <span className="shrink-0 text-[12px] text-faint">{tr("+{kids} 个子进程", { kids })}</span>}
      </div>
      <div className="mt-0.5 truncate font-mono text-[12px] text-muted" title={p.cmdline ?? undefined}>
        {p.cmdline ? shortCmd(p.cmdline) : t("（无权限读取命令行）")}
      </div>
      {extra}
    </li>
  );
}

/** Ending several processes together (the selection, or every ghost): the whole list, then the result item by item. */
export function ExtBatchDialog({ procs }: { procs: ExternalProc[] }) {
  const { setExtBatch, endExternal } = useStore();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<KillItem[]>([]);
  const total = useMemo(() => procs.reduce((n, p) => n + p.tree.length, 0), [procs]);
  const close = () => setExtBatch(null);
  const go = async () => {
    setBusy(true);
    const r = await endExternal(procs);
    setBusy(false);
    if (r.failed.length) setFailed(r.failed);
    else close();
  };
  const ai = procs.filter((p) => isAi(p.source_kind));
  return (
    <Modal
      title={t("结束 {procsCount} 个进程？", { procsCount: procs.length })}
      width={600}
      onClose={close}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={close}>{failed.length ? t("关闭") : t("取消")}</Button>
          {!failed.length && (
            <Button variant="primary" className={DANGER} busy={busy} onClick={() => void go()}>{tr("结束 {total} 个进程", { total })}</Button>
          )}
        </>
      }
    >
      <div className="space-y-3 px-5 py-4">
        <p className="m-0 text-[13px] leading-6 text-muted">{tr("以下进程及其子进程将一并结束（共 {total} 个）。{p1}", { total, p1: ai.length > 0 && t("其中由 {p0} 启动的命令会随之中断。", { p0: [...new Set(ai.map((p) => actorOf(p.source_kind, p.source)))].join(sep()) }) })}</p>
        <ul className="m-0 max-h-[320px] list-none space-y-2 overflow-y-auto p-0" data-testid="batch-list">
          {procs.map((p) => (
            <ProcLine key={extKey(p)} p={p} />
          ))}
        </ul>
        {failed.length > 0 && (
          <div className="rounded-xl border border-[var(--err-bd)] bg-[var(--err-bg)] px-3.5 py-3">
            <div className="mb-1.5 text-[13px] font-semibold text-err">{t("以下进程未能结束")}</div>
            <KillFailures items={failed} />
          </div>
        )}
      </div>
    </Modal>
  );
}

/** 「全部启动」 meets services whose ports external processes hold: one dialog for all of them. */
export function ExtConflictDialog({ blocks, env }: { blocks: ExternalBlock[]; env: string }) {
  const { dismissExtConflict, confirmExtConflict, view } = useStore();
  const all = view?.environments.find((e) => e.id === env)?.services ?? [];
  const name = (b: ExternalBlock) => {
    const row = all.find((s) => s.key === b.key);
    return row ? displayName(row, all) : b.service;
  };
  const skip = all.length > blocks.length;
  return (
    <Modal
      title={t("{blocksCount} 个服务的端口被外部进程占用", { blocksCount: blocks.length })}
      width={620}
      onClose={dismissExtConflict}
      footer={
        <>
          <Button onClick={dismissExtConflict}>{t("取消")}</Button>
          <span className="flex-1" />
          {skip && (
            <Button data-testid="ext-skip" onClick={() => void confirmExtConflict("skip")}>
              {t("跳过并启动其余")}
            </Button>
          )}
          <Button variant="primary" data-testid="ext-kill" onClick={() => void confirmExtConflict("kill")}>
            {t("接管并启动")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4">
        <p className="m-0 text-[13px] leading-6 text-muted">{t("接管会先结束占用端口的外部进程，再在 Kovra 中启动对应服务。")}</p>
        <ul className="m-0 list-none space-y-2 p-0" data-testid="ext-conflict-list">
          {blocks.map((b) => (
            <ProcLine
              key={b.key}
              p={b.process}
              extra={
                <div className="mt-1 text-[12px] text-muted">{tr("占用 {b} 的端口 {span}", { b: <b className="text-fg">{name(b)}</b>, span: <span className="font-mono">{b.port}</span> })}</div>
              }
            />
          ))}
        </ul>
      </div>
    </Modal>
  );
}
