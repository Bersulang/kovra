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

fn user_home_dir() -> Option<PathBuf> {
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
    let s = norm_path_with(p, cfg!(windows));
    // macOS: /var, /tmp and /etc are links into /private, and git reports the resolved form (`git worktree list` gives
    // /private/var/... for a worktree made at /var/...): the same folder must compare equal either way
    #[cfg(target_os = "macos")]
    for top in ["/private/var", "/private/tmp", "/private/etc"] {
        if let Some(rest) = s.strip_prefix(top)
            && (rest.is_empty() || rest.starts_with('/'))
        {
            return format!("{}{rest}", &top["/private".len()..]);
        }
    }
    s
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
