import { FolderOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api, isTauri } from "../../lib/api";
import { colon, list as joined, t } from "../../lib/i18n";
import { ingestPicks, msg } from "../../lib/ingest";
import { autoProjectName, buildProjectDraft, nameFound, samePath, uniqueName, unrecognised, type Candidate } from "../../lib/project";
import { commonPrefix } from "../../lib/status";
import { useStore } from "../../lib/store";
import type { Nearby } from "../../lib/types";
import { useLook } from "./data";
import { AddProject } from "../AddProject";
import { warnPortClashes } from "../PortControl";
import { Modal, Skeleton } from "../ui";

const keyOf = (n: Nearby) => n.paths.join("|");
/** What several parts are called together: by the folder they lie in, unless that is only where all code is kept; then by what their names share. */
function together(list: Nearby[]): string {
  const up = (p: string) => p.split(/[\\/]/).slice(0, -1);
  const folders = new Set(list.flatMap((n) => n.paths.map((p) => up(p).join("/").toLowerCase())));
  const folder = up(list[0].paths[0]).pop() ?? "";
  if (folders.size === 1 && !/^(desktop|documents|code|projects?|dev|developer|src|work|workspace|repos?|git|github|桌面|文档)$/i.test(folder)) return folder;
  const shared = commonPrefix(list.map((n) => n.name)).replace(/[-_. ]+$/, "");
  return shared || list[0].name;
}
/**
 * Adding projects is choosing them: the ones on this computer are listed, the latest first. As many as wanted are ticked and added together,
 * each by itself or all as one (a project whose parts lie in several folders). Another place can be opened, and folders can be dropped on the
 * window at any time. `inline`: it is the page itself (there is no project yet), else a dialog.
 */
export function PickProject({ inline = false }: { inline?: boolean }) {
  const { addProject } = useStore();
  const [found, setFound] = useState<Nearby[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [over, setOver] = useState(false);
  const [said, setSaid] = useState("");
  const [review, setReview] = useState<Candidate[] | null>(null);
  // (while some are being added the first one of them does not end it)
  const on = inline || addProject || busy;

  useEffect(() => {
    if (!on) return;
    let live = true;
    setSaid("");
    setFound(null);
    setChosen(new Set());
    api.nearbyProjects().then(
      (l) => live && setFound(l),
      () => live && setFound([]),
    );
    return () => void (live = false);
  }, [on]);
  const close = () => {
    if (busy) return;
    useStore.getState().setAddProject(false);
  };

  /** The folders of one project become a project; `null`: something has to be decided first (the dialog asks). */
  const taken = useRef<string[]>([]);
  const make = async (picks: string[], wanted?: string): Promise<string | null> => {
    const st = useStore.getState();
    const [launchers, got] = await Promise.all([api.listLaunchers(), ingestPicks(picks, [])]);
    const { list: items, renamed } = nameFound(got.list, []);
    const repos = items.filter((c) => c.inspection);
    // it is here already: it is opened
    const had = st.projects.find((x) => repos.length > 0 && repos.every((c) => x.repos.some((r) => samePath(r.path, c.inspection!.path))));
    if (had) return had.id;
    if (!repos.length) throw new Error(items[0]?.error ?? t("没有找到可以运行的服务"));
    if (repos.length > 6 || renamed || items.some((c) => c.error) || unrecognised(items).length) {
      // which of so many, or how one of them is started
      setReview(items);
      return null;
    }
    const names = [...st.projects, ...st.unreadable].map((x) => x.name).concat(taken.current);
    const name = uniqueName(wanted || autoProjectName(repos.map((c) => ({ name: c.inspection!.name, path: c.inspection!.path }))) || t("项目"), names);
    const made = await api.createProject(buildProjectDraft(name, items, {}, launchers, {}));
    taken.current.push(made.name);
    return made.id;
  };
  const done = () => {
    useStore.getState().setAddProject(false);
  };
  /** One project, which is opened then. */
  const take = async (picks: string[], wanted?: string) => {
    if (!picks.length || busy) return;
    setBusy(true);
    setSaid("");
    try {
      const id = await make(picks, wanted);
      if (!id) return;
      await useStore.getState().reloadProjects();
      done();
      useLook.getState().toggle(id, true);
      void useStore.getState().selectProject(id).then((ok) => ok && warnPortClashes());
    } catch (e) {
      setSaid(msg(e));
    } finally {
      setBusy(false);
    }
  };
  const near = (found ?? []).filter((n) => chosen.has(keyOf(n)));
  /** Each of the ticked ones by itself. */
  const takeAll = async () => {
    if (busy || !near.length) return;
    if (near.length === 1) return take(near[0].paths, near[0].name);
    setBusy(true);
    setSaid("");
    const failed: Nearby[] = [];
    const why: string[] = [];
    let made = 0;
    for (const n of near) {
      try {
        if (await make(n.paths, n.name)) made++;
      } catch (e) {
        failed.push(n);
        why.push(`${n.name}${colon()}${msg(e)}`);
      }
    }
    if (made) await useStore.getState().reloadProjects();
    setBusy(false);
    setFound((l) => l?.filter((n) => !near.includes(n) || failed.includes(n)) ?? l);
    setChosen(new Set());
    if (why.length) setSaid(why.join("\n"));
    else done();
  };
  const toggle = (k: string) =>
    setChosen((s) => {
      const n = new Set(s);
      if (!n.delete(k)) n.add(k);
      return n;
    });
  const takeRef = useRef(take);
  takeRef.current = take;

  // a folder dropped anywhere on the window
  useEffect(() => {
    if (!isTauri) return;
    let off: (() => void) | undefined;
    let gone = false;
    void import("@tauri-apps/api/webview").then(({ getCurrentWebview }) =>
      getCurrentWebview()
        .onDragDropEvent(({ payload }) => {
          setOver((payload.type === "enter" || payload.type === "over") && !document.querySelector('[role="dialog"][aria-modal="true"]'));
          if (payload.type !== "drop" || !payload.paths.length) return;
          // (a question that is open comes first)
          if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
          useStore.getState().setAddProject(true);
          setTimeout(() => void takeRef.current(payload.paths), 60);
        })
        .then((f) => (gone ? f() : (off = f)))
        .catch(() => undefined),
    );
    return () => {
      gone = true;
      off?.();
    };
  }, []);
  const browse = () => void api.pickFolders().then((x) => (x.length ? take(x) : undefined));
  if (review)
    return (
      <AddProject
        initial={review}
        onClose={() => {
          setReview(null);
          close();
        }}
      />
    );
  if (!on && !over) return null;
  const none = found?.length === 0;
  const body = (
    <div className="picks" data-testid="pick-project" data-over={over || undefined}>
      <p>{over ? t("松手就添加") : none ? (inline ? t("没有在常用的位置找到项目，选一下它在哪里") : t("常用位置里的项目都已经添加了")) : t("这台电脑上最近改过的，可以选多个，也可以把文件夹拖进来")}</p>
      <div className="picks-list">
        {found
          ? found.map((n) => (
              <label key={keyOf(n)} className="pick" data-testid="nearby" data-tip={n.paths.join("\n")} onDoubleClick={() => void take(n.paths, n.name)}>
                <input type="checkbox" checked={chosen.has(keyOf(n))} disabled={busy} onChange={() => toggle(keyOf(n))} />
                <b>{n.name}</b>
                <span>{n.services > 1 ? t("{n} 个服务，{kinds}", { n: n.services, kinds: joined(n.kinds.slice(0, 2)) }) : joined(n.kinds.slice(0, 2))}</span>
                <small>{n.paths[0].split(/[\\/]/).slice(0, -1).join("\\")}</small>
              </label>
            ))
          : [0, 1, 2, 3].map((i) => <Skeleton key={i} className="my-1.5 h-[30px]" />)}
      </div>
      {said && (
        <div role="alert" className="picks-said">
          {said}
        </div>
      )}
      <div className="picks-foot">
        <button type="button" className="pill" data-main={none || undefined} data-testid="pick-folder" disabled={busy} onClick={browse}>
          <FolderOpen />
          {t("选择文件夹")}
        </button>
        <span className="flex-1" />
        {near.length > 1 && (
          <button type="button" className="pill" data-testid="add-as-one" data-tip={t("它们是同一个项目的几部分，一起启动")} disabled={busy} onClick={() => void take(near.flatMap((n) => n.paths), together(near))}>
            {t("合成一个项目")}
          </button>
        )}
        {!none && (
          <button type="button" className="pill" data-main data-testid="add-chosen" disabled={busy || !near.length} onClick={() => void takeAll()}>
            {busy ? t("正在添加") : near.length > 1 ? t("添加 {n} 个项目", { n: near.length }) : t("添加")}
          </button>
        )}
      </div>
    </div>
  );
  if (inline)
    return (
      <section className="first">
        {body}
      </section>
    );
  return (
    <Modal title={t("添加项目")} width={620} onClose={close}>
      <div className="px-5 pb-5">{body}</div>
    </Modal>
  );
}
