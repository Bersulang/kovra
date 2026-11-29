import { ChevronRight, ChevronUp, Info, Plus, TriangleAlert, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { singleReasonText } from "../lib/status";
import { useStore } from "../lib/store";
import type { EnvMissing } from "../lib/useMissing";
import type { EnvironmentInfo } from "../lib/types";
import { FillFilesDialog } from "./FillFilesDialog";
import { sep, t, tr } from "../lib/i18n";

// The pieces of the former per-environment overview that the process table keeps: what a crash said, 添加服务, the note about
// single-instance services and the facts strip of an environment.

/** 「＋ 添加服务」: the 添加服务 dialog. */
export function AddServiceButton() {
  const { setAddService } = useStore();
  return (
    <button type="button" onClick={() => setAddService(true)} data-testid="add-service" className="mt-2.5 inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-[13px] text-faint outline-none hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-pine">
      <Plus size={14} /> {t("添加服务")}
    </button>
  );
}

/**
 * 「只能运行一份」的服务只在主环境里运行: a line under the list for each one this environment has a
 * worktree of, with the way to lift it (the port variable in the settings of the main environment's service).
 */
export function SingleNote({ env }: { env: EnvironmentInfo }) {
  const { view, selectEnv, openService } = useStore();
  const main = view?.environments.find((e) => e.is_main);
  const items = env.is_main ? [] : env.members.flatMap((m) => (m.worktree ? m.single_omitted : []));
  if (!items.length) return null;
  return (
    <ul data-testid="single-note" className="m-0 mt-2.5 list-none space-y-1 p-0 text-[12px] text-muted">
      {items.map((o) => {
        const [repo] = o.service.split("/");
        const mainSvc = main?.services.find((x) => `${x.repo}/${x.service}` === o.service);
        return (
          <li key={o.service} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5" data-single={o.service}>
            <Info size={13} className="shrink-0" aria-hidden />
            <span className="min-w-0" title={singleReasonText(o.single, o.single_basis)}>{tr("{repo} 在这个环境有工作树，但它当前为固定端口，所有环境共用主环境里的这一份", { repo })}</span>
            {mainSvc && main && (
              <button
                type="button"
                data-testid="single-goto-settings"
                className=" text-pine hover:underline"
                onClick={() => {
                  selectEnv(main.id);
                  openService(mainSvc.key, "settings");
                  setTimeout(() => document.getElementById("svc-port")?.focus(), 120);
                }}
              >
                {t("前往端口设置")}
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Bottom-right floating trigger for worktree environments lacking git-ignored local files (.env and the like).
 * Keeps the process table uncluttered: one click opens 「从主目录补齐配置文件」 when a single environment lacks files,
 * or opens a compact chooser popover right above the button when multiple environments do.
 */
export function MissingFilesButton({ entries }: { entries: EnvMissing[] }) {
  const [open, setOpen] = useState(false);
  const [fillEnv, setFillEnv] = useState<EnvironmentInfo | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  const many = entries.length > 1;

  useEffect(() => {
    if (open && !many) setOpen(false);
  }, [open, many]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && e.target instanceof Node && !boxRef.current.contains(e.target)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [open]);

  if (!entries.length && !fillEnv) return null;

  const totalCount = entries.reduce((n, e) => n + e.repos.reduce((s, r) => s + r.files.length, 0), 0);
  const allFiles = [...new Set(entries.flatMap((e) => e.files))];
  const tip =
    entries.length === 1
      ? entries[0].repos.length > 1
        ? t("{name} 缺少本地配置文件：\n{p1}\n点击补齐配置文件", { name: entries[0].env.name, p1: entries[0].repos.map((r) => `${r.repo}：${r.files.join(sep())}`).join("\n") })
        : t("{name} 缺少 {p1}，服务可能无法正常启动\n点击补齐配置文件", { name: entries[0].env.name, p1: entries[0].files.join(sep()) })
      : t("{entriesCount} 个环境缺少本地配置文件：\n{p1}", { entriesCount: entries.length, p1: entries.map((e) => `${e.env.name}：${e.files.join(sep())}`).join("\n") });

  return (
    <>
      {entries.length > 0 && (
        <div
          ref={boxRef}
          data-testid="missing-notice"
          role="region"
          aria-label={t("缺少本地配置文件")}
          className="pointer-events-none absolute bottom-4 right-4 z-30 flex flex-col items-end gap-2"
        >
          {open && many && (
            <div
              role="dialog"
              aria-label={t("选择要补齐配置文件的环境")}
              data-testid="missing-popover"
              style={{ ["--origin" as string]: "bottom right" }}
              className="pop pointer-events-auto w-[340px] max-w-[calc(100vw-32px)] overflow-hidden rounded-[10px] bg-raised shadow-[var(--shadow-2)]"
            >
              <div className="flex items-center gap-2 border-b border-line px-3.5 py-2.5">
                <TriangleAlert size={14} className="shrink-0 text-warn" aria-hidden />
                <span className="min-w-0 flex-1 text-[13px] font-semibold text-fg">{t("缺少本地配置文件")}</span>
                <button
                  type="button"
                  aria-label={t("关闭")}
                  onClick={() => setOpen(false)}
                  className="-mr-1 rounded-md p-1 text-faint outline-none hover:bg-hover hover:text-fg focus-visible:outline-2 focus-visible:outline-[var(--focus)]"
                >
                  <X size={14} />
                </button>
              </div>
              <div className="max-h-[260px] overflow-y-auto p-1.5">
                {entries.map((e) => (
                  <button
                    key={e.env.id}
                    type="button"
                    data-testid="missing-env-item"
                    onClick={() => {
                      setOpen(false);
                      setFillEnv(e.env);
                    }}
                    className="group/mi flex w-full flex-col gap-1.5 rounded-md px-2.5 py-2 text-left outline-none transition-colors duration-[var(--dur-1)] hover:bg-hover focus-visible:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--focus)]"
                  >
                    <div className="flex w-full items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-fg">{e.env.name}</span>
                      <span className="inline-flex shrink-0 items-center gap-0.5 text-[12px] text-accent group-hover/mi:underline">
                        {t("补齐")}
                        <ChevronRight size={13} aria-hidden />
                      </span>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {e.files.map((f) => (
                        <code key={f} className="rounded-[4px] bg-[var(--warn-bg)] px-1.5 py-px font-mono text-[11px] text-warn">
                          {f}
                        </code>
                      ))}
                    </div>
                  </button>
                ))}
              </div>
              <div className="border-t border-line px-3.5 py-2 text-[11px] text-faint">{t("这些文件被 git 忽略，不会自动带入工作树，缺少可能导致启动失败。")}</div>
            </div>
          )}
          <button
            type="button"
            data-testid="fill-files"
            data-tip={open ? undefined : tip}
            aria-haspopup={many ? "dialog" : undefined}
            aria-expanded={many ? open : undefined}
            style={{ ["--origin" as string]: "bottom right" }}
            onClick={() => {
              if (many) setOpen((v) => !v);
              else setFillEnv(entries[0].env);
            }}
            className={`pop pointer-events-auto inline-flex h-9 items-center gap-2 rounded-full pl-3 pr-2 text-[12px] text-fg shadow-[var(--shadow-2)] outline-none transition-colors duration-[var(--dur-1)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--focus)] ${
              open
                ? "bg-[color-mix(in_srgb,var(--warn-bg)_40%,var(--raised))]"
                : "bg-raised hover:bg-[color-mix(in_srgb,var(--warn-bg)_35%,var(--raised))]"
            }`}
          >
            <TriangleAlert size={14} className="shrink-0 text-warn" aria-hidden />
            <span>{t("补齐配置文件")}</span>
            <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--warn-bg)] px-1.5 font-mono text-[11px] font-semibold text-warn tnum">
              {totalCount}
            </span>
            {many && (
              <ChevronUp
                size={13}
                className={`-ml-0.5 shrink-0 text-faint transition-transform duration-[var(--dur-2)] ${open ? "rotate-180" : ""}`}
                aria-hidden
              />
            )}
            <span className="sr-only" data-testid="missing-files">{tr("缺少 {p0}", { p0: allFiles.join(sep()) })}</span>
          </button>
        </div>
      )}
      {fillEnv && <FillFilesDialog env={fillEnv} onClose={() => setFillEnv(null)} />}
    </>
  );
}
