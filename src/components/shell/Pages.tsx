import { ChevronLeft, EthernetPort, Play } from "lucide-react";
import { useMemo } from "react";
import { sep, t } from "../../lib/i18n";
import { useStore } from "../../lib/store";
import { ExternalPage } from "../ExternalPage";
import { GitPage } from "../GitPage";
import { LogsPage } from "../LogsPage";
import { dragProps } from "../TitleBar";
import { Main } from "./Actions";
import { act, comma, envTitle, hm, isUp, lanesOf, nameOf, ranLast, useLook, useViews } from "./data";
import { Use, type Runner } from "./Use";

// ---------------------------------------------------------------------------------------------
// what runs on this computer, and what it uses
// ---------------------------------------------------------------------------------------------

export function ProcsPage() {
  const { projects, peek, openCopy, startProject, pending, projectId, external, openExternal } = useStore();
  const setFrom = useLook((s) => s.setFrom);
  const views = useViews();
  const everything = useMemo(() => Object.values(views).flatMap((v) => v.environments.flatMap((e) => e.services)), [views]);
  const last = everything.some(isUp) ? null : ranLast(everything);
  const list = useMemo(() => {
    const out: Runner[] = [];
    for (const p of projects)
      for (const env of views[p.id]?.environments ?? [])
        for (const l of lanesOf(env, views[p.id])) if (isUp(l.s)) out.push({ id: l.s.key, name: l.name, of: `${p.name}${comma()}${envTitle(env)}`, port: l.s.port ?? null, s: l.s });
    // a program that is no service and holds the port of one
    for (const x of external) if (x.services.length && !out.some((r) => r.s?.external?.pid === x.pid)) out.push({ id: `pid-${x.pid}`, name: x.name, of: t("其他程序"), port: x.ports[0] ?? null, p: x });
    return out;
  }, [projects, views, external]);
  return (
    <>
      <header className="top" {...dragProps()}>
        <h1 data-testid="page-title">{t("进程")}</h1>
        {!list.length && last && <Main services={everything} />}
        {projects.length > 0 && (
          <button type="button" className="ib" data-testid="to-ports" aria-label={t("端口和其他程序")} data-tip={t("端口和其他程序")} onClick={() => openExternal()}>
            <EthernetPort />
          </button>
        )}
      </header>
      {list.length ? (
        <Use
          list={list}
          onOpen={(r) => {
            setFrom("procs");
            if (r.s) void peek(r.s.key);
          }}
        />
      ) : (
        <div className="body">
          <div className="resting" data-testid="resting">
            <h2>{t("没有服务在运行")}</h2>
            {last && <p>{t("上次从 {from} 运行到 {to}，一共 {n} 个", { from: hm(last.from), to: hm(last.to), n: last.list.length })}</p>}
            {projects.map((p) => {
              const main = views[p.id]?.environments.find((e) => e.is_main);
              const names = main ? main.services.map((s) => nameOf(s, main.services)) : [];
              return (
                <div key={p.id} className="rest-row">
                  <button type="button" onClick={() => main && void openCopy(p.id, main.id)}>
                    <b>{p.name}</b>
                    <span>{names.join(sep())}</span>
                  </button>
                  <button type="button" className="pill" disabled={!names.length || (projectId === p.id && !!main && !!pending[`env:${main.id}`])} onClick={() => void startProject(p.id)}>
                    <Play />
                    {t("启动")}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// Git, logs, ports
// ---------------------------------------------------------------------------------------------

/** Pages that are one step beside the way: the code of a copy, what was printed before, the ports. */
export function ToolPage({ page }: { page: "git" | "logs" | "ports" }) {
  const { projectId, goHome, view, selectedEnv, openEnv } = useStore();
  if (page === "git") return <GitPage key={projectId} />;
  const back = () => {
    const env = view?.environments.find((e) => e.id === selectedEnv) ?? view?.environments[0];
    if (page === "ports" || !env) goHome();
    else openEnv(env.id);
  };
  return (
    <>
      <header className="top crumb" {...dragProps()}>
        <button type="button" className="ib" data-testid="back" aria-label={t("返回")} data-tip={t("返回")} onClick={back}>
          <ChevronLeft />
        </button>
        <span className="who">
          <b data-testid="page-title">{page === "logs" ? t("以前的输出") : t("端口和其他程序")}</b>
        </span>
      </header>
      <div className="tool" data-page={page}>
        {page === "logs" ? <LogsPage key={projectId} /> : <Ports key={projectId} />}
      </div>
    </>
  );
}

/** Which program answers on which port of the project, and what else of it runs outside. */
function Ports() {
  const { view, peek } = useStore();
  const rows = (view?.environments ?? [])
    .flatMap((e) => lanesOf(e, view))
    .flatMap((l) => {
      const ports = l.s.listening_elsewhere?.includes(l.s.port ?? 0) ? l.s.listening_elsewhere : l.s.port != null ? [l.s.port] : [];
      return ports.map((port) => ({ l, port, by: l.s.status === "external" ? l.s.external : null }));
    })
    .sort((a, b) => Number(isUp(b.l.s)) - Number(isUp(a.l.s)) || a.port - b.port);
  return (
    <div className="ports">
      {rows.length > 0 && (
        <div className="ports-own" role="table" aria-label={t("服务的端口")}>
          {rows.map(({ l, port, by }) => (
            <button key={l.s.key + port} type="button" className="port" role="row" data-idle={!isUp(l.s) || undefined} onClick={() => void peek(l.s.key, "settings")}>
              <b>{port}</b>
              <span>{l.name}</span>
              <span className="mid">{envTitle(l.env)}</span>
              <span className="mid">{!isUp(l.s) ? t("空闲") : by ? t("{name} {pid}，由 {source} 启动", { name: by.name, pid: by.pid, source: by.source || t("其他程序") }) : t("Kovra 启动，PID {pid}", { pid: l.s.pid ?? "" })}</span>
              {isUp(l.s) && l.s.url ? (
                <a
                  onClick={(e) => {
                    e.stopPropagation();
                    act.open(l.s.url!);
                  }}
                >
                  {t("打开")}
                </a>
              ) : (
                <i />
              )}
            </button>
          ))}
        </div>
      )}
      <ExternalPage />
    </div>
  );
}
