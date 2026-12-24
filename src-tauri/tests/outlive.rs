//! What the user opens from Kovra (an editor, a terminal window, the browser, the program of a file) is the user's: it stays when
//! Kovra ends, however it ends. Services end with Kovra all the same.
//!
//! The test runs this very binary a second time as the "Kovra" (`child_main`, switched on by an environment variable), like
//! `update_handover.rs`. Processes tell their ids through files.
#![cfg(windows)]

use kovra_lib::process::job;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const CHILD: &str = "KOVRA_OUTLIVE_TEST_CHILD";
const DIR: &str = "KOVRA_OUTLIVE_TEST_DIR";
const NO_WINDOW: u32 = 0x0800_0000;

fn pid_alive(pid: u32) -> bool {
    let out = Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).contains(&format!("\",\"{pid}\","))
}

fn wait_dead(pid: u32) -> bool {
    let end = Instant::now() + Duration::from_secs(15);
    while pid_alive(pid) {
        if Instant::now() > end {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    true
}

fn ping() -> Command {
    let mut c = Command::new("ping");
    c.args(["-n", "60", "127.0.0.1"]).stdout(Stdio::null());
    c
}

fn tell(dir: &Path, name: &str, pid: u32) {
    std::fs::write(dir.join(format!("{name}.tmp")), pid.to_string()).unwrap();
    std::fs::rename(dir.join(format!("{name}.tmp")), dir.join(name)).unwrap();
}

fn told(dir: &Path, name: &str) -> u32 {
    let end = Instant::now() + Duration::from_secs(60);
    loop {
        if let Ok(s) = std::fs::read_to_string(dir.join(name)) {
            return s.trim().parse().unwrap();
        }
        assert!(Instant::now() < end, "`{name}` was not started");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// `kovra`: starts one of each and waits to be killed. `program`: what Windows starts for the "file" Kovra opens.
#[test]
#[allow(clippy::zombie_processes)] // (they are what this process leaves behind when it is killed)
fn child_main() {
    let Ok(mode) = std::env::var(CHILD) else { return };
    let dir = PathBuf::from(std::env::var(DIR).unwrap());
    if mode == "program" {
        use windows_sys::Win32::System::Console::GetConsoleWindow;
        use windows_sys::Win32::UI::WindowsAndMessaging::{SW_HIDE, ShowWindow};
        // SAFETY: plain Win32 calls on this process's own console.
        unsafe { ShowWindow(GetConsoleWindow(), SW_HIDE) };
        tell(&dir, "program", std::process::id());
        std::thread::sleep(Duration::from_secs(60));
        return;
    }
    assert!(job::join_kill_on_close_job(), "joined the kill-on-close job");
    let before = ping().spawn().unwrap();
    let editor = job::spawn_outside(&mut ping(), NO_WINDOW).unwrap();
    // SAFETY: nothing else reads the environment at this moment (one test thread).
    unsafe { std::env::set_var(CHILD, "program") };
    kovra_lib::shellops::open_default_with(Path::new(env!("CARGO_BIN_EXE_kovra")), &std::env::current_exe().unwrap().to_string_lossy()).unwrap();
    // the job is shut again: a service that is started now stays in
    let after = ping().spawn().unwrap();
    for (name, pid) in [("before", before.id()), ("editor", editor.id()), ("after", after.id())] {
        tell(&dir, name, pid);
    }
    std::thread::sleep(Duration::from_secs(120));
}

#[test]
fn what_the_user_opened_outlives_kovra_and_services_do_not() {
    if std::env::var(CHILD).is_ok() {
        return;
    }
    let tmp = tempfile::tempdir().unwrap();
    let mut kovra = Command::new(std::env::current_exe().unwrap())
        .args(["child_main", "--exact", "--nocapture", "--test-threads=1"])
        .env(CHILD, "kovra")
        .env(DIR, tmp.path())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let [before, after, editor, program] = ["before", "after", "editor", "program"].map(|n| told(tmp.path(), n));
    assert!([before, after, editor, program].iter().all(|p| pid_alive(*p)), "everything runs while Kovra is there");

    // Kovra goes away without a chance to clean up
    kovra.kill().unwrap();
    kovra.wait().unwrap();
    let services_ended = [before, after].map(wait_dead);
    std::thread::sleep(Duration::from_millis(500));
    let left = [editor, program].map(pid_alive);
    for p in [before, after, editor, program] {
        let _ = Command::new("taskkill").args(["/PID", &p.to_string(), "/T", "/F"]).output();
    }
    assert_eq!(services_ended, [true, true], "services end with Kovra, also the one started after something was let out");
    assert_eq!(left, [true, true], "[started outside, opened with the system's program] stay");
}
