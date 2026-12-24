//! The Git module: the shelf (IDEA's Shelve), next to the stash.
//!
//! A shelved item is a directory `<git common dir>/kovra-shelf/<id>/` with `patch.diff` (all the changes as one `git diff` output, new
//! untracked files included as "new file" diffs: their whole content is in there, binary ones in git's binary format) and `meta.json`.
//! It lives outside the worktree and outside the history, and every worktree of the repository sees the same list. Shelving removes the
//! changes from the worktree; restoring applies the patch again (`gitpatch::apply`: exact, a little fuzz, then `--3way`).

use crate::gitops::{self, exec, read, safe_rel, FileDiff, Opts};
use crate::gitpatch::{self, split_patch, ApplyOpts, PatchSel, Section};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

const TRASH_DAYS: u64 = 7;
/// An item that was never given its final name is taken for abandoned (and listed) after this time.
const LEFTOVER_MS: i64 = 60_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShelfFile {
    pub path: String,
    #[serde(default)]
    pub from: Option<String>,
    /// `modified`, `added`, `deleted` or `renamed`.
    pub status: String,
    #[serde(default)]
    pub binary: bool,
    /// Only some blocks of the file were shelved.
    #[serde(default)]
    pub partial: bool,
    #[serde(default)]
    pub added: Option<u32>,
    #[serde(default)]
    pub removed: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShelfItem {
    pub id: String,
    pub name: String,
    /// Milliseconds since 1970.
    pub time: i64,
    /// HEAD when it was shelved (the commit the patch applies to).
    pub base: String,
    /// The worktree it came from.
    pub worktree: String,
    pub files: Vec<ShelfFile>,
}

/// One file of a request to shelve.
#[derive(Debug, Clone, Deserialize)]
pub struct ShelfSel {
    pub path: String,
    #[serde(default)]
    pub from: Option<String>,
    /// `modified`, `added`, `deleted`, `renamed` or `untracked` (the kind of the entry in the changes list).
    pub kind: String,
    /// Only these blocks: a unified diff against HEAD's version of the file.
    #[serde(default)]
    pub patch: Option<String>,
    /// With `patch`: the blocks that stay (a unified diff against HEAD's version): the worktree file becomes HEAD's version with these.
    #[serde(default)]
    pub keep: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ShelfRequest {
    pub name: String,
    pub files: Vec<ShelfSel>,
}

fn shelf_dir(dir: &str) -> Result<PathBuf, String> {
    let g = read(dir, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
    Ok(PathBuf::from(g.trim()).join("kovra-shelf"))
}

fn valid_id(id: &str) -> Result<(), String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(tr!("搁置项的编号不对", "Invalid shelf id").into());
    }
    Ok(())
}

fn item_dir(dir: &str, id: &str) -> Result<PathBuf, String> {
    valid_id(id)?;
    Ok(shelf_dir(dir)?.join(id))
}

fn load_meta(d: &Path) -> Result<ShelfItem, String> {
    let t = std::fs::read_to_string(d.join("meta.json")).map_err(|_| tr!("这个搁置项已经不存在", "This shelf no longer exists").to_string())?;
    serde_json::from_str(&t).map_err(|e| trf!("搁置项的说明文件坏了：{e}", "The shelf's description file is damaged: {e}"))
}

/// Replace the file `name` of an item in one step.
fn save_file(d: &Path, name: &str, data: &[u8]) -> Result<(), String> {
    let tmp = d.join(format!("{name}.tmp"));
    std::fs::write(&tmp, data).and_then(|()| std::fs::rename(&tmp, d.join(name))).map_err(|e| trf!("无法保存搁置项：{e}", "Couldn't save the shelf: {e}"))
}

fn save_meta(d: &Path, m: &ShelfItem) -> Result<(), String> {
    save_file(d, "meta.json", serde_json::to_string_pretty(m).map_err(|e| e.to_string())?.as_bytes())
}

/// The sections of an item's patch. Items made while `diff.noprefix` or `diff.mnemonicPrefix` was set have other prefixes than the
/// `a/` and `b/` that `git apply` expects: those are written anew.
fn load_sections(d: &Path, m: &ShelfItem) -> Result<Vec<Section>, String> {
    let patch = std::fs::read(d.join("patch.diff")).map_err(|e| trf!("读不到补丁：{e}", "Couldn't read the patch: {e}"))?;
    let known: Vec<&String> = m.files.iter().flat_map(|f| std::iter::once(&f.path).chain(f.from.iter())).collect();
    let mut secs = split_patch(&patch);
    for s in &mut secs {
        let line = s.text.split(|&b| b == b'\n').next().unwrap_or_default().to_vec();
        for (a, b) in [("", ""), ("c/", "w/"), ("i/", "w/"), ("1/", "2/")] {
            let Some(p) = known.iter().find(|p| line == format!("diff --git {a}{p} {b}{p}").as_bytes()) else { continue };
            // (`a/x` without prefixes looks like the file `x`: the header says which it is)
            let mut text = format!("diff --git a/{p} b/{p}\n").into_bytes();
            let mut header = true;
            for l in s.text.split_inclusive(|&b| b == b'\n').skip(1) {
                header = header && !l.starts_with(b"@@") && !l.starts_with(b"GIT binary patch");
                let tail = if p.contains(' ') { "\t" } else { "" };
                if header && l.starts_with(b"--- ") && !l.starts_with(b"--- /dev/null") {
                    text.extend(format!("--- a/{p}{tail}\n").into_bytes());
                } else if header && l.starts_with(b"+++ ") && !l.starts_with(b"+++ /dev/null") {
                    text.extend(format!("+++ b/{p}{tail}\n").into_bytes());
                } else {
                    text.extend_from_slice(l);
                }
            }
            *s = Section { path: p.to_string(), from: None, text };
            break;
        }
    }
    Ok(secs)
}

fn join_sections<'a>(secs: impl IntoIterator<Item = &'a Section>) -> Vec<u8> {
    secs.into_iter().flat_map(|s| s.text.iter().copied()).collect()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn new_id() -> String {
    let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
    format!("{}-{:04x}", now_ms(), n & 0xffff)
}

/// Remove what was deleted more than a week ago (done whenever the list is read).
fn clean_trash(root: &Path) {
    let trash = root.join(".trash");
    let Ok(rd) = std::fs::read_dir(&trash) else { return };
    let limit = std::time::Duration::from_secs(TRASH_DAYS * 86_400);
    for e in rd.flatten() {
        let stamp = std::fs::read_to_string(e.path().join("deleted")).ok().and_then(|t| t.trim().parse::<i64>().ok());
        let old = match stamp {
            Some(ms) => now_ms().saturating_sub(ms) as u64 > limit.as_millis() as u64,
            None => e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age > limit),
        };
        if old {
            let _ = std::fs::remove_dir_all(e.path());
        }
    }
}

/// Give an item that is complete but still has the hidden name it was written under (Kovra ended in between, or the rename failed) its
/// name, so that it is in the list: its patch may be the only copy of the changes.
fn adopt_leftovers(root: &Path) {
    let Ok(rd) = std::fs::read_dir(root) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let Some(id) = name.strip_prefix('.').and_then(|n| n.strip_suffix(".tmp")) else { continue };
        let Ok(m) = load_meta(&e.path()) else { continue };
        let holds_patch = std::fs::metadata(e.path().join("patch.diff")).is_ok_and(|p| p.len() > 0);
        if m.id == id && valid_id(id).is_ok() && holds_patch && now_ms() - m.time > LEFTOVER_MS && !root.join(id).exists() {
            let _ = std::fs::rename(e.path(), root.join(id));
        }
    }
}

pub fn list(dir: &str) -> Result<Vec<ShelfItem>, String> {
    let root = shelf_dir(dir)?;
    if !root.is_dir() {
        return Ok(vec![]);
    }
    clean_trash(&root);
    adopt_leftovers(&root);
    let mut out: Vec<ShelfItem> = vec![];
    for e in std::fs::read_dir(&root).map_err(|e| e.to_string())?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || !e.path().is_dir() {
            continue;
        }
        if let Ok(m) = load_meta(&e.path()) {
            out.push(m);
        }
    }
    out.sort_by(|a, b| b.time.cmp(&a.time).then(b.id.cmp(&a.id)));
    Ok(out)
}

pub fn patch_of(dir: &str, id: &str) -> Result<String, String> {
    let d = item_dir(dir, id)?;
    let meta = load_meta(&d)?;
    Ok(gitpatch::to_text(&join_sections(&load_sections(&d, &meta)?)))
}

/// `git <args>` with a private index file (the real index is not touched): for computing the result of a patch.
struct TempIndex {
    path: PathBuf,
}

impl TempIndex {
    fn new(dir: &str, base: &str) -> Result<Self, String> {
        static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!("kovra-index-{}-{n}", std::process::id()));
        let t = TempIndex { path };
        let o = exec(dir, &["read-tree", base], &Opts { env: t.env(), read: true, ..Default::default() })?;
        if !o.ok() {
            return Err(o.text());
        }
        Ok(t)
    }
    fn env(&self) -> Vec<(String, String)> {
        vec![("GIT_INDEX_FILE".into(), self.path.to_string_lossy().into_owned())]
    }
    /// Apply `patch` to the entries of the temporary index.
    fn apply(&self, dir: &str, patch: &[u8]) -> Result<(), String> {
        let o = exec(dir, &["apply", "--cached", "--whitespace=nowarn", "-"], &Opts { env: self.env(), stdin: Some(patch.to_vec()), ..Default::default() })?;
        if o.ok() { Ok(()) } else { Err(o.text()) }
    }
    /// The file as it would be written to the worktree (line endings per the attributes of the repository), `None` when it is not there.
    fn worktree_bytes(&self, dir: &str, path: &str) -> Result<Option<Vec<u8>>, String> {
        let spec = format!(":(literal){path}");
        let ls = exec(dir, &["ls-files", "-s", "--", &spec], &Opts { env: self.env(), read: true, ..Default::default() })?;
        if ls.out().trim().is_empty() {
            return Ok(None);
        }
        let blob = format!(":0:{path}");
        let path_arg = format!("--path={path}");
        let o = exec(dir, &["cat-file", "--filters", &path_arg, &blob], &Opts { env: self.env(), read: true, ..Default::default() })?;
        if !o.ok() {
            return Err(o.text());
        }
        Ok(Some(o.stdout))
    }
}

impl Drop for TempIndex {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
        let _ = std::fs::remove_file(self.path.with_extension("lock"));
    }
}

fn head_label(dir: &str) -> Result<String, String> {
    Ok(read(dir, &["rev-parse", "HEAD"]).map_err(|_| tr!("这个仓库还没有提交，不能搁置", "This repository has no commits yet, so nothing can be shelved").to_string())?.trim().to_string())
}

fn status_of_kind(kind: &str) -> &'static str {
    match kind {
        "added" | "untracked" => "added",
        "deleted" => "deleted",
        "renamed" => "renamed",
        _ => "modified",
    }
}

/// The refusals before anything is touched.
pub fn check_create(dir: &str, req: &ShelfRequest) -> Result<(), String> {
    if req.files.is_empty() {
        return Err(tr!("没有选中要搁置的文件", "No files selected to shelve").into());
    }
    if req.name.trim().is_empty() {
        return Err(tr!("请给这个搁置项起个名字", "Give the shelf a name").into());
    }
    if let Some(why) = gitops::busy_refusal(dir, tr!("搁置", "shelve")) {
        return Err(why);
    }
    head_label(dir)?;
    for f in &req.files {
        safe_rel(dir, &f.path)?;
        if let Some(o) = &f.from {
            safe_rel(dir, o)?;
        }
        if !matches!(f.kind.as_str(), "modified" | "added" | "deleted" | "renamed" | "untracked") {
            return Err(trf!("{} 的状态不能搁置（{}）", "{} can't be shelved in its state ({})", f.path, f.kind));
        }
        if f.patch.is_some() && f.keep.is_none() {
            return Err(trf!("{} 只搁置了一部分块，但没有给出留下的部分", "Only some hunks of {} were shelved, but the remaining part is missing", f.path));
        }
    }
    let st = gitops::status(dir, false)?;
    for f in &req.files {
        if st.entries.iter().any(|e| e.kind == "conflicted" && e.path == f.path) {
            return Err(trf!("{} 还有冲突，先解决冲突", "{} still has conflicts; resolve them first", f.path));
        }
        // the file that `git rm --cached` left on the disk is in no patch, and taking the deletion back would write over it
        if st.entries.iter().any(|e| e.index == "D" && e.path == f.path) && safe_rel(dir, &f.path)?.is_file() {
            return Err(trf!("{} 已经取消跟踪（git rm --cached），但文件还在，不能搁置：先提交这个删除，或者回滚它", "{} is no longer tracked (git rm --cached) but still on the disk, so it can't be shelved: commit the deletion or roll it back first", f.path));
        }
        // (a second file made under the old name, or on Windows and macOS a rename of upper and lower case only)
        if let Some(o) = f.from.as_deref().filter(|_| f.kind == "renamed")
            && safe_rel(dir, o)?.exists()
        {
            return Err(trf!("{} 是从 {o} 重命名来的，而 {o} 这个名字下还有文件（只改了大小写也算），不能搁置：先提交这个重命名，或者回滚它", "{} was renamed from {o} and there's still a file named {o} (a rename that only changes the case counts too), so it can't be shelved: commit the rename or roll it back first", f.path));
        }
    }
    Ok(())
}

/// Shelve: save the item, then take the changes out of the worktree. The item is a listed one before the first file changes and stays
/// whatever happens after that; the error then names the files that could not be taken out.
pub fn create(dir: &str, req: &ShelfRequest) -> Result<ShelfItem, String> {
    check_create(dir, req)?;
    let lock = gitops::dir_lock(dir);
    let _g = lock.lock().unwrap();
    let base = head_label(dir)?;
    // the patch of every file
    let mut patch: Vec<u8> = vec![];
    let mut files: Vec<ShelfFile> = vec![];
    for f in &req.files {
        let sel = PatchSel { path: f.path.clone(), from: f.from.clone(), patch: f.patch.clone(), untracked: f.kind == "untracked" };
        let mut p = gitpatch::file_patch(dir, &sel)?;
        if p.trim_ascii().is_empty() {
            continue;
        }
        if !p.ends_with(b"\n") {
            p.push(b'\n');
        }
        let binary = gitpatch::contains(&p, b"\nGIT binary patch\n");
        let (mut a, mut r) = (0u32, 0u32);
        for l in p.split(|&b| b == b'\n') {
            if l.starts_with(b"+") && !l.starts_with(b"+++") {
                a += 1;
            } else if l.starts_with(b"-") && !l.starts_with(b"---") {
                r += 1;
            }
        }
        files.push(ShelfFile { path: f.path.clone(), from: f.from.clone(), status: status_of_kind(&f.kind).into(), binary, partial: f.patch.is_some(), added: (!binary).then_some(a), removed: (!binary).then_some(r) });
        patch.extend(p);
    }
    if files.is_empty() {
        return Err(tr!("选中的文件没有可搁置的更改", "The selected files have no changes to shelve").into());
    }
    let root = shelf_dir(dir)?;
    std::fs::create_dir_all(&root).map_err(|e| trf!("无法创建搁置目录：{e}", "Couldn't create the shelf folder: {e}"))?;
    let id = new_id();
    let item = ShelfItem { id: id.clone(), name: req.name.trim().to_string(), time: now_ms(), base, worktree: dir.to_string(), files };
    let tmp = root.join(format!(".{id}.tmp"));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).map_err(|e| trf!("无法创建搁置目录：{e}", "Couldn't create the shelf folder: {e}"))?;
    let saved = std::fs::write(tmp.join("patch.diff"), &patch)
        .map_err(|e| trf!("无法保存补丁：{e}", "Couldn't save the patch: {e}"))
        .and_then(|()| save_meta(&tmp, &item))
        .and_then(|()| std::fs::rename(&tmp, root.join(&id)).map_err(|e| trf!("无法保存搁置项：{e}", "Couldn't save the shelf: {e}")));
    if let Err(e) = saved {
        // (nothing has left the worktree yet)
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(e);
    }
    let stuck = remove_from_worktree(dir, req);
    if !stuck.is_empty() {
        let names: Vec<&str> = stuck.iter().map(|(p, _)| p.as_str()).collect();
        let why: Vec<&str> = stuck.iter().map(|(_, e)| e.as_str()).collect();
        return Err(trf!(
            "更改已经存进搁置项「{}」，但有 {} 个文件没能从工作区移走（可能正被别的程序占用）：{}。它们的更改现在两边都有：关掉占用的程序后回滚这些文件，或者删除这个搁置项。\n{}",
            "The changes are saved in the shelf “{}”, but {} files couldn't be taken out of the working tree (another program may be using them): {}. Their changes are now in both places: close that program and roll these files back, or delete the shelf.\n{}",
            item.name,
            names.len(),
            names.join(tr!("、", ", ")),
            why.join("\n")
        ));
    }
    Ok(item)
}

fn in_head(dir: &str, path: &str) -> bool {
    exec(dir, &["cat-file", "-e", &format!("HEAD:{path}")], &Opts { read: true, ..Default::default() }).map(|o| o.ok()).unwrap_or(false)
}

/// Only some blocks leave: the file becomes HEAD's version with the blocks that stay.
fn keep_blocks(dir: &str, path: &str, keep: &str) -> Result<(), String> {
    let t = TempIndex::new(dir, "HEAD")?;
    t.apply(dir, keep.as_bytes())?;
    let bytes = t.worktree_bytes(dir, path)?.ok_or_else(|| trf!("{path} 留下的部分算不出来", "The remaining part of {path} can't be worked out"))?;
    let abs = safe_rel(dir, path)?;
    if std::fs::symlink_metadata(&abs).is_ok_and(|m| m.file_type().is_symlink() || m.is_dir()) {
        return Err(trf!("{path} 不是普通文件，不能写入", "{path} isn't a regular file and can't be written"));
    }
    std::fs::write(&abs, bytes).map_err(|e| trf!("无法写入 {path}：{e}", "Couldn't write {path}: {e}"))
}

/// Run `git <args>` for all the paths at once; when that fails, for each on its own, so that one file in use does not stop the others.
fn for_paths(dir: &str, args: &[&str], paths: &[String], stuck: &mut Vec<(String, String)>) {
    let run = |p: &[String]| gitops::write_ok(dir, args, Some(literal_nul(p)));
    if paths.is_empty() || run(paths).is_ok() {
        return;
    }
    for p in paths {
        if let Err(e) = run(std::slice::from_ref(p)) {
            stuck.push((p.clone(), e));
        }
    }
}

/// Take the shelved changes out of the worktree. Returns the files that kept them, with the reason.
fn remove_from_worktree(dir: &str, req: &ShelfRequest) -> Vec<(String, String)> {
    let mut stuck: Vec<(String, String)> = vec![];
    let mut restore: Vec<String> = vec![];
    let mut rm: Vec<String> = vec![];
    for f in &req.files {
        if let Some(keep) = &f.keep {
            if let Err(e) = keep_blocks(dir, &f.path, keep) {
                stuck.push((f.path.clone(), e));
            }
            continue;
        }
        for p in std::iter::once(&f.path).chain(f.from.iter()) {
            if f.kind == "untracked" {
                match safe_rel(dir, p).and_then(|abs| match std::fs::remove_file(abs) {
                    Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(trf!("无法删除 {p}：{e}", "Couldn't delete {p}: {e}")),
                    _ => Ok(()),
                }) {
                    Ok(()) => {}
                    Err(e) => stuck.push((p.clone(), e)),
                }
            } else if in_head(dir, p) {
                restore.push(p.clone());
            } else {
                rm.push(p.clone());
            }
        }
    }
    for_paths(dir, &["restore", "--source=HEAD", "--staged", "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"], &restore, &mut stuck);
    for_paths(dir, &["rm", "-f", "-q", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"], &rm, &mut stuck);
    stuck
}

fn literal_nul(paths: &[String]) -> Vec<u8> {
    let mut v = vec![];
    for p in paths {
        v.extend_from_slice(b":(literal)");
        v.extend_from_slice(p.as_bytes());
        v.push(0);
    }
    v
}

/// Both sides of one file of an item: the version it applies to and the result.
pub fn diff(dir: &str, id: &str, file: &str) -> Result<FileDiff, String> {
    let d = item_dir(dir, id)?;
    let meta = load_meta(&d)?;
    let sec = load_sections(&d, &meta)?.into_iter().find(|s| s.path == file).ok_or_else(|| trf!("搁置项里没有 {file}", "{file} isn't in the shelf"))?;
    let info = meta.files.iter().find(|f| f.path == file);
    let old_path = sec.from.clone().unwrap_or_else(|| file.to_string());
    let mut out = FileDiff { path: file.to_string(), from: sec.from.clone(), eol_old: "none", eol_new: "none", ..Default::default() };
    if info.is_some_and(|f| f.binary) {
        out.binary = true;
        out.old_exists = info.is_some_and(|f| f.status != "added");
        out.new_exists = info.is_some_and(|f| f.status != "deleted");
        return Ok(out);
    }
    let old = gitops::blob_at(dir, &format!("{}:{old_path}", meta.base)).map_err(|e| trf!("找不到搁置时的版本（{}）：{e}", "Couldn't find the version the shelf was made from ({}): {e}", &meta.base[..meta.base.len().min(8)]))?;
    out.old_exists = old.is_some();
    out.old_size = old.as_ref().map(|b| b.len() as u64).unwrap_or(0);
    let t = TempIndex::new(dir, &meta.base)?;
    t.apply(dir, &sec.text)?;
    let new = t.worktree_bytes(dir, file)?;
    out.new_exists = new.is_some();
    out.new_size = new.as_ref().map(|b| b.len() as u64).unwrap_or(0);
    gitops::finish_texts(dir, &mut out, old, new, true);
    Ok(out)
}

#[derive(Debug, Clone, Serialize)]
pub struct RestoreOutcome {
    /// `ok` or `conflict`.
    pub status: String,
    pub conflicted: Vec<String>,
    pub files: usize,
    /// The item is gone (everything came back and it was not kept).
    pub deleted: bool,
    pub output: String,
    pub undo_id: Option<String>,
    pub method: String,
}

fn chosen(item: &ShelfItem, files: &Option<Vec<String>>) -> Result<Vec<String>, String> {
    match files {
        None => Ok(item.files.iter().map(|f| f.path.clone()).collect()),
        Some(v) => {
            if v.is_empty() {
                return Err(tr!("没有选中文件", "No files selected").into());
            }
            for p in v {
                if !item.files.iter().any(|f| &f.path == p) {
                    return Err(trf!("搁置项里没有 {p}", "{p} isn't in the shelf"));
                }
            }
            Ok(v.clone())
        }
    }
}

pub fn check_restore(dir: &str, id: &str, files: &Option<Vec<String>>) -> Result<(ShelfItem, Vec<String>, Vec<u8>), String> {
    let d = item_dir(dir, id)?;
    let item = load_meta(&d)?;
    if let Some(why) = gitops::busy_refusal(dir, tr!("恢复搁置的更改", "unshelve changes")) {
        return Err(why);
    }
    let paths = chosen(&item, files)?;
    let secs = load_sections(&d, &item)?;
    let mut text: Vec<u8> = vec![];
    for f in item.files.iter().filter(|f| paths.contains(&f.path)) {
        // (a renamed file is two sections: the old name goes away, the new one appears)
        for p in std::iter::once(&f.path).chain(f.from.iter()) {
            let s = secs.iter().find(|s| &s.path == p).ok_or_else(|| trf!("补丁里没有 {p}", "{p} isn't in the patch"))?;
            // a new file never overwrites one that is there
            if gitpatch::contains(&s.text, b"\nnew file mode ") {
                let abs = safe_rel(dir, p)?;
                if abs.exists() {
                    return Err(trf!("{p} 已经存在，恢复会覆盖它：先移走或删除这个文件", "{p} already exists and unshelving would overwrite it: move or delete it first"));
                }
            }
            text.extend_from_slice(&s.text);
        }
    }
    Ok((item, paths, text))
}

/// Bring the changes (all, or those of some files) back into the worktree. They leave the shelf unless `keep`.
pub fn restore(dir: &str, id: &str, files: Option<Vec<String>>, keep: bool) -> Result<RestoreOutcome, String> {
    let (item, paths, text) = check_restore(dir, id, &files)?;
    let lock = gitops::dir_lock(dir);
    let _g = lock.lock().unwrap();
    let mut snap_paths: Vec<String> = paths.clone();
    for f in item.files.iter().filter(|f| paths.contains(&f.path)) {
        snap_paths.extend(f.from.clone());
    }
    let before = gitpatch::snapshot_before(dir, &snap_paths);
    let o = gitpatch::apply(dir, &text, &ApplyOpts { three_way: true, ..Default::default() })?;
    let undo_id = before.and_then(gitpatch::snapshot_commit);
    let all = paths.len() == item.files.len();
    let mut deleted = false;
    let mut output = o.output;
    if !keep {
        // the changes are in the files already: an item that cannot be removed is not a failed restore
        let taken = if all { delete_item(dir, id).map(|()| Taken { id: id.into(), trash: id.into() }) } else { drop_files(dir, id, &paths) };
        match taken {
            Ok(t) => {
                deleted = all;
                if let Some(u) = &undo_id {
                    gitpatch::snapshot_shelf(u, t);
                }
            }
            Err(e) => output = format!("{output}\n{e}").trim().to_string(),
        }
    }
    Ok(RestoreOutcome { status: o.status, conflicted: o.conflicted, files: paths.len(), deleted, output, undo_id, method: o.method })
}

/// What a restore took off the shelf: an item in the trash that holds (a part of) the item `id`.
#[derive(Debug, Clone)]
pub struct Taken {
    id: String,
    trash: String,
}

fn is_of(files: &[ShelfFile], s: &Section) -> bool {
    files.iter().any(|f| f.path == s.path || f.from.as_ref() == Some(&s.path))
}

/// The item without these files (what came back); they go to the trash as an item of their own.
fn drop_files(dir: &str, id: &str, paths: &[String]) -> Result<Taken, String> {
    let d = item_dir(dir, id)?;
    let mut meta = load_meta(&d)?;
    let (gone, rest): (Vec<ShelfFile>, Vec<ShelfFile>) = meta.files.iter().cloned().partition(|f| paths.contains(&f.path));
    let (gone_secs, rest_secs): (Vec<Section>, Vec<Section>) = load_sections(&d, &meta)?.into_iter().partition(|s| is_of(&gone, s));
    let part = new_id();
    let t = shelf_dir(dir)?.join(".trash").join(&part);
    std::fs::create_dir_all(&t).map_err(|e| e.to_string())?;
    save_file(&t, "patch.diff", &join_sections(&gone_secs))?;
    save_meta(&t, &ShelfItem { id: part.clone(), files: gone, ..meta.clone() })?;
    save_file(&t, "deleted", now_ms().to_string().as_bytes())?;
    meta.files = rest;
    // (the list of files first: a section too many in the patch harms nobody)
    save_meta(&d, &meta)?;
    save_file(&d, "patch.diff", &join_sections(&rest_secs))?;
    Ok(Taken { id: id.into(), trash: part })
}

/// The undo of a restore: what it took off the shelf is back in the item it came from (or, when that one is gone by now, in one like it).
pub(crate) fn put_back(dir: &str, t: &Taken) -> Result<(), String> {
    let root = shelf_dir(dir)?;
    let (from, to) = (root.join(".trash").join(&t.trash), root.join(&t.id));
    if !from.is_dir() {
        // (an undo that failed after this step and is tried again finds the item there)
        return if to.is_dir() { Ok(()) } else { Err(tr!("这个搁置项已经不能恢复了", "This shelf can no longer be restored").into()) };
    }
    let part = load_meta(&from)?;
    if !to.is_dir() {
        save_meta(&from, &ShelfItem { id: t.id.clone(), ..part })?;
        return std::fs::rename(&from, &to).map_err(|e| trf!("无法恢复搁置项：{e}", "Couldn't restore the shelf: {e}"));
    }
    let mut meta = load_meta(&to)?;
    let mut secs = load_sections(&to, &meta)?;
    let missing: Vec<ShelfFile> = part.files.iter().filter(|f| !meta.files.iter().any(|x| x.path == f.path)).cloned().collect();
    secs.retain(|s| !is_of(&missing, s));
    secs.extend(load_sections(&from, &part)?.into_iter().filter(|s| is_of(&missing, s)));
    save_file(&to, "patch.diff", &join_sections(&secs))?;
    meta.files.extend(missing);
    save_meta(&to, &meta)?;
    let _ = std::fs::remove_dir_all(&from);
    Ok(())
}

/// Move the item to `.trash` (it can be brought back for a while).
pub fn delete_item(dir: &str, id: &str) -> Result<(), String> {
    let d = item_dir(dir, id)?;
    if !d.is_dir() {
        return Err(tr!("这个搁置项已经不存在", "This shelf no longer exists").into());
    }
    let trash = shelf_dir(dir)?.join(".trash");
    std::fs::create_dir_all(&trash).map_err(|e| e.to_string())?;
    let to = trash.join(id);
    let _ = std::fs::remove_dir_all(&to);
    std::fs::rename(&d, &to).map_err(|e| trf!("无法删除搁置项：{e}", "Couldn't delete the shelf: {e}"))?;
    // (the age in the trash counts from now)
    let _ = std::fs::write(to.join("deleted"), now_ms().to_string());
    Ok(())
}

pub fn undelete(dir: &str, id: &str) -> Result<ShelfItem, String> {
    valid_id(id)?;
    let root = shelf_dir(dir)?;
    let from = root.join(".trash").join(id);
    if !from.is_dir() {
        return Err(tr!("这个搁置项已经不能恢复了", "This shelf can no longer be restored").into());
    }
    let to = root.join(id);
    if to.exists() {
        return Err(tr!("同名的搁置项已经存在", "A shelf with this name already exists").into());
    }
    std::fs::rename(&from, &to).map_err(|e| trf!("无法恢复搁置项：{e}", "Couldn't restore the shelf: {e}"))?;
    load_meta(&to)
}

pub fn rename(dir: &str, id: &str, name: &str) -> Result<(), String> {
    let d = item_dir(dir, id)?;
    let mut meta = load_meta(&d)?;
    if name.trim().is_empty() {
        return Err(tr!("名字不能是空的", "The name can't be empty").into());
    }
    meta.name = name.trim().to_string();
    save_meta(&d, &meta)
}

#[cfg(test)]
mod tests;
