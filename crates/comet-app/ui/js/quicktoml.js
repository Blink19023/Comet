/* quicktoml.js — 快捷按钮 TOML 子集解析/序列化（纯函数，无 DOM 依赖，Node 可测）。
 *
 * 支持的结构（与 Comet 配置 config.quick.groups 对应）：
 *   [[groups]]
 *   name = "常用"
 *
 *   [[groups.buttons]]
 *   label = "AT"
 *   mode = "text"                 # text | hex
 *   payload = "AT"
 *   newline = "crlf"              # none | lf | crlf | cr
 *   shortcut = "Alt+1"
 *
 * 子集：顶层只允许 [[groups]] 与 [[groups.buttons]] 数组表；键值只允许上述 6 个键；
 * 字符串支持双引号基本字符串（\" \\ \b \t \n \f \r \uXXXX \UXXXXXXXX 转义）与单引号字面量字符串；
 * 支持 # 行尾注释、空行、BOM、CRLF/LF/CR。
 * 缺省值：mode="text"、label=""、payload=""、newline="crlf"、shortcut=""。
 * 非法输入统一 throw Error("line N: ...")（英文技术说明，供 UI 用 quick.importInvalid 包裹）。
 *
 * 用法（浏览器）：<script src="js/quicktoml.js"></script> → window.Comet.quicktoml
 * 用法（Node）：直接 require，或 globalThis.window = globalThis 后 require → globalThis.Comet.quicktoml
 */
(function (root) {
  'use strict';

  const GROUP_KEY = 'groups';
  const BUTTON_TABLE = 'groups.buttons';
  const GROUP_KEYS = { name: 'string' };
  const BUTTON_KEYS = {
    label: 'string',
    mode: 'mode',
    payload: 'string',
    newline: 'newline',
    shortcut: 'shortcut',
  };
  const HEADER_RE = /^\[\[\s*([A-Za-z0-9_.\s-]+?)\s*\]\]\s*(?:#.*)?$/;
  const KEY_RE = /^\s*([A-Za-z0-9_-]+)\s*=\s*([\s\S]*)$/;
  const SHORTCUT_RE = /^alt\s*\+\s*([1-9])$/i;

  function fail(line, message) {
    throw new Error('line ' + line + ': ' + message);
  }

  function normalizeTableName(raw) {
    return String(raw).replace(/\s+/g, '');
  }

  function isControlChar(code) {
    return (code < 0x20 && code !== 0x09) || code === 0x7f;
  }

  function hexFixed(value, len) {
    const s = String(value == null ? '' : value);
    return s.length === len && /^[0-9A-Fa-f]+$/.test(s);
  }

  /** 解析双引号基本字符串（raw 从开引号开始）；返回 {value, end}，end 为闭引号后一位。 */
  function scanBasicString(raw, line, start) {
    let out = '';
    let i = start + 1;
    while (i < raw.length) {
      const ch = raw[i];
      const code = raw.charCodeAt(i);
      if (ch === '"') {
        return { value: out, end: i + 1 };
      }
      if (ch === '\\') {
        const esc = raw[i + 1];
        if (esc === undefined) fail(line, 'unterminated escape sequence in string');
        if (esc === '"') { out += '"'; i += 2; continue; }
        if (esc === '\\') { out += '\\'; i += 2; continue; }
        if (esc === 'b') { out += '\b'; i += 2; continue; }
        if (esc === 't') { out += '\t'; i += 2; continue; }
        if (esc === 'n') { out += '\n'; i += 2; continue; }
        if (esc === 'f') { out += '\f'; i += 2; continue; }
        if (esc === 'r') { out += '\r'; i += 2; continue; }
        if (esc === 'u' || esc === 'U') {
          const len = esc === 'u' ? 4 : 8;
          const hex = raw.slice(i + 2, i + 2 + len);
          if (!hexFixed(hex, len)) {
            fail(line, 'invalid unicode escape "\\' + esc + hex + '" in string');
          }
          const cp = parseInt(hex, 16);
          if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
            fail(line, 'invalid unicode code point in escape "\\' + esc + hex + '"');
          }
          out += String.fromCodePoint(cp);
          i += 2 + len;
          continue;
        }
        fail(line, 'invalid escape sequence "\\' + esc + '" in string');
      }
      if (isControlChar(code)) {
        fail(line, 'unescaped control character in string');
      }
      out += ch;
      i += 1;
    }
    fail(line, 'unterminated string (missing closing double quote)');
    return { value: out, end: raw.length };
  }

  /** 解析单引号字面量字符串（raw 从开引号开始）。 */
  function scanLiteralString(raw, line, start) {
    let out = '';
    let i = start + 1;
    while (i < raw.length) {
      const ch = raw[i];
      const code = raw.charCodeAt(i);
      if (ch === "'") {
        return { value: out, end: i + 1 };
      }
      if (isControlChar(code)) {
        fail(line, 'unescaped control character in literal string');
      }
      out += ch;
      i += 1;
    }
    fail(line, 'unterminated literal string (missing closing single quote)');
    return { value: out, end: raw.length };
  }

  /** 解析一个带引号字符串值；raw 已 trim 左空白；要求闭引号后只有空白/注释。 */
  function parseQuotedValue(raw, line, key) {
    const quote = raw[0];
    let res;
    if (quote === '"') res = scanBasicString(raw, line, 0);
    else res = scanLiteralString(raw, line, 0);
    const rest = raw.slice(res.end);
    if (!/^\s*(?:#.*)?$/.test(rest)) {
      fail(line, 'unexpected characters after string value for "' + key + '"');
    }
    return res.value;
  }

  function parseScalarValue(raw, line, key, type) {
    const value = String(raw).trim();
    if (value === '') {
      fail(line, 'missing value for "' + key + '"');
    }
    if (value[0] === '"' || value[0] === "'") {
      const s = parseQuotedValue(value, line, key);
      if (type === 'bool') {
        fail(line, '"' + key + '" must be a boolean (true or false), not a string');
      }
      if (type === 'mode') return parseMode(s, line, key);
      if (type === 'newline') return parseNewline(s, line, key);
      if (type === 'shortcut') return parseShortcut(s, line, key);
      return s;
    }
    if (type === 'bool') {
      // 允许行尾注释
      const hash = value.indexOf('#');
      const tok = (hash >= 0 ? value.slice(0, hash) : value).trim();
      if (tok === 'true') return true;
      if (tok === 'false') return false;
      fail(line, '"' + key + '" must be true or false');
    }
    if (type === 'mode') {
      fail(line, '"' + key + '" must be a quoted string ("text" or "hex")');
    }
    if (type === 'newline') {
      fail(line, '"' + key + '" must be a quoted string ("none", "lf", "crlf" or "cr")');
    }
    if (type === 'shortcut') {
      fail(line, '"' + key + '" must be a quoted string ("" or "Alt+1".."Alt+9")');
    }
    fail(line, '"' + key + '" must be a quoted string');
    return '';
  }

  function parseMode(s, line, key) {
    const m = String(s).trim().toLowerCase();
    if (m === 'text' || m === 'hex') return m;
    fail(line, '"' + key + '" must be "text" or "hex" (got "' + s + '")');
    return 'text';
  }

  function parseNewline(s, line, key) {
    const n = String(s).trim().toLowerCase();
    if (n === 'none' || n === 'lf' || n === 'crlf' || n === 'cr') return n;
    fail(line, '"' + key + '" must be "none", "lf", "crlf" or "cr" (got "' + s + '")');
    return 'crlf';
  }

  function parseShortcut(s, line, key) {
    const raw = String(s).trim();
    if (raw === '') return '';
    const m = SHORTCUT_RE.exec(raw);
    if (!m) {
      fail(line, '"' + key + '" must be "" or "Alt+1".."Alt+9" (got "' + s + '")');
    }
    return 'Alt+' + m[1];
  }

  /**
   * 解析快捷按钮 TOML 文本。
   * @param {string} text
   * @returns {{groups: Array<{name:string, buttons: Array<{label:string, mode:string, payload:string, newline:string, shortcut:string}>}>}}
   */
  function parseQuickToml(text) {
    if (typeof text !== 'string') {
      throw new Error('TOML input must be a string');
    }
    let src = text;
    if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
    const lines = src.split(/\r\n|\n|\r/);
    /** @type {Array<{name?: string, line: number, seen: Set<string>, buttons: Array<any>}>} */
    const rawGroups = [];
    let cur = null; // { kind:'group'|'buttons', group, btn?, seen:Set, line }

    for (let i = 0; i < lines.length; i += 1) {
      const lineNo = i + 1;
      const rawLine = lines[i];
      const trimmed = rawLine.trim();
      if (trimmed === '' || trimmed[0] === '#') continue;

      if (trimmed[0] === '[') {
        if (trimmed.slice(0, 2) !== '[[') {
          fail(lineNo, 'single-bracket tables are not supported; use [[groups]] or [[groups.buttons]]');
        }
        const hm = HEADER_RE.exec(trimmed);
        if (!hm) {
          fail(lineNo, 'invalid table header; expected [[groups]] or [[groups.buttons]]');
        }
        const table = normalizeTableName(hm[1]);
        if (table === GROUP_KEY) {
          const group = { line: lineNo, seen: new Set(), buttons: [] };
          rawGroups.push(group);
          cur = { kind: 'group', group: group, seen: group.seen, line: lineNo };
          continue;
        }
        if (table === BUTTON_TABLE) {
          if (!cur || !cur.group) {
            fail(lineNo, '[[groups.buttons]] appears before any [[groups]]');
          }
          const btn = { line: lineNo, seen: new Set() };
          cur.group.buttons.push(btn);
          cur = { kind: 'buttons', group: cur.group, btn: btn, seen: btn.seen, line: lineNo };
          continue;
        }
        fail(lineNo, 'unknown table [[' + table + ']]; only [[groups]] and [[groups.buttons]] are supported');
      }

      const km = KEY_RE.exec(rawLine);
      if (!km) {
        fail(lineNo, 'expected key = value or a [[groups]] / [[groups.buttons]] header');
      }
      const key = km[1];
      const valueRaw = km[2];
      if (!cur) {
        fail(lineNo, 'key "' + key + '" is outside any [[groups]] / [[groups.buttons]] table');
      }
      if (cur.seen.has(key)) {
        fail(lineNo, 'duplicate key "' + key + '" in the same table');
      }
      const schema = cur.kind === 'group' ? GROUP_KEYS : BUTTON_KEYS;
      if (!Object.prototype.hasOwnProperty.call(schema, key)) {
        fail(lineNo, 'unknown key "' + key + '" in ' + (cur.kind === 'group' ? '[[groups]]' : '[[groups.buttons]]'));
      }
      cur.seen.add(key);
      const parsed = parseScalarValue(valueRaw, lineNo, key, schema[key]);
      const target = cur.kind === 'group' ? cur.group : cur.btn;
      target[key] = parsed;
    }

    const groups = [];
    for (const g of rawGroups) {
      if (!Object.prototype.hasOwnProperty.call(g, 'name')) {
        fail(g.line, '[[groups]] is missing required key "name"');
      }
      if (String(g.name).trim() === '') {
        fail(g.line, 'group "name" cannot be empty');
      }
      const buttons = [];
      for (const b of g.buttons) {
        buttons.push({
          label: Object.prototype.hasOwnProperty.call(b, 'label') ? b.label : '',
          mode: Object.prototype.hasOwnProperty.call(b, 'mode') ? b.mode : 'text',
          payload: Object.prototype.hasOwnProperty.call(b, 'payload') ? b.payload : '',
          newline: Object.prototype.hasOwnProperty.call(b, 'newline') ? b.newline : 'crlf',
          shortcut: Object.prototype.hasOwnProperty.call(b, 'shortcut') ? b.shortcut : '',
        });
      }
      groups.push({ name: g.name, buttons: buttons });
    }
    return { groups: groups };
  }

  /** 转义为双引号基本字符串内容（不含两侧引号）。 */
  function escapeTomlString(value) {
    const s = value == null ? '' : String(value);
    let out = '';
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      const code = s.charCodeAt(i);
      if (ch === '\\') { out += '\\\\'; continue; }
      if (ch === '"') { out += '\\"'; continue; }
      if (ch === '\b') { out += '\\b'; continue; }
      if (ch === '\t') { out += '\\t'; continue; }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\f') { out += '\\f'; continue; }
      if (ch === '\r') { out += '\\r'; continue; }
      if (code < 0x20 || code === 0x7f) {
        out += '\\u' + code.toString(16).toUpperCase().padStart(4, '0');
        continue;
      }
      out += ch;
    }
    return out;
  }

  function quote(value) {
    return '"' + escapeTomlString(value) + '"';
  }

  /**
   * 序列化快捷按钮为 TOML 文本；与 parseQuickToml 往返一致。
   * 缺省字段按解析器缺省值补齐（mode→text、newline→crlf、shortcut→""）。
   * @param {{groups?: Array<any>}} quick
   * @returns {string}
   */
  function stringifyQuickToml(quick) {
    const src = quick && typeof quick === 'object' ? quick : {};
    const groups = Array.isArray(src.groups) ? src.groups : [];
    const blocks = [];
    for (const g of groups) {
      const group = g && typeof g === 'object' ? g : {};
      const name = group.name == null ? '' : String(group.name);
      let block = '[[groups]]\nname = ' + quote(name) + '\n';
      const buttons = Array.isArray(group.buttons) ? group.buttons : [];
      for (const b of buttons) {
        const btn = b && typeof b === 'object' ? b : {};
        const rawMode = btn.mode == null ? 'text' : String(btn.mode).trim().toLowerCase();
        const mode = rawMode === 'hex' ? 'hex' : 'text';
        const rawNewline = btn.newline == null ? 'crlf' : String(btn.newline).trim().toLowerCase();
        const newline = (rawNewline === 'none' || rawNewline === 'lf' || rawNewline === 'crlf' || rawNewline === 'cr')
          ? rawNewline
          : 'crlf';
        let row = '\n[[groups.buttons]]\n';
        row += 'label = ' + quote(btn.label == null ? '' : btn.label) + '\n';
        row += 'mode = ' + quote(mode) + '\n';
        row += 'payload = ' + quote(btn.payload == null ? '' : btn.payload) + '\n';
        row += 'newline = ' + quote(newline) + '\n';
        row += 'shortcut = ' + quote(btn.shortcut == null ? '' : btn.shortcut) + '\n';
        block += row;
      }
      blocks.push(block);
    }
    if (blocks.length === 0) return '# Comet quick buttons\n';
    return '# Comet quick buttons\n\n' + blocks.join('\n') + '\n';
  }

  const Comet = (root.Comet = root.Comet || {});
  Comet.quicktoml = {
    parseQuickToml: parseQuickToml,
    stringifyQuickToml: stringifyQuickToml,
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = Comet.quicktoml;
  }
})(typeof window !== 'undefined' ? window : globalThis);
