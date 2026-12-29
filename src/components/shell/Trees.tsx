import { Ellipsis, GitCompare, Play, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import { t } from "../../lib/i18n";
import { inOrder } from "../../lib/order";
import { useStore } from "../../lib/store";
import { readTrees, useTrees } from "../../lib/trees";
import type { EnvironmentInfo } from "../../lib/types";
import { MenuButton } from "../Menu";
import { envMenu } from "../menus";
import { dragProps } from "../TitleBar";
import { Spinner } from "../ui";
import { envTitle, isUp, type Lane, lanesOf, morph, useHistoryTick, useLook, useViews } from "./data";
import { Card } from "./Overview";
import { orderName } from "./ServiceList";
import { type Scale, scaleOf, Totals } from "./Usage";

const NONE: string[] = [];

/** The services of every worktree, the same way as those of the main directory; a worktree is no more than the name above its own. `at`: the one that was asked for. */
export function TreesPage({ project, at }: { project: { id: string; name: string }; at?: string }) {
  const view = useViews()[project.id];
  const last = useTrees((s) => s.at);
  // (titles come from what was done in them)
  useTrees((s) => s.facts);
  const setNewEnv = useStore((s) => s.setNewEnv);
  const setFrom = useLook((s) => s.setFrom);
  const put = useLook((s) => s.order[project.id]) ?? NONE;
  useEffect(() => setFrom(null), [setFrom]);
  useHistoryTick();
  const heads = (view?.environments ?? []).filter((e) => !e.is_main).flatMap((e) => e.members.map((m) => `${m.worktree}@${m.branch}`)).join("|");
  useEffect(() => void readTrees(), [project.id, heads]);
  useEffect(() => {
    let live = true;
    let off = () => {};
    void api.on("git-changed", () => void readTrees()).then((f) => (live ? (off = f) : f()));
    return () => {
      live = false;
      off();
    };
  }, []);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (at) box.current?.querySelector(`[data-env="${CSS.escape(at)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [at]);
  const when = (e: EnvironmentInfo) => Math.max(0, ...e.members.map((m) => (m.worktree ? (last[m.worktree] ?? 0) : 0)));
  const list = (view?.environments ?? [])
    .filter((e) => !e.is_main)
    .sort((a, b) => when(b) - when(a))
    .map((env) => ({ env, lanes: inOrder(lanesOf(env, view), orderName, put) }));
  const all = list.flatMap((x) => x.lanes);
  const [x, setX] = useState<number | null>(null);
  const scale = scaleOf(all, x);
  const add = (
    <button type="button" className="pill" data-testid="new-tree" onClick={() => setNewEnv(true)}>
      <Plus />
      {t("新建工作树")}
    </button>
  );
  return (
    <>
      <header className="top" {...dragProps()}>
        <h1 data-testid="page-title">{t("工作树")}</h1>
        {list.length > 0 && add}
      </header>
      <div className="body copy-body" data-look="list">
        {!view ? null : list.length ? (
          <div ref={box} className="svc-list trees" data-testid="trees">
            {all.some((l) => isUp(l.s)) && (
              <div className="row th" aria-hidden="true">
                <span />
                <Totals lanes={all} scale={scale} />
                <span />
              </div>
            )}
            {list.map((e) => (
              <Tree key={e.env.id} {...e} scale={scale} onAt={setX} />
            ))}
          </div>
        ) : (
          <div className="void">
            <h2>{t("还没有工作树")}</h2>
            <p>{t("工作树是同一个仓库的另一份代码，改它不影响主目录。Codex、Claude Code 建的也会出现在这里")}</p>
            {add}
          </div>
        )}
      </div>
    </>
  );
}

function Tree({ env, lanes, scale, onAt }: { env: EnvironmentInfo; lanes: Lane[]; scale: Scale; onAt: (x: number | null) => void }) {
  const { pick, openGit, startEnv, pending } = useStore();
  const title = envTitle(env);
  const here = env.members.filter((m) => m.worktree);
  const code = () => openGit("commit", here[0]?.repo, here[0]?.worktree ?? undefined);
  const idle = env.services.filter((s) => !isUp(s) && !s.error);
  const wait = !!pending[`env:${env.id}`];
  return (
    <section data-testid="tree" data-env={env.id} aria-label={title}>
      <header className="tree-h">
        <h2 data-tip={title.length > 50 ? title : undefined}>{title}</h2>
        {idle.length > 1 && (
          <button type="button" className="ib" data-testid="tree-start" disabled={wait} aria-label={t("全部启动")} data-tip={t("全部启动")} onClick={() => void startEnv(env.id)}>
            {wait ? <Spinner size={14} /> : <Play />}
          </button>
        )}
        <MenuButton items={[{ id: "changes", label: t("看代码更改"), icon: <GitCompare size={14} />, onSelect: code }, { separator: true }, ...envMenu(env).slice(4)]} label={t("更多")} align="start" className="ib" data-testid="tree-more">
          <Ellipsis />
        </MenuButton>
      </header>
      {lanes.map((l, i) => (
        <Card key={l.s.key} lane={l} env={env} onGo={() => morph(l.s.key, () => pick(env.id, l.s.key, "logs"))} scale={scale} onAt={onAt} index={i} ticked={false} />
      ))}
    </section>
  );
}
