//! Per-service log: a ring buffer of the plain text lines of its terminal, the log file, throttled event pushes and
//! ready-log matching. (The terminal itself, with colours and history, is what the window shows; this is the record.)

use crate::events::{Event, EventSink, LogBatch};
use regex::Regex;
use serde::Serialize;
use std::collections::VecDeque;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::runtime::Handle;
use tokio::sync::oneshot;

/// Pushes to the frontend are coalesced into batches of roughly this length.
pub const FLUSH_INTERVAL: Duration = Duration::from_millis(50);

/// Lines kept per service in memory (the terminal scrollback has the same size); the log file keeps everything.
pub const LOG_CAP: usize = 10_000;

/// Previous run archives kept per service (`<repo>__<service>.1.log` .. `.3.log`).
pub const LOG_ARCHIVES: u32 = 3;

/// Active log file size cap before rotating (20 MiB).
pub const MAX_LOG_FILE_BYTES: u64 = 20 * 1024 * 1024;

/// Maximum tail bytes read into memory by [`read_log_file`] (4 MiB).
const MAX_READ_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
pub struct LogLine {
    pub seq: u64,
    pub ts_ms: u64,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiskLogFile {
    pub path: String,
    pub env: String,
    pub repo: String,
    pub service: String,
    /// `0` = latest log file, `1` = previous run, `2` = 2 runs ago …
    pub archive: u32,
    pub size_bytes: u64,
    pub modified_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct DiskLogContent {
    pub path: String,
    pub lines: Vec<String>,
    pub total_lines: usize,
    pub truncated: bool,
    pub size_bytes: u64,
}

fn rotate_log(p: &Path, keep: u32) {
    if keep == 0 || !std::fs::metadata(p).map(|m| m.len() > 0).unwrap_or(false) {
        return;
    }
    let (Some(parent), Some(stem)) = (p.parent(), p.file_stem().and_then(|s| s.to_str())) else {
        return;
    };
    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("log");
    for i in (1..keep).rev() {
        let src = parent.join(format!("{stem}.{i}.{ext}"));
        if src.exists() {
            let dst = parent.join(format!("{stem}.{}.{ext}", i + 1));
            let _ = std::fs::remove_file(&dst);
            let _ = std::fs::rename(&src, &dst);
        }
    }
    let first = parent.join(format!("{stem}.1.{ext}"));
    let _ = std::fs::remove_file(&first);
    let _ = std::fs::rename(p, &first);
}

/// List non-empty persisted `.log` files under `<home>/logs/<project-id>/`, newest first.
pub fn list_project_log_files(project_logs_dir: &Path) -> Vec<DiskLogFile> {
    let Ok(envs) = std::fs::read_dir(project_logs_dir) else {
        return vec![];
    };
    let mut out = Vec::new();
    for env_entry in envs.flatten() {
        let env_path = env_entry.path();
        if !env_path.is_dir() {
            continue;
        }
        let env = env_entry.file_name().to_string_lossy().into_owned();
        let Ok(files) = std::fs::read_dir(&env_path) else {
            continue;
        };
        for file_entry in files.flatten() {
            let path = file_entry.path();
            if !path.is_file() || path.extension().and_then(|e| e.to_str()) != Some("log") {
                continue;
            }
            let Ok(meta) = file_entry.metadata() else {
                continue;
            };
            let size_bytes = meta.len();
            if size_bytes == 0 {
                continue;
            }
            let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or_default();
            let (base, archive) = match stem.rsplit_once('.') {
                Some((head, tail)) if !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit()) => {
                    (head, tail.parse::<u32>().unwrap_or(0))
                }
                _ => (stem, 0),
            };
            let (repo, service) = base
                .split_once("__")
                .map(|(r, s)| (r.to_string(), s.to_string()))
                .unwrap_or_else(|| (base.to_string(), String::new()));
            let modified_ms = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            out.push(DiskLogFile {
                path: path.to_string_lossy().into_owned(),
                env: env.clone(),
                repo,
                service,
                archive,
                size_bytes,
                modified_ms,
            });
        }
    }
    out.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms).then(a.archive.cmp(&b.archive)));
    out
}

/// Read the tail of a log file inside `logs_root` (rejects paths outside the Kovra logs directory).
/// Reads at most the last [`MAX_READ_BYTES`] of the file so huge logs never exhaust memory.
pub fn read_log_file(logs_root: &Path, path: &Path, tail_lines: usize) -> Result<DiskLogContent, String> {
    use std::io::{Read, Seek, SeekFrom};
    let root = std::fs::canonicalize(logs_root).map_err(|e| trf!("无法访问日志目录：{e}", "Couldn't access the log folder: {e}"))?;
    let target = std::fs::canonicalize(path).map_err(|e| trf!("无法打开日志文件：{e}", "Couldn't open the log file: {e}"))?;
    if !target.starts_with(&root) {
        return Err(tr!("只能读取 Kovra 日志目录内的文件", "Only files inside Kovra's log folder can be read").into());
    }
    let mut file = File::open(&target).map_err(|e| trf!("读取日志文件失败：{e}", "Reading the log file failed: {e}"))?;
    let size_bytes = file.metadata().map_err(|e| trf!("读取日志文件失败：{e}", "Reading the log file failed: {e}"))?.len();
    let sought = size_bytes > MAX_READ_BYTES;
    let start = size_bytes.saturating_sub(MAX_READ_BYTES);
    if sought {
        file.seek(SeekFrom::Start(start)).map_err(|e| trf!("读取日志文件失败：{e}", "Reading the log file failed: {e}"))?;
    }
    let mut bytes = Vec::with_capacity((size_bytes - start).min(MAX_READ_BYTES) as usize);
    file.take(MAX_READ_BYTES).read_to_end(&mut bytes).map_err(|e| trf!("读取日志文件失败：{e}", "Reading the log file failed: {e}"))?;
    let slice = if sought {
        match bytes.iter().position(|&b| b == b'\n') {
            Some(pos) => &bytes[pos + 1..],
            None => &bytes[..],
        }
    } else {
        &bytes[..]
    };
    let text = String::from_utf8_lossy(slice);
    let cap = tail_lines.clamp(1, 20_000);
    let mut ring = VecDeque::with_capacity(cap.min(1024));
    let mut total_lines = 0usize;
    for line in text.lines() {
        total_lines += 1;
        if ring.len() == cap {
            ring.pop_front();
        }
        ring.push_back(line.to_string());
    }
    let lines: Vec<String> = ring.into_iter().collect();
    let truncated = sought || total_lines > lines.len();
    Ok(DiskLogContent {
        path: target.to_string_lossy().into_owned(),
        lines,
        total_lines,
        truncated,
        size_bytes,
    })
}

struct ReadyWatch {
    re: Regex,
    tx: Option<oneshot::Sender<()>>,
}

struct Inner {
    buf: VecDeque<LogLine>,
    next_seq: u64,
    cap: usize,
    file: Option<BufWriter<File>>,
    file_path: Option<PathBuf>,
    file_bytes: u64,
    pending: Vec<LogLine>,
    flush_scheduled: bool,
    ready: Option<ReadyWatch>,
    /// `seq` of the first line of the current run (`None`: the service has not run yet).
    run_from: Option<u64>,
}

pub struct LogSink {
    key: String,
    events: Arc<dyn EventSink>,
    handle: Handle,
    inner: Mutex<Inner>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

impl LogSink {
    pub fn new(key: &str, events: Arc<dyn EventSink>, handle: Handle) -> Arc<Self> {
        Arc::new(Self {
            key: key.to_string(),
            events,
            handle,
            inner: Mutex::new(Inner {
                buf: VecDeque::new(),
                next_seq: 1,
                cap: LOG_CAP,
                file: None,
                file_path: None,
                file_bytes: 0,
                pending: Vec::new(),
                flush_scheduled: false,
                ready: None,
                run_from: None,
            }),
        })
    }

    /// Prepare for a new shell: clear the buffer and truncate the log file.
    /// `seq` keeps increasing so incremental readers never see duplicates.
    pub fn begin(&self, file: Option<&Path>, cap: usize) {
        let mut g = self.inner.lock().unwrap();
        g.buf.clear();
        g.cap = cap.max(1);
        g.pending.clear();
        g.file = None;
        g.file_path = file.map(|p| p.to_path_buf());
        g.file_bytes = 0;
        g.ready = None;
        if let Some(p) = file {
            if let Some(dir) = p.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            rotate_log(p, LOG_ARCHIVES);
            g.file = File::create(p).ok().map(BufWriter::new);
        }
    }

    /// Watch the lines for `re` (a command that is about to run): the receiver fires on the first line that matches.
    pub fn arm_ready(&self, re: Regex) -> oneshot::Receiver<()> {
        let (tx, rx) = oneshot::channel();
        self.inner.lock().unwrap().ready = Some(ReadyWatch { re, tx: Some(tx) });
        rx
    }

    /// Number the lines from `seq` on (a service that takes the place of a deleted one of the same key: readers that remember
    /// how far they got must not skip its lines).
    pub fn number_from(&self, seq: u64) {
        self.inner.lock().unwrap().next_seq = seq;
    }

    pub fn next_seq(&self) -> u64 {
        self.inner.lock().unwrap().next_seq
    }

    pub fn disarm_ready(&self) {
        self.inner.lock().unwrap().ready = None;
    }

    /// A new run of the service begins: the lines from here on are its log (the local API's `logs` reads only those).
    pub fn mark_run(&self) {
        let mut g = self.inner.lock().unwrap();
        g.run_from = Some(g.next_seq);
    }

    /// `seq` of the first line of the current run, once the service has run.
    pub fn run_from(&self) -> Option<u64> {
        self.inner.lock().unwrap().run_from
    }

    pub fn file_path(&self) -> Option<PathBuf> {
        self.inner.lock().unwrap().file_path.clone()
    }

    /// A finished line of plain text.
    pub fn push(self: &Arc<Self>, text: String) {
        let mut g = self.inner.lock().unwrap();
        let line = LogLine { seq: g.next_seq, ts_ms: now_ms(), text: text.clone() };
        g.next_seq += 1;
        if g.buf.len() >= g.cap {
            g.buf.pop_front();
        }
        g.buf.push_back(line.clone());
        g.pending.push(line);
        if let Some(w) = g.ready.as_mut()
            && w.tx.is_some()
            && w.re.is_match(&text)
            && let Some(tx) = w.tx.take()
        {
            let _ = tx.send(());
        }
        if g.file.is_some() {
            let line_bytes = text.len() as u64 + 1;
            if g.file_bytes > 0 && g.file_bytes.saturating_add(line_bytes) > MAX_LOG_FILE_BYTES {
                if let Some(mut f) = g.file.take() {
                    let _ = f.flush();
                }
                if let Some(p) = g.file_path.clone() {
                    rotate_log(&p, LOG_ARCHIVES);
                    g.file = File::create(&p).ok().map(BufWriter::new);
                }
                g.file_bytes = 0;
            }
            if let Some(f) = g.file.as_mut() {
                let _ = f.write_all(text.as_bytes());
                let _ = f.write_all(b"\n");
                g.file_bytes = g.file_bytes.saturating_add(line_bytes);
            }
        }
        if !g.flush_scheduled {
            g.flush_scheduled = true;
            let me = Arc::clone(self);
            self.handle.spawn(async move {
                tokio::time::sleep(FLUSH_INTERVAL).await;
                me.flush();
            });
        }
    }

    /// Emit pending lines as one batch and flush the file.
    pub fn flush(&self) {
        let lines = {
            let mut g = self.inner.lock().unwrap();
            g.flush_scheduled = false;
            if let Some(f) = g.file.as_mut() {
                let _ = f.flush();
            }
            std::mem::take(&mut g.pending)
        };
        if !lines.is_empty() {
            self.events.emit(Event::LogBatch(LogBatch { key: self.key.clone(), lines }));
        }
    }

    /// `after = None`: the last `limit` lines. `after = Some(n)`: the first `limit` lines with `seq > n`.
    pub fn get(&self, after: Option<u64>, limit: usize) -> Vec<LogLine> {
        let g = self.inner.lock().unwrap();
        match after {
            None => {
                let skip = g.buf.len().saturating_sub(limit);
                g.buf.iter().skip(skip).cloned().collect()
            }
            Some(n) => g.buf.iter().filter(|l| l.seq > n).take(limit).cloned().collect(),
        }
    }

    pub fn clear(&self) {
        let mut g = self.inner.lock().unwrap();
        g.buf.clear();
        g.pending.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::ChannelSink;

    fn sink() -> (Arc<LogSink>, tokio::sync::mpsc::UnboundedReceiver<Event>) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        (LogSink::new("k", Arc::new(ChannelSink(tx)), Handle::current()), rx)
    }

    #[tokio::test]
    async fn ring_buffer_caps_and_paginates() {
        let (s, _rx) = sink();
        s.begin(None, 3);
        for i in 0..5 {
            s.push(format!("l{i}"));
        }
        let all = s.get(None, 100);
        assert_eq!(all.iter().map(|l| l.text.as_str()).collect::<Vec<_>>(), ["l2", "l3", "l4"]);
        assert_eq!(all[0].seq, 3);
        let after = s.get(Some(3), 100);
        assert_eq!(after.len(), 2);
        assert_eq!(s.get(Some(3), 1).len(), 1);
        assert_eq!(s.get(None, 2).len(), 2);
        s.clear();
        assert!(s.get(None, 10).is_empty());
        s.push("x".into());
        assert_eq!(s.get(None, 10)[0].seq, 6, "seq keeps growing after clear");
    }

    #[tokio::test]
    async fn batches_are_coalesced() {
        let (s, mut rx) = sink();
        s.begin(None, 100);
        for i in 0..20 {
            s.push(format!("{i}"));
        }
        tokio::time::sleep(FLUSH_INTERVAL * 4).await;
        match rx.try_recv().unwrap() {
            Event::LogBatch(b) => assert_eq!(b.lines.len(), 20),
            _ => panic!("expected a log batch"),
        }
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn file_and_ready_match() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("x/y.log");
        let (s, _rx) = sink();
        s.begin(Some(&p), 100);
        let rx = s.arm_ready(Regex::new("Started .* in").unwrap());
        s.push("booting".into());
        s.push("Started App in 2s".into());
        tokio::time::timeout(Duration::from_secs(1), rx).await.unwrap().unwrap();
        s.flush();
        let text = std::fs::read_to_string(&p).unwrap();
        assert!(text.starts_with("booting\n"));
        // a new shell truncates the file
        s.begin(Some(&p), 100);
        s.flush();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "");
    }

    #[tokio::test]
    async fn ready_watch_can_be_armed_again_and_disarmed() {
        let (s, _rx) = sink();
        s.begin(None, 100);
        let mut a = s.arm_ready(Regex::new("up").unwrap());
        s.push("nothing yet".into());
        assert!(a.try_recv().is_err());
        s.push("it is up".into());
        assert!(a.try_recv().is_ok());
        let mut b = s.arm_ready(Regex::new("up").unwrap());
        s.disarm_ready();
        s.push("up again".into());
        assert!(b.try_recv().is_err(), "a disarmed watch never fires");
    }
}
