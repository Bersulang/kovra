//! The Git module: the shelf (IDEA's Shelve), next to the stash.
//!
//! A shelved item is a directory `<git common dir>/kovra-shelf/<id>/` with `patch.diff` (all the changes as one `git diff` text, new
//! untracked files included as "new file" diffs: their whole text is in there, binary ones in git's binary format) and `meta.json`.
//! It lives outside the worktree and outside the history, and every worktree of the repository sees the same list. Shelving removes the
//! changes from the worktree; restoring applies the patch again (`gitpatch::apply`: exact, a little fuzz, then `--3way`).

use crate::gitops::{self, exec, read, safe_rel, FileDiff, Opts};
use crate::gitpatch::{self, split_patch, ApplyOpts, PatchSel};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

const TRASH_DAYS: u64 = 7;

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

fn save_meta(d: &Path, m: &ShelfItem) -> Result<(), String> {
    let t = serde_json::to_string_pretty(m).map_err(|e| e.to_string())?;
    let tmp = d.join("meta.json.tmp");
    std::fs::write(&tmp, t).map_err(|e| trf!("无法保存搁置项：{e}", "Couldn't save the shelf: {e}"))?;
    std::fs::rename(&tmp, d.join("meta.json")).map_err(|e| trf!("无法保存搁置项：{e}", "Couldn't save the shelf: {e}"))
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

pub fn list(dir: &str) -> Result<Vec<ShelfItem>, String> {
    let root = shelf_dir(dir)?;
    if !root.is_dir() {
        return Ok(vec![]);
    }
    clean_trash(&root);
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
    load_meta(&d)?;
    std::fs::read_to_string(d.join("patch.diff")).map_err(|e| trf!("读不到补丁：{e}", "Couldn't read the patch: {e}"))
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
    fn apply(&self, dir: &str, patch: &str) -> Result<(), String> {
        let o = exec(dir, &["apply", "--cached", "--whitespace=nowarn", "-"], &Opts { env: self.env(), stdin: Some(patch.as_bytes().to_vec()), ..Default::default() })?;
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
    }
    Ok(())
}

/// Shelve: save the patch, then take the changes out of the worktree.
pub fn create(dir: &str, req: &ShelfRequest) -> Result<ShelfItem, String> {
    check_create(dir, req)?;
    let lock = gitops::dir_lock(dir);
    let _g = lock.lock().unwrap();
    let base = head_label(dir)?;
    // the patch of every file
    let mut patch = String::new();
    let mut files: Vec<ShelfFile> = vec![];
    for f in &req.files {
        let sel = PatchSel { path: f.path.clone(), from: f.from.clone(), patch: f.patch.clone(), untracked: f.kind == "untracked" };
        let mut p = gitpatch::file_patch(dir, &sel)?;
        if p.trim().is_empty() {
            continue;
        }
        if !p.ends_with('\n') {
            p.push('\n');
        }
        let binary = p.contains("\nGIT binary patch\n");
        let (mut a, mut r) = (0u32, 0u32);
        for l in p.lines() {
            if l.starts_with('+') && !l.starts_with("+++") {
                a += 1;
            } else if l.starts_with('-') && !l.starts_with("---") {
                r += 1;
            }
        }
        files.push(ShelfFile { path: f.path.clone(), from: f.from.clone(), status: status_of_kind(&f.kind).into(), binary, partial: f.patch.is_some(), added: (!binary).then_some(a), removed: (!binary).then_some(r) });
        patch.push_str(&p);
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
    std::fs::write(tmp.join("patch.diff"), patch.as_bytes()).map_err(|e| trf!("无法保存补丁：{e}", "Couldn't save the patch: {e}"))?;
    save_meta(&tmp, &item)?;
    // the changes leave the worktree only after the patch is safe on disk
    if let Err(e) = remove_from_worktree(dir, req) {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err(e);
    }
    std::fs::rename(&tmp, root.join(&id)).map_err(|e| trf!("无法保存搁置项：{e}", "Couldn't save the shelf: {e}"))?;
    Ok(item)
}

fn in_head(dir: &str, path: &str) -> bool {
    exec(dir, &["cat-file", "-e", &format!("HEAD:{path}")], &Opts { read: true, ..Default::default() }).map(|o| o.ok()).unwrap_or(false)
}

fn remove_from_worktree(dir: &str, req: &ShelfRequest) -> Result<(), String> {
    let mut restore: Vec<String> = vec![];
    let mut rm: Vec<String> = vec![];
    let mut untracked: Vec<String> = vec![];
    for f in &req.files {
        if let Some(keep) = &f.keep {
            // only some blocks leave: the file becomes HEAD's version with the blocks that stay
            let t = TempIndex::new(dir, "HEAD")?;
            t.apply(dir, keep)?;
            let bytes = t.worktree_bytes(dir, &f.path)?.ok_or_else(|| trf!("{} 留下的部分算不出来", "The remaining part of {} can't be worked out", f.path))?;
            let abs = safe_rel(dir, &f.path)?;
            if std::fs::symlink_metadata(&abs).is_ok_and(|m| m.file_type().is_symlink() || m.is_dir()) {
                return Err(trf!("{} 不是普通文件，不能写入", "{} isn't a regular file and can't be written", f.path));
            }
            std::fs::write(&abs, bytes).map_err(|e| trf!("无法写入 {}：{e}", "Couldn't write {}: {e}", f.path))?;
            continue;
        }
        for p in std::iter::once(&f.path).chain(f.from.iter()) {
            if f.kind == "untracked" {
                untracked.push(p.clone());
            } else if in_head(dir, p) {
                restore.push(p.clone());
            } else {
                rm.push(p.clone());
            }
        }
    }
    if !restore.is_empty() {
        let o = exec(dir, &["restore", "--source=HEAD", "--staged", "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"], &Opts { stdin: Some(literal_nul(&restore)), ..Default::default() })?;
        if !o.ok() {
            return Err(o.text());
        }
    }
    if !rm.is_empty() {
        let o = exec(dir, &["rm", "-f", "-q", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"], &Opts { stdin: Some(literal_nul(&rm)), ..Default::default() })?;
        if !o.ok() {
            return Err(o.text());
        }
    }
    for p in &untracked {
        let abs = safe_rel(dir, p)?;
        match std::fs::remove_file(&abs) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(trf!("无法删除 {p}：{e}", "Couldn't delete {p}: {e}")),
        }
    }
    Ok(())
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
    let patch = std::fs::read_to_string(d.join("patch.diff")).map_err(|e| trf!("读不到补丁：{e}", "Couldn't read the patch: {e}"))?;
    let sec = split_patch(&patch).into_iter().find(|s| s.path == file).ok_or_else(|| trf!("搁置项里没有 {file}", "{file} isn't in the shelf"))?;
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

pub fn check_restore(dir: &str, id: &str, files: &Option<Vec<String>>) -> Result<(ShelfItem, Vec<String>, String), String> {
    let d = item_dir(dir, id)?;
    let item = load_meta(&d)?;
    if let Some(why) = gitops::busy_refusal(dir, tr!("恢复搁置的更改", "unshelve changes")) {
        return Err(why);
    }
    let paths = chosen(&item, files)?;
    let patch = std::fs::read_to_string(d.join("patch.diff")).map_err(|e| trf!("读不到补丁：{e}", "Couldn't read the patch: {e}"))?;
    let secs = split_patch(&patch);
    let mut text = String::new();
    for f in item.files.iter().filter(|f| paths.contains(&f.path)) {
        // (a renamed file is two sections: the old name goes away, the new one appears)
        for p in std::iter::once(&f.path).chain(f.from.iter()) {
            let s = secs.iter().find(|s| &s.path == p).ok_or_else(|| trf!("补丁里没有 {p}", "{p} isn't in the patch"))?;
            // a new file never overwrites one that is there
            if s.text.contains("\nnew file mode ") {
                let abs = safe_rel(dir, p)?;
                if abs.exists() {
                    return Err(trf!("{p} 已经存在，恢复会覆盖它：先移走或删除这个文件", "{p} already exists and unshelving would overwrite it: move or delete it first"));
                }
            }
            text.push_str(&s.text);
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
    if !keep {
        if all {
            delete_item(dir, id)?;
            deleted = true;
        } else {
            drop_files(dir, id, &paths)?;
        }
    }
    Ok(RestoreOutcome { status: o.status, conflicted: o.conflicted, files: paths.len(), deleted, output: o.output, undo_id, method: o.method })
}

/// The item without these files (what came back); an item with nothing left is deleted.
fn drop_files(dir: &str, id: &str, paths: &[String]) -> Result<(), String> {
    let d = item_dir(dir, id)?;
    let mut meta = load_meta(&d)?;
    let patch = std::fs::read_to_string(d.join("patch.diff")).map_err(|e| e.to_string())?;
    let gone: Vec<String> = meta.files.iter().filter(|f| paths.contains(&f.path)).flat_map(|f| std::iter::once(f.path.clone()).chain(f.from.clone())).collect();
    let rest: String = split_patch(&patch).into_iter().filter(|s| !gone.contains(&s.path)).map(|s| s.text).collect();
    meta.files.retain(|f| !paths.contains(&f.path));
    if meta.files.is_empty() || rest.is_empty() {
        return delete_item(dir, id);
    }
    std::fs::write(d.join("patch.diff"), rest.as_bytes()).map_err(|e| e.to_string())?;
    save_meta(&d, &meta)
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
