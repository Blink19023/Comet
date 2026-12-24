//! 配置读写：便携模式判定、原子写、损坏自愈。

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::config::schema::AppConfig;

/// 候选配置路径（按优先级）：
/// 1. `COMET_CONFIG`（开发/测试覆盖，仅此一路径）
/// 2. exe 同目录 `config.toml`（便携模式，仅当文件已存在）
/// 3. `%APPDATA%\Comet\config.toml`
/// 4. `%LOCALAPPDATA%\Comet\config.toml`（APPDATA 被策略禁止写入时回退）
/// 5. exe 同目录 `config.toml`（最后兜底）
fn candidate_paths() -> Vec<PathBuf> {
    if let Some(path) = std::env::var_os("COMET_CONFIG") {
        if !path.is_empty() {
            return vec![PathBuf::from(path)];
        }
    }
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(PathBuf::from));
    let mut paths = Vec::new();
    if let Some(dir) = &exe_dir {
        let portable = dir.join("config.toml");
        if portable.is_file() {
            paths.push(portable);
        }
    }
    if let Some(base) = std::env::var_os("APPDATA") {
        paths.push(PathBuf::from(base).join("Comet").join("config.toml"));
    }
    if let Some(base) = std::env::var_os("LOCALAPPDATA") {
        paths.push(PathBuf::from(base).join("Comet").join("config.toml"));
    }
    if let Some(dir) = exe_dir {
        paths.push(dir.join("config.toml"));
    }
    if paths.is_empty() {
        paths.push(PathBuf::from("config.toml"));
    }
    paths
}

/// 当前生效的配置路径：优先已存在的文件，否则用默认候选（APPDATA）。
pub fn config_path() -> PathBuf {
    let candidates = candidate_paths();
    candidates
        .iter()
        .find(|p| p.is_file())
        .cloned()
        .unwrap_or_else(|| candidates[0].clone())
}

/// 读取配置；损坏时备份为 `.bak` 并返回默认值（附警告信息供 UI 提示）。
pub fn load() -> (AppConfig, Option<String>) {
    let path = config_path();
    if !path.is_file() {
        return (AppConfig::default(), None);
    }
    match fs::read_to_string(&path) {
        Ok(text) => match toml::from_str::<AppConfig>(&text) {
            Ok(cfg) => (cfg, None),
            Err(e) => {
                let backup = path.with_extension("toml.bak");
                let _ = fs::copy(&path, &backup);
                (
                    AppConfig::default(),
                    Some(format!(
                        "配置文件解析失败，已备份为 {}，本次使用默认配置（{}）",
                        backup.display(),
                        e
                    )),
                )
            }
        },
        Err(e) => (
            AppConfig::default(),
            Some(format!("配置文件读取失败：{e}")),
        ),
    }
}

/// 原子保存：依次尝试候选路径，返回实际写入路径。
pub fn save(cfg: &AppConfig) -> io::Result<PathBuf> {
    let mut last_err = None;
    for path in candidate_paths() {
        match save_to(&path, cfg) {
            Ok(()) => return Ok(path),
            Err(e) => last_err = Some(e),
        }
    }
    Err(last_err.unwrap_or_else(|| io::Error::other("no writable config path")))
}

pub fn save_to(path: &Path, cfg: &AppConfig) -> io::Result<()> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| with_ctx("create_dir_all", dir, e))?;
    }
    let text = toml::to_string_pretty(cfg)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.to_string()))?;
    let tmp = path.with_extension("toml.tmp");
    fs::write(&tmp, text).map_err(|e| with_ctx("write", &tmp, e))?;
    fs::rename(&tmp, path).map_err(|e| with_ctx("rename", path, e))
}

fn with_ctx(op: &str, path: &Path, e: io::Error) -> io::Error {
    io::Error::new(
        e.kind(),
        format!("{op} {} 失败: {e}", path.display()),
    )
}
