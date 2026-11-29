//! System notification when a service crashes while the window is not in the foreground. Clicking the
//! notification brings the window back and opens the environment (`open-env` event for the frontend).
//!
//! `tauri-plugin-notification` cannot report a click on desktop, so on Windows this uses the crate
//! the plugin itself is built on (`tauri-winrt-notification`), which can.

use crate::model::{ServiceRuntime, ServiceStatus};
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Mutex;

/// `project::env::repo/service`
pub fn parse_key(key: &str) -> Option<(&str, &str, &str)> {
    let mut it = key.splitn(3, "::");
    Some((it.next()?, it.next()?, it.next()?))
}

/// Notify on the transition into `crashed` only, and only when nobody is looking at the window.
pub fn should_notify(was_crashed: bool, status: ServiceStatus, foreground: bool) -> bool {
    status == ServiceStatus::Crashed && !was_crashed && !foreground
}

pub fn crash_text(short: &str, env_name: &str, rt: &ServiceRuntime) -> (String, String) {
    let title = trf!("{short} 已崩溃", "{short} crashed");
    let mut body = trf!("环境 {env_name}", "Environment {env_name}");
    if let Some(code) = rt.exit_code {
        body.push_str(&trf!(" · 退出码 {code}", " · exit code {code}"));
    }
    if let Some(reason) = rt.reason.as_deref().filter(|r| !r.is_empty()) {
        body.push_str(&format!(" · {reason}"));
    }
    (title, body)
}

#[derive(Debug, Clone, Serialize)]
pub struct OpenEnv {
    pub project_id: String,
    pub env_id: String,
}

/// Remembers which services are already known to be crashed (one notification per crash).
#[derive(Default)]
pub struct CrashTracker(Mutex<HashMap<String, bool>>);

impl CrashTracker {
    /// Record the new status; returns whether it was crashed before.
    pub fn update(&self, key: &str, status: ServiceStatus) -> bool {
        let mut m = self.0.lock().unwrap_or_else(|e| e.into_inner());
        m.insert(key.to_string(), status == ServiceStatus::Crashed).unwrap_or(false)
    }
}

#[cfg(windows)]
pub fn show(identifier: &str, title: &str, body: &str, on_click: impl Fn() + Send + 'static) -> Result<(), String> {
    use tauri_winrt_notification::Toast;
    // an unpackaged development build has no registered app id: borrow PowerShell's, as the official plugin does
    let id = if cfg!(debug_assertions) { Toast::POWERSHELL_APP_ID } else { identifier };
    Toast::new(id)
        .title(title)
        .text1(body)
        .on_activated(move |_| {
            on_click();
            Ok(())
        })
        .show()
        .map_err(|e| e.to_string())
}

/// macOS: Notification Center, under Kovra's own name (a development build that is no bundle borrows nothing: the system
/// shows it under the terminal it was started from). The click is waited for on a thread of its own.
#[cfg(target_os = "macos")]
pub fn show(identifier: &str, title: &str, body: &str, on_click: impl Fn() + Send + 'static) -> Result<(), String> {
    use mac_notification_sys::{Notification, NotificationResponse};
    static APP: std::sync::Once = std::sync::Once::new();
    let id = identifier.to_string();
    APP.call_once(|| {
        let _ = mac_notification_sys::set_application(&id);
    });
    let (title, body) = (title.to_string(), body.to_string());
    std::thread::spawn(move || {
        let r = Notification::new().title(&title).message(&body).wait_for_click(true).send();
        if matches!(r, Ok(NotificationResponse::Click) | Ok(NotificationResponse::ActionButton(_))) {
            on_click();
        }
    });
    Ok(())
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn show(_identifier: &str, _title: &str, _body: &str, _on_click: impl Fn() + Send + 'static) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_split_into_project_environment_and_service() {
        assert_eq!(parse_key("demo::682-login::web/web"), Some(("demo", "682-login", "web/web")));
        assert_eq!(parse_key("demo::main"), None);
    }

    #[test]
    fn only_a_fresh_crash_of_a_window_nobody_looks_at_notifies() {
        use ServiceStatus::*;
        assert!(should_notify(false, Crashed, false));
        assert!(!should_notify(true, Crashed, false), "already crashed: no second notification");
        assert!(!should_notify(false, Crashed, true), "the window is in front: the banner is enough");
        assert!(!should_notify(false, Running, false));
        assert!(!should_notify(false, Stopped, false), "a stop the user asked for is not a crash");
    }

    #[test]
    fn the_tracker_notices_a_crash_once_until_the_service_recovers() {
        let t = CrashTracker::default();
        assert!(!t.update("k", ServiceStatus::Starting));
        assert!(!t.update("k", ServiceStatus::Crashed), "first crash: it was not crashed before");
        assert!(t.update("k", ServiceStatus::Crashed), "repeated event");
        assert!(t.update("k", ServiceStatus::Running), "recovered");
        assert!(!t.update("k", ServiceStatus::Crashed), "crashes again: notify again");
    }

    #[test]
    fn the_text_names_the_service_environment_exit_code_and_reason() {
        let rt = ServiceRuntime { exit_code: Some(1), reason: Some("ready timeout".into()), ..Default::default() };
        let (t, b) = crash_text("image-api/api", "682-login", &rt);
        assert_eq!(t, "image-api/api 已崩溃");
        assert_eq!(b, "环境 682-login · 退出码 1 · ready timeout");
        let (_, b) = crash_text("a/b", "主环境", &ServiceRuntime::default());
        assert_eq!(b, "环境 主环境");
    }
}
