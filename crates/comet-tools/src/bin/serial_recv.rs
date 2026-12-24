//! 串口接收小工具（联调/冒烟测试用）。
//!
//! 用法：serial_recv COM6 [--ms 1500] [--hex] [--until "needle"] [--max 65536]

use std::time::{Duration, Instant};

use comet_core::platform::win_serial::{PortSettings, WinSerial};

fn main() {
    let mut args = std::env::args().skip(1).collect::<Vec<_>>();
    if args.is_empty() {
        eprintln!("usage: serial_recv <PORT> [--ms N] [--hex] [--until TEXT] [--max N]");
        std::process::exit(2);
    }
    let port = args.remove(0);
    let mut timeout_ms: u64 = 1000;
    let mut hex = false;
    let mut until: Option<String> = None;
    let mut max = 65536usize;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--ms" => {
                i += 1;
                timeout_ms = args.get(i).and_then(|s| s.parse().ok()).unwrap_or(1000);
            }
            "--hex" => hex = true,
            "--until" => {
                i += 1;
                until = args.get(i).cloned();
            }
            "--max" => {
                i += 1;
                max = args.get(i).and_then(|s| s.parse().ok()).unwrap_or(65536);
            }
            _ => {}
        }
        i += 1;
    }

    let serial = WinSerial::open(&port, &PortSettings::default()).expect("open port");
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut buf = [0u8; 4096];
    let mut data = Vec::new();
    while Instant::now() < deadline && data.len() < max {
        match serial.read(&mut buf) {
            Ok(0) => continue,
            Ok(n) => {
                data.extend_from_slice(&buf[..n]);
                if let Some(needle) = &until {
                    if String::from_utf8_lossy(&data).contains(needle.as_str()) {
                        break;
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => break,
            Err(e) => {
                eprintln!("read error: {e}");
                break;
            }
        }
    }
    if hex {
        println!(
            "{}",
            data.iter().map(|b| format!("{b:02X}")).collect::<Vec<_>>().join(" ")
        );
    } else {
        print!("{}", String::from_utf8_lossy(&data));
    }
    eprintln!("\n[recv {} bytes from {}]", data.len(), port);
}
