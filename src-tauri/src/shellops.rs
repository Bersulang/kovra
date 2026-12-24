//! Opening folders and files in the tools of the desktop: the file manager, VS Code (`code` on PATH) and
//! a terminal (Windows Terminal `wt -d` first, PowerShell otherwise). No business semantics: these only
//! start another program and never wait for it. What is opened is the user's: it outlives Kovra (`process::job::spawn_outside`).

use serde::Serialize;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use crate::process::job::spawn_outside;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;

/// What the machine offers (the context menus hide what is not there).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Tools {
    pub vscode: bool,
    /// `wt` (Windows Terminal) or `powershell`
    pub terminal: &'static str,
}

/// Look `name` up in a PATH-like list. On Windows each `PATHEXT` extension is tried as well.
/// (`symlink_metadata` on purpose: Windows Terminal's `wt.exe` is an app execution alias that `metadata` rejects.)
pub fn which_in(name: &str, path_var: &OsString, pathext: Option<&str>) -> Option<PathBuf> {
    let exts: Vec<String> = if cfg!(windows) {
        let raw = pathext.unwrap_or(".COM;.EXE;.BAT;.CMD");
        std::iter::once(String::new())
            .chain(raw.split(';').filter(|e| !e.is_empty()).map(|e| e.to_ascii_lowercase()))
            .collect()
    } else {
        vec![String::new()]
    };
    for dir in std::env::split_paths(path_var) {
        for ext in &exts {
            let cand = dir.join(format!("{name}{ext}"));
            if cand.symlink_metadata().map(|m| !m.is_dir()).unwrap_or(false) {
                return Some(cand);
            }
        }
    }
    None
}

pub fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let ext = std::env::var("PATHEXT").ok();
    which_in(name, &path, ext.as_deref())
}

pub fn vscode() -> Option<PathBuf> {
    // macOS: the `code` command is optional (「Shell Command: Install 'code' command in PATH」); the app always carries it
    #[cfg(target_os = "macos")]
    if which("code").is_none() {
        let home = std::env::var("HOME").unwrap_or_default();
        for app in ["/Applications/Visual Studio Code.app", &format!("{home}/Applications/Visual Studio Code.app")] {
            let p = PathBuf::from(app).join("Contents/Resources/app/bin/code");
            if p.is_file() {
                return Some(p);
            }
        }
    }
    which("code")
}

pub fn tools() -> Tools {
    #[cfg(windows)]
    let terminal = if which("wt").is_some() { "wt" } else { "powershell" };
    #[cfg(target_os = "macos")]
    let terminal = "terminal";
    #[cfg(all(unix, not(target_os = "macos")))]
    let terminal = if linux_terminal().is_some() { "terminal" } else { "" };
    #[cfg(not(any(windows, unix)))]
    let terminal = "";
    Tools {
        vscode: vscode().is_some(),
        terminal,
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn linux_terminal() -> Option<PathBuf> {
    if let Ok(t) = std::env::var("TERMINAL") {
        let t = t.trim();
        if !t.is_empty() {
            let p = PathBuf::from(t);
            if p.is_file() {
                return Some(p);
            }
            if let Some(found) = which(t) {
                return Some(found);
            }
        }
    }
    for cand in ["x-terminal-emulator", "gnome-terminal", "konsole", "xfce4-terminal", "kitty", "alacritty", "wezterm", "foot", "xterm"] {
        if let Some(found) = which(cand) {
            return Some(found);
        }
    }
    None
}

/// Arguments of `wt` that open `dirs`: the first as the window's tab, every further one as a new tab.
pub fn wt_args(dirs: &[PathBuf]) -> Vec<OsString> {
    let mut args: Vec<OsString> = Vec::new();
    for (i, d) in dirs.iter().enumerate() {
        if i > 0 {
            args.push(";".into());
            args.push("new-tab".into());
        }
        args.push("-d".into());
        args.push(d.as_os_str().to_owned());
    }
    args
}

/// `code -g <file>:<line>[:<col>]`
pub fn goto_arg(file: &Path, line: u32, col: Option<u32>) -> String {
    match col {
        Some(c) => format!("{}:{line}:{c}", file.display()),
        None => format!("{}:{line}", file.display()),
    }
}

fn existing(paths: &[String]) -> Result<Vec<PathBuf>, String> {
    if paths.is_empty() {
        return Err(tr!("没有可以打开的目录", "No folder to open").into());
    }
    paths
        .iter()
        .map(|p| {
            let pb = PathBuf::from(p);
            if pb.exists() { Ok(pb) } else { Err(trf!("目录不存在：{p}", "Folder does not exist: {p}")) }
        })
        .collect()
}

/// `flags`: the creation flags on Windows.
fn spawn(mut cmd: Command, flags: u32, what: &str) -> Result<(), String> {
    spawn_outside(&mut cmd, flags).map(|_| ()).map_err(|e| trf!("无法启动{what}：{e}", "Couldn't start {what}: {e}"))
}

#[cfg(windows)]
pub fn open_in_explorer(paths: &[String]) -> Result<&'static str, String> {
    for p in existing(paths)? {
        let mut cmd = Command::new("explorer.exe");
        if p.is_file() {
            cmd.raw_arg(format!("/select,\"{}\"", p.display()));
        } else {
            cmd.arg(&p);
        }
        spawn(cmd, 0, tr!("资源管理器", "Explorer"))?;
    }
    Ok("explorer")
}

#[cfg(target_os = "macos")]
pub fn open_in_explorer(paths: &[String]) -> Result<&'static str, String> {
    for p in existing(paths)? {
        let mut cmd = Command::new("open");
        if p.is_file() {
            cmd.arg("-R").arg(&p);
        } else {
            cmd.arg(&p);
        }
        spawn(cmd, 0, tr!("访达", "Finder"))?;
    }
    Ok("finder")
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn open_in_explorer(paths: &[String]) -> Result<&'static str, String> {
    for p in existing(paths)? {
        let target = if p.is_file() { p.parent().unwrap_or(&p) } else { p.as_path() };
        let mut cmd = Command::new("xdg-open");
        cmd.arg(target);
        spawn(cmd, 0, tr!("文件管理器", "the file manager"))?;
    }
    Ok("xdg-open")
}

pub fn open_in_vscode(paths: &[String]) -> Result<&'static str, String> {
    let dirs = existing(paths)?;
    let code = vscode().ok_or(tr!("没有找到 VS Code 的 code 命令（需要在 PATH 里）", "VS Code's code command wasn't found (it needs to be on the PATH)"))?;
    let mut cmd = Command::new(code);
    cmd.args(&dirs);
    spawn(cmd, CREATE_NO_WINDOW, " VS Code")?;
    Ok("vscode")
}

#[cfg(windows)]
pub fn open_in_terminal(paths: &[String]) -> Result<&'static str, String> {
    let dirs = existing(paths)?;
    if let Some(wt) = which("wt") {
        let mut cmd = Command::new(wt);
        cmd.args(wt_args(&dirs)).current_dir(&dirs[0]);
        spawn(cmd, CREATE_NO_WINDOW, " Windows Terminal")?;
        return Ok("wt");
    }
    for d in &dirs {
        let mut cmd = Command::new("powershell.exe");
        cmd.arg("-NoExit").current_dir(d);
        spawn(cmd, CREATE_NEW_CONSOLE, " PowerShell")?;
    }
    Ok("powershell")
}

#[cfg(target_os = "macos")]
pub fn open_in_terminal(paths: &[String]) -> Result<&'static str, String> {
    let dirs = existing(paths)?;
    for d in &dirs {
        let mut cmd = Command::new("open");
        cmd.args(["-a", "Terminal"]).arg(d);
        spawn(cmd, 0, tr!("终端", "the terminal"))?;
    }
    Ok("terminal")
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn open_in_terminal(paths: &[String]) -> Result<&'static str, String> {
    let dirs = existing(paths)?;
    let term = linux_terminal().ok_or_else(|| tr!("没有找到可用的终端程序（可设置 TERMINAL 环境变量）", "No terminal program found (set the TERMINAL environment variable)").to_string())?;
    for d in &dirs {
        let mut cmd = Command::new(&term);
        cmd.current_dir(d);
        spawn(cmd, 0, tr!("终端", "the terminal"))?;
    }
    Ok("terminal")
}

/// A file from a log line: in VS Code at that line when `code` exists, else selected in the file manager.
pub fn open_file_at(path: &str, line: u32, col: Option<u32>) -> Result<&'static str, String> {
    let file = PathBuf::from(path);
    if !file.is_file() {
        return Err(trf!("找不到文件：{path}", "File not found: {path}"));
    }
    if let Some(code) = vscode() {
        let mut cmd = Command::new(code);
        cmd.arg("-g").arg(goto_arg(&file, line.max(1), col));
        if spawn_outside(&mut cmd, CREATE_NO_WINDOW).is_ok() {
            return Ok("vscode");
        }
    }
    open_in_explorer(&[path.to_string()])
}

/// The first argument that makes Kovra's program the helper of [`open_default`].
#[cfg(windows)]
const OPEN_ARG: &str = "__open";

/// Open a file or an address with the program Windows has for it, outside Kovra's job.
///
/// `ShellExecute` starts that program itself, without a way to ask for a place outside the job. So Kovra's own program is
/// started once more, outside, only to make the call ([`open_helper`]); what it starts is outside too.
#[cfg(windows)]
pub fn open_default(target: &str) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    open_default_with(&exe, target)
}

/// [`open_default`] with the program that is the helper (the tests are not Kovra's program).
#[cfg(windows)]
pub fn open_default_with(exe: &Path, target: &str) -> Result<(), String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{ASFW_ANY, AllowSetForegroundWindow};
    // the click was in Kovra's window: let the program that opens come to the front
    // SAFETY: plain Win32 call.
    unsafe { AllowSetForegroundWindow(ASFW_ANY) };
    let mut cmd = Command::new(exe);
    cmd.args([OPEN_ARG, target]);
    let status = spawn_outside(&mut cmd, CREATE_NO_WINDOW).and_then(|mut c| c.wait()).map_err(|e| e.to_string())?;
    match status.code() {
        Some(0) => Ok(()),
        code => Err(std::io::Error::from_raw_os_error(code.unwrap_or(1)).to_string()),
    }
}

/// Kovra was started as the helper of [`open_default`]: open the target and return the exit code (a Windows error code).
/// `None`: an ordinary start.
#[cfg(windows)]
pub fn open_helper() -> Option<i32> {
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::System::Com::{COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx};
    use windows_sys::Win32::UI::Shell::{SEE_MASK_NOASYNC, SHELLEXECUTEINFOW, ShellExecuteExW};
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    let mut args = std::env::args_os().skip(1);
    if args.next()? != OPEN_ARG {
        return None;
    }
    let target: Vec<u16> = std::os::windows::ffi::OsStrExt::encode_wide(args.next()?.as_os_str()).chain(Some(0)).collect();
    // SAFETY: a zeroed SHELLEXECUTEINFOW with its size and the file set is what the call expects; the string outlives it. The call
    // is finished when it returns (NOASYNC): this process ends right after it.
    unsafe {
        CoInitializeEx(std::ptr::null(), (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32);
        let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOASYNC;
        info.lpFile = target.as_ptr();
        info.nShow = SW_SHOWNORMAL;
        if ShellExecuteExW(&mut info) != 0 { Some(0) } else { Some(GetLastError().max(1) as i32) }
    }
}

/// An address the window may open: what a browser, a mail program or a phone takes, never a file or another scheme.
pub fn is_web_address(url: &str) -> bool {
    let u = url.trim_start().to_ascii_lowercase();
    ["http://", "https://", "mailto:", "tel:"].iter().any(|s| u.starts_with(s))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn which_finds_a_program_with_a_pathext_extension_and_skips_directories() {
        let tmp = tempfile::tempdir().unwrap();
        let bin = tmp.path().join("bin");
        std::fs::create_dir_all(bin.join("tool")).unwrap();
        std::fs::write(bin.join(if cfg!(windows) { "code.cmd" } else { "code" }), "").unwrap();
        let path = std::env::join_paths([tmp.path().join("nothing"), bin.clone()]).unwrap();
        let hit = which_in("code", &path, Some(".EXE;.CMD")).expect("found");
        assert!(hit.starts_with(&bin));
        assert!(which_in("tool", &path, Some(".EXE;.CMD")).is_none(), "a directory is not a program");
        assert!(which_in("absent", &path, None).is_none());
    }

    #[test]
    fn wt_opens_the_first_directory_in_the_window_and_the_others_in_tabs() {
        let a = PathBuf::from("C:\\work\\web");
        let b = PathBuf::from("C:\\work\\api");
        let one: Vec<String> = wt_args(std::slice::from_ref(&a)).iter().map(|s| s.to_string_lossy().into_owned()).collect();
        assert_eq!(one, ["-d", "C:\\work\\web"]);
        let two: Vec<String> = wt_args(&[a, b]).iter().map(|s| s.to_string_lossy().into_owned()).collect();
        assert_eq!(two, ["-d", "C:\\work\\web", ";", "new-tab", "-d", "C:\\work\\api"]);
    }

    #[test]
    fn only_web_addresses_are_opened_as_one() {
        assert!(is_web_address("http://localhost:3000/a?b=c&d") && is_web_address("HTTPS://x.dev") && is_web_address("mailto:a@example.com"));
        for bad in ["file:///C:/x.exe", "C:\\x.exe", "calc.exe", "ms-settings:", "", "javascript:1"] {
            assert!(!is_web_address(bad), "{bad}");
        }
    }

    #[test]
    fn goto_arg_has_line_and_optional_column() {
        let f = Path::new("a.ts");
        assert_eq!(goto_arg(f, 12, None), "a.ts:12");
        assert_eq!(goto_arg(f, 12, Some(5)), "a.ts:12:5");
    }

    #[test]
    fn missing_paths_are_refused_before_anything_is_started() {
        assert!(open_in_terminal(&[]).is_err());
        assert!(open_in_vscode(&["Z:\\definitely\\not\\here".into()]).unwrap_err().contains("不存在"));
        assert!(open_in_explorer(&["Z:\\definitely\\not\\here".into()]).is_err());
        assert!(open_file_at("Z:\\nope.ts", 3, None).unwrap_err().contains("找不到文件"));
    }
}
