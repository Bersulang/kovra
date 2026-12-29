//! Data directory resolution (`KOVRA_HOME`) and path helpers.

use std::ffi::OsString;
use std::path::PathBuf;

/// Pure resolution logic, kept separate so tests never have to touch the process environment.
pub fn resolve_home(env_home: Option<OsString>, user_home: Option<PathBuf>) -> PathBuf {
    match env_home {
        Some(h) if !h.is_empty() => PathBuf::from(h),
        _ => user_home
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".kovra"),
    }
}

pub fn user_home_dir() -> Option<PathBuf> {
    let (first, second) = if cfg!(windows) {
        ("USERPROFILE", "HOME")
    } else {
        ("HOME", "USERPROFILE")
    };
    std::env::var_os(first)
        .or_else(|| std::env::var_os(second))
        .map(PathBuf::from)
}

/// `KOVRA_HOME` if set, otherwise `~/.kovra`.
pub fn kovra_home() -> PathBuf {
    resolve_home(std::env::var_os("KOVRA_HOME"), user_home_dir())
}

fn is_windows_reserved(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name);
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL"
            | "COM1" | "COM2" | "COM3" | "COM4" | "COM5" | "COM6" | "COM7" | "COM8" | "COM9"
            | "LPT1" | "LPT2" | "LPT3" | "LPT4" | "LPT5" | "LPT6" | "LPT7" | "LPT8" | "LPT9"
    )
}

/// Make a string safe to use as one path component on Windows and Unix.
pub fn sanitize_component(s: &str) -> String {
    let mut out: String = s
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect();
    while out.ends_with('.') || out.ends_with(' ') {
        out.pop();
    }
    if out.is_empty() {
        out.push('_');
    } else if is_windows_reserved(&out) {
        out.insert(0, '_');
    }
    out
}

/// Normalise a path string for comparison: forward slashes, no trailing slash,
/// no `\\?\` prefix, optionally case-folded (Windows).
pub fn norm_path_with(p: &str, case_insensitive: bool) -> String {
    let mut s = p.replace('\\', "/");
    if let Some(rest) = s.strip_prefix("//?/") {
        if rest.len() >= 4 && rest[..4].eq_ignore_ascii_case("UNC/") {
            s = format!("//{}", &rest[4..]);
        } else {
            s = rest.to_string();
        }
    }
    while s.len() > 1 && s.ends_with('/') && !s.ends_with(":/") {
        s.pop();
    }
    if case_insensitive {
        s = s.to_lowercase();
    }
    s
}

pub fn norm_path(p: &str) -> String {
    norm_path_with(p, cfg!(windows))
}

/// The key that tells whether two paths name the same folder: where the folder really is (the file system resolves
/// symbolic links, macOS's /var → /private/var, and Windows's 8.3 short names such as `C:\Users\RUNNER~1`, which git
/// always reports in their long form), normalised like [`norm_path`]. A path that does not exist keeps its written form.
/// Use it where a path from git (`git worktree list`) is compared with one Kovra was given.
pub fn dir_key(p: &str) -> String {
    match std::fs::canonicalize(p) {
        Ok(real) => norm_path(&real.to_string_lossy()),
        Err(_) => norm_path(p),
    }
}

/// [`dir_key`] of a folder that may not exist yet: its nearest parent that does is resolved.
pub fn future_dir_key(p: &std::path::Path) -> String {
    let mut rest: Vec<String> = vec![];
    let mut cur = p;
    loop {
        if let Ok(real) = std::fs::canonicalize(cur) {
            let base = norm_path(&real.to_string_lossy());
            rest.reverse();
            return rest.iter().fold(base, |b, r| format!("{}/{}", b.trim_end_matches('/'), norm_path(r)));
        }
        match (cur.file_name(), cur.parent()) {
            (Some(n), Some(up)) => {
                rest.push(n.to_string_lossy().into_owned());
                cur = up;
            }
            _ => return norm_path(&p.to_string_lossy()),
        }
    }
}

/// Is the drive, network share or volume of a path there? A folder on one that is not may be back tomorrow.
pub fn volume_present(p: &str) -> bool {
    let path = std::path::Path::new(p);
    #[cfg(not(windows))]
    {
        // macOS mounts below /Volumes, Linux below /mnt and /media/<user>
        let parts: Vec<_> = path.components().collect();
        let first = parts.get(1).map(|c| c.as_os_str().to_string_lossy().into_owned()).unwrap_or_default();
        let depth = match first.as_str() {
            "Volumes" | "mnt" => 3,
            "media" => 4,
            _ => 1,
        };
        if parts.len() > depth {
            return parts[..depth].iter().collect::<PathBuf>().exists();
        }
    }
    path.ancestors().last().is_none_or(|root| root.as_os_str().is_empty() || root.exists())
}

/// Convert to the platform's native separator (backslashes on Windows).
pub fn native_path(p: &str) -> String {
    if cfg!(windows) {
        let s = p.replace('/', "\\");
        if let Some(rest) = s.strip_prefix("\\\\?\\") {
            if rest.len() >= 4 && rest[..4].eq_ignore_ascii_case("UNC\\") {
                format!("\\\\{}", &rest[4..])
            } else {
                rest.to_string()
            }
        } else {
            s
        }
    } else {
        p.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dir_key_names_the_real_folder_and_keeps_paths_that_do_not_exist() {
        let d = tempfile::tempdir().unwrap();
        let real = d.path().join("repo");
        std::fs::create_dir(&real).unwrap();
        let real_s = real.to_string_lossy().into_owned();
        assert_eq!(dir_key(&real_s), dir_key(&format!("{real_s}/")), "a trailing separator does not matter");
        // another spelling of the same folder (a link here; Windows' 8.3 names and macOS' /private/var are the same case)
        #[cfg(unix)]
        {
            let link = d.path().join("link");
            std::os::unix::fs::symlink(&real, &link).unwrap();
            assert_eq!(dir_key(&link.to_string_lossy()), dir_key(&real_s));
            assert_ne!(norm_path(&link.to_string_lossy()), norm_path(&real_s), "the text alone cannot tell");
        }
        let gone = d.path().join("gone").to_string_lossy().into_owned();
        assert_eq!(dir_key(&gone), norm_path(&gone));
    }

    #[test]
    fn a_folder_that_is_to_be_created_has_the_key_it_will_have() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("group").join("Web_x");
        let before = future_dir_key(&p);
        std::fs::create_dir_all(&p).unwrap();
        assert_eq!(before, dir_key(&p.to_string_lossy()));
        assert_eq!(before, future_dir_key(&p));
    }

    #[test]
    fn a_drive_that_is_not_plugged_in_is_not_present() {
        assert!(volume_present(&std::env::temp_dir().join("nope/x").to_string_lossy()));
        #[cfg(windows)]
        {
            let free = (b'D'..=b'Z').rev().map(|c| format!("{}:\\", c as char)).find(|r| !std::path::Path::new(r).exists());
            if let Some(root) = free {
                assert!(!volume_present(&format!("{root}wt\\login")));
            }
        }
        #[cfg(not(windows))]
        assert!(!volume_present("/Volumes/not-plugged-in/wt/login") && !volume_present("/mnt/not-mounted/wt"));
    }

    #[test]
    fn home_prefers_env() {
        let h = resolve_home(Some("D:/tmp/x".into()), Some("C:/Users/a".into()));
        assert_eq!(h, PathBuf::from("D:/tmp/x"));
    }

    #[test]
    fn home_falls_back_to_user_dir() {
        assert_eq!(
            resolve_home(None, Some("C:/Users/a".into())),
            PathBuf::from("C:/Users/a").join(".kovra")
        );
        assert_eq!(
            resolve_home(Some("".into()), Some("/home/a".into())),
            PathBuf::from("/home/a").join(".kovra")
        );
    }

    #[test]
    fn sanitize_replaces_invalid() {
        assert_eq!(sanitize_component("feat/login"), "feat_login");
        assert_eq!(sanitize_component("a:b*c"), "a_b_c");
        assert_eq!(sanitize_component("@shared"), "@shared");
        assert_eq!(sanitize_component(".."), "_");
    }

    #[test]
    fn norm_paths() {
        assert_eq!(norm_path_with("C:\\Code\\Auth\\", true), "c:/code/auth");
        assert_eq!(norm_path_with("C:/Code/Auth", true), "c:/code/auth");
        assert_eq!(norm_path_with("//?/C:/x", false), "C:/x");
        assert_eq!(norm_path_with("/a/b/", false), "/a/b");
        assert_eq!(norm_path_with("C:/", false), "C:/");
    }
}
