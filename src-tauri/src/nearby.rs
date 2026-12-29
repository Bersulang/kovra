//! The projects that are already on this computer: what "添加项目" shows, so that a project is chosen, not a path typed.
//!
//! Only the places where people keep code are looked at (two levels deep, names and a few project files, nothing is run), the latest work comes
//! first, and what Kovra already has is left out. On macOS the Desktop and Documents are not touched: reading them makes the system ask.

use crate::detect::{detect_services, subdirs};
use crate::launchers;
use crate::paths::{dir_key, native_path};
use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Nearby {
    pub name: String,
    /// its repositories: one, or the ones that lie together in a folder
    pub paths: Vec<String>,
    /// what it is made with ("Vite", "Python")
    pub kinds: Vec<String>,
    pub services: usize,
    /// what each of them is called, the first ones
    pub parts: Vec<String>,
    /// last commit, checkout or other work with git
    pub touched_ms: u64,
}

const CODE: &[&str] = &["code", "Code", "projects", "Projects", "dev", "Developer", "src", "work", "Work", "workspace", "repos", "git", "GitHub", "source/repos", "IdeaProjects", "PycharmProjects", "WebstormProjects", "go/src"];
/// so many are shown at most
const MOST: usize = 9;
/// A folder with more repositories than this is where somebody keeps everything, not one project.
const TOGETHER: usize = 5;

/// Which folder a path is, however it is written: on macOS `~/code` and `~/Code` are one folder, and `/var` is a link.
fn folder(p: &Path) -> String {
    #[cfg(unix)]
    if let Ok(m) = std::fs::metadata(p) {
        use std::os::unix::fs::MetadataExt;
        return format!("{}:{}", m.dev(), m.ino());
    }
    dir_key(&p.to_string_lossy())
}

/// Where to look: the usual places under the home folder (and on the other drives), and next to the projects Kovra has.
pub fn roots(home: &Path, known: &[String], drives: &[PathBuf]) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = vec![];
    let mut seen = HashSet::new();
    let mut add = |p: PathBuf| {
        if p.is_dir() && seen.insert(folder(&p)) {
            out.push(p);
        }
    };
    for k in known {
        if let Some(p) = Path::new(k).parent().filter(|p| p.parent().is_some() && *p != home) {
            add(p.to_path_buf());
        }
    }
    if !cfg!(target_os = "macos") {
        for d in ["Desktop", "Documents", "OneDrive/Desktop", "OneDrive/Documents"] {
            add(home.join(d));
        }
    }
    for base in std::iter::once(home).chain(drives.iter().map(|d| d.as_path())) {
        for c in CODE {
            add(base.join(c));
        }
    }
    out
}

fn touched(repo: &Path) -> u64 {
    let git = repo.join(".git");
    ["logs/HEAD", "index", "HEAD"]
        .iter()
        .filter_map(|f| std::fs::metadata(git.join(f)).and_then(|m| m.modified()).ok())
        .filter_map(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .max()
        .unwrap_or(0)
}

fn name_of(p: &Path) -> String {
    p.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()
}

/// The projects under `roots` that are not among `known`, the latest first. Stops looking at `until`.
pub fn find(roots: &[PathBuf], known: &[String], windows: bool, until: Instant) -> Vec<Nearby> {
    let known: HashSet<String> = known.iter().map(|k| folder(Path::new(k))).collect();
    let is_repo = |d: &Path| d.join(".git").is_dir();
    let mut seen = HashSet::new();
    // (its name, its repositories, when it was worked on last)
    let mut groups: Vec<(String, Vec<PathBuf>, u64)> = vec![];
    let mut group = |name: String, repos: Vec<PathBuf>| {
        let fresh: Vec<PathBuf> = repos.into_iter().filter(|r| { let n = folder(r); !known.contains(&n) && seen.insert(n) }).collect();
        if let Some(last) = fresh.iter().map(|r| touched(r)).max() {
            groups.push((name, fresh, last));
        }
    };
    let skip: HashSet<String> = roots.iter().map(|r| folder(r)).collect();
    'all: for root in roots {
        for (_, sub) in subdirs(root) {
            if Instant::now() > until {
                break 'all;
            }
            if is_repo(&sub) {
                group(name_of(&sub), vec![sub]);
                continue;
            }
            if skip.contains(&folder(&sub)) {
                continue;
            }
            let inside: Vec<PathBuf> = subdirs(&sub).into_iter().map(|(_, p)| p).filter(|p| is_repo(p)).collect();
            let some_known = inside.iter().any(|p| known.contains(&folder(p)));
            if (2..=TOGETHER).contains(&inside.len()) && !some_known {
                group(name_of(&sub), inside);
            } else {
                for p in inside {
                    group(name_of(&p), vec![p]);
                }
            }
        }
    }
    groups.sort_by_key(|g| std::cmp::Reverse(g.2));
    let mut out = vec![];
    for (name, repos, touched_ms) in groups {
        if out.len() >= MOST || (Instant::now() > until && !out.is_empty()) {
            break;
        }
        let mut kinds: Vec<String> = vec![];
        let mut paths = vec![];
        let mut services = 0;
        let mut parts: Vec<String> = vec![];
        for r in repos {
            let found = detect_services(&r, windows);
            if found.is_empty() {
                continue; // nothing runs in it: a library, notes
            }
            services += found.len();
            // the only one of a repository goes by the name of the repository, as it will in the project
            let alone = found.len() == 1;
            paths.push(native_path(&r.to_string_lossy()));
            for f in found {
                if parts.len() < 12 {
                    parts.push(if alone { name_of(&r) } else { f.name.clone() });
                }
                let kind = launchers::find_spec(f.launcher).map_or(f.launcher, |s| s.name).to_string();
                if !kinds.contains(&kind) {
                    kinds.push(kind);
                }
            }
        }
        if !paths.is_empty() {
            out.push(Nearby { name, paths, kinds, services, parts, touched_ms });
        }
    }
    out
}

/// What is on this computer, in two seconds at most.
pub fn suggest(known: &[String]) -> Vec<Nearby> {
    let Some(home) = crate::paths::user_home_dir() else { return vec![] };
    let drives: Vec<PathBuf> = if cfg!(windows) { ('C'..='H').map(|d| PathBuf::from(format!("{d}:\\"))).filter(|d| d.is_dir()).collect() } else { vec![] };
    find(&roots(&home, known, &drives), known, cfg!(windows), Instant::now() + Duration::from_secs(2))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo(at: &Path, script: bool) {
        std::fs::create_dir_all(at.join(".git")).unwrap();
        std::fs::write(at.join(".git/HEAD"), "ref: refs/heads/main").unwrap();
        if script {
            std::fs::write(at.join("package.json"), r#"{"scripts":{"dev":"vite"},"devDependencies":{"vite":"5"}}"#).unwrap();
        }
    }

    #[test]
    fn finds_what_runs_and_leaves_out_what_is_known() {
        let d = tempfile::tempdir().unwrap();
        let code = d.path().join("code");
        repo(&code.join("blog"), true);
        repo(&code.join("notes"), false);
        repo(&code.join("known"), true);
        repo(&code.join("shop/web"), true);
        repo(&code.join("shop/api"), true);
        // a linked worktree belongs to its repository
        std::fs::create_dir_all(code.join("blog_dark")).unwrap();
        std::fs::write(code.join("blog_dark/.git"), "gitdir: x").unwrap();
        std::fs::write(code.join("blog_dark/package.json"), r#"{"scripts":{"dev":"vite"}}"#).unwrap();
        let known = vec![code.join("known").to_string_lossy().into_owned()];
        let far = Instant::now() + Duration::from_secs(20);
        let mut l = find(&roots(d.path(), &known, &[]), &known, true, far);
        l.sort_by(|a, b| a.name.cmp(&b.name));
        assert_eq!(l.iter().map(|n| (n.name.as_str(), n.paths.len(), n.services)).collect::<Vec<_>>(), [("blog", 1, 1), ("shop", 2, 2)]);
        assert_eq!(l[0].kinds, ["Vite"]);
        let mut parts = l[1].parts.clone();
        parts.sort();
        assert_eq!(parts, ["api", "web"]);
        // one of them is known already: the others are offered by themselves
        let known = vec![code.join("shop/web").to_string_lossy().into_owned()];
        let l = find(&roots(d.path(), &known, &[]), &known, true, far);
        assert!(l.iter().any(|n| n.name == "api" && n.paths.len() == 1) && l.iter().all(|n| n.name != "shop" && n.name != "web"), "{l:?}");
        assert!(find(&[], &[], true, far).is_empty());
    }
}
