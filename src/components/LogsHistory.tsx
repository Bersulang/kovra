import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp, Copy, ExternalLink, FileText, FolderOpen, RefreshCw, Search, Sparkles, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { fmtBytes } from "../lib/gitchanges";
import { useNow } from "../lib/hooks";
import { formatDiskAiContext, parseDiskLog, type DiskErrorBlock } from "../lib/logai";
import { ago, commonPrefix, shortRepo } from "../lib/status";
import { useStore } from "../lib/store";
import type { DiskLogContent, DiskLogFile, EnvironmentInfo } from "../lib/types";
import { Button } from "./Button";
import { RichLogText } from "./LogView";
import { useMenu, type MenuItem } from "./Menu";
import { Skeleton } from "./ui";
import { t, tr } from "../lib/i18n";

type Level = "all" | "error" | "warn";
const ROW = 22;
/** Up to this size the backend looks at the whole file (`MAX_READ_BYTES` in process/logbuf.rs); its `total_lines` counts what it looked at. */
const WHOLE_FILE_BYTES = 4 * 1024 * 1024;

const runLabel = (archive: number) => (archive === 0 ? t("最新") : archive === 1 ? t("上次运行") : t("前 {archive} 次", { archive }));

/** Persisted disk logs browser (`<home>/logs/<project>/...`): view previous runs, search, jump to errors, copy AI context. */
export function LogsHistory({ projectId, envs }: { projectId: string | null; envs: EnvironmentInfo[] }) {
  const { notify, openIn, tools } = useStore();
  const now = useNow(30_000);
  const [files, setFiles] = useState<DiskLogFile[] | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [content, setContent] = useState<DiskLogContent | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [level, setLevel] = useState<Level>("all");
  const [q, setQ] = useState("");
  const [cur, setCur] = useState(-1);
  const [reloadSeq, setReloadSeq] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const histMenu = useMenu(t("历史日志"));

  const loadList = useCallback(() => {
    if (!projectId) return;
    setLoadingList(true);
    setError(null);
    setReloadSeq((n) => n + 1);
    api
      .listProjectLogFiles(projectId)
      .then((list) => {
        setFiles(list);
        setSelectedPath((prev) => (prev && list.some((f) => f.path === prev) ? prev : (list[0]?.path ?? null)));
      })
      .catch((e) => {
        setFiles((prev) => prev ?? []);
        setError(String(e instanceof Error ? e.message : e));
      })
      .finally(() => setLoadingList(false));
  }, [projectId]);

  useEffect(() => {
    loadList();
  }, [loadList]);

  useEffect(() => {
    if (!selectedPath) {
      setContent(null);
      return;
    }
    let live = true;
    // (what was read before is another file's, or an older state of this one)
    setContent(null);
    setLoadingFile(true);
    setError(null);
    setCur(-1);
    api
      .readLogFile(selectedPath, 5000)
      .then((c) => {
        if (live) setContent(c);
      })
      .catch((e) => {
        if (live) setError(String(e instanceof Error ? e.message : e));
      })
      .finally(() => {
        if (live) setLoadingFile(false);
      });
    return () => {
      live = false;
    };
  }, [selectedPath, reloadSeq]);

  const selectedFile = useMemo(() => files?.find((f) => f.path === selectedPath) ?? null, [files, selectedPath]);
  const selectedCwd = useMemo(() => {
    if (!selectedFile) return undefined;
    const env = envs.find((e) => e.id === selectedFile.env || e.name === selectedFile.env);
    return env?.services.find((s) => s.repo === selectedFile.repo && (!selectedFile.service || s.service === selectedFile.service))?.worktree;
  }, [envs, selectedFile]);

  // the number of the first line: only the end of a long file is read, and of a very large one it is not known how much came before
  const firstLine = !content ? null : content.size_bytes > WHOLE_FILE_BYTES ? null : content.total_lines - content.lines.length + 1;
  const parsed = useMemo(() => parseDiskLog(content?.lines ?? []), [content]);
  const blockByLine = useMemo(() => {
    const m = new Map<number, DiskErrorBlock>();
    for (const b of parsed.errors) for (const l of b.lines) m.set(l.index, b);
    return m;
  }, [parsed.errors]);

  const errorsCount = useMemo(() => parsed.lines.filter((l) => l.level === "error" && l.text.trim()).length, [parsed.lines]);
  const warnsCount = useMemo(() => parsed.lines.filter((l) => l.level === "warn").length, [parsed.lines]);

  const needle = q.trim().toLowerCase();
  const rows = useMemo(
    () =>
      parsed.lines.filter(
        (l) => (level === "all" || l.level === level) && (!needle || l.text.toLowerCase().includes(needle)),
      ),
    [parsed.lines, level, needle],
  );
  const errIdx = useMemo(() => rows.flatMap((l, i) => (l.level === "error" && l.text.trim() ? [i] : [])), [rows]);

  const virt = useVirtualizer({ count: rows.length, getScrollElement: () => scroller.current, estimateSize: () => ROW, overscan: 24 });

  useEffect(() => setCur(-1), [level, needle, selectedPath]);

  const jump = (dir: 1 | -1) => {
    if (!errIdx.length) return;
    const at = errIdx.indexOf(cur);
    const next = at < 0 ? (dir > 0 ? 0 : errIdx.length - 1) : (at + dir + errIdx.length) % errIdx.length;
    setCur(errIdx[next]);
    virt.scrollToIndex(errIdx[next], { align: "center" });
  };

  const copyBlockForAi = async (block?: DiskErrorBlock) => {
    if (!selectedFile) return;
    const md = formatDiskAiContext(selectedFile, parsed.lines, block);
    if (await copyText(md)) notify(block ? t("已复制历史报错上下文，可直接粘贴给 AI") : t("已复制历史日志上下文，可直接粘贴给 AI"));
  };

  const copyToolbarAi = () => {
    const curRow = cur >= 0 ? rows[cur] : undefined;
    const block = (curRow ? blockByLine.get(curRow.index) : undefined) ?? parsed.errors[parsed.errors.length - 1];
    void copyBlockForAi(block);
  };

  const hasVscode = !!tools?.vscode;

  const openFullLogFile = async () => {
    if (!selectedFile) return;
    try {
      if (hasVscode) {
        await openIn("vscode", [selectedFile.path]);
      } else {
        const where = await api.openFileAt(selectedFile.path, 1);
        const name = selectedFile.path.split(/[\\/]/).pop() ?? selectedFile.path;
        notify(where === "vscode" ? t("已在 VS Code 中打开 {name}", { name }) : t("已在资源管理器中显示 {name}", { name }));
      }
    } catch (e) {
      notify(String(e instanceof Error ? e.message : e), "error");
    }
  };

  const openLogsFolder = async () => {
    if (selectedFile) {
      try {
        await api.reveal(selectedFile.path);
      } catch (e) {
        notify(String(e instanceof Error ? e.message : e), "error");
      }
      return;
    }
    try {
      const info = await api.appInfo();
      await openIn("explorer", [info.logs_dir]);
    } catch {
      /* ignore */
    }
  };

  const prefix = useMemo(
    () => commonPrefix([...envs.flatMap((e) => e.services.map((s) => s.repo)), ...(files ?? []).map((f) => f.repo)]),
    [envs, files],
  );
  const svcLabel = (f: DiskLogFile) => {
    const base = shortRepo(f.repo, prefix);
    return f.service && f.service !== f.repo && f.service !== base ? `${base} · ${f.service}` : base;
  };
  const envLabel = (id: string) => envs.find((e) => e.id === id)?.name ?? (id === "main" ? t("主环境") : id);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden" data-testid="logs-history">
      <div className="flex w-[256px] shrink-0 flex-col border-r border-line max-[1000px]:w-[196px]">
        <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-line px-3 text-[12px] text-faint">
          <span className="min-w-0 flex-1 truncate">{files ? t("{filesCount} 个日志文件", { filesCount: files.length }) : t("读取中…")}</span>
          <Button variant="icon" className="!h-6 !w-6" title={t("打开日志目录")} aria-label={t("打开日志目录")} onClick={() => void openLogsFolder()}>
            <FolderOpen size={13} />
          </Button>
          <Button variant="icon" className="!h-6 !w-6" title={t("刷新列表")} aria-label={t("刷新日志列表")} busy={loadingList} onClick={loadList}>
            <RefreshCw size={13} />
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {!files && (
            <div className="space-y-1.5 p-1">
              {[0, 1, 2, 3].map((i) => (
                <Skeleton key={i} className="h-11 w-full" />
              ))}
            </div>
          )}
          {files && files.length === 0 && (
            <div className="px-3 py-8 text-center text-[12px] text-faint" data-testid="history-empty">
              {t("还没有落盘的日志文件，启动服务后会自动保存（每次重启保留最近 3 次归档）。")}
            </div>
          )}
          {files?.map((f) => {
            const on = f.path === selectedPath;
            return (
              <button
                key={f.path}
                type="button"
                data-testid="history-file"
                onClick={() => setSelectedPath(f.path)}
                className={`mb-0.5 flex w-full flex-col gap-0.5 rounded-md px-2.5 py-2 text-left outline-none transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus)] ${on ? "bg-sel text-fg" : "text-fg hover:bg-hover"}`}
              >
                <div className="flex w-full items-center gap-1.5">
                  <FileText size={12} className="shrink-0 text-faint" aria-hidden />
                  <span className="min-w-0 flex-1 truncate text-[12px] font-semibold" title={f.path}>
                    {svcLabel(f)}
                  </span>
                  <span className={`shrink-0 rounded-[4px] px-1 text-[10px] leading-[16px] ${f.archive === 0 ? "bg-accent-bg text-accent" : "bg-hover text-muted"}`}>
                    {runLabel(f.archive)}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 pl-[18px] text-[11px] text-faint">
                  <span className="min-w-0 flex-1 truncate">{envLabel(f.env)}</span>
                  <span className="shrink-0 tnum">{fmtBytes(f.size_bytes)}</span>
                  {f.modified_ms > 0 && <span className="shrink-0">{ago(f.modified_ms, now)}</span>}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-4">
          <div role="radiogroup" aria-label={t("级别")} className="flex items-center gap-0.5">
            {(
              [
                ["all", t("全部"), undefined],
                ["error", t("错误"), errorsCount],
                ["warn", t("警告"), warnsCount],
              ] as const
            ).map(([id, label, n]) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={level === id}
                onClick={() => setLevel(id)}
                className={`inline-flex h-6 items-center gap-1 rounded-md px-2 text-[12px] outline-none ${level === id ? "bg-sel text-fg" : "text-muted hover:bg-hover"}`}
              >
                {label}
                {n != null && n > 0 && <span className={`tnum ${id === "error" ? "text-err" : "text-warn"}`}>{n}</span>}
              </button>
            ))}
          </div>
          <span aria-hidden className="h-4 w-px bg-line2" />
          <Button variant="icon" className="!h-6 !w-6" disabled={!errIdx.length} why={t("没有错误行")} title={t("上一个错误")} aria-label={t("上一个错误")} onClick={() => jump(-1)}>
            <ArrowUp size={13} className={errIdx.length ? "text-err" : ""} />
          </Button>
          <Button variant="icon" className="!h-6 !w-6" disabled={!errIdx.length} why={t("没有错误行")} title={t("下一个错误")} aria-label={t("下一个错误")} onClick={() => jump(1)}>
            <ArrowDown size={13} className={errIdx.length ? "text-err" : ""} />
          </Button>
          <span className="flex-1" />
          <label className="relative shrink-0">
            <Search size={12} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-faint" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t("搜索历史日志")}
              aria-label={t("搜索历史日志")}
              className={`h-6 w-[170px] rounded-md border border-line2 bg-panel pl-6 text-[12px] outline-none placeholder:text-faint focus:border-accent ${q ? "pr-6" : "pr-2"}`}
            />
            {q && (
              <button type="button" aria-label={t("清除搜索")} onClick={() => setQ("")} className="absolute right-1 top-1/2 flex h-4 w-4 -translate-y-1/2 items-center justify-center rounded text-faint hover:text-fg">
                <X size={11} />
              </button>
            )}
          </label>
          <Button
            className="!h-6 shrink-0 !px-2 !text-[12px]"
            disabled={!selectedFile || !parsed.lines.length}
            why={t("没有可复制的内容")}
            data-testid="history-copy-ai"
            data-tip={parsed.errors.length ? t("复制历史报错及前后上下文给 AI") : t("复制最近 150 行历史日志给 AI")}
            onClick={copyToolbarAi}
          >
            <Sparkles size={12} className="text-accent" />
            {t("复制给 AI")}
          </Button>
          <Button
            variant="icon"
            className="!h-6 !w-6"
            disabled={!rows.length}
            title={t("复制当前可见内容")}
            aria-label={t("复制历史日志")}
            onClick={() => void copyText(rows.map((l) => l.text).join("\n")).then((ok) => ok && notify(t("已复制当前可见日志")))}
          >
            <Copy size={13} />
          </Button>
          {selectedFile && (
            <Button
              variant="icon"
              className="!h-6 !w-6"
              title={hasVscode ? t("在 VS Code 中打开完整日志文件") : t("打开日志文件")}
              aria-label={hasVscode ? t("在编辑器中打开日志文件") : t("打开日志文件")}
              onClick={() => void openFullLogFile()}
            >
              <ExternalLink size={13} />
            </Button>
          )}
        </div>

        {content?.truncated && (
          <div className="flex shrink-0 items-center gap-2 border-b border-line bg-subtle px-4 py-1 text-[11px] text-muted">
            <span>{firstLine == null ? t("文件较大，只展示末尾 {linesCount} 行", { linesCount: content.lines.length }) : tr("文件共 {total_lines} 行，当前展示末尾 {linesCount} 行", { total_lines: content.total_lines, linesCount: content.lines.length })}</span>
            {selectedFile && (
              <button type="button" onClick={() => void openFullLogFile()} className="text-accent hover:underline">
                {t("打开完整文件")}
              </button>
            )}
          </div>
        )}

        {error && (
          <div role="alert" className="m-3 rounded-md bg-[var(--bad-bg)] px-3 py-2 text-[12px] text-err">
            {error}
          </div>
        )}

        <div
          ref={scroller}
          onContextMenu={(ev) => {
            ev.preventDefault();
            const sel = window.getSelection()?.toString().trim() ?? "";
            const items: MenuItem[] = [
              { id: "h-copy-sel", label: t("复制选中内容"), icon: <Copy size={13} />, hidden: !sel, onSelect: async () => (await copyText(sel)) && notify(t("已复制选中日志")) },
              { id: "h-copy-ai", label: t("复制上下文给 AI"), icon: <Sparkles size={13} className="text-accent" />, disabled: !rows.length, onSelect: () => void copyToolbarAi() },
              { separator: true },
              { id: "h-copy-all", label: t("复制全部可见日志"), icon: <FileText size={13} />, disabled: !rows.length, onSelect: async () => (await copyText(rows.map((x) => x.text).join("\n"))) && notify(t("已复制当前可见日志")) },
              { id: "h-open-vscode", label: hasVscode ? t("在 VS Code 中打开完整文件") : t("在资源管理器中显示"), icon: <ExternalLink size={13} />, hidden: !selectedFile, onSelect: () => void openFullLogFile() },
            ];
            histMenu.open({ x: ev.clientX, y: ev.clientY }, items);
          }}
          className="min-h-0 flex-1 overflow-auto bg-panel font-mono text-[12px]"
          data-testid="history-lines"
        >
          {loadingFile ? (
            <div className="space-y-2 p-4">
              {[0, 1, 2, 3, 4].map((i) => (
                <Skeleton key={i} className="h-4 w-full" />
              ))}
            </div>
          ) : error && !content ? null : !selectedFile ? (
            <div className="px-5 py-10 text-center font-sans text-[13px] text-muted">{t("从左侧选择一个日志文件查看")}</div>
          ) : rows.length === 0 ? (
            <div className="px-5 py-10 text-center font-sans text-[13px] text-muted">{t("没有符合条件的行")}</div>
          ) : (
            <div style={{ height: virt.getTotalSize(), minWidth: "100%", width: "max-content", position: "relative" }}>
              {virt.getVirtualItems().map((v) => {
                const l = rows[v.index];
                const isCur = v.index === cur;
                const block = l.level === "error" ? blockByLine.get(l.index) : undefined;
                return (
                  <div
                    key={l.index}
                    data-level={l.level ?? "info"}
                    onContextMenu={(ev) => {
                      ev.preventDefault();
                      ev.stopPropagation();
                      const sel = window.getSelection()?.toString().trim() ?? "";
                      const items: MenuItem[] = [
                        { id: "h-copy-sel", label: t("复制选中内容"), icon: <Copy size={13} />, hidden: !sel, onSelect: async () => (await copyText(sel)) && notify(t("已复制选中日志")) },
                        { id: "h-copy-line", label: t("复制当前行"), icon: <Copy size={13} />, onSelect: async () => (await copyText(l.text)) && notify(t("已复制当前行")) },
                        {
                          id: "h-copy-ai",
                          label: t("复制上下文给 AI"),
                          icon: <Sparkles size={13} className="text-accent" />,
                          onSelect: () => {
                            if (block) return void copyBlockForAi(block);
                            if (selectedFile && content) {
                              const md = formatDiskAiContext(selectedFile, parsed.lines, {
                                id: `line-${l.index}`,
                                startIndex: l.index,
                                endIndex: l.index,
                                headline: l.text,
                                lines: [l],
                              });
                              void copyText(md).then((ok) => ok && notify(t("已复制此行历史上下文给 AI")));
                            }
                          },
                        },
                        { separator: true },
                        { id: "h-copy-all", label: t("复制全部可见日志"), icon: <FileText size={13} />, disabled: !rows.length, onSelect: async () => (await copyText(rows.map((x) => x.text).join("\n"))) && notify(t("已复制当前可见日志")) },
                        { id: "h-open-vscode", label: hasVscode ? t("在 VS Code 中打开完整文件") : t("在资源管理器中显示"), icon: <ExternalLink size={13} />, hidden: !selectedFile, onSelect: () => void openFullLogFile() },
                      ];
                      histMenu.open({ x: ev.clientX, y: ev.clientY }, items);
                    }}
                    className={`group/hl absolute left-0 right-0 flex items-center gap-3 whitespace-pre px-4 ${l.level === "error" ? "bg-[var(--bad-bg)]" : l.level === "warn" ? "bg-[var(--warn-bg)]" : "hover:bg-hover"} ${isCur ? "outline outline-2 -outline-offset-2 outline-[var(--focus)]" : ""}`}
                    style={{ top: 0, height: ROW, transform: `translateY(${v.start}px)` }}
                  >
                    {l.level === "error" && <span aria-hidden className="absolute bottom-0 left-0 top-0 w-[2px] bg-[var(--bad-solid)]" />}
                    <span className="w-[42px] shrink-0 text-right text-[11px] text-faint tnum" data-testid="history-line-no">{firstLine == null ? "" : firstLine + l.index}</span>
                    <RichLogText text={l.text} cwd={selectedCwd} className={l.level === "error" ? "text-err" : "text-fg"} />
                    {block && (
                      <button
                        type="button"
                        onClick={() => void copyBlockForAi(block)}
                        title={t("复制这段历史报错及前后上下文给 AI")}
                        className="sticky right-3 ml-auto inline-flex h-[18px] shrink-0 items-center gap-1 rounded border border-line2 bg-panel px-1.5 font-sans text-[11px] text-fg opacity-0 transition-opacity hover:border-accent hover:text-accent focus-visible:opacity-100 group-hover/hl:opacity-100"
                      >
                        <Sparkles size={10} className="text-accent" />
                        {t("复制给 AI")}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
      {histMenu.node}
    </div>
  );
}
