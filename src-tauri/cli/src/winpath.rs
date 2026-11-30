//! `kovra __path add|remove` (hidden; run by the Windows installer): put the directory of `kovra.exe` on the user's
//! `Path` (`HKCU\Environment`), or take it off again, without touching any other entry.

/// Is this `Path` segment the directory `dir`? Case-insensitive, ignoring trailing `\` (and `/`) and surrounding
/// spaces. Empty segments are never a match.
#[cfg_attr(not(windows), allow(dead_code))]
fn same_dir(segment: &str, dir: &str) -> bool {
    let norm = |s: &str| s.trim().trim_end_matches(['\\', '/']).to_lowercase();
    let a = norm(segment);
    !a.is_empty() && a == norm(dir)
}

/// `path` with `dir` appended, or `None` when it is already there. Everything already in `path` stays byte-for-byte;
/// a trailing `;` stays trailing (`C:\a;` → `C:\a;dir;`), so [`without_dir`] gives back exactly the original.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn with_dir(path: &str, dir: &str) -> Option<String> {
    if path.split(';').any(|s| same_dir(s, dir)) {
        return None;
    }
    Some(if path.is_empty() {
        dir.to_string()
    } else if path.ends_with(';') {
        format!("{path}{dir};")
    } else {
        format!("{path};{dir}")
    })
}

/// `path` without every segment that is `dir`, the rest unchanged and in order; `None` when `dir` is not there.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn without_dir(path: &str, dir: &str) -> Option<String> {
    let segments: Vec<&str> = path.split(';').collect();
    if !segments.iter().any(|s| same_dir(s, dir)) {
        return None;
    }
    Some(segments.into_iter().filter(|s| !same_dir(s, dir)).collect::<Vec<_>>().join(";"))
}

#[cfg(windows)]
pub use reg::*;

#[cfg(windows)]
mod reg {
    use super::{with_dir, without_dir};
    use crate::args::PathOp;
    use std::io;
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_EXPAND_SZ, REG_SZ, RegCloseKey, RegOpenKeyExW, RegQueryValueExW, RegSetValueExW};
    use windows_sys::Win32::UI::WindowsAndMessaging::{FindWindowW, HWND_BROADCAST, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_SETTINGCHANGE};

    /// The key the installer changes.
    pub const ENVIRONMENT: &str = "Environment";

    pub fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn err(what: &str, code: u32) -> io::Error {
        let e = io::Error::from_raw_os_error(code as i32);
        io::Error::new(e.kind(), format!("{what}: {e}"))
    }

    /// An open key under `HKEY_CURRENT_USER`, closed on drop.
    struct Key(HKEY);

    impl Key {
        fn open(subkey: &str) -> io::Result<Key> {
            let mut h: HKEY = std::ptr::null_mut();
            let name = wide(subkey);
            let rc = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, name.as_ptr(), 0, KEY_QUERY_VALUE | KEY_SET_VALUE, &mut h) };
            if rc != ERROR_SUCCESS {
                return Err(err(&format!("open HKCU\\{subkey}"), rc));
            }
            Ok(Key(h))
        }
    }

    impl Drop for Key {
        fn drop(&mut self) {
            unsafe { RegCloseKey(self.0) };
        }
    }

    /// The `Path` value of `HKCU\<subkey>` with its type (`REG_SZ` / `REG_EXPAND_SZ`); `None` when it does not exist.
    /// The whole value, however long.
    #[cfg(test)]
    pub fn read_path(subkey: &str) -> io::Result<Option<(String, u32)>> {
        let key = Key::open(subkey)?;
        read_value(&key)
    }

    fn read_value(key: &Key) -> io::Result<Option<(String, u32)>> {
        let name = wide("Path");
        let mut kind = 0u32;
        let mut size = 0u32;
        let rc = unsafe { RegQueryValueExW(key.0, name.as_ptr(), std::ptr::null(), &mut kind, std::ptr::null_mut(), &mut size) };
        if rc == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if rc != ERROR_SUCCESS {
            return Err(err("read Path", rc));
        }
        loop {
            // room for the data plus a terminating NUL the registry may have left out
            let mut buf = vec![0u16; size as usize / 2 + 2];
            let mut bytes = (buf.len() * 2) as u32;
            let rc = unsafe { RegQueryValueExW(key.0, name.as_ptr(), std::ptr::null(), &mut kind, buf.as_mut_ptr().cast(), &mut bytes) };
            if rc == ERROR_MORE_DATA {
                // it grew in between
                size = bytes;
                continue;
            }
            if rc != ERROR_SUCCESS {
                return Err(err("read Path", rc));
            }
            if kind != REG_SZ && kind != REG_EXPAND_SZ {
                return Err(io::Error::new(io::ErrorKind::InvalidData, format!("Path has registry type {kind}, not a string")));
            }
            buf.truncate(bytes as usize / 2);
            while buf.last() == Some(&0) {
                buf.pop();
            }
            return Ok(Some((String::from_utf16_lossy(&buf), kind)));
        }
    }

    /// Write `Path` of `HKCU\<subkey>` as `kind`.
    #[cfg(test)]
    pub fn write_path(subkey: &str, value: &str, kind: u32) -> io::Result<()> {
        let key = Key::open(subkey)?;
        write_value(&key, value, kind)
    }

    fn write_value(key: &Key, value: &str, kind: u32) -> io::Result<()> {
        let name = wide("Path");
        let data = wide(value);
        let rc = unsafe { RegSetValueExW(key.0, name.as_ptr(), 0, kind, data.as_ptr().cast(), (data.len() * 2) as u32) };
        if rc != ERROR_SUCCESS {
            return Err(err("write Path", rc));
        }
        Ok(())
    }

    /// Change `Path` of `HKCU\<subkey>` with `op` for `dir`. `true` when it changed.
    pub fn apply(subkey: &str, op: PathOp, dir: &str) -> io::Result<bool> {
        let key = Key::open(subkey)?;
        let (current, kind) = read_value(&key)?.unwrap_or_else(|| (String::new(), REG_EXPAND_SZ));
        let next = match op {
            PathOp::Add => with_dir(&current, dir),
            PathOp::Remove => without_dir(&current, dir),
        };
        match next {
            Some(v) => {
                write_value(&key, &v, kind)?;
                Ok(true)
            }
            None => Ok(false),
        }
    }

    /// Tell running programs (Explorer, so the next terminal it starts) that the environment changed.
    /// Explorer gets the time it needs; every other window gets 200 ms, since the timeout counts per window and a
    /// handful of slow ones made the installer stand still for half a minute at 5 s each.
    pub fn broadcast() {
        let what = wide("Environment");
        let mut result = 0usize;
        for class in ["Progman", "Shell_TrayWnd"] {
            let class = wide(class);
            let hwnd = unsafe { FindWindowW(class.as_ptr(), std::ptr::null()) };
            if !hwnd.is_null() {
                unsafe { SendMessageTimeoutW(hwnd, WM_SETTINGCHANGE, 0, what.as_ptr() as isize, SMTO_ABORTIFHUNG, 5000, &mut result) };
            }
        }
        unsafe { SendMessageTimeoutW(HWND_BROADCAST, WM_SETTINGCHANGE, 0, what.as_ptr() as isize, SMTO_ABORTIFHUNG, 200, &mut result) };
    }

    /// `kovra __path add|remove [dir]`: silent on success; the exit code. Without `dir`, the folder of this exe (the
    /// uninstaller passes it: it runs a copy from its temporary folder after bin\ is gone).
    pub fn run(op: PathOp, dir: Option<&str>) -> i32 {
        let own = || std::env::current_exe().map(|exe| exe.parent().map(|d| d.to_string_lossy().to_string()).unwrap_or_default());
        let dir = match dir.map(|d| Ok(d.to_string())).unwrap_or_else(own) {
            Ok(d) if !d.is_empty() => d,
            Ok(_) => {
                eprintln!("kovra __path: no directory");
                return 1;
            }
            Err(e) => {
                eprintln!("kovra __path: {e}");
                return 1;
            }
        };
        match apply(ENVIRONMENT, op, &dir) {
            Ok(changed) => {
                if changed {
                    broadcast();
                }
                0
            }
            Err(e) => {
                eprintln!("kovra __path: {e}");
                1
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DIR: &str = "C:\\Program Files\\Kovra\\bin";

    #[test]
    fn adding_appends_once() {
        assert_eq!(with_dir("", DIR).unwrap(), DIR);
        assert_eq!(with_dir("C:\\a", DIR).unwrap(), format!("C:\\a;{DIR}"));
        assert_eq!(with_dir("C:\\a;", DIR).unwrap(), format!("C:\\a;{DIR};"));
        assert_eq!(with_dir("C:\\a;;C:\\b;", DIR).unwrap(), format!("C:\\a;;C:\\b;{DIR};"));
        // already there: any case, with a trailing backslash, among empty segments
        assert_eq!(with_dir(&format!("C:\\a;{DIR}"), DIR), None);
        assert_eq!(with_dir("c:\\program files\\kovra\\BIN;C:\\a", DIR), None);
        assert_eq!(with_dir("C:\\a;;C:\\Program Files\\Kovra\\bin\\;", DIR), None);
        assert_eq!(with_dir("C:\\Program Files\\Kovra\\bin\\\\", DIR), None);
        assert_eq!(with_dir("C:\\a", "C:\\a\\"), None);
        // everything else stays as it was
        let p = "%USERPROFILE%\\x;C:\\Tools\\;%LOCALAPPDATA%\\Microsoft\\WindowsApps";
        assert_eq!(with_dir(p, DIR).unwrap(), format!("{p};{DIR}"));
        // a prefix is not the directory
        assert!(with_dir("C:\\Program Files\\Kovra\\bin2", DIR).is_some());
        assert!(with_dir("C:\\Program Files\\Kovra", DIR).is_some());
    }

    #[test]
    fn removing_takes_every_copy_and_nothing_else() {
        assert_eq!(without_dir("C:\\a;C:\\b", DIR), None);
        assert_eq!(without_dir("", DIR), None);
        assert_eq!(without_dir(DIR, DIR).unwrap(), "");
        assert_eq!(without_dir(&format!("C:\\a;{DIR}"), DIR).unwrap(), "C:\\a");
        assert_eq!(without_dir(&format!("{DIR};C:\\a"), DIR).unwrap(), "C:\\a");
        assert_eq!(without_dir(&format!("C:\\a;{DIR};C:\\b"), DIR).unwrap(), "C:\\a;C:\\b");
        assert_eq!(without_dir(&format!("C:\\a;;c:\\PROGRAM FILES\\kovra\\bin\\;C:\\b;{DIR};"), DIR).unwrap(), "C:\\a;;C:\\b;");
        assert_eq!(without_dir(&format!("%USERPROFILE%\\x;{DIR};C:\\Tools\\"), DIR).unwrap(), "%USERPROFILE%\\x;C:\\Tools\\");
    }

    #[test]
    fn add_then_remove_gives_back_the_original() {
        for original in ["", "C:\\a", "C:\\a;", "C:\\a;;C:\\b;", "%USERPROFILE%\\x;C:\\Tools\\", ";", "C:\\a;;"] {
            let added = with_dir(original, DIR).unwrap();
            assert_eq!(with_dir(&added, DIR), None, "{original:?}");
            assert_eq!(added.split(';').filter(|s| same_dir(s, DIR)).count(), 1);
            assert_eq!(without_dir(&added, DIR).unwrap(), original, "{original:?}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn the_registry_round_trip_keeps_the_type_and_the_text() {
        use crate::args::PathOp;
        use windows_sys::Win32::Foundation::ERROR_SUCCESS;
        use windows_sys::Win32::System::Registry::{HKEY, HKEY_CURRENT_USER, REG_EXPAND_SZ, REG_SZ, RegCloseKey, RegCreateKeyW, RegDeleteKeyW, RegDeleteTreeW};

        let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let subkey = format!("Software\\KovraCliTest\\{}-{nonce}", std::process::id());
        let mut h: HKEY = std::ptr::null_mut();
        assert_eq!(unsafe { RegCreateKeyW(HKEY_CURRENT_USER, wide(&subkey).as_ptr(), &mut h) }, ERROR_SUCCESS);
        unsafe { RegCloseKey(h) };

        let outcome = std::panic::catch_unwind(|| {
            // no value yet: created as REG_EXPAND_SZ
            assert_eq!(read_path(&subkey).unwrap(), None);
            assert!(apply(&subkey, PathOp::Add, DIR).unwrap());
            assert_eq!(read_path(&subkey).unwrap(), Some((DIR.to_string(), REG_EXPAND_SZ)));
            assert!(apply(&subkey, PathOp::Remove, DIR).unwrap());
            assert_eq!(read_path(&subkey).unwrap(), Some((String::new(), REG_EXPAND_SZ)));

            // an existing REG_EXPAND_SZ value, longer than any fixed buffer
            let long: String = (0..300).map(|i| format!("C:\\tools\\some-long-directory-name-{i}")).collect::<Vec<_>>().join(";");
            let original = format!("%USERPROFILE%\\x;;{long};");
            write_path(&subkey, &original, REG_EXPAND_SZ).unwrap();
            assert!(apply(&subkey, PathOp::Add, DIR).unwrap());
            assert!(!apply(&subkey, PathOp::Add, DIR).unwrap(), "the second add changes nothing");
            let (added, kind) = read_path(&subkey).unwrap().unwrap();
            assert_eq!(kind, REG_EXPAND_SZ);
            assert_eq!(added.split(';').filter(|s| same_dir(s, DIR)).count(), 1);
            assert!(added.starts_with(&original));
            assert!(apply(&subkey, PathOp::Remove, DIR).unwrap());
            assert!(!apply(&subkey, PathOp::Remove, DIR).unwrap());
            assert_eq!(read_path(&subkey).unwrap(), Some((original.clone(), REG_EXPAND_SZ)));

            // REG_SZ stays REG_SZ
            write_path(&subkey, "C:\\a", REG_SZ).unwrap();
            assert!(apply(&subkey, PathOp::Add, DIR).unwrap());
            assert_eq!(read_path(&subkey).unwrap(), Some((format!("C:\\a;{DIR}"), REG_SZ)));
            assert!(apply(&subkey, PathOp::Remove, DIR).unwrap());
            assert_eq!(read_path(&subkey).unwrap(), Some(("C:\\a".to_string(), REG_SZ)));
        });

        unsafe {
            RegDeleteTreeW(HKEY_CURRENT_USER, wide(&subkey).as_ptr());
            RegDeleteKeyW(HKEY_CURRENT_USER, wide(&subkey).as_ptr());
            // the parent goes too once no other test run uses it (it fails while it has subkeys)
            RegDeleteKeyW(HKEY_CURRENT_USER, wide("Software\\KovraCliTest").as_ptr());
        }
        if let Err(e) = outcome {
            std::panic::resume_unwind(e);
        }
    }
}
