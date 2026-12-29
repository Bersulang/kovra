//! What the services did over time: when each run began and ended, its CPU and memory along the way and when it reported
//! errors. The process page draws this, so it is kept here and not in the window: a hidden or reloaded window misses nothing.
//!
//! Runs of Kovra's own services are told by the events that already go to the window ([`Recording`] listens in on them); the
//! processes that something else started are read by the loop ([`Supervisor::start_history`]) along with the last scan.
//! In memory only, and only the last two hours ([`KEEP_MS`]).

use crate::agentapi::logclass::{Level, classify, strip_ansi};
use crate::events::{Event, EventSink, SharedSink};
use crate::external::ExternalProc;
use crate::model::{ServiceRuntime, ServiceStatus};
use crate::process::stats::{self, TreeSampler};
use crate::supervisor::{Supervisor, now_ms};
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How far back it goes.
pub const KEEP_MS: u64 = 2 * 60 * 60 * 1000;
/// One reading in this time.
const EVERY: Duration = Duration::from_secs(5);
/// Readings closer than this to the last one add nothing.
const SPACING_MS: u64 = 4_000;
/// Marks of errors kept per run.
const MAX_ERRORS: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RunEnd {
    Stopped,
    Crashed,
}

/// `[ms since the epoch, percent of the whole machine (null: not known yet), bytes]`
type Point = (u64, Option<f64>, u64);

/// One run of a service.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Run {
    pub from: u64,
    /// `None`: it is running
    pub to: Option<u64>,
    pub end: Option<RunEnd>,
    pub code: Option<i32>,
    /// the process Kovra did not start that holds the service's port
    pub pid: Option<u32>,
    pub points: VecDeque<Point>,
    /// when it began to report an error
    pub errors: VecDeque<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ServiceHistory {
    pub key: String,
    /// the oldest first
    pub runs: Vec<Run>,
}

impl Run {
    fn new(from: u64, pid: Option<u32>) -> Self {
        Self { from, to: None, end: None, code: None, pid, points: VecDeque::new(), errors: VecDeque::new() }
    }
    fn push(&mut self, t: u64, cpu: Option<f64>, mem: u64) {
        if self.points.back().is_some_and(|p| t < p.0 + SPACING_MS) {
            return;
        }
        self.points.push_back((t, cpu, mem));
    }
    fn close(&mut self, at: u64, end: RunEnd, code: Option<i32>) {
        self.to = Some(at.max(self.from));
        self.end = Some(end);
        self.code = code;
    }
}

#[derive(Default)]
struct Track {
    runs: VecDeque<Run>,
    /// the level of the last line, which its continuation lines take over
    level: Option<Level>,
}

impl Track {
    fn open(&mut self) -> Option<&mut Run> {
        self.runs.back_mut().filter(|r| r.to.is_none())
    }
}

#[derive(Default)]
pub struct History {
    tracks: Mutex<HashMap<String, Track>>,
}

impl History {
    /// Kovra's own service is like this now.
    fn observe(&self, key: &str, rt: &ServiceRuntime, now: u64) {
        let mut g = self.tracks.lock().unwrap();
        if rt.status.is_active() {
            let t = g.entry(key.to_string()).or_default();
            // (it took the place of a process from outside)
            if let Some(r) = t.open().filter(|r| r.pid.is_some()) {
                r.close(now, RunEnd::Stopped, None);
            }
            if t.open().is_none() {
                t.runs.push_back(Run::new(rt.started_at_ms.unwrap_or(now), None));
                t.level = None;
            }
            if let (Some(r), Some(mem)) = (t.open(), rt.mem_bytes) {
                r.push(now, rt.cpu_pct, mem);
            }
        } else if let Some(r) = g.get_mut(key).and_then(Track::open).filter(|r| r.pid.is_none()) {
            let end = if rt.status == ServiceStatus::Crashed { RunEnd::Crashed } else { RunEnd::Stopped };
            r.close(rt.exited_at_ms.unwrap_or(now), end, rt.exit_code);
        }
    }

    fn lines(&self, key: &str, lines: &[crate::process::logbuf::LogLine]) {
        let mut g = self.tracks.lock().unwrap();
        let Some(t) = g.get_mut(key) else { return };
        for l in lines {
            let was = t.level;
            t.level = classify(&strip_ansi(&l.text), was);
            if t.level != Some(Level::Error) || was == Some(Level::Error) {
                continue;
            }
            // (the last words of a crash come in after its end)
            if let Some(r) = t.runs.back_mut().filter(|r| r.to.is_none_or(|to| l.ts_ms <= to + 1000)) {
                if r.errors.len() == MAX_ERRORS {
                    r.errors.pop_front();
                }
                r.errors.push_back(l.ts_ms);
            }
        }
    }

    /// The processes from outside that hold a port of a service, with the CPU of their trees.
    fn outside(&self, held: &[(&ExternalProc, Option<f64>)], now: u64) {
        let mut g = self.tracks.lock().unwrap();
        let mut seen: HashSet<&str> = HashSet::new();
        for (p, cpu) in held {
            for s in &p.services {
                let t = g.entry(s.key.clone()).or_default();
                match t.open() {
                    Some(r) if r.pid.is_none() => continue,
                    Some(r) if r.pid != Some(p.pid) || r.from != p.created_at => r.close(now, RunEnd::Stopped, None),
                    _ => {}
                }
                if t.open().is_none() {
                    t.runs.push_back(Run::new(p.created_at, Some(p.pid)));
                }
                if let Some(r) = t.open() {
                    r.push(now, *cpu, p.mem);
                }
                seen.insert(s.key.as_str());
            }
        }
        for (k, t) in g.iter_mut() {
            if let Some(r) = t.open().filter(|r| r.pid.is_some() && !seen.contains(k.as_str())) {
                r.close(now, RunEnd::Stopped, None);
            }
        }
    }

    /// Ends the runs of services that are gone, and lets go of what is too old.
    fn tidy(&self, active: &HashSet<String>, now: u64) {
        let old = now.saturating_sub(KEEP_MS);
        let mut g = self.tracks.lock().unwrap();
        for (k, t) in g.iter_mut() {
            if let Some(r) = t.open().filter(|r| r.pid.is_none() && !active.contains(k)) {
                r.close(now, RunEnd::Stopped, None);
            }
            t.runs.retain(|r| r.to.is_none_or(|to| to >= old));
            for r in &mut t.runs {
                while r.points.front().is_some_and(|p| p.0 < old) {
                    r.points.pop_front();
                }
                while r.errors.front().is_some_and(|e| *e < old) {
                    r.errors.pop_front();
                }
            }
        }
        g.retain(|_, t| !t.runs.is_empty());
    }

    /// The runs that were not over at `since`, with the readings and errors after it (everything without it).
    pub fn read(&self, since: Option<u64>) -> Vec<ServiceHistory> {
        let since = since.unwrap_or(0);
        let g = self.tracks.lock().unwrap();
        let mut all: Vec<ServiceHistory> = g
            .iter()
            .filter_map(|(key, t)| {
                let runs: Vec<Run> = t
                    .runs
                    .iter()
                    .filter(|r| r.to.is_none_or(|to| to >= since))
                    .map(|r| Run {
                        points: r.points.iter().filter(|p| p.0 > since).copied().collect(),
                        errors: r.errors.iter().filter(|e| **e > since).copied().collect(),
                        ..Run { points: VecDeque::new(), errors: VecDeque::new(), ..*r }
                    })
                    .collect();
                (!runs.is_empty()).then(|| ServiceHistory { key: key.clone(), runs })
            })
            .collect();
        all.sort_by(|a, b| a.key.cmp(&b.key));
        all
    }
}

/// Passes the events on to the window and writes down what they say about the services.
pub struct Recording {
    to: SharedSink,
    history: Arc<History>,
}

impl Recording {
    pub fn new(to: SharedSink, history: Arc<History>) -> Self {
        Self { to, history }
    }
}

impl EventSink for Recording {
    fn emit(&self, event: Event) {
        match &event {
            Event::ServiceStatus(e) => self.history.observe(&e.key, &e.runtime, now_ms()),
            Event::LogBatch(b) => self.history.lines(&b.key, &b.lines),
            _ => {}
        }
        self.to.emit(event);
    }
}

impl Supervisor {
    /// Reads what runs every few seconds, for as long as Kovra runs.
    pub fn start_history(&self) {
        let me = self.clone();
        self.inner.handle.spawn(async move {
            let mut samplers: HashMap<(u32, u64), TreeSampler> = HashMap::new();
            loop {
                let m = me.clone();
                let kept = std::mem::take(&mut samplers);
                samplers = tokio::task::spawn_blocking(move || m.history_tick(kept)).await.unwrap_or_default();
                tokio::time::sleep(EVERY).await;
            }
        });
    }

    fn history_tick(&self, mut samplers: HashMap<(u32, u64), TreeSampler>) -> HashMap<(u32, u64), TreeSampler> {
        let history = &self.inner.history;
        let mut active = HashSet::new();
        // (a reading that stays the same is not reported again)
        for e in self.all_entries() {
            let rt = e.snapshot();
            if rt.status.is_active() {
                active.insert(e.key.clone());
                history.observe(&e.key, &rt, now_ms());
            }
        }
        let items: Vec<ExternalProc> = self.inner.ext.last().into_iter().filter(|p| !p.services.is_empty()).collect();
        let held: Vec<(&ExternalProc, Option<f64>)> = items
            .iter()
            .map(|p| {
                let readings: Vec<_> = p.tree.iter().filter_map(|x| stats::read(x.pid).map(|r| (x.pid, r))).collect();
                let cpu = samplers.entry((p.pid, p.created_at)).or_default().feed(Instant::now(), &readings).0;
                (p, cpu.map(|c| (c * 10.0).round() / 10.0))
            })
            .collect();
        history.outside(&held, now_ms());
        history.tidy(&active, now_ms());
        samplers.retain(|k, _| items.iter().any(|p| (p.pid, p.created_at) == *k));
        samplers
    }

    pub fn usage_history(&self, since: Option<u64>) -> Vec<ServiceHistory> {
        self.inner.history.read(since)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::process::logbuf::LogLine;

    const K: &str = "p::main::web/dev";

    fn rt(status: ServiceStatus, mem: Option<u64>) -> ServiceRuntime {
        ServiceRuntime { status, mem_bytes: mem, cpu_pct: mem.map(|_| 1.5), ..Default::default() }
    }
    fn line(ts_ms: u64, text: &str) -> LogLine {
        LogLine { seq: ts_ms, ts_ms, text: text.into() }
    }

    #[test]
    fn a_run_has_a_start_readings_errors_and_an_end() {
        let h = History::default();
        h.observe(K, &rt(ServiceStatus::NotStarted, None), 500);
        assert!(h.read(None).is_empty());
        h.observe(K, &rt(ServiceStatus::Starting, None), 1_000);
        h.observe(K, &rt(ServiceStatus::Running, Some(10)), 2_000);
        // too close to the last reading
        h.observe(K, &rt(ServiceStatus::Running, Some(11)), 3_000);
        h.observe(K, &rt(ServiceStatus::Running, Some(12)), 7_000);
        h.lines(K, &[line(7_100, "listening"), line(7_200, "TypeError: x is not a function"), line(7_201, "    at run (a.js:1:2)"), line(7_300, "")]);
        h.observe(K, &ServiceRuntime { exit_code: Some(1), exited_at_ms: Some(9_000), ..rt(ServiceStatus::Crashed, None) }, 9_100);
        let all = h.read(None);
        let r = &all[0].runs[0];
        assert_eq!((r.from, r.to, r.end, r.code), (1_000, Some(9_000), Some(RunEnd::Crashed), Some(1)));
        assert_eq!(r.points, [(2_000, Some(1.5), 10), (7_000, Some(1.5), 12)]);
        // a stack trace is one error
        assert_eq!(r.errors, [7_200]);
        // the next run stands beside it
        h.observe(K, &rt(ServiceStatus::Starting, None), 20_000);
        assert_eq!(h.read(None)[0].runs.len(), 2);
    }

    #[test]
    fn asked_again_it_only_tells_what_is_new() {
        let h = History::default();
        h.observe(K, &rt(ServiceStatus::Running, Some(10)), 10_000);
        h.observe(K, &rt(ServiceStatus::Stopped, None), 12_000);
        h.observe(K, &rt(ServiceStatus::Running, Some(10)), 20_000);
        h.observe(K, &rt(ServiceStatus::Running, Some(20)), 30_000);
        let new = h.read(Some(20_000));
        assert_eq!(new[0].runs.len(), 1);
        assert_eq!(new[0].runs[0].points, [(30_000, Some(1.5), 20)]);
    }

    #[test]
    fn what_is_gone_ends_and_what_is_old_goes() {
        let h = History::default();
        h.observe(K, &rt(ServiceStatus::Running, Some(10)), 10_000);
        h.tidy(&HashSet::new(), 20_000);
        assert_eq!(h.read(None)[0].runs[0].to, Some(20_000));
        h.tidy(&HashSet::new(), 20_001 + KEEP_MS);
        assert!(h.read(None).is_empty());
    }
}
