//! Comet 串口内核：Windows 重叠 I/O 串口、会话读写线程、配置 TOML 存储。
//!
//! 约束：本 crate 不依赖 Tauri / UI；`platform::win_serial` 是唯一允许写
//! `unsafe` 与直接使用 `windows-sys` 的地方（原样复用已验证实现）。

pub mod config;
pub mod data;
pub mod platform;
pub mod serial;
