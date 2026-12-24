import { Check, Clock, Copy, Ellipsis, Info, TriangleAlert, UserRound } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { copyText } from "../lib/clipboard";
import { api } from "../lib/api";
import { includedFiles, mergeSelection } from "../lib/gitchanges";
import { filterHistory, inspectMessage } from "../lib/gittools";
import { keyFor } from "../lib/gitactions";
import type { GitMessageEntry } from "../lib/types";
import { useMenu } from "./Menu";
import { openPush } from "../lib/gitactions";
import { commitSelected, opsOf, rememberTyped, startAmend, stopAmend, typedMessages, useGitUi, useWt } from "../lib/gitstore";
import { useStore } from "../lib/store";
import type { GitLastCommit, GitStatus, GitStatusEntry } from "../lib/types";
import { Button } from "./Button";
import { anchorOf, Popup } from "./popup";
import { InfoTip, Modal } from "./ui";
import { t, tr } from "../lib/i18n";

interface Props {
  path: string;
  status: GitStatus;
  /** the files of the list that can be committed (conflicts and ignored files are not among them) */
  entries: GitStatusEntry[];
  last: GitLastCommit | null;
  /** the textarea gets the focus when this changes (Alt+0, 提交 from the empty state) */
  focusTick: number;
}

const GLOBAL_NAME = () => t("git config --global user.name \"你的名字\"");
const GLOBAL_MAIL = 'git config --global user.email "you@example.com"';

/** 提交面板: message, amend, author, 提交 and 提交并推送…, history, hook failures. */
export function GitCommitPanel({ path, status, entries, last, focusTick }: Props) {
  const wt = useWt(path);
  const patchWt = useGitUi((s) => s.patchWt);
  const ops = useGitUi((s) => s.ops);
  const notify = useStore((s) => s.notify);
  const area = useRef<HTMLTextAreaElement>(null);
  const clock = useRef<HTMLButtonElement>(null);
  const [history, setHistory] = useState(false);
  // the hint about an empty message waits until the box was used (it is not shown on a fresh panel)
  const [touched, setTouched] = useState(false);
  const menu = useMenu(t("提交选项"));
  const opts = useRef<HTMLButtonElement>(null);
  // 添加 Signed-off-by: remembered per repository
  const signKey = `kovra.git.signoff.${keyFor(path)}`;
  const [signoff, setSignoff] = useState(() => {
    try {
      return localStorage.getItem(signKey) === "1";
    } catch {
      return false;
    }
  });
  const setSign = (v: boolean) => {
    setSignoff(v);
    try {
      localStorage.setItem(signKey, v ? "1" : "0");
    } catch {
      /* not remembered */
    }
  };
  const [hook, setHook] = useState<{ push: boolean; output: string } | null>(null);
  const merging = status.operation === "merge";
  const included = useMemo(() => includedFiles(entries, merging ? mergeSelection(wt.sel, entries) : wt.sel), [entries, wt.sel, merging]);
  const busy = opsOf(ops, path).length > 0;
  const noUser = !status.user_name || !status.user_email;
  // a rebase that waits at an `edit` / `break` takes commits (that is what it waits for); a conflict does not
  const stopped = status.operation === "rebase" && !!status.op_detail?.stop;
  const blocked = (status.operation === "rebase" && !stopped) || status.operation === "cherry-pick" || status.operation === "revert" || status.operation === "am";
  const msg = wt.message;
  const amend = wt.amend;

  useEffect(() => {
    if (focusTick) area.current?.focus();
  }, [focusTick]);
  // the textarea grows with its text, up to 8 lines
  useEffect(() => {
    const a = area.current;
    if (!a) return;
    a.style.height = "auto";
    a.style.height = `${Math.min(a.scrollHeight, 8 * 19 + 14)}px`;
  }, [msg]);

  const why = (push: boolean): string | undefined => {
    if (busy) return t("正在进行另一项操作");
    if (blocked) return t("正在进行{p0}，请先用页顶的状态条继续或中止它", { p0: status.operation === "rebase" ? t("变基") : status.operation === "revert" ? t("还原") : status.operation === "am" ? t("应用补丁") : t("优选") });
    if (noUser) return t("还没有配置 user.name / user.email，不能提交");
    if (merging && amend) return t("正在合并，不能修正上一次提交");
    if (!msg.trim()) return t("请填写提交消息");
    if (!included.length && !amend && !merging) return t("没有勾选要提交的更改");
    if (push && !status.branch) return t("现在不在任何分支上，不能推送");
    return undefined;
  };

  const go = async (push: boolean, noVerify = false) => {
    if (why(push)) return;
    // 提交并推送…: the commit first, then the push dialog (an amended, already pushed commit asks for a forced push there)
    const pushedAmend = amend && !!last?.pushed;
    const end = await commitSelected({ path, entries, status, message: msg.trim(), amend, push: false, noVerify, signoff });
    if (end.kind === "hook") setHook({ push, output: end.output });
    else setHook(null);
    if (end.kind === "ok") {
      area.current?.blur();
      if (push) openPush(path, undefined, pushedAmend, pushedAmend ? t("刚才修正的提交之前已经推送过：远程上还是旧的提交，需要强制推送（--force-with-lease）才能同步。") : undefined);
    }
  };

  const toggleAmend = (v: boolean) => (v ? startAmend(path, last) : stopAmend(path));
  // (git does not amend while a merge is in progress)
  const amendWhy = merging ? t("正在合并，不能修正上一次提交") : undefined;

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      void go(false);
    } else if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "m") {
      e.preventDefault();
      setHistory(true);
    }
  };

  const notes = msg.trim() || (touched && (included.length || amend)) ? inspectMessage(msg) : [];
  const commitWhy = why(false);
  const pushWhy = why(true);

  return (
    <div className="shrink-0 border-t border-line bg-panel px-3 pb-2.5 pt-2" data-testid="commit-panel">
      <div className="relative">
        <textarea
          ref={area}
          rows={2}
          value={msg}
          onChange={(e) => (setTouched(true), patchWt(path, { message: e.target.value }))}
          onKeyDown={onKey}
          aria-label={t("提交消息")}
          data-testid="commit-message"
          placeholder={amend ? t("修改上一次提交的消息") : t("提交消息（Ctrl+Enter 提交）")}
          className="block max-h-[166px] min-h-[52px] w-full resize-none rounded-lg border border-line bg-panel px-2.5 py-[7px] pr-8 text-[13px] leading-[19px] outline-none placeholder:text-faint focus:border-pine"
        />
        <button
          ref={clock}
          type="button"
          aria-label={t("提交消息历史")}
          data-testid="commit-history"
          data-tip={t("提交消息历史（Ctrl+M）")}
          onClick={() => setHistory((v) => !v)}
          className="absolute right-1.5 top-1.5 flex h-6 w-6 items-center justify-center rounded-md text-muted hover:bg-sel hover:text-fg"
        >
          <Clock size={14} />
        </button>
      </div>
      {notes.map((n) => (
        <div key={n.text} className={`mt-1 flex items-center gap-1.5 text-[12px] ${n.level === "warn" ? "text-warn" : "text-muted"}`} data-testid={n.level === "warn" ? "msg-empty" : n.text === t("第二行应该是空行（标题和正文之间）") ? "subject-blank" : "subject-long"} role="status">
          <Info size={12} className="shrink-0" aria-hidden />
          {n.text}
        </div>
      ))}
      {stopped && (
        <div className="mt-1.5 rounded-lg border border-[var(--warn-bd)] bg-[var(--warn-bg)] px-2.5 py-1.5 text-[12px] leading-[1.45] text-warn" data-testid="stop-note" role="status">{tr("变基停在 {short}：勾上「修正上一次提交」把更改并进它，或者直接提交（新提交会插在它后面）。完成后在页顶点「继续」。", { short: status.op_detail?.stop?.short })}</div>
      )}
      <div className="mt-1.5 flex min-w-0 items-center gap-1.5">
        <label data-tip={amendWhy} className="flex w-fit min-w-0 cursor-pointer items-center gap-2 text-[13px]">{tr("{input}修正上一次提交{p1}", { input: <input type="checkbox" data-testid="amend" checked={amend} disabled={!last || busy || (merging && !amend)} onChange={(e) => toggleAmend(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />, p1: last && <span className="max-w-[170px] truncate text-[12px] text-faint">{last.hash.slice(0, 7)} {last.subject}</span> })}</label>
        <InfoTip text={t("把勾选的更改并进上一次提交，还可以改它的消息，不会新建提交。已推送的提交修正后需要强制推送。")} />
      </div>
      {amend && last?.pushed && (
        <div className="mt-1.5 flex items-start gap-1.5 rounded-lg border border-[var(--warn-bd)] bg-[var(--warn-bg)] px-2.5 py-1.5 text-[12px] leading-[1.45] text-warn" data-testid="amend-pushed" role="status">
          <TriangleAlert size={13} className="mt-0.5 shrink-0" />
          <span>{t("这个提交已经推送，修正后需要强制推送。")}</span>
        </div>
      )}
      {merging && (
        <div className="mt-1.5 rounded-lg border border-line bg-panel2 px-2.5 py-1.5 text-[12px] leading-[1.45] text-muted" data-testid="merge-note">
          {t("正在合并：解决冲突并标记为已解决后，提交会生成合并提交。合并带来的（已暂存的）更改都会进这个提交，不能取消勾选。")}
        </div>
      )}
      {noUser ? (
        <div className="mt-2 rounded-lg border border-[var(--warn-bd)] bg-[var(--warn-bg)] px-2.5 py-2 text-[12px] leading-[1.5]" data-testid="no-user" role="alert">
          <div className="flex items-center gap-1.5  text-warn">
            <TriangleAlert size={13} className="shrink-0" /> {t("还没有配置提交者身份")}
          </div>
          <div className="mt-1 text-muted">{t("在终端里执行下面两行（换成你的名字和邮箱）：")}</div>
          {[GLOBAL_NAME(), GLOBAL_MAIL].map((c) => (
            <div key={c} className="mt-1 flex items-center gap-1.5 rounded-md border border-line bg-panel px-2 py-1">
              <code className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg">{c}</code>
              <button type="button" aria-label={t("复制命令")} data-tip={t("复制命令")} onClick={async () => (await copyText(c)) && notify(t("已复制命令"))} className="shrink-0 text-muted hover:text-fg">
                <Copy size={12} />
              </button>
            </div>
          ))}
        </div>
      ) : (
        <div className="mt-1.5 flex items-center gap-1.5 text-[12px] text-faint" data-testid="commit-author">
          <UserRound size={12} className="shrink-0" aria-hidden />
          <span className="min-w-0 truncate" title={`${status.user_name} <${status.user_email}>`}>{tr("作者：{user_name} <{user_email}>", { user_name: status.user_name, user_email: status.user_email })}</span>
        </div>
      )}
      <div className="mt-2 flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[12px] text-faint" data-testid="commit-count" aria-live="polite">
          {included.length ? t("已勾选 {includedCount} 个文件", { includedCount: included.length }) : t("没有勾选文件")}
        </span>
        <Button variant="primary" data-testid="commit-btn" busy={busy && false} disabled={!!commitWhy} why={commitWhy} onClick={() => void go(false)}>
          {amend ? t("修正提交") : t("提交")}
        </Button>
        <Button data-testid="commit-push-btn" disabled={!!pushWhy} why={pushWhy} onClick={() => void go(true)}>
          {amend ? t("修正并推送…") : t("提交并推送…")}
        </Button>
        <button
          ref={opts}
          type="button"
          aria-label={t("提交选项")}
          aria-haspopup="menu"
          data-testid="commit-options"
          data-tip={t("提交选项")}
          onClick={() => {
            const r = opts.current?.getBoundingClientRect();
            menu.open(anchorOf(opts.current!) ?? { x: r?.right ?? 200, y: r?.top ?? 200 }, [
              {
                id: "signoff",
                label: t("签名提交（Signed-off-by）"),
                icon: signoff ? <Check size={14} /> : <span className="inline-block w-[14px]" />,
                tip: t("在提交消息末尾加一行 Signed-off-by: 名字 <邮箱>，声明你有权提交这段代码。只有项目要求时才需要（如 Linux 内核），公司项目一般不用。"),
                onSelect: () => setSign(!signoff),
              },
            ]);
          }}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line2 text-muted hover:bg-sel hover:text-fg"
        >
          <Ellipsis size={15} />
        </button>
      </div>
      {menu.node}
      {history && (
        <HistoryPopup
          anchor={clock.current ? anchorOf(clock.current) : { x: 100, y: 100 }}
          path={path}
          ignore={clock.current}
          onClose={() => {
            setHistory(false);
            area.current?.focus();
          }}
          onPick={(m) => {
            if (msg.trim() !== m.trim() && msg.trim() !== wt.amendOf?.message.trim()) rememberTyped(path, msg);
            patchWt(path, { message: m });
            setHistory(false);
            setTimeout(() => area.current?.focus(), 0);
          }}
        />
      )}
      {hook && (
        <HookFailed
          output={hook.output}
          push={hook.push}
          onCancel={() => setHook(null)}
          onSkip={() => {
            const push = hook.push;
            setHook(null);
            void go(push, true);
          }}
        />
      )}
    </div>
  );
}

/** 提交消息历史 (Ctrl+M): the messages of the user's own commits here and what Kovra committed with, a search box, Enter fills the message. */
function HistoryPopup({ anchor, path, ignore, onClose, onPick }: { anchor: ReturnType<typeof anchorOf>; path: string; ignore: Element | null; onClose: () => void; onPick: (m: string) => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const [all, setAll] = useState<GitMessageEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [at, setAt] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let alive = true;
    api
      .gitMessageHistory(pid, path)
      .then((l) => {
        if (!alive) return;
        const typed = typedMessages(path);
        const has = new Set(typed.map((m) => m.trim()));
        setAll([...typed.map((message): GitMessageEntry => ({ message, source: "draft" })), ...l.filter((m) => !has.has(m.message.trim()))]);
      })
      .catch((e) => alive && setError(String(e instanceof Error ? e.message : e)));
    return () => {
      alive = false;
    };
  }, [pid, path]);
  useEffect(() => input.current?.focus({ preventScroll: true }), []);
  const list = useMemo(() => filterHistory(all ?? [], q), [all, q]);
  useEffect(() => setAt(0), [q]);
  useEffect(() => {
    box.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [at]);
  return (
    <Popup
      anchor={anchor}
      align="end"
      ignore={ignore}
      onClose={onClose}
      panelRef={box}
      tabIndex={-1}
      role="dialog"
      aria-label={t("提交消息历史")}
      data-testid="history-popup"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "ArrowDown") (e.preventDefault(), setAt((i) => Math.min(i + 1, list.length - 1)));
        else if (e.key === "ArrowUp") (e.preventDefault(), setAt((i) => Math.max(i - 1, 0)));
        else if (e.key === "PageDown") (e.preventDefault(), setAt((i) => Math.min(i + 6, list.length - 1)));
        else if (e.key === "PageUp") (e.preventDefault(), setAt((i) => Math.max(i - 6, 0)));
        else if (e.key === "Enter" && list[at]) (e.preventDefault(), onPick(list[at].message));
        else if (e.key === "Tab") (e.preventDefault(), onClose());
      }}
      className="flex w-[380px] max-h-[360px] max-w-[88vw] flex-col p-1"
    >
      <input
        ref={input}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        aria-label={t("搜索提交消息")}
        data-testid="history-search"
        placeholder={t("搜索最近 50 条提交消息")}
        className="mb-1 h-8 w-full shrink-0 rounded-lg border border-line bg-panel px-2.5 text-[13px] outline-none placeholder:text-faint focus:border-pine"
      />
      <div role="listbox" aria-label={t("提交消息")} className="min-h-0 flex-1 overflow-y-auto">
        {!all && !error && <div className="px-2.5 py-3 text-[13px] text-muted">{t("正在读取…")}</div>}
        {error && <div className="px-2.5 py-3 text-[13px] text-err">{error}</div>}
        {all && all.length === 0 && <div className="px-2.5 py-3 text-[13px] text-muted">{t("还没有提交消息。你在这个仓库里提交之后，它们会出现在这里。")}</div>}
        {all && all.length > 0 && list.length === 0 && <div className="px-2.5 py-3 text-[13px] text-muted" data-testid="history-none">{t("没有匹配的提交消息")}</div>}
        {list.map((m, i) => (
          <button
            key={m.message}
            type="button"
            role="option"
            aria-selected={i === at}
            data-active={i === at || undefined}
            data-testid="history-item"
            title={m.message}
            onMouseMove={() => setAt(i)}
            onClick={() => onPick(m.message)}
            className={`flex w-full items-start gap-2 rounded-lg px-2.5 py-1.5 text-left text-[13px] ${i === at ? "bg-hover" : ""}`}
          >
            <span className="min-w-0 flex-1">
              <span className="block truncate">{m.message.split("\n")[0]}</span>
              {m.message.includes("\n") && <span className="block truncate text-[12px] text-faint">{m.message.split("\n").slice(1).join(" ").trim() || "…"}</span>}
            </span>
            {m.source === "draft" && <span className="mt-0.5 shrink-0 rounded border border-line px-1 text-[11px] text-muted">{t("本机")}</span>}
          </button>
        ))}
      </div>
    </Popup>
  );
}

/** The commit hook refused: what it printed, and (after a second confirmation) the way past it. */
function HookFailed({ output, push, onCancel, onSkip }: { output: string; push: boolean; onCancel: () => void; onSkip: () => void }) {
  const [sure, setSure] = useState(false);
  return (
    <Modal
      title={t("提交钩子没有通过")}
      width={600}
      onClose={onCancel}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onCancel} data-testid="hook-cancel">
            {t("取消")}
          </Button>
          {sure ? (
            <Button variant="primary" className="btn-danger" data-testid="hook-skip-confirm" onClick={onSkip}>{tr("确认跳过，{p0}", { p0: push ? t("提交并推送") : t("提交") })}</Button>
          ) : (
            <Button data-testid="hook-skip" onClick={() => setSure(true)}>
              {t("跳过钩子再提交")}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-3 px-5 py-4 text-[13px] leading-6">
        <p className="m-0">{t("提交钩子报错，提交没有创建。修好后再提交，或跳过钩子。")}</p>
        <pre className="m-0 max-h-[260px] overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-lg border border-line bg-subtle px-3 py-2 font-mono text-[12px] leading-[1.55]" data-testid="hook-output">
          {output}
        </pre>
        {sure && (
          <div className="flex items-start gap-2 rounded-xl border border-[var(--err-bd)] bg-[var(--err-bg)] px-3.5 py-2.5 text-[13px] text-err" role="alert">
            <TriangleAlert size={15} className="mt-0.5 shrink-0" />
            <span>{t("跳过钩子会绕过项目的检查（如代码风格、测试）。确定跳过吗？")}</span>
          </div>
        )}
      </div>
    </Modal>
  );
}
