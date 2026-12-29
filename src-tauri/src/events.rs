//! Event abstraction so the core never depends on tauri types.

use crate::external::ExternalList;
use crate::model::ServiceRuntime;
use crate::process::logbuf::LogLine;
use serde::Serialize;
use std::sync::Arc;

#[derive(Debug, Clone, Serialize)]
pub struct ServiceStatusEvent {
    pub key: String,
    #[serde(flatten)]
    pub runtime: ServiceRuntime,
}

#[derive(Debug, Clone, Serialize)]
pub struct LogBatch {
    pub key: String,
    pub lines: Vec<LogLine>,
}

#[derive(Debug, Clone, Serialize)]
pub struct EnvsChanged {
    pub project_id: String,
}

/// The files (or the index, HEAD, refs) of a watched worktree changed.
#[derive(Debug, Clone, Serialize)]
pub struct GitChanged {
    pub path: String,
}

/// A line of progress of a running git operation ("Receiving objects: 45%").
#[derive(Debug, Clone, Serialize)]
pub struct GitProgress {
    pub op_id: String,
    pub line: String,
}

/// Output of a user terminal (UTF-8, escape sequences untouched).
#[derive(Debug, Clone, Serialize)]
pub struct TermOutput {
    pub id: String,
    pub data: String,
    /// Where this chunk ends in everything the terminal ever printed (UTF-16 units): the window joins a snapshot and the
    /// events after it with this.
    pub end: u64,
}

/// The shell of a user terminal ended.
#[derive(Debug, Clone, Serialize)]
pub struct TermExit {
    pub id: String,
    pub code: Option<i32>,
}

/// Kovra restarted a service because its configuration files changed (`files`), or paused doing so after it crashed
/// twice right after such restarts (`paused`). The window shows a toast.
#[derive(Debug, Clone, Serialize)]
pub struct AutoRestartEvent {
    pub key: String,
    pub files: Vec<String>,
    pub paused: bool,
}

/// Something that is done once (tests, a build) began or ended.
#[derive(Debug, Clone, Serialize)]
pub struct TaskStatus {
    pub key: String,
    pub project_id: String,
    pub env: String,
    /// `<repo>:<name>`
    pub id: String,
    pub name: String,
    pub cmd: String,
    /// running, done, failed, stopped
    pub state: &'static str,
    pub exit_code: Option<i32>,
    pub started_at_ms: u64,
    pub ended_at_ms: Option<u64>,
    /// the first line of this run
    pub from_seq: u64,
}

#[derive(Debug, Clone)]
pub enum Event {
    ServiceStatus(ServiceStatusEvent),
    LogBatch(LogBatch),
    EnvsChanged(EnvsChanged),
    TermOutput(TermOutput),
    TermExit(TermExit),
    ExternalChanged(ExternalList),
    GitChanged(GitChanged),
    GitProgress(GitProgress),
    AutoRestart(AutoRestartEvent),
    Task(TaskStatus),
}

impl Event {
    /// Event name as seen by the frontend.
    pub fn name(&self) -> &'static str {
        match self {
            Event::ServiceStatus(_) => "service-status",
            Event::LogBatch(_) => "log-batch",
            Event::EnvsChanged(_) => "envs-changed",
            Event::TermOutput(_) => "term-output",
            Event::TermExit(_) => "term-exit",
            Event::ExternalChanged(_) => "external-changed",
            Event::GitChanged(_) => "git-changed",
            Event::GitProgress(_) => "git-progress",
            Event::AutoRestart(_) => "service-auto-restart",
            Event::Task(_) => "task-status",
        }
    }

    pub fn payload(&self) -> serde_json::Value {
        match self {
            Event::ServiceStatus(e) => serde_json::to_value(e),
            Event::LogBatch(e) => serde_json::to_value(e),
            Event::EnvsChanged(e) => serde_json::to_value(e),
            Event::TermOutput(e) => serde_json::to_value(e),
            Event::TermExit(e) => serde_json::to_value(e),
            Event::ExternalChanged(e) => serde_json::to_value(e),
            Event::GitChanged(e) => serde_json::to_value(e),
            Event::GitProgress(e) => serde_json::to_value(e),
            Event::AutoRestart(e) => serde_json::to_value(e),
            Event::Task(e) => serde_json::to_value(e),
        }
        .unwrap_or(serde_json::Value::Null)
    }
}

pub trait EventSink: Send + Sync + 'static {
    fn emit(&self, event: Event);
}

pub struct NullSink;

impl EventSink for NullSink {
    fn emit(&self, _event: Event) {}
}

/// Forwards events into an unbounded channel (used by tests).
pub struct ChannelSink(pub tokio::sync::mpsc::UnboundedSender<Event>);

impl EventSink for ChannelSink {
    fn emit(&self, event: Event) {
        let _ = self.0.send(event);
    }
}

pub type SharedSink = Arc<dyn EventSink>;
