//! The language of the texts the backend hands to the interface (errors, hints, notifications, the tray menu).
//!
//! The Chinese and the English sit side by side where the text is made: `tr!("中文", "English")` gives the one of
//! the current language, `trf!("已推送 {n} 个提交", "Pushed {n} commits", n = n)` formats it. The language follows the
//! `language` setting ([`apply`]: at start and on every save); tests and anything that never applied one are Chinese.

use crate::model::Language;
use std::sync::atomic::{AtomicBool, Ordering};

static EN: AtomicBool = AtomicBool::new(false);

/// Are texts English right now?
pub fn is_en() -> bool {
    EN.load(Ordering::Relaxed)
}

/// Follow the setting: `System` is Chinese when the system is, English otherwise.
pub fn apply(lang: Language) {
    EN.store(resolve(lang, &system_language()) == "en", Ordering::Relaxed);
}

/// `zh` or `en`: what a setting means on a system whose language is `system` (a tag such as `zh-CN`, `en-US`).
pub fn resolve(lang: Language, system: &str) -> &'static str {
    match lang {
        Language::Zh => "zh",
        Language::En => "en",
        Language::System if system.to_ascii_lowercase().starts_with("zh") => "zh",
        Language::System => "en",
    }
}

/// The language of the system's interface as a tag (`zh-CN`, `en-US`, …; `en` when it cannot be read).
pub fn system_language() -> String {
    os_language().filter(|s| !s.is_empty()).unwrap_or_else(|| "en".into())
}

#[cfg(windows)]
fn os_language() -> Option<String> {
    use windows_sys::Win32::Globalization::{GetUserDefaultUILanguage, LCIDToLocaleName};
    // the display language the user picked (not the regional format)
    let id = unsafe { GetUserDefaultUILanguage() } as u32;
    let mut buf = [0u16; 85];
    let n = unsafe { LCIDToLocaleName(id, buf.as_mut_ptr(), buf.len() as i32, 0) };
    if n > 1 {
        return Some(String::from_utf16_lossy(&buf[..n as usize - 1]));
    }
    // LANG_CHINESE is 0x04 in the low bits of every Chinese language id
    Some(if id & 0x3ff == 0x04 { "zh".into() } else { "en".into() })
}

#[cfg(target_os = "macos")]
fn os_language() -> Option<String> {
    // a GUI app usually has no LANG: the first of the preferred languages, `("zh-Hans-CN", "en-US")`
    let out = std::process::Command::new("defaults").args(["read", "-g", "AppleLanguages"]).output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    text.split('"').nth(1).map(str::to_string).or_else(env_language)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn os_language() -> Option<String> {
    env_language()
}

#[cfg(unix)]
fn env_language() -> Option<String> {
    ["LC_ALL", "LC_MESSAGES", "LANG"].iter().filter_map(|k| std::env::var(k).ok()).find(|v| !v.is_empty() && v != "C" && v != "POSIX")
}

/// `tr!("中文", "English")`: the text of the current language.
#[macro_export]
macro_rules! tr {
    ($zh:literal, $en:literal $(,)?) => {
        if $crate::i18n::is_en() { $en } else { $zh }
    };
}

/// `trf!("中文 {x}", "English {x}", …)`: `format!` with the text of the current language (both take the same arguments).
#[macro_export]
macro_rules! trf {
    ($zh:literal, $en:literal $(, $($arg:tt)+)?) => {
        if $crate::i18n::is_en() { format!($en $(, $($arg)+)?) } else { format!($zh $(, $($arg)+)?) }
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn i18n_resolves_the_setting_against_the_system_language() {
        assert_eq!(resolve(Language::Zh, "en-US"), "zh");
        assert_eq!(resolve(Language::En, "zh-CN"), "en");
        assert_eq!(resolve(Language::System, "zh-Hans-CN"), "zh");
        assert_eq!(resolve(Language::System, "ZH-TW"), "zh");
        assert_eq!(resolve(Language::System, "en-GB"), "en");
        assert_eq!(resolve(Language::System, "ja-JP"), "en");
        assert!(!system_language().is_empty());
        // nothing applied: Chinese, which is what every other test reads
        let n = 3;
        assert_eq!(tr!("中文", "English"), "中文");
        assert_eq!(trf!("{n} 个", "{n} of them"), "3 个");
        assert_eq!(trf!("{} 和 {}", "{} and {}", 1, 2), "1 和 2");
    }
}
