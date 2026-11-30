//! The in-app update on Windows: the updater runs `on_before_exit`, starts the installer with ShellExecute and calls
//! `exit(0)`. Kovra lives in a kill-on-close job, so without `let_new_processes_out` the installer is in that job too and
//! Windows ends it the moment Kovra exits — halfway through replacing Kovra, which leaves Kovra uninstalled.
//!
//! The test runs this very binary a second time as the "Kovra" (`child_main`, switched on by an environment variable). It
//! joins the job, starts one process the ordinary way (a service: must still end with Kovra), optionally lets new processes
//! out of the job, starts a second one with ShellExecuteEx (the installer: must outlive Kovra) and exits like the updater.
#![cfg(windows)]

use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const CHILD: &str = "KOVRA_HANDOVER_TEST_CHILD";

fn pid_alive(pid: u32) -> bool {
    let out = Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).contains(&format!("\",\"{pid}\","))
}

fn kill(pid: u32) {
    let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).output();
}

/// Starts `ping` the way the updater starts the installer (ShellExecute, not CreateProcess), and returns its pid.
fn shell_execute_ping() -> u32 {
    use windows_sys::Win32::System::Threading::GetProcessId;
    use windows_sys::Win32::UI::Shell::{SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW};
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let (verb, file, params) = (wide("open"), wide("ping"), wide("-n 30 127.0.0.1"));
    // SAFETY: a zeroed SHELLEXECUTEINFOW with the size, mask and strings set is what ShellExecuteExW expects.
    unsafe {
        let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOCLOSEPROCESS;
        info.lpVerb = verb.as_ptr();
        info.lpFile = file.as_ptr();
        info.lpParameters = params.as_ptr();
        info.nShow = SW_HIDE;
        assert!(ShellExecuteExW(&mut info) != 0, "ShellExecuteExW failed");
        GetProcessId(info.hProcess)
    }
}

#[test]
fn child_main() {
    let Ok(mode) = std::env::var(CHILD) else { return };
    assert!(kovra_lib::process::job::join_kill_on_close_job(), "joined the kill-on-close job");
    let service = Command::new("ping").args(["-n", "30", "127.0.0.1"]).stdout(Stdio::null()).spawn().unwrap();
    if mode == "release" {
        assert!(kovra_lib::process::job::let_new_processes_out(), "the job lets new processes out");
    }
    let installer = shell_execute_ping();
    println!("PIDS {} {}", service.id(), installer);
    std::process::exit(0);
}

/// Runs the "Kovra" and returns (service pid, installer pid) once it has exited.
fn run_child(mode: &str) -> (u32, u32) {
    let exe = std::env::current_exe().unwrap();
    let mut child = Command::new(exe)
        .args(["child_main", "--exact", "--nocapture", "--test-threads=1"])
        .env(CHILD, mode)
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut pids = None;
    for line in BufReader::new(child.stdout.take().unwrap()).lines().map_while(Result::ok) {
        // (the test harness prints "test child_main ... " on the same line first)
        if let Some(i) = line.find("PIDS ") {
            let v: Vec<u32> = line[i + 5..].split_whitespace().take(2).map(|p| p.parse().unwrap()).collect();
            pids = Some((v[0], v[1]));
        }
    }
    child.wait().unwrap();
    pids.expect("the child printed its pids")
}

fn wait_dead(pid: u32) -> bool {
    let end = Instant::now() + Duration::from_secs(10);
    while Instant::now() < end {
        if !pid_alive(pid) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    false
}

#[test]
fn the_update_installer_outlives_kovra_and_services_do_not() {
    if std::env::var(CHILD).is_ok() {
        return;
    }
    // the bug: without letting new processes out, Windows ends the installer together with Kovra
    let (service, installer) = run_child("keep");
    let installer_died = wait_dead(installer);
    kill(service);
    kill(installer);
    assert!(installer_died, "without the hand-over the installer ends with Kovra (this is the bug the fix is for)");

    // the fix: the installer keeps running, the service still ends with Kovra
    let (service, installer) = run_child("release");
    let service_died = wait_dead(service);
    std::thread::sleep(Duration::from_millis(500));
    let installer_alive = pid_alive(installer);
    kill(service);
    kill(installer);
    assert!(service_died, "a process started before the hand-over still ends with Kovra");
    assert!(installer_alive, "the installer started after the hand-over outlives Kovra");
}
