//! 串口发送小工具（联调/冒烟测试用）。
//!
//! 用法：
//!   serial_send COM6 "AT+GMR\r\n"            # 文本模式，支持 \r \n \t \\ 转义
//!   serial_send COM6 --hex "01 03 00 00"     # HEX 模式
//!   serial_send COM6 "OK" --count 5 --interval 300
//!   serial_send COM6 --file path\to\file.bin --chunk 4096

use std::io::Read;
use std::time::Duration;

use comet_core::platform::win_serial::{PortSettings, WinSerial};

fn main() {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!("usage: serial_send <PORT> <text|--hex HEX|--file PATH> [--count N] [--interval MS] [--chunk N]");
        std::process::exit(2);
    }
    let port = args.remove(0);
    let mut hex = false;
    let mut payload: Option<String> = None;
    let mut file: Option<String> = None;
    let mut count: u32 = 1;
    let mut interval_ms: u64 = 0;
    let mut chunk: usize = 4096;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--hex" => {
                hex = true;
                i += 1;
                payload = Some(args.get(i).cloned().unwrap_or_default());
            }
            "--file" => {
                i += 1;
                file = Some(args.get(i).cloned().unwrap_or_default());
            }
            "--count" => {
                i += 1;
                count = args.get(i).and_then(|s| s.parse().ok()).unwrap_or(1);
            }
            "--interval" => {
                i += 1;
                interval_ms = args.get(i).and_then(|s| s.parse().ok()).unwrap_or(0);
            }
            "--chunk" => {
                i += 1;
                chunk = args.get(i).and_then(|s| s.parse().ok()).unwrap_or(4096).max(64);
            }
            other => payload = Some(other.to_string()),
        }
        i += 1;
    }

    let data: Vec<u8> = if let Some(path) = file {
        let mut f = std::fs::File::open(&path).expect("open file");
        let mut buf = Vec::new();
        f.read_to_end(&mut buf).expect("read file");
        buf
    } else {
        let text = payload.unwrap_or_default();
        if hex {
            parse_hex(&text).expect("invalid hex")
        } else {
            unescape(&text).into_bytes()
        }
    };

    let serial = WinSerial::open(&port, &PortSettings::default()).expect("open port");
    let mut sent: u64 = 0;
    for _ in 0..count {
        if data.len() > chunk {
            for part in data.chunks(chunk) {
                serial
                    .write_all(part, Duration::from_secs(5))
                    .expect("write");
                sent += part.len() as u64;
            }
        } else {
            serial.write_all(&data, Duration::from_secs(5)).expect("write");
            sent += data.len() as u64;
        }
        if interval_ms > 0 {
            std::thread::sleep(Duration::from_millis(interval_ms));
        }
    }
    drop(serial);
    println!("sent {sent} bytes to {port} ({count} x {})", data.len());
}

fn parse_hex(text: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    for token in text.split_whitespace() {
        let token = token.trim_start_matches("0x").trim_start_matches("0X");
        if token.len() != 2 {
            return Err(format!("bad byte: {token}"));
        }
        out.push(u8::from_str_radix(token, 16).map_err(|e| e.to_string())?);
    }
    Ok(out)
}

fn unescape(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('r') => out.push('\r'),
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('0') => out.push('\0'),
                Some('\\') => out.push('\\'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(c);
        }
    }
    out
}
