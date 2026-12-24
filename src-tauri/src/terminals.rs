//! Terminals: a real pseudo terminal (ConPTY on Windows, through `portable-pty`) per terminal. A service is one of them (its
//! shell is where Kovra types the start command); the extra terminals of the environment page are plain ones. Output goes
//! to the window as events and is kept (up to a limit) so that a terminal that is shown later has its history.

use crate::envs::EffectiveService;
use crate::events::{Event, SharedSink, TermExit, TermOutput};
use crate::process::osc::{Osc, OscScanner};
use crate::process::job::TermJob;
use crate::process::procs::{self, Seen};
use crate::shells::Shell;
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};

#[derive(Debug, Clone, Serialize)]
pub struct TermInfo {
    pub id: String,
    /// Shell id (`pwsh`, `powershell`, `cmd`, `git-bash`).
    pub shell: String,
    pub shell_name: String,
    pub pid: Option<u32>,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub exited: bool,
    /// The service whose shell this is (`None`: a terminal the user opened).
    pub owner: Option<String>,
    /// The project the terminal was opened in (it ends when the project is removed).
    #[serde(skip)]
    pub project: Option<String>,
}

/// What a terminal tells whoever watches it (the supervisor watches the terminals of the services).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TermNote {
    /// A shell integration event.
    Osc(Osc),
    /// Output, as it is sent to the window.
    Output(String),
    /// Input that was written to the terminal (by the window or by Kovra).
    Input(String),
    /// The shell ended.
    Exit(Option<i32>),
}

pub type Observer = Arc<dyn Fn(TermNote) + Send + Sync>;

pub struct TermRequest {
    pub shell: Shell,
    /// Arguments of the shell (`None`: the shell's own).
    pub args: Option<Vec<String>>,
    pub cwd: PathBuf,
    /// Added on top of the environment Kovra itself runs in.
    pub env: Vec<(String, String)>,
    pub cols: u16,
    pub rows: u16,
    pub observer: Option<Observer>,
    /// The service this is the shell of.
    pub owner: Option<String>,
    /// The project the terminal was opened in.
    pub project: Option<String>,
}

impl TermRequest {
    pub fn plain(shell: Shell, cwd: PathBuf, env: Vec<(String, String)>, cols: u16, rows: u16) -> Self {
        Self { shell, args: None, cwd, env, cols, rows, observer: None, owner: None, project: None }
    }
}

/// What the terminal printed so far (the window takes it when it shows the terminal after the output began).
#[derive(Default)]
struct Scroll {
    text: String,
    /// Length of everything ever printed, in UTF-16 units (what a JavaScript string counts): the window joins the
    /// snapshot and the events that follow it with this.
    end: u64,
}

/// What a terminal keeps of its output: at most this much (the oldest lines go first).
const SCROLL_KEEP: usize = 2_000_000;
const SCROLL_MAX: usize = 3_000_000;

impl Scroll {
    fn push(&mut self, data: &str) {
        self.end += data.encode_utf16().count() as u64;
        self.text.push_str(data);
        if self.text.len() > SCROLL_MAX {
            let mut cut = self.text.len() - SCROLL_KEEP;
            while !self.text.is_char_boundary(cut) {
                cut += 1;
            }
            // start at a line: the cut must not leave half an escape sequence in front
            if let Some(nl) = self.text[cut..].find('\n') {
                cut += nl + 1;
            }
            self.text.drain(..cut);
        }
    }
}

struct Term {
    info: Mutex<TermInfo>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    /// To the thread that writes to the terminal. Nobody else waits for a program that does not read its input (a macOS terminal
    /// holds about 1 KB for it), and what is typed arrives in the order it was typed.
    input: mpsc::Sender<Vec<u8>>,
    /// The shell itself.
    shell: Option<Seen>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    exited: AtomicBool,
    /// Exit code once the shell ended (`i64::MIN`: not yet).
    code: AtomicI64,
    scroll: Mutex<Scroll>,
    observer: Option<Observer>,
    /// The job of the shell: what it started, also what has lost its parent on the way (Git Bash). `None` where jobs are not
    /// available; then only the process tree is known.
    job: Option<TermJob>,
}

impl Term {
    /// Everything that runs below the shell: the process tree, and what the job has that the tree has lost.
    fn below(&self) -> Vec<Seen> {
        let Some(pid) = self.info.lock().unwrap().pid else { return vec![] };
        // (a shell that has gone: its id may be another program's by now)
        let mut out = if self.shell.is_some_and(|s| procs::is_same(&s)) { procs::tree_of(pid) } else { vec![] };
        if let Some(job) = &self.job {
            for p in job.pids() {
                if p != pid && !out.iter().any(|s| s.pid == p)
                    && let Some(started) = procs::start_time(p)
                {
                    out.push(Seen { pid: p, started });
                }
            }
        }
        out
    }
}

pub struct TerminalManager {
    sink: SharedSink,
    terms: Mutex<HashMap<String, Arc<Term>>>,
    next: AtomicU64,
    /// Size of the last terminal that was resized: where a new terminal starts (the window fits it to its area afterwards).
    size: Mutex<(u16, u16)>,
}

const NOT_YET: i64 = i64::MIN;
/// What a terminal answers `ESC[6n` with. ConPTY asks once at the start and waits for the answer.
const CURSOR_REPORT: &str = "\x1b[1;1R";
const CURSOR_QUERY: &str = "\x1b[6n";

/// Split off the longest valid UTF-8 prefix of `buf` (bytes of a character that is cut in two stay in `buf`
/// for the next read; bytes that can never be valid become U+FFFD).
pub fn take_utf8(buf: &mut Vec<u8>) -> String {
    let mut out = String::new();
    loop {
        match std::str::from_utf8(buf) {
            Ok(s) => {
                out.push_str(s);
                buf.clear();
                return out;
            }
            Err(e) => {
                let good = e.valid_up_to();
                out.push_str(std::str::from_utf8(&buf[..good]).unwrap_or_default());
                match e.error_len() {
                    // an incomplete character at the very end: wait for the rest
                    None => {
                        buf.drain(..good);
                        return out;
                    }
                    Some(n) => {
                        out.push('\u{FFFD}');
                        buf.drain(..good + n);
                    }
                }
            }
        }
    }
}

impl TerminalManager {
    pub fn new(sink: SharedSink) -> Self {
        // Everything started from here on belongs to a job that ends with Kovra (see process::job).
        crate::process::job::join_kill_on_close_job();
        // A parent that started Kovra with Ctrl+C switched off (a launcher, a test harness) hands that on to every
        // process Kovra starts, and then Ctrl+C would not interrupt anything in a terminal: switch it back on.
        #[cfg(windows)]
        // SAFETY: plain Win32 call; `None` + 0 restores the normal handling of Ctrl+C for this process and its children.
        unsafe {
            windows_sys::Win32::System::Console::SetConsoleCtrlHandler(None, 0);
        }
        Self { sink, terms: Mutex::new(HashMap::new()), next: AtomicU64::new(1), size: Mutex::new((120, 30)) }
    }

    pub fn default_size(&self) -> (u16, u16) {
        *self.size.lock().unwrap()
    }

    /// Where the next terminal starts (what the window last fitted).
    pub fn set_default_size(&self, cols: u16, rows: u16) {
        if cols >= 20 && rows >= 4 {
            *self.size.lock().unwrap() = (cols, rows);
        }
    }

    pub fn create(&self, req: TermRequest) -> Result<TermInfo, String> {
        if !req.cwd.is_dir() {
            return Err(trf!("目录不存在：{}", "Folder does not exist: {}", req.cwd.display()));
        }
        let size = PtySize { rows: req.rows.max(2), cols: req.cols.max(2), pixel_width: 0, pixel_height: 0 };
        let pair = native_pty_system().openpty(size).map_err(|e| trf!("无法创建终端：{e}", "Couldn't create a terminal: {e}"))?;
        let mut cmd = CommandBuilder::new(&req.shell.path);
        match &req.args {
            Some(a) => a.iter().for_each(|x| {
                cmd.arg(x);
            }),
            None => req.shell.args.iter().for_each(|x| {
                cmd.arg(x);
            }),
        }
        cmd.cwd(&req.cwd);
        #[cfg(unix)]
        for (k, v) in unix_defaults(&|n| std::env::var(n).ok()) {
            cmd.env(k, v);
        }
        for (k, v) in &req.env {
            cmd.env(k, v);
        }
        cmd.env("TERM_PROGRAM", "Kovra");
        let keep_in = crate::process::job::keep_in();
        let mut child = pair.slave.spawn_command(cmd).map_err(|e| trf!("无法启动 {}：{e}", "Couldn't start {}: {e}", req.shell.name))?;
        drop(pair.slave);
        let pid = child.process_id();
        let shell = pid.and_then(|pid| procs::start_time(pid).map(|started| Seen { pid, started }));
        let job = pid.and_then(TermJob::for_tree);
        drop(keep_in);
        let killer = child.clone_killer();
        let reader = pair.master.try_clone_reader().map_err(|e| trf!("无法读取终端输出：{e}", "Couldn't read the terminal output: {e}"))?;
        let writer = pair.master.take_writer().map_err(|e| trf!("无法写入终端：{e}", "Couldn't write to the terminal: {e}"))?;

        let (input, typed) = mpsc::channel::<Vec<u8>>();
        std::thread::spawn(move || {
            let mut writer = writer;
            for data in typed {
                if writer.write_all(&data).and_then(|_| writer.flush()).is_err() {
                    break;
                }
            }
        });

        let id = format!("t{}", self.next.fetch_add(1, Ordering::SeqCst));
        let info = TermInfo {
            id: id.clone(),
            shell: req.shell.id.to_string(),
            shell_name: req.shell.name.to_string(),
            pid,
            cwd: req.cwd.to_string_lossy().into_owned(),
            cols: size.cols,
            rows: size.rows,
            exited: false,
            owner: req.owner.clone(),
            project: req.project.clone(),
        };
        let term = Arc::new(Term {
            info: Mutex::new(info.clone()),
            master: Mutex::new(pair.master),
            input,
            shell,
            killer: Mutex::new(killer),
            exited: AtomicBool::new(false),
            code: AtomicI64::new(NOT_YET),
            scroll: Mutex::new(Scroll::default()),
            observer: req.observer.clone(),
            job,
        });
        self.terms.lock().unwrap().insert(id.clone(), term.clone());
        self.set_default_size(size.cols, size.rows);

        // output: raw bytes -> UTF-8 -> scrollback, event, observer
        {
            let (sink, id, term) = (self.sink.clone(), id.clone(), term.clone());
            std::thread::spawn(move || {
                let mut reader = reader;
                let mut chunk = vec![0u8; 16 * 1024];
                let mut pending: Vec<u8> = Vec::new();
                let mut scanner = OscScanner::default();
                let mut answered = false;
                let mut query_carry = String::new();
                let mut emit_data = |data: String| {
                    if data.is_empty() {
                        return;
                    }
                    let end = {
                        let mut s = term.scroll.lock().unwrap();
                        s.push(&data);
                        s.end
                    };
                    if let Some(o) = &term.observer {
                        for ev in scanner.feed(&data) {
                            o(TermNote::Osc(ev));
                        }
                        o(TermNote::Output(data.clone()));
                    }
                    sink.emit(Event::TermOutput(TermOutput { id: id.clone(), data, end }));
                };
                loop {
                    match reader.read(&mut chunk) {
                        Ok(0) | Err(_) => {
                            if !query_carry.is_empty() {
                                emit_data(std::mem::take(&mut query_carry));
                            }
                            break;
                        }
                        Ok(n) => {
                            pending.extend_from_slice(&chunk[..n]);
                            let mut data = take_utf8(&mut pending);
                            // ConPTY asks where the cursor is when it starts and waits for the answer. A terminal nobody
                            // looks at yet cannot answer, so Kovra answers that first question itself (and the window
                            // never sees it: it would answer again, into the shell's input). Keep up to a 3-byte carry
                            // across reads until answered so a split `\x1b[6n` is still recognised.
                            if !answered {
                                if !query_carry.is_empty() {
                                    query_carry.push_str(&data);
                                    data = std::mem::take(&mut query_carry);
                                }
                                if let Some(at) = data.find(CURSOR_QUERY) {
                                    answered = true;
                                    data.replace_range(at..at + CURSOR_QUERY.len(), "");
                                    let _ = term.input.send(CURSOR_REPORT.as_bytes().to_vec());
                                } else {
                                    for k in (1..CURSOR_QUERY.len()).rev() {
                                        if data.ends_with(&CURSOR_QUERY[..k]) {
                                            let split_at = data.len() - k;
                                            query_carry = data.split_off(split_at);
                                            break;
                                        }
                                    }
                                }
                            }
                            emit_data(data);
                        }
                    }
                }
            });
        }
        // exit: wait for the shell
        {
            let (sink, id, term) = (self.sink.clone(), id.clone(), term.clone());
            std::thread::spawn(move || {
                let code = child.wait().ok().map(|s| s.exit_code() as i32);
                term.code.store(code.map(i64::from).unwrap_or(-1), Ordering::SeqCst);
                term.exited.store(true, Ordering::SeqCst);
                term.info.lock().unwrap().exited = true;
                if let Some(o) = &term.observer {
                    o(TermNote::Exit(code));
                }
                sink.emit(Event::TermExit(TermExit { id, code }));
            });
        }
        Ok(info)
    }

    fn get(&self, id: &str) -> Result<Arc<Term>, String> {
        self.terms.lock().unwrap().get(id).cloned().ok_or_else(|| tr!("这个终端已经关闭", "This terminal is closed").to_string())
    }

    /// Type into the terminal. Returns at once: the program may take its time to read it.
    pub fn write(&self, id: &str, data: &str) -> Result<(), String> {
        let t = self.get(id)?;
        if t.exited.load(Ordering::SeqCst) {
            return Err(tr!("这个终端里的程序已经退出", "The program in this terminal has exited").into());
        }
        t.input.send(data.as_bytes().to_vec()).map_err(|e| trf!("写入终端失败：{e}", "Writing to the terminal failed: {e}"))?;
        if let Some(o) = &t.observer {
            o(TermNote::Input(data.to_string()));
        }
        Ok(())
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<(), String> {
        let t = self.get(id)?;
        let (cols, rows) = (cols.max(2), rows.max(2));
        t.master
            .lock()
            .unwrap()
            .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
            .map_err(|e| trf!("调整终端大小失败：{e}", "Resizing the terminal failed: {e}"))?;
        let mut i = t.info.lock().unwrap();
        i.cols = cols;
        i.rows = rows;
        self.set_default_size(cols, rows);
        Ok(())
    }

    /// End the shell and everything it started, and forget the terminal.
    pub fn close(&self, id: &str) {
        let Some(t) = self.terms.lock().unwrap().remove(id) else {
            return;
        };
        kill(&t);
    }

    pub fn list(&self) -> Vec<TermInfo> {
        let mut v: Vec<TermInfo> = self.terms.lock().unwrap().values().map(|t| t.info.lock().unwrap().clone()).collect();
        v.sort_by_key(|i| i.id.trim_start_matches('t').parse::<u64>().unwrap_or(0));
        v
    }

    pub fn info(&self, id: &str) -> Option<TermInfo> {
        self.terms.lock().unwrap().get(id).map(|t| t.info.lock().unwrap().clone())
    }

    /// Everything the terminal printed (as far as it is kept) and where that ends.
    pub fn snapshot(&self, id: &str) -> Option<(String, u64)> {
        let t = self.terms.lock().unwrap().get(id).cloned()?;
        let s = t.scroll.lock().unwrap();
        Some((s.text.clone(), s.end))
    }

    /// Kovra is leaving: kill every shell (the job object would do it as well).
    pub fn kill_all(&self) {
        let all: Vec<Arc<Term>> = self.terms.lock().unwrap().drain().map(|(_, t)| t).collect();
        for t in all {
            kill(&t);
        }
    }

    /// Exit code of a shell that ended (`None`: still running, or not known).
    pub fn exit_code(&self, id: &str) -> Option<i64> {
        let c = self.terms.lock().unwrap().get(id)?.code.load(Ordering::SeqCst);
        (c != NOT_YET).then_some(c)
    }

    /// What runs below the shell right now (also what Git Bash cut off from it: see [`TermJob`]).
    pub fn children(&self, id: &str) -> Vec<Seen> {
        let t = self.terms.lock().unwrap().get(id).cloned();
        t.map(|t| t.below()).unwrap_or_default()
    }

    /// Every process in the jobs of the terminals: Kovra's own, whatever their parent ids say.
    pub fn job_pids(&self) -> Vec<u32> {
        let all: Vec<Arc<Term>> = self.terms.lock().unwrap().values().cloned().collect();
        all.iter().filter_map(|t| t.job.as_ref()).flat_map(|j| j.pids()).collect()
    }
}

/// End the shell and what it started.
fn kill(t: &Term) {
    procs::kill_all(&t.below());
    let _ = t.killer.lock().unwrap().kill();
}

/// What a terminal needs to know about itself and an app opened from the Finder does not have: which terminal it is (`clear`,
/// `less`, `vim` and the line editor of the shell ask), and that text is UTF-8 when no language is set at all.
#[cfg(unix)]
fn unix_defaults(sys: &dyn Fn(&str) -> Option<String>) -> Vec<(&'static str, &'static str)> {
    let set = |n: &str| sys(n).is_some_and(|v| !v.is_empty());
    // (always these two: they describe Kovra's terminal, whatever Kovra itself was started from)
    let mut out = vec![("TERM", "xterm-256color"), ("COLORTERM", "truecolor")];
    if !["LC_ALL", "LC_CTYPE", "LANG"].iter().any(|n| set(n)) {
        out.push(("LANG", if cfg!(target_os = "macos") { "en_US.UTF-8" } else { "C.UTF-8" }));
    }
    out
}

/// The variables of a service's shell: its final environment (ports, addresses of other services, extra variables, the
/// encoding and colour defaults).
pub fn service_env(s: &EffectiveService) -> Vec<(String, String)> {
    s.env.iter().map(|v| (v.name.clone(), v.value.clone())).collect()
}

/// Working directory and variables of a terminal opened under a service (`repo/service`): the directory the service runs in and its
/// final variables in that environment (ports, addresses of the other services, extra variables), so that what is run by hand sees
/// the same as the service does (a service's own shell starts with exactly its variables: [`service_env`]). `None`: the
/// environment has no such service.
pub fn terminal_context(eff: &[EffectiveService], service: &str) -> Option<(String, Vec<(String, String)>)> {
    let s = eff.iter().find(|s| format!("{}/{}", s.repo, s.service) == service)?;
    Some((s.cwd.clone(), service_env(s)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::envs::{EffectiveVar, VarSource};

    #[test]
    fn utf8_split_across_reads() {
        let mut buf = vec![];
        let bytes = "你好a".as_bytes();
        buf.extend_from_slice(&bytes[..4]); // 你 + half of 好
        assert_eq!(take_utf8(&mut buf), "你");
        assert_eq!(buf.len(), 1);
        buf.extend_from_slice(&bytes[4..]);
        assert_eq!(take_utf8(&mut buf), "好a");
        assert!(buf.is_empty());
        // bytes that are never valid do not stall the stream
        let mut bad = vec![b'a', 0xFF, b'b'];
        assert_eq!(take_utf8(&mut bad), "a\u{FFFD}b");
        assert!(bad.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_terminal_says_what_it_is_and_uses_utf8_when_no_language_is_set() {
        let none = unix_defaults(&|_| None);
        assert!(none.contains(&("TERM", "xterm-256color")) && none.iter().any(|(k, v)| *k == "LANG" && v.ends_with("UTF-8")), "{none:?}");
        let chosen = unix_defaults(&|n| (n == "LANG").then(|| "de_DE.UTF-8".to_string()));
        assert!(!chosen.iter().any(|(k, _)| *k == "LANG"), "the user's own language stays: {chosen:?}");
        assert!(unix_defaults(&|n| (n == "LANG").then(String::new)).iter().any(|(k, _)| *k == "LANG"), "an empty one is none");
    }

    fn svc(repo: &str, service: &str, worktree: &str, env: &[(&str, &str, VarSource)]) -> EffectiveService {
        EffectiveService {
            key: format!("p::main::{repo}/{service}"),
            repo: repo.into(),
            service: service.into(),
            cmd: String::new(),
            custom: false,
            cwd: worktree.into(),
            worktree: worktree.into(),
            port: None,
            url: None,
            wait_for: vec![],
            ready_log: None,
            env: env.iter().map(|(n, v, s)| EffectiveVar { name: n.to_string(), value: v.to_string(), source: *s, from: None, mode: None }).collect(),
            links: vec![],
        }
    }

    #[test]
    fn terminal_environment_is_the_services_final_variables() {
        let eff = vec![
            svc("web", "web", "C:/w_682", &[("PORT", "3010", VarSource::Kovra), ("VITE_API", "http://127.0.0.1:8011", VarSource::Link), ("FORCE_COLOR", "1", VarSource::Generic), ("KOVRA_ENV", "682", VarSource::Generic), ("JAVA_TOOL_OPTIONS", "-Dx", VarSource::Generic)]),
            svc("web", "worker", "C:/w_682", &[("PORT", "3011", VarSource::Kovra), ("EXTRA", "1", VarSource::Service)]),
            svc("api", "api", "C:/a", &[("IMAGE_API_PORT", "8011", VarSource::Kovra)]),
        ];
        let (cwd, env) = terminal_context(&eff, "web/web").unwrap();
        assert_eq!(cwd, "C:/w_682");
        let get = |n: &str| env.iter().find(|(k, _)| k == n).map(|(_, v)| v.as_str());
        assert_eq!(get("PORT"), Some("3010"));
        assert_eq!(get("VITE_API"), Some("http://127.0.0.1:8011"));
        assert_eq!(get("EXTRA"), None, "another service's variables are not mixed in");
        assert_eq!(get("KOVRA_ENV"), Some("682"));
        assert_eq!(get("FORCE_COLOR"), Some("1"), "the encoding and colour defaults are part of the final variables");
        assert_eq!(get("IMAGE_API_PORT"), None, "another repository's variables are not mixed in");
        let (_, worker) = terminal_context(&eff, "web/worker").unwrap();
        assert_eq!(worker.iter().find(|(k, _)| k == "PORT").map(|(_, v)| v.as_str()), Some("3011"), "each service has its own");
        assert!(terminal_context(&eff, "web/nope").is_none());
    }
}
