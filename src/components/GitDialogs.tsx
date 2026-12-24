import { BranchFilesDialog, ContinueDirtyDialog, DropCommitsDialog, GotoDialog, MergeDialog, PatchApplyDialog, PatchCreateDialog, RebaseOntoDialog, ShelveDialog, SquashDialog } from "./GitToolDialogs";
import { ArrowRight, ChevronDown, GitBranch, Info, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { checkout, forceCheckout, integrate, pushNow, rememberMethod, renameBranch, runUpdate } from "../lib/gitactions";
import { fileList } from "../lib/gitbranches";
import { ask, useGitUi, type GitDialog } from "../lib/gitstore";
import { useStore } from "../lib/store";
import type { GitBranches, GitCommit, GitFile, GitNameCheck, GitPushPreview, GitRevInfo, GitUpdateMethod } from "../lib/types";
import { Button } from "./Button";
import { CommitList, FileList, ListSkeleton, RefDiff } from "./GitRefParts";
import { Err, useDebounced } from "./GitFormParts";
import { GitResetDialog, GitRevertDialog, GitRewordDialog, GitTagDialog } from "./GitLogDialogs";
import { GitConflictsDialog } from "./GitConflicts";
import { GitRebaseDialog } from "./GitRebase";
import { GitRemotesDialog } from "./GitRemotes";
import { GitCompareRefsDialog } from "./GitCompareRefs";
import { TagDeleteDialog, TagPushDialog } from "./GitTagDialogs";
import { StashBranchDialog, StashDialog, StashRefusedDialog, UnstashDialog } from "./GitStashDialogs";
import { Menu, type MenuItem } from "./Menu";
import { anchorOf } from "./popup";
import { FieldError, Modal, RadioCard, Select, TextInput, type SelectOption } from "./ui";
import { colon, lang, paren, t, tr } from "../lib/i18n";

const msg = (e: unknown) => String(e instanceof Error ? e.message : e);

/** The dialogs of the Git page (one at a time, from `useGitUi().dialog`). */
export function GitDialogs() {
  const d = useGitUi((s) => s.dialog);
  const close = () => useGitUi.getState().setDialog(null);
  if (!d) return null;
  switch (d.kind) {
    case "newBranch":
      return <NewBranch d={d} onClose={close} />;
    case "rename":
      return <Rename d={d} onClose={close} />;
    case "checkoutRef":
      return <CheckoutRef d={d} onClose={close} />;
    case "smart":
      return <Smart d={d} onClose={close} />;
    case "update":
      return <UpdateAsk d={d} onClose={close} />;
    case "push":
      return <Push d={d} onClose={close} />;
    case "rejected":
      return <Rejected d={d} onClose={close} />;
    case "reset":
      return <GitResetDialog d={d} onClose={close} />;
    case "reword":
      return <GitRewordDialog d={d} onClose={close} />;
    case "tag":
      return <GitTagDialog d={d} onClose={close} />;
    case "revert":
      return <GitRevertDialog d={d} onClose={close} />;
    case "stash":
      return <StashDialog d={d} onClose={close} />;
    case "unstash":
      return <UnstashDialog d={d} onClose={close} />;
    case "stashBranch":
      return <StashBranchDialog d={d} onClose={close} />;
    case "stashRefused":
      return <StashRefusedDialog d={d} onClose={close} />;
    case "conflicts":
      return <GitConflictsDialog d={d} onClose={close} />;
    case "rebase":
      return <GitRebaseDialog d={d} onClose={close} />;
    case "remotes":
      return <GitRemotesDialog d={d} onClose={close} />;
    case "compareRefs":
      return <GitCompareRefsDialog d={d} onClose={close} />;
    case "tagDelete":
      return <TagDeleteDialog d={d} onClose={close} />;
    case "tagPush":
      return <TagPushDialog d={d} onClose={close} />;
    case "squash":
      return <SquashDialog d={d} onClose={close} />;
    case "dropCommits":
      return <DropCommitsDialog d={d} onClose={close} />;
    case "merge":
      return <MergeDialog d={d} onClose={close} />;
    case "rebaseOnto":
      return <RebaseOntoDialog d={d} onClose={close} />;
    case "shelve":
      return <ShelveDialog d={d} onClose={close} />;
    case "patchCreate":
      return <PatchCreateDialog d={d} onClose={close} />;
    case "patchApply":
      return <PatchApplyDialog d={d} onClose={close} />;
    case "branchFiles":
      return <BranchFilesDialog d={d} onClose={close} />;
    case "continueDirty":
      return <ContinueDirtyDialog d={d} onClose={close} />;
    case "gotoRef":
      return <GotoDialog d={d} onClose={close} />;
  }
}

// ---- 新建分支 --------------------------------------------------------------------------------------------

function NewBranch({ d, onClose }: { d: Extract<GitDialog, { kind: "newBranch" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const [info, setInfo] = useState<GitBranches | null>(null);
  const [name, setName] = useState(d.name ?? "");
  const [base, setBase] = useState(d.base ?? "HEAD");
  const [checkoutIt, setCheckoutIt] = useState(true);
  const [overwrite, setOverwrite] = useState(false);
  const [check, setCheck] = useState<GitNameCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const typed = useDebounced(name.trim(), 180);
  const [late, setLate] = useState<string | null>(null);
  useEffect(() => setLate(null), [name, overwrite]);

  useEffect(() => {
    let alive = true;
    api.gitBranches(pid, d.path).then((i) => alive && setInfo(i)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pid, d.path]);
  useEffect(() => {
    if (!typed) return setCheck(null);
    let alive = true;
    api.gitCheckBranchName(pid, d.path, typed).then((c) => alive && setCheck(c)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pid, d.path, typed]);
  useEffect(() => setOverwrite(false), [typed]);

  const options: SelectOption[] = useMemo(() => {
    const out: SelectOption[] = [{ value: "HEAD", label: info?.detached ? t("当前位置（HEAD {head}）", { head: info.head }) : t("当前分支{p0}", { p0: info?.current ? paren(info.current) : "" }), text: t("HEAD 当前 {p0}", { p0: info?.current ?? "" }), group: t("从这里开始") }];
    for (const b of info?.local ?? []) out.push({ value: b.name, label: b.name, group: t("本地分支"), hint: b.current ? t("当前") : undefined });
    for (const b of info?.remote ?? []) out.push({ value: b.name, label: b.name, group: t("远程分支") });
    if (d.base && !out.some((o) => o.value === d.base)) out.push({ value: d.base, label: /^[0-9a-f]{40}$/.test(d.base) ? t("提交 {p0}", { p0: d.base.slice(0, 7) }) : d.base, group: /^[0-9a-f]{40}$/.test(d.base) ? t("从这里开始") : t("本地分支") });
    return out;
  }, [info, d.base, lang()]);

  const pending = name.trim() !== typed || (!!typed && !check);
  const taken = !!check?.valid && check.exists;
  const blocked = taken && !!check?.used_in;
  const error = late ?? (!name.trim() ? null : check && !check.valid ? check.error : blocked ? t("分支 {typed} 已在 {label} 中使用，不能覆盖它", { typed, label: check!.used_in!.label }) : taken && !overwrite ? t("已经有名为 {typed} 的分支", { typed }) : null);
  const ready = !!name.trim() && !busy && (pending || (!!check?.valid && (!taken || (overwrite && !blocked))));

  const submit = async () => {
    const n = name.trim();
    if (!n || busy) return;
    // (Enter right after typing: the check of the field may not be back yet, so it is asked again)
    const c = typed === n && check ? check : await api.gitCheckBranchName(pid, d.path, n).catch(() => null);
    if (!c) return;
    if (!c.valid) return setLate(c.error ?? t("不是合法的分支名"));
    if (c.exists && (!overwrite || c.used_in)) return setLate(c.used_in ? t("分支 {n} 已在 {label} 中使用，不能覆盖它", { n, label: c.used_in.label }) : t("已经有名为 {n} 的分支", { n }));
    setBusy(true);
    onClose();
    await checkout(d.path, { kind: "create", target: n, base, overwrite, checkout: checkoutIt }, n);
  };

  return (
    <Modal
      title={t("新建分支")}
      width={500}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="newbranch-ok" disabled={!ready} onClick={() => void submit()} className={overwrite ? "btn-danger" : ""}>
            {overwrite ? t("覆盖并") : ""}
            {checkoutIt ? t("创建并签出") : t("创建")}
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
        <div>
          <label htmlFor="gnb-name" className="mb-1.5 block text-[13px] ">
            {t("新分支名")}
          </label>
          <TextInput id="gnb-name" autoFocus data-testid="newbranch-name" className="font-mono" placeholder={t("例如 feature/export")} value={name} invalid={!!error} onChange={(e) => setName(e.target.value)} aria-describedby="gnb-err" />
          <div id="gnb-err" className="min-h-[18px]">
            <FieldError>{error}</FieldError>
            {!error && check?.valid && !taken && typed === name.trim() && <div className="mt-1 text-[12px] text-ok">{t("名称可用")}</div>}
          </div>
          {taken && !blocked && (
            <label className="mt-1 flex cursor-pointer items-center gap-2 text-[13px] text-err" data-testid="newbranch-overwrite">{tr("{input}覆盖已有分支 {typed}（它原来的提交只能通过 reflog 找回）", { input: <input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--bad)]" />, typed })}</label>
          )}
        </div>
        <div>
          <label htmlFor="gnb-base" className="mb-1.5 block text-[13px] ">
            {t("基于")}
          </label>
          <Select id="gnb-base" mono searchable loading={!info} disabled={!info} value={base} onChange={setBase} options={options} placeholder={t("正在读取分支…")} />
        </div>
        <label className="flex cursor-pointer items-center gap-2 text-[13px]">{tr("{input}签出分支{span}", { input: <input type="checkbox" data-testid="newbranch-checkout" checked={checkoutIt} onChange={(e) => setCheckoutIt(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />, span: <span className="text-muted">{t("（不勾选只创建，不切换）")}</span> })}</label>
        <p className="m-0 text-[12px] text-muted">{tr("相当于 {span}", { span: <span className="font-mono">{checkoutIt ? `git switch ${overwrite ? "-C" : "-c"} ${typed || t("<新分支>")} ${base}` : `git branch ${overwrite ? "-f " : ""}${typed || t("<新分支>")} ${base}`}</span> })}</p>
      </form>
    </Modal>
  );
}

// ---- 重命名 ----------------------------------------------------------------------------------------------

function Rename({ d, onClose }: { d: Extract<GitDialog, { kind: "rename" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const [name, setName] = useState(d.name);
  const [check, setCheck] = useState<GitNameCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const typed = useDebounced(name.trim(), 180);
  useEffect(() => input.current?.select(), []);
  useEffect(() => {
    setError(null);
    if (!typed || typed === d.name) return setCheck(null);
    let alive = true;
    api.gitCheckBranchName(pid, d.path, typed).then((c) => alive && setCheck(c)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pid, d.path, d.name, typed]);
  const same = name.trim() === d.name;
  const bad = !same && name.trim() === typed && check ? (!check.valid ? check.error : check.exists ? t("已经有名为 {typed} 的分支", { typed }) : null) : null;
  const ready = !!name.trim() && !same && !busy && (name.trim() !== typed || (!!check?.valid && !check.exists));
  const submit = async () => {
    const n = name.trim();
    if (!n || same || busy) return;
    setBusy(true);
    // (the name is checked again here: Enter may come before the live check is back)
    const c = typed === n && check ? check : await api.gitCheckBranchName(pid, d.path, n).catch(() => null);
    if (c && (!c.valid || c.exists)) {
      setError(c.valid ? t("已经有名为 {n} 的分支", { n }) : (c.error ?? t("不是合法的分支名")));
      return setBusy(false);
    }
    const e = await renameBranch(d.path, d.name, n);
    if (e) {
      setError(e);
      setBusy(false);
    } else onClose();
  };
  return (
    <Modal
      title={t("重命名分支 {name}", { name: d.name })}
      width={460}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="rename-ok" disabled={!ready} busy={busy} onClick={() => void submit()}>
            {t("重命名")}
          </Button>
        </>
      }
    >
      <form
        className="space-y-3 px-5 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div>
          <label htmlFor="grn-name" className="mb-1.5 block text-[13px] ">
            {t("新名称")}
          </label>
          <input ref={input} id="grn-name" autoFocus data-testid="rename-name" value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!bad} className={`h-8 w-full rounded-lg border bg-panel px-2.5 font-mono text-[13px] outline-none focus:border-pine ${bad ? "border-[var(--err-fg)]" : "border-line"}`} />
          <div className="min-h-[18px]">
            <FieldError>{bad}</FieldError>
          </div>
        </div>
        {d.hasUpstream && (
          <p className="m-0 flex items-start gap-1.5 text-[12px] text-muted" data-testid="rename-upstream-note">
            <Info size={13} className="mt-0.5 shrink-0" /> {t("这个分支有上游：远程分支不会改名，上游关系仍然指向原来的远程分支。")}
          </p>
        )}
        {error && !bad && <Err>{error}</Err>}
      </form>
    </Modal>
  );
}

// ---- 签出标签或修订 ----------------------------------------------------------------------------------------

function CheckoutRef({ d, onClose }: { d: Extract<GitDialog, { kind: "checkoutRef" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const [rev, setRev] = useState("");
  const [info, setInfo] = useState<GitRevInfo | null>(null);
  const typed = useDebounced(rev.trim(), 200);
  useEffect(() => {
    if (!typed) return setInfo(null);
    let alive = true;
    api.gitResolveRef(pid, d.path, typed).then((i) => alive && setInfo(i)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [pid, d.path, typed]);
  const ready = !!rev.trim() && (typed !== rev.trim() || !!info?.ok);
  const kind = { branch: t("分支§种类"), remote: t("远程分支§种类"), tag: t("标签§种类"), commit: t("提交§种类") }[info?.kind ?? "commit"];
  const submit = async () => {
    const r = rev.trim();
    if (!r) return;
    const i = typed === r && info ? info : await api.gitResolveRef(pid, d.path, r).catch(() => null);
    if (!i) return;
    setInfo(i);
    if (!i.ok) return;
    onClose();
    void checkout(d.path, { kind: "ref", target: r });
  };
  return (
    <Modal
      title={t("签出标签或修订")}
      width={500}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="ref-ok" disabled={!ready} onClick={() => void submit()}>
            {t("签出")}
          </Button>
        </>
      }
    >
      <form
        className="space-y-3 px-5 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div>
          <label htmlFor="gref" className="mb-1.5 block text-[13px] ">
            {t("标签、分支或提交哈希")}
          </label>
          <TextInput id="gref" autoFocus data-testid="ref-input" className="font-mono" placeholder={t("例如 v1.2.0、origin/main、9f3c2ab、HEAD~3")} value={rev} invalid={!!info && !info.ok && typed === rev.trim()} onChange={(e) => setRev(e.target.value)} />
          <div className="min-h-[34px]" data-testid="ref-result">
            {info && (info.ok ? <div className="mt-1.5 text-[12px] text-ok">{kind} <span className="font-mono">{info.hash}</span>{colon()}{info.subject}</div> : <FieldError>{info.error}</FieldError>)}
          </div>
        </div>
        <p className="m-0 flex items-start gap-1.5 rounded-xl border border-line bg-panel2 px-3 py-2 text-[12px] leading-5 text-muted" data-testid="ref-detached-note">
          <Info size={13} className="mt-1 shrink-0" />
          {t("签出后处于 detached HEAD：不在任何分支上，之后的提交不属于任何分支，切换走以后可能找不到。需要继续开发时，先基于它新建分支。")}
        </p>
      </form>
    </Modal>
  );
}

// ---- 智能签出 --------------------------------------------------------------------------------------------

function Smart({ d, onClose }: { d: Extract<GitDialog, { kind: "smart" }>; onClose: () => void }) {
  const { shown, more } = fileList(d.files);
  const smart = () => {
    onClose();
    void checkout(d.path, { ...d.req, strategy: "smart" }, d.label);
  };
  const force = () => {
    onClose();
    void forceCheckout(d.path, d.req, d.files);
  };
  return (
    <Modal
      title={t("签出 {label} 会覆盖本地更改", { label: d.label })}
      width={520}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button data-testid="smart-force" className="!border-[var(--err-bd)] !text-err hover:!bg-[var(--err-bg)]" onClick={force}>
            {t("强制签出")}
          </Button>
          <Button variant="primary" data-primary data-testid="smart-ok" onClick={smart}>
            {t("智能签出")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4 text-[13px] leading-6">
        <p className="m-0">{t("下面这些文件有本地更改，签出会覆盖它们，git 因此拒绝了：")}</p>
        <ul className="m-0 max-h-[168px] list-none overflow-y-auto rounded-xl border border-line bg-panel2 p-1.5 font-mono text-[12px]" data-testid="smart-files">
          {shown.map((f) => (
            <li key={f} className="truncate px-1.5 py-0.5" title={f}>
              {f}
            </li>
          ))}
          {more > 0 && <li className="px-1.5 py-0.5 font-sans text-muted">{tr("还有 {more} 个", { more })}</li>}
        </ul>
        <p className="m-0 text-[13px] text-muted">{tr("{b}：先把本地更改储藏起来，签出后再恢复。恢复时有冲突的话，储藏会保留，冲突的文件出现在更改列表里。{br}{b2}：直接丢弃这些文件的本地更改（再确认一次）。", { b: <b className=" text-fg">{t("智能签出")}</b>, br: <br />, b2: <b className=" text-err">{t("强制签出")}</b> })}</p>
      </div>
    </Modal>
  );
}

// ---- 更新项目 --------------------------------------------------------------------------------------------

function UpdateAsk({ d, onClose }: { d: Extract<GitDialog, { kind: "update" }>; onClose: () => void }) {
  const [method, setMethod] = useState<GitUpdateMethod>("merge");
  const [remember, setRemember] = useState(false);
  const go = () => {
    if (remember) rememberMethod(d.path, method);
    onClose();
    void runUpdate(d.path, method);
  };
  return (
    <Modal
      title={t("更新项目")}
      width={460}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button variant="primary" data-primary data-testid="update-ok" onClick={go}>
            {t("更新")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4" role="radiogroup" aria-label={t("更新方式")}>
        <p className="m-0 text-[13px] text-muted">{t("拉取远程的新提交并入当前分支。本地有更改时会先储藏，更新后自动恢复。")}</p>
        <RadioCard checked={method === "merge"} onSelect={() => setMethod("merge")} title={t("合并（merge）")} desc={t("保留两边的历史，需要时产生一个合并提交")} />
        <RadioCard checked={method === "rebase"} onSelect={() => setMethod("rebase")} title={t("变基（rebase）")} desc={t("把本地提交接到远程提交后面，历史是一条直线")} />
        <label className="flex cursor-pointer items-center gap-2 pt-1 text-[13px]">{tr("{input}记住，不再询问{span}", { input: <input type="checkbox" data-testid="update-remember" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />, span: <span className="text-muted">{t("（可以在 Git 页的「⋯」里改）")}</span> })}</label>
      </div>
    </Modal>
  );
}

// ---- 推送 ------------------------------------------------------------------------------------------------

function Push({ d, onClose }: { d: Extract<GitDialog, { kind: "push" }>; onClose: () => void }) {
  const pid = useStore((s) => s.projectId) ?? "";
  const [remote, setRemote] = useState<string | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const [pv, setPv] = useState<GitPushPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [force, setForce] = useState(!!d.force);
  const [tags, setTags] = useState(false);
  const [upstream, setUpstream] = useState<boolean | null>(null);
  const [sel, setSel] = useState<GitCommit | null>(null);
  const [files, setFiles] = useState<GitFile[] | null>(null);
  const [fileSel, setFileSel] = useState<string | null>(null);
  const [diff, setDiff] = useState<GitFile | null>(null);
  const [more, setMore] = useState<ReturnType<typeof anchorOf> | null>(null);
  const moreBtn = useRef<HTMLButtonElement>(null);
  const tgt = useDebounced(target, 250);

  // the preview (again when the remote or the target name changes)
  useEffect(() => {
    let alive = true;
    api
      .gitPushPreview(pid, d.path, d.branch ?? null, remote, tgt, d.upto ?? null)
      .then((p) => {
        if (!alive) return;
        setPv(p);
        setError(null);
        setRemote((r) => r ?? p.remote);
        setTarget((text) => text ?? p.target);
        setUpstream((u) => (u == null ? p.upstream == null : u));
        setSel((s) => (s && p.commits.some((c) => c.hash === s.hash) ? s : (p.commits[0] ?? null)));
      })
      .catch((e) => alive && setError(msg(e)));
    return () => {
      alive = false;
    };
  }, [pid, d.path, d.branch, d.upto, remote, tgt]);
  // the files of the selected commit
  useEffect(() => {
    setFiles(null);
    setFileSel(null);
    if (!sel) return;
    let alive = true;
    api
      .gitCommitDetail(pid, d.path, sel.hash)
      .then((x) => alive && (setFiles(x.files), setFileSel(x.files[0]?.path ?? null)))
      .catch(() => alive && setFiles([]));
    return () => {
      alive = false;
    };
  }, [pid, d.path, sel]);

  const protectedBranch = !!pv?.protected;
  // an amended, already pushed commit asks for a forced push; a protected branch cannot have one; neither can a push up to a commit
  const forcing = force && !protectedBranch && !d.upto;
  const empty = !!pv && pv.total === 0 && !forcing;
  const ready = !!pv && !!remote && !!target?.trim() && !empty;
  const branch = pv?.branch ?? d.branch ?? "";

  const menu: MenuItem[] = [
    { id: "plain", label: t("推送"), onSelect: () => setForce(false), icon: !force ? <span>✓</span> : undefined },
    {
      id: "force",
      label: t("强制推送（--force-with-lease）"),
      danger: true,
      disabled: protectedBranch || !!d.upto,
      why: d.upto ? t("只推送到某个提交时不能强制推送") : t("受保护的分支（main / master / develop）不能强制推送"),
      onSelect: () => setForce(true),
      icon: force ? <span>✓</span> : undefined,
    },
  ];

  const push = async () => {
    if (!ready || !pv) return;
    if (forcing) {
      const ok = await useStoreAsk(t("强制推送 {branch}？", { branch }), t("远程分支 {remote}/{target} 会被改写成你的版本（--force-with-lease：只在远程没有你不知道的新提交时才会成功）。别人基于旧提交的工作需要自己处理。", { remote, target }), t("强制推送"));
      if (!ok) return;
    }
    onClose();
    void pushNow(d.path, { branch, remote: remote!, target: target!.trim(), set_upstream: !!upstream && !d.upto, tags, force_lease: forcing, commit: d.upto ?? null });
  };

  return (
    <>
      <Modal
        title={t("推送 {branch}{p1}", { branch, p1: d.upto ? t("（到 {p0}）", { p0: d.upto.slice(0, 7) }) : "" })}
        width={860}
        onClose={onClose}
        footer={
          <>
            <label className="flex cursor-pointer items-center gap-2 text-[13px]" data-testid="push-tags">{tr("{input}推送标签{span}", { input: <input type="checkbox" checked={tags} onChange={(e) => setTags(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" />, span: <span className="text-muted" data-tip={t("--follow-tags：同时推送这些提交上的附注标签")}>
                ⓘ
              </span> })}</label>
            {pv && !d.upto && (pv.new_branch || pv.upstream == null) && (
              <label className="flex cursor-pointer items-center gap-2 text-[13px]" data-testid="push-upstream">{tr("{input}设置上游分支", { input: <input type="checkbox" checked={!!upstream} onChange={(e) => setUpstream(e.target.checked)} className="h-3.5 w-3.5 accent-[var(--accent)]" /> })}</label>
            )}
            <span className="flex-1" />
            <Button onClick={onClose}>{t("取消")}</Button>
            <div className="inline-flex">
              <Button
                variant="primary"
                data-primary
                data-testid="push-ok"
                disabled={!ready}
                why={empty ? t("没有要推送的提交") : undefined}
                onClick={() => void push()}
                className={`!rounded-r-none ${forcing ? "btn-danger" : ""}`}
              >
                {forcing ? t("强制推送") : t("推送")}
              </Button>
              <button
                ref={moreBtn}
                type="button"
                aria-label={t("更多推送方式")}
                aria-haspopup="menu"
                data-testid="push-more"
                onClick={() => setMore(moreBtn.current ? anchorOf(moreBtn.current) : null)}
                className={`inline-flex h-8 w-7 items-center justify-center rounded-r-md border border-l-white/30 text-[var(--on-accent)] ${forcing ? "btn-danger" : "border-pine bg-pine hover:bg-pine-hover"}`}
              >
                <ChevronDown size={14} />
              </button>
            </div>
          </>
        }
      >
        <div className="flex flex-col" style={{ height: "min(440px, 62vh)" }}>
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-5 py-2.5 text-[13px]" data-testid="push-line">
            <GitBranch size={14} className="shrink-0 text-muted" />
            <span className="font-mono ">{branch || "…"}</span>
            <ArrowRight size={13} className="shrink-0 text-faint" />
            {pv && pv.remotes.length > 1 ? (
              <div className="w-[130px]">
                <Select aria-label={t("远程仓库")} mono value={remote ?? pv.remote} onChange={(v) => (setRemote(v), setTarget(null))} options={pv.remotes.map((r) => ({ value: r, label: r }))} className="!h-7" />
              </div>
            ) : (
              <span className="font-mono">{remote ?? pv?.remote ?? "…"}</span>
            )}
            <span className="text-faint">:</span>
            <input aria-label={t("远程分支名")} data-testid="push-target" value={target ?? ""} onChange={(e) => setTarget(e.target.value)} className="h-7 w-[220px] min-w-[120px] rounded-lg border border-line bg-panel px-2 font-mono text-[13px] outline-none focus:border-pine" />
            {pv?.new_branch && (
              <span className="rounded-full border border-line bg-[var(--idle-bg)] px-2 text-[11px] leading-[18px] text-muted" data-testid="push-new">
                {t("新分支")}
              </span>
            )}
            {pv && pv.behind > 0 && (
              <span className="text-[12px] text-warn" data-tip={t("远程有本地没有的提交，推送可能被拒绝，届时可以先合并或变基")}>{tr("远程有 {behind} 个新提交", { behind: pv.behind })}</span>
            )}
          </div>
          {d.note && (
            <div className="shrink-0 border-b border-line bg-[var(--warn-bg)] px-5 py-1.5 text-[12px] text-warn" data-testid="push-note">
              {d.note}
            </div>
          )}
          {force && protectedBranch && (
            <div role="status" className="flex shrink-0 items-start gap-2 border-b border-line bg-[var(--warn-bg)] px-5 py-1.5 text-[12px] text-warn" data-testid="push-protected">
              <TriangleAlert size={13} className="mt-0.5 shrink-0" />
              <span>{t("main / master / develop 不能强制推送。改过已推送的提交时，请撤销修改或在终端里处理。")}</span>
            </div>
          )}
          {error ? (
            <div className="p-5">
              <Err>{error}</Err>
            </div>
          ) : !pv ? (
            <div className="flex min-h-0 flex-1" aria-busy="true">
              <div className="w-1/2 border-r border-line">
                <ListSkeleton />
              </div>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1">
              <div className="flex min-h-0 w-[56%] min-w-0 flex-col border-r border-line">
                <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line px-3 text-[12px]">
                  <span className="">{t("将要推送的提交")}</span>
                  <span className="tabular-nums text-muted" data-testid="push-count">
                    {paren(String(pv.total))}
                  </span>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto py-1" data-testid="push-commits">
                  <CommitList commits={pv.commits} selected={sel?.hash ?? null} onSelect={setSel} testid="push-commit-list" label={t("将要推送的提交")} empty={forcing ? t("没有新的提交；强制推送会把远程分支改写成这个分支") : t("没有要推送的提交")} />
                  {pv.total > pv.commits.length && <div className="px-3 py-2 text-[12px] text-muted">{tr("只显示前 {commitsCount} 个，共 {total} 个", { commitsCount: pv.commits.length, total: pv.total })}</div>}
                </div>
              </div>
              <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line px-3 text-[12px]">
                  <span className="">{t("更改的文件")}</span>
                  {files && <span className="tabular-nums text-muted">{paren(String(files.length))}</span>}
                  <span className="flex-1" />
                  <span className="text-[11px] text-faint">{t("双击查看差异")}</span>
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto py-1" data-testid="push-files">
                  {!files ? <ListSkeleton /> : files.length === 0 ? <div className="px-3 py-3 text-[13px] text-muted">{sel ? t("这个提交没有更改文件") : t("选择一个提交")}</div> : <FileList files={files} selected={fileSel} onSelect={(f) => setFileSel(f.path)} onOpen={setDiff} openOn="dblclick" testid="push-file-list" label={t("更改的文件")} />}
                </div>
              </div>
            </div>
          )}
        </div>
      </Modal>
      {more && <Menu anchor={more} items={menu} label={t("推送方式")} onClose={() => setMore(null)} align="end" ignore={moreBtn.current} />}
      {diff && sel && (
        <Modal title={t("差异：{path}", { path: diff.path })} width={920} onClose={() => setDiff(null)}>
          <div className="flex" style={{ height: "min(520px, 72vh)" }} data-testid="push-diff">
            <RefDiff projectId={pid} path={d.path} file={diff} left={{ rev: `${sel.hash}^`, label: t("{p0} 的父提交", { p0: sel.hash.slice(0, 7) }) }} right={{ rev: sel.hash, label: sel.hash.slice(0, 7) }} onClose={() => setDiff(null)} autoFocus />
          </div>
        </Modal>
      )}
    </>
  );
}

const useStoreAsk = (title: string, body: string, confirmLabel: string) => ask({ title, body, confirmLabel, danger: true });

// ---- 推送被拒绝 ------------------------------------------------------------------------------------------

function Rejected({ d, onClose }: { d: Extract<GitDialog, { kind: "rejected" }>; onClose: () => void }) {
  const full = `${d.remote}/${d.target}`;
  const pid = useStore((s) => s.projectId) ?? "";
  // merging and rebasing work on the branch that is checked out
  const here = d.current === d.branch;
  const switchTo = () => {
    onClose();
    void checkout(d.path, { kind: "local", target: d.branch }).then((o) => o?.status === "ok" && o.branch === d.branch && useGitUi.getState().setDialog({ ...d, current: d.branch }));
  };
  const again = (kind: "merge" | "rebase") => {
    onClose();
    void (async () => {
      const current = await api.gitStatus(pid, d.path).then((s) => s.branch, () => null);
      if (current !== d.branch) return useGitUi.getState().setDialog({ ...d, current });
      const ok = await integrate(d.path, { kind, target: full }, kind === "merge" ? t("合并") : t("变基"));
      if (ok) await pushNow(d.path, { branch: d.branch || undefined, remote: d.remote, target: d.target, set_upstream: d.setUpstream, tags: d.tags, force_lease: d.force });
    })();
  };
  return (
    <Modal
      title={d.stale ? t("强制推送被拒绝") : t("推送被拒绝{p0}", { p0: d.behind != null ? t("：远程有 {behind} 个新提交", { behind: d.behind }) : "" })}
      width={500}
      onClose={onClose}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          {here ? (
            <>
              <Button data-testid="rejected-rebase" onClick={() => again("rebase")}>
                {t("变基后推送")}
              </Button>
              <Button variant="primary" data-primary data-testid="rejected-merge" onClick={() => again("merge")}>
                {t("合并后推送")}
              </Button>
            </>
          ) : (
            <Button variant="primary" data-primary data-testid="rejected-checkout" onClick={switchTo}>
              {t("签出 {branch}", { branch: d.branch })}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-2.5 px-5 py-4 text-[13px] leading-6" data-testid="rejected-body">
        {d.stale ? (
          <p className="m-0">{tr("远程分支 {span} 在你上次获取之后又有了新的提交{p1}。强制推送在这种情况下会拒绝执行，以免覆盖别人的提交。", { span: <span className="font-mono">{full}</span>, p1: d.behind != null ? t("（{behind} 个，已经取回）", { behind: d.behind }) : "" })}</p>
        ) : (
          <p className="m-0">{tr("远程分支 {span} 上有{p1}本地没有的提交（non-fast-forward）。先把它们并进来，再推送。", { span: <span className="font-mono">{full}</span>, p1: d.behind != null ? t(" {behind} 个", { behind: d.behind }) : t("一些") })}</p>
        )}
        {!here && <p className="m-0 text-[13px] text-muted" data-testid="rejected-elsewhere">{t("现在签出的是 {current}，不是 {branch}。合并和变基只能在签出的分支上做，所以要先签出 {branch}，再选择合并或变基。", { current: d.current ?? "detached HEAD", branch: d.branch })}</p>}
        {here && <p className="m-0 text-[13px] text-muted">{tr("{b}：把 {full} 合并进当前分支，再推送。 {b2}：把你的提交接到 {full2} 后面，再推送。遇到冲突会停在页顶的状态条上，解决后再推送。", { b: <b className=" text-fg">{t("合并后推送")}</b>, full, b2: <b className=" text-fg">{t("变基后推送")}</b>, full2: full })}</p>}
      </div>
    </Modal>
  );
}

