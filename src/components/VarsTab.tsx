import { Copy, Eye, EyeOff, SlidersHorizontal, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { copyText } from "../lib/clipboard";
import { displayName } from "../lib/status";
import { useStore } from "../lib/store";
import { useEffective } from "../lib/useEffective";
import type { EffectiveLink, EffectiveVar, EnvironmentInfo, ServiceInfo } from "../lib/types";
import { Button } from "./Button";
import { InfoTip, Modal, Skeleton } from "./ui";
import { OutboundList } from "./Outbound";
import { t, tr } from "../lib/i18n";

const SENSITIVE = /PASSWORD|SECRET|TOKEN|KEY/i;

/** Where an injected variable comes from. */
const SOURCE: Record<EffectiveVar["source"], { dot: string; label: (from?: string) => string }> = {
  kovra: { dot: "bg-[var(--accent)]", label: () => t("端口") },
  link: { dot: "bg-[#4f6fd8]", label: (from) => t("自动映射 · {p0}", { p0: from ?? "" }) },
  service: { dot: "bg-[var(--warn)]", label: () => t("自定义") },
  generic: { dot: "bg-[var(--muted)]", label: () => t("Kovra 附加") },
};

/**
 * Lightweight read-only inspector modal for the variables Kovra actually injects into a service in a specific environment.
 * Editing lives exclusively in ServiceSettings.
 */
export function EffectiveVarsModal({ svcKey }: { svcKey: string }) {
  const { view, openVarsModal } = useStore();
  const hit = view?.environments
    .map((env) => ({ env, s: env.services.find((x) => x.key === svcKey) }))
    .find((x): x is { env: EnvironmentInfo; s: ServiceInfo } => !!x.s);

  if (!hit) return null;
  return <EffectiveVarsBody env={hit.env} s={hit.s} onClose={() => openVarsModal(null)} />;
}

function EffectiveVarsBody({ env, s, onClose }: { env: EnvironmentInfo; s: ServiceInfo; onClose: () => void }) {
  const { notify, openService } = useStore();
  const { cfg, err } = useEffective(env, s.key);
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const svcName = displayName(s, env.services);

  const vars = (cfg?.env ?? []).filter((v) => v.source !== "generic");
  const unset = (cfg?.links ?? []).filter((l) => l.state === "not_in_env" && l.hint);

  const copyAsDotEnv = async () => {
    if (!vars.length) return;
    const text = vars.map((v) => `${v.name}=${v.value}`).join("\n");
    if (await copyText(text)) notify(t("已复制 {varsCount} 个变量（.env 格式）", { varsCount: vars.length }));
  };

  const copyOne = async (name: string, value: string) => {
    if (await copyText(value)) notify(t("已复制 {name} 的值", { name }));
  };

  const gotoSettings = () => {
    onClose();
    openService(s.key, "settings");
  };

  return (
    <Modal
      title={t("生效的环境变量")}
      badges={
        <span className="truncate rounded-md bg-subtle px-2 py-0.5 font-mono text-[11px] text-muted">
          {env.name} / {svcName}
        </span>
      }
      onClose={onClose}
      width={720}
      footer={
        <>
          <Button variant="soft" onClick={gotoSettings}>
            <SlidersHorizontal size={13} /> {t("前往服务设置")}
          </Button>
          <span className="flex-1" />
          <Button variant="primary" onClick={onClose}>
            {t("关闭")}
          </Button>
        </>
      }
    >
      <div className="space-y-4 px-5 py-4" data-testid="vars-modal">
        <div className="flex flex-wrap items-center gap-2">
          <p className="m-0 min-w-0 flex-1 text-[12px] text-muted">{tr("启动时自动注入当前环境终端，不修改仓库里的 {code} 文件。", { code: <code className="rounded bg-subtle px-1 py-px font-mono text-[11px] text-fg">.env</code> })}</p>
          {vars.length > 0 && (
            <Button className="!h-7 !px-2.5 !text-[12px]" data-testid="vars-copy-dotenv" onClick={() => void copyAsDotEnv()}>
              <Copy size={12} /> {t("复制为 .env")}
            </Button>
          )}
        </div>

        {err ? (
          <p role="alert" className="m-0 text-[13px] text-err">
            {err}
          </p>
        ) : !cfg ? (
          <div className="space-y-2.5" aria-busy>
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : (
          <>
            <div className="overflow-hidden rounded-lg border border-line">
              <table className="w-full table-fixed border-collapse text-left text-[13px]" data-testid="vars-table">
                <colgroup>
                  <col className="w-[33%]" />
                  <col />
                  <col className="w-[180px]" />
                  <col className="w-[44px]" />
                </colgroup>
                <thead>
                  <tr className="bg-subtle text-[12px] text-faint">
                    <th className="py-2 pl-3.5 pr-3 font-normal">{t("变量名")}</th>
                    <th className="py-2 pr-3 font-normal">{t("实际注入值")}</th>
                    <th className="py-2 pr-3 font-normal">{t("来源")}</th>
                    <th className="py-2 pr-2.5 text-right font-normal" />
                  </tr>
                </thead>
                <tbody>
                  {vars.map((v) => {
                    const sensitive = SENSITIVE.test(v.name);
                    const visible = !sensitive || shown[v.name];
                    const st = SOURCE[v.source];
                    const sourceText = st.label(v.from);
                    return (
                      <tr key={v.name} className="group/vr border-t border-line hover:bg-hover/60" data-var={v.name} data-source={v.source}>
                        <td className="break-all py-2 pl-3.5 pr-3 align-middle font-mono text-[12px] text-fg">{v.name}</td>
                        <td className="break-all py-2 pr-3 align-middle font-mono text-[12px] text-fg">
                          {visible ? v.value : <span aria-label={t("已隐藏的敏感值")} className="text-faint">••••••••••</span>}
                          {sensitive && (
                            <button
                              type="button"
                              aria-label={visible ? t("隐藏 {name}", { name: v.name }) : t("显示 {name}", { name: v.name })}
                              title={visible ? t("隐藏") : t("点击显示")}
                              onClick={() => setShown((x) => ({ ...x, [v.name]: !x[v.name] }))}
                              className="ml-2 inline-flex align-middle text-faint hover:text-fg"
                            >
                              {visible ? <EyeOff size={13} /> : <Eye size={13} />}
                            </button>
                          )}
                        </td>
                        <td className="py-2 pr-3 align-middle">
                          <span className="inline-flex max-w-full items-center gap-1.5 text-[12px] text-muted" title={sourceText}>
                            <span className={`h-2 w-2 shrink-0 rounded-full ${st.dot}`} />
                            <span className="min-w-0 truncate">{sourceText}</span>
                          </span>
                        </td>
                        <td className="py-1.5 pr-2 text-right align-middle">
                          <Button
                            variant="icon"
                            className="!h-6 !w-6 opacity-60 group-hover/vr:opacity-100"
                            title={t("复制值")}
                            aria-label={t("复制 {name} 的值", { name: v.name })}
                            onClick={() => void copyOne(v.name, v.value)}
                          >
                            <Copy size={12} />
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {vars.length === 0 && (
                <div className="border-t border-line px-4 py-6 text-center text-[12px] text-faint">
                  {t("当前环境没有由 Kovra 额外注入的变量，服务按项目自身配置运行。")}
                </div>
              )}
            </div>

            <UnsetLinks links={unset} />
            <OutboundList env={env} s={s} />
          </>
        )}
      </div>
    </Modal>
  );
}

/** Targets that are not in this environment: Kovra sets nothing, so explain where requests will go. */
function UnsetLinks({ links }: { links: EffectiveLink[] }) {
  if (!links.length) return null;
  return (
    <section data-testid="unset-links">
      <div className="flex items-center gap-1.5">
        <span className="text-[13px] font-semibold">{tr("未自动映射的变量 · {linksCount}", { linksCount: links.length })}</span>
        <InfoTip text={t("目标服务不在当前环境里，Kovra 不会注入这些变量，服务按项目自身配置连接。")} />
      </div>
      <ul className="m-0 mt-2 list-none divide-y divide-line overflow-hidden rounded-lg border border-line p-0">
        {links.map((l) => {
          const h = l.hint!;
          return (
            <li key={l.env + l.service} className="px-3.5 py-2.5 text-[13px]" data-link-hint={l.env} data-hint-kind={h.kind} data-warn={h.warn ? "true" : undefined}>
              <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                <span className="break-all font-mono text-[12px]">{l.env}</span>
                <span className="text-faint">=</span>
                <span className="break-all font-mono text-[12px] text-muted" data-testid="hint-value">
                  {l.project_value ?? t("（未读取到）")}
                </span>
                {l.project_file && <span className="text-[12px] text-faint">{tr("来自 {project_file}", { project_file: l.project_file })}</span>}
              </div>
              <div className={`mt-1 flex items-start gap-1.5 text-[12px] ${h.warn ? "text-warn" : "text-muted"}`} data-testid="hint-message">
                {h.warn && <TriangleAlert size={13} className="mt-px shrink-0" />}
                <span>{h.message}</span>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
