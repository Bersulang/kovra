//! The shapes the API answers with (`cli/PROTOCOL.md`). Every field is always present: a missing value is `null`, so a
//! client never has to tell "absent" from "unknown".

use super::logclass::Level;
use crate::model::ServiceStatus;
use crate::outbound::OutboundLink;
use crate::process::logbuf::LogLine;
use crate::supervisor::{EnvStatus, EnvironmentInfo, ServiceInfo};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct ProjectView {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct EnvView {
    pub id: String,
    pub name: String,
    pub is_main: bool,
    pub status: EnvStatus,
}

impl From<&EnvironmentInfo> for EnvView {
    fn from(e: &EnvironmentInfo) -> Self {
        EnvView { id: e.id.clone(), name: e.name.clone(), is_main: e.is_main, status: e.status }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ExternalView {
    pub pid: u32,
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ServiceView {
    pub name: String,
    pub repo: String,
    pub service: String,
    pub key: String,
    pub status: ServiceStatus,
    pub ready: bool,
    pub port: Option<u16>,
    pub url: Option<String>,
    pub pid: Option<u32>,
    pub worktree: String,
    pub branch: Option<String>,
    pub started_at_ms: Option<u64>,
    pub exited_at_ms: Option<u64>,
    pub exit_code: Option<i32>,
    pub reason: Option<String>,
    pub blocked_by: Option<String>,
    pub listening_elsewhere: Option<Vec<u16>>,
    pub external: Option<ExternalView>,
    pub error: Option<String>,
    /// Where the service's requests actually go.
    pub outbound: Vec<OutboundLink>,
}

impl From<&ServiceInfo> for ServiceView {
    fn from(s: &ServiceInfo) -> Self {
        let r = &s.runtime;
        ServiceView {
            name: format!("{}/{}", s.repo, s.service),
            repo: s.repo.clone(),
            service: s.service.clone(),
            key: s.key.clone(),
            status: r.status,
            ready: matches!(r.status, ServiceStatus::Running | ServiceStatus::External),
            port: s.port,
            url: s.url.clone(),
            pid: r.pid,
            worktree: s.worktree.clone(),
            branch: s.branch.clone(),
            started_at_ms: r.started_at_ms,
            exited_at_ms: r.exited_at_ms,
            exit_code: r.exit_code,
            reason: r.reason.clone(),
            blocked_by: r.blocked_by.clone(),
            listening_elsewhere: r.listening_elsewhere.clone(),
            external: s.external.as_ref().map(|x| ExternalView { pid: x.pid, name: x.name.clone() }),
            error: s.error.clone(),
            outbound: s.outbound.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct LogLineView {
    pub seq: u64,
    pub ts_ms: u64,
    pub text: String,
    pub level: Option<Level>,
}

/// The lines a `logs` request (or the errors of a `wait` that saw a crash) selects.
#[derive(Debug, Clone)]
pub struct LogSelection {
    pub lines: Vec<LogLineView>,
    pub error_count: usize,
    pub truncated: bool,
}

/// Classify the whole buffer in order (a continuation line inherits from the line before it, across runs as in the window),
/// then keep the current run (lines from `run_from` on, everything when the service never ran), then the errors, then the
/// last `limit`.
pub fn select_lines(buffer: &[LogLine], run_from: Option<u64>, all_runs: bool, errors: bool, limit: usize) -> LogSelection {
    let mut prev = None;
    let classified: Vec<LogLineView> = buffer
        .iter()
        .map(|l| {
            let text = super::logclass::strip_ansi(&l.text);
            prev = super::logclass::classify(&text, prev);
            LogLineView { seq: l.seq, ts_ms: l.ts_ms, text, level: prev }
        })
        .collect();
    let run: Vec<LogLineView> = match run_from {
        Some(from) if !all_runs => classified.into_iter().filter(|l| l.seq >= from).collect(),
        _ => classified,
    };
    let error_count = run.iter().filter(|l| l.level == Some(Level::Error)).count();
    let mut kept: Vec<LogLineView> = if errors { run.into_iter().filter(|l| l.level == Some(Level::Error)).collect() } else { run };
    let truncated = kept.len() > limit;
    if truncated {
        kept.drain(..kept.len() - limit);
    }
    LogSelection { lines: kept, error_count, truncated }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn buf(lines: &[&str]) -> Vec<LogLine> {
        lines.iter().enumerate().map(|(i, t)| LogLine { seq: i as u64 + 1, ts_ms: 1000 + i as u64, text: t.to_string() }).collect()
    }

    fn texts(s: &LogSelection) -> Vec<&str> {
        s.lines.iter().map(|l| l.text.as_str()).collect()
    }

    #[test]
    fn lines_are_kept_from_the_current_run_then_filtered_then_cut() {
        let b = buf(&["ERROR old", "old line", "12:00:00 start", "\x1b[31mERROR\x1b[0m new", "    at x (a.js:1:2)", "", "fine"]);
        let all = select_lines(&b, None, false, false, 100);
        assert_eq!(all.lines.len(), 7, "never ran in this session: everything");
        assert_eq!(all.error_count, 4, "ERROR old, the inherited old line, ERROR new and its frame");
        let cur = select_lines(&b, Some(3), false, false, 100);
        assert_eq!(texts(&cur), ["12:00:00 start", "ERROR new", "    at x (a.js:1:2)", "", "fine"]);
        assert_eq!((cur.error_count, cur.truncated), (2, false));
        let errs = select_lines(&b, Some(3), false, true, 100);
        assert_eq!(texts(&errs), ["ERROR new", "    at x (a.js:1:2)"]);
        assert_eq!(errs.lines[0].level, Some(Level::Error));
        let every = select_lines(&b, Some(3), true, true, 100);
        assert_eq!(every.lines.len(), 4, "all runs");
        let cut = select_lines(&b, Some(3), false, false, 2);
        assert_eq!(texts(&cut), ["", "fine"]);
        assert!(cut.truncated);
        assert_eq!(cut.error_count, 2, "counted before the cut");
    }
}
