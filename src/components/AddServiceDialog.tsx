import { ChevronRight, FolderPlus, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { describeCandidate, ingestPicks, msg, presetServices } from "../lib/ingest";
import {
  AUTO,
  CUSTOM,
  SKIP,
  buildRepos,
  isRecognised,
  nameFound,
  newServiceDef,
  portTakenBy,
  repoInProject,
  validateAnswer,
  validateNewService,
  validateRepoName,
  type Answer,
  type Candidate,
  type NewServiceForm,
} from "../lib/project";
import { useStore } from "../lib/store";
import type { CommandChoice, Launcher, ServiceDef } from "../lib/types";
import { Button } from "./Button";
import { warnPortClashes } from "./PortControl";
import { Chip, FieldError, InfoTip, Modal, Segmented, Select, TextInput, type SelectOption } from "./ui";
import { paren, sep, t, tr } from "../lib/i18n";

type Mode = "repo" | "service";

const EMPTY_ANSWER: Answer = { launcher: "", cmd: "", port: "" };

/**
 * 添加服务: a service belongs to the project, so one definition serves every environment. Two ways in:
 * pick folders (the same detection as 添加项目, the repositories are added to the project) or add a service to a repository the project
 * already has. Errors of the backend stay in the dialog.
 */
export function AddServiceDialog() {
  const { projects, projectId, selectedEnv, view, sel, setAddService, reloadProjects, refresh, openService, notify } = useStore();
  const project = projects.find((p) => p.id === projectId);
  const repos = useMemo(() => project?.repos ?? [], [project]);
  const [mode, setMode] = useState<Mode>("repo");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const close = () => !busy && setAddService(false);

  // ---- 添加仓库 ----
  const [items, setItems] = useState<Candidate[]>([]);
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const [launchers, setLaunchers] = useState<Launcher[]>([]);
  const [picking, setPicking] = useState(false);

  // ---- 在现有仓库里加一个服务: the repository of the service page that is open, else the first one ----
  const open = (selectedEnv ? sel[selectedEnv] : "") ?? "";
  const openRepo = view?.environments.find((e) => e.id === selectedEnv)?.services.find((s) => `s:${s.key}` === open)?.repo;
  const [form, setForm] = useState<NewServiceForm>({ repo: openRepo ?? repos[0]?.name ?? "", name: "", cmd: "", cwd: "", port: "" });
  const setF = (patch: Partial<NewServiceForm>) => setForm((f) => ({ ...f, ...patch }));
  // the start commands found in the chosen repository; `choice` is an index into them, or CUSTOM
  const [choices, setChoices] = useState<CommandChoice[] | null>(null);
  const [choice, setChoice] = useState("");
  const [adv, setAdv] = useState(false);
  /** the repository whose commands are in the list: looking at the other mode and coming back keeps what was chosen */
  const listed = useRef("");
  const picked = choice !== "" && choice !== CUSTOM ? (choices?.[Number(choice)] ?? null) : null;
  useEffect(() => {
    if (mode !== "service" || !projectId || !form.repo || listed.current === form.repo) return;
    let live = true;
    listed.current = "";
    setChoices(null);
    setChoice("");
    api
      .commandChoices(projectId, form.repo)
      .then((c) => {
        if (!live) return;
        listed.current = form.repo;
        setChoices(c);
        if (!c.length) {
          setChoice(CUSTOM);
          setAdv(true);
        }
      })
      .catch(() => {
        if (!live) return;
        setChoices([]);
        setChoice(CUSTOM);
        setAdv(true);
      });
    return () => {
      live = false;
    };
  }, [mode, projectId, form.repo]);
  const choiceOptions: SelectOption[] = [
    ...(choices ?? []).map((c, i) => ({ value: String(i), label: c.label, text: `${c.label} ${c.name}`, group: c.group, hint: c.def.cwd || undefined })),
    { value: CUSTOM, label: t("自己写命令…"), group: t("其它") },
  ];
  const pickChoice = (v: string) => {
    setChoice(v);
    if (v === CUSTOM) {
      setF({ cmd: "", cwd: "", port: "" });
      setAdv(true);
      setTimeout(() => document.getElementById("as-cmd")?.focus(), 0);
      return;
    }
    const c = choices?.[Number(v)];
    if (!c) return;
    const taken = Object.keys(repos.find((r) => r.name === form.repo)?.services ?? {});
    let name = form.name.trim();
    if (!name || name === picked?.name) {
      name = c.name;
      for (let i = 2; taken.some((text) => text.toLowerCase() === name.toLowerCase()); i++) name = `${c.name}-${i}`;
    }
    setF({ cmd: c.cmd, cwd: c.def.cwd ?? "", port: c.def.port != null ? String(c.def.port) : "", name });
  };
  /** The definition to save: the chosen one (with the port typed next to it), or the hand-written command. */
  const serviceDef = (): ServiceDef => {
    if (picked && form.cmd.trim() === picked.cmd && form.cwd.trim() === (picked.def.cwd ?? "")) {
      const out: ServiceDef = { ...picked.def };
      if (form.port.trim()) out.port = Number(form.port.trim());
      else delete out.port;
      return out;
    }
    return newServiceDef(form);
  };

  const repoNames = repos.map((r) => r.name);
  /** Name taken by the project's repositories and by the other rows of the list. */
  const takenBy = (path: string) => [...repoNames, ...items.filter((c) => c.path !== path && c.checked).map((c) => c.name)];
  const existingRepo = (c: Candidate) => (c.inspection ? repoInProject(c.inspection, repos) : null);

  const answerOf = (c: Candidate): Answer => answers[c.path] ?? (c.inspection && isRecognised(c.inspection) ? { ...EMPTY_ANSWER, launcher: AUTO } : EMPTY_ANSWER);
  const setAnswer = (path: string, patch: Partial<Answer>) => setAnswers((a) => ({ ...a, [path]: { ...(a[path] ?? EMPTY_ANSWER), ...patch } }));
  const rename = (path: string, name: string) => setItems((l) => l.map((c) => (c.path === path ? { ...c, name } : c)));

  const pickFolders = async () => {
    setError(null);
    setPicking(true);
    try {
      const picks = await api.pickFolders();
      if (!picks.length) return;
      const [ls, r] = await Promise.all([launchers.length ? Promise.resolve(launchers) : api.listLaunchers(), ingestPicks(picks, items)]);
      setLaunchers(ls);
      // repositories found now: free names (a clash gets a suffix), and the ones the project already has stay out
      const added = new Set(items.map((c) => c.path));
      const inProject = (c: Candidate) => !added.has(c.path) && !!existingRepo(c);
      setItems(nameFound(r.list, items, repoNames, inProject).list.map((c) => (inProject(c) ? { ...c, checked: false } : c)));
    } catch (e) {
      setError(msg(e));
    } finally {
      setPicking(false);
    }
  };

  /** What each row asks for; `null` when the row is fine or left out. */
  const rowProblem = (c: Candidate): string | null => {
    if (!c.inspection || !c.checked) return null;
    const a = answerOf(c);
    if (a.launcher === SKIP) return null;
    return validateRepoName(c.name, takenBy(c.path)) ?? (isRecognised(c.inspection) && a.launcher === AUTO ? null : validateAnswer(a));
  };
  const included = items.filter((c) => c.inspection && c.checked && answerOf(c).launcher !== SKIP);
  const repoProblems = items.map(rowProblem).filter(Boolean);

  const addRepos = async () => {
    setTried(true);
    if (!projectId) return;
    if (!included.length || repoProblems.length) return;
    setBusy(true);
    setError(null);
    try {
      const ans = Object.fromEntries(items.map((c) => [c.path, answerOf(c)]));
      const built = await presetServices(included, ans);
      const list = buildRepos(included, ans, launchers, built);
      await api.addRepos(projectId, list);
      const first = list[0] && Object.keys(list[0].services)[0] ? `${list[0].name}/${Object.keys(list[0].services)[0]}` : null;
      const count = list.reduce((n, r) => n + Object.keys(r.services).length, 0);
      await finish(count === 1 && first ? first.split("/")[1] : t("{count} 个服务", { count }), first);
      warnPortClashes();
    } catch (e) {
      setError(msg(e));
      setBusy(false);
    }
  };

  // ---- the form ----
  const errors = validateNewService(form, repos);
  const portNum = form.port.trim() && !errors.port ? Number(form.port) : null;
  const sameRepo = repos.find((r) => r.name === form.repo);
  const portTaken = portNum != null ? portTakenBy(repos, portNum) : null;

  const addService = async () => {
    setTried(true);
    if (!projectId || Object.keys(errors).length) return;
    setBusy(true);
    setError(null);
    try {
      await api.addService(projectId, form.repo, form.name.trim(), serviceDef());
      await finish(form.name.trim(), `${form.repo}/${form.name.trim()}`);
    } catch (e) {
      setError(msg(e));
      setBusy(false);
    }
  };

  /** Everything is saved: the lists look again, the dialog goes, and the new service's page opens. */
  const finish = async (what: string, short: string | null) => {
    await reloadProjects();
    await refresh();
    notify(t("已添加 {what}", { what }));
    setAddService(false);
    const st = useStore.getState();
    const find = (e: { services: { repo: string; service: string; key: string }[] } | undefined) => (short ? e?.services.find((s) => `${s.repo}/${s.service}` === short) : undefined);
    const here = find(st.view?.environments.find((e) => e.id === st.selectedEnv));
    if (here) return openService(here.key);
    // an environment without a worktree of the repository does not have the service: it is opened where it is, in the main environment
    const main = st.view?.environments.find((e) => e.is_main);
    const there = find(main);
    if (main && there) {
      st.selectEnv(main.id);
      openService(there.key);
    }
  };

  const submit = () => (mode === "repo" ? void addRepos() : void addService());

  return (
    <Modal
      title={t("添加服务")}
      width={520}
      onClose={close}
      footer={
        <>
          <span className="mr-auto text-[12px] text-muted">{busy ? t("正在添加…") : ""}</span>
          <Button onClick={close} disabled={busy}>
            {t("取消")}
          </Button>
          <Button variant="primary" disabled={busy} onClick={submit}>
            {t("添加")}
          </Button>
        </>
      }
    >
      <div className="space-y-4 px-5 py-4" data-testid="add-service-dialog" data-mode={mode}>
        <Segmented
          value={mode}
          onChange={(m) => {
            setMode(m);
            setError(null);
            setTried(false);
          }}
          options={[
            { value: "repo", label: t("添加仓库") },
            { value: "service", label: t("在现有仓库里加一个服务") },
          ]}
        />

        {mode === "repo" ? (
          <div className="space-y-3" data-testid="add-repo-pane">
            <div className="flex items-center gap-3">
              <Button onClick={() => void pickFolders()} disabled={picking || busy}>
                <FolderPlus size={14} /> {picking ? t("正在识别…") : t("选择文件夹…")}
              </Button>
              <span className="inline-flex min-w-0 items-center gap-1 text-[12px] text-muted">
                <span className="truncate">{t("可以多选，也可以选包含多个仓库的上级文件夹")}</span>
                <InfoTip text={t("自动识别每个仓库的启动方式。新仓库只加到主目录，其它工作树需要时在「调整仓库目录」里加。")} />
              </span>
            </div>

            {items.length === 0 ? (
              <div data-testid="add-repo-empty" className="rounded-xl border border-dashed border-line2 px-4 py-6 text-center text-[13px] text-muted">
                {t("还没有选择文件夹")}
              </div>
            ) : (
              <ul className="m-0 list-none divide-y divide-line overflow-hidden rounded-xl border border-line p-0" data-testid="add-repo-list">
                {items.map((c) => (
                  <RepoRow
                    key={c.path}
                    c={c}
                    existing={existingRepo(c)}
                    launchers={launchers}
                    answer={answerOf(c)}
                    problem={tried ? rowProblem(c) : null}
                    nameInvalid={!!c.inspection && c.checked && !!validateRepoName(c.name, takenBy(c.path))}
                    onName={(n) => rename(c.path, n)}
                    onAnswer={(p) => setAnswer(c.path, p)}
                  />
                ))}
              </ul>
            )}
            {tried && items.length > 0 && !included.length && !repoProblems.length && <FieldError>{t("没有要添加的仓库：每一个都已在项目里，或选了“不添加”")}</FieldError>}
            {tried && items.length === 0 && <FieldError>{t("请先选择文件夹")}</FieldError>}
          </div>
        ) : (
          <div className="space-y-3.5" data-testid="add-service-pane">
            <div className="grid gap-3 [grid-template-columns:minmax(0,1fr)_minmax(0,1fr)]">
              <div>
                <label htmlFor="as-repo" className="mb-1.5 block text-[13px] ">
                  {t("仓库§单个")}
                </label>
                <Select id="as-repo" aria-label={t("仓库§单个")} mono value={form.repo} invalid={tried && !!errors.repo} options={repoNames.map((n) => ({ value: n, label: n }))} onChange={(v) => { setF({ repo: v, cmd: "", cwd: "", port: "" }); setTried(false); }} />
                <FieldError>{tried ? errors.repo : undefined}</FieldError>
              </div>
              <div>
                <label htmlFor="as-name" className="mb-1.5 block text-[13px] ">
                  {t("服务名")}
                </label>
                <TextInput id="as-name" placeholder={t("例如 worker")} className="font-mono" value={form.name} invalid={tried && !!errors.name} onChange={(e) => setF({ name: e.target.value })} />
                <FieldError>{tried ? errors.name : undefined}</FieldError>
              </div>
            </div>
            {!(tried && errors.name) && sameRepo && Object.keys(sameRepo.services).length > 0 && (
              <div className="-mt-2 text-[12px] text-muted">{tr("{repo} 里已有：{p1}", { repo: form.repo, p1: Object.keys(sameRepo.services).join(sep()) })}</div>
            )}
            <div className="grid gap-3 [grid-template-columns:minmax(0,1fr)_120px]">
              <div className="min-w-0">
                <label htmlFor="as-choice" className="mb-1.5 flex items-center gap-1 text-[13px] ">
                  {t("启动命令")} <InfoTip text={t("从识别到的服务、package.json 脚本和 Python 入口文件里选；都不合适就选「自己写命令…」。端口由 Kovra 自动传入。")} />
                </label>
                <Select
                  id="as-choice"
                  aria-label={t("启动命令")}
                  mono
                  value={choice}
                  placeholder={choices === null ? t("正在识别…") : choices.length ? t("选择启动命令…") : t("没有识别到，请自己写命令")}
                  invalid={tried && !!errors.cmd && !adv}
                  options={choiceOptions}
                  onChange={pickChoice}
                />
              </div>
              <div>
                <label htmlFor="as-port" className="mb-1.5 block text-[13px] ">{tr("端口 {span}", { span: <span className="font-normal text-muted">{t("（可空）")}</span> })}</label>
                <TextInput id="as-port" inputMode="numeric" placeholder="1–65535" className="font-mono" value={form.port} invalid={!!errors.port && (tried || form.port.trim().length > 0)} onChange={(e) => setF({ port: e.target.value })} />
              </div>
            </div>
            {(!adv && tried && errors.cmd) || errors.port || (!adv && picked) ? (
              <div className="-mt-2 space-y-1">
                {!adv && <FieldError>{tried ? errors.cmd : undefined}</FieldError>}
                <FieldError>{errors.port}</FieldError>
                {!adv && picked && (
                  <div className="truncate text-[12px] text-muted" data-testid="choice-summary">{tr("在 {span} 里运行", { span: <span className="font-mono">{picked.def.cwd ? `${form.repo}/${picked.def.cwd}` : t("{repo}（仓库根目录）", { repo: form.repo })}</span> })}</div>
                )}
              </div>
            ) : null}

            <button
              type="button"
              data-testid="as-advanced"
              aria-expanded={adv}
              onClick={() => setAdv((v) => !v)}
              className="-ml-1 inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-[12px] text-muted hover:bg-hover hover:text-fg"
            >
              <ChevronRight size={13} className={`transition-transform ${adv ? "rotate-90" : ""}`} />
              {t("高级选项：自己写命令和运行的文件夹")}
            </button>

            {adv && (
              <div className="space-y-3 rounded-lg border border-line bg-subtle px-3.5 py-3" data-testid="as-advanced-pane">
                <div>
                  <label htmlFor="as-cmd" className="mb-1.5 flex items-center gap-1 text-[13px] ">
                    {t("命令")} <InfoTip text={t("命令里写 {{port}}，Kovra 会换成各工作树的端口，多个工作树就能同时运行；不写则只在主目录运行。")} />
                  </label>
                  <TextInput id="as-cmd" placeholder={t("例如 node worker.js")} className="font-mono" value={form.cmd} invalid={tried && !!errors.cmd} onChange={(e) => setF({ cmd: e.target.value })} />
                  <FieldError>{tried ? errors.cmd : undefined}</FieldError>
                </div>
                <div>
                  <label htmlFor="as-cwd" className="mb-1.5 block text-[13px] ">
                    {t("在哪个文件夹里运行")}
                  </label>
                  <TextInput id="as-cwd" placeholder={t("留空 = 仓库根目录，例如 server")} className="font-mono" value={form.cwd} invalid={tried && !!errors.cwd} onChange={(e) => setF({ cwd: e.target.value })} />
                  <FieldError>{tried ? errors.cwd : undefined}</FieldError>
                </div>
                <div className="text-[12px] text-faint">{t("填仓库里的相对路径，如 server、apps/admin。")}</div>
              </div>
            )}
            {portTaken && (
              <div data-testid="port-conflict" className="flex items-start gap-1.5 text-[12px] text-warn">
                <TriangleAlert size={13} className="mt-0.5 shrink-0" />
                <span>{tr("端口 {portNum} 已经是 {portTaken} 的端口，同时运行会冲突。仍然可以添加。", { portNum, portTaken })}</span>
              </div>
            )}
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

/** One repository found in the picked folders: its name (editable), the start method detection chose (changeable), what is wrong. */
function RepoRow({
  c,
  existing,
  launchers,
  answer,
  problem,
  nameInvalid,
  onName,
  onAnswer,
}: {
  c: Candidate;
  existing: string | null;
  launchers: Launcher[];
  answer: Answer;
  problem: string | null;
  nameInvalid: boolean;
  onName: (n: string) => void;
  onAnswer: (p: Partial<Answer>) => void;
}) {
  const ins = c.inspection;
  const recognised = !!ins && isRecognised(ins);
  const options: SelectOption[] = [
    ...(recognised && ins ? [{ value: AUTO, label: t("已识别 · {describeCandidate}", { describeCandidate: describeCandidate(ins, launchers) }), group: t("识别结果") }] : []),
    ...launchers.map((l) => ({ value: l.id, label: l.name, group: l.group })),
    { value: CUSTOM, label: t("自定义命令"), group: t("其它") },
    { value: SKIP, label: t("不添加"), group: t("其它") },
  ];
  const port = recognised && answer.launcher === AUTO ? Object.values(ins!.services).find((s) => s.port)?.port : undefined;
  return (
    <li className="px-3.5 py-2.5" data-repo={c.name} data-path={c.path}>
      {existing ? (
        <>
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1 truncate text-[14px] font-semibold text-muted">{c.name}</div>
            <Chip>{tr("已在项目里{p0}", { p0: existing !== c.name ? paren(existing) : "" })}</Chip>
          </div>
          <div className="truncate font-mono text-[12px] text-faint" title={c.path}>
            {c.path}
          </div>
        </>
      ) : c.error || !ins ? (
        <>
          <div className="truncate text-[14px] font-semibold text-muted">{c.name}</div>
          <div className="truncate font-mono text-[12px] text-faint" title={c.path}>
            {c.path}
          </div>
          <div role="alert" className="mt-1.5 flex items-start gap-1.5 text-[12px] text-err">
            <TriangleAlert size={13} className="mt-0.5 shrink-0" />
            <span className="break-all">{c.error}</span>
          </div>
        </>
      ) : (
        <>
          <div className="flex items-center gap-2">
            <TextInput aria-label={t("{path} 的仓库名", { path: c.path })} data-testid="repo-name" className="!w-[150px] shrink-0 font-semibold" invalid={nameInvalid} value={c.name} onChange={(e) => onName(e.target.value)} />
            <div className="min-w-0 flex-1">
              <Select aria-label={t("{name} 的启动方式", { name: c.name })} invalid={!!problem && !answer.launcher} placeholder={t("选择启动方式…")} value={answer.launcher} options={options} onChange={(v) => onAnswer({ launcher: v })} />
            </div>
            {port != null && <span className="shrink-0 font-mono text-[12px] text-muted">{tr("端口 {port}", { port })}</span>}
          </div>
          <div className="mt-1 truncate font-mono text-[12px] text-muted" title={c.path}>
            {c.path}
          </div>
          {answer.launcher === CUSTOM && (
            <div className="mt-2 grid gap-2 [grid-template-columns:minmax(0,1fr)_120px]">
              <TextInput aria-label={t("{name} 的启动命令", { name: c.name })} placeholder={t("启动命令，例如 node server.js")} className="font-mono" value={answer.cmd} onChange={(e) => onAnswer({ cmd: e.target.value })} />
              <TextInput aria-label={t("{name} 的端口", { name: c.name })} placeholder={t("端口（可选）")} inputMode="numeric" className="font-mono" value={answer.port} onChange={(e) => onAnswer({ port: e.target.value })} />
            </div>
          )}
          {!recognised && answer.launcher === "" && !problem && <div className="mt-1 text-[12px] text-warn">{t("没有识别出启动方式，请选一个")}</div>}
          <FieldError>{problem}</FieldError>
        </>
      )}
    </li>
  );
}
