//! `SerialSession`：读线程 + 写线程（精确 deadline/文件流式）+ 循环调度线程。

use std::fs::File;
use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime};

use crossbeam_channel::{bounded, unbounded, Receiver, RecvTimeoutError, Sender, TrySendError};

use crate::platform::win_serial::WinSerial;
use crate::serial::scheduler::{
    spawn_scheduler, wait_until_precise, HighResTimer, LoopCmd, LoopShared, LoopTaskView,
    LoopTimingSnapshot, TimingStats,
};
use crate::serial::types::{
    Chunk, SendError, SendItem, SerialError, SerialEvent, SerialParams, SessionOptions, WriterMsg,
};

#[derive(Default)]
pub struct Stats {
    pub rx_bytes: AtomicU64,
    pub tx_bytes: AtomicU64,
    pub dropped_chunks: AtomicU64,
    pub dropped_bytes: AtomicU64,
    /// G4：发送队列当前水位（send 通道长度，近似值）。
    pub queue_len: AtomicU64,
    /// G4：循环跳过计数（调度迟到/队列满/文件发送暂停期间跳过的 tick）。
    pub loop_skips: AtomicU64,
    /// G4：写线程精度采样环（issue_time - deadline）。
    pub timing: TimingStats,
}

pub struct Session {
    port: Arc<WinSerial>,
    chunk_rx: Receiver<Chunk>,
    event_rx: Receiver<SerialEvent>,
    send_tx: Sender<WriterMsg>,
    loop_cmd_tx: Sender<LoopCmd>,
    loops: Arc<LoopShared>,
    file_active: Arc<AtomicBool>,
    file_cancel: Arc<AtomicBool>,
    file_pause: Arc<AtomicBool>,
    next_file_id: AtomicU64,
    stats: Arc<Stats>,
    stop: Arc<AtomicBool>,
    reader: Option<JoinHandle<()>>,
    writer: Option<JoinHandle<()>>,
    scheduler: Option<JoinHandle<()>>,
    pub params: SerialParams,
    pub options: SessionOptions,
}

const SEND_QUEUE_CAP: usize = 1024;
const FILE_PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

impl Session {
    pub fn open(params: SerialParams) -> Result<Self, SerialError> {
        Self::open_with_options(params, SessionOptions::default())
    }

    /// 打开会话并启动 Reader / Writer / Scheduler 三个后台线程。
    pub fn open_with_options(
        params: SerialParams,
        options: SessionOptions,
    ) -> Result<Self, SerialError> {
        if params.port.trim().is_empty() {
            return Err(SerialError::Invalid("未选择端口".into()));
        }
        let settings = params
            .to_port_settings()
            .map_err(SerialError::Invalid)?;
        let port = WinSerial::open(&params.port, &settings).map_err(|e| SerialError::Open {
            os_code: e.raw_os_error().map(|c| c as u32),
            message: format!("打开 {} 失败：{e}", params.port),
        })?;

        let (chunk_tx, chunk_rx) = bounded::<Chunk>(1024);
        let (event_tx, event_rx) = bounded::<SerialEvent>(4096);
        let (send_tx, send_rx) = bounded::<WriterMsg>(SEND_QUEUE_CAP);
        let (loop_cmd_tx, loop_cmd_rx) = unbounded::<LoopCmd>();
        let stop = Arc::new(AtomicBool::new(false));
        let stats = Arc::new(Stats::default());
        let loops = LoopShared::new();
        let file_active = Arc::new(AtomicBool::new(false));
        let file_cancel = Arc::new(AtomicBool::new(false));
        let file_pause = Arc::new(AtomicBool::new(false));
        let file_pauses_loop = !options
            .file_policy
            .trim()
            .eq_ignore_ascii_case("interleave");

        let reader = {
            let port = port.clone();
            let chunk_tx = chunk_tx.clone();
            let event_tx = event_tx.clone();
            let stop = stop.clone();
            let stats = stats.clone();
            thread::Builder::new()
                .name("comet-reader".into())
                .spawn(move || {
                    let mut buf = vec![0u8; 4096];
                    let mut seq: u64 = 0;
                    loop {
                        if stop.load(Ordering::Relaxed) {
                            break;
                        }
                        match port.read(&mut buf) {
                            Ok(0) => continue,
                            Ok(n) => {
                                let chunk = Chunk {
                                    seq,
                                    data: buf[..n].to_vec(),
                                    t_mono: Instant::now(),
                                    wall: SystemTime::now(),
                                };
                                seq += 1;
                                stats.rx_bytes.fetch_add(n as u64, Ordering::Relaxed);
                                if chunk_tx.try_send(chunk).is_err() {
                                    stats.dropped_chunks.fetch_add(1, Ordering::Relaxed);
                                    stats.dropped_bytes.fetch_add(n as u64, Ordering::Relaxed);
                                }
                            }
                            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => break,
                            Err(e) => {
                                let _ = event_tx.try_send(SerialEvent::Disconnected(format!("{e}")));
                                break;
                            }
                        }
                    }
                })
                .expect("failed to spawn reader")
        };

        let writer = {
            let port = port.clone();
            let event_tx = event_tx.clone();
            let stop = stop.clone();
            let stats = stats.clone();
            let loops = loops.clone();
            let file_active = file_active.clone();
            let file_cancel = file_cancel.clone();
            let file_pause = file_pause.clone();
            let opts = options.clone();
            let baud = params.baud;
            thread::Builder::new()
                .name("comet-writer".into())
                .spawn(move || {
                    run_writer(
                        port,
                        event_tx,
                        stop,
                        stats,
                        loops,
                        file_active,
                        file_cancel,
                        file_pause,
                        send_rx,
                        opts,
                        baud,
                    );
                })
                .expect("failed to spawn writer")
        };

        let scheduler = spawn_scheduler(
            loop_cmd_rx,
            send_tx.clone(),
            event_tx.clone(),
            loops.clone(),
            stats.clone(),
            file_active.clone(),
            file_pauses_loop,
            stop.clone(),
        );

        Ok(Self {
            port,
            chunk_rx,
            event_rx,
            send_tx,
            loop_cmd_tx,
            loops,
            file_active,
            file_cancel,
            file_pause,
            next_file_id: AtomicU64::new(0),
            stats,
            stop,
            reader: Some(reader),
            writer: Some(writer),
            scheduler: Some(scheduler),
            params,
            options,
        })
    }

    pub fn send(&self, data: Vec<u8>) -> Result<(), SendError> {
        if self.stop.load(Ordering::Relaxed) {
            return Err(SendError::Closed);
        }
        if data.is_empty() {
            return Ok(());
        }
        let item = SendItem {
            data,
            deadline: None,
            interval: None,
            echo: true,
            loop_id: None,
        };
        match self.send_tx.try_send(WriterMsg::Send(item)) {
            Ok(()) => {
                self.stats
                    .queue_len
                    .store(self.send_tx.len() as u64, Ordering::Relaxed);
                Ok(())
            }
            Err(TrySendError::Full(_)) => Err(SendError::QueueFull),
            Err(TrySendError::Disconnected(_)) => Err(SendError::Closed),
        }
    }

    /// 启动循环任务；返回任务 id（首个 tick 立即到期，后续按绝对锚 `next += interval`）。
    pub fn loop_start(
        &self,
        data: Vec<u8>,
        interval_ms: u64,
        count: Option<u32>,
    ) -> Result<u64, SendError> {
        if self.stop.load(Ordering::Relaxed) {
            return Err(SendError::Closed);
        }
        let id = self
            .loops
            .add_task(data, interval_ms, count, self.options.loop_min_interval_ms)
            .map_err(SendError::Invalid)?;
        let _ = self.loop_cmd_tx.send(LoopCmd::Wake);
        Ok(id)
    }

    pub fn loop_cancel(&self, id: u64) {
        let _ = self.loop_cmd_tx.send(LoopCmd::Cancel(id));
    }

    pub fn loop_cancel_all(&self) {
        let _ = self.loop_cmd_tx.send(LoopCmd::CancelAll);
    }

    /// 取消全部：所有循环任务 + 当前文件发送（当前 4KB 块写完后停止）。
    pub fn cancel_all(&self) {
        self.loop_cancel_all();
        if self.file_active.load(Ordering::Relaxed) {
            self.file_cancel.store(true, Ordering::SeqCst);
        }
    }

    /// 启动文件流式发送（4KB 默认分块、100ms 进度、当前块完成后取消）。
    pub fn send_file(&self, path: PathBuf, chunk_bytes: usize) -> Result<u64, SendError> {
        if self.stop.load(Ordering::Relaxed) {
            return Err(SendError::Closed);
        }
        if self.file_active.swap(true, Ordering::SeqCst) {
            return Err(SendError::Invalid("已有文件正在发送".into()));
        }
        self.file_cancel.store(false, Ordering::SeqCst);
        self.file_pause.store(false, Ordering::SeqCst);
        let chunk = if chunk_bytes == 0 {
            4096
        } else {
            chunk_bytes.clamp(1, 1024 * 1024)
        };
        let id = self.next_file_id.fetch_add(1, Ordering::Relaxed) + 1;
        let msg = WriterMsg::StartFile {
            id,
            path,
            chunk_bytes: chunk,
        };
        match self.send_tx.try_send(msg) {
            Ok(()) => {
                self.stats
                    .queue_len
                    .store(self.send_tx.len() as u64, Ordering::Relaxed);
                Ok(id)
            }
            Err(e) => {
                self.file_cancel.store(false, Ordering::SeqCst);
                self.file_pause.store(false, Ordering::SeqCst);
                self.file_active.store(false, Ordering::SeqCst);
                match e {
                    TrySendError::Full(_) => Err(SendError::QueueFull),
                    TrySendError::Disconnected(_) => Err(SendError::Closed),
                }
            }
        }
    }

    pub fn send_file_cancel(&self) -> bool {
        if self.file_active.load(Ordering::SeqCst) {
            self.file_cancel.store(true, Ordering::SeqCst);
            true
        } else {
            false
        }
    }

    /// 暂停/继续当前文件发送；暂停和继续在当前分块完成后生效。
    /// 返回是否存在活动文件发送；无活动任务时同时清掉暂停标记。
    pub fn send_file_pause(&self, paused: bool) -> bool {
        if self.file_active.load(Ordering::SeqCst) {
            self.file_pause.store(paused, Ordering::SeqCst);
            true
        } else {
            self.file_pause.store(false, Ordering::SeqCst);
            false
        }
    }

    pub fn file_paused(&self) -> bool {
        self.file_active.load(Ordering::SeqCst) && self.file_pause.load(Ordering::SeqCst)
    }

    pub fn file_active(&self) -> bool {
        self.file_active.load(Ordering::SeqCst)
    }

    pub fn loops_snapshot(&self) -> Vec<LoopTaskView> {
        self.loops.snapshot()
    }

    pub fn timing_snapshot(&self) -> Option<LoopTimingSnapshot> {
        self.stats.timing.snapshot()
    }

    pub fn port(&self) -> &Arc<WinSerial> {
        &self.port
    }

    pub fn stats(&self) -> &Arc<Stats> {
        &self.stats
    }

    pub fn chunk_rx(&self) -> &Receiver<Chunk> {
        &self.chunk_rx
    }

    pub fn event_rx(&self) -> &Receiver<SerialEvent> {
        &self.event_rx
    }

    pub fn close(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        self.file_cancel.store(true, Ordering::SeqCst);
        self.file_pause.store(false, Ordering::SeqCst);
        self.port.stop();
        let _ = self.loop_cmd_tx.send(LoopCmd::Shutdown);
        if let Some(h) = self.reader.take() {
            let _ = h.join();
        }
        if let Some(h) = self.writer.take() {
            let _ = h.join();
        }
        if let Some(h) = self.scheduler.take() {
            let _ = h.join();
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.close();
    }
}

// ---- 写线程 -----------------------------------------------------------------

fn is_fatal_io(e: &std::io::Error) -> bool {
    matches!(e.raw_os_error(), Some(1167) | Some(31))
        || e.kind() == std::io::ErrorKind::ConnectionAborted
        || e.kind() == std::io::ErrorKind::NotConnected
}

fn write_timeout_for(data_len: usize, baud: u32, base_ms: u64) -> Duration {
    // 线时估算（10 bit/byte，向上取整 ms）+ 配置写超时兜底
    let wire_ms = if baud == 0 {
        0
    } else {
        ((data_len as u64) * 10 * 1000 + baud as u64 - 1) / baud as u64
    };
    Duration::from_millis(base_ms.max(50).saturating_add(wire_ms))
}

struct FileJob {
    id: u64,
    file: File,
    total: u64,
    sent: u64,
    chunk_bytes: usize,
    started: Instant,
    last_emit: Instant,
    paused: bool,
}

#[allow(clippy::too_many_arguments)]
fn emit_file_progress(
    event_tx: &Sender<SerialEvent>,
    job: &FileJob,
    canceled: bool,
    done: bool,
    paused: bool,
    error: Option<String>,
) {
    let elapsed = job.started.elapsed().as_secs_f64().max(0.001);
    let rate_bps = (job.sent as f64 / elapsed) as u64;
    let _ = event_tx.try_send(SerialEvent::FileProgress {
        id: job.id,
        sent: job.sent,
        total: job.total,
        rate_bps,
        canceled,
        done,
        paused: paused && !done,
        error,
    });
}

#[allow(clippy::too_many_arguments)]
fn process_send_item(
    item: SendItem,
    port: &WinSerial,
    event_tx: &Sender<SerialEvent>,
    stop: &AtomicBool,
    stats: &Stats,
    loops: &LoopShared,
    timer: &HighResTimer,
    baud: u32,
    write_timeout_ms: u64,
) -> bool {
    if stop.load(Ordering::Relaxed) {
        return false;
    }
    if let Some(id) = item.loop_id {
        if !loops.has_task(id) {
            return true;
        }
    }

    if let (Some(deadline), Some(interval)) = (item.deadline, item.interval) {
        let now = Instant::now();
        if now > deadline + interval {
            if let Some(id) = item.loop_id {
                loops.writer_result(id, false);
            }
            stats.loop_skips.fetch_add(1, Ordering::Relaxed);
            return true;
        }
        let offset_us = wait_until_precise(deadline, timer);
        if stop.load(Ordering::Relaxed) {
            return false;
        }
        if let Some(id) = item.loop_id {
            if !loops.has_task(id) {
                return true;
            }
        }
        let interval_us = interval.as_micros() as i64;
        if interval_us > 0 && offset_us > interval_us {
            if let Some(id) = item.loop_id {
                loops.writer_result(id, false);
            }
            stats.loop_skips.fetch_add(1, Ordering::Relaxed);
            return true;
        }
        stats.timing.record_offset_us(offset_us);
    }

    let timeout = write_timeout_for(item.data.len(), baud, write_timeout_ms);
    match port.write_all(&item.data, timeout) {
        Ok(()) => {
            stats
                .tx_bytes
                .fetch_add(item.data.len() as u64, Ordering::Relaxed);
            if let Some(id) = item.loop_id {
                loops.writer_result(id, true);
            }
            if item.echo {
                let _ = event_tx.try_send(SerialEvent::Echo {
                    data: item.data,
                    wall: SystemTime::now(),
                });
            }
            true
        }
        Err(e) => {
            if let Some(id) = item.loop_id {
                loops.writer_result(id, false);
            }
            let fatal = is_fatal_io(&e);
            // 会话主动关闭（stop 置位）时写线程被 CancelIoEx 唤醒的取消错误不当作业务错误上报
            if !stop.load(Ordering::Relaxed) {
                let _ = event_tx.try_send(SerialEvent::Error(format!("{e}")));
            }
            if fatal {
                false
            } else {
                true
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run_writer(
    port: Arc<WinSerial>,
    event_tx: Sender<SerialEvent>,
    stop: Arc<AtomicBool>,
    stats: Arc<Stats>,
    loops: Arc<LoopShared>,
    file_active: Arc<AtomicBool>,
    file_cancel: Arc<AtomicBool>,
    file_pause: Arc<AtomicBool>,
    send_rx: Receiver<WriterMsg>,
    options: SessionOptions,
    baud: u32,
) {
    let timer = HighResTimer::new();
    let pauses_loop = !options
        .file_policy
        .trim()
        .eq_ignore_ascii_case("interleave");
    let mut file: Option<FileJob> = None;

    loop {
        if stop.load(Ordering::Relaxed) {
            break;
        }

        if let Some(job) = file.as_mut() {
            // 允许交错策略：文件块之间优先处理已入队的即时/到期发送项（每轮上限 8 条，避免文件饥饿）
            if !pauses_loop {
                for _ in 0..8 {
                    match send_rx.try_recv() {
                        Ok(WriterMsg::Send(item)) => {
                            if !process_send_item(
                                item,
                                &port,
                                &event_tx,
                                &stop,
                                &stats,
                                &loops,
                                &timer,
                                baud,
                                options.write_timeout_ms,
                            ) {
                                file_cancel.store(false, Ordering::SeqCst);
                                file_pause.store(false, Ordering::SeqCst);
                                file_active.store(false, Ordering::SeqCst);
                                return;
                            }
                        }
                        Ok(WriterMsg::StartFile { .. }) => { /* 已有文件在发，忽略并发文件 */ }
                        Err(_) => break,
                    }
                }
            }

            if stop.load(Ordering::Relaxed) || file_cancel.load(Ordering::SeqCst) {
                job.paused = false;
                emit_file_progress(&event_tx, job, true, true, false, None);
                file = None;
                file_cancel.store(false, Ordering::SeqCst);
                file_pause.store(false, Ordering::SeqCst);
                file_active.store(false, Ordering::SeqCst);
                continue;
            }

            // 暂停：进入/退出暂停时各立即发一条进度事件；每 10ms 轮询一次，保证取消/关闭在暂停期间也及时生效。
            if file_pause.load(Ordering::SeqCst) {
                if !job.paused {
                    job.paused = true;
                    job.last_emit = Instant::now();
                    emit_file_progress(&event_tx, job, false, false, true, None);
                }
                thread::sleep(Duration::from_millis(10));
                continue;
            }
            if job.paused {
                job.paused = false;
                job.last_emit = Instant::now();
                emit_file_progress(&event_tx, job, false, false, false, None);
            }

            let mut buf = vec![0u8; job.chunk_bytes.max(1)];
            match job.file.read(&mut buf) {
                Ok(0) => {
                    job.paused = false;
                    emit_file_progress(&event_tx, job, false, true, false, None);
                    file = None;
                    file_cancel.store(false, Ordering::SeqCst);
                    file_pause.store(false, Ordering::SeqCst);
                    file_active.store(false, Ordering::SeqCst);
                }
                Ok(n) => {
                    let data = &buf[..n];
                    let timeout =
                        write_timeout_for(n, baud, options.write_timeout_ms);
                    match port.write_all(data, timeout) {
                        Ok(()) => {
                            job.sent = job.sent.saturating_add(n as u64);
                            stats.tx_bytes.fetch_add(n as u64, Ordering::Relaxed);
                            let canceled = file_cancel.load(Ordering::SeqCst);
                            let paused = file_pause.load(Ordering::SeqCst);
                            if paused {
                                job.paused = true;
                            }
                            if job.last_emit.elapsed() >= FILE_PROGRESS_INTERVAL || canceled || paused {
                                job.last_emit = Instant::now();
                                emit_file_progress(&event_tx, job, canceled, false, paused, None);
                            }
                        }
                        Err(e) => {
                            let fatal = is_fatal_io(&e);
                            if !stop.load(Ordering::Relaxed) {
                                let msg = format!("文件发送写入失败：{e}");
                                job.paused = false;
                                emit_file_progress(&event_tx, job, false, true, false, Some(msg));
                                let _ = event_tx.try_send(SerialEvent::Error(format!("{e}")));
                            }
                            file = None;
                            file_cancel.store(false, Ordering::SeqCst);
                            file_pause.store(false, Ordering::SeqCst);
                            file_active.store(false, Ordering::SeqCst);
                            if fatal {
                                break;
                            }
                        }
                    }
                }
                Err(e) => {
                    let msg = format!("文件读取失败：{e}");
                    job.paused = false;
                    emit_file_progress(&event_tx, job, false, true, false, Some(msg));
                    file = None;
                    file_cancel.store(false, Ordering::SeqCst);
                    file_pause.store(false, Ordering::SeqCst);
                    file_active.store(false, Ordering::SeqCst);
                }
            }
            continue;
        }

        match send_rx.recv_timeout(Duration::from_millis(20)) {
            Ok(WriterMsg::Send(item)) => {
                if !process_send_item(
                    item,
                    &port,
                    &event_tx,
                    &stop,
                    &stats,
                    &loops,
                    &timer,
                    baud,
                    options.write_timeout_ms,
                ) {
                    break;
                }
            }
            Ok(WriterMsg::StartFile {
                id,
                path,
                chunk_bytes,
            }) => {
                let opened = File::open(&path).and_then(|f| {
                    let meta = f.metadata()?;
                    Ok((f, meta.len()))
                });
                match opened {
                    Ok((f, total)) => {
                        let now = Instant::now();
                        let job = FileJob {
                            id,
                            file: f,
                            total,
                            sent: 0,
                            chunk_bytes,
                            started: now,
                            last_emit: now,
                            paused: false,
                        };
                        emit_file_progress(&event_tx, &job, false, false, false, None);
                        file = Some(job);
                    }
                    Err(e) => {
                        let msg = format!("无法读取文件 {}：{e}", path.display());
                        let _ = event_tx.try_send(SerialEvent::FileProgress {
                            id,
                            sent: 0,
                            total: 0,
                            rate_bps: 0,
                            canceled: false,
                            done: true,
                            paused: false,
                            error: Some(msg),
                        });
                        file_cancel.store(false, Ordering::SeqCst);
                        file_pause.store(false, Ordering::SeqCst);
                        file_active.store(false, Ordering::SeqCst);
                    }
                }
            }
            Err(RecvTimeoutError::Timeout) => {
                stats
                    .queue_len
                    .store(send_rx.len() as u64, Ordering::Relaxed);
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }

    file_cancel.store(false, Ordering::SeqCst);
    file_pause.store(false, Ordering::SeqCst);
    file_active.store(false, Ordering::SeqCst);
}
