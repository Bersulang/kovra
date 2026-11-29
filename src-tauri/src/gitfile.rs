//! The Git module: what concerns one file — the read-only file viewer, `git blame` (Annotate),
//! the history of a file (`--follow`) and getting an old version of a file back into the worktree. Everything goes through `gitops::exec`.

use crate::gitbranch::short;
use crate::gitlog::valid_hash;
use crate::gitops::{self, blob_at, eol_of, exec, looks_binary, plain_rev, read, safe_rel, Op, Opts, MAX_DIFF_BYTES};
use serde::Serialize;
use std::sync::Arc;

/// Annotate refuses files with more lines than this (and files above `MAX_DIFF_BYTES`).
pub const MAX_BLAME_LINES: usize = 20_000;

// ---------------------------------------------------------------------------------------------
// the file viewer
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize)]
pub struct FileView {
    pub path: String,
    /// The revision shown (`None`: the file in the worktree).
    pub rev: Option<String>,
    pub exists: bool,
    pub binary: bool,
    pub too_large: bool,
    /// Why there is nothing to show (a symbolic link, a folder, not UTF-8 ...).
    pub note: Option<String>,
    pub size: u64,
    pub text: String,
    pub eol: &'static str,
    pub lines: usize,
}

fn count_lines(text: &str) -> usize {
    if text.is_empty() { 0 } else { text.lines().count() }
}

/// The file `file` as of `rev` (a revision: branch, tag or hash), or the file in the worktree. Read only.
pub fn file_view(dir: &str, file: &str, rev: Option<&str>) -> Result<FileView, String> {
    let abs = safe_rel(dir, file)?;
    let mut v = FileView { path: file.to_string(), rev: rev.map(str::to_string), eol: "none", ..Default::default() };
    let bytes: Option<Vec<u8>> = match rev {
        Some(r) => {
            let r = plain_rev(r)?;
            match blob_at(dir, &format!("{r}:{file}")) {
                Ok(Some(b)) => {
                    v.exists = true;
                    v.size = b.len() as u64;
                    Some(b)
                }
                Ok(None) => None,
                Err(e) if e.starts_with("TOO_LARGE:") => {
                    v.exists = true;
                    v.size = e["TOO_LARGE:".len()..].parse().unwrap_or(0);
                    v.too_large = true;
                    None
                }
                Err(e) => return Err(e),
            }
        }
        None => match std::fs::symlink_metadata(&abs) {
            Ok(m) if m.file_type().is_symlink() => {
                v.exists = true;
                v.note = Some(tr!("符号链接", "Symbolic link").into());
                None
            }
            Ok(m) if m.is_dir() => {
                v.exists = true;
                v.note = Some(tr!("文件夹（可能是另一个 git 仓库）", "Folder (possibly another git repository)").into());
                None
            }
            Ok(m) => {
                v.exists = true;
                v.size = m.len();
                if m.len() > MAX_DIFF_BYTES {
                    v.too_large = true;
                    None
                } else {
                    Some(std::fs::read(&abs).map_err(|e| trf!("无法读取 {file}：{e}", "Couldn't read {file}: {e}"))?)
                }
            }
            Err(_) => None,
        },
    };
    let Some(b) = bytes else { return Ok(v) };
    if looks_binary(&b) {
        v.binary = true;
        return Ok(v);
    }
    match String::from_utf8(b) {
        Ok(t) => {
            v.eol = eol_of(&t);
            v.lines = count_lines(&t);
            v.text = t;
        }
        Err(_) => {
            v.binary = true;
            v.note = Some(tr!("不是 UTF-8 文本", "Not UTF-8 text").into());
        }
    }
    Ok(v)
}

// ---------------------------------------------------------------------------------------------
// blame
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct BlameCommit {
    pub hash: String,
    pub author: String,
    pub email: String,
    pub time: i64,
    pub summary: String,
    /// The lines are not committed yet (all-zero hash).
    pub uncommitted: bool,
    /// The root of the history that was looked at: the line was there when the history starts.
    pub boundary: bool,
    /// The file as it was named in this commit (a moved file has older names).
    pub filename: String,
    /// `previous <hash> <path>` of the porcelain output: the version of the file before the commit.
    pub previous: Option<String>,
    pub previous_path: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Blame {
    /// Why nothing was done (a file too large to annotate).
    pub refused: Option<String>,
    pub commits: Vec<BlameCommit>,
    /// For each line of the file, the index in `commits`.
    pub lines: Vec<u32>,
}

fn is_header(l: &str) -> Option<(&str, usize, usize)> {
    let mut it = l.split(' ');
    let h = it.next()?;
    if h.len() < 40 || !h.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let orig: usize = it.next()?.parse().ok()?;
    let fin: usize = it.next()?.parse().ok()?;
    matches!(it.next().map(|n| n.parse::<usize>().is_ok()), None | Some(true)).then_some((h, orig, fin))
}

/// `git blame --porcelain` output: the commits (with what the first line of each carries) and the commit of every line.
pub fn parse_blame(out: &str) -> Result<Blame, String> {
    let mut commits: Vec<BlameCommit> = vec![];
    let mut index: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut lines: Vec<u32> = vec![];
    let mut cur: Option<usize> = None;
    let mut want_final = 1usize;
    for raw in out.split('\n') {
        let l = raw.strip_suffix('\r').unwrap_or(raw);
        // the content of a line is a tab and the line (its own `\r` stays: only the line break is cut off)
        if raw.starts_with('\t') {
            let Some(c) = cur else { return Err(tr!("blame 的输出不完整", "The blame output is incomplete").into()) };
            lines.push(c as u32);
            continue;
        }
        if l.is_empty() {
            continue;
        }
        if let Some((h, _orig, fin)) = is_header(l) {
            if fin != want_final {
                return Err(tr!("blame 的输出和文件的行数对不上", "The blame output doesn't match the file's line count").into());
            }
            want_final += 1;
            let i = *index.entry(h.to_string()).or_insert_with(|| {
                commits.push(BlameCommit { hash: h.to_string(), uncommitted: h.bytes().all(|c| c == b'0'), ..Default::default() });
                commits.len() - 1
            });
            cur = Some(i);
            continue;
        }
        let Some(c) = cur else { continue };
        let (key, val) = l.split_once(' ').unwrap_or((l, ""));
        let bc = &mut commits[c];
        match key {
            "author" => bc.author = val.to_string(),
            "author-mail" => bc.email = val.trim_start_matches('<').trim_end_matches('>').to_string(),
            "author-time" => bc.time = val.parse().unwrap_or(0),
            "summary" => bc.summary = val.to_string(),
            "boundary" => bc.boundary = true,
            "filename" => bc.filename = val.to_string(),
            "previous" => {
                if let Some((h, p)) = val.split_once(' ') {
                    bc.previous = Some(h.to_string());
                    bc.previous_path = Some(p.to_string());
                }
            }
            _ => {}
        }
    }
    Ok(Blame { refused: None, commits, lines })
}

/// Who wrote each line of `file` as of `rev` (`None`: the file in the worktree; lines that are not committed are marked).
/// A file that is too large is refused with a reason, not an error. `ignore_ws` is `-w`.
pub fn blame(dir: &str, file: &str, rev: Option<&str>, ignore_ws: bool, op: Option<Arc<Op>>) -> Result<Blame, String> {
    let abs = safe_rel(dir, file)?;
    let refuse = |why: String| Ok(Blame { refused: Some(why), ..Default::default() });
    // the size first: the file of the worktree, or the blob
    let size = match rev {
        Some(r) => {
            let r = plain_rev(r)?;
            let o = exec(dir, &["cat-file", "-s", &format!("{r}:{file}")], &Opts { read: true, ..Default::default() })?;
            if !o.ok() {
                return Err(trf!("这个版本里没有 {file}", "{file} doesn't exist in this revision"));
            }
            o.out().trim().parse::<u64>().unwrap_or(0)
        }
        None => match std::fs::symlink_metadata(&abs) {
            Ok(m) if m.is_file() => m.len(),
            Ok(_) => return Err(trf!("{file} 不是普通文件，不能注解", "{file} isn't a regular file and can't be annotated")),
            Err(_) => return Err(trf!("工作区里没有 {file}", "{file} isn't in the working tree")),
        },
    };
    if size > MAX_DIFF_BYTES {
        return refuse(trf!("文件太大（{:.1} MB），超过 2 MB 的文件不注解", "File too large ({:.1} MB); files over 2 MB aren't annotated", size as f64 / 1_048_576.0));
    }
    let v = file_view(dir, file, rev)?;
    if v.binary {
        return refuse(tr!("二进制或非 UTF-8 的文件不能注解", "Binary or non-UTF-8 files can't be annotated").into());
    }
    if v.lines > MAX_BLAME_LINES {
        return refuse(trf!("文件有 {} 行，超过 {MAX_BLAME_LINES} 行的文件不注解", "The file has {} lines; files over {MAX_BLAME_LINES} lines aren't annotated", v.lines));
    }
    let mut args: Vec<String> = vec!["blame".into(), "--porcelain".into()];
    if ignore_ws {
        args.push("-w".into());
    }
    if let Some(r) = rev {
        args.push(plain_rev(r)?.to_string());
    }
    args.push("--".into());
    args.push(file.to_string());
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let o = exec(dir, &refs, &Opts { read: true, op, ..Default::default() })?;
    if o.cancelled {
        return Err(tr!("已取消", "Cancelled").into());
    }
    if !o.ok() {
        let t = o.text();
        if t.contains("no such path") || t.contains("does not exist") {
            return Err(if rev.is_none() { trf!("{file} 还没有提交，没有可注解的历史", "{file} isn't committed yet; there's no history to annotate") } else { trf!("这个版本里没有 {file}", "{file} doesn't exist in this revision") });
        }
        return Err(t);
    }
    let b = parse_blame(&o.out())?;
    // a file without a final line break still counts its last line; an empty file has no lines at all
    if b.lines.len() != v.lines {
        return Err(tr!("注解和文件内容对不上（文件刚刚改变了），请再试一次", "The annotations don't match the file (it just changed); try again").into());
    }
    Ok(b)
}

// ---------------------------------------------------------------------------------------------
// history of a file
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct FileHistoryEntry {
    pub hash: String,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    pub time: i64,
    pub subject: String,
    /// `A`, `M`, `D`, `R` (renamed here) or `C`.
    pub status: String,
    /// The file as it is named in this commit (after a rename: the new name).
    pub path: String,
    /// The name before this commit, for `R` / `C`.
    pub old_path: Option<String>,
    pub similarity: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileHistory {
    pub entries: Vec<FileHistoryEntry>,
    pub has_more: bool,
    /// The file has uncommitted changes (getting an old version would overwrite them).
    pub dirty: bool,
    /// The file is in the worktree now.
    pub exists: bool,
}

const US: char = '\u{1f}';

/// `git log --follow --name-status` output of the format below: one record per commit, starting with `\u{1}`.
pub fn parse_history(out: &str, file: &str) -> Vec<FileHistoryEntry> {
    let mut v = vec![];
    let mut tracked = file.to_string();
    for rec in out.split('\u{1}').filter(|r| !r.trim().is_empty()) {
        let mut lines = rec.lines();
        let Some(head) = lines.next() else { continue };
        let f: Vec<&str> = head.split(US).collect();
        if f.len() < 6 {
            continue;
        }
        let mut status = "M".to_string();
        let mut path = tracked.clone();
        let mut old_path = None;
        let mut similarity = None;
        if let Some(l) = lines.find(|l| !l.trim().is_empty()) {
            let cols: Vec<&str> = l.trim_end_matches('\r').split('\t').collect();
            let code = cols[0];
            let kind = code.chars().next().unwrap_or('M');
            status = kind.to_string();
            if matches!(kind, 'R' | 'C') && cols.len() >= 3 {
                old_path = Some(cols[1].to_string());
                path = cols[2].to_string();
                similarity = code[1..].parse().ok();
                if kind == 'R' {
                    tracked = cols[1].to_string();
                }
            } else if cols.len() >= 2 {
                path = cols[1].to_string();
            }
        }
        v.push(FileHistoryEntry {
            hash: f[0].to_string(),
            parents: f[1].split_whitespace().map(str::to_string).collect(),
            author: f[2].to_string(),
            email: f[3].to_string(),
            time: f[4].parse().unwrap_or(0),
            subject: f[5].to_string(),
            status,
            path,
            old_path,
            similarity,
        });
    }
    v
}

/// One page of the history of `file`: `git log --follow --name-status -M`, newest first.
pub fn file_history(dir: &str, file: &str, skip: usize, limit: usize) -> Result<FileHistory, String> {
    let abs = safe_rel(dir, file)?;
    let limit = limit.clamp(1, 500);
    let fmt = format!("--format=%x01%H{US}%P{US}%an{US}%ae{US}%at{US}%s");
    // (no `--skip`: the commits that are skipped would not take part in following the renames, and the next page would lose the old name)
    let max_s = (skip + limit + 1).to_string();
    let out = read(dir, &["log", "--follow", "--name-status", "-M", &fmt, "--max-count", &max_s, "--", file])?;
    let mut entries = parse_history(&out, file);
    entries.drain(..skip.min(entries.len()));
    let has_more = entries.len() > limit;
    entries.truncate(limit);
    let dirty = !read(dir, &["status", "--porcelain", "--untracked-files=no", "--", file]).unwrap_or_default().trim().is_empty();
    Ok(FileHistory { entries, has_more, dirty, exists: abs.is_file() })
}

// ---------------------------------------------------------------------------------------------
// getting a version back
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct RestoreOutcome {
    pub file: String,
    pub hash: String,
    /// The file had uncommitted changes that are gone now.
    pub was_dirty: bool,
    /// The file did not exist in the worktree (it was deleted) and is back.
    pub created: bool,
}

/// What `restore_version` refuses before anything is written.
pub fn check_restore(dir: &str, file: &str, rev: &str, rev_path: &str) -> Result<String, String> {
    safe_rel(dir, file)?;
    safe_rel(dir, rev_path)?;
    if !valid_hash(rev.trim()) {
        return Err(tr!("不是有效的提交哈希", "Not a valid commit hash").into());
    }
    let full = crate::gitbranch::commit_of(dir, rev.trim()).ok_or_else(|| trf!("找不到提交 {}", "Commit {} not found", short(rev)))?;
    if let Some(op) = gitops::operation_of(dir) {
        return Err(trf!("正在进行{}，请先继续或中止它", "A {} is in progress; continue or abort it first", crate::gitlogops::op_name(&op)));
    }
    let spec = format!("{full}:{rev_path}");
    let o = exec(dir, &["cat-file", "-t", &spec], &Opts { read: true, ..Default::default() })?;
    if !o.ok() || o.out().trim() != "blob" {
        return Err(trf!("提交 {} 里没有文件 {rev_path}（它在这个版本里被删除了）", "Commit {} has no file {rev_path} (it was deleted in this revision)", short(&full)));
    }
    Ok(full)
}

/// Write the content `file` had in the commit `rev` (under the name `rev_path` then) into the worktree. The index and HEAD stay as they are:
/// the change appears in the list of changes, nothing is committed. Line endings follow the attributes of `file` (`cat-file --filters`).
pub fn restore_version(dir: &str, file: &str, rev: &str, rev_path: &str) -> Result<RestoreOutcome, String> {
    let full = check_restore(dir, file, rev, rev_path)?;
    let abs = safe_rel(dir, file)?;
    if let Ok(m) = std::fs::symlink_metadata(&abs)
        && (m.file_type().is_symlink() || m.is_dir())
    {
        return Err(trf!("{file} 不是普通文件，不能恢复", "{file} isn't a regular file and can't be restored"));
    }
    let lock = gitops::dir_lock(dir);
    let _g = lock.lock().unwrap();
    let was_dirty = !read(dir, &["status", "--porcelain", "--untracked-files=no", "--", file]).unwrap_or_default().trim().is_empty();
    let created = !abs.exists();
    let spec = format!("{full}:{rev_path}");
    let path_arg = format!("--path={file}");
    let o = exec(dir, &["cat-file", "--filters", &path_arg, &spec], &Opts::default())?;
    if !o.ok() {
        return Err(o.text());
    }
    if let Some(parent) = abs.parent() {
        std::fs::create_dir_all(parent).map_err(|e| trf!("无法写入 {file}：{e}", "Couldn't write {file}: {e}"))?;
    }
    std::fs::write(&abs, &o.stdout).map_err(|e| trf!("无法写入 {file}：{e}", "Couldn't write {file}: {e}"))?;
    Ok(RestoreOutcome { file: file.to_string(), hash: full, was_dirty, created })
}

#[cfg(test)]
mod tests;
