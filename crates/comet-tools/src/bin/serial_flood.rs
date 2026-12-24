//! 限速连续灌流工具（G1/G2 的 2Mbps 长跑压测用）。
//!
//! 用法：
//!   serial_flood COM6 --baud 2000000 --rate 240000 --seconds 600 --block 4096
//!
//! 说明：
//! - `--rate` 为**有效载荷**字节/秒（240000 B/s ≈ 1.92 Mbps 8N1）；不传则全速。
//! - 每 5s 打印一行进度；结束时打印 `sent/elapsed/rate` 汇总行供脚本采集。

use std::time::{Duration, Instant};

use comet_core::platform::win_serial::{PortSettings, WinSerial};

fn main() {
    let mut port: Option<String> = None;
    let mut baud: u32 = 2_000_000;
    let mut rate: Option<f64> = None;
    let mut seconds: f64 = 10.0;
    let mut block: usize = 4096;

    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--baud" => {
                i += 1;
                baud = args.get(i).and_then(|s| s.parse().ok()).unwrap_or(baud);
            }
            "--rate" => {
                i += 1;
                rate = args.get(i).and_then(|s| s.parse().ok());
            }
            "--seconds" => {
                i += 1;
                seconds = args.get(i).and_then(|s| s.parse().ok()).unwrap_or(seconds);
            }
            "--block" => {
                i += 1;
                block = args.get(i).and_then(|s| s.parse().ok()).unwrap_or(block).clamp(64, 65536);
            }
            other => port = Some(other.to_string()),
        }
        i += 1;
    }

    let Some(port) = port else {
        eprintln!("usage: serial_flood <PORT> [--baud N] [--rate BYTES_PER_SEC] [--seconds N] [--block N]");
        std::process::exit(2);
    };

    let settings = PortSettings {
        baud,
        ..PortSettings::default()
    };
    let serial = match WinSerial::open(&port, &settings) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("open {port} failed: {e}");
            std::process::exit(1);
        }
    };

    let payload: Vec<u8> = (0..block).map(|n| (n % 251) as u8).collect();
    let per_write = 16u8;

    let started = Instant::now();
    let deadline = started + Duration::from_secs_f64(seconds.max(0.1));
    let mut sent: u64 = 0;
    let mut next_deadline = started;
    let mut last_report = started;

    while Instant::now() < deadline {
        for _ in 0..per_write {
            if let Err(e) = serial.write_all(&payload, Duration::from_secs(5)) {
                eprintln!("write failed after {sent} bytes: {e}");
                print_summary(&port, sent, started.elapsed());
                std::process::exit(1);
            }
            sent += payload.len() as u64;
        }

        if let Some(target) = rate {
            let step = Duration::from_secs_f64((payload.len() * per_write as usize) as f64 / target);
            next_deadline += step;
            let now = Instant::now();
            if next_deadline > now {
                std::thread::sleep(next_deadline - now);
            }
        }

        if last_report.elapsed() >= Duration::from_secs(5) {
            last_report = Instant::now();
            let elapsed = started.elapsed().as_secs_f64();
            println!(
                "progress sent={sent} elapsed={:.1}s rate={:.0} B/s",
                elapsed,
                sent as f64 / elapsed.max(0.001)
            );
        }
    }

    print_summary(&port, sent, started.elapsed());
}

fn print_summary(port: &str, sent: u64, elapsed: Duration) {
    let secs = elapsed.as_secs_f64().max(0.001);
    println!(
        "summary port={port} sent={sent} elapsed_ms={} rate_bps={:.0}",
        elapsed.as_millis(),
        sent as f64 / secs
    );
}
