import { GitCommitHorizontal, Info, Tag, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { createTag, revertCommits, runReset, runReword } from "../lib/gitlogactions";
import { RESET_MODES, resetHardWarning, resetPushedWarning, resetSummary, shortHash, subjectTooLong } from "../lib/gitlog";
import type { GitDialog } from "../lib/gitstore";
import { useStore } from "../lib/store";
import type { GitResetMode, GitResetPlan, GitTagCheck } from "../lib/types";
import { Button } from "./Button";
import { Err, useDebounced } from "./GitFormParts";
import { FieldError, Modal, RadioCard, Skeleton, TextInput } from "./ui";
import { t, tr } from "../lib/i18n";

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);
const DANGER = "btn-danger";

// ---- 将当前分支重置到此 ----------------------------------------------------------------------------------

/** The four modes of IDEA's Reset, with what it will do to the branch; Hard asks once more (in `runReset`). */
export function GitResetDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "reset" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const [plan, setPlan] = useState<GitResetPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<GitResetMode>("mixed");
  const [busy, setBusy] = useState(false);
  const group = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    api
      .gitResetPlan(pid, d.path, d.target)
      .then((p) => alive && setPlan(p))
      .catch((e) => alive && setError(msg(e)));
    return () => {
      alive = false;
    };
  }, [pid, d.path, d.target]);

  const hard = mode === "hard";
  const go = async () => {
    if (!plan || busy) return;
    setBusy(true);
    // (the dialog stays while a hard reset is being confirmed: backing out of that leaves the choice as it was)
    const ran = await runReset(d.path, plan, mode);
    if (ran) onClose();
    else setBusy(false);
  };
  // arrows move the choice (the four cards are one radio group)
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void go();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const i = RESET_MODES.findIndex((m) => m.id === mode);
    const next = RESET_MODES[(i + (e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : RESET_MODES.length - 1)) % RESET_MODES.length].id;
    setMode(next);
    setTimeout(() => group.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus());
  };
  const pushed = plan ? resetPushedWarning(plan) : null;

  return (
    <Modal
      title={plan ? t("将 {p0} 重置到 {to}", { p0: plan.detached ? "HEAD" : `'${plan.cur}'`, to: plan.to }) : t("重置当前分支")}
      width={540}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="reset-ok" disabled={!plan} busy={busy} className={hard ? DANGER : ""} onClick={() => void go()}>
            {hard ? t("硬重置…") : t("重置")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4" data-testid="reset-body">
        {error ? (
          <Err>{error}</Err>
        ) : !plan ? (
          <div className="space-y-2" aria-busy="true">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-1/2" />
          </div>
        ) : (
          <>
            <div className="flex min-w-0 items-center gap-2 rounded-xl border border-line bg-panel2 px-3 py-2 text-[13px]">
              <GitCommitHorizontal size={14} className="shrink-0 text-muted" aria-hidden />
              <span className="shrink-0 font-mono text-[12px]">{plan.to}</span>
              <span className="min-w-0 truncate" title={plan.subject}>
                {plan.subject}
              </span>
            </div>
            <p className="m-0 text-[13px] leading-6" data-testid="reset-summary">
              {resetSummary(plan)}
            </p>
            {pushed && (
              <p role="status" className="m-0 flex items-start gap-2 rounded-xl border border-[var(--warn-bd)] bg-[var(--warn-bg)] px-3 py-2 text-[13px] text-warn" data-testid="reset-pushed">
                <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden />
                {pushed}
              </p>
            )}
            <div ref={group} role="radiogroup" aria-label={t("重置方式")} className="space-y-2" onKeyDown={onKey}>
              {RESET_MODES.map((m) => (
                <div key={m.id} data-testid={`reset-mode-${m.id}`} data-checked={mode === m.id}>
                  <RadioCard checked={mode === m.id} onSelect={() => setMode(m.id)} title={m.label} desc={m.desc} />
                </div>
              ))}
            </div>
            {hard && (
              <p role="alert" className="m-0 flex items-start gap-2 text-[13px] text-err" data-testid="reset-hard-warning">
                <TriangleAlert size={14} className="mt-0.5 shrink-0" aria-hidden />
                {resetHardWarning(plan)}
              </p>
            )}
            <p className="m-0 text-[12px] text-muted">{tr("相当于 {span}", { span: <span className="font-mono">git reset --{mode} {plan.to}</span> })}</p>
          </>
        )}
      </div>
    </Modal>
  );
}

// ---- 编辑消息 ----------------------------------------------------------------------------------------------

export function GitRewordDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "reword" }>; onClose: () => void }) {
  const [text, setText] = useState(d.message);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    // the caret is at the start of the first line (the subject is what gets fixed most)
    area.current?.focus();
    area.current?.setSelectionRange(0, 0);
  }, []);
  const unchanged = text.trim() === d.message.trim();
  const empty = !text.trim();
  const submit = async () => {
    if (unchanged || empty || busy) return;
    setBusy(true);
    setError(null);
    const e = await runReword(d.path, d.hash, text);
    if (e) {
      setError(e);
      setBusy(false);
    } else onClose();
  };
  return (
    <Modal
      title={t("编辑提交消息")}
      width={580}
      onClose={onClose}
      footer={
        <>
          <span className="mr-auto text-[12px] text-faint">{t("Ctrl+Enter 确定")}</span>
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="reword-ok" disabled={unchanged || empty} why={empty ? t("提交消息不能为空") : unchanged ? t("消息没有更改") : undefined} busy={busy} onClick={() => void submit()}>
            {t("确定")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4">
        <div className="flex items-center gap-2 text-[13px] text-muted">
          <GitCommitHorizontal size={14} className="shrink-0" aria-hidden />
          <span className="font-mono text-[12px] text-fg" data-testid="reword-hash">
            {shortHash(d.hash)}
          </span>
        </div>
        <div>
          <label htmlFor="reword-text" className="mb-1.5 block text-[13px] ">
            {t("提交消息")}
          </label>
          <textarea
            id="reword-text"
            ref={area}
            data-testid="reword-text"
            value={text}
            rows={8}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              }
            }}
            className="block max-h-[320px] min-h-[140px] w-full resize-y rounded-lg border border-line bg-panel px-2.5 py-2 font-mono text-[13px] leading-[19px] outline-none focus:border-pine"
          />
          <div className="mt-1 min-h-[18px] text-[12px] text-faint" data-testid="reword-hint">
            {subjectTooLong(text) ? t("第一行超过 72 个字符") : ""}
          </div>
        </div>
        <p className="m-0 flex items-start gap-1.5 text-[12px] leading-5 text-muted" data-testid="reword-note">{tr("{info}只改消息：文件、作者和时间不变，工作区和暂存区都不会动。{p1}", { info: <Info size={13} className="mt-1 shrink-0" aria-hidden />, p1: d.above > 0 ? t("它上面的 {above} 个提交会一起重新生成，哈希会变；还没有推送，所以不影响别人。", { above: d.above }) : t("这个提交的哈希会变。") })}</p>
        {error && <Err>{error}</Err>}
      </div>
    </Modal>
  );
}

// ---- 新建标签 ----------------------------------------------------------------------------------------------

export function GitTagDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "tag" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const [name, setName] = useState("");
  const [message, setMessage] = useState("");
  const [check, setCheck] = useState<GitTagCheck | null>(null);
  const [late, setLate] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const typed = useDebounced(name.trim(), 180);
  useEffect(() => setLate(null), [name]);
  useEffect(() => {
    if (!typed) return setCheck(null);
    let alive = true;
    api
      .gitCheckTagName(pid, d.path, typed)
      .then((c) => alive && setCheck(c))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pid, d.path, typed]);
  const pending = name.trim() !== typed || (!!typed && !check);
  const error = late ?? (!name.trim() ? null : check && !check.valid ? check.error : check?.exists ? t("已经有名为 {typed} 的标签", { typed }) : null);
  const ready = !!name.trim() && !busy && (pending || (!!check?.valid && !check.exists));
  const annotated = !!message.trim();
  const submit = async () => {
    const n = name.trim();
    if (!n || busy) return;
    // (Enter right after typing: the check of the field may not be back yet, so it is asked again)
    const c = typed === n && check ? check : await api.gitCheckTagName(pid, d.path, n).catch(() => null);
    if (!c) return;
    if (!c.valid || c.exists) return setLate(c.valid ? t("已经有名为 {n} 的标签", { n }) : (c.error ?? t("不是合法的标签名")));
    setBusy(true);
    const e = await createTag(d.path, d.hash, n, message);
    if (e) {
      setLate(e);
      setBusy(false);
    } else onClose();
  };
  return (
    <Modal
      title={t("新建标签")}
      width={500}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="tag-ok" disabled={!ready} busy={busy} onClick={() => void submit()}>
            {t("创建标签")}
          </Button>
        </>
      }
    >
      <form
        className="space-y-3.5 px-5 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="flex items-center gap-2 text-[13px] text-muted">{tr("{tag}打在提交 {span} 上", { tag: <Tag size={14} className="shrink-0" aria-hidden />, span: <span className="font-mono text-[12px] text-fg">{shortHash(d.hash)}</span> })}</div>
        <div>
          <label htmlFor="gtag-name" className="mb-1.5 block text-[13px] ">
            {t("标签名")}
          </label>
          <TextInput id="gtag-name" autoFocus data-testid="tag-name" className="font-mono" placeholder={t("例如 v1.2.0")} value={name} invalid={!!error} onChange={(e) => setName(e.target.value)} aria-describedby="gtag-err" />
          <div id="gtag-err" className="min-h-[18px]">
            <FieldError>{error}</FieldError>
            {!error && check?.valid && !check.exists && typed === name.trim() && <div className="mt-1 text-[12px] text-ok">{t("名称可用")}</div>}
          </div>
        </div>
        <div>
          <label htmlFor="gtag-msg" className="mb-1.5 block text-[13px] ">{tr("消息 {span}", { span: <span className="font-normal text-muted">{t("（可选，填写后创建附注标签）")}</span> })}</label>
          <textarea
            id="gtag-msg"
            data-testid="tag-message"
            rows={3}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            className="block max-h-[200px] min-h-[64px] w-full resize-y rounded-lg border border-line bg-panel px-2.5 py-2 text-[13px] leading-[19px] outline-none focus:border-pine"
          />
        </div>
        <p className="m-0 text-[12px] text-muted">{tr("相当于 {span}。标签不会推送。", { span: <span className="font-mono">{annotated ? `git tag -a ${typed || t("<标签名>")} ${shortHash(d.hash)}` : `git tag ${typed || t("<标签名>")} ${shortHash(d.hash)}`}</span> })}</p>
      </form>
    </Modal>
  );
}

// ---- 还原合并提交 ------------------------------------------------------------------------------------------

/** A merge commit is reverted against one of its parents: which side is the mainline that stays. */
export function GitRevertDialog({ d, onClose }: { d: Extract<GitDialog, { kind: "revert" }>; onClose: () => void }) {
  const [mainline, setMainline] = useState(1);
  const go = () => {
    onClose();
    void revertCommits(d.path, [d.hash], mainline);
  };
  return (
    <Modal
      title={t("还原合并提交 {shortHash}", { shortHash: shortHash(d.hash) })}
      width={520}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="revert-ok" onClick={go}>
            {t("还原")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4" role="radiogroup" aria-label={t("主线父提交")}>
        <p className="m-0 text-[13px] leading-5 text-muted">{t("还原合并提交时，选一边作为主线保留，另一边带进来的更改会被撤销。通常选第一个（合并时所在的分支）。")}</p>
        {d.parents.map((p, i) => (
          <div key={p.hash} data-testid="revert-parent">
            <RadioCard checked={mainline === i + 1} onSelect={() => setMainline(i + 1)} title={t("父提交 {p0}{p1}　{shortHash}", { p0: i + 1, p1: i === 0 ? t("（默认）") : "", shortHash: shortHash(p.hash) })} desc={p.subject || undefined} />
          </div>
        ))}
      </div>
    </Modal>
  );
}
