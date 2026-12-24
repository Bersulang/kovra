import { Pencil } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { isImeKey, useEscape } from "../lib/keys";
import { envPreview, validateBranchName, validateEnvName } from "../lib/project";
import { singleExplain } from "../lib/status";
import { useStore } from "../lib/store";
import type { NewEnvForm } from "../lib/types";
import { Button } from "./Button";
import { branchOptions, FieldError, InfoTip, Modal, Select, TextInput } from "./ui";
import { sentences, sep, t } from "../lib/i18n";

/**
 * 新建环境: a name, which repositories get their own worktree (the rest are not in the
 * environment), and the base branch of each. Creates worktrees and branches, copies local files.
 */
export function NewEnvDialog() {
  const { projectId, view, setNewEnv, refresh, selectEnv, notify } = useStore();
  const [form, setForm] = useState<NewEnvForm | null>(null);
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [bases, setBases] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  /** names the user typed over the rule's result: repo -> { dir, branch } */
  const [custom, setCustom] = useState<Record<string, { dir?: string; branch?: string }>>({});
  const close = () => !busy && setNewEnv(false);

  // The answer of an earlier request (React runs effects twice in development) must never overwrite what the user has
  // already ticked: only the request of the effect that is still current may fill the form.
  useEffect(() => {
    if (!projectId) return;
    let alive = true;
    api
      .newEnvForm(projectId)
      .then((f) => {
        if (!alive) return;
        setForm(f);
        setPicked(Object.fromEntries(f.repos.map((r) => [r.repo, r.selected])));
        setBases(Object.fromEntries(f.repos.map((r) => [r.repo, r.base])));
      })
      .catch((e) => alive && setError(String(e instanceof Error ? e.message : e)));
    return () => {
      alive = false;
    };
  }, [projectId]);

  const taken = useMemo(() => view?.environments.map((e) => e.name) ?? [], [view]);
  const hidden = useMemo(() => view?.hidden.map((h) => h.name) ?? [], [view]);
  const nameError = validateEnvName(name, taken, hidden);
  const chosen = form?.repos.filter((r) => picked[r.repo] && r.selectable) ?? [];
  const single = (form?.repos.length ?? 0) === 1;
  const preview = form ? envPreview(form, name, chosen.map((r) => r.repo)) : [];
  const absentNames = form?.repos.filter((r) => !chosen.some((c) => c.repo === r.repo)).map((r) => r.repo) ?? [];

  const shownDir = (repo: string, rule: string) => custom[repo]?.dir ?? rule;
  const shownBranch = (repo: string, rule: string) => custom[repo]?.branch ?? rule;
  const nameProblem = (repo: string, dir: string, branch: string): string | null => {
    if (!dir.trim() || /[\\/:]/.test(dir) || dir.includes("..")) return t("{repo} 的目录名只能是仓库旁边的一个文件夹名", { repo });
    return validateBranchName(branch, []);
  };
  const problems = preview.map((p) => nameProblem(p.repo, shownDir(p.repo, p.dir), shownBranch(p.repo, p.branch))).filter(Boolean);

  const create = async () => {
    setTried(true);
    if (!form || !projectId || nameError || !chosen.length || problems.length) return;
    setBusy(true);
    setError(null);
    try {
      const { id, warnings } = await api.createEnv(
        projectId,
        name.trim(),
        chosen.map((r) => {
          const p = preview.find((x) => x.repo === r.repo)!;
          const c = custom[r.repo];
          return { repo: r.repo, base: bases[r.repo], dir: c?.dir !== undefined && c.dir !== p.dir ? c.dir : undefined, branch: c?.branch !== undefined && c.branch !== p.branch ? c.branch : undefined };
        }),
      );
      await refresh();
      useStore.getState().setEnvFilter(id);
      selectEnv(id);
      notify(t("已新建环境“{p0}”", { p0: name.trim() }));
      for (const w of warnings) notify(w, "error");
      setNewEnv(false);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t("新建环境")}
      width={660}
      onClose={close}
      footer={
        <>
          <span className="mr-auto text-[12px] text-muted">{busy ? t("正在创建工作树…") : ""}</span>
          <Button onClick={close} disabled={busy}>
            {t("取消")}
          </Button>
          <Button variant="primary" disabled={busy || !form} onClick={() => void create()}>
            {t("创建")}
          </Button>
        </>
      }
    >
      <div className="space-y-4 px-5 py-4">
        <div>
          <label htmlFor="env-name" className="mb-1.5 block text-[13px] ">
            {t("环境名")}
          </label>
          <TextInput id="env-name" autoFocus placeholder={t("例如 feat-login")} value={name} invalid={tried && !!nameError} onChange={(e) => setName(e.target.value)} />
          {tried && <FieldError>{nameError}</FieldError>}
        </div>

        <div>
          <div className="mb-1.5 flex items-baseline justify-between">
            <span className="text-[13px] ">{single ? t("基于哪个分支创建") : t("这个环境要改哪些仓库")}</span>
            {!single && <span className="inline-flex items-center gap-1 text-[12px] text-muted">{t("没勾选的不在这个环境里")} <InfoTip text={t("只为勾选的仓库建工作树；没勾选的不在这个环境里，也不会启动。")} /></span>}
          </div>
          {!form && !error && <div className="rounded-xl border border-line px-3.5 py-3 text-[13px] text-muted">{t("正在读取仓库…")}</div>}
          {form && (
            <ul className="m-0 list-none divide-y divide-line overflow-hidden rounded-xl border border-line p-0">
              {form.repos.map((r) => {
                const on = !!picked[r.repo] && r.selectable;
                return (
                  <li key={r.repo} className="flex items-center gap-3 px-3.5 py-2.5" data-repo={r.repo}>
                    <input
                      type="checkbox"
                      aria-label={t("改 {repo}", { repo: r.repo })}
                      checked={on}
                      disabled={!r.selectable || single}
                      onChange={(e) => setPicked((p) => ({ ...p, [r.repo]: e.target.checked }))}
                      className="h-4 w-4 shrink-0 accent-[var(--accent)] disabled:opacity-50"
                    />
                    <div className="min-w-0 flex-1">
                      <div className={`truncate text-[14px] font-semibold ${r.selectable ? "" : "text-muted"}`}>{r.repo}</div>
                      {r.reason && on && (
                        <div data-testid="single-reason" className="flex items-center gap-1 text-[12px] text-warn">
                          <span className="min-w-0" title={r.reason}>
                            {t("它的服务当前为固定端口，所有环境共用主环境这一份，不会在这个环境里运行（工作树可以改代码）")}
                          </span>
                          {r.single && <InfoTip text={sentences([r.reason, singleExplain(r.single, r.basis).fix])} />}
                        </div>
                      )}
                      {!on && <div className="text-[12px] text-muted">{t("不在这个环境里")}</div>}
                    </div>
                    {on && (
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="text-[12px] text-muted">{t("基于")}</span>
                        <div className="w-[190px]">
                          <Select aria-label={t("{repo} 的基准分支", { repo: r.repo })} mono searchable value={bases[r.repo] ?? r.base ?? ""} options={branchOptions([bases[r.repo] ?? r.base ?? "", ...r.branches])} onChange={(v) => setBases((b) => ({ ...b, [r.repo]: v }))} />
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {tried && form && !chosen.length && <FieldError>{t("至少勾选一个仓库")}</FieldError>}
        </div>

        {form && chosen.length > 0 && (
          <div className="rounded-xl border border-line bg-panel2 px-3.5 py-3 text-[12px] leading-5">
            <div className="mb-1 flex items-center gap-1.5 ">
              {t("将会创建")} <InfoTip text={t("目录名和分支名可以直接改。工作树建在仓库旁边，.env 这类本地配置会复制过去，依赖在首次启动时安装。")} />
            </div>
            <ul className="m-0 list-none space-y-1 p-0" data-testid="create-preview">
              {preview.map((p) => {
                const dir = shownDir(p.repo, p.dir);
                const branch = shownBranch(p.repo, p.branch);
                const bad = nameProblem(p.repo, dir, branch);
                // which of the two fields the problem is about (the folder's message is the one nameProblem writes itself)
                const badDir = !!bad && bad === t("{repo} 的目录名只能是仓库旁边的一个文件夹名", { repo: p.repo });
                return (
                  <li key={p.repo} data-repo={p.repo} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <span className="w-28 shrink-0 truncate text-muted" title={p.repo}>
                      {p.repo}
                    </span>
                    <Editable label={t("{repo} 的目录名", { repo: p.repo })} value={dir} typed={custom[p.repo]?.dir} onChange={(v) => setCustom((c) => ({ ...c, [p.repo]: { ...c[p.repo], dir: v } }))} invalid={badDir} />
                    <span className="text-muted">·</span>
                    <span className="text-muted">{t("分支§种类")}</span>
                    <Editable label={t("{repo} 的分支名", { repo: p.repo })} value={branch} typed={custom[p.repo]?.branch} onChange={(v) => setCustom((c) => ({ ...c, [p.repo]: { ...c[p.repo], branch: v } }))} invalid={!!bad && !badDir} />
                    {tried && bad && <span className="basis-full pl-[7.5rem] text-[12px] text-err">{bad}</span>}
                  </li>
                );
              })}
            </ul>
            <p className="m-0 mt-1.5 flex items-center gap-1.5 text-muted">
              <span className="min-w-0 truncate">{absentNames.length > 0 ? t("不在这个环境里：{p0}", { p0: absentNames.join(sep()) }) : t("每个仓库都建自己的工作树")}</span>
              
            </p>
          </div>
        )}
        {error && (
          <div role="alert" className="whitespace-pre-line rounded-xl border border-[var(--err-bd)] bg-[var(--err-bg)] px-3.5 py-2.5 text-[13px] text-err">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}

/**
 * A name shown as text; a click turns it into an input (Enter or leaving it keeps the change, Esc takes it back). `typed` is what
 * the user wrote instead of the rule's name (undefined: nothing, the name follows the rule).
 */
function Editable({ label, value, typed, onChange, invalid }: { label: string; value: string; typed?: string; onChange: (v: string | undefined) => void; invalid?: boolean }) {
  const [editing, setEditing] = useState(false);
  const before = useRef(typed);
  useEscape(() => {
    onChange(before.current);
    setEditing(false);
  }, editing);
  if (editing)
    return (
      <input
        autoFocus
        aria-label={label}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter" && !isImeKey(e.nativeEvent)) {
            e.preventDefault();
            setEditing(false);
          }
        }}
        className="h-6 w-44 rounded border border-pine bg-panel px-1.5 font-mono text-[12px] outline-none"
      />
    );
  return (
    <button type="button" aria-label={label} title={t("点击修改")} onClick={() => ((before.current = typed), setEditing(true))} className={`group inline-flex max-w-[220px] items-center gap-1 rounded px-1 font-mono hover:bg-hover ${invalid ? "text-err" : ""}`}>
      <span className="truncate">{value || t("（空）")}</span>
      <Pencil size={10} className="shrink-0 text-faint opacity-0 group-hover:opacity-100" />
    </button>
  );
}
