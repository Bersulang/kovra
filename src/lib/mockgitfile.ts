// The file features in mock mode: the file viewer, Annotate, the history of a file, getting an old version,
// tags and remotes. Nothing here touches git. Files have no real content in the demo history, so a made-up file is derived from the history:
// every commit that "touches" the file adds a few lines (the commit is the author of those lines), and the version at a commit is the lines
// of that commit and the older ones. The demo worktree's own files (mockgitwork.ts) keep their texts.
//
// File names that behave specially: `*.png` / `*.ico` (binary), `huge*` (too large to show), `big*` / `*.lock` (too many lines to annotate),
// `client.ts` / `router.ts` (renamed from `http.ts` / `routes.ts` three commits after the start).

import type { BranchHooks } from "./mockgitbranch";
import { ancestors, historyDetail, type History } from "./mockgit";
import { logGit, mockSleep, workFor, type GitWorkCtx } from "./mockgitwork";
import type { GitBlame, GitBlameCommit, GitCommit, GitFileHistory, GitFileHistoryEntry, GitFileView, GitRemoteInfo, GitRestoreOutcome, GitSyncResult, GitTagDeleteOutcome, GitTagInfo, GitTagRemote } from "./types";
import { ZE } from "./mockl";

const short = (h: string) => h.slice(0, 7);
const strHash = (s: string) => [...s].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7);
const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

const isBinary = (f: string) => /\.(png|ico|jpg|gif|woff2?)$/i.test(f);
const isHuge = (f: string) => /(^|\/)huge/i.test(f);
const isBig = (f: string) => /(^|\/)big/i.test(f) || /\.lock$/i.test(f);

/** The commits of the current branch (newest first) that touch `file`. */
function touching(hist: History, head: string, file: string): GitCommit[] {
  const reach = ancestors(hist, [head]);
  const line = [...hist.commits].reverse().filter((c) => reach.has(c.hash) && c.parents.length < 2);
  const picked = line.filter((c) => strHash(`${file}|${c.hash}`) % 5 === 0 || historyDetail(hist, c.hash).files.some((f) => f.path === file));
  // at least a handful, so that there is something to see
  const out = picked.length >= 6 ? picked : line.filter((_, i) => i % Math.max(1, Math.floor(line.length / 8)) === 0).slice(0, 8);
  return out.slice(0, 45);
}

const renamedFrom = (file: string): string | null => (file.endsWith("client.ts") ? file.replace("client.ts", "http.ts") : file.endsWith("router.ts") ? file.replace("router.ts", "routes.ts") : null);

interface Line {
  text: string;
  owner: number;
  key: number;
}

/** The made-up master list of lines: `n` versions (oldest first) each adding a few. */
function masterLines(file: string, commits: GitCommit[]): Line[] {
  const oldest = commits.slice().reverse();
  const out: Line[] = [];
  oldest.forEach((c, j) => {
    const adds = j === 0 ? 14 : 2 + (strHash(c.hash) % 4);
    for (let i = 0; i < adds; i++) {
      const key = j === 0 ? i : (strHash(`${c.hash}${i}`) % 1000) / 1000 * 14 + (i === 0 ? 0 : 0.0001 * i);
      const body = j === 0 && i === 0 ? `// ${file}` : j === 0 && i === 1 ? "" : `${i % 3 === 0 ? "export function" : "  const"} step${j}_${i}(${i % 2 ? "x: number" : ""}) { return ${j * 10 + i}; } // ${short(c.hash)}`;
      out.push({ text: body, owner: j, key: j === 0 ? i : key });
    }
  });
  return out.sort((a, b) => a.key - b.key || a.owner - b.owner);
}

/** Version `v` (index in `commits`, newest first; 0 = newest) of the file: the lines of that commit and the older ones. */
function versionLines(file: string, commits: GitCommit[], v: number): Line[] {
  const m = masterLines(file, commits);
  const ownerMax = commits.length - 1 - v;
  return m.filter((l) => l.owner <= ownerMax);
}

const textOf = (l: Line[]) => (l.length ? l.map((x) => x.text).join("\n") + "\n" : "");

function indexOfRev(hist: History, commits: GitCommit[], rev: string): number {
  const t = rev.replace(/\^$/, "");
  const c = hist.commits.find((x) => x.hash.startsWith(t));
  if (!c) throw ZE(`找不到提交 ${short(t)}`, `Commit ${short(t)} not found`);
  // the nearest commit of the file at or before it
  const reach = ancestors(hist, [c.hash]);
  const i = commits.findIndex((x) => reach.has(x.hash));
  return i < 0 ? commits.length - 1 : i;
}

/** The text of `file` at `rev` (`null`: the worktree) for the read-only diffs of the demo. */
export function fileTextAt(ctx: GitWorkCtx, hooks: BranchHooks, file: string, rev: string | null): string | null {
  const hist = hooks.history();
  const commits = touching(hist, hooks.headHash(), file);
  if (rev === null || rev === "HEAD") {
    const own = workFor(ctx.path).files[file];
    const t = rev === null ? own?.wt : own?.head;
    if (own && t !== null && t !== undefined && !own.binary) return t;
    if (own && t === null) return null;
    return textOf(versionLines(file, commits, 0));
  }
  if (!/^[0-9a-f]{7,40}\^?$/.test(rev)) return null;
  if (rev.endsWith("^")) {
    const i = indexOfRev(hist, commits, rev.slice(0, -1));
    return i + 1 >= commits.length ? null : textOf(versionLines(file, commits, i + 1));
  }
  return textOf(versionLines(file, commits, indexOfRev(hist, commits, rev)));
}

function view(ctx: GitWorkCtx, hooks: BranchHooks, file: string, rev: string | null): GitFileView {
  const base: GitFileView = { path: file, rev, exists: true, binary: false, too_large: false, note: null, size: 0, text: "", eol: "lf", lines: 0 };
  if (/(^|\/)\.\.(\/|$)|^\.git(\/|$)/.test(file)) throw ZE(`路径必须是工作树里的相对路径：${file}`, `The path must be relative to the worktree: ${file}`);
  if (isBinary(file)) return { ...base, binary: true, size: 24_576 };
  if (isHuge(file)) return { ...base, too_large: true, size: 9_400_000 };
  if (rev === null) {
    const own = workFor(ctx.path).files[file];
    if (own && own.wt === null) return { ...base, exists: false };
    if (/^missing/.test(file.split("/").pop() ?? "")) return { ...base, exists: false };
    if (/(^|\/)link\./.test(file)) return { ...base, note: ZE("符号链接", "Symbolic link") };
  }
  const text = fileTextAt(ctx, hooks, file, rev);
  if (text === null) return { ...base, exists: false };
  const lines = text ? text.split("\n").length - 1 : 0;
  return { ...base, text, lines, size: text.length, eol: text ? "lf" : "none" };
}

function blame(ctx: GitWorkCtx, hooks: BranchHooks, file: string, rev: string | null): GitBlame {
  const v = view(ctx, hooks, file, rev);
  if (v.binary) return { refused: ZE("二进制或非 UTF-8 的文件不能注解", "Binary or non-UTF-8 files can't be annotated"), commits: [], lines: [] };
  if (v.too_large) return { refused: ZE(`文件太大（${(v.size / 1_048_576).toFixed(1)} MB），超过 2 MB 的文件不注解`, `File too large (${(v.size / 1_048_576).toFixed(1)} MB); files over 2 MB aren't annotated`), commits: [], lines: [] };
  if (isBig(file)) return { refused: ZE("文件有 24310 行，超过 20000 行的文件不注解", "The file has 24,310 lines; files over 20,000 lines aren't annotated"), commits: [], lines: [] };
  if (!v.exists) throw rev === null ? ZE(`工作区里没有 ${file}`, `${file} isn't in the working tree`) : ZE(`这个版本里没有 ${file}`, `${file} doesn't exist in this revision`);
  const own = workFor(ctx.path).files[file];
  if (rev === null && own && own.head === null) throw ZE(`${file} 还没有提交，没有可注解的历史`, `${file} isn't committed yet; there's no history to annotate`);
  const hist = hooks.history();
  const commits = touching(hist, hooks.headHash(), file);
  const idx = rev === null || rev === "HEAD" ? 0 : indexOfRev(hist, commits, rev.replace(/\^$/, ""));
  const lines = versionLines(file, commits, idx);
  const oldest = commits.length - 1;
  const used = new Map<number, number>();
  const bcs: GitBlameCommit[] = [];
  const res: number[] = [];
  // the demo worktree's own files: the lines that HEAD has belong to commits, the others are not committed yet
  const own2 = (rev === null || rev === "HEAD") && own && own.wt !== null && own.head !== null ? own : null;
  const headSet = own2 ? new Set((own2.head ?? "").split("\n")) : new Set(lines.map((l) => l.text));
  const body = rev === null ? own?.wt : rev === "HEAD" ? own?.head : null;
  const wt = body && own && (rev === "HEAD" || own.wt !== own.head) ? body.split("\n").slice(0, body.endsWith("\n") ? -1 : undefined) : null;
  const push = (key: number, mk: () => GitBlameCommit) => {
    if (!used.has(key)) {
      used.set(key, bcs.length);
      bcs.push(mk());
    }
    res.push(used.get(key)!);
  };
  const rows: { text: string; owner: number | null }[] = wt
    ? wt.map((t) => ({ text: t, owner: rev === "HEAD" || headSet.has(t) ? strHash(t) % Math.max(1, commits.length) : null }))
    : lines.map((l) => ({ text: l.text, owner: l.owner }));
  const nameOld = renamedFrom(file);
  for (const r of rows) {
    if (r.owner === null) {
      push(-1, () => ({ hash: "0".repeat(40), author: "Not Committed Yet", email: "not.committed.yet", time: Math.floor(Date.now() / 1000), summary: "Version of " + file, uncommitted: true, boundary: false, filename: file, previous: null, previous_path: null }));
      continue;
    }
    const ow = r.owner;
    const c = commits[oldest - ow];
    push(ow, () => ({
      hash: c.hash,
      author: c.author,
      email: c.email,
      time: c.time,
      summary: hist.messages.get(c.hash)?.split("\n")[0] ?? c.subject,
      uncommitted: false,
      boundary: ow === 0,
      filename: nameOld && oldest - ow >= commits.length - 3 ? nameOld : file,
      previous: ow === 0 ? null : commits[oldest - ow + 1].hash,
      previous_path: ow === 0 ? null : nameOld && oldest - ow + 1 >= commits.length - 3 ? nameOld : file,
    }));
  }
  return { refused: null, commits: bcs, lines: res };
}

function history(ctx: GitWorkCtx, hooks: BranchHooks, file: string, skip: number, limit: number): GitFileHistory {
  const hist = hooks.history();
  const commits = touching(hist, hooks.headHash(), file);
  const old = renamedFrom(file);
  const n = commits.length;
  const entries: GitFileHistoryEntry[] = commits.map((c, i) => {
    const fromEnd = n - 1 - i; // 0 = oldest
    const renameAt = 2;
    const renamed = !!old && fromEnd === renameAt;
    const pathHere = old && fromEnd < renameAt ? old : file;
    return {
      hash: c.hash,
      parents: c.parents,
      author: c.author,
      email: c.email,
      time: c.time,
      subject: hist.messages.get(c.hash)?.split("\n")[0] ?? c.subject,
      status: fromEnd === 0 ? "A" : renamed ? "R" : "M",
      path: renamed ? file : pathHere,
      old_path: renamed ? old : null,
      similarity: renamed ? 92 : null,
    };
  });
  const own = workFor(ctx.path).files[file];
  return { entries: entries.slice(skip, skip + limit), has_more: skip + limit < entries.length, dirty: !!own && own.wt !== own.head, exists: !(own && own.wt === null) };
}

function restore(ctx: GitWorkCtx, hooks: BranchHooks, file: string, rev: string, revPath: string): GitRestoreOutcome {
  const hist = hooks.history();
  if (!/^[0-9a-f]{7,40}$/.test(rev.trim())) throw ZE("不是有效的提交哈希", "Not a valid commit hash");
  const c = hist.commits.find((x) => x.hash.startsWith(rev.trim()));
  if (!c) throw ZE(`找不到提交 ${short(rev)}`, `Commit ${short(rev)} not found`);
  if (workFor(ctx.path).op) throw ZE("正在进行合并 / 变基 / 优选 / 还原，请先继续或中止它", "A merge / rebase / cherry-pick / revert is in progress; continue or abort it first");
  const text = fileTextAt(ctx, hooks, file, c.hash);
  if (text === null) throw ZE(`提交 ${short(c.hash)} 里没有文件 ${revPath}（它在这个版本里被删除了）`, `Commit ${short(c.hash)} has no file ${revPath} (it was deleted in this revision)`);
  const w = workFor(ctx.path);
  const own = w.files[file];
  const was_dirty = !!own && own.wt !== own.head;
  const created = own ? own.wt === null : false;
  const head = fileTextAt(ctx, hooks, file, null) ?? "";
  w.files[file] = own ? { ...own, wt: text } : { head, index: head, wt: text };
  if (w.files[file].wt === w.files[file].head && w.files[file].index === w.files[file].head) delete w.files[file];
  logGit(ctx.path, `git cat-file --filters --path=${file} ${short(c.hash)}:${revPath}`, "");
  hooks.changed();
  return { file, hash: c.hash, was_dirty, created };
}

// ---- tags -----------------------------------------------------------------------------------------------

const annotated = new Map<string, Set<string>>();
const onRemote = new Map<string, Set<string>>();
const key = (hooks: BranchHooks) => hooks.repo;

function tagsOf(hooks: BranchHooks): GitTagInfo[] {
  const hist = hooks.history();
  const ann = (annotated.get(key(hooks)) ?? new Set(["v1.1.0", "v1.2.0"])) as Set<string>;
  return hist.refs
    .filter((r) => r.kind === "tag")
    .map((r) => {
      const c = hist.commits.find((x) => x.hash === r.target) ?? hist.graveyard.get(r.target);
      const a = ann.has(r.name);
      return { name: r.name, sha: r.target, object: a ? `${r.target.slice(0, 20)}${"f".repeat(20)}` : r.target, annotated: a, subject: a ? `Release ${r.name}` : (c?.subject ?? ""), time: c?.time ?? 0 };
    })
    .sort((x, y) => y.time - x.time);
}

function remoteTags(hooks: BranchHooks): Set<string> {
  let s = onRemote.get(key(hooks));
  if (!s) {
    // the demo's tags are all on the remote
    const t = tagsOf(hooks);
    s = new Set(t.map((x) => `origin:${x.name}`));
    onRemote.set(key(hooks), s);
  }
  return s;
}

// ---- remotes --------------------------------------------------------------------------------------------

interface MRemote {
  name: string;
  url: string;
  push_url: string | null;
}
const remotesOf = new Map<string, MRemote[]>();
function remoteList(hooks: BranchHooks): MRemote[] {
  let l = remotesOf.get(key(hooks));
  if (!l) remotesOf.set(key(hooks), (l = [{ name: "origin", url: `https://git.example.com/team/${hooks.repo}.git`, push_url: null }, { name: "mirror", url: `git@backup.example.com:${hooks.repo}.git`, push_url: null }]));
  return l;
}
const hasCred = (u: string) => /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*:[^/?#]*@/i.test(u);

function nameError(hooks: BranchHooks, n: string, ignore?: string | null): string | null {
  if (!n.trim()) return ZE("请填写名称", "Enter a name");
  if (n !== n.trim() || /[\s\u0000-\u001f~^:?*[\\/@{]/.test(n) || /^[-.]/.test(n) || n.endsWith(".") || n.includes("..")) return ZE(`“${n}”不是合法的远程仓库名（不能有空格、斜杠和 ~ ^ : ? * [ \\ @ {）`, `“${n}” isn't a valid remote name (no spaces, slashes or ~ ^ : ? * [ \\ @ {)`);
  if (n !== ignore && remoteList(hooks).some((r) => r.name === n)) return ZE(`已经有名为 ${n} 的远程仓库`, `A remote named ${n} already exists`);
  return null;
}
function urlError(u: string): string | null {
  if (!u.trim()) return ZE("请填写地址", "Enter a URL");
  if (u !== u.trim()) return ZE("地址前后不能有空白，也不能有换行等控制字符", "The URL can't start or end with whitespace or contain control characters like line breaks");
  if (u.startsWith("-")) return ZE("地址不能以 - 开头", "The URL can't start with -");
  if (/^[a-z0-9]+::/i.test(u)) return ZE("不支持 ext:: 这种远程助手地址（它可以执行命令）", "Remote helper URLs like ext:: aren't supported (they can run commands)");
  return null;
}

function remoteInfos(hooks: BranchHooks): GitRemoteInfo[] {
  const hist = hooks.history();
  return remoteList(hooks).map((r) => ({
    name: r.name,
    url: r.url,
    push_url: r.push_url,
    branches: hist.refs.filter((x) => x.kind === "remote" && x.name.startsWith(`${r.name}/`) && !x.name.endsWith("/HEAD")).length,
    tracking: r.name === "origin" ? hooks.locals().map((l) => l.name).slice(0, 3) : [],
    credentials: hasCred(r.url) || (!!r.push_url && hasCred(r.push_url)),
  }));
}

export async function mockGitFile(cmd: string, ctx: GitWorkCtx, hooks: BranchHooks, a: Record<string, unknown>): Promise<unknown> {
  const hist = hooks.history();
  switch (cmd) {
    case "git_file_view":
      await mockSleep(40);
      return view(ctx, hooks, a.file as string, (a.rev as string | null) ?? null);
    case "git_blame":
      await mockSleep(Number(new URLSearchParams(window.location.search).get("blameslow") ?? 120));
      return blame(ctx, hooks, a.file as string, (a.rev as string | null) ?? null);
    case "git_file_history":
      await mockSleep(60);
      return history(ctx, hooks, a.file as string, a.skip as number, a.limit as number);
    case "git_file_restore":
      await mockSleep(80);
      return restore(ctx, hooks, a.file as string, a.rev as string, a.revPath as string);
    case "git_tags":
      await mockSleep(30);
      return tagsOf(hooks);
    case "git_tag_remotes": {
      await mockSleep(400);
      const name = a.name as string;
      const t = tagsOf(hooks).find((x) => x.name === name);
      if (!t) throw ZE(`没有名为 ${name} 的标签`, `No tag named ${name}`);
      const set = remoteTags(hooks);
      return remoteList(hooks).map((r): GitTagRemote => {
        if (r.name === "mirror" && new URLSearchParams(window.location.search).get("gitwork") === "remotefail") return { remote: r.name, has: null, sha: null, differs: false, error: ZE("需要登录，请先在终端里执行一次 git fetch 完成认证", "Sign-in needed: run git fetch once in a terminal to authenticate") };
        const has = set.has(`${r.name}:${name}`);
        return { remote: r.name, has, sha: has ? t.sha : null, differs: false, error: null };
      });
    }
    case "git_tag_delete": {
      await mockSleep(300);
      const name = a.name as string;
      const t = tagsOf(hooks).find((x) => x.name === name);
      if (!t) throw ZE(`没有名为 ${name} 的标签`, `No tag named ${name}`);
      const remotes = a.remotes as string[];
      const set = remoteTags(hooks);
      hist.refs = hist.refs.filter((r) => !(r.kind === "tag" && r.name === name));
      const deleted: string[] = [];
      const failed: [string, string][] = [];
      for (const r of remotes) {
        if (r === "mirror" && new URLSearchParams(window.location.search).get("gitwork") === "remotefail") failed.push([r, ZE("需要登录，请先在终端里执行一次 git fetch 完成认证", "Sign-in needed: run git fetch once in a terminal to authenticate")]);
        else {
          set.delete(`${r}:${name}`);
          deleted.push(r);
        }
      }
      logGit(ctx.path, `git tag -d ${name}`, `Deleted tag '${name}'`);
      hooks.changed();
      return { name, object: t.object, deleted_remote: deleted, failed_remote: failed, cancelled: false } satisfies GitTagDeleteOutcome;
    }
    case "git_tag_restore": {
      await mockSleep(50);
      const name = a.name as string;
      if (hist.refs.some((r) => r.kind === "tag" && r.name === name)) throw ZE(`已经有名为 ${name} 的标签`, `A tag named ${name} already exists`);
      const target = hist.commits.find((c) => c.hash.startsWith(String(a.object).slice(0, 20)))?.hash ?? hist.graveyard.get(String(a.object))?.hash;
      if (!target) throw ZE("这个标签的内容已经找不到了", "The content of this tag can't be found anymore");
      hist.refs.push({ name, kind: "tag", target });
      hooks.changed();
      return null;
    }
    case "git_tag_push": {
      await mockSleep(600);
      const name = a.name as string;
      const remote = a.remote as string;
      if (!remoteList(hooks).some((r) => r.name === remote)) throw ZE(`没有名为 ${remote} 的远程仓库`, `No remote named ${remote}`);
      if (!tagsOf(hooks).some((t) => t.name === name)) throw ZE(`没有名为 ${name} 的标签`, `No tag named ${name}`);
      remoteTags(hooks).add(`${remote}:${name}`);
      logGit(ctx.path, `git push ${remote} refs/tags/${name}:refs/tags/${name}`, ` * [new tag]         ${name} -> ${name}`);
      return { ok: true, cancelled: false, auth: false, output: ` * [new tag]         ${name} -> ${name}`, set_upstream: false, command: `git push ${remote} ${name}`, fetched: null } satisfies GitSyncResult;
    }
    case "git_remotes":
      await mockSleep(30);
      return remoteInfos(hooks);
    case "git_remote_check": {
      await mockSleep(20);
      const name = a.name as string | null;
      const url = a.url as string | null;
      return { name_error: name == null ? null : nameError(hooks, name, a.ignore as string | null), url_error: url == null ? null : urlError(url), credentials: !!url && hasCred(url) };
    }
    case "git_remote_add": {
      await mockSleep(120);
      const n = a.name as string;
      const u = a.url as string;
      const e = nameError(hooks, n) ?? urlError(u);
      if (e) throw e;
      remoteList(hooks).push({ name: n, url: u, push_url: null });
      logGit(ctx.path, `git remote add -- ${n} ${u}`, "");
      return { name: n, output: "", credentials: hasCred(u), branches: 0 };
    }
    case "git_remote_rename": {
      await mockSleep(120);
      const o = a.old as string;
      const n = a.new as string;
      const r = remoteList(hooks).find((x) => x.name === o);
      if (!r) throw ZE(`没有名为 ${o} 的远程仓库`, `No remote named ${o}`);
      const e = nameError(hooks, n, o);
      if (e) throw e;
      const refs = hist.refs.filter((x) => x.kind === "remote" && x.name.startsWith(`${o}/`));
      for (const x of refs) x.name = `${n}/${x.name.slice(o.length + 1)}`;
      r.name = n;
      logGit(ctx.path, `git remote rename -- ${o} ${n}`, "");
      hooks.changed();
      return { name: n, output: "", credentials: false, branches: refs.length };
    }
    case "git_remote_set_url": {
      await mockSleep(100);
      const req = a.request as { name: string; url: string; push_url?: string | null };
      const r = remoteList(hooks).find((x) => x.name === req.name);
      if (!r) throw ZE(`没有名为 ${req.name} 的远程仓库`, `No remote named ${req.name}`);
      const e = urlError(req.url) ?? (req.push_url ? urlError(req.push_url) : null);
      if (e) throw e;
      r.url = req.url;
      if (req.push_url !== undefined && req.push_url !== null) r.push_url = req.push_url === "" ? null : req.push_url;
      logGit(ctx.path, `git remote set-url -- ${r.name} ${req.url}`, "");
      return { name: r.name, output: "", credentials: hasCred(r.url) || (!!r.push_url && hasCred(r.push_url)), branches: 0 };
    }
    case "git_remote_remove": {
      await mockSleep(120);
      const n = a.name as string;
      const l = remoteList(hooks);
      if (!l.some((x) => x.name === n)) throw ZE(`没有名为 ${n} 的远程仓库`, `No remote named ${n}`);
      const before = hist.refs.length;
      hist.refs = hist.refs.filter((x) => !(x.kind === "remote" && x.name.startsWith(`${n}/`)));
      remotesOf.set(key(hooks), l.filter((x) => x.name !== n));
      logGit(ctx.path, `git remote remove -- ${n}`, "");
      hooks.changed();
      return { name: n, output: "", credentials: false, branches: before - hist.refs.length };
    }
    default:
      throw ZE(`未知的命令：${cmd}`, `Unknown command: ${cmd}`);
  }
}

void norm;
