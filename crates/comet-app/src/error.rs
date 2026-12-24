//! app 层错误模型：后端只返回 `code + os_code + context`，中文/英文文案由前端 i18n 负责。
//!
//! 契约见《02-架构与IPC契约》§6。

use serde::Serialize;

use comet_core::serial::SerialError;

#[derive(Serialize, Clone, Debug)]
pub struct ApiError {
    pub code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub os_code: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
}

pub type ApiResult<T> = Result<T, ApiError>;

impl ApiError {
    pub fn new(code: &'static str) -> Self {
        Self {
            code,
            os_code: None,
            context: None,
        }
    }

    pub fn context(code: &'static str, context: impl Into<String>) -> Self {
        Self {
            code,
            os_code: None,
            context: Some(context.into()),
        }
    }

    pub fn os(code: &'static str, os_code: u32, context: impl Into<String>) -> Self {
        Self {
            code,
            os_code: Some(os_code),
            context: Some(context.into()),
        }
    }

    pub fn internal(context: impl Into<String>) -> Self {
        Self::context("ERR_INTERNAL", context)
    }

    /// 文件类操作的统一错误映射：始终使用 `ERR_FILE_IO`，保留 Win32 错误码便于排查。
    pub fn file_io(err: &std::io::Error, context: impl Into<String>) -> Self {
        match err.raw_os_error() {
            Some(code) => Self::os("ERR_FILE_IO", code as u32, context),
            None => Self::context("ERR_FILE_IO", context),
        }
    }

    /// `std::io::Error` → 契约错误码（Windows 错误码映射见 02 §6）。
    pub fn from_io(err: &std::io::Error, context: impl Into<String>) -> Self {
        match err.raw_os_error() {
            Some(code) => Self::os(code_for_os(code as u32), code as u32, context),
            None => {
                let code = match err.kind() {
                    std::io::ErrorKind::TimedOut => "ERR_IO_TIMEOUT",
                    std::io::ErrorKind::PermissionDenied => "ERR_FILE_IO",
                    _ => "ERR_INTERNAL",
                };
                Self::context(code, context)
            }
        }
    }

    /// 打开串口失败：优先用 `os_code` 映射（占用/不存在/参数不支持/超时/掉线）。
    pub fn from_serial(err: SerialError) -> Self {
        match err {
            SerialError::Invalid(message) => Self::context("ERR_PARAM_INVALID", message),
            SerialError::Open { message, os_code } => match os_code {
                Some(code) => Self::os(code_for_os(code), code, message),
                None => Self::context("ERR_INTERNAL", message),
            },
        }
    }
}

/// Win32 原始错误码 → 契约错误码。
pub fn code_for_os(os_code: u32) -> &'static str {
    match os_code {
        2 | 3 | 6 => "ERR_PORT_NOT_FOUND",
        5 => "ERR_PORT_BUSY",
        87 | 1784 => "ERR_PARAM_INVALID",
        121 | 997 => "ERR_IO_TIMEOUT",
        1167 | 31 | 995 | 1 => "ERR_DEVICE_REMOVED",
        _ => "ERR_INTERNAL",
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.code)?;
        if let Some(code) = self.os_code {
            write!(f, " (os {code})")?;
        }
        if let Some(ctx) = &self.context {
            write!(f, ": {ctx}")?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_windows_codes_to_contract_codes() {
        assert_eq!(code_for_os(2), "ERR_PORT_NOT_FOUND");
        assert_eq!(code_for_os(5), "ERR_PORT_BUSY");
        assert_eq!(code_for_os(87), "ERR_PARAM_INVALID");
        assert_eq!(code_for_os(121), "ERR_IO_TIMEOUT");
        assert_eq!(code_for_os(1167), "ERR_DEVICE_REMOVED");
        assert_eq!(code_for_os(9999), "ERR_INTERNAL");
    }

    #[test]
    fn serial_open_error_keeps_os_code() {
        let err = ApiError::from_serial(SerialError::Open {
            message: "打开 COM9 失败".into(),
            os_code: Some(2),
        });
        assert_eq!(err.code, "ERR_PORT_NOT_FOUND");
        assert_eq!(err.os_code, Some(2));
    }
}
