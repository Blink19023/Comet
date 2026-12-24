//! 串口数据类型与会话接口。

use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime};

use crate::platform::win_serial::{FlowControl, Parity, PortSettings, StopBits};

#[derive(Clone, Debug)]
pub struct SerialParams {
    pub port: String,
    pub baud: u32,
    pub data_bits: u8,
    pub stop_bits: f32,
    pub parity: String,
    pub flow: String,
    pub dtr: bool,
    pub rts: bool,
}

impl Default for SerialParams {
    fn default() -> Self {
        Self {
            port: String::new(),
            baud: 115_200,
            data_bits: 8,
            stop_bits: 1.0,
            parity: "none".into(),
            flow: "none".into(),
            dtr: true,
            rts: true,
        }
    }
}

impl SerialParams {
    pub fn to_port_settings(&self) -> Result<PortSettings, String> {
        let parity = match self.parity.as_str() {
            "none" => Parity::None,
            "odd" => Parity::Odd,
            "even" => Parity::Even,
            "mark" => Parity::Mark,
            "space" => Parity::Space,
            other => return Err(format!("未知校验位：{other}")),
        };
        let flow = match self.flow.as_str() {
            "none" => FlowControl::None,
            "software" => FlowControl::Software,
            "hardware" => FlowControl::Hardware,
            other => return Err(format!("未知流控：{other}")),
        };
        Ok(PortSettings {
            baud: self.baud,
            data_bits: self.data_bits,
            stop_bits: if (self.stop_bits - 2.0).abs() < 0.01 {
                StopBits::Two
            } else if (self.stop_bits - 1.5).abs() < 0.01 {
                StopBits::OnePointFive
            } else {
                StopBits::One
            },
            parity,
            flow,
            dtr: self.dtr,
            rts: self.rts,
        })
    }
}

/// 接收线程产出的原始数据块（零聚合，读取时刻打点）。
pub struct Chunk {
    pub seq: u64,
    pub data: Vec<u8>,
    pub t_mono: Instant,
    pub wall: SystemTime,
}

/// G4：会话级选项（来自 `config.send`，在打开会话时快照）。
#[derive(Clone, Debug)]
pub struct SessionOptions {
    pub write_timeout_ms: u64,
    /// `pause` | `interleave`
    pub file_policy: String,
    pub loop_min_interval_ms: u64,
}

impl Default for SessionOptions {
    fn default() -> Self {
        Self {
            write_timeout_ms: 1000,
            file_policy: "pause".into(),
            loop_min_interval_ms: 1,
        }
    }
}

/// 写线程消息：普通/循环发送项或启动文件流式发送。
#[derive(Debug)]
pub struct SendItem {
    pub data: Vec<u8>,
    /// 循环发送的绝对期望时刻（写线程精确等待到该时刻后立即 WriteFile）。
    pub deadline: Option<Instant>,
    /// 循环间隔（用于迟到 >1 个 interval 的跳拍判断）。
    pub interval: Option<Duration>,
    /// 是否产生 tx://echo（循环/手动/快捷 true；文件分块 false，进度走 file://progress）。
    pub echo: bool,
    pub loop_id: Option<u64>,
}

#[derive(Debug)]
pub enum WriterMsg {
    Send(SendItem),
    StartFile {
        id: u64,
        path: PathBuf,
        chunk_bytes: usize,
    },
}

pub enum SerialEvent {
    /// 发送线程写入成功后回传（用于回显与统计）。
    Echo { data: Vec<u8>, wall: SystemTime },
    /// 非致命错误（写超时等）。
    Error(String),
    /// 读线程判定断线（设备拔出/句柄失效）。
    Disconnected(String),
    /// 循环任务进度/结束（1Hz + 结束/取消时立即；active=false 表示任务已结束或取消）。
    LoopTick {
        id: u64,
        sent: u32,
        skipped: u64,
        interval_ms: u64,
        count: Option<u32>,
        active: bool,
    },
    /// 文件发送进度（约 100ms 一次 + 暂停/继续/完成/取消/失败时立即；done=true 为终止事件）。
    FileProgress {
        id: u64,
        sent: u64,
        total: u64,
        rate_bps: u64,
        canceled: bool,
        done: bool,
        paused: bool,
        error: Option<String>,
    },
}

#[derive(Debug)]
pub enum SendError {
    QueueFull,
    Closed,
    Invalid(String),
}

impl std::fmt::Display for SendError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SendError::QueueFull => write!(f, "发送队列已满"),
            SendError::Closed => write!(f, "串口未打开"),
            SendError::Invalid(msg) => write!(f, "{msg}"),
        }
    }
}

#[derive(Debug)]
pub enum SerialError {
    /// 参数非法（端口为空、校验位/流控取值未知等）。
    Invalid(String),
    /// 打开失败：`os_code` 保留 Win32 原始错误码，供 app 层映射为 `ApiError`。
    Open { message: String, os_code: Option<u32> },
}

impl std::fmt::Display for SerialError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SerialError::Invalid(m) => write!(f, "{m}"),
            SerialError::Open { message, .. } => write!(f, "{message}"),
        }
    }
}
