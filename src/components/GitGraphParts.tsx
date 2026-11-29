import { Copy, GitMerge, Layers, PanelBottomClose, Tag, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { copyText } from "../lib/clipboard";
import { formatCommitFull, shortHash, type GraphRow, type GraphSeg, type RefPill } from "../lib/gitgraph";
import { useStore } from "../lib/store";
import type { GitCommit, GitCommitDetail } from "../lib/types";
import { Button } from "./Button";
import { DetailFiles, type FileActions } from "./GitGraphFiles";
import { Skeleton } from "./ui";
import { sep, t, tr } from "../lib/i18n";

export const ROW_H = 28;
export const LANE_W = 12;
const X0 = 9;
const MID = ROW_H / 2;
const lane = (c: number) => `var(--lane-${c % 8})`;
const xOf = (c: number) => X0 + c * LANE_W;

/** Width of the graph column for `lanes` lanes: 12 px per lane, at most 240 px. */
export const graphWidth = (lanes: number) => Math.min(Math.max(lanes, 1) * LANE_W + X0 + 7, 240);

const topPath = (s: GraphSeg) => {
  const a = xOf(s.from);
  const b = xOf(s.to);
  return a === b ? `M${a} -0.5V${MID}` : `M${a} -0.5C${a} ${MID * 0.55} ${b} ${MID * 0.45} ${b} ${MID}`;
};
const bottomPath = (s: GraphSeg) => {
  const a = xOf(s.from);
  const b = xOf(s.to);
  return a === b ? `M${a} ${MID}V${ROW_H + 0.5}` : `M${a} ${MID}C${a} ${MID + MID * 0.55} ${b} ${ROW_H - MID * 0.55} ${b} ${ROW_H + 0.5}`;
};

/** The graph of one row: the lines that run through it, the curves in and out, the dot (hollow and larger for HEAD). */
export function GraphCell({ row, width, head }: { row: GraphRow; width: number; head: boolean }) {
  // a dot further right than the column is wide stays visible: the row is shifted left
  const cx = xOf(row.col);
  const shift = Math.max(0, cx + 9 - width);
  const stroke = { fill: "none", strokeWidth: 1.75, strokeLinecap: "round" as const };
  return (
    <svg className="ggraph block" width={width} height={ROW_H} viewBox={`0 0 ${width} ${ROW_H}`} aria-hidden style={{ overflow: "hidden" }}>
      <g transform={shift ? `translate(${-shift} 0)` : undefined}>
        {row.pass.map((p) => (
          <path key={`p${p.col}`} d={`M${xOf(p.col)} -0.5V${ROW_H + 0.5}`} stroke={lane(p.color)} {...stroke} />
        ))}
        {row.top.map((s, i) => (
          <path key={`t${i}`} d={topPath(s)} stroke={lane(s.color)} {...stroke} />
        ))}
        {row.bottom.map((s, i) => (
          <path key={`b${i}`} d={bottomPath(s)} stroke={lane(s.color)} {...stroke} />
        ))}
        {head ? (
          <circle cx={cx} cy={MID} r={5} fill="var(--panel)" stroke={lane(row.color)} strokeWidth={2.25} />
        ) : (
          <circle cx={cx} cy={MID} r={row.merge ? 3.4 : 4} fill={lane(row.color)} stroke="var(--panel)" strokeWidth={1.5} />
        )}
      </g>
    </svg>
  );
}

const envText = (envs: string[]) => (envs.length > 1 ? `${envs[0]} +${envs.length - 1}` : envs[0]);

/** One ref: HEAD (accent, with the HEAD mark), a local branch, a remote branch (dashed, paler) or a tag. */
/** The menu of a tag pill (the log provides it). */
let tagMenuHandler: ((name: string, e: React.MouseEvent) => void) | null = null;
export const setTagMenuHandler = (f: typeof tagMenuHandler) => void (tagMenuHandler = f);

export function Pill({ pill, color }: { pill: RefPill; color: number }) {
  const envs = pill.envs;
  const tagMenu = tagMenuHandler;
  return (
    <span
      onContextMenu={pill.kind === "tag" && tagMenu ? (e) => (e.preventDefault(), e.stopPropagation(), tagMenu(pill.name, e)) : undefined}
      className="gpill" data-kind={pill.kind} style={{ ["--c" as string]: pill.kind === "local" || pill.kind === "remote" ? lane(color) : undefined }} data-tip={pill.name} data-testid="gg-pill">
      {pill.kind === "head" && <span className="gpill-head">HEAD</span>}
      {pill.kind === "tag" && <Tag size={10} className="shrink-0" aria-hidden />}
      <span className="gpill-label">{pill.label}</span>
      {envs.length > 0 && (
        <span className="gpill-env" data-tip={t("环境 {p0} 的工作树在这个分支上", { p0: envs.join(sep()) })} data-testid="gg-env">
          <Layers size={9} className="shrink-0" aria-hidden />
          <span className="min-w-0 truncate">{envText(envs)}</span>
        </span>
      )}
    </span>
  );
}

/** At most two pills and a "+N" that lists the rest on hover. */
export function Pills({ pills, color, limit = 2 }: { pills: RefPill[]; color: number; limit?: number }) {
  const shown = pills.slice(0, limit);
  const rest = pills.slice(limit);
  return (
    <>
      {shown.map((p) => (
        <Pill key={`${p.kind}:${p.name}`} pill={p} color={color} />
      ))}
      {rest.length > 0 && (
        <span className="gpill gpill-more" data-tip={rest.map((p) => p.name).join("\n")} data-testid="gg-more">
          +{rest.length}
        </span>
      )}
    </>
  );
}

export function MergeMark({ parents }: { parents: number }) {
  return <GitMerge size={12} className="shrink-0 text-faint" aria-label={t("合并提交（{parents} 个父提交）", { parents })} data-tip={t("合并提交（{parents} 个父提交）", { parents })} />;
}

/** The first match of a search in a subject, marked. */
export function Marked({ text, query }: { text: string; query: string }) {
  const q = query.trim().toLowerCase();
  const at = q ? text.toLowerCase().indexOf(q) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className="gmark">{text.slice(at, at + q.length)}</mark>
      {text.slice(at + q.length)}
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// the detail panel
// ---------------------------------------------------------------------------------------------

function Meta({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-faint">{label}</dt>
      <dd className="m-0 min-w-0">{children}</dd>
    </>
  );
}

/** What is known of the selected commit, and (loaded on demand) its message and changed files. */
export function CommitDetail({
  projectId,
  path,
  commit,
  pills,
  color,
  onJump,
  onClose,
  actions,
}: {
  projectId: string;
  path: string;
  commit: GitCommit;
  pills: RefPill[];
  color: number;
  onJump: (hash: string) => void;
  onClose: () => void;
  actions: FileActions;
}) {
  const notify = useStore((s) => s.notify);
  const [detail, setDetail] = useState<GitCommitDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    let alive = true;
    setDetail(null);
    setError(null);
    api
      .gitCommitDetail(projectId, path, commit.hash)
      .then((d) => alive && setDetail(d))
      .catch((e) => alive && setError(String(e instanceof Error ? e.message : e)));
    return () => {
      alive = false;
    };
  }, [projectId, path, commit.hash, tries]);

  const message = detail?.message ?? commit.subject;
  const nl = message.indexOf("\n");
  const subject = nl < 0 ? message : message.slice(0, nl);
  const body = nl < 0 ? "" : message.slice(nl + 1).replace(/^\n+/, "");
  const parents = detail?.parents ?? commit.parents;
  return (
    <div className="flex min-h-0 flex-1" data-testid="gg-detail" data-hash={commit.hash}>
      <div className="w-[44%] min-w-[250px] max-w-[560px] shrink-0 overflow-y-auto border-r border-line px-4 py-3">
        <div className="text-[13px] font-semibold leading-5 [overflow-wrap:anywhere]" data-testid="gg-detail-subject">
          {subject}
        </div>
        {body && <div className="mt-1.5 whitespace-pre-wrap text-[13px] leading-5 text-fg/85 [overflow-wrap:anywhere]">{body}</div>}
        {!detail && !error && !body && <Skeleton className="mt-2 h-3 w-2/3" />}
        <dl className="mb-0 mt-3 grid grid-cols-[44px_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 text-[12px]">
          <Meta label={t("作者")}>
            {commit.author} <span className="text-faint">&lt;{commit.email}&gt;</span>
          </Meta>
          <Meta label={t("时间")}>
            <span className="tabular-nums">{formatCommitFull(commit.time)}</span>
          </Meta>
          <Meta label={t("提交")}>
            <span className="inline-flex max-w-full items-center gap-1">
              <span className="min-w-0 truncate font-mono text-[12px]" data-testid="gg-detail-hash">
                {commit.hash}
              </span>
              <button
                type="button"
                aria-label={t("复制哈希")}
                data-tip={t("复制哈希")}
                onClick={async () => {
                  if (await copyText(commit.hash)) notify(t("已复制 {shortHash}", { shortHash: shortHash(commit.hash) }));
                }}
                className="shrink-0 rounded p-0.5 text-faint hover:bg-sel hover:text-fg"
              >
                <Copy size={12} />
              </button>
            </span>
          </Meta>
          <Meta label={t("父提交")}>
            {parents.length === 0 ? (
              <span className="text-faint">{t("无（根提交）")}</span>
            ) : (
              <span className="flex flex-wrap gap-1.5">
                {parents.map((p) => (
                  <button key={p} type="button" data-testid="gg-parent" data-hash={p} onClick={() => onJump(p)} data-tip={t("跳到这个提交")} className="rounded-md border border-line bg-panel px-1.5 font-mono text-[12px] text-pine hover:bg-hover dark:text-sprout">
                    {shortHash(p)}
                  </button>
                ))}
              </span>
            )}
          </Meta>
          {pills.length > 0 && (
            <Meta label={t("引用")}>
              <span className="flex flex-wrap gap-1">
                {pills.map((p) => (
                  <Pill key={`${p.kind}:${p.name}`} pill={p} color={color} />
                ))}
              </span>
            </Meta>
          )}
        </dl>
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line px-4 text-[12px] text-muted">
          <span className=" text-fg">{t("更改的文件")}</span>
          {detail && (
            <span data-testid="gg-files-count">{tr("{total_files} 个{p1}", { total_files: detail.total_files, p1: parents.length > 1 ? t("（相对第一个父提交）") : "" })}</span>
          )}
          <span className="flex-1" />
          <button type="button" aria-label={t("收起详情")} data-tip={t("收起详情")} onClick={onClose} className="rounded-md p-1 text-muted hover:bg-hover hover:text-fg">
            <PanelBottomClose size={14} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto py-1" data-testid="gg-files">
          {!detail && !error && (
            <div className="space-y-2 px-4 py-2" aria-busy="true">
              <Skeleton className="h-3.5 w-3/4" />
              <Skeleton className="h-3.5 w-1/2" />
              <Skeleton className="h-3.5 w-2/3" />
            </div>
          )}
          {error && (
            <div role="alert" className="flex items-start gap-2 px-4 py-3 text-[13px] text-err">
              <TriangleAlert size={14} className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1 whitespace-pre-line [overflow-wrap:anywhere]">{error}</span>
              <Button variant="soft" onClick={() => setTries((n) => n + 1)}>
                {t("重试")}
              </Button>
            </div>
          )}
          {detail && detail.files.length === 0 && <div className="px-4 py-3 text-[13px] text-muted">{tr("这个提交没有更改文件{p0}", { p0: parents.length > 1 ? t("（合并提交，相对第一个父提交没有差别）") : "" })}</div>}
          {detail && detail.files.length > 0 && <DetailFiles files={detail.files} actions={actions} />}
          {detail?.truncated && <div className="px-4 py-2 text-[12px] text-muted">{tr("只显示前 {filesCount} 个文件，共 {total_files} 个", { filesCount: detail.files.length, total_files: detail.total_files })}</div>}
        </div>
      </div>
    </div>
  );
}
