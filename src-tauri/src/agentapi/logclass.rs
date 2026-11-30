//! The level of a log line (`error` / `warn`), the way the window marks it.
//!
//! A port of `classify` and `stripAnsi` in `src/lib/logmodel.ts`: an agent must see the same error lines as the user. The
//! JavaScript patterns have no `u` flag, so `\b`, `\w`, `\d` and `/i` are ASCII there; the patterns below spell that out
//! (`(?-u:\b)`, explicit classes, `(?i-u:…)`), because the `regex` crate is Unicode-aware by default: `启动ERROR` has a word
//! boundary in JavaScript and none in a Unicode `\b`. JavaScript's `\s` and `trim()` also take U+FEFF, hence `[\s\u{feff}]`.

// keep in step with src/lib/logmodel.ts classify

use regex::Regex;
use serde::Serialize;
use std::sync::LazyLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Level {
    Error,
    Warn,
}

fn re(p: &str) -> Regex {
    Regex::new(p).expect("a valid pattern")
}

static ERR_RE: LazyLock<Regex> = LazyLock::new(|| re(r"(?-u:\b)(ERROR|FATAL|SEVERE)(?-u:\b)|(?-u:\b)ERR!"));
// the lower-case ways tools say it: "[vite] ws proxy error:", "[error]", "error TS2304:", "Failed to compile."
static ERR_WORD_RE: LazyLock<Regex> = LazyLock::new(|| {
    re(r"(?i-u:\berror)(:|\]|[\s\u{feff}]+(?i-u:[A-Z]+[0-9]+):)|(?i-u:\[error\])|(?i-u:\bfailed to (compile|start|load|connect|resolve|bind|listen)\b)")
});
static WARN_RE: LazyLock<Regex> = LazyLock::new(|| re(r"(?-u:\b)(WARN|WARNING)(?-u:\b)"));
static WARN_WORD_RE: LazyLock<Regex> = LazyLock::new(|| re(r"(?i-u:\bwarn(ing)?(:|\])|\[warn(ing)?\])"));
// "Error: connect ECONNREFUSED", "TypeError: x is undefined", "java.io.IOException: ..."
static EXC_RE: LazyLock<Regex> = LazyLock::new(|| re(r"^[\s\u{feff}]*(Uncaught[\s\u{feff}]+)?[0-9A-Za-z_$.]*(Exception|Error)(?-u:\b)(:|$)"));
static TRACE_RE: LazyLock<Regex> = LazyLock::new(|| re(r"^Traceback \(most recent call last\)"));
// `{1,40}` counts UTF-16 units in JavaScript and characters here (they differ only for characters outside the BMP)
static START_RE: LazyLock<Regex> =
    LazyLock::new(|| re(r"^[\s\u{feff}]*([0-9]{4}-[0-9]{2}-[0-9]{2}[ T]|[0-9]{2}:[0-9]{2}:[0-9]{2}|\[[^\]]{1,40}\]|(INFO|DEBUG|TRACE)(?-u:\b))"));
static ANSI_RE: LazyLock<Regex> = LazyLock::new(|| re(r"\x1b\[[0-9;?]*[ -/]*[@-~]"));

/// The line without its ANSI escape sequences.
pub fn strip_ansi(s: &str) -> String {
    if s.contains('\x1b') { ANSI_RE.replace_all(s, "").into_owned() } else { s.to_string() }
}

fn is_blank(s: &str) -> bool {
    s.chars().all(|c| c.is_whitespace() || c == '\u{feff}')
}

/// Level of a line given the level of the line before it (of the same service).
pub fn classify(plain: &str, prev: Option<Level>) -> Option<Level> {
    // JavaScript takes the first 90 UTF-16 units; this takes 90 characters (the same for everything in the BMP)
    let head: &str = match plain.char_indices().nth(90) {
        Some((i, _)) => &plain[..i],
        None => plain,
    };
    if ERR_RE.is_match(head) || ERR_WORD_RE.is_match(head) || EXC_RE.is_match(plain) || TRACE_RE.is_match(plain) {
        return Some(Level::Error);
    }
    if WARN_RE.is_match(head) || WARN_WORD_RE.is_match(head) {
        return Some(Level::Warn);
    }
    // an empty line ends a block: what follows it is not part of the stack trace above
    if is_blank(plain) || START_RE.is_match(plain) {
        return None;
    }
    // continuation line: banner text, "at ...", "Caused by", "... 24 more"
    prev
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(lines: &[&str]) -> Vec<Option<Level>> {
        let mut prev = None;
        lines.iter().map(|l| {
            prev = classify(l, prev);
            prev
        }).collect()
    }

    const E: Option<Level> = Some(Level::Error);
    const W: Option<Level> = Some(Level::Warn);

    #[test]
    fn the_ways_tools_report_errors() {
        for l in [
            "13:27:39 [vite] ws proxy error:",
            "[error] something broke",
            "src/a.ts(3,1): error TS2304: Cannot find name",
            "Failed to compile.",
            "Error: connect ECONNREFUSED 127.0.0.1:8001",
            "TypeError: x is undefined",
            "Uncaught Error: boom",
            "java.io.IOException: closed",
            "Traceback (most recent call last):",
            "npm ERR! code ELIFECYCLE",
            "2026-11-30 12:00:00 ERROR main boom",
            "FATAL: database is down",
            "\x1b[31mERROR\x1b[0m",
            "启动ERROR了",
            "failed to bind port 3000",
            "  Error",
        ] {
            assert_eq!(classify(&strip_ansi(l), None), E, "{l:?}");
        }
    }

    #[test]
    fn the_ways_tools_report_warnings() {
        for l in ["warning: LF will be replaced by CRLF", "[warn] slow request", "(!) [WARNING] Some chunks are larger", "2026-11-30 12:00:00 WARN low memory", "Warning: deprecated"] {
            assert_eq!(classify(l, None), W, "{l:?}");
        }
    }

    #[test]
    fn what_only_looks_like_an_error_is_none() {
        for l in [
            "Found 0 errors. Watching for file changes.",
            "0 errors, 0 warnings",
            "src/components/ErrorBoundary.tsx updated",
            "error-handler.js 2 kB",
            "page reload src/errors.ts",
            "MyERRORS are fine",
            "warnings: none",
            "an Errorless run",
        ] {
            assert_eq!(classify(l, None), None, "{l:?}");
        }
    }

    #[test]
    fn continuation_lines_inherit_and_empty_or_new_lines_reset() {
        // vite's proxy error: the message, the exception and its stack are errors; the empty line ends the block
        assert_eq!(
            run(&[
                "13:27:39 [vite] ws proxy error:",
                "Error: connect ECONNREFUSED 127.0.0.1:8001",
                "    at TCPConnectWrap.afterConnect [as oncomplete] (node:net:2021:16) (x65)",
                "",
                "13:28:00 [vite] hmr update /src/App.vue",
                "  ➜  Local:   http://localhost:5174/",
            ]),
            [E, E, E, None, None, None],
        );
        assert_eq!(run(&["TypeError: x is undefined", "    at foo (x.js:1:2)", "   "]), [E, E, None]);
        assert_eq!(run(&["ERROR boom", "    at foo (x.js:1:2)", "2026-11-30 12:00:00 INFO next", "plain"]), [E, E, None, None]);
        assert_eq!(run(&["WARN slow", "  details", "12:00:01 back to normal"]), [W, W, None]);
        assert_eq!(run(&["ERROR a", "INFO b", "c"]), [E, None, None]);
        assert_eq!(run(&["ERROR a", "[main] b"]), [E, None]);
    }

    #[test]
    fn only_the_head_of_a_long_line_counts_for_the_words() {
        let long = format!("{} ERROR", "x".repeat(100));
        assert_eq!(classify(&long, None), None);
        let wide = format!("{} ERROR", "字".repeat(100));
        assert_eq!(classify(&wide, None), None, "90 characters, not bytes");
        let short = format!("{} ERROR", "字".repeat(40));
        assert_eq!(classify(&short, None), E);
    }

    #[test]
    fn ansi_sequences_are_stripped() {
        assert_eq!(strip_ansi("\x1b[31mERROR\x1b[0m boom"), "ERROR boom");
        assert_eq!(strip_ansi("\x1b[1;32m  ➜\x1b[39m Local"), "  ➜ Local");
        assert_eq!(strip_ansi("\x1b[?25lhidden\x1b[?25h"), "hidden");
        assert_eq!(strip_ansi("plain"), "plain");
    }
}
