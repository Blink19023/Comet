//! G7：接收原始字节自动保存（追加写 / ≤1s 刷盘 / 2GB 分卷）。
//!
//! - `Engine` 持有 `AutoSave`；Event Pump 每收到一个 RX chunk 就调用 `write()` 投递到独立写线程。
//! - 写线程按 64KB 缓冲写入，每 1s 调 `flush()`；进度状态约 5Hz 通过 `autosave://status` 推送。
//! - 单文件达到 2GB（`SEGMENT_LIMIT_BYTES`）前自动切换到 `<stem>.001.<ext>`、`<stem>.002.<ext>`…
//! - 重启恢复（`append: true`）继续追加到主文件/当前分卷；新选择文件（`append: false`）清空覆盖。
//! - 写线程只依赖 `Option<AppHandle>` 推送事件，单测传 `None` 验证纯文件行为。

use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::error::{ApiError, ApiResult};

pub const EVENT_AUTOSAVE_STATUS: &str = "autosave://status";
/// 单分卷上限 2GB。
pub const SEGMENT_LIMIT_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const FLUSH_INTERVAL: Duration = Duration::from_secs(1);
const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);
const WRITE_BUF_BYTES: usize = 64 * 1024;

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct AutoSaveStatus {
    pub active: bool,
    /// 主文件路径（用户选择/配置保存的路径）。
    pub path: String,
    /// 当前正在写入的分卷文件名。
    pub name: String,
    /// 本次自动保存启动以来写入的字节数。
    pub bytes: u64,
    /// 当前分卷文件大小。
    pub file_bytes: u64,
    /// 本次启动已打开的分卷数（≥1）。
    pub segments: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct Shared {
    status: Mutex<AutoSaveStatus>,
    limit: u64,
}

impl Shared {
    fn snapshot(&self) -> AutoSaveStatus {
        lock(&self.status).clone()
    }

    fn update<F: FnOnce(&mut AutoSaveStatus)>(&self, f: F) {
        let mut s = lock(&self.status);
        f(&mut s);
    }

    fn emit(&self, app: Option<&AppHandle>) {
        if let Some(app) = app {
            let _ = app.emit(EVENT_AUTOSAVE_STATUS, self.snapshot());
        }
    }
}

struct Worker {
    tx: Sender<Vec<u8>>,
    handle: JoinHandle<()>,
}

pub struct AutoSave {
    inner: Mutex<Option<Worker>>,
    shared: Arc<Shared>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn segment_path(primary: &Path, index: u32) -> PathBuf {
    if index == 0 {
        return primary.to_path_buf();
    }
    let stem = primary
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "autosave".to_string());
    let mut name = format!("{stem}.{index:03}");
    if let Some(ext) = primary.extension() {
        if !ext.is_empty() {
            name.push('.');
            name.push_str(&ext.to_string_lossy());
        }
    }
    match primary.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.join(name),
        _ => PathBuf::from(name),
    }
}

fn file_name_of(path: &Path) -> String {
    path.file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| path.display().to_string())
}

fn open_segment(path: &Path, append: bool) -> ApiResult<(File, u64)> {
    let mut opts = OpenOptions::new();
    opts.write(true).create(true);
    if append {
        opts.append(true);
    } else {
        opts.truncate(true);
    }
    let file = opts
        .open(path)
        .map_err(|e| ApiError::file_io(&e, format!("打开自动保存文件失败：{}", path.display())))?;
    let len = if append {
        file.metadata().map(|m| m.len()).unwrap_or(0)
    } else {
        0
    };
    Ok((file, len))
}

impl AutoSave {
    pub fn new() -> Self {
        Self::with_limit(SEGMENT_LIMIT_BYTES)
    }

    fn with_limit(limit: u64) -> Self {
        Self {
            inner: Mutex::new(None),
            shared: Arc::new(Shared {
                status: Mutex::new(AutoSaveStatus::default()),
                limit: limit.max(1),
            }),
        }
    }

    pub fn status(&self) -> AutoSaveStatus {
        self.shared.snapshot()
    }

    /// 启动（或替换）自动保存。路径为空返回 `ERR_PARAM_INVALID`；打开文件失败返回 `ERR_FILE_IO`。
    pub fn start(
        &self,
        app: Option<&AppHandle>,
        path: String,
        append: bool,
    ) -> ApiResult<AutoSaveStatus> {
        let raw = path.trim().to_string();
        if raw.is_empty() {
            return Err(ApiError::context("ERR_PARAM_INVALID", "自动保存路径为空"));
        }
        let primary = PathBuf::from(&raw);
        if primary.is_dir() {
            return Err(ApiError::context(
                "ERR_FILE_IO",
                format!("自动保存路径是目录：{}", primary.display()),
            ));
        }

        // 先打开新文件，成功后再停止旧任务（失败时不破坏已有自动保存）。
        if let Some(dir) = primary.parent() {
            if !dir.as_os_str().is_empty() {
                fs::create_dir_all(dir).map_err(|e| {
                    ApiError::file_io(&e, format!("创建自动保存目录失败：{}", dir.display()))
                })?;
            }
        }
        let (file, initial_len) = open_segment(&primary, append)?;
        self.stop_worker();

        let initial = AutoSaveStatus {
            active: true,
            path: primary.display().to_string(),
            name: file_name_of(&primary),
            bytes: 0,
            file_bytes: initial_len,
            segments: 1,
            error: None,
        };
        {
            let mut st = lock(&self.shared.status);
            *st = initial.clone();
        }

        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let shared = self.shared.clone();
        let primary_for_thread = primary.clone();
        let app_for_thread = app.cloned();
        let handle = thread::Builder::new()
            .name("comet-autosave".into())
            .spawn(move || {
                worker_loop(
                    file,
                    initial_len,
                    primary_for_thread,
                    rx,
                    shared,
                    app_for_thread,
                );
            })
            .map_err(|e| ApiError::internal(format!("启动自动保存线程失败：{e}")))?;

        let _ = lock(&self.inner).replace(Worker { tx, handle });
        self.shared.emit(app);
        Ok(initial)
    }

    /// 停止自动保存并等待写线程 flush/退出（幂等）。
    pub fn stop(&self, app: Option<&AppHandle>) -> AutoSaveStatus {
        let (status, stopped) = self.stop_worker();
        if stopped {
            self.shared.emit(app);
        }
        status
    }

    fn stop_worker(&self) -> (AutoSaveStatus, bool) {
        let worker = lock(&self.inner).take();
        let mut stopped = false;
        if let Some(w) = worker {
            drop(w.tx);
            let _ = w.handle.join();
            stopped = true;
        }
        (self.shared.snapshot(), stopped)
    }

    /// Event Pump 调用：把原始 RX 字节异步投递给写线程（未启用时为空操作）。
    pub fn write(&self, data: &[u8]) {
        if data.is_empty() {
            return;
        }
        let guard = lock(&self.inner);
        if let Some(worker) = guard.as_ref() {
            let _ = worker.tx.send(data.to_vec());
        }
    }
}

impl Default for AutoSave {
    fn default() -> Self {
        Self::new()
    }
}

fn worker_loop(
    file: File,
    mut file_bytes: u64,
    primary: PathBuf,
    rx: Receiver<Vec<u8>>,
    shared: Arc<Shared>,
    app: Option<AppHandle>,
) {
    let mut writer = BufWriter::with_capacity(WRITE_BUF_BYTES, file);
    let mut segments: u32 = 1;
    let mut session_bytes: u64 = 0;
    let mut last_flush = Instant::now();
    let mut last_emit = Instant::now();
    let mut last_emitted_bytes: u64 = 0;
    let mut failed = false;

    loop {
        let flush_wait = FLUSH_INTERVAL.saturating_sub(last_flush.elapsed());
        let emit_wait = PROGRESS_INTERVAL.saturating_sub(last_emit.elapsed());
        let wait = flush_wait
            .min(emit_wait)
            .min(Duration::from_millis(100));

        match rx.recv_timeout(wait) {
            Ok(data) => {
                if data.is_empty() {
                    continue;
                }
                // 2GB 分卷：写下一块前若将超限则切到下一分卷（追加写，避免覆盖旧分卷）。
                if file_bytes > 0 && file_bytes + data.len() as u64 > shared.limit {
                    if let Err(e) = writer.flush() {
                        mark_failed(&shared, &app, format!("刷新自动保存文件失败：{e}"));
                        failed = true;
                        break;
                    }
                    let next_index = segments;
                    let next_path = segment_path(&primary, next_index);
                    match open_segment(&next_path, true) {
                        Ok((next_file, next_len)) => {
                            writer = BufWriter::with_capacity(WRITE_BUF_BYTES, next_file);
                            file_bytes = next_len;
                            segments += 1;
                            let name = file_name_of(&next_path);
                            shared.update(|s| {
                                s.name = name;
                                s.segments = segments;
                                s.file_bytes = file_bytes;
                            });
                        }
                        Err(e) => {
                            mark_failed(&shared, &app, format!("创建自动保存分卷失败：{e}"));
                            failed = true;
                            break;
                        }
                    }
                }
                if let Err(e) = writer.write_all(&data) {
                    mark_failed(&shared, &app, format!("写入自动保存文件失败：{e}"));
                    failed = true;
                    break;
                }
                file_bytes += data.len() as u64;
                session_bytes += data.len() as u64;
                shared.update(|s| {
                    s.bytes = session_bytes;
                    s.file_bytes = file_bytes;
                    s.segments = segments;
                });
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }

        if last_flush.elapsed() >= FLUSH_INTERVAL {
            if let Err(e) = writer.flush() {
                mark_failed(&shared, &app, format!("刷新自动保存文件失败：{e}"));
                failed = true;
                break;
            }
            last_flush = Instant::now();
            if session_bytes != last_emitted_bytes {
                shared.emit(app.as_ref());
                last_emitted_bytes = session_bytes;
            }
            last_emit = Instant::now();
        } else if last_emit.elapsed() >= PROGRESS_INTERVAL {
            if session_bytes != last_emitted_bytes {
                shared.emit(app.as_ref());
                last_emitted_bytes = session_bytes;
            }
            last_emit = Instant::now();
        }
    }

    if !failed
        && let Err(e) = writer.flush()
    {
        mark_failed(&shared, &app, format!("刷新自动保存文件失败：{e}"));
    }
    shared.update(|s| {
        s.active = false;
        s.file_bytes = file_bytes;
        s.segments = segments;
    });
    shared.emit(app.as_ref());
}

fn mark_failed(shared: &Shared, app: &Option<AppHandle>, message: String) {
    shared.update(|s| {
        s.active = false;
        s.error = Some(message);
    });
    shared.emit(app.as_ref());
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    static SEQ: AtomicU32 = AtomicU32::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../target/test-tmp")
            .join(format!("autosave-{tag}-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn segment_path_names_primary_and_numbered_segments() {
        let p = Path::new(r"C:\data\rx.bin");
        assert_eq!(segment_path(p, 0), p);
        let s1 = segment_path(p, 1);
        assert_eq!(s1.file_name().unwrap().to_string_lossy(), "rx.001.bin");
        let s2 = segment_path(p, 12);
        assert_eq!(s2.file_name().unwrap().to_string_lossy(), "rx.012.bin");
        let noext = Path::new("log");
        assert_eq!(
            segment_path(noext, 3).file_name().unwrap().to_string_lossy(),
            "log.003"
        );
    }

    #[test]
    fn write_stop_append_and_flush_within_one_second() {
        let dir = temp_dir("basic");
        let path = dir.join("rx.bin");
        let p = path.display().to_string();
        let auto = AutoSave::new();

        let st = auto.start(None, p.clone(), false).expect("start");
        assert!(st.active);
        assert_eq!(st.bytes, 0);
        auto.write(&[1, 2, 3]);
        auto.write(&[4, 5]);
        // 不 stop 的情况下 1s 内应已 flush 到磁盘
        std::thread::sleep(Duration::from_millis(1150));
        assert_eq!(fs::read(&path).unwrap(), vec![1, 2, 3, 4, 5]);
        let mid = auto.status();
        assert!(mid.active);
        assert_eq!(mid.bytes, 5);
        assert!(mid.file_bytes >= 5);

        let stopped = auto.stop(None);
        assert!(!stopped.active);
        assert_eq!(stopped.bytes, 5);
        assert_eq!(fs::read(&path).unwrap(), vec![1, 2, 3, 4, 5]);

        // append=true 在重启后继续追加
        auto.start(None, p.clone(), true).unwrap();
        auto.write(&[6, 7]);
        let stopped2 = auto.stop(None);
        assert_eq!(stopped2.bytes, 2);
        assert_eq!(fs::read(&path).unwrap(), vec![1, 2, 3, 4, 5, 6, 7]);

        // append=false 清空覆盖
        auto.start(None, p, false).unwrap();
        auto.write(&[9]);
        auto.stop(None);
        assert_eq!(fs::read(&path).unwrap(), vec![9]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rotation_uses_numbered_segments() {
        let dir = temp_dir("rotate");
        let path = dir.join("log.bin");
        let auto = AutoSave::with_limit(10);
        auto.start(None, path.display().to_string(), false).unwrap();
        auto.write(b"123456");
        auto.write(b"7890"); // 恰好到 10B，仍在主文件
        auto.write(b"ABCD"); // 将超 10B → 切换 log.001.bin
        let stopped = auto.stop(None);
        assert!(!stopped.active);
        assert_eq!(stopped.segments, 2);
        assert_eq!(stopped.name, "log.001.bin");
        assert_eq!(stopped.bytes, 14);
        assert_eq!(fs::read(&path).unwrap(), b"1234567890");
        let seg = dir.join("log.001.bin");
        assert_eq!(fs::read(&seg).unwrap(), b"ABCD");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalid_paths_return_contract_errors() {
        let auto = AutoSave::new();
        let e = auto.start(None, "   ".into(), false).unwrap_err();
        assert_eq!(e.code, "ERR_PARAM_INVALID");
        let dir = temp_dir("dirstart");
        let e2 = auto.start(None, dir.display().to_string(), false).unwrap_err();
        assert_eq!(e2.code, "ERR_FILE_IO");
        let _ = fs::remove_dir_all(&dir);
        let empty = auto.stop(None);
        assert!(!empty.active);
    }
}
