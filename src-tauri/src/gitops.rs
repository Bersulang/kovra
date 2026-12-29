//! The Git module: the status of a worktree, the two sides of a file's diff, commit
//! (whole files and single hunks), rollback, deleting untracked files (to the Recycle Bin), fetch / push / fast-forward update,
//! and the watcher that tells the window when the files changed.
//!
//! Rules every function follows: the directory has been checked by `gitlog::authorize` (it is the repository of the project or a
//! worktree of it); every git call goes through `exec`, which sets `GIT_TERMINAL_PROMPT=0`, never opens a console window, and
//! writes the command to the Git console; operations that write wait for the other writes in the same directory.

use crate::gitconsole;
use crate::git;
use crate::paths::norm_path;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Child, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

/// Files bigger than this are not diffed in the window.
pub const MAX_DIFF_BYTES: u64 = 2 * 1024 * 1024;
/// Entries of one status.
pub const MAX_ENTRIES: usize = 10_000;

// ---------------------------------------------------------------------------------------------
// running git
// ---------------------------------------------------------------------------------------------

/// A long operation that can be ended from the window.
pub struct Op {
    cancelled: AtomicBool,
    pid: AtomicU32,
}

static OPS: Mutex<Option<HashMap<String, Arc<Op>>>> = Mutex::new(None);

impl Op {
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}

pub fn begin_op(id: &str) -> Arc<Op> {
    let op = Arc::new(Op { cancelled: AtomicBool::new(false), pid: AtomicU32::new(0) });
    OPS.lock().unwrap().get_or_insert_with(HashMap::new).insert(id.to_string(), op.clone());
    op
}

pub fn end_op(id: &str) {
    if let Some(m) = OPS.lock().unwrap().as_mut() {
        m.remove(id);
    }
}

/// End the git process (and what it started) of operation `id`. `false` when there is none.
pub fn cancel_op(id: &str) -> bool {
    let op = OPS.lock().unwrap().as_ref().and_then(|m| m.get(id).cloned());
    let Some(op) = op else { return false };
    op.cancelled.store(true, Ordering::SeqCst);
    let pid = op.pid.load(Ordering::SeqCst);
    if pid != 0 {
        kill_tree(pid);
    }
    true
}

pub fn kill_tree(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut c = std::process::Command::new("taskkill");
        c.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000);
        let _ = c.status();
    }
    #[cfg(unix)]
    {
        let _ = std::process::Command::new("kill")
            .args(["-9", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = pid;
    }
}

/// How long a cancelled git gets to exit after a kill, and its pipes to close, before `exec` stops waiting for it.
const CANCEL_GRACE: Duration = Duration::from_secs(5);

/// Wait for the git of a cancellable operation. Once the operation is cancelled the wait is bounded: after `CANCEL_GRACE`
/// the tree is killed once more (on Windows `git.exe` is a launcher, and taskkill can miss the process it was creating at
/// that moment), and after another `CANCEL_GRACE` the process itself is killed and `exec` stops waiting.
fn wait_op(child: &mut Child, op: &Op) -> std::io::Result<ExitStatus> {
    let mut since: Option<Instant> = None;
    let mut retried = false;
    loop {
        if let Some(s) = child.try_wait()? {
            return Ok(s);
        }
        if op.cancelled.load(Ordering::SeqCst) {
            let t = *since.get_or_insert_with(Instant::now);
            if t.elapsed() >= CANCEL_GRACE * 2 {
                let _ = child.kill();
                return match child.try_wait()? {
                    Some(s) => Ok(s),
                    None => Err(std::io::Error::other("git did not exit after being cancelled")),
                };
            }
            if !retried && t.elapsed() >= CANCEL_GRACE {
                kill_tree(child.id());
                retried = true;
            }
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// What a reader thread of `exec` produced. Without a cancelled operation this waits as long as the pipe stays open, as
/// a join would; once the operation is cancelled it waits `CANCEL_GRACE` at most: a process that survived the kill can
/// hold the pipe open forever. A reader that is still blocked is left detached (it ends when the pipe's last handle closes).
fn collect<T: Default>(rx: &mpsc::Receiver<T>, op: Option<&Op>, since: &mut Option<Instant>) -> T {
    let Some(op) = op else { return rx.recv().unwrap_or_default() };
    loop {
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(v) => return v,
            Err(mpsc::RecvTimeoutError::Disconnected) => return T::default(),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if op.cancelled.load(Ordering::SeqCst) && since.get_or_insert_with(Instant::now).elapsed() >= CANCEL_GRACE {
                    return T::default();
                }
            }
        }
    }
}

pub type Progress = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Default, Clone)]
pub struct Opts {
    pub stdin: Option<Vec<u8>>,
    /// Cancelling kills git wherever it is: only for commands that do not write the index or the files of a worktree (a half-written
    /// worktree and an `index.lock` nobody removes would be left).
    pub op: Option<Arc<Op>>,
    pub progress: Option<Progress>,
    /// fetch / push / pull: never wait for an ssh prompt.
    pub network: bool,
    /// Recorded as a read in the console (and hideable there).
    pub read: bool,
    /// Extra environment variables for this one command (the author of a rewritten commit).
    pub env: Vec<(String, String)>,
}

pub struct Output {
    pub code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: String,
    pub cancelled: bool,
}

impl Output {
    pub fn ok(&self) -> bool {
        self.code == Some(0) && !self.cancelled
    }
    pub fn out(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
    /// What the user would have seen in a terminal: stdout, then stderr.
    pub fn text(&self) -> String {
        let o = self.out();
        match (o.trim().is_empty(), self.stderr.trim().is_empty()) {
            (_, true) => o.trim_end().to_string(),
            (true, false) => self.stderr.trim_end().to_string(),
            _ => format!("{}\n{}", o.trim_end(), self.stderr.trim_end()),
        }
    }
}

fn ssh_is_configured(dir: &str) -> bool {
    std::env::var_os("GIT_SSH_COMMAND").is_some() || std::env::var_os("GIT_SSH").is_some() || {
        let o = git::git_command().arg("-C").arg(dir).args(["config", "--get", "core.sshCommand"]).output();
        o.map(|o| !o.stdout.is_empty()).unwrap_or(false)
    }
}

/// Run `git <args>` in `dir`. The error is for a git that cannot be started; a git that fails is an `Output` with its code.
pub fn exec(dir: &str, args: &[&str], o: &Opts) -> Result<Output, String> {
    let started_ms = gitconsole::now_ms();
    let t0 = Instant::now();
    let mut cmd = git::git_command();
    cmd.arg("-C").arg(dir).args(["-c", "core.quotepath=off", "-c", "i18n.logOutputEncoding=UTF-8", "-c", "core.safecrlf=false"]);
    if o.read {
        cmd.arg("--no-optional-locks");
    }
    cmd.args(args);
    // messages in English so that they can be recognised; an editor never opens
    cmd.env("LANGUAGE", "C").env("LC_MESSAGES", "C").env("GIT_EDITOR", ":").env("GIT_MERGE_AUTOEDIT", "no").env("GCM_INTERACTIVE", "never");
    for (k, v) in &o.env {
        cmd.env(k, v);
    }
    if o.network && !ssh_is_configured(dir) {
        cmd.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes");
    }
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped()).stdin(if o.stdin.is_some() { Stdio::piped() } else { Stdio::null() });
    // ended before it started: nothing is spawned (spawning and killing at once races the launcher on Windows, see `wait_op`)
    if o.op.as_ref().is_some_and(|op| op.cancelled.load(Ordering::SeqCst)) {
        gitconsole::record(dir, args, started_ms, t0.elapsed().as_millis() as u64, None, "", o.read, true);
        return Ok(Output { code: None, stdout: Vec::new(), stderr: String::new(), cancelled: true });
    }
    let mut child = cmd.spawn().map_err(|e| trf!("无法运行 git（请确认已安装并在 PATH 中）：{e}", "Couldn't run git (make sure it's installed and on the PATH): {e}"))?;
    if let Some(op) = &o.op {
        op.pid.store(child.id(), Ordering::SeqCst);
        // ended between the check above and the pid being known
        if op.cancelled.load(Ordering::SeqCst) {
            kill_tree(child.id());
        }
    }
    let stdin_thread = o.stdin.clone().and_then(|data| {
        child.stdin.take().map(|mut si| {
            std::thread::spawn(move || {
                let _ = si.write_all(&data);
            })
        })
    });
    // the readers hand their result over a channel rather than a join, so that `collect` can stop waiting for them
    let mut so = child.stdout.take().unwrap();
    let (out_tx, out_rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut v = Vec::new();
        let _ = so.read_to_end(&mut v);
        let _ = out_tx.send(v);
    });
    let mut se = child.stderr.take().unwrap();
    let progress = o.progress.clone();
    let (err_tx, err_rx) = mpsc::channel();
    std::thread::spawn(move || {
        // `\r` redraws a progress line: only the last version of it is kept
        let mut lines: Vec<String> = Vec::new();
        let mut cur: Vec<u8> = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            let n = match se.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            for &b in &buf[..n] {
                match b {
                    b'\n' => {
                        lines.push(String::from_utf8_lossy(&cur).into_owned());
                        cur.clear();
                    }
                    b'\r' => {
                        if let (Some(p), false) = (&progress, cur.is_empty()) {
                            p(&String::from_utf8_lossy(&cur));
                        }
                        cur.clear();
                    }
                    _ => cur.push(b),
                }
            }
        }
        if !cur.is_empty() {
            lines.push(String::from_utf8_lossy(&cur).into_owned());
        }
        let _ = err_tx.send(lines.join("\n"));
    });
    let op = o.op.as_deref();
    let status = match op {
        Some(op) => wait_op(&mut child, op),
        None => child.wait(),
    };
    if let Some(t) = stdin_thread {
        // a writer blocked on a pipe that a surviving process holds is left detached, like the readers
        if !op.is_some_and(|op| op.cancelled.load(Ordering::SeqCst)) {
            let _ = t.join();
        }
    }
    let mut since = None;
    let stdout = collect(&out_rx, op, &mut since);
    let stderr = collect(&err_rx, op, &mut since);
    let cancelled = o.op.as_ref().is_some_and(|op| op.cancelled.load(Ordering::SeqCst));
    let code = status.ok().and_then(|s| s.code());
    let out = Output { code, stdout, stderr, cancelled };
    let shown = if o.read && out.ok() && out.stdout.len() > 4000 { trf!("（{} 字节输出）", "({} bytes of output)", out.stdout.len()) } else { out.text() };
    gitconsole::record(dir, args, started_ms, t0.elapsed().as_millis() as u64, code, &shown, o.read, cancelled);
    Ok(out)
}

/// A read: stdout on success, git's message otherwise.
pub(crate) fn read(dir: &str, args: &[&str]) -> Result<String, String> {
    let o = exec(dir, args, &Opts { read: true, ..Default::default() })?;
    if o.ok() { Ok(o.out()) } else { Err(o.text()) }
}

/// A write that must succeed.
pub(crate) fn write_ok(dir: &str, args: &[&str], stdin: Option<Vec<u8>>) -> Result<String, String> {
    let o = exec(dir, args, &Opts { stdin, ..Default::default() })?;
    if o.ok() { Ok(o.text()) } else { Err(o.text()) }
}

static DIR_LOCKS: Mutex<Option<HashMap<String, Arc<Mutex<()>>>>> = Mutex::new(None);

/// Writes in one directory take turns (two `git add`s at once would fight over `index.lock`).
pub fn dir_lock(dir: &str) -> Arc<Mutex<()>> {
    DIR_LOCKS.lock().unwrap().get_or_insert_with(HashMap::new).entry(norm_path(dir)).or_default().clone()
}

pub(crate) fn nul_list(paths: &[String]) -> Vec<u8> {
    let mut v = Vec::new();
    for p in paths {
        v.extend_from_slice(p.as_bytes());
        v.push(0);
    }
    v
}

pub(crate) fn literal_nul(paths: &[String]) -> Vec<u8> {
    let mut v = Vec::new();
    for p in paths {
        v.extend_from_slice(b":(literal)");
        v.extend_from_slice(p.as_bytes());
        v.push(0);
    }
    v
}

// ---------------------------------------------------------------------------------------------
// paths inside the worktree
// ---------------------------------------------------------------------------------------------

/// `rel` as a path inside `dir`: relative, no `..`, nothing in `.git`, no symlinked intermediate directories.
pub fn safe_rel(dir: &str, rel: &str) -> Result<PathBuf, String> {
    let trimmed = rel.trim_end_matches('/');
    if trimmed.is_empty() {
        return Err(tr!("路径是空的", "The path is empty").into());
    }
    let p = Path::new(trimmed);
    let mut cur = PathBuf::from(dir);
    let comps: Vec<_> = p.components().collect();
    for (idx, c) in comps.iter().enumerate() {
        match c {
            Component::Normal(n) => {
                if n.to_string_lossy().eq_ignore_ascii_case(".git") {
                    return Err(trf!("不能操作 .git 里的文件：{rel}", "Files inside .git can't be touched: {rel}"));
                }
                cur.push(n);
                if idx + 1 < comps.len()
                    && std::fs::symlink_metadata(&cur).is_ok_and(|m| m.file_type().is_symlink())
                {
                    return Err(trf!("路径包含符号链接目录，不能操作：{rel}", "The path goes through a symbolic link folder and can't be touched: {rel}"));
                }
            }
            _ => return Err(trf!("路径必须是工作树里的相对路径：{rel}", "The path must be relative to the worktree: {rel}")),
        }
    }
    Ok(cur)
}

// ---------------------------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StatusEntry {
    pub path: String,
    /// Old path of a rename.
    pub from: Option<String>,
    /// Index column (`.` = unchanged), then the worktree column.
    pub index: String,
    pub worktree: String,
    /// `modified`, `added`, `deleted`, `renamed`, `untracked`, `conflicted` or `ignored`.
    pub kind: &'static str,
    pub mode_head: String,
    pub mode_wt: String,
    /// Similarity of a rename, percent.
    pub score: Option<u32>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct GitStatus {
    pub branch: Option<String>,
    pub detached: bool,
    /// Short hash of HEAD (`None` before the first commit).
    pub head: Option<String>,
    pub head_subject: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    /// `merge`, `rebase`, `cherry-pick`, `revert` or `am` while one is in progress.
    pub operation: Option<String>,
    /// What the merge / rebase / cherry-pick in progress is about (for the state bar).
    pub op_detail: Option<crate::gitbranch::OpDetail>,
    /// How many stashes the repository has (the badge of the 储藏 tab).
    pub stash_count: u32,
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub entries: Vec<StatusEntry>,
    pub truncated: bool,
}

fn kind_of(index: char, wt: char) -> &'static str {
    if index == 'R' || wt == 'R' || index == 'C' {
        "renamed"
    } else if wt == 'D' || (index == 'D' && wt == '.') {
        "deleted"
    } else if index == 'A' {
        "added"
    } else {
        "modified"
    }
}

/// `git status --porcelain=v2 --branch -z` into its header and entries.
pub fn parse_status(out: &str) -> GitStatus {
    let mut st = GitStatus::default();
    let mut it = out.split('\0');
    while let Some(rec) = it.next() {
        if rec.is_empty() {
            continue;
        }
        if let Some(h) = rec.strip_prefix("# ") {
            if let Some(v) = h.strip_prefix("branch.head ") {
                if v == "(detached)" {
                    st.detached = true;
                } else {
                    st.branch = Some(v.to_string());
                }
            } else if let Some(v) = h.strip_prefix("branch.oid ") {
                st.head = if v == "(initial)" { None } else { Some(v.chars().take(7).collect()) };
            } else if let Some(v) = h.strip_prefix("branch.upstream ") {
                st.upstream = Some(v.to_string());
            } else if let Some(v) = h.strip_prefix("branch.ab ") {
                let mut f = v.split_whitespace();
                st.ahead = f.next().and_then(|s| s.trim_start_matches('+').parse().ok()).unwrap_or(0);
                st.behind = f.next().and_then(|s| s.trim_start_matches('-').parse().ok()).unwrap_or(0);
            }
            continue;
        }
        let kind = rec.chars().next().unwrap_or(' ');
        match kind {
            '1' | '2' | 'u' => {
                let fixed = match kind {
                    '1' => 8,
                    '2' => 9,
                    _ => 10,
                };
                let f: Vec<&str> = rec.splitn(fixed + 1, ' ').collect();
                if f.len() <= fixed {
                    continue;
                }
                let xy: Vec<char> = f[1].chars().collect();
                let (x, y) = (xy.first().copied().unwrap_or('.'), xy.get(1).copied().unwrap_or('.'));
                let path = f[fixed].to_string();
                let (mode_head, mode_wt) = match kind {
                    'u' => (f[3].to_string(), f[6].to_string()),
                    _ => (f[3].to_string(), f[5].to_string()),
                };
                let mut e = StatusEntry { path, from: None, index: x.to_string(), worktree: y.to_string(), kind: kind_of(x, y), mode_head, mode_wt, score: None };
                if kind == '2' {
                    e.from = it.next().map(str::to_string);
                    e.score = f[8].get(1..).and_then(|s| s.parse().ok());
                    e.kind = "renamed";
                }
                if kind == 'u' {
                    e.kind = "conflicted";
                }
                st.entries.push(e);
            }
            '?' | '!' => {
                let path = rec[2..].to_string();
                let k = if kind == '?' { "untracked" } else { "ignored" };
                st.entries.push(StatusEntry { path, from: None, index: ".".into(), worktree: if kind == '?' { "?".into() } else { "!".into() }, kind: k, mode_head: String::new(), mode_wt: String::new(), score: None });
            }
            _ => {}
        }
        if st.entries.len() >= MAX_ENTRIES {
            st.truncated = true;
            break;
        }
    }
    st
}

pub(crate) fn operation_of(dir: &str) -> Option<String> {
    let gd = read(dir, &["rev-parse", "--absolute-git-dir"]).ok()?;
    let gd = PathBuf::from(gd.trim());
    if gd.join("rebase-apply/applying").exists() {
        // `git am` shares the directory of the old rebase backend
        Some("am".into())
    } else if gd.join("rebase-merge").exists() || gd.join("rebase-apply").exists() {
        // (before the merge: a rebase that makes merge commits again stops inside one, and it is the rebase that goes on or is aborted)
        Some("rebase".into())
    } else if gd.join("MERGE_HEAD").exists() {
        Some("merge".into())
    } else if gd.join("CHERRY_PICK_HEAD").exists() {
        Some("cherry-pick".into())
    } else if gd.join("REVERT_HEAD").exists() {
        Some("revert".into())
    } else {
        // several commits, between two of them (the user committed a stopped one by hand)
        let todo = std::fs::read_to_string(gd.join("sequencer/todo")).ok()?;
        Some(if todo.trim_start().starts_with("revert") { "revert".into() } else { "cherry-pick".into() })
    }
}

/// `b` names the same file as `a` in another spelling (`Foo.txt` and `foo.txt` on a disk that does not tell them apart).
fn same_file(dir: &str, a: &str, b: &str) -> bool {
    #[cfg(unix)]
    let real = |p: &str| {
        use std::os::unix::fs::MetadataExt;
        safe_rel(dir, p).ok().and_then(|p| std::fs::symlink_metadata(p).ok()).map(|m| (m.dev(), m.ino()))
    };
    #[cfg(not(unix))]
    let real = |p: &str| safe_rel(dir, p).ok().and_then(|p| std::fs::canonicalize(p).ok());
    a != b && a.to_lowercase() == b.to_lowercase() && real(a).is_some_and(|x| real(b) == Some(x))
}

/// Those of `paths` that HEAD has and the index has not: a staged deletion, `git rm --cached` or the old name of a staged rename. A file
/// that is still there under such a name is none of the index's business.
pub(crate) fn removed_from_index(dir: &str, paths: &[String]) -> Result<Vec<String>, String> {
    if paths.is_empty() || !has_head(dir) {
        return Ok(vec![]);
    }
    let out = read(dir, &["diff", "--cached", "--name-only", "--no-renames", "--diff-filter=D", "-z", "HEAD"])?;
    let gone: std::collections::HashSet<&str> = out.split('\0').collect();
    Ok(paths.iter().filter(|p| gone.contains(p.as_str())).cloned().collect())
}

/// A rebase that waits for the user in the middle (an `edit` or `break` line of the todo list): no conflict, nothing is left to do for git
/// until `rebase --continue`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StopInfo {
    /// `edit` or `break`.
    pub kind: String,
    /// The commit the rebase stopped at (HEAD): short hash and subject.
    pub short: String,
    pub subject: String,
}

/// Is the rebase in progress stopped for the user (and not on a conflict)? `edit` leaves the file `amend` behind, a conflict on the
/// same line does not.
pub fn rebase_stop(dir: &str) -> Option<StopInfo> {
    let gd = PathBuf::from(read(dir, &["rev-parse", "--absolute-git-dir"]).ok()?.trim());
    let rm = gd.join("rebase-merge");
    if !rm.is_dir() {
        return None;
    }
    let done = std::fs::read_to_string(rm.join("done")).ok()?;
    let last = done.lines().rev().find(|l| !l.trim().is_empty())?.trim().to_string();
    let word = last.split_whitespace().next().unwrap_or("");
    let kind = match word {
        "edit" | "e" if rm.join("amend").exists() => "edit",
        "break" | "b" => "break",
        _ => return None,
    };
    if !crate::gitbranch::unmerged_files(dir).is_empty() {
        return None;
    }
    let line = read(dir, &["log", "-1", "--format=%h %s", "HEAD"]).ok()?;
    let line = line.trim();
    let (short, subject) = line.split_once(' ').unwrap_or((line, ""));
    Some(StopInfo { kind: kind.into(), short: short.into(), subject: subject.into() })
}

/// Why `what` cannot be done while a merge, rebase or the like is in progress (`None`: nothing is in progress).
pub fn busy_refusal(dir: &str, what: &str) -> Option<String> {
    let op = operation_of(dir)?;
    let name = crate::gitlogops::op_name(&op);
    Some(match rebase_stop(dir) {
        Some(s) if op == "rebase" => trf!("变基停在 {} 等你修改，现在不能{what}：先在页顶的状态条里继续或中止变基", "The rebase is stopped at {} for you to edit, so you can't {what} now: continue or abort the rebase from the bar at the top first", s.short),
        _ => trf!("正在进行{name}，现在不能{what}：先在页顶的状态条里继续或中止它", "A {name} is in progress, so you can't {what} now: continue or abort it from the bar at the top first"),
    })
}

/// The state of the worktree: branch, upstream, what changed, who commits.
pub fn status(dir: &str, show_ignored: bool) -> Result<GitStatus, String> {
    if !Path::new(dir).is_dir() {
        return Err(trf!("目录不存在：{dir}", "Folder does not exist: {dir}"));
    }
    let out = exec(dir, &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"], &Opts { read: true, ..Default::default() })?;
    if !out.ok() {
        let t = out.text();
        return Err(if t.contains("not a git repository") { tr!("这个目录不是 git 仓库", "This folder is not a git repository").into() } else { t });
    }
    let mut st = parse_status(&out.out());
    if show_ignored {
        // ignored folders such as node_modules/ are one entry each
        let list = read(dir, &["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]).unwrap_or_default();
        for p in list.split('\0').filter(|p| !p.is_empty()).take(2000) {
            st.entries.push(StatusEntry { path: p.to_string(), from: None, index: ".".into(), worktree: "!".into(), kind: "ignored", mode_head: String::new(), mode_wt: String::new(), score: None });
        }
    }
    if st.head.is_some() {
        st.head_subject = read(dir, &["log", "-1", "--format=%s"]).ok().map(|s| s.trim().to_string());
    }
    if let Ok(cfg) = read(dir, &["config", "--get-regexp", "^user\\.(name|email)$"]) {
        for l in cfg.lines() {
            if let Some(v) = l.strip_prefix("user.name ") {
                st.user_name = Some(v.trim().to_string()).filter(|s| !s.is_empty());
            } else if let Some(v) = l.strip_prefix("user.email ") {
                st.user_email = Some(v.trim().to_string()).filter(|s| !s.is_empty());
            }
        }
    }
    st.stash_count = crate::gitstash::count(dir);
    st.operation = operation_of(dir);
    st.op_detail = st.operation.as_deref().and_then(|k| crate::gitbranch::op_detail(dir, k));
    Ok(st)
}

// ---------------------------------------------------------------------------------------------
// the two sides of a diff
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize)]
pub struct FileDiff {
    pub path: String,
    pub from: Option<String>,
    /// Binary, or not UTF-8 text: nothing to show line by line.
    pub binary: bool,
    pub too_large: bool,
    /// Why there is nothing to show (a symbolic link, a folder, binary ...).
    pub note: Option<String>,
    pub old_exists: bool,
    pub new_exists: bool,
    pub old_text: String,
    pub new_text: String,
    pub old_size: u64,
    pub new_size: u64,
    /// `none` (no line break at all), `lf`, `crlf` or `mixed`.
    pub eol_old: &'static str,
    pub eol_new: &'static str,
    /// The line endings really changed (not the autocrlf conversion).
    pub eol_changed: bool,
}

pub fn eol_of(text: &str) -> &'static str {
    let crlf = text.matches("\r\n").count();
    let lf = text.matches('\n').count() - crlf;
    match (lf, crlf) {
        (0, 0) => "none",
        (_, 0) => "lf",
        (0, _) => "crlf",
        _ => "mixed",
    }
}

pub(crate) fn looks_binary(b: &[u8]) -> bool {
    b.iter().take(8000).any(|&c| c == 0)
}

/// The blob `spec` (`HEAD:path`, `<rev>:path`) names (`None` when there is none).
pub(crate) fn blob_at(dir: &str, spec: &str) -> Result<Option<Vec<u8>>, String> {
    let size = exec(dir, &["cat-file", "-s", spec], &Opts { read: true, ..Default::default() })?;
    if !size.ok() {
        return Ok(None);
    }
    let n: u64 = size.out().trim().parse().unwrap_or(0);
    if n > MAX_DIFF_BYTES {
        return Err(format!("TOO_LARGE:{n}"));
    }
    let o = exec(dir, &["cat-file", "blob", spec], &Opts { read: true, ..Default::default() })?;
    Ok(if o.ok() { Some(o.stdout) } else { None })
}

/// HEAD's version of `path` (`None` when HEAD has none).
fn head_blob(dir: &str, path: &str) -> Result<Option<Vec<u8>>, String> {
    blob_at(dir, &format!("HEAD:{path}"))
}

/// One side of a diff read from a revision into `d` (`old`: which side).
fn rev_side(dir: &str, d: &mut FileDiff, spec: &str, old: bool) -> Result<Option<Vec<u8>>, String> {
    match blob_at(dir, spec) {
        Ok(Some(b)) => {
            if old {
                d.old_exists = true;
                d.old_size = b.len() as u64;
            } else {
                d.new_exists = true;
                d.new_size = b.len() as u64;
            }
            Ok(Some(b))
        }
        Ok(None) => Ok(None),
        Err(e) if e.starts_with("TOO_LARGE:") => {
            let n = e["TOO_LARGE:".len()..].parse().unwrap_or(0);
            if old {
                d.old_exists = true;
                d.old_size = n;
            } else {
                d.new_exists = true;
                d.new_size = n;
            }
            d.too_large = true;
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

/// Fill the texts of `d` from the two sides (binary, not UTF-8 and line endings decided here).
pub(crate) fn finish_texts(dir: &str, d: &mut FileDiff, old_bytes: Option<Vec<u8>>, new_bytes: Option<Vec<u8>>, autocrlf: bool) {
    if old_bytes.as_deref().is_some_and(looks_binary) || new_bytes.as_deref().is_some_and(looks_binary) {
        d.binary = true;
        return;
    }
    let old = old_bytes.map(String::from_utf8);
    let new = new_bytes.map(String::from_utf8);
    if matches!(old, Some(Err(_))) || matches!(new, Some(Err(_))) {
        d.binary = true;
        d.note = Some(tr!("不是 UTF-8 文本", "Not UTF-8 text").into());
        return;
    }
    d.old_text = old.and_then(Result::ok).unwrap_or_default();
    d.new_text = new.and_then(Result::ok).unwrap_or_default();
    d.eol_old = eol_of(&d.old_text);
    d.eol_new = eol_of(&d.new_text);
    if d.old_exists && d.new_exists && d.eol_old != d.eol_new && d.eol_old != "none" && d.eol_new != "none" {
        let converted = autocrlf && {
            let a = read(dir, &["config", "--get", "core.autocrlf"]).unwrap_or_default();
            matches!(a.trim(), "true" | "input") && d.eol_old == "lf" && d.eol_new == "crlf"
        };
        d.eol_changed = !converted;
    }
}

/// A revision as a plain argument: no option, no spaces, no `:` (it is put in front of `:path`).
pub fn plain_rev(r: &str) -> Result<&str, String> {
    let t = r.trim();
    if t.is_empty() || t.starts_with('-') || t.contains(':') || t.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(trf!("不是有效的分支或修订：{r}", "Not a valid branch or revision: {r}"));
    }
    Ok(t)
}

/// The two sides of one file between two revisions (`right` `None`: the worktree's file). Read only.
pub fn refs_diff(dir: &str, path: &str, from: Option<&str>, left: &str, right: Option<&str>) -> Result<FileDiff, String> {
    let abs = safe_rel(dir, path)?;
    let old_path = from.unwrap_or(path);
    safe_rel(dir, old_path)?;
    let left = plain_rev(left)?;
    let mut d = FileDiff { path: path.to_string(), from: from.map(str::to_string), eol_old: "none", eol_new: "none", ..Default::default() };
    let old_bytes = rev_side(dir, &mut d, &format!("{left}:{old_path}"), true)?;
    let new_bytes = match right {
        Some(r) => rev_side(dir, &mut d, &format!("{}:{path}", plain_rev(r)?), false)?,
        None => match std::fs::symlink_metadata(&abs) {
            Ok(m) if m.file_type().is_symlink() => {
                d.new_exists = true;
                d.note = Some(tr!("符号链接", "Symbolic link").into());
                None
            }
            Ok(m) if m.is_dir() => {
                d.new_exists = true;
                d.note = Some(tr!("文件夹（可能是另一个 git 仓库）", "Folder (possibly another git repository)").into());
                None
            }
            Ok(m) => {
                d.new_exists = true;
                d.new_size = m.len();
                if m.len() > MAX_DIFF_BYTES {
                    d.too_large = true;
                    None
                } else {
                    Some(std::fs::read(&abs).map_err(|e| trf!("无法读取 {path}：{e}", "Couldn't read {path}: {e}"))?)
                }
            }
            Err(_) => None,
        },
    };
    if d.note.is_some() || d.too_large {
        return Ok(d);
    }
    finish_texts(dir, &mut d, old_bytes, new_bytes, right.is_none());
    Ok(d)
}

/// Both sides of the diff of one file of the status: HEAD's version (of the old path for a rename) and the file in the worktree.
pub fn file_diff(dir: &str, path: &str, from: Option<&str>) -> Result<FileDiff, String> {
    let abs = safe_rel(dir, path)?;
    let old_path = from.unwrap_or(path);
    safe_rel(dir, old_path)?;
    let mut d = FileDiff { path: path.to_string(), from: from.map(str::to_string), eol_old: "none", eol_new: "none", ..Default::default() };
    // the worktree side
    let mut new_bytes: Option<Vec<u8>> = None;
    match std::fs::symlink_metadata(&abs) {
        Ok(m) if m.file_type().is_symlink() => {
            d.new_exists = true;
            d.note = Some(tr!("符号链接", "Symbolic link").into());
        }
        Ok(m) if m.is_dir() => {
            d.new_exists = true;
            d.note = Some(tr!("文件夹（可能是另一个 git 仓库）", "Folder (possibly another git repository)").into());
        }
        Ok(m) => {
            d.new_exists = true;
            d.new_size = m.len();
            if m.len() > MAX_DIFF_BYTES {
                d.too_large = true;
            } else {
                new_bytes = Some(std::fs::read(&abs).map_err(|e| trf!("无法读取 {path}：{e}", "Couldn't read {path}: {e}"))?);
            }
        }
        Err(_) => {}
    }
    // HEAD's side
    let mut old_bytes: Option<Vec<u8>> = None;
    match head_blob(dir, old_path) {
        Ok(Some(b)) => {
            d.old_exists = true;
            d.old_size = b.len() as u64;
            old_bytes = Some(b);
        }
        Ok(None) => {}
        Err(e) if e.starts_with("TOO_LARGE:") => {
            d.old_exists = true;
            d.too_large = true;
            d.old_size = e["TOO_LARGE:".len()..].parse().unwrap_or(0);
        }
        Err(e) => return Err(e),
    }
    if d.note.is_some() || d.too_large {
        return Ok(d);
    }
    finish_texts(dir, &mut d, old_bytes, new_bytes, true);
    Ok(d)
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WriteOutcome {
    /// `ok`, or `changed`: the file on the disk is not the one the edit started from, nothing was written.
    pub status: &'static str,
}

/// Save a file of the worktree (the editable side of the diff). `base`: the text the edit started from; a file that has another content
/// by now is left alone.
pub fn write_file(dir: &str, path: &str, content: &str, base: Option<&str>) -> Result<WriteOutcome, String> {
    let abs = safe_rel(dir, path)?;
    match std::fs::symlink_metadata(&abs) {
        Ok(m) if m.file_type().is_symlink() || m.is_dir() => return Err(trf!("{path} 不是普通文件，不能保存", "{path} isn't a regular file and can't be saved")),
        _ => {}
    }
    if let Some(b) = base
        && std::fs::read(&abs).ok().as_deref() != Some(b.as_bytes())
    {
        return Ok(WriteOutcome { status: "changed" });
    }
    if let Some(parent) = abs.parent() {
        std::fs::create_dir_all(parent).map_err(|e| trf!("无法保存 {path}：{e}", "Couldn't save {path}: {e}"))?;
    }
    std::fs::write(&abs, content.as_bytes()).map_err(|e| trf!("无法保存 {path}：{e}", "Couldn't save {path}: {e}"))?;
    Ok(WriteOutcome { status: "ok" })
}

// ---------------------------------------------------------------------------------------------
// rollback, delete, ignore, resolve
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct ChangeRef {
    pub path: String,
    #[serde(default)]
    pub from: Option<String>,
    /// The `kind` of the status entry.
    pub kind: String,
}

/// Send files to the Recycle Bin. Never a permanent delete: when the system cannot recycle, it asks and the answer decides.
#[cfg(windows)]
pub fn move_to_trash(paths: &[PathBuf]) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::{FO_DELETE, FOF_ALLOWUNDO, FOF_NOERRORUI, FOF_SILENT, FOF_WANTNUKEWARNING, SHFILEOPSTRUCTW, SHFileOperationW};
    if paths.is_empty() {
        return Ok(());
    }
    let mut from: Vec<u16> = Vec::new();
    for p in paths {
        let s = p.to_string_lossy().replace('/', "\\");
        from.extend(std::ffi::OsStr::new(&s).encode_wide());
        from.push(0);
    }
    from.push(0);
    let mut op: SHFILEOPSTRUCTW = unsafe { std::mem::zeroed() };
    op.wFunc = FO_DELETE;
    op.pFrom = from.as_ptr();
    op.fFlags = (FOF_ALLOWUNDO | FOF_NOERRORUI | FOF_SILENT | FOF_WANTNUKEWARNING) as u16;
    let rc = unsafe { SHFileOperationW(&mut op) };
    if rc != 0 || op.fAnyOperationsAborted != 0 {
        return Err(if op.fAnyOperationsAborted != 0 { tr!("已取消，没有删除", "Cancelled; nothing was deleted").to_string() } else { trf!("无法移到回收站（错误码 {rc:#x}）", "Couldn't move to the trash (error {rc:#x})") });
    }
    Ok(())
}

/// macOS: `NSFileManager.trashItemAtURL`, the Finder's own 「移到废纸篓」 (「放回原处」 works afterwards).
#[cfg(target_os = "macos")]
pub fn move_to_trash(paths: &[PathBuf]) -> Result<(), String> {
    use objc2_foundation::{NSFileManager, NSString, NSURL};
    let fm = NSFileManager::defaultManager();
    for p in paths {
        let url = NSURL::fileURLWithPath(&NSString::from_str(&p.to_string_lossy()));
        if let Err(e) = fm.trashItemAtURL_resultingItemURL_error(&url, None) {
            return Err(trf!("无法移到废纸篓：{}（{}）", "Couldn't move to the Trash: {} ({})", p.display(), e.localizedDescription()));
        }
    }
    Ok(())
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn move_to_trash(paths: &[PathBuf]) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }
    Err(tr!("这个系统没有可用的回收站，没有删除", "This system has no usable trash; nothing was deleted").into())
}

/// What `discard` would refuse, checked before anything is stopped or touched.
pub fn check_discard(dir: &str, items: &[ChangeRef]) -> Result<(), String> {
    for i in items {
        safe_rel(dir, &i.path)?;
        if let Some(f) = &i.from {
            safe_rel(dir, f)?;
        }
        if !matches!(i.kind.as_str(), "modified" | "deleted" | "conflicted" | "added" | "renamed") {
            return Err(trf!("这类文件不能丢弃：{}", "Files of this kind can't be rolled back: {}", i.kind));
        }
    }
    Ok(())
}

/// Roll the files back to HEAD (index and worktree). A new file only leaves the index (it stays in the worktree, untracked);
/// the new name of a rename goes to the Recycle Bin and the old file comes back. A file that left the index but is still on the disk
/// (`git rm --cached`) is tracked again and keeps its content.
pub fn discard(dir: &str, items: &[ChangeRef]) -> Result<usize, String> {
    check_discard(dir, items)?;
    let _g = dir_lock(dir);
    let _g = _g.lock().unwrap();
    let mut restore: Vec<String> = vec![];
    let mut unstage: Vec<String> = vec![];
    let mut trash: Vec<PathBuf> = vec![];
    // a rename of upper and lower case only: one file that gets its old name back
    let mut respell: Vec<(PathBuf, PathBuf)> = vec![];
    for i in items {
        match i.kind.as_str() {
            "modified" | "deleted" | "conflicted" => restore.push(i.path.clone()),
            "added" => unstage.push(i.path.clone()),
            "renamed" => {
                restore.push(i.from.clone().unwrap_or_else(|| i.path.clone()));
                if let Some(from) = &i.from {
                    unstage.push(i.path.clone());
                    let new = safe_rel(dir, &i.path)?;
                    let blob = |args: &[&str]| read(dir, args).ok().map(|s| s.trim().to_string());
                    if same_file(dir, from, &i.path) && blob(&["rev-parse", &format!("HEAD:{from}")]) == blob(&["hash-object", "--", &i.path]) {
                        respell.push((new, safe_rel(dir, from)?));
                    } else {
                        trash.push(new);
                    }
                }
            }
            other => return Err(trf!("这类文件不能丢弃：{other}", "Files of this kind can't be rolled back: {other}")),
        }
    }
    let removed = removed_from_index(dir, &restore)?;
    let renamed = |old: &String| items.iter().any(|i| i.from.as_ref() == Some(old) && same_file(dir, old, &i.path));
    let index_only: Vec<String> = removed.into_iter().filter(|p| safe_rel(dir, p).is_ok_and(|f| f.is_file()) && !renamed(p)).collect();
    restore.retain(|p| !index_only.contains(p));
    // (first what can be refused: the Recycle Bin)
    let trash: Vec<PathBuf> = trash.into_iter().filter(|p| p.exists()).collect();
    move_to_trash(&trash)?;
    if !unstage.is_empty() {
        write_ok(dir, &["rm", "--cached", "-q", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], Some(literal_nul(&unstage)))?;
    }
    for (new, old) in &respell {
        std::fs::rename(new, old).map_err(|e| trf!("无法重命名 {}：{e}", "Couldn't rename {}: {e}", new.display()))?;
    }
    if !restore.is_empty() {
        write_ok(dir, &["restore", "--source=HEAD", "--staged", "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"], Some(literal_nul(&restore)))?;
    }
    if !index_only.is_empty() {
        write_ok(dir, &["restore", "--source=HEAD", "--staged", "--pathspec-from-file=-", "--pathspec-file-nul"], Some(literal_nul(&index_only)))?;
    }
    Ok(items.len())
}

/// Untracked files (or folders) to the Recycle Bin. Anything git knows is refused.
pub fn delete_untracked(dir: &str, paths: &[String]) -> Result<usize, String> {
    let mut abs = vec![];
    for p in paths {
        abs.push(safe_rel(dir, p)?);
    }
    let _g = dir_lock(dir);
    let _g = _g.lock().unwrap();
    for p in paths {
        let spec = format!(":(literal){}", p.trim_end_matches('/'));
        let tracked = read(dir, &["ls-files", "-z", "--", &spec])?;
        if !tracked.trim_matches('\0').is_empty() {
            return Err(trf!("{p} 已被 git 跟踪，不能当作未跟踪的文件删除", "{p} is tracked by git and can't be deleted as an untracked file"));
        }
    }
    let abs: Vec<PathBuf> = abs.into_iter().filter(|p| p.exists()).collect();
    move_to_trash(&abs)?;
    Ok(abs.len())
}

/// A line of a .gitignore as git reads it: without the line break and the spaces at its end (`\ ` stays).
fn rule_of(line: &[u8]) -> &[u8] {
    let mut l = line;
    while let [head @ .., b'\r' | b'\n'] = l {
        l = head;
    }
    while let [head @ .., b' '] = l {
        if head.iter().rev().take_while(|&&b| b == b'\\').count() % 2 == 1 {
            break;
        }
        l = head;
    }
    l
}

/// Add `pattern` to the `.gitignore` of the worktree (once).
pub fn add_ignore(dir: &str, pattern: &str) -> Result<bool, String> {
    // (blanks belong to the rule, like for git; only the ones at the end do not, unless they are escaped)
    let pattern = std::str::from_utf8(rule_of(pattern.as_bytes())).unwrap_or(pattern);
    if pattern.trim().is_empty() || pattern.contains('\n') {
        return Err(tr!("规则不能为空，也不能有换行", "The rule can't be empty or contain line breaks").into());
    }
    let lock = dir_lock(dir);
    let _g = lock.lock().unwrap();
    let file = Path::new(dir).join(".gitignore");
    if std::fs::symlink_metadata(&file).is_ok_and(|m| m.file_type().is_symlink() || m.is_dir()) {
        return Err(tr!(".gitignore 不是普通文件，不能写入", ".gitignore isn't a regular file and can't be written").into());
    }
    // (bytes: the comments in it can be in any encoding)
    let mut text = match std::fs::read(&file) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
        Err(e) => return Err(trf!("无法读取 .gitignore：{e}", "Couldn't read .gitignore: {e}")),
    };
    if text.starts_with(&[0xff, 0xfe]) || text.starts_with(&[0xfe, 0xff]) {
        return Err(tr!(".gitignore 是 UTF-16 编码，git 读不懂它，里面的规则都没有生效。请先把它另存为 UTF-8，再添加", ".gitignore is in UTF-16, which git can't read, so none of its rules work. Save it as UTF-8 first, then add the rule").into());
    }
    if text.split(|&b| b == b'\n').any(|l| rule_of(l) == pattern.as_bytes()) {
        return Ok(false);
    }
    if !text.is_empty() && !text.ends_with(b"\n") {
        text.push(b'\n');
    }
    text.extend_from_slice(pattern.as_bytes());
    text.push(b'\n');
    std::fs::write(&file, text).map_err(|e| trf!("无法写入 .gitignore：{e}", "Couldn't write .gitignore: {e}"))?;
    Ok(true)
}

/// `git add` for files whose conflict the user settled by hand.
pub fn mark_resolved(dir: &str, paths: &[String]) -> Result<(), String> {
    for p in paths {
        safe_rel(dir, p)?;
    }
    let _g = dir_lock(dir);
    let _g = _g.lock().unwrap();
    write_ok(dir, &["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], Some(literal_nul(paths))).map(|_| ())
}

// ---------------------------------------------------------------------------------------------
// commit
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct CommitFile {
    pub path: String,
    #[serde(default)]
    pub from: Option<String>,
    /// A unified diff against HEAD's version: only these hunks are committed. Absent: the whole file.
    #[serde(default)]
    pub patch: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CommitRequest {
    pub message: String,
    #[serde(default)]
    pub amend: bool,
    #[serde(default)]
    pub no_verify: bool,
    #[serde(default)]
    pub push: bool,
    /// `--signoff`: a `Signed-off-by:` line.
    #[serde(default)]
    pub signoff: bool,
    pub files: Vec<CommitFile>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SyncResult {
    pub ok: bool,
    pub cancelled: bool,
    /// git wanted to ask for a login.
    pub auth: bool,
    pub output: String,
    /// `push -u` was used (there was no upstream).
    pub set_upstream: bool,
    /// Which command ran, for the notification (`git push -u origin x`).
    pub command: String,
    /// What a `fetch` changed among the remote branches.
    pub fetched: Option<FetchStats>,
}

/// The remote branches a fetch added, moved and removed.
#[derive(Debug, Clone, Default, Serialize)]
pub struct FetchStats {
    pub new: u32,
    pub updated: u32,
    pub deleted: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct CommitOutcome {
    /// `ok` or `hook_failed` (nothing was committed; `output` is what the hook printed).
    pub status: &'static str,
    pub hash: Option<String>,
    pub subject: String,
    pub output: String,
    pub push: Option<SyncResult>,
}

fn hook_exists(dir: &str) -> bool {
    ["pre-commit", "commit-msg", "prepare-commit-msg"].iter().any(|h| {
        read(dir, &["rev-parse", "--git-path", &format!("hooks/{h}")]).ok().is_some_and(|p| {
            let p = PathBuf::from(p.trim());
            let p = if p.is_absolute() { p } else { Path::new(dir).join(p) };
            p.is_file()
        })
    })
}

pub(crate) fn has_head(dir: &str) -> bool {
    read(dir, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).is_ok()
}

pub fn identity_ok(dir: &str) -> Result<(), String> {
    let name = read(dir, &["config", "user.name"]).unwrap_or_default();
    let email = read(dir, &["config", "user.email"]).unwrap_or_default();
    if name.trim().is_empty() || email.trim().is_empty() {
        return Err(tr!("还没有配置提交者身份（user.name / user.email）。请在终端里执行：\ngit config --global user.name \"你的名字\"\ngit config --global user.email \"you@example.com\"", "No committer identity configured (user.name / user.email). Run this in a terminal:\ngit config --global user.name \"Your Name\"\ngit config --global user.email \"you@example.com\"").into());
    }
    Ok(())
}

pub fn is_auth_error(text: &str) -> bool {
    let t = text.to_lowercase();
    ["terminal prompts disabled", "authentication failed", "could not read username", "could not read password", "permission denied (publickey", "host key verification failed", "invalid username or password", "logon failed", "gcm_interactive", "support for password authentication was removed", "http 401", "403 forbidden"]
        .iter()
        .any(|p| t.contains(p))
}

/// The index as the checkboxes say (a merge in progress keeps its own), then `git commit`.
fn stage_and_commit(dir: &str, req: &CommitRequest, head: bool, resets: bool, removed: &[String], whole: &[String], forced: &[String]) -> Result<Output, String> {
    if resets {
        if head {
            write_ok(dir, &["reset", "-q"], None)?;
        } else {
            write_ok(dir, &["read-tree", "--empty"], None)?;
        }
    }
    for f in &req.files {
        if let Some(p) = &f.patch {
            let o = exec(dir, &["apply", "--cached", "--whitespace=nowarn", "-"], &Opts { stdin: Some(p.clone().into_bytes()), ..Default::default() })?;
            if !o.ok() {
                return Err(trf!("无法暂存 {} 里勾选的块（文件可能在选择之后又更改了）：\n{}", "Couldn't stage the checked hunks of {} (the file may have changed since):\n{}", f.path, o.text()));
            }
        }
    }
    // (the removals first: `git add` would take `foo.txt` for the `Foo.txt` that is still in the index)
    for (args, paths) in [(["rm", "--cached", "-q", "--ignore-unmatch"].as_slice(), removed), (&["add", "-A"], whole), (&["add", "-A", "-f"], forced)] {
        if !paths.is_empty() {
            write_ok(dir, &[args, &["--pathspec-from-file=-", "--pathspec-file-nul"]].concat(), Some(literal_nul(paths)))?;
        }
    }
    let mut args = vec!["commit", "-F", "-"];
    if req.amend {
        args.push("--amend");
    }
    if req.no_verify {
        args.push("--no-verify");
    }
    if req.signoff {
        args.push("--signoff");
    }
    exec(dir, &args, &Opts { stdin: Some(req.message.clone().into_bytes()), ..Default::default() })
}

/// Commit the checked files: the index is set to HEAD, the whole files are added and the hunks applied, then `git commit`.
pub fn commit(dir: &str, req: &CommitRequest, op: Option<Arc<Op>>, progress: Option<Progress>) -> Result<CommitOutcome, String> {
    if req.message.trim().is_empty() {
        return Err(tr!("请填写提交消息", "Enter a commit message").into());
    }
    identity_ok(dir)?;
    let operation = operation_of(dir);
    let stopped = operation.as_deref() == Some("rebase") && rebase_stop(dir).is_some();
    if matches!(operation.as_deref(), Some("rebase") | Some("cherry-pick") | Some("revert") | Some("am")) && !stopped {
        return Err(tr!("正在进行变基 / 优选 / 还原 / 应用补丁，请先在页顶的状态条里继续或中止它", "A rebase / cherry-pick / revert / patch application is in progress; continue or abort it from the bar at the top first").into());
    }
    if req.files.is_empty() && !req.amend && operation.is_none() || req.files.is_empty() && !req.amend && stopped {
        return Err(tr!("没有选中要提交的更改", "No changes selected to commit").into());
    }
    for f in &req.files {
        safe_rel(dir, &f.path)?;
        if let Some(o) = &f.from {
            safe_rel(dir, o)?;
        }
        if f.patch.is_some() {
            crate::gitpatch::check_blocks(dir, &f.path)?;
        }
    }
    let lock = dir_lock(dir);
    let _g = lock.lock().unwrap();
    let head = has_head(dir);
    if operation.is_none() || stopped {
        // (a stash applied with conflicts: setting the index to HEAD would forget them and leave the markers in the files)
        let open = crate::gitbranch::unmerged_files(dir);
        if !open.is_empty() {
            return Err(trf!("还有 {} 个文件有冲突没有解决，现在不能提交：{}。先在更改列表里解决它们", "{} files still have unresolved conflicts, so you can't commit now: {}. Resolve them in the changes list first", open.len(), open.iter().take(3).map(String::as_str).collect::<Vec<_>>().join(tr!("、", ", "))));
        }
    }
    let named: Vec<String> = req.files.iter().filter(|f| f.patch.is_none()).flat_map(|f| std::iter::once(f.path.clone()).chain(f.from.clone())).collect();
    // what left the index leaves the commit too, also when a file of that name is on the disk
    let removed = removed_from_index(dir, &named)?;
    // new files that are staged were added on purpose, also ignored ones
    let staged = if head { read(dir, &["diff", "--cached", "--name-only", "--no-renames", "--diff-filter=A", "-z", "HEAD"])? } else { read(dir, &["ls-files", "-z"])? };
    let (forced, whole): (Vec<String>, Vec<String>) = named.into_iter().filter(|p| !removed.contains(p)).partition(|p| staged.split('\0').any(|s| s == p));
    // Unticked changes go back to the worktree, where they still are. Not so two that are nowhere but in the index: a file that is not to
    // be tracked any more and is still there would be a modified one (and get committed the next time), a new file that is ignored would
    // be gone from the list. They are made again after the commit.
    let resets = operation.is_none() || stopped;
    let (mut out_again, mut in_again) = (vec![], vec![]);
    if resets && head {
        out_again = crate::gitbranch::removed_on_disk(dir)?;
        out_again.retain(|p| !removed.contains(p));
        let ignored = read(dir, &["ls-files", "-z", "--cached", "--ignored", "--exclude-standard"])?;
        in_again = staged.split('\0').filter(|p| !p.is_empty() && !forced.iter().any(|f| f == p)).map(str::to_string).collect::<Vec<_>>();
        in_again.retain(|p| ignored.split('\0').any(|i| i == p) || out_again.iter().any(|o| same_file(dir, o, p)));
    }
    let r = stage_and_commit(dir, req, head, resets, &removed, &whole, &forced);
    for (args, paths) in [(["rm", "--cached", "-q", "--ignore-unmatch"].as_slice(), &out_again), (&["add", "-f"], &in_again)] {
        if !paths.is_empty() {
            let _ = write_ok(dir, &[args, &["--pathspec-from-file=-", "--pathspec-file-nul"]].concat(), Some(literal_nul(paths)));
        }
    }
    let o = r?;
    let text = o.text();
    if !o.ok() {
        let low = text.to_lowercase();
        if low.contains("nothing to commit") || low.contains("no changes added to commit") || low.contains("nothing added to commit") {
            return Err(tr!("没有可提交的更改", "Nothing to commit").into());
        }
        if low.contains("author identity unknown") || low.contains("empty ident name") {
            return Err(trf!("还没有配置提交者身份（user.name / user.email）\n{text}", "No committer identity configured (user.name / user.email)\n{text}"));
        }
        if !req.no_verify && hook_exists(dir) {
            return Ok(CommitOutcome { status: "hook_failed", hash: None, subject: req.message.lines().next().unwrap_or("").to_string(), output: text, push: None });
        }
        return Err(text);
    }
    let hash = read(dir, &["rev-parse", "HEAD"]).ok().map(|s| s.trim().to_string());
    let subject = req.message.lines().next().unwrap_or("").trim().to_string();
    drop(_g);
    let push = if req.push { Some(sync(dir, "push", op, progress)?) } else { None };
    Ok(CommitOutcome { status: "ok", hash, subject, output: text, push })
}

/// The last commit: for the amend checkbox and the empty state.
#[derive(Debug, Clone, Serialize)]
pub struct LastCommit {
    pub hash: String,
    pub subject: String,
    pub message: String,
    pub author: String,
    pub time: i64,
    /// Some remote-tracking branch contains it: amending it needs a forced push.
    pub pushed: bool,
}

pub fn last_commit(dir: &str) -> Result<Option<LastCommit>, String> {
    if !has_head(dir) {
        return Ok(None);
    }
    let out = read(dir, &["log", "-1", "--format=%H%x1f%an%x1f%at%x1f%s%x1f%B"])?;
    let mut f = out.splitn(5, '\u{1f}');
    let hash = f.next().unwrap_or("").trim().to_string();
    let author = f.next().unwrap_or("").to_string();
    let time = f.next().unwrap_or("").trim().parse().unwrap_or(0);
    let subject = f.next().unwrap_or("").to_string();
    let message = f.next().unwrap_or("").trim_end().to_string();
    let pushed = read(dir, &["branch", "-r", "--contains", "HEAD"]).map(|s| s.lines().any(|l| !l.trim().is_empty() && !l.contains("->"))).unwrap_or(false);
    Ok(Some(LastCommit { hash, subject, message, author, time, pushed }))
}

// ---------------------------------------------------------------------------------------------
// fetch / push / update
// ---------------------------------------------------------------------------------------------

fn sync_result(o: &Output, command: &str, set_upstream: bool) -> SyncResult {
    let text = o.text();
    SyncResult { ok: o.ok(), cancelled: o.cancelled, auth: !o.ok() && is_auth_error(&text), output: text, set_upstream, command: command.to_string(), fetched: None }
}

/// `refs/remotes/*` with the commit each points at.
fn remote_refs(dir: &str) -> HashMap<String, String> {
    read(dir, &["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes"])
        .unwrap_or_default()
        .lines()
        .filter_map(|l| l.split_once(' '))
        .filter(|(n, _)| !n.ends_with("/HEAD"))
        .map(|(n, h)| (n.to_string(), h.to_string()))
        .collect()
}

pub fn fetch_stats(before: &HashMap<String, String>, after: &HashMap<String, String>) -> FetchStats {
    let mut st = FetchStats::default();
    for (n, h) in after {
        match before.get(n) {
            None => st.new += 1,
            Some(b) if b != h => st.updated += 1,
            _ => {}
        }
    }
    st.deleted = before.keys().filter(|n| !after.contains_key(*n)).count() as u32;
    st
}

/// `fetch` (all remotes, pruned), `push` (`-u origin <branch>` when there is no upstream) or `update` (`pull --ff-only`).
pub fn sync(dir: &str, kind: &str, op: Option<Arc<Op>>, progress: Option<Progress>) -> Result<SyncResult, String> {
    let opts = Opts { op, progress, network: true, ..Default::default() };
    match kind {
        "fetch" => {
            let before = remote_refs(dir);
            let o = exec(dir, &["fetch", "--all", "--prune", "--progress"], &opts)?;
            let mut r = sync_result(&o, "git fetch --all --prune", false);
            if o.ok() {
                r.fetched = Some(fetch_stats(&before, &remote_refs(dir)));
            }
            Ok(r)
        }
        "update" => {
            if let Some(why) = busy_refusal(dir, tr!("更新", "update")) {
                return Err(why);
            }
            let fetched = match crate::gitbranch::pull_fetch(dir, "ff", &opts)? {
                Ok(f) => f,
                Err(o) => return Ok(sync_result(&o, "git pull --ff-only", false)),
            };
            let _g = dir_lock(dir);
            let _g = _g.lock().unwrap();
            Ok(sync_result(&crate::gitbranch::pull_integrate(dir, "ff", fetched)?, "git pull --ff-only", false))
        }
        "push" => {
            if let Some(why) = busy_refusal(dir, tr!("推送", "push")) {
                return Err(why);
            }
            let branch = read(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).ok_or(tr!("现在不在任何分支上（detached HEAD），不能推送", "Not on any branch (detached HEAD); can't push"))?;
            let has_upstream = read(dir, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).is_ok();
            if has_upstream {
                let o = exec(dir, &["push", "--progress"], &opts)?;
                return Ok(sync_result(&o, "git push", false));
            }
            let remotes: Vec<String> = read(dir, &["remote"])?.lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect();
            let remote = if remotes.iter().any(|r| r == "origin") { "origin".to_string() } else if remotes.len() == 1 { remotes[0].clone() } else { String::new() };
            if remote.is_empty() {
                return Err(if remotes.is_empty() { tr!("这个仓库没有配置远程仓库，不能推送", "This repository has no remote; can't push").into() } else { tr!("没有名为 origin 的远程仓库，也不止一个远程仓库：请先在终端里设置上游分支", "There's no remote named origin and more than one remote: set the upstream in a terminal first").to_string() });
            }
            let o = exec(dir, &["push", "--progress", "-u", &remote, &branch], &opts)?;
            Ok(sync_result(&o, &format!("git push -u {remote} {branch}"), true))
        }
        other => Err(trf!("未知的同步方式：{other}", "Unknown sync method: {other}")),
    }
}

// ---------------------------------------------------------------------------------------------
// watching the worktree
// ---------------------------------------------------------------------------------------------

/// Directories whose events are never interesting (builds, dependencies, caches).
pub const IGNORED_DIRS: &[&str] = &["node_modules", "target", "dist", "build", ".next", ".nuxt", ".venv", "venv", "__pycache__", ".gradle", ".idea", ".vs", ".cache", ".turbo", "coverage", ".pytest_cache", ".mypy_cache"];

/// Does a change at `path` matter to the status? Inside `.git` only the index, HEAD, the merge markers and the refs do.
pub fn relevant_event(root: &Path, git_dirs: &[PathBuf], path: &Path) -> bool {
    let name = path.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    if name.ends_with(".lock") || name.ends_with(".tmp") || name.ends_with('~') || name.ends_with(".swp") {
        return false;
    }
    let norm = |p: &Path| norm_path(&p.to_string_lossy());
    let n = norm(path);
    for gd in git_dirs {
        let g = norm(gd);
        if let Some(rest) = n.strip_prefix(&format!("{g}/")) {
            return rest.eq_ignore_ascii_case("index")
                || rest.eq_ignore_ascii_case("head")
                || rest.eq_ignore_ascii_case("merge_head")
                || rest.eq_ignore_ascii_case("cherry_pick_head")
                || rest.eq_ignore_ascii_case("revert_head")
                || rest.starts_with("refs/")
                || rest == "packed-refs"
                || rest.starts_with("rebase-");
        }
        if n == g {
            return false;
        }
    }
    let r = norm(root);
    let rel = n.strip_prefix(&format!("{r}/")).unwrap_or(&n);
    !rel.split('/').any(|c| c.eq_ignore_ascii_case(".git") || IGNORED_DIRS.iter().any(|d| c.eq_ignore_ascii_case(d)))
}

pub struct Watch {
    _watcher: notify_fs::RecommendedWatcher,
    stop: Arc<AtomicBool>,
}

impl Drop for Watch {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

/// Watch the worktree; `on_change` is called once after changes calm down for `quiet_ms`.
pub fn watch(dir: &str, quiet_ms: u64, on_change: impl Fn() + Send + 'static) -> Result<Watch, String> {
    use notify_fs::{RecursiveMode, Watcher};
    let root = PathBuf::from(dir);
    let gd = read(dir, &["rev-parse", "--absolute-git-dir"]).map(|s| PathBuf::from(s.trim())).map_err(|e| trf!("无法监听：{e}", "Couldn't watch: {e}"))?;
    let common = read(dir, &["rev-parse", "--path-format=absolute", "--git-common-dir"]).map(|s| PathBuf::from(s.trim())).unwrap_or_else(|_| gd.clone());
    let git_dirs = vec![gd.clone(), common.clone()];
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    let (r2, g2) = (root.clone(), git_dirs.clone());
    let mut watcher = notify_fs::recommended_watcher(move |res: notify_fs::Result<notify_fs::Event>| {
        if let Ok(ev) = res
            && !matches!(ev.kind, notify_fs::EventKind::Access(_))
            && ev.paths.iter().any(|p| relevant_event(&r2, &g2, p))
        {
            let _ = tx.send(());
        }
    })
    .map_err(|e| trf!("无法监听文件变化：{e}", "Couldn't watch for file changes: {e}"))?;
    watcher.watch(&root, RecursiveMode::Recursive).map_err(|e| trf!("无法监听文件变化：{e}", "Couldn't watch for file changes: {e}"))?;
    let inside = |p: &Path| norm_path(&p.to_string_lossy()).starts_with(&format!("{}/", norm_path(&root.to_string_lossy())));
    if !inside(&gd) {
        let _ = watcher.watch(&gd, RecursiveMode::NonRecursive);
    }
    if !inside(&common) {
        let _ = watcher.watch(&common.join("refs"), RecursiveMode::Recursive);
        let _ = watcher.watch(&common, RecursiveMode::NonRecursive);
    }
    let stop = Arc::new(AtomicBool::new(false));
    let stop2 = stop.clone();
    std::thread::spawn(move || {
        let mut pending: Option<Instant> = None;
        while !stop2.load(Ordering::SeqCst) {
            match rx.recv_timeout(std::time::Duration::from_millis(60)) {
                Ok(()) => pending = Some(Instant::now()),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(_) => break,
            }
            // a burst of events is one change: wait until it has been quiet
            while rx.try_recv().is_ok() {
                pending = Some(Instant::now());
            }
            if let Some(t) = pending
                && t.elapsed().as_millis() as u64 >= quiet_ms
            {
                pending = None;
                on_change();
            }
        }
    });
    Ok(Watch { _watcher: watcher, stop })
}

// ---------------------------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn g(dir: &Path, args: &[&str]) -> bool {
        git::git_command()
            .arg("-C")
            .arg(dir)
            .args(["-c", "user.name=Tester", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
            .args(args)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
    }

    fn d(dir: &Path) -> String {
        dir.to_string_lossy().into_owned()
    }

    fn repo() -> Option<tempfile::TempDir> {
        let t = tempfile::tempdir().unwrap();
        if !g(t.path(), &["init", "-q", "-b", "main"]) {
            return None;
        }
        // an identity of its own: the machine's (global) one may not exist
        assert!(g(t.path(), &["config", "user.name", "Tester"]));
        assert!(g(t.path(), &["config", "user.email", "t@example.com"]));
        assert!(g(t.path(), &["config", "core.autocrlf", "false"]));
        assert!(g(t.path(), &["config", "commit.gpgsign", "false"]));
        Some(t)
    }

    fn commit_all(dir: &Path, msg: &str) {
        assert!(g(dir, &["add", "-A"]));
        assert!(g(dir, &["commit", "-q", "-m", msg]));
    }

    fn files(paths: &[&str]) -> Vec<CommitFile> {
        paths.iter().map(|p| CommitFile { path: p.to_string(), from: None, patch: None }).collect()
    }

    fn req(msg: &str, f: Vec<CommitFile>) -> CommitRequest {
        CommitRequest { message: msg.into(), amend: false, no_verify: false, push: false, signoff: false, files: f }
    }

    fn head_files(dir: &Path) -> Vec<String> {
        let o = git::git_command().arg("-C").arg(dir).args(["show", "--name-only", "--format=", "HEAD"]).output().unwrap();
        String::from_utf8_lossy(&o.stdout).lines().map(str::to_string).collect()
    }

    #[test]
    fn parses_status_v2_with_renames_untracked_and_conflicts() {
        let s = "# branch.oid 1234567890abcdef\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\0\
1 .M N... 100644 100644 100644 aaa bbb src/a.rs\0\
1 A. N... 000000 100644 100644 000 bbb new file.txt\0\
2 R. N... 100644 100644 100644 aaa bbb R87 new.txt\0old.txt\0\
u UU N... 100644 100644 100644 100644 a b c both.txt\0\
1 D. N... 100644 000000 000000 aaa 000 gone.txt\0\
? 文档/新.md\0! target/\0";
        let st = parse_status(s);
        assert_eq!((st.branch.as_deref(), st.upstream.as_deref(), st.ahead, st.behind), (Some("main"), Some("origin/main"), 2, 1));
        assert_eq!(st.head.as_deref(), Some("1234567"));
        let by = |p: &str| st.entries.iter().find(|e| e.path == p).unwrap_or_else(|| panic!("{p}"));
        assert_eq!((by("src/a.rs").kind, by("src/a.rs").index.as_str(), by("src/a.rs").worktree.as_str()), ("modified", ".", "M"));
        assert_eq!(by("new file.txt").kind, "added");
        let r = by("new.txt");
        assert_eq!((r.kind, r.from.as_deref(), r.score), ("renamed", Some("old.txt"), Some(87)));
        assert_eq!(by("both.txt").kind, "conflicted");
        assert_eq!(by("gone.txt").kind, "deleted");
        assert_eq!(by("文档/新.md").kind, "untracked");
        assert_eq!(by("target/").kind, "ignored");
        let init = parse_status("# branch.oid (initial)\0# branch.head main\0");
        assert!(init.head.is_none() && init.branch.as_deref() == Some("main"));
        assert!(parse_status("# branch.head (detached)\0").detached);
    }

    #[test]
    fn safe_paths_stay_inside_the_worktree() {
        assert!(safe_rel("C:/w", "a/b.txt").is_ok());
        assert!(safe_rel("C:/w", "文档/说明 1.md").is_ok());
        for bad in ["../x", "a/../../x", "/etc/passwd", ".git/config", "a/.GIT/x", ""] {
            assert!(safe_rel("C:/w", bad).is_err(), "{bad}");
        }
        #[cfg(windows)]
        assert!(safe_rel("C:/w", "C:/x").is_err(), "C:/x");
    }

    #[test]
    fn relevant_events_skip_heavy_directories_and_git_internals() {
        let root = Path::new("C:/w/app");
        let gd = vec![PathBuf::from("C:/w/app/.git")];
        let ok = |p: &str| relevant_event(root, &gd, Path::new(p));
        assert!(ok("C:/w/app/src/main.rs"));
        assert!(ok("C:/w/app/.git/index"));
        assert!(ok("C:/w/app/.git/refs/heads/main"));
        assert!(ok("C:/w/app/.git/HEAD"));
        assert!(!ok("C:/w/app/.git/objects/ab/cdef"));
        assert!(!ok("C:/w/app/.git/index.lock"));
        assert!(!ok("C:/w/app/node_modules/x/y.js"));
        assert!(!ok("C:/w/app/web/node_modules/x/y.js"));
        assert!(!ok("C:/w/app/target/debug/a.exe"));
        assert!(!ok("C:/w/app/src/.main.rs.swp"));
    }

    #[test]
    fn auth_errors_are_recognised() {
        assert!(is_auth_error("fatal: could not read Username for 'https://github.com': terminal prompts disabled"));
        assert!(is_auth_error("git@github.com: Permission denied (publickey)."));
        assert!(!is_auth_error("error: failed to push some refs (non-fast-forward)"));
    }

    #[test]
    fn eol_kinds() {
        assert_eq!(eol_of("a"), "none");
        assert_eq!(eol_of("a\nb\n"), "lf");
        assert_eq!(eol_of("a\r\nb\r\n"), "crlf");
        assert_eq!(eol_of("a\r\nb\n"), "mixed");
    }

    #[test]
    fn status_shows_changes_of_every_kind_and_the_header() {
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join("a.txt"), "a\n").unwrap();
        std::fs::write(p.join("b.txt"), "b\n").unwrap();
        std::fs::write(p.join("c.txt"), "c1\nc2\nc3\nc4\n").unwrap();
        commit_all(p, "init");
        std::fs::write(p.join("a.txt"), "a changed\n").unwrap();
        std::fs::remove_file(p.join("b.txt")).unwrap();
        std::fs::write(p.join("new.txt"), "n\n").unwrap();
        assert!(g(p, &["mv", "c.txt", "cc.txt"]));
        std::fs::create_dir(p.join("文档")).unwrap();
        std::fs::write(p.join("文档").join("说明 一.md"), "你好\n").unwrap();
        let st = status(&d(p), false).unwrap();
        assert_eq!(st.branch.as_deref(), Some("main"));
        assert_eq!(st.head_subject.as_deref(), Some("init"));
        assert_eq!(st.user_name.as_deref(), Some("Tester"));
        assert!(st.operation.is_none());
        let kinds: Vec<(&str, &str)> = st.entries.iter().map(|e| (e.path.as_str(), e.kind)).collect();
        for want in [("a.txt", "modified"), ("b.txt", "deleted"), ("new.txt", "untracked"), ("cc.txt", "renamed"), ("文档/说明 一.md", "untracked")] {
            assert!(kinds.contains(&want), "{want:?} in {kinds:?}");
        }
        assert_eq!(st.entries.iter().find(|e| e.path == "cc.txt").unwrap().from.as_deref(), Some("c.txt"));
        let clean = repo().unwrap();
        let st = status(&d(clean.path()), false).unwrap();
        assert!(st.entries.is_empty() && st.head.is_none() && st.branch.as_deref() == Some("main"));
        assert!(status(&d(&t.path().join("nope")), false).is_err());
    }

    #[test]
    fn status_lists_ignored_folders_only_when_asked() {
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join(".gitignore"), "node_modules/\n").unwrap();
        std::fs::create_dir_all(p.join("node_modules/x")).unwrap();
        std::fs::write(p.join("node_modules/x/i.js"), "1").unwrap();
        commit_all(p, "init");
        assert!(status(&d(p), false).unwrap().entries.is_empty());
        let st = status(&d(p), true).unwrap();
        assert_eq!(st.entries.iter().map(|e| (e.path.as_str(), e.kind)).collect::<Vec<_>>(), [("node_modules/", "ignored")]);
    }

    #[test]
    fn file_diff_gives_both_sides_and_flags_special_files() {
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(p.join("bin.dat"), [0u8, 1, 2, 0]).unwrap();
        std::fs::write(p.join("crlf.txt"), "a\nb\n").unwrap();
        commit_all(p, "init");
        std::fs::write(p.join("a.txt"), "one\n2\nthree\n").unwrap();
        std::fs::write(p.join("bin.dat"), [9u8, 0, 0]).unwrap();
        std::fs::write(p.join("crlf.txt"), "a\r\nb\r\n").unwrap();
        std::fs::write(p.join("fresh.txt"), "new\n").unwrap();
        let a = file_diff(&d(p), "a.txt", None).unwrap();
        assert_eq!((a.old_text.as_str(), a.new_text.as_str()), ("one\ntwo\n", "one\n2\nthree\n"));
        assert!(a.old_exists && a.new_exists && !a.binary && !a.eol_changed);
        assert!(file_diff(&d(p), "bin.dat", None).unwrap().binary);
        let c = file_diff(&d(p), "crlf.txt", None).unwrap();
        assert_eq!((c.eol_old, c.eol_new, c.eol_changed), ("lf", "crlf", true));
        let f = file_diff(&d(p), "fresh.txt", None).unwrap();
        assert!(!f.old_exists && f.new_exists && f.old_text.is_empty());
        std::fs::remove_file(p.join("a.txt")).unwrap();
        let gone = file_diff(&d(p), "a.txt", None).unwrap();
        assert!(gone.old_exists && !gone.new_exists);
        // too large
        std::fs::write(p.join("big.txt"), "x".repeat(MAX_DIFF_BYTES as usize + 10)).unwrap();
        assert!(file_diff(&d(p), "big.txt", None).unwrap().too_large);
        // not UTF-8
        std::fs::write(p.join("latin.txt"), [0x66u8, 0xe9, 0x0a]).unwrap();
        let l = file_diff(&d(p), "latin.txt", None).unwrap();
        assert!(l.binary && l.note.is_some());
        assert!(file_diff(&d(p), "../x", None).is_err());
    }

    #[test]
    fn autocrlf_conversion_is_not_reported_as_an_eol_change() {
        let Some(t) = repo() else { return };
        let p = t.path();
        assert!(g(p, &["config", "core.autocrlf", "true"]));
        std::fs::write(p.join("x.txt"), "a\nb\n").unwrap();
        assert!(g(p, &["add", "x.txt"]));
        assert!(g(p, &["commit", "-q", "-m", "x"]));
        std::fs::write(p.join("x.txt"), "a\r\nb\r\nc\r\n").unwrap();
        let x = file_diff(&d(p), "x.txt", None).unwrap();
        assert_eq!((x.eol_old, x.eol_new, x.eol_changed), ("lf", "crlf", false));
    }

    #[test]
    fn write_file_saves_and_refuses_outside_paths() {
        let Some(t) = repo() else { return };
        let p = t.path();
        write_file(&d(p), "sub/new.txt", "hi\r\nthere", None).unwrap();
        assert_eq!(std::fs::read(p.join("sub/new.txt")).unwrap(), b"hi\r\nthere");
        assert!(write_file(&d(p), "../escape.txt", "x", None).is_err());
        assert!(write_file(&d(p), ".git/hooks/x", "x", None).is_err());
    }

    #[test]
    fn write_file_leaves_a_file_alone_that_changed_since_the_edit_started() {
        let Some(t) = repo() else { return };
        let p = t.path();
        let dir = d(p);
        std::fs::write(p.join("a.txt"), "one\r\n").unwrap();
        assert_eq!(write_file(&dir, "a.txt", "two\r\n", Some("one\r\n")).unwrap().status, "ok");
        // another program saved in the meantime (also: only the line ending, or the file is gone)
        for other in [Some("theirs\r\n"), Some("two\n"), None] {
            match other {
                Some(o) => std::fs::write(p.join("a.txt"), o).unwrap(),
                None => std::fs::remove_file(p.join("a.txt")).unwrap(),
            }
            assert_eq!(write_file(&dir, "a.txt", "mine\r\n", Some("two\r\n")).unwrap().status, "changed");
            assert_eq!(std::fs::read_to_string(p.join("a.txt")).ok().as_deref(), other);
        }
    }

    fn git_out(dir: &Path, args: &[&str]) -> String {
        String::from_utf8_lossy(&git::git_command().arg("-C").arg(dir).args(args).output().unwrap().stdout).trim().to_string()
    }

    /// What the changes list sends for everything in the status.
    fn ticked(dir: &Path) -> Vec<CommitFile> {
        status(&d(dir), false).unwrap().entries.into_iter().map(|e| CommitFile { path: e.path, from: e.from, patch: None }).collect()
    }

    fn all_items(dir: &Path) -> Vec<ChangeRef> {
        status(&d(dir), false).unwrap().entries.into_iter().map(|e| ChangeRef { path: e.path, from: e.from, kind: e.kind.into() }).collect()
    }

    /// `.env` is committed, has local content and was taken out of the index with `git rm --cached` (and is ignored from now on, or not).
    fn untracked_env(ignored: bool) -> Option<tempfile::TempDir> {
        let t = repo()?;
        let p = t.path();
        std::fs::write(p.join(".env"), "KEY=\n").unwrap();
        commit_all(p, "init");
        std::fs::write(p.join(".env"), "KEY=local\n").unwrap();
        assert!(g(p, &["rm", "-q", "--cached", ".env"]));
        if ignored {
            std::fs::write(p.join(".gitignore"), ".env\n").unwrap();
        }
        Some(t)
    }

    #[test]
    fn a_file_taken_out_of_the_index_leaves_the_commit_and_stays_on_the_disk() {
        for ignored in [true, false] {
            let Some(t) = untracked_env(ignored) else { return };
            let p = t.path();
            commit(&d(p), &req("stop tracking .env", ticked(p)), None, None).unwrap();
            assert!(!g(p, &["cat-file", "-e", "HEAD:.env"]), "ignored: {ignored}");
            assert_eq!(std::fs::read_to_string(p.join(".env")).unwrap(), "KEY=local\n");
        }
        // while it is not ticked it is not tracked again by a commit of something else either, also one that fails
        for fails in [false, true] {
            let Some(t) = untracked_env(true) else { return };
            let p = t.path();
            std::fs::write(p.join("keep.log"), "k\n").unwrap();
            std::fs::write(p.join(".gitignore"), ".env\n*.log\n").unwrap();
            assert!(g(p, &["add", "-f", "keep.log"]));
            let mut r = req("the rules", files(&[".gitignore"]));
            if fails {
                r.files = files(&["no-such-file"]);
                assert!(commit(&d(p), &r, None, None).is_err());
            } else {
                commit(&d(p), &r, None, None).unwrap();
                assert_eq!(head_files(p), [".gitignore"]);
            }
            let st = status(&d(p), false).unwrap();
            let kinds: Vec<(&str, &str)> = st.entries.iter().filter(|e| e.path != ".gitignore").map(|e| (e.path.as_str(), e.kind)).collect();
            assert_eq!(kinds, [(".env", "deleted"), ("keep.log", "added")], "failed: {fails}");
        }
        // a new file under the old name of a rename is not part of the rename
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join("old.txt"), "o\no\no\n").unwrap();
        commit_all(p, "init");
        assert!(g(p, &["mv", "old.txt", "new.txt"]));
        std::fs::write(p.join("old.txt"), "something else\n").unwrap();
        commit(&d(p), &req("rename", vec![CommitFile { path: "new.txt".into(), from: Some("old.txt".into()), patch: None }]), None, None).unwrap();
        assert_eq!(git_out(p, &["ls-files"]), "new.txt");
        assert_eq!(std::fs::read_to_string(p.join("old.txt")).unwrap(), "something else\n");
    }

    #[test]
    fn rolling_back_a_file_taken_out_of_the_index_keeps_its_content() {
        let Some(t) = untracked_env(true) else { return };
        let p = t.path();
        let row = all_items(p).into_iter().find(|i| i.path == ".env").unwrap();
        assert_eq!(row.kind, "deleted");
        discard(&d(p), &[row]).unwrap();
        assert_eq!(std::fs::read_to_string(p.join(".env")).unwrap(), "KEY=local\n");
        assert_eq!(git_out(p, &["ls-files"]), ".env", "tracked again");
        // the same for a file made under the old name of a rename
        assert!(g(p, &["mv", "-f", ".env", "env.txt"]));
        std::fs::write(p.join(".env"), "a new one\n").unwrap();
        discard(&d(p), &[ChangeRef { path: "env.txt".into(), from: Some(".env".into()), kind: "renamed".into() }]).unwrap();
        assert_eq!(std::fs::read_to_string(p.join(".env")).unwrap(), "a new one\n");
        assert_eq!(git_out(p, &["ls-files"]), ".env");
    }

    #[test]
    fn a_rename_that_only_changes_the_case_is_committed_and_rolled_back() {
        let Some(t) = repo() else { return };
        let p = t.path();
        let names = || {
            let mut v: Vec<String> = std::fs::read_dir(p).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n != ".git").collect();
            v.sort();
            v
        };
        std::fs::write(p.join("Foo.txt"), "f\nf\nf\n").unwrap();
        std::fs::write(p.join("other.txt"), "o\n").unwrap();
        commit_all(p, "init");
        assert!(g(p, &["mv", "Foo.txt", "foo.txt"]));
        std::fs::write(p.join("other.txt"), "o2\n").unwrap();
        commit(&d(p), &req("rename", ticked(p)), None, None).unwrap();
        assert_eq!(git_out(p, &["ls-tree", "--name-only", "HEAD"]), "foo.txt\nother.txt");
        assert!(status(&d(p), false).unwrap().entries.is_empty());
        // and back, without and with an edit
        for edit in [None, Some("f\nf\nf\nedit\n")] {
            assert!(g(p, &["mv", "foo.txt", "FOO.txt"]));
            if let Some(e) = edit {
                std::fs::write(p.join("FOO.txt"), e).unwrap();
            }
            discard(&d(p), &all_items(p)).unwrap();
            assert_eq!(names(), ["foo.txt", "other.txt"]);
            assert_eq!(std::fs::read_to_string(p.join("foo.txt")).unwrap(), "f\nf\nf\n");
            assert!(status(&d(p), false).unwrap().entries.is_empty(), "{:?}", status(&d(p), false).unwrap().entries);
        }
    }

    #[test]
    fn a_file_added_in_spite_of_the_ignore_rules_can_be_committed() {
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join(".gitignore"), "*.log\n").unwrap();
        // (also in the first commit)
        for (n, f) in ["first.log", "keep.log"].iter().enumerate() {
            std::fs::write(p.join(f), "x\n").unwrap();
            assert!(g(p, &["add", "-f", f]));
            std::fs::write(p.join("not.log"), "x\n").unwrap();
            commit(&d(p), &req("log", files(&[f])), None, None).unwrap();
            assert_eq!(git_out(p, &["ls-files"]).lines().count(), n + 1);
        }
    }

    #[test]
    fn nothing_is_committed_beside_unresolved_conflicts() {
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join("a.txt"), "a\n").unwrap();
        std::fs::write(p.join("c.txt"), "c\n").unwrap();
        commit_all(p, "init");
        std::fs::write(p.join("c.txt"), "stashed\n").unwrap();
        assert!(g(p, &["stash", "push", "-q"]));
        std::fs::write(p.join("c.txt"), "committed\n").unwrap();
        commit_all(p, "c");
        assert!(!g(p, &["stash", "pop", "-q"]));
        std::fs::write(p.join("a.txt"), "a2\n").unwrap();
        let e = commit(&d(p), &req("a", files(&["a.txt"])), None, None).unwrap_err();
        assert!(e.contains("c.txt") && e.contains("冲突"), "{e}");
        assert_eq!(git_out(p, &["ls-files", "-u"]).lines().count(), 3, "the three versions are still there");
        mark_resolved(&d(p), &["c.txt".into()]).unwrap();
        commit(&d(p), &req("a", files(&["a.txt"])), None, None).unwrap();
    }

    #[test]
    fn single_hunks_of_a_file_that_is_not_utf_8_are_refused() {
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join("g.txt"), [0xd6, 0xd0, b'\n']).unwrap();
        commit_all(p, "init");
        let new = [0xd6, 0xd0, b'\n', 0xce, 0xc4, b'\n'];
        std::fs::write(p.join("g.txt"), new).unwrap();
        assert!(g(p, &["add", "g.txt"]));
        let e = commit(&d(p), &req("g", vec![CommitFile { path: "g.txt".into(), from: None, patch: Some("diff".into()) }]), None, None).unwrap_err();
        assert!(e.contains("g.txt") && e.contains("UTF-8"), "{e}");
        assert_eq!(status(&d(p), false).unwrap().entries[0].index, "M", "the index is as it was");
        commit(&d(p), &req("g", files(&["g.txt"])), None, None).unwrap();
        assert_eq!(git::git_command().arg("-C").arg(p).args(["show", "HEAD:g.txt"]).output().unwrap().stdout, new);
    }

    #[test]
    fn commit_whole_files_leaves_the_rest_alone() {
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join("a.txt"), "a\n").unwrap();
        std::fs::write(p.join("b.txt"), "b\n").unwrap();
        commit_all(p, "init");
        std::fs::write(p.join("a.txt"), "a2\n").unwrap();
        std::fs::write(p.join("b.txt"), "b2\n").unwrap();
        std::fs::write(p.join("n.txt"), "n\n").unwrap();
        // b is staged by hand but not checked: it must not be committed
        assert!(g(p, &["add", "b.txt"]));
        let o = commit(&d(p), &req("改 a 和 n", files(&["a.txt", "n.txt"])), None, None).unwrap();
        assert_eq!(o.status, "ok");
        assert!(o.hash.is_some());
        let mut f = head_files(p);
        f.sort();
        assert_eq!(f, ["a.txt", "n.txt"]);
        let st = status(&d(p), false).unwrap();
        assert_eq!(st.entries.iter().map(|e| e.path.as_str()).collect::<Vec<_>>(), ["b.txt"]);
        assert_eq!(st.entries[0].worktree, "M", "the staged change of b went back to the worktree");
        assert!(commit(&d(p), &req("  ", files(&["b.txt"])), None, None).unwrap_err().contains("提交消息"));
        assert!(commit(&d(p), &req("x", vec![]), None, None).unwrap_err().contains("没有选中"));
    }

    #[test]
    fn commit_in_a_repository_without_commits_and_with_deleted_and_renamed_files() {
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join("first.txt"), "1\n").unwrap();
        std::fs::write(p.join("old.txt"), "o\no\no\no\n").unwrap();
        let o = commit(&d(p), &req("第一次提交", files(&["first.txt", "old.txt"])), None, None).unwrap();
        assert_eq!(o.status, "ok");
        assert_eq!(status(&d(p), false).unwrap().head_subject.as_deref(), Some("第一次提交"));
        assert!(g(p, &["mv", "old.txt", "new.txt"]));
        std::fs::remove_file(p.join("first.txt")).unwrap();
        let st = status(&d(p), false).unwrap();
        let ren = st.entries.iter().find(|e| e.kind == "renamed").unwrap();
        let cf = vec![CommitFile { path: ren.path.clone(), from: ren.from.clone(), patch: None }, CommitFile { path: "first.txt".into(), from: None, patch: None }];
        commit(&d(p), &req("改名并删除", cf), None, None).unwrap();
        assert!(status(&d(p), false).unwrap().entries.is_empty());
        let names = String::from_utf8_lossy(&git::git_command().arg("-C").arg(p).args(["ls-files"]).output().unwrap().stdout).to_string();
        assert_eq!(names.trim(), "new.txt");
    }

    #[test]
    fn commit_a_single_hunk_with_a_generated_patch() {
        let Some(t) = repo() else { return };
        let p = t.path();
        let base: String = (1..=30).map(|i| format!("line {i}\n")).collect();
        std::fs::write(p.join("f.txt"), &base).unwrap();
        commit_all(p, "init");
        // two changes far apart: line 3 and line 28
        let new = base.replace("line 3\n", "line 3 changed\n").replace("line 28\n", "line 28 changed\n");
        std::fs::write(p.join("f.txt"), &new).unwrap();
        let patch = "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,6 +1,6 @@\n line 1\n line 2\n-line 3\n+line 3 changed\n line 4\n line 5\n line 6\n";
        let cf = vec![CommitFile { path: "f.txt".into(), from: None, patch: Some(patch.into()) }];
        commit(&d(p), &req("only the first", cf), None, None).unwrap();
        let committed = String::from_utf8_lossy(&git::git_command().arg("-C").arg(p).args(["show", "HEAD:f.txt"]).output().unwrap().stdout).to_string();
        assert!(committed.contains("line 3 changed") && !committed.contains("line 28 changed"));
        // the second change is still in the worktree, unstaged
        assert_eq!(std::fs::read_to_string(p.join("f.txt")).unwrap(), new);
        let st = status(&d(p), false).unwrap();
        assert_eq!((st.entries[0].index.as_str(), st.entries[0].worktree.as_str()), (".", "M"));
        // a patch that does not fit is refused with a message, and nothing is committed
        let bad = "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,3 @@\n nothing\n-here\n+there\n x\n";
        let e = commit(&d(p), &req("bad", vec![CommitFile { path: "f.txt".into(), from: None, patch: Some(bad.into()) }]), None, None).unwrap_err();
        assert!(e.contains("f.txt"));
    }

    #[test]
    fn amend_replaces_the_last_commit_and_changes_only_the_message_without_files() {
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join("a.txt"), "a\n").unwrap();
        commit_all(p, "first");
        std::fs::write(p.join("b.txt"), "b\n").unwrap();
        let mut r = req("first, reworded", files(&["b.txt"]));
        r.amend = true;
        commit(&d(p), &r, None, None).unwrap();
        let count = String::from_utf8_lossy(&git::git_command().arg("-C").arg(p).args(["rev-list", "--count", "HEAD"]).output().unwrap().stdout).trim().to_string();
        assert_eq!(count, "1");
        let mut f = head_files(p);
        f.sort();
        assert_eq!(f, ["a.txt", "b.txt"]);
        let mut r = req("just the message", vec![]);
        r.amend = true;
        commit(&d(p), &r, None, None).unwrap();
        assert_eq!(last_commit(&d(p)).unwrap().unwrap().subject, "just the message");
        assert_eq!(head_files(p).len(), 2);
    }

    #[test]
    fn a_failing_hook_is_reported_and_no_verify_skips_it() {
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join("a.txt"), "a\n").unwrap();
        commit_all(p, "first");
        std::fs::write(p.join("hooks_pre-commit"), "#!/bin/sh\necho 'lint failed: no tabs please' >&2\nexit 1\n").unwrap();
        let hook = p.join(".git/hooks/pre-commit");
        std::fs::copy(p.join("hooks_pre-commit"), &hook).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        std::fs::remove_file(p.join("hooks_pre-commit")).unwrap();
        std::fs::write(p.join("a.txt"), "a2\n").unwrap();
        let o = commit(&d(p), &req("try", files(&["a.txt"])), None, None).unwrap();
        assert_eq!(o.status, "hook_failed");
        assert!(o.output.contains("lint failed"), "{}", o.output);
        assert_eq!(last_commit(&d(p)).unwrap().unwrap().subject, "first");
        let mut r = req("skip the hook", files(&["a.txt"]));
        r.no_verify = true;
        assert_eq!(commit(&d(p), &r, None, None).unwrap().status, "ok");
        assert_eq!(last_commit(&d(p)).unwrap().unwrap().subject, "skip the hook");
    }

    #[test]
    fn missing_identity_is_an_error_that_writes_nothing() {
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join("a.txt"), "a\n").unwrap();
        // an empty value hides a global one
        assert!(g(p, &["config", "user.name", ""]));
        let e = commit(&d(p), &req("x", files(&["a.txt"])), None, None).unwrap_err();
        assert!(e.contains("user.name"), "{e}");
        assert!(status(&d(p), false).unwrap().entries.iter().all(|x| x.index == "."), "nothing was staged");
    }

    #[test]
    fn discard_restores_files_and_keeps_new_ones() {
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join("a.txt"), "a\n").unwrap();
        std::fs::write(p.join("b.txt"), "b\n").unwrap();
        std::fs::write(p.join("old.txt"), "o\no\no\n").unwrap();
        commit_all(p, "init");
        std::fs::write(p.join("a.txt"), "changed\n").unwrap();
        std::fs::remove_file(p.join("b.txt")).unwrap();
        std::fs::write(p.join("added.txt"), "x\n").unwrap();
        assert!(g(p, &["add", "added.txt"]));
        assert!(g(p, &["mv", "old.txt", "renamed.txt"]));
        let st = status(&d(p), false).unwrap();
        let items: Vec<ChangeRef> = st.entries.iter().map(|e| ChangeRef { path: e.path.clone(), from: e.from.clone(), kind: e.kind.to_string() }).collect();
        assert_eq!(items.len(), 4);
        assert_eq!(discard(&d(p), &items).unwrap(), 4);
        assert_eq!(std::fs::read_to_string(p.join("a.txt")).unwrap(), "a\n");
        assert_eq!(std::fs::read_to_string(p.join("b.txt")).unwrap(), "b\n");
        assert_eq!(std::fs::read_to_string(p.join("old.txt")).unwrap(), "o\no\no\n");
        assert!(p.join("added.txt").exists(), "a new file is only unstaged");
        assert!(!p.join("renamed.txt").exists(), "the new name of a rename went to the Recycle Bin");
        let st = status(&d(p), false).unwrap();
        assert_eq!(st.entries.iter().map(|e| (e.path.as_str(), e.kind)).collect::<Vec<_>>(), [("added.txt", "untracked")]);
        assert!(discard(&d(p), &[ChangeRef { path: "../x".into(), from: None, kind: "modified".into() }]).is_err());
        assert!(discard(&d(p), &[ChangeRef { path: "added.txt".into(), from: None, kind: "untracked".into() }]).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn untracked_files_go_to_the_recycle_bin_and_tracked_ones_are_refused() {
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join("keep.txt"), "k\n").unwrap();
        commit_all(p, "init");
        std::fs::write(p.join("junk.txt"), "j\n").unwrap();
        std::fs::create_dir(p.join("junkdir")).unwrap();
        std::fs::write(p.join("junkdir").join("x.txt"), "x\n").unwrap();
        assert!(delete_untracked(&d(p), &["keep.txt".into()]).unwrap_err().contains("已被 git 跟踪"));
        assert!(p.join("keep.txt").exists());
        assert_eq!(delete_untracked(&d(p), &["junk.txt".into(), "junkdir/x.txt".into()]).unwrap(), 2);
        assert!(!p.join("junk.txt").exists() && !p.join("junkdir").join("x.txt").exists());
        assert!(delete_untracked(&d(p), &["../outside".into()]).is_err());
    }

    #[test]
    fn ignore_appends_once_and_resolve_stages() {
        let Some(t) = repo() else { return };
        let p = t.path();
        assert!(add_ignore(&d(p), "/dist/").unwrap());
        assert!(!add_ignore(&d(p), "/dist/").unwrap());
        std::fs::write(p.join(".gitignore"), "a\nno-newline").unwrap();
        assert!(add_ignore(&d(p), "/x.log").unwrap());
        assert_eq!(std::fs::read_to_string(p.join(".gitignore")).unwrap(), "a\nno-newline\n/x.log\n");
        assert!(add_ignore(&d(p), "").is_err());
        // an escaped space at the end is part of the rule, for git too
        assert!(add_ignore(&d(p), "/blank\\ ").unwrap());
        assert!(!add_ignore(&d(p), "/blank\\ ").unwrap());
        assert!(std::fs::read_to_string(p.join(".gitignore")).unwrap().ends_with("\n/blank\\ \n"));
        assert!(add_ignore(&d(p), "/blank  ").unwrap());
        assert!(std::fs::read_to_string(p.join(".gitignore")).unwrap().ends_with("\n/blank\n"));
        // comments in another encoding: every byte stays
        let gbk = [&b"# "[..], &[0xd6, 0xd0, 0xce, 0xc4], b"\r\nnode_modules/\r\n.env"].concat();
        std::fs::write(p.join(".gitignore"), &gbk).unwrap();
        assert!(!add_ignore(&d(p), "node_modules/").unwrap());
        assert!(add_ignore(&d(p), "/x.log").unwrap());
        assert_eq!(std::fs::read(p.join(".gitignore")).unwrap(), [&gbk[..], b"\n/x.log\n"].concat());
        // git does not read UTF-16 at all
        let wide = [0xff, 0xfe, b'a', 0, b'\n', 0];
        std::fs::write(p.join(".gitignore"), wide).unwrap();
        assert!(add_ignore(&d(p), "/x.log").unwrap_err().contains("UTF-16"));
        assert_eq!(std::fs::read(p.join(".gitignore")).unwrap(), wide);
        std::fs::remove_file(p.join(".gitignore")).unwrap();
        std::fs::write(p.join("m.txt"), "m\n").unwrap();
        mark_resolved(&d(p), &["m.txt".into()]).unwrap();
        assert_eq!(status(&d(p), false).unwrap().entries.iter().find(|e| e.path == "m.txt").unwrap().index, "A");
    }

    /// A bare repository as the remote, and a clone of it with one commit pushed.
    fn with_remote() -> Option<(tempfile::TempDir, tempfile::TempDir)> {
        let bare = tempfile::tempdir().unwrap();
        if !g(bare.path(), &["init", "-q", "--bare", "-b", "main"]) {
            return None;
        }
        let w = repo()?;
        std::fs::write(w.path().join("a.txt"), "a\n").unwrap();
        commit_all(w.path(), "init");
        assert!(g(w.path(), &["remote", "add", "origin", &bare.path().to_string_lossy()]));
        Some((bare, w))
    }

    #[test]
    fn push_sets_the_upstream_when_there_is_none_and_fetch_sees_new_commits() {
        let Some((bare, w)) = with_remote() else { return };
        let dir = d(w.path());
        let r = sync(&dir, "push", None, None).unwrap();
        assert!(r.ok && r.set_upstream, "{}", r.output);
        assert!(r.command.contains("-u origin main"));
        let st = status(&dir, false).unwrap();
        assert_eq!((st.upstream.as_deref(), st.ahead, st.behind), (Some("origin/main"), 0, 0));
        std::fs::write(w.path().join("b.txt"), "b\n").unwrap();
        commit(&dir, &req("second", files(&["b.txt"])), None, None).unwrap();
        assert_eq!(status(&dir, false).unwrap().ahead, 1);
        // commit and push in one go
        std::fs::write(w.path().join("c.txt"), "c\n").unwrap();
        let mut rq = req("third", files(&["c.txt"]));
        rq.push = true;
        let o = commit(&dir, &rq, None, None).unwrap();
        let push = o.push.unwrap();
        assert!(push.ok && !push.set_upstream, "{}", push.output);
        assert_eq!(status(&dir, false).unwrap().ahead, 0);
        let remote_head = String::from_utf8_lossy(&git::git_command().arg("-C").arg(bare.path()).args(["log", "-1", "--format=%s", "main"]).output().unwrap().stdout).trim().to_string();
        assert_eq!(remote_head, "third");
        // a second clone pushes; fetch brings it and update fast-forwards
        let other = tempfile::tempdir().unwrap();
        assert!(g(other.path(), &["clone", "-q", &bare.path().to_string_lossy(), "."]));
        std::fs::write(other.path().join("o.txt"), "o\n").unwrap();
        assert!(g(other.path(), &["add", "o.txt"]));
        assert!(g(other.path(), &["commit", "-q", "-m", "from elsewhere"]));
        assert!(g(other.path(), &["push", "-q"]));
        let f = sync(&dir, "fetch", None, None).unwrap();
        assert!(f.ok, "{}", f.output);
        assert_eq!(status(&dir, false).unwrap().behind, 1);
        let u = sync(&dir, "update", None, None).unwrap();
        assert!(u.ok, "{}", u.output);
        assert!(w.path().join("o.txt").exists());
        // pushing when behind is refused by git, and the message is returned
        std::fs::write(other.path().join("o2.txt"), "o\n").unwrap();
        assert!(g(other.path(), &["add", "o2.txt"]));
        assert!(g(other.path(), &["commit", "-q", "-m", "again"]));
        assert!(g(other.path(), &["push", "-q"]));
        std::fs::write(w.path().join("d.txt"), "d\n").unwrap();
        commit(&dir, &req("local only", files(&["d.txt"])), None, None).unwrap();
        let rejected = sync(&dir, "push", None, None).unwrap();
        assert!(!rejected.ok && !rejected.auth, "{}", rejected.output);
    }

    #[test]
    fn pushing_without_a_remote_or_on_a_detached_head_is_an_error_and_last_commit_knows_what_was_pushed() {
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join("a.txt"), "a\n").unwrap();
        commit_all(p, "init");
        assert!(sync(&d(p), "push", None, None).unwrap_err().contains("没有配置远程仓库"));
        assert!(!last_commit(&d(p)).unwrap().unwrap().pushed);
        assert!(sync(&d(p), "nope", None, None).is_err());
        assert!(g(p, &["checkout", "-q", "--detach"]));
        assert!(sync(&d(p), "push", None, None).unwrap_err().contains("detached"));
        let Some((_bare, w)) = with_remote() else { return };
        let dir = d(w.path());
        assert!(!last_commit(&dir).unwrap().unwrap().pushed);
        assert!(sync(&dir, "push", None, None).unwrap().ok);
        assert!(last_commit(&dir).unwrap().unwrap().pushed);
        assert!(last_commit(&d(repo().unwrap().path())).unwrap().is_none());
    }

    #[test]
    fn an_unreachable_remote_fails_without_hanging_and_a_cancelled_operation_says_so() {
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join("a.txt"), "a\n").unwrap();
        commit_all(p, "init");
        assert!(g(p, &["remote", "add", "origin", &d(&p.join("no-such-remote"))]));
        let t0 = Instant::now();
        let r = sync(&d(p), "fetch", None, None).unwrap();
        assert!(!r.ok && !r.cancelled && !r.output.is_empty());
        assert!(t0.elapsed().as_secs() < 30);
        // ended before it ran
        let op = begin_op("test-cancel");
        assert!(cancel_op("test-cancel"));
        let r = sync(&d(p), "fetch", Some(op), None).unwrap();
        end_op("test-cancel");
        assert!(r.cancelled && !r.ok);
        assert!(!cancel_op("test-cancel"), "an ended operation is gone");
    }

    #[test]
    fn an_operation_cancelled_before_it_starts_spawns_nothing_and_returns_at_once() {
        let t = tempfile::tempdir().unwrap();
        let made = t.path().join("made");
        let op = begin_op("test-cancel-before-spawn");
        assert!(cancel_op("test-cancel-before-spawn"));
        let t0 = Instant::now();
        // `git init <dir>` would leave a directory behind if it ran at all
        let o = exec(&d(t.path()), &["init", "-q", &d(&made)], &Opts { op: Some(op.clone()), ..Default::default() }).unwrap();
        let took = t0.elapsed();
        end_op("test-cancel-before-spawn");
        assert!(o.cancelled && !o.ok() && o.code.is_none() && o.stdout.is_empty() && o.stderr.is_empty());
        assert_eq!(op.pid.load(Ordering::SeqCst), 0, "no process was started");
        assert!(!made.exists());
        assert!(took < Duration::from_secs(1), "{took:?}");
    }

    #[test]
    fn a_git_cancelled_while_it_runs_returns_even_if_what_it_started_holds_the_output_open() {
        let Some(t) = repo() else { return };
        let op = begin_op("test-cancel-running");
        let canceller = std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(500));
            cancel_op("test-cancel-running")
        });
        let t0 = Instant::now();
        // the alias runs a shell that runs `sleep`: processes git started, which share its output pipes
        let o = exec(&d(t.path()), &["-c", "alias.slow=!sleep 30", "slow"], &Opts { op: Some(op), ..Default::default() }).unwrap();
        let took = t0.elapsed();
        end_op("test-cancel-running");
        assert!(canceller.join().unwrap());
        assert!(o.cancelled && !o.ok(), "{}", o.text());
        // bounded by `CANCEL_GRACE`, far from the 30 s of the sleep
        assert!(took < Duration::from_secs(15), "{took:?}");
    }

    #[test]
    fn commands_are_written_to_the_console() {
        let Some(t) = repo() else { return };
        let before = gitconsole::entries().len();
        let _ = status(&d(t.path()), false).unwrap();
        let all = gitconsole::entries();
        assert!(all.len() > before || all.len() >= 800);
        let hit = all.iter().rev().find(|e| e.command.starts_with("git --no-optional-locks status") || e.command.contains("status --porcelain=v2")).expect("the status command");
        assert!(hit.read_only && hit.code == Some(0));
    }

    #[test]
    fn the_watcher_reports_changes_once_after_they_calm_down_and_ignores_heavy_directories() {
        let Some(t) = repo() else { return };
        let p = t.path();
        std::fs::write(p.join("a.txt"), "a\n").unwrap();
        commit_all(p, "init");
        std::fs::create_dir_all(p.join("node_modules/x")).unwrap();
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let h2 = hits.clone();
        let w = watch(&d(p), 300, move || {
            h2.fetch_add(1, Ordering::SeqCst);
        })
        .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(400));
        for i in 0..20 {
            std::fs::write(p.join("node_modules/x").join(format!("f{i}.js")), "x").unwrap();
        }
        std::thread::sleep(std::time::Duration::from_millis(900));
        assert_eq!(hits.load(Ordering::SeqCst), 0, "node_modules is ignored");
        for i in 0..5 {
            std::fs::write(p.join("a.txt"), format!("{i}\n")).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(40));
        }
        std::thread::sleep(std::time::Duration::from_millis(1500));
        assert_eq!(hits.load(Ordering::SeqCst), 1, "a burst is one report");
        // a commit made elsewhere (index and refs change) is noticed too
        assert!(g(p, &["add", "a.txt"]));
        std::thread::sleep(std::time::Duration::from_millis(1200));
        assert!(hits.load(Ordering::SeqCst) >= 2);
        drop(w);
    }
}
