//! `Engine`：当前串口会话、配置与统计的持有者（Tauri 状态）。
//!
//! 线程模型见《02-架构与IPC契约》§2/§3：会话 = comet-core `Session`（Reader/Writer 线程）
//! + 本 crate 的 Event Pump 线程（批量合并 chunk → `rx://batch`）。

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Instant;

use comet_core::config::schema::AppConfig;
use comet_core::config::{config_path, load, save};
use comet_core::serial::{
    LoopTimingSnapshot, SendError, SerialParams, Session, SessionOptions, Stats as CoreStats,
};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::autosave::{AutoSave, AutoSaveStatus};
use crate::error::{ApiError, ApiResult};
use crate::events::{self, ExtraStats, PortStatePayload, PumpCtx};

/// IPC `Stats` 快照（字段见 02 §4）。
#[derive(Serialize, Clone, Debug, Default)]
pub struct StatsSnapshot {
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub dropped_chunks: u64,
    pub dropped_bytes: u64,
    pub overrun: u64,
    pub queue_len: u64,
    pub loop_skips: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timing: Option<LoopTimingSnapshot>,
}

impl StatsSnapshot {
    pub fn from_parts(stats: &CoreStats, extra: &ExtraStats) -> Self {
        Self {
            rx_bytes: stats.rx_bytes.load(Ordering::Relaxed),
            tx_bytes: stats.tx_bytes.load(Ordering::Relaxed),
            dropped_chunks: stats.dropped_chunks.load(Ordering::Relaxed)
                + extra.pump_dropped_chunks.load(Ordering::Relaxed),
            dropped_bytes: stats.dropped_bytes.load(Ordering::Relaxed)
                + extra.pump_dropped_bytes.load(Ordering::Relaxed),
            overrun: extra.overrun.load(Ordering::Relaxed),
            queue_len: stats.queue_len.load(Ordering::Relaxed),
            loop_skips: stats.loop_skips.load(Ordering::Relaxed),
            timing: stats.timing.snapshot(),
        }
    }
}

struct Active {
    session: Session,
    pump: Option<JoinHandle<()>>,
    stop: Arc<AtomicBool>,
    disconnect_reported: Arc<AtomicBool>,
    started: Instant,
    port_name: String,
}

pub struct Engine {
    inner: Mutex<Option<Active>>,
    config: Mutex<AppConfig>,
    config_path: Mutex<PathBuf>,
    startup_warning: Mutex<Option<String>>,
    extra: Arc<ExtraStats>,
    last_stats: Mutex<StatsSnapshot>,
    last_open_ms: AtomicU64,
    autosave: Arc<AutoSave>,
}

impl Engine {
    pub fn new() -> Self {
        let (cfg, warning) = load();
        Self {
            inner: Mutex::new(None),
            config: Mutex::new(cfg),
            config_path: Mutex::new(config_path()),
            startup_warning: Mutex::new(warning),
            extra: Arc::new(ExtraStats::default()),
            last_stats: Mutex::new(StatsSnapshot::default()),
            last_open_ms: AtomicU64::new(0),
            autosave: Arc::new(AutoSave::new()),
        }
    }

    fn lock_inner(&self) -> MutexGuard<'_, Option<Active>> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    // ---- 会话生命周期 ----------------------------------------------------

    /// 打开端口；若已有会话先关闭（幂等，G5 的"参数变更 reopen"直接复用）。
    pub fn open(&self, app: &AppHandle, params: SerialParams) -> ApiResult<()> {
        let port_name = params.port.clone();
        let _ = self.close(app);

        let open_started = Instant::now();
        let cfg = self.config_snapshot();
        let options = SessionOptions {
            write_timeout_ms: cfg.send.write_timeout_ms.clamp(50, 60_000),
            file_policy: cfg.send.file_send_policy.clone(),
            loop_min_interval_ms: cfg.send.loop_min_interval_ms.clamp(1, 60_000),
        };
        let session =
            Session::open_with_options(params.clone(), options).map_err(ApiError::from_serial)?;
        let open_ms = open_started.elapsed().as_millis() as u64;
        self.last_open_ms.store(open_ms, Ordering::Relaxed);

        let disconnect_reported = Arc::new(AtomicBool::new(false));
        let ctx = PumpCtx {
            stats: session.stats().clone(),
            chunk_rx: session.chunk_rx().clone(),
            event_rx: session.event_rx().clone(),
            port: session.port().clone(),
            stop: Arc::new(AtomicBool::new(false)),
            disconnect_reported: disconnect_reported.clone(),
            autosave: self.autosave.clone(),
        };
        let stop = ctx.stop.clone();
        let started = Instant::now();
        let extra = self.extra.clone();
        let pump = events::spawn_pump(app.clone(), ctx, started, extra);

        *self.lock_inner() = Some(Active {
            session,
            pump: Some(pump),
            stop,
            disconnect_reported,
            started,
            port_name: params.port.clone(),
        });

        let _ = app.emit(
            events::EVENT_PORT_STATE,
            PortStatePayload::open(port_name),
        );
        Ok(())
    }

    /// 当前已打开会话的端口名（未打开时 None）。
    pub fn active_port(&self) -> Option<String> {
        self.lock_inner()
            .as_ref()
            .map(|active| active.port_name.clone())
    }

    /// G5：端口从系统中消失（热插拔）→ 关闭该会话并发出 `port://state(error, ERR_DEVICE_REMOVED)`。
    pub fn device_removed(&self, app: &AppHandle, port: &str) -> bool {
        let active = {
            let mut guard = self.lock_inner();
            let matched = guard
                .as_ref()
                .map(|a| a.port_name == port)
                .unwrap_or(false);
            if matched {
                guard.take()
            } else {
                None
            }
        };
        let Some(mut active) = active else {
            return false;
        };
        let stats = StatsSnapshot::from_parts(active.session.stats(), &self.extra);
        *self.last_stats.lock().unwrap_or_else(|e| e.into_inner()) = stats;

        active.stop.store(true, Ordering::SeqCst);
        active.session.close();
        if let Some(pump) = active.pump.take() {
            let _ = pump.join();
        }
        if events::claim_disconnect_report(&active.disconnect_reported) {
            let err = ApiError::context("ERR_DEVICE_REMOVED", format!("设备已断开：{port} 已移除"));
            let _ = app.emit(events::EVENT_PORT_STATE, PortStatePayload::error(err));
        }
        true
    }

    /// 关闭会话（幂等）。返回是否确实关闭了一个已打开会话。
    pub fn close(&self, app: &AppHandle) -> bool {
        let active = self.lock_inner().take();
        let Some(mut active) = active else {
            return false;
        };
        let stats = StatsSnapshot::from_parts(active.session.stats(), &self.extra);
        *self.last_stats.lock().unwrap_or_else(|e| e.into_inner()) = stats;

        active.stop.store(true, Ordering::SeqCst);
        active.session.close(); // 连接 Reader/Writer 线程
        if let Some(pump) = active.pump.take() {
            let _ = pump.join(); // 通道断开后 pump 自行退出
        }
        let _ = app.emit(events::EVENT_PORT_STATE, PortStatePayload::closed());
        true
    }

    // ---- 数据面 ---------------------------------------------------------

    pub fn send(&self, data: Vec<u8>) -> ApiResult<usize> {
        let guard = self.lock_inner();
        let active = guard
            .as_ref()
            .ok_or_else(|| ApiError::context("ERR_INTERNAL", "串口未打开"))?;
        let len = data.len();
        active.session.send(data).map_err(Self::map_send_err)?;
        Ok(len)
    }

    fn map_send_err(err: SendError) -> ApiError {
        match err {
            SendError::QueueFull => ApiError::new("ERR_QUEUE_FULL"),
            SendError::Closed => ApiError::context("ERR_INTERNAL", "串口未打开"),
            SendError::Invalid(msg) => ApiError::context("ERR_PARAM_INVALID", msg),
        }
    }

    /// G4：启动循环发送（校验间隔下限与次数；返回任务 id）。
    pub fn loop_start(
        &self,
        data: Vec<u8>,
        interval_ms: u64,
        count: Option<u32>,
    ) -> ApiResult<u64> {
        let cfg = self.config_snapshot();
        let min = cfg.send.loop_min_interval_ms.clamp(1, 60_000);
        if interval_ms < min || interval_ms > 60_000 {
            return Err(ApiError::context(
                "ERR_PARAM_INVALID",
                format!("循环间隔必须在 {min}–60000 ms 之间"),
            ));
        }
        let guard = self.lock_inner();
        let active = guard
            .as_ref()
            .ok_or_else(|| ApiError::context("ERR_INTERNAL", "串口未打开"))?;
        active
            .session
            .loop_start(data, interval_ms, count)
            .map_err(Self::map_send_err)
    }

    pub fn loop_cancel(&self, id: u64) -> ApiResult<()> {
        let guard = self.lock_inner();
        if let Some(active) = guard.as_ref() {
            active.session.loop_cancel(id);
        }
        Ok(())
    }

    pub fn loop_cancel_all(&self) -> ApiResult<()> {
        let guard = self.lock_inner();
        if let Some(active) = guard.as_ref() {
            active.session.loop_cancel_all();
        }
        Ok(())
    }

    pub fn cancel_all(&self) -> ApiResult<()> {
        let guard = self.lock_inner();
        if let Some(active) = guard.as_ref() {
            active.session.cancel_all();
        }
        Ok(())
    }

    pub fn send_file(&self, path: String, chunk_bytes: usize) -> ApiResult<u64> {
        if path.trim().is_empty() {
            return Err(ApiError::context("ERR_PARAM_INVALID", "文件路径为空"));
        }
        let guard = self.lock_inner();
        let active = guard
            .as_ref()
            .ok_or_else(|| ApiError::context("ERR_INTERNAL", "串口未打开"))?;
        active
            .session
            .send_file(PathBuf::from(path), chunk_bytes)
            .map_err(Self::map_send_err)
    }

    pub fn send_file_cancel(&self) -> ApiResult<()> {
        let guard = self.lock_inner();
        if let Some(active) = guard.as_ref() {
            let _ = active.session.send_file_cancel();
        }
        Ok(())
    }

    pub fn send_file_pause(&self, paused: bool) -> ApiResult<()> {
        let guard = self.lock_inner();
        if let Some(active) = guard.as_ref() {
            let _ = active.session.send_file_pause(paused);
        }
        Ok(())
    }

    pub fn control(&self, action: &str) -> ApiResult<()> {
        let guard = self.lock_inner();
        let active = guard
            .as_ref()
            .ok_or_else(|| ApiError::context("ERR_INTERNAL", "串口未打开"))?;
        let port = active.session.port();
        let result = match action {
            "dtr_on" => port.set_dtr(true),
            "dtr_off" => port.set_dtr(false),
            "rts_on" => port.set_rts(true),
            "rts_off" => port.set_rts(false),
            "break_on" => port.set_break(true),
            "break_off" => port.set_break(false),
            "purge" => port.purge_all(),
            other => {
                return Err(ApiError::context(
                    "ERR_PARAM_INVALID",
                    format!("未知控制指令：{other}"),
                ))
            }
        };
        result.map_err(|e| ApiError::from_io(&e, format!("control {action} 失败")))
    }

    // ---- G7：接收原始字节自动保存 -------------------------------------------

    pub fn autosave_start(
        &self,
        app: &AppHandle,
        path: String,
        append: bool,
    ) -> ApiResult<AutoSaveStatus> {
        self.autosave.start(Some(app), path, append)
    }

    pub fn autosave_stop(&self, app: &AppHandle) -> AutoSaveStatus {
        self.autosave.stop(Some(app))
    }

    pub fn autosave_status(&self) -> AutoSaveStatus {
        self.autosave.status()
    }

    // ---- 统计/诊断 -----------------------------------------------------------

    pub fn stats(&self) -> StatsSnapshot {
        let guard = self.lock_inner();
        match guard.as_ref() {
            Some(active) => StatsSnapshot::from_parts(active.session.stats(), &self.extra),
            None => self
                .last_stats
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone(),
        }
    }

    pub fn diagnostics(&self) -> Diagnostics {
        let guard = self.lock_inner();
        let (uptime_ms, alive, active_port) = match guard.as_ref() {
            Some(active) => (
                active.started.elapsed().as_millis() as u64,
                true,
                Some(active.port_name.clone()),
            ),
            None => (0, false, None),
        };
        Diagnostics {
            stats: match guard.as_ref() {
                Some(active) => StatsSnapshot::from_parts(active.session.stats(), &self.extra),
                None => self
                    .last_stats
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .clone(),
            },
            config_path: self.config_path().display().to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            timing: TimingInfo {
                session_uptime_ms: uptime_ms,
                last_open_ms: self.last_open_ms.load(Ordering::Relaxed),
                session_alive: alive,
            },
            active_port,
            warning: self.startup_warning(),
        }
    }

    // ---- 配置 -----------------------------------------------------------

    pub fn config_snapshot(&self) -> AppConfig {
        self.config
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    /// 退出时把实际窗口几何（物理像素）写回配置并落盘（最大化时保留正常尺寸/位置）。
    pub fn persist_window_geometry(&self, width: f64, height: f64, x: f64, y: f64, maximized: bool) {
        if !(width.is_finite() && height.is_finite() && x.is_finite() && y.is_finite()) {
            return;
        }
        let mut cfg = self.config_snapshot();
        cfg.window.maximized = maximized;
        if !maximized && width > 0.0 && height > 0.0 {
            cfg.window.width = width as f32;
            cfg.window.height = height as f32;
            cfg.window.x = x as f32;
            cfg.window.y = y as f32;
        }
        let _ = self.save_config(cfg);
    }

    pub fn save_config(&self, cfg: AppConfig) -> ApiResult<PathBuf> {
        let path = save(&cfg).map_err(|e| ApiError::from_io(&e, "保存配置失败"))?;
        *self.config.lock().unwrap_or_else(|e| e.into_inner()) = cfg;
        *self
            .config_path
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = path.clone();
        Ok(path)
    }

    pub fn config_path(&self) -> PathBuf {
        self.config_path
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn startup_warning(&self) -> Option<String> {
        self.startup_warning
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

impl Default for Engine {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct Diagnostics {
    pub stats: StatsSnapshot,
    pub config_path: String,
    pub version: String,
    pub timing: TimingInfo,
    /// 当前会话端口（未打开时为 None）；前端 boot 时用于校正错过 `port://state` 的情况。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_port: Option<String>,
    /// 配置损坏自愈等启动提示（前端可忽略）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct TimingInfo {
    pub session_uptime_ms: u64,
    pub last_open_ms: u64,
    pub session_alive: bool,
}
