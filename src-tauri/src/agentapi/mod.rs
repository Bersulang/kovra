//! The local API: what the `kovra` command line (and, through it, MCP clients) asks the running app. The contract is
//! `cli/PROTOCOL.md`; this side reports what the supervisor knows and starts / stops what the window can.
//!
//! - `server`: the loopback listener and its one-line framing.
//! - `handlers`: validation, scope resolution and the methods.
//! - `scope`, `logclass`: pure rules (which environment and service a request means; the level of a log line).
//! - `views`: the shapes of the answers.

mod handlers;
pub mod logclass;
pub mod scope;
mod server;
mod views;

pub use handlers::{handle, token_eq, ApiError, Ctx, API_VERSION};

use crate::store::Store;
use crate::supervisor::Supervisor;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::runtime::Handle;

/// `<home>/agent-api.json`: where the command line finds the port and the token.
pub const DISCOVERY_FILE: &str = "agent-api.json";

/// The running API. Dropping it does not stop the listener: it lives as long as the runtime.
pub struct ApiServer {
    port: u16,
    token: String,
    path: PathBuf,
    pid: u32,
}

impl ApiServer {
    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    pub fn discovery_path(&self) -> &Path {
        &self.path
    }

    /// Delete the discovery file, but only while it is still ours: an app started later with the same home may have
    /// written its own since.
    pub fn remove_discovery_file(&self) {
        let ours = std::fs::read_to_string(&self.path)
            .ok()
            .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
            .is_some_and(|v| v.get("pid").and_then(serde_json::Value::as_u64) == Some(u64::from(self.pid)));
        if ours {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// 32 random bytes from the OS, as lowercase hex: new on every start.
fn new_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| trf!("无法生成令牌：{e}", "Couldn't make a token: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Write `text` to `path` through a temporary file in the same folder, so a reader never sees half a file. On Unix only the
/// user can read it (it holds the token).
fn write_atomic(path: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_file_name(format!("{DISCOVERY_FILE}.{}.tmp", std::process::id()));
    let written = (|| {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
        drop(f);
        if let Err(e) = std::fs::rename(&tmp, path) {
            // Windows may refuse to replace a file that exists (one being read at this moment): remove it, then rename
            if !(cfg!(windows) && path.exists()) {
                return Err(e);
            }
            std::fs::remove_file(path)?;
            std::fs::rename(&tmp, path)?;
        }
        Ok(())
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

/// Bind a free loopback port, write the discovery file and serve on `handle`. A failure leaves nothing behind.
pub fn start(supervisor: Supervisor, store: Store, handle: Handle, app_version: &str) -> Result<ApiServer, String> {
    let fail = |e: std::io::Error| trf!("本地 API 无法启动：{e}", "The local API couldn't start: {e}");
    let token = new_token()?;
    // bound with std and handed to tokio: `start` is called from inside the runtime (tests) and from outside it (the app)
    let std_listener = std::net::TcpListener::bind(("127.0.0.1", 0)).map_err(fail)?;
    std_listener.set_nonblocking(true).map_err(fail)?;
    let port = std_listener.local_addr().map_err(fail)?.port();
    let listener = {
        let _in_runtime = handle.enter();
        tokio::net::TcpListener::from_std(std_listener).map_err(fail)?
    };
    let pid = std::process::id();
    let path = store.home().join(DISCOVERY_FILE);
    let discovery = serde_json::json!({ "api": API_VERSION, "port": port, "token": token, "pid": pid, "app_version": app_version });
    write_atomic(&path, &discovery.to_string()).map_err(fail)?;
    // requests to the API are Kovra's own business, not a service's outbound link
    supervisor.set_api_port(port);
    let ctx = Arc::new(Ctx { supervisor, store, token: token.clone(), app_version: app_version.to_string(), pid });
    handle.spawn(server::serve(listener, ctx));
    Ok(ApiServer { port, token, path, pid })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_64_lowercase_hex_and_new_each_time() {
        let (a, b) = (new_token().unwrap(), new_token().unwrap());
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)));
        assert_ne!(a, b);
    }

    #[test]
    fn the_discovery_file_is_replaced_whole() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("home").join(DISCOVERY_FILE);
        write_atomic(&p, "one").unwrap();
        write_atomic(&p, "two").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "two");
        let left: Vec<_> = std::fs::read_dir(p.parent().unwrap()).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(left.len(), 1, "no temporary file stays: {left:?}");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }
}
