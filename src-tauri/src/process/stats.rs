//! CPU and memory of a service (the CPU / memory column): sampled per process tree, never per process.
//!
//! CPU comes from `GetProcessTimes` deltas (kernel + user time) over the wall clock, divided by the number of logical
//! processors, so 100 % means the whole machine; the value shown is the mean of the last three samples so that it does not
//! jump. Memory is the sum of the working sets of the tree. A process that appears between two samples counts from its first
//! sample on (its earlier time is not charged to this interval), one that vanishes simply stops counting.
//! The sampling period is 2 s while the window is visible and 10 s while it is hidden (tray, minimised).

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// Samples kept for the average.
pub const SMOOTH: usize = 3;
/// Period while the window is visible / hidden.
pub const PERIOD_VISIBLE: Duration = Duration::from_secs(2);
pub const PERIOD_HIDDEN: Duration = Duration::from_secs(10);

static HIDDEN: AtomicBool = AtomicBool::new(false);

/// The window was hidden (tray, minimised) or shown again.
pub fn set_hidden(hidden: bool) {
    HIDDEN.store(hidden, Ordering::Relaxed);
}

pub fn period() -> Duration {
    if HIDDEN.load(Ordering::Relaxed) { PERIOD_HIDDEN } else { PERIOD_VISIBLE }
}

/// CPU share in percent of the whole machine: `delta_100ns` of process time in `wall` on `cpus` logical processors.
pub fn cpu_percent(delta_100ns: u64, wall: Duration, cpus: usize) -> f64 {
    let wall_100ns = wall.as_secs_f64() * 10_000_000.0;
    if wall_100ns <= 0.0 || cpus == 0 {
        return 0.0;
    }
    (delta_100ns as f64 / wall_100ns / cpus as f64 * 100.0).clamp(0.0, 100.0)
}

/// Mean of the last [`SMOOTH`] values.
#[derive(Debug, Default, Clone)]
pub struct Smoother {
    last: VecDeque<f64>,
}

impl Smoother {
    pub fn push(&mut self, v: f64) -> f64 {
        if self.last.len() == SMOOTH {
            self.last.pop_front();
        }
        self.last.push_back(v);
        self.last.iter().sum::<f64>() / self.last.len() as f64
    }
    pub fn clear(&mut self) {
        self.last.clear();
    }
}

/// One reading of a process: its cumulative CPU time (100 ns) and working set (bytes).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Reading {
    pub cpu_time: u64,
    pub mem: u64,
}

/// Turns readings of a set of processes (taken now) into the smoothed CPU share and the total memory of the tree.
#[derive(Debug, Default)]
pub struct TreeSampler {
    prev: HashMap<u32, u64>,
    at: Option<Instant>,
    smooth: Smoother,
}

impl TreeSampler {
    /// `readings`: the processes that could be read now. Returns `(cpu %, mem bytes)`; CPU is `None` on the first sample.
    pub fn feed(&mut self, now: Instant, readings: &[(u32, Reading)]) -> (Option<f64>, u64) {
        self.feed_with(now, readings, cpus())
    }

    fn feed_with(&mut self, now: Instant, readings: &[(u32, Reading)], cpus: usize) -> (Option<f64>, u64) {
        let mem = readings.iter().map(|(_, r)| r.mem).sum();
        let cpu = self.at.map(|t0| {
            let delta: u64 = readings.iter().filter_map(|(pid, r)| self.prev.get(pid).map(|p| r.cpu_time.saturating_sub(*p))).sum();
            self.smooth.push(cpu_percent(delta, now.duration_since(t0), cpus))
        });
        self.prev = readings.iter().map(|(pid, r)| (*pid, r.cpu_time)).collect();
        self.at = Some(now);
        (cpu, mem)
    }

    /// The service stopped: the next run starts from scratch.
    pub fn reset(&mut self) {
        self.prev.clear();
        self.at = None;
        self.smooth.clear();
    }
}

pub fn cpus() -> usize {
    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1)
}

/// Read one process now (`None`: gone or not readable).
pub fn read(pid: u32) -> Option<Reading> {
    imp::read(pid)
}

#[cfg(windows)]
mod imp {
    use super::Reading;
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows_sys::Win32::System::Threading::{GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    pub fn read(pid: u32) -> Option<Reading> {
        // SAFETY: the handle is closed before returning; the structs are plain output values with their size set.
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return None;
            }
            let (mut c, mut x, mut k, mut u): (FILETIME, FILETIME, FILETIME, FILETIME) = std::mem::zeroed();
            let ok = GetProcessTimes(h, &mut c, &mut x, &mut k, &mut u);
            let mut m: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
            m.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
            let mem = if GetProcessMemoryInfo(h, &mut m, m.cb) == 0 { 0 } else { m.WorkingSetSize as u64 };
            CloseHandle(h);
            if ok == 0 {
                return None;
            }
            let t = |f: FILETIME| (u64::from(f.dwHighDateTime) << 32) | u64::from(f.dwLowDateTime);
            Some(Reading { cpu_time: t(k) + t(u), mem })
        }
    }
}

/// macOS: `proc_pidinfo(PROC_PIDTASKINFO)`. Its CPU times are in Mach ticks (nanoseconds on Intel, 125/3 ns on Apple silicon):
/// turned into the 100 ns units the sampler counts in.
#[cfg(target_os = "macos")]
mod imp {
    use super::Reading;
    use std::sync::OnceLock;

    fn timebase() -> (u64, u64) {
        static TB: OnceLock<(u64, u64)> = OnceLock::new();
        *TB.get_or_init(|| {
            #[repr(C)]
            struct Timebase {
                numer: u32,
                denom: u32,
            }
            unsafe extern "C" {
                fn mach_timebase_info(info: *mut Timebase) -> i32;
            }
            let mut tb = Timebase { numer: 0, denom: 0 };
            // SAFETY: plain output value.
            unsafe { mach_timebase_info(&mut tb) };
            if tb.denom == 0 { (1, 1) } else { (tb.numer as u64, tb.denom as u64) }
        })
    }

    pub fn read(pid: u32) -> Option<Reading> {
        let t = crate::process::scan::task_info(pid)?;
        let (n, d) = timebase();
        let ticks = t.pti_total_user + t.pti_total_system;
        let ns = (ticks as u128 * n as u128 / d as u128) as u64;
        Some(Reading { cpu_time: ns / 100, mem: t.pti_resident_size })
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod imp {
    use super::Reading;
    pub fn read(_pid: u32) -> Option<Reading> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cpu_percent_is_the_share_of_the_whole_machine() {
        // one core busy for the whole second on a 4 core machine: 25 %
        assert!((cpu_percent(10_000_000, Duration::from_secs(1), 4) - 25.0).abs() < 1e-9);
        assert_eq!(cpu_percent(0, Duration::from_secs(2), 8), 0.0);
        // never above 100 % (clock jitter), never a division by zero
        assert_eq!(cpu_percent(u64::MAX, Duration::from_secs(1), 1), 100.0);
        assert_eq!(cpu_percent(5, Duration::ZERO, 4), 0.0);
        assert_eq!(cpu_percent(5, Duration::from_secs(1), 0), 0.0);
    }

    #[test]
    fn the_smoother_averages_the_last_three() {
        let mut s = Smoother::default();
        assert_eq!(s.push(3.0), 3.0);
        assert_eq!(s.push(6.0), 4.5);
        assert_eq!(s.push(9.0), 6.0);
        // the first value dropped out: (6 + 9 + 12) / 3
        assert_eq!(s.push(12.0), 9.0);
        s.clear();
        assert_eq!(s.push(1.0), 1.0);
    }

    fn rd(cpu_time: u64, mem: u64) -> Reading {
        Reading { cpu_time, mem }
    }

    #[test]
    fn a_tree_sums_memory_and_charges_cpu_from_the_second_sample_on() {
        let mut t = TreeSampler::default();
        let t0 = Instant::now();
        let (cpu, mem) = t.feed_with(t0, &[(1, rd(0, 100)), (2, rd(0, 50))], 4);
        assert_eq!((cpu, mem), (None, 150));
        // 2 s later both processes used one second of CPU time each: two CPU seconds in two wall seconds, one of four cores
        let (cpu, mem) = t.feed_with(t0 + Duration::from_secs(2), &[(1, rd(10_000_000, 120)), (2, rd(10_000_000, 60))], 4);
        assert_eq!(mem, 180);
        assert!((cpu.unwrap() - 25.0).abs() < 1e-6, "{cpu:?}");
    }

    #[test]
    fn a_new_child_counts_from_its_first_sample_and_a_vanished_one_stops_counting() {
        let mut t = TreeSampler::default();
        let t0 = Instant::now();
        t.feed_with(t0, &[(1, rd(0, 10))], 1);
        // pid 7 is new and already has 50 s on its clock: that must not be charged to this interval
        let (cpu, _) = t.feed_with(t0 + Duration::from_secs(1), &[(1, rd(5_000_000, 10)), (7, rd(500_000_000, 10))], 1);
        assert!((cpu.unwrap() - 50.0).abs() < 1e-6, "{cpu:?}");
        // pid 1 is gone: only pid 7 counts (half a second in one second = 50 %); the mean of the two samples is 50 %
        let (cpu, mem) = t.feed_with(t0 + Duration::from_secs(2), &[(7, rd(505_000_000, 20))], 1);
        assert_eq!(mem, 20);
        assert!((cpu.unwrap() - 50.0).abs() < 1e-6, "{cpu:?}");
        t.reset();
        assert_eq!(t.feed_with(t0 + Duration::from_secs(3), &[(7, rd(1, 1))], 1).0, None);
    }

    #[cfg(windows)]
    #[test]
    fn this_process_can_be_read_and_has_memory() {
        let r = read(std::process::id()).expect("readable");
        assert!(r.mem > 0);
        assert!(read(0x7fff_fff0).is_none());
    }

    #[test]
    fn the_period_follows_the_window() {
        set_hidden(false);
        assert_eq!(period(), PERIOD_VISIBLE);
        set_hidden(true);
        assert_eq!(period(), PERIOD_HIDDEN);
        set_hidden(false);
    }
}
