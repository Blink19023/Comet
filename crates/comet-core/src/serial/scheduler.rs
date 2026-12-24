//! G4 发送调度：循环任务（绝对时间锚 `next += interval`）、高精度定时器 + QPC 自旋、
//! 迟到跳拍统计与写线程精度采样环。
//!
//! 线程模型：
//! - 本模块的调度线程只负责按绝对 deadline 投递 `WriterMsg::Send`（可提前约 1ms 入队）；
//! - 写线程在真正 `WriteFile` 前等待到精确 deadline（高精度定时器 + 最后 300µs QPC 自旋），
//!   并记录 `issue_time - deadline` 到 `TimingStats`；因此调度线程唤醒抖动不会累积。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crossbeam_channel::{Receiver, Sender, TrySendError};
use serde::{Deserialize, Serialize};

use crate::serial::session::Stats;
use crate::serial::types::{SendItem, SerialEvent, WriterMsg};

/// 写线程精度采样环上限（最近 10k 次循环写）。
pub const TIMING_RING_MAX: usize = 10_000;
/// 高精度等待提前量：到期前 300µs 开始 QPC 自旋。
pub const SPIN_LEAD: Duration = Duration::from_micros(300);

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct LoopTimingSnapshot {
    pub samples: u64,
    pub p50_ms: f64,
    pub p99_ms: f64,
    pub max_ms: f64,
    pub min_ms: f64,
    pub last_ms: f64,
}

#[derive(Default)]
pub struct TimingStats {
    samples: Mutex<VecDeque<i64>>,
}

impl TimingStats {
    /// 记录 `issue_time - deadline`（微秒，允许为负/小抖动）。
    pub fn record_offset_us(&self, offset_us: i64) {
        let mut guard = self.samples.lock().unwrap_or_else(|e| e.into_inner());
        if guard.len() >= TIMING_RING_MAX {
            guard.pop_front();
        }
        guard.push_back(offset_us);
    }

    pub fn samples(&self) -> Vec<i64> {
        self.samples
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .copied()
            .collect()
    }

    pub fn snapshot(&self) -> Option<LoopTimingSnapshot> {
        let raw = self.samples();
        if raw.is_empty() {
            return None;
        }
        let mut sorted = raw.clone();
        sorted.sort_unstable();
        let n = sorted.len();
        let rank = |p: f64| -> usize {
            let idx = ((p * n as f64).ceil() as isize - 1).clamp(0, n as isize - 1) as usize;
            idx
        };
        let last = *raw.last().unwrap_or(&0) as f64 / 1000.0;
        Some(LoopTimingSnapshot {
            samples: n as u64,
            p50_ms: sorted[rank(0.50)] as f64 / 1000.0,
            p99_ms: sorted[rank(0.99)] as f64 / 1000.0,
            max_ms: *sorted.last().unwrap_or(&0) as f64 / 1000.0,
            min_ms: *sorted.first().unwrap_or(&0) as f64 / 1000.0,
            last_ms: last,
        })
    }
}

#[derive(Clone, Debug)]
pub struct LoopTaskView {
    pub id: u64,
    pub interval_ms: u64,
    pub count: Option<u32>,
    pub sent: u32,
    pub skipped: u64,
    pub active: bool,
    pub data_len: usize,
}

struct LoopTask {
    id: u64,
    data: Vec<u8>,
    interval: Duration,
    interval_ms: u64,
    count: Option<u32>,
    next_due: Instant,
    issued: u32,
    sent: u32,
    skipped: u64,
    resolved: u32,
    last_tick: Instant,
}

#[derive(Default)]
struct LoopInner {
    next_id: u64,
    tasks: Vec<LoopTask>,
}

/// 循环任务共享状态（调度线程/写线程/Session 查询共用）。
#[derive(Default)]
pub struct LoopShared {
    inner: Mutex<LoopInner>,
}

impl LoopShared {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// 新建循环任务（首个 tick 立即到期）。校验间隔与次数；返回任务 id。
    pub fn add_task(
        &self,
        data: Vec<u8>,
        interval_ms: u64,
        count: Option<u32>,
        min_interval_ms: u64,
    ) -> Result<u64, String> {
        let min = min_interval_ms.max(1);
        if interval_ms < min || interval_ms > 60_000 {
            return Err(format!(
                "循环间隔必须在 {min}–60000 ms 之间（当前 {interval_ms}）"
            ));
        }
        if matches!(count, Some(0)) {
            return Err("循环次数必须为正整数或留空（无限）".into());
        }
        if data.is_empty() {
            return Err("循环发送内容为空".into());
        }
        let now = Instant::now();
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.next_id += 1;
        let id = inner.next_id;
        inner.tasks.push(LoopTask {
            id,
            data,
            interval: Duration::from_millis(interval_ms),
            interval_ms,
            count,
            next_due: now,
            issued: 0,
            sent: 0,
            skipped: 0,
            resolved: 0,
            last_tick: now,
        });
        Ok(id)
    }

    pub fn has_task(&self, id: u64) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .tasks
            .iter()
            .any(|t| t.id == id)
    }

    pub fn snapshot(&self) -> Vec<LoopTaskView> {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .tasks
            .iter()
            .map(|t| LoopTaskView {
                id: t.id,
                interval_ms: t.interval_ms,
                count: t.count,
                sent: t.sent,
                skipped: t.skipped,
                active: true,
                data_len: t.data.len(),
            })
            .collect()
    }

    /// 写线程回报一次已入队项的处理结果（sent=true 写成功；false 为迟到丢弃/写失败）。
    pub fn writer_result(&self, id: u64, sent: bool) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(t) = inner.tasks.iter_mut().find(|t| t.id == id) {
            t.resolved = t.resolved.saturating_add(1);
            if sent {
                t.sent = t.sent.saturating_add(1);
            } else {
                t.skipped = t.skipped.saturating_add(1);
            }
        }
    }
}

#[derive(Debug)]
pub enum LoopCmd {
    Wake,
    Cancel(u64),
    CancelAll,
    Shutdown,
}

fn add_intervals(base: Instant, interval: Duration, n: u64) -> Instant {
    let mul = u32::try_from(n).ok().and_then(|n32| interval.checked_mul(n32));
    match mul {
        Some(delta) => base.checked_add(delta).unwrap_or_else(|| base + interval),
        None => base + interval,
    }
}

fn tick_payload(task: &LoopTask, active: bool) -> SerialEvent {
    SerialEvent::LoopTick {
        id: task.id,
        sent: task.sent,
        skipped: task.skipped,
        interval_ms: task.interval_ms,
        count: task.count,
        active,
    }
}

fn cancel_one(shared: &LoopShared, event_tx: &Sender<SerialEvent>, id: u64) {
    let removed = {
        let mut inner = shared.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .tasks
            .iter()
            .position(|t| t.id == id)
            .map(|idx| inner.tasks.remove(idx))
    };
    if let Some(task) = removed {
        let _ = event_tx.try_send(tick_payload(&task, false));
    }
}

fn cancel_all(shared: &LoopShared, event_tx: &Sender<SerialEvent>) {
    let removed: Vec<LoopTask> = {
        let mut inner = shared.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.tasks.drain(..).collect()
    };
    for task in removed {
        let _ = event_tx.try_send(tick_payload(&task, false));
    }
}

fn handle_cmd(
    cmd: LoopCmd,
    shared: &LoopShared,
    event_tx: &Sender<SerialEvent>,
) -> bool {
    match cmd {
        LoopCmd::Wake => true,
        LoopCmd::Cancel(id) => {
            cancel_one(shared, event_tx, id);
            true
        }
        LoopCmd::CancelAll => {
            cancel_all(shared, event_tx);
            true
        }
        LoopCmd::Shutdown => false,
    }
}

pub fn spawn_scheduler(
    cmd_rx: Receiver<LoopCmd>,
    send_tx: Sender<WriterMsg>,
    event_tx: Sender<SerialEvent>,
    shared: Arc<LoopShared>,
    stats: Arc<Stats>,
    file_active: Arc<AtomicBool>,
    file_pauses_loop: bool,
    stop: Arc<AtomicBool>,
) -> JoinHandle<()> {
    std::thread::Builder::new()
        .name("comet-loop".into())
        .spawn(move || {
            let timer = HighResTimer::new();
            loop {
                if stop.load(Ordering::Relaxed) {
                    break;
                }

                // 非阻塞处理控制命令（取消延迟 <= 调度等待上限 5ms）
                loop {
                    match cmd_rx.try_recv() {
                        Ok(cmd) => {
                            if !handle_cmd(cmd, &shared, &event_tx) {
                                return;
                            }
                        }
                        Err(crossbeam_channel::TryRecvError::Empty) => break,
                        Err(crossbeam_channel::TryRecvError::Disconnected) => return,
                    }
                }

                let now = Instant::now();
                let mut ticks: Vec<SerialEvent> = Vec::new();
                let mut next_due: Option<Instant> = None;
                let paused = file_pauses_loop && file_active.load(Ordering::Relaxed);

                {
                    let mut inner = shared.inner.lock().unwrap_or_else(|e| e.into_inner());
                    let mut i = 0usize;
                    while i < inner.tasks.len() {
                        // 1Hz 进度事件
                        if inner.tasks[i].last_tick.elapsed() >= Duration::from_secs(1) {
                            inner.tasks[i].last_tick = now;
                            ticks.push(tick_payload(&inner.tasks[i], true));
                        }

                        let count_reached = inner.tasks[i]
                            .count
                            .map_or(false, |c| inner.tasks[i].issued >= c);
                        let due = inner.tasks[i].next_due;
                        let interval = inner.tasks[i].interval;
                        let iv_ns = interval.as_nanos().max(1);

                        if paused && now >= due {
                            // 文件发送暂停策略：到期的 tick 直接跳过并计 loop_skips（不消耗次数）
                            let n = ((now.duration_since(due).as_nanos() / iv_ns) + 1) as u64;
                            inner.tasks[i].skipped = inner.tasks[i].skipped.saturating_add(n);
                            stats.loop_skips.fetch_add(n, Ordering::Relaxed);
                            inner.tasks[i].next_due = add_intervals(due, interval, n);
                        } else if !count_reached && !paused {
                            // 提前约 1ms 入队交给写线程精确等待；迟到 > 1 个 interval 则跳拍
                            let late = now.saturating_duration_since(due);
                            if late > interval {
                                let n = (late.as_nanos() / iv_ns).max(1) as u64;
                                inner.tasks[i].skipped = inner.tasks[i].skipped.saturating_add(n);
                                stats.loop_skips.fetch_add(n, Ordering::Relaxed);
                                inner.tasks[i].next_due = add_intervals(due, interval, n);
                            } else if now + Duration::from_millis(1) >= due {
                                let task = &mut inner.tasks[i];
                                let item = SendItem {
                                    data: task.data.clone(),
                                    deadline: Some(due),
                                    interval: Some(interval),
                                    echo: true,
                                    loop_id: Some(task.id),
                                };
                                match send_tx.try_send(WriterMsg::Send(item)) {
                                    Ok(()) => {
                                        task.issued = task.issued.saturating_add(1);
                                        task.next_due = add_intervals(due, interval, 1);
                                    }
                                    Err(TrySendError::Full(_)) => {
                                        task.skipped = task.skipped.saturating_add(1);
                                        stats.loop_skips.fetch_add(1, Ordering::Relaxed);
                                        task.next_due = add_intervals(due, interval, 1);
                                    }
                                    Err(TrySendError::Disconnected(_)) => return,
                                }
                            }
                        }

                        // 完成判定：次数已全部入队且写线程已全部 resolve（成功或丢弃）
                        let done = inner.tasks[i].count.map_or(false, |c| {
                            inner.tasks[i].issued >= c && inner.tasks[i].resolved >= inner.tasks[i].issued
                        });
                        if done {
                            let task = inner.tasks.remove(i);
                            ticks.push(tick_payload(&task, false));
                            continue;
                        }

                        // 下一次唤醒时间：未达次数上限的任务；次数已满但仍在等待写线程
                        // resolve 的任务需短周期轮询，确保及时发出 active=false 终止事件。
                        let remaining = inner.tasks[i].count.map_or(true, |c| inner.tasks[i].issued < c);
                        if remaining && !paused {
                            let d = inner.tasks[i].next_due - Duration::from_millis(1);
                            next_due = Some(match next_due {
                                Some(cur) => cur.min(d),
                                None => d,
                            });
                        } else if paused && remaining {
                            let d = inner.tasks[i].next_due;
                            next_due = Some(match next_due {
                                Some(cur) => cur.min(d),
                                None => d,
                            });
                        } else if !remaining {
                            let d = now + Duration::from_millis(1);
                            next_due = Some(match next_due {
                                Some(cur) => cur.min(d),
                                None => d,
                            });
                        }
                        i += 1;
                    }
                }

                for t in ticks {
                    let _ = event_tx.try_send(t);
                }
                stats
                    .queue_len
                    .store(send_tx.len() as u64, Ordering::Relaxed);

                match next_due {
                    None => {
                        // 无待调度任务：阻塞等待命令（循环开始时由 Session 插入任务并发送 Wake）
                        match cmd_rx.recv() {
                            Ok(cmd) => {
                                if !handle_cmd(cmd, &shared, &event_tx) {
                                    return;
                                }
                            }
                            Err(_) => return,
                        }
                    }
                    Some(due) => {
                        let now2 = Instant::now();
                        if due > now2 {
                            let wait = (due - now2).min(Duration::from_millis(5));
                            if !wait.is_zero() {
                                timer.wait(wait);
                            }
                        }
                    }
                }
            }
        })
        .expect("failed to spawn loop scheduler")
}

// ---- 高精度定时器 + QPC ------------------------------------------------------

#[cfg(windows)]
pub struct HighResTimer {
    handle: windows_sys::Win32::Foundation::HANDLE,
    high_res: bool,
}

#[cfg(windows)]
unsafe impl Send for HighResTimer {}

#[cfg(windows)]
impl HighResTimer {
    pub fn new() -> Self {
        use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        use windows_sys::Win32::System::Threading::{
            CreateWaitableTimerExW, CreateWaitableTimerW, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
            TIMER_ALL_ACCESS,
        };
        let handle = unsafe {
            CreateWaitableTimerExW(
                std::ptr::null(),
                std::ptr::null(),
                CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                TIMER_ALL_ACCESS,
            )
        };
        if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
            return Self {
                handle,
                high_res: true,
            };
        }
        let fallback = unsafe { CreateWaitableTimerW(std::ptr::null(), 1, std::ptr::null()) };
        if !fallback.is_null() && fallback != INVALID_HANDLE_VALUE {
            return Self {
                handle: fallback,
                high_res: false,
            };
        }
        let _ = CloseHandle;
        Self {
            handle: std::ptr::null_mut(),
            high_res: false,
        }
    }

    pub fn is_high_res(&self) -> bool {
        self.high_res
    }

    /// 等待指定时长（高精度可等待定时器；不可用时回退线程 sleep）。
    pub fn wait(&self, duration: Duration) {
        if duration.is_zero() {
            return;
        }
        if self.handle.is_null() {
            std::thread::sleep(duration);
            return;
        }
        use windows_sys::Win32::System::Threading::{
            SetWaitableTimer, WaitForSingleObject, INFINITE,
        };
        // 相对时间：负值表示 100ns 单位；至少 1 tick
        let ticks = -((duration.as_nanos() / 100).max(1) as i64);
        let ok = unsafe {
            SetWaitableTimer(
                self.handle,
                &ticks,
                0,
                None,
                std::ptr::null(),
                0,
            )
        };
        if ok != 0 {
            unsafe {
                WaitForSingleObject(self.handle, INFINITE);
            }
        } else {
            std::thread::sleep(duration);
        }
    }
}

#[cfg(windows)]
impl Drop for HighResTimer {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.handle);
            }
        }
    }
}

#[cfg(windows)]
fn qpc_now() -> i64 {
    let mut v: i64 = 0;
    unsafe {
        windows_sys::Win32::System::Performance::QueryPerformanceCounter(&mut v);
    }
    v
}

#[cfg(windows)]
fn qpc_freq() -> i64 {
    let mut v: i64 = 1;
    unsafe {
        windows_sys::Win32::System::Performance::QueryPerformanceFrequency(&mut v);
    }
    v.max(1)
}

/// 精确等待到 `deadline`：高精度定时器睡到 deadline 前 `SPIN_LEAD`，末段用 QPC 自旋。
/// 调用方保证 `deadline` 通常很近（循环/文件发送项）。返回实际到达时相对 deadline 的偏移（微秒）。
#[cfg(windows)]
pub fn wait_until_precise(deadline: Instant, timer: &HighResTimer) -> i64 {
    let now = Instant::now();
    if deadline > now {
        let total = deadline - now;
        if total > SPIN_LEAD {
            timer.wait(total - SPIN_LEAD);
        }
        let now2 = Instant::now();
        if deadline > now2 {
            let spin = deadline - now2;
            let freq = qpc_freq();
            let target = qpc_now() + ((spin.as_nanos() as i128 * freq as i128) / 1_000_000_000i128) as i64;
            while qpc_now() < target {
                std::hint::spin_loop();
            }
        }
    }
    let now3 = Instant::now();
    now3.saturating_duration_since(deadline).as_micros() as i64
}

#[cfg(not(windows))]
pub struct HighResTimer;

#[cfg(not(windows))]
impl HighResTimer {
    pub fn new() -> Self {
        Self
    }
    pub fn is_high_res(&self) -> bool {
        false
    }
    pub fn wait(&self, duration: Duration) {
        std::thread::sleep(duration);
    }
}

#[cfg(not(windows))]
pub fn wait_until_precise(deadline: Instant, _timer: &HighResTimer) -> i64 {
    if deadline > Instant::now() {
        std::thread::sleep(deadline - Instant::now());
    }
    Instant::now().saturating_duration_since(deadline).as_micros() as i64
}
