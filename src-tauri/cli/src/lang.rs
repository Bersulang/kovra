//! The language of the CLI's own texts: the app's `language` setting (`<home>/settings.json`), and for `system` (or
//! no setting) the system's language, resolved the way the app does it (`src-tauri/src/i18n.rs`): Chinese when the
//! system language starts with `zh`, English otherwise. Messages from the app are already in its language.

use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lang {
    Zh,
    En,
}

impl Lang {
    /// `zh` or `en` text for this language.
    pub fn t<'a>(self, zh: &'a str, en: &'a str) -> &'a str {
        match self {
            Lang::Zh => zh,
            Lang::En => en,
        }
    }

    pub fn is_en(self) -> bool {
        self == Lang::En
    }
}

/// The language for a home directory: its settings file, else the system's.
pub fn detect(home: &Path) -> Lang {
    from_setting(setting(home).as_deref(), &system_language())
}

/// The `language` field of `<home>/settings.json`, if the file and the field can be read.
fn setting(home: &Path) -> Option<String> {
    let text = std::fs::read_to_string(home.join("settings.json")).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    v.get("language")?.as_str().map(str::to_string)
}

/// What a setting value means on a system whose language is `system`. `zh` and `en` are fixed; anything else
/// (`system`, a value this version does not know, no value) follows the system, like the app's `lenient_language`.
pub fn from_setting(setting: Option<&str>, system: &str) -> Lang {
    match setting {
        Some("zh") => Lang::Zh,
        Some("en") => Lang::En,
        _ => resolve_system(system),
    }
}

/// `zh*` (any case) is Chinese, everything else English.
pub fn resolve_system(system: &str) -> Lang {
    if system.to_ascii_lowercase().starts_with("zh") { Lang::Zh } else { Lang::En }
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

#[cfg(not(windows))]
fn os_language() -> Option<String> {
    ["LC_ALL", "LC_MESSAGES", "LANG"]
        .iter()
        .filter_map(|k| std::env::var(k).ok())
        .find(|v| !v.is_empty() && v != "C" && v != "POSIX")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_setting_wins_and_system_follows_the_system_language() {
        assert_eq!(from_setting(Some("zh"), "en-US"), Lang::Zh);
        assert_eq!(from_setting(Some("en"), "zh-CN"), Lang::En);
        assert_eq!(from_setting(Some("system"), "zh-Hans-CN"), Lang::Zh);
        assert_eq!(from_setting(Some("system"), "ZH-TW"), Lang::Zh);
        assert_eq!(from_setting(Some("system"), "en-GB"), Lang::En);
        assert_eq!(from_setting(Some("klingon"), "ja-JP"), Lang::En);
        assert_eq!(from_setting(None, "zh_CN.UTF-8"), Lang::Zh);
        assert!(!system_language().is_empty());
    }

    #[test]
    fn the_settings_file_is_read_from_the_home_directory() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("settings.json"), r#"{"theme":"dark","language":"en"}"#).unwrap();
        assert_eq!(detect(dir.path()), Lang::En);
        std::fs::write(dir.path().join("settings.json"), r#"{"language":"zh"}"#).unwrap();
        assert_eq!(detect(dir.path()), Lang::Zh);
        // unreadable: the system's language
        std::fs::write(dir.path().join("settings.json"), "not json").unwrap();
        assert_eq!(detect(dir.path()), resolve_system(&system_language()));
    }
}
