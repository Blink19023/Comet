//! Windows 剪贴板文本读取（用于终端右键“粘贴”）。
//! 通过 Win32 Clipboard API 读取 CF_UNICODETEXT，避免 WebView2 clipboard API 权限差异。

use std::time::Duration;

use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
};
use windows_sys::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

const CF_UNICODETEXT: u32 = 13;

/// 读取剪贴板中的 Unicode 文本；剪贴板不可打开或无文本格式时返回 None。
pub fn read_text() -> Option<String> {
    if unsafe { IsClipboardFormatAvailable(CF_UNICODETEXT) } == 0 {
        return Some(String::new());
    }
    let mut opened = false;
    for _ in 0..8 {
        if unsafe { OpenClipboard(std::ptr::null_mut()) } != 0 {
            opened = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    if !opened {
        return None;
    }
    let result = read_open_clipboard();
    unsafe { CloseClipboard() };
    result
}

fn read_open_clipboard() -> Option<String> {
    let handle = unsafe { GetClipboardData(CF_UNICODETEXT) };
    if handle.is_null() {
        return Some(String::new());
    }
    let ptr = unsafe { GlobalLock(handle as _) };
    if ptr.is_null() {
        return None;
    }
    let bytes = unsafe { GlobalSize(handle as _) };
    let units = bytes / std::mem::size_of::<u16>();
    let slice = unsafe { std::slice::from_raw_parts(ptr as *const u16, units) };
    let end = slice.iter().position(|&u| u == 0).unwrap_or(units);
    let text = String::from_utf16_lossy(&slice[..end]);
    unsafe { GlobalUnlock(handle as _) };
    Some(text)
}
