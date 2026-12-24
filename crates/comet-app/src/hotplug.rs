//! G5：App 层热插拔监听（调用 `comet-core::platform::hotplug` 并转发 `port://ports-changed`）。
//!
//! - 默认 1s 兜底轮询 + 200ms 去抖（监听逻辑在 comet-core）；
//! - 端口列表变化 → emit `port://ports-changed { ports, added, removed }`；
//! - 当前已打开端口消失 → `Engine::device_removed` 关闭会话并 emit `port://state(error, ERR_DEVICE_REMOVED)`；
//! - 调试构建支持 `COMET_TEST_PORTS_FILE=<path>` 模拟端口列表（自动化验收用，release 不生效）；
//!   文件每一行：`port|vid|pid|serial|manufacturer|product|driver_path`（后 6 项可省略）。

use std::io;
use std::sync::Mutex;

use comet_core::platform::hotplug::{
    diff_ports, spawn_watcher_with, HotplugHandle, DEFAULT_DEBOUNCE_MS, DEFAULT_POLL_INTERVAL_MS,
};
use comet_core::platform::ports::{self, PortInfo};
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::engine::Engine;
use std::sync::Arc;

pub const EVENT_PORTS_CHANGED: &str = "port://ports-changed";

#[derive(Serialize, Clone, Debug)]
pub struct PortsChangedPayload {
    pub ports: Vec<PortInfo>,
    pub added: Vec<String>,
    pub removed: Vec<String>,
}

/// 托管在 Tauri State 中，退出时可显式停止监听线程。
pub struct HotplugState {
    handle: Mutex<Option<HotplugHandle>>,
}

impl HotplugState {
    pub fn new(handle: HotplugHandle) -> Self {
        Self {
            handle: Mutex::new(Some(handle)),
        }
    }

    pub fn stop(&self) {
        if let Some(mut h) = self.handle.lock().unwrap_or_else(|e| e.into_inner()).take() {
            h.stop();
        }
    }
}

impl Drop for HotplugState {
    fn drop(&mut self) {
        self.stop();
    }
}

// ---- 调试模拟端口列表（仅 debug 构建） --------------------------------------

#[cfg(debug_assertions)]
fn fake_ports_env_path() -> Option<String> {
    std::env::var("COMET_TEST_PORTS_FILE")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[cfg(debug_assertions)]
fn parse_opt(s: &str) -> Option<String> {
    let t = s.trim();
    if t.is_empty() || t == "-" {
        None
    } else {
        Some(t.to_string())
    }
}

#[cfg(debug_assertions)]
fn parse_u16(s: &str) -> Option<u16> {
    let t = s.trim().trim_start_matches("0x").trim_start_matches("0X");
    if t.is_empty() {
        return None;
    }
    u16::from_str_radix(t, 16)
        .ok()
        .or_else(|| s.trim().parse::<u16>().ok())
}

#[cfg(debug_assertions)]
fn parse_fake_ports(text: &str) -> Vec<PortInfo> {
    let mut out = Vec::new();
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let parts: Vec<&str> = line.split('|').collect();
        let port = parts.first().map(|s| s.trim()).unwrap_or("");
        if port.is_empty() {
            continue;
        }
        let get = |i: usize| parts.get(i).copied().unwrap_or("");
        out.push(PortInfo {
            port: port.to_string(),
            vid: parse_u16(get(1)),
            pid: parse_u16(get(2)),
            serial: parse_opt(get(3)),
            manufacturer: parse_opt(get(4)),
            product: parse_opt(get(5)),
            driver_path: parse_opt(get(6)),
        });
    }
    out.sort_by(|a, b| {
        let na: u64 = a
            .port
            .chars()
            .skip_while(|c| !c.is_ascii_digit())
            .take_while(|c| c.is_ascii_digit())
            .collect::<String>()
            .parse()
            .unwrap_or(0);
        let nb: u64 = b
            .port
            .chars()
            .skip_while(|c| !c.is_ascii_digit())
            .take_while(|c| c.is_ascii_digit())
            .collect::<String>()
            .parse()
            .unwrap_or(0);
        a.port.cmp(&b.port).then(na.cmp(&nb))
    });
    out
}

/// 当前生效的端口列表（debug + `COMET_TEST_PORTS_FILE` 时读取模拟文件）。
pub fn effective_ports() -> Result<Vec<PortInfo>, io::Error> {
    #[cfg(debug_assertions)]
    if let Some(path) = fake_ports_env_path() {
        let text = std::fs::read_to_string(&path).unwrap_or_default();
        return Ok(parse_fake_ports(&text));
    }
    ports::list_ports()
}

/// 调试构建：若处于模拟端口模式且目标端口不在列表中，open_port 返回端口不存在。
#[cfg(debug_assertions)]
pub fn debug_check_open_port(port: &str) -> Result<(), crate::error::ApiError> {
    if let Some(path) = fake_ports_env_path() {
        let text = std::fs::read_to_string(&path).unwrap_or_default();
        let list = parse_fake_ports(&text);
        if !list.iter().any(|p| p.port == port) {
            return Err(crate::error::ApiError::os(
                "ERR_PORT_NOT_FOUND",
                2,
                format!("打开 {port} 失败：端口不存在，设备可能已拔出"),
            ));
        }
    }
    Ok(())
}

#[cfg(not(debug_assertions))]
pub fn debug_check_open_port(_port: &str) -> Result<(), crate::error::ApiError> {
    Ok(())
}

fn poll_interval_ms() -> u64 {
    #[cfg(debug_assertions)]
    if let Ok(v) = std::env::var("COMET_TEST_HOTPLUG_POLL_MS") {
        if let Ok(n) = v.trim().parse::<u64>() {
            return n.clamp(20, 60_000);
        }
    }
    DEFAULT_POLL_INTERVAL_MS
}

/// 启动热插拔监听线程（在 tauri setup 中调用一次）。
pub fn spawn(app: AppHandle, engine: Arc<Engine>) -> HotplugState {
    let poll_ms = poll_interval_ms();
    let debounce_ms = DEFAULT_DEBOUNCE_MS;
    let mut last_ports = effective_ports().unwrap_or_default();

    let lister: comet_core::platform::hotplug::PortsLister =
        Arc::new(|| effective_ports().unwrap_or_default());

    let handle = spawn_watcher_with(lister, poll_ms, debounce_ms, move |ports| {
        let (added, removed) = diff_ports(&last_ports, &ports);
        last_ports = ports.clone();
        let payload = PortsChangedPayload {
            ports: ports.clone(),
            added: added.clone(),
            removed: removed.clone(),
        };
        let _ = app.emit(EVENT_PORTS_CHANGED, payload);

        if let Some(active_port) = engine.active_port() {
            let still_listed = ports.iter().any(|p| p.port == active_port);
            if !still_listed {
                let _ = engine.device_removed(&app, &active_port);
            }
        }
    });

    HotplugState::new(handle)
}
