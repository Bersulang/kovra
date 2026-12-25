//! A service is a terminal: its shell is a real ConPTY shell in the service's directory with the service's final
//! environment variables, and Kovra starts, stops and restarts the service by typing into it (the start command plus
//! Enter, or Ctrl+C), exactly as the user would. This module is the machinery behind that:
//!
//! * the per-service state (`Entry`: status, the shell, the command that runs in it),
//! * the monitor that turns what the terminal reports (shell integration events, the process tree, the port) into the
//!   service's status,
//! * starting (assemble the command line, type it), stopping (Ctrl+C, then the process tree after a grace period; the shell
//!   stays) and the verdict when a command ends.
//!
//! Status sources, most reliable first: shell integration (OSC 633: prompt, command start, command end with exit code and the
//! command line), the process tree (something runs below the shell), the port (listening means running).

use crate::envs::EffectiveService;
use crate::events::{Event, ServiceStatusEvent, SharedSink};
use crate::model::{ServiceRuntime, ServiceStatus};
use crate::prepare::{Installs, PrepareStep};
use crate::process::logbuf::{LogSink, LOG_CAP};
use crate::process::osc::Osc;
use crate::process::procs::{self, Seen};
use crate::process::ready;
use crate::process::stats;
use crate::process::text::TextCollector;
use crate::shells::{self, Shell};
use crate::terminals::{self, Observer, TermNote, TermRequest, TerminalManager};
use regex::Regex;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot, watch};

/// How long Ctrl+C gets before the process tree below the shell is ended.
pub const STOP_GRACE: Duration = Duration::from_secs(5);
/// A start that prints nothing but computes (a compiler or a linker at one big piece) is given this many times the ready timeout.
const BUSY_FACTOR: u32 = 10;
/// So many notes of a terminal are taken in before its processes and port are looked at (a program that never stops printing
/// must not keep that from happening).
const NOTES_PER_TICK: usize = 1000;
/// The exit code of the `else` branch of a command line that installs first: the install failed.
pub const INSTALL_FAILED: i32 = 97;
/// How long a command that the user ran by hand (in a service without a port) has to run before it counts as the service.
const PROMOTE_AFTER: Duration = Duration::from_secs(3);
/// `STATUS_CONTROL_C_EXIT` and the shell convention for SIGINT: what a command that Ctrl+C ended exits with.
const CTRL_C_CODES: [i32; 3] = [-1_073_741_510, 130, 3_221_225_786u32 as i32];

/// What a started service ends in, for the services that wait for it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Outcome {
    Pending,
    Ready,
    /// Root cause (`repo/service`).
    Failed(String),
}

pub(crate) struct Usage {
    pub env: String,
    pub worktree: String,
    pub short: String,
}

/// The dependencies that are installed in the same line before the service starts.
pub(crate) struct Install {
    pub steps: Vec<PrepareStep>,
    pub cwd: PathBuf,
    pub worktree: PathBuf,
    pub memory: Installs,
    /// The turns of the directories that are installed into: nobody else installs there until this value is dropped, which
    /// happens when the install has finished and also however else the run ends.
    pub _turns: Vec<tokio::sync::OwnedMutexGuard<()>>,
}

/// What `launch` types and what belongs to that run.
pub(crate) struct Start<'a> {
    /// The command Kovra assembled.
    pub cmd: &'a str,
    pub cwd: &'a str,
    pub install: Option<Install>,
    pub outcome_tx: watch::Sender<Outcome>,
    pub usage: Usage,
    /// Nobody looked whether the service's port is free (Kovra was told to leave the port alone).
    pub port_unchecked: bool,
    /// The start was stopped in the meantime.
    pub cancelled: &'a (dyn Fn() -> bool + Sync),
}

/// One command that runs (or is about to run) in the shell of a service.
pub(crate) struct Run {
    /// Kovra typed it (a start); otherwise the user did.
    pub ours: bool,
    /// The line as it was typed (empty: not known, a plain `cmd` shell does not tell).
    pub cmd: String,
    /// It is the service: Kovra started it, or the port began to listen while it ran.
    pub promoted: bool,
    pub confirmed: bool,
    pub ready: bool,
    pub port_seen: bool,
    /// The dependencies are being installed: the service itself has not begun. The line [`installed_mark`] ends it.
    pub install: Option<Install>,
    pub mark: &'static str,
    pub stopping: bool,
    pub timed_out: bool,
    /// When the service's own command began (after the install).
    pub started: Instant,
    /// Another program was listening on the service's port before the run began. As long as only that one listens, the service
    /// is not up.
    pub port_before: Option<Seen>,
    pub busy_since: Option<Instant>,
    /// When something was last seen running below the shell.
    pub seen_at: Option<Instant>,
    pub ready_rx: Option<oneshot::Receiver<()>>,
    pub outcome_tx: Option<watch::Sender<Outcome>>,
}

/// The shell of a service and what is known about it.
#[derive(Default)]
pub(crate) struct ShState {
    pub term: Option<String>,
    pub shell_id: String,
    pub env_sig: String,
    /// The shell was started with the integration script.
    pub launched_integrated: bool,
    /// When the shell started (a shell started with the integration gets a while to report itself before its children count as
    /// commands: Git Bash runs git, uname, … while it reads its profile).
    pub born: Option<Instant>,
    /// The integration reported itself (the first prompt).
    pub integrated: bool,
    /// A prompt is shown and nothing runs (only known with the integration).
    pub idle: bool,
    pub saw_output: bool,
    pub last_output: Option<Instant>,
    pub run: Option<Run>,
    /// Something ran in this shell (a start, or a command the integration saw): before that its output is the shell's own banner and
    /// prompts, which are no log of the service.
    pub ran: bool,
    /// The log's last line was empty, or a run has just begun: the next empty line is left out. A program that clears the
    /// screen (vite at start) comes out of the console as a screenful of empty lines; one empty line is all the log keeps.
    pub log_blank: bool,
    pub ctrl_c_at: Option<Instant>,
    /// When the last command ended (the integration's `D`). The console draws its text a moment after the shell's markers come
    /// through, so the last lines of a command can arrive after its end: they still belong to the log for [`LATE_OUTPUT`].
    pub ended_at: Option<Instant>,
    /// Lines the shell printed while nothing ran (its prompts): such a line arriving late ends a command's late output.
    pub prompt_lines: Vec<String>,
    /// The command line the shell reported with the last `E` (it belongs to the next `C`).
    pub pending_cmd: Option<String>,
    /// The line that was typed last, by Kovra or (as the shell reports it) by the user.
    pub typed: String,
    /// Everything that ran below the shell during the run (a child whose parent has gone is still part of the service).
    pub known: Vec<Seen>,
    /// What was below the shell before the run began and is no part of it: the real shell behind Git Bash's `bash.exe`, and what
    /// the user left running in the background of this terminal.
    pub before: Vec<Seen>,
    /// Look once at what is below the shell while its prompt is shown (that is the next `before`).
    pub survey: bool,
    /// What the last run of the service left behind when it ended. See [`Entry::end_leftovers`].
    pub left: Vec<Seen>,
    /// The command that ended last was the service: what the next look finds was left by it.
    pub left_open: bool,
    /// The end of a command whose install has not been reported as finished yet: its mark may still be on the way.
    pub held_end: Option<Option<i32>>,
    /// When the processes of the run last used a good part of a processor.
    pub busy_at: Option<Instant>,
    pub custom: Option<String>,
    pub port: Option<u16>,
    pub ready_re: Option<Regex>,
    /// The last output as plain text (to recognise cmd's "Terminate batch job (Y/N)?").
    pub tail: String,
    pub ready_timeout: Duration,
    /// CPU / memory of the process tree: the sampler and when it last ran.
    pub sampler: stats::TreeSampler,
    pub sampled: Option<Instant>,
}

pub(crate) struct Entry {
    pub key: String,
    pub sink: SharedSink,
    pub rt: Mutex<ServiceRuntime>,
    pub status_tx: watch::Sender<ServiceStatus>,
    pub logs: Arc<LogSink>,
    pub epoch_tx: watch::Sender<u64>,
    pub outcome: Mutex<Option<watch::Receiver<Outcome>>>,
    pub usage: Mutex<Option<Usage>>,
    pub sh: Mutex<ShState>,
    /// One shell is made at a time.
    making_shell: tokio::sync::Mutex<()>,
    /// One start or stop works in the shell at a time.
    turn: tokio::sync::Mutex<()>,
    /// The service is gone (its environment or project was deleted): no shell is made for it any more.
    retired: AtomicBool,
}

/// What decides the status when a command ends.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct ExitFacts {
    pub code: Option<i32>,
    /// Ctrl+C (by the user or by Kovra) or a stop.
    pub interrupted: bool,
    pub ready: bool,
    pub port_seen: bool,
    /// It ended before the dependencies were installed.
    pub installing: bool,
    pub timed_out: bool,
    /// The shell itself ended.
    pub shell_gone: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Verdict {
    pub status: ServiceStatus,
    pub exit_code: Option<i32>,
    pub reason: Option<String>,
}

/// How long a start waits for its configured port before what its processes listen on elsewhere counts (a server may open a
/// helper port first).
const ELSEWHERE_AFTER: Duration = Duration::from_secs(3);

/// How long a shell started with the integration has to report itself before what runs below it is taken for commands.
const INTEGRATION_GRACE: Duration = Duration::from_secs(20);

/// How long output that arrives after a command ended still counts as that command's (see [`ShState::ended_at`]).
const LATE_OUTPUT: Duration = Duration::from_millis(400);

/// A line that is the shell's prompt rather than output: one seen while nothing ran, or the default prompt of PowerShell
/// (`PS C:\web>`) or Git Bash / MSYS2 (`dev@PC MINGW64 ~/web (main)`, `$`).
fn looks_like_prompt(line: &str, seen: &[String]) -> bool {
    let t = line.trim();
    if t.is_empty() {
        return false;
    }
    if seen.iter().any(|p| p == t) || matches!(t, "$" | "#" | ">") || (t.starts_with("PS ") && t.ends_with('>')) {
        return true;
    }
    let mut words = t.split_whitespace();
    let (Some(who), Some(sys)) = (words.next(), words.next()) else { return false };
    who.contains('@') && ["MINGW", "MSYS", "UCRT", "CLANG"].iter().any(|p| sys.starts_with(p))
}

/// The status a service ends in when its command ended.
///
/// * Ctrl+C / stop, or the shell ending: stopped (never a crash).
/// * a non-zero exit code: crashed;
/// * it ended before it was ready, or after its port had been listening: crashed (a server does not just end);
/// * otherwise (a service without a port that ended normally): stopped.
pub(crate) fn verdict(f: ExitFacts) -> Verdict {
    let code = f.code;
    let ctrl_c = code.is_some_and(|c| CTRL_C_CODES.contains(&c));
    if f.timed_out {
        return Verdict { status: ServiceStatus::Crashed, exit_code: code, reason: Some("ready timeout".into()) };
    }
    if f.interrupted || f.shell_gone || ctrl_c {
        return Verdict { status: ServiceStatus::Stopped, exit_code: None, reason: None };
    }
    if f.installing {
        return Verdict { status: ServiceStatus::Crashed, exit_code: code, reason: Some(tr!("依赖安装失败", "Installing dependencies failed").into()) };
    }
    if let Some(c) = code
        && c != 0
    {
        let reason = (!f.ready).then(|| format!("exited before ready (code {c})"));
        return Verdict { status: ServiceStatus::Crashed, exit_code: Some(c), reason };
    }
    if !f.ready {
        return Verdict { status: ServiceStatus::Crashed, exit_code: code, reason: Some(format!("exited before ready{}", code.map(|c| format!(" (code {c})")).unwrap_or_default())) };
    }
    if f.port_seen {
        return Verdict { status: ServiceStatus::Crashed, exit_code: code, reason: Some(tr!("命令结束了，端口不再监听", "The command ended and the port is no longer listening").into()) };
    }
    Verdict { status: ServiceStatus::Stopped, exit_code: code, reason: None }
}

// ---------------------------------------------------------------------------------------------
// the command line that is typed
// ---------------------------------------------------------------------------------------------

fn ps_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// Words that PowerShell would not hand on as they are, made safe. Only whole words outside quotes are touched.
///
/// * It takes a bare `--` for itself when it starts a script (npm is `npm.ps1`), so `npm run dev -- --port 1` reaches npm
///   without the `--`. A quoted `'--'` is an argument like any other.
/// * It reads `-Dspring.profiles.active=dev` as a parameter whose name ends at the first `.` (or `[`) and passes two
///   arguments, `-Dspring` and `.profiles.active=dev`. Quoted it is one; a word that has quotes or variables of its own gets a
///   backtick in front, which says the same and leaves the rest of the word alone.
pub fn ps_args(cmd: &str) -> String {
    let mut out = String::with_capacity(cmd.len() + 4);
    let (mut quote, mut word) = (None::<char>, String::new());
    let splits = |w: &str| {
        let plain = &w[..w.find(['"', '\'']).unwrap_or(w.len())];
        plain.strip_prefix('-').is_some_and(|n| n.starts_with(|c: char| c.is_ascii_alphabetic())) && plain.find([':', '.', '[']).is_some_and(|i| plain.as_bytes()[i] != b':')
    };
    let flush = |out: &mut String, word: &mut String| {
        if word == "--" {
            out.push_str("'--'");
        } else if splits(word) {
            if word.contains(['"', '\'', '`', '$', '(', '{', '@', ';', '|', '&']) {
                out.push('`');
                out.push_str(word);
            } else {
                out.push_str(&ps_quote(word));
            }
        } else {
            out.push_str(word);
        }
        word.clear();
    };
    for c in cmd.chars() {
        match quote {
            Some(q) => {
                word.push(c);
                if c == q {
                    quote = None;
                }
            }
            None if c == '"' || c == '\'' => {
                quote = Some(c);
                word.push(c);
            }
            None if c.is_whitespace() => {
                flush(&mut out, &mut word);
                out.push(c);
            }
            None => word.push(c),
        }
    }
    flush(&mut out, &mut word);
    out
}

/// The program at the beginning of a command, written so that the shell finds it.
///
/// * PowerShell and bash never run a program of the current directory by its bare name (`mvnw.cmd`): it gets `.\` or `./` in
///   front when it is there and the PATH has none of that name. cmd does run it, unless a variable switches that off.
/// * Git Bash takes a `\` for an escape: `..\mvnw.cmd` and `.venv\Scripts\python.exe` are written with `/`.
fn native_program(family: Family, cwd: &str, cmd: &str) -> String {
    let end = cmd.find(char::is_whitespace).unwrap_or(cmd.len());
    let (first, rest) = cmd.split_at(end);
    if first.contains(['"', '\'', '`', '$', '=']) {
        return cmd.to_string();
    }
    if !first.contains(['/', '\\']) {
        let here = !first.is_empty() && !first.starts_with('.') && Path::new(cwd).join(first).is_file();
        let found = family == Family::Cmd && std::env::var_os("NoDefaultCurrentDirectoryInExePath").is_none();
        if found || !here || crate::shellops::which(first).is_some() {
            return cmd.to_string();
        }
        let dot = if cfg!(windows) && family != Family::Posix { ".\\" } else { "./" };
        return format!("{dot}{first}{rest}");
    }
    // (a `\` in front of anything else is an escape that is meant)
    let path = |i: usize| first[i + 1..].starts_with(|c: char| c.is_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if cfg!(windows) && family == Family::Posix && first.contains('\\') && first.match_indices('\\').all(|(i, _)| path(i)) {
        return format!("{}{rest}", first.replace('\\', "/"));
    }
    cmd.to_string()
}

/// The line that says the install is over and the service begins. It is printed by the typed line itself (between the two), so
/// Kovra knows when without a second command, in every shell.
pub fn installed_mark() -> &'static str {
    tr!("[Kovra] 依赖已安装，开始启动服务", "[Kovra] Dependencies installed, starting the service")
}

/// The line to type for `start`, preceded by what has to be installed (each step only when the one before succeeded).
///
/// * PowerShell 5 has no `&&`: `npm install; if ($?) { npm run dev } else { cmd /c exit 97 }`
/// * cmd and bash use `&&`.
///
/// Between the install and the start it prints [`installed_mark`].
/// A step that runs in another directory than the service (a workspace root) changes there and back.
pub fn compose_line(shell_id: &str, cwd: &str, steps: &[PrepareStep], start: &str) -> String {
    let start = native_program(shell_family(shell_id), cwd, start.trim());
    let same = |p: &std::path::Path| p.to_string_lossy().replace('\\', "/").trim_end_matches('/').eq_ignore_ascii_case(cwd.replace('\\', "/").trim_end_matches('/'));
    match shell_family(shell_id) {
        Family::PowerShell => {
            let start = ps_args(&start);
            let start = if start.starts_with('"') { format!("& {start}") } else { start };
            let start = if steps.is_empty() { start } else { format!("{}; {start}", ps_quote(installed_mark())) };
            fn chain(steps: &[PrepareStep], cwd: &str, start: &str, here: &dyn Fn(&std::path::Path) -> bool, at: &str) -> String {
                let Some((s, rest)) = steps.split_first() else {
                    return if at == cwd { start.to_string() } else { format!("Set-Location -LiteralPath {}; {start}", ps_quote(cwd)) };
                };
                let dir = s.dir.to_string_lossy().into_owned();
                let go = if here(&s.dir) && at == cwd { String::new() } else { format!("Set-Location -LiteralPath {}; ", ps_quote(&dir)) };
                let cmd = ps_args(&s.cmd);
                let cmd = if cmd.starts_with('"') { format!("& {cmd}") } else { cmd };
                let fail = if cfg!(windows) {
                    format!("cmd /c exit {INSTALL_FAILED}")
                } else {
                    format!("sh -c 'exit {INSTALL_FAILED}'")
                };
                format!("{go}{cmd}; if ($?) {{ {} }} else {{ {fail} }}", chain(rest, cwd, start, here, &dir))
            }
            chain(steps, cwd, &start, &same, cwd)
        }
        Family::Cmd | Family::Posix => {
            let start = if matches!(shell_family(shell_id), Family::Cmd) { crate::process::normalize_cmd(&start, true) } else { start };
            let cd = |d: &str| match shell_family(shell_id) {
                Family::Cmd => format!("cd /d \"{d}\""),
                _ => {
                    let path = if cfg!(windows) { d.replace('\\', "/") } else { d.to_string() };
                    format!("cd '{}'", path.replace('\'', "'\\''"))
                }
            };
            let mut parts: Vec<String> = vec![];
            let mut at = cwd.to_string();
            for s in steps {
                if !same(&s.dir) || at != cwd {
                    parts.push(cd(&s.dir.to_string_lossy()));
                    at = s.dir.to_string_lossy().into_owned();
                }
                parts.push(s.cmd.clone());
            }
            if at != cwd {
                parts.push(cd(cwd));
            }
            if !steps.is_empty() {
                let quote = if matches!(shell_family(shell_id), Family::Cmd) { "" } else { "'" };
                parts.push(format!("echo {quote}{}{quote}", installed_mark()));
            }
            parts.push(start);
            parts.join(" && ")
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Family {
    PowerShell,
    Cmd,
    Posix,
}

fn shell_family(id: &str) -> Family {
    match id {
        "pwsh" | "powershell" => Family::PowerShell,
        "cmd" => Family::Cmd,
        _ => Family::Posix,
    }
}

/// A fingerprint of what a shell was started with (directory, shell and every variable): when it differs from what the
/// service would get now, the shell is out of date ("环境变量已变更").
pub(crate) fn env_signature(eff: &EffectiveService, shell_id: &str) -> String {
    let mut h = DefaultHasher::new();
    shell_id.hash(&mut h);
    eff.cwd.hash(&mut h);
    for v in &eff.env {
        v.name.hash(&mut h);
        v.value.hash(&mut h);
    }
    format!("{:016x}", h.finish())
}

// ---------------------------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------------------------

impl Entry {
    pub fn new(key: &str, sink: SharedSink, handle: tokio::runtime::Handle) -> Arc<Self> {
        Arc::new(Self {
            key: key.to_string(),
            logs: LogSink::new(key, sink.clone(), handle),
            sink,
            rt: Mutex::new(ServiceRuntime::default()),
            status_tx: watch::channel(ServiceStatus::NotStarted).0,
            epoch_tx: watch::channel(0).0,
            outcome: Mutex::new(None),
            usage: Mutex::new(None),
            sh: Mutex::new(ShState::default()),
            making_shell: Default::default(),
            turn: Default::default(),
            retired: AtomicBool::new(false),
        })
    }

    pub fn snapshot(&self) -> ServiceRuntime {
        self.rt.lock().unwrap().clone()
    }

    pub fn status(&self) -> ServiceStatus {
        self.rt.lock().unwrap().status
    }

    pub fn update(&self, f: impl FnOnce(&mut ServiceRuntime)) {
        let (snap, begun) = {
            let mut g = self.rt.lock().unwrap();
            let was = g.status;
            f(&mut g);
            (g.clone(), g.status == ServiceStatus::Starting && !was.is_active())
        };
        // a new run: the same moment the window's log store starts one (`startRun` in src/lib/store.ts)
        if begun {
            self.logs.mark_run();
        }
        self.status_tx.send_replace(snap.status);
        // (a deleted service has no row any more, and a new one may have its key)
        if self.retired.load(Ordering::SeqCst) {
            return;
        }
        self.sink.emit(Event::ServiceStatus(ServiceStatusEvent { key: self.key.clone(), runtime: snap }));
    }

    /// Back to "not started" for a new run; the shell and the current command stay.
    pub fn reset_status(&self) {
        // the queued start is the new run already: what it reports before it gets to `starting` (a busy port) belongs to it
        self.logs.mark_run();
        self.update(|r| {
            let (term, custom) = (r.term.take(), r.custom_command.take());
            *r = ServiceRuntime { term, custom_command: custom, ..Default::default() };
        });
    }

    /// A start is on its way: its outcome is open, and there is still someone who will tell it.
    pub fn pending(&self) -> bool {
        self.outcome.lock().unwrap().as_ref().is_some_and(|rx| matches!(&*rx.borrow(), Outcome::Pending) && rx.has_changed().is_ok())
    }

    /// Running, starting, or queued and waiting for its dependencies.
    pub fn is_active(&self) -> bool {
        self.status().is_active() || self.pending()
    }

    pub fn cancel_pending(&self) {
        self.epoch_tx.send_modify(|e| *e += 1);
    }

    pub fn term_id(&self) -> Option<String> {
        self.sh.lock().unwrap().term.clone()
    }

    /// Is something running in the shell (a command that Kovra typed, or the user's)?
    pub fn has_run(&self) -> bool {
        self.sh.lock().unwrap().run.is_some()
    }

    pub fn shell_signature(&self) -> Option<String> {
        let g = self.sh.lock().unwrap();
        g.term.as_ref().map(|_| g.env_sig.clone())
    }

    pub fn set_custom(&self, cmd: Option<String>) {
        self.sh.lock().unwrap().custom = cmd.clone();
        self.update(|r| r.custom_command = cmd);
    }

    pub fn custom(&self) -> Option<String> {
        self.sh.lock().unwrap().custom.clone()
    }

    // ---- the shell ----

    /// Nothing is started for this service any more (its environment or project is gone).
    pub fn retire(&self, terms: &Arc<TerminalManager>) {
        self.retired.store(true, Ordering::SeqCst);
        self.cancel_pending();
        self.close_shell(terms);
    }

    /// The shell of the service: the one that is there, or a new one. With `rebuild_if_stale` a shell whose
    /// variables are out of date is replaced (if a command is running in it, that run is stopped first).
    pub async fn ensure_shell(
        self: &Arc<Self>,
        terms: &Arc<TerminalManager>,
        eff: &EffectiveService,
        shell: &Shell,
        log_path: PathBuf,
        rebuild_if_stale: bool,
        ready_timeout: Duration,
    ) -> Result<String, String> {
        // the page of the service and its start may ask at the same moment: the second one gets the shell of the first
        let _one = self.making_shell.lock().await;
        let sig = env_signature(eff, shell.id);
        let need_stop = {
            let g = self.sh.lock().unwrap();
            rebuild_if_stale
                && g.env_sig != sig
                && g.run.is_some()
                && g.term.as_ref().is_some_and(|t| terms.info(t).is_some_and(|i| !i.exited))
        };
        if need_stop {
            self.stop_run(terms).await?;
        }
        let old = {
            let mut g = self.sh.lock().unwrap();
            g.port = eff.port;
            g.ready_re = eff.ready_log.as_deref().and_then(|r| Regex::new(r).ok());
            match g.term.clone() {
                Some(t) if terms.info(&t).is_some_and(|i| !i.exited) => {
                    if !(rebuild_if_stale && g.run.is_none() && g.env_sig != sig) {
                        return Ok(t);
                    }
                    Some(t)
                }
                other => other,
            }
        };
        if let Some(t) = old {
            // (it ended a moment ago and its monitor has not said so yet: what ran in it is over)
            self.finish_run(None, true);
            // the old shell goes first; its monitor sees the id is no longer the current one and lets it be
            self.sh.lock().unwrap().term = None;
            terms.close(&t);
        }
        let (tx, rx) = mpsc::unbounded_channel();
        let observer: Observer = Arc::new(move |n| {
            let _ = tx.send(n);
        });
        let launch = shells::launch(shell, &shells::script_dir());
        let (cols, rows) = terms.default_size();
        let req = TermRequest {
            shell: shell.clone(),
            args: Some(launch.args.clone()),
            cwd: PathBuf::from(&eff.cwd),
            env: terminals::service_env(eff).into_iter().chain(launch.env.iter().cloned()).collect(),
            cols,
            rows,
            observer: Some(observer),
            owner: Some(self.key.clone()),
            project: None,
        };
        let t2 = terms.clone();
        let info = tokio::task::spawn_blocking(move || t2.create(req)).await.map_err(|e| trf!("内部错误：{e}", "Internal error: {e}"))??;
        self.logs.begin(Some(&log_path), LOG_CAP);
        {
            let mut g = self.sh.lock().unwrap();
            let (custom, port, ready_re, left) = (g.custom.take(), g.port, g.ready_re.take(), std::mem::take(&mut g.left));
            *g = ShState {
                term: Some(info.id.clone()),
                shell_id: shell.id.to_string(),
                env_sig: sig,
                launched_integrated: launch.integrated,
                born: Some(Instant::now()),
                custom,
                port,
                ready_re,
                left,
                ready_timeout,
                ..Default::default()
            };
        }
        if self.retired.load(Ordering::SeqCst) {
            self.close_shell(terms);
            return Err(tr!("这个服务已经不在了", "This service no longer exists").into());
        }
        let me = self.clone();
        let (terms2, tid) = (terms.clone(), info.id.clone());
        tokio::spawn(async move { me.monitor(terms2, tid, rx).await });
        let id = info.id.clone();
        self.update(|r| r.term = Some(id));
        Ok(info.id)
    }

    /// Wait for the prompt of a shell that has just started (with the integration: its first prompt; without: output that has
    /// gone quiet). Gives up after `max` and lets the input queue up in the console.
    /// (`cancelled`: the wait is pointless now.)
    async fn wait_idle(&self, max: Duration, cancelled: &(dyn Fn() -> bool + Sync)) {
        let end = Instant::now() + max;
        while Instant::now() < end && !cancelled() {
            {
                let g = self.sh.lock().unwrap();
                if g.term.is_none() {
                    return;
                }
                if g.launched_integrated {
                    if g.idle && g.run.is_none() {
                        return;
                    }
                } else if g.saw_output && g.last_output.is_some_and(|t| t.elapsed() > Duration::from_millis(400)) && g.run.is_none() {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    }

    /// End the shell for good (the service is going away: its environment is deleted, or the shell has to be a new one).
    pub fn close_shell(&self, terms: &Arc<TerminalManager>) {
        let Some(tid) = self.sh.lock().unwrap().term.clone() else { return };
        // the command that runs in it ends with it: that is a stop, not a crash
        if let Some(r) = self.sh.lock().unwrap().run.as_mut() {
            r.stopping = true;
        }
        self.shell_exited(&tid, None);
        terms.close(&tid);
    }

    // ---- the monitor ----

    async fn monitor(self: Arc<Self>, terms: Arc<TerminalManager>, tid: String, mut rx: mpsc::UnboundedReceiver<TermNote>) {
        let mut collector = TextCollector::default();
        collector.set_windows_build(crate::appinfo::windows_build());
        let mut tick = tokio::time::interval(Duration::from_millis(200));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut ended = |n: TermNote| {
            if let TermNote::Exit(code) = n {
                self.shell_exited(&tid, code);
                return true;
            }
            if matches!(n, TermNote::Output(_))
                && let Some(i) = terms.info(&tid)
            {
                collector.set_size(i.cols as usize, u32::from(i.rows));
            }
            self.on_note(&tid, n, &mut collector);
            false
        };
        loop {
            tokio::select! {
                note = rx.recv() => match note {
                    None => break,
                    Some(n) => if ended(n) { break },
                },
                _ = tick.tick() => {
                    // everything the terminal has said so far comes first: a tick that takes longer than the interval (it probes a
                    // port) is due again at once, and one note per tick would leave the notes further and further behind
                    let mut over = false;
                    for _ in 0..NOTES_PER_TICK {
                        let Ok(n) = rx.try_recv() else { break };
                        over = ended(n);
                        if over {
                            break;
                        }
                    }
                    if over {
                        break;
                    }
                    self.on_tick(&terms, &tid).await;
                    self.sample_stats().await;
                }
            }
        }
    }

    fn current(&self, tid: &str) -> bool {
        self.sh.lock().unwrap().term.as_deref() == Some(tid)
    }

    fn on_note(&self, tid: &str, note: TermNote, collector: &mut TextCollector) {
        if !self.current(tid) {
            return;
        }
        match note {
            TermNote::Output(data) => {
                collector.set_typed(&self.sh.lock().unwrap().typed);
                let lines = collector.feed(&data);
                // the last output as text, including a prompt that has no line break after it (cmd: "Terminate batch job (Y/N)?")
                let plain = strip_for_tail(&data);
                // the log is what the service printed: what runs in the shell. The shell's banner and its prompts while nothing runs stay
                // in the terminal (opening the 终端 tab of a service that is not started must not fill 日志 with prompts). Without the
                // integration a command typed by hand is not seen, so after the first start everything is kept, as before.
                let mut lines = lines;
                // the line that ends an install, when this is the run that waits for it
                let mark;
                {
                    let mut g = self.sh.lock().unwrap();
                    mark = g.run.as_ref().filter(|r| r.install.is_some()).map(|r| r.mark);
                    let keep = (g.run.is_some() && g.held_end.is_none()) || (g.ran && !g.integrated);
                    let late = !keep && g.ended_at.is_some_and(|t| t.elapsed() < LATE_OUTPUT);
                    if keep {
                        lines.retain(|l| {
                            let blank = l.trim().is_empty();
                            let skip = blank && g.log_blank;
                            g.log_blank = blank;
                            !skip
                        });
                    } else if late {
                        // the last lines of the command that just ended; the shell's next prompt ends them (and empty lines around it
                        // are the prompt's, not the command's)
                        if let Some(i) = lines.iter().position(|l| looks_like_prompt(l, &g.prompt_lines)) {
                            lines.truncate(i);
                            g.ended_at = None;
                        }
                        lines.retain(|l| !l.trim().is_empty());
                    } else {
                        for l in lines.drain(..) {
                            let t = l.trim();
                            if !t.is_empty() && !g.prompt_lines.iter().any(|p| p == t) {
                                if g.prompt_lines.len() >= 16 {
                                    g.prompt_lines.remove(0);
                                }
                                g.prompt_lines.push(t.to_string());
                            }
                        }
                    }
                    g.saw_output = true;
                    g.last_output = Some(Instant::now());
                    g.tail.push_str(&plain);
                    g.tail.push(' ');
                    if g.tail.len() > 800 {
                        let from = (g.tail.len() - 500..g.tail.len()).find(|i| g.tail.is_char_boundary(*i)).unwrap_or(0);
                        g.tail.drain(..from);
                    }
                }
                for l in lines {
                    let installed = mark.is_some_and(|m| l.trim_end().ends_with(m));
                    self.logs.push(l);
                    if installed {
                        self.install_finished();
                    }
                }
            }
            TermNote::Input(d) => {
                if d.contains('\x03') {
                    let mut g = self.sh.lock().unwrap();
                    if g.run.is_some() {
                        g.ctrl_c_at = Some(Instant::now());
                    }
                }
            }
            TermNote::Osc(o) => self.on_osc(o),
            TermNote::Exit(_) => {}
        }
    }

    /// The dependencies are installed: the time to become ready starts now, and whoever waits to install into the same
    /// directory goes on.
    fn install_finished(&self) {
        let (install, held) = {
            let mut g = self.sh.lock().unwrap();
            let ready_re = g.ready_re.clone();
            let Some(r) = g.run.as_mut() else { return };
            let Some(i) = r.install.take() else { return };
            r.started = Instant::now();
            // (only from here on: what the install prints does not say that the service is ready)
            r.ready_rx = ready_re.map(|re| self.logs.arm_ready(re));
            (i, g.held_end.take())
        };
        install.memory.finish(&install.steps, &install.cwd, &install.worktree);
        drop(install);
        if let Some(code) = held {
            self.finish_run(code, false);
        }
    }

    fn on_osc(&self, o: Osc) {
        let mut g = self.sh.lock().unwrap();
        match o {
            Osc::PromptStart => {
                // the first prompt of the integration: what was guessed to run before it (from the processes below the shell) was the
                // shell starting up, not a command; it ends here without a word (it is no run of the service)
                if !g.integrated && g.run.as_ref().is_some_and(|r| !r.ours) {
                    g.run = None;
                }
                g.integrated = true;
                g.idle = true;
                g.survey = true;
            }
            Osc::PromptEnd => {}
            Osc::CommandLine(t) => {
                g.typed = t.trim_end().to_string();
                g.pending_cmd = Some(t);
            }
            Osc::CommandStart => {
                if let Some(code) = g.held_end.take() {
                    drop(g);
                    self.finish_run(code, false);
                    g = self.sh.lock().unwrap();
                }
                g.idle = false;
                g.ran = true;
                g.ended_at = None;
                if g.run.is_none() {
                    g.log_blank = true;
                }
                let line = g.pending_cmd.take().unwrap_or_default();
                match g.run.as_mut() {
                    Some(r) => {
                        r.confirmed = true;
                        r.busy_since.get_or_insert_with(Instant::now);
                        if r.cmd.is_empty() {
                            r.cmd = line;
                        }
                    }
                    None => {
                        g.run = Some(Run::new(false, line));
                        if let Some(r) = g.run.as_mut() {
                            r.confirmed = true;
                            r.busy_since = Some(Instant::now());
                        }
                    }
                }
            }
            Osc::CommandEnd(code) => {
                g.idle = true;
                g.survey = true;
                g.ended_at = Some(Instant::now());
                // the console draws text later than it hands on this event: a command that failed at once can be over before the
                // line in front of it says that the install worked. Wait for that line a moment (see `on_tick`).
                if code != Some(INSTALL_FAILED) && g.run.as_ref().is_some_and(|r| r.install.is_some() && !r.stopping) {
                    g.held_end = Some(code);
                    return;
                }
                drop(g);
                self.finish_run(code, false);
            }
        }
    }

    /// The command that ran is over: decide what that means for the service.
    fn finish_run(&self, code: Option<i32>, shell_gone: bool) {
        // (what comes after the install was up: the install had worked, whether its mark was seen or not)
        if self.sh.lock().unwrap().run.as_ref().is_some_and(|r| r.ready) {
            self.install_finished();
        }
        let (run, facts) = {
            let mut g = self.sh.lock().unwrap();
            let Some(mut run) = g.run.take() else { return };
            let interrupted = run.stopping || g.ctrl_c_at.is_some_and(|t| t.elapsed() < Duration::from_secs(30));
            g.ctrl_c_at = None;
            g.held_end = None;
            let known = std::mem::take(&mut g.known);
            if run.promoted {
                let new: Vec<Seen> = known.into_iter().filter(|k| !g.left.contains(k)).collect();
                g.left.extend(new);
            }
            g.left_open = run.promoted;
            g.pending_cmd = None;
            // nothing to wait for (no port, no ready line): it was ready as soon as it ran, however short it ran
            if run.confirmed && g.port.is_none() && g.ready_re.is_none() && run.install.is_none() {
                run.ready = true;
            }
            let facts = ExitFacts { code, interrupted, ready: run.ready, port_seen: run.port_seen, installing: run.install.is_some(), timed_out: run.timed_out, shell_gone };
            run.ready_rx = None;
            (run, facts)
        };
        self.logs.disarm_ready();
        self.logs.flush();
        *self.usage.lock().unwrap() = None;
        let mut run = run;
        if !run.promoted {
            // something the user ran that was not the service (git status, npm test, ...): nothing to report
            return;
        }
        let v = verdict(facts);
        // (a service without a port that did its work and ended is what the services waiting for it want)
        let done = run.ready && v.status == ServiceStatus::Stopped && !facts.interrupted && !facts.shell_gone && v.exit_code == code;
        self.update(|r| {
            r.status = v.status;
            r.pid = None;
            r.started_at_ms = None;
            r.exit_code = v.exit_code;
            r.reason = v.reason;
            r.exited_at_ms = Some(crate::supervisor::now_ms());
        });
        // whoever waits for this start learns that it is over, also when it ended before it was ever seen running
        if let Some(tx) = run.outcome_tx.take() {
            tx.send_if_modified(|o| {
                let open = matches!(o, Outcome::Pending);
                if open {
                    *o = if done { Outcome::Ready } else { Outcome::Failed(crate::envs::short_of(&self.key)) };
                }
                open
            });
        }
    }

    fn shell_exited(&self, tid: &str, code: Option<i32>) {
        if !self.current(tid) {
            return;
        }
        let known = std::mem::take(&mut self.sh.lock().unwrap().known);
        procs::kill_all(&known);
        self.finish_run(code, true);
        {
            let mut g = self.sh.lock().unwrap();
            g.term = None;
            g.idle = false;
            g.integrated = false;
        }
        self.update(|r| {
            r.term = None;
            if r.status.is_active() {
                r.status = ServiceStatus::Stopped;
                r.pid = None;
                r.started_at_ms = None;
            }
        });
    }

    /// CPU and memory of what runs below the shell: every 2 s (10 s while the window is hidden), only while the service is active.
    async fn sample_stats(&self) {
        let active = self.rt.lock().unwrap().status.is_active();
        if !active {
            let had = {
                let r = self.rt.lock().unwrap();
                r.cpu_pct.is_some() || r.mem_bytes.is_some()
            };
            if had {
                {
                    let mut g = self.sh.lock().unwrap();
                    g.sampler.reset();
                    g.sampled = None;
                }
                self.update(|r| {
                    r.cpu_pct = None;
                    r.mem_bytes = None;
                });
            }
            return;
        }
        let known: Vec<Seen> = {
            let g = self.sh.lock().unwrap();
            if g.sampled.is_some_and(|t| t.elapsed() < stats::period()) {
                return;
            }
            g.known.clone()
        };
        let readings = tokio::task::spawn_blocking(move || known.iter().filter(|s| procs::is_same(s)).filter_map(|s| stats::read(s.pid).map(|r| (s.pid, r))).collect::<Vec<_>>())
            .await
            .unwrap_or_default();
        let (cpu, mem) = {
            let mut g = self.sh.lock().unwrap();
            g.sampled = Some(Instant::now());
            g.sampler.feed(Instant::now(), &readings)
        };
        // half a processor or more: something is being computed, also when nothing is printed
        if cpu.is_some_and(|c| c / 100.0 * stats::cpus() as f64 >= 0.5) {
            self.sh.lock().unwrap().busy_at = Some(Instant::now());
        }
        let cpu = cpu.map(|c| (c * 10.0).round() / 10.0);
        let mem = (!readings.is_empty()).then_some(mem);
        let changed = {
            let r = self.rt.lock().unwrap();
            r.cpu_pct != cpu || r.mem_bytes.map(|m| m / 1_048_576) != mem.map(|m| m / 1_048_576)
        };
        if changed {
            self.update(|r| {
                r.cpu_pct = cpu;
                r.mem_bytes = mem;
            });
        }
    }

    async fn on_tick(&self, terms: &Arc<TerminalManager>, tid: &str) {
        if !self.current(tid) {
            return;
        }
        // 1. what runs below the shell. It is the only source of "a command runs" for a shell without the integration,
        //    and it is remembered for the stop (a child whose parent has gone is still part of the service).
        let (need_tree, survey, held) = {
            let mut g = self.sh.lock().unwrap();
            // (`mark` of an install that did not come: it did not succeed)
            let held = g.held_end.filter(|_| g.ended_at.is_none_or(|t| t.elapsed() > LATE_OUTPUT));
            (g.run.is_some() || !g.integrated, g.run.is_none() && g.idle && std::mem::take(&mut g.survey), held)
        };
        if let Some(code) = held {
            self.finish_run(code, false);
            return;
        }
        if survey {
            let (t, id) = (terms.clone(), tid.to_string());
            let now = tokio::task::spawn_blocking(move || t.children(&id)).await.unwrap_or_default();
            let mut g = self.sh.lock().unwrap();
            if g.run.is_none() && g.idle && g.term.as_deref() == Some(tid) {
                // started in the last moment of the run, too late for the look at the tree before
                if std::mem::take(&mut g.left_open) {
                    let late: Vec<Seen> = now.iter().filter(|s| !g.before.contains(s) && !g.left.contains(s)).copied().collect();
                    g.left.extend(late);
                }
                g.before = now;
            } else {
                g.survey = true;
            }
            return;
        }
        let mut kids: Vec<Seen> = if need_tree {
            let (t, id) = (terms.clone(), tid.to_string());
            tokio::task::spawn_blocking(move || t.children(&id)).await.unwrap_or_default()
        } else {
            vec![]
        };
        enum Plain {
            Over,
            Go,
        }
        let plain = {
            let mut g = self.sh.lock().unwrap();
            kids.retain(|k| !g.before.contains(k));
            for k in &kids {
                if !g.known.contains(k) {
                    g.known.push(*k);
                }
            }
            let integrated = g.integrated;
            // a shell that will report its commands is only guessed about when the integration has not shown up after a while
            let guess = !g.launched_integrated || g.born.is_some_and(|t| t.elapsed() > INTEGRATION_GRACE);
            if g.run.is_none() && !integrated && guess && !kids.is_empty() {
                // a command the user started in a shell that does not report them
                let mut r = Run::new(false, String::new());
                r.confirmed = true;
                r.busy_since = Some(Instant::now());
                g.run = Some(r);
            }
            let quiet = g.last_output.is_some_and(|t| t.elapsed() > Duration::from_millis(1500));
            let prompt_back = g.tail.trim_end().ends_with('>');
            match g.run.as_mut() {
                Some(r) if !integrated => {
                    if !r.confirmed && !kids.is_empty() {
                        r.confirmed = true;
                        r.busy_since = Some(Instant::now());
                    }
                    if !kids.is_empty() {
                        r.seen_at = Some(Instant::now());
                    }
                    let over = if r.confirmed {
                        // the end of the command is when the last child is gone, and none has taken its place: between two parts of a
                        // line (`npm install && npm run dev`) and inside a batch file there is a moment without one
                        let gone = r.seen_at.or(r.busy_since).is_some_and(|t| r.stopping || t.elapsed() > Duration::from_millis(600));
                        kids.is_empty() && gone && r.busy_since.is_some_and(|t| t.elapsed() > Duration::from_millis(600))
                    } else {
                        // typed into a plain shell, and nothing ever started: a built-in command (the prompt is back), or
                        // a program that is very slow to show up (a loaded machine) and has not said anything
                        r.started.elapsed() > Duration::from_secs(6) && quiet && prompt_back
                    };
                    if over { Plain::Over } else { Plain::Go }
                }
                Some(_) => Plain::Go,
                None => return,
            }
        };
        if matches!(plain, Plain::Over) {
            self.finish_run(None, false);
            return;
        }
        // 2. the port (once it has been seen listening there is no need to ask again)
        // the command's own process is the one that was there first
        let top = kids.iter().min_by_key(|k| k.started).map(|k| k.pid);
        if let Some(top) = top {
            let (active, same) = {
                let r = self.rt.lock().unwrap();
                (r.status.is_active(), r.pid == Some(top))
            };
            if active && !same {
                self.update(|r| r.pid = Some(top));
            }
        }
        let (port, asked) = {
            let g = self.sh.lock().unwrap();
            (g.port, g.run.as_ref().is_some_and(|r| r.port_seen))
        };
        let mut listening = match port {
            Some(p) if !asked => ready::port_open(p).await,
            _ => false,
        };
        // somebody else had the port before the run began (Kovra was told not to change it, so nothing checked): as long as only that
        // program listens there, it is not this service that is up
        let before = self.sh.lock().unwrap().run.as_ref().and_then(|r| r.port_before);
        if listening
            && let (Some(p), Some(b)) = (port, before)
        {
            listening = tokio::task::spawn_blocking(move || crate::process::scan::listeners().into_iter().any(|l| l.port == p && (l.pid != b.pid || !procs::is_same(&b)))).await.unwrap_or(true);
        }
        // A command the user typed counts as the service only when the listener is its own process (below this shell). Otherwise a
        // short command (the shell's start-up, `git status`) would become the service while another program (a dev server left by
        // VS Code or an AI tool) holds the port, and then "crash" as soon as it ended.
        let ours = self.sh.lock().unwrap().run.as_ref().is_some_and(|r| r.ours);
        if listening
            && !ours
            && let Some(p) = port
        {
            let known: Vec<u32> = self.sh.lock().unwrap().known.iter().map(|k| k.pid).collect();
            let holder = tokio::task::spawn_blocking(move || ready::listener_of(p)).await.ok().flatten();
            listening = holder.is_some_and(|(pid, _)| known.contains(&pid));
        }
        // 2b. still waiting for the configured port: what the service's own processes listen on instead. A program that picks its
        //     port itself (written into it, or from its own config) is up all the same; that is observed, not guessed from its code.
        let waiting = {
            let g = self.sh.lock().unwrap();
            g.port.is_some() && g.run.as_ref().is_some_and(|r| r.promoted && !r.ready && r.install.is_none() && r.started.elapsed() > ELSEWHERE_AFTER)
        };
        let mut elsewhere: Vec<u16> = vec![];
        if waiting && !listening && !kids.is_empty() {
            let pids: Vec<u32> = kids.iter().map(|k| k.pid).collect();
            elsewhere = tokio::task::spawn_blocking(move || {
                let mut v: Vec<u16> = crate::process::scan::listeners().into_iter().filter(|l| pids.contains(&l.pid)).map(|l| l.port).collect();
                v.sort_unstable();
                v.dedup();
                v
            })
            .await
            .unwrap_or_default();
            // (the configured port, but only on an address of the network and not on this machine's own)
            listening = elsewhere.iter().any(|p| Some(*p) == port);
            elsewhere.retain(|p| Some(*p) != port);
        }
        // 3. ready, promoted to "the service", timed out
        let have_kids = !kids.is_empty();
        let mut up = false;
        let mut promoted_now = false;
        let mut timed_out = false;
        let mut custom: Option<String> = None;
        {
            let mut g = self.sh.lock().unwrap();
            let (has_port, has_log, ready_timeout) = (g.port.is_some(), g.ready_re.is_some(), g.ready_timeout);
            // the last sign of life: output, or work without output (a compiler at one big piece), the latter not for ever
            let printed = g.last_output;
            let alive = [printed, g.busy_at.filter(|_| printed.is_none_or(|t| t.elapsed() < ready_timeout * BUSY_FACTOR))].into_iter().flatten().max();
            let Some(r) = g.run.as_mut() else { return };
            if listening {
                r.port_seen = true;
            }
            if r.ready_rx.as_mut().is_some_and(|rx| rx.try_recv().is_ok()) {
                r.ready = true;
                r.ready_rx = None;
            }
            if !r.promoted && r.confirmed {
                // the user's own command becomes the service when the port begins to listen (or its log says it is up);
                // with nothing to look at (no port, no ready line) when it keeps running
                let is_up = r.port_seen || r.ready || (!has_port && !has_log && r.busy_since.is_some_and(|t| t.elapsed() > PROMOTE_AFTER));
                if is_up {
                    r.promoted = true;
                    promoted_now = true;
                    if !r.cmd.trim().is_empty() {
                        custom = Some(r.cmd.trim().to_string());
                    }
                }
            }
            if r.promoted {
                if !r.ready {
                    let ok = if has_log { false } else if has_port { r.port_seen || !elsewhere.is_empty() } else { r.confirmed && r.install.is_none() };
                    if ok {
                        r.ready = true;
                    }
                }
                // running means something runs below the shell (then its pid is known too)
                up = r.ready && (!need_tree || have_kids);
                // (never during the install: it takes as long as it takes, and killed half way it leaves half a folder)
                if !r.ready && r.ours && r.install.is_none() && r.started.elapsed() > ready_timeout && alive.is_none_or(|t| t.elapsed() > ready_timeout) {
                    r.timed_out = true;
                    timed_out = true;
                }
            }
            if let Some(c) = &custom {
                g.custom = Some(c.clone());
            }
        }
        if up {
            // (its mark was not seen, but what comes after the install is running)
            self.install_finished();
        }
        if promoted_now || (up && self.status() != ServiceStatus::Running) {
            let now = crate::supervisor::now_ms();
            let first_up = up && self.status() != ServiceStatus::Running;
            self.update(|r| {
                if let Some(c) = custom {
                    r.custom_command = Some(c);
                }
                if promoted_now && !r.status.is_active() {
                    *r = ServiceRuntime {
                        status: ServiceStatus::Starting,
                        pid: top,
                        started_at_ms: Some(now),
                        term: r.term.take(),
                        custom_command: r.custom_command.take(),
                        ..Default::default()
                    };
                }
                if up {
                    r.status = ServiceStatus::Running;
                    if !elsewhere.is_empty() {
                        r.listening_elsewhere = Some(elsewhere.clone());
                    }
                }
            });
            if first_up && let Some(tx) = self.sh.lock().unwrap().run.as_ref().and_then(|r| r.outcome_tx.as_ref()) {
                tx.send_replace(Outcome::Ready);
            }
        }
        if timed_out {
            // too long without being ready and without a sign of life: end the command, the verdict says "ready timeout"
            self.kill_below(terms, tid);
        }
    }

    /// End everything the run started below the shell (the shell stays, and so does what was there before the run).
    pub(crate) fn kill_below(&self, terms: &Arc<TerminalManager>, tid: &str) {
        let (mut all, before) = {
            let g = self.sh.lock().unwrap();
            (g.known.clone(), g.before.clone())
        };
        for k in terms.children(tid) {
            if !all.contains(&k) && !before.contains(&k) {
                all.push(k);
            }
        }
        procs::kill_all(&all);
    }

    /// End what the service's own last run left running: a child that does not get Ctrl+C (a process group of its own), or one
    /// whose parent crashed. Without this it would keep the port, and nothing in Kovra could end it.
    ///
    /// Only what was started below this shell **during a run of the service** counts. What was there before the run, and what is
    /// started in this terminal after it, is the user's and stays. So do the programs a run may start that are not part of it:
    /// one with a window (the browser of `--open`, the editor a dev server opened a file in) and the build daemons other
    /// services use as well, unless it is one of them that holds the service's port.
    /// `grace`: how long they may take to end by themselves (right after a stop a child may still be shutting down; it has the
    /// same time from the Ctrl+C on as everything else).
    async fn end_leftovers(&self, grace: Duration) {
        let (left, port) = {
            let mut g = self.sh.lock().unwrap();
            if g.run.is_some() {
                return;
            }
            (std::mem::take(&mut g.left), g.port)
        };
        if left.is_empty() {
            return;
        }
        let _ = tokio::task::spawn_blocking(move || {
            let ended = |list: &[Seen], max: Duration| {
                let end = Instant::now() + max;
                while list.iter().any(procs::is_same) {
                    if Instant::now() >= end {
                        return false;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                true
            };
            let table = procs::snapshot();
            let below = |s: &Seen| procs::descendants(s.pid, &table, &procs::start_time);
            let holders: Vec<u32> = port.map(|p| crate::process::scan::listeners().into_iter().filter(|l| l.port == p).map(|l| l.pid).collect()).unwrap_or_default();
            let windows = procs::with_windows();
            let mut list: Vec<Seen> = left.into_iter().filter(procs::is_same).collect();
            let stay: Vec<Seen> = list.iter().filter(|s| !holders.contains(&s.pid) && (windows.contains(&s.pid) || shared_daemon(s.pid, &table))).copied().collect();
            for s in &stay {
                // (a daemon runs the service's own program below itself: only the windowed ones keep what is below them)
                let keep = if windows.contains(&s.pid) { below(s) } else { vec![] };
                list.retain(|x| x != s && (!keep.contains(x) || holders.contains(&x.pid)));
            }
            if ended(&list, grace) {
                return;
            }
            let more: Vec<Seen> = list.iter().flat_map(&below).filter(|x| !list.contains(x) && !stay.contains(x)).collect();
            list.extend(more);
            procs::kill_all(&list);
            ended(&list, Duration::from_secs(2));
        })
        .await;
    }

    // ---- start and stop ----

    /// Type the start command into the shell: what has to be installed first and then `cmd`, or the
    /// command the user made the current one. The monitor takes it from there.
    /// `Ok(false)`: the start was stopped before anything was typed.
    pub async fn launch(self: &Arc<Self>, terms: &Arc<TerminalManager>, start: Start<'_>) -> Result<bool, String> {
        let Start { cmd: default_cmd, cwd, install, outcome_tx, usage, port_unchecked, cancelled } = start;
        let _turn = self.turn.lock().await;
        let Some(tid) = self.term_id() else { return Err(tr!("终端不存在", "The terminal does not exist").into()) };
        // something the user is running in there: it has to end first
        if self.has_run() {
            self.end_run(terms).await?;
        }
        // cmd that still waits for the answer about a batch job: the command would be taken for the answer
        if !self.sh.lock().unwrap().launched_integrated && asks_yes_no(&self.sh.lock().unwrap().tail) {
            self.sh.lock().unwrap().tail.clear();
            let _ = terms.write(&tid, "Y\r");
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        self.wait_idle(Duration::from_secs(12), cancelled).await;
        // what is there now is not part of the run: neither what runs below the shell, nor who listens on the port
        let (t, id, port) = (terms.clone(), tid.clone(), self.sh.lock().unwrap().port.filter(|_| port_unchecked));
        let (before, holder) = tokio::task::spawn_blocking(move || {
            let holder = port.and_then(ready::listener_of).filter(|(_, name)| !forwards_ports(name));
            (t.children(&id), holder.and_then(|(pid, name)| procs::start_time(pid).map(|started| (Seen { pid, started }, name))))
        })
        .await
        .unwrap_or_default();
        let line = {
            let mut g = self.sh.lock().unwrap();
            // (checked under the lock: a stop that comes later finds the run)
            if cancelled() {
                return Ok(false);
            }
            if g.term.as_deref() != Some(tid.as_str()) {
                return Err(tr!("终端已经关闭", "The terminal is closed").into());
            }
            let cmd = g.custom.clone().unwrap_or_else(|| default_cmd.trim().to_string());
            let line = compose_line(&g.shell_id, cwd, install.as_ref().map(|i| i.steps.as_slice()).unwrap_or_default(), &cmd);
            let mut run = Run::new(true, cmd.clone());
            if let Some(i) = &install {
                i.memory.begin(&i.steps);
            }
            run.ready_rx = g.ready_re.clone().filter(|_| install.is_none()).map(|re| self.logs.arm_ready(re));
            run.install = install;
            run.mark = installed_mark();
            run.port_before = holder.as_ref().map(|(s, _)| *s);
            run.outcome_tx = Some(outcome_tx);
            g.run = Some(run);
            g.ran = true;
            g.log_blank = true;
            g.idle = false;
            g.known.clear();
            g.before = before;
            g.held_end = None;
            g.busy_at = None;
            g.ctrl_c_at = None;
            g.pending_cmd = None;
            g.typed = line.clone();
            line
        };
        *self.usage.lock().unwrap() = Some(usage);
        let now = crate::supervisor::now_ms();
        self.update(|r| {
            *r = ServiceRuntime {
                status: ServiceStatus::Starting,
                pid: None,
                started_at_ms: Some(now),
                term: r.term.take(),
                custom_command: r.custom_command.take(),
                ..Default::default()
            }
        });
        if let Err(e) = terms.write(&tid, &format!("{line}\r")) {
            let mut g = self.sh.lock().unwrap();
            g.run = None;
            drop(g);
            *self.usage.lock().unwrap() = None;
            self.logs.disarm_ready();
            return Err(e);
        }
        if let (Some(p), Some((s, name))) = (port, holder) {
            self.logs.push(trf!("[Kovra] 端口 {p} 正被 {name}（PID {}）占用，它不是这个服务。等服务自己监听了才算运行中。", "[Kovra] Port {p} is held by {name} (PID {}), which is not this service. The service counts as running once it listens itself.", s.pid));
        }
        Ok(true)
    }

    /// Stop what runs in the shell, and end what the service left running (also when it is not running any more).
    pub async fn stop_run(&self, terms: &Arc<TerminalManager>) -> Result<(), String> {
        let _turn = self.turn.lock().await;
        let begun = Instant::now();
        let ours = self.sh.lock().unwrap().run.as_ref().is_some_and(|r| r.promoted);
        self.end_run(terms).await?;
        if ours && let Some(tid) = self.term_id() {
            // what started in the last moment of the run has not been seen yet
            let (t, id) = (terms.clone(), tid.clone());
            let now = tokio::task::spawn_blocking(move || t.children(&id)).await.unwrap_or_default();
            let mut g = self.sh.lock().unwrap();
            if g.run.is_none() && std::mem::take(&mut g.left_open) {
                let late: Vec<Seen> = now.iter().filter(|s| !g.before.contains(s) && !g.left.contains(s)).copied().collect();
                g.left.extend(late);
            }
        }
        self.end_leftovers(if ours { STOP_GRACE.saturating_sub(begun.elapsed()) } else { Duration::ZERO }).await;
        Ok(())
    }

    /// End what the last run left behind, before the next one looks at its port.
    pub async fn clear_the_way(&self) {
        let _turn = self.turn.lock().await;
        self.end_leftovers(Duration::ZERO).await;
    }

    /// Stop what runs in the shell: Ctrl+C, and when it has not ended after the grace period, everything below the shell. The
    /// shell stays, back at its prompt, and the user can type the next command.
    async fn end_run(&self, terms: &Arc<TerminalManager>) -> Result<(), String> {
        let (tid, integrated) = {
            let mut g = self.sh.lock().unwrap();
            let Some(tid) = g.term.clone() else { return Ok(()) };
            let integrated = g.integrated;
            let Some(r) = g.run.as_mut() else { return Ok(()) };
            r.stopping = true;
            g.ctrl_c_at = Some(Instant::now());
            g.tail.clear();
            (tid, integrated)
        };
        let _ = terms.write(&tid, "\x03");
        let begun = Instant::now();
        let (mut answered, mut killed) = (None::<Instant>, false);
        loop {
            if !integrated && begun.elapsed() < STOP_GRACE * 2 {
                let ask = {
                    let mut g = self.sh.lock().unwrap();
                    // cmd throws away what was typed before it began to read the answer: without an echo it did not get it
                    let lost = answered.is_some_and(|t| t.elapsed() > Duration::from_millis(500)) && g.tail.is_empty();
                    let ask = lost || (answered.is_none() && asks_yes_no(&g.tail));
                    if ask {
                        g.tail.clear();
                    }
                    ask
                };
                if ask {
                    // cmd asks whether to end the batch job (npm is a .cmd file): yes
                    answered = Some(Instant::now());
                    let _ = terms.write(&tid, "Y\r");
                }
            }
            if !self.has_run() {
                // cmd: the program may be gone before the question about the batch job is on the screen, and what is typed before
                // the prompt is back is taken for the answer or thrown away
                let back = {
                    let g = self.sh.lock().unwrap();
                    // (a prompt of the user's own need not end like the usual one: then it is what stays on the screen)
                    let other = !g.tail.trim_matches(['^', 'C', ' ']).is_empty() && g.last_output.is_some_and(|t| t.elapsed() > Duration::from_millis(1500));
                    g.tail.trim_end().ends_with('>') || other
                };
                if !integrated && !back && answered.unwrap_or(begun).elapsed() < STOP_GRACE {
                    tokio::time::sleep(Duration::from_millis(60)).await;
                    continue;
                }
                return Ok(());
            }
            let el = begun.elapsed();
            if el > STOP_GRACE && !killed {
                killed = true;
                self.kill_below(terms, &tid);
            }
            if el > STOP_GRACE + Duration::from_secs(6) {
                // the shell did not say that the command is over: it is, for Kovra
                self.finish_run(None, false);
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(60)).await;
        }
    }
}

impl Run {
    pub fn new(ours: bool, cmd: String) -> Self {
        Self {
            ours,
            cmd,
            promoted: ours,
            confirmed: false,
            ready: false,
            port_seen: false,
            install: None,
            mark: "",
            stopping: false,
            timed_out: false,
            started: Instant::now(),
            port_before: None,
            busy_since: None,
            seen_at: None,
            ready_rx: None,
            outcome_tx: None,
        }
    }
}

/// A program that listens on behalf of containers and virtual machines: it has the port of a service that runs in one, and also
/// had it when the container was up before.
fn forwards_ports(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    ["docker", "wslrelay", "vpnkit", "podman", "gvproxy", "rancher", "rootlesskit", "colima", "limactl", "orbstack"].iter().any(|p| n.contains(p))
}

/// A build daemon: started by the first build that needs it, and then used by the builds of other services and of an IDE too.
fn shared_daemon(pid: u32, table: &[procs::ProcInfo]) -> bool {
    let name = table.iter().find(|p| p.pid == pid).map(|p| p.name.to_ascii_lowercase()).unwrap_or_default();
    if ["adb", "watchman"].iter().any(|n| name.trim_end_matches(".exe") == *n) {
        return true;
    }
    name.starts_with("java") && crate::process::scan::detail(pid).cmdline.is_some_and(|c| ["GradleDaemon", "KotlinCompileDaemon"].iter().any(|n| c.contains(n)))
}

/// cmd waits for the answer to "Terminate batch job (Y/N)?". (The text can arrive in pieces, which `tail` keeps apart with a space.)
fn asks_yes_no(tail: &str) -> bool {
    tail.replace(' ', "").contains("(Y/N)")
}

/// Text of an output chunk without escape sequences (only what is needed to see a prompt that has no line break).
fn strip_for_tail(data: &str) -> String {
    let mut c = TextCollector::default();
    let mut lines = c.feed(&format!("{data}\n"));
    lines.pop().unwrap_or_default().trim().to_string()
}

#[cfg(test)]
#[path = "svcrun_tests.rs"]
mod tests;
