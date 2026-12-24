//! Commands that need the app handle: opening config files, close handling.

use crate::commands::{AppState, CmdResult};
use crate::model::CloseBehavior;
use crate::shellops;
use tauri::{AppHandle, Emitter, Manager, State};

/// Path of the project definition file.
#[tauri::command]
pub fn project_file_path(state: State<'_, AppState>, project_id: String) -> CmdResult<String> {
    Ok(state.store.project_path(&project_id)?.to_string_lossy().into_owned())
}

/// Open a file or an address with the program the system has for it. The program is the user's: it stays when Kovra ends.
async fn open_default(app: AppHandle, target: String) -> CmdResult<()> {
    #[cfg(windows)]
    {
        let _ = app;
        tauri::async_runtime::spawn_blocking(move || shellops::open_default(&target)).await.map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        use tauri_plugin_opener::OpenerExt;
        let r = if shellops::is_web_address(&target) { app.opener().open_url(&target, None::<&str>) } else { app.opener().open_path(&target, None::<&str>) };
        r.map_err(|e| e.to_string())
    }
}

/// Open an address (a service's page, a link in a terminal) in the browser.
#[tauri::command]
pub async fn open_url(app: AppHandle, url: String) -> CmdResult<()> {
    if !shellops::is_web_address(&url) {
        return Err(trf!("不能打开这个地址：{url}", "This address can't be opened: {url}"));
    }
    open_default(app, url.clone()).await.map_err(|e| trf!("无法打开 {url}：{e}", "Couldn't open {url}: {e}"))
}

/// Open the project file (or a repo's `.kovra.yaml`) with the system default program.
#[tauri::command]
pub async fn open_config(app: AppHandle, state: State<'_, AppState>, project_id: String, repo: Option<String>) -> CmdResult<String> {
    let path = match repo {
        None => state.store.project_path(&project_id)?,
        Some(name) => {
            let p = state.store.get_project(&project_id)?;
            let r = p
                .repos
                .iter()
                .find(|r| r.name == name)
                .ok_or_else(|| trf!("仓库 {name} 不存在", "Repository {name} does not exist"))?;
            let f = std::path::Path::new(&r.path).join(".kovra.yaml");
            if !f.is_file() {
                return Err(trf!("仓库 {name} 里没有 .kovra.yaml（路径：{}）", "Repository {name} has no .kovra.yaml (path: {})", f.display()));
            }
            f
        }
    };
    if !path.is_file() {
        return Err(trf!("文件不存在：{}", "File does not exist: {}", path.display()));
    }
    let s = path.to_string_lossy().into_owned();
    open_default(app, s.clone()).await.map_err(|e| trf!("无法打开 {s}：{e}", "Couldn't open {s}: {e}"))?;
    Ok(s)
}

/// The user wants to quit: with unsaved work in the window that is asked about there (its answer is `close_choice`), else `quit_gracefully`.
pub fn quit_requested(app: &AppHandle) {
    if crate::commands::has_unsaved() && app.get_webview_window("main").is_some() {
        show_main_window(app);
        let _ = app.emit("quit-requested", ());
    } else {
        quit_gracefully(app);
    }
}

/// Stop every service, then exit (shared by the close button, the tray menu and `close_choice`).
pub fn quit_gracefully(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(state) = app.try_state::<AppState>() {
            let _ = state.supervisor.stop_all().await;
            state.supervisor.kill_all_now();
        }
        app.exit(0);
    });
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// Answer of the close confirmation dialog: `stop_and_exit` or `minimize_to_tray`.
#[tauri::command]
pub fn close_choice(app: AppHandle, state: State<'_, AppState>, choice: String, remember: bool) -> CmdResult<()> {
    let behavior = match choice.as_str() {
        "stop_and_exit" => CloseBehavior::StopAndExit,
        "minimize_to_tray" => CloseBehavior::MinimizeToTray,
        other => return Err(trf!("未知的选择：{other}", "Unknown choice: {other}")),
    };
    if remember {
        let mut s = state.store.load_settings()?;
        s.close_behavior = behavior;
        state.store.save_settings(&s)?;
    }
    match behavior {
        CloseBehavior::MinimizeToTray => {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.hide();
            }
        }
        _ => quit_gracefully(&app),
    }
    Ok(())
}

/// What this machine can open things with (the context menus hide what is missing).
#[tauri::command]
pub fn tools_info() -> shellops::Tools {
    shellops::tools()
}

/// Open directories in `explorer`, `vscode` or `terminal`. Returns what was really used (`wt` / `powershell` / ...).
#[tauri::command]
pub fn open_in(kind: String, paths: Vec<String>) -> CmdResult<String> {
    let used = match kind.as_str() {
        "explorer" => shellops::open_in_explorer(&paths)?,
        "vscode" => shellops::open_in_vscode(&paths)?,
        "terminal" => shellops::open_in_terminal(&paths)?,
        other => return Err(trf!("未知的打开方式：{other}", "Unknown way to open: {other}")),
    };
    Ok(used.to_string())
}

/// A `file:line` from a log: VS Code at that line, else the file manager. Returns `vscode` or `explorer`.
#[tauri::command]
pub fn open_file_at(path: String, line: u32, col: Option<u32>) -> CmdResult<String> {
    shellops::open_file_at(&path, line, col).map(str::to_string)
}


/// Alt+Space: the system menu (restore, move, size, minimise, maximise, close) of the window. The window has no native frame (
/// custom title bar), so Windows does not open it by itself: it is the one of the window, shown at the top left, and the chosen command is
/// sent back as `WM_SYSCOMMAND` exactly like the native title bar does.
#[tauri::command]
pub fn show_system_menu(window: tauri::WebviewWindow) {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMenu, PostMessageW, TrackPopupMenu, TPM_LEFTALIGN, TPM_RETURNCMD, TPM_TOPALIGN, WM_SYSCOMMAND};
        let Ok(hwnd) = window.hwnd() else { return };
        let hwnd = hwnd.0 as HWND;
        let (x, y) = window.outer_position().map(|p| (p.x + 8, p.y + 32)).unwrap_or((0, 0));
        // SAFETY: plain Win32 calls on the window's own handle; the menu belongs to the window and is not freed here.
        unsafe {
            let menu = GetSystemMenu(hwnd, 0);
            if menu.is_null() {
                return;
            }
            let cmd = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_LEFTALIGN | TPM_TOPALIGN, x, y, 0, hwnd, std::ptr::null());
            if cmd != 0 {
                PostMessageW(hwnd, WM_SYSCOMMAND, cmd as usize, 0);
            }
        }
    }
    #[cfg(not(windows))]
    let _ = window;
}

// ---- macOS: the glass behind the page ----

/// What native glass the window has (all `false` outside macOS): the page draws the matching chrome.
#[tauri::command]
pub fn mac_glass_info() -> serde_json::Value {
    #[cfg(target_os = "macos")]
    {
        serde_json::to_value(crate::macos::glass_info()).unwrap_or_default()
    }
    #[cfg(not(target_os = "macos"))]
    serde_json::json!({ "vibrancy": false, "osMajor": 0 })
}

// ---- settings: 关于 / 数据 / 开机自启 ----

/// What this build is and where its data lives (the 「关于」 and 「数据」 sections of the settings).
#[tauri::command]
pub fn app_info(app: AppHandle, state: State<'_, AppState>) -> crate::appinfo::AppInfo {
    crate::appinfo::app_info(&app.package_info().version.to_string(), state.store.home())
}

fn this_exe() -> CmdResult<String> {
    std::env::current_exe().map(|p| p.to_string_lossy().into_owned()).map_err(|e| trf!("找不到程序本身的路径：{e}", "Couldn't find the program's own path: {e}"))
}

/// Whether Kovra starts at login (the `Run` key of the current user).
#[tauri::command]
pub fn get_autostart() -> CmdResult<crate::appinfo::Autostart> {
    crate::appinfo::autostart_at(crate::appinfo::RUN_KEY, &this_exe()?)
}

/// Turn starting at login on (pointing at this program; `hidden`: open in the tray) or off.
#[tauri::command]
pub fn set_autostart(enabled: bool, hidden: bool) -> CmdResult<crate::appinfo::Autostart> {
    crate::appinfo::set_autostart_at(crate::appinfo::RUN_KEY, &this_exe()?, enabled, hidden)
}

// ---- settings: AI 工具 ----

/// The `kovra` command line and the local API, as the 「AI 工具」 section of the settings shows them.
#[derive(serde::Serialize)]
pub struct CliInfo {
    /// The installed `kovra` (non-empty file at `<resource_dir>/bin/kovra.exe`); `None` in a dev build and on macOS for now.
    path: Option<String>,
    /// Its folder is in the user's PATH (Windows: `HKCU\Environment` `Path`, compared case-insensitively, ignoring a trailing `\`).
    on_path: bool,
    /// The local API's port while it runs.
    api_port: Option<u16>,
}

/// Where the `kovra` command line is, whether a new terminal finds it, and the local API's port.
#[tauri::command]
pub fn cli_info(app: AppHandle) -> CliInfo {
    let api_port = app.try_state::<crate::agentapi::ApiServer>().map(|api| api.port());
    #[cfg(windows)]
    {
        let exe = installed_cli(&app);
        let on_path = exe.as_ref().and_then(|p| std::path::Path::new(p).parent().map(|d| d.to_string_lossy().into_owned())).is_some_and(|dir| {
            let user_path = crate::appinfo::reg::read_string(crate::appinfo::reg::HKCU, "Environment", "Path").ok().flatten().unwrap_or_default();
            path_has_dir(&user_path, &dir, &|name| std::env::var(name).ok())
        });
        CliInfo { path: exe, on_path, api_port }
    }
    #[cfg(not(windows))]
    CliInfo { path: None, on_path: false, api_port }
}

/// The installed `kovra.exe`, as a plain path (the dev build carries an empty placeholder in its place: none).
#[cfg(windows)]
fn installed_cli(app: &AppHandle) -> Option<String> {
    let exe = app.path().resource_dir().ok()?.join("bin").join("kovra.exe");
    std::fs::metadata(&exe).ok().filter(|m| m.is_file() && m.len() > 0)?;
    Some(plain_path(&exe.to_string_lossy()))
}

/// Put the folder of the installed `kovra` on the user's Path (what the installer does): `kovra __path add`, which keeps
/// every other entry as it is. For an install whose entry was removed by hand.
#[tauri::command]
pub async fn cli_add_to_path(app: AppHandle) -> Result<CliInfo, String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let exe = installed_cli(&app).ok_or_else(|| tr!("这个版本没有附带命令行", "This build has no command line").to_string())?;
        let out = tauri::async_runtime::spawn_blocking(move || std::process::Command::new(&exe).args(["__path", "add"]).creation_flags(CREATE_NO_WINDOW).output())
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| trf!("没能运行 kovra：{e}", "Couldn't run kovra: {e}"))?;
        if !out.status.success() {
            let why = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(trf!("没能加入 PATH：{why}", "Couldn't add it to the PATH: {why}"));
        }
        Ok(cli_info(app))
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err(tr!("只在 Windows 上可用", "Only on Windows").to_string())
    }
}

/// `\\?\C:\x` → `C:\x`, `\\?\UNC\srv\x` → `\\srv\x`: Tauri's resource folder is canonicalised to the verbatim form, which
/// neither a Path entry nor a person writes.
#[cfg_attr(not(windows), allow(dead_code))]
fn plain_path(p: &str) -> String {
    if let Some(rest) = p.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else {
        p.strip_prefix(r"\\?\").unwrap_or(p).to_string()
    }
}

/// Whether the `;`-separated `path_var` lists `dir`: case-insensitive, `%VAR%` expanded (the user Path is REG_EXPAND_SZ),
/// the verbatim prefix, a trailing `\` or `/` and surrounding quotes and spaces ignored.
#[cfg_attr(not(windows), allow(dead_code))]
fn path_has_dir(path_var: &str, dir: &str, var: &dyn Fn(&str) -> Option<String>) -> bool {
    let expand = |s: &str| -> String {
        let mut out = String::new();
        let mut rest = s;
        while let Some(i) = rest.find('%') {
            let after = &rest[i + 1..];
            match after.find('%').map(|j| (&after[..j], j)) {
                Some((name, j)) if !name.is_empty() => {
                    out.push_str(&rest[..i]);
                    out.push_str(&var(name).unwrap_or_else(|| format!("%{name}%")));
                    rest = &after[j + 1..];
                }
                _ => break,
            }
        }
        out.push_str(rest);
        out
    };
    let norm = |s: &str| plain_path(&expand(s.trim().trim_matches('"').trim())).trim_end_matches(['\\', '/']).to_lowercase();
    let want = norm(dir);
    !want.is_empty() && path_var.split(';').any(|e| norm(e) == want)
}

#[cfg(test)]
mod tests {
    use super::{path_has_dir, plain_path};

    fn has(path_var: &str, dir: &str) -> bool {
        path_has_dir(path_var, dir, &|name| (name == "LOCALAPPDATA").then(|| r"C:\Users\me\AppData\Local".to_string()))
    }

    #[test]
    fn a_path_entry_matches_whatever_its_case_and_trailing_slash() {
        let dir = r"C:\Users\me\AppData\Local\Kovra\bin";
        assert!(has(r"C:\Windows;C:\Users\me\AppData\Local\Kovra\bin", dir));
        assert!(has(r"c:\users\ME\appdata\local\kovra\BIN\;C:\Windows", dir));
        assert!(has(r#"C:\Windows; "C:\Users\me\AppData\Local\Kovra\bin" ;"#, dir));
        assert!(has(r"C:\Windows", &format!(r"{}\", r"C:\Windows")));
    }

    #[test]
    fn other_folders_and_empty_entries_do_not_match() {
        let dir = r"C:\Users\me\AppData\Local\Kovra\bin";
        assert!(!has("", dir));
        assert!(!has(r"C:\Users\me\AppData\Local\Kovra;C:\Windows", dir));
        assert!(!has(r"C:\Users\me\AppData\Local\Kovra\bin2", dir));
        assert!(!has(r"C:\Users\me\AppData\Local\Kovra\bin\sub", dir));
        assert!(!has(";;", ""));
    }

    #[test]
    fn the_verbatim_form_of_the_install_folder_still_matches() {
        // Tauri's resource folder comes as \\?\C:\...: the real 1.2.0 install said 「不在 PATH 中」 because of it
        assert!(has(r"C:\Windows;C:\Users\me\AppData\Local\Kovra\bin", r"\\?\C:\Users\me\AppData\Local\Kovra\bin"));
        assert_eq!(plain_path(r"\\?\C:\Users\me\AppData\Local\Kovra\bin\kovra.exe"), r"C:\Users\me\AppData\Local\Kovra\bin\kovra.exe");
        assert_eq!(plain_path(r"\\?\UNC\srv\share\kovra.exe"), r"\\srv\share\kovra.exe");
        assert_eq!(plain_path(r"C:\x"), r"C:\x");
    }

    #[test]
    fn variables_in_path_entries_are_expanded() {
        let dir = r"C:\Users\me\AppData\Local\Kovra\bin";
        assert!(has(r"C:\Windows;%LOCALAPPDATA%\Kovra\bin", dir));
        assert!(!has(r"%NOPE%\Kovra\bin", dir));
        assert!(!has(r"100%;C:\Windows", dir));
    }
}
