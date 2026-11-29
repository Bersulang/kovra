//! Environment variables Kovra adds to every service.
//!
//! The terminal of a service is a real console, so output is UTF-8 (the shells switch the console to code page 65001) and
//! colours need no help. These variables are for the runtimes that still ask: Python's text encoding, tools that look for
//! an explicit colour switch. Precedence: explicit service / project variables > the system environment > what is added here.

/// Added only when neither the service settings nor the system environment define the name.
pub const DEFAULTS: &[(&str, &str)] = &[
    // Python: UTF-8 mode and UTF-8 stdio
    ("PYTHONUTF8", "1"),
    ("PYTHONIOENCODING", "utf-8"),
    // colours: Node (Vite, chalk, ...), CLICOLOR convention, pytest / pycolor
    ("FORCE_COLOR", "1"),
    ("CLICOLOR_FORCE", "1"),
    ("PY_COLORS", "1"),
    // uvicorn's CLI reads UVICORN_* variables
    ("UVICORN_USE_COLORS", "1"),
    // Spring Boot's default `DETECT` turns ANSI off when it finds no console (relaxed binding of spring.output.ansi.enabled)
    ("SPRING_OUTPUT_ANSI_ENABLED", "ALWAYS"),
];

fn same(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

fn find<'a>(vars: &'a [(String, String)], name: &str) -> Option<&'a str> {
    vars.iter().rev().find(|(k, _)| same(k, name)).map(|(_, v)| v.as_str())
}

/// The current process environment (Kovra's own, which every shell inherits).
pub fn system_env(name: &str) -> Option<String> {
    std::env::var_os(name).map(|v| v.to_string_lossy().into_owned())
}

/// Variables to add on top of `explicit` (the variables set for the service).
pub fn injections(explicit: &[(String, String)], sys: &dyn Fn(&str) -> Option<String>) -> Vec<(String, String)> {
    // Per https://no-color.org/: when NO_COLOR is present and non-empty, do not force colours.
    let no_color = match find(explicit, "NO_COLOR") {
        Some(v) => !v.is_empty(),
        None => sys("NO_COLOR").is_some_and(|v| !v.is_empty()),
    };
    DEFAULTS
        .iter()
        .filter(|(n, _)| {
            if no_color && matches!(*n, "FORCE_COLOR" | "CLICOLOR_FORCE") {
                return false;
            }
            find(explicit, n).is_none() && sys(n).is_none()
        })
        .map(|(n, v)| (n.to_string(), v.to_string()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kv(a: &[(&str, &str)]) -> Vec<(String, String)> {
        a.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }
    fn none(_: &str) -> Option<String> {
        None
    }

    #[test]
    fn adds_everything_when_nothing_is_set() {
        let inj = injections(&[], &none);
        for (n, v) in DEFAULTS {
            assert_eq!(find(&inj, n), Some(*v), "{n}");
        }
        assert_eq!(find(&inj, "PYTHONUTF8"), Some("1"));
        assert_eq!(find(&inj, "PYTHONIOENCODING"), Some("utf-8"));
    }

    #[test]
    fn explicit_beats_system_beats_added() {
        let explicit = kv(&[("FORCE_COLOR", "0"), ("PYTHONUTF8", "0")]);
        let sys = |n: &str| (n == "CLICOLOR_FORCE").then(|| "0".to_string());
        let inj = injections(&explicit, &sys);
        assert_eq!(find(&inj, "FORCE_COLOR"), None, "explicit value is never overridden");
        assert_eq!(find(&inj, "PYTHONUTF8"), None);
        assert_eq!(find(&inj, "CLICOLOR_FORCE"), None, "system value is kept");
        assert_eq!(find(&inj, "PY_COLORS"), Some("1"), "unset names are added");
        // an empty value still counts as set
        let sys_empty = |n: &str| (n == "FORCE_COLOR").then(String::new);
        assert_eq!(find(&injections(&[], &sys_empty), "FORCE_COLOR"), None);
    }

    #[test]
    fn adding_twice_adds_nothing_new() {
        let first = injections(&[], &none);
        assert!(injections(&first, &none).is_empty());
    }
}
