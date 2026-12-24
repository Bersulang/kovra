import { Check, ChevronDown, GitBranch, GitGraph, LoaderCircle, Plus, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { isImeKey } from "../lib/keys";
import { filterBranches, usedInText, type SourceRow } from "../lib/project";
import { useStore } from "../lib/store";
import type { BranchItem, BranchList, EnvironmentInfo } from "../lib/types";
import { anchorOf, Popup } from "./popup";
import { Skeleton } from "./ui";
import { t, tr } from "../lib/i18n";

/**
 * The branch drop-down of a services-table row: searchable, branches checked out elsewhere greyed out with the
 * reason, current one ticked, remote ones in their own section, "新建分支…" at the end. Switching asks first when
 * something would be disturbed.
 */
export function BranchPicker({ env, row, busy, variant = "chip", hideGit = false }: { env: Pick<EnvironmentInfo, "id">; row: SourceRow; busy: boolean; variant?: "chip" | "plain"; hideGit?: boolean }) {
  const { projectId, switchBranch, setNewBranch, branchRequest, setBranchRequest, openGit } = useStore();
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<BranchList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const btn = useRef<HTMLButtonElement>(null);
  const target = { env: env.id, repo: row.repo, worktree: row.path ?? "" };
  const close = (focus = true) => {
    setOpen(false);
    if (focus) setTimeout(() => btn.current?.focus({ preventScroll: true }));
  };

  const show = () => {
    if (busy || !projectId || !row.path) return;
    setOpen(true);
    setQuery("");
    setActive(0);
    setError(null);
    setList(null);
    api
      .listBranches(projectId, row.repo, row.path)
      .then(setList)
      .catch((e) => setError(String(e instanceof Error ? e.message : e)));
  };

  // the command palette asked for this repository's drop-down
  useEffect(() => {
    if (branchRequest && branchRequest === row.repo && !open) {
      setBranchRequest(null);
      show();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [branchRequest]);

  const shown = useMemo(() => filterBranches(list?.branches ?? [], query), [list, query]);
  const locals = shown.filter((b) => !b.remote);
  const remotes = shown.filter((b) => b.remote);
  const ordered = [...locals, ...remotes];
  const enabled = ordered.filter((b) => !b.used_in && !b.current);

  const pick = (b: BranchItem) => {
    if (b.used_in || b.current) return;
    close(false);
    void switchBranch(target, { branch: b.name, remote: b.remote });
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => Math.min(i + 1, Math.max(enabled.length - 1, 0)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      if (isImeKey(e.nativeEvent) || (e.target as HTMLElement)?.tagName === "BUTTON") return;
      e.preventDefault();
      if (enabled[active]) pick(enabled[active]);
    } else if (e.key === "Tab") {
      e.preventDefault();
      close();
    }
  };

  const total = list?.branches.length ?? 0;
  const activeName = enabled[active]?.name;
  const anchor = useMemo(() => (open && btn.current ? anchorOf(btn.current) : null), [open]);

  return (
    <>
      <button
        ref={btn}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={t("{repo} 的分支：{p1}，点击切换", { repo: row.repo, p1: row.branch ?? "detached" })}
        disabled={busy}
        onClick={() => (open ? close(false) : show())}
        title={row.path ? t("{path}\n点击切换分支", { path: row.path }) : undefined}
        data-testid="branch-button"
        className={
          variant === "chip"
            ? `chip !flex min-w-0 max-w-[260px] !flex-initial cursor-pointer text-left disabled:cursor-wait ${open ? "!border-pine !text-fg" : "hover:!border-line2 hover:!text-fg"}`
            : `inline-flex min-w-0 max-w-full items-center gap-1 text-left text-[12px] text-muted hover:text-fg disabled:cursor-wait ${open ? "text-fg" : ""}`
        }
      >
        {busy ? <LoaderCircle size={12} className="spin shrink-0" /> : <GitBranch size={12} className="shrink-0" />}
        <span className="min-w-0 truncate">{busy ? t("切换中…") : (row.branch ?? "(detached HEAD)")}</span>
        <ChevronDown size={12} className={`shrink-0 text-faint transition-transform ${open ? "rotate-180" : ""}`} />
      </button>
      {anchor && (
        <Popup anchor={anchor} onClose={() => close(true)} ignore={btn.current} role="dialog" aria-label={t("{repo} 的分支列表", { repo: row.repo })} onKeyDown={onKey} className="w-[440px] max-w-[92vw] !overflow-hidden">
          <div className="flex items-center gap-2 border-b border-line px-2.5 py-2">
            <Search size={14} className="shrink-0 text-muted" />
            <input
              autoFocus
              aria-label={t("搜索分支")}
              value={query}
              onChange={(e) => (setQuery(e.target.value), setActive(0))}
              placeholder={total ? t("搜索分支（共 {total} 个）", { total }) : t("搜索分支")}
              className="h-6 min-w-0 flex-1 bg-transparent font-mono text-[13px] outline-none placeholder:font-sans placeholder:text-faint"
            />
          </div>
          <div role="listbox" aria-label={t("分支")} aria-busy={!list && !error} className="max-h-[min(380px,48vh)] overflow-y-auto py-1">
            {!list && !error && (
              <div className="space-y-2 px-3 py-2.5" data-testid="branch-skeleton">
                <Skeleton className="h-3.5 w-3/4" />
                <Skeleton className="h-3.5 w-1/2" />
                <Skeleton className="h-3.5 w-2/3" />
              </div>
            )}
            {error && <div className="whitespace-pre-line px-3 py-3 text-[13px] text-err">{error}</div>}
            {list && shown.length === 0 && <div className="px-3 py-3 text-[13px] text-muted">{t("没有匹配的分支")}</div>}
            {list && list.detached && !query && <div className="px-3 py-1.5 text-[12px] text-muted">{t("现在不在任何分支上（detached HEAD）")}</div>}
            {locals.length > 0 && <Heading>{t("本地分支")}</Heading>}
            {locals.map((b) => (
              <Option key={b.name} b={b} active={b.name === activeName} onPick={pick} />
            ))}
            {remotes.length > 0 && <Heading>{t("远程分支（切换时自动创建本地跟踪分支）")}</Heading>}
            {remotes.map((b) => (
              <Option key={b.name} b={b} active={b.name === activeName} onPick={pick} />
            ))}
          </div>
          <div className="border-t border-line p-1">
            <button
              type="button"
              disabled={!list}
              onClick={() => {
                close(false);
                setNewBranch(target);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px]  text-pine hover:bg-hover disabled:opacity-50 dark:text-sprout"
            >
              <Plus size={14} /> {t("新建分支…")}
            </button>
            {!hideGit && (
              <button
                type="button"
                data-testid="open-git"
                onClick={() => {
                  close(false);
                  openGit("log", row.repo, row.path ?? undefined);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] hover:bg-hover"
              >
                <GitGraph size={14} className="text-muted" /> {t("打开 Git…")}
              </button>
            )}
          </div>
        </Popup>
      )}
    </>
  );
}

const Heading = ({ children }: { children: string }) => <div className="px-3 pb-0.5 pt-1.5 text-[11px]  tracking-wide text-faint">{children}</div>;

function Option({ b, active, onPick }: { b: BranchItem; active: boolean; onPick: (b: BranchItem) => void }) {
  const blocked = !!b.used_in;
  // a remote branch becomes a local one of the same name without the remote (origin/staging → staging): only a different name is
  // worth saying, and it gives way before the branch's own name does
  const plainLocal = !!b.remote && b.name.slice(b.name.indexOf("/") + 1) === b.local_name;
  return (
    <button
      type="button"
      role="option"
      aria-selected={b.current}
      aria-disabled={blocked || b.current}
      data-branch={b.name}
      data-blocked={blocked ? "true" : undefined}
      disabled={blocked}
      title={blocked ? t("{name} {usedInText}：{path}。同一个分支不能同时在两个目录签出", { name: b.name, usedInText: usedInText(b.used_in!.label), path: b.used_in!.path }) : b.remote ? t("基于 {name} 创建本地分支 {local_name} 并切换", { name: b.name, local_name: b.local_name }) : b.name}
      onClick={() => onPick(b)}
      className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-[13px] ${blocked ? "cursor-not-allowed text-faint" : b.current ? "cursor-default" : "hover:bg-hover"} ${active ? "bg-hover" : ""}`}
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center">{b.current && <Check size={14} className="text-ok" />}</span>
      <span className={`min-w-0 flex-1 truncate font-mono ${b.current ? "font-semibold" : ""} ${blocked ? "line-through decoration-faint/60" : ""}`}>{b.name}</span>
      {b.current && <span className="shrink-0 text-[11px] text-ok">{t("当前")}</span>}
      {blocked && (
        <span className="min-w-0 max-w-[60%] shrink truncate text-[11px] text-muted" data-testid="branch-used-in">{tr("已在 {span} 中使用", { span: <span className="font-mono">{b.used_in!.label}</span> })}</span>
      )}
      {b.remote && !blocked && !plainLocal && (
        <span className="min-w-0 max-w-[45%] shrink-[2] truncate text-[11px] text-muted" data-testid="branch-local-name">
          → {b.local_name}
        </span>
      )}
    </button>
  );
}
