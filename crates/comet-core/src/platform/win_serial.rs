//! Windows 重叠（overlapped）I/O 串口后端。
//!
//! 设计目标（《执行方案.md》§5.1 / §7）：
//! - `read` / `write` 使用 `FILE_FLAG_OVERLAPPED`，写调用立即返回，不阻塞调度线程；
//! - 关闭时用 `SetEvent(stop_event)` + `CancelIoEx` 立即打断阻塞中的读写，不依赖超时；
//! - 同一句柄支持"读线程 + 写线程"并发（各自独立的 OVERLAPPED 与事件）；
//! - 集中放置所有 `unsafe`，上层（`serial` 模块）不直接接触 Win32。
//!
//! 线程模型约定：`Arc<WinSerial>` 可被读线程与写线程共享；`read` 与 `write` 之间可并发，
//! 但同一方向不保证可重入（内部用 Mutex 串行化，单读者/单写者是预期用法）。

#![allow(non_snake_case)]

use std::ffi::OsStr;
use std::io;
use std::mem::size_of;
use std::os::windows::ffi::OsStrExt;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use windows_sys::Win32::Devices::Communication::{
    ClearCommError, EscapeCommFunction, GetCommState, PurgeComm, SetCommState, SetCommTimeouts,
    SetupComm, CLRBREAK, CLRDTR, CLRRTS, COMSTAT, COMMTIMEOUTS, DCB, EVENPARITY, MARKPARITY,
    NOPARITY, ODDPARITY, ONE5STOPBITS, ONESTOPBIT, PURGE_RXABORT, PURGE_RXCLEAR, PURGE_TXABORT,
    PURGE_TXCLEAR, SETBREAK, SETDTR, SETRTS, SPACEPARITY, TWOSTOPBITS, CE_BREAK, CE_FRAME,
    CE_OVERRUN, CE_RXOVER, CE_RXPARITY,
};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, ERROR_IO_PENDING, ERROR_OPERATION_ABORTED, FALSE, GENERIC_READ,
    GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE, TRUE, WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, ReadFile, WriteFile, FILE_ATTRIBUTE_NORMAL, FILE_FLAG_OVERLAPPED,
    FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
use windows_sys::Win32::System::Threading::{
    CreateEventW, ResetEvent, SetEvent, WaitForMultipleObjectsEx, INFINITE,
};

/// DCB 位域常量（winbase.h 宏，windows-sys 未导出）。
const DTR_CONTROL_DISABLE: u32 = 0;
const RTS_CONTROL_DISABLE: u32 = 0;
const RTS_CONTROL_HANDSHAKE: u32 = 2;

/// 空闲读超时：有数据立即返回；无数据则最多等待该时长后返回 0 字节（非忙等）。
const READ_IDLE_TIMEOUT_MS: u32 = 100;
const MAXDWORD: u32 = 0xFFFF_FFFF;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Parity {
    None,
    Odd,
    Even,
    Mark,
    Space,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StopBits {
    One,
    OnePointFive,
    Two,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FlowControl {
    None,
    Software,
    Hardware,
}

#[derive(Clone, Debug)]
pub struct PortSettings {
    pub baud: u32,
    pub data_bits: u8,
    pub stop_bits: StopBits,
    pub parity: Parity,
    pub flow: FlowControl,
    /// 打开后是否置位 DTR（通过 EscapeCommFunction 手动控制）。
    pub dtr: bool,
    /// 打开后是否置位 RTS（硬件流控时由驱动接管，手动无效）。
    pub rts: bool,
}

impl Default for PortSettings {
    fn default() -> Self {
        Self {
            baud: 115_200,
            data_bits: 8,
            stop_bits: StopBits::One,
            parity: Parity::None,
            flow: FlowControl::None,
            dtr: true,
            rts: true,
        }
    }
}

/// 驱动层串口错误（ClearCommError 的 CE_* 标志）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CommErrors {
    pub overrun: bool,
    pub rx_over: bool,
    pub frame: bool,
    pub parity: bool,
    pub break_signal: bool,
    pub raw: u32,
}

impl CommErrors {
    pub fn any(&self) -> bool {
        self.raw != 0
    }
}

pub struct WinSerial {
    handle: HANDLE,
    read_event: HANDLE,
    write_event: HANDLE,
    stop_event: HANDLE,
    name: String,
    settings: PortSettings,
    stopped: AtomicBool,
    read_guard: Mutex<()>,
    write_guard: Mutex<()>,
}

// 句柄、事件与 OVERLAPPED 读写均为线程安全的 Win32 原语；内部可变状态由 Mutex 保护。
unsafe impl Send for WinSerial {}
unsafe impl Sync for WinSerial {}

impl WinSerial {
    /// 打开串口。失败时返回 `io::Error`（保留 Win32 原始错误码，供上层映射文案）。
    pub fn open(name: &str, settings: &PortSettings) -> io::Result<Arc<Self>> {
        validate_settings(settings)?;

        // 统一加 `\\.\` 前缀，兼容 COM10 及以上。
        let path = format!(r"\\.\{name}");
        let wide: Vec<u16> = OsStr::new(&path)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();

        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED | FILE_ATTRIBUTE_NORMAL,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            return Err(last_error());
        }

        let mut port = Self {
            handle,
            read_event: ptr::null_mut(),
            write_event: ptr::null_mut(),
            stop_event: ptr::null_mut(),
            name: name.to_string(),
            settings: settings.clone(),
            stopped: AtomicBool::new(false),
            read_guard: Mutex::new(()),
            write_guard: Mutex::new(()),
        };

        // 事件创建失败 / 参数设置失败时，走 Drop 释放已创建资源。
        port.init_after_open()?;
        Ok(Arc::new(port))
    }

    fn init_after_open(&mut self) -> io::Result<()> {
        self.read_event = create_event()?;
        self.write_event = create_event()?;
        self.stop_event = create_event()?;

        // 驱动缓冲：2Mbps 下留足余量，减少 UI 停顿造成的溢出。
        if unsafe { SetupComm(self.handle, 64 * 1024, 64 * 1024) } == FALSE {
            return Err(last_error());
        }

        self.apply_settings(&self.settings)?;
        self.apply_timeouts()?;
        // 打开时清掉上电残帧级残留
        self.purge_all()?;

        // DTR/RTS 手动控制：DCB 中已设为 DISABLE，此处用 EscapeCommFunction 置位。
        let _ = self.set_dtr(self.settings.dtr);
        let _ = self.set_rts(self.settings.rts);
        Ok(())
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn settings(&self) -> &PortSettings {
        &self.settings
    }

    /// 读取当前实际生效的波特率（用于驱动回读校验）。
    pub fn baud_rate_actual(&self) -> io::Result<u32> {
        let mut dcb = DCB::default();
        let ok = unsafe { GetCommState(self.handle, &mut dcb) };
        if ok == FALSE {
            return Err(last_error());
        }
        Ok(dcb.BaudRate)
    }

    /// 阻塞读：有数据立即返回；空闲返回 `Ok(0)`；停止/取消返回 `Interrupted`。
    ///
    /// 注意：驱动层出错（如设备拔出）返回 `Err`，调用方应结束接收线程。
    pub fn read(&self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        let _guard = self.read_guard.lock().unwrap_or_else(|e| e.into_inner());
        if self.stopped.load(Ordering::Acquire) {
            return Err(cancelled());
        }

        let mut ov = OVERLAPPED::default();
        ov.hEvent = self.read_event;
        unsafe { ResetEvent(self.read_event) };

        let mut transferred: u32 = 0;
        let ok = unsafe {
            ReadFile(
                self.handle,
                buf.as_mut_ptr(),
                buf.len() as u32,
                ptr::null_mut(),
                &mut ov,
            )
        };

        if ok == FALSE {
            let err = unsafe { GetLastError() };
            if err == ERROR_IO_PENDING {
                match self.wait_io(self.read_event, INFINITE, &ov)? {
                    IoWait::Signaled => {}
                    IoWait::Stopped => return Err(cancelled()),
                    IoWait::TimedOut => {
                        return Err(io::Error::new(io::ErrorKind::TimedOut, "read timeout"))
                    }
                }
            } else {
                return Err(map_win32(err));
            }
        }

        if unsafe { GetOverlappedResult(self.handle, &ov, &mut transferred, FALSE) } == FALSE {
            return Err(map_win32(unsafe { GetLastError() }));
        }
        Ok(transferred as usize)
    }

    /// 写入全部字节；`timeout` 是单笔写操作的最长等待时间。
    pub fn write_all(&self, data: &[u8], timeout: Duration) -> io::Result<()> {
        if data.is_empty() {
            return Ok(());
        }
        let _guard = self.write_guard.lock().unwrap_or_else(|e| e.into_inner());
        let mut offset = 0usize;
        let timeout_ms = duration_ms(timeout);

        while offset < data.len() {
            if self.stopped.load(Ordering::Acquire) {
                return Err(cancelled());
            }
            let chunk = &data[offset..];
            let mut ov = OVERLAPPED::default();
            ov.hEvent = self.write_event;
            unsafe { ResetEvent(self.write_event) };

            let ok = unsafe {
                WriteFile(
                    self.handle,
                    chunk.as_ptr(),
                    chunk.len() as u32,
                    ptr::null_mut(),
                    &mut ov,
                )
            };
            if ok == FALSE {
                let err = unsafe { GetLastError() };
                if err == ERROR_IO_PENDING {
                    match self.wait_io(self.write_event, timeout_ms, &ov)? {
                        IoWait::Signaled => {}
                        IoWait::Stopped => return Err(cancelled()),
                        IoWait::TimedOut => {
                            unsafe { CancelIoEx(self.handle, &ov) };
                            let mut n = 0u32;
                            unsafe { GetOverlappedResult(self.handle, &ov, &mut n, TRUE) };
                            return Err(io::Error::new(
                                io::ErrorKind::TimedOut,
                                "write timeout",
                            ));
                        }
                    }
                } else {
                    return Err(map_win32(err));
                }
            }

            let mut written: u32 = 0;
            if unsafe { GetOverlappedResult(self.handle, &ov, &mut written, FALSE) } == FALSE {
                return Err(map_win32(unsafe { GetLastError() }));
            }
            if written == 0 {
                return Err(io::Error::new(io::ErrorKind::WriteZero, "wrote 0 bytes"));
            }
            offset += written as usize;
        }
        Ok(())
    }

    /// 请求停止：置停止标志、置事件并取消在途 I/O；之后的读写立即返回 `Interrupted`。
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        unsafe {
            SetEvent(self.stop_event);
            CancelIoEx(self.handle, ptr::null());
        }
    }

    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }

    pub fn set_dtr(&self, on: bool) -> io::Result<()> {
        escape(self.handle, if on { SETDTR } else { CLRDTR })
    }

    pub fn set_rts(&self, on: bool) -> io::Result<()> {
        escape(self.handle, if on { SETRTS } else { CLRRTS })
    }

    pub fn set_break(&self, on: bool) -> io::Result<()> {
        escape(self.handle, if on { SETBREAK } else { CLRBREAK })
    }

    /// 清空接收缓冲（丢弃驱动层已收未读数据）。
    pub fn purge_rx(&self) -> io::Result<()> {
        purge(self.handle, PURGE_RXCLEAR)
    }

    /// 清空发送缓冲（丢弃驱动层待发数据）。
    pub fn purge_tx(&self) -> io::Result<()> {
        purge(self.handle, PURGE_TXCLEAR)
    }

    /// 中止在途收发并清空双向缓冲（"清空驱动缓冲"命令）。
    pub fn purge_all(&self) -> io::Result<()> {
        purge(self.handle, PURGE_RXABORT | PURGE_RXCLEAR | PURGE_TXABORT | PURGE_TXCLEAR)
    }

    /// 读取并清除驱动层 CE_* 错误计数；返回自上次调用以来的错误。
    pub fn take_comm_errors(&self) -> io::Result<CommErrors> {
        let mut flags: u32 = 0;
        let mut stat = COMSTAT::default();
        if unsafe { ClearCommError(self.handle, &mut flags, &mut stat) } == FALSE {
            return Err(last_error());
        }
        let _ = stat;
        Ok(CommErrors {
            overrun: flags & CE_OVERRUN != 0,
            rx_over: flags & CE_RXOVER != 0,
            frame: flags & CE_FRAME != 0,
            parity: flags & CE_RXPARITY != 0,
            break_signal: flags & CE_BREAK != 0,
            raw: flags,
        })
    }

    fn apply_settings(&self, s: &PortSettings) -> io::Result<()> {
        let mut dcb = DCB::default();
        if unsafe { GetCommState(self.handle, &mut dcb) } == FALSE {
            return Err(last_error());
        }
        dcb.DCBlength = size_of::<DCB>() as u32;
        dcb.BaudRate = s.baud;
        dcb.ByteSize = s.data_bits;
        dcb.Parity = match s.parity {
            Parity::None => NOPARITY,
            Parity::Odd => ODDPARITY,
            Parity::Even => EVENPARITY,
            Parity::Mark => MARKPARITY,
            Parity::Space => SPACEPARITY,
        };
        dcb.StopBits = match s.stop_bits {
            StopBits::One => ONESTOPBIT,
            StopBits::OnePointFive => ONE5STOPBITS,
            StopBits::Two => TWOSTOPBITS,
        };
        dcb.XonChar = 0x11u8 as i8;
        dcb.XoffChar = 0x13u8 as i8;
        dcb.ErrorChar = 0u8 as i8;
        dcb.EofChar = 0u8 as i8;
        dcb.EvtChar = 0u8 as i8;

        // DCB 位域：fBinary:1 | fParity:1 | fOutxCtsFlow:1 | fOutxDsrFlow:1 |
        // fDtrControl:2 | fDsrSensitivity:1 | fTXContinueOnXoff:1 | fOutX:1 | fInX:1 |
        // fErrorChar:1 | fNull:1 | fRtsControl:2 | fAbortOnError:1 | fDummy2:17
        let mut f: u32 = 1; // fBinary
        if s.parity != Parity::None {
            f |= 1 << 1; // fParity
        }
        if s.flow == FlowControl::Hardware {
            f |= 1 << 2; // fOutxCtsFlow
        }
        // DTR 手动控制（DISABLE，后续用 EscapeCommFunction 置位）
        f |= (DTR_CONTROL_DISABLE & 0x3) << 4;
        if s.flow == FlowControl::Software {
            f |= 1 << 8; // fOutX
            f |= 1 << 9; // fInX
        }
        let rts_ctrl = if s.flow == FlowControl::Hardware {
            RTS_CONTROL_HANDSHAKE
        } else {
            RTS_CONTROL_DISABLE
        };
        f |= (rts_ctrl & 0x3) << 12;
        dcb._bitfield = f;

        if unsafe { SetCommState(self.handle, &dcb) } == FALSE {
            return Err(last_error());
        }
        Ok(())
    }

    fn apply_timeouts(&self) -> io::Result<()> {
        // 惯用组合：有数据立即返回；无数据最多等 READ_IDLE_TIMEOUT_MS；写不设驱动超时（由调用方等待）。
        let timeouts = COMMTIMEOUTS {
            ReadIntervalTimeout: MAXDWORD,
            ReadTotalTimeoutMultiplier: MAXDWORD,
            ReadTotalTimeoutConstant: READ_IDLE_TIMEOUT_MS,
            WriteTotalTimeoutMultiplier: 0,
            WriteTotalTimeoutConstant: 0,
        };
        if unsafe { SetCommTimeouts(self.handle, &timeouts) } == FALSE {
            return Err(last_error());
        }
        Ok(())
    }

    /// 等待 `io_event` 或 `stop_event`；返回结果已保证在途 I/O 已结束。
    fn wait_io(&self, io_event: HANDLE, timeout_ms: u32, ov: &OVERLAPPED) -> io::Result<IoWait> {
        let handles = [io_event, self.stop_event];
        let result = unsafe {
            WaitForMultipleObjectsEx(2, handles.as_ptr(), FALSE, timeout_ms, FALSE)
        };
        if result == WAIT_OBJECT_0 {
            Ok(IoWait::Signaled)
        } else if result == WAIT_OBJECT_0 + 1 {
            unsafe { CancelIoEx(self.handle, ov) };
            let mut n = 0u32;
            unsafe { GetOverlappedResult(self.handle, ov, &mut n, TRUE) };
            Ok(IoWait::Stopped)
        } else if result == WAIT_TIMEOUT {
            Ok(IoWait::TimedOut)
        } else if result == WAIT_FAILED {
            Err(last_error())
        } else {
            Err(io::Error::other("unexpected wait result"))
        }
    }
}

enum IoWait {
    Signaled,
    Stopped,
    TimedOut,
}

impl Drop for WinSerial {
    fn drop(&mut self) {
        unsafe {
            // 先取消在途 I/O，避免关闭句柄后仍有完成回调。
            CancelIoEx(self.handle, ptr::null());
            for ev in [self.read_event, self.stop_event, self.write_event] {
                if !ev.is_null() {
                    CloseHandle(ev);
                }
            }
            CloseHandle(self.handle);
        }
    }
}

fn validate_settings(s: &PortSettings) -> io::Result<()> {
    if s.baud == 0 {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "baud rate must be > 0"));
    }
    if !(5..=8).contains(&s.data_bits) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "data bits must be 5..=8",
        ));
    }
    Ok(())
}

fn create_event() -> io::Result<HANDLE> {
    let ev = unsafe { CreateEventW(ptr::null(), TRUE, FALSE, ptr::null()) };
    if ev.is_null() {
        Err(last_error())
    } else {
        Ok(ev)
    }
}

fn escape(handle: HANDLE, func: u32) -> io::Result<()> {
    if unsafe { EscapeCommFunction(handle, func) } == FALSE {
        Err(last_error())
    } else {
        Ok(())
    }
}

fn purge(handle: HANDLE, flags: u32) -> io::Result<()> {
    if unsafe { PurgeComm(handle, flags) } == FALSE {
        Err(last_error())
    } else {
        Ok(())
    }
}

fn last_error() -> io::Error {
    map_win32(unsafe { GetLastError() })
}

fn map_win32(code: u32) -> io::Error {
    if code == ERROR_OPERATION_ABORTED {
        cancelled()
    } else {
        io::Error::from_raw_os_error(code as i32)
    }
}

fn cancelled() -> io::Error {
    io::Error::new(io::ErrorKind::Interrupted, "serial operation cancelled")
}

fn duration_ms(d: Duration) -> u32 {
    let ms = d.as_millis();
    if ms > u32::MAX as u128 {
        u32::MAX
    } else if ms == 0 {
        1
    } else {
        ms as u32
    }
}
