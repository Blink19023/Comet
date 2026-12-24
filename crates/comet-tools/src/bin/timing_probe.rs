//! G4 验收探针：循环发送精度 / 文件流式发送 / 取消 / 取消全部。
//!
//! 用法：
//!   timing_probe makefile --path FILE --size-mb 10
//!   timing_probe loop --tx COM5 --rx COM6 --interval 100 --count 1000 [--csv out.csv]
//!   timing_probe file --tx COM5 --rx COM6 --file FILE [--chunk 4096]
//!   timing_probe cancel --tx COM5 --rx COM6 --file FILE [--chunk 4096]
//!   timing_probe cancel-all --tx COM5 --rx COM6 --file FILE [--policy pause|interleave] [--interval 20]
//!
//! 每个验收模式输出一行 JSON（含 `pass`），失败时退出码为 1。
//! 依赖 COM5↔COM6（com0com 虚拟串口对）。

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use comet_core::platform::win_serial::{PortSettings, WinSerial};
use comet_core::serial::types::SerialEvent;
use comet_core::serial::session::Session;
use comet_core::serial::types::{SerialParams, SessionOptions};
use sha2::{Digest, Sha256};

fn arg_map(args: &[String]) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if let Some(rest) = a.strip_prefix("--") {
            if let Some((k, v)) = rest.split_once('=') {
                map.insert(k.to_string(), v.to_string());
            } else {
                let v = args.get(i + 1).cloned().unwrap_or_default();
                map.insert(rest.to_string(), v);
                i += 1;
            }
        }
        i += 1;
    }
    map
}

fn get(args: &HashMap<String, String>, key: &str, dflt: &str) -> String {
    args.get(key).cloned().unwrap_or_else(|| dflt.to_string())
}

fn get_u64(args: &HashMap<String, String>, key: &str, dflt: u64) -> u64 {
    args.get(key)
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(dflt)
}

fn serial_params(port: &str) -> SerialParams {
    let mut p = SerialParams::default();
    p.port = port.to_string();
    p
}

fn open_tx(port: &str, options: SessionOptions) -> Result<Session, String> {
    Session::open_with_options(serial_params(port), options).map_err(|e| e.to_string())
}

fn open_rx(port: &str) -> Result<Arc<WinSerial>, String> {
    WinSerial::open(port, &PortSettings::default()).map_err(|e| format!("打开 {port} 失败：{e}"))
}

fn sha256_file(path: &Path) -> Result<(u64, String), String> {
    let mut f = File::open(path).map_err(|e| format!("打开文件失败：{e}"))?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    let mut total = 0u64;
    loop {
        let n = f.read(&mut buf).map_err(|e| format!("读取文件失败：{e}"))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        h.update(&buf[..n]);
    }
    let digest = h
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    Ok((total, digest))
}

fn makefile(path: &str, size: u64) -> Result<(), String> {
    let mut f = File::create(path).map_err(|e| format!("创建文件失败：{e}"))?;
    // 确定性伪随机字节流（splitmix64），便于复现与独立 SHA256 校验。
    let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
    let mut written = 0u64;
    let mut buf = vec![0u8; 64 * 1024];
    while written < size {
        let want = ((size - written) as usize).min(buf.len());
        let mut i = 0;
        while i < want {
            state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = state;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            z ^= z >> 31;
            let bytes = z.to_le_bytes();
            let take = (want - i).min(8);
            buf[i..i + take].copy_from_slice(&bytes[..take]);
            i += take;
        }
        f.write_all(&buf[..want]).map_err(|e| format!("写入文件失败：{e}"))?;
        written += want as u64;
    }
    f.flush().map_err(|e| format!("刷新文件失败：{e}"))?;
    let (total, sha) = sha256_file(Path::new(path))?;
    println!(
        "{{\"mode\":\"makefile\",\"path\":\"{}\",\"bytes\":{},\"sha256\":\"{}\",\"pass\":true}}",
        path.replace('\\', "\\\\"),
        total,
        sha
    );
    Ok(())
}

fn write_csv(path: &str, header: &str, rows: &[String]) -> Result<(), String> {
    let mut f = File::create(path).map_err(|e| format!("创建 CSV 失败：{e}"))?;
    writeln!(f, "{header}").map_err(|e| e.to_string())?;
    for r in rows {
        writeln!(f, "{r}").map_err(|e| e.to_string())?;
    }
    Ok(())
}

// ------------------------------ loop ------------------------------

struct LoopReport {
    interval_ms: u64,
    count: u64,
    received: u64,
    first_to_last_ms: f64,
    expected_span_ms: f64,
    span_error_pct: f64,
    max_dev_ms: f64,
    mean_delta_ms: f64,
    min_delta_ms: f64,
    max_delta_ms: f64,
    api_samples: u64,
    p50_ms: f64,
    p99_ms: f64,
    max_ms: f64,
    min_ms: f64,
    skips: u64,
    tx_bytes: u64,
    echo_bytes: u64,
    loop_terminal: bool,
    loop_sent: u32,
    loop_skipped: u64,
    rx_matches: bool,
}

fn run_loop(args: &HashMap<String, String>) -> Result<bool, String> {
    let tx_port = get(args, "tx", "COM5");
    let rx_port = get(args, "rx", "COM6");
    let interval_ms = get_u64(args, "interval", 100);
    let count = get_u64(args, "count", 1000);
    let payload = get(args, "payload", "G");
    let payload = payload.as_bytes().to_vec();
    if payload.len() != 1 {
        return Err("loop 模式 --payload 仅支持单字节".into());
    }
    let csv_path = args.get("csv").cloned();

    let rx = open_rx(&rx_port)?;
    let mut session = open_tx(&tx_port, SessionOptions::default())?;
    let expected_bytes = count * payload.len() as u64;

    let start = Instant::now();
    let id = session
        .loop_start(payload.clone(), interval_ms, Some(count as u32))
        .map_err(|e| format!("loop_start 失败：{e}"))?;

    let mut arrivals: Vec<Instant> = Vec::with_capacity(count as usize);
    let mut buf = vec![0u8; 4096];
    let timeout = Duration::from_millis(interval_ms * (count + 1) + 10_000);
    while (arrivals.len() as u64) < count {
        if start.elapsed() > timeout {
            break;
        }
        match rx.read(&mut buf) {
            Ok(0) => continue,
            Ok(n) => {
                let now = Instant::now();
                let take = (n as u64).min(count - arrivals.len() as u64) as usize;
                for _ in 0..take {
                    arrivals.push(now);
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => break,
            Err(e) => return Err(format!("RX 读取失败：{e}")),
        }
    }

    // 收集事件：Echo + 循环终止事件（等待最多 2s）
    let mut echo_bytes = 0u64;
    let mut terminal = false;
    let mut loop_sent = 0u32;
    let mut loop_skipped = 0u64;
    let drain_deadline = Instant::now() + Duration::from_millis(2000);
    loop {
        match session.event_rx().recv_timeout(Duration::from_millis(20)) {
            Ok(SerialEvent::Echo { data, .. }) => echo_bytes += data.len() as u64,
            Ok(SerialEvent::LoopTick {
                id: tick_id,
                sent,
                skipped,
                active,
                ..
            }) => {
                if tick_id == id && !active {
                    terminal = true;
                    loop_sent = sent;
                    loop_skipped = skipped;
                }
            }
            Ok(_) => {}
            Err(_) => {
                if terminal || Instant::now() > drain_deadline {
                    break;
                }
            }
        }
    }

    let mut deltas_ms: Vec<f64> = Vec::new();
    for i in 1..arrivals.len() {
        deltas_ms.push(arrivals[i].duration_since(arrivals[i - 1]).as_secs_f64() * 1000.0);
    }
    let first_to_last_ms = if arrivals.len() >= 2 {
        arrivals[arrivals.len() - 1]
            .duration_since(arrivals[0])
            .as_secs_f64()
            * 1000.0
    } else {
        0.0
    };
    let expected_span_ms = (count.saturating_sub(1) * interval_ms) as f64;
    let span_error_pct = if expected_span_ms > 0.0 {
        ((first_to_last_ms - expected_span_ms).abs() / expected_span_ms) * 100.0
    } else {
        0.0
    };
    let max_dev_ms = if !arrivals.is_empty() {
        arrivals
            .iter()
            .enumerate()
            .map(|(i, t)| {
                let ideal = i as f64 * interval_ms as f64;
                let actual = t.duration_since(arrivals[0]).as_secs_f64() * 1000.0;
                (actual - ideal).abs()
            })
            .fold(0.0_f64, f64::max)
    } else {
        0.0
    };
    let mean_delta_ms = if deltas_ms.is_empty() {
        0.0
    } else {
        deltas_ms.iter().sum::<f64>() / deltas_ms.len() as f64
    };
    let min_delta_ms = deltas_ms.iter().copied().fold(f64::INFINITY, f64::min);
    let max_delta_ms = deltas_ms.iter().copied().fold(0.0_f64, f64::max);

    let timing = session.timing_snapshot();
    let raw_samples = session.stats().timing.samples();
    let (api_samples, p50_ms, p99_ms, max_ms, min_ms) = match &timing {
        Some(s) => (s.samples, s.p50_ms, s.p99_ms, s.max_ms, s.min_ms),
        None => (0, 0.0, 0.0, 0.0, 0.0),
    };
    let tx_bytes = session.stats().tx_bytes.load(Ordering::Relaxed);
    let skips = session.stats().loop_skips.load(Ordering::Relaxed);

    if let Some(csv) = csv_path {
        let header = "tick,arrival_ms,ideal_ms,deviation_ms,delta_ms,issue_offset_ms";
        let mut rows = Vec::with_capacity(arrivals.len());
        for i in 0..arrivals.len() {
            let arrival_ms = if i == 0 {
                0.0
            } else {
                arrivals[i].duration_since(arrivals[0]).as_secs_f64() * 1000.0
            };
            let ideal_ms = i as f64 * interval_ms as f64;
            let dev = arrival_ms - ideal_ms;
            let delta = if i == 0 { 0.0 } else { deltas_ms[i - 1] };
            let offset = raw_samples
                .get(i)
                .map(|v| format!("{:.3}", *v as f64 / 1000.0))
                .unwrap_or_default();
            rows.push(format!(
                "{i},{arrival_ms:.3},{ideal_ms:.3},{dev:.3},{delta:.3},{offset}"
            ));
        }
        write_csv(&csv, header, &rows)?;
    }

    let rx_matches = arrivals.len() as u64 == count
        && tx_bytes == expected_bytes
        && echo_bytes == expected_bytes
        && timing.as_ref().map(|t| t.samples == count).unwrap_or(false);

    // 验收：API P50<=0.2ms、P99<=1ms、max<=3ms；100ms/1000 次总时长误差<=0.2%
    let p50_ok = p50_ms.abs() <= 0.2;
    let p99_ok = p99_ms.abs() <= 1.0;
    let max_ok = max_ms.abs() <= 3.0;
    let drift_ok = span_error_pct <= 0.2;
    let terminal_expected = count <= u32::MAX as u64;
    let pass = arrivals.len() as u64 == count
        && p50_ok
        && p99_ok
        && max_ok
        && drift_ok
        && skips == 0
        && terminal_expected
        && terminal
        && loop_sent as u64 == count
        && loop_skipped == 0
        && rx_matches;

    let report = LoopReport {
        interval_ms,
        count,
        received: arrivals.len() as u64,
        first_to_last_ms,
        expected_span_ms,
        span_error_pct,
        max_dev_ms,
        mean_delta_ms,
        min_delta_ms: if min_delta_ms.is_finite() { min_delta_ms } else { 0.0 },
        max_delta_ms,
        api_samples,
        p50_ms,
        p99_ms,
        max_ms,
        min_ms,
        skips,
        tx_bytes,
        echo_bytes,
        loop_terminal: terminal,
        loop_sent,
        loop_skipped,
        rx_matches,
    };

    println!(
        "{{\"mode\":\"loop\",\"interval_ms\":{},\"count\":{},\"received\":{},\"first_to_last_ms\":{:.3},\"expected_span_ms\":{:.3},\"span_error_pct\":{:.4},\"max_dev_ms\":{:.3},\"mean_delta_ms\":{:.4},\"min_delta_ms\":{:.3},\"max_delta_ms\":{:.3},\"api_samples\":{},\"p50_ms\":{:.4},\"p99_ms\":{:.4},\"max_ms\":{:.4},\"min_ms\":{:.4},\"skips\":{},\"tx_bytes\":{},\"echo_bytes\":{},\"loop_terminal\":{},\"loop_sent\":{},\"loop_skipped\":{},\"rx_matches\":{},\"p50_ok\":{},\"p99_ok\":{},\"max_ok\":{},\"drift_ok\":{},\"pass\":{}}}",
        report.interval_ms,
        report.count,
        report.received,
        report.first_to_last_ms,
        report.expected_span_ms,
        report.span_error_pct,
        report.max_dev_ms,
        report.mean_delta_ms,
        report.min_delta_ms,
        report.max_delta_ms,
        report.api_samples,
        report.p50_ms,
        report.p99_ms,
        report.max_ms,
        report.min_ms,
        report.skips,
        report.tx_bytes,
        report.echo_bytes,
        report.loop_terminal,
        report.loop_sent,
        report.loop_skipped,
        report.rx_matches,
        p50_ok,
        p99_ok,
        max_ok,
        drift_ok,
        pass
    );

    session.close();
    Ok(pass)
}

// ------------------------------ file ------------------------------

fn run_file(args: &HashMap<String, String>) -> Result<bool, String> {
    let tx_port = get(args, "tx", "COM5");
    let rx_port = get(args, "rx", "COM6");
    let path = get(args, "file", "");
    let chunk = get_u64(args, "chunk", 4096) as usize;
    let throttle_kib = get_u64(args, "rx-throttle-kib", 0);
    if path.is_empty() {
        return Err("缺少 --file".into());
    }
    let (src_size, src_sha) = sha256_file(Path::new(&path))?;

    let rx = open_rx(&rx_port)?;
    let mut session = open_tx(&tx_port, SessionOptions::default())?;
    let start = Instant::now();
    let id = session
        .send_file(Path::new(&path).to_path_buf(), chunk)
        .map_err(|e| format!("send_file 失败：{e}"))?;

    let mut hasher = Sha256::new();
    let mut rx_bytes = 0u64;
    let mut buf = vec![0u8; 64 * 1024];
    let mut progress_times: Vec<Instant> = Vec::new();
    let mut progress_sent: Vec<u64> = Vec::new();
    let mut terminal = false;
    let mut final_sent = 0u64;
    let mut final_total = 0u64;
    let mut final_canceled = false;
    let mut final_error: Option<String> = None;
    let mut last_rx_activity = Instant::now();
    let deadline = Instant::now() + Duration::from_secs(60);

    while Instant::now() < deadline {
        match rx.read(&mut buf) {
            Ok(0) => {}
            Ok(n) => {
                let take = n.min((src_size.saturating_sub(rx_bytes)) as usize);
                if take > 0 {
                    hasher.update(&buf[..take]);
                    rx_bytes += take as u64;
                    last_rx_activity = Instant::now();
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => break,
            Err(e) => return Err(format!("RX 读取失败：{e}")),
        }
        loop {
            match session.event_rx().try_recv() {
                Ok(SerialEvent::FileProgress {
                    id: pid,
                    sent,
                    total,
                    rate_bps: _,
                    canceled,
                    done,
                    paused: _,
                    error,
                }) => {
                    if pid != id {
                        continue;
                    }
                    if done {
                        terminal = true;
                        final_sent = sent;
                        final_total = total;
                        final_canceled = canceled;
                        final_error = error;
                    } else {
                        progress_times.push(Instant::now());
                        progress_sent.push(sent);
                    }
                }
                Ok(SerialEvent::Error(e)) => {
                    return Err(format!("写线程错误：{e}"));
                }
                Ok(_) => {}
                Err(_) => break,
            }
        }
        if throttle_kib > 0 && rx_bytes > 0 {
            let expected = Duration::from_secs_f64(
                rx_bytes as f64 / (throttle_kib as f64 * 1024.0),
            );
            let elapsed = start.elapsed();
            if expected > elapsed {
                thread::sleep((expected - elapsed).min(Duration::from_millis(50)));
            }
        }
        if terminal && rx_bytes >= src_size {
            break;
        }
        if terminal && final_error.is_some() {
            break;
        }
        // 终止后若 RX 长时间没有新字节，说明传输未完整
        if terminal && last_rx_activity.elapsed() > Duration::from_secs(3) {
            break;
        }
    }
    let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
    let rx_sha = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();

    let mut gaps_ms: Vec<f64> = Vec::new();
    for i in 1..progress_times.len() {
        gaps_ms.push(
            progress_times[i]
                .duration_since(progress_times[i - 1])
                .as_secs_f64()
                * 1000.0,
        );
    }
    let max_gap_ms = gaps_ms.iter().copied().fold(0.0_f64, f64::max);
    let min_gap_ms = gaps_ms.iter().copied().fold(f64::INFINITY, f64::min);
    let tx_bytes = session.stats().tx_bytes.load(Ordering::Relaxed);

    // 节流模式下额外验证 ~100ms 进度事件节拍（不节流时 10MB 虚拟串口仅数十毫秒）。
    let progress_ok = if throttle_kib > 0 {
        progress_times.len() >= 3 && min_gap_ms >= 50.0 && max_gap_ms <= 250.0
    } else {
        true
    };
    let pass = terminal
        && final_error.is_none()
        && !final_canceled
        && final_sent == src_size
        && final_total == src_size
        && rx_bytes == src_size
        && rx_sha == src_sha
        && tx_bytes == src_size
        && progress_ok;
    println!(
        "{{\"mode\":\"file\",\"file\":\"{}\",\"chunk\":{},\"size\":{},\"rx_throttle_kib\":{},\"src_sha256\":\"{}\",\"rx_sha256\":\"{}\",\"sha_match\":{},\"rx_bytes\":{},\"tx_bytes\":{},\"terminal\":{},\"sent\":{},\"total\":{},\"canceled\":{},\"error\":{},\"elapsed_ms\":{:.1},\"progress_events\":{},\"progress_min_gap_ms\":{:.1},\"progress_max_gap_ms\":{:.1},\"progress_ok\":{},\"pass\":{}}}",
        path.replace('\\', "\\\\"),
        chunk,
        src_size,
        throttle_kib,
        src_sha,
        rx_sha,
        rx_sha == src_sha,
        rx_bytes,
        tx_bytes,
        terminal,
        final_sent,
        final_total,
        final_canceled,
        match &final_error {
            Some(e) => format!("\"{}\"", e.replace('"', "'")),
            None => "null".into(),
        },
        elapsed_ms,
        progress_times.len(),
        if min_gap_ms.is_finite() { min_gap_ms } else { 0.0 },
        max_gap_ms,
        progress_ok,
        pass
    );
    session.close();
    Ok(pass)
}

// ------------------------------ cancel ------------------------------

fn run_cancel(args: &HashMap<String, String>) -> Result<bool, String> {
    let tx_port = get(args, "tx", "COM5");
    let rx_port = get(args, "rx", "COM6");
    let path = get(args, "file", "");
    let chunk = get_u64(args, "chunk", 4096) as usize;
    if path.is_empty() {
        return Err("缺少 --file".into());
    }
    let (src_size, _) = sha256_file(Path::new(&path))?;
    let rx = open_rx(&rx_port)?;
    let mut session = open_tx(&tx_port, SessionOptions::default())?;

    // RX 后台线程持续读取，避免虚拟串口缓冲阻塞写线程。
    let rx_stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let rx_count = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let rx_thread = {
        let rx = rx.clone();
        let stop = rx_stop.clone();
        let count = rx_count.clone();
        thread::spawn(move || {
            let mut buf = vec![0u8; 64 * 1024];
            while !stop.load(Ordering::Relaxed) {
                match rx.read(&mut buf) {
                    Ok(0) => {}
                    Ok(n) => {
                        count.fetch_add(n as u64, Ordering::Relaxed);
                    }
                    Err(_) => break,
                }
            }
        })
    };

    let id = session
        .send_file(Path::new(&path).to_path_buf(), chunk)
        .map_err(|e| format!("send_file 失败：{e}"))?;

    // 等待写入至少 64KB（16 块）后发出取消。
    let wait_start = Instant::now();
    while session.stats().tx_bytes.load(Ordering::Relaxed) < 16 * 1024 {
        if session.stats().tx_bytes.load(Ordering::Relaxed) >= src_size {
            break;
        }
        if wait_start.elapsed() > Duration::from_secs(20) {
            break;
        }
        std::hint::spin_loop();
    }
    let before_tx = session.stats().tx_bytes.load(Ordering::Relaxed);
    let cancel_t = Instant::now();
    let requested = session.send_file_cancel();
    let after_cancel_tx = session.stats().tx_bytes.load(Ordering::Relaxed);

    // 等待终止事件（同时清空事件队列）
    let mut terminal = false;
    let mut final_sent = 0u64;
    let mut final_canceled = false;
    let mut final_error: Option<String> = None;
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        match session.event_rx().recv_timeout(Duration::from_millis(50)) {
            Ok(SerialEvent::FileProgress {
                id: pid,
                sent,
                canceled,
                done,
                error,
                ..
            }) if pid == id && done => {
                terminal = true;
                final_sent = sent;
                final_canceled = canceled;
                final_error = error;
                break;
            }
            Ok(_) => {}
            Err(_) => {
                if !session.file_active() {
                    break;
                }
            }
        }
    }
    let cancel_latency_ms = cancel_t.elapsed().as_secs_f64() * 1000.0;
    let final_tx = session.stats().tx_bytes.load(Ordering::Relaxed);
    thread::sleep(Duration::from_millis(150));
    let rx_bytes = rx_count.load(Ordering::Relaxed);
    let extra_after_cancel = final_tx.saturating_sub(after_cancel_tx);
    let extra_after_cancel_from_before = final_tx.saturating_sub(before_tx);

    rx_stop.store(true, Ordering::Relaxed);
    let _ = rx_thread.join();

    let pass = requested
        && terminal
        && final_canceled
        && final_error.is_none()
        && final_sent < src_size
        && extra_after_cancel <= chunk as u64
        && rx_bytes <= final_sent
        && !session.file_active();
    println!(
        "{{\"mode\":\"cancel\",\"file\":\"{}\",\"chunk\":{},\"size\":{},\"requested\":{},\"terminal\":{},\"canceled\":{},\"error\":{},\"sent\":{},\"tx_before\":{},\"tx_after_cancel\":{},\"tx_final\":{},\"extra_after_cancel\":{},\"extra_from_before\":{},\"rx_bytes\":{},\"cancel_latency_ms\":{:.2},\"pass\":{}}}",
        path.replace('\\', "\\\\"),
        chunk,
        src_size,
        requested,
        terminal,
        final_canceled,
        match &final_error {
            Some(e) => format!("\"{}\"", e.replace('"', "'")),
            None => "null".into(),
        },
        final_sent,
        before_tx,
        after_cancel_tx,
        final_tx,
        extra_after_cancel,
        extra_after_cancel_from_before,
        rx_bytes,
        cancel_latency_ms,
        pass
    );
    session.close();
    Ok(pass)
}

// ------------------------------ cancel-all ------------------------------

fn run_cancel_all(args: &HashMap<String, String>) -> Result<bool, String> {
    let tx_port = get(args, "tx", "COM5");
    let rx_port = get(args, "rx", "COM6");
    let path = get(args, "file", "");
    let chunk = get_u64(args, "chunk", 4096) as usize;
    let policy = get(args, "policy", "pause");
    let interval_ms = get_u64(args, "interval", 20);
    if path.is_empty() {
        return Err("缺少 --file".into());
    }
    let rx = open_rx(&rx_port)?;
    let options = SessionOptions {
        file_policy: policy.clone(),
        ..SessionOptions::default()
    };
    let mut session = open_tx(&tx_port, options)?;

    let rx_stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let rx_count = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let rx_thread = {
        let rx = rx.clone();
        let stop = rx_stop.clone();
        let count = rx_count.clone();
        thread::spawn(move || {
            let mut buf = vec![0u8; 64 * 1024];
            while !stop.load(Ordering::Relaxed) {
                match rx.read(&mut buf) {
                    Ok(0) => {}
                    Ok(n) => {
                        count.fetch_add(n as u64, Ordering::Relaxed);
                    }
                    Err(_) => break,
                }
            }
        })
    };

    // 两个无限循环任务：id1 保留到 cancel_all，id2 先单独取消。
    let node = b"N".to_vec();
    let id1 = session
        .loop_start(node.clone(), interval_ms, None)
        .map_err(|e| format!("loop_start id1 失败：{e}"))?;
    let id2 = session
        .loop_start(node.clone(), interval_ms.max(30), None)
        .map_err(|e| format!("loop_start id2 失败：{e}"))?;
    thread::sleep(Duration::from_millis(160));
    let sent_before_cancel2 = session
        .loops_snapshot()
        .iter()
        .find(|t| t.id == id2)
        .map(|t| t.sent)
        .unwrap_or(0);
    session.loop_cancel(id2);
    // 等待 id2 终止事件从快照消失
    let c2_deadline = Instant::now() + Duration::from_millis(1000);
    while session.loops_snapshot().iter().any(|t| t.id == id2)
        && Instant::now() < c2_deadline
    {
        thread::sleep(Duration::from_millis(5));
    }
    let single_cancel_ok = !session.loops_snapshot().iter().any(|t| t.id == id2);

    // 启动文件发送，等待 200ms 观察循环在文件期间的行为。
    let probe_ms = get_u64(args, "probe-ms", 80);
    let file_id = session
        .send_file(Path::new(&path).to_path_buf(), chunk)
        .map_err(|e| format!("send_file 失败：{e}"))?;
    let sent_before_file = session
        .loops_snapshot()
        .iter()
        .find(|t| t.id == id1)
        .map(|t| t.sent)
        .unwrap_or(0);
    thread::sleep(Duration::from_millis(probe_ms));
    let snap_during = session.loops_snapshot();
    let task1 = snap_during.iter().find(|t| t.id == id1).cloned();
    let loop_sent_during = task1.as_ref().map(|t| t.sent).unwrap_or(0);
    let loop_skipped_during = task1.as_ref().map(|t| t.skipped).unwrap_or(0);
    let file_active_during = session.file_active();
    let policy_ok = if policy == "interleave" {
        loop_sent_during > sent_before_file
    } else {
        loop_skipped_during > 0 && loop_sent_during <= sent_before_file + 2
    };

    let cancel_t = Instant::now();
    session.cancel_all();
    let mut file_terminal = false;
    let mut file_canceled = false;
    let mut file_error: Option<String> = None;
    let mut loop1_terminal = false;
    let mut tick2_terminal = false;
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline && !(file_terminal && loop1_terminal && tick2_terminal) {
        match session.event_rx().recv_timeout(Duration::from_millis(50)) {
            Ok(SerialEvent::FileProgress {
                id,
                canceled,
                done,
                error,
                ..
            }) if id == file_id && done => {
                file_terminal = true;
                file_canceled = canceled;
                file_error = error;
            }
            Ok(SerialEvent::LoopTick { id, active, .. }) if !active => {
                if id == id1 {
                    loop1_terminal = true;
                }
                if id == id2 {
                    tick2_terminal = true;
                }
            }
            Ok(_) => {}
            Err(_) => {
                if !session.file_active() && session.loops_snapshot().is_empty() {
                    break;
                }
            }
        }
    }
    let cancel_all_latency_ms = cancel_t.elapsed().as_secs_f64() * 1000.0;
    let snap_after = session.loops_snapshot();
    let done = !session.file_active() && snap_after.is_empty();
    let rx_total = rx_count.load(Ordering::Relaxed);

    rx_stop.store(true, Ordering::Relaxed);
    let _ = rx_thread.join();

    let pass = single_cancel_ok
        && file_active_during
        && policy_ok
        && file_terminal
        && file_canceled
        && file_error.is_none()
        && loop1_terminal
        && done;
    println!(
        "{{\"mode\":\"cancel-all\",\"policy\":\"{}\",\"interval_ms\":{},\"single_cancel_ok\":{},\"sent_before_cancel2\":{},\"tick2_terminal\":{},\"loop_sent_before_file\":{},\"loop_sent_during\":{},\"loop_skipped_during\":{},\"policy_ok\":{},\"file_active_during\":{},\"file_terminal\":{},\"file_canceled\":{},\"file_error\":{},\"loop1_terminal\":{},\"loops_after\":{},\"file_active_after\":{},\"cancel_all_latency_ms\":{:.1},\"rx_bytes\":{},\"pass\":{}}}",
        policy,
        interval_ms,
        single_cancel_ok,
        sent_before_cancel2,
        done,
        sent_before_file,
        loop_sent_during,
        loop_skipped_during,
        policy_ok,
        file_active_during,
        file_terminal,
        file_canceled,
        match &file_error {
            Some(e) => format!("\"{}\"", e.replace('"', "'")),
            None => "null".into(),
        },
        loop1_terminal,
        snap_after.len(),
        session.file_active(),
        cancel_all_latency_ms,
        rx_total,
        pass
    );
    session.close();
    Ok(pass)
}

/// 纯接收端（UI 自动化时排空对端 COM6，避免 com0com 缓冲写满导致写超时）。
fn run_drain(args: &HashMap<String, String>) -> Result<bool, String> {
    let port = get(args, "port", "COM6");
    let ms = get_u64(args, "ms", 60_000);
    let max_bytes = get_u64(args, "max-bytes", 0);
    let rx = open_rx(&port)?;
    let deadline = Instant::now() + Duration::from_millis(ms);
    let mut buf = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    while Instant::now() < deadline {
        match rx.read(&mut buf) {
            Ok(0) => continue,
            Ok(n) => {
                total += n as u64;
                if max_bytes > 0 && total >= max_bytes {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    println!("{{\"mode\":\"drain\",\"port\":\"{port}\",\"bytes\":{total},\"pass\":true}}");
    Ok(true)
}

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    if argv.is_empty() {
        eprintln!("usage: timing_probe <makefile|loop|file|cancel|cancel-all|drain> [--key value ...]");
        std::process::exit(2);
    }
    let mode = argv[0].as_str();
    let args = arg_map(&argv[1..]);
    let result = match mode {
        "makefile" => {
            let path = get(&args, "path", "");
            let size_mb = get_u64(&args, "size-mb", 10);
            if path.is_empty() {
                Err("缺少 --path".into())
            } else {
                makefile(&path, size_mb * 1024 * 1024).map(|_| true)
            }
        }
        "loop" => run_loop(&args),
        "file" => run_file(&args),
        "cancel" => run_cancel(&args),
        "cancel-all" => run_cancel_all(&args),
        "drain" => run_drain(&args),
        "ports" => match comet_core::platform::ports::list_ports()
            .map_err(|e| e.to_string())
            .and_then(|list| serde_json::to_string(&list).map_err(|e| e.to_string()))
        {
            Ok(json) => {
                println!("{json}");
                Ok(true)
            }
            Err(e) => Err(e),
        },
        other => Err(format!("未知模式：{other}")),
    };
    match result {
        Ok(true) => {}
        Ok(false) => std::process::exit(1),
        Err(e) => {
            eprintln!("timing_probe error: {e}");
            std::process::exit(2);
        }
    }
}
