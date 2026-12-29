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

// ---- what a structured line says about itself wins over any word in its message
static JSON_RE: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"^[\s\u{feff}]*\{.*"(?i-u:level|severity|lvl|levelname|log\.level|@l)"[\s\u{feff}]*:[\s\u{feff}]*"?([0-9A-Za-z_]+)"#)
});
static FMT_RE: LazyLock<Regex> = LazyLock::new(|| re(r#"(?:^|[\s\u{feff}])(?i-u:level|lvl|severity)="?([0-9A-Za-z_]+)"#));
static BAD_LEVEL: LazyLock<Regex> = LazyLock::new(|| re(r"^(?i-u:err|eror|error|fatal|critical|crit|panic|dpanic|severe|emerg|alert|50|60)$"));
static WARN_LEVEL: LazyLock<Regex> = LazyLock::new(|| re(r"^(?i-u:warn|warning|40)$"));
// ---- words that say nothing: a test that passed, "0 errors", the address of a request, the name a runner puts in front
static PASSED_RE: LazyLock<Regex> = LazyLock::new(|| re(r"^[\s\u{feff}]*[✓✔√]"));
static NOTHING_RE: LazyLock<Regex> = LazyLock::new(|| re(r"(?i-u:\b0 (errors?|failed|failures?|warnings?)\b)"));
static REQUEST_RE: LazyLock<Regex> = LazyLock::new(|| re(r"(?-u:\b)(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) [^\s\u{feff}]+"));
static RUNNER_RE: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9A-Za-z_.@/-]+[\s\u{feff}]+\|[\s\u{feff}]"));
// ---- errors, in the ways the tools of different languages write them
static ERR_RE: LazyLock<Regex> = LazyLock::new(|| re(r"(?-u:\b)(ERROR|FATAL|SEVERE|CRITICAL|FAILED)(?-u:\b)|(?-u:\b)ERR!|^FAILURE:|^[\s\u{feff}]*FAIL[\s\u{feff}]|^npm error(?-u:\b)|\[错误\]"));
// the lower-case ways: "[vite] ws proxy error:", "[error]", "error TS2304:", "error[E0382]:", "Failed to compile."
static ERR_WORD_RE: LazyLock<Regex> = LazyLock::new(|| {
    re(r"(?i-u:\berror)(:|\]|(?i-u:\[E[0-9]+\])|[\s\u{feff}]+(?i-u:[A-Z]+[0-9]+):)|(?i-u:\[error\])|(?i-u:\bfailed to (compile|start|load|connect|resolve|bind|listen)\b)|(?i-u:\bapp crashed\b)|(?i-u:is not recognized as (an internal|the name of))|(?i-u:\bcommand not found\b)|不是内部或外部命令|(?i-u:\bunhandled ?(promise ?)?rejection\b)")
});
static WARN_RE: LazyLock<Regex> = LazyLock::new(|| re(r"(?-u:\b)(WARN|WARNING)(?-u:\b)"));
static WARN_WORD_RE: LazyLock<Regex> = LazyLock::new(|| re(r"(?i-u:\bwarn(ing)?(:|\])|\[warn(ing)?\])"));
// "Error: connect ECONNREFUSED", "Error [ERR_X]: …", "java.io.IOException: …", "NoMethodError (undefined method …)"
static EXC_RE: LazyLock<Regex> = LazyLock::new(|| {
    re(r"^[\s\u{feff}]*(Uncaught[\s\u{feff}]+)?[0-9A-Za-z_$.:]*(Exception|Error)(?-u:\b)(:|$|[\s\u{feff}]+\[[A-Z0-9_]+\]:|[\s\u{feff}]+\()")
});
// a Python traceback, Java, .NET, a Go and a Rust panic, Elixir, make, klog, a failed Go test, what pytest marks with E
static START_BAD_RE: LazyLock<Regex> = LazyLock::new(|| {
    re(r"^(Traceback \(most recent call last\)|Exception in thread |Unhandled exception|panic: |goroutine [0-9]+ \[|thread '.*' (\([0-9]+\) )?panicked at |[\s\u{feff}]*\*\* \([0-9A-Za-z_.]+\) |make(\[[0-9]+\])?: \*\*\* |[EF][0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]+[\s\u{feff}]|[\s\u{feff}]*(fail|crit): [^\s\u{feff}]|[\s\u{feff}]*--- FAIL: |E {3,}[^\s\u{feff}])")
});
// Ruby ends with the class: "app.rb:12:in 'call': undefined method … (NoMethodError)"
static RUBY_RE: LazyLock<Regex> = LazyLock::new(|| re(r"\([0-9A-Za-z_:]*(Error|Exception)\)[\s\u{feff}]*$"));
// `{1,40}` counts UTF-16 units in JavaScript and characters here (they differ only for characters outside the BMP)
static START_RE: LazyLock<Regex> = LazyLock::new(|| {
    re(r"^[\s\u{feff}]*(PS [A-Za-z]:[^>]*> ?|[0-9]{4}-[0-9]{2}-[0-9]{2}[ T]|[0-9]{2}:[0-9]{2}:[0-9]{2}|\[[^\]]{1,40}\]|(INFO|DEBUG|TRACE)(?-u:\b)|(info|dbug|trce|debug|trace): )")
});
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
    if let Some(said) = JSON_RE.captures(plain).or_else(|| FMT_RE.captures(plain)) {
        return if BAD_LEVEL.is_match(&said[1]) {
            Some(Level::Error)
        } else if WARN_LEVEL.is_match(&said[1]) {
            Some(Level::Warn)
        } else {
            None
        };
    }
    if PASSED_RE.is_match(plain) {
        return None;
    }
    let body: &str = RUNNER_RE.find(plain).map_or(plain, |m| &plain[m.end()..]);
    // JavaScript takes the first 90 UTF-16 units; this takes 90 characters (the same for everything in the BMP)
    let head: &str = match body.char_indices().nth(90) {
        Some((i, _)) => &body[..i],
        None => body,
    };
    let head = REQUEST_RE.replace_all(head, "$1");
    let head = NOTHING_RE.replace_all(&head, "");
    if ERR_RE.is_match(&head) || ERR_WORD_RE.is_match(&head) || EXC_RE.is_match(body) || START_BAD_RE.is_match(body) || RUBY_RE.is_match(body) {
        return Some(Level::Error);
    }
    if WARN_RE.is_match(&head) || WARN_WORD_RE.is_match(&head) {
        return Some(Level::Warn);
    }
    // an empty line ends a block: what follows it is not part of the stack trace above
    if is_blank(body) || START_RE.is_match(body) {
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
            "npm error code ERESOLVE",
            "FAIL src/b.test.ts",
            "2026-12-28 15:24:40 [错误] 数据库连接失败",
            "'pnpm' is not recognized as an internal or external command",
            "bash: pnpm: command not found",
            "2026-11-30 12:00:00 ERROR main boom",
            "FATAL: database is down",
            "\x1b[31mERROR\x1b[0m",
            "启动ERROR了",
            "failed to bind port 3000",
            "  Error",
            r#"{"level":"error","ts":1735100000.1,"caller":"db/pool.go:41","msg":"connect failed"}"#,
            r#"{"level":50,"time":1735100000000,"pid":7,"msg":"boom"}"#,
            r#"{"severity":"ERROR","message":"boom"}"#,
            "time=2026-12-25T10:00:00Z level=error msg=\"boom\"",
            "error[E0382]: borrow of moved value: `x`",
            "thread 'main' panicked at src/main.rs:4:5:",
            "thread 'main' (12) panicked at src/main.rs:4:5:",
            "fail: Microsoft.EntityFrameworkCore.Database.Command[20102]",
            "Unhandled exception. System.InvalidOperationException: Sequence contains no elements",
            "app/models/cart.rb:12:in 'total': undefined method 'sum' for nil (NoMethodError)",
            "NoMethodError (undefined method 'sum' for nil:NilClass):",
            "** (MatchError) no match of right hand side value: {:error, :enoent}",
            "Exception in thread \"main\" java.lang.NullPointerException",
            "panic: runtime error: index out of range [3] with length 3",
            "goroutine 1 [running]:",
            "FAILED tests/test_cart.py::test_total - AssertionError: assert 3 == 4",
            "E       assert 3 == 4",
            "--- FAIL: TestTotal (0.00s)",
            "make: *** [Makefile:4: run] Error 1",
            "E1225 10:00:00.000000    1 controller.go:114] sync failed",
            "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'",
            "[nodemon] app crashed - waiting for file changes before starting...",
            "> Task :compileJava FAILED",
            "api-1  | Error: connect ECONNREFUSED 127.0.0.1:5432",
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
            "✓ handles error: missing token (3 ms)",
            "GET /api/errors?level=error: 200",
            r#"{"level":"info","msg":"0 ERROR rows"}"#,
            r#"{"level":30,"msg":"retry after ERROR"}"#,
            "level=info msg=\"last ERROR was cleared\"",
            "Tests: 0 failed, 12 passed",
            "info: Microsoft.Hosting.Lifetime[14]",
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
        assert_eq!(run(&["Error: boom", "    at x", "PS C:\\code\\my web> npm run dev", "ready"]), [E, E, None, None]);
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
