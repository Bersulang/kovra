import { Archive, FileDown, FileDiff, Pencil, RefreshCw, Trash2, TriangleAlert, Undo2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { relTime } from "../lib/gitbranches";
import { deleteShelf, openPatchCreate, openShelve, renameShelf, restoreShelf } from "../lib/gittoolactions";
import { useGitUi } from "../lib/gitstore";
import type { GitFile, GitFileDiff, GitShelfFile, GitShelfItem, GitStatus } from "../lib/types";
import { Button } from "./Button";
import { RefDiff } from "./GitRefParts";
import { contextProps, useMenu } from "./Menu";
import { Modal, Skeleton, TextInput } from "./ui";
import { locale, t, tr } from "../lib/i18n";

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);
const full = (time: number) => new Date(time).toLocaleString(locale(), { hour12: false });

const STATUS: Record<GitShelfFile["status"], { letter: string; cls: string; label: string }> = {
  get modified() { return { letter: "M", cls: "text-warn", label: t("修改§状态") }; },
  get added() { return { letter: "A", cls: "text-ok", label: t("新增§状态") }; },
  get deleted() { return { letter: "D", cls: "text-err", label: t("删除§状态") }; },
  get renamed() { return { letter: "R", cls: "text-ext", label: t("重命名§状态") }; },
};

const asFile = (f: GitShelfFile): GitFile => ({ status: STATUS[f.status].letter, path: f.path, from: f.from ?? null, added: f.added, removed: f.removed });

function RenameDialog({ item, onClose, onDone }: { item: GitShelfItem; onClose: () => void; onDone: (name: string) => void }) {
  const [name, setName] = useState(item.name);
  const ok = !!name.trim() && name.trim() !== item.name;
  return (
    <Modal
      title={t("重命名搁置项")}
      width={440}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="shelf-rename-ok" disabled={!ok} why={name.trim() ? t("名字没有变") : t("名字不能是空的")} onClick={() => onDone(name.trim())}>
            {t("重命名")}
          </Button>
        </>
      }
    >
      <form
        className="px-5 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok) onDone(name.trim());
        }}
      >
        <TextInput autoFocus aria-label={t("名称")} data-testid="shelf-rename-input" value={name} onChange={(e) => setName(e.target.value)} onFocus={(e) => e.currentTarget.select()} />
      </form>
    </Modal>
  );
}

/**
 * The 搁置 part of the 储藏与搁置 tab: the shelved items of the repository on the left, the files of the
 * chosen one (each can be left out of the restore) and the read-only diff on the right; 恢复, 恢复后保留, 重命名…, 导出为补丁文件…, 删除….
 */
export function GitShelf({ projectId, path, status, rev, onCount }: { projectId: string; path: string; status: GitStatus; rev: number; onCount: (n: number) => void }) {
  const tick = useGitUi((s) => s.stashTick);
  const [list, setList] = useState<GitShelfItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [file, setFile] = useState<string | null>(null);
  const [off, setOff] = useState<Set<string>>(new Set());
  const [keep, setKeep] = useState(false);
  const [busy, setBusy] = useState(false);
  const [renaming, setRenaming] = useState<GitShelfItem | null>(null);
  const [tries, setTries] = useState(0);
  const listEl = useRef<HTMLUListElement>(null);
  const menu = useMenu(t("搁置项"));
  const now = useMemo(() => Date.now(), [list]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let alive = true;
    api
      .gitShelfList(projectId, path)
      .then((l) => {
        if (!alive) return;
        setList(l);
        onCount(l.length);
        setError(null);
        setSel((cur) => (cur && l.some((e) => e.id === cur) ? cur : (l[0]?.id ?? null)));
      })
      .catch((e) => alive && setError(msg(e)));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, path, rev, tick, tries]);
  const item = list?.find((e) => e.id === sel) ?? null;
  const at = list && item ? list.indexOf(item) : -1;
  // a new item chosen: its first file is shown, all its files are in the restore
  useEffect(() => {
    setOff(new Set());
    setFile(item?.files[0]?.path ?? null);
  }, [item?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const hasChanges = status.entries.some((e) => e.kind !== "ignored" && e.kind !== "conflicted");
  const chosen = item ? item.files.filter((f) => !off.has(f.path)).map((f) => f.path) : [];
  const allIn = !!item && chosen.length === item.files.length;
  const doRestore = async (it: GitShelfItem, files: string[] | null) => {
    setBusy(true);
    await restoreShelf(path, it, files, keep);
    setBusy(false);
  };
  const doDelete = async (it: GitShelfItem) => {
    const gone = await deleteShelf(path, it);
    if (gone) setTimeout(() => listEl.current?.focus({ preventScroll: true }));
  };
  const itemsFor = (it: GitShelfItem) => [
    { id: "restore", label: t("恢复"), icon: <Undo2 size={14} />, onSelect: () => void doRestore(it, null) },
    { id: "rename", label: t("重命名…"), icon: <Pencil size={14} />, onSelect: () => setRenaming(it) },
    { id: "export", label: t("导出为补丁文件…"), icon: <FileDown size={14} />, onSelect: () => openPatchCreate(path, { kind: "shelf", id: it.id, name: it.name }) },
    { separator: true },
    { id: "delete", label: t("删除…"), icon: <Trash2 size={14} />, danger: true, onSelect: () => void doDelete(it) },
  ];

  const header = (
    <div className="flex h-10 shrink-0 items-center gap-2 border-b border-line bg-panel px-3">
      <Button className="!h-7" data-testid="shelf-new" disabled={!hasChanges} why={t("没有可搁置的更改")} onClick={() => openShelve(path, [])}>
        <Archive size={14} /> {t("搁置更改…")}
      </Button>
      <span className="min-w-0 flex-1" />
      <span className="text-[12px] text-muted" data-testid="shelf-count">
        {list ? t("{listCount} 个搁置项", { listCount: list.length }) : ""}
      </span>
    </div>
  );

  if (error)
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="shelf-tab">
        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-8 text-center" data-testid="shelf-error">
          <TriangleAlert size={22} className="text-err" />
          <div className="mt-1 text-[14px] font-semibold">{t("读不到搁置列表")}</div>
          <p className="max-w-[560px] whitespace-pre-line font-mono text-[12px] text-muted [overflow-wrap:anywhere]">{error}</p>
          <Button className="mt-3" onClick={() => setTries((n) => n + 1)}>
            <RefreshCw size={14} /> {t("重试")}
          </Button>
        </div>
      </div>
    );
  if (!list)
    return (
      <div className="flex min-w-0 flex-1" aria-busy="true" data-testid="shelf-skeleton">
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
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="shelf-tab">
        <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-8 text-center" data-testid="shelf-empty">
          <span className="flex h-11 w-11 items-center justify-center rounded-full bg-[var(--idle-bg)] text-faint">
            <Archive size={22} />
          </span>
          <div className="mt-1 text-[14px] font-semibold">{t("没有搁置项")}</div>
          <p className="max-w-[460px] text-[13px] leading-5 text-muted">{tr("搁置和储藏都能把没提交的更改收起来。不同的是：搁置可以只收{b}，不碰暂存区，保存在 Kovra 自己的目录里（所有工作树共用一个列表），恢复时可以挑文件。", { b: <b>{t("选中的文件或块")}</b> })}</p>
          <Button className="mt-3" variant="primary" data-testid="shelf-new" disabled={!hasChanges} why={t("没有可搁置的更改")} onClick={() => openShelve(path, [])}>
            <Archive size={14} /> {t("搁置更改…")}
          </Button>
        </div>
      </div>
    );

  const move = (to: number) => {
    const e = list[Math.max(0, Math.min(list.length - 1, to))];
    if (e) setSel(e.id);
  };
  const curFile = item?.files.find((f) => f.path === file) ?? null;
  const load = (): Promise<GitFileDiff> => api.gitShelfDiff(projectId, path, item!.id, curFile!.path);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="shelf-tab">
      {header}
      <div className="flex min-h-0 min-w-0 flex-1">
        <ul
          ref={listEl}
          role="listbox"
          aria-label={t("搁置项")}
          tabIndex={0}
          data-testid="shelf-list"
          {...contextProps(menu.open, () => (item ? itemsFor(item) : []))}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") (e.preventDefault(), move(at + 1));
            else if (e.key === "ArrowUp") (e.preventDefault(), move(at - 1));
            else if (e.key === "Home") (e.preventDefault(), move(0));
            else if (e.key === "End") (e.preventDefault(), move(list.length - 1));
            else if (e.key === "Delete" && item) (e.preventDefault(), void doDelete(item));
            else if (e.key === "F2" && item) (e.preventDefault(), setRenaming(item));
            else contextProps(menu.open, () => (item ? itemsFor(item) : [])).onKeyDown(e);
          }}
          className="w-[300px] shrink-0 list-none overflow-y-auto border-r border-line p-1 outline-none max-[1000px]:w-[250px] focus-visible:[&>li[aria-selected=true]]:outline focus-visible:[&>li[aria-selected=true]]:outline-2 focus-visible:[&>li[aria-selected=true]]:-outline-offset-2 focus-visible:[&>li[aria-selected=true]]:outline-pine"
        >
          {list.map((e) => {
            const on = e.id === sel;
            return (
              <li
                key={e.id}
                role="option"
                aria-selected={on}
                data-testid="shelf-row"
                data-id={e.id}
                data-name={e.name}
                data-tip={t("{full} · 基于 {p1}", { full: full(e.time), p1: e.base.slice(0, 7) })}
                onClick={() => {
                  setSel(e.id);
                  listEl.current?.focus({ preventScroll: true });
                }}
                onContextMenu={(ev) => {
                  ev.preventDefault();
                  setSel(e.id);
                  menu.open({ x: ev.clientX, y: ev.clientY }, itemsFor(e));
                }}
                className={`flex cursor-default flex-col gap-0.5 rounded-lg px-2.5 py-1.5 ${on ? "bg-sel" : "hover:bg-hover"}`}
              >
                <span className="truncate text-[13px] " title={e.name}>
                  {e.name}
                </span>
                <span className="flex items-center gap-1.5 text-[12px] text-muted">
                  <span className="shrink-0">{tr("{filesCount} 个文件", { filesCount: e.files.length })}</span>
                  <span className="min-w-0 flex-1 truncate text-faint">{e.files.some((f) => f.partial) ? t("含部分块") : ""}</span>
                  <span className="shrink-0 tabular-nums text-faint">{relTime(Math.floor(e.time / 1000), now)}</span>
                </span>
              </li>
            );
          })}
        </ul>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-panel">
          {item && (
            <div className="flex min-h-[40px] shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-line px-3 py-1.5" data-testid="shelf-actions">
              <span className="min-w-0 flex-1 truncate text-[13px] " title={item.name}>
                {item.name}
              </span>
              <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-[12px]" data-tip={t("恢复之后不删除这个搁置项")}>{tr("{input}恢复后保留", { input: <input type="checkbox" data-testid="shelf-keep" checked={keep} onChange={(e) => setKeep(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" /> })}</label>
              <Button className="!h-7 shrink-0" variant="primary" data-testid="shelf-restore" busy={busy} disabled={!chosen.length} why={t("至少选一个文件")} onClick={() => void doRestore(item, allIn ? null : chosen)} title={t("把这些更改放回工作区（git apply，必要时三方合并）")}>
                {allIn ? t("恢复") : t("恢复所选 {chosenCount} 个", { chosenCount: chosen.length })}
              </Button>
              <Button className="!h-7 shrink-0" data-testid="shelf-rename" onClick={() => setRenaming(item)}>
                <Pencil size={13} /> {t("重命名…")}
              </Button>
              <Button className="!h-7 shrink-0" data-testid="shelf-export" onClick={() => openPatchCreate(path, { kind: "shelf", id: item.id, name: item.name })}>
                <FileDown size={13} /> {t("导出补丁…")}
              </Button>
              <Button className="!h-7 shrink-0 !text-err" data-testid="shelf-delete" onClick={() => void doDelete(item)}>
                <Trash2 size={13} /> {t("删除")}
              </Button>
            </div>
          )}
          {item && (
            <ul role="listbox" aria-label={t("搁置的文件")} data-testid="shelf-files" className="max-h-[34%] min-h-[72px] shrink-0 list-none overflow-y-auto border-b border-line p-0 py-1">
              {item.files.map((f) => {
                const st = STATUS[f.status];
                const cut = f.path.lastIndexOf("/");
                return (
                  <li
                    key={f.path}
                    role="option"
                    aria-selected={f.path === file}
                    data-testid="shelf-file"
                    data-path={f.path}
                    onClick={() => setFile(f.path)}
                    className={`flex h-[26px] cursor-default items-center gap-2 px-3 text-[12px] ${f.path === file ? "bg-sel" : "hover:bg-hover"}`}
                  >
                    <input
                      type="checkbox"
                      aria-label={t("恢复 {path}", { path: f.path })}
                      data-testid="shelf-file-check"
                      checked={!off.has(f.path)}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) =>
                        setOff((o) => {
                          const n = new Set(o);
                          if (e.target.checked) n.delete(f.path);
                          else n.add(f.path);
                          return n;
                        })
                      }
                      className="h-3.5 w-3.5 shrink-0 accent-[var(--accent)]"
                    />
                    <span className={`w-4 shrink-0 text-center font-mono text-[11px] font-semibold ${st.cls}`} data-tip={st.label}>
                      {st.letter}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono" title={f.from ? `${f.from} → ${f.path}` : f.path}>
                      <span className="text-faint">{cut >= 0 ? f.path.slice(0, cut + 1) : ""}</span>
                      {cut >= 0 ? f.path.slice(cut + 1) : f.path}
                      {f.partial && <span className="ml-2 rounded border border-line px-1 font-sans text-[11px] text-muted">{t("部分块")}</span>}
                    </span>
                    {f.binary ? (
                      <span className="shrink-0 text-[11px] text-faint">{t("二进制")}</span>
                    ) : (
                      <span className="shrink-0 font-mono text-[11px]">
                        <span className="text-ok">+{f.added ?? 0}</span> <span className="text-err">-{f.removed ?? 0}</span>
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {curFile && item ? (
            <RefDiff key={`${item.id}:${curFile.path}`} projectId={projectId} path={path} file={asFile(curFile)} left={{ rev: item.base, label: t("搁置时的版本 {p0}", { p0: item.base.slice(0, 7) }) }} right={{ rev: item.id, label: t("搁置的版本") }} load={load} onClose={() => setFile(null)} />
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-8 text-center text-muted" data-testid="shelf-placeholder">
              <FileDiff size={22} className="text-faint" />
              <div className="text-[13px]">{t("选择一个文件查看差异")}</div>
            </div>
          )}
        </div>
      </div>
      {menu.node}
      {renaming && (
        <RenameDialog
          item={renaming}
          onClose={() => setRenaming(null)}
          onDone={(name) => {
            const it = renaming;
            setRenaming(null);
            void renameShelf(path, it, name);
          }}
        />
      )}
    </div>
  );
}
