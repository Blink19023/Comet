//! M1-1 Spike：验证 Windows 重叠 I/O 串口后端。
//!
//! 用法：`cargo run --bin serial_spike [端口A] [端口B]`
//! 默认 `COM5` / `COM6`（已安装的虚拟串口对）。
//!
//! 验证项：
//! 1. 端口存在且可枚举（serialport）
//! 2. 打开 / 关闭耗时
//! 3. A→B 小数据 echo（含端到端延迟）
//! 4. B→A 反向 echo
//! 5. 256 KiB 连续传输（完整性 + 吞吐；读写两线程并发同一句柄不同方向）
//! 6. 自定义波特率（2 000 000）设置与回读
//! 7. 7E2 + 软件流控参数设置
//! 8. DTR / RTS / BREAK / Purge / CE_* 统计
//! 9. 读空闲超时语义（无数据时 Ok(0)）
//! 10. 关闭打断阻塞读的延迟（目标 ≤50ms）

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use comet_core::platform::win_serial::{FlowControl, Parity, PortSettings, StopBits, WinSerial};

fn main() {
    let mut args = std::env::args().skip(1);
    let port_a = args.next().unwrap_or_else(|| "COM5".to_string());
    let port_b = args.next().unwrap_or_else(|| "COM6".to_string());

    println!("==============================================");
    println!("Comet serial spike  |  A = {port_a}  B = {port_b}");
    println!("==============================================");

    let mut failures = 0usize;
    failures += check_enumeration(&port_a, &port_b);
    failures += check_open_close(&port_a);
    failures += check_echo(&port_a, &port_b);
    failures += check_bulk(&port_a, &port_b, 256 * 1024);
    failures += check_custom_baud(&port_a, 2_000_000);
    failures += check_seven_even_two(&port_a);
    failures += check_control_lines(&port_a);
    failures += check_idle_read(&port_a);
    failures += check_stop_latency(&port_b);

    println!("----------------------------------------------");
    if failures == 0 {
        println!("SPIKE RESULT: ALL PASS");
    } else {
        println!("SPIKE RESULT: {failures} FAILURE(S)");
        std::process::exit(1);
    }
}

fn section(name: &str) {
    println!("\n[{name}]");
}

fn pass(msg: &str) {
    println!("  PASS  {msg}");
}

fn fail(msg: &str) {
    println!("  FAIL  {msg}");
}

fn test(name: &str, f: impl FnOnce() -> Result<String, String>) -> usize {
    section(name);
    match f() {
        Ok(msg) => {
            pass(&msg);
            0
        }
        Err(e) => {
            fail(&e);
            1
        }
    }
}

fn open(port: &str, settings: PortSettings) -> Result<Arc<WinSerial>, String> {
    WinSerial::open(port, &settings).map_err(|e| format!("open {port} failed: {e} (raw={:?})", e.raw_os_error()))
}

fn check_enumeration(a: &str, b: &str) -> usize {
    test("1. enumeration", || {
        let ports = serialport::available_ports()
            .map_err(|e| format!("available_ports failed: {e}"))?;
        let names: Vec<String> = ports.iter().map(|p| p.port_name.clone()).collect();
        let has_a = names.iter().any(|n| n.eq_ignore_ascii_case(a));
        let has_b = names.iter().any(|n| n.eq_ignore_ascii_case(b));
        if !has_a || !has_b {
            return Err(format!("ports missing: {names:?}"));
        }
        Ok(format!("found {} ports, includes {a} & {b}", names.len()))
    })
}

fn check_open_close(port: &str) -> usize {
    test("2. open/close", || {
        let t0 = Instant::now();
        let p = open(port, PortSettings::default())?;
        let open_ms = t0.elapsed().as_secs_f64() * 1000.0;
        if open_ms > 500.0 {
            return Err(format!("open too slow: {open_ms:.1} ms"));
        }
        let t1 = Instant::now();
        drop(p);
        let close_ms = t1.elapsed().as_secs_f64() * 1000.0;
        if close_ms > 100.0 {
            return Err(format!("close too slow: {close_ms:.1} ms"));
        }
        Ok(format!("open {open_ms:.2} ms, close {close_ms:.2} ms"))
    })
}

fn read_until(
    port: &WinSerial,
    needle: &[u8],
    timeout: Duration,
    max_bytes: usize,
) -> Result<(Vec<u8>, Duration), String> {
    let start = Instant::now();
    let mut buf = [0u8; 4096];
    let mut acc: Vec<u8> = Vec::new();
    while start.elapsed() < timeout && acc.len() < max_bytes {
        match port.read(&mut buf) {
            Ok(0) => continue,
            Ok(n) => {
                acc.extend_from_slice(&buf[..n]);
                if acc.windows(needle.len().min(acc.len())).any(|w| w == needle) {
                    return Ok((acc, start.elapsed()));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {
                return Err("read interrupted".into())
            }
            Err(e) => return Err(format!("read failed: {e}")),
        }
    }
    if acc.is_empty() {
        Err(format!(
            "timeout after {:?}, no data",
            start.elapsed()
        ))
    } else {
        Err(format!(
            "needle not found in {} bytes: {}",
            acc.len(),
            String::from_utf8_lossy(&acc[..acc.len().min(64)])
        ))
    }
}

fn check_echo(a: &str, b: &str) -> usize {
    test("3/4. echo A->B and B->A", || {
        let pa = open(a, PortSettings::default())?;
        let pb = open(b, PortSettings::default())?;

        let t0 = Instant::now();
        pa.write_all(b"AT+GMR\r\n", Duration::from_secs(2))
            .map_err(|e| format!("write A failed: {e}"))?;
        let (got, _) = read_until(&pb, b"AT+GMR\r\n", Duration::from_secs(2), 65536)?;
        let rtt = t0.elapsed();
        if rtt > Duration::from_millis(200) {
            return Err(format!("A->B latency too high: {rtt:?}"));
        }

        pb.write_all(b"OK\r\n", Duration::from_secs(2))
            .map_err(|e| format!("write B failed: {e}"))?;
        let (got2, _) = read_until(&pa, b"OK\r\n", Duration::from_secs(2), 65536)?;

        if got.len() < 8 || got2.len() < 4 {
            return Err(format!("unexpected echoes: {} / {} bytes", got.len(), got2.len()));
        }
        Ok(format!(
            "A->B {rtt:?} ({} B), B->A ok ({} B)",
            got.len(),
            got2.len()
        ))
    })
}

fn fnv1a(data: &[u8], seed: u64) -> u64 {
    let mut h = seed;
    for &b in data {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01B3);
    }
    h
}

fn check_bulk(a: &str, b: &str, total: usize) -> usize {
    test("5. bulk transfer (concurrent read+write)", || {
        let pa = open(a, PortSettings::default())?;
        let pb = open(b, PortSettings::default())?;

        let payload: Vec<u8> = (0..total).map(|i| (i.wrapping_mul(31).wrapping_add(7) & 0xFF) as u8).collect();
        let expected_hash = fnv1a(&payload, 0xcbf2_9ce4_8422_2325);

        let received = Arc::new(AtomicU64::new(0));
        let hash = Arc::new(AtomicU64::new(0xcbf2_9ce4_8422_2325));
        let done = Arc::new(AtomicU64::new(0));

        let pb_thread = pb.clone();
        let received_t = received.clone();
        let hash_t = hash.clone();
        let done_t = done.clone();
        let expected = total as u64;
        let reader = thread::spawn(move || {
            let mut buf = [0u8; 8192];
            let start = Instant::now();
            while received_t.load(Ordering::Relaxed) < expected && start.elapsed() < Duration::from_secs(30) {
                match pb_thread.read(&mut buf) {
                    Ok(0) => continue,
                    Ok(n) => {
                        let mut h = hash_t.load(Ordering::Relaxed);
                        h = fnv1a(&buf[..n], h);
                        hash_t.store(h, Ordering::Relaxed);
                        received_t.fetch_add(n as u64, Ordering::Relaxed);
                    }
                    Err(e) => {
                        eprintln!("  reader error: {e}");
                        break;
                    }
                }
            }
            done_t.store(1, Ordering::Release);
            start.elapsed()
        });

        let start = Instant::now();
        for chunk in payload.chunks(4096) {
            pa.write_all(chunk, Duration::from_secs(5))
                .map_err(|e| format!("bulk write failed at {}: {e}", received.load(Ordering::Relaxed)))?;
        }
        let elapsed_write = start.elapsed();

        // 等待读线程收齐（最多 30s）
        let deadline = Instant::now() + Duration::from_secs(30);
        while received.load(Ordering::Relaxed) < expected as u64 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        let _ = reader.join();

        let got = received.load(Ordering::Relaxed);
        if got != expected as u64 {
            return Err(format!("received {got} / {expected} bytes"));
        }
        let got_hash = hash.load(Ordering::Relaxed);
        if got_hash != expected_hash {
            return Err(format!("hash mismatch: {got_hash:#x} != {expected_hash:#x}"));
        }
        let secs = elapsed_write.as_secs_f64().max(1e-6);
        let kbps = (got as f64 / 1024.0) / secs;
        Ok(format!(
            "{} KiB ok, hash verified, write {:.0} KiB/s ({:.1} ms)",
            total / 1024,
            kbps,
            elapsed_write.as_secs_f64() * 1000.0
        ))
    })
}

fn check_custom_baud(port: &str, baud: u32) -> usize {
    test("6. custom baud rate", || {
        let mut s = PortSettings::default();
        s.baud = baud;
        let p = open(port, s)?;
        let actual = p
            .baud_rate_actual()
            .map_err(|e| format!("GetCommState failed: {e}"))?;
        if actual != baud {
            return Err(format!("baud readback {actual} != {baud}"));
        }
        Ok(format!("SetCommState {baud} accepted, readback {actual}"))
    })
}

fn check_seven_even_two(port: &str) -> usize {
    test("7. 7E2 + software flow", || {
        let s = PortSettings {
            baud: 115_200,
            data_bits: 7,
            stop_bits: StopBits::Two,
            parity: Parity::Even,
            flow: FlowControl::Software,
            dtr: true,
            rts: true,
        };
        let p = open(port, s)?;
        Ok(format!(
            "opened 7E2 software-flow, baud={}",
            p.baud_rate_actual().unwrap_or(0)
        ))
    })
}

fn check_control_lines(port: &str) -> usize {
    test("8. DTR/RTS/BREAK/purge/CE_*", || {
        let p = open(port, PortSettings::default())?;
        p.set_dtr(true).map_err(|e| format!("SETDTR: {e}"))?;
        p.set_dtr(false).map_err(|e| format!("CLRDTR: {e}"))?;
        p.set_rts(true).map_err(|e| format!("SETRTS: {e}"))?;
        p.set_rts(false).map_err(|e| format!("CLRRTS: {e}"))?;
        p.set_break(true).map_err(|e| format!("SETBREAK: {e}"))?;
        thread::sleep(Duration::from_millis(20));
        p.set_break(false).map_err(|e| format!("CLRBREAK: {e}"))?;
        p.purge_all().map_err(|e| format!("PurgeComm: {e}"))?;
        thread::sleep(Duration::from_millis(20));
        let errs = p.take_comm_errors().map_err(|e| format!("ClearCommError: {e}"))?;
        if errs.any() {
            return Err(format!("unexpected CE_* flags after purge: raw={:#x}", errs.raw));
        }
        Ok("DTR/RTS/BREAK/purge ok, no CE_* flags".into())
    })
}

fn check_idle_read(port: &str) -> usize {
    test("9. idle read returns 0 bytes", || {
        let p = open(port, PortSettings::default())?;
        let mut buf = [0u8; 256];
        let t0 = Instant::now();
        let n = p.read(&mut buf).map_err(|e| format!("read failed: {e}"))?;
        let dt = t0.elapsed();
        if n != 0 {
            return Err(format!("expected idle, got {n} bytes"));
        }
        if dt > Duration::from_millis(300) {
            return Err(format!("idle read took {dt:?}, expected around 100ms"));
        }
        Ok(format!("idle read returned 0 after {dt:?}"))
    })
}

fn check_stop_latency(port: &str) -> usize {
    test("10. stop interrupts blocking read", || {
        let p = open(port, PortSettings::default())?;
        let p2 = p.clone();
        let stop_at = Arc::new(AtomicU64::new(0));
        let (tx, rx) = std::sync::mpsc::channel();
        let reader = thread::spawn(move || {
            let mut buf = [0u8; 1024];
            let mut cancelled_at = 0u64;
            loop {
                match p2.read(&mut buf) {
                    Ok(_) => continue,
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {
                        cancelled_at = now_micros();
                        break;
                    }
                    Err(_) => break,
                }
            }
            let _ = tx.send(cancelled_at);
        });

        thread::sleep(Duration::from_millis(200));
        let t0 = now_micros();
        p.stop();
        stop_at.store(t0, Ordering::Release);
        let cancelled_at = rx.recv_timeout(Duration::from_secs(2)).unwrap_or(0);
        let _ = reader.join();
        if cancelled_at == 0 {
            return Err("reader thread did not report cancellation".into());
        }
        let latency_us = cancelled_at.saturating_sub(t0);
        if latency_us > 50_000 {
            return Err(format!("stop latency {latency_us} us > 50 ms"));
        }
        Ok(format!("stop latency {} us", latency_us))
    })
}

fn now_micros() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_micros() as u64)
        .unwrap_or(0)
}
