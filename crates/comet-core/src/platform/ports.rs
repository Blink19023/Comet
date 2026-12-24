//! 端口枚举（`serialport` 仅用于枚举，不在数据通路上使用）。
//!
//! G1 提供 `port/vid/pid/serial/manufacturer/product`；G5 增加 `driver_path`
//! （Windows 下通过 SetupAPI 枚举 Ports 类设备，查询设备实例的 PortName、驱动键与 InfPath）。

use std::collections::HashMap;

use serde::Serialize;

/// 前端 `list_ports` 返回项（字段缺省时不序列化，前端按"不可用"降级）。
#[derive(Serialize, Clone, Debug)]
pub struct PortInfo {
    pub port: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub vid: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub serial: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manufacturer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub product: Option<String>,
    /// G5：驱动路径（INF 绝对路径优先，回退驱动类注册表键路径）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver_path: Option<String>,
}

/// 枚举当前可用串口，按 COM 序号自然排序（COM2 < COM10）。
pub fn list_ports() -> Result<Vec<PortInfo>, std::io::Error> {
    let ports = serialport::available_ports()
        .map_err(|e| std::io::Error::other(format!("端口枚举失败：{e}")))?;

    let driver_map = query_driver_map();

    let mut result: Vec<PortInfo> = ports
        .into_iter()
        .map(|info| {
            let mut port = PortInfo {
                port: info.port_name,
                vid: None,
                pid: None,
                serial: None,
                manufacturer: None,
                product: None,
                driver_path: None,
            };
            if let serialport::SerialPortType::UsbPort(usb) = info.port_type {
                port.vid = Some(usb.vid);
                port.pid = Some(usb.pid);
                port.serial = usb.serial_number;
                port.manufacturer = usb.manufacturer;
                port.product = usb.product;
            }
            if let Some(dp) = driver_map.get(&port.port) {
                port.driver_path = Some(dp.clone());
            }
            port
        })
        .collect();

    result.sort_by(|a, b| natural_cmp(&a.port, &b.port));
    Ok(result)
}

/// 数字感知的字符串比较：`COM2` 排在 `COM10` 之前。
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    fn split(s: &str) -> (String, Option<u64>, String) {
        let digits: String = s.chars().skip_while(|c| !c.is_ascii_digit()).take_while(|c| c.is_ascii_digit()).collect();
        let prefix: String = s.chars().take_while(|c| !c.is_ascii_digit()).collect();
        let suffix: String = s
            .chars()
            .skip_while(|c| !c.is_ascii_digit())
            .skip_while(|c| c.is_ascii_digit())
            .collect();
        (prefix, digits.parse::<u64>().ok(), suffix)
    }

    let (pa, na, sa) = split(a);
    let (pb, nb, sb) = split(b);
    pa.cmp(&pb).then_with(|| na.cmp(&nb)).then_with(|| sa.cmp(&sb))
}

// ---- G5：驱动路径查询（Windows SetupAPI） -----------------------------------

#[cfg(windows)]
fn query_driver_map() -> HashMap<String, String> {
    use std::ptr;
    use windows_sys::Win32::Devices::DeviceAndDriverInstallation::{
        SetupDiDestroyDeviceInfoList, SetupDiEnumDeviceInfo, SetupDiGetClassDevsW,
        SetupDiGetDeviceRegistryPropertyW, SetupDiOpenDevRegKey, DIGCF_PRESENT, DICS_FLAG_GLOBAL,
        DIREG_DEV, GUID_DEVCLASS_PORTS, SPDRP_DRIVER, SP_DEVINFO_DATA,
    };
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_LOCAL_MACHINE, KEY_READ, REG_SZ,
    };

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn utf16_buf_to_string(buf: &[u16]) -> String {
        let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..end])
    }

    unsafe fn query_reg_sz(key: HKEY, name: &str) -> Option<String> {
        let name_w = wide(name);
        let mut ty: u32 = 0;
        let mut len: u32 = 0;
        let rc = unsafe {
            RegQueryValueExW(
                key,
                name_w.as_ptr(),
                ptr::null(),
                &mut ty as *mut u32,
                ptr::null_mut(),
                &mut len as *mut u32,
            )
        };
        if rc != ERROR_SUCCESS || len == 0 || ty != REG_SZ {
            return None;
        }
        let mut words = vec![0u16; (len as usize / 2).max(1) + 1];
        let mut len2 = (words.len() * 2) as u32;
        let rc2 = unsafe {
            RegQueryValueExW(
                key,
                name_w.as_ptr(),
                ptr::null(),
                &mut ty as *mut u32,
                words.as_mut_ptr() as *mut u8,
                &mut len2 as *mut u32,
            )
        };
        if rc2 != ERROR_SUCCESS {
            return None;
        }
        let used = (len2 as usize / 2).min(words.len());
        let s = utf16_buf_to_string(&words[..used]);
        if s.trim().is_empty() {
            None
        } else {
            Some(s)
        }
    }

    unsafe fn query_prop_string(
        set: isize,
        info: &SP_DEVINFO_DATA,
        prop: u32,
    ) -> Option<String> {
        let mut ty: u32 = 0;
        let mut needed: u32 = 0;
        unsafe {
            let _ = SetupDiGetDeviceRegistryPropertyW(
                set,
                info,
                prop,
                &mut ty as *mut u32,
                ptr::null_mut(),
                0,
                &mut needed as *mut u32,
            );
        }
        if needed == 0 {
            return None;
        }
        let mut words = vec![0u16; (needed as usize / 2).max(1) + 1];
        let mut ty2: u32 = 0;
        let mut needed2: u32 = 0;
        let ok = unsafe {
            SetupDiGetDeviceRegistryPropertyW(
                set,
                info,
                prop,
                &mut ty2 as *mut u32,
                words.as_mut_ptr() as *mut u8,
                (words.len() * 2) as u32,
                &mut needed2 as *mut u32,
            )
        };
        if ok == 0 {
            return None;
        }
        let used = (needed2 as usize / 2).min(words.len());
        let s = utf16_buf_to_string(&words[..used]);
        if s.trim().is_empty() {
            None
        } else {
            Some(s)
        }
    }

    let mut map: HashMap<String, String> = HashMap::new();
    unsafe {
        let set = SetupDiGetClassDevsW(
            &GUID_DEVCLASS_PORTS,
            ptr::null(),
            ptr::null_mut(),
            DIGCF_PRESENT,
        );
        if set == 0 || set == -1 {
            return map;
        }
        let mut idx: u32 = 0;
        loop {
            let mut info: SP_DEVINFO_DATA = std::mem::zeroed();
            info.cbSize = std::mem::size_of::<SP_DEVINFO_DATA>() as u32;
            if SetupDiEnumDeviceInfo(set, idx, &mut info) == 0 {
                break;
            }
            idx += 1;

            // 1) 端口名（设备实例的 DevKey\PortName）
            let dev_key = SetupDiOpenDevRegKey(
                set,
                &info,
                DICS_FLAG_GLOBAL,
                0,
                DIREG_DEV,
                KEY_READ,
            );
            let port_name = if dev_key.is_null() || dev_key as isize == -1 {
                None
            } else {
                let n = query_reg_sz(dev_key, "PortName");
                let _ = RegCloseKey(dev_key);
                n
            };
            let Some(port_name) = port_name else { continue };

            // 2) 驱动键（SPDRP_DRIVER → Class\<driver>）与其 InfPath
            let driver_rel = query_prop_string(set, &info, SPDRP_DRIVER as u32);
            let mut driver_path: Option<String> = None;
            if let Some(rel) = driver_rel {
                let class_sub = format!("SYSTEM\\CurrentControlSet\\Control\\Class\\{rel}");
                let class_w = wide(&class_sub);
                let mut class_key: HKEY = ptr::null_mut();
                let rc = RegOpenKeyExW(
                    HKEY_LOCAL_MACHINE,
                    class_w.as_ptr(),
                    0,
                    KEY_READ,
                    &mut class_key,
                );
                if rc == ERROR_SUCCESS {
                    if let Some(inf) = query_reg_sz(class_key, "InfPath") {
                        let win_dir = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
                        driver_path = Some(format!("{}\\INF\\{}", win_dir.trim_end_matches('\\'), inf));
                    }
                    let _ = RegCloseKey(class_key);
                }
                if driver_path.is_none() {
                    driver_path = Some(format!("HKLM\\{class_sub}"));
                }
            }
            if let Some(dp) = driver_path {
                map.insert(port_name, dp);
            }
        }
        let _ = SetupDiDestroyDeviceInfoList(set);
    }

    map
}

#[cfg(not(windows))]
fn query_driver_map() -> HashMap<String, String> {
    HashMap::new()
}

#[cfg(test)]
mod tests {
    use super::natural_cmp;

    #[test]
    fn com_order_is_natural() {
        let mut ports = vec!["COM10", "COM2", "COM1", "COM20", "COM3"];
        ports.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(ports, vec!["COM1", "COM2", "COM3", "COM10", "COM20"]);
    }

    #[test]
    fn list_ports_returns_natural_order_without_panicking() {
        // 依赖本机串口数量；仅验证不 panic 且自然排序（若存在 COM5/COM6 则按序）。
        let Ok(ports) = super::list_ports() else { return };
        let names: Vec<String> = ports.iter().map(|p| p.port.clone()).collect();
        let mut sorted = names.clone();
        sorted.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(names, sorted);
    }
}
