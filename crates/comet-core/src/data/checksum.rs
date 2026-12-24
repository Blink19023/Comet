//! 发送校验：Sum8 / CRC16（可配参数）/ CRC32（可配参数）+ 字节序。
//!
//! 与 `ui/js/sendutil.js` 使用同一套 Rocksoft 参数模型：
//! - `refin`：输入字节是否按位反转（等价于 LSB-first 处理）；
//! - `refout`：输出结果是否按位反转；
//! - `xorout`：最终异或值；
//! - `byte_order`：追加字节顺序，`little` 低字节在前，`big` 高字节在前（Sum8 单字节不受影响）。

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CrcParams {
    pub poly: u32,
    pub init: u32,
    pub xorout: u32,
    pub refin: bool,
    pub refout: bool,
}

impl Default for CrcParams {
    fn default() -> Self {
        // CRC16/CCITT-FALSE
        Self {
            poly: 0x1021,
            init: 0xFFFF,
            xorout: 0x0000,
            refin: false,
            refout: false,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChecksumAlgo {
    None,
    Sum8,
    Crc16,
    Crc32,
}

impl ChecksumAlgo {
    pub fn parse(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "sum8" => Self::Sum8,
            "crc16" => Self::Crc16,
            "crc32" => Self::Crc32,
            _ => Self::None,
        }
    }

    pub fn width(self) -> usize {
        match self {
            Self::None => 0,
            Self::Sum8 => 1,
            Self::Crc16 => 2,
            Self::Crc32 => 4,
        }
    }
}

pub fn sum8(data: &[u8]) -> u8 {
    data.iter().fold(0u8, |acc, b| acc.wrapping_add(*b))
}

fn reflect(mut value: u32, bits: u8) -> u32 {
    let mut out = 0u32;
    for _ in 0..bits {
        out = (out << 1) | (value & 1);
        value >>= 1;
    }
    out
}

fn crc_rocksoft(data: &[u8], params: CrcParams, width: u8) -> u32 {
    let mask: u32 = if width == 16 { 0xFFFF } else { 0xFFFF_FFFF };
    let top: u32 = 1u32 << (width - 1);
    let mut crc = params.init & mask;
    let poly = params.poly & mask;
    for &raw in data {
        let byte = if params.refin {
            reflect(raw as u32, 8) as u8
        } else {
            raw
        };
        crc ^= (byte as u32) << (width - 8);
        for _ in 0..8 {
            if crc & top != 0 {
                crc = ((crc << 1) ^ poly) & mask;
            } else {
                crc = (crc << 1) & mask;
            }
        }
    }
    if params.refout {
        crc = reflect(crc, width);
    }
    (crc ^ params.xorout) & mask
}

pub fn crc16(data: &[u8], params: CrcParams) -> u16 {
    crc_rocksoft(data, params, 16) as u16
}

pub fn crc32(data: &[u8], params: CrcParams) -> u32 {
    crc_rocksoft(data, params, 32)
}

pub fn checksum_value_bytes(
    algo: ChecksumAlgo,
    data: &[u8],
    byte_order: &str,
    crc16_params: CrcParams,
    crc32_params: CrcParams,
) -> Vec<u8> {
    let little = !byte_order.trim().eq_ignore_ascii_case("big");
    match algo {
        ChecksumAlgo::None => Vec::new(),
        ChecksumAlgo::Sum8 => vec![sum8(data)],
        ChecksumAlgo::Crc16 => {
            let v = crc16(data, crc16_params);
            if little {
                vec![(v & 0xFF) as u8, (v >> 8) as u8]
            } else {
                vec![(v >> 8) as u8, (v & 0xFF) as u8]
            }
        }
        ChecksumAlgo::Crc32 => {
            let v = crc32(data, crc32_params);
            if little {
                vec![
                    (v & 0xFF) as u8,
                    ((v >> 8) & 0xFF) as u8,
                    ((v >> 16) & 0xFF) as u8,
                    ((v >> 24) & 0xFF) as u8,
                ]
            } else {
                vec![
                    ((v >> 24) & 0xFF) as u8,
                    ((v >> 16) & 0xFF) as u8,
                    ((v >> 8) & 0xFF) as u8,
                    (v & 0xFF) as u8,
                ]
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn crc32_ieee() -> CrcParams {
        CrcParams {
            poly: 0x04C1_1DB7,
            init: 0xFFFF_FFFF,
            xorout: 0xFFFF_FFFF,
            refin: true,
            refout: true,
        }
    }

    fn crc16_modbus() -> CrcParams {
        CrcParams {
            poly: 0x8005,
            init: 0xFFFF,
            xorout: 0x0000,
            refin: true,
            refout: true,
        }
    }

    #[test]
    fn sum8_known_vector() {
        assert_eq!(sum8(b"123456789"), 0xDD);
        assert_eq!(sum8(b""), 0);
    }

    #[test]
    fn crc16_ccitt_false_known_vector() {
        assert_eq!(crc16(b"123456789", CrcParams::default()), 0x29B1);
    }

    #[test]
    fn crc16_modbus_known_vector() {
        assert_eq!(crc16(b"123456789", crc16_modbus()), 0x4B37);
    }

    #[test]
    fn crc32_ieee_known_vector() {
        assert_eq!(crc32(b"123456789", crc32_ieee()), 0xCBF4_3926);
    }

    #[test]
    fn byte_order_applies_to_crc_append() {
        let data = b"123456789";
        let little = checksum_value_bytes(
            ChecksumAlgo::Crc16,
            data,
            "little",
            CrcParams::default(),
            crc32_ieee(),
        );
        let big = checksum_value_bytes(
            ChecksumAlgo::Crc16,
            data,
            "big",
            CrcParams::default(),
            crc32_ieee(),
        );
        assert_eq!(little, vec![0xB1, 0x29]);
        assert_eq!(big, vec![0x29, 0xB1]);

        let c32l = checksum_value_bytes(
            ChecksumAlgo::Crc32,
            data,
            "little",
            CrcParams::default(),
            crc32_ieee(),
        );
        let c32b = checksum_value_bytes(
            ChecksumAlgo::Crc32,
            data,
            "big",
            CrcParams::default(),
            crc32_ieee(),
        );
        assert_eq!(c32l, vec![0x26, 0x39, 0xF4, 0xCB]);
        assert_eq!(c32b, vec![0xCB, 0xF4, 0x39, 0x26]);
        assert_eq!(
            checksum_value_bytes(ChecksumAlgo::Sum8, data, "big", CrcParams::default(), crc32_ieee()),
            vec![0xDD]
        );
        assert!(checksum_value_bytes(
            ChecksumAlgo::None,
            data,
            "little",
            CrcParams::default(),
            crc32_ieee()
        )
        .is_empty());
    }

    #[test]
    fn custom_poly_params_change_result() {
        let p = CrcParams {
            poly: 0x1021,
            init: 0x0000,
            xorout: 0x0000,
            refin: false,
            refout: false,
        };
        // CRC-16/XMODEM: "123456789" -> 0x31C3
        assert_eq!(crc16(b"123456789", p), 0x31C3);
    }
}
