// Demo history for the git graph in mock mode: a deterministic made-up repository with forks, merges (one octopus),
// release merges with tags, remote branches that are behind, and branches that stalled. Nothing here touches git.

import type { GitCommit, GitCommitDetail, GitFile, GitLogFilter, GitLogPage, GitRef } from "./types";
import { ZE } from "./mockl";

export interface HistorySpec {
  name: string;
  /** local branches (checked out somewhere or not) */
  local: string[];
  /** `origin/x` remote-tracking branches */
  remote: string[];
  /** roughly how many commits */
  size: number;
}

export interface History {
  /** oldest first: a commit always comes after its parents */
  commits: GitCommit[];
  refs: GitRef[];
  index: Map<string, number>;
  /** a commit in the middle of the trunk's history, where a detached HEAD sits */
  detachedAt: string;
  /** commits that copy the changes of another one (cherry-pick, reword): the commit whose file list they show */
  seeds: Map<string, string>;
  /** whole messages that were written by hand (reword, revert) */
  messages: Map<string, string>;
  /** commits that no ref reaches any more (a reset, a reword): kept so that the 撤销 of a reset can bring them back */
  graveyard: Map<string, GitCommit>;
  /** position of every commit when the history was built (what its file list and body are derived from: stays when commits come and go) */
  stable: Map<string, number>;
}

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const strHash = (s: string) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7);

const PEOPLE: [string, string][] = [
  [ZE("张伟", "Alex Chen"), "zhang.wei@example.com"],
  ["Li Na", "li.na@example.com"],
  [ZE("王磊", "Sam Lee"), "wang.lei@example.com"],
  ["Alex", "alex@example.com"],
  ["Chen Yu", "chen.yu@example.com"],
];

const SUBJECTS = [
  ZE("feat: 订单列表支持按状态筛选", "feat: filter the order list by status"),
  ZE("fix: 修复分页在最后一页多请求一次的问题", "fix: no extra request on the last page"),
  ZE("refactor: 把请求封装成统一的 client", "refactor: wrap requests in one client"),
  ZE("chore: 升级依赖", "chore: upgrade dependencies"),
  ZE("feat: 导出 CSV", "feat: export CSV"),
  ZE("fix: 登录过期后跳回原页面", "fix: return to the page after the session expires"),
  ZE("test: 补充支付回调的用例", "test: cover the payment callback"),
  ZE("docs: 更新本地启动消息", "docs: update the local setup notes"),
  ZE("perf: 列表虚拟滚动，1 万行不再卡顿", "perf: virtual list scrolling, smooth at 10,000 rows"),
  ZE("fix(auth): token 刷新竞态", "fix(auth): token refresh race"),
  ZE("feat: 退款申请表单", "feat: refund request form"),
  ZE("style: 统一按钮高度", "style: consistent button height"),
  ZE("fix: 空数据时图表不显示占位", "fix: chart placeholder missing with no data"),
  ZE("feat: 搜索框支持拼音首字母", "feat: search by initials"),
  ZE("chore: 调整 CI 缓存", "chore: tune the CI cache"),
  ZE("refactor: 拆分 OrderTable 组件", "refactor: split the OrderTable component"),
  ZE("fix: 修复时区导致的日期偏差", "fix: date shift caused by time zones"),
  ZE("feat: 缩略图服务接入对象存储", "feat: thumbnail service uses object storage"),
  ZE("fix: 上传大文件时超时", "fix: timeout when uploading large files"),
  ZE("feat: 深色主题", "feat: dark theme"),
  ZE("revert: 暂时回退批量删除", "revert: back out bulk delete for now"),
  ZE("fix: 修复 Windows 路径分隔符", "fix: Windows path separators"),
  ZE("feat: 增加操作日志", "feat: audit log"),
  ZE("chore: 清理无用的环境变量", "chore: remove unused environment variables"),
  ZE("fix: 表单校验提示重复出现", "fix: duplicate form validation messages"),
  ZE("feat: 首页看板", "feat: home dashboard"),
  ZE("test: 登录流程端到端用例", "test: end-to-end login flow"),
  ZE("fix: 移动端抽屉无法关闭", "fix: mobile drawer won't close"),
];

const LONG_SUBJECT = ZE("fix: 修复在网络很慢、后端响应超过三十秒且用户连续点击导出按钮时，导出任务被重复创建并最终把磁盘写满的严重问题（附复现步骤）", "fix: on a slow network, with the backend taking over thirty seconds and the user clicking Export repeatedly, export jobs were created again and again until the disk filled up (steps to reproduce attached)");

const FILES = [
  "src/views/Order.vue",
  "src/views/Pay.vue",
  "src/api/client.ts",
  "src/api/order.ts",
  "src/components/OrderTable.vue",
  "src/components/SearchBox.vue",
  "src/store/user.ts",
  "src/router/index.ts",
  "src/styles/theme.css",
  "src/utils/date.ts",
  "app/main.py",
  "app/routes/image.py",
  "app/services/thumb.py",
  "tests/test_pay.py",
  "package.json",
  "README.md",
  ".github/workflows/ci.yml",
  "docs/setup.md",
  "config/default.yaml",
  ZE("src/中文目录/说明.md", "src/ünïcödé-dir/notes.md"),
];

interface Plan {
  /** name of the branch ref, if it has one */
  ref: string | null;
  /** synthetic topics are merged and then gone (no ref) */
  merged: boolean;
  start: number;
  len: number;
}

/** Build the demo history of one repository. Deterministic: the same spec gives the same commits. */
export function buildHistory(spec: HistorySpec, nowMs: number): History {
  const rnd = mulberry32(strHash(spec.name));
  const pick = <T>(l: T[]) => l[Math.floor(rnd() * l.length)];
  const commits: GitCommit[] = [];
  const index = new Map<string, number>();
  const total = Math.max(8, spec.size);
  // time runs from about 330 days ago to a few hours ago, at an uneven pace
  let t = Math.floor(nowMs / 1000) - 330 * 86400;
  const step = ((Math.floor(nowMs / 1000) - 3 * 3600 - t) / total) * 0.9;
  let serial = 0;
  const mk = (parents: string[], subject: string): string => {
    serial++;
    t += Math.floor(step * (0.15 + rnd() * 1.7));
    let hash = "";
    const r2 = mulberry32(strHash(spec.name) ^ (serial * 2654435761));
    for (let i = 0; i < 40; i++) hash += Math.floor(r2() * 16).toString(16);
    const [author, email] = pick(PEOPLE);
    index.set(hash, commits.length);
    commits.push({ hash, parents, author, email, time: t, subject });
    return hash;
  };
  const subj = () => `${pick(SUBJECTS)}${rnd() < 0.35 ? ` (#${100 + Math.floor(rnd() * 800)})` : ""}`;

  const all = [...new Set([...spec.local, ...spec.remote.map((r) => r.replace(/^[^/]+\//, ""))])];
  const trunk = all.includes("main") ? "main" : all.includes("master") ? "master" : all[0];
  const dev = all.includes("develop") ? "develop" : null;
  const releases = all.filter((n) => n.startsWith("release/"));
  const topics = all.filter((n) => n !== trunk && n !== dev && !n.startsWith("release/"));

  const tips: Record<string, string> = {};
  tips[trunk] = mk([], "Initial commit");
  tips[trunk] = mk([tips[trunk]], ZE("chore: 项目脚手架", "chore: project scaffold"));
  if (dev) tips[dev] = tips[trunk];

  const plans: Plan[] = [];
  // the real ones: unmerged, they stay as branches (some stalled long ago)
  // (the first name, the branch the main directory is on, starts last: it is near the top)
  topics.forEach((n, i) => plans.push({ ref: n, merged: false, start: 0.25 + (0.7 * (topics.length - 1 - i + rnd() * 0.6)) / Math.max(topics.length, 1), len: 2 + Math.floor(rnd() * 6) }));
  // the merged ones: gone after the merge
  const synthetic = Math.max(2, Math.round(total / 22));
  for (let i = 0; i < synthetic; i++) plans.push({ ref: null, merged: true, start: 0.04 + (0.8 * (i + rnd() * 0.5)) / synthetic, len: 2 + Math.floor(rnd() * 5) });
  plans.sort((a, b) => a.start - b.start);

  interface Active {
    plan: Plan;
    name: string;
    left: number;
  }
  let active: Active[] = [];
  let pending = [...plans];
  let sinceRelease = 0;
  const release = Math.max(10, Math.round(total / 7));
  let releaseNo = 0;
  let octopus = false;
  const releaseBranches = [...releases];
  const tags: GitRef[] = [];
  let synth = 0;

  const base = dev ?? trunk;
  const finish = (a: Active) => {
    if (!a.plan.merged) return;
    // another merged topic that is nearly done: one octopus merge
    const other = !octopus && a.plan.merged ? active.find((o) => o !== a && o.plan.merged && o.left <= 2) : undefined;
    if (other) {
      octopus = true;
      const parents = [tips[base], tips[a.name], tips[other.name]];
      tips[base] = mk(parents, `Merge branches '${a.name}' and '${other.name}' into ${base}`);
      delete tips[a.name];
      delete tips[other.name];
      active = active.filter((x) => x !== other);
      return;
    }
    tips[base] = mk([tips[base], tips[a.name]], `Merge branch '${a.name}' into ${base}`);
    delete tips[a.name];
  };

  const tick = (i: number) => {
    const frac = i / total;
    // start a topic
    const next = pending[0];
    if (next && next.start <= frac && active.length < 4) {
      pending.shift();
      const name = next.ref ?? `feature/tmp-${++synth}`;
      tips[name] = tips[base];
      active.push({ plan: next, name, left: next.len });
      return;
    }
    // one octopus merge: two short branches that were never given names
    if (!octopus && frac >= 0.55 && frac < 0.9) {
      octopus = true;
      const b1 = mk([tips[base]], subj());
      const b2 = mk([tips[base]], subj());
      tips[base] = mk([tips[base], b1, b2], `Merge branches 'feature/tmp-a' and 'feature/tmp-b' into ${base}`);
      return;
    }
    // a release: merge develop into trunk and tag it
    if (dev && sinceRelease >= release && frac < 0.97) {
      sinceRelease = 0;
      releaseNo++;
      tips[trunk] = mk([tips[trunk], tips[dev]], `Merge branch '${dev}' into ${trunk}`);
      tags.push({ name: `v1.${releaseNo}.0`, kind: "tag", target: tips[trunk] });
      if (releaseNo === 2 && releaseBranches.length) {
        const rb = releaseBranches.shift()!;
        tips[rb] = tips[trunk];
        // a hotfix on the release branch, merged back
        tips[rb] = mk([tips[rb]], ZE("fix: 紧急修复支付金额四舍五入", "fix: hotfix payment amount rounding"));
        tips[trunk] = mk([tips[trunk], tips[rb]], `Merge branch '${rb}' into ${trunk}`);
        tips[dev] = mk([tips[dev], tips[trunk]], `Merge branch '${trunk}' into ${dev}`);
      }
      return;
    }
    const r = rnd();
    if (active.length && r < 0.6) {
      const a = pick(active);
      tips[a.name] = mk([tips[a.name]], rnd() < 0.04 ? LONG_SUBJECT : subj());
      a.left--;
      if (a.left <= 0) {
        active = active.filter((x) => x !== a);
        finish(a);
      }
      return;
    }
    const b = dev && rnd() < 0.85 ? dev : trunk;
    tips[b] = mk([tips[b]], subj());
    sinceRelease++;
  };
  for (let i = 0; i < total; i++) tick(i);
  // whatever is left: finish the merged topics, start the planned ones that never started
  for (const p of pending.splice(0)) {
    const name = p.ref ?? `feature/tmp-${++synth}`;
    tips[name] = tips[base];
    active.push({ plan: p, name, left: p.len });
  }
  for (const a of [...active]) {
    while (a.left-- > 0) tips[a.name] = mk([tips[a.name]], subj());
    if (a.plan.merged && active.includes(a)) {
      active = active.filter((x) => x !== a);
      finish(a);
    }
  }
  // the trunk gets a last commit after the final merge, so that it is not the very top
  tips[trunk] = mk([tips[trunk]], subj());
  // release branches that were never forked: fork them late from the trunk
  for (const rb of releaseBranches) {
    tips[rb] = tips[trunk];
  }

  // the newest commit is a couple of hours old
  const shift = Math.floor(nowMs / 1000) - 2 * 3600 - Math.max(...commits.map((c) => c.time));
  for (const c of commits) c.time += shift;

  const refs: GitRef[] = [];
  for (const n of spec.local) if (tips[n]) refs.push({ name: n, kind: "local", target: tips[n] });
  // remote-tracking branches: the trunk and develop are behind their local branch, the others are level or ahead of nothing
  const back = (h: string, n: number) => {
    let cur = h;
    for (let i = 0; i < n; i++) {
      const c = commits[index.get(cur)!];
      if (!c.parents.length) break;
      cur = c.parents[0];
    }
    return cur;
  };
  for (const r of spec.remote) {
    const local = r.replace(/^[^/]+\//, "");
    const tip = tips[local];
    if (!tip) continue;
    refs.push({ name: r, kind: "remote", target: local === trunk || local === dev ? back(tip, 2 + Math.floor(rnd() * 2)) : tip });
  }
  refs.push(...tags);
  // an annotated-looking tag on an old commit, and one on a topic tip
  refs.push({ name: "v1.0.0-rc1", kind: "tag", target: commits[Math.min(commits.length - 1, 12)].hash });
  // a detached HEAD: some way down the trunk's own line
  const chain: string[] = [];
  for (let cur: string | undefined = tips[trunk]; cur; cur = commits[index.get(cur)!].parents[0]) chain.push(cur);
  return { commits, refs, index, detachedAt: chain[Math.floor(chain.length * 0.35)], seeds: new Map(), messages: new Map(), graveyard: new Map(), stable: new Map(commits.map((c, k) => [c.hash, k])) };
}

/** Hashes reachable from `from` (the commit itself included). */
export function ancestors(h: History, from: string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...from];
  while (stack.length) {
    const x = stack.pop()!;
    if (seen.has(x) || !h.index.has(x)) continue;
    seen.add(x);
    stack.push(...h.commits[h.index.get(x)!].parents);
  }
  return seen;
}

export function reindex(h: History) {
  h.index.clear();
  h.commits.forEach((c, i) => h.index.set(c.hash, i));
}

/** The files a commit shows (the same list the detail panel has), for the path filter. */
const filesOf = (h: History, c: GitCommit) => historyDetail(h, c.hash).files.map((f) => f.path);

/** What a request for a page of the history answers. `head`: the commit HEAD is on, `branch`: its branch (null = detached). */
export function historyPage(h: History, scope: "all" | "head", head: { hash: string; branch: string | null }, skip: number, limit: number, filter?: GitLogFilter | null): GitLogPage {
  let newestFirst = [...h.commits].reverse();
  const refTarget = (name: string) => (name === "HEAD" ? head.hash : h.refs.find((r) => r.name === name)?.target);
  const roots = filter?.branches.length ? filter.branches.map((b) => refTarget(b)).filter((x): x is string => !!x) : scope === "head" ? [head.hash] : null;
  if (filter?.branches.length) {
    for (const b of filter.branches) if (!refTarget(b)) throw ZE(`找不到“${b}”：它不是分支、标签或提交`, `Couldn't find “${b}”: it's not a branch, tag or commit`);
  }
  if (roots) {
    const seen = ancestors(h, roots);
    newestFirst = newestFirst.filter((c) => seen.has(c.hash));
  }
  if (filter) {
    const since = filter.since ? parseSince(filter.since) : null;
    const until = filter.until ? parseSince(filter.until) : null;
    const authors = filter.authors.map((a) => a.toLowerCase());
    let list = newestFirst.filter((c) => (!authors.length || authors.includes(c.email.toLowerCase())) && (since == null || c.time >= since) && (until == null || c.time <= until));
    if (filter.paths.length) {
      const hit = (c: GitCommit) => {
        const fs = filesOf(h, c);
        return filter.paths.some((p) => (p.endsWith("/") ? fs.some((f) => f.startsWith(p)) : fs.some((f) => f === p || f.startsWith(`${p}/`))));
      };
      list = list.filter(hit);
      // the parents of what stays: the nearest ancestors that stay (as `git log --parents` rewrites them)
      const keep = new Set(list.map((c) => c.hash));
      const memo = new Map<string, string[]>();
      const near = (x: string): string[] => {
        if (keep.has(x)) return [x];
        if (memo.has(x)) return memo.get(x)!;
        const c = h.commits[h.index.get(x) ?? -1];
        const out = c ? [...new Set(c.parents.flatMap(near))] : [];
        memo.set(x, out);
        return out;
      };
      list = list.map((c) => ({ ...c, parents: [...new Set(c.parents.flatMap(near))] }));
    }
    newestFirst = list;
  }
  const slice = newestFirst.slice(skip, skip + limit);
  return { commits: slice, refs: h.refs, head: head.hash, head_branch: head.branch, detached: head.branch == null, more: skip + limit < newestFirst.length, empty: false };
}

/** `7 days ago`, `1 day ago` or a date (`2026-11-01`, `2026-11-05 23:59:59`) as Unix seconds. */
function parseSince(s: string): number | null {
  const m = /^(\d+) days? ago$/.exec(s);
  if (m) return Math.floor(Date.now() / 1000) - Number(m[1]) * 86400;
  const t = Date.parse(s.length === 10 ? `${s}T00:00:00` : s.replace(" ", "T"));
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
}

export function historyDetail(h: History, hash: string): GitCommitDetail {
  const i = h.commits.findIndex((c) => c.hash.startsWith(hash));
  if (i < 0) throw ZE("找不到这个提交", "Commit not found");
  const c = h.commits[i];
  const seed = h.seeds.get(c.hash) ?? c.hash;
  const si = h.stable.get(seed) ?? i;
  const r = mulberry32(strHash(seed));
  const n = c.parents.length > 1 ? 3 + Math.floor(r() * 5) : 1 + Math.floor(r() * 6);
  const files: GitFile[] = [];
  const used = new Set<string>();
  for (let k = 0; k < n; k++) {
    const path = FILES[Math.floor(r() * FILES.length)];
    if (used.has(path)) continue;
    used.add(path);
    const roll = r();
    const status = roll < 0.18 ? "A" : roll < 0.28 ? "D" : roll < 0.36 ? "R" : "M";
    files.push({
      status,
      path: status === "R" ? path.replace(/(\.\w+)$/, "-new$1") : path,
      from: status === "R" ? path : null,
      added: status === "D" ? 0 : Math.floor(r() * r() * 160) + 1,
      removed: status === "A" ? 0 : Math.floor(r() * r() * 90) + (status === "D" ? 3 : 0),
    });
  }
  if (c.subject === LONG_SUBJECT || si % 17 === 5) {
    // a binary file
    files.push({ status: "M", path: "src/assets/logo.png", from: null, added: null, removed: null });
  }
  const written = h.messages.get(c.hash);
  const body =
    written !== undefined || c.parents.length > 1
      ? ""
      : si % 3 === 0
        ? ZE("\n\n之前的做法在边界情况下会重复请求。\n这里改成先取消上一次请求，再发新的。\n\nRefs #", "\n\nThe old approach sent duplicate requests in edge cases.\nNow the previous request is cancelled before a new one goes out.\n\nRefs #") + (100 + (si % 700))
        : "";
  return { hash: c.hash, parents: c.parents, author: c.author, email: c.email, time: c.time, message: written ?? c.subject + body, files, total_files: files.length, truncated: false };
}
