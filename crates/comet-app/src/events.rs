//! Event Pump：把 comet-core 的 chunk / event 合批后转发给 WebView。
//!
//! 契约事件名与 payload 见《02-架构与IPC契约》§5：
//! - `rx://batch`  { seq_start, items: [{ mono_us, wall_us, len, b64 }] }  16–33ms 或累计 64KB
//! - `tx://echo`   { mono_us, wall_us, len, b64 }
//! - `port://state`{ state: open|closed|error, port?, error? }
//! - `stats://tick` Stats                                                  5Hz
//! - `error://event`{ code, os_code?, context? }
//!
//! 背压：批量缓冲上限 8MB，超出丢弃并累加 `dropped_chunks/dropped_bytes`。

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use comet_core::platform::win_serial::WinSerial;
use comet_core::serial::{Chunk, SerialEvent, Stats as CoreStats};
use crossbeam_channel::{Receiver, RecvTimeoutError, TryRecvError};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::autosave::AutoSave;
use crate::engine::StatsSnapshot;
use crate::error::ApiError;

pub const EVENT_RX_BATCH: &str = "rx://batch";
pub const EVENT_TX_ECHO: &str = "tx://echo";
pub const EVENT_PORT_STATE: &str = "port://state";
pub const EVENT_STATS_TICK: &str = "stats://tick";
pub const EVENT_ERROR: &str = "error://event";
pub const EVENT_LOOP_TICK: &str = "loop://tick";
pub const EVENT_FILE_PROGRESS: &str = "file://progress";

/// 合批窗口：16ms 凑批，或累计 64KB 立即发送。
const FLUSH_INTERVAL: Duration = Duration::from_millis(16);
const FLUSH_BYTES: usize = 64 * 1024;
/// 批量缓冲硬上限（背压）。
const BATCH_LIMIT_BYTES: usize = 8 * 1024 * 1024;
/// 统计事件频率 5Hz。
const STATS_INTERVAL: Duration = Duration::from_millis(200);
/// 调试版统计落盘间隔（COMET_STATS_LOG 时启用）。
const STATS_LOG_INTERVAL: Duration = Duration::from_secs(5);

/// 事件泵自有的累计计数（与内核 Stats 合并后对前端可见）。
#[derive(Default)]
pub struct ExtraStats {
    pub pump_dropped_chunks: AtomicU64,
    pub pump_dropped_bytes: AtomicU64,
    pub overrun: AtomicU64,
}

#[derive(Serialize, Clone, Debug)]
pub struct PortStatePayload {
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ApiError>,
}

impl PortStatePayload {
    pub fn open(port: String) -> Self {
        Self {
            state: "open",
            port: Some(port),
            error: None,
        }
    }

    pub fn closed() -> Self {
        Self {
            state: "closed",
            port: None,
            error: None,
        }
    }

    pub fn error(err: ApiError) -> Self {
        Self {
            state: "error",
            port: None,
            error: Some(err),
        }
    }
}

/// 事件泵输入（会话创建后从 `Session` 克隆通道）。
pub struct PumpCtx {
    pub stats: Arc<CoreStats>,
    pub chunk_rx: Receiver<Chunk>,
    pub event_rx: Receiver<SerialEvent>,
    pub port: Arc<WinSerial>,
    pub stop: Arc<AtomicBool>,
    /// 设备移除错误事件只允许上报一次（事件泵与热插拔监听共享去重）。
    pub disconnect_reported: Arc<AtomicBool>,
    /// G7：接收原始字节自动保存（所有 chunk 在进入 UI 合批/背压前先投递写线程）。
    pub autosave: Arc<AutoSave>,
}

/// 尝试占用一次设备断开错误上报权；返回 true 表示当前调用方应发送错误事件。
pub fn claim_disconnect_report(flag: &AtomicBool) -> bool {
    !flag.swap(true, Ordering::SeqCst)
}

pub fn spawn_pump(
    app: AppHandle,
    ctx: PumpCtx,
    started: Instant,
    extra: Arc<ExtraStats>,
) -> JoinHandle<()> {
    std::thread::Builder::new()
        .name("comet-pump".into())
        .spawn(move || run(app, ctx, started, extra))
        .expect("failed to spawn event pump")
}

#[derive(Serialize, Clone)]
struct IpcChunk {
    mono_us: u64,
    wall_us: u64,
    len: usize,
    b64: String,
}

#[derive(Serialize, Clone)]
struct RxBatch {
    seq_start: u64,
    items: Vec<IpcChunk>,
}

#[derive(Serialize, Clone)]
struct TxEcho {
    mono_us: u64,
    wall_us: u64,
    len: usize,
    b64: String,
}

#[derive(Serialize, Clone)]
struct LoopTickPayload {
    id: u64,
    sent: u32,
    skipped: u64,
    interval_ms: u64,
    count: Option<u32>,
    active: bool,
}

#[derive(Serialize, Clone)]
struct FileProgressPayload {
    id: u64,
    sent: u64,
    total: u64,
    rate_bps: u64,
    canceled: bool,
    done: bool,
    paused: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn run(app: AppHandle, ctx: PumpCtx, started: Instant, extra: Arc<ExtraStats>) {
    let mut items: Vec<IpcChunk> = Vec::new();
    let mut batch_bytes: usize = 0;
    let mut seq_start: u64 = 0;
    let mut last_stats = Instant::now();
    let mut last_log = Instant::now();

    let stats_log = stats_log_path();

    loop {
        if ctx.stop.load(Ordering::Relaxed) {
            flush(&app, &mut items, &mut batch_bytes, &mut seq_start);
            break;
        }

        let mut disconnected = false;
        match ctx.chunk_rx.recv_timeout(FLUSH_INTERVAL) {
            Ok(chunk) => {
                // G7：自动保存直接落盘原始 RX 字节（不占 UI IPC 背压）；
                // 即使 UI 合批超限丢弃，自动保存文件仍完整保留全部接收字节。
                ctx.autosave.write(&chunk.data);
                if items.is_empty() {
                    seq_start = chunk.seq;
                }
                if batch_bytes + chunk.data.len() > BATCH_LIMIT_BYTES {
                    // 背压：先尝试冲刷，仍超限则丢弃该 chunk 并记账
                    flush(&app, &mut items, &mut batch_bytes, &mut seq_start);
                }
                if batch_bytes + chunk.data.len() > BATCH_LIMIT_BYTES {
                    extra.pump_dropped_chunks.fetch_add(1, Ordering::Relaxed);
                    extra
                        .pump_dropped_bytes
                        .fetch_add(chunk.data.len() as u64, Ordering::Relaxed);
                } else {
                    batch_bytes += chunk.data.len();
                    items.push(IpcChunk {
                        mono_us: mono_us(started, chunk.t_mono),
                        wall_us: wall_us(&chunk.wall),
                        len: chunk.data.len(),
                        b64: B64.encode(&chunk.data),
                    });
                    if batch_bytes >= FLUSH_BYTES {
                        flush(&app, &mut items, &mut batch_bytes, &mut seq_start);
                    }
                }
            }
            Err(RecvTimeoutError::Timeout) => {
                if !items.is_empty() {
                    flush(&app, &mut items, &mut batch_bytes, &mut seq_start);
                }
            }
            Err(RecvTimeoutError::Disconnected) => {
                flush(&app, &mut items, &mut batch_bytes, &mut seq_start);
                disconnected = true;
            }
        }

        // 转发 Echo / Error / Disconnected 事件
        loop {
            match ctx.event_rx.try_recv() {
                Ok(SerialEvent::Echo { data, wall }) => {
                    let _ = app.emit(
                        EVENT_TX_ECHO,
                        TxEcho {
                            mono_us: wall_to_mono_us(started, &wall),
                            wall_us: wall_us(&wall),
                            len: data.len(),
                            b64: B64.encode(&data),
                        },
                    );
                }
                Ok(SerialEvent::Error(message)) => {
                    let lower = message.to_ascii_lowercase();
                    let code = if lower.contains("timeout") || lower.contains("timed out") {
                        "ERR_IO_TIMEOUT"
                    } else {
                        "ERR_INTERNAL"
                    };
                    let _ = app.emit(
                        EVENT_ERROR,
                        ApiError::context(code, format!("写入失败：{message}")),
                    );
                }
                Ok(SerialEvent::LoopTick {
                    id,
                    sent,
                    skipped,
                    interval_ms,
                    count,
                    active,
                }) => {
                    let _ = app.emit(
                        EVENT_LOOP_TICK,
                        LoopTickPayload {
                            id,
                            sent,
                            skipped,
                            interval_ms,
                            count,
                            active,
                        },
                    );
                }
                Ok(SerialEvent::FileProgress {
                    id,
                    sent,
                    total,
                    rate_bps,
                    canceled,
                    done,
                    paused,
                    error,
                }) => {
                    let _ = app.emit(
                        EVENT_FILE_PROGRESS,
                        FileProgressPayload {
                            id,
                            sent,
                            total,
                            rate_bps,
                            canceled,
                            done,
                            paused,
                            error,
                        },
                    );
                }
                Ok(SerialEvent::Disconnected(message)) => {
                    if !ctx.stop.load(Ordering::Relaxed)
                        && claim_disconnect_report(&ctx.disconnect_reported)
                    {
                        let _ = app.emit(
                            EVENT_PORT_STATE,
                            PortStatePayload::error(ApiError::context(
                                "ERR_DEVICE_REMOVED",
                                format!("设备已断开：{message}"),
                            )),
                        );
                    }
                    // 设备掉线：读线程已退出，pump 也随之结束（会话由命令层关闭）
                    disconnected = true;
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => break,
            }
        }

        // 驱动层溢出/错误标志（CE_*）累计
        if let Ok(ce) = ctx.port.take_comm_errors() {
            if ce.overrun || ce.rx_over {
                extra.overrun.fetch_add(1, Ordering::Relaxed);
            }
        }

        if last_stats.elapsed() >= STATS_INTERVAL {
            emit_stats(&app, &ctx.stats, &extra);
            last_stats = Instant::now();
        }
        if let Some(path) = &stats_log {
            if last_log.elapsed() >= STATS_LOG_INTERVAL {
                write_stats_log(path, &StatsSnapshot::from_parts(&ctx.stats, &extra));
                last_log = Instant::now();
            }
        }

        if disconnected {
            flush(&app, &mut items, &mut batch_bytes, &mut seq_start);
            emit_stats(&app, &ctx.stats, &extra);
            break;
        }
    }

    emit_stats(&app, &ctx.stats, &extra);
}

fn flush(app: &AppHandle, items: &mut Vec<IpcChunk>, batch_bytes: &mut usize, seq_start: &mut u64) {
    if items.is_empty() {
        return;
    }
    let payload = RxBatch {
        seq_start: *seq_start,
        items: std::mem::take(items),
    };
    let _ = app.emit(EVENT_RX_BATCH, payload);
    *batch_bytes = 0;
}

fn emit_stats(app: &AppHandle, stats: &CoreStats, extra: &ExtraStats) {
    let _ = app.emit(EVENT_STATS_TICK, StatsSnapshot::from_parts(stats, extra));
}

fn mono_us(started: Instant, t: Instant) -> u64 {
    t.saturating_duration_since(started).as_micros() as u64
}

fn wall_us(t: &SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as u64
}

fn wall_to_mono_us(started: Instant, _wall: &SystemTime) -> u64 {
    started.elapsed().as_micros() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disconnect_report_claimed_once() {
        let flag = AtomicBool::new(false);
        assert!(claim_disconnect_report(&flag));
        assert!(!claim_disconnect_report(&flag));
    }
}

/// 调试版：`COMET_STATS_LOG=<path>` 时每 5s 追加一行 CSV，便于无 UI 采样与长跑取证。
fn stats_log_path() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    {
        std::env::var_os("COMET_STATS_LOG")
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
    }
    #[cfg(not(debug_assertions))]
    {
        None
    }
}

fn write_stats_log(path: &PathBuf, s: &StatsSnapshot) {
    use std::io::Write;
    let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    else {
        return;
    };
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let _ = writeln!(
        f,
        "{now_ms},{},{},{},{},{},{}",
        s.rx_bytes, s.tx_bytes, s.dropped_chunks, s.dropped_bytes, s.overrun, s.queue_len
    );
}
