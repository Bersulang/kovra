//! In-app updates: `check_update` asks the GitHub release feed (`plugins.updater` in tauri.conf.json),
//! `download_update` gets the signed installer and verifies it, `install_update` hands over to it. The front end
//! decides when (src/lib/updates.ts). It only sees plain data and the `update-progress` event, so the browser demo can stand in for both.

use crate::commands::{AppState, CmdResult};
use serde::Serialize;
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

/// How long the check for a new version may take (the download has no such limit).
const CHECK_TIMEOUT: Duration = Duration::from_secs(15);

/// The update `check_update` found, and its installer once that is here.
#[derive(Default)]
pub struct UpdateState {
    found: Mutex<Option<Update>>,
    /// version and verified bytes (some MB; not kept beyond this run)
    ready: Mutex<Option<(String, Arc<Vec<u8>>)>>,
    working: AtomicBool,
}

impl UpdateState {
    /// The installer of `version`, when it is the one that was downloaded.
    fn bytes_of(&self, version: &str) -> Option<Arc<Vec<u8>>> {
        self.ready.lock().unwrap().as_ref().filter(|(v, _)| v == version).map(|(_, b)| b.clone())
    }
    /// One download or installation at a time.
    fn work(&self) -> CmdResult<Working<'_>> {
        if self.working.swap(true, Ordering::SeqCst) {
            return Err(tr!("正在更新中", "An update is already in progress").into());
        }
        Ok(Working(&self.working))
    }
}

struct Working<'a>(&'a AtomicBool);
impl Drop for Working<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[derive(Debug, Serialize)]
pub struct UpdateInfo {
    pub version: String,
    /// `yyyy-mm-dd` of the release, when the feed says
    pub date: Option<String>,
    pub notes: String,
}

#[derive(Debug, Serialize)]
pub struct UpdateCheck {
    pub current: String,
    pub available: Option<UpdateInfo>,
}

#[derive(Clone, Serialize)]
struct Progress {
    downloaded: u64,
    total: Option<u64>,
}

fn builder(app: &AppHandle) -> tauri_plugin_updater::UpdaterBuilder {
    let exit = app.clone();
    // Windows only: the updater calls this, starts the installer with ShellExecute and calls exit(0)
    app.updater_builder().timeout(CHECK_TIMEOUT).on_before_exit(move || {
        // the installer replaces the program files and the process ends right after this: no service may outlive it
        if let Some(state) = exit.try_state::<AppState>() {
            state.supervisor.kill_all_now();
        }
        // the installer must not be in Kovra's kill-on-close job, or Windows ends it together with Kovra, halfway through
        // (tests/update_handover.rs)
        #[cfg(windows)]
        if !crate::process::job::let_new_processes_out() {
            eprintln!("update: could not let the installer out of Kovra's job");
        }
    })
}

/// A short, plain sentence for what went wrong (the details stay in the log).
fn friendly(e: &tauri_plugin_updater::Error) -> String {
    use tauri_plugin_updater::Error as E;
    match e {
        E::Reqwest(r) if r.is_timeout() => tr!("连接更新服务器超时，请稍后再试", "Timed out reaching the update server. Try again later").into(),
        E::Reqwest(r) if r.is_connect() || r.is_request() => tr!("无法连接更新服务器，请检查网络", "Couldn't reach the update server. Check your network").into(),
        E::Minisign(_) | E::Base64(_) | E::SignatureUtf8(_) | E::SignedVersionMismatch { .. } | E::MissingSignedVersion => {
            tr!("更新包的签名校验没有通过，已取消更新", "The update's signature check failed, so it was cancelled").into()
        }
        E::Network(_) | E::Reqwest(_) | E::Io(_) => tr!("下载或读取更新失败，请检查网络后重试", "Downloading the update failed. Check your network and try again").into(),
        E::ReleaseNotFound | E::TargetNotFound(_) | E::TargetsNotFound(_) | E::EmptyEndpoints | E::Serialization(_) | E::Semver(_) | E::UnsupportedArch | E::UnsupportedOs => {
            tr!("更新服务器没有返回可用的版本信息", "The update server returned no usable version info").into()
        }
        _ => tr!("更新没有完成，请稍后再试", "The update didn't complete. Try again later").into(),
    }
}

/// Ask whether a newer version is out. Never changes anything.
#[tauri::command]
pub async fn check_update(app: AppHandle, state: State<'_, UpdateState>) -> CmdResult<UpdateCheck> {
    let current = app.package_info().version.to_string();
    let updater = builder(&app).build().map_err(|e| friendly(&e))?;
    let found = updater.check().await.map_err(|e| {
        eprintln!("update check failed: {e}");
        friendly(&e)
    })?;
    let available = found.as_ref().map(|u| UpdateInfo { version: u.version.clone(), date: u.date.map(|d| d.date().to_string()), notes: u.body.clone().unwrap_or_default().trim().to_string() });
    *state.found.lock().unwrap() = found;
    Ok(UpdateCheck { current, available })
}

/// Download the installer of the update found by the last `check_update` (with `update-progress` events) and verify its
/// signature. It is kept in memory: nothing is installed.
#[tauri::command]
pub async fn download_update(app: AppHandle, state: State<'_, UpdateState>) -> CmdResult<()> {
    let _working = state.work()?;
    let update = found(&app, &state).await?;
    fetch(&app, &state, &update).await.map(|_| ())
}

/// Install the update, after downloading it when that has not been done. On Windows the installer runs passively, keeps the
/// data and relaunches Kovra, and this process ends inside `install`. On macOS the new .app has replaced the old one in place
/// when it returns, but the old code is still running: Kovra restarts itself into the new version (`RunEvent::Exit` stops the
/// services first).
#[tauri::command]
pub async fn install_update(app: AppHandle, state: State<'_, UpdateState>) -> CmdResult<()> {
    {
        let _working = state.work()?;
        let update = found(&app, &state).await?;
        let bytes = fetch(&app, &state, &update).await?;
        update.install(bytes.as_slice()).map_err(|e| {
            eprintln!("update install failed: {e}");
            friendly(&e)
        })?;
    }
    #[cfg(not(windows))]
    app.restart();
    #[cfg(windows)]
    Ok(())
}

async fn found(app: &AppHandle, state: &UpdateState) -> CmdResult<Update> {
    let pending = state.found.lock().unwrap().clone();
    match pending {
        Some(u) => Ok(u),
        // the page was reopened or the check is old: look again
        None => builder(app).build().map_err(|e| friendly(&e))?.check().await.map_err(|e| friendly(&e))?.ok_or_else(|| tr!("已经是最新版本", "Already up to date").to_string()),
    }
}

async fn fetch(app: &AppHandle, state: &UpdateState, update: &Update) -> CmdResult<Arc<Vec<u8>>> {
    if let Some(bytes) = state.bytes_of(&update.version) {
        return Ok(bytes);
    }
    let mut update = update.clone();
    // the request timeout of the check must not cut a long download short
    update.timeout = None;
    let emitter = app.clone();
    let mut downloaded: u64 = 0;
    let mut last = Instant::now() - Duration::from_secs(1);
    let finished = app.clone();
    let bytes = update
        .download(
            move |chunk, total| {
                downloaded += chunk as u64;
                if last.elapsed() >= Duration::from_millis(80) {
                    last = Instant::now();
                    let _ = emitter.emit("update-progress", Progress { downloaded, total });
                }
            },
            move || {
                let _ = finished.emit("update-progress", Progress { downloaded: 1, total: Some(1) });
            },
        )
        .await
        .map_err(|e| {
            eprintln!("update download failed: {e}");
            friendly(&e)
        })?;
    let bytes = Arc::new(bytes);
    *state.ready.lock().unwrap() = Some((update.version.clone(), bytes.clone()));
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri_plugin_updater::Error as E;

    #[test]
    fn only_the_installer_of_that_version_is_used() {
        let state = UpdateState::default();
        assert!(state.bytes_of("1.4.0").is_none());
        *state.ready.lock().unwrap() = Some(("1.4.0".into(), Arc::new(vec![1, 2])));
        assert_eq!(state.bytes_of("1.4.0").unwrap().as_slice(), [1, 2]);
        assert!(state.bytes_of("1.4.1").is_none(), "a newer one came out since: it is downloaded");
    }

    #[test]
    fn one_at_a_time_and_free_again_afterwards() {
        let state = UpdateState::default();
        {
            let _working = state.work().unwrap();
            assert!(state.work().is_err());
        }
        assert!(state.work().is_ok());
    }

    #[test]
    fn errors_become_short_sentences() {
        assert!(friendly(&E::ReleaseNotFound).contains("版本信息"));
        assert!(friendly(&E::Network("HTTP 500".into())).contains("下载"));
        assert!(friendly(&E::SignatureUtf8("x".into())).contains("签名"));
        assert!(friendly(&E::MissingSignedVersion).contains("签名"));
        assert!(friendly(&E::FormatDate).contains("没有完成"));
        // nothing leaks the plugin's long English texts
        assert!(!friendly(&E::TargetNotFound("windows-x86_64".into())).contains("windows-x86_64"));
    }
}
