//! Processes Kovra did not start but that belong to a project: ghosts that an editor left
//! behind, and servers an AI tool started in a background terminal.
//!
//! - `detect`: the rules, as pure functions over a process table and a table of listeners.
//! - `monitor`: reading the system, caching, ending process trees, looking up who holds a port.
//! - `ops`: the supervisor's side: the scan loop and its event, the `external` state of a service, starting a service
//!   whose port an external process holds, and taking a service over.

pub mod detect;
pub mod monitor;
pub mod ops;

use serde::Serialize;

/// Who started a process, as far as the ancestors tell.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SourceKind {
    Vscode,
    Cursor,
    Windsurf,
    Jetbrains,
    Claude,
    Codex,
    WindowsTerminal,
    Explorer,
    /// An ancestor that is none of the above (its image name is the source).
    Other,
    /// The parent has exited and nothing was seen of where it came from.
    Orphan,
}

impl SourceKind {
    /// The words for the source column.
    pub fn label(self) -> Option<&'static str> {
        Some(match self {
            SourceKind::Vscode => tr!("VS Code 终端", "VS Code terminal"),
            SourceKind::Cursor => tr!("Cursor 终端", "Cursor terminal"),
            SourceKind::Windsurf => tr!("Windsurf 终端", "Windsurf terminal"),
            SourceKind::Jetbrains => tr!("JetBrains 终端", "JetBrains terminal"),
            SourceKind::Claude => tr!("Claude Code 后台终端", "Claude Code background terminal"),
            SourceKind::Codex => tr!("Codex 后台命令", "Codex background command"),
            SourceKind::WindowsTerminal => "Windows Terminal",
            SourceKind::Explorer => tr!("手动启动", "Started by hand"),
            SourceKind::Other | SourceKind::Orphan => return None,
        })
    }
}

/// One process of an external tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TreeProc {
    pub pid: u32,
    pub name: String,
    pub created_at: u64,
    /// Working set, bytes.
    pub mem: u64,
}

/// A service whose port the process (or something below it) listens on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExtService {
    pub key: String,
    pub env: String,
    pub env_name: String,
    /// `repo/service`
    pub service: String,
    pub repo: String,
    pub port: u16,
}

/// The directory a process runs in, as a repository and a worktree (`None`: the main directory).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExtDir {
    pub repo: String,
    pub path: String,
    pub worktree: Option<String>,
}

/// A process that is listed (the top of its tree).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExternalProc {
    pub pid: u32,
    /// Creation time, ms since the epoch: with the pid it names the process (ids are reused).
    pub created_at: u64,
    pub name: String,
    pub exe: Option<String>,
    pub cmdline: Option<String>,
    pub cwd: Option<String>,
    /// The command line and the directory could not be read ("无权限读取").
    pub unreadable: bool,
    pub project_id: String,
    /// Listening ports of the whole tree.
    pub ports: Vec<u16>,
    /// The parent has exited (or its id belongs to another process now).
    pub ghost: bool,
    pub ghost_reason: Option<String>,
    pub services: Vec<ExtService>,
    pub dir: Option<ExtDir>,
    pub source: String,
    pub source_kind: SourceKind,
    /// The process itself first, then everything below it.
    pub tree: Vec<TreeProc>,
    /// Working set of the whole tree, bytes.
    pub mem: u64,
    /// It showed up while Kovra was running (not there at the first scan).
    pub appeared: bool,
}

impl ExternalProc {
    pub fn key(&self) -> (u32, u64) {
        (self.pid, self.created_at)
    }
}

/// The payload of `external-changed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExternalList {
    pub items: Vec<ExternalProc>,
}

/// Who holds a port, for the "按端口查找" row of the page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PortHolder {
    pub port: u16,
    pub pid: u32,
    pub created_at: u64,
    pub name: String,
    pub cmdline: Option<String>,
    pub tree: Vec<TreeProc>,
    /// Why it cannot be ended from here (Kovra's own process tree, a system process).
    pub protected: Option<String>,
}

/// What happened to one process when a tree was ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct KillItem {
    pub pid: u32,
    pub name: String,
    /// `ended`, `gone`, `reused`, `denied` or `failed`.
    pub result: &'static str,
    /// For the ones that did not end: why, in words.
    pub message: Option<String>,
}

impl KillItem {
    pub fn is_ok(&self) -> bool {
        matches!(self.result, "ended" | "gone")
    }
}

/// A service that cannot start because a listed external process holds its port.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExternalBlock {
    pub key: String,
    /// `repo/service`
    pub service: String,
    pub port: u16,
    pub process: ExternalProc,
}

/// What `start_service` answers: started, or held back by an external process (`blocked_by_external`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StartServiceResult {
    pub started: bool,
    pub blocked_by_external: Option<ExternalBlock>,
}

/// What "全部启动" does with services whose ports external processes hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExternalChoice {
    /// End the processes, then start everything.
    Kill,
    /// Leave those services (and what waits for them) alone, start the rest.
    Skip,
}

/// The external process of a service, as the service rows carry it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ExtRef {
    pub pid: u32,
    pub created_at: u64,
    pub name: String,
    pub cmdline: Option<String>,
    pub source: String,
    pub source_kind: SourceKind,
    pub ports: Vec<u16>,
}

impl From<&ExternalProc> for ExtRef {
    fn from(p: &ExternalProc) -> Self {
        ExtRef { pid: p.pid, created_at: p.created_at, name: p.name.clone(), cmdline: p.cmdline.clone(), source: p.source.clone(), source_kind: p.source_kind, ports: p.ports.clone() }
    }
}
