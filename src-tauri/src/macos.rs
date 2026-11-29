//! The macOS window: what makes Kovra look and behave like a Mac app rather than the Windows build in another frame.
//!
//! - **Glass.** The webview is transparent (`tauri.macos.conf.json`: `transparent` + `macOSPrivateApi`). Behind it sits an
//!   `NSVisualEffectView` the size of the window (behind-window blending: the desktop shows through, blurred), and on macOS 26
//!   and later an `NSGlassEffectView` (Liquid Glass) exactly under the sidebar. The page tells where the sidebar is
//!   ([`set_glass`], called on every change of its box); the glass view keeps its left / top / bottom margins while the window is
//!   resized, so a live resize never shows it lagging behind. Older systems get no glass view: the page then draws the
//!   sidebar pane itself over the vibrancy (`glass_info().liquid == false`).
//! - **The menu bar.** A Mac app owns the menu bar: the Kovra / File / Edit / View / Environment / Window / Help menus in the
//!   interface language. Items with a shortcut are sent to the page as that key press (event `menu`), so a menu item and
//!   its key go through the very same code; the Edit menu is the system's, which is what makes ⌘C / ⌘V / ⌘A work in fields.
//! - **Quitting** (⌘Q, the Dock's 「退出」) stops the services first, like the tray's 「退出」.

use serde::Serialize;
use std::cell::RefCell;
use tauri::menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, WebviewWindow};

use objc2::rc::Retained;
use objc2::MainThreadMarker;
use objc2_app_kit::{
    NSAppKitVersionNumber, NSAutoresizingMaskOptions, NSGlassEffectView, NSGlassEffectViewStyle, NSView, NSVisualEffectBlendingMode,
    NSVisualEffectMaterial, NSVisualEffectState, NSVisualEffectView, NSWindowOrderingMode,
};
use objc2_foundation::{NSPoint, NSRect, NSSize};

/// `NSAppKitVersionNumber` of macOS 26.0, the first with `NSGlassEffectView`.
const APPKIT_26: f64 = 2685.0;

struct Views {
    backdrop: Retained<NSVisualEffectView>,
    glass: Option<Retained<NSGlassEffectView>>,
}

thread_local! {
    // AppKit views live on the main thread; every access below runs there.
    static VIEWS: RefCell<Option<Views>> = const { RefCell::new(None) };
}

/// What the page needs to know to draw the right chrome.
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GlassInfo {
    /// The window has the native backdrop (vibrancy) behind the page.
    pub vibrancy: bool,
    /// Liquid Glass (macOS 26+) is drawn under the sidebar: the page leaves that pane transparent.
    pub liquid: bool,
    /// macOS major version (14, 15, 26, ...).
    pub os_major: u32,
}

fn liquid_supported() -> bool {
    // SAFETY: a plain read of an AppKit constant.
    unsafe { NSAppKitVersionNumber >= APPKIT_26 }
}

fn os_major() -> u32 {
    let v = objc2_foundation::NSProcessInfo::processInfo().operatingSystemVersion();
    v.majorVersion as u32
}

/// Put the backdrop (and, where there is Liquid Glass, the sidebar's glass) behind the webview. Called once, at start.
pub fn install(window: &WebviewWindow) {
    let Ok(ptr) = window.ns_view() else { return };
    let ptr = ptr as usize;
    let _ = window.run_on_main_thread(move || {
        let Some(mtm) = MainThreadMarker::new() else { return };
        // SAFETY: tauri hands out the window's content view, alive for as long as the window.
        let content: &NSView = unsafe { &*(ptr as *const NSView) };
        let bounds = content.bounds();
        let fill = NSAutoresizingMaskOptions::ViewWidthSizable | NSAutoresizingMaskOptions::ViewHeightSizable;

        let backdrop = NSVisualEffectView::initWithFrame(mtm.alloc(), bounds);
        backdrop.setMaterial(NSVisualEffectMaterial::Sidebar);
        backdrop.setBlendingMode(NSVisualEffectBlendingMode::BehindWindow);
        backdrop.setState(NSVisualEffectState::FollowsWindowActiveState);
        backdrop.setAutoresizingMask(fill);
        content.addSubview_positioned_relativeTo(&backdrop, NSWindowOrderingMode::Below, None);

        let glass = liquid_supported().then(|| {
            let g = NSGlassEffectView::initWithFrame(mtm.alloc(), NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(0.0, 0.0)));
            g.setStyle(NSGlassEffectViewStyle::Regular);
            g.setCornerRadius(18.0);
            g.setHidden(true);
            content.addSubview_positioned_relativeTo(&g, NSWindowOrderingMode::Above, Some(&backdrop));
            g
        });
        VIEWS.with(|v| *v.borrow_mut() = Some(Views { backdrop, glass }));
    });
}

/// The sidebar's box in page pixels (= points: the page is never zoomed), or `None` while it is folded away.
#[derive(Debug, Clone, Copy, serde::Deserialize)]
pub struct GlassRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub radius: f64,
}

/// Move the sidebar's Liquid Glass under the sidebar's box (or hide it).
pub fn set_glass(window: &WebviewWindow, rect: Option<GlassRect>) {
    let _ = window.run_on_main_thread(move || {
        VIEWS.with(|v| {
            let v = v.borrow();
            let Some(glass) = v.as_ref().and_then(|v| v.glass.as_ref()) else { return };
            let Some(r) = rect.filter(|r| r.w > 0.0 && r.h > 0.0) else {
                glass.setHidden(true);
                return;
            };
            let Some(parent) = (unsafe { glass.superview() }) else { return };
            let height = parent.bounds().size.height;
            // AppKit's y axis points up unless the view says otherwise
            let y = if parent.isFlipped() { r.y } else { height - r.y - r.h };
            glass.setFrame(NSRect::new(NSPoint::new(r.x, y), NSSize::new(r.w, r.h)));
            glass.setCornerRadius(r.radius);
            // left, top and bottom margins stay; the height follows the window
            glass.setAutoresizingMask(NSAutoresizingMaskOptions::ViewHeightSizable | NSAutoresizingMaskOptions::ViewMaxXMargin);
            glass.setHidden(false);
        });
    });
}

pub fn glass_info() -> GlassInfo {
    GlassInfo { vibrancy: true, liquid: liquid_supported(), os_major: os_major() }
}

/// Make the backdrop drop out (a fully opaque window, e.g. while "Reduce transparency" makes the page draw its own fill).
pub fn set_backdrop_visible(window: &WebviewWindow, visible: bool) {
    let _ = window.run_on_main_thread(move || {
        VIEWS.with(|v| {
            if let Some(v) = v.borrow().as_ref() {
                v.backdrop.setHidden(!visible);
                if let Some(g) = &v.glass {
                    if !visible {
                        g.setHidden(true);
                    }
                }
            }
        });
    });
}

// ---------------------------------------------------------------------------------------------------------------------
// The environment
// ---------------------------------------------------------------------------------------------------------------------

/// An app started from the Finder, the Dock or at login gets launchd's bare PATH (`/usr/bin:/bin:/usr/sbin:/sbin`): no
/// Homebrew, no nvm, no `code`. Take the PATH the user's login shell builds (what Terminal would have), once, before
/// anything else runs. Started from a terminal (`npm run dev:app`) the PATH is already the user's and this changes
/// nothing that was there. Bounded: a shell that hangs in its startup files is given up on after 4 s.
pub fn import_login_path() {
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    let shell = std::env::var("SHELL").ok().filter(|s| s.starts_with('/')).unwrap_or_else(|| "/bin/zsh".into());
    const MARK: &str = "__KOVRA_PATH__";
    let Ok(mut child) = Command::new(&shell)
        .args(["-l", "-i", "-c", &format!("printf '{MARK}%s{MARK}' \"$PATH\"")])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .env("TERM", "dumb")
        .spawn()
    else {
        return;
    };
    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return;
            }
        }
    }
    let mut out = String::new();
    let _ = child.stdout.take().map(|mut o| o.read_to_string(&mut out));
    let Some(path) = out.split(MARK).nth(1).filter(|p| p.contains('/')) else { return };
    // the shell's PATH first, then whatever this process had that it lacks
    let mut parts: Vec<String> = path.split(':').filter(|p| !p.is_empty()).map(str::to_string).collect();
    for p in std::env::var("PATH").unwrap_or_default().split(':') {
        if !p.is_empty() && !parts.iter().any(|x| x == p) {
            parts.push(p.to_string());
        }
    }
    // SAFETY: called first thing in `run`, before any other thread exists.
    unsafe { std::env::set_var("PATH", parts.join(":")) };
}

// ---------------------------------------------------------------------------------------------------------------------
// The menu bar
// ---------------------------------------------------------------------------------------------------------------------

/// What a menu item sends to the page: a key press (`key` / `code` with ⌘ and maybe ⇧, the same path as typing it) or a
/// named action.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MenuAction {
    pub id: String,
    pub key: Option<String>,
    pub code: Option<String>,
    pub shift: bool,
}

/// (id, Chinese, English, accelerator, key, code, shift)
type Item = (&'static str, &'static str, &'static str, Option<&'static str>, Option<&'static str>, Option<&'static str>, bool);

const VIEW_ITEMS: &[Item] = &[
    ("palette", "命令面板…", "Command Palette…", Some("CmdOrCtrl+K"), Some("k"), Some("KeyK"), false),
    ("sidebar", "显示/隐藏侧栏", "Show/Hide Sidebar", Some("CmdOrCtrl+B"), Some("b"), Some("KeyB"), false),
];
const NAV_ITEMS: &[Item] = &[
    ("nav-processes", "进程", "Processes", None, None, None, false),
    ("nav-logs", "日志", "Logs", None, None, None, false),
    ("nav-external", "外部进程", "External Processes", None, None, None, false),
    ("nav-git", "Git", "Git", None, None, None, false),
];
const ENV_ITEMS: &[Item] = &[
    ("env-start", "启动全部服务", "Start All Services", Some("CmdOrCtrl+Shift+S"), Some("S"), Some("KeyS"), true),
    ("env-stop", "停止全部服务", "Stop All Services", Some("CmdOrCtrl+Shift+X"), Some("X"), Some("KeyX"), true),
    ("env-restart", "重启全部服务", "Restart All Services", Some("CmdOrCtrl+Shift+R"), Some("R"), Some("KeyR"), true),
];

fn all_items() -> impl Iterator<Item = &'static Item> {
    VIEW_ITEMS.iter().chain(NAV_ITEMS).chain(ENV_ITEMS).chain(EXTRA_ITEMS)
}

const EXTRA_ITEMS: &[Item] = &[
    ("settings", "设置…", "Settings…", Some("CmdOrCtrl+,"), Some(","), Some("Comma"), false),
    ("new-env", "新建环境…", "New Environment…", Some("CmdOrCtrl+N"), Some("n"), Some("KeyN"), false),
    ("add-project", "添加项目…", "Add Project…", None, None, None, false),
    ("about", "关于 Kovra", "About Kovra", None, None, None, false),
    ("updates", "检查更新…", "Check for Updates…", None, None, None, false),
    ("docs", "Kovra 文档", "Kovra Documentation", None, None, None, false),
    ("issue", "反馈问题…", "Report an Issue…", None, None, None, false),
];

fn label(i: &Item) -> &'static str {
    if crate::i18n::is_en() { i.2 } else { i.1 }
}

fn item(app: &AppHandle, id: &str) -> tauri::Result<MenuItem<tauri::Wry>> {
    let i = all_items().find(|i| i.0 == id).expect("menu item");
    MenuItem::with_id(app, i.0, label(i), true, i.3)
}

fn items(app: &AppHandle, list: &[Item]) -> tauri::Result<Vec<MenuItem<tauri::Wry>>> {
    list.iter().map(|i| MenuItem::with_id(app, i.0, label(i), true, i.3)).collect()
}

/// Build (or rebuild, after the language changed) the menu bar.
pub fn build_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let sep = || PredefinedMenuItem::separator(app);
    let tr = |zh: &'static str, en: &'static str| if crate::i18n::is_en() { en } else { zh };

    let quit = MenuItem::with_id(app, "app-quit", tr("退出 Kovra", "Quit Kovra"), true, Some("CmdOrCtrl+Q"))?;
    let app_menu = Submenu::with_items(
        app,
        "Kovra",
        true,
        &[
            &item(app, "about")?,
            &item(app, "updates")?,
            &sep()?,
            &item(app, "settings")?,
            &sep()?,
            &PredefinedMenuItem::services(app, Some(tr("服务", "Services")))?,
            &sep()?,
            &PredefinedMenuItem::hide(app, Some(tr("隐藏 Kovra", "Hide Kovra")))?,
            &PredefinedMenuItem::hide_others(app, Some(tr("隐藏其他", "Hide Others")))?,
            &PredefinedMenuItem::show_all(app, Some(tr("全部显示", "Show All")))?,
            &sep()?,
            &quit,
        ],
    )?;
    let file = Submenu::with_items(
        app,
        tr("文件", "File"),
        true,
        &[&item(app, "new-env")?, &item(app, "add-project")?, &sep()?, &PredefinedMenuItem::close_window(app, Some(tr("关闭窗口", "Close Window")))?],
    )?;
    let edit = Submenu::with_items(
        app,
        tr("编辑", "Edit"),
        true,
        &[
            &PredefinedMenuItem::undo(app, Some(tr("撤销", "Undo")))?,
            &PredefinedMenuItem::redo(app, Some(tr("重做", "Redo")))?,
            &sep()?,
            &PredefinedMenuItem::cut(app, Some(tr("剪切", "Cut")))?,
            &PredefinedMenuItem::copy(app, Some(tr("拷贝", "Copy")))?,
            &PredefinedMenuItem::paste(app, Some(tr("粘贴", "Paste")))?,
            &PredefinedMenuItem::select_all(app, Some(tr("全选", "Select All")))?,
        ],
    )?;
    let view_items = items(app, VIEW_ITEMS)?;
    let nav_items = items(app, NAV_ITEMS)?;
    let mut view_refs: Vec<&dyn IsMenuItem<tauri::Wry>> = vec![];
    view_items.iter().for_each(|i| view_refs.push(i));
    let s1 = sep()?;
    view_refs.push(&s1);
    nav_items.iter().for_each(|i| view_refs.push(i));
    let s2 = sep()?;
    view_refs.push(&s2);
    let fs = PredefinedMenuItem::fullscreen(app, Some(tr("进入全屏幕", "Enter Full Screen")))?;
    view_refs.push(&fs);
    let view = Submenu::with_items(app, tr("显示", "View"), true, &view_refs)?;

    let env_items = items(app, ENV_ITEMS)?;
    let env_refs: Vec<&dyn IsMenuItem<tauri::Wry>> = env_items.iter().map(|i| i as &dyn IsMenuItem<tauri::Wry>).collect();
    let env = Submenu::with_items(app, tr("环境", "Environment"), true, &env_refs)?;

    let window = Submenu::with_items(
        app,
        tr("窗口", "Window"),
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some(tr("最小化", "Minimize")))?,
            &PredefinedMenuItem::maximize(app, Some(tr("缩放", "Zoom")))?,
        ],
    )?;
    let help = Submenu::with_items(app, tr("帮助", "Help"), true, &[&item(app, "docs")?, &item(app, "issue")?])?;
    Menu::with_items(app, &[&app_menu, &file, &edit, &view, &env, &window, &help])
}

pub fn install_menu(app: &AppHandle) {
    if let Ok(menu) = build_menu(app) {
        let _ = app.set_menu(menu);
    }
}

/// A menu item was chosen.
pub fn on_menu(app: &AppHandle, id: &str) {
    match id {
        "app-quit" => {
            // the same stop logic as the tray's 「退出」
            crate::commands_ext::quit_gracefully(app);
        }
        "docs" | "issue" => {
            use tauri_plugin_opener::OpenerExt;
            let en = crate::i18n::is_en();
            let url = match (id, en) {
                ("docs", true) => "https://kovra.link/en/docs/",
                ("docs", false) => "https://kovra.link/docs/",
                _ => "https://github.com/Bersulang/kovra/issues/new/choose",
            };
            let _ = app.opener().open_url(url, None::<&str>);
        }
        _ => {
            let Some(i) = all_items().find(|i| i.0 == id) else { return };
            crate::commands_ext::show_main_window(app);
            let _ = app.emit("menu", MenuAction { id: i.0.into(), key: i.4.map(Into::into), code: i.5.map(Into::into), shift: i.6 });
        }
    }
}
