import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { splitPath } from "../lib/gitchanges";
import { t } from "../lib/i18n";
import type { GitCompareResult } from "../lib/types";
import { GitCards } from "./GitCards";

/** Everything the branch changed since it left `base`: only to be read. */
export function GitBranchCards({ projectId, path, base, head, onSum }: { projectId: string; path: string; base: string; head: string; onSum: (s: { added: number; removed: number } | null) => void }) {
  const [got, setGot] = useState<GitCompareResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [card, setCard] = useState<{ path: string; n: number } | null>(null);
  useEffect(() => {
    let on = true;
    setGot(null);
    setError(null);
    onSum(null);
    // (from where the two parted: what others did on the base meanwhile is not of this branch)
    api.gitCompareCommits(projectId, path, base, head).then(
      (r) => {
        if (!on) return;
        setGot(r);
        onSum({ added: r.files.reduce((n, f) => n + (f.added ?? 0), 0), removed: r.files.reduce((n, f) => n + (f.removed ?? 0), 0) });
      },
      (e) => on && setError(String(e instanceof Error ? e.message : e)),
    );
    return () => void (on = false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, path, base, head]);
  if (error) return <div className="void"><h2>{t("读不到比较的结果")}</h2><p>{error}</p></div>;
  if (!got) return <div className="void" aria-busy="true"><p className="late">{t("正在读取…")}</p></div>;
  if (!got.files.length)
    return (
      <div className="void">
        <h2>{t("没有不同")}</h2>
        <p>{t("{a} 和 {b} 的文件是一样的", { a: head, b: base })}</p>
      </div>
    );
  const from = got.base ?? base;
  let dir = "";
  return (
    <>
      <div className="branch-files" data-testid="branch-files">
        <h3>
          {t("这个分支改的")}
          <em>{got.total_files}</em>
        </h3>
        {got.files.map((f) => {
          const at = splitPath(f.path);
          const first = at.dir !== dir;
          dir = at.dir;
          return (
            <div key={f.path}>
              {first && at.dir && <p>{at.dir}</p>}
              <button type="button" data-on={card?.path === f.path || undefined} data-tip={f.path.length > 34 ? f.path : undefined} onClick={() => setCard({ path: f.path, n: Date.now() })}>
                <span>{at.name}</span>
                {!!f.added && <em className="p1">+{f.added}</em>}
                {!!f.removed && <em className="m1">−{f.removed}</em>}
              </button>
            </div>
          );
        })}
      </div>
      <GitCards projectId={projectId} path={path} reloadKey={`${base}\n${head}`} focus={card} files={got.files.map((f) => ({ path: f.path, from: f.from, parts: false, load: () => api.gitRefDiff(projectId, path, f.path, f.from, from, head) }))} />
    </>
  );
}
