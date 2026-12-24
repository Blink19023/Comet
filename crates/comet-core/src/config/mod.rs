//! 配置 schema 与持久化。
//!
//! 遵循《执行方案.md》Appendix B 的 TOML 结构。
//! 便携模式：exe 同目录存在 `config.toml` 时优先使用该文件，否则用 `%APPDATA%\Comet\config.toml`。

pub mod schema;
pub mod store;

pub use schema::*;
pub use store::{config_path, load, save};
