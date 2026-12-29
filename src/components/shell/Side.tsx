import { Activity, ArrowDownToLine, Ellipsis, Folder, FolderOpen, PanelLeft, Plus, Search, Settings2, TriangleAlert } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { keys } from "../../lib/format";
import { t } from "../../lib/i18n";
import { useStore } from "../../lib/store";
import { useTasks } from "../../lib/tasks";
import { useUpdate } from "../../lib/updates";
import { contextProps, MenuButton, useMenu } from "../Menu";
import { envMenu, projectMenu } from "../menus";
import { dragProps } from "../TitleBar";
import { still } from "../../lib/motion";
import { envTitle, useLook, useViews } from "./data";
import type { Page } from "./Shell";

export function Side({ page }: { page: Page }) {
  const { projects, unreadable, projectId, selectedEnv, goHome, openCopy, openTrees, trees: treesOpen, selectProject, setPaletteOpen, setSettingsOpen, setAddProject, setSidebarHidden, withProject, pending } = useStore();
  const views = useViews();
  const { open, toggle } = useLook();
  const menu = useMenu(t("更多"));
  const bad = new Set(unreadable.map((u) => u.id));
  const list = [...projects.filter((p) => !bad.has(p.id)), ...unreadable];
  const box = useRef<HTMLElement>(null);
  useSlide(box);
  /** how the services of a row are, in one dot; nothing while they rest */
  const dot = (list: { status: string; key: string }[]) => {
    const broke = list.some((x) => x.status === "crashed");
    const wait = !broke && list.some((x) => x.status === "starting" || pending[x.key]);
    if (!broke && !wait && !list.some((x) => x.status === "running" || x.status === "external")) return null;
    const words = broke ? t("崩溃") : wait ? t("正在启动") : t("在运行");
    return <i className="dot" role="img" data-tone={broke ? "bad" : wait ? "run" : "ok"} aria-label={words} data-tip={words} />;
  };
  return (
    <nav ref={box} className="side" aria-label={t("侧栏")} data-testid="sidebar">
      <i className="here" aria-hidden="true" />
      <div className="brand" {...dragProps()}>
        <span>Kovra</span>
        <button type="button" className="ib" data-testid="sidebar-toggle" aria-label={t("隐藏侧栏")} data-tip={t("隐藏侧栏")} data-kbd={keys("Ctrl", "B")} onClick={() => setSidebarHidden(true)}>
          <PanelLeft />
        </button>
      </div>
      <button type="button" className="item" data-testid="palette-trigger" onClick={() => setPaletteOpen(true)}>
        <Search />
        <span>{t("搜索")}</span>
        <kbd>{keys("Ctrl", "K")}</kbd>
      </button>
      <button type="button" className="item" data-testid="nav-procs" data-on={page === "procs" || page === "ports" || undefined} aria-current={page === "procs" ? "page" : undefined} onClick={goHome}>
        <Activity />
        <span>{t("进程")}</span>
      </button>
      <div className="section">
        <span>{t("项目")}</span>
        <button type="button" className="ib" data-testid="add-project" aria-label={t("添加项目")} data-tip={t("添加项目")} onClick={() => setAddProject(true)}>
          <Plus />
        </button>
      </div>
      <div className="tree">
        {list.map((p) => {
          const here = (page === "copy" || page === "git" || page === "logs") && projectId === p.id;
          if (bad.has(p.id))
            return (
              <button key={p.id} type="button" className="item" data-on={here || undefined} onClick={() => void selectProject(p.id)}>
                <TriangleAlert />
                <span>{p.name}</span>
                <em>{t("读不出来")}</em>
              </button>
            );
          const envs = views[p.id]?.environments ?? [];
          const on = open[p.id] ?? here;
          const services = envs.flatMap((e) => e.services);
          const main = envs.find((e) => e.is_main);
          const trees = envs.filter((e) => !e.is_main);
          const inTrees = here && (treesOpen || trees.some((e) => e.id === selectedEnv));
          const press = () => {
            // the first press goes in; the folder opens on the way
            if (on) toggle(p.id, false);
            else {
              toggle(p.id, true);
              if (main && !here) {
                useTasks.setState({ open: null });
                void openCopy(p.id, main.id);
              }
            }
          };
          return (
            <div key={p.id} data-testid="side-project" data-project={p.id}>
              <div className="folder" {...contextProps(menu.open, () => projectMenu(p.id))}>
                <button type="button" className="item" aria-expanded={on} data-on={(here && !on) || undefined} onClick={press} data-tip={p.name.length > 20 ? p.name : undefined}>
                  {on ? <FolderOpen /> : <Folder />}
                  <span>{p.name}</span>
                  {!on && dot(services)}
                </button>
                <span className="more">
                  <MenuButton items={projectMenu(p.id)} label={t("更多")} className="ib">
                    <Ellipsis />
                  </MenuButton>
                </span>
              </div>
              <Unfold on={on}>
                {main && (
                  <button
                    type="button"
                    className="item copy"
                    data-testid="side-copy"
                    data-env={main.id}
                    data-on={(here && !inTrees) || undefined}
                    aria-current={here && !inTrees ? "page" : undefined}
                    onClick={() => {
                      useTasks.setState({ open: null });
                      void openCopy(p.id, main.id);
                    }}
                    {...contextProps((at) => void withProject(`${p.id}::${main.id}`, () => menu.open(at, envMenu(main))), () => [])}
                  >
                    <span>{envTitle(main)}</span>
                    {dot(main.services)}
                  </button>
                )}
                {main && (
                  <button
                    type="button"
                    className="item copy"
                    data-testid="side-trees"
                    data-on={inTrees || undefined}
                    aria-current={here && treesOpen ? "page" : undefined}
                    onClick={() => {
                      useTasks.setState({ open: null });
                      void openTrees(p.id);
                    }}
                  >
                    <span>{t("工作树")}</span>
                    {trees.length > 0 && <small>{trees.length}</small>}
                    {dot(trees.flatMap((e) => e.services))}
                  </button>
                )}
              </Unfold>
            </div>
          );
        })}
      </div>
      <UpdateItem />
      <button type="button" className="item" data-testid="settings" onClick={() => setSettingsOpen(true)}>
        <Settings2 />
        <span>{t("设置")}</span>
      </button>
      {menu.node}
    </nav>
  );
}

/** A newer version waits: it stays here until it is pressed. */
function UpdateItem() {
  const { phase, info, install } = useUpdate();
  if (!info || (phase !== "ready" && phase !== "available")) return null;
  const words = phase === "ready" ? t("重启更新") : t("下载并更新");
  return (
    <button type="button" className="item new" data-testid="side-update" data-phase={phase} data-tip={t("更新到 v{version}", { version: info.version })} onClick={() => void install()}>
      <ArrowDownToLine />
      <span>{words}</span>
      <small>{info.version}</small>
    </button>
  );
}

/** The copies of a project: they come out of the folder and go back into it. */
function Unfold({ on, children }: { on: boolean; children: React.ReactNode }) {
  return (
    <div className="unfold" data-on={on || undefined} inert={!on || undefined}>
      <div>{children}</div>
    </div>
  );
}

/** The mark behind the chosen row goes from the old one to the new one. */
function useSlide(box: React.RefObject<HTMLElement | null>) {
  const was = useRef<{ el: Element; y: number } | null>(null);
  useLayoutEffect(() => {
    const nav = box.current;
    const mark = nav?.querySelector<HTMLElement>(":scope > .here");
    const row = nav?.querySelector<HTMLElement>("[data-on].item");
    if (!nav || !mark) return;
    if (!row) {
      was.current = null;
      return;
    }
    const y = row.getBoundingClientRect().top - nav.getBoundingClientRect().top;
    const from = was.current;
    was.current = { el: row, y };
    if (!from || from.el === row || still() || !row.animate) return;
    mark.animate(
      [
        { opacity: 1, transform: `translateY(${from.y}px)`, height: `${row.offsetHeight}px` },
        { opacity: 1, transform: `translateY(${y}px)`, height: `${row.offsetHeight}px` },
      ],
      { duration: 260, easing: "cubic-bezier(.2,.8,.2,1)" },
    );
    row.animate([{ background: "transparent" }, { background: "transparent" }], { duration: 250 });
  });
}
