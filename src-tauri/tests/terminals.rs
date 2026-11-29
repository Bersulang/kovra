//! User terminals on a real pseudo terminal (ConPTY): commands run, the environment arrives, the size follows the
//! window, Ctrl+C interrupts, and closing a terminal ends everything it started.
#![cfg(windows)]

use std::process::Command;
use std::sync::Arc;
use std::time::{Duration, Instant};
use kovra_lib::events::{ChannelSink, Event};
use kovra_lib::shells::{self, Shell};
use kovra_lib::terminals::{TermRequest, TerminalManager};
use tokio::sync::mpsc::UnboundedReceiver;

fn cmd_shell() -> Shell {
    shells::detect().into_iter().find(|s| s.id == "cmd").expect("cmd.exe exists on Windows")
}

struct Rig {
    mgr: TerminalManager,
    rx: UnboundedReceiver<Event>,
    seen: String,
}

impl Rig {
    fn new() -> Self {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        Self { mgr: TerminalManager::new(Arc::new(ChannelSink(tx))), rx, seen: String::new() }
    }

    fn open(&self, env: &[(&str, &str)], cols: u16, rows: u16) -> String {
        let dir = std::env::temp_dir();
        let info = self
            .mgr
            .create(TermRequest::plain(cmd_shell(), dir, env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(), cols, rows))
            .expect("terminal opens");
        info.id
    }

    /// Read events until `pred(all text so far)` holds.
    async fn until(&mut self, id: &str, what: &str, pred: impl Fn(&str) -> bool) {
        let end = Instant::now() + Duration::from_secs(25);
        while Instant::now() < end {
            if pred(&self.seen) {
                return;
            }
            if let Ok(Some(Event::TermOutput(o))) = tokio::time::timeout(Duration::from_millis(200), self.rx.recv()).await
                && o.id == id
            {
                // (ConPTY asks where the cursor is when it starts and waits: the manager answers that itself, the window never sees it)
                assert!(!o.data.contains("\x1b[6n"), "the start-up question never reaches the window");
                self.seen.push_str(&o.data);
            }
        }
        // (the end is what matters; ping prints a lot)
        let tail: String = self.seen.chars().rev().take(900).collect::<Vec<_>>().into_iter().rev().collect();
        panic!("timeout waiting for {what}; the end of the output:\n{tail}");
    }
}

fn pid_alive(pid: u32) -> bool {
    let out = Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).contains(&format!("\",\"{pid}\","))
}

fn children_of(pid: u32) -> Vec<u32> {
    let ps = format!("Get-CimInstance Win32_Process -Filter 'ParentProcessId={pid}' | ForEach-Object {{ $_.ProcessId }}");
    let out = Command::new("powershell").args(["-NoProfile", "-Command", &ps]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).lines().filter_map(|l| l.trim().parse().ok()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_commands_and_shows_the_output() {
    let mut r = Rig::new();
    let id = r.open(&[], 100, 30);
    r.until(&id, "the prompt", |s| s.contains('>')).await;
    r.mgr.write(&id, "echo hello-from-pty\r\n").unwrap();
    // the command is echoed once, its output is the second occurrence
    r.until(&id, "the command's output", |s| s.matches("hello-from-pty").count() >= 2).await;
    r.mgr.write(&id, "echo 中文输出ok\r\n").unwrap();
    r.until(&id, "Chinese output", |s| s.matches("中文输出ok").count() >= 2).await;
    r.mgr.close(&id);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_environment_of_the_service_reaches_the_shell() {
    let mut r = Rig::new();
    let id = r.open(&[("IMAGE_API_PORT", "8011"), ("VITE_API_PROXY_TARGET", "http://127.0.0.1:8011")], 100, 30);
    r.until(&id, "the prompt", |s| s.contains('>')).await;
    r.mgr.write(&id, "echo PORT=%IMAGE_API_PORT% TARGET=%VITE_API_PROXY_TARGET%\r\n").unwrap();
    r.until(&id, "the variables", |s| s.contains("PORT=8011 TARGET=http://127.0.0.1:8011")).await;
    r.mgr.close(&id);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_size_follows_the_window() {
    let mut r = Rig::new();
    let id = r.open(&[], 80, 24);
    r.until(&id, "the prompt", |s| s.contains('>')).await;
    let ask = "powershell -NoProfile -Command \"'W=' + $Host.UI.RawUI.WindowSize.Width + ' H=' + $Host.UI.RawUI.WindowSize.Height\"\r\n";
    r.mgr.write(&id, ask).unwrap();
    r.until(&id, "80 columns, 24 lines", |s| s.contains("W=80 H=24")).await;
    r.mgr.resize(&id, 132, 40).unwrap();
    r.mgr.write(&id, ask).unwrap();
    r.until(&id, "132 columns, 40 lines", |s| s.contains("W=132 H=40")).await;
    let info = r.mgr.list();
    assert_eq!((info[0].cols, info[0].rows), (132, 40));
    r.mgr.close(&id);
}

#[tokio::test(flavor = "multi_thread")]
async fn ctrl_c_interrupts_a_running_command() {
    let mut r = Rig::new();
    let id = r.open(&[], 100, 30);
    r.until(&id, "the prompt", |s| s.contains('>')).await;
    r.mgr.write(&id, "ping -t 127.0.0.1\r\n").unwrap();
    r.until(&id, "ping replies", |s| s.contains("TTL=")).await;
    r.mgr.write(&id, "\x03").unwrap();
    // the ping stops (whatever the language of its statistics): the shell takes the next command, which it could not while ping ran
    r.mgr.write(&id, "echo after-interrupt\r\n").unwrap();
    r.until(&id, "the next command", |s| s.matches("after-interrupt").count() >= 2).await;
    assert!(r.mgr.exit_code(&id).is_none(), "Ctrl+C ended only the command, not the shell");
    r.mgr.close(&id);
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_a_terminal_ends_the_shell_and_what_it_started() {
    let mut r = Rig::new();
    let id = r.open(&[], 100, 30);
    r.until(&id, "the prompt", |s| s.contains('>')).await;
    r.mgr.write(&id, "ping -t 127.0.0.1\r\n").unwrap();
    r.until(&id, "ping replies", |s| s.contains("TTL=")).await;
    let pid = r.mgr.list()[0].pid.expect("a pid");
    let kids = children_of(pid);
    assert!(!kids.is_empty(), "ping runs under the shell");
    r.mgr.close(&id);
    let end = Instant::now() + Duration::from_secs(10);
    while Instant::now() < end && (pid_alive(pid) || kids.iter().any(|k| pid_alive(*k))) {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    assert!(!pid_alive(pid), "the shell is gone");
    assert!(kids.iter().all(|k| !pid_alive(*k)), "and so is what it started: {kids:?}");
    assert!(r.mgr.list().is_empty());
    assert!(r.mgr.write(&id, "x").is_err(), "a closed terminal takes no input");
}

#[tokio::test(flavor = "multi_thread")]
async fn kill_all_and_exit_events() {
    let mut r = Rig::new();
    let a = r.open(&[], 80, 24);
    let _b = r.open(&[], 80, 24);
    assert_eq!(r.mgr.list().len(), 2);
    r.until(&a, "the prompt", |s| s.contains('>')).await;
    // `exit` ends the shell: the window is told
    r.mgr.write(&a, "exit 7\r\n").unwrap();
    let end = Instant::now() + Duration::from_secs(15);
    let mut code = None;
    while Instant::now() < end && code.is_none() {
        if let Ok(Some(Event::TermExit(e))) = tokio::time::timeout(Duration::from_millis(200), r.rx.recv()).await
            && e.id == a
        {
            code = Some(e.code);
        }
    }
    assert_eq!(code, Some(Some(7)), "the exit code arrives");
    let pids: Vec<u32> = r.mgr.list().iter().filter_map(|i| i.pid).collect();
    r.mgr.kill_all();
    assert!(r.mgr.list().is_empty());
    let end = Instant::now() + Duration::from_secs(10);
    while Instant::now() < end && pids.iter().any(|p| pid_alive(*p)) {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    assert!(pids.iter().all(|p| !pid_alive(*p)), "kill_all ended every shell");
}
