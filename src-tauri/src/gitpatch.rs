//! The Git module: patches (create, check, apply), the file-level actions of a commit
//! (cherry-pick / revert the selected changes, get a version of a file) and the snapshots that make them undoable.
//!
//! The one way a patch reaches the worktree is `apply`: `git apply` exactly, then with a little fuzz (`-C1`: a neighbour change moved the
//! context), then `--3way` (conflicts end up in the files and the index like those of a merge, so the conflict list takes over).

use crate::gitops::{self, exec, read, safe_rel, Opts};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;

pub const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/// Files up to this size are kept for the undo of a file-level action (the total of an action is limited too).
const SNAP_FILE_MAX: u64 = 4 * 1024 * 1024;
const SNAP_TOTAL_MAX: u64 = 16 * 1024 * 1024;

// ---------------------------------------------------------------------------------------------
// reading a patch
// ---------------------------------------------------------------------------------------------

/// One file of a `git diff` text.
#[derive(Debug, Clone, PartialEq)]
pub struct Section {
    pub path: String,
    pub from: Option<String>,
    /// The text of the section (header included), ending with a line break.
    pub text: String,
}

/// A path as git prints it: plain, or in double quotes with C escapes (octal bytes for non-ASCII when `core.quotepath` is on).
pub fn unquote_c(s: &str) -> String {
    let s = s.trim_end_matches(['\r', '\n']);
    let Some(inner) = s.strip_prefix('"').and_then(|r| r.strip_suffix('"')) else { return s.to_string() };
    let b = inner.as_bytes();
    let mut out: Vec<u8> = vec![];
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 1 < b.len() {
            i += 1;
            match b[i] {
                b'n' => out.push(b'\n'),
                b't' => out.push(b'\t'),
                b'r' => out.push(b'\r'),
                b'"' => out.push(b'"'),
                b'\\' => out.push(b'\\'),
                d @ b'0'..=b'7' => {
                    let mut v = (d - b'0') as u32;
                    let mut n = 1;
                    while n < 3 && i + 1 < b.len() && (b'0'..=b'7').contains(&b[i + 1]) {
                        i += 1;
                        v = v * 8 + (b[i] - b'0') as u32;
                        n += 1;
                    }
                    out.push(v as u8);
                }
                other => out.push(other),
            }
        } else {
            out.push(b[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn strip_ab(p: &str) -> String {
    let p = unquote_c(p);
    p.strip_prefix("a/").or_else(|| p.strip_prefix("b/")).unwrap_or(&p).to_string()
}

/// The path of a section from its lines (`rename to`, `+++ b/…`, `--- a/…`, or the symmetric `diff --git a/P b/P` of a binary file).
fn section_paths(sec: &str) -> Option<(String, Option<String>)> {
    let mut rename_from = None;
    let mut rename_to = None;
    let mut minus = None;
    let mut plus = None;
    for l in sec.lines().skip(1) {
        if l.starts_with("@@") || l.starts_with("GIT binary patch") {
            break;
        }
        if let Some(r) = l.strip_prefix("rename from ") {
            rename_from = Some(unquote_c(r));
        } else if let Some(r) = l.strip_prefix("rename to ") {
            rename_to = Some(unquote_c(r));
        } else if let Some(r) = l.strip_prefix("--- ").filter(|r| *r != "/dev/null") {
            minus = Some(strip_ab(r.split('\t').next().unwrap_or(r)));
        } else if let Some(r) = l.strip_prefix("+++ ").filter(|r| *r != "/dev/null") {
            plus = Some(strip_ab(r.split('\t').next().unwrap_or(r)));
        }
    }
    if let Some(to) = rename_to {
        return Some((to, rename_from));
    }
    if let Some(p) = plus.or(minus) {
        return Some((p, None));
    }
    // binary / mode-only: `diff --git a/P b/P` with the same P on both sides
    let head = sec.lines().next()?.strip_prefix("diff --git ")?;
    if let Some(rest) = head.strip_prefix('"') {
        let end = rest.find("\" ")?;
        return Some((strip_ab(&format!("\"{}\"", &rest[..end])), None));
    }
    let n = head.len();
    if n >= 5 && (n - 5) % 2 == 0 {
        let half = (n - 5) / 2;
        let a = &head[..half + 2];
        let b = &head[half + 3..];
        if a.starts_with("a/") && b.starts_with("b/") && a[2..] == b[2..] {
            return Some((a[2..].to_string(), None));
        }
    }
    let (a, b) = head.split_once(" b/")?;
    let _ = a;
    Some((b.to_string(), None))
}

/// The files of a `git diff` text (anything before the first `diff --git` is dropped).
pub fn split_patch(text: &str) -> Vec<Section> {
    let mut starts: Vec<usize> = vec![];
    let mut pos = 0;
    for line in text.split_inclusive('\n') {
        if line.starts_with("diff --git ") {
            starts.push(pos);
        }
        pos += line.len();
    }
    let mut out = vec![];
    for (i, &s) in starts.iter().enumerate() {
        let e = starts.get(i + 1).copied().unwrap_or(text.len());
        let mut sec = text[s..e].to_string();
        if !sec.ends_with('\n') {
            sec.push('\n');
        }
        if let Some((path, from)) = section_paths(&sec) {
            out.push(Section { path, from, text: sec });
        }
    }
    out
}

// ---------------------------------------------------------------------------------------------
// applying
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub struct ApplyOpts {
    pub three_way: bool,
    /// Stage what is applied (`--index`).
    pub index: bool,
    /// Take the changes of the patch away (`-R`).
    pub reverse: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ApplyOutcome {
    /// `ok` or `conflict` (the files carry conflict markers and are unmerged in the index).
    pub status: String,
    /// `exact`, `fuzz` or `3way`.
    pub method: String,
    pub conflicted: Vec<String>,
    pub output: String,
}

fn apply_exec(dir: &str, patch: &str, extra: &[&str], o: &ApplyOpts, check: bool) -> Result<gitops::Output, String> {
    let mut args: Vec<&str> = vec!["apply", "--whitespace=nowarn"];
    if o.reverse {
        args.push("-R");
    }
    if check {
        args.push("--check");
    }
    args.extend_from_slice(extra);
    args.push("-");
    exec(dir, &args, &Opts { stdin: Some(patch.as_bytes().to_vec()), ..Default::default() })
}

/// Apply `patch` to the worktree of `dir`.
pub fn apply(dir: &str, patch: &str, o: &ApplyOpts) -> Result<ApplyOutcome, String> {
    if patch.trim().is_empty() {
        return Err(tr!("补丁是空的", "The patch is empty").into());
    }
    let idx: Vec<&str> = if o.index { vec!["--index"] } else { vec![] };
    let first = apply_exec(dir, patch, &idx, o, true)?;
    if first.ok() {
        let r = apply_exec(dir, patch, &idx, o, false)?;
        if r.ok() {
            return Ok(ApplyOutcome { status: "ok".into(), method: "exact".into(), conflicted: vec![], output: r.text() });
        }
        return Err(r.text());
    }
    let mut fuzz: Vec<&str> = vec!["-C1"];
    fuzz.extend_from_slice(&idx);
    let second = apply_exec(dir, patch, &fuzz, o, true)?;
    if second.ok() {
        let r = apply_exec(dir, patch, &fuzz, o, false)?;
        if r.ok() {
            return Ok(ApplyOutcome { status: "ok".into(), method: "fuzz".into(), conflicted: vec![], output: r.text() });
        }
        return Err(r.text());
    }
    if o.three_way && !o.reverse {
        let r = apply_exec(dir, patch, &["--3way"], o, false)?;
        let conflicted = unmerged(dir);
        if r.ok() && conflicted.is_empty() {
            return Ok(ApplyOutcome { status: "ok".into(), method: "3way".into(), conflicted, output: r.text() });
        }
        if !conflicted.is_empty() {
            return Ok(ApplyOutcome { status: "conflict".into(), method: "3way".into(), conflicted, output: r.text() });
        }
        return Err(clean_error(&r.text()));
    }
    if o.three_way {
        // a reverse patch: `git apply -R --3way` is accepted by git too
        let r = apply_exec(dir, patch, &["--3way"], o, false)?;
        let conflicted = unmerged(dir);
        if r.ok() && conflicted.is_empty() {
            return Ok(ApplyOutcome { status: "ok".into(), method: "3way".into(), conflicted, output: r.text() });
        }
        if !conflicted.is_empty() {
            return Ok(ApplyOutcome { status: "conflict".into(), method: "3way".into(), conflicted, output: r.text() });
        }
        return Err(clean_error(&r.text()));
    }
    Err(clean_error(&first.text()))
}

fn unmerged(dir: &str) -> Vec<String> {
    crate::gitbranch::unmerged_files(dir)
}

/// What git said, with the "Checking patch" noise and the hint lines dropped.
fn clean_error(t: &str) -> String {
    let lines: Vec<&str> = t.lines().filter(|l| !l.starts_with("Checking patch") && !l.starts_with("hint:") && !l.trim().is_empty()).collect();
    if lines.is_empty() { t.trim().to_string() } else { lines.join("\n") }
}

// ---------------------------------------------------------------------------------------------
// snapshots (the 撤销 of the file-level actions)
// ---------------------------------------------------------------------------------------------

struct FileSnap {
    path: String,
    before: Option<Vec<u8>>,
    after: Option<Vec<u8>>,
}

struct Snapshot {
    dir: String,
    files: Vec<FileSnap>,
    /// The index entries of the files before (`mode sha stage\tpath`), per file.
    index: Vec<(String, Vec<String>)>,
}

static SNAPS: Mutex<Option<HashMap<String, Snapshot>>> = Mutex::new(None);
static SNAP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// The state of `paths` before an action (`None`: too big to keep, there is no undo).
pub struct Before(Vec<FileSnap>, Vec<(String, Vec<String>)>, String);

pub fn snapshot_before(dir: &str, paths: &[String]) -> Option<Before> {
    let mut total = 0u64;
    let mut files = vec![];
    let mut index = vec![];
    for p in paths {
        let abs = safe_rel(dir, p).ok()?;
        let bytes = match std::fs::symlink_metadata(&abs) {
            Ok(m) if m.is_file() => {
                if m.len() > SNAP_FILE_MAX {
                    return None;
                }
                total += m.len();
                Some(std::fs::read(&abs).ok()?)
            }
            Ok(_) => return None,
            Err(_) => None,
        };
        if total > SNAP_TOTAL_MAX {
            return None;
        }
        let spec = format!(":(literal){p}");
        let ls = read(dir, &["ls-files", "-s", "-z", "--", &spec]).unwrap_or_default();
        index.push((p.clone(), ls.split('\0').filter(|l| !l.is_empty()).map(str::to_string).collect()));
        files.push(FileSnap { path: p.clone(), before: bytes, after: None });
    }
    Some(Before(files, index, dir.to_string()))
}

/// Remember the state after the action too; returns the id for `undo`.
pub fn snapshot_commit(b: Before) -> Option<String> {
    let Before(mut files, index, dir) = b;
    for f in &mut files {
        let abs = safe_rel(&dir, &f.path).ok()?;
        f.after = match std::fs::symlink_metadata(&abs) {
            Ok(m) if m.is_file() => Some(std::fs::read(&abs).ok()?),
            Ok(_) => return None,
            Err(_) => None,
        };
    }
    if files.iter().all(|f| f.before == f.after) {
        return None;
    }
    let id = format!("undo-{}", SNAP_SEQ.fetch_add(1, std::sync::atomic::Ordering::SeqCst));
    let mut g = SNAPS.lock().unwrap();
    let m = g.get_or_insert_with(HashMap::new);
    if m.len() > 20 {
        let first = m.keys().min().cloned();
        if let Some(k) = first {
            m.remove(&k);
        }
    }
    m.insert(id.clone(), Snapshot { dir, files, index });
    Some(id)
}

/// Put the files back as they were before the action, unless one of them changed since.
pub fn undo(dir: &str, id: &str) -> Result<usize, String> {
    let snap = {
        let g = SNAPS.lock().unwrap();
        let s = g.as_ref().and_then(|m| m.get(id));
        let Some(s) = s else { return Err(tr!("这次操作已经不能撤销了", "This operation can no longer be undone").into()) };
        if gitops::safe_rel(dir, "x").is_err() || crate::paths::norm_path(&s.dir) != crate::paths::norm_path(dir) {
            return Err(tr!("这次操作不属于这个工作树", "This operation doesn't belong to this worktree").into());
        }
        Snapshot { dir: s.dir.clone(), files: s.files.iter().map(|f| FileSnap { path: f.path.clone(), before: f.before.clone(), after: f.after.clone() }).collect(), index: s.index.clone() }
    };
    let lock = gitops::dir_lock(dir);
    let _g = lock.lock().unwrap();
    for f in &snap.files {
        let abs = safe_rel(dir, &f.path)?;
        let now = std::fs::read(&abs).ok();
        if now != f.after {
            return Err(trf!("{} 在这次操作之后又改过了，不能撤销（会覆盖你的更改）", "{} changed after this operation; it can't be undone (that would overwrite your changes)", f.path));
        }
    }
    let mut n = 0;
    for f in &snap.files {
        let abs = safe_rel(dir, &f.path)?;
        match &f.before {
            Some(b) => {
                if std::fs::symlink_metadata(&abs).is_ok_and(|m| m.file_type().is_symlink() || m.is_dir()) {
                    return Err(trf!("{} 不是普通文件，不能写入", "{} isn't a regular file and can't be written", f.path));
                }
                if let Some(p) = abs.parent() {
                    let _ = std::fs::create_dir_all(p);
                }
                std::fs::write(&abs, b).map_err(|e| trf!("无法写入 {}：{e}", "Couldn't write {}: {e}", f.path))?;
            }
            None => {
                let _ = std::fs::remove_file(&abs);
            }
        }
        n += 1;
    }
    // the index entries, conflict stages included, as they were
    for (path, lines) in &snap.index {
        let spec = format!(":(literal){path}");
        let _ = exec(dir, &["rm", "--cached", "-q", "--ignore-unmatch", "-f", "--", &spec], &Opts::default());
        if !lines.is_empty() {
            let mut input = String::new();
            for l in lines {
                input.push_str(l);
                input.push('\0');
            }
            let _ = exec(dir, &["update-index", "-z", "--index-info"], &Opts { stdin: Some(input.into_bytes()), ..Default::default() });
        }
    }
    SNAPS.lock().unwrap().as_mut().map(|m| m.remove(id));
    Ok(n)
}

// ---------------------------------------------------------------------------------------------
// the changes of a commit, applied to the worktree
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct ChangesRequest {
    pub rev: String,
    pub files: Vec<String>,
    /// `pick` (apply them) or `revert` (take them away).
    pub mode: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChangesOutcome {
    /// `ok` or `conflict`.
    pub status: String,
    pub applied: usize,
    pub conflicted: Vec<String>,
    pub output: String,
    pub undo_id: Option<String>,
    pub method: String,
}

fn parent_or_empty(dir: &str, full: &str) -> String {
    read(dir, &["rev-parse", "--verify", "--quiet", &format!("{full}^")]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).unwrap_or_else(|| EMPTY_TREE.to_string())
}

fn check_files(dir: &str, files: &[String]) -> Result<(), String> {
    if files.is_empty() {
        return Err(tr!("没有选中文件", "No files selected").into());
    }
    for f in files {
        safe_rel(dir, f)?;
    }
    Ok(())
}

fn literal(files: &[String]) -> Vec<String> {
    files.iter().map(|f| format!(":(literal){f}")).collect()
}

/// The refusal before anything happens: a merge / rebase in progress, an unknown commit, files the commit did not touch.
pub fn check_changes(dir: &str, req: &ChangesRequest) -> Result<(String, String), String> {
    if !matches!(req.mode.as_str(), "pick" | "revert") {
        return Err(trf!("未知的操作：{}", "Unknown operation: {}", req.mode));
    }
    check_files(dir, &req.files)?;
    if let Some(why) = gitops::busy_refusal(dir, if req.mode == "pick" { tr!("优选更改", "cherry-pick changes") } else { tr!("还原更改", "revert changes") }) {
        return Err(why);
    }
    let rev = crate::gitbranch::safe_ref(&req.rev)?;
    let full = read(dir, &["rev-parse", "--verify", "--quiet", &format!("{rev}^{{commit}}")]).map_err(|_| trf!("找不到提交 {rev}", "Commit {rev} not found"))?.trim().to_string();
    let parent = parent_or_empty(dir, &full);
    let spec = literal(&req.files);
    let mut args = vec!["diff", "--name-only", "--no-renames", &parent, &full, "--"];
    args.extend(spec.iter().map(String::as_str));
    let changed: Vec<String> = read(dir, &args)?.lines().map(str::to_string).collect();
    let missing: Vec<&String> = req.files.iter().filter(|f| !changed.iter().any(|c| c == *f)).collect();
    if !missing.is_empty() {
        return Err(trf!("这个提交没有更改 {}", "This commit doesn't change {}", missing.iter().take(3).map(|s| s.as_str()).collect::<Vec<_>>().join(tr!("、", ", "))));
    }
    Ok((full, parent))
}

/// Apply (`pick`) or take away (`revert`) what commit `rev` did to `files`, in the worktree; nothing is committed.
pub fn apply_changes(dir: &str, req: &ChangesRequest) -> Result<ChangesOutcome, String> {
    let (full, parent) = check_changes(dir, req)?;
    let lock = gitops::dir_lock(dir);
    let _g = lock.lock().unwrap();
    let spec = literal(&req.files);
    let (a, b) = if req.mode == "pick" { (parent.as_str(), full.as_str()) } else { (full.as_str(), parent.as_str()) };
    // (a revert goes from the commit to its parent: with an empty-tree parent that deletes the files)
    let mut args = vec!["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", a, b, "--"];
    args.extend(spec.iter().map(String::as_str));
    let patch = exec(dir, &args, &Opts { read: true, ..Default::default() })?;
    if !patch.ok() {
        return Err(patch.text());
    }
    let text = patch.out();
    let before = snapshot_before(dir, &req.files);
    let o = apply(dir, &text, &ApplyOpts { three_way: true, ..Default::default() })?;
    let undo_id = before.and_then(snapshot_commit);
    Ok(ChangesOutcome { status: o.status, applied: req.files.len(), conflicted: o.conflicted, output: o.output, undo_id, method: o.method })
}

#[derive(Debug, Clone, Deserialize)]
pub struct VersionFile {
    /// The path in the worktree.
    pub file: String,
    /// The path in `rev` (differs after a rename).
    pub rev_path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct VersionsOutcome {
    pub restored: usize,
    /// Files that had uncommitted changes (they were overwritten).
    pub were_dirty: Vec<String>,
    pub undo_id: Option<String>,
}

pub fn check_versions(dir: &str, rev: &str, files: &[VersionFile]) -> Result<String, String> {
    let names: Vec<String> = files.iter().map(|f| f.file.clone()).collect();
    check_files(dir, &names)?;
    if let Some(why) = gitops::busy_refusal(dir, tr!("获取文件的版本", "get file versions")) {
        return Err(why);
    }
    let mut full = String::new();
    for f in files {
        full = crate::gitfile::check_restore(dir, &f.file, rev, &f.rev_path)?;
    }
    Ok(full)
}

/// Write the version of `rev` into each file (the worktree only; nothing is staged or committed).
pub fn get_versions(dir: &str, rev: &str, files: &[VersionFile]) -> Result<VersionsOutcome, String> {
    check_versions(dir, rev, files)?;
    let names: Vec<String> = files.iter().map(|f| f.file.clone()).collect();
    let before = snapshot_before(dir, &names);
    let mut were_dirty = vec![];
    for f in files {
        let o = crate::gitfile::restore_version(dir, &f.file, rev, &f.rev_path)?;
        if o.was_dirty {
            were_dirty.push(f.file.clone());
        }
    }
    Ok(VersionsOutcome { restored: files.len(), were_dirty, undo_id: before.and_then(snapshot_commit) })
}

// ---------------------------------------------------------------------------------------------
// creating patches
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct PatchSel {
    pub path: String,
    #[serde(default)]
    pub from: Option<String>,
    /// Only these blocks (a unified diff against HEAD's version). Absent: the whole file.
    #[serde(default)]
    pub patch: Option<String>,
    #[serde(default)]
    pub untracked: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct PatchText {
    pub text: String,
    pub files: usize,
    pub binary: usize,
}

/// The diff of the file `path` in the worktree against HEAD (all of it: staged and not) as a patch that `git apply` takes.
pub fn file_patch(dir: &str, sel: &PatchSel) -> Result<String, String> {
    safe_rel(dir, &sel.path)?;
    if let Some(f) = &sel.from {
        safe_rel(dir, f)?;
    }
    if let Some(p) = &sel.patch {
        return Ok(p.clone());
    }
    if sel.untracked {
        let o = exec(dir, &["diff", "--no-index", "--binary", "--full-index", "--no-ext-diff", "--", "/dev/null", &sel.path], &Opts { read: true, ..Default::default() })?;
        // (exit code 1: there is a difference)
        if o.code != Some(1) && !o.ok() {
            return Err(o.text());
        }
        return Ok(o.out());
    }
    let base = if gitops::has_head(dir) { "HEAD" } else { EMPTY_TREE };
    let mut args: Vec<String> = ["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", base, "--"].map(String::from).to_vec();
    args.push(format!(":(literal){}", sel.path));
    if let Some(f) = &sel.from {
        args.push(format!(":(literal){f}"));
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let o = exec(dir, &refs, &Opts { read: true, ..Default::default() })?;
    if !o.ok() {
        return Err(o.text());
    }
    Ok(o.out())
}

/// One patch with the files (the blocks) the changes list has selected.
pub fn create_patch(dir: &str, files: &[PatchSel]) -> Result<PatchText, String> {
    if files.is_empty() {
        return Err(tr!("没有选中要导出的文件", "No files selected to export").into());
    }
    let mut text = String::new();
    let mut n = 0;
    let mut binary = 0;
    for f in files {
        let mut p = file_patch(dir, f)?;
        if p.trim().is_empty() {
            continue;
        }
        if !p.ends_with('\n') {
            p.push('\n');
        }
        if p.contains("\nGIT binary patch\n") {
            binary += 1;
        }
        text.push_str(&p);
        n += 1;
    }
    if n == 0 {
        return Err(tr!("选中的文件没有可导出的更改", "The selected files have no changes to export").into());
    }
    Ok(PatchText { text, files: n, binary })
}

#[derive(Debug, Clone, Serialize)]
pub struct PatchFile {
    pub name: String,
    pub text: String,
}

fn slug(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        if c.is_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let t = out.trim_matches('-');
    t.chars().take(52).collect::<String>().trim_matches('-').to_string()
}

/// `git format-patch` of each commit (oldest first): the text to save (`name` is the file name git would use).
pub fn commit_patches(dir: &str, hashes: &[String]) -> Result<Vec<PatchFile>, String> {
    if hashes.is_empty() {
        return Err(tr!("没有选中提交", "No commits selected").into());
    }
    let mut out = vec![];
    for (i, h) in hashes.iter().enumerate() {
        let full = crate::gitlogops::full_hash(dir, h)?;
        let o = exec(dir, &["format-patch", "--stdout", "--binary", "--full-index", "-1", "--no-signature", &full], &Opts { read: true, ..Default::default() })?;
        if !o.ok() {
            return Err(o.text());
        }
        let subject = read(dir, &["log", "-1", "--format=%s", &full]).unwrap_or_default();
        out.push(PatchFile { name: format!("{:04}-{}.patch", i + 1, slug(subject.trim())), text: o.out() });
    }
    Ok(out)
}

/// A file the user chose (the save dialog): written as it is. Never inside a `.git` directory.
pub fn save_text(dest: &str, text: &str) -> Result<(), String> {
    let p = Path::new(dest);
    if !p.is_absolute() {
        return Err(tr!("需要完整的文件路径", "A full file path is needed").into());
    }
    if p.components().any(|c| c.as_os_str().to_string_lossy().eq_ignore_ascii_case(".git")) {
        return Err(tr!("不能写进 .git 目录", "Can't write into the .git folder").into());
    }
    if p.is_dir() {
        return Err(tr!("这是一个文件夹", "This is a folder").into());
    }
    match p.parent() {
        Some(par) if par.is_dir() => {}
        _ => return Err(tr!("目标文件夹不存在", "The target folder does not exist").into()),
    }
    std::fs::write(p, text.as_bytes()).map_err(|e| trf!("无法写入 {dest}：{e}", "Couldn't write {dest}: {e}"))
}

/// A patch file the user chose in the open dialog (at most 8 MB, as text).
pub fn read_text(src: &str) -> Result<String, String> {
    let p = Path::new(src);
    if !p.is_absolute() {
        return Err(tr!("需要完整的文件路径", "A full file path is needed").into());
    }
    let m = std::fs::metadata(p).map_err(|e| trf!("无法读取 {src}：{e}", "Couldn't read {src}: {e}"))?;
    if !m.is_file() {
        return Err(tr!("这不是一个文件", "This isn't a file").into());
    }
    if m.len() > 8 * 1024 * 1024 {
        return Err(tr!("文件超过 8 MB，不像是一个补丁", "The file is over 8 MB; it doesn't look like a patch").into());
    }
    let b = std::fs::read(p).map_err(|e| trf!("无法读取 {src}：{e}", "Couldn't read {src}: {e}"))?;
    Ok(String::from_utf8_lossy(&b).into_owned())
}

// ---------------------------------------------------------------------------------------------
// checking and applying a patch (the dialog)
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct PatchFileInfo {
    pub path: String,
    pub from: Option<String>,
    /// `added`, `modified`, `deleted` or `renamed`.
    pub kind: String,
    pub added: Option<u32>,
    pub removed: Option<u32>,
    pub binary: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct PatchCheck {
    pub files: Vec<PatchFileInfo>,
    /// `git apply --check` is happy.
    pub clean: bool,
    /// It only works with `--3way`.
    pub clean_3way: bool,
    /// What git said when it is not (the first lines).
    pub problem: String,
    /// The text is a `format-patch` mail (it can be applied as commits).
    pub mbox: bool,
    pub subjects: Vec<String>,
}

fn is_mbox(text: &str) -> bool {
    let first = text.lines().next().unwrap_or("");
    first.starts_with("From ") && first.len() > 45 && text.contains("\nSubject: ")
}

fn mbox_subjects(text: &str) -> Vec<String> {
    let mut out = vec![];
    let mut in_head = false;
    for l in text.lines() {
        if l.starts_with("From ") && l.len() > 45 && l.as_bytes()[5..45].iter().all(u8::is_ascii_hexdigit) {
            in_head = true;
        } else if in_head && let Some(s) = l.strip_prefix("Subject: ") {
            let s = s.trim();
            let s = match (s.starts_with("[PATCH"), s.find(']')) {
                (true, Some(e)) => s[e + 1..].trim(),
                _ => s,
            };
            out.push(s.to_string());
            in_head = false;
        }
    }
    out
}

/// What a patch would do to this worktree.
pub fn check_patch(dir: &str, text: &str) -> Result<PatchCheck, String> {
    if text.trim().is_empty() {
        return Err(tr!("补丁是空的", "The patch is empty").into());
    }
    if !text.contains("diff --git ") && !text.contains("\n--- ") && !text.starts_with("--- ") {
        return Err(tr!("这不是一个补丁（找不到 diff）", "This isn't a patch (no diff found)").into());
    }
    let run = |extra: &[&str]| -> Result<gitops::Output, String> {
        let mut a = vec!["apply", "--whitespace=nowarn"];
        a.extend_from_slice(extra);
        a.push("-");
        exec(dir, &a, &Opts { stdin: Some(text.as_bytes().to_vec()), read: true, ..Default::default() })
    };
    let num = run(&["--numstat", "--summary", "-z"])?;
    if !num.ok() {
        return Err(trf!("补丁格式有问题：{}", "The patch is malformed: {}", clean_error(&num.text())));
    }
    // numstat -z: `added\tremoved\tpath\0`, a rename: `added\tremoved\t\0old\0new\0`; the summary lines follow
    let out = num.out();
    let mut parts = out.split('\0').peekable();
    let mut files: Vec<PatchFileInfo> = vec![];
    let mut summary: Vec<String> = vec![];
    while let Some(p) = parts.next() {
        if p.is_empty() {
            continue;
        }
        let f: Vec<&str> = p.splitn(3, '\t').collect();
        if f.len() == 3 && (f[0] == "-" || f[0].parse::<u32>().is_ok()) && (f[1] == "-" || f[1].parse::<u32>().is_ok()) {
            let (path, from) = if f[2].is_empty() {
                let old = parts.next().unwrap_or("").to_string();
                let new = parts.next().unwrap_or("").to_string();
                (new, Some(old))
            } else {
                (f[2].to_string(), None)
            };
            let binary = f[0] == "-";
            files.push(PatchFileInfo { kind: if from.is_some() { "renamed".into() } else { "modified".into() }, path, from, added: f[0].parse().ok(), removed: f[1].parse().ok(), binary });
        } else {
            summary.push(p.to_string());
        }
    }
    // renames (their old names) are read from the patch itself
    for sec in split_patch(text) {
        if let (Some(from), Some(f)) = (sec.from.clone(), files.iter_mut().find(|f| f.path == sec.path)) {
            f.kind = "renamed".into();
            f.from = Some(from);
        }
    }
    for l in summary.iter().flat_map(|s| s.lines()) {
        let l = l.trim();
        if let Some(r) = l.strip_prefix("create mode ").and_then(|r| r.split_once(' ')) {
            if let Some(f) = files.iter_mut().find(|f| f.path == r.1) {
                f.kind = "added".into();
            }
        } else if let Some(r) = l.strip_prefix("delete mode ").and_then(|r| r.split_once(' '))
            && let Some(f) = files.iter_mut().find(|f| f.path == r.1)
        {
            f.kind = "deleted".into();
        }
    }
    let chk = run(&["--check"])?;
    let clean = chk.ok();
    let clean_3way = !clean && !is_mbox(text) && run(&["--check", "--3way"]).map(|o| o.ok()).unwrap_or(false);
    let problem = if clean { String::new() } else { clean_error(&chk.text()).lines().take(6).collect::<Vec<_>>().join("\n") };
    let mbox = is_mbox(text);
    Ok(PatchCheck { files, clean, clean_3way, problem, mbox, subjects: if mbox { mbox_subjects(text) } else { vec![] } })
}

#[derive(Debug, Clone, Deserialize)]
pub struct PatchApplyRequest {
    pub text: String,
    #[serde(default)]
    pub three_way: bool,
    #[serde(default)]
    pub index: bool,
    /// Apply a `format-patch` mail as commits (`git am --3way`).
    #[serde(default)]
    pub as_commits: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct PatchApplyOutcome {
    /// `ok`, `conflict` (the worktree has conflicts; with `as_commits` an `am` is in progress).
    pub status: String,
    pub conflicted: Vec<String>,
    pub output: String,
    pub files: usize,
    pub commits: usize,
    pub undo_id: Option<String>,
    pub method: String,
}

pub fn check_apply(dir: &str, req: &PatchApplyRequest) -> Result<PatchCheck, String> {
    if let Some(why) = gitops::busy_refusal(dir, tr!("应用补丁", "patch application")) {
        return Err(why);
    }
    let c = check_patch(dir, &req.text)?;
    if req.as_commits {
        if !c.mbox {
            return Err(tr!("这个补丁不是 git format-patch 的格式，不能作为提交应用", "This patch isn't in git format-patch format, so it can't be applied as commits").into());
        }
        gitops::identity_ok(dir)?;
        if !crate::gitbranch::dirty_lines(dir).is_empty() {
            return Err(tr!("作为提交应用要求工作区是干净的：先提交或储藏当前的更改", "Applying as commits needs a clean working tree: commit or stash the current changes first").into());
        }
    } else if !c.clean && !(req.three_way && c.clean_3way) {
        return Err(if c.problem.is_empty() { tr!("补丁不能干净地应用", "The patch doesn't apply cleanly").into() } else { trf!("补丁不能干净地应用：\n{}", "The patch doesn't apply cleanly:\n{}", c.problem) });
    }
    Ok(c)
}

/// Apply a patch: to the worktree (`git apply`, with the undo of the file-level actions) or as commits (`git am`).
pub fn apply_patch(dir: &str, req: &PatchApplyRequest) -> Result<PatchApplyOutcome, String> {
    let c = check_apply(dir, req)?;
    let lock = gitops::dir_lock(dir);
    let _g = lock.lock().unwrap();
    if req.as_commits {
        let o = exec(dir, &["am", "--3way", "--keep-cr", "--no-gpg-sign"], &Opts { stdin: Some(req.text.as_bytes().to_vec()), ..Default::default() })?;
        let text = o.text();
        if o.ok() {
            return Ok(PatchApplyOutcome { status: "ok".into(), conflicted: vec![], output: text, files: c.files.len(), commits: c.subjects.len().max(1), undo_id: None, method: "am".into() });
        }
        if gitops::operation_of(dir).as_deref() == Some("am") {
            return Ok(PatchApplyOutcome { status: "conflict".into(), conflicted: unmerged(dir), output: text, files: c.files.len(), commits: c.subjects.len().max(1), undo_id: None, method: "am".into() });
        }
        return Err(clean_error(&text));
    }
    let paths: Vec<String> = c.files.iter().flat_map(|f| std::iter::once(f.path.clone()).chain(f.from.clone())).collect();
    let before = snapshot_before(dir, &paths);
    let o = apply(dir, &req.text, &ApplyOpts { three_way: req.three_way, index: req.index, reverse: false })?;
    let undo_id = before.and_then(snapshot_commit);
    Ok(PatchApplyOutcome { status: o.status, conflicted: o.conflicted, output: o.output, files: c.files.len(), commits: 0, undo_id, method: o.method })
}

#[cfg(test)]
mod tests;
