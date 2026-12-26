//! Tauri 命令层：只做参数转换、调用 `Engine`、把错误映射为 `ApiError`。
//!
//! 统一调用形式：`invoke('<name>', { params: { ... } })`，字段 snake_case。

use std::sync::Arc;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use comet_core::config::schema::AppConfig;
use comet_core::platform::ports::PortInfo;
use comet_core::serial::SerialParams;
use serde::Deserialize;
use tauri::{AppHandle, Manager, State};

use crate::autosave::AutoSaveStatus;
use crate::engine::{Diagnostics, Engine, StatsSnapshot};
use crate::error::{ApiError, ApiResult};

type EngineState<'a> = State<'a, Arc<Engine>>;

// ---- 配置 ----------------------------------------------------------------

#[tauri::command]
pub fn get_config(state: EngineState<'_>) -> ApiResult<AppConfig> {
    Ok(state.inner().config_snapshot())
}

/// 默认配置（G3：设置弹窗"恢复默认"用；与后端 `AppConfig::default()` 单一来源）。
#[tauri::command]
pub fn default_config() -> ApiResult<AppConfig> {
    Ok(AppConfig::default())
}

/// 终端右键“粘贴”读取文本剪贴板（Windows CF_UNICODETEXT）。
#[tauri::command]
pub fn read_clipboard_text() -> ApiResult<Option<String>> {
    Ok(comet_core::platform::clipboard::read_text())
}

#[derive(Deserialize, Debug)]
pub struct SetConfigParams {
    pub config: AppConfig,
}

#[tauri::command]
pub fn set_config(state: EngineState<'_>, params: SetConfigParams) -> ApiResult<()> {
    state.inner().save_config(params.config)?;
    Ok(())
}

// ---- 端口 ----------------------------------------------------------------

#[tauri::command]
pub fn list_ports() -> ApiResult<Vec<PortInfo>> {
    crate::hotplug::effective_ports().map_err(|e| ApiError::from_io(&e, "枚举端口失败"))
}

#[derive(Deserialize, Debug)]
pub struct OpenPortParams {
    pub port: String,
    pub baud: u32,
    #[serde(default = "default_data_bits")]
    pub data_bits: u8,
    #[serde(default = "default_stop_bits")]
    pub stop_bits: f32,
    #[serde(default = "default_parity")]
    pub parity: String,
    #[serde(default = "default_flow")]
    pub flow: String,
    #[serde(default)]
    pub dtr: Option<bool>,
    #[serde(default)]
    pub rts: Option<bool>,
}

fn default_data_bits() -> u8 {
    8
}
fn default_stop_bits() -> f32 {
    1.0
}
fn default_parity() -> String {
    "none".into()
}
fn default_flow() -> String {
    "none".into()
}

impl OpenPortParams {
    fn to_serial(&self) -> SerialParams {
        SerialParams {
            port: self.port.clone(),
            baud: self.baud,
            data_bits: self.data_bits,
            stop_bits: self.stop_bits,
            parity: self.parity.clone(),
            flow: self.flow.clone(),
            dtr: self.dtr.unwrap_or(true),
            rts: self.rts.unwrap_or(true),
        }
    }
}

#[tauri::command]
pub async fn open_port(
    app: AppHandle,
    state: EngineState<'_>,
    params: OpenPortParams,
) -> ApiResult<()> {
    crate::hotplug::debug_check_open_port(&params.port)?;
    let engine = Arc::clone(state.inner());
    let serial = params.to_serial();
    tauri::async_runtime::spawn_blocking(move || engine.open(&app, serial))
        .await
        .map_err(|e| ApiError::internal(format!("open_port 任务失败：{e}")))?
}

#[tauri::command]
pub async fn close_port(app: AppHandle, state: EngineState<'_>) -> ApiResult<()> {
    let engine = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        engine.close(&app);
    })
    .await
    .map_err(|e| ApiError::internal(format!("close_port 任务失败：{e}")))?;
    Ok(())
}

// ---- 数据面 --------------------------------------------------------------

#[derive(Deserialize, Debug)]
pub struct SendBytesParams {
    pub b64: String,
    /// `manual` | `quick`（G4 统计按来源区分；G1 仅接收）
    #[serde(default, rename = "mode")]
    pub _mode: Option<String>,
}

#[derive(serde::Serialize, Debug)]
pub struct SendBytesResult {
    pub queued_bytes: usize,
}

#[tauri::command]
pub fn send_bytes(state: EngineState<'_>, params: SendBytesParams) -> ApiResult<SendBytesResult> {
    let data = B64
        .decode(params.b64.as_bytes())
        .map_err(|e| ApiError::context("ERR_PARAM_INVALID", format!("base64 非法：{e}")))?;
    if data.is_empty() {
        return Err(ApiError::context("ERR_PARAM_INVALID", "发送内容为空"));
    }
    let queued_bytes = state.inner().send(data)?;
    Ok(SendBytesResult { queued_bytes })
}

#[derive(Deserialize, Debug)]
pub struct ControlParams {
    pub action: String,
}

#[tauri::command]
pub fn control(state: EngineState<'_>, params: ControlParams) -> ApiResult<()> {
    state.inner().control(&params.action)
}

// ---- G4：循环发送 / 文件发送 ------------------------------------------------

#[derive(Deserialize, Debug)]
pub struct LoopStartParams {
    pub b64: String,
    pub interval_ms: u64,
    #[serde(default)]
    pub count: Option<u32>,
}

#[derive(serde::Serialize, Debug)]
pub struct LoopStartResult {
    pub id: u64,
}

#[tauri::command]
pub fn loop_start(
    state: EngineState<'_>,
    params: LoopStartParams,
) -> ApiResult<LoopStartResult> {
    let data = B64
        .decode(params.b64.as_bytes())
        .map_err(|e| ApiError::context("ERR_PARAM_INVALID", format!("base64 非法：{e}")))?;
    if data.is_empty() {
        return Err(ApiError::context("ERR_PARAM_INVALID", "循环发送内容为空"));
    }
    let id = state
        .inner()
        .loop_start(data, params.interval_ms, params.count)?;
    Ok(LoopStartResult { id })
}

#[derive(Deserialize, Debug)]
pub struct LoopCancelParams {
    pub id: u64,
}

#[tauri::command]
pub fn loop_cancel(state: EngineState<'_>, params: LoopCancelParams) -> ApiResult<()> {
    state.inner().loop_cancel(params.id)
}

#[tauri::command]
pub fn loop_cancel_all(state: EngineState<'_>) -> ApiResult<()> {
    state.inner().loop_cancel_all()
}

/// 取消全部（循环任务 + 文件发送）。
#[tauri::command]
pub fn cancel_all(state: EngineState<'_>) -> ApiResult<()> {
    state.inner().cancel_all()
}

#[derive(Deserialize, Debug)]
pub struct SendFileParams {
    pub path: String,
    #[serde(default)]
    pub chunk_bytes: Option<usize>,
}

#[derive(serde::Serialize, Debug)]
pub struct SendFileResult {
    pub id: u64,
}

#[tauri::command]
pub fn send_file(
    state: EngineState<'_>,
    params: SendFileParams,
) -> ApiResult<SendFileResult> {
    let chunk = params.chunk_bytes.unwrap_or(4096);
    let id = state.inner().send_file(params.path, chunk)?;
    Ok(SendFileResult { id })
}

#[tauri::command]
pub fn send_file_cancel(state: EngineState<'_>) -> ApiResult<()> {
    state.inner().send_file_cancel()
}

#[derive(Deserialize, Debug)]
pub struct SendFilePauseParams {
    pub paused: bool,
}

#[tauri::command]
pub fn send_file_pause(
    state: EngineState<'_>,
    params: SendFilePauseParams,
) -> ApiResult<()> {
    state.inner().send_file_pause(params.paused)
}

#[derive(Deserialize, Debug)]
pub struct StatFileParams {
    pub path: String,
}

#[derive(serde::Serialize, Debug)]
pub struct FileStatResult {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub exists: bool,
}

/// 校验文件路径并返回元数据（文件模式路径输入实时校验 / 发送前确认）。
#[tauri::command]
pub fn stat_file(params: StatFileParams) -> ApiResult<FileStatResult> {
    let raw = String::from(params.path);
    let path = std::path::PathBuf::from(&raw);
    let (exists, size) = if raw.trim().is_empty() {
        (false, 0)
    } else {
        match std::fs::metadata(&path) {
            Ok(meta) if meta.is_file() => (true, meta.len()),
            _ => (false, 0),
        }
    };
    let name = if raw.trim().is_empty() {
        String::new()
    } else {
        path.file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| raw.clone())
    };
    Ok(FileStatResult {
        path: raw,
        name,
        size,
        exists,
    })
}

#[derive(serde::Serialize, Debug)]
pub struct OpenFilePick {
    pub path: String,
    pub name: String,
    pub size: u64,
}

/// 打开系统文件选择对话框（只选路径；读取/发送仍由后端流式处理）。
/// 调试构建下 `COMET_TEST_OPEN_FILE` 可跳过原生对话框（自动化验收用）。
#[tauri::command]
pub async fn choose_open_file() -> ApiResult<Option<OpenFilePick>> {
    #[cfg(debug_assertions)]
    if let Ok(p) = std::env::var("COMET_TEST_OPEN_FILE") {
        let p = p.trim().to_string();
        if !p.is_empty() {
            let path = std::path::PathBuf::from(&p);
            let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            let name = path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| p.clone());
            return Ok(Some(OpenFilePick { path: p, name, size }));
        }
    }
    let picked = tauri::async_runtime::spawn_blocking(move || rfd::FileDialog::new().pick_file())
        .await
        .map_err(|e| ApiError::internal(format!("文件对话框失败：{e}")))?;
    Ok(picked.map(|p| {
        let size = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
        let name = p
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| p.display().to_string());
        OpenFilePick {
            path: p.display().to_string(),
            name,
            size,
        }
    }))
}

#[derive(Deserialize, Debug)]
pub struct ChooseOpenPathParams {
    #[serde(default)]
    pub kind: String,
}

/// G7：按类型过滤的打开文件对话框（快捷按钮 TOML 导入）。
/// 调试构建下 `COMET_TEST_OPEN_FILE` 可跳过原生对话框（自动化验收用）。
#[tauri::command]
pub async fn choose_open_path(params: ChooseOpenPathParams) -> ApiResult<Option<OpenFilePick>> {
    let kind = params.kind.trim().to_ascii_lowercase();
    #[cfg(debug_assertions)]
    if let Ok(p) = std::env::var("COMET_TEST_OPEN_FILE") {
        let p = p.trim().to_string();
        if !p.is_empty() {
            let path = std::path::PathBuf::from(&p);
            let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            let name = path
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| p.clone());
            return Ok(Some(OpenFilePick { path: p, name, size }));
        }
    }
    let picked = tauri::async_runtime::spawn_blocking(move || {
        let mut dlg = rfd::FileDialog::new();
        if kind == "toml" {
            dlg = dlg.add_filter("TOML 配置", &["toml"]);
        }
        dlg.pick_file()
    })
    .await
    .map_err(|e| ApiError::internal(format!("文件对话框失败：{e}")))?;
    Ok(picked.map(|p| {
        let size = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
        let name = p
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| p.display().to_string());
        OpenFilePick {
            path: p.display().to_string(),
            name,
            size,
        }
    }))
}

// ---- 文本文件读写（G7 TOML 文件对话框） ------------------------------------

const TEXT_FILE_MAX_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Deserialize, Debug)]
pub struct ReadTextFileParams {
    pub path: String,
}

#[derive(serde::Serialize, Debug)]
pub struct TextFileResult {
    pub path: String,
    pub bytes: u64,
    pub text: String,
}

#[tauri::command]
pub async fn read_text_file(params: ReadTextFileParams) -> ApiResult<TextFileResult> {
    tauri::async_runtime::spawn_blocking(move || read_text_file_sync(&params.path))
        .await
        .map_err(|e| ApiError::internal(format!("读取文件任务失败：{e}")))?
}

fn read_text_file_sync(path: &str) -> ApiResult<TextFileResult> {
    let raw = path.trim();
    if raw.is_empty() {
        return Err(ApiError::context("ERR_PARAM_INVALID", "读取路径为空"));
    }
    let p = std::path::PathBuf::from(raw);
    let meta = std::fs::metadata(&p)
        .map_err(|e| ApiError::file_io(&e, format!("读取文件失败：{}", p.display())))?;
    if !meta.is_file() {
        return Err(ApiError::context(
            "ERR_FILE_IO",
            format!("不是普通文件：{}", p.display()),
        ));
    }
    if meta.len() > TEXT_FILE_MAX_BYTES {
        return Err(ApiError::context(
            "ERR_FILE_IO",
            format!("文本文件过大（>{} 字节）：{}", TEXT_FILE_MAX_BYTES, p.display()),
        ));
    }
    let text = std::fs::read_to_string(&p)
        .map_err(|e| ApiError::file_io(&e, format!("读取文件失败：{}", p.display())))?;
    Ok(TextFileResult {
        path: p.display().to_string(),
        bytes: text.len() as u64,
        text,
    })
}

#[derive(Deserialize, Debug)]
pub struct WriteTextFileParams {
    pub path: String,
    pub text: String,
}

#[derive(serde::Serialize, Debug)]
pub struct WriteTextFileResult {
    pub path: String,
    pub bytes: u64,
}

#[tauri::command]
pub async fn write_text_file(params: WriteTextFileParams) -> ApiResult<WriteTextFileResult> {
    tauri::async_runtime::spawn_blocking(move || write_text_file_sync(&params.path, &params.text))
        .await
        .map_err(|e| ApiError::internal(format!("写入文件任务失败：{e}")))?
}

fn write_text_file_sync(path: &str, text: &str) -> ApiResult<WriteTextFileResult> {
    let raw = path.trim();
    if raw.is_empty() {
        return Err(ApiError::context("ERR_PARAM_INVALID", "写入路径为空"));
    }
    let p = std::path::PathBuf::from(raw);
    if let Some(dir) = p.parent() {
        if !dir.as_os_str().is_empty() {
            std::fs::create_dir_all(dir)
                .map_err(|e| ApiError::file_io(&e, format!("创建目录失败：{}", dir.display())))?;
        }
    }
    std::fs::write(&p, text.as_bytes())
        .map_err(|e| ApiError::file_io(&e, format!("写入文件失败：{}", p.display())))?;
    Ok(WriteTextFileResult {
        path: p.display().to_string(),
        bytes: text.len() as u64,
    })
}

// ---- 统计/诊断 -----------------------------------------------------------

#[tauri::command]
pub fn get_stats(state: EngineState<'_>) -> ApiResult<StatsSnapshot> {
    Ok(state.inner().stats())
}

#[tauri::command]
pub fn diagnostics(state: EngineState<'_>) -> ApiResult<Diagnostics> {
    Ok(state.inner().diagnostics())
}

// ---- 窗口几何 / 置顶 -------------------------------------------------------

/// 窗口几何（统一物理像素）：`width/height` 为客户区（inner），`x/y` 为外框左上角位置。
/// 多显示器/混合 DPI 下直接按物理像素保存与恢复，避免逻辑坐标换算漂移。
#[derive(serde::Serialize, serde::Deserialize, Clone, Debug)]
pub struct WindowGeometry {
    pub width: f64,
    pub height: f64,
    pub x: f64,
    pub y: f64,
    pub maximized: bool,
}

#[derive(serde::Serialize, Clone, Debug)]
pub struct WindowState {
    pub width: f64,
    pub height: f64,
    pub x: f64,
    pub y: f64,
    pub maximized: bool,
    pub always_on_top: bool,
}

/// 读取当前主窗口几何（物理像素）。
pub fn window_geometry(app: &AppHandle) -> Option<WindowGeometry> {
    let win = app.get_webview_window("main")?;
    let size = win.inner_size().ok()?;
    let pos = win.outer_position().ok()?;
    let maximized = win.is_maximized().unwrap_or(false);
    Some(WindowGeometry {
        width: size.width as f64,
        height: size.height as f64,
        x: pos.x as f64,
        y: pos.y as f64,
        maximized,
    })
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct RectPx {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

fn monitor_work_rect(m: &tauri::Monitor) -> RectPx {
    let wa = m.work_area();
    RectPx {
        x: wa.position.x as f64,
        y: wa.position.y as f64,
        w: wa.size.width as f64,
        h: wa.size.height as f64,
    }
}

fn overlap_len(a1: f64, a2: f64, b1: f64, b2: f64) -> f64 {
    (a2.min(b2) - a1.max(b1)).max(0.0)
}

fn rect_grabbable_on(rect: RectPx, work: RectPx, scale: f64) -> bool {
    if !(rect.w > 0.0 && rect.h > 0.0 && work.w > 0.0 && work.h > 0.0) {
        return false;
    }
    let visible_w = overlap_len(rect.x, rect.x + rect.w, work.x, work.x + work.w);
    if visible_w < 120.0_f64.min(rect.w) {
        return false;
    }
    let sc = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
    let title_h = (36.0 * sc).clamp(1.0, rect.h);
    let visible_title = overlap_len(rect.y, rect.y + title_h, work.y, work.y + work.h);
    visible_title >= title_h * 0.5
}

fn clamp_window_size(rect: RectPx, scale: f64) -> RectPx {
    let s = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
    let min_w = 800.0 * s;
    let min_h = 520.0 * s;
    let max_w = (7680.0 * s).max(min_w);
    let max_h = (4320.0 * s).max(min_h);
    let mut r = rect;
    r.w = if r.w.is_finite() { r.w.clamp(min_w, max_w) } else { 1280.0 * s };
    r.h = if r.h.is_finite() { r.h.clamp(min_h, max_h) } else { 800.0 * s };
    r
}

/// 多显示器几何校验：
/// 1) 窗口标题栏在任一当前显示器工作区内可抓取时，保持保存的物理位置/尺寸不变；
/// 2) 副屏已拔出导致窗口不可见/标题栏不可抓取时，回退到主屏工作区居中显示。
fn resolve_window_rect(
    desired: RectPx,
    monitors: &[(RectPx, f64)],
    primary: Option<(RectPx, f64)>,
    fallback_scale: f64,
) -> RectPx {
    let fs = if fallback_scale.is_finite() && fallback_scale > 0.0 { fallback_scale } else { 1.0 };
    let mut rect = desired;
    if !(rect.x.is_finite() && rect.y.is_finite() && rect.w.is_finite() && rect.h.is_finite()) {
        rect = RectPx { x: 120.0 * fs, y: 90.0 * fs, w: 1280.0 * fs, h: 800.0 * fs };
    }
    if monitors.is_empty() {
        return clamp_window_size(rect, fs);
    }
    let mut best: Option<(usize, f64)> = None;
    for (i, (work, scale)) in monitors.iter().enumerate() {
        if rect_grabbable_on(rect, *work, *scale) {
            let area = overlap_len(rect.x, rect.x + rect.w, work.x, work.x + work.w)
                * overlap_len(rect.y, rect.y + rect.h, work.y, work.y + work.h);
            if best.map_or(true, |(_, a)| area > a) {
                best = Some((i, area));
            }
        }
    }
    if let Some((idx, _)) = best {
        return clamp_window_size(rect, monitors[idx].1);
    }
    let (work, scale) = primary
        .or_else(|| monitors.first().copied())
        .unwrap_or((
            RectPx { x: 0.0, y: 0.0, w: 1920.0 * fs, h: 1080.0 * fs },
            fs,
        ));
    let mut r = clamp_window_size(rect, scale);
    r.w = r.w.min(work.w.max(1.0));
    r.h = r.h.min(work.h.max(1.0));
    r.x = work.x + ((work.w - r.w) * 0.5).max(0.0);
    r.y = work.y + ((work.h - r.h) * 0.5).max(0.0);
    r
}

fn monitor_layout(win: &tauri::WebviewWindow) -> (Vec<(RectPx, f64)>, Option<(RectPx, f64)>) {
    let monitors = win
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| (monitor_work_rect(m), m.scale_factor()))
        .collect();
    let primary = win
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| (monitor_work_rect(&m), m.scale_factor()));
    (monitors, primary)
}

fn apply_physical_rect(win: &tauri::WebviewWindow, rect: RectPx) -> ApiResult<()> {
    let x = rect.x.round().clamp(i32::MIN as f64, i32::MAX as f64) as i32;
    let y = rect.y.round().clamp(i32::MIN as f64, i32::MAX as f64) as i32;
    let w = rect.w.round().max(1.0).min(u32::MAX as f64) as u32;
    let h = rect.h.round().max(1.0).min(u32::MAX as f64) as u32;
    // 跨 DPI 显示器移动时系统可能触发 WM_DPICHANGED 自动调整；先定位→设尺寸→再定位固定最终物理矩形
    win.set_position(tauri::PhysicalPosition::new(x, y))
        .map_err(|e| ApiError::internal(format!("设置窗口位置失败：{e}")))?;
    win.set_size(tauri::PhysicalSize::new(w, h))
        .map_err(|e| ApiError::internal(format!("设置窗口尺寸失败：{e}")))?;
    win.set_position(tauri::PhysicalPosition::new(x, y))
        .map_err(|e| ApiError::internal(format!("设置窗口位置失败：{e}")))?;
    Ok(())
}

#[tauri::command]
pub fn get_window_state(app: AppHandle, state: EngineState<'_>) -> ApiResult<WindowState> {
    let g = window_geometry(&app).ok_or_else(|| ApiError::internal("主窗口不存在"))?;
    Ok(WindowState {
        width: g.width,
        height: g.height,
        x: g.x,
        y: g.y,
        maximized: g.maximized,
        always_on_top: state.inner().config_snapshot().always_on_top,
    })
}

#[derive(Deserialize, Debug)]
pub struct ApplyWindowParams {
    pub width: f64,
    pub height: f64,
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub maximized: bool,
    #[serde(default)]
    pub always_on_top: bool,
}

/// 应用窗口布局（启动恢复/置顶切换）；尺寸钳制在 UI 规格范围（宽 ≥800、高 ≥520）。
#[tauri::command]
pub fn apply_window_state(app: AppHandle, params: ApplyWindowParams) -> ApiResult<()> {
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| ApiError::internal("主窗口不存在"))?;
    let cur_scale = win
        .scale_factor()
        .ok()
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or(1.0);
    let desired = RectPx {
        x: if params.x.is_finite() { params.x } else { 120.0 },
        y: if params.y.is_finite() { params.y } else { 90.0 },
        w: if params.width.is_finite() { params.width } else { 1280.0 * cur_scale },
        h: if params.height.is_finite() { params.height } else { 800.0 * cur_scale },
    };
    let (monitors, primary) = monitor_layout(&win);
    let rect = resolve_window_rect(desired, &monitors, primary, cur_scale);

    // 最大化状态先取消，才能设置/保存正常尺寸与位置
    if params.maximized {
        let _ = win.unmaximize();
    }
    apply_physical_rect(&win, rect)?;
    if params.maximized {
        win.maximize()
            .map_err(|e| ApiError::internal(format!("最大化窗口失败：{e}")))?;
    }
    win.set_always_on_top(params.always_on_top)
        .map_err(|e| ApiError::internal(format!("设置置顶失败：{e}")))?;
    Ok(())
}

/// G7-fix：主窗口以隐藏状态按上次配置预定位（尺寸/位置/最大化/置顶），
/// 前端首屏完成后再 `show_main_window` 显示，避免先闪现默认 1280×800 再跳转。
pub fn apply_saved_window(app: &AppHandle, cfg: &AppConfig) -> ApiResult<()> {
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| ApiError::internal("主窗口不存在"))?;
    let w = &cfg.window;
    let cur_scale = win
        .scale_factor()
        .ok()
        .filter(|s| s.is_finite() && *s > 0.0)
        .unwrap_or(1.0);
    let has_geom = w.width.is_finite()
        && w.height.is_finite()
        && w.x.is_finite()
        && w.y.is_finite()
        && w.width > 1.0
        && w.height > 1.0;
    if w.maximized {
        let _ = win.unmaximize();
    }
    if has_geom {
        let desired = RectPx {
            x: w.x as f64,
            y: w.y as f64,
            w: w.width as f64,
            h: w.height as f64,
        };
        let (monitors, primary) = monitor_layout(&win);
        let rect = resolve_window_rect(desired, &monitors, primary, cur_scale);
        apply_physical_rect(&win, rect)?;
    }
    if w.maximized {
        win.maximize()
            .map_err(|e| ApiError::internal(format!("最大化窗口失败：{e}")))?;
    }
    win.set_always_on_top(cfg.always_on_top)
        .map_err(|e| ApiError::internal(format!("设置置顶失败：{e}")))?;
    Ok(())
}

/// G7-fix：前端首屏布局完成后显示并聚焦主窗口（幂等）。
#[tauri::command]
pub fn show_main_window(app: AppHandle) -> ApiResult<()> {
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| ApiError::internal("主窗口不存在"))?;
    if !win.is_visible().unwrap_or(false) {
        win.show()
            .map_err(|e| ApiError::internal(format!("显示主窗口失败：{e}")))?;
        let _ = win.set_focus();
    }
    Ok(())
}

#[derive(Deserialize, Debug)]
pub struct AlwaysOnTopParams {
    pub flag: bool,
}

#[tauri::command]
pub fn set_always_on_top(app: AppHandle, params: AlwaysOnTopParams) -> ApiResult<()> {
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| ApiError::internal("主窗口不存在"))?;
    win.set_always_on_top(params.flag)
        .map_err(|e| ApiError::internal(format!("设置置顶失败：{e}")))?;
    Ok(())
}

// ---- 自绘标题栏窗口控制 ----------------------------------------------------

#[tauri::command]
pub fn window_minimize(app: AppHandle) -> ApiResult<()> {
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| ApiError::internal("主窗口不存在"))?;
    win.minimize()
        .map_err(|e| ApiError::internal(format!("最小化窗口失败：{e}")))?;
    Ok(())
}

#[tauri::command]
pub fn window_toggle_maximize(app: AppHandle) -> ApiResult<bool> {
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| ApiError::internal("主窗口不存在"))?;
    let was_max = win.is_maximized().unwrap_or(false);
    if was_max {
        win.unmaximize()
            .map_err(|e| ApiError::internal(format!("还原窗口失败：{e}")))?;
    } else {
        win.maximize()
            .map_err(|e| ApiError::internal(format!("最大化窗口失败：{e}")))?;
    }
    Ok(win.is_maximized().unwrap_or(!was_max))
}

#[tauri::command]
pub fn window_is_maximized(app: AppHandle) -> ApiResult<bool> {
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| ApiError::internal("主窗口不存在"))?;
    Ok(win.is_maximized().unwrap_or(false))
}

#[tauri::command]
pub fn window_close(app: AppHandle) -> ApiResult<()> {
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| ApiError::internal("主窗口不存在"))?;
    win.close()
        .map_err(|e| ApiError::internal(format!("关闭窗口失败：{e}")))?;
    Ok(())
}

#[tauri::command]
pub fn window_start_drag(app: AppHandle) -> ApiResult<()> {
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| ApiError::internal("主窗口不存在"))?;
    win.start_dragging()
        .map_err(|e| ApiError::internal(format!("拖动窗口失败：{e}")))?;
    Ok(())
}

// ---- 接收缓冲导出（G2） --------------------------------------------------
//
// 契约 `save_buffer { path, format, include_ts }`：
// 显示缓冲在前端（前端才算得出当前显示格式/原始字节），所以导出内容由前端生成后传入
// （`text` 或 `data_b64`），后端只负责选路径与落盘（前端不直连文件系统）。

#[derive(Deserialize, Debug)]
pub struct ChooseSavePathParams {
    pub kind: String,
    #[serde(default)]
    pub default_name: String,
}

/// 打开系统保存对话框，返回用户选定路径（取消返回 null）。
/// G7：`kind` 支持 `bin` / `auto`（原始字节自动保存）/ `toml`（快捷按钮 TOML）/ 其余按 TXT。
/// 调试构建下 `COMET_TEST_SAVE_PATH` 可跳过原生对话框（自动化验收用）。
#[tauri::command]
pub async fn choose_save_path(params: ChooseSavePathParams) -> ApiResult<Option<String>> {
    #[cfg(debug_assertions)]
    if let Ok(p) = std::env::var("COMET_TEST_SAVE_PATH") {
        let p = p.trim().to_string();
        if !p.is_empty() {
            return Ok(Some(p));
        }
    }
    let (filter, ext) = match params.kind.trim().to_ascii_lowercase().as_str() {
        "bin" => ("BIN 原始字节", "bin"),
        "auto" => ("原始字节自动保存", "bin"),
        "toml" => ("TOML 配置", "toml"),
        _ => ("TXT 文本", "txt"),
    };
    let name = if params.default_name.trim().is_empty() {
        format!("comet-rx.{ext}")
    } else {
        params.default_name.clone()
    };
    let picked = tauri::async_runtime::spawn_blocking(move || {
        rfd::FileDialog::new()
            .add_filter(filter, &[ext])
            .set_file_name(&name)
            .save_file()
    })
    .await
    .map_err(|e| ApiError::internal(format!("保存对话框失败：{e}")))?;
    Ok(picked.map(|p| p.display().to_string()))
}

#[derive(Deserialize, Debug)]
pub struct SaveBufferParams {
    pub path: String,
    pub format: String,
    /// 契约字段：TXT 是否带时间戳列；由前端生成 `text` 时决定，后端仅接收。
    #[serde(default, rename = "include_ts")]
    pub _include_ts: Option<bool>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub data_b64: Option<String>,
}

#[derive(serde::Serialize, Debug)]
pub struct SaveBufferResult {
    pub path: String,
    pub bytes: u64,
}

#[tauri::command]
pub async fn save_buffer(params: SaveBufferParams) -> ApiResult<SaveBufferResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = write_export_file(&params.path, &params.format, params.text, params.data_b64)?;
        Ok::<_, ApiError>(SaveBufferResult {
            path: params.path.clone(),
            bytes,
        })
    })
    .await
    .map_err(|e| ApiError::internal(format!("导出任务失败：{e}")))?
}

fn write_export_file(
    path: &str,
    format: &str,
    text: Option<String>,
    data_b64: Option<String>,
) -> ApiResult<u64> {
    let p = std::path::PathBuf::from(path);
    if p.as_os_str().is_empty() {
        return Err(ApiError::context("ERR_PARAM_INVALID", "导出路径为空"));
    }
    if let Some(dir) = p.parent() {
        if !dir.as_os_str().is_empty() {
            std::fs::create_dir_all(dir)
                .map_err(|e| ApiError::from_io(&e, format!("创建目录失败：{}", dir.display())))?;
        }
    }
    let bytes: Vec<u8> = match format {
        "bin" => B64
            .decode(data_b64.unwrap_or_default().as_bytes())
            .map_err(|e| {
                ApiError::context("ERR_PARAM_INVALID", format!("BIN 数据 base64 非法：{e}"))
            })?,
        "txt" => text.unwrap_or_default().into_bytes(),
        other => {
            return Err(ApiError::context(
                "ERR_PARAM_INVALID",
                format!("未知导出格式：{other}"),
            ))
        }
    };
    std::fs::write(&p, &bytes)
        .map_err(|e| ApiError::from_io(&e, format!("写入失败：{}", p.display())))?;
    Ok(bytes.len() as u64)
}

// ---- G7：接收原始字节自动保存（IPC 命令；状态事件 autosave://status） ----

#[derive(Deserialize, Debug)]
pub struct AutoSaveStartParams {
    pub path: String,
    #[serde(default)]
    pub append: bool,
}

#[tauri::command]
pub fn autosave_start(
    app: AppHandle,
    state: EngineState<'_>,
    params: AutoSaveStartParams,
) -> ApiResult<AutoSaveStatus> {
    state.inner().autosave_start(&app, params.path, params.append)
}

#[tauri::command]
pub fn autosave_stop(app: AppHandle, state: EngineState<'_>) -> ApiResult<AutoSaveStatus> {
    Ok(state.inner().autosave_stop(&app))
}

#[tauri::command]
pub fn autosave_status(state: EngineState<'_>) -> ApiResult<AutoSaveStatus> {
    Ok(state.inner().autosave_status())
}

// ---- 调试诊断（仅 debug 构建生效；release 为 no-op）-----------------------

#[derive(Deserialize, Debug)]
pub struct DebugLogParams {
    pub line: String,
}

/// 前端调试信息落盘：`COMET_DEBUG_LOG=<path>` 时追加一行（性能测量/自动化断言用）。
#[tauri::command]
pub fn debug_log(params: DebugLogParams) -> ApiResult<()> {
    #[cfg(debug_assertions)]
    {
        if let Some(path) = std::env::var_os("COMET_DEBUG_LOG") {
            if !path.is_empty() {
                use std::io::Write as _;
                if let Ok(mut f) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&path)
                {
                    let _ = writeln!(f, "{}", params.line);
                }
            }
        }
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = params.line;
    }
    Ok(())
}

#[derive(serde::Serialize, Debug, Default)]
pub struct DevFlags {
    pub debug_build: bool,
    pub perf_rows: u32,
    pub perf_steps: u32,
}

/// 调试构建的自动化参数（`COMET_PERF_ROWS` / `COMET_PERF_STEPS`）；release 恒为 0。
#[tauri::command]
pub fn dev_flags() -> ApiResult<DevFlags> {
    #[cfg(debug_assertions)]
    {
        let rows = std::env::var("COMET_PERF_ROWS")
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(0);
        let steps = std::env::var("COMET_PERF_STEPS")
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(0);
        Ok(DevFlags {
            debug_build: true,
            perf_rows: rows,
            perf_steps: steps,
        })
    }
    #[cfg(not(debug_assertions))]
    {
        Ok(DevFlags::default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_params_default_to_8n1_none() {
        let params = OpenPortParams {
            port: "COM5".into(),
            baud: 115_200,
            data_bits: default_data_bits(),
            stop_bits: default_stop_bits(),
            parity: default_parity(),
            flow: default_flow(),
            dtr: None,
            rts: None,
        };
        let serial = params.to_serial();
        assert_eq!(serial.port, "COM5");
        assert_eq!(serial.data_bits, 8);
        assert_eq!(serial.stop_bits, 1.0);
        assert_eq!(serial.parity, "none");
        assert!(serial.dtr && serial.rts);
    }

    #[test]
    fn export_file_writes_txt_and_bin() {
        // 注意：本机 Agent 沙箱里测试二进制是低完整性进程，写 %TEMP% 会被拒；测试目录放 target/ 下。
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../target/test-tmp")
            .join(format!("export-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let txt = dir.join("a.txt");
        let n = write_export_file(
            txt.to_str().unwrap(),
            "txt",
            Some("12:00:00.000 RX hi\n".into()),
            None,
        )
        .expect("txt export");
        assert_eq!(n, "12:00:00.000 RX hi\n".len() as u64);
        assert_eq!(
            std::fs::read_to_string(&txt).unwrap(),
            "12:00:00.000 RX hi\n"
        );

        let bin = dir.join("b.bin");
        let payload = [0u8, 1, 0xFF, 0x0D, 0x0A];
        let n = write_export_file(
            bin.to_str().unwrap(),
            "bin",
            None,
            Some(B64.encode(payload)),
        )
        .expect("bin export");
        assert_eq!(n, payload.len() as u64);
        assert_eq!(std::fs::read(&bin).unwrap(), payload);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn text_file_roundtrip_and_errors() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../target/test-tmp")
            .join(format!("text-file-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("quick.toml");
        let p = path.to_str().unwrap();

        let w = write_text_file_sync(p, "[[groups]]\nname = \"A\"\n").expect("write");
        assert_eq!(w.bytes, "[[groups]]\nname = \"A\"\n".len() as u64);
        let r = read_text_file_sync(p).expect("read");
        assert_eq!(r.text, "[[groups]]\nname = \"A\"\n");
        assert_eq!(r.bytes, 22);

        let e = write_text_file_sync("  ", "x").unwrap_err();
        assert_eq!(e.code, "ERR_PARAM_INVALID");
        let e2 = read_text_file_sync("  ").unwrap_err();
        assert_eq!(e2.code, "ERR_PARAM_INVALID");
        let missing = dir.join("missing.toml");
        let e3 = read_text_file_sync(missing.to_str().unwrap()).unwrap_err();
        assert_eq!(e3.code, "ERR_FILE_IO");
        let e4 = read_text_file_sync(dir.to_str().unwrap()).unwrap_err();
        assert_eq!(e4.code, "ERR_FILE_IO");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn window_rect_keeps_secondary_monitor_position_when_present() {
        let primary = (RectPx { x: 0.0, y: 0.0, w: 2880.0, h: 1560.0 }, 1.5);
        let secondary = (RectPx { x: 2880.0, y: 0.0, w: 2560.0, h: 1528.0 }, 1.0);
        let desired = RectPx { x: 3100.0, y: 200.0, w: 1280.0, h: 800.0 };
        let got = resolve_window_rect(desired, &[primary, secondary], Some(primary), 1.5);
        assert_eq!(got, desired);
    }

    #[test]
    fn window_rect_falls_back_to_primary_when_secondary_removed() {
        let primary = (RectPx { x: 0.0, y: 0.0, w: 2880.0, h: 1560.0 }, 1.5);
        let desired = RectPx { x: 3100.0, y: 200.0, w: 1280.0, h: 800.0 };
        let got = resolve_window_rect(desired, &[primary], Some(primary), 1.5);
        assert!(got.x >= primary.0.x && got.y >= primary.0.y);
        assert!(got.x + got.w <= primary.0.x + primary.0.w);
        assert!(got.y + got.h <= primary.0.y + primary.0.h);
        assert!((got.x + got.w / 2.0 - (primary.0.x + primary.0.w / 2.0)).abs() < 1.0);
        assert!((got.y + got.h / 2.0 - (primary.0.y + primary.0.h / 2.0)).abs() < 1.0);
    }

    #[test]
    fn window_rect_clamps_size_to_monitor_scale() {
        let primary = (RectPx { x: 0.0, y: 0.0, w: 2880.0, h: 1560.0 }, 1.5);
        let desired = RectPx { x: 200.0, y: 100.0, w: 800.0, h: 500.0 };
        let got = resolve_window_rect(desired, &[primary], Some(primary), 1.5);
        assert_eq!(got.w, 1200.0);
        assert_eq!(got.h, 780.0);
        assert_eq!(got.x, 200.0);
        assert_eq!(got.y, 100.0);
    }

    #[test]
    fn window_config_default_has_no_saved_geometry() {
        let w = comet_core::config::schema::WindowConfig::default();
        assert_eq!(w.width, 0.0);
        assert_eq!(w.height, 0.0);
        assert!(!w.maximized);
    }
}
