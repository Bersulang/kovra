import { FolderPlus, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { describeCandidate, ingestPicks, msg, presetServices } from "../lib/ingest";
import {
  CUSTOM,
  SKIP,
  autoProjectName,
  buildProjectDraft,
  isRecognised,
  nameFound,
  uniqueName,
  unrecognised,
  validateAnswer,
  validateProjectName,
  validateRepoName,
  type Answer,
  type Candidate,
} from "../lib/project";
import { useStore } from "../lib/store";
import type { Launcher } from "../lib/types";
import { Button } from "./Button";
import { warnPortClashes } from "./PortControl";
import { Chip, FieldError, InfoTip, Modal, Select, TextInput } from "./ui";
import { t, tr } from "../lib/i18n";

/**
 * 添加项目: pick folders; when everything is recognised the project is created right
 * away, otherwise this dialog lists the repositories found (tick the ones you want) and asks for the
 * start method of the ones that were not recognised. Nothing else is asked.
 */
export function AddProject({ onClose, initial: given }: { onClose: () => void; /** folders that were already looked into */ initial?: Candidate[] }) {
  const { projects, unreadable, reloadProjects, selectProject, notify } = useStore();
  const [items, setItems] = useState<Candidate[]>([]);
  const [answers, setAnswers] = useState<Record<string, Answer>>({});
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [phase, setPhase] = useState<"picking" | "review" | "creating">("picking");
  const [launchers, setLaunchers] = useState<Launcher[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const started = useRef(false);
  const itemsRef = useRef<Candidate[]>([]);
  itemsRef.current = items;

  const existing = [...projects, ...unreadable].map((p) => p.name);

  const create = useCallback(
    async (list: Candidate[], ans: Record<string, Answer>, projectName: string, ls: Launcher[]) => {
      setPhase("creating");
      setError(null);
      try {
        const built = await presetServices(unrecognised(list), ans);
        const draft = buildProjectDraft(projectName, list, ans, ls, built);
        if (!draft.repos.length) throw new Error(t("没有可添加的仓库"));
        const p = await api.createProject(draft);
        await reloadProjects();
        notify(t("已添加项目“{name}”：{reposCount} 个仓库", { name: p.name, reposCount: p.repos.length }));
        // (the dialog goes first: opening the project may ask about unsaved settings)
        onClose();
        if (await selectProject(p.id)) warnPortClashes();
      } catch (e) {
        setError(msg(e));
        setPhase("review");
      }
    },
    [notify, onClose, reloadProjects, selectProject],
  );

  const pick = useCallback(
    async (initial: boolean) => {
      const picks = await api.pickFolders();
      if (!picks.length) {
        if (initial || itemsRef.current.length === 0) onClose();
        return;
      }
      setPhase("picking");
      const [ls, r] = await Promise.all([launchers.length ? Promise.resolve(launchers) : api.listLaunchers(), ingestPicks(picks, itemsRef.current)]);
      setLaunchers(ls);
      // two folders with the same name: the list is shown, with a name that is free, to be changed there
      const { list, renamed } = nameFound(r.list, itemsRef.current);
      setItems(list);
      const repos = list.filter((c) => c.inspection);
      const proposed = uniqueName(autoProjectName(repos.map((c) => ({ name: c.inspection!.name, path: c.inspection!.path }))) || t("项目"), existing);
      const nm = nameTouched ? name : proposed;
      if (!nameTouched) setName(nm);
      const noErrors = list.every((c) => !c.error);
      if (!r.needsList && !renamed && noErrors && unrecognised(list).length === 0 && initial && repos.length) {
        await create(list, {}, nm, ls);
      } else {
        setPhase("review");
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [create, launchers, name, nameTouched, onClose, existing.join("|")],
  );

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (given) {
      setItems(given);
      setName(uniqueName(autoProjectName(given.filter((c) => c.inspection).map((c) => ({ name: c.inspection!.name, path: c.inspection!.path }))) || t("项目"), existing));
      setPhase("review");
      void api.listLaunchers().then(setLaunchers);
      return;
    }
    void pick(true).catch((e) => {
      setError(msg(e));
      setPhase("review");
    });
  }, [pick]);

  const unk = unrecognised(items);
  const checked = items.filter((c) => c.checked && c.inspection);
  const nameError = validateProjectName(name, existing);
  const answerErrors = unk.map((c) => validateAnswer(answers[c.path] ?? { launcher: "", cmd: "", port: "" }));
  const repoNameError = (c: Candidate) => {
    if (answers[c.path]?.launcher === SKIP) return null;
    const others = checked.filter((x) => x.path !== c.path && answers[x.path]?.launcher !== SKIP).map((x) => x.name);
    return validateRepoName(c.name, []) ?? (validateRepoName(c.name, others) ? t("另一个仓库也叫这个名字，请改一个") : null);
  };
  const canAdd = checked.length > 0 && !nameError && checked.every((c) => !repoNameError(c)) && answerErrors.every((e) => !e) && checked.some((c) => isRecognised(c.inspection!) || (answers[c.path] && answers[c.path].launcher !== SKIP));

  const setAnswer = (path: string, patch: Partial<Answer>) =>
    setAnswers((a) => ({ ...a, [path]: { ...(a[path] ?? { launcher: "", cmd: "", port: "" }), ...patch } }));

  if (phase === "picking" && items.length === 0) {
    return (
      <Modal title={t("添加项目")} width={420} onClose={onClose}>
        <div className="px-5 py-6 text-[13px] text-muted">{t("正在选择文件夹…")}</div>
      </Modal>
    );
  }
  if (phase === "creating") {
    return (
      <Modal title={t("添加项目")} width={420} onClose={() => undefined}>
        <div className="px-5 py-6 text-[13px] text-muted">{t("正在添加项目并识别服务配置…")}</div>
      </Modal>
    );
  }

  return (
    <Modal
      title={t("添加项目")}
      width={720}
      onClose={onClose}
      footer={
        <>
          <Button
            onClick={() => {
              void pick(false).catch((e) => setError(msg(e)));
            }}
          >
            <FolderPlus size={14} /> {t("再选择文件夹…")}
          </Button>
          <span className="flex-1" />
          <Button onClick={onClose}>{t("取消")}</Button>
          <Button
            variant="primary"
            onClick={() => {
              setTried(true);
              if (canAdd) void create(items, answers, name, launchers);
            }}
          >
            {t("添加")}
          </Button>
        </>
      }
    >
      <div className="space-y-4 px-5 py-4">
        <div>
          <label htmlFor="project-name" className="mb-1.5 block text-[13px] ">
            {t("项目名称")}
          </label>
          <TextInput
            id="project-name"
            value={name}
            invalid={tried && !!nameError}
            onChange={(e) => {
              setName(e.target.value);
              setNameTouched(true);
            }}
          />
          {tried && <FieldError>{nameError}</FieldError>}
        </div>

        <div>
          <div className="mb-1.5 flex items-baseline justify-between">
            <span className="text-[13px] ">{t("仓库")}</span>
            <span className="text-[12px] text-muted">{t("勾选要加入项目的仓库")}</span>
          </div>
          <ul className="m-0 list-none divide-y divide-line overflow-hidden rounded-xl border border-line p-0">
            {items.map((c) => (
              <li key={c.path} className="px-3.5 py-2.5" data-repo={c.name}>
                <div className="flex items-center gap-3">
                  <input
                    type="checkbox"
                    aria-label={t("加入 {name}", { name: c.name })}
                    checked={c.checked}
                    disabled={!!c.error}
                    onChange={(e) => setItems((l) => l.map((x) => (x.path === c.path ? { ...x, checked: e.target.checked } : x)))}
                    className="h-4 w-4 shrink-0 accent-[var(--accent)]"
                  />
                  <div className="min-w-0 flex-1">
                    {c.inspection && c.checked ? (
                      <TextInput
                        aria-label={t("{path} 的仓库名", { path: c.path })}
                        data-testid="repo-name"
                        className="mb-0.5 !w-[220px] font-semibold"
                        invalid={!!repoNameError(c)}
                        value={c.name}
                        onChange={(e) => setItems((l) => l.map((x) => (x.path === c.path ? { ...x, name: e.target.value } : x)))}
                      />
                    ) : (
                      <div className="truncate text-[14px] font-semibold">{c.name}</div>
                    )}
                    <div className="truncate font-mono text-[12px] text-muted" title={c.path}>
                      {c.path}
                    </div>
                  </div>
                  {c.inspection && isRecognised(c.inspection) && <Chip tone="ok">{tr("已识别 · {describeCandidate}", { describeCandidate: describeCandidate(c.inspection!, launchers) })}</Chip>}
                  {c.inspection && !isRecognised(c.inspection) && c.checked && <Chip tone="warn">{t("没有识别出启动方式")}</Chip>}
                </div>
                {c.error && (
                  <div role="alert" className="mt-1.5 flex items-start gap-1.5 pl-7 text-[12px] text-err">
                    <TriangleAlert size={13} className="mt-0.5 shrink-0" />
                    <span className="break-all">{c.error}</span>
                  </div>
                )}
                {c.inspection && c.checked && (
                  <div className="pl-7">
                    <FieldError>{repoNameError(c)}</FieldError>
                  </div>
                )}
                {c.inspection && !isRecognised(c.inspection) && c.checked && (
                  <Unrecognised
                    answer={answers[c.path] ?? { launcher: "", cmd: "", port: "" }}
                    launchers={launchers}
                    showError={tried}
                    onChange={(p) => setAnswer(c.path, p)}
                  />
                )}
              </li>
            ))}
          </ul>
        </div>
        {unk.length > 0 && (
          <p className="m-0 flex items-center gap-1.5 text-[12px] text-muted">
            {t("给没识别出的仓库选一个启动方式")} <InfoTip text={t("选一个最接近的就行；选“不运行此仓库”会把它留在项目外。")} />
          </p>
        )}
        {error && (
          <div role="alert" className="rounded-xl border border-[var(--err-bd)] bg-[var(--err-bg)] px-3.5 py-2.5 text-[13px] text-err">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}

function Unrecognised({ answer, launchers, showError, onChange }: { answer: Answer; launchers: Launcher[]; showError: boolean; onChange: (p: Partial<Answer>) => void }) {
  const err = validateAnswer(answer);
  return (
    <div className="mt-2 space-y-2 pl-7">
      <div className="flex items-center gap-2">
        <span className="shrink-0 text-[12px] text-muted">{t("启动方式")}</span>
        <div className="w-[260px]">
          <Select
            aria-label={t("启动方式")}
            invalid={showError && !!err && !answer.launcher}
            value={answer.launcher}
            onChange={(v) => onChange({ launcher: v })}
            options={[
              ...launchers.map((l) => ({ value: l.id, label: l.name, group: l.group })),
              { value: SKIP, label: t("不运行此仓库"), group: t("其它") },
              { value: CUSTOM, label: t("自定义命令"), group: t("其它") },
            ]}
          />
        </div>
      </div>
      {answer.launcher === CUSTOM && (
        <div className="grid gap-2 [grid-template-columns:minmax(0,1fr)_120px]">
          <TextInput aria-label={t("启动命令")} placeholder={t("启动命令，例如 node server.js")} className="font-mono" value={answer.cmd} onChange={(e) => onChange({ cmd: e.target.value })} />
          <TextInput aria-label={t("端口")} placeholder={t("端口（可选）")} inputMode="numeric" className="font-mono" value={answer.port} onChange={(e) => onChange({ port: e.target.value })} />
        </div>
      )}
      {showError && err && <FieldError>{err}</FieldError>}
    </div>
  );
}
