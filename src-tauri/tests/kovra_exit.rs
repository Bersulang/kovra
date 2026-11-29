//! When Kovra ends in any way (here: it is killed, which gives it no chance to clean up) nothing it started is left:
//! Kovra puts itself into a kill-on-close job object, the shells and everything below them inherit it.
//!
//! The test runs this very test binary a second time as the "Kovra" (`child_main`, switched on by an environment
//! variable), lets it start a process tree in a terminal, kills it and looks at the processes.
#![cfg(windows)]

use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use kovra_lib::events::{ChannelSink, Event};
use kovra_lib::shells;
use kovra_lib::terminals::{TermRequest, TerminalManager};

const CHILD: &str = "KOVRA_EXIT_TEST_CHILD";
const TREE_JS: &str = "const { spawn } = require('child_process');\n\
const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });\n\
console.log('PIDS ' + process.pid + ' ' + g.pid);\n\
setInterval(() => {}, 1000);\n";

fn pid_alive(pid: u32) -> bool {
    let out = Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).contains(&format!("\",\"{pid}\","))
}

/// The "Kovra": opens a shell, starts a process tree in it, tells the pids, and waits to be killed.
#[tokio::test(flavor = "multi_thread")]
async fn child_main() {
    if std::env::var(CHILD).is_err() {
        return;
    }
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mgr = TerminalManager::new(Arc::new(ChannelSink(tx)));
    let sh = shells::detect().into_iter().find(|s| s.id == "cmd").expect("cmd");
    let dir = std::env::temp_dir().join(format!("kovra-exit-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("tree.js"), TREE_JS).unwrap();
    let info = mgr.create(TermRequest::plain(sh, dir.clone(), vec![], 100, 30)).unwrap();
    println!("SHELL {}", info.pid.unwrap());
    mgr.write(&info.id, "node tree.js\r").unwrap();
    let mut seen = String::new();
    let end = Instant::now() + Duration::from_secs(120);
    while Instant::now() < end {
        if let Ok(Some(Event::TermOutput(o))) = tokio::time::timeout(Duration::from_millis(200), rx.recv()).await {
            seen.push_str(&o.data);
            if let Some(i) = seen.find("PIDS ") {
                let rest: String = seen[i..].lines().next().unwrap_or("").to_string();
                if rest.split_whitespace().count() >= 3 {
                    println!("{rest}");
                    seen.clear();
                }
            }
        }
    }
}

#[test]
fn kovra_exit_ends_every_shell_and_what_it_started() {
    if std::env::var(CHILD).is_ok() {
        return;
    }
    let exe = std::env::current_exe().unwrap();
    let mut child = Command::new(exe)
        .args(["child_main", "--exact", "--nocapture", "--test-threads=1"])
        .env(CHILD, "1")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let (mut shell, mut pids) = (0u32, vec![]);
    let end = Instant::now() + Duration::from_secs(60);
    while Instant::now() < end && (shell == 0 || pids.len() < 2) {
        let Some(Ok(l)) = lines.next() else { break };
        // (the test harness prints "test child_main ... " in front of the first line)
        if let Some(i) = l.find("SHELL ") {
            shell = l[i + 6..].trim().parse().unwrap();
        } else if let Some(i) = l.find("PIDS ") {
            pids = l[i + 5..].split_whitespace().filter_map(|x| x.parse().ok()).collect();
        }
    }
    assert!(shell != 0 && pids.len() == 2, "the child reported the shell and the process tree: {shell} {pids:?}");
    let all: Vec<u32> = std::iter::once(shell).chain(pids.iter().copied()).collect();
    assert!(all.iter().all(|p| pid_alive(*p)), "everything runs while Kovra is there: {all:?}");

    // Kovra goes away without a chance to clean up
    let child_pid = child.id();
    child.kill().unwrap();
    let _ = child.wait();
    let end = Instant::now() + Duration::from_secs(15);
    while Instant::now() < end && all.iter().any(|p| pid_alive(*p)) {
        std::thread::sleep(Duration::from_millis(200));
    }
    let left: Vec<u32> = all.iter().copied().filter(|p| pid_alive(*p)).collect();
    let _ = std::fs::remove_dir_all(std::env::temp_dir().join(format!("kovra-exit-{child_pid}")));
    assert!(left.is_empty(), "left behind: {left:?} (of the shell {shell} and the tree {pids:?})");
}
