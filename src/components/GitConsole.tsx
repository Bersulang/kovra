import { ChevronRight, Copy, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { useGitUi } from "../lib/gitstore";
import { useStore } from "../lib/store";
import type { GitConsoleEntry } from "../lib/types";
import { Button } from "./Button";
import { Modal } from "./ui";
import { paren, t, tr } from "../lib/i18n";

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const clock = (ms: number) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
};
const took = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

const asText = (e: GitConsoleEntry) => `[${clock(e.at)}] ${e.dir}\n$ ${e.command}\n${e.output ? `${e.output}\n` : ""}→ ${e.cancelled ? t("已取消") : e.code === 0 ? t("成功") : t("退出码 {p0}", { p0: e.code ?? "?" })}${paren(took(e.millis))}`;

/** Git 控制台: every git command Kovra ran, with its duration and output. */
export function GitConsole() {
  const close = useGitUi((s) => s.setConsole);
  const notify = useStore((s) => s.notify);
  const [all, setAll] = useState<GitConsoleEntry[] | null>(null);
  const [reads, setReads] = useState(true);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    let live = true;
    const load = () =>
      api
        .gitConsole()
        .then((l) => live && setAll(l))
        .catch(() => undefined);
    void load();
    const timer = setInterval(load, 1000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);

  const shown = useMemo(() => (all ?? []).filter((e) => reads || !e.read_only), [all, reads]);
  // new lines keep the list at its end, unless the user scrolled up to read
  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [shown.length]);

  return (
    <Modal
      title={t("Git 控制台")}
      width={900}
      onClose={() => close(false)}
      badges={<span className="text-[12px] text-faint">{t("Kovra 执行过的每条 git 命令")}</span>}
      footer={
        <>
          <label className="flex cursor-pointer items-center gap-2 text-[13px] text-muted">{tr("{input}显示只读命令（status、log 等）", { input: <input type="checkbox" data-testid="console-reads" checked={reads} onChange={(e) => setReads(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" /> })}</label>
          <span className="flex-1" />
          <span className="text-[12px] tabular-nums text-faint" data-testid="console-count">{tr("{shownCount} 条", { shownCount: shown.length })}</span>
          <Button
            data-testid="console-copy"
            disabled={!shown.length}
            onClick={async () => (await copyText(shown.map(asText).join("\n\n"))) && notify(t("已复制控制台内容"))}
          >
            <Copy size={14} /> {t("复制全部")}
          </Button>
          <Button
            data-testid="console-clear"
            disabled={!shown.length}
            onClick={() => {
              void api.gitConsoleClear().then(() => setAll([]));
              setOpen(new Set());
            }}
          >
            <Trash2 size={14} /> {t("清空")}
          </Button>
        </>
      }
    >
      <div
        ref={box}
        data-testid="console-list"
        onScroll={(e) => (stick.current = e.currentTarget.scrollHeight - e.currentTarget.scrollTop - e.currentTarget.clientHeight < 24)}
        className="h-[min(520px,62vh)] overflow-auto bg-subtle px-4 py-3 font-mono text-[12px] leading-[1.55]"
      >
        {all && shown.length === 0 && <div className="py-10 text-center font-sans text-[13px] text-muted">{t("还没有记录。在 Git 页里做些什么，命令会出现在这里。")}</div>}
        {shown.map((e) => {
          const lines = e.output ? e.output.split("\n") : [];
          const long = lines.length > 4;
          const isOpen = open.has(e.id);
          const ok = e.code === 0 && !e.cancelled;
          return (
            <div key={e.id} data-testid="console-entry" data-ok={ok} className="mb-3">
              <div className="flex items-baseline gap-2">
                <span className="shrink-0 text-faint">{clock(e.at)}</span>
                <span className="min-w-0 break-all  text-fg" data-testid="console-command">
                  <span className="text-faint">$ </span>
                  {e.command}
                </span>
                <span className="ml-auto shrink-0 pl-2 font-sans text-[12px]">
                  <span className={ok ? "text-ok" : "text-err"}>{e.cancelled ? t("已取消") : ok ? t("成功") : t("退出码 {p0}", { p0: e.code ?? "?" })}</span>
                  <span className="text-faint"> · {took(e.millis)}</span>
                </span>
              </div>
              <div className="truncate pl-[84px] text-[11px] text-faint" title={e.dir}>
                {e.dir}
              </div>
              {lines.length > 0 && (
                <div className="pl-[84px]">
                  <pre className={`m-0 whitespace-pre-wrap [overflow-wrap:anywhere] text-muted ${long && !isOpen ? "max-h-[6.2em] overflow-hidden" : ""}`}>{e.output}</pre>
                  {long && (
                    <button type="button" aria-expanded={isOpen} onClick={() => setOpen((s) => (s.has(e.id) ? new Set([...s].filter((x) => x !== e.id)) : new Set(s).add(e.id)))} className="mt-0.5 inline-flex items-center gap-0.5 font-sans text-[12px] text-pine hover:underline dark:text-sprout">
                      <ChevronRight size={12} className={`transition-transform ${isOpen ? "rotate-90" : ""}`} aria-hidden />
                      {isOpen ? t("收起") : t("展开全部 {linesCount} 行", { linesCount: lines.length })}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </Modal>
  );
}
