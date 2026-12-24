import { Info, TriangleAlert } from "lucide-react";
import { serviceLabel } from "../lib/status";
import { useStore } from "../lib/store";
import type { EnvironmentInfo } from "../lib/types";
import { list, t, tr } from "../lib/i18n";

/**
 * What is wrong with the environment as a whole: a repository that cannot be read, no services of its own. (No guess such as
 * "this frontend may still talk to the main backend": Kovra does not know how another project's code connects.)
 */
export function Notices({ env }: { env: EnvironmentInfo }) {
  const { setAdjustRepos, setDeleteEnv } = useStore();
  const broken = env.services.filter((s) => s.error);
  const left = env.members.flatMap((m) => m.leftover ?? []);
  if (!broken.length && !left.length && env.services.length) return null;
  const badOnly = broken.length > 0 && env.services.length > 0;
  return (
    <div
      data-testid="notices"
      className={`relative flex shrink-0 flex-col overflow-hidden rounded-md text-[12px] ${
        badOnly
          ? "bg-[var(--bad-bg)] text-err"
          : "bg-[color-mix(in_srgb,var(--warn-bg)_72%,var(--panel))] text-muted dark:bg-[var(--warn-bg)]"
      }`}
    >
      <span
        aria-hidden
        className={`absolute bottom-2 left-0 top-2 w-[2px] rounded-full ${badOnly ? "bg-[var(--bad-solid)]" : "bg-[var(--warn-solid)]"}`}
      />
      {broken.map((s) => (
        <div key={s.key} className="flex min-h-9 items-center gap-2 py-1.5 pl-3 pr-2.5 text-err">
          <TriangleAlert size={13} className="shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate" title={s.error ?? ""}>{tr("{serviceLabel} 所在仓库不可用：{error}", { serviceLabel: serviceLabel(s, env.services), error: s.error })}</span>
        </div>
      ))}
      {left.length > 0 && (
        <div className="flex min-h-9 items-center gap-2 py-1.5 pl-3 pr-2.5" data-testid="env-leftover">
          <TriangleAlert size={13} className="shrink-0 text-warn" aria-hidden />
          <span className="min-w-0 flex-1 break-words">{t("这个环境没有删干净：{dirs} 里还有文件没能删除，可能正被某个程序使用。关掉它以后再删除一次。", { dirs: list(left) })}</span>
          <button type="button" className="shrink-0 text-fg hover:underline" onClick={() => setDeleteEnv(env.id)}>
            {t("删除环境")}
          </button>
        </div>
      )}
      {env.services.length === 0 && !left.length && (
        <div className="flex min-h-9 items-center gap-2 py-1.5 pl-3 pr-2.5">
          <Info size={13} className="shrink-0 text-warn" aria-hidden />
          <span className="min-w-0 flex-1">{t("这个环境里没有服务：仓库都没有工作树，或服务只在主环境运行。")}</span>
          {!env.is_main && (
            <button type="button" className="shrink-0 text-fg hover:underline" onClick={() => setAdjustRepos(env.id)}>
              {t("调整仓库目录")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
