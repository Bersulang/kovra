import { GitMerge, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { splitPath } from "../lib/gitchanges";
import { KIND_TEXT, sideNames } from "../lib/gitstash";
import { openMerge, resolveFiles } from "../lib/gitstashactions";
import type { GitDialog } from "../lib/gitstore";
import { useStore } from "../lib/store";
import type { GitConflictFile, GitConflictKind, GitStatus } from "../lib/types";
import { Button } from "./Button";
import { Skeleton } from "./ui";
import { Modal } from "./ui";
import { paren, t, tr } from "../lib/i18n";

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);

/** What taking a side does to a file, for the hover text of the buttons. */
function sideTip(kind: GitConflictKind, side: "ours" | "theirs"): string {
  const gone = (kind === "deleted_by_us" && side === "ours") || (kind === "deleted_by_them" && side === "theirs") || kind === "both_deleted";
  if (gone) return t("接受这一边：删除这个文件");
  if ((kind === "added_by_us" && side === "theirs") || (kind === "added_by_them" && side === "ours")) return t("接受这一边：这一边没有这个文件，文件会被删除");
  return side === "ours" ? t("整个文件用「我的」版本") : t("整个文件用「他们的」版本");
}

/**
 * The conflicts of the worktree (IDEA's Conflicts dialog): every file with its kind, 接受我的 / 接受他们的 / 合并… per row, and the same for the
 * files that are selected. Names of the two sides follow the operation (a rebase has them the other way round).
 */
export function GitConflictsDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "conflicts" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [files, setFiles] = useState<GitConflictFile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [cursor, setCursor] = useState(0);
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLUListElement>(null);

  const load = useCallback(async () => {
    try {
      const [s, c] = await Promise.all([api.gitStatus(pid, d.path, false), api.gitConflicts(pid, d.path)]);
      setStatus(s);
      setFiles(c.files);
      setPicked((p) => new Set([...p].filter((x) => c.files.some((f) => f.path === x))));
      setCursor((i) => Math.min(i, Math.max(0, c.files.length - 1)));
      setError(null);
      return c.files;
    } catch (e) {
      setError(msg(e));
      return null;
    }
  }, [pid, d.path]);
  useEffect(() => {
    // (after the dialog's own focus handling: the list is what the keys are for)
    void load().then(() => setTimeout(() => list.current?.focus({ preventScroll: true }), 80));
  }, [load]);

  const names = sideNames(status?.operation ?? null, status?.op_detail, status?.branch ?? null);
  const op = status?.operation ?? null;

  const take = async (paths: string[], action: "ours" | "theirs") => {
    if (busy || !paths.length) return;
    setBusy(true);
    const left = await resolveFiles(d.path, paths.map((path) => ({ path, action })), op);
    const now = await load();
    setBusy(false);
    if (left && left.length === 0) onClose();
    else if (now && now.length === 0) onClose();
    else setTimeout(() => list.current?.focus({ preventScroll: true }));
  };
  const toggle = (path: string) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(path)) n.delete(path);
      else n.add(path);
      return n;
    });
  const selected = files?.filter((f) => picked.has(f.path)) ?? [];
  const cur = files?.[cursor];

  const onKey = (e: React.KeyboardEvent) => {
    if (!files?.length) return;
    const to = (i: number) => {
      e.preventDefault();
      const n = Math.max(0, Math.min(files.length - 1, i));
      setCursor(n);
      list.current?.querySelectorAll<HTMLElement>('[role="option"]')[n]?.scrollIntoView({ block: "nearest" });
    };
    if (e.key === "ArrowDown") to(cursor + 1);
    else if (e.key === "ArrowUp") to(cursor - 1);
    else if (e.key === "Home") to(0);
    else if (e.key === "End") to(files.length - 1);
    else if (e.key === " " && cur) (e.preventDefault(), toggle(cur.path));
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") (e.preventDefault(), setPicked(new Set(files.map((f) => f.path))));
    else if (e.key === "Enter" && cur?.mergeable) (e.preventDefault(), e.stopPropagation(), openMerge(d.path, cur.path));
  };

  return (
    <Modal
      title={t("冲突")}
      width={740}
      onClose={onClose}
      footer={
        <>
          <span className="mr-auto text-[12px] text-faint" data-testid="conflicts-hint">
            {t("↑↓ 选择 · 空格 勾选 · Enter 合并")}
          </span>
          <Button data-testid="conflicts-batch-ours" disabled={!selected.length || busy} why={t("先勾选要处理的文件")} onClick={() => void take(selected.map((f) => f.path), "ours")}>{tr("接受我的{p0}", { p0: selected.length ? paren(String(selected.length)) : "" })}</Button>
          <Button data-testid="conflicts-batch-theirs" disabled={!selected.length || busy} why={t("先勾选要处理的文件")} onClick={() => void take(selected.map((f) => f.path), "theirs")}>{tr("接受他们的{p0}", { p0: selected.length ? paren(String(selected.length)) : "" })}</Button>
          <Button variant="primary" data-primary onClick={onClose}>
            {t("关闭")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col" data-testid="conflicts-dialog">
        <div className="space-y-1 border-b border-line bg-panel2 px-5 py-2.5 text-[13px]" data-testid="conflicts-names">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-0.5">
            <span>
              <span className="text-muted">{t("我的：")}</span>
              <b className="font-mono text-[12px]" data-testid="name-ours">{names.ours}</b>
            </span>
            <span>
              <span className="text-muted">{t("他们的：")}</span>
              <b className="font-mono text-[12px]" data-testid="name-theirs">{names.theirs}</b>
            </span>
          </div>
          {names.note && (
            <div className="text-[12px] text-muted" data-testid="conflicts-note">
              {names.note}
            </div>
          )}
        </div>
        {error ? (
          <div className="flex items-start gap-2 px-5 py-4 text-[13px] text-err" role="alert">
            <TriangleAlert size={15} className="mt-0.5 shrink-0" />
            <span className="whitespace-pre-line">{error}</span>
          </div>
        ) : !files ? (
          <div className="space-y-2 px-5 py-4" aria-busy>
            <Skeleton className="h-4 w-2/3" />
            <Skeleton className="h-4 w-1/2" />
          </div>
        ) : files.length === 0 ? (
          <div className="px-5 py-8 text-center text-[13px] text-muted" data-testid="conflicts-empty">
            {t("没有冲突的文件了")}
          </div>
        ) : (
          <ul
            ref={list}
            role="listbox"
            aria-multiselectable
            aria-label={t("有冲突的文件")}
            aria-activedescendant={cur ? `cf-${cursor}` : undefined}
            tabIndex={0}
            data-testid="conflicts-list"
            onKeyDown={onKey}
            className="m-0 max-h-[52vh] list-none overflow-y-auto p-1 outline-none focus-visible:[&>li[data-cur=true]]:outline focus-visible:[&>li[data-cur=true]]:outline-2 focus-visible:[&>li[data-cur=true]]:-outline-offset-2 focus-visible:[&>li[data-cur=true]]:outline-pine"
          >
            {files.map((f, i) => {
              const { dir, name } = splitPath(f.path);
              const on = picked.has(f.path);
              return (
                <li
                  key={f.path}
                  id={`cf-${i}`}
                  role="option"
                  aria-selected={on}
                  data-testid="conflict-row"
                  data-path={f.path}
                  data-kind={f.kind}
                  data-cur={i === cursor}
                  onClick={() => setCursor(i)}
                  onDoubleClick={() => f.mergeable && openMerge(d.path, f.path)}
                  className={`flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-[13px] ${i === cursor ? "bg-sel" : "hover:bg-hover"}`}
                >
                  <input type="checkbox" tabIndex={-1} aria-label={t("选择 {path}", { path: f.path })} data-testid="conflict-check" checked={on} onChange={() => toggle(f.path)} onClick={(e) => e.stopPropagation()} className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]" />
                  <span className="min-w-0 flex-1">
                    <span className="gfile block truncate" data-kind="conflicted" title={f.path}>
                      {name}
                    </span>
                    {dir && <span className="block truncate text-[12px] text-faint">{dir}</span>}
                  </span>
                  <span className="shrink-0 rounded border border-[var(--err-bd)] bg-[var(--err-bg)] px-1.5 text-[11px] leading-[17px] text-err" data-testid="conflict-kind" data-tip={f.reason ?? undefined}>
                    {KIND_TEXT[f.kind]}
                    {f.binary ? t(" · 二进制") : ""}
                  </span>
                  <Button className="!h-7 shrink-0" data-testid="conflict-ours" disabled={busy} title={sideTip(f.kind, "ours")} onClick={() => void take([f.path], "ours")}>
                    {t("接受我的")}
                  </Button>
                  <Button className="!h-7 shrink-0" data-testid="conflict-theirs" disabled={busy} title={sideTip(f.kind, "theirs")} onClick={() => void take([f.path], "theirs")}>
                    {t("接受他们的")}
                  </Button>
                  <Button className="!h-7 shrink-0" data-testid="conflict-merge" disabled={!f.mergeable || busy} why={f.reason ?? t("不能合并")} onClick={() => openMerge(d.path, f.path)}>
                    <GitMerge size={13} /> {t("合并…")}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Modal>
  );
}
