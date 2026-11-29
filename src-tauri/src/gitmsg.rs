//! The Git module: the commit message history of the commit panel (IDEA's Commit Message History).
//! The messages of the commits the user made in this repository (`user.email`) and the messages Kovra committed with on this machine
//! (at most 20 per repository, in `<home>/git-messages.json`, never in the repository), the newest first, at most 50.

use crate::gitops::read;
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::Path;

pub const MAX_HISTORY: usize = 50;
pub const MAX_DRAFTS: usize = 20;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct HistoryEntry {
    pub message: String,
    /// `mine` (a commit of the user in the repository) or `draft` (committed through Kovra).
    pub source: String,
}

/// The drafts first (they are the most recent things the user wrote), then the commits; the same message once; empty ones dropped.
pub fn merge_history(drafts: &[String], mine: &[String]) -> Vec<HistoryEntry> {
    let mut out: Vec<HistoryEntry> = vec![];
    let mut seen = std::collections::HashSet::new();
    for (src, list) in [("draft", drafts), ("mine", mine)] {
        for m in list {
            let t = m.trim_end().to_string();
            if t.trim().is_empty() || !seen.insert(t.trim().to_string()) {
                continue;
            }
            out.push(HistoryEntry { message: t, source: src.into() });
            if out.len() >= MAX_HISTORY {
                return out;
            }
        }
    }
    out
}

fn store_path(home: &Path) -> std::path::PathBuf {
    home.join("git-messages.json")
}

fn load(home: &Path) -> BTreeMap<String, Vec<String>> {
    std::fs::read_to_string(store_path(home)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn repo_key(dir: &str) -> String {
    let g = read(dir, &["rev-parse", "--path-format=absolute", "--git-common-dir"]).unwrap_or_else(|_| dir.to_string());
    crate::paths::norm_path(g.trim())
}

static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Remember a message the user committed with (newest first, 20 per repository).
pub fn remember(home: &Path, dir: &str, message: &str) -> Result<(), String> {
    let m = message.trim_end().to_string();
    if m.trim().is_empty() {
        return Ok(());
    }
    let mut all = load(home);
    let list = all.entry(repo_key(dir)).or_default();
    list.retain(|x| x.trim() != m.trim());
    list.insert(0, m);
    list.truncate(MAX_DRAFTS);
    let t = serde_json::to_string_pretty(&all).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(home).map_err(|e| e.to_string())?;
    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = home.join(format!("git-messages.{}.{}.tmp", std::process::id(), seq));
    std::fs::write(&tmp, t).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, store_path(home)).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })
}

/// The history for the commit panel.
pub fn history(home: &Path, dir: &str) -> Result<Vec<HistoryEntry>, String> {
    let drafts = load(home).remove(&repo_key(dir)).unwrap_or_default();
    let email = read(dir, &["config", "user.email"]).unwrap_or_default();
    let email = email.trim();
    let mut mine: Vec<String> = vec![];
    if !email.is_empty() && crate::gitops::has_head(dir) {
        let author = format!("--author={email}");
        let out = read(dir, &["log", "--no-merges", "-n", "400", "--fixed-strings", "--regexp-ignore-case", &author, "--format=%B%x1e"]).unwrap_or_default();
        mine = out.split('\u{1e}').map(|s| s.trim_matches('\n').to_string()).filter(|s| !s.trim().is_empty()).collect();
    }
    Ok(merge_history(&drafts, &mine))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drafts_come_first_and_duplicates_collapse() {
        let h = merge_history(&["b".into(), "a\n".into()], &["a".into(), "c".into(), "".into(), "  ".into(), "b".into()]);
        let m: Vec<(&str, &str)> = h.iter().map(|e| (e.message.as_str(), e.source.as_str())).collect();
        assert_eq!(m, vec![("b", "draft"), ("a", "draft"), ("c", "mine")]);
    }

    #[test]
    fn the_history_is_capped_at_fifty() {
        let mine: Vec<String> = (0..80).map(|i| format!("m{i}")).collect();
        let h = merge_history(&["d".into()], &mine);
        assert_eq!(h.len(), MAX_HISTORY);
        assert_eq!(h[0].message, "d");
        assert_eq!(h[49].message, "m48");
    }

    #[test]
    fn remember_keeps_twenty_per_repository_and_moves_a_repeat_to_the_front() {
        let home = tempfile::tempdir().unwrap();
        let repo = tempfile::tempdir().unwrap();
        let d = repo.path().to_string_lossy().into_owned();
        for i in 0..25 {
            remember(home.path(), &d, &format!("msg {i}")).unwrap();
        }
        remember(home.path(), &d, "msg 10\n").unwrap();
        let all = load(home.path());
        let list = all.values().next().unwrap();
        assert_eq!(list.len(), MAX_DRAFTS);
        assert_eq!(list[0], "msg 10");
        assert_eq!(list[1], "msg 24");
        assert!(!all.is_empty() && all.len() == 1);
        remember(home.path(), &d, "   ").unwrap();
        assert_eq!(load(home.path()).values().next().unwrap().len(), MAX_DRAFTS);
    }
}
