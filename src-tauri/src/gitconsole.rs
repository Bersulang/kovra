//! The Git console: a ring of the git commands Kovra ran, with their duration and output.
//! Every command of the git modules is recorded here, reads included (`read_only` lets the window hide them).

use serde::Serialize;
use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// Entries kept.
const KEEP: usize = 800;
/// Characters of output kept per entry.
const MAX_OUT: usize = 24_000;

#[derive(Debug, Clone, Serialize)]
pub struct ConsoleEntry {
    pub id: u64,
    /// Start, Unix milliseconds.
    pub at: u64,
    /// The directory git ran in.
    pub dir: String,
    /// `git status --porcelain=v2 ...` as it would be typed.
    pub command: String,
    pub millis: u64,
    /// `None` when the process could not start or was ended.
    pub code: Option<i32>,
    pub output: String,
    pub read_only: bool,
    pub cancelled: bool,
}

static LOG: Mutex<VecDeque<ConsoleEntry>> = Mutex::new(VecDeque::new());
static NEXT: Mutex<u64> = Mutex::new(1);

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Quote an argument the way a shell would need it (only for display).
fn show_arg(a: &str) -> String {
    if !a.is_empty() && a.chars().all(|c| c.is_alphanumeric() || "-_./:=@%+,#~^{}\\".contains(c) || (c as u32) > 127) {
        a.to_string()
    } else {
        format!("\"{}\"", a.replace('"', "\\\""))
    }
}

pub fn display_command(args: &[&str]) -> String {
    let mut out = String::from("git");
    let mut skip_next = false;
    for a in args {
        if skip_next {
            skip_next = false;
            continue;
        }
        // the -c settings every call carries are noise
        if *a == "-c" {
            skip_next = true;
            continue;
        }
        out.push(' ');
        out.push_str(&show_arg(a));
    }
    out
}

fn clip(s: &str) -> String {
    if s.chars().count() <= MAX_OUT {
        return s.to_string();
    }
    let head: String = s.chars().take(MAX_OUT).collect();
    trf!("{head}\n…（输出太长，后面的部分没有保留）", "{head}\n… (output too long; the rest wasn't kept)")
}

#[allow(clippy::too_many_arguments)]
pub fn record(dir: &str, args: &[&str], started_ms: u64, millis: u64, code: Option<i32>, output: &str, read_only: bool, cancelled: bool) {
    let id = {
        let mut n = NEXT.lock().unwrap();
        let id = *n;
        *n += 1;
        id
    };
    let e = ConsoleEntry { id, at: started_ms, dir: dir.to_string(), command: display_command(args), millis, code, output: clip(output.trim_end()), read_only, cancelled };
    let mut log = LOG.lock().unwrap();
    if log.len() >= KEEP {
        // a flood of status reads must not push the commands that wrote out of the list: the oldest read goes first
        match log.iter().position(|x| x.read_only) {
            Some(i) => log.remove(i),
            None => log.pop_front(),
        };
    }
    log.push_back(e);
}

/// Oldest first.
pub fn entries() -> Vec<ConsoleEntry> {
    LOG.lock().unwrap().iter().cloned().collect()
}

pub fn clear() {
    LOG.lock().unwrap().clear();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_are_shown_without_the_config_noise_and_quoted() {
        assert_eq!(display_command(&["-c", "core.quotepath=off", "status", "--porcelain=v2", "-z"]), "git status --porcelain=v2 -z");
        assert_eq!(display_command(&["commit", "-m", "a b"]), "git commit -m \"a b\"");
        assert_eq!(display_command(&["add", "--", "文档/说明.md"]), "git add -- 文档/说明.md");
    }

    #[test]
    fn a_flood_of_reads_does_not_push_a_write_out() {
        record("d", &["commit", "-m", "unique-write-marker"], 0, 1, Some(0), "", false, false);
        for _ in 0..(KEEP + 50) {
            record("d", &["status"], 0, 1, Some(0), "", true, false);
        }
        assert!(entries().iter().any(|e| e.command.contains("unique-write-marker")));
        assert!(entries().len() <= KEEP);
    }

    #[test]
    fn long_output_is_cut() {
        let long = "x".repeat(MAX_OUT + 50);
        assert!(clip(&long).contains("输出太长"));
        assert_eq!(clip("short"), "short");
    }
}
