/* 格式化工具（G2）：base64、编码解码、HEX、时间戳、可视宽度与折行、字节数。
 * 纯函数、不依赖 DOM（可用 Node 跑单测：tests/frontend/run.mjs）。 */
(function () {
  'use strict';
  const C = (window.Comet = window.Comet || {});

  // ---- base64 ------------------------------------------------------------

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bytesToB64(bytes) {
    let bin = '';
    const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CH, bytes.length)));
    }
    return btoa(bin);
  }

  // ---- 编码 --------------------------------------------------------------

  function normalizeEncoding(enc) {
    const s = String(enc || 'utf-8')
      .trim()
      .toLowerCase();
    if (s === 'gbk' || s === 'gb18030' || s === 'gb2312') return 'gbk';
    if (s === 'iso-8859-1' || s === 'latin1' || s === 'latin-1') return 'iso-8859-1';
    return 'utf-8';
  }

  const decoderCache = new Map();

  /** 逐条目独立解码（固定窗口可能把多字节字符切在包界，偶现替换符；按行模式天然对齐） */
  function decodeBytes(bytes, encoding) {
    const enc = normalizeEncoding(encoding);
    if (enc === 'iso-8859-1') {
      // 逐字节映射：byte → 同码位字符
      let out = '';
      const CH = 0x8000;
      for (let i = 0; i < bytes.length; i += CH) {
        out += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CH, bytes.length)));
      }
      return out;
    }
    try {
      let dec = decoderCache.get(enc);
      if (!dec) {
        dec = new TextDecoder(enc, { fatal: false });
        decoderCache.set(enc, dec);
      }
      return dec.decode(bytes);
    } catch (e) {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
  }

  // ---- HEX ---------------------------------------------------------------

  /** 字节区间 → 大写、空格分隔（不换行；换行由渲染层按列宽做） */
  function bytesToHex(bytes, start, end) {
    const a = start == null ? 0 : start;
    const b = end == null ? bytes.length : Math.min(end, bytes.length);
    let out = '';
    for (let i = a; i < b; i += 1) {
      if (i > a) out += ' ';
      const h = bytes[i].toString(16).toUpperCase();
      out += h.length === 1 ? '0' + h : h;
    }
    return out;
  }

  // ---- 时间戳 ------------------------------------------------------------

  const TS_FORMATS = ['hms.ms', 'hms.us', 'full', 'relative'];

  function pad(n, w) {
    return String(n).padStart(w, '0');
  }

  /**
   * @param {number} wallUs  Unix 微秒（本地时区渲染）
   * @param {number} monoUs  会话内单调微秒（相对秒格式用）
   * @param {string} format  hms.ms | hms.us | full | relative
   */
  function formatTimestamp(wallUs, monoUs, format) {
    const fmt = format || 'hms.ms';
    if (fmt === 'relative') {
      const secs = (Number(monoUs) || 0) / 1e6;
      return '+' + secs.toFixed(4) + 's';
    }
    const us = Math.floor(Number(wallUs) || 0);
    const msTotal = Math.floor(us / 1000);
    const subUs = us - msTotal * 1000; // 毫秒内的微秒部分 0..999
    const d = new Date(msTotal);
    const hh = pad(d.getHours(), 2);
    const mm = pad(d.getMinutes(), 2);
    const ss = pad(d.getSeconds(), 2);
    const ms = pad(d.getMilliseconds(), 3);
    if (fmt === 'full') {
      return (
        d.getFullYear() + '-' + pad(d.getMonth() + 1, 2) + '-' + pad(d.getDate(), 2) +
        ' ' + hh + ':' + mm + ':' + ss + '.' + ms
      );
    }
    if (fmt === 'hms.us') {
      return hh + ':' + mm + ':' + ss + '.' + ms + pad(subUs, 3);
    }
    return hh + ':' + mm + ':' + ss + '.' + ms;
  }

  /** 时间戳列像素宽（默认 hms.ms = 86px，与交互稿一致；其余格式按字符数加宽） */
  function tsColumnWidth(format) {
    switch (format) {
      case 'full':
        return 152;
      case 'hms.us':
        return 108;
      case 'relative':
        return 86;
      default:
        return 86;
    }
  }

  // ---- 可视宽度 / 折行（CJK=2 列） ----------------------------------------

  function isWideChar(cp) {
    if (cp < 0x1100) return false;
    return (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0x303e) ||
      (cp >= 0x3041 && cp <= 0x33ff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0xa000 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd)
    );
  }

  function textCols(text) {
    let n = 0;
    for (const ch of text) n += isWideChar(ch.codePointAt(0)) ? 2 : 1;
    return n;
  }

  /** 按可视列宽折行（不处理 \n；调用前先按 \n 切行）。空串返回 ['']。 */
  function wrapText(text, cols) {
    if (!text) return [''];
    const limit = Math.max(1, cols | 0);
    const out = [];
    let cur = '';
    let w = 0;
    for (const ch of text) {
      const cw = isWideChar(ch.codePointAt(0)) ? 2 : 1;
      if (w + cw > limit && cur.length) {
        out.push(cur);
        cur = '';
        w = 0;
      }
      cur += ch;
      w += cw;
    }
    if (cur.length || out.length === 0) out.push(cur);
    return out;
  }

  // ---- 字节数格式 ---------------------------------------------------------

  function formatBytes(n) {
    const v = Number(n) || 0;
    if (v < 1024) return v + ' B';
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
    return (v / (1024 * 1024)).toFixed(2) + ' MB';
  }

  /** 千分位整数 + B（状态栏/统计 chips 用，如 1,284,392 B） */
  function formatBytesInt(n) {
    return Math.round(Number(n) || 0).toLocaleString('en-US') + ' B';
  }

  function formatBufferMB(used, max) {
    const usedBytes = Number(used) || 0;
    const maxBytes = Number(max) || 0;
    if (maxBytes > 0 && maxBytes < 1048576) {
      const usedKB = (usedBytes / 1024).toFixed(1);
      const maxKB = maxBytes / 1024;
      const maxText = Math.abs(maxKB - Math.round(maxKB)) < 0.05 ? String(Math.round(maxKB)) : maxKB.toFixed(1);
      return usedKB + ' / ' + maxText + ' KB';
    }
    const usedMB = (usedBytes / 1048576).toFixed(1);
    const maxMB = maxBytes / 1048576;
    const maxText = Math.abs(maxMB - Math.round(maxMB)) < 0.05 ? String(Math.round(maxMB)) : maxMB.toFixed(1);
    return usedMB + ' / ' + maxText + ' MB';
  }

  C.format = {
    b64ToBytes,
    bytesToB64,
    normalizeEncoding,
    decodeBytes,
    bytesToHex,
    TS_FORMATS,
    formatTimestamp,
    tsColumnWidth,
    isWideChar,
    textCols,
    wrapText,
    formatBytes,
    formatBytesInt,
    formatBufferMB,
  };
})();
