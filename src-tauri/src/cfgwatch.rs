//! "配置文件变动时自动重启": a running service whose configuration files change (`.env`, `application.yml`, …) is
//! restarted, because many dev servers never read them again (uvicorn and Django watch `.py` files, Spring Boot
//! without devtools and a plain `node server.js` watch nothing).
//!
//! The setting is `ServiceDef::restart_on_change` (Kovra's project file): `None` is off, `Some(patterns)` watches these
//! patterns, relative to the service's working folder. It is off for every service until the user turns it on.
//!
//! How it works, per service that Kovra started:
//!
//! * one task per service (spawned with its first start) follows the service's status. While the service is running
//!   and has the setting it owns one OS watcher on the folders the patterns name (non-recursive: the working folder,
//!   `src/main/resources`, …); the watcher goes when the service stops or crashes, and is built again when the setting
//!   changes;
//! * events whose file matches a pattern start a burst; one second without another such event ends it ([`Debouncer`]);
//! * the files of the burst are hashed again and compared with the hashes taken when the watcher started
//!   ([`changed_files`]): an editor that saves without changing anything restarts nothing;
//! * nothing happens while Kovra itself works in the folder (a branch switch, a git operation of the Git page): those
//!   stop and start the services themselves, and the hashes are taken again when they end ([`busy_covers`]);
//! * the restart writes a line into the service's log, tells the window (`service-auto-restart`) and uses
//!   `Supervisor::restart_service`;
//! * a service that crashes within 10 s after an automatic restart, twice in a row, is not restarted automatically
//!   any more until the user starts it ([`CrashGuard`]).
//!
//! The decisions (patterns, debounce, hashes, crash loop) are plain functions with unit tests; the OS part is thin.

use crate::envs;
use crate::events::{AutoRestartEvent, EnvsChanged, Event};
use crate::model::{ServiceDef, ServiceStatus};
use crate::paths::norm_path_with;
use crate::supervisor::{now_ms, Inner, Supervisor};
use crate::svcrun::Entry;
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};

/// A burst of changes is over when no further matching event came for this long.
pub const QUIET: Duration = Duration::from_secs(1);
/// A crash this soon after an automatic restart counts as caused by it.
pub const CRASH_WINDOW_MS: u64 = 10_000;
/// Quick crashes in a row after automatic restarts that pause them.
pub const CRASHES_TO_PAUSE: u32 = 2;
/// How often the end of a Kovra operation in the folder is looked for (only while one was seen).
const BUSY_POLL: Duration = Duration::from_millis(500);

/// `.env` files: what most back ends read once at start.
pub const DOTENV: &[&str] = &[".env", ".env.*"];
/// Spring Boot: its `application*` files, and `.env` (spring-dotenv).
pub const SPRING: &[&str] = &[
    "src/main/resources/application*.yml",
    "src/main/resources/application*.yaml",
    "src/main/resources/application*.properties",
    ".env",
];

/// Front-end dev servers that read their configuration again themselves (Vite restarts on its config file and reacts
/// to `.env` files, Next.js reloads `.env*`, the others are built on Vite or do the same): Kovra must not restart them
/// a second time.
const SELF_RELOADING: &[&str] = &["vite", "next", "nuxt", "astro", "remix", "umi"];

/// The patterns the setting starts with for a launch preset (`None` / `custom`: a hand-written command).
pub fn restart_patterns_for(launcher: Option<&str>) -> &'static [&'static str] {
    match launcher {
        Some("spring-boot-maven" | "spring-boot-gradle") => SPRING,
        Some(id) if SELF_RELOADING.contains(&id) => &[],
        // Python (uvicorn / Django watch only .py files), Go, Node, the other back ends, front ends that read `.env`
        // only at start (Create React App, Vue CLI) and custom commands
        _ => DOTENV,
    }
}

/// The patterns the service settings offer when the setting is switched on, keyed by the launch preset.
pub fn default_restart_patterns(def: &ServiceDef) -> Vec<&'static str> {
    let launcher = def.launcher.as_deref().filter(|l| *l != "custom");
    restart_patterns_for(launcher).to_vec()
}

// ---------------------------------------------------------------------------------------------
// patterns
// ---------------------------------------------------------------------------------------------

/// One pattern: literal folders (relative to the working folder) and a glob over the file name (`*` within the name).
#[derive(Debug, Clone, PartialEq)]
pub struct Pattern {
    /// `""` for the working folder itself, else `src/main/resources`.
    pub dir: String,
    pub name: String,
}

/// Why a pattern cannot be used (`None`: it can).
pub fn pattern_error(p: &str) -> Option<String> {
    let t = p.trim().replace('\\', "/");
    if t.is_empty() {
        return Some(tr!("文件模式不能为空", "A file pattern can't be empty").into());
    }
    if t.starts_with('/') || t.contains(':') {
        return Some(trf!("“{p}”要写成相对于服务工作目录的路径", "“{p}” has to be a path relative to the service's working folder"));
    }
    if t.contains("**") {
        return Some(trf!("“{p}”：不支持 **，请写出具体的子目录", "“{p}”: ** isn't supported; write the folder out"));
    }
    let segs: Vec<&str> = t.split('/').collect();
    if segs.iter().any(|s| s.is_empty() || *s == "." || *s == "..") {
        return Some(trf!("“{p}”：路径里不能有空段、. 或 ..", "“{p}”: the path can't contain empty parts, . or .."));
    }
    if segs[..segs.len() - 1].iter().any(|s| s.contains('*')) {
        return Some(trf!("“{p}”：* 只能用在文件名里", "“{p}”: * can only be used in the file name"));
    }
    None
}

/// Check every pattern of the setting (saving the service settings).
pub fn check_patterns(patterns: &[String]) -> Result<(), String> {
    match patterns.iter().find_map(|p| pattern_error(p)) {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

pub fn parse_pattern(p: &str) -> Option<Pattern> {
    if pattern_error(p).is_some() {
        return None;
    }
    let t = p.trim().replace('\\', "/");
    let (dir, name) = t.rsplit_once('/').map(|(d, n)| (d.to_string(), n.to_string())).unwrap_or((String::new(), t.clone()));
    Some(Pattern { dir, name })
}

/// `*` matches any run of characters (also none) within one name; everything else is literal.
pub fn glob_match(glob: &str, name: &str, case_insensitive: bool) -> bool {
    let fold = |s: &str| if case_insensitive { s.to_lowercase() } else { s.to_string() };
    let (glob, name) = (fold(glob), fold(name));
    let parts: Vec<&str> = glob.split('*').collect();
    if parts.len() == 1 {
        return glob == name;
    }
    let (first, last) = (parts[0], parts[parts.len() - 1]);
    if name.len() < first.len() + last.len() || !name.starts_with(first) || !name.ends_with(last) {
        return false;
    }
    let mut rest = &name[first.len()..name.len() - last.len()];
    for mid in &parts[1..parts.len() - 1] {
        match rest.find(mid) {
            Some(i) => rest = &rest[i + mid.len()..],
            None => return false,
        }
    }
    true
}

/// Swap and backup files editors keep next to the file (`.env.swp` would match `.env.*`).
pub fn is_editor_temp(name: &str) -> bool {
    let n = name.to_lowercase();
    [".swp", ".swo", ".swx", ".tmp", "~", ".kate-swp", "___jb_tmp___", "___jb_old___", ".crswap"].iter().any(|s| n.ends_with(s))
}

/// Does the path `rel` (relative to the working folder, `/` separated) match one of the patterns?
pub fn matches(patterns: &[Pattern], rel: &str, case_insensitive: bool) -> bool {
    let rel = rel.replace('\\', "/");
    let (dir, name) = rel.rsplit_once('/').unwrap_or(("", rel.as_str()));
    if is_editor_temp(name) {
        return false;
    }
    let same_dir = |d: &str| if case_insensitive { d.eq_ignore_ascii_case(dir) } else { d == dir };
    patterns.iter().any(|p| same_dir(&p.dir) && glob_match(&p.name, name, case_insensitive))
}

/// Folder names are compared without case on Windows and macOS (their usual file systems).
pub fn case_insensitive_fs() -> bool {
    cfg!(any(windows, target_os = "macos"))
}

// ---------------------------------------------------------------------------------------------
// debounce
// ---------------------------------------------------------------------------------------------

/// Collects the files of a burst of events; the burst ends when `quiet` has passed without another event.
#[derive(Debug)]
pub struct Debouncer {
    quiet: Duration,
    last: Option<Instant>,
    touched: BTreeMap<String, ()>,
}

impl Debouncer {
    pub fn new(quiet: Duration) -> Self {
        Self { quiet, last: None, touched: BTreeMap::new() }
    }

    pub fn event(&mut self, now: Instant, rel: String) {
        self.last = Some(now);
        self.touched.insert(rel, ());
    }

    /// When the current burst ends if nothing else comes.
    pub fn deadline(&self) -> Option<Instant> {
        self.last.map(|t| t + self.quiet)
    }

    /// The files of the burst, once it is over (`None` while it goes on, or when there is none).
    pub fn take(&mut self, now: Instant) -> Option<Vec<String>> {
        let due = self.deadline()?;
        if now < due {
            return None;
        }
        self.last = None;
        Some(std::mem::take(&mut self.touched).into_keys().collect())
    }

    pub fn clear(&mut self) {
        self.last = None;
        self.touched.clear();
    }
}

// ---------------------------------------------------------------------------------------------
// hashes
// ---------------------------------------------------------------------------------------------

/// File (its key, see [`file_key`]) -> hash of its content.
pub type Snapshot = HashMap<String, u64>;

/// FNV-1a over the bytes.
pub fn hash_bytes(b: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for x in b {
        h ^= *x as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

/// `None`: the file is not there (or cannot be read).
pub fn hash_file(p: &Path) -> Option<u64> {
    std::fs::read(p).ok().map(|b| hash_bytes(&b))
}

/// How a relative path is remembered (folded where names ignore case).
pub fn file_key(rel: &str, case_insensitive: bool) -> String {
    let r = rel.replace('\\', "/");
    if case_insensitive { r.to_lowercase() } else { r }
}

/// The files of `fresh` (key, hash now) whose content differs from the snapshot, or that appeared or disappeared; the
/// snapshot takes the new hashes. Same content (an unchanged save) is no change.
pub fn changed_files(snap: &mut Snapshot, fresh: &[(String, Option<u64>)]) -> Vec<String> {
    let mut out = vec![];
    for (key, now) in fresh {
        let before = snap.get(key).copied();
        if before != *now {
            out.push(key.clone());
        }
        match now {
            Some(h) => {
                snap.insert(key.clone(), *h);
            }
            None => {
                snap.remove(key);
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------------------------
// crash loop
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CrashVerdict {
    /// Not within the window of an automatic restart: the watcher goes as for any crash.
    Unrelated,
    /// Right after an automatic restart: keep watching (the next fix of the file restarts it again).
    Quick,
    /// The second quick crash in a row: automatic restarts are paused.
    Paused,
}

/// "If a service crashes within 10 s after an auto restart, twice in a row, stop auto-restarting it until the user
/// starts it by hand."
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CrashGuard {
    /// When the last automatic restart happened, until the crash that follows it (or the next restart).
    last_auto_ms: Option<u64>,
    quick: u32,
    pub paused: bool,
}

impl CrashGuard {
    pub fn on_auto_restart(&mut self, now: u64) {
        // the restart before this one did not end in a crash: the row is broken
        if self.last_auto_ms.is_some() {
            self.quick = 0;
        }
        self.last_auto_ms = Some(now);
    }

    /// The restarted service's new run began: the window counts from here (the start itself can take a while: a shell, a
    /// busy machine).
    pub fn on_started(&mut self, now: u64) {
        if self.last_auto_ms.is_some() {
            self.last_auto_ms = Some(now);
        }
    }

    pub fn on_crash(&mut self, now: u64) -> CrashVerdict {
        let quick = self.last_auto_ms.take().is_some_and(|t| now.saturating_sub(t) < CRASH_WINDOW_MS);
        if !quick {
            self.quick = 0;
            return CrashVerdict::Unrelated;
        }
        self.quick += 1;
        if self.quick >= CRASHES_TO_PAUSE {
            self.paused = true;
            CrashVerdict::Paused
        } else {
            CrashVerdict::Quick
        }
    }

    /// The user started the service: everything starts over.
    pub fn on_manual_start(&mut self) {
        *self = Self::default();
    }
}

// ---------------------------------------------------------------------------------------------
// Kovra's own operations
// ---------------------------------------------------------------------------------------------

/// Is one of the busy folders (normalised: a branch switch, a git operation of the Git page) the service's worktree, or
/// a folder its working folder is in?
pub fn busy_covers<'a>(busy: impl IntoIterator<Item = &'a String>, worktree: &str, cwd: &str) -> bool {
    busy.into_iter().any(|d| d == worktree || d == cwd || cwd.starts_with(&format!("{}/", d.trim_end_matches('/'))))
}

fn kovra_busy(inner: &Inner, spec: &Spec) -> bool {
    let (w, c) = (crate::paths::norm_path(&spec.worktree), crate::paths::norm_path(&spec.cwd));
    let switching = inner.switching.lock().unwrap();
    let git = inner.git_busy.lock().unwrap();
    busy_covers(switching.iter().chain(git.iter()), &w, &c)
}

// ---------------------------------------------------------------------------------------------
// log line
// ---------------------------------------------------------------------------------------------

/// `[Kovra] .env 已变动，重启服务` with up to three file names.
pub fn restart_line(files: &[String]) -> String {
    let shown: Vec<&str> = files.iter().take(3).map(String::as_str).collect();
    let more = files.len().saturating_sub(3);
    if crate::i18n::is_en() {
        let list = shown.join(", ");
        if more > 0 { format!("[Kovra] {list} and {more} more changed, restarting") } else { format!("[Kovra] {list} changed, restarting") }
    } else {
        let list = shown.join("、");
        if more > 0 { format!("[Kovra] {list} 等 {} 个文件已变动，重启服务", files.len()) } else { format!("[Kovra] {list} 已变动，重启服务") }
    }
}

pub fn paused_line() -> String {
    tr!("[Kovra] 自动重启后连续崩溃，已暂停自动重启", "[Kovra] Crashed twice right after automatic restarts; automatic restart is paused").into()
}

// ---------------------------------------------------------------------------------------------
// the OS watcher
// ---------------------------------------------------------------------------------------------

/// One watched folder: the spellings an event's folder can come in (as given, and where it really is: macOS reports
/// `/private/var/…` for `/var/…`), and where it is relative to the working folder.
struct WatchedDir {
    forms: Vec<String>,
    rel: String,
}

/// Turns an event's path into the path relative to the working folder, when its folder is a watched one.
struct Matcher {
    dirs: Vec<WatchedDir>,
    patterns: Vec<Pattern>,
    ci: bool,
}

impl Matcher {
    fn rel_of(&self, path: &Path) -> Option<String> {
        let name = path.file_name()?.to_string_lossy().into_owned();
        let parent = norm_path_with(&path.parent()?.to_string_lossy(), self.ci);
        let d = self.dirs.iter().find(|d| d.forms.contains(&parent))?;
        let rel = if d.rel.is_empty() { name } else { format!("{}/{}", d.rel, name) };
        matches(&self.patterns, &rel, self.ci).then_some(rel)
    }
}

/// The watcher of one service: one OS watch per folder the patterns name, non-recursive.
struct OsWatch {
    _watcher: notify_fs::RecommendedWatcher,
}

/// Start watching; the paths (relative to the working folder) of matching events go to `tx`. Folders that are not there
/// are left out.
fn os_watch(cwd: &Path, patterns: &[Pattern], tx: mpsc::UnboundedSender<String>) -> Result<(OsWatch, Vec<(PathBuf, String)>), String> {
    use notify_fs::{RecursiveMode, Watcher};
    let ci = case_insensitive_fs();
    let mut rels: Vec<String> = patterns.iter().map(|p| p.dir.clone()).collect();
    rels.sort();
    rels.dedup();
    let mut dirs = vec![];
    let mut watched = vec![];
    for rel in rels {
        let dir = if rel.is_empty() { cwd.to_path_buf() } else { cwd.join(&rel) };
        if !dir.is_dir() {
            continue;
        }
        let mut forms = vec![norm_path_with(&dir.to_string_lossy(), ci)];
        if let Ok(real) = std::fs::canonicalize(&dir) {
            let f = norm_path_with(&real.to_string_lossy(), ci);
            if !forms.contains(&f) {
                forms.push(f);
            }
        }
        dirs.push(WatchedDir { forms, rel: rel.clone() });
        watched.push((dir, rel));
    }
    let matcher = Matcher { dirs, patterns: patterns.to_vec(), ci };
    let mut watcher = notify_fs::recommended_watcher(move |res: notify_fs::Result<notify_fs::Event>| {
        let Ok(ev) = res else { return };
        if matches!(ev.kind, notify_fs::EventKind::Access(_)) {
            return;
        }
        for p in &ev.paths {
            if let Some(rel) = matcher.rel_of(p) {
                let _ = tx.send(rel);
            }
        }
    })
    .map_err(|e| trf!("无法监听文件变化：{e}", "Couldn't watch for file changes: {e}"))?;
    for (dir, _) in &watched {
        watcher.watch(dir, RecursiveMode::NonRecursive).map_err(|e| trf!("无法监听文件变化：{e}", "Couldn't watch for file changes: {e}"))?;
    }
    Ok((OsWatch { _watcher: watcher }, watched))
}

/// Hashes of every file in the watched folders that matches a pattern.
fn scan(cwd: &Path, watched: &[(PathBuf, String)], patterns: &[Pattern]) -> Snapshot {
    let ci = case_insensitive_fs();
    let mut snap = Snapshot::new();
    for (dir, rel) in watched {
        let Ok(rd) = std::fs::read_dir(dir) else { continue };
        for e in rd.flatten() {
            if !e.file_type().is_ok_and(|t| t.is_file()) {
                continue;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            let r = if rel.is_empty() { name } else { format!("{rel}/{name}") };
            if matches(patterns, &r, ci)
                && let Some(h) = hash_file(&cwd.join(&r))
            {
                snap.insert(file_key(&r, ci), h);
            }
        }
    }
    snap
}

// ---------------------------------------------------------------------------------------------
// per-service state and its task
// ---------------------------------------------------------------------------------------------

/// What a started service is watched with.
#[derive(Debug, Clone, PartialEq)]
pub struct Spec {
    /// The working folder the service runs in.
    pub cwd: String,
    pub worktree: String,
    pub patterns: Option<Vec<String>>,
}

#[derive(Default)]
struct KeyState {
    spec: Option<Spec>,
    guard: CrashGuard,
    /// An automatic restart is under way: the start it makes is not the user's.
    auto_pending: bool,
    last_restart_ms: Option<u64>,
    last_files: Vec<String>,
}

struct Slot {
    st: Arc<Mutex<KeyState>>,
    /// Bumped when the spec changes: the watcher is built again. Dropping it (with the supervisor) ends the task.
    version: watch::Sender<u64>,
}

/// The services that were started, by key.
#[derive(Default)]
pub(crate) struct CfgWatches {
    slots: Mutex<HashMap<String, Slot>>,
}

/// What the service page shows about the setting.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct AutoRestartInfo {
    pub patterns: Vec<String>,
    /// Crashed twice right after automatic restarts: paused until the user starts it.
    pub paused: bool,
    pub last_restart_ms: Option<u64>,
    pub last_files: Vec<String>,
}

impl Supervisor {
    /// A start of the service was queued (`start_keys`): remember what it runs with, and start following it. A start that
    /// is not one of the automatic restarts is the user's: it ends a pause.
    pub(crate) fn cfg_arm(&self, key: &str, spec: Spec, entry: &Arc<Entry>) {
        let mut slots = self.inner.cfg.slots.lock().unwrap();
        if let Some(slot) = slots.get(key) {
            let mut st = slot.st.lock().unwrap();
            if st.auto_pending {
                st.auto_pending = false;
            } else {
                st.guard.on_manual_start();
            }
            if st.spec.as_ref() != Some(&spec) {
                st.spec = Some(spec);
                slot.version.send_modify(|g| *g += 1);
            }
            return;
        }
        let st = Arc::new(Mutex::new(KeyState { spec: Some(spec), ..Default::default() }));
        let (version, gen_rx) = watch::channel(0u64);
        let task = Task {
            inner: Arc::downgrade(&self.inner),
            key: key.to_string(),
            st: st.clone(),
            entry: Arc::downgrade(entry),
            status_rx: entry.status_tx.subscribe(),
            gen_rx,
            seen: ServiceStatus::Running,
        };
        slots.insert(key.to_string(), Slot { st, version });
        self.inner.handle.spawn(task.run());
    }

    /// The project's file changed (`emit_envs_changed`): a service whose setting changed gets its watcher built again.
    pub(crate) fn cfg_project_changed(&self, project_id: &str) {
        let prefix = format!("{project_id}::");
        let any = self.inner.cfg.slots.lock().unwrap().keys().any(|k| k.starts_with(&prefix));
        if !any {
            return;
        }
        let weak = Arc::downgrade(&self.inner);
        let id = project_id.to_string();
        self.inner.handle.spawn_blocking(move || {
            let Some(inner) = weak.upgrade() else { return };
            let Ok(project) = Supervisor { inner: inner.clone() }.store().get_project(&id) else { return };
            let slots = inner.cfg.slots.lock().unwrap();
            for (key, slot) in slots.iter().filter(|(k, _)| k.starts_with(&prefix)) {
                let Some((_, _, short)) = envs::parse_key(key) else { continue };
                let Some((repo, service)) = short.split_once('/') else { continue };
                // (services defined in the repository's own file are not in the project file: they keep what they started with)
                let Some(def) = project.repos.iter().find(|r| r.name == repo).and_then(|r| r.services.get(service)) else { continue };
                let mut st = slot.st.lock().unwrap();
                if let Some(spec) = st.spec.as_mut()
                    && spec.patterns != def.restart_on_change
                {
                    spec.patterns = def.restart_on_change.clone();
                    slot.version.send_modify(|g| *g += 1);
                }
            }
        });
    }

    /// The services whose key begins with `prefix` are gone: their watchers end.
    pub(crate) fn cfg_forget(&self, prefix: &str) {
        self.inner.cfg.slots.lock().unwrap().retain(|k, _| !k.starts_with(prefix));
    }

    /// The setting as the service page shows it (`None`: off).
    pub(crate) fn auto_restart_info(&self, key: &str, def: &ServiceDef) -> Option<AutoRestartInfo> {
        let patterns = def.restart_on_change.clone()?;
        let slots = self.inner.cfg.slots.lock().unwrap();
        let Some(slot) = slots.get(key) else { return Some(AutoRestartInfo { patterns, ..Default::default() }) };
        let st = slot.st.lock().unwrap();
        Some(AutoRestartInfo { patterns, paused: st.guard.paused, last_restart_ms: st.last_restart_ms, last_files: st.last_files.clone() })
    }
}

struct Task {
    inner: Weak<Inner>,
    key: String,
    st: Arc<Mutex<KeyState>>,
    entry: Weak<Entry>,
    status_rx: watch::Receiver<ServiceStatus>,
    gen_rx: watch::Receiver<u64>,
    /// The status the watching session last looked at (a crash is counted once, when the status becomes Crashed).
    seen: ServiceStatus,
}

/// How a watching session ended.
enum Exit {
    /// The supervisor is gone.
    Stop,
    /// Back to waiting (the service stopped, crashed or got paused; or the setting changed).
    Idle,
}

impl Task {
    async fn run(mut self) {
        loop {
            // ---- idle: wait for a running service that has the setting ----
            let spec = loop {
                let Some(entry) = self.entry.upgrade() else { return };
                let running = entry.status() == ServiceStatus::Running;
                drop(entry);
                let spec = {
                    let st = self.st.lock().unwrap();
                    st.spec.clone().filter(|s| !st.guard.paused && s.patterns.as_ref().is_some_and(|p| !p.is_empty()))
                };
                if running && let Some(spec) = spec {
                    break spec;
                }
                tokio::select! {
                    r = self.status_rx.changed() => if r.is_err() { return },
                    r = self.gen_rx.changed() => if r.is_err() { return },
                }
            };
            match self.watch(spec).await {
                Exit::Stop => return,
                Exit::Idle => continue,
            }
        }
    }

    /// The service's status moved while it was watched: go on, or end the session.
    fn on_status(&mut self) -> Option<Exit> {
        let Some(entry) = self.entry.upgrade() else { return Some(Exit::Stop) };
        let status = *self.status_rx.borrow_and_update();
        let was = std::mem::replace(&mut self.seen, status);
        if status == ServiceStatus::Starting && !was.is_active() {
            self.st.lock().unwrap().guard.on_started(now_ms());
        }
        // queued (waiting for what it waits for) counts as on its way
        if status.is_active() || entry.pending() {
            return None;
        }
        if status != ServiceStatus::Crashed {
            return Some(Exit::Idle);
        }
        // still the same crash (the runtime of a crashed service is updated again: its CPU figures are cleared)
        if was == ServiceStatus::Crashed {
            return None;
        }
        let verdict = self.st.lock().unwrap().guard.on_crash(now_ms());
        match verdict {
            CrashVerdict::Quick => None,
            CrashVerdict::Unrelated => Some(Exit::Idle),
            CrashVerdict::Paused => {
                entry.logs.push(paused_line());
                entry.logs.flush();
                if let Some(inner) = self.inner.upgrade() {
                    inner.sink.emit(Event::AutoRestart(AutoRestartEvent { key: self.key.clone(), files: vec![], paused: true }));
                    self.envs_changed(&inner);
                }
                Some(Exit::Idle)
            }
        }
    }

    fn envs_changed(&self, inner: &Inner) {
        if let Some((project, _, _)) = envs::parse_key(&self.key) {
            inner.sink.emit(Event::EnvsChanged(EnvsChanged { project_id: project.to_string() }));
        }
    }

    async fn watch(&mut self, spec: Spec) -> Exit {
        self.seen = ServiceStatus::Running;
        let patterns: Vec<Pattern> = spec.patterns.iter().flatten().filter_map(|p| parse_pattern(p)).collect();
        let cwd = PathBuf::from(&spec.cwd);
        let ci = case_insensitive_fs();
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let watched = match os_watch(&cwd, &patterns, tx) {
            Ok((w, watched)) => Some((w, watched)),
            Err(e) => {
                eprintln!("[kovra] {}: {e}", self.key);
                None
            }
        };
        let Some((_watch, watched)) = watched else {
            // nothing to watch with: wait until something changes
            tokio::select! {
                r = self.status_rx.changed() => if r.is_err() { return Exit::Stop },
                r = self.gen_rx.changed() => if r.is_err() { return Exit::Stop },
            }
            return Exit::Idle;
        };
        let rescan = |cwd: PathBuf, watched: Vec<(PathBuf, String)>, patterns: Vec<Pattern>| tokio::task::spawn_blocking(move || scan(&cwd, &watched, &patterns));
        let mut snap = rescan(cwd.clone(), watched.clone(), patterns.clone()).await.unwrap_or_default();
        let mut deb = Debouncer::new(QUIET);
        // a Kovra operation in the folder was seen: its end is looked for, then the hashes are taken again
        let mut busy_seen = false;
        loop {
            let deadline = deb.deadline();
            tokio::select! {
                r = self.status_rx.changed() => {
                    if r.is_err() {
                        return Exit::Stop;
                    }
                    if let Some(exit) = self.on_status() {
                        return exit;
                    }
                }
                r = self.gen_rx.changed() => {
                    return if r.is_err() { Exit::Stop } else { Exit::Idle };
                }
                Some(rel) = rx.recv() => deb.event(Instant::now(), rel),
                _ = tokio::time::sleep_until(deadline.unwrap_or_else(Instant::now).into()), if deadline.is_some() => {
                    let Some(touched) = deb.take(Instant::now()) else { continue };
                    let Some(inner) = self.inner.upgrade() else { return Exit::Stop };
                    if busy_seen || kovra_busy(&inner, &spec) {
                        busy_seen = true;
                        continue;
                    }
                    let c2 = cwd.clone();
                    let fresh: Vec<(String, Option<u64>, String)> = tokio::task::spawn_blocking(move || {
                        touched.into_iter().map(|rel| (file_key(&rel, ci), hash_file(&c2.join(&rel)), rel)).collect()
                    })
                    .await
                    .unwrap_or_default();
                    let pairs: Vec<(String, Option<u64>)> = fresh.iter().map(|(k, h, _)| (k.clone(), *h)).collect();
                    let changed = changed_files(&mut snap, &pairs);
                    if changed.is_empty() || self.st.lock().unwrap().guard.paused {
                        continue;
                    }
                    let mut files: Vec<String> = fresh
                        .iter()
                        .filter(|(k, _, _)| changed.contains(k))
                        .map(|(_, _, rel)| Path::new(rel).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| rel.clone()))
                        .collect();
                    files.dedup();
                    self.restart(&inner, files).await;
                    // what the restart did to the status (it may already have crashed)
                    if let Some(exit) = self.on_status() {
                        return exit;
                    }
                }
                _ = tokio::time::sleep(BUSY_POLL), if busy_seen => {
                    let Some(inner) = self.inner.upgrade() else { return Exit::Stop };
                    if !kovra_busy(&inner, &spec) {
                        // the operation is over: what it changed is the new state, not a reason to restart
                        busy_seen = false;
                        deb.clear();
                        snap = rescan(cwd.clone(), watched.clone(), patterns.clone()).await.unwrap_or_default();
                    }
                }
            }
        }
    }

    async fn restart(&mut self, inner: &Arc<Inner>, files: Vec<String>) {
        let now = now_ms();
        if let Some(entry) = self.entry.upgrade() {
            entry.logs.push(restart_line(&files));
            entry.logs.flush();
        }
        {
            let mut st = self.st.lock().unwrap();
            st.guard.on_auto_restart(now);
            st.auto_pending = true;
            st.last_restart_ms = Some(now);
            st.last_files = files.clone();
        }
        inner.sink.emit(Event::AutoRestart(AutoRestartEvent { key: self.key.clone(), files, paused: false }));
        let r = Supervisor { inner: inner.clone() }.restart_service(&self.key).await;
        self.st.lock().unwrap().auto_pending = false;
        // what follows is the new run (its start counts for the crash window, see on_status)
        self.seen = ServiceStatus::NotStarted;
        if let Err(e) = r
            && let Some(entry) = self.entry.upgrade()
        {
            entry.logs.push(trf!("[Kovra] 自动重启失败：{e}", "[Kovra] Automatic restart failed: {e}"));
            entry.logs.flush();
        }
        self.envs_changed(inner);
    }
}

// ---------------------------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::launchers::SPECS;

    fn pats(list: &[&str]) -> Vec<Pattern> {
        list.iter().map(|p| parse_pattern(p).unwrap()).collect()
    }

    #[test]
    fn glob_matches_within_one_name() {
        assert!(glob_match(".env", ".env", false));
        assert!(!glob_match(".env", ".env.local", false));
        assert!(glob_match(".env.*", ".env.local", false));
        assert!(glob_match(".env.*", ".env.", false), "* matches nothing as well");
        assert!(!glob_match(".env.*", ".env", false));
        assert!(glob_match("application*.yml", "application.yml", false));
        assert!(glob_match("application*.yml", "application-dev.yml", false));
        assert!(!glob_match("application*.yml", "application-dev.yaml", false));
        assert!(glob_match("*", "anything", false));
        assert!(glob_match("a*b*c", "a-x-b-y-c", false));
        assert!(!glob_match("a*b*c", "a-x-c-y-b", false));
        assert!(!glob_match("ab*ba", "aba", false), "the two ends may not overlap");
        assert!(glob_match("*.properties", "app.properties", false));
        // case
        assert!(!glob_match(".ENV", ".env", false));
        assert!(glob_match(".ENV", ".env", true));
        assert!(glob_match("Application*.YML", "application-dev.yml", true));
    }

    #[test]
    fn patterns_are_relative_with_literal_folders() {
        assert_eq!(parse_pattern(".env"), Some(Pattern { dir: "".into(), name: ".env".into() }));
        assert_eq!(parse_pattern(" src/main/resources/application*.yml "), Some(Pattern { dir: "src/main/resources".into(), name: "application*.yml".into() }));
        assert_eq!(parse_pattern("config\\app.env"), Some(Pattern { dir: "config".into(), name: "app.env".into() }));
        for bad in ["", "  ", "/etc/app.env", "C:/x/.env", "**/.env", "src/**/a.yml", "../.env", "a//b", "./.env", "src/*/a.yml"] {
            assert!(parse_pattern(bad).is_none(), "{bad:?} is refused");
            assert!(pattern_error(bad).is_some());
        }
        assert!(check_patterns(&[".env".into(), "src/main/resources/application*.yml".into()]).is_ok());
        assert!(check_patterns(&[".env".into(), "**/x".into()]).is_err());
    }

    #[test]
    fn a_path_matches_only_in_its_own_folder() {
        let p = pats(&[".env", ".env.*", "src/main/resources/application*.yml"]);
        assert!(matches(&p, ".env", false));
        assert!(matches(&p, ".env.local", false));
        assert!(matches(&p, "src/main/resources/application-dev.yml", false));
        assert!(matches(&p, "src\\main\\resources\\application.yml", false));
        assert!(!matches(&p, "sub/.env", false), "not recursive");
        assert!(!matches(&p, "src/main/application.yml", false));
        assert!(!matches(&p, "main.py", false));
        assert!(!matches(&p, ".env.swp", false), "editor swap files never count");
        assert!(!matches(&p, ".env.local~", false));
        assert!(!matches(&p, "SRC/main/resources/application.yml", false));
        assert!(matches(&p, "SRC/main/resources/Application.yml", true));
    }

    #[test]
    fn editor_temp_files() {
        for n in [".env.swp", ".env.tmp", ".env~", ".env.local___jb_tmp___", "x.kate-swp"] {
            assert!(is_editor_temp(n), "{n}");
        }
        for n in [".env", ".env.local", "application.yml"] {
            assert!(!is_editor_temp(n), "{n}");
        }
    }

    fn def(launcher: Option<&str>) -> ServiceDef {
        ServiceDef { launcher: launcher.map(String::from), ..Default::default() }
    }

    #[test]
    fn default_patterns_follow_the_launch_preset() {
        for py in ["django", "fastapi", "flask", "streamlit", "uvicorn", "python-script"] {
            assert_eq!(default_restart_patterns(&def(Some(py))), [".env", ".env.*"], "{py}");
        }
        for sp in ["spring-boot-maven", "spring-boot-gradle"] {
            assert_eq!(
                default_restart_patterns(&def(Some(sp))),
                ["src/main/resources/application*.yml", "src/main/resources/application*.yaml", "src/main/resources/application*.properties", ".env"],
                "{sp}"
            );
        }
        for be in ["go", "node", "nestjs", "rust", "dotnet", "rails", "laravel", "quarkus-maven", "quarkus-gradle", "micronaut"] {
            assert_eq!(default_restart_patterns(&def(Some(be))), [".env", ".env.*"], "{be}");
        }
        // a hand-written command
        assert_eq!(default_restart_patterns(&def(Some("custom"))), [".env", ".env.*"]);
        assert_eq!(default_restart_patterns(&def(None)), [".env", ".env.*"]);
        // front ends that read their configuration again themselves
        for fe in ["vite", "next", "nuxt", "astro", "remix", "umi"] {
            assert!(default_restart_patterns(&def(Some(fe))).is_empty(), "{fe}");
        }
        // front ends that read `.env` only when they start
        for fe in ["cra", "vue-cli", "angular"] {
            assert_eq!(default_restart_patterns(&def(Some(fe))), [".env", ".env.*"], "{fe}");
        }
        // every preset has an answer, and every default is a valid pattern
        for s in SPECS {
            for p in restart_patterns_for(Some(s.id)) {
                assert!(parse_pattern(p).is_some(), "{} {p}", s.id);
            }
        }
        // the self-reloading list only names presets that exist
        for id in SELF_RELOADING {
            assert!(SPECS.iter().any(|s| s.id == *id), "{id}");
        }
    }

    #[test]
    fn a_burst_is_one_change_after_a_quiet_second() {
        let t0 = Instant::now();
        let ms = |n: u64| t0 + Duration::from_millis(n);
        let mut d = Debouncer::new(QUIET);
        assert_eq!(d.deadline(), None);
        assert_eq!(d.take(ms(5000)), None, "nothing happened");
        // five writes within 300 ms
        for (i, at) in [0u64, 60, 120, 200, 290].iter().enumerate() {
            d.event(ms(*at), if i % 2 == 0 { ".env".into() } else { ".env.local".into() });
        }
        assert_eq!(d.deadline(), Some(ms(1290)));
        assert_eq!(d.take(ms(1000)), None, "still within the quiet second after the last event");
        assert_eq!(d.take(ms(1290)), Some(vec![".env".to_string(), ".env.local".to_string()]), "one burst, files merged");
        assert_eq!(d.take(ms(5000)), None, "and only once");
        // an event that keeps coming pushes the end out
        d.event(ms(6000), ".env".into());
        d.event(ms(6900), ".env".into());
        assert_eq!(d.take(ms(7500)), None);
        assert_eq!(d.take(ms(7900)), Some(vec![".env".to_string()]));
        d.event(ms(9000), ".env".into());
        d.clear();
        assert_eq!(d.deadline(), None);
        assert_eq!(d.take(ms(20000)), None);
    }

    #[test]
    fn only_a_real_content_change_counts() {
        let mut snap = Snapshot::new();
        snap.insert(".env".into(), hash_bytes(b"A=1\n"));
        snap.insert("application.yml".into(), hash_bytes(b"x: 1\n"));
        // saved with the same content
        assert!(changed_files(&mut snap, &[(".env".into(), Some(hash_bytes(b"A=1\n")))]).is_empty());
        // a real change
        assert_eq!(changed_files(&mut snap, &[(".env".into(), Some(hash_bytes(b"A=2\n")))]), [".env"]);
        // and back to that new content: no change any more
        assert!(changed_files(&mut snap, &[(".env".into(), Some(hash_bytes(b"A=2\n")))]).is_empty());
        // a file that appears
        assert_eq!(changed_files(&mut snap, &[(".env.local".into(), Some(hash_bytes(b"")))]), [".env.local"]);
        // a file that disappears
        assert_eq!(changed_files(&mut snap, &[("application.yml".into(), None)]), ["application.yml"]);
        assert!(!snap.contains_key("application.yml"));
        // created and deleted within one burst: nothing to restart for
        assert!(changed_files(&mut snap, &[("tmp.env".into(), None)]).is_empty());
        // several files: only the changed ones
        let got = changed_files(&mut snap, &[(".env".into(), Some(hash_bytes(b"A=2\n"))), (".env.local".into(), Some(hash_bytes(b"B=1")))]);
        assert_eq!(got, [".env.local"]);
        assert_ne!(hash_bytes(b"A=1"), hash_bytes(b"A=2"));
    }

    #[test]
    fn hashes_of_files_on_disk() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("src/main/resources")).unwrap();
        std::fs::write(d.path().join(".env"), "A=1").unwrap();
        std::fs::write(d.path().join(".env.swp"), "x").unwrap();
        std::fs::write(d.path().join("main.py"), "x").unwrap();
        std::fs::write(d.path().join("src/main/resources/application.yml"), "y").unwrap();
        let p = pats(&[".env", ".env.*", "src/main/resources/application*.yml"]);
        let watched = vec![(d.path().to_path_buf(), String::new()), (d.path().join("src/main/resources"), "src/main/resources".to_string())];
        let snap = scan(d.path(), &watched, &p);
        let mut keys: Vec<&String> = snap.keys().collect();
        keys.sort();
        assert_eq!(keys, [".env", "src/main/resources/application.yml"]);
        assert_eq!(snap[".env"], hash_bytes(b"A=1"));
        assert_eq!(hash_file(&d.path().join("missing")), None);
    }

    #[test]
    fn two_quick_crashes_in_a_row_pause() {
        let mut g = CrashGuard::default();
        // a crash without an automatic restart has nothing to do with it
        assert_eq!(g.on_crash(1_000), CrashVerdict::Unrelated);
        g.on_auto_restart(10_000);
        assert_eq!(g.on_crash(12_000), CrashVerdict::Quick);
        assert!(!g.paused);
        g.on_auto_restart(20_000);
        assert_eq!(g.on_crash(29_999), CrashVerdict::Paused);
        assert!(g.paused);
        // the window counts from when the new run began, not from when the restart was asked for
        g.on_manual_start();
        g.on_started(1_000);
        assert_eq!(g, CrashGuard::default(), "no automatic restart: nothing to count from");
        g.on_auto_restart(100_000);
        g.on_started(115_000);
        assert_eq!(g.on_crash(120_000), CrashVerdict::Quick, "a slow start does not hide the crash");
        // the user starts it: over
        g.on_manual_start();
        assert_eq!(g, CrashGuard::default());
    }

    #[test]
    fn a_slow_crash_or_a_good_restart_breaks_the_row() {
        let mut g = CrashGuard::default();
        g.on_auto_restart(0);
        assert_eq!(g.on_crash(5_000), CrashVerdict::Quick);
        // the next restart crashes only after the window
        g.on_auto_restart(10_000);
        assert_eq!(g.on_crash(20_000), CrashVerdict::Unrelated);
        g.on_auto_restart(30_000);
        assert_eq!(g.on_crash(31_000), CrashVerdict::Quick, "the row starts over");
        // a restart that ran fine (no crash before the next restart) breaks the row as well
        g.on_auto_restart(40_000);
        g.on_auto_restart(400_000);
        assert_eq!(g.on_crash(401_000), CrashVerdict::Quick);
        assert!(!g.paused);
        // a crash with no restart before it
        assert_eq!(g.on_crash(500_000), CrashVerdict::Unrelated);
    }

    #[test]
    fn kovra_operations_cover_the_worktree_and_folders_below() {
        let busy: Vec<String> = vec!["c:/x/api_682".into()];
        assert!(busy_covers(&busy, "c:/x/api_682", "c:/x/api_682"));
        assert!(busy_covers(&busy, "c:/x/api_682", "c:/x/api_682/backend"));
        assert!(!busy_covers(&busy, "c:/x/api", "c:/x/api"));
        assert!(!busy_covers(&busy, "c:/x/api_6", "c:/x/api_6"), "a prefix of the name is another folder");
        assert!(!busy_covers(&Vec::<String>::new(), "c:/x/api_682", "c:/x/api_682"));
    }

    #[test]
    fn the_log_line_names_up_to_three_files() {
        // (tests read Chinese, see i18n)
        assert_eq!(restart_line(&[".env".into()]), "[Kovra] .env 已变动，重启服务");
        assert_eq!(restart_line(&[".env".into(), "application.yml".into()]), "[Kovra] .env、application.yml 已变动，重启服务");
        assert_eq!(restart_line(&["a".into(), "b".into(), "c".into(), "d".into(), "e".into()]), "[Kovra] a、b、c 等 5 个文件已变动，重启服务");
        assert_eq!(paused_line(), "[Kovra] 自动重启后连续崩溃，已暂停自动重启");
    }

    /// Ten watching sessions (real OS watchers on ten folders, the real per-service task, status updates every 2 s as the
    /// CPU sampler sends them) and nothing that changes: the process stays idle. Measures the CPU of the whole process,
    /// so it runs on its own: `cargo test --lib cfgwatch::tests::ten_idle_watchers -- --ignored --nocapture`.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "measures the CPU of the whole test process: run alone"]
    async fn ten_idle_watchers_use_no_cpu() {
        let home = tempfile::tempdir().unwrap();
        let sup = Supervisor::new(crate::store::Store::new(home.path().join("home")), Arc::new(crate::events::NullSink), tokio::runtime::Handle::current());
        let dirs: Vec<tempfile::TempDir> = (0..10).map(|_| tempfile::tempdir().unwrap()).collect();
        let mut entries = vec![];
        for (i, d) in dirs.iter().enumerate() {
            std::fs::write(d.path().join(".env"), "A=1").unwrap();
            let key = format!("p::main::r/s{i}");
            let entry = Entry::new(&key, sup.inner.sink.clone(), tokio::runtime::Handle::current());
            entry.update(|r| r.status = ServiceStatus::Running);
            let cwd = d.path().to_string_lossy().into_owned();
            sup.cfg_arm(&key, Spec { cwd: cwd.clone(), worktree: cwd, patterns: Some(vec![".env".into(), ".env.*".into()]) }, &entry);
            entries.push(entry);
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
        let cpu = || crate::process::stats::read(std::process::id()).map(|r| r.cpu_time).unwrap_or(0);
        let (c0, t0) = (cpu(), Instant::now());
        for _ in 0..5 {
            tokio::time::sleep(Duration::from_secs(2)).await;
            // what the CPU sampler of a running service sends every 2 s
            for e in &entries {
                e.update(|r| r.cpu_pct = Some(0.1));
            }
        }
        let pct = (cpu() - c0) as f64 / (t0.elapsed().as_secs_f64() * 10_000_000.0) * 100.0;
        eprintln!("[cfgwatch] 10 idle watchers over {:?}: {pct:.3}% of one core", t0.elapsed());
        // the watchers were live: a real change makes the first one restart (which fails here: there is no project)
        std::fs::write(dirs[0].path().join(".env"), "A=2").unwrap();
        let end = Instant::now() + Duration::from_secs(5);
        while sup.auto_restart_info("p::main::r/s0", &ServiceDef { restart_on_change: Some(vec![]), ..Default::default() }).unwrap().last_restart_ms.is_none() {
            assert!(Instant::now() < end, "the watcher did not see the change");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(pct < 1.0, "idle watchers cost {pct:.3}% of a core");
    }

    /// The real task on a real folder, with a service whose status the test sets: after a quick crash it keeps watching, also
    /// when the crashed service's runtime is updated again (its CPU figures are cleared), and the next change restarts again.
    /// (The restart itself fails here, there is no project; what counts is that it was attempted.)
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_crash_is_counted_once_and_the_watcher_stays() {
        let home = tempfile::tempdir().unwrap();
        let sup = Supervisor::new(crate::store::Store::new(home.path().join("home")), Arc::new(crate::events::NullSink), tokio::runtime::Handle::current());
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".env"), "A=1").unwrap();
        let key = "p::main::r/s";
        let entry = Entry::new(key, sup.inner.sink.clone(), tokio::runtime::Handle::current());
        entry.update(|r| r.status = ServiceStatus::Running);
        let cwd = dir.path().to_string_lossy().into_owned();
        sup.cfg_arm(key, Spec { cwd: cwd.clone(), worktree: cwd, patterns: Some(vec![".env".into()]) }, &entry);
        let def = ServiceDef { restart_on_change: Some(vec![]), ..Default::default() };
        let last = || sup.auto_restart_info(key, &def).unwrap().last_restart_ms;
        let wait_restart = |before: Option<u64>| async move {
            let end = Instant::now() + Duration::from_secs(6);
            while last() == before {
                assert!(Instant::now() < end, "no restart attempt");
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        };
        tokio::time::sleep(Duration::from_millis(800)).await;
        std::fs::write(dir.path().join(".env"), "A=2").unwrap();
        wait_restart(None).await;
        let first = last();
        // the restart "crashed" at once, and the crashed runtime is updated again a moment later
        entry.update(|r| r.status = ServiceStatus::Crashed);
        tokio::time::sleep(Duration::from_millis(300)).await;
        entry.update(|r| r.cpu_pct = None);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!sup.auto_restart_info(key, &def).unwrap().paused, "one quick crash does not pause");
        // still watching: the next change restarts again
        tokio::time::sleep(Duration::from_millis(20)).await;
        std::fs::write(dir.path().join(".env"), "A=3").unwrap();
        wait_restart(first).await;
        // and the second quick crash pauses
        entry.update(|r| r.status = ServiceStatus::Running);
        tokio::time::sleep(Duration::from_millis(100)).await;
        entry.update(|r| r.status = ServiceStatus::Crashed);
        let end = Instant::now() + Duration::from_secs(3);
        while !sup.auto_restart_info(key, &def).unwrap().paused {
            assert!(Instant::now() < end, "not paused");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(entry.logs.get(None, 100).iter().any(|l| l.text == paused_line()));
        // paused: a further change restarts nothing
        let second = last();
        std::fs::write(dir.path().join(".env"), "A=4").unwrap();
        tokio::time::sleep(Duration::from_millis(2000)).await;
        assert_eq!(last(), second);
    }

    #[test]
    fn an_old_project_file_loads_and_saves_without_the_field() {
        use crate::model::Project;
        let y = "id: p\nname: P\nrepos:\n- name: api\n  path: C:/x/api\n  services:\n    api:\n      launcher: fastapi\n      port: 8000\n";
        let p: Project = serde_yaml::from_str(y).unwrap();
        assert_eq!(p.repos[0].services["api"].restart_on_change, None);
        let out = serde_yaml::to_string(&p).unwrap();
        assert!(!out.contains("restart_on_change"), "{out}");
        // on, with its patterns: written and read back
        let mut on = p.clone();
        on.repos[0].services.get_mut("api").unwrap().restart_on_change = Some(vec![".env".into(), ".env.*".into()]);
        let out = serde_yaml::to_string(&on).unwrap();
        assert!(out.contains("restart_on_change:\n      - .env\n      - .env.*\n"), "{out}");
        assert_eq!(serde_yaml::from_str::<Project>(&out).unwrap(), on);
    }
}
