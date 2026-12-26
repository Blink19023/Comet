//! 配置数据结构（对应 Appendix B）。

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Lang {
    Zh,
    En,
}

impl Default for Lang {
    fn default() -> Self {
        Self::Zh
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ThemeMode {
    System,
    Dark,
    Light,
}

impl Default for ThemeMode {
    fn default() -> Self {
        Self::System
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct AppConfig {
    pub lang: Lang,
    pub theme: ThemeMode,
    pub always_on_top: bool,
    pub window: WindowConfig,
    pub serial: SerialConfig,
    pub receive: ReceiveConfig,
    pub send: SendConfig,
    pub ui: UiConfig,
    pub quick: QuickConfig,
    pub history: Vec<String>,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            lang: Lang::Zh,
            theme: ThemeMode::System,
            always_on_top: false,
            window: WindowConfig::default(),
            serial: SerialConfig::default(),
            receive: ReceiveConfig::default(),
            send: SendConfig::default(),
            ui: UiConfig::default(),
            quick: QuickConfig::default(),
            history: Vec::new(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct WindowConfig {
    /// 窗口几何统一使用物理像素（多显示器/混合 DPI 下精确保存与恢复）。
    /// width/height 为客户区（inner），x/y 为外框左上角；width/height 为 0 表示尚未保存过几何。
    pub width: f32,
    pub height: f32,
    pub x: f32,
    pub y: f32,
    pub maximized: bool,
}

impl Default for WindowConfig {
    fn default() -> Self {
        Self {
            width: 0.0,
            height: 0.0,
            x: 0.0,
            y: 0.0,
            maximized: false,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SerialConfig {
    pub port: String,
    pub baud: u32,
    pub data_bits: u8,
    pub stop_bits: f32,
    pub parity: String,
    pub flow: String,
    pub dtr_on_open: bool,
    pub rts_on_open: bool,
    /// 启动时用已保存参数自动打开上次端口。
    pub auto_open: bool,
    pub reconnect: bool,
    pub reconnect_interval_ms: u64,
    pub reconnect_max_attempts: u32,
}

impl Default for SerialConfig {
    fn default() -> Self {
        Self {
            port: String::new(),
            baud: 115_200,
            data_bits: 8,
            stop_bits: 1.0,
            parity: "none".into(),
            flow: "none".into(),
            dtr_on_open: true,
            rts_on_open: true,
            auto_open: false,
            reconnect: false,
            reconnect_interval_ms: 1000,
            reconnect_max_attempts: 10,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct ReceiveConfig {
    pub encoding: String,
    pub hex_mode: bool,
    pub timestamp: bool,
    pub timestamp_format: String,
    pub split: String,
    pub window_ms: u64,
    pub auto_wrap: bool,
    pub auto_scroll: bool,
    pub buffer_max_bytes: usize,
    pub echo: bool,
    /// 日志页是否显示 TX 发送回显（仅影响日志显示，不丢弃数据）。
    pub show_tx: bool,
    /// 接收原始字节自动保存开关与目标路径。
    pub auto_save: bool,
    pub auto_save_path: String,
}

impl Default for ReceiveConfig {
    fn default() -> Self {
        Self {
            encoding: "utf-8".into(),
            hex_mode: false,
            timestamp: true,
            timestamp_format: "hms.ms".into(),
            split: "line".into(),
            window_ms: 20,
            auto_wrap: true,
            auto_scroll: true,
            buffer_max_bytes: 256 * 1024,
            echo: true,
            show_tx: true,
            auto_save: false,
            auto_save_path: String::new(),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct SendConfig {
    pub mode: String,
    pub newline: String,
    pub append_checksum: String,
    pub checksum_byte_order: String,
    // 校验算法参数（CRC16 默认 CCITT-FALSE；CRC32 默认 IEEE）。
    pub crc16_poly: u32,
    pub crc16_init: u32,
    pub crc16_xorout: u32,
    pub crc16_refin: bool,
    pub crc16_refout: bool,
    pub crc32_poly: u32,
    pub crc32_init: u32,
    pub crc32_xorout: u32,
    pub crc32_refin: bool,
    pub crc32_refout: bool,
    // G4：发送历史条数（1–50）、循环最小间隔（ms）、文件发送期间循环策略（pause/interleave）、写超时（ms）。
    pub history_limit: u32,
    pub loop_min_interval_ms: u64,
    pub file_send_policy: String,
    pub write_timeout_ms: u64,
}

impl Default for SendConfig {
    fn default() -> Self {
        Self {
            mode: "text".into(),
            newline: "crlf".into(),
            append_checksum: "none".into(),
            checksum_byte_order: "little".into(),
            crc16_poly: 0x1021,
            crc16_init: 0xFFFF,
            crc16_xorout: 0x0000,
            crc16_refin: false,
            crc16_refout: false,
            crc32_poly: 0x04C1_1DB7,
            crc32_init: 0xFFFF_FFFF,
            crc32_xorout: 0xFFFF_FFFF,
            crc32_refin: true,
            crc32_refout: true,
            history_limit: 50,
            loop_min_interval_ms: 1,
            file_send_policy: "pause".into(),
            write_timeout_ms: 1000,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct UiConfig {
    pub font_family: String,
    pub font_size: f32,
    pub quick_panel_visible: bool,
    pub diagnostics_visible: bool,
    pub receive_panel_width: f32,
    pub quick_panel_width: f32,
    pub send_panel_height: f32,
    pub log_level: String,
    /// G3：诊断面板宽度（逻辑 px，190–400）；默认 264。
    pub diagnostics_width: f32,
    /// G3：发送区折叠状态（折叠后仅保留顶栏 40px）。
    pub send_collapsed: bool,
    /// 终端字号（逻辑 px，10–24，默认 13）。
    pub term_font_size: f32,
}

impl Default for UiConfig {
    fn default() -> Self {
        Self {
            font_family: "mono".into(),
            font_size: 14.0,
            quick_panel_visible: true,
            diagnostics_visible: false,
            receive_panel_width: 640.0,
            quick_panel_width: 176.0,
            send_panel_height: 172.0,
            log_level: "info".into(),
            diagnostics_width: 264.0,
            send_collapsed: false,
            term_font_size: 13.0,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct QuickConfig {
    pub groups: Vec<QuickGroup>,
}

impl Default for QuickConfig {
    fn default() -> Self {
        Self {
            groups: vec![default_at_group()],
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct QuickGroup {
    pub name: String,
    pub buttons: Vec<QuickButton>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct QuickButton {
    pub label: String,
    pub mode: String,
    pub payload: String,
    /// 快捷按钮发送时追加的行尾：`none` / `lf` / `crlf` / `cr`。
    pub newline: String,
    /// 可选 Alt+数字 快捷键（如 "Alt+1"）；空串表示未设置。
    pub shortcut: String,
}

fn default_at_group() -> QuickGroup {
    let texts = [
        ("AT", "AT"),
        ("AT+RST", "AT+RST"),
        ("ATE0", "ATE0"),
        ("ATE1", "ATE1"),
        ("AT+GMR", "AT+GMR"),
        ("AT+CSQ", "AT+CSQ"),
        ("AT+CGMR", "AT+CGMR"),
        ("AT+CREG?", "AT+CREG?"),
    ];
    QuickGroup {
        name: "AT 指令集".into(),
        buttons: texts
            .iter()
            .map(|(label, payload)| QuickButton {
                label: (*label).into(),
                mode: "text".into(),
                payload: (*payload).into(),
                newline: "crlf".into(),
                shortcut: String::new(),
            })
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incomplete_config_is_rejected() {
        let partial = r#"
lang = "zh"
theme = "system"
"#;
        assert!(toml::from_str::<AppConfig>(partial).is_err());
    }

    #[test]
    fn config_roundtrip() {
        let mut cfg = AppConfig::default();
        cfg.serial.auto_open = true;
        cfg.receive.auto_save = true;
        cfg.receive.auto_save_path = r"C:\data\rx.bin".into();
        let text = toml::to_string_pretty(&cfg).unwrap();
        let back: AppConfig = toml::from_str(&text).unwrap();
        assert!(back.serial.auto_open);
        assert!(back.receive.auto_save);
        assert_eq!(back.receive.auto_save_path, r"C:\data\rx.bin");
        assert_eq!(back.receive.buffer_max_bytes, 256 * 1024);
    }
}
