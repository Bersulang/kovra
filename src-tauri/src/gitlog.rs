//! The read-only git history behind the graph dialog: a page of
//! `git log`, the refs, and the details of one commit. Only `log`, `for-each-ref`, `show`, `rev-parse`
//! and `symbolic-ref` are ever run, and only in a repository (or a worktree of it) of the project.

use crate::git;
use crate::model::Project;
use serde::{Deserialize, Serialize};
use std::path::Path;

/// Commits of one page.
pub const MAX_PAGE: usize = 300;
/// Files listed in the details of one commit.
pub const MAX_FILES: usize = 500;

const FS: char = '\u{1f}';
const RS: char = '\u{1e}';

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GitCommit {
    pub hash: String,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    /// Author time, Unix seconds.
    pub time: i64,
    pub subject: String,
}

/// `kind`: `local`, `remote` or `tag`; `target` is the commit it points at (annotated tags are peeled).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GitRef {
    pub name: String,
    pub kind: &'static str,
    pub target: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct GitLogPage {
    pub commits: Vec<GitCommit>,
    /// Every ref of the repository (the graph shows the pills of the commits it has loaded).
    pub refs: Vec<GitRef>,
    /// The commit HEAD is on; `None` in a repository without commits.
    pub head: Option<String>,
    /// The branch HEAD is on; `None` when detached (or empty).
    pub head_branch: Option<String>,
    pub detached: bool,
    /// There are more commits after this page.
    pub more: bool,
    /// The repository has no commit at all.
    pub empty: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GitFile {
    /// `A`, `M`, `D`, `R`, `C` or `T`.
    pub status: String,
    pub path: String,
    /// Old path of a rename / copy.
    pub from: Option<String>,
    /// `None` for binary files.
    pub added: Option<u32>,
    pub removed: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GitCommitDetail {
    pub hash: String,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    pub time: i64,
    /// The whole message, subject and body.
    pub message: String,
    pub files: Vec<GitFile>,
    /// Number of changed files, also when the list was cut.
    pub total_files: usize,
    pub truncated: bool,
}

// ---------------------------------------------------------------------------------------------
// which directories may be read
// ---------------------------------------------------------------------------------------------

/// `path` must be the directory of a repository of the project, or a worktree of one of them
/// (checked against `git worktree list`). Returns the native path to run git in.
pub fn authorize(project: &Project, path: &str) -> Result<String, String> {
    // the real folder, whatever the spelling (8.3 names, links): the path may come from git or from the project file
    let n = crate::paths::dir_key(path);
    if let Some(r) = project.repos.iter().find(|r| crate::paths::dir_key(&r.path) == n) {
        return Ok(crate::paths::native_path(&r.path));
    }
    for r in &project.repos {
        let Ok(list) = git::list_worktrees(&r.path) else { continue };
        if let Some(w) = list.iter().find(|w| !w.bare && !w.prunable && crate::paths::dir_key(&w.path) == n) {
            return Ok(crate::paths::native_path(&w.path));
        }
    }
    Err(trf!("{path} 不是这个项目的仓库或工作树", "{path} is not a repository or worktree of this project"))
}

// ---------------------------------------------------------------------------------------------
// parsing
// ---------------------------------------------------------------------------------------------

pub fn parse_log(out: &str) -> Vec<GitCommit> {
    out.split(RS)
        .filter_map(|rec| {
            let rec = rec.trim_start_matches(['\n', '\r']);
            if rec.is_empty() {
                return None;
            }
            let mut f = rec.split(FS);
            let hash = f.next()?.to_string();
            if hash.is_empty() {
                return None;
            }
            let parents = f.next()?.split_whitespace().map(str::to_string).collect();
            let author = f.next()?.to_string();
            let email = f.next()?.to_string();
            let time = f.next()?.trim().parse().unwrap_or(0);
            let subject = f.next().unwrap_or("").trim_end().to_string();
            Some(GitCommit { hash, parents, author, email, time, subject })
        })
        .collect()
}

/// `for-each-ref --format=%(refname)<FS>%(objectname)<FS>%(*objectname)`
pub fn parse_refs(out: &str) -> Vec<GitRef> {
    let mut v = vec![];
    for line in out.lines() {
        let mut f = line.trim_end_matches('\r').split(FS);
        let (Some(name), Some(obj)) = (f.next(), f.next()) else { continue };
        let peeled = f.next().unwrap_or("");
        let target = if peeled.is_empty() { obj } else { peeled };
        let (kind, short) = if let Some(s) = name.strip_prefix("refs/heads/") {
            ("local", s)
        } else if let Some(s) = name.strip_prefix("refs/remotes/") {
            if s.ends_with("/HEAD") {
                continue;
            }
            ("remote", s)
        } else if let Some(s) = name.strip_prefix("refs/tags/") {
            ("tag", s)
        } else {
            continue;
        };
        v.push(GitRef { name: short.to_string(), kind, target: target.to_string() });
    }
    v
}

/// `--name-status -M` lines (`M\tpath`, `R100\told\tnew`).
pub fn parse_name_status(out: &str) -> Vec<GitFile> {
    out.lines()
        .filter_map(|l| {
            let mut f = l.trim_end_matches('\r').split('\t');
            let st = f.next()?;
            let c = st.chars().next()?;
            if !c.is_ascii_uppercase() {
                return None;
            }
            let first = f.next()?.to_string();
            let (path, from) = match f.next() {
                Some(second) => (second.to_string(), Some(first)),
                None => (first, None),
            };
            Some(GitFile { status: c.to_string(), path, from, added: None, removed: None })
        })
        .collect()
}

/// `--numstat` lines (`3\t1\tpath`, `-\t-\tbinary`), in the order of the name-status list.
pub fn parse_numstat(out: &str) -> Vec<(Option<u32>, Option<u32>)> {
    out.lines()
        .filter_map(|l| {
            let mut f = l.trim_end_matches('\r').split('\t');
            let a = f.next()?;
            let r = f.next()?;
            f.next()?;
            Some((a.parse().ok(), r.parse().ok()))
        })
        .collect()
}

fn git_out(dir: &str, args: &[&str]) -> Result<String, String> {
    let out = crate::gitops::exec(dir, args, &crate::gitops::Opts { read: true, ..Default::default() })?;
    if out.ok() {
        Ok(out.out())
    } else {
        Err(out.stderr.trim().to_string())
    }
}

// ---------------------------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------------------------

/// What the filters of the log narrow it to. Everything is run by `git log` itself.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct LogFilter {
    /// Refs the commits must be reachable from (`HEAD`, branches, remote branches, tags); none = the scope decides.
    #[serde(default)]
    pub branches: Vec<String>,
    /// Author e-mail addresses (a name without `@` matches the name).
    #[serde(default)]
    pub authors: Vec<String>,
    /// `--since`: a date (`2026-11-01`) or `7 days ago`.
    #[serde(default)]
    pub since: Option<String>,
    #[serde(default)]
    pub until: Option<String>,
    /// Files or folders of the worktree: only commits that touch them.
    #[serde(default)]
    pub paths: Vec<String>,
}

impl LogFilter {
    pub fn is_empty(&self) -> bool {
        self.branches.is_empty() && self.authors.is_empty() && self.since.is_none() && self.until.is_none() && self.paths.is_empty()
    }
}

/// A date for `--since` / `--until`: digits, letters, spaces and the usual separators, nothing that looks like an option.
fn date_arg(s: &str) -> Result<String, String> {
    let t = s.trim();
    if t.is_empty() || t.len() > 40 || t.starts_with('-') || !t.chars().all(|c| c.is_ascii_alphanumeric() || " -:./+,".contains(c)) {
        return Err(trf!("日期格式不对：{s}", "Invalid date: {s}"));
    }
    Ok(t.to_string())
}

fn path_arg(p: &str) -> Result<String, String> {
    let t = p.trim().replace('\\', "/");
    let t = t.trim_start_matches("./").to_string();
    if t.is_empty() || t.starts_with(':') || t.starts_with('-') || t.chars().any(|c| c.is_control()) {
        return Err(trf!("不是有效的路径：{p}", "Not a valid path: {p}"));
    }
    crate::gitops::safe_rel("x", &t).map_err(|_| trf!("不是工作树里的路径：{p}", "Not a path in the worktree: {p}"))?;
    Ok(t)
}

/// A page of the history. `scope`: `all` (every branch, remote branch, tag and HEAD) or `head` (what HEAD reaches).
pub fn log(dir: &str, scope: &str, skip: usize, limit: usize) -> Result<GitLogPage, String> {
    log_filtered(dir, scope, skip, limit, &LogFilter::default())
}

/// `log` with the filters of the toolbar: refs, authors, dates and paths (with paths the graph keeps the real parent / child relations
/// of the commits that stay).
pub fn log_filtered(dir: &str, scope: &str, skip: usize, limit: usize, filter: &LogFilter) -> Result<GitLogPage, String> {
    if !Path::new(dir).is_dir() {
        return Err(trf!("目录不存在：{dir}", "Folder does not exist: {dir}"));
    }
    if scope != "all" && scope != "head" {
        return Err(trf!("未知的范围：{scope}", "Unknown scope: {scope}"));
    }
    if git_out(dir, &["rev-parse", "--git-dir"]).is_err() {
        return Err(tr!("这个目录不是 git 仓库", "This folder is not a git repository").into());
    }
    let limit = limit.clamp(1, MAX_PAGE);
    let head = git_out(dir, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let head_branch = git_out(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let refs = parse_refs(&git_out(
        dir,
        &["for-each-ref", "--format=%(refname)%1f%(objectname)%1f%(*objectname)", "refs/heads", "refs/remotes", "refs/tags"],
    )?);
    let empty = head.is_none() && refs.is_empty();
    let mut page = GitLogPage { commits: vec![], refs, detached: head.is_some() && head_branch.is_none(), head, head_branch, more: false, empty };
    if empty || (scope == "head" && page.head.is_none()) {
        return Ok(page);
    }
    // the filters, checked before anything runs
    let mut revs: Vec<String> = vec![];
    for b in &filter.branches {
        let r = crate::gitbranch::safe_ref(b)?;
        if r == "HEAD" {
            if page.head.is_some() {
                revs.push(r);
            }
            continue;
        }
        if crate::gitbranch::commit_of(dir, &r).is_none() {
            return Err(trf!("找不到“{r}”：它不是分支、标签或提交", "Couldn't find “{r}”: it's not a branch, tag or commit"));
        }
        revs.push(r);
    }
    let mut extra: Vec<String> = vec![];
    for a in filter.authors.iter().map(|a| a.trim()).filter(|a| !a.is_empty()) {
        if a.len() > 200 || a.chars().any(|c| c.is_control()) || a.starts_with('-') {
            return Err(trf!("不是有效的作者：{a}", "Not a valid author: {a}"));
        }
        extra.push(format!("--author={}", if a.contains('@') { format!("<{a}>") } else { a.to_string() }));
    }
    if let Some(s) = &filter.since {
        extra.push(format!("--since={}", date_arg(s)?));
    }
    if let Some(u) = &filter.until {
        extra.push(format!("--until={}", date_arg(u)?));
    }
    let paths: Vec<String> = filter.paths.iter().map(|p| path_arg(p)).collect::<Result<_, _>>()?;
    let skip_s = skip.to_string();
    let max_s = (limit + 1).to_string();
    let mut args: Vec<&str> = vec!["log", "--topo-order", "--date-order", "--no-color", "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s%x1e", "--skip", &skip_s, "--max-count", &max_s];
    if !filter.authors.is_empty() {
        args.extend(["--fixed-strings", "--regexp-ignore-case"]);
    }
    args.extend(extra.iter().map(String::as_str));
    if !paths.is_empty() {
        // not simplified: the commits that stay keep their real parents (rewritten to the nearest one that stays)
        args.extend(["--full-history", "--parents"]);
    }
    if !revs.is_empty() {
        args.extend(revs.iter().map(String::as_str));
    } else if scope == "all" {
        args.extend(["--branches", "--remotes", "--tags"]);
        if page.head.is_some() {
            args.push("HEAD");
        }
    } else {
        args.push("HEAD");
    }
    args.push("--");
    args.extend(paths.iter().map(String::as_str));
    let mut commits = parse_log(&git_out(dir, &args)?);
    if commits.len() > limit {
        commits.truncate(limit);
        page.more = true;
    }
    page.commits = commits;
    Ok(page)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AuthorStat {
    pub name: String,
    pub email: String,
    pub count: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct AuthorsInfo {
    /// `user.email` of the repository: "我".
    pub me: Option<String>,
    pub authors: Vec<AuthorStat>,
}

/// `git shortlog -sne` over everything the log shows (the candidates of the author filter).
pub fn authors(dir: &str) -> Result<AuthorsInfo, String> {
    let me = git_out(dir, &["config", "user.email"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let mut args = vec!["shortlog", "-sne", "--branches", "--remotes", "--tags"];
    if git_out(dir, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).is_ok() {
        args.push("HEAD");
    } else if git_out(dir, &["for-each-ref", "--count=1", "refs/heads"]).map(|s| s.trim().is_empty()).unwrap_or(true) {
        return Ok(AuthorsInfo { me, authors: vec![] });
    }
    let out = git_out(dir, &args)?;
    let mut authors: Vec<AuthorStat> = vec![];
    for l in out.lines() {
        let l = l.trim();
        let Some((n, who)) = l.split_once('\t') else { continue };
        let Ok(count) = n.trim().parse::<u32>() else { continue };
        let (name, email) = match (who.rfind('<'), who.rfind('>')) {
            (Some(a), Some(b)) if a < b => (who[..a].trim().to_string(), who[a + 1..b].to_string()),
            _ => (who.trim().to_string(), String::new()),
        };
        // one person with two spellings of the name: counted together by address
        if let Some(x) = authors.iter_mut().find(|x| !email.is_empty() && x.email.eq_ignore_ascii_case(&email)) {
            x.count += count;
        } else {
            authors.push(AuthorStat { name, email, count });
        }
    }
    authors.sort_by_key(|a| std::cmp::Reverse(a.count));
    authors.truncate(200);
    Ok(AuthorsInfo { me, authors })
}

pub(crate) fn valid_hash(h: &str) -> bool {
    (7..=64).contains(&h.len()) && h.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The whole message and the changed files of one commit (against its first parent).
pub fn commit_detail(dir: &str, hash: &str) -> Result<GitCommitDetail, String> {
    if !valid_hash(hash) {
        return Err(tr!("不是有效的提交哈希", "Not a valid commit hash").into());
    }
    let target = format!("{hash}^{{commit}}");
    let head = git_out(dir, &["show", "--no-patch", "--no-color", "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%B", &target])
        .map_err(|e| if e.is_empty() { tr!("找不到这个提交", "Commit not found").to_string() } else { e })?;
    let mut f = head.splitn(6, FS);
    let full = f.next().unwrap_or("").trim().to_string();
    let parents = f.next().unwrap_or("").split_whitespace().map(str::to_string).collect();
    let author = f.next().unwrap_or("").to_string();
    let email = f.next().unwrap_or("").to_string();
    let time = f.next().unwrap_or("").trim().parse().unwrap_or(0);
    let message = f.next().unwrap_or("").trim_end().to_string();
    let diff = |kind: &str| git_out(dir, &["show", "--format=", "--no-color", "-m", "--first-parent", "-M", kind, &full]);
    let mut files = parse_name_status(&diff("--name-status")?);
    let counts = parse_numstat(&diff("--numstat")?);
    let total_files = files.len();
    if counts.len() == files.len() {
        for (f, (a, r)) in files.iter_mut().zip(counts) {
            f.added = a;
            f.removed = r;
        }
    }
    let truncated = files.len() > MAX_FILES;
    files.truncate(MAX_FILES);
    Ok(GitCommitDetail { hash: full, parents, author, email, time, message, files, total_files, truncated })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Repo;

    fn git_ok(dir: &Path, args: &[&str]) -> bool {
        git::git_command()
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=Tester", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
            .args(args)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    fn commit(dir: &Path, file: &str, text: &str, msg: &str) {
        std::fs::write(dir.join(file), text).unwrap();
        assert!(git_ok(dir, &["add", file]));
        assert!(git_ok(dir, &["commit", "-q", "-m", msg]));
    }

    /// main: a - b - M(merge of feat) ; feat: a - c - d ; tag v1 on a; annotated tag v2 on M.
    fn repo() -> Option<tempfile::TempDir> {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        if !git_ok(p, &["init", "-q", "-b", "main"]) {
            return None;
        }
        commit(p, "a.txt", "a\n", "第一个提交");
        assert!(git_ok(p, &["tag", "v1"]));
        assert!(git_ok(p, &["checkout", "-q", "-b", "feat"]));
        commit(p, "c.txt", "c\n", "feat: c");
        commit(p, "d.txt", "d1\nd2\n", "feat: d");
        assert!(git_ok(p, &["checkout", "-q", "main"]));
        commit(p, "b.txt", "b\n", "b");
        assert!(git_ok(p, &["merge", "-q", "--no-ff", "feat", "-m", "合并 feat"]));
        assert!(git_ok(p, &["tag", "-a", "v2", "-m", "release"]));
        Some(d)
    }

    fn project(dir: &Path) -> Project {
        Project { id: "p".into(), name: "P".into(), repos: vec![Repo { name: "r".into(), path: dir.to_string_lossy().into(), services: Default::default() }], ..Default::default() }
    }

    #[test]
    fn parses_log_records() {
        let s = format!("\n{h1}{FS}{p1} {p2}{FS}A{FS}a@x{FS}1700000000{FS}subject one{RS}\n{h2}{FS}{FS}B{FS}b@x{FS}1700000100{FS}two{RS}", h1 = "a".repeat(40), p1 = "b".repeat(40), p2 = "c".repeat(40), h2 = "d".repeat(40));
        let v = parse_log(&s);
        assert_eq!(v.len(), 2);
        assert_eq!(v[0].parents.len(), 2);
        assert_eq!(v[0].subject, "subject one");
        assert_eq!(v[1].parents.len(), 0);
        assert_eq!(v[1].time, 1700000100);
    }

    #[test]
    fn parses_refs_and_peels_tags() {
        let s = format!("refs/heads/main{FS}1111{FS}\nrefs/remotes/origin/HEAD{FS}1111{FS}\nrefs/remotes/origin/dev{FS}2222{FS}\nrefs/tags/v2{FS}9999{FS}3333\nrefs/stash{FS}4444{FS}\n");
        let r = parse_refs(&s);
        assert_eq!(r.iter().map(|r| (r.name.as_str(), r.kind, r.target.as_str())).collect::<Vec<_>>(), [("main", "local", "1111"), ("origin/dev", "remote", "2222"), ("v2", "tag", "3333")]);
    }

    #[test]
    fn parses_name_status_and_numstat() {
        let f = parse_name_status("M\ta.txt\nA\tb/c d.txt\nR100\told.txt\tnew.txt\nD\tz\n");
        assert_eq!(f.iter().map(|f| f.status.as_str()).collect::<Vec<_>>(), ["M", "A", "R", "D"]);
        assert_eq!(f[2].from.as_deref(), Some("old.txt"));
        assert_eq!(f[2].path, "new.txt");
        let n = parse_numstat("3\t1\ta.txt\n-\t-\tbin.png\n");
        assert_eq!(n, [(Some(3), Some(1)), (None, None)]);
    }

    #[test]
    fn log_gives_order_parents_refs_and_pages() {
        let Some(d) = repo() else { return };
        let dir = d.path().to_string_lossy().into_owned();
        let page = log(&dir, "all", 0, 300).unwrap();
        assert_eq!(page.commits.len(), 5);
        assert!(!page.more && !page.empty && !page.detached);
        assert_eq!(page.head_branch.as_deref(), Some("main"));
        let merge = &page.commits[0];
        assert_eq!(merge.subject, "合并 feat");
        assert_eq!(merge.parents.len(), 2);
        assert_eq!(page.head.as_deref(), Some(merge.hash.as_str()));
        assert_eq!(merge.author, "Tester");
        assert_eq!(merge.email, "t@example.com");
        // children come before their parents
        let at = |h: &str| page.commits.iter().position(|c| c.hash == h).unwrap();
        for c in &page.commits {
            for p in &c.parents {
                assert!(at(p) > at(&c.hash), "{} before its parent", c.subject);
            }
        }
        let root = page.commits.last().unwrap();
        assert_eq!(root.subject, "第一个提交");
        assert!(root.parents.is_empty());
        let find = |n: &str| page.refs.iter().find(|r| r.name == n).unwrap_or_else(|| panic!("ref {n}"));
        assert_eq!(find("main").kind, "local");
        assert_eq!(find("main").target, merge.hash);
        assert_eq!(find("v1").kind, "tag");
        assert_eq!(find("v1").target, root.hash);
        assert_eq!(find("v2").target, merge.hash, "an annotated tag points at its commit");
        assert_eq!(find("feat").kind, "local");

        // paging: 2 + 2 + 1, with `more` on all but the last
        let p1 = log(&dir, "all", 0, 2).unwrap();
        let p2 = log(&dir, "all", 2, 2).unwrap();
        let p3 = log(&dir, "all", 4, 2).unwrap();
        assert!(p1.more && p2.more && !p3.more);
        let joined: Vec<_> = [p1, p2, p3].iter().flat_map(|p| p.commits.iter().map(|c| c.hash.clone())).collect();
        assert_eq!(joined, page.commits.iter().map(|c| c.hash.clone()).collect::<Vec<_>>());

        // scope: HEAD only reaches main's own line plus the merged branch; a branch that is not merged is left out
        assert!(git_ok(d.path(), &["branch", "side", &root.hash]));
        assert!(git_ok(d.path(), &["checkout", "-q", "side"]));
        commit(d.path(), "s.txt", "s\n", "only on side");
        assert!(git_ok(d.path(), &["checkout", "-q", "main"]));
        assert_eq!(log(&dir, "all", 0, 300).unwrap().commits.len(), 6);
        let head_only = log(&dir, "head", 0, 300).unwrap();
        assert_eq!(head_only.commits.len(), 5);
        assert!(head_only.commits.iter().all(|c| c.subject != "only on side"));
    }

    #[test]
    fn detached_head_and_empty_repositories() {
        let Some(d) = repo() else { return };
        let dir = d.path().to_string_lossy().into_owned();
        let page = log(&dir, "all", 0, 10).unwrap();
        let root = page.commits.last().unwrap().hash.clone();
        assert!(git_ok(d.path(), &["checkout", "-q", "--detach", &root]));
        let det = log(&dir, "head", 0, 10).unwrap();
        assert!(det.detached);
        assert_eq!(det.head_branch, None);
        assert_eq!(det.commits.len(), 1);
        assert_eq!(det.head.as_deref(), Some(root.as_str()));
        assert_eq!(log(&dir, "all", 0, 10).unwrap().commits.len(), 5, "the branches are still all there");

        let e = tempfile::tempdir().unwrap();
        assert!(git_ok(e.path(), &["init", "-q"]));
        let empty = log(&e.path().to_string_lossy(), "all", 0, 10).unwrap();
        assert!(empty.empty && empty.commits.is_empty() && empty.head.is_none());

        let n = tempfile::tempdir().unwrap();
        assert!(log(&n.path().to_string_lossy(), "all", 0, 10).unwrap_err().contains("不是 git 仓库"));
        assert!(log(&dir, "nope", 0, 10).is_err());
    }

    #[test]
    fn commit_detail_lists_files_with_counts() {
        let Some(d) = repo() else { return };
        let dir = d.path().to_string_lossy().into_owned();
        let page = log(&dir, "all", 0, 10).unwrap();
        let dd = page.commits.iter().find(|c| c.subject == "feat: d").unwrap();
        let det = commit_detail(&dir, &dd.hash).unwrap();
        assert_eq!(det.message, "feat: d");
        assert_eq!(det.files, vec![GitFile { status: "A".into(), path: "d.txt".into(), from: None, added: Some(2), removed: Some(0) }]);
        assert!(!det.truncated);
        // a merge is shown against its first parent: what the branch brought in
        let m = commit_detail(&dir, &page.commits[0].hash[..10]).unwrap();
        assert_eq!(m.parents.len(), 2);
        let mut names: Vec<_> = m.files.iter().map(|f| f.path.as_str()).collect();
        names.sort();
        assert_eq!(names, ["c.txt", "d.txt"]);
        // rename and modification
        assert!(git_ok(d.path(), &["mv", "b.txt", "bb.txt"]));
        std::fs::write(d.path().join("a.txt"), "a\nmore\n").unwrap();
        std::fs::create_dir(d.path().join("文档")).unwrap();
        std::fs::write(d.path().join("文档").join("中文 说明.md"), "你好\n").unwrap();
        assert!(git_ok(d.path(), &["add", "a.txt", "文档"]));
        assert!(git_ok(d.path(), &["commit", "-q", "-m", "rename b\n\nlong body line"]));
        let page = log(&dir, "all", 0, 10).unwrap();
        let det = commit_detail(&dir, &page.commits[0].hash).unwrap();
        assert_eq!(det.message, "rename b\n\nlong body line");
        let r = det.files.iter().find(|f| f.status == "R").unwrap();
        assert_eq!((r.path.as_str(), r.from.as_deref()), ("bb.txt", Some("b.txt")));
        assert_eq!(det.files.iter().find(|f| f.path == "a.txt").unwrap().added, Some(1));
        let cn = det.files.iter().find(|f| f.status == "A").expect("the new file");
        assert_eq!((cn.path.as_str(), cn.added), ("文档/中文 说明.md", Some(1)), "non-ASCII paths come back as they are, not quoted");
        assert!(commit_detail(&dir, "zzzzzzz").is_err());
        assert!(commit_detail(&dir, &"0".repeat(40)).is_err());
        assert!(commit_detail(&dir, "--output=x").is_err());
    }

    #[test]
    fn long_file_lists_are_cut() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        if !git_ok(p, &["init", "-q"]) {
            return;
        }
        for i in 0..(MAX_FILES + 20) {
            std::fs::write(p.join(format!("f{i}.txt")), "x").unwrap();
        }
        assert!(git_ok(p, &["add", "."]));
        assert!(git_ok(p, &["commit", "-q", "-m", "many"]));
        let dir = p.to_string_lossy().into_owned();
        let h = log(&dir, "all", 0, 10).unwrap().commits[0].hash.clone();
        let det = commit_detail(&dir, &h).unwrap();
        assert!(det.truncated);
        assert_eq!(det.files.len(), MAX_FILES);
        assert_eq!(det.total_files, MAX_FILES + 20);
    }

    #[test]
    fn only_repositories_and_worktrees_of_the_project_are_allowed() {
        let Some(d) = repo() else { return };
        let proj = project(d.path());
        assert!(authorize(&proj, &d.path().to_string_lossy()).is_ok());
        assert!(authorize(&proj, &format!("{}/", d.path().to_string_lossy())).is_ok(), "a trailing slash does not matter");
        let parent = tempfile::tempdir().unwrap();
        let wt = parent.path().join("r_x");
        assert!(git_ok(d.path(), &["worktree", "add", "-q", "-b", "x", &wt.to_string_lossy()]));
        assert!(authorize(&proj, &wt.to_string_lossy()).is_ok(), "a worktree of the repository");
        // another repository, a plain folder, a subfolder of the repository, a path that does not exist
        let other = repo().unwrap();
        assert!(authorize(&proj, &other.path().to_string_lossy()).is_err());
        assert!(authorize(&proj, &parent.path().to_string_lossy()).is_err());
        std::fs::create_dir(d.path().join("sub")).unwrap();
        assert!(authorize(&proj, &d.path().join("sub").to_string_lossy()).is_err());
        assert!(authorize(&proj, &d.path().join("nope").to_string_lossy()).is_err());
        // a worktree that was removed is no longer one
        assert!(git_ok(d.path(), &["worktree", "remove", "--force", &wt.to_string_lossy()]));
        assert!(authorize(&proj, &wt.to_string_lossy()).is_err());
    }
}
