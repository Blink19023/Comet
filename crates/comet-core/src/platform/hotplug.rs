//! G5：串口热插拔监听（Windows：message-only 窗口 + `RegisterDeviceNotificationW` + 200ms 去抖 + 1s 兜底轮询）。
//!
//! 设计（执行方案 §5.2）：
//! - 独立线程创建 message-only 窗口并注册 `GUID_DEVINTERFACE_COMPORT` 设备接口通知；
//! - 收到 `WM_DEVICECHANGE`（`DBT_DEVICEARRIVAL` / `DBT_DEVICEREMOVECOMPLETE`）后 200ms 去抖，再重新枚举；
//! - 消息循环等待超时（默认 1000ms）作为兜底轮询，覆盖不产生通知的虚拟串口 / 蓝牙串口（如 com0com）；
//! - 端口列表快照变化（name/vid/pid/serial/manufacturer/product/driver_path）时回调最新列表；
//! - 不从 `dbcc_name` 解析 COM 名（CH340 名称带多余 NUL 的坑），一律重新枚举。
//!
//! 全部 `unsafe` 收敛于本文件；回调在监听线程执行，需自行保证轻量/线程安全。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::platform::ports::PortInfo;

pub const DEFAULT_POLL_INTERVAL_MS: u64 = 1000;
pub const DEFAULT_DEBOUNCE_MS: u64 = 200;
/// 单次 `MsgWaitForMultipleObjectsEx` 最长等待（保证停止响应）。
const MAX_WAIT_SLICE_MS: u64 = 1000;

pub type PortsLister = Arc<dyn Fn() -> Vec<PortInfo> + Send + Sync + 'static>;

/// 端口列表快照键（包含影响 UI 展示的字段）。
pub fn ports_key(ports: &[PortInfo]) -> Vec<String> {
    let mut keys: Vec<String> = ports
        .iter()
        .map(|p| {
            format!(
                "{}\u{1f}{:?}\u{1f}{:?}\u{1f}{:?}\u{1f}{:?}\u{1f}{:?}\u{1f}{:?}",
                p.port, p.vid, p.pid, p.serial, p.manufacturer, p.product, p.driver_path
            )
        })
        .collect();
    keys.sort();
    keys
}

/// 比较新旧端口列表，返回（新增端口名，移除端口名）。
pub fn diff_ports(old: &[PortInfo], new: &[PortInfo]) -> (Vec<String>, Vec<String>) {
    let old_names: Vec<&str> = old.iter().map(|p| p.port.as_str()).collect();
    let new_names: Vec<&str> = new.iter().map(|p| p.port.as_str()).collect();
    let added = new_names
        .iter()
        .filter(|n| !old_names.contains(n))
        .map(|s| s.to_string())
        .collect();
    let removed = old_names
        .iter()
        .filter(|n| !new_names.contains(n))
        .map(|s| s.to_string())
        .collect();
    (added, removed)
}

/// 200ms 去抖状态（纯逻辑，可单测）：多次设备事件合并到最后一次事件后 window。
#[derive(Default, Debug)]
pub struct Debounce {
    pending_until: Option<Instant>,
}

impl Debounce {
    pub fn on_event(&mut self, now: Instant, window: Duration) {
        self.pending_until = Some(now + window);
    }

    pub fn next_deadline(&self) -> Option<Instant> {
        self.pending_until
    }

    pub fn take_if_due(&mut self, now: Instant) -> bool {
        if let Some(until) = self.pending_until {
            if now >= until {
                self.pending_until = None;
                return true;
            }
        }
        false
    }
}

/// 热插拔监听句柄；Drop 时停止线程并等待退出。
pub struct HotplugHandle {
    stop: Arc<AtomicBool>,
    #[cfg(windows)]
    stop_event: isize,
    thread: Option<JoinHandle<()>>,
}

impl HotplugHandle {
    pub fn stop(&mut self) {
        if self.thread.is_none() {
            return;
        }
        self.stop.store(true, Ordering::SeqCst);
        #[cfg(windows)]
        unsafe {
            windows_sys::Win32::System::Threading::SetEvent(
                self.stop_event as *mut std::ffi::c_void,
            );
        }
        if let Some(h) = self.thread.take() {
            let _ = h.join();
        }
        #[cfg(windows)]
        unsafe {
            if self.stop_event != 0 {
                windows_sys::Win32::Foundation::CloseHandle(
                    self.stop_event as *mut std::ffi::c_void,
                );
            }
        }
        #[cfg(windows)]
        {
            self.stop_event = 0;
        }
    }

    pub fn stop_flag(&self) -> Arc<AtomicBool> {
        self.stop.clone()
    }
}

impl Drop for HotplugHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

/// 使用真实 `ports::list_ports()` 启动热插拔监听（默认 1s 轮询 / 200ms 去抖）。
pub fn spawn_watcher<F>(poll_ms: u64, debounce_ms: u64, on_change: F) -> HotplugHandle
where
    F: FnMut(Vec<PortInfo>) + Send + 'static,
{
    spawn_watcher_with(
        Arc::new(|| crate::platform::ports::list_ports().unwrap_or_default()),
        poll_ms,
        debounce_ms,
        on_change,
    )
}

/// 使用自定义端口枚举函数启动监听（测试/调试用）。
pub fn spawn_watcher_with<F>(
    lister: PortsLister,
    poll_ms: u64,
    debounce_ms: u64,
    mut on_change: F,
) -> HotplugHandle
where
    F: FnMut(Vec<PortInfo>) + Send + 'static,
{
    let stop = Arc::new(AtomicBool::new(false));
    let poll_ms = poll_ms.max(10);
    let debounce_ms = debounce_ms.max(0);

    #[cfg(windows)]
    let stop_event = unsafe {
        windows_sys::Win32::System::Threading::CreateEventW(
            std::ptr::null(),
            1,
            0,
            std::ptr::null(),
        )
    };
    #[cfg(windows)]
    let stop_event_raw = stop_event as isize;
    #[cfg(windows)]
    let stop_event_send = stop_event_raw as usize;
    #[cfg(not(windows))]
    let stop_event_send: usize = 0;

    let stop_thread = stop.clone();
    let thread = thread::Builder::new()
        .name("comet-hotplug".into())
        .spawn(move || {
            run_watcher(
                lister,
                Duration::from_millis(poll_ms),
                Duration::from_millis(debounce_ms),
                stop_thread,
                stop_event_send,
                &mut on_change,
            );
        })
        .expect("failed to spawn hotplug watcher");

    HotplugHandle {
        stop,
        #[cfg(windows)]
        stop_event: stop_event_raw,
        thread: Some(thread),
    }
}

#[allow(unused_variables)]
fn run_watcher<F>(
    lister: PortsLister,
    poll_interval: Duration,
    debounce_window: Duration,
    stop: Arc<AtomicBool>,
    stop_event_raw: usize,
    on_change: &mut F,
) where
    F: FnMut(Vec<PortInfo>),
{
    #[cfg(windows)]
    let stop_event = stop_event_raw as windows_sys::Win32::Foundation::HANDLE;
    #[cfg(not(windows))]
    let _ = stop_event_raw;
    let mut last_snapshot = lister();
    let mut last_key = ports_key(&last_snapshot);
    let mut debounce = Debounce::default();
    let mut last_poll = Instant::now();

    #[cfg(windows)]
    let notif = NotificationWindow::create();

    loop {
        if stop.load(Ordering::SeqCst) {
            break;
        }

        // 1) 处理窗口消息（WM_DEVICECHANGE 由 wnd_proc 置线程本地标志）
        #[cfg(windows)]
        unsafe {
            use windows_sys::Win32::UI::WindowsAndMessaging::{
                DispatchMessageW, PeekMessageW, TranslateMessage, MSG, PM_REMOVE,
            };
            let mut msg: MSG = std::mem::zeroed();
            while PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        #[cfg(windows)]
        if take_device_change_flag() {
            debounce.on_event(Instant::now(), debounce_window);
        }

        let now = Instant::now();
        let mut do_check = false;

        // 2) 去抖到期优先；否则检查兜底轮询
        if debounce.take_if_due(now) {
            do_check = true;
        } else if debounce.next_deadline().is_none() && now.duration_since(last_poll) >= poll_interval
        {
            do_check = true;
        }

        if do_check {
            let current = lister();
            let key = ports_key(&current);
            if key != last_key {
                last_key = key;
                last_snapshot = current.clone();
                on_change(current);
            } else {
                last_snapshot = current;
            }
            last_poll = Instant::now();
            continue;
        }

        // 3) 等待下一条消息 / 停止事件 / 超时
        let now = Instant::now();
        let next_wake = match debounce.next_deadline() {
            Some(d) => d,
            None => last_poll + poll_interval,
        };
        let wait_ms = next_wake
            .saturating_duration_since(now)
            .as_millis()
            .min(MAX_WAIT_SLICE_MS as u128) as u32;
        let wait_ms = wait_ms.max(1);

        #[cfg(windows)]
        {
            use windows_sys::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
            use windows_sys::Win32::UI::WindowsAndMessaging::{
                MsgWaitForMultipleObjectsEx, QS_ALLINPUT,
            };
            let handles = [stop_event];
            let rc = unsafe {
                MsgWaitForMultipleObjectsEx(1, handles.as_ptr(), wait_ms, QS_ALLINPUT, 0)
            };
            if rc == WAIT_OBJECT_0 {
                break;
            }
            if rc == WAIT_TIMEOUT {
                // 去抖/轮询在下一轮判断
            }
            // WAIT_OBJECT_0 + 1（QS_ALLINPUT）→ 下一轮取消息
        }
        #[cfg(not(windows))]
        {
            let slice = wait_ms.min(100);
            thread::sleep(Duration::from_millis(slice as u64));
        }
    }

    #[cfg(windows)]
    {
        if let Some(n) = notif {
            n.close();
        }
    }
    let _ = last_snapshot;
}

// ---- Windows 通知窗口 -------------------------------------------------------

#[cfg(windows)]
mod win {
    use std::cell::Cell;
    use std::ffi::c_void;
    use std::ptr;
    use std::sync::Once;

    use windows_sys::core::GUID;
    use windows_sys::Win32::Foundation::{HANDLE, HINSTANCE, HMODULE, HWND, LPARAM, LRESULT, WPARAM};
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, RegisterClassExW,
        RegisterDeviceNotificationW, UnregisterDeviceNotification,
        DEV_BROADCAST_DEVICEINTERFACE_W, DEV_BROADCAST_HDR, DEVICE_NOTIFY_WINDOW_HANDLE,
        DBT_DEVICEARRIVAL, DBT_DEVICEREMOVECOMPLETE, HWND_MESSAGE, WNDCLASSEXW,
        WM_DEVICECHANGE,
    };

    thread_local! {
        static DEVICE_CHANGE_HIT: Cell<bool> = const { Cell::new(false) };
    }

    pub fn take_device_change_flag() -> bool {
        DEVICE_CHANGE_HIT.with(|c| {
            let v = c.get();
            c.set(false);
            v
        })
    }

    fn set_device_change_flag() {
        DEVICE_CHANGE_HIT.with(|c| c.set(true));
    }

    const GUID_DEVINTERFACE_COMPORT: GUID =
        GUID::from_u128(0x86e0_d1e0_8089_11d0_9ce4_0800_3e30_1f73);

    const CLASS_NAME: &str = "CometHotplugNotifyWnd";

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if msg == WM_DEVICECHANGE {
            let evt = wparam as u32;
            if evt == DBT_DEVICEARRIVAL || evt == DBT_DEVICEREMOVECOMPLETE {
                let mut relevant = true;
                if lparam != 0 {
                    unsafe {
                        let hdr = &*(lparam as *const DEV_BROADCAST_HDR);
                        relevant = hdr.dbch_devicetype == 0 || hdr.dbch_devicetype == 3 || {
                            let iface = &*(lparam as *const DEV_BROADCAST_DEVICEINTERFACE_W);
                            iface.dbcc_devicetype == 5
                        };
                    }
                }
                if relevant {
                    set_device_change_flag();
                    return 1;
                }
            }
            return 0;
        }
        unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
    }

    static REG_CLASS: Once = Once::new();

    fn ensure_class(hinstance: HMODULE) -> bool {
        static mut OK: bool = false;
        REG_CLASS.call_once(|| unsafe {
            let class_w = wide(CLASS_NAME);
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                style: 0,
                lpfnWndProc: Some(wnd_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: hinstance as HINSTANCE,
                hIcon: ptr::null_mut(),
                hCursor: ptr::null_mut(),
                hbrBackground: ptr::null_mut(),
                lpszMenuName: ptr::null(),
                lpszClassName: class_w.as_ptr(),
                hIconSm: ptr::null_mut(),
            };
            let _ = RegisterClassExW(&wc);
            OK = true;
        });
        unsafe { OK }
    }

    pub struct NotificationWindow {
        pub hwnd: HWND,
        hdevnotify: *mut c_void,
    }

    unsafe impl Send for NotificationWindow {}

    impl NotificationWindow {
        pub fn create() -> Option<Self> {
            unsafe {
                let hinstance = GetModuleHandleW(ptr::null());
                if !ensure_class(hinstance) {
                    return None;
                }
                let class_w = wide(CLASS_NAME);
                let title_w = wide("CometHotplug");
                let hwnd = CreateWindowExW(
                    0,
                    class_w.as_ptr(),
                    title_w.as_ptr(),
                    0,
                    0,
                    0,
                    0,
                    0,
                    HWND_MESSAGE,
                    ptr::null_mut(),
                    hinstance as HINSTANCE,
                    ptr::null(),
                );
                if hwnd.is_null() {
                    return None;
                }
                let filter = DEV_BROADCAST_DEVICEINTERFACE_W {
                    dbcc_size: std::mem::size_of::<DEV_BROADCAST_DEVICEINTERFACE_W>() as u32,
                    dbcc_devicetype: 5,
                    dbcc_reserved: 0,
                    dbcc_classguid: GUID_DEVINTERFACE_COMPORT,
                    dbcc_name: [0],
                };
                let hdev = RegisterDeviceNotificationW(
                    hwnd as HANDLE,
                    &filter as *const _ as *const c_void,
                    DEVICE_NOTIFY_WINDOW_HANDLE,
                );
                Some(Self {
                    hwnd,
                    hdevnotify: hdev,
                })
            }
        }

        pub fn close(mut self) {
            unsafe {
                if !self.hdevnotify.is_null() {
                    let _ = UnregisterDeviceNotification(self.hdevnotify);
                    self.hdevnotify = ptr::null_mut();
                }
                if !self.hwnd.is_null() {
                    let _ = DestroyWindow(self.hwnd);
                    self.hwnd = ptr::null_mut();
                }
            }
        }
    }
}

#[cfg(windows)]
use win::NotificationWindow;
#[cfg(windows)]
use win::take_device_change_flag;

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::sync::Mutex;

    fn p(name: &str) -> PortInfo {
        PortInfo {
            port: name.to_string(),
            vid: None,
            pid: None,
            serial: None,
            manufacturer: None,
            product: None,
            driver_path: None,
        }
    }

    #[test]
    fn default_timing_constants_match_spec() {
        assert_eq!(DEFAULT_POLL_INTERVAL_MS, 1000);
        assert_eq!(DEFAULT_DEBOUNCE_MS, 200);
    }

    #[test]
    fn diff_ports_reports_added_and_removed() {
        let old = vec![p("COM5"), p("COM6")];
        let new = vec![p("COM6"), p("COM7")];
        let (added, removed) = diff_ports(&old, &new);
        assert_eq!(added, vec!["COM7"]);
        assert_eq!(removed, vec!["COM5"]);
    }

    #[test]
    fn ports_key_changes_with_details() {
        let a = vec![p("COM5")];
        let mut b = a.clone();
        b[0].vid = Some(0x10c4);
        assert_ne!(ports_key(&a), ports_key(&b));
        let mut c = a.clone();
        c.push(p("COM6"));
        assert_ne!(ports_key(&a), ports_key(&c));
    }

    #[test]
    fn debounce_coalesces_events() {
        let t0 = Instant::now();
        let mut d = Debounce::default();
        d.on_event(t0, Duration::from_millis(200));
        let due1 = d.next_deadline().unwrap();
        d.on_event(t0 + Duration::from_millis(120), Duration::from_millis(200));
        let due2 = d.next_deadline().unwrap();
        assert_eq!(due2 - due1, Duration::from_millis(120));
        assert!(!d.take_if_due(t0 + Duration::from_millis(250)));
        assert!(d.take_if_due(t0 + Duration::from_millis(320)));
        assert!(d.next_deadline().is_none());
        assert!(!d.take_if_due(t0 + Duration::from_millis(500)));
    }

    #[test]
    fn injected_lister_detects_add_remove() {
        let state = Arc::new(Mutex::new(vec![p("COM5"), p("COM6")]));
        let st = state.clone();
        let (tx, rx) = mpsc::channel();
        let handle = spawn_watcher_with(
            Arc::new(move || st.lock().unwrap_or_else(|e| e.into_inner()).clone()),
            30,
            20,
            move |ports| {
                let _ = tx.send(ports);
            },
        );
        thread::sleep(Duration::from_millis(80));
        state.lock().unwrap().push(p("COM7"));
        let got = rx
            .recv_timeout(Duration::from_millis(1000))
            .expect("should detect added port");
        assert!(got.iter().any(|x| x.port == "COM7"));
        state.lock().unwrap().retain(|x| x.port != "COM5");
        let got2 = rx
            .recv_timeout(Duration::from_millis(1000))
            .expect("should detect removed port");
        assert!(!got2.iter().any(|x| x.port == "COM5"));
        drop(handle);
    }

    #[test]
    fn twenty_poll_cycles_are_all_detected() {
        let state = Arc::new(Mutex::new(vec![p("COM5"), p("COM6")]));
        let st = state.clone();
        let (tx, rx) = mpsc::channel();
        let _handle = spawn_watcher_with(
            Arc::new(move || st.lock().unwrap_or_else(|e| e.into_inner()).clone()),
            20,
            10,
            move |ports| {
                let _ = tx.send(ports);
            },
        );
        thread::sleep(Duration::from_millis(60));
        for i in 1..=20 {
            let present = i % 2 == 1;
            {
                let mut g = state.lock().unwrap();
                g.retain(|x| x.port != "COM7");
                if present {
                    g.push(p("COM7"));
                }
            }
            let got = rx
                .recv_timeout(Duration::from_millis(800))
                .unwrap_or_else(|_| panic!("cycle {i} not detected"));
            assert_eq!(got.iter().any(|x| x.port == "COM7"), present);
        }
        // 第 20 次后无残留重复回调
        assert!(rx.recv_timeout(Duration::from_millis(120)).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn notification_window_creates_and_closes() {
        // 不依赖真实设备事件；验证 message-only 窗口与 GUID_DEVINTERFACE_COMPORT 注册/注销可用。
        let w = NotificationWindow::create();
        if let Some(w) = w {
            w.close();
        }
    }
}
