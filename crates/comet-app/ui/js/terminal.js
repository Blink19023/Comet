/* G6 虚拟终端（xterm.js 5.3.0 本地 vendor，无 addon/无 CDN/无构建链）。
 *
 * 约定：
 *  - 显示层消费与日志相同的原始 RX 字节流，按当前接收编码（UTF-8 / GBK / ISO-8859-1）
 *    流式解码为文本后写入 xterm（term.write(string)）；TX 回显保持 UTF-8 解码（与当前
 *    UTF-8 的键盘/发送链路一致）；RX 与 TX 回显各自维护独立流式解码器；切换编码仅影响
 *    之后的 RX 新数据，已显示内容不重解码；
 *  - 写入经串行队列逐批交给 xterm（callback 驱动）；终端页签隐藏时仅保留最近
 *    512KB 原始字节尾部，切回时再解码补写，避免大量突发数据堆积在 xterm 内部写队列/渲染进程内存；
 *  - 键盘透传：xterm onData（普通字符/中文/回车 CR/退格/方向键 ESC 序列等）按 UTF-8 原始字节
 *    经既有 send_bytes 链路直接发送串口（不追加新行/校验；打开回显时 TX 回显写入终端）；
 *  - 初始化参数：convertEol=false、scrollback=2000、fontSize 默认 13、等宽字体回退链；
 *  - 主题读取 css/tokens.css 的 CSS 变量并同步 xterm theme（切换主题即时刷新，不硬编码颜色）；
 *  - 尺寸自适应：用 xterm 自带的 .xterm-char-measure-element 测字符格宽/行高，自行计算 cols/rows
 *    并 term.resize（不引入 fit addon）；ResizeObserver + window resize + 页签显示时重算；
 *  - 清屏使用 term.reset()（清空屏幕与回滚缓冲）；复制全部读取 buffer.active 全量文本；
 *  - 已知限制：无备用屏、无鼠标上报，复杂全屏 TUI 可能显示异常。
 *
 * 纯函数（concatBytes / createByteDecoder / collectBufferText / computeDims）导出供 tests/frontend/run.mjs Node 自测。
 */
(function () {
  'use strict';
  const C = (window.Comet = window.Comet || {});

  const DEFAULT_FONT_SIZE = 13;
  const MIN_FONT_SIZE = 10;
  const MAX_FONT_SIZE = 24;
  const SCROLLBACK = 2000;
  const FONT_FAMILY = '"Cascadia Mono", Consolas, "Microsoft YaHei", monospace';
  // 终端页签隐藏时仅保留最近一段原始字节（远大于 scrollback 2000 行可见范围），
  // 避免把数十 MB 历史全部解码并交给 xterm 解析后再丢弃；切换回终端时再补写尾部。
  const HIDDEN_TAIL_MAX_BYTES = 512 * 1024;

  // xterm theme key -> tokens.css 变量名（颜色全部来自 tokens.css，不在 JS 中写死色值）
  const THEME_VARS = [
    ['background', '--termbg'],
    ['foreground', '--fg'],
    ['cursor', '--acc'],
    ['cursorAccent', '--termbg'],
    ['selectionBackground', '--sel'],
    ['selectionInactiveBackground', '--sel'],
    ['black', '--ansi-black'],
    ['red', '--ansi-red'],
    ['green', '--ansi-green'],
    ['yellow', '--ansi-yellow'],
    ['blue', '--ansi-blue'],
    ['magenta', '--ansi-magenta'],
    ['cyan', '--ansi-cyan'],
    ['white', '--ansi-white'],
    ['brightBlack', '--ansi-bright-black'],
    ['brightRed', '--ansi-bright-red'],
    ['brightGreen', '--ansi-bright-green'],
    ['brightYellow', '--ansi-bright-yellow'],
    ['brightBlue', '--ansi-bright-blue'],
    ['brightMagenta', '--ansi-bright-magenta'],
    ['brightCyan', '--ansi-bright-cyan'],
    ['brightWhite', '--ansi-bright-white'],
  ];

  const st = {
    term: null,
    host: null,
    view: null,
    active: false,
    inited: false,
    fontSize: DEFAULT_FONT_SIZE,
    writes: 0,
    bytes: 0,
    keysSent: 0,
    localEcho: true,
    encoding: 'utf-8',
    rxDecoder: null,
    echoDecoder: null,
    writeQueue: [],
    writeBusy: false,
    writeToken: 0,
    hiddenChunks: [],
    hiddenBytes: 0,
    lastClosedToastAt: 0,
    fitCount: 0,
    fitTimer: 0,
    ro: null,
  };

  let inputEncoder = null;

  function t(key, vars) {
    const i18n = C.i18n;
    return i18n && typeof i18n.t === 'function' ? i18n.t(key, vars) : key;
  }

  function devLog(line) {
    try {
      const dev = C.dev;
      if (dev && dev.debug && typeof dev.log === 'function') dev.log(line);
    } catch (_) { /* ignore */ }
  }

  // ---- 纯函数（可 Node 自测） -------------------------------------------------

  /** 按顺序拼接多个 Uint8Array 为单个 Uint8Array（空分片忽略；不经过文本解码）。 */
  function concatBytes(chunks) {
    if (!chunks || typeof chunks.length !== 'number' || !chunks.length) return new Uint8Array(0);
    const list = [];
    let total = 0;
    for (let i = 0; i < chunks.length; i += 1) {
      const c = chunks[i];
      if (!c || !c.length) continue;
      list.push(c);
      total += c.length;
    }
    if (!list.length) return new Uint8Array(0);
    if (list.length === 1) return list[0];
    const out = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < list.length; i += 1) {
      out.set(list[i], off);
      off += list[i].length;
    }
    return out;
  }

  /** 接收编码归一化（与 format.js 一致：utf-8 / gbk / iso-8859-1）。 */
  function normalizeEncoding(enc) {
    const s = String(enc || 'utf-8').trim().toLowerCase();
    if (s === 'gbk' || s === 'gb18030' || s === 'gb2312') return 'gbk';
    if (s === 'iso-8859-1' || s === 'latin1' || s === 'latin-1') return 'iso-8859-1';
    return 'utf-8';
  }

  /**
   * 创建带状态的字节流解码器：GBK/UTF-8 使用 TextDecoder(stream:true) 跨分片保留未完成字节；
   * ISO-8859-1 逐字节映射（与日志解码口径一致，避免浏览器将其映射为 windows-1252）。
   */
  function createByteDecoder(encoding) {
    const enc = normalizeEncoding(encoding);
    if (enc === 'iso-8859-1') {
      return {
        encoding: enc,
        push: function (bytes) {
          if (!bytes || !bytes.length) return '';
          let out = '';
          const CH = 0x8000;
          for (let i = 0; i < bytes.length; i += CH) {
            out += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CH, bytes.length)));
          }
          return out;
        },
      };
    }
    let dec = null;
    let active = enc;
    try {
      dec = new TextDecoder(enc, { fatal: false, stream: true });
    } catch (_) {
      active = 'utf-8';
      try { dec = new TextDecoder('utf-8', { fatal: false, stream: true }); } catch (__) { dec = null; }
    }
    return {
      encoding: active,
      push: function (bytes) {
        if (!bytes || !bytes.length) return '';
        if (!dec) return '';
        try {
          return dec.decode(bytes, { stream: true });
        } catch (_) {
          try { return dec.decode(); } catch (__) { return ''; }
        }
      },
    };
  }

  /**
   * 读取 xterm buffer.active 全量文本（含回滚缓冲；处理自动折行续行不额外插入换行）。
   * 兼容最小假 buffer（Node 自测）：{ length, getLine(i) -> { translateToString(trim), isWrapped } }。
   */
  function collectBufferText(buffer) {
    if (!buffer || typeof buffer.length !== 'number' || typeof buffer.getLine !== 'function') return '';
    const lines = [];
    for (let i = 0; i < buffer.length; i += 1) {
      const line = buffer.getLine(i);
      const text = line && typeof line.translateToString === 'function' ? String(line.translateToString(true)) : '';
      if (line && line.isWrapped && lines.length) {
        lines[lines.length - 1] += text;
      } else {
        lines.push(text);
      }
    }
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines.join('\n');
  }

  /** 终端键盘输入编码：把 xterm onData 文本/控制序列编码为 UTF-8 原始字节（不追加换行/校验）。 */
  function encodeInput(data) {
    const s = String(data == null ? '' : data);
    if (!s) return new Uint8Array(0);
    if (!inputEncoder) inputEncoder = new TextEncoder();
    return inputEncoder.encode(s);
  }

  /** 按可用像素与单元格尺寸计算 cols/rows（隐藏/无效尺寸时回退 fallback）。 */
  function computeDims(availW, availH, cellW, cellH, fallback) {
    const fb = fallback || { cols: 80, rows: 24 };
    const fc = Number(fb.cols) > 0 ? Math.floor(Number(fb.cols)) : 80;
    const fr = Number(fb.rows) > 0 ? Math.floor(Number(fb.rows)) : 24;
    if (!(availW > 0) || !(availH > 0) || !(cellW > 0) || !(cellH > 0)) {
      return { cols: fc, rows: fr };
    }
    return {
      cols: Math.max(2, Math.floor(availW / cellW)),
      rows: Math.max(1, Math.floor(availH / cellH)),
    };
  }

  // ---- 主题 / 尺寸 -----------------------------------------------------------

  function cssVar(name, fallback) {
    try {
      if (typeof getComputedStyle !== 'function' || typeof document === 'undefined') return fallback;
      const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return v || fallback;
    } catch (_) {
      return fallback;
    }
  }

  /** 从 tokens.css 变量读取 xterm 主题（深/浅/跟随系统由 CSS 解析后的变量决定）。 */
  function readTheme() {
    const theme = {};
    for (let i = 0; i < THEME_VARS.length; i += 1) {
      const key = THEME_VARS[i][0];
      const value = cssVar(THEME_VARS[i][1], '');
      if (value) theme[key] = value;
    }
    return theme;
  }

  function measureCell() {
    const host = st.host;
    if (!host) return null;
    try {
      const el = host.querySelector('.xterm-char-measure-element');
      if (el) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return { w: r.width / 32, h: r.height };
      }
    } catch (_) { /* fallback */ }
    try {
      const cv = document.createElement('canvas');
      const ctx = cv.getContext('2d');
      if (!ctx) return null;
      ctx.font = st.fontSize + 'px ' + FONT_FAMILY;
      const w = ctx.measureText('MMMMMMMM').width / 8;
      if (w > 0) return { w: w, h: Math.max(st.fontSize + 2, Math.round(st.fontSize * 1.25)) };
    } catch (_) { /* ignore */ }
    return null;
  }

  function scheduleFit(delayMs) {
    if (!st.term || !st.host) return;
    if (st.fitTimer) return;
    st.fitTimer = setTimeout(() => {
      st.fitTimer = 0;
      fit();
    }, delayMs == null ? 40 : delayMs);
  }

  /** 重新计算 cols/rows 并 resize（隐藏或尺寸不足时跳过，等显示/尺寸变化再算）。 */
  function fit() {
    const term = st.term;
    const host = st.host;
    if (!term || !host) return false;
    if (!st.active) return false;
    let availW = 0;
    let availH = 0;
    try {
      const cs = getComputedStyle(host);
      availW = host.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
      availH = host.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
    } catch (_) {
      return false;
    }
    if (!(availW > 40 && availH > 20)) return false;
    const cell = measureCell();
    if (!cell) return false;
    const dims = computeDims(availW, availH, cell.w, cell.h, { cols: term.cols, rows: term.rows });
    if (dims.cols !== term.cols || dims.rows !== term.rows) {
      term.resize(dims.cols, dims.rows);
      st.fitCount += 1;
      devLog('TERM fit cols=' + term.cols + ' rows=' + term.rows + ' host=' + Math.round(availW) + 'x' + Math.round(availH));
    }
    try { term.refresh(0, Math.max(0, term.rows - 1)); } catch (_) { /* ignore */ }
    return true;
  }

  // ---- 生命周期 / 数据入口 ----------------------------------------------------

  function createTerminal() {
    if (typeof window.Terminal !== 'function') return null;
    const term = new window.Terminal({
      convertEol: false,
      scrollback: SCROLLBACK,
      fontFamily: FONT_FAMILY,
      fontSize: st.fontSize,
      cursorBlink: true,
      cursorStyle: 'block',
      cursorInactiveStyle: 'outline',
      disableStdin: false,
      allowTransparency: false,
      theme: readTheme(),
    });
    term.open(st.host);
    // 虚拟终端键盘透传：xterm onData（含普通字符/中文输入/回车 CR/退格/方向键 ESC 序列等）
    // 按 UTF-8 原始字节经既有 send_bytes 链路写入串口，不追加新行/校验；打开回显时 TX 回显回到终端。
    term.onData((data) => { sendInput(data); });
    return term;
  }

  function sendInput(data) {
    const bytes = encodeInput(data);
    if (!bytes.length) return;
    const app = C.app;
    if (!app || typeof app.sendBytes !== 'function') return;
    if (typeof app.isOpen === 'function' && !app.isOpen()) {
      const now = Date.now();
      if (now - st.lastClosedToastAt > 1500) {
        st.lastClosedToastAt = now;
        if (C.ui && typeof C.ui.toast === 'function') C.ui.toast(t('send.needOpen'), 'warn');
      }
      return;
    }
    Promise.resolve(app.sendBytes(bytes, { mode: 'terminal' })).then((ok) => {
      if (ok) {
        st.keysSent += bytes.length;
        devLog('TERM input bytes=' + bytes.length + ' total=' + st.keysSent);
      }
    }).catch(() => { /* app.sendBytes 已统一报错 */ });
  }

  /** 应用配置：字号（可选）、主题（可选）、本地回显（可选）、接收编码（可选）；主题/字号变化后重算尺寸。 */
  function apply(opts) {
    const o = opts || {};
    let changed = false;
    if (o.localEcho !== undefined) {
      const le = !!o.localEcho;
      if (le !== st.localEcho) {
        st.localEcho = le;
        devLog('TERM localEcho=' + (le ? 1 : 0));
      }
    }
    if (o.encoding !== undefined) {
      const enc = normalizeEncoding(o.encoding);
      if (enc !== st.encoding) {
        st.encoding = enc;
        // 简单方案：切换编码只影响之后的新数据；丢弃旧编码未完成的残余字节
        st.rxDecoder = null;
        st.echoDecoder = null;
        devLog('TERM encoding=' + enc);
      }
    }
    if (o.fontSize !== undefined) {
      let fs = Number(o.fontSize);
      if (!Number.isFinite(fs) || fs <= 0) fs = DEFAULT_FONT_SIZE;
      fs = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(fs)));
      if (fs !== st.fontSize) {
        st.fontSize = fs;
        changed = true;
      }
      if (st.term && changed) {
        try { st.term.options.fontSize = fs; } catch (_) { /* ignore */ }
      }
    }
    if (o.theme && st.term) {
      try { st.term.options.theme = o.theme; } catch (_) { /* ignore */ }
    }
    if (changed) scheduleFit(0);
  }

  function getStreamDecoder(which) {
    // TX 回显来自本机 UTF-8 发送链路（键盘/发送区暂保持 UTF-8 编码），固定按 UTF-8 解码
    const key = which === 'echo' ? 'utf-8' : normalizeEncoding(st.encoding);
    const prop = which === 'echo' ? 'echoDecoder' : 'rxDecoder';
    if (!st[prop] || st[prop].encoding !== key) st[prop] = createByteDecoder(key);
    return st[prop];
  }

  function payloadBytes(payload) {
    if (!payload) return 0;
    if (typeof payload.length === 'number' && typeof payload !== 'string' && !Array.isArray(payload)) {
      return payload.length;
    }
    let n = 0;
    for (let i = 0; i < payload.length; i += 1) {
      const c = payload[i];
      if (c && c.length) n += c.length;
    }
    return n;
  }

  function decodeQueued(payload, which) {
    const dec = getStreamDecoder(which);
    if (!Array.isArray(payload)) return dec.push(payload);
    let text = '';
    for (let i = 0; i < payload.length; i += 1) {
      const c = payload[i];
      if (c && c.length) text += dec.push(c);
    }
    return text;
  }

  /** 串行写入 xterm：避免大量突发数据一次性堆进 xterm 内部写队列导致渲染进程内存膨胀。 */
  function pumpWrites() {
    if (!st.term || st.writeBusy) return;
    while (st.writeQueue.length > 0) {
      const item = st.writeQueue.shift();
      const text = item.text != null ? item.text : decodeQueued(item.payload, item.which);
      if (!text) continue;
      st.writeBusy = true;
      const token = st.writeToken;
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        st.writeBusy = false;
        if (token === st.writeToken) pumpWrites();
        else pumpWrites();
      };
      try {
        st.term.write(text, done);
      } catch (_) {
        done();
      }
      return;
    }
  }

  function pushHiddenChunk(bytes, which) {
    if (!bytes || !bytes.length) return;
    st.hiddenChunks.push({ bytes: bytes, which: which });
    st.hiddenBytes += bytes.length;
    while (st.hiddenBytes > HIDDEN_TAIL_MAX_BYTES && st.hiddenChunks.length > 1) {
      const drop = st.hiddenChunks.shift();
      st.hiddenBytes -= drop.bytes.length;
    }
    if (st.hiddenBytes > HIDDEN_TAIL_MAX_BYTES && st.hiddenChunks.length === 1) {
      const only = st.hiddenChunks[0];
      const cut = only.bytes.length - HIDDEN_TAIL_MAX_BYTES;
      st.hiddenChunks[0] = { bytes: only.bytes.subarray(cut), which: only.which };
      st.hiddenBytes = HIDDEN_TAIL_MAX_BYTES;
    }
  }

  function pushHiddenBytes(payload, which) {
    if (Array.isArray(payload)) {
      for (let i = 0; i < payload.length; i += 1) pushHiddenChunk(payload[i], which);
    } else {
      pushHiddenChunk(payload, which);
    }
  }

  /** 按当前编码流式解码后写入 xterm；无论当前显示哪个页签都持续消费。 */
  function writeDecoded(bytes, which) {
    if (!st.term) return false;
    const n = payloadBytes(bytes);
    if (!n) return false;
    st.writes += 1;
    st.bytes += n;
    if (!st.active) {
      pushHiddenBytes(bytes, which);
      return true;
    }
    st.writeQueue.push({ payload: bytes, which: which });
    pumpWrites();
    return true;
  }

  /** 写入 RX 原始字节（按当前接收编码解码）。 */
  function write(bytes) {
    return writeDecoded(bytes, 'rx');
  }

  /** 写入本机发送回显字节（tx://echo，独立 UTF-8 流式解码器）；本地回显关闭时丢弃。 */
  function writeEcho(bytes) {
    if (!st.localEcho) return false;
    return writeDecoded(bytes, 'echo');
  }

  function setActive(on) {
    st.active = !!on;
    if (st.view) st.view.classList.toggle('hidden', !st.active);
    if (st.active) {
      if (st.hiddenChunks.length > 0) {
        for (let i = 0; i < st.hiddenChunks.length; i += 1) {
          const item = st.hiddenChunks[i];
          st.writeQueue.push({ payload: item.bytes, which: item.which });
        }
        st.hiddenChunks = [];
        st.hiddenBytes = 0;
        pumpWrites();
      }
      fit();
      scheduleFit(0);
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => fit());
      if (st.term && typeof st.term.focus === 'function') {
        try { st.term.focus(); } catch (_) { /* ignore */ }
      }
    } else if (st.term && typeof st.term.blur === 'function') {
      try { st.term.blur(); } catch (_) { /* ignore */ }
    }
  }

  // ---- 复制 / 选区 / 清屏 -----------------------------------------------------

  function selectionText() {
    try {
      return st.term && typeof st.term.getSelection === 'function' ? String(st.term.getSelection() || '') : '';
    } catch (_) {
      return '';
    }
  }

  function selectAll() {
    if (!st.term || typeof st.term.selectAll !== 'function') return false;
    try {
      st.term.selectAll();
      return true;
    } catch (_) {
      return false;
    }
  }

  async function copySelection(text) {
    const selected = text != null ? String(text) : selectionText();
    if (!selected) return false;
    let ok = false;
    try {
      ok = C.ui && typeof C.ui.copyText === 'function' ? await C.ui.copyText(selected) : false;
    } catch (_) {
      ok = false;
    }
    if (ok) {
      C.ui.toast(t('term.copied', { chars: selected.length }), 'ok');
      if (C.store && C.store.addEvent) C.store.addEvent(t('common.copy'), 'copy');
    } else {
      C.ui && C.ui.toast(t('rx.copyFailed'), 'err');
    }
    focusTerm();
    return ok;
  }

  async function pasteText(text) {
    let value = text;
    if (value == null) {
      const ui = C.ui;
      value = ui && typeof ui.readClipboardText === 'function' ? await ui.readClipboardText() : null;
    }
    if (value == null) {
      devLog('TERM paste failed');
      C.ui && C.ui.toast(t('term.pasteFailed'), 'err');
      return false;
    }
    const s = String(value);
    if (!s) return false;
    devLog('TERM paste len=' + s.length);
    try {
      if (st.term && typeof st.term.paste === 'function') {
        st.term.paste(s);
        return true;
      }
    } catch (_) { /* fallback below */ }
    sendInput(s);
    return true;
  }

  function bufferText() {
    try {
      return st.term && st.term.buffer && st.term.buffer.active ? collectBufferText(st.term.buffer.active) : '';
    } catch (_) {
      return '';
    }
  }

  function focusTerm() {
    if (st.term && st.active && typeof st.term.focus === 'function') {
      try { st.term.focus(); } catch (_) { /* ignore */ }
    }
  }

  async function copyAll() {
    if (!st.term) {
      C.ui && C.ui.toast(t('term.unavailable'), 'err');
      return false;
    }
    const text = bufferText();
    if (!text) {
      C.ui && C.ui.toast(t('term.copyEmpty'), 'warn');
      devLog('TERM copy empty');
      focusTerm();
      return false;
    }
    let ok = false;
    try {
      ok = C.ui && typeof C.ui.copyText === 'function' ? await C.ui.copyText(text) : false;
    } catch (_) {
      ok = false;
    }
    if (ok) {
      C.ui.toast(t('term.copied', { chars: text.length }), 'ok');
      if (C.store && C.store.addEvent) C.store.addEvent(t('term.copyAll'), 'copy');
    } else {
      C.ui && C.ui.toast(t('rx.copyFailed'), 'err');
    }
    devLog('TERM copy ok=' + ok + ' chars=' + text.length);
    focusTerm();
    return ok;
  }

  function clear() {
    if (!st.term) return false;
    st.writeQueue = [];
    st.hiddenChunks = [];
    st.hiddenBytes = 0;
    st.writeToken += 1;
    try {
      st.term.reset();
    } catch (_) {
      try { st.term.clear(); } catch (__) { /* ignore */ }
    }
    st.rxDecoder = null;
    st.echoDecoder = null;
    if (C.ui) C.ui.toast(t('term.cleared'), 'ok');
    if (C.store && C.store.addEvent) C.store.addEvent(t('term.cleared'), 'clear');
    const len = st.term && st.term.buffer && st.term.buffer.active ? st.term.buffer.active.length : 0;
    devLog('TERM cleared buffer=' + len);
    focusTerm();
    return true;
  }

  function state() {
    const term = st.term;
    let bufLen = 0;
    let cursorX = 0;
    let cursorY = 0;
    try {
      if (term && term.buffer && term.buffer.active) {
        bufLen = term.buffer.active.length;
        cursorX = term.buffer.active.cursorX;
        cursorY = term.buffer.active.cursorY;
      }
    } catch (_) { /* ignore */ }
    return {
      vendor: typeof window.Terminal === 'function',
      ready: !!term,
      active: st.active,
      cols: term ? term.cols : 0,
      rows: term ? term.rows : 0,
      fontSize: st.fontSize,
      scrollback: SCROLLBACK,
      convertEol: false,
      writes: st.writes,
      bytes: st.bytes,
      writeQueue: st.writeQueue.length,
      hiddenBytes: st.hiddenBytes,
      keysSent: st.keysSent,
      localEcho: st.localEcho,
      encoding: st.encoding,
      keyboard: true,
      bufferLength: bufLen,
      cursorX: cursorX,
      cursorY: cursorY,
      fitCount: st.fitCount,
      fallback: !term && st.inited,
    };
  }

  function onTerminalContextMenu(e) {
    if (!st.term) return;
    const ui = C.ui;
    if (!ui || typeof ui.openContextMenu !== 'function') return;
    if (e && typeof e.preventDefault === 'function') e.preventDefault();
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    const selected = selectionText();
    ui.openContextMenu({
      id: 'menu-term-ctx',
      ariaLabel: t('term.actions'),
      x: e ? e.clientX : 0,
      y: e ? e.clientY : 0,
      items: [
        { labelKey: 'common.copy', disabled: !selected, action: function () { return copySelection(selected); } },
        { labelKey: 'common.selectAll', action: function () { selectAll(); } },
        { labelKey: 'common.paste', action: function () { return pasteText(); } },
        { labelKey: 'common.clear', action: function () { clear(); } },
      ],
    });
  }

  /** 初始化（main.js boot 时调用一次；必须在订阅 rx://batch 之前调用以持续消费数据）。 */
  function init() {
    if (st.inited) return true;
    if (typeof document === 'undefined') return false;
    st.host = document.getElementById('term-host');
    st.view = document.getElementById('term-view');
    st.inited = true;
    if (!st.host) return false;
    st.term = createTerminal();
    if (!st.term) {
      // 仅在 vendor 异常缺失时显示明确提示，不伪装成可用终端
      st.host.textContent = t('term.unavailable');
      devLog('TERM unavailable');
      return false;
    }
    if (typeof ResizeObserver !== 'undefined') {
      st.ro = new ResizeObserver(() => { scheduleFit(40); });
      st.ro.observe(st.host);
    }
    window.addEventListener('resize', () => scheduleFit(40));
    if (st.view && typeof st.view.addEventListener === 'function') {
      st.view.addEventListener('contextmenu', onTerminalContextMenu, true);
    }
    return true;
  }

  C.terminal = {
    DEFAULT_FONT_SIZE,
    MIN_FONT_SIZE,
    MAX_FONT_SIZE,
    SCROLLBACK,
    FONT_FAMILY,
    init,
    apply,
    write,
    writeEcho,
    setActive,
    fit,
    copyAll,
    copySelection,
    pasteText,
    selectionText,
    selectAll,
    clear,
    state,
    bufferText,
    readTheme,
    concatBytes,
    normalizeEncoding,
    createByteDecoder,
    encodeInput,
    collectBufferText,
    computeDims,
  };
})();
