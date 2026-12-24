/* sendutil：发送区纯函数（无 DOM 依赖，Node 可测）。
 *
 * 用法（浏览器）：<script src="js/sendutil.js"></script> → window.Comet.sendutil
 * 用法（Node）：globalThis.window = globalThis 后 require / eval，
 *              或直接 require（没有 window 时自动挂到 globalThis.Comet）。
 *
 * API：
 *   parseHexBytes(text) → {ok:true, bytes:Uint8Array, count} |
 *                         {ok:false, error:'ERR_HEX_INVALID', errorCode, token, index}
 *   isPayloadEmpty(mode, payload) → boolean（text 仅长度为 0 为空；hex 忽略空白）
 *   newlineBytes(kind) → Uint8Array  (none | lf | crlf | cr)
 *   buildManualPayload({mode, text, newline, appendNewline, checksum}) →
 *                         {ok:true, bytes:Uint8Array, count, sourceCount, checksumBytes} |
 *                         {ok:false, errorCode:'ERR_HEX_INVALID', token, index}
 *   checksumConfig(sendCfg) → {algorithm, byteOrder, crc16:{...}, crc32:{...}}
 *   computeChecksum(bytes, checksumCfg) → Uint8Array（Sum8/CRC16/CRC32，已按字节序）
 *   formatHexPreview(bytes, opts?) → string（大写 hex，默认 16 字节/行；opts 可为数字或 {perLine}）
 *
 * G4 校验：编码层依次追加「新行 → 校验」（编码 → 加新行 → 加校验 → 入队）；文件发送不加校验/新行。
 * 说明：错误文案由 UI 层按 i18n 处理（sendutil 只返回 error code + token/index，index 从 1 开始）。
 */
(function (root) {
  'use strict';

  const HEX_TOKEN = /^[0-9A-Fa-f]{2}$/;
  const ERROR_HEX_INVALID = 'ERR_HEX_INVALID';

  const NL_BYTES = {
    none: [],
    lf: [0x0a],
    crlf: [0x0d, 0x0a],
    cr: [0x0d],
  };

  const HEX2 = [];
  for (let i = 0; i < 256; i += 1) {
    HEX2.push((i < 16 ? '0' : '') + i.toString(16).toUpperCase());
  }

  /** 归一化新行类型：none | lf | crlf | cr（大小写/别名容错，未知 → none）。 */
  function normalizeNewline(kind) {
    if (kind === '\r\n') return 'crlf';
    if (kind === '\n') return 'lf';
    if (kind === '\r') return 'cr';
    const k = String(kind == null ? '' : kind).trim().toLowerCase();
    if (k === 'lf' || k === 'unix' || k === '\\n') return 'lf';
    if (k === 'crlf' || k === 'dos' || k === 'windows' || k === '\\r\\n') return 'crlf';
    if (k === 'cr' || k === 'mac' || k === '\\r') return 'cr';
    return 'none';
  }

  /** 把任意 bytes-like 输入规范成 Uint8Array（无效输入 → 空）。 */
  function toBytes(input) {
    if (input == null) return new Uint8Array(0);
    if (input instanceof Uint8Array) return input;
    if (typeof ArrayBuffer !== 'undefined' && input instanceof ArrayBuffer) return new Uint8Array(input);
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    if (Array.isArray(input)) {
      try {
        return Uint8Array.from(input, (v) => Number(v) & 0xff);
      } catch (_) {
        return new Uint8Array(0);
      }
    }
    return new Uint8Array(0);
  }

  /** UTF-8 编码文本。 */
  function encodeUtf8(text) {
    const s = text == null ? '' : String(text);
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s);
    if (typeof Buffer !== 'undefined') {
      const b = Buffer.from(s, 'utf8');
      return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    }
    // 极简兜底（理论上不会走到：浏览器/现代 Node 都有 TextEncoder）
    const out = [];
    for (let i = 0; i < s.length; i += 1) {
      let cp = s.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
        const lo = s.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          cp = ((cp - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
          i += 1;
        }
      }
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      else {
        out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      }
    }
    return new Uint8Array(out);
  }

  function concatBytes(a, b) {
    if (!b || b.length === 0) return a;
    if (!a || a.length === 0) return b;
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  /**
   * 解析 HEX 输入：按空白（空格/制表/换行）分段，每段必须恰好 2 位十六进制。
   * 空串/纯空白 → 0 字节且 ok。非法时返回第一处问题的 1-based 段号与原文 token。
   */
  function parseHexBytes(text) {
    const src = text == null ? '' : String(text);
    const tokens = src.split(/\s+/).filter((t) => t.length > 0);
    const bytes = new Uint8Array(tokens.length);
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!HEX_TOKEN.test(token)) {
        return {
          ok: false,
          error: ERROR_HEX_INVALID,
          errorCode: ERROR_HEX_INVALID,
          token: token,
          index: i + 1,
        };
      }
      bytes[i] = parseInt(token, 16);
    }
    return { ok: true, bytes: bytes, count: bytes.length };
  }

  /** 按新行类型返回字节（每次都返回新 Uint8Array，避免调用方互相污染）。 */
  function newlineBytes(kind) {
    const arr = NL_BYTES[normalizeNewline(kind)] || [];
    return new Uint8Array(arr);
  }

  // ---- G4 校验（Rocksoft 参数模型；与 comet-core/src/data/checksum.rs 对齐） ----
  const CRC16_DEFAULT = Object.freeze({ poly: 0x1021, init: 0xffff, xorout: 0x0000, refin: false, refout: false });
  const CRC32_DEFAULT = Object.freeze({ poly: 0x04c11db7, init: 0xffffffff, xorout: 0xffffffff, refin: true, refout: true });

  function normalizeAlgorithm(v) {
    const k = String(v == null ? '' : v).trim().toLowerCase();
    return k === 'sum8' || k === 'crc16' || k === 'crc32' ? k : 'none';
  }

  function asUint(v, dflt, bits) {
    const mask = bits === 16 ? 0xffff : 0xffffffff;
    if (v == null || v === '') return dflt >>> 0;
    let n = NaN;
    if (typeof v === 'number') n = v;
    else {
      const s = String(v).trim();
      n = /^0x[0-9a-f]+$/i.test(s) ? parseInt(s, 16) : Number(s);
    }
    if (!Number.isFinite(n)) return dflt >>> 0;
    return (Math.trunc(n) & mask) >>> 0;
  }

  function asBool(v, dflt) {
    return typeof v === 'boolean' ? v : dflt;
  }

  function crcParamsFor(sendCfg, which, defaults) {
    const s = sendCfg || {};
    const p = which === 16 ? 'crc16_' : 'crc32_';
    return {
      poly: asUint(s[p + 'poly'], defaults.poly, which),
      init: asUint(s[p + 'init'], defaults.init, which),
      xorout: asUint(s[p + 'xorout'], defaults.xorout, which),
      refin: asBool(s[p + 'refin'], defaults.refin),
      refout: asBool(s[p + 'refout'], defaults.refout),
    };
  }

  /** 从 config.send 提取规范化校验配置（缺省字段取算法默认值）。 */
  function checksumConfig(sendCfg) {
    const s = sendCfg || {};
    return {
      algorithm: normalizeAlgorithm(s.append_checksum),
      byteOrder: String(s.checksum_byte_order || '').trim().toLowerCase() === 'big' ? 'big' : 'little',
      crc16: crcParamsFor(s, 16, CRC16_DEFAULT),
      crc32: crcParamsFor(s, 32, CRC32_DEFAULT),
    };
  }

  function reflectBits(value, bits) {
    let v = value >>> 0;
    let out = 0;
    for (let i = 0; i < bits; i += 1) {
      out = ((out << 1) | (v & 1)) >>> 0;
      v >>>= 1;
    }
    return out >>> 0;
  }

  function reflect8(b) {
    return reflectBits(b & 0xff, 8) & 0xff;
  }

  function crcRocksoft(bytes, params, width) {
    const p = params || {};
    const mask = width === 16 ? 0xffff : 0xffffffff;
    const top = width === 16 ? 0x8000 : 0x80000000;
    const poly = asUint(p.poly, 0, width);
    const xorout = asUint(p.xorout, 0, width);
    let crc = asUint(p.init, 0, width);
    const refin = !!p.refin;
    const refout = !!p.refout;
    for (let i = 0; i < bytes.length; i += 1) {
      const b = refin ? reflect8(bytes[i]) : bytes[i] & 0xff;
      crc = (crc ^ ((b << (width - 8)) >>> 0)) >>> 0;
      for (let bit = 0; bit < 8; bit += 1) {
        if ((crc & top) !== 0) crc = (((crc << 1) >>> 0) ^ poly) >>> 0;
        else crc = (crc << 1) >>> 0;
        crc = (crc & mask) >>> 0;
      }
    }
    if (refout) crc = reflectBits(crc, width);
    return ((crc ^ xorout) & mask) >>> 0;
  }

  /** 计算校验字节（含字节序）；algorithm 为 none 时返回空数组。 */
  function computeChecksum(bytes, checksumCfg) {
    const cfg = checksumCfg || {};
    const algo = normalizeAlgorithm(cfg.algorithm);
    if (algo === 'none') return new Uint8Array(0);
    const data = toBytes(bytes);
    if (algo === 'sum8') {
      let sum = 0;
      for (let i = 0; i < data.length; i += 1) sum = (sum + data[i]) & 0xff;
      return new Uint8Array([sum]);
    }
    const little = String(cfg.byteOrder || 'little').toLowerCase() !== 'big';
    if (algo === 'crc16') {
      const v = crcRocksoft(data, cfg.crc16 || CRC16_DEFAULT, 16);
      return little ? new Uint8Array([v & 0xff, (v >>> 8) & 0xff]) : new Uint8Array([(v >>> 8) & 0xff, v & 0xff]);
    }
    const v = crcRocksoft(data, cfg.crc32 || CRC32_DEFAULT, 32);
    return little
      ? new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff])
      : new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
  }

  /**
   * 判断载荷是否为空。
   * text 模式仅长度为 0 视为空（单个空格是有效内容）；hex 模式忽略空白。
   */
  function isPayloadEmpty(mode, payload) {
    const m = String(mode == null ? 'text' : mode).trim().toLowerCase() === 'hex' ? 'hex' : 'text';
    const text = payload == null ? '' : String(payload);
    return m === 'hex' ? text.trim() === '' : text.length === 0;
  }

  /**
   * 构造发送载荷。
   * text：UTF-8 编码编辑器文本；hex：parseHexBytes(text)。
   * appendNewline !== false 时在末尾追加 newlineBytes(newline)（默认追加）。
   * checksum 为 checksumConfig() 结果时，按顺序在「新行之后」追加校验字节。
   * 结果附带 count（载荷总字节数）、sourceCount（未追加新行时的内容量）与 checksumBytes。
   */
  function buildManualPayload(opts) {
    const o = opts || {};
    const mode = String(o.mode == null ? 'text' : o.mode).trim().toLowerCase() === 'hex' ? 'hex' : 'text';
    const text = o.text == null ? '' : String(o.text);
    const appendNewline = o.appendNewline !== false;
    const nl = appendNewline ? newlineBytes(o.newline) : new Uint8Array(0);
    let base;
    let sourceCount;
    if (mode === 'hex') {
      const parsed = parseHexBytes(text);
      if (!parsed.ok) {
        return {
          ok: false,
          error: ERROR_HEX_INVALID,
          errorCode: ERROR_HEX_INVALID,
          token: parsed.token,
          index: parsed.index,
        };
      }
      base = concatBytes(parsed.bytes, nl);
      sourceCount = parsed.count;
    } else {
      base = concatBytes(encodeUtf8(text), nl);
      sourceCount = text.length;
    }
    let checksumBytes = new Uint8Array(0);
    if (o.checksum && base.length > 0) {
      const cs = computeChecksum(base, o.checksum);
      if (cs.length) {
        checksumBytes = cs;
        base = concatBytes(base, cs);
      }
    }
    return { ok: true, bytes: base, count: base.length, sourceCount: sourceCount, checksumBytes: checksumBytes };
  }

  /**
   * 生成 HEX 预览文本：大写两位 hex、空格分隔、默认每行 16 字节。
   * opts 可为数字（每行字节数）或 {perLine}；perLine <= 0 表示不换行（单行）。
   */
  function formatHexPreview(bytes, opts) {
    const list = toBytes(bytes);
    let perLine = 16;
    if (typeof opts === 'number' && isFinite(opts)) perLine = opts;
    else if (opts && typeof opts === 'object' && opts.perLine != null && isFinite(Number(opts.perLine))) {
      perLine = Number(opts.perLine);
    }
    perLine = Math.floor(perLine);
    if (!list.length) return '';
    const parts = new Array(list.length);
    for (let i = 0; i < list.length; i += 1) parts[i] = HEX2[list[i] & 0xff];
    if (perLine <= 0) return parts.join(' ');
    const lines = [];
    for (let i = 0; i < parts.length; i += perLine) {
      lines.push(parts.slice(i, i + perLine).join(' '));
    }
    return lines.join('\n');
  }

  const Comet = (root.Comet = root.Comet || {});
  Comet.sendutil = {
    parseHexBytes: parseHexBytes,
    isPayloadEmpty: isPayloadEmpty,
    newlineBytes: newlineBytes,
    checksumConfig: checksumConfig,
    computeChecksum: computeChecksum,
    buildManualPayload: buildManualPayload,
    formatHexPreview: formatHexPreview,
    _checksumDefaults: { crc16: CRC16_DEFAULT, crc32: CRC32_DEFAULT },
  };
})(typeof window !== 'undefined' ? window : globalThis);
