import { TriangleAlert } from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api";
import { forgetServices } from "../lib/forget";
import { samePath } from "../lib/project";
import { useStore } from "../lib/store";
import type { CloseChoice, Conflict, RunningSummary } from "../lib/types";
import { Button } from "./Button";
import { ConfirmDialog, FieldError, Modal, RadioCard, TextInput } from "./ui";
import { sep, t, tr } from "../lib/i18n";

/** Close confirmation (shown when the window is closed and `close_behavior` is `ask`). */
export function CloseConfirm({ summary }: { summary: RunningSummary }) {
  const { answerClose, dismissClose, view } = useStore();
  const [choice, setChoice] = useState<CloseChoice>("stop_and_exit");
  const [remember, setRemember] = useState(false);

  const hasRunning = summary.count > 0;
  const nameOf = (id: string) => (id === "main" ? t("主目录") : (view?.environments.find((e) => e.id === id)?.name ?? id));
  const byEnv = new Map<string, number>();
  for (const s of summary.services) {
    const env = s.key.split("::")[1];
    byEnv.set(env, (byEnv.get(env) ?? 0) + 1);
  }
  const envText = [...byEnv].map(([e, n]) => t("{nameOf} 有 {n} 个服务", { nameOf: nameOf(e), n })).join(sep());
  return (
    <Modal
      title={t("关闭 Kovra 吗？")}
      width={520}
      onClose={dismissClose}
      footer={
        <>
          <label className="mr-auto flex items-center gap-2 text-[13px] text-muted">{tr("{input}记住我的选择，下次不再询问", { input: <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} className="h-4 w-4 accent-[var(--accent)]" /> })}</label>
          <Button onClick={dismissClose}>{t("取消")}</Button>
          <Button variant="primary" onClick={() => void answerClose(choice, remember)}>
            {t("确定")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4">
        <p className="m-0 text-[13px] leading-6 text-fg/90">
          {hasRunning ? tr("{envText}正在运行（共 {count} 个进程）。", { envText, count: summary.count }) : t("当前没有服务在运行，请选择关闭窗口时的操作。")}
        </p>
        <div role="radiogroup" aria-label={t("关闭方式")} className="space-y-2">
          <RadioCard
            checked={choice === "stop_and_exit"}
            onSelect={() => setChoice("stop_and_exit")}
            title={hasRunning ? t("停止服务并退出") : t("直接退出")}
            desc={hasRunning ? t("停止全部 {count} 个服务并退出", { count: summary.count }) : t("关闭窗口并退出 Kovra")}
          />
          <RadioCard
            checked={choice === "minimize_to_tray"}
            onSelect={() => setChoice("minimize_to_tray")}
            title={t("最小化到托盘")}
            desc={hasRunning ? t("服务继续运行，点击托盘图标可恢复窗口") : t("窗口收起到托盘，点击托盘图标可恢复窗口")}
          />
        </div>
      </div>
    </Modal>
  );
}

/** "Directory is used by another environment" confirmation. */
export function ConflictDialog({ env, conflicts, restart }: { env: string; conflicts: Conflict[]; restart: boolean }) {
  const { dismissConflict, confirmConflict, view } = useStore();
  const name = view?.environments.find((e) => e.id === env)?.name ?? env;
  return (
    <Modal
      title={t("目录正被其它工作树使用")}
      width={560}
      onClose={dismissConflict}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={dismissConflict}>{t("取消")}</Button>
          <Button variant="primary" onClick={() => void confirmConflict()}>
            {t("仍要启动")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4">
        <div className="flex items-start gap-2 rounded-xl border border-[var(--err-bd)] bg-[var(--err-bg)] px-3.5 py-3 text-[13px] text-err">
          <TriangleAlert size={16} className="mt-0.5 shrink-0" />
          <div>
            <div className="font-semibold">{tr("启动 {name}{p1} 会与其它工作树共用同一目录", { name, p1: restart ? t("（重启）") : "" })}</div>
            <div className="mt-0.5 leading-5">{t("同时运行会共用构建产物和本地文件，容易互相干扰。")}</div>
          </div>
        </div>
        <ul className="m-0 list-none space-y-2 p-0">
          {conflicts.map((c) => (
            <li key={c.worktree + c.env} className="rounded-lg border border-line bg-panel2 px-3 py-2 text-[13px]">
              <div className="break-all font-mono text-[12px]">{c.worktree}</div>
              <div className="mt-0.5 text-muted">{tr("工作树 {b} 正在运行：{p1}", { b: <b className="text-fg">{c.env}</b>, p1: c.services.join(sep()) })}</div>
            </li>
          ))}
        </ul>
        <p className="m-0 text-[12px] text-muted">{t("如需隔离，可在工作树菜单的「调整仓库目录」中更换工作树目录。")}</p>
      </div>
    </Modal>
  );
}

/** "删除工作树": stop it, optionally delete its worktrees (refused with uncommitted changes), branches stay. */
export function DeleteEnvDialog({ envId }: { envId: string }) {
  const { view, projectId, setDeleteEnv, refresh, notify, selectEnv, guard } = useStore();
  const env = view?.environments.find((e) => e.id === envId);
  const [remove, setRemove] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!env || !projectId) return null;
  const own = env.members.filter((m) => m.worktree ?? m.leftover);
  const close = () => setDeleteEnv(null);
  // (the Git page may be on one of its worktrees while another environment is open)
  const onGitPage = () => {
    const git = useStore.getState().gitPage?.path;
    return !!git && own.some((m) => !!m.worktree && samePath(m.worktree, git));
  };
  const go = async (open: boolean) => {
    setBusy(true);
    setError(null);
    const onGit = onGitPage();
    try {
      await api.deleteEnv(projectId, env.id, remove);
      // only what went away is left: the page of another environment stays
      if (open) selectEnv("main");
      else if (onGit) selectEnv(useStore.getState().selectedEnv ?? "main");
      await refresh();
      // (once its pages are gone: one that is open would ask for the terminal again)
      if (remove) forgetServices(env.services.map((s) => s.key));
      notify(remove ? t("已删除工作树“{name}”，分支保留", { name: env.name }) : t("已隐藏工作树“{name}”，工作树保留", { name: env.name }));
      close();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
      // (some of it may be gone: the list shows what is left)
      await refresh();
    } finally {
      setBusy(false);
    }
  };
  const start = () => {
    const open = useStore.getState().selectedEnv === env.id;
    if (open || onGitPage()) guard(() => void go(open));
    else void go(false);
  };
  return (
    <Modal
      title={t("删除工作树“{name}”", { name: env.name })}
      width={540}
      onClose={close}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={close}>{t("取消")}</Button>
          <Button variant="primary" className="btn-danger" disabled={busy} onClick={start}>
            {remove ? t("删除工作树") : t("隐藏工作树")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 px-5 py-4 text-[13px] leading-6">
        <p className="m-0">{t("删除前会自动停止该工作树的服务。")}</p>
        <label className="flex items-start gap-2.5 rounded-xl border border-line bg-panel2 px-3.5 py-3">
          <input type="checkbox" checked={remove} onChange={(e) => setRemove(e.target.checked)} className="mt-1 h-4 w-4 accent-[var(--accent)]" />
          <span>
            <span className="block ">{t("同时删除工作树目录（保留 Git 分支）")}</span>
            <span className="block text-[12px] text-muted">{t("有未提交更改时会跳过删除；取消勾选则仅从列表隐藏。")}</span>
          </span>
        </label>
        {remove && (
          <ul className="m-0 list-none space-y-1 p-0">
            {own.map((m) => (
              <li key={m.repo} className="flex items-center gap-2 text-[12px]">
                <span className="w-24 shrink-0 truncate ">{m.repo}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-muted" title={m.worktree ?? m.leftover ?? ""}>
                  {m.worktree ?? m.leftover}
                </span>
              </li>
            ))}
          </ul>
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

/** Single-line text prompt (rename). */
export function PromptDialog() {
  const { prompt, askPrompt } = useStore();
  const [value, setValue] = useState(prompt?.value ?? "");
  const [error, setError] = useState<string | null>(null);
  if (!prompt) return null;
  const submit = async () => {
    const r = await prompt.onSubmit(value);
    if (r) setError(r);
    else askPrompt(null);
  };
  return (
    <Modal
      title={prompt.title}
      width={440}
      onClose={() => askPrompt(null)}
      footer={
        <>
          <span className="flex-1" />
          <Button onClick={() => askPrompt(null)}>{t("取消")}</Button>
          <Button variant="primary" onClick={() => void submit()}>
            {prompt.confirmLabel}
          </Button>
        </>
      }
    >
      <form
        className="px-5 py-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className="mb-1.5 block text-[13px] " htmlFor="prompt-input">
          {prompt.label}
        </label>
        <TextInput id="prompt-input" autoFocus value={value} invalid={!!error} onChange={(e) => (setValue(e.target.value), setError(null))} />
        <FieldError>{error}</FieldError>
      </form>
    </Modal>
  );
}

/** Generic confirmation host (store.confirm). */
export function GlobalConfirm() {
  const { confirm, askConfirm } = useStore();
  if (!confirm) return null;
  return (
    <ConfirmDialog
      title={confirm.title}
      body={confirm.body}
      confirmLabel={confirm.confirmLabel}
      cancelLabel={confirm.cancelLabel}
      danger={confirm.danger}
      onCancel={() => {
        askConfirm(null);
        confirm.onCancel?.();
      }}
      onConfirm={() => {
        const run = confirm.onConfirm;
        askConfirm(null);
        void run();
      }}
    />
  );
}
