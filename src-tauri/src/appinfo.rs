//! The 「关于」 and 「数据」 sections of the settings: what this build is, where its data lives, and starting at login
//! (the `Run` key of the current user; Windows only).

use serde::Serialize;
use std::path::Path;

/// Name of the value under the `Run` key.
pub const RUN_VALUE: &str = "Kovra";
/// The `Run` key of the current user.
pub const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
/// The argument a login start passes: open hidden in the tray.
pub const HIDDEN_ARG: &str = "--hidden";

#[derive(Debug, Clone, Serialize)]
pub struct AppInfo {
    pub version: String,
    /// `true` for a debug build (the dev app): starting at login then registers this build
    pub debug_build: bool,
    pub exe: String,
    pub data_dir: String,
    pub projects_dir: String,
    pub logs_dir: String,
    pub settings_file: String,
    /// e.g. "Windows 10.0.19045 (x86_64)"
    pub os: String,
    /// WebView2 version, when it can be read
    pub webview: Option<String>,
}

pub fn app_info(version: &str, home: &Path) -> AppInfo {
    let exe = std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    AppInfo {
        version: version.to_string(),
        debug_build: cfg!(debug_assertions),
        exe,
        data_dir: home.to_string_lossy().into_owned(),
        projects_dir: home.join("projects").to_string_lossy().into_owned(),
        logs_dir: home.join("logs").to_string_lossy().into_owned(),
        settings_file: home.join("settings.json").to_string_lossy().into_owned(),
        os: os_line(),
        webview: tauri::webview_version().ok(),
    }
}

#[cfg(windows)]
const WINDOWS_KEY: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion";

/// The build number of Windows (19045, 26100, ...); `None` elsewhere. The terminals need it: how ConPTY wraps and repaints depends on it.
#[cfg(windows)]
pub fn windows_build() -> Option<u32> {
    reg::read_string(reg::HKLM, WINDOWS_KEY, "CurrentBuild").ok().flatten()?.trim().parse().ok()
}

#[cfg(not(windows))]
pub fn windows_build() -> Option<u32> {
    None
}

#[cfg(windows)]
fn os_line() -> String {
    let build = windows_build();
    let ubr = reg::read_dword(reg::HKLM, WINDOWS_KEY, "UBR").ok().flatten();
    let name = match build {
        Some(b) if b >= 22000 => "Windows 11",
        Some(_) => "Windows 10",
        None => "Windows",
    };
    match (build, ubr) {
        (Some(b), Some(u)) => trf!("{name}（版本 {b}.{u}，{}）", "{name} (build {b}.{u}, {})", std::env::consts::ARCH),
        (Some(b), None) => trf!("{name}（版本 {b}，{}）", "{name} (build {b}, {})", std::env::consts::ARCH),
        _ => trf!("{name}（{}）", "{name} ({})", std::env::consts::ARCH),
    }
}

#[cfg(target_os = "macos")]
fn os_line() -> String {
    let v = objc2_foundation::NSProcessInfo::processInfo().operatingSystemVersion();
    let ver = if v.patchVersion > 0 { format!("{}.{}.{}", v.majorVersion, v.minorVersion, v.patchVersion) } else { format!("{}.{}", v.majorVersion, v.minorVersion) };
    let arch = if std::env::consts::ARCH == "aarch64" { "Apple silicon" } else { "Intel" };
    trf!("macOS {ver}（{arch}）", "macOS {ver} ({arch})")
}

#[cfg(not(any(windows, target_os = "macos")))]
fn os_line() -> String {
    trf!("{}（{}）", "{} ({})", std::env::consts::OS, std::env::consts::ARCH)
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Autostart {
    /// starting at login is possible on this system
    pub supported: bool,
    /// the `Run` value exists
    pub enabled: bool,
    /// it starts hidden in the tray
    pub hidden: bool,
    /// the value points at another program (another copy of Kovra); turning it on again points it here
    pub other_exe: Option<String>,
}

/// The command line put in the `Run` value.
pub fn command_line(exe: &str, hidden: bool) -> String {
    if hidden {
        format!("\"{exe}\" {HIDDEN_ARG}")
    } else {
        format!("\"{exe}\"")
    }
}

/// Read a `Run` value back: (program, hidden).
pub fn parse_command_line(v: &str) -> (String, bool) {
    let v = v.trim();
    let (exe, rest) = match v.strip_prefix('"') {
        Some(r) => match r.find('"') {
            Some(i) => (r[..i].to_string(), &r[i + 1..]),
            None => (r.to_string(), ""),
        },
        None => match v.find(' ') {
            Some(i) => (v[..i].to_string(), &v[i..]),
            None => (v.to_string(), ""),
        },
    };
    (exe, rest.split_whitespace().any(|a| a == HIDDEN_ARG))
}

#[cfg_attr(not(windows), allow(dead_code))]
fn same_path(a: &str, b: &str) -> bool {
    a.replace('/', "\\").eq_ignore_ascii_case(&b.replace('/', "\\"))
}

/// The state of starting at login, read from `key` (the real `Run` key, or a scratch key in tests).
#[cfg(windows)]
pub fn autostart_at(key: &str, exe: &str) -> Result<Autostart, String> {
    let v = reg::read_string(reg::HKCU, key, RUN_VALUE)?;
    Ok(match v {
        None => Autostart { supported: true, enabled: false, hidden: false, other_exe: None },
        Some(v) => {
            let (prog, hidden) = parse_command_line(&v);
            let other = (!same_path(&prog, exe)).then_some(prog);
            Autostart { supported: true, enabled: true, hidden, other_exe: other }
        }
    })
}

#[cfg(windows)]
pub fn set_autostart_at(key: &str, exe: &str, enabled: bool, hidden: bool) -> Result<Autostart, String> {
    if enabled {
        reg::write_string(reg::HKCU, key, RUN_VALUE, &command_line(exe, hidden))?;
    } else {
        reg::delete_value(reg::HKCU, key, RUN_VALUE)?;
    }
    autostart_at(key, exe)
}

/// macOS: a LaunchAgent of the user (`~/Library/LaunchAgents/dev.kovra.app.plist`, `RunAtLoad`), read by launchd at the
/// next login. `key` is [`RUN_KEY`] for the real one, or the path of a scratch plist in tests. Never loaded here: loading it
/// would start a second Kovra right away.
#[cfg(target_os = "macos")]
mod launch_agent {
    use std::path::PathBuf;

    pub const LABEL: &str = "dev.kovra.app";

    pub fn path(key: &str) -> PathBuf {
        if key == super::RUN_KEY {
            let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
            home.join("Library").join("LaunchAgents").join(format!("{LABEL}.plist"))
        } else {
            PathBuf::from(key)
        }
    }

    fn esc(s: &str) -> String {
        s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
    }

    pub fn plist(exe: &str, hidden: bool) -> String {
        let mut args = format!("    <string>{}</string>\n", esc(exe));
        if hidden {
            args.push_str(&format!("    <string>{}</string>\n", super::HIDDEN_ARG));
        }
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key>\n  <string>{LABEL}</string>\n  <key>ProgramArguments</key>\n  <array>\n{args}  </array>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>ProcessType</key>\n  <string>Interactive</string>\n</dict>\n</plist>\n"
        )
    }

    /// (program, hidden) of a plist written by [`plist`].
    pub fn parse(text: &str) -> Option<(String, bool)> {
        let arr = text.split("<key>ProgramArguments</key>").nth(1)?.split("</array>").next()?;
        let args: Vec<String> = arr
            .split("<string>")
            .skip(1)
            .filter_map(|p| p.split("</string>").next())
            .map(|a| a.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&"))
            .collect();
        let exe = args.first()?.clone();
        Some((exe, args.iter().skip(1).any(|a| a == super::HIDDEN_ARG)))
    }
}

#[cfg(target_os = "macos")]
pub fn autostart_at(key: &str, exe: &str) -> Result<Autostart, String> {
    let p = launch_agent::path(key);
    let Ok(text) = std::fs::read_to_string(&p) else {
        return Ok(Autostart { supported: true, enabled: false, hidden: false, other_exe: None });
    };
    let Some((prog, hidden)) = launch_agent::parse(&text) else {
        return Ok(Autostart { supported: true, enabled: false, hidden: false, other_exe: None });
    };
    let other = (prog != exe).then_some(prog);
    Ok(Autostart { supported: true, enabled: true, hidden, other_exe: other })
}

#[cfg(target_os = "macos")]
pub fn set_autostart_at(key: &str, exe: &str, enabled: bool, hidden: bool) -> Result<Autostart, String> {
    let p = launch_agent::path(key);
    if enabled {
        if let Some(dir) = p.parent() {
            std::fs::create_dir_all(dir).map_err(|e| trf!("无法创建 {}：{e}", "Couldn't create {}: {e}", dir.display()))?;
        }
        std::fs::write(&p, launch_agent::plist(exe, hidden)).map_err(|e| trf!("无法写入 {}：{e}", "Couldn't write {}: {e}", p.display()))?;
    } else if p.exists() {
        std::fs::remove_file(&p).map_err(|e| trf!("无法删除 {}：{e}", "Couldn't remove {}: {e}", p.display()))?;
    }
    autostart_at(key, exe)
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn autostart_at(_key: &str, _exe: &str) -> Result<Autostart, String> {
    Ok(Autostart { supported: false, enabled: false, hidden: false, other_exe: None })
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn set_autostart_at(_key: &str, _exe: &str, _enabled: bool, _hidden: bool) -> Result<Autostart, String> {
    Err(tr!("这个系统上暂不支持开机自启", "Starting at login isn't supported on this system yet").into())
}

#[cfg(all(test, target_os = "macos"))]
mod mac_tests {
    use super::*;

    #[test]
    fn the_launch_agent_is_written_read_back_and_removed() {
        let dir = tempfile::tempdir().unwrap();
        let key = dir.path().join("LaunchAgents").join("x.plist");
        let key = key.to_str().unwrap();
        let exe = "/Applications/Kovra & Co.app/Contents/MacOS/kovra";
        assert!(!autostart_at(key, exe).unwrap().enabled);
        let a = set_autostart_at(key, exe, true, true).unwrap();
        assert_eq!(a, Autostart { supported: true, enabled: true, hidden: true, other_exe: None });
        let b = autostart_at(key, "/Applications/Other.app/Contents/MacOS/kovra").unwrap();
        assert_eq!(b.other_exe.as_deref(), Some(exe));
        assert!(!set_autostart_at(key, exe, true, false).unwrap().hidden);
        assert!(!set_autostart_at(key, exe, false, false).unwrap().enabled);
        assert!(!std::path::Path::new(key).exists());
    }
}

/// Started by the login entry with the hidden flag.
pub fn started_hidden() -> bool {
    std::env::args().skip(1).any(|a| a == HIDDEN_ARG)
}

#[cfg(windows)]
pub mod reg {
    //! The few registry calls the settings need (string and DWORD values).
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_QUERY_VALUE,
        KEY_SET_VALUE, REG_DWORD, REG_EXPAND_SZ, REG_OPTION_NON_VOLATILE, REG_SZ,
    };

    /// The root key (kept as an enum so no raw handle crosses the public functions).
    #[derive(Clone, Copy)]
    pub enum Root {
        CurrentUser,
        LocalMachine,
    }
    pub const HKCU: Root = Root::CurrentUser;
    pub const HKLM: Root = Root::LocalMachine;

    fn handle(r: Root) -> HKEY {
        match r {
            Root::CurrentUser => HKEY_CURRENT_USER,
            Root::LocalMachine => HKEY_LOCAL_MACHINE,
        }
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    struct Key(HKEY);
    impl Drop for Key {
        fn drop(&mut self) {
            unsafe { RegCloseKey(self.0) };
        }
    }

    fn open(root: Root, path: &str, access: u32) -> Result<Option<Key>, String> {
        let mut h: HKEY = std::ptr::null_mut();
        let r = unsafe { RegOpenKeyExW(handle(root), wide(path).as_ptr(), 0, access, &mut h) };
        match r {
            ERROR_SUCCESS => Ok(Some(Key(h))),
            ERROR_FILE_NOT_FOUND => Ok(None),
            e => Err(trf!("读取注册表失败（{path}，错误 {e}）", "Couldn't read the registry ({path}, error {e})")),
        }
    }

    fn query(root: Root, path: &str, name: &str) -> Result<Option<(u32, Vec<u8>)>, String> {
        let Some(k) = open(root, path, KEY_QUERY_VALUE)? else { return Ok(None) };
        let n = wide(name);
        let mut kind = 0u32;
        let mut len = 0u32;
        let r = unsafe { RegQueryValueExW(k.0, n.as_ptr(), std::ptr::null(), &mut kind, std::ptr::null_mut(), &mut len) };
        if r == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if r != ERROR_SUCCESS {
            return Err(trf!("读取注册表失败（{name}，错误 {r}）", "Couldn't read the registry ({name}, error {r})"));
        }
        let mut buf = vec![0u8; len as usize];
        let r = unsafe { RegQueryValueExW(k.0, n.as_ptr(), std::ptr::null(), &mut kind, buf.as_mut_ptr(), &mut len) };
        if r != ERROR_SUCCESS {
            return Err(trf!("读取注册表失败（{name}，错误 {r}）", "Couldn't read the registry ({name}, error {r})"));
        }
        buf.truncate(len as usize);
        Ok(Some((kind, buf)))
    }

    pub fn read_string(root: Root, path: &str, name: &str) -> Result<Option<String>, String> {
        Ok(match query(root, path, name)? {
            Some((kind, buf)) if kind == REG_SZ || kind == REG_EXPAND_SZ => {
                let w: Vec<u16> = buf.as_chunks::<2>().0.iter().map(|c| u16::from_le_bytes(*c)).collect();
                let end = w.iter().position(|&c| c == 0).unwrap_or(w.len());
                Some(String::from_utf16_lossy(&w[..end]))
            }
            _ => None,
        })
    }

    pub fn read_dword(root: Root, path: &str, name: &str) -> Result<Option<u32>, String> {
        Ok(match query(root, path, name)? {
            Some((kind, buf)) if kind == REG_DWORD && buf.len() >= 4 => Some(u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]])),
            _ => None,
        })
    }

    pub fn write_string(root: Root, path: &str, name: &str, value: &str) -> Result<(), String> {
        let mut h: HKEY = std::ptr::null_mut();
        let r = unsafe {
            RegCreateKeyExW(handle(root), wide(path).as_ptr(), 0, std::ptr::null(), REG_OPTION_NON_VOLATILE, KEY_SET_VALUE, std::ptr::null(), &mut h, std::ptr::null_mut())
        };
        if r != ERROR_SUCCESS {
            return Err(trf!("写入注册表失败（{path}，错误 {r}）", "Couldn't write the registry ({path}, error {r})"));
        }
        let k = Key(h);
        let data = wide(value);
        let r = unsafe { RegSetValueExW(k.0, wide(name).as_ptr(), 0, REG_SZ, data.as_ptr().cast(), (data.len() * 2) as u32) };
        if r != ERROR_SUCCESS {
            return Err(trf!("写入注册表失败（{name}，错误 {r}）", "Couldn't write the registry ({name}, error {r})"));
        }
        Ok(())
    }

    pub fn delete_value(root: Root, path: &str, name: &str) -> Result<(), String> {
        let Some(k) = open(root, path, KEY_SET_VALUE)? else { return Ok(()) };
        match unsafe { RegDeleteValueW(k.0, wide(name).as_ptr()) } {
            ERROR_SUCCESS | ERROR_FILE_NOT_FOUND => Ok(()),
            e => Err(trf!("删除注册表值失败（{name}，错误 {e}）", "Couldn't delete the registry value ({name}, error {e})")),
        }
    }

    /// Remove a whole key under HKCU (tests clean their scratch key with it).
    #[cfg(test)]
    pub fn delete_tree(path: &str) {
        unsafe { windows_sys::Win32::System::Registry::RegDeleteTreeW(HKEY_CURRENT_USER, wide(path).as_ptr()) };
        let _ = unsafe { windows_sys::Win32::System::Registry::RegDeleteKeyW(HKEY_CURRENT_USER, wide(path).as_ptr()) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_command_line_round_trips() {
        let exe = r"C:\Program Files\Kovra\kovra.exe";
        assert_eq!(command_line(exe, false), "\"C:\\Program Files\\Kovra\\kovra.exe\"");
        assert_eq!(parse_command_line(&command_line(exe, false)), (exe.to_string(), false));
        assert_eq!(parse_command_line(&command_line(exe, true)), (exe.to_string(), true));
        assert_eq!(parse_command_line(r"C:\t\kovra.exe --hidden"), (r"C:\t\kovra.exe".to_string(), true));
        assert_eq!(parse_command_line("\"C:\\t\\kovra.exe"), (r"C:\t\kovra.exe".to_string(), false));
    }

    #[test]
    fn the_windows_build_is_known_on_windows_only() {
        let b = windows_build();
        assert_eq!(b.is_some(), cfg!(windows));
        if let Some(b) = b {
            assert!(b >= 10240, "Windows 10 or later: {b}");
            assert!(os_line().contains(&b.to_string()));
        }
    }

    #[test]
    fn app_info_names_the_data_folders() {
        let d = tempfile::tempdir().unwrap();
        let i = app_info("9.9.9", d.path());
        assert_eq!(i.version, "9.9.9");
        assert!(i.projects_dir.ends_with("projects") && i.logs_dir.ends_with("logs") && i.settings_file.ends_with("settings.json"));
        assert!(!i.os.is_empty());
    }

    /// Works on a scratch key under HKCU, never on the real `Run` key.
    #[cfg(windows)]
    #[test]
    fn autostart_is_written_read_and_removed() {
        let key = format!(r"Software\KovraTest\autostart-{}", std::process::id());
        let exe = r"C:\x\kovra.exe";
        let off = autostart_at(&key, exe).unwrap();
        assert!(off.supported && !off.enabled);
        let on = set_autostart_at(&key, exe, true, true).unwrap();
        assert!(on.enabled && on.hidden && on.other_exe.is_none());
        let shown = set_autostart_at(&key, exe, true, false).unwrap();
        assert!(shown.enabled && !shown.hidden);
        let other = autostart_at(&key, r"C:\y\kovra.exe").unwrap();
        assert_eq!(other.other_exe.as_deref(), Some(exe), "a value for another copy is reported, not taken as ours");
        let gone = set_autostart_at(&key, exe, false, false).unwrap();
        assert!(!gone.enabled);
        reg::delete_tree(r"Software\KovraTest");
    }
}
