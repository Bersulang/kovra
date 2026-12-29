import { ArrowUpRight, Check, Ellipsis, LayoutGrid, Plus, Waypoints, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api";
import { spanText } from "../../lib/external";
import { t } from "../../lib/i18n";
import { inOrder } from "../../lib/order";
import { useLooks } from "../../lib/look";
import { said } from "../../lib/plot";
import { useStore } from "../../lib/store";
import { lastRun as lastTask, useTasks } from "../../lib/tasks";
import type { EnvironmentInfo, ServiceInfo } from "../../lib/types";
import { contextProps, MenuButton, useMenu } from "../Menu";
import { envMenu, serviceMenu } from "../menus";
import { linkTip } from "../Outbound";
import { dragProps } from "../TitleBar";
import { Skeleton } from "../ui";
import { Actions } from "./Actions";
import { Batch, takeAll } from "./Batch";
import { act, comma, envTitle, isUp, type Lane, lanesOf, morph, starterOf, stateOf, usageNow, useHistoryTick, useLook, useViews } from "./data";
import { edgesOf, forgetPlaces, hasPlaces, keepSeen, Net } from "./Net";
import { ServicePage, TaskPage } from "./Service";
import { orderName, ServiceList } from "./ServiceList";
import { TreesPage } from "./Trees";
import { type Scale, scaleOf, Totals, Usage } from "./Usage";

/** The page of a copy: how its services are connected, or the one of them that was gone into. */
export function CopyPage({ env, project }: { env: EnvironmentInfo | undefined; project: { id: string; name: string } }) {
  const sel = useStore((s) => s.sel);
  const views = useViews();
  const { open, runs } = useTasks();
  const put = useLook((s) => s.order[project.id]);
  const all = useMemo(() => (env ? lanesOf(env, views[project.id]) : []), [env, views, project.id]);
  const cur = env ? (sel[env.id] ?? "") : "";
  const at = all.find((l) => `s:${l.s.key}` === cur);
  const task = env && open ? lastTask(project.id, open, runs) : undefined;
  if (env && task) return <TaskPage env={env} run={task} />;
  if (env && at) return <ServicePage key={at.s.key} copy={env} lane={at} all={put ? inOrder(all, orderName, put) : all} />;
  // (a worktree has no page of its own: it stands in the list of them)
  if (env && !env.is_main) return <TreesPage project={project} at={env.id} />;
  return <Overview env={env} project={project} lanes={all} />;
}

export const toneOf = (s: ServiceInfo) => (s.status === "crashed" ? "bad" : s.status === "starting" ? "run" : isUp(s) ? "ok" : "idle");

/** Where it answers; a click opens it. One that rests only names its port. `port`: no more than the port. */
export function Address({ s, port = false }: { s: ServiceInfo; port?: boolean }) {
  const url = isUp(s) ? s.url : null;
  const text = port && s.port != null ? String(s.port) : url ? url.replace(/^https?:\/\//, "").replace(/\/$/, "") : s.port != null ? `localhost:${s.port}` : "";
  if (!url) return <span className="addr">{text}</span>;
  return (
    <button type="button" className="addr" data-testid="address" data-tip={t("打开 {url}", { url })} onClick={() => act.open(url)}>
      {text}
    </button>
  );
}

/** Which variables of the services point at another one is read again (it is read by itself when a service is added). */
async function rescan(id: string) {
  const { reloadProjects, notify } = useStore.getState();
  try {
    const n = await api.rescanLinks(id);
    await reloadProjects();
    notify(n ? t("找到 {n} 个指向其它服务的变量，相关服务重启后生效", { n }) : t("没有找到指向其它服务的变量"));
  } catch (e) {
    notify(String(e instanceof Error ? e.message : e), "error");
  }
}

function Overview({ env, project, lanes }: { env: EnvironmentInfo | undefined; project: { id: string; name: string }; lanes: Lane[] }) {
  const setAddService = useStore((s) => s.setAddService);
  const look = useLooks((s) => s.home);
  const pick = useStore((s) => s.pick);
  const setFrom = useLook((s) => s.setFrom);
  const [places, setPlaces] = useState(0);
  useEffect(() => setFrom(null), [setFrom]);
  const list = look === "list";
  const own = lanes;
  const id = `${project.id}/${env?.id ?? ""}`;
  // a picture of one thing says nothing
  useHistoryTick();
  const edges = edgesOf(lanes, project.id);
  const map = !list && edges.length > 0;
  useEffect(() => keepSeen(edges));
  const go = (l: Lane) => env && morph(l.s.key, () => pick(env.id, l.s.key, "logs"));
  // the ones that are ticked: what the buttons above are for then
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const picked = own.filter((l) => ticked.has(l.s.key)).map((l) => l.s);
  const tick = (key: string) =>
    setTicked((had) => {
      const next = new Set(had);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const many = own.length > 1;
  useEffect(() => {
    if (!picked.length) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && !document.querySelector('[role="menu"], [role="dialog"]') && setTicked(new Set());
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [picked.length]);
  // where the pointer is on the pictures of the list: all of them show that moment
  const [at, setAt] = useState<number | null>(null);
  const scale = map ? undefined : scaleOf(lanes, at);
  const ordered = useLook((s) => !!s.order[project.id]);
  const card = (l: Lane, i?: number, onMove?: (by: 1 | -1) => void) => (
    <Card key={l.s.key} lane={l} env={env!} onGo={() => go(l)} scale={i != null ? scale : undefined} onAt={setAt} onMove={onMove} index={i} ticked={ticked.has(l.s.key)} onTick={many ? () => tick(l.s.key) : undefined} />
  );
  const strangers = own.filter((l) => l.s.status === "external").map((l) => l.s);
  return (
    <>
      <header className="top" {...dragProps()}>
        {picked.length ? (
          <h1 className="picked" data-testid="picked">
            {t("已选 {n} 个", { n: picked.length })}
            <button type="button" className="ib" aria-label={t("取消选择")} data-tip={t("取消选择")} data-kbd="Esc" onClick={() => setTicked(new Set())}>
              <X />
            </button>
          </h1>
        ) : (
          <h1 data-testid="page-title">{env ? envTitle(env) : project.name}</h1>
        )}
        {env && many && <Batch env={env} services={picked.length ? picked : own.map((l) => l.s)} some={picked.length > 0} onDone={() => setTicked(new Set())} />}
        {env && (
          <MenuButton
            items={[
              // (starting and stopping all are the buttons beside it)
              ...(strangers.length > 1 ? [{ id: "take-all", label: t("全部用 Kovra 重启"), tip: t("有 {n} 个不是 Kovra 启动的，重启后能在这里看输出", { n: strangers.length }), icon: <ArrowUpRight size={14} />, onSelect: () => void takeAll(strangers) }, { separator: true } as const] : []),
              ...(many ? envMenu(env).slice(4) : envMenu(env)),
              ...(env.is_main && own.length > 1 ? [{ separator: true } as const, { id: "rescan", label: t("重新找服务之间的连接"), tip: t("改过 .env 里别的服务的地址后用一次"), icon: <Waypoints size={14} />, onSelect: () => void rescan(project.id) }] : []),
              ...((map ? hasPlaces(id) : ordered) ? [{ separator: true } as const, { id: "places", label: t("恢复原来的排列"), icon: <LayoutGrid size={14} />, onSelect: () => (map ? (forgetPlaces(id), setPlaces((n) => n + 1)) : useLook.getState().setOrder(project.id, [])) }] : []),
            ]}
            label={t("更多")}
            className="ib"
            data-testid="page-more"
          >
            <Ellipsis />
          </MenuButton>
        )}
      </header>
      <div className="body copy-body" data-look={map ? "map" : "list"} data-ticking={picked.length ? "" : undefined}>
        {!env ? (
          <div className="svc-list">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="my-1.5 h-[46px] !rounded-[14px]" />
            ))}
          </div>
        ) : !lanes.length ? (
          <div className="void">
            <h2>{t("还没有服务")}</h2>
            <p>{t("服务是这个项目里要运行的程序，例如前端和接口")}</p>
            <button type="button" className="pill" data-main onClick={() => setAddService(true)}>
              <Plus />
              {t("添加服务")}
            </button>
          </div>
        ) : map ? (
          <Net key={id + places} id={id} lanes={lanes} onOpen={go} card={(l) => card(l)} />
        ) : (
          <ServiceList
            key={id}
            project={project.id}
            lanes={lanes}
            card={card}
            head={
              scale &&
              lanes.some((l) => isUp(l.s)) && (
                <div className="row th" aria-hidden="true">
                  <span />
                  <Totals lanes={lanes} scale={scale} />
                  <span />
                </div>
              )
            }
          />
        )}
      </div>
    </>
  );
}

/** One service in few words, the same on the map and in the list: its name and port, how it is, what it uses, and what can be done. Why it crashed is said on its page. */
export function Card({ lane, env, onGo, scale, onAt, onMove, index = 0, ticked, onTick }: { lane: Lane; env: EnvironmentInfo; onGo: () => void; scale?: Scale; onAt: (x: number | null) => void; onMove?: (by: 1 | -1) => void; index?: number; ticked: boolean; onTick?: () => void }) {
  const { s } = lane;
  const row = !!scale;
  const menu = useMenu(t("服务菜单"));
  const wait = useStore((st) => st.pending[s.key]);
  const up = isUp(s);
  const says = stateOf(s);
  const astray = up ? (s.outbound ?? []).find((o) => o.wrong_env) : undefined;
  // who started it, when that was not Kovra
  const by = s.status === "external" && s.external ? (starterOf(s.external) ?? t("外部启动")) : "";
  const since = s.external?.created_at ?? s.started_at_ms;
  const how = row && up && !wait && s.status !== "starting" && since ? spanText(since, Date.now()) : says.text;
  const ctx = contextProps(menu.open, () => serviceMenu(s));
  const name = (
    <h3>
      <span className="lead">
        <i className="dot" data-tone={toneOf(s)} data-live={(up && s.status !== "starting") || undefined} />
        {onTick && (
          <button type="button" className="tick" role="checkbox" aria-checked={ticked} aria-label={t("选中 {name}", { name: lane.name })} data-testid="tick" onClick={onTick}>
            <Check />
          </button>
        )}
      </span>
      <b data-morph={s.key} data-part="service-name" data-tip={lane.name.length > 18 ? lane.name : undefined}>
        {lane.name}
      </b>
    </h3>
  );
  const address = <Address s={s} port />;
  const state = (
    <p className={astray ? "hot" : says.bad ? "bad" : ""} data-tip={astray ? linkTip(astray, env) : by || row ? [says.text, by].filter(Boolean).join(comma()) : undefined}>
      {astray ? t("连到了别的工作树") : how}
      {!row && by && !astray && <em>{by}</em>}
    </p>
  );
  return (
    <div
      className={row ? "row" : "card"}
      role="button"
      tabIndex={0}
      data-testid="service"
      data-key={s.key}
      data-name={row ? orderName(lane) : undefined}
      data-status={s.status}
      data-up={up || undefined}
      data-tall={(row && (up || wait === "starting" || wait === "restarting")) || undefined}
      data-bad={s.status === "crashed" || undefined}
      data-ticked={ticked || undefined}
      style={row ? ({ "--i": `${index * 35}ms` } as React.CSSProperties) : undefined}
      aria-label={`${lane.name} ${says.text}`}
      onClick={row ? (e) => !(e.target as Element).closest("button, a") && (onTick && (e.ctrlKey || e.metaKey) ? onTick() : onGo()) : undefined}
      onContextMenu={(e) => void useStore.getState().withProject(s.key, () => ctx.onContextMenu(e))}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onGo();
        } else if (onTick && e.key.toLowerCase() === "x" && !e.ctrlKey && !e.metaKey && !e.altKey) onTick();
        else if (row && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
          e.preventDefault();
          if (e.altKey) return onMove?.(e.key === "ArrowDown" ? 1 : -1);
          const next = e.key === "ArrowDown" ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling;
          (next as HTMLElement | null)?.focus();
        } else ctx.onKeyDown(e);
      }}
    >
      {scale ? (
        <>
          <div className="id-of">
            {name}
            <div className="sub">
              {address}
              {state}
              {by && <em>{by}</em>}
            </div>
          </div>
          <Usage s={s} m="mem" scale={scale} onAt={onAt} />
          <Usage s={s} m="cpu" scale={scale} onAt={onAt} />
        </>
      ) : (
        <>
          {name}
          {address}
          {state}
          <span className="num">{said(usageNow(s).mem, "mem")}</span>
        </>
      )}
      <span className={up ? "acts" : "acts go"}><Actions s={s} open={false} icon /></span>
      {menu.node}
    </div>
  );
}

