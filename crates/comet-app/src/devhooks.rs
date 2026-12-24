//! 调试构建专用环境变量钩子（`cfg!(debug_assertions)`，发布构建不编译本模块）。
//!
//! | 变量 | 作用 |
//! |---|---|
//! | `COMET_AUTOPEN=COM5` | 启动后自动打开端口（联调/自动化截图） |
//! | `COMET_BAUD=2000000` | 配合 AUTOPEN 的波特率，默认 115200 |
//! | `COMET_AUTOSEND="AT+GMR\r\n"` | 打开成功后发一帧（`\r \n \t \\` 转义生效） |
//! | `COMET_AUTOSEND_INTERVAL=1000` | 按毫秒间隔循环发送（联调对端接收用，进程存活期间持续） |
//! | `COMET_CYCLES=20` | 打开/关闭循环 N 次（线程/句柄泄漏回归） |
//! | `COMET_CYCLE_MS=500` | 循环中每次 open/close 之间的间隔 |
//! | `COMET_AUTORX_FILE=<json>` | 按 JSON 脚本向 WebView 注入合成 `rx://batch` 事件（无需串口/对端；见 `spawn_autorx`） |
//! | `COMET_TEST_OPEN_FILE=<path>` | 调试构建下 `choose_open_file`/`choose_open_path` 直接返回该路径（跳过文件对话框；见 `commands.rs`） |
//! | `COMET_TEST_SAVE_PATH=<path>` | 调试构建下 `choose_save_path` 直接返回该路径（跳过保存对话框；G7 自动化验收用） |
//! | `COMET_TEST_PORTS_FILE=<path>` | 调试构建下用文本文件模拟端口列表（`port\|vid\|pid\|serial\|manufacturer\|product\|driver_path`，G5 热插拔/详情验收） |
//! | `COMET_TEST_HOTPLUG_POLL_MS=250` | 调试构建下覆盖热插拔兜底轮询间隔（默认 1000ms；测试提速） |
//!
//! 另见 `events.rs`：`COMET_STATS_LOG=<path>` 每 5s 追加一行统计 CSV。

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use comet_core::serial::SerialParams;
use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::engine::Engine;

pub fn install(app: &AppHandle) {
    let port = std::env::var("COMET_AUTOPEN")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let baud: u32 = std::env::var("COMET_BAUD")
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(115_200);
    let autosend = std::env::var("COMET_AUTOSEND").ok().filter(|s| !s.is_empty());
    let autosend_interval: u64 = std::env::var("COMET_AUTOSEND_INTERVAL")
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(0);
    let cycles: u32 = std::env::var("COMET_CYCLES")
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(0);
    let cycle_ms: u64 = std::env::var("COMET_CYCLE_MS")
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(500);
    let autorx = std::env::var("COMET_AUTORX_FILE")
        .ok()
        .filter(|s| !s.trim().is_empty());

    if let Some(path) = autorx {
        spawn_autorx(app.clone(), path.trim().to_string());
    }

    if port.is_none() && cycles == 0 {
        return;
    }

    let app = app.clone();
    std::thread::Builder::new()
        .name("comet-devhooks".into())
        .spawn(move || {
            let engine = app.state::<Arc<Engine>>().inner().clone();
            let port = port.unwrap_or_default();

            if cycles > 0 && !port.is_empty() {
                for i in 0..cycles {
                    match engine.open(&app, params(&port, baud)) {
                        Ok(()) => eprintln!("[devhooks] cycle {}/{cycles} open ok", i + 1),
                        Err(e) => eprintln!("[devhooks] cycle {}/{cycles} open FAILED: {e}", i + 1),
                    }
                    std::thread::sleep(Duration::from_millis(cycle_ms));
                    engine.close(&app);
                    std::thread::sleep(Duration::from_millis(cycle_ms));
                }
                eprintln!("[devhooks] {cycles} open/close cycles done");
            }

            if port.is_empty() {
                return;
            }
            if let Err(e) = engine.open(&app, params(&port, baud)) {
                eprintln!("[devhooks] autopen {port} failed: {e}");
                return;
            }
            eprintln!("[devhooks] autopen {port} @ {baud} ok");

            if let Some(text) = autosend {
                std::thread::sleep(Duration::from_millis(300));
                let bytes = decode_escapes(&text);
                loop {
                    match engine.send(bytes.clone()) {
                        Ok(n) => eprintln!("[devhooks] autosend {n} bytes ok"),
                        Err(e) => eprintln!("[devhooks] autosend failed: {e}"),
                    }
                    if autosend_interval == 0 {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(autosend_interval));
                }
            }
        })
        .expect("failed to spawn devhooks thread");
}

fn params(port: &str, baud: u32) -> SerialParams {
    SerialParams {
        port: port.to_string(),
        baud,
        ..SerialParams::default()
    }
}

// ---- 合成 RX 注入（仅调试构建） --------------------------------------------
//
// 用途：当测试串口对（COM5/COM6）被其他程序占用时，仍能在真实 WebView 中验证
// 接收显示链路（`rx://batch` → packet.js → logview.js）。不经过串口驱动与 Event Pump。
//
// 文件格式（JSON）：
// {
//   "start_delay_ms": 2200,
//   "steps": [
//     { "delay_ms": 0,   "text": "TS,...\r\n" },
//     { "delay_ms": 400, "text": "部分行" },
//     { "delay_ms": 0,   "b64": "AAECAw==" }
//   ]
// }

#[derive(Deserialize)]
struct AutoRxFile {
    #[serde(default)]
    start_delay_ms: u64,
    #[serde(default)]
    steps: Vec<AutoRxStep>,
}

#[derive(Deserialize)]
struct AutoRxStep {
    #[serde(default)]
    delay_ms: u64,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    b64: Option<String>,
}

#[derive(serde::Serialize, Clone)]
struct InjectChunk {
    mono_us: u64,
    wall_us: u64,
    len: usize,
    b64: String,
}

#[derive(serde::Serialize, Clone)]
struct InjectBatch {
    seq_start: u64,
    items: Vec<InjectChunk>,
}

fn spawn_autorx(app: AppHandle, path: String) {
    std::thread::Builder::new()
        .name("comet-autorx".into())
        .spawn(move || {
            let raw = match std::fs::read_to_string(&path) {
                Ok(s) => s,
                Err(e) => {
                    eprintln!("[devhooks] autorx read failed: {e}");
                    return;
                }
            };
            let file: AutoRxFile = match serde_json::from_str(&raw) {
                Ok(f) => f,
                Err(e) => {
                    eprintln!("[devhooks] autorx parse failed: {e}");
                    return;
                }
            };
            std::thread::sleep(Duration::from_millis(file.start_delay_ms.max(1)));
            let started = std::time::Instant::now();
            let mut seq: u64 = 0;
            for step in &file.steps {
                if step.delay_ms > 0 {
                    std::thread::sleep(Duration::from_millis(step.delay_ms));
                }
                let bytes: Vec<u8> = if let Some(b64) = &step.b64 {
                    match base64::engine::general_purpose::STANDARD.decode(b64.trim()) {
                        Ok(b) => b,
                        Err(e) => {
                            eprintln!("[devhooks] autorx bad b64: {e}");
                            continue;
                        }
                    }
                } else {
                    step.text.clone().unwrap_or_default().into_bytes()
                };
                let wall = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_micros() as u64;
                let mono = started.elapsed().as_micros() as u64;
                let batch = InjectBatch {
                    seq_start: seq,
                    items: vec![InjectChunk {
                        mono_us: mono,
                        wall_us: wall,
                        len: bytes.len(),
                        b64: base64::engine::general_purpose::STANDARD.encode(&bytes),
                    }],
                };
                seq += 1;
                if let Err(e) = app.emit("rx://batch", batch) {
                    eprintln!("[devhooks] autorx emit failed: {e}");
                }
                eprintln!("[devhooks] autorx step {seq} bytes={}", bytes.len());
            }
        })
        .expect("failed to spawn autorx thread");
}

/// 解析 `\r` `\n` `\t` `\\` 转义（其余原样保留）。
fn decode_escapes(input: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    let mut chars = input.chars();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.extend_from_slice(c.to_string().as_bytes());
            continue;
        }
        match chars.next() {
            Some('r') => out.push(b'\r'),
            Some('n') => out.push(b'\n'),
            Some('t') => out.push(b'\t'),
            Some('\\') => out.push(b'\\'),
            Some(other) => {
                out.push(b'\\');
                out.extend_from_slice(other.to_string().as_bytes());
            }
            None => out.push(b'\\'),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::decode_escapes;

    #[test]
    fn decodes_crlf() {
        assert_eq!(decode_escapes("AT+GMR\\r\\n"), b"AT+GMR\r\n");
        assert_eq!(decode_escapes("a\\\\b"), b"a\\b");
        assert_eq!(decode_escapes("普通文本"), "普通文本".as_bytes());
    }
}
