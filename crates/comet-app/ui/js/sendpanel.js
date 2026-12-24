/* sendpanel：发送区（G3/G4）——文本/HEX、新行、校验（Sum8/CRC16/CRC32 + 参数弹窗）、
 * 循环发送（高精度调度/取消/状态栏胶囊）、文件发送进度模态、历史（≤50 可配）、HEX 预览、折叠。
 *
 * 归属：send 模块。只渲染 #send-panel 内部，并自建 #dlg-hexpreview / #dlg-checksum / #dlg-filesend
 * 追加到 #modal-layer。对外：window.Comet.sendpanel = { init, send, focusEditor, openChecksumParams }。
 * 依赖（Lead）：Comet.app.{updateConfig,isOpen,sendBytes}、Comet.store、Comet.ui.{toast,reportError,
 *   registerModal,openModal,closeModal,confirm,copyText}、Comet.i18n、Comet.sendutil、Comet.format。
 */
(function () {
  'use strict';

  const NEWLINES = ['none', 'lf', 'crlf', 'cr'];
  const CHECKSUMS = ['none', 'sum8', 'crc16', 'crc32'];
  const TAIL_KEYS = { none: 'endsNone', lf: 'endsLf', crlf: 'endsCrlf', cr: 'endsCr' };
  const HISTORY_MAX = 50;

  let root = null;
  let els = {};
  let modalEl = null;
  let modalRegistered = false;
  let initialized = false;
  let sending = false;
  let previewHex = '';

  // 文本 / 文件双草稿（不持久化；input-kind 独立于 config.send.mode）
  let kind = 'text';
  let enterToSend = false; // 顶栏快捷键提示点击切换：false=Ctrl+Enter，true=Enter
  let textDraft = '';
  let filePath = '';
  let fileInfo = null;
  let statToken = 0;
  let fileStarting = false;
  let filePaused = false;
  let loopRunning = false;
  let fileRunToken = 0;

  // G4：校验参数弹窗 / 循环 / 文件发送
  let csModalEl = null;
  let csModalRegistered = false;
  let csDraft = null;
  let fileModalEl = null;
  let fileModalRegistered = false;
  let activeLoopId = null;
  let loopStopRequested = false;
  let activeLoopSpec = null; // { id, b64, interval, count, preview, sent } 用于参数重开端口后恢复循环
  let pendingLoopRestart = null; // 重开端口前暂存的循环参数
  let loopRestartInFlight = false;
  let loopRestartToken = 0;
  let lastLoopCount = '0'; // 循环次数最近一次合法值；空/非法输入在失焦或回车时恢复为此值
  let fileDoneHandled = false;
  let fileCancelRequested = false;
  let fileCloseTimer = 0;

  // ---- 基础访问器（全部对 Lead 运行时做防御式访问） -------------------------

  function comet() {
    return window.Comet || {};
  }

  function getUtil() {
    const u = comet().sendutil;
    if (u && typeof u.buildManualPayload === 'function') return u;
    return {
      parseHexBytes: function () {
        return { ok: true, bytes: new Uint8Array(0), count: 0 };
      },
      newlineBytes: function () {
        return new Uint8Array(0);
      },
      buildManualPayload: function () {
        return { ok: false, errorCode: 'ERR_INTERNAL', error: 'ERR_INTERNAL' };
      },
      formatHexPreview: function () {
        return '';
      },
    };
  }

  function store() {
    return comet().store || null;
  }

  function state() {
    const s = store();
    return (s && s.state) || {};
  }

  function config() {
    return state().config || {};
  }

  function sendConfig() {
    return config().send || {};
  }

  function t(key, vars) {
    const i18n = comet().i18n;
    if (i18n && typeof i18n.t === 'function') return i18n.t(key, vars);
    return key;
  }

  function fmtBytes(n) {
    const f = comet().format;
    const v = Number(n) || 0;
    if (f && typeof f.formatBytes === 'function') return f.formatBytes(v);
    return v + ' B';
  }

  function toB64(bytes) {
    const f = comet().format;
    if (f && typeof f.bytesToB64 === 'function') return f.bytesToB64(bytes);
    let s = '';
    for (let i = 0; i < bytes.length; i += 1) s += String.fromCharCode(bytes[i]);
    return btoa(s);
  }

  function historyMax() {
    const n = Number(sendConfig().history_limit);
    if (Number.isFinite(n) && n >= 1) return Math.min(HISTORY_MAX, Math.max(1, Math.round(n)));
    return HISTORY_MAX;
  }

  function devLog(line) {
    const dv = comet().dev;
    if (dv && dv.debug && typeof dv.log === 'function') {
      try { dv.log(line); } catch (_) { /* ignore */ }
    }
  }

  function logModalRects(tag) {
    const dv = comet().dev;
    if (dv && dv.debug && typeof dv.rects === 'function') {
      setTimeout(function () {
        try { dv.rects(tag); } catch (_) { /* ignore */ }
      }, 120);
    }
  }

  function toast(msg, kind) {
    const ui = comet().ui;
    if (ui && typeof ui.toast === 'function') {
      try {
        ui.toast(msg, kind || 'ok');
      } catch (_) {
        /* ignore */
      }
    }
  }

  function reportError(err, prefix) {
    const ui = comet().ui;
    if (ui && typeof ui.reportError === 'function') {
      try {
        ui.reportError(err, prefix);
        return;
      } catch (_) {
        /* fallthrough */
      }
    }
    toast((prefix ? prefix + ' · ' : '') + ((err && err.code) || 'ERR_INTERNAL'), 'err');
  }

  function updateConfig(mutator) {
    const c = comet();
    if (c.app && typeof c.app.updateConfig === 'function') {
      return c.app.updateConfig(mutator);
    }
    // 兜底：直接走 store（正常运行时不会走到；Lead 的 app.updateConfig 始终存在）。
    const st = store();
    if (st && st.state && st.state.config) {
      let next = null;
      try {
        next = JSON.parse(JSON.stringify(st.state.config));
      } catch (_) {
        next = Object.assign({}, st.state.config);
      }
      mutator(next);
      if (typeof st.setConfig === 'function') st.setConfig(next);
      return next;
    }
    return null;
  }

  function isOpen() {
    const c = comet();
    if (c.app && typeof c.app.isOpen === 'function') {
      try {
        return !!c.app.isOpen();
      } catch (_) {
        /* fallthrough */
      }
    }
    const conn = state().conn || {};
    return conn.state === 'open';
  }

  function normalizeMode(v) {
    return String(v == null ? '' : v).trim().toLowerCase() === 'hex' ? 'hex' : 'text';
  }

  function normalizeNewline(v) {
    const k = String(v == null ? '' : v).trim().toLowerCase();
    return NEWLINES.indexOf(k) >= 0 ? k : 'crlf';
  }

  function normalizeChecksum(v) {
    const k = String(v == null ? '' : v).trim().toLowerCase();
    return CHECKSUMS.indexOf(k) >= 0 ? k : 'none';
  }

  // ---- 静态结构 -------------------------------------------------------------

  function template() {
    return [
      '<div class="send-top">',
      '  <div class="seg" id="send-mode-seg" role="group" data-i18n-aria="send.mode">',
      '    <button type="button" data-mode="text" class="active" data-i18n="send.modeText" aria-pressed="true"></button>',
      '    <button type="button" data-mode="hex" data-i18n="send.modeHex" aria-pressed="false"></button>',
      '  </div>',
      '  <div class="field send-field">',
      '    <span class="lbl" data-i18n="send.newline"></span>',
      '    <select id="newline-select" class="send-select" data-i18n-aria="send.newline">',
      '      <option value="none" data-i18n="send.newlineNone"></option>',
      '      <option value="lf" data-i18n="send.newlineLf"></option>',
      '      <option value="crlf" data-i18n="send.newlineCrlf"></option>',
      '      <option value="cr" data-i18n="send.newlineCr"></option>',
      '    </select>',
      '  </div>',
      '  <div class="field send-field">',
      '    <span class="lbl" data-i18n="send.checksum"></span>',
      '    <select id="checksum-select" class="send-select" data-i18n-aria="send.checksum">',
      '      <option value="none" data-i18n="send.checksumNone"></option>',
      '      <option value="sum8" data-i18n="send.checksumSum8"></option>',
      '      <option value="crc16" data-i18n="send.checksumCrc16"></option>',
      '      <option value="crc32" data-i18n="send.checksumCrc32"></option>',
      '    </select>',
      '    <button type="button" class="ibtn send-ibtn" id="btn-checksum-params" data-i18n-aria="send.checksumParams" data-i18n-title="send.checksumParams">',
      '      <svg class="icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><use href="#i-gear"/></svg>',
      '    </button>',
      '  </div>',
      '  <div class="sep send-sep"></div>',
      '  <div class="field send-field">',
      '    <span class="lbl" data-i18n="send.loop"></span>',
      '    <div class="mini-field send-mini">',
      '      <input id="loop-interval" type="text" value="1000" inputmode="numeric" autocomplete="off" data-i18n-aria="send.loop">',
      '      <span>ms</span>',
      '    </div>',
      '  </div>',
      '  <div class="field send-field">',
      '    <span class="lbl" data-i18n="send.count"></span>',
      '    <div class="mini-field send-mini" id="loop-count-wrap" data-i18n-title="send.loopCountTitle">',
      '      <input id="loop-count" type="text" value="0" autocomplete="off" data-i18n-aria="send.count" data-i18n-title="send.loopCountTitle">',
      '    </div>',
      '  </div>',
      '  <button type="button" class="btn sm send-btn-loop" id="btn-loop">',
      '    <svg class="icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><use id="loop-btn-icon" href="#i-play"/></svg>',
      '    <span id="loop-btn-text"></span>',
      '  </button>',
      '  <div class="spacer"></div>',
      '  <div class="menu-wrap send-history-wrap">',
      '    <button type="button" class="btn sm ghost send-top-btn" id="btn-history" aria-haspopup="menu" aria-expanded="false" aria-controls="menu-history" data-i18n-aria="send.history">',
      '      <svg class="icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><use href="#i-clock"/></svg>',
      '      <span data-i18n="send.history"></span>',
      '    </button>',
      '    <div class="menu send-history-menu hidden" id="menu-history" role="menu" data-i18n-aria="send.history">',
      '      <div class="send-history-list" id="history-list"></div>',
      '      <div class="send-history-foot">',
      '        <button type="button" class="send-history-clear" id="btn-clear-history" data-clear-history data-i18n="send.historyClear"></button>',
      '      </div>',
      '    </div>',
      '  </div>',
      '  <button type="button" class="hint send-kbd-hint" id="send-kbd-hint" data-i18n-title="send.shortcutToggleTitle" data-i18n-aria="send.shortcutToggleTitle"><span class="kbd" id="send-kbd-ctrl">Ctrl</span><span id="send-kbd-plus">+</span><span class="kbd">Enter</span><span data-i18n="send.toSend"></span></button>',
      '  <button type="button" class="ibtn send-ibtn" id="btn-send-collapse" aria-expanded="true" aria-controls="send-main" data-i18n-aria="send.collapse">',
      '    <svg class="icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><use id="send-collapse-icon" href="#i-chev-down"/></svg>',
      '  </button>',
      '</div>',
      '<div class="send-main" id="send-main">',
      '  <div class="send-layout">',
      '    <div class="seg send-kind-seg" id="send-kind-seg" role="group" data-i18n-aria="send.kindGroup">',
      '      <button type="button" id="btn-kind-text" data-kind="text" class="active" aria-pressed="true" data-i18n-title="send.kindTextMode" data-i18n-aria="send.kindTextMode">',
      '        <svg class="icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><use href="#i-text"/></svg>',
      '      </button>',
      '      <button type="button" id="btn-kind-file" data-kind="file" aria-pressed="false" data-i18n-title="send.kindFileMode" data-i18n-aria="send.kindFileMode">',
      '        <svg class="icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><use href="#i-file"/></svg>',
      '      </button>',
      '    </div>',
      '    <div class="editor-wrap" id="editor-wrap">',
      '      <textarea id="send-text" spellcheck="false" autocomplete="off" autocapitalize="off" wrap="soft"></textarea>',
      '      <div class="editor-error hidden" id="editor-error" role="alert"></div>',
      '      <div class="editor-meta"><span id="editor-meta"></span><span id="editor-tail"></span></div>',
      '    </div>',
      '    <div class="send-actions">',
      '      <button type="button" class="btn ghost send-icon-btn" id="btn-clear-editor">',
      '        <svg class="icon" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><use href="#i-eraser"/></svg>',
      '      </button>',
      '      <button type="button" class="btn ghost send-icon-btn" id="btn-hex-preview" data-i18n-aria="send.hexPreview">',
      '        <svg class="icon" viewBox="0 0 16 16" width="15" height="15" aria-hidden="true"><use href="#i-preview"/></svg>',
      '      </button>',
      '      <button type="button" class="btn send-pick-file hidden" id="btn-pick-file" data-i18n-aria="send.chooseFile">',
      '        <svg class="icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><use href="#i-folder-open"/></svg>',
      '        <span data-i18n="send.chooseFile"></span>',
      '      </button>',
      '      <button type="button" class="btn primary btn-send" id="btn-send" disabled></button>',
      '    </div>',
      '  </div>',
      '</div>',
    ].join('\n');
  }

  function modalTemplate() {
    return [
      '<div class="modal-head">',
      '  <span class="grow" id="hexpreview-title" data-i18n="send.hexPreviewTitle"></span>',
      '  <button type="button" class="ibtn" id="hexpreview-close" data-close-modal data-i18n-aria="common.close" data-i18n-title="common.close">',
      '    <svg class="icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><use href="#i-close"/></svg>',
      '  </button>',
      '</div>',
      '<div class="modal-body send-hexpreview-body">',
      '  <p class="send-hexpreview-hint" data-i18n="send.hexPreviewHint"></p>',
      '  <pre class="send-hexpreview-pre" id="hexpreview-content" tabindex="0"></pre>',
      '</div>',
      '<div class="modal-foot">',
      '  <button type="button" class="btn primary" id="btn-hexpreview-copy">',
      '    <svg class="icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><use href="#i-copy"/></svg>',
      '    <span data-i18n="common.copy"></span>',
      '  </button>',
      '  <button type="button" class="btn" id="btn-hexpreview-close" data-close-modal data-i18n="common.close"></button>',
      '</div>',
    ].join('\n');
  }

  function checksumModalTemplate() {
    return [
      '<div class="modal-head">',
      '  <span class="grow" data-i18n="send.checksumParams"></span>',
      '  <button type="button" class="ibtn" id="checksum-close" data-close-modal data-i18n-aria="common.close" data-i18n-title="common.close">',
      '    <svg class="icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><use href="#i-close"/></svg>',
      '  </button>',
      '</div>',
      '<div class="modal-body send-cs-body">',
      '  <div class="form-row"><span class="form-label" data-i18n="send.csAlgorithm"></span><span class="form-ctl"><select id="cs-algorithm" class="select set-sel">',
      '    <option value="none" data-i18n="send.checksumNone"></option><option value="sum8" data-i18n="send.checksumSum8"></option><option value="crc16" data-i18n="send.checksumCrc16"></option><option value="crc32" data-i18n="send.checksumCrc32"></option>',
      '  </select></span></div>',
      '  <div class="form-row" id="cs-row-poly"><span class="form-label" data-i18n="send.csPoly"></span><span class="form-ctl"><input id="cs-poly" class="ipt num mono" type="text" autocomplete="off" spellcheck="false"></span></div>',
      '  <div class="form-row" id="cs-row-init"><span class="form-label" data-i18n="send.csInit"></span><span class="form-ctl"><input id="cs-init" class="ipt num mono" type="text" autocomplete="off" spellcheck="false"></span></div>',
      '  <div class="form-row" id="cs-row-xorout"><span class="form-label" data-i18n="send.csXorout"></span><span class="form-ctl"><input id="cs-xorout" class="ipt num mono" type="text" autocomplete="off" spellcheck="false"></span></div>',
      '  <div class="form-row" id="cs-row-refin"><span class="form-label" data-i18n="send.csRefin"></span><span class="form-ctl"><label class="chk"><input type="checkbox" class="chk-input" id="cs-refin"><span class="box"></span></label></span></div>',
      '  <div class="form-row" id="cs-row-refout"><span class="form-label" data-i18n="send.csRefout"></span><span class="form-ctl"><label class="chk"><input type="checkbox" class="chk-input" id="cs-refout"><span class="box"></span></label></span></div>',
      '  <div class="form-row" id="cs-row-order"><span class="form-label" data-i18n="send.csByteOrder"></span><span class="form-ctl"><select id="cs-order" class="select set-sel">',
      '    <option value="little" data-i18n="set.littleEndian"></option><option value="big" data-i18n="set.bigEndian"></option>',
      '  </select></span></div>',
      '  <div class="send-cs-preview" id="cs-preview"></div>',
      '  <div class="send-cs-error hidden" id="cs-error" role="alert"></div>',
      '</div>',
      '<div class="modal-foot">',
      '  <button type="button" class="btn" id="cs-cancel" data-close-modal data-i18n="common.cancel"></button>',
      '  <button type="button" class="btn primary" id="cs-save" data-i18n="send.csApply"></button>',
      '</div>',
    ].join('\n');
  }

  function fileModalTemplate() {
    return [
      '<div class="modal-head">',
      '  <span class="grow" id="filesend-title" data-i18n="send.fileTitle"></span>',
      '  <button type="button" class="ibtn" id="filesend-close" data-i18n-aria="common.close" data-i18n-title="common.close">',
      '    <svg class="icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><use href="#i-close"/></svg>',
      '  </button>',
      '</div>',
      '<div class="modal-body send-file-body">',
      '  <table class="tbl">',
      '    <tr><td data-i18n="send.fileName"></td><td class="mono-cell" id="filesend-name">—</td></tr>',
      '    <tr><td data-i18n="send.filePath"></td><td class="mono-cell" id="filesend-path">—</td></tr>',
      '    <tr><td data-i18n="send.fileSize"></td><td class="mono-cell" id="filesend-size">—</td></tr>',
      '    <tr><td data-i18n="send.fileMode"></td><td data-i18n="send.fileRawMode"></td></tr>',
      '  </table>',
      '  <div class="send-file-progress">',
      '    <progress id="filesend-bar" value="0" max="100"></progress>',
      '    <div class="prog-meta"><span><b id="filesend-sent">0 B</b> / <span id="filesend-total">0 B</span></span><span id="filesend-speed">—</span></div>',
      '  </div>',
      '  <div class="note" data-i18n="send.fileNote"></div>',
      '  <div class="send-cs-error hidden" id="filesend-error" role="alert"></div>',
      '</div>',
      '<div class="modal-foot">',
      '  <button type="button" class="btn hidden" id="filesend-pause" data-i18n="send.filePause"></button>',
      '  <button type="button" class="btn" id="filesend-cancel" data-i18n="common.cancel"></button>',
      '</div>',
    ].join('\n');
  }

  // ---- i18n ----------------------------------------------------------------

  function applyI18n() {
    const i18n = comet().i18n;
    if (!i18n || typeof i18n.apply !== 'function') return;
    if (root) i18n.apply(root);
    if (modalEl) i18n.apply(modalEl);
    if (csModalEl) i18n.apply(csModalEl);
    if (fileModalEl) i18n.apply(fileModalEl);
  }

  // ---- 渲染：模式 / 新行 / 校验 / 折叠 / 文本文件模式 -------------------------

  function baseName(p) {
    const s = String(p == null ? '' : p);
    const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
    return i >= 0 ? s.slice(i + 1) : s;
  }

  function isFileActive() {
    const f = state().fileSend;
    return !!(f && f.active);
  }

  function isBusy() {
    return sending || fileStarting || isFileActive();
  }

  function renderMode() {
    if (!els.modeSeg) return;
    const mode = normalizeMode(sendConfig().mode);
    els.modeSeg.querySelectorAll('button[data-mode]').forEach(function (b) {
      const on = b.dataset.mode === mode;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function renderNewline() {
    const nl = normalizeNewline(sendConfig().newline);
    if (els.newlineSelect && els.newlineSelect.value !== nl) els.newlineSelect.value = nl;
  }

  function renderChecksum() {
    const cs = normalizeChecksum(sendConfig().append_checksum);
    if (els.checksumSelect && els.checksumSelect.value !== cs) els.checksumSelect.value = cs;
  }

  function syncActiveLoop() {
    const loops = Array.isArray(state().loops) ? state().loops : [];
    let active = null;
    if (activeLoopId != null) {
      active = loops.find(function (l) { return String(l.id) === String(activeLoopId); }) || null;
      if (!active) {
        const wasStop = loopStopRequested;
        activeLoopId = null;
        loopStopRequested = false;
        activeLoopSpec = null;
        if (wasStop) toast(t('send.loopStopped'), 'warn');
        else if (isOpen()) toast(t('send.loopDone'), 'ok');
      } else if (activeLoopSpec && String(activeLoopSpec.id) === String(activeLoopId)) {
        activeLoopSpec.sent = Number(active.sent) || 0;
      }
    }
    loopRunning = !!active || !!pendingLoopRestart || loopRestartInFlight;
  }

  /** 端口因串口参数变化即将重开前：保存活动循环，旧会话循环会随端口关闭结束。 */
  function onPortReopenStart() {
    if (!initialized || activeLoopId == null || !activeLoopSpec) return;
    const sent = Number(activeLoopSpec.sent) || 0;
    let remaining = activeLoopSpec.count;
    if (remaining != null) remaining = Math.max(0, Number(remaining) - sent);
    if (remaining == null || remaining > 0) {
      pendingLoopRestart = {
        b64: activeLoopSpec.b64,
        interval: activeLoopSpec.interval,
        count: remaining,
        preview: activeLoopSpec.preview,
      };
    } else {
      pendingLoopRestart = null;
    }
    activeLoopSpec = null;
    activeLoopId = null;
    loopStopRequested = false;
    const st = store();
    if (st && typeof st.setLoops === 'function') st.setLoops([]);
    renderLoopState();
  }

  /** 参数变更导致端口重开成功后：自动在新会话恢复原循环发送。 */
  function resumeLoopAfterReopen() {
    if (!initialized) return;
    if (!pendingLoopRestart) {
      renderLoopState();
      return;
    }
    const spec = pendingLoopRestart;
    pendingLoopRestart = null;
    const ipc = comet().ipc;
    if (!isOpen() || (spec.count != null && spec.count <= 0) || !ipc || typeof ipc.loopStart !== 'function') {
      renderLoopState();
      return;
    }
    const token = ++loopRestartToken;
    loopRestartInFlight = true;
    renderLoopState();
    Promise.resolve()
      .then(function () { return ipc.loopStart(spec.b64, spec.interval, spec.count); })
      .then(function (started) {
        if (token !== loopRestartToken) {
          if (started && started.id != null && ipc && typeof ipc.loopCancel === 'function') {
            Promise.resolve(ipc.loopCancel(started.id)).catch(function () {});
          }
          return;
        }
        if (!started || started.id == null) throw { code: 'ERR_INTERNAL', context: 'loop_start' };
        const preview = spec.preview;
        const st = store();
        if (st && typeof st.setLoops === 'function') st.setLoops([]);
        if (st && typeof st.upsertLoop === 'function') {
          st.upsertLoop({
            id: started.id,
            interval_ms: spec.interval,
            count: spec.count,
            sent: 0,
            skipped: 0,
            active: true,
            preview: preview,
          });
        }
        activeLoopId = started.id;
        loopStopRequested = false;
        activeLoopSpec = {
          id: started.id,
          b64: spec.b64,
          interval: spec.interval,
          count: spec.count,
          preview: preview,
          sent: 0,
        };
        loopRestartInFlight = false;
        renderLoopState();
      })
      .catch(function (err) {
        if (token !== loopRestartToken) return;
        loopRestartInFlight = false;
        activeLoopId = null;
        activeLoopSpec = null;
        renderLoopState();
        reportError(err, t('send.loopFailed'));
      });
  }

  function cancelLoopRestart() {
    if (!pendingLoopRestart && !loopRestartInFlight) return;
    loopRestartToken += 1;
    pendingLoopRestart = null;
    loopRestartInFlight = false;
    if (activeLoopId == null) loopRunning = false;
    renderLoopState();
  }

  /** G4：循环/文件按钮与状态；循环任务来自 store.state.loops（loop://tick 驱动）。 */
  function renderLoopState() {
    syncActiveLoop();
    const running = loopRunning;
    if (els.btnLoop) els.btnLoop.classList.toggle('is-running', running);
    if (els.loopIcon) els.loopIcon.setAttribute('href', running ? '#i-stop' : '#i-play');
    if (els.loopText) els.loopText.textContent = t(running ? 'send.stop' : 'send.start');
    renderControls();
  }

  function setDisabled(el, dis, baseTitle, offTitle) {
    if (!el) return;
    el.disabled = !!dis;
    if (dis) {
      const label = offTitle || baseTitle;
      if (label) el.title = label;
      else el.removeAttribute('title');
    } else if (baseTitle) {
      el.title = baseTitle;
    } else {
      el.removeAttribute('title');
    }
  }

  function renderControls() {
    if (!els.btnSend) return;
    const isFile = kind === 'file';
    const closed = !isOpen();
    const busy = isBusy();
    const running = loopRunning;
    const textOff = closed || busy || isFile;
    const offTitle = isFile ? t('send.disabledInFile') : t('send.needOpen');

    if (root) {
      root.querySelectorAll('#send-kind-seg button[data-kind]').forEach(function (b) {
        b.disabled = busy;
      });
    }
    if (els.modeSeg) {
      els.modeSeg.querySelectorAll('button[data-mode]').forEach(function (b) {
        b.disabled = textOff;
        if (textOff) b.title = offTitle;
        else b.removeAttribute('title');
      });
    }
    setDisabled(els.newlineSelect, textOff, '', offTitle);
    setDisabled(els.checksumSelect, textOff, '', offTitle);
    setDisabled(els.btnChecksumParams, textOff, t('send.checksumParams'), offTitle);
    setDisabled(els.loopInterval, textOff || running, '', offTitle);
    setDisabled(els.loopCount, textOff || running, t('send.loopCountTitle'), t('send.loopCountTitle'));
    setDisabled(els.btnLoop, !running && textOff, running ? t('send.loopStopTitle') : t('send.loopStartTitle'), offTitle);
    setDisabled(els.btnHistory, closed || busy || isFile, t('send.history'), offTitle);
    setDisabled(els.btnPickFile, busy, t('send.chooseFileTitle'), t('send.fileBusy'));
    setDisabled(els.btnClearEditor, busy, t(isFile ? 'send.clearPath' : 'send.clearInput'), t('send.fileBusy'));
    setDisabled(els.btnHexPreview, busy, t('send.hexPreview'), t('send.fileBusy'));

    els.btnSend.disabled = closed || busy;
    els.btnSend.textContent = busy ? t('send.sending') : (isFile ? t('send.sendFile') : t('send.send'));
    if (closed) els.btnSend.title = t('send.needOpen');
    else if (busy) els.btnSend.title = t('send.fileBusy');
    else if (isFile) els.btnSend.title = t('send.sendFile');
    else els.btnSend.title = t('send.send');
    els.btnSend.classList.toggle('is-sending', busy);
    els.btnSend.setAttribute('aria-busy', busy ? 'true' : 'false');
  }

  function renderCollapse() {
    if (!els.btnCollapse) return;
    const collapsed = !!(config().ui && config().ui.send_collapsed);
    els.btnCollapse.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    els.btnCollapse.title = t(collapsed ? 'send.expand' : 'send.collapseTip');
    els.btnCollapse.setAttribute('aria-label', t('send.collapse'));
    if (els.collapseIcon) {
      const href = collapsed ? '#i-chev-right' : '#i-chev-down';
      if (els.collapseIcon.getAttribute('href') !== href) els.collapseIcon.setAttribute('href', href);
    }
  }

  function renderConnState() {
    renderLoopState();
  }

  // ---- 编辑器：元信息 / 尾部提示 / HEX 实时校验（仅右下角文字标红） ----------

  function clearEditorError() {
    if (els.editorError) {
      els.editorError.textContent = '';
      els.editorError.classList.add('hidden');
    }
    if (els.editorWrap) els.editorWrap.classList.remove('has-error');
    if (els.sendText) els.sendText.removeAttribute('aria-invalid');
  }

  function renderEditor() {
    if (!els.editorMeta) return;
    const isFile = kind === 'file';
    clearEditorError();
    if (isFile) {
      const info = fileInfo;
      let meta;
      let metaErr = false;
      if (!filePath) {
        meta = t('send.metaFileEmpty');
      } else if (info && info.valid === false) {
        meta = t('send.metaFileInvalid');
        metaErr = true;
      } else {
        meta = t('send.metaFileReady', {
          name: (info && info.name) || baseName(filePath),
          size: fmtBytes((info && info.size) || 0),
        });
      }
      els.editorMeta.textContent = meta;
      els.editorMeta.classList.toggle('is-error', metaErr);
      return;
    }
    els.editorMeta.classList.remove('is-error');
    const value = els.sendText ? els.sendText.value : textDraft;
    const nl = normalizeNewline(sendConfig().newline);
    const tail = t('send.' + (TAIL_KEYS[nl] || 'endsCrlf'));
    if (normalizeMode(sendConfig().mode) === 'hex') {
      const parsed = getUtil().parseHexBytes(value) || {};
      if (value.trim().length > 0 && !parsed.ok) {
        els.editorMeta.textContent = t('send.metaHexInvalid', {
          index: parsed.index != null ? parsed.index : 1,
          token: parsed.token != null ? String(parsed.token) : '',
        });
        els.editorMeta.classList.add('is-error');
        return;
      }
      els.editorMeta.textContent = t('send.metaHex', { n: parsed.ok ? parsed.count : 0 }) + ' · ' + tail;
      return;
    }
    els.editorMeta.textContent = t('send.metaText', { n: value.length }) + ' · ' + tail;
  }

  function renderKindUI() {
    if (!root || !els.sendText) return;
    const isFile = kind === 'file';
    root.dataset.kind = kind;
    const appEl = document.getElementById('app');
    if (appEl) appEl.dataset.kind = kind;
    if (els.kindSeg) {
      els.kindSeg.querySelectorAll('button[data-kind]').forEach(function (b) {
        const on = b.dataset.kind === kind;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }
    if (els.btnHexPreview) els.btnHexPreview.classList.toggle('hidden', isFile);
    if (els.btnPickFile) els.btnPickFile.classList.toggle('hidden', !isFile);
    els.sendText.readOnly = false;
    const ph = t(isFile ? 'send.filePlaceholder' : (enterToSend ? 'send.placeholderEnter' : 'send.placeholder'));
    els.sendText.placeholder = ph;
    els.sendText.setAttribute('aria-label', ph);
    const val = isFile ? filePath : textDraft;
    if (els.sendText.value !== val) els.sendText.value = val;
    if (els.btnClearEditor) {
      const clearLabel = t(isFile ? 'send.clearPath' : 'send.clearInput');
      els.btnClearEditor.title = clearLabel;
      els.btnClearEditor.setAttribute('aria-label', clearLabel);
    }
    if (els.kbdHint) {
      els.kbdHint.classList.toggle('is-off', isFile);
      els.kbdHint.classList.toggle('is-enter', enterToSend);
      els.kbdHint.setAttribute('aria-pressed', enterToSend ? 'true' : 'false');
    }
    renderCollapse();
    renderMode();
    renderEditor();
    renderControls();
  }

  // ---- 文件信息实时解析 ------------------------------------------------------

  function normalizeFileStat(res, path) {
    const r = res || {};
    const exists = r.exists === true;
    return {
      path: typeof r.path === 'string' && r.path ? r.path : path,
      name: r.name || baseName(path) || path,
      size: Number(r.size) || 0,
      exists: exists,
      valid: exists,
    };
  }

  function refreshFileInfo(path) {
    const ipc = comet().ipc;
    const token = ++statToken;
    const p = String(path == null ? '' : path);
    if (!p) {
      fileInfo = null;
      renderEditor();
      return;
    }
    if (!ipc || typeof ipc.statFile !== 'function') {
      return;
    }
    Promise.resolve()
      .then(function () { return ipc.statFile(p); })
      .then(function (res) {
        if (token !== statToken || kind !== 'file' || filePath !== p) return;
        fileInfo = normalizeFileStat(res, p);
        renderEditor();
      })
      .catch(function (err) {
        if (token !== statToken || kind !== 'file' || filePath !== p) return;
        fileInfo = { path: p, name: baseName(p) || p, size: 0, exists: false, valid: false };
        renderEditor();
        devLog('STAT file failed ' + ((err && err.code) || err));
      });
  }

  function onTextInput() {
    if (!els.sendText) return;
    if (kind === 'file') {
      filePath = els.sendText.value;
      fileInfo = null;
      clearEditorError();
      renderEditor();
      refreshFileInfo(filePath);
      return;
    }
    textDraft = els.sendText.value;
    clearEditorError();
    renderEditor();
  }

  function onClearClick() {
    if (isBusy()) return;
    if (kind === 'file') {
      filePath = '';
      fileInfo = null;
      statToken += 1;
      clearEditorError();
      renderKindUI();
      toast(t('send.pathCleared'), 'ok');
      return;
    }
    textDraft = '';
    if (els.sendText) els.sendText.value = '';
    clearEditorError();
    renderEditor();
    focusEditor();
    toast(t('send.editorCleared'), 'ok');
  }

  function setKind(nextKind) {
    if (isBusy()) return;
    if (nextKind !== 'text' && nextKind !== 'file') return;
    if (nextKind === kind) return;
    if (kind === 'text') {
      textDraft = els.sendText ? els.sendText.value : textDraft;
    } else {
      filePath = els.sendText ? els.sendText.value : filePath;
    }
    if (pendingLoopRestart || loopRestartInFlight) cancelLoopRestart();
    if (activeLoopId != null) {
      const ipc = comet().ipc;
      loopStopRequested = true;
      if (ipc && typeof ipc.loopCancel === 'function') {
        const loopId = activeLoopId;
        Promise.resolve()
          .then(function () { return ipc.loopCancel(loopId); })
          .catch(function (err) {
            loopStopRequested = false;
            reportError(err, t('send.loopFailed'));
          });
      }
    }
    kind = nextKind;
    clearEditorError();
    renderKindUI();
    if (kind === 'file' && filePath && (!fileInfo || fileInfo.path !== filePath)) {
      refreshFileInfo(filePath);
    }
  }

  async function chooseFile() {
    if (kind !== 'file') return;
    if (isBusy()) {
      toast(t('send.fileBusy'), 'warn');
      return;
    }
    const ipc = comet().ipc;
    if (!ipc || typeof ipc.chooseOpenFile !== 'function') {
      toast(t('send.fileFailed'), 'err');
      return;
    }
    let pick = null;
    try {
      pick = await ipc.chooseOpenFile();
    } catch (err) {
      reportError(err, t('send.fileFailed'));
      return;
    }
    if (!pick || !pick.path) return;
    filePath = pick.path;
    fileInfo = {
      path: pick.path,
      name: pick.name || baseName(pick.path) || pick.path,
      size: Number(pick.size) || 0,
      exists: true,
      valid: true,
    };
    clearEditorError();
    renderKindUI();
    toast(t('send.fileSelectedToast', { name: fileInfo.name }), 'ok');
    refreshFileInfo(filePath);
  }

  // ---- 历史菜单 -------------------------------------------------------------

  function readHistory() {
    const raw = config().history;
    const out = [];
    if (!Array.isArray(raw)) return out;
    for (let i = 0; i < raw.length && out.length < historyMax(); i += 1) {
      const item = raw[i];
      if (typeof item === 'string' && item.length > 0) out.push(item);
    }
    return out;
  }

  function isHistoryOpen() {
    return !!(els.menuHistory && !els.menuHistory.classList.contains('hidden'));
  }

  function renderHistory() {
    const list = els.historyList;
    if (!list) return;
    const items = readHistory();
    list.textContent = '';
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'send-history-empty';
      empty.textContent = t('send.historyEmpty');
      list.appendChild(empty);
    } else {
      for (let i = 0; i < items.length; i += 1) {
        const text = items[i];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'send-history-item';
        btn.setAttribute('role', 'menuitem');
        btn.dataset.historyIndex = String(i);
        btn.textContent = text;
        btn.title = text.length > 300 ? text.slice(0, 300) + '…' : text;
        list.appendChild(btn);
      }
    }
    if (els.btnClearHistory) els.btnClearHistory.disabled = items.length === 0;
  }

  function positionHistoryMenu() {
    const menu = els.menuHistory;
    const btn = els.btnHistory;
    if (!menu || !btn) return;
    const r = btn.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;
    const GAP = 4;
    const MARGIN = 8;
    const STATUS_H = 26; // 状态栏高度：下方空间不足时向上展开并避开状态栏
    const width = Math.max(240, Math.min(380, vw - 16));
    let left = r.right - width;
    left = Math.max(MARGIN, Math.min(left, vw - width - MARGIN));
    const below = vh - STATUS_H - MARGIN - (r.bottom + GAP);
    const above = r.top - GAP - MARGIN;
    menu.style.position = 'fixed';
    menu.style.left = Math.round(left) + 'px';
    menu.style.right = 'auto';
    menu.style.width = Math.round(width) + 'px';
    if (below >= 180 || below >= above) {
      menu.style.top = Math.round(r.bottom + GAP) + 'px';
      menu.style.bottom = 'auto';
      menu.style.maxHeight = Math.round(Math.max(110, Math.min(360, below))) + 'px';
    } else {
      menu.style.top = 'auto';
      menu.style.bottom = Math.round(vh - r.top + GAP) + 'px';
      menu.style.maxHeight = Math.round(Math.max(110, Math.min(360, above))) + 'px';
    }
  }

  function openHistory() {
    if (isHistoryOpen()) return;
    renderHistory();
    positionHistoryMenu();
    els.menuHistory.classList.remove('hidden');
    els.btnHistory.setAttribute('aria-expanded', 'true');
    positionHistoryMenu(); // 尺寸落定后再校准（滚动条出现时）
  }

  function closeHistory() {
    if (!els.menuHistory) return;
    els.menuHistory.classList.add('hidden');
    if (els.btnHistory) els.btnHistory.setAttribute('aria-expanded', 'false');
  }

  function toggleHistory() {
    if (els.btnHistory && els.btnHistory.disabled) return;
    if (isHistoryOpen()) closeHistory();
    else openHistory();
  }

  function pickHistory(index) {
    const items = readHistory();
    const text = items[index];
    closeHistory();
    if (typeof text !== 'string' || !text.length) return;
    textDraft = text;
    if (kind === 'text' && els.sendText) els.sendText.value = text;
    renderEditor();
    if (kind === 'text') {
      focusEditor();
      try {
        els.sendText.setSelectionRange(text.length, text.length);
      } catch (_) {
        /* ignore */
      }
    }
  }

  function clearHistory() {
    updateConfig(function (cfg) {
      cfg.history = [];
    });
    if (isHistoryOpen()) renderHistory();
    toast(t('send.historyCleared'), 'ok');
  }

  // ---- HEX 预览弹窗 ---------------------------------------------------------

  function ensureModal() {
    if (modalEl && document.body.contains(modalEl)) return;
    modalEl = document.getElementById('dlg-hexpreview');
    if (!modalEl) {
      const layer = document.getElementById('modal-layer') || document.body;
      modalEl = document.createElement('div');
      modalEl.className = 'modal sm hidden';
      modalEl.id = 'dlg-hexpreview';
      modalEl.setAttribute('role', 'dialog');
      modalEl.setAttribute('aria-modal', 'true');
      modalEl.setAttribute('aria-labelledby', 'hexpreview-title');
      modalEl.innerHTML = modalTemplate();
      layer.appendChild(modalEl);
    }
    els.hpPre = modalEl.querySelector('#hexpreview-content');
    els.hpCopy = modalEl.querySelector('#btn-hexpreview-copy');
    els.hpClose = modalEl.querySelector('#hexpreview-close');

    if (els.hpCopy) els.hpCopy.addEventListener('click', copyPreviewHex);
    // data-close-modal 由 ui.js 委托处理；这里再兜底直接监听（幂等），确保关闭可靠。
    modalEl.querySelectorAll('[data-close-modal]').forEach(function (b) {
      b.addEventListener('click', function (e) {
        const ui = comet().ui;
        if (ui && typeof ui.closeModal === 'function') {
          e.preventDefault();
          ui.closeModal();
        } else {
          e.preventDefault();
          closeHexPreview();
        }
      });
    });
    registerHexPreviewModal();
    applyI18n();
  }

  function registerHexPreviewModal() {
    if (modalRegistered) return;
    const ui = comet().ui;
    if (ui && typeof ui.registerModal === 'function' && modalEl) {
      ui.registerModal('hexpreview', { open: openHexPreview, close: closeHexPreview });
      modalRegistered = true;
    }
  }

  function focusPreview() {
    if (!modalEl || modalEl.classList.contains('hidden')) return;
    let target = null;
    if (previewHex && els.hpCopy && !els.hpCopy.disabled) target = els.hpCopy;
    else if (els.hpClose) target = els.hpClose;
    if (target && typeof target.focus === 'function') {
      try {
        target.focus();
      } catch (_) {
        /* ignore */
      }
    }
  }

  function openHexPreview() {
    if (kind === 'file' || isBusy()) return;
    ensureModal();
    if (isHistoryOpen()) closeHistory();
    const value = els.sendText ? els.sendText.value : '';
    let bytes;
    try {
      bytes = new TextEncoder().encode(value);
    } catch (_) {
      bytes = new Uint8Array(0);
    }
    previewHex = getUtil().formatHexPreview(bytes) || '';
    const empty = previewHex.length === 0;
    if (els.hpPre) {
      els.hpPre.textContent = empty ? t('send.hexPreviewEmpty') : previewHex;
      els.hpPre.classList.toggle('is-empty', empty);
    }
    if (els.hpCopy) els.hpCopy.disabled = empty;
    modalEl.classList.remove('hidden');
    applyI18n();
    focusPreview();
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(function () {
        focusPreview();
      });
    }
  }

  function closeHexPreview() {
    if (!modalEl) return;
    modalEl.classList.add('hidden');
    previewHex = '';
    if (els.hpPre) {
      els.hpPre.textContent = '';
      els.hpPre.classList.remove('is-empty');
    }
    if (els.hpCopy) els.hpCopy.disabled = false;
    if (document.activeElement && modalEl.contains(document.activeElement)) {
      try {
        if (els.btnHexPreview) els.btnHexPreview.focus();
      } catch (_) {
        /* ignore */
      }
    }
  }

  async function copyPreviewHex() {
    const text = previewHex;
    if (!text) {
      toast(t('rx.copyEmpty'), 'warn');
      return;
    }
    const ui = comet().ui;
    if (!ui || typeof ui.copyText !== 'function') {
      toast(t('rx.copyFailed'), 'err');
      return;
    }
    let ok = false;
    try {
      ok = await ui.copyText(text);
    } catch (_) {
      ok = false;
    }
    if (ok === true) toast(t('toast.copied'), 'ok');
    else toast(t('rx.copyFailed'), 'err');
  }

  function showHexPreview() {
    if (kind === 'file' || isBusy()) return;
    ensureModal();
    registerHexPreviewModal();
    const ui = comet().ui;
    if (ui && typeof ui.openModal === 'function') {
      try {
        ui.openModal('hexpreview');
        return;
      } catch (err) {
        console.warn('[sendpanel] openModal(hexpreview) failed, fallback:', err);
      }
    }
    openHexPreview();
  }

  // ---- G4：校验参数弹窗 -------------------------------------------------------

  function csDefaults() {
    const u = getUtil();
    if (u && u._checksumDefaults) return u._checksumDefaults;
    return {
      crc16: { poly: 0x1021, init: 0xffff, xorout: 0x0000, refin: false, refout: false },
      crc32: { poly: 0x04c11db7, init: 0xffffffff, xorout: 0xffffffff, refin: true, refout: true },
    };
  }

  function hexPad(v, bits) {
    const width = bits === 16 ? 4 : 8;
    return '0x' + ((Number(v) >>> 0).toString(16).toUpperCase().padStart(width, '0'));
  }

  function parseHexValue(raw, bits) {
    const s = String(raw == null ? '' : raw).trim();
    if (!/^(0x)?[0-9a-f]{1,8}$/i.test(s)) return null;
    const n = parseInt(s.replace(/^0x/i, ''), 16);
    const max = bits === 16 ? 0xffff : 0xffffffff;
    if (!Number.isFinite(n) || n < 0 || n > max) return null;
    return n >>> 0;
  }

  function initCsDraft() {
    const u = getUtil();
    const cfg = typeof u.checksumConfig === 'function' ? u.checksumConfig(sendConfig()) : { algorithm: normalizeChecksum(sendConfig().append_checksum), byteOrder: 'little', crc16: csDefaults().crc16, crc32: csDefaults().crc32 };
    csDraft = {
      algorithm: cfg.algorithm,
      byteOrder: cfg.byteOrder === 'big' ? 'big' : 'little',
      crc16: {
        poly: hexPad(cfg.crc16.poly, 16),
        init: hexPad(cfg.crc16.init, 16),
        xorout: hexPad(cfg.crc16.xorout, 16),
        refin: !!cfg.crc16.refin,
        refout: !!cfg.crc16.refout,
      },
      crc32: {
        poly: hexPad(cfg.crc32.poly, 32),
        init: hexPad(cfg.crc32.init, 32),
        xorout: hexPad(cfg.crc32.xorout, 32),
        refin: !!cfg.crc32.refin,
        refout: !!cfg.crc32.refout,
      },
    };
  }

  function readCsFieldsToDraft() {
    if (!csDraft) return;
    const algo = csDraft.algorithm;
    csDraft.byteOrder = els.csOrder && els.csOrder.value === 'big' ? 'big' : 'little';
    if (algo === 'crc16' || algo === 'crc32') {
      const p = csDraft[algo];
      p.poly = els.csPoly.value;
      p.init = els.csInit.value;
      p.xorout = els.csXorout.value;
      p.refin = !!(els.csRefin && els.csRefin.checked);
      p.refout = !!(els.csRefout && els.csRefout.checked);
    }
  }

  function currentCsParams() {
    const algo = csDraft.algorithm;
    if (algo !== 'crc16' && algo !== 'crc32') return { ok: true, params: null };
    const p = csDraft[algo];
    const bits = algo === 'crc16' ? 16 : 32;
    const poly = parseHexValue(p.poly, bits);
    const init = parseHexValue(p.init, bits);
    const xorout = parseHexValue(p.xorout, bits);
    if (poly == null || init == null || xorout == null) return { ok: false, params: null };
    return { ok: true, params: { poly: poly, init: init, xorout: xorout, refin: !!p.refin, refout: !!p.refout } };
  }

  function buildCsCfg() {
    const d = csDefaults();
    const algo = csDraft.algorithm;
    const cur = currentCsParams();
    if (!cur.ok) return null;
    return {
      algorithm: algo,
      byteOrder: csDraft.byteOrder === 'big' ? 'big' : 'little',
      crc16: algo === 'crc16' ? cur.params : d.crc16,
      crc32: algo === 'crc32' ? cur.params : d.crc32,
    };
  }

  function clearCsInvalid() {
    ['csPoly', 'csInit', 'csXorout'].forEach(function (k) { if (els[k]) els[k].classList.remove('invalid'); });
    if (els.csError) { els.csError.textContent = ''; els.csError.classList.add('hidden'); }
  }

  function renderCsPreview() {
    if (!csDraft || !els.csPreview) return;
    clearCsInvalid();
    const algo = csDraft.algorithm;
    const isCrc = algo === 'crc16' || algo === 'crc32';
    const rows = [els.csRowPoly, els.csRowInit, els.csRowXorout, els.csRowRefin, els.csRowRefout, els.csRowOrder];
    rows.forEach(function (r) { if (r) r.classList.toggle('hidden', !isCrc); });
    if (algo === 'none') {
      els.csPreview.textContent = t('send.csPreviewNone');
      devLog('CS preview ' + els.csPreview.textContent);
      return;
    }
    const cfg = buildCsCfg();
    if (!cfg) {
      if (parseHexValue(csDraft[algo].poly, algo === 'crc16' ? 16 : 32) == null) els.csPoly.classList.add('invalid');
      if (parseHexValue(csDraft[algo].init, algo === 'crc16' ? 16 : 32) == null) els.csInit.classList.add('invalid');
      if (parseHexValue(csDraft[algo].xorout, algo === 'crc16' ? 16 : 32) == null) els.csXorout.classList.add('invalid');
      if (els.csError) {
        els.csError.textContent = t('send.csHexInvalid');
        els.csError.classList.remove('hidden');
      }
      els.csPreview.textContent = '—';
      return;
    }
    try {
      const sample = new TextEncoder().encode('AT+RST');
      const appended = getUtil().computeChecksum(sample, cfg);
      const fill = function (b) { return (b & 0xff).toString(16).toUpperCase().padStart(2, '0'); };
      const valueBytes = !isCrc ? [] : (cfg.byteOrder === 'little' ? Array.from(appended).reverse() : Array.from(appended));
      const valueHex = !isCrc
        ? ('0x' + Array.from(appended).map(function (b) { return (b & 0xff).toString(16).toUpperCase().padStart(2, '0'); }).join(''))
        : ('0x' + valueBytes.map(function (b) { return b.toString(16).toUpperCase().padStart(2, '0'); }).join(''));
      const appendedHex = Array.from(appended).map(fill).join(' ');
      const algoName = t(algo === 'sum8' ? 'send.checksumSum8' : (algo === 'crc16' ? 'send.checksumCrc16' : 'send.checksumCrc32'));
      els.csPreview.textContent = t('send.csPreviewFmt', { sample: 'AT+RST', algo: algoName, value: valueHex, n: appended.length, hex: appendedHex });
      devLog('CS preview ' + els.csPreview.textContent);
    } catch (_) {
      els.csPreview.textContent = '—';
    }
  }

  function syncCsControls() {
    if (!csDraft) return;
    if (els.csAlgo) els.csAlgo.value = csDraft.algorithm;
    if (els.csOrder) els.csOrder.value = csDraft.byteOrder;
    const isCrc = csDraft.algorithm === 'crc16' || csDraft.algorithm === 'crc32';
    if (isCrc) {
      const p = csDraft[csDraft.algorithm];
      els.csPoly.value = p.poly;
      els.csInit.value = p.init;
      els.csXorout.value = p.xorout;
      els.csRefin.checked = !!p.refin;
      els.csRefout.checked = !!p.refout;
    }
    renderCsPreview();
    logModalRects('modal:checksum');
  }

  function ensureChecksumModal() {
    if (csModalEl && document.body.contains(csModalEl)) return;
    csModalEl = document.getElementById('dlg-checksum');
    if (!csModalEl) {
      const layer = document.getElementById('modal-layer') || document.body;
      csModalEl = document.createElement('div');
      csModalEl.className = 'modal sm hidden';
      csModalEl.id = 'dlg-checksum';
      csModalEl.setAttribute('role', 'dialog');
      csModalEl.setAttribute('aria-modal', 'true');
      csModalEl.innerHTML = checksumModalTemplate();
      layer.appendChild(csModalEl);
    }
    els.csAlgo = csModalEl.querySelector('#cs-algorithm');
    els.csPoly = csModalEl.querySelector('#cs-poly');
    els.csInit = csModalEl.querySelector('#cs-init');
    els.csXorout = csModalEl.querySelector('#cs-xorout');
    els.csRefin = csModalEl.querySelector('#cs-refin');
    els.csRefout = csModalEl.querySelector('#cs-refout');
    els.csOrder = csModalEl.querySelector('#cs-order');
    els.csRowPoly = csModalEl.querySelector('#cs-row-poly');
    els.csRowInit = csModalEl.querySelector('#cs-row-init');
    els.csRowXorout = csModalEl.querySelector('#cs-row-xorout');
    els.csRowRefin = csModalEl.querySelector('#cs-row-refin');
    els.csRowRefout = csModalEl.querySelector('#cs-row-refout');
    els.csRowOrder = csModalEl.querySelector('#cs-row-order');
    els.csPreview = csModalEl.querySelector('#cs-preview');
    els.csError = csModalEl.querySelector('#cs-error');
    els.csSave = csModalEl.querySelector('#cs-save');
    if (els.csAlgo) {
      els.csAlgo.addEventListener('change', function () {
        readCsFieldsToDraft();
        csDraft.algorithm = normalizeChecksum(els.csAlgo.value);
        syncCsControls();
      });
    }
    [els.csPoly, els.csInit, els.csXorout].forEach(function (n) {
      if (n) n.addEventListener('input', function () { readCsFieldsToDraft(); renderCsPreview(); });
    });
    [els.csRefin, els.csRefout].forEach(function (n) {
      if (n) n.addEventListener('change', function () { readCsFieldsToDraft(); renderCsPreview(); });
    });
    if (els.csOrder) els.csOrder.addEventListener('change', function () { readCsFieldsToDraft(); renderCsPreview(); });
    if (els.csSave) els.csSave.addEventListener('click', saveChecksumParams);
    csModalEl.querySelectorAll('[data-close-modal]').forEach(function (b) {
      b.addEventListener('click', function (e) {
        const ui = comet().ui;
        if (ui && typeof ui.closeModal === 'function') { e.preventDefault(); ui.closeModal(); }
        else { e.preventDefault(); closeChecksumModal(); }
      });
    });
    if (!csModalRegistered) {
      const ui = comet().ui;
      if (ui && typeof ui.registerModal === 'function') {
        ui.registerModal('checksum', { open: openChecksumModal, close: closeChecksumModal });
        csModalRegistered = true;
      }
    }
  }

  function openChecksumModal() {
    ensureChecksumModal();
    if (!csModalEl) return;
    csModalEl.classList.remove('hidden');
    applyI18n();
    initCsDraft();
    syncCsControls();
  }

  function closeChecksumModal() {
    if (csModalEl) csModalEl.classList.add('hidden');
    csDraft = null;
  }

  function openChecksumParams() {
    ensureChecksumModal();
    const ui = comet().ui;
    if (ui && typeof ui.openModal === 'function') {
      try { ui.openModal('checksum'); return; } catch (_) { /* fallback */ }
    }
    openChecksumModal();
  }

  function saveChecksumParams() {
    if (!csDraft) return;
    readCsFieldsToDraft();
    const algo = csDraft.algorithm;
    const cfg = buildCsCfg();
    if (!cfg) {
      renderCsPreview();
      toast(t('send.csHexInvalid'), 'err');
      return;
    }
    const params = algo === 'crc16' || algo === 'crc32' ? cfg[algo] : null;
    updateConfig(function (c) {
      if (!c.send) c.send = {};
      c.send.append_checksum = algo;
      c.send.checksum_byte_order = cfg.byteOrder;
      if (algo === 'crc16' && params) {
        c.send.crc16_poly = params.poly;
        c.send.crc16_init = params.init;
        c.send.crc16_xorout = params.xorout;
        c.send.crc16_refin = !!params.refin;
        c.send.crc16_refout = !!params.refout;
      } else if (algo === 'crc32' && params) {
        c.send.crc32_poly = params.poly;
        c.send.crc32_init = params.init;
        c.send.crc32_xorout = params.xorout;
        c.send.crc32_refin = !!params.refin;
        c.send.crc32_refout = !!params.refout;
      }
    });
    renderChecksum();
    devLog('CS saved algo=' + algo + ' order=' + cfg.byteOrder + (params ? ' poly=' + params.poly : ''));
    toast(t('send.csSaved'), 'ok');
    const ui = comet().ui;
    if (ui && typeof ui.closeModal === 'function') ui.closeModal();
  }

  // ---- G4：文件发送进度模态 ---------------------------------------------------

  function ensureFileModal() {
    if (fileModalEl && document.body.contains(fileModalEl)) return;
    fileModalEl = document.getElementById('dlg-filesend');
    if (!fileModalEl) {
      const layer = document.getElementById('modal-layer') || document.body;
      fileModalEl = document.createElement('div');
      fileModalEl.className = 'modal sm hidden';
      fileModalEl.id = 'dlg-filesend';
      fileModalEl.setAttribute('role', 'dialog');
      fileModalEl.setAttribute('aria-modal', 'true');
      fileModalEl.setAttribute('aria-labelledby', 'filesend-title');
      fileModalEl.innerHTML = fileModalTemplate();
      layer.appendChild(fileModalEl);
    }
    els.fName = fileModalEl.querySelector('#filesend-name');
    els.fPath = fileModalEl.querySelector('#filesend-path');
    els.fSize = fileModalEl.querySelector('#filesend-size');
    els.fBar = fileModalEl.querySelector('#filesend-bar');
    els.fSent = fileModalEl.querySelector('#filesend-sent');
    els.fTotal = fileModalEl.querySelector('#filesend-total');
    els.fSpeed = fileModalEl.querySelector('#filesend-speed');
    els.fError = fileModalEl.querySelector('#filesend-error');
    els.fPause = fileModalEl.querySelector('#filesend-pause');
    els.fCancel = fileModalEl.querySelector('#filesend-cancel');
    els.fClose = fileModalEl.querySelector('#filesend-close');
    if (els.fPause) els.fPause.addEventListener('click', onFilePauseClick);
    if (els.fCancel) els.fCancel.addEventListener('click', onFileCancelClick);
    if (els.fClose) els.fClose.addEventListener('click', function (e) {
      e.preventDefault();
      onFileModalClose();
    });
    if (!fileModalRegistered) {
      const ui = comet().ui;
      if (ui && typeof ui.registerModal === 'function') {
        ui.registerModal('filesend', {
          open: openFileModal,
          close: closeFileModal,
          beforeClose: beforeCloseFileModal,
        });
        fileModalRegistered = true;
      }
    }
  }

  function setFileModalError(msg) {
    if (!els.fError) return;
    if (msg) {
      els.fError.textContent = String(msg);
      els.fError.classList.remove('hidden');
    } else {
      els.fError.textContent = '';
      els.fError.classList.add('hidden');
    }
  }

  function renderFileModal() {
    if (!fileModalEl) return;
    const f = state().fileSend || {};
    const active = !!f.active;
    const error = f.error ? String(f.error) : '';
    const done = !!f.done;
    const canceled = !!f.canceled;
    const total = Number(f.total || f.size) || 0;
    let sent = Number(f.sent) || 0;
    if (done && !error && !canceled) sent = total;
    const rawPct = total > 0
      ? (sent / total) * 100
      : ((done && !error && !canceled) ? 100 : 0);
    const clamped = Math.max(0, Math.min(100, rawPct));
    const pctInt = Math.floor(clamped);
    const paused = !!(f.paused || filePaused);

    if (els.fName) els.fName.textContent = f.name || '—';
    if (els.fPath) els.fPath.textContent = f.path || '—';
    if (els.fSize) els.fSize.textContent = fmtBytes(total);
    if (els.fBar) els.fBar.value = clamped;
    if (els.fSent) els.fSent.textContent = fmtBytes(sent);
    if (els.fTotal) els.fTotal.textContent = fmtBytes(total);
    if (els.fSpeed) {
      if (active && fileCancelRequested) {
        els.fSpeed.textContent = pctInt + '%';
      } else if (active && paused) {
        els.fSpeed.textContent = pctInt + '% · ' + t('send.filePaused');
      } else if (active && total > 0) {
        const rate = Number(f.rate_bps) || 0;
        const rem = rate > 0 ? Math.max(0, Math.ceil((total - sent) / rate)) : 0;
        els.fSpeed.textContent = pctInt + '% · ' + t('send.fileSpeedFmt', {
          speed: fmtBytes(rate) + '/s',
          sec: rem,
        });
      } else if (clamped >= 100) {
        els.fSpeed.textContent = '100%';
      } else if (clamped > 0) {
        els.fSpeed.textContent = pctInt + '%';
      } else {
        els.fSpeed.textContent = '—';
      }
    }
    if (els.fError) {
      if (error) {
        els.fError.textContent = error;
        els.fError.classList.remove('hidden');
      } else {
        els.fError.textContent = '';
        els.fError.classList.add('hidden');
      }
    }
    if (els.fPause) {
      const showPause = active && !fileCancelRequested;
      els.fPause.classList.toggle('hidden', !showPause);
      els.fPause.disabled = false;
      const label = paused ? t('send.fileResume') : t('send.filePause');
      els.fPause.textContent = label;
      els.fPause.title = label;
      els.fPause.setAttribute('aria-label', label);
    }
    if (els.fCancel) {
      els.fCancel.disabled = !!fileCancelRequested;
      els.fCancel.textContent = active
        ? (fileCancelRequested ? t('send.fileCanceling') : t('common.cancel'))
        : t('common.close');
    }
  }

  function openFileModal() {
    ensureFileModal();
    if (!fileModalEl) return;
    const layer = document.getElementById('modal-layer');
    if (layer) layer.classList.remove('hidden');
    fileModalEl.classList.remove('hidden');
    applyI18n();
    renderFileModal();
  }

  function closeFileModal() {
    if (fileModalEl) fileModalEl.classList.add('hidden');
  }

  function closeFileModalNow() {
    const ui = comet().ui;
    if (ui && typeof ui.closeModal === 'function') {
      ui.closeModal();
      return;
    }
    closeFileModal();
    const layer = document.getElementById('modal-layer');
    if (layer) layer.classList.add('hidden');
  }

  function requestFileCancel() {
    const f = state().fileSend;
    if (!f || !f.active) return false;
    if (fileCancelRequested) return true;
    fileCancelRequested = true;
    renderFileModal();
    const ipc = comet().ipc;
    if (!ipc || typeof ipc.sendFileCancel !== 'function') return true;
    Promise.resolve()
      .then(function () { return ipc.sendFileCancel(); })
      .catch(function (err) {
        if (!isFileActive()) return;
        fileCancelRequested = false;
        renderFileModal();
        reportError(err, t('send.fileFailed'));
      });
    return true;
  }

  function beforeCloseFileModal() {
    const f = state().fileSend;
    if (f && f.active) {
      requestFileCancel();
      return false;
    }
    return true;
  }

  function onFileModalClose() {
    const f = state().fileSend;
    if (f && f.active) {
      requestFileCancel();
      return;
    }
    closeFileModalNow();
  }

  function onFilePauseClick() {
    const f = state().fileSend;
    if (!f || !f.active || fileCancelRequested || !isBusy()) return;
    const next = !(f.paused || filePaused);
    filePaused = next;
    const st = store();
    if (st && typeof st.setFileSend === 'function') {
      st.setFileSend(Object.assign({}, state().fileSend || {}, { paused: next }));
    }
    renderFileModal();
    const ipc = comet().ipc;
    if (!ipc || typeof ipc.sendFilePause !== 'function') return;
    Promise.resolve()
      .then(function () { return ipc.sendFilePause(next); })
      .catch(function (err) {
        if (!isFileActive()) return;
        filePaused = !next;
        if (st && typeof st.setFileSend === 'function') {
          st.setFileSend(Object.assign({}, state().fileSend || {}, { paused: !next }));
        }
        renderFileModal();
        reportError(err, t('send.fileFailed'));
      });
  }

  function onFileCancelClick() {
    const f = state().fileSend;
    if (!f || !f.active) {
      closeFileModalNow();
      return;
    }
    requestFileCancel();
  }

  async function startFileSend() {
    if (isBusy()) {
      toast(t('send.fileBusy'), 'warn');
      return false;
    }
    if (!isOpen()) {
      toast(t('send.needOpen'), 'warn');
      return false;
    }
    if (!filePath) {
      toast(t('send.fileNotChosen'), 'warn');
      return false;
    }
    const ipc = comet().ipc;
    if (!ipc || typeof ipc.statFile !== 'function' || typeof ipc.sendFile !== 'function') {
      toast(t('send.fileFailed'), 'err');
      return false;
    }
    const p = filePath;
    const run = ++fileRunToken;
    fileStarting = true;
    renderControls();
    let stat = null;
    try {
      stat = await ipc.statFile(p);
    } catch (err) {
      if (run === fileRunToken) {
        fileStarting = false;
        renderControls();
      }
      reportError(err, t('send.fileFailed'));
      return false;
    }
    if (run !== fileRunToken || kind !== 'file' || filePath !== p) {
      if (run === fileRunToken) {
        fileStarting = false;
        renderControls();
      }
      return false;
    }
    fileInfo = normalizeFileStat(stat, p);
    renderEditor();
    if (!fileInfo.valid) {
      fileStarting = false;
      renderControls();
      toast(t('send.fileNotFound', { path: p }), 'err');
      return false;
    }
    const name = fileInfo.name || baseName(p) || p;
    const size = Number(fileInfo.size) || 0;
    fileDoneHandled = false;
    fileCancelRequested = false;
    filePaused = false;
    if (fileCloseTimer) {
      clearTimeout(fileCloseTimer);
      fileCloseTimer = 0;
    }
    setFileModalError('');
    ensureFileModal();
    const st = store();
    if (st && typeof st.setFileSend === 'function') {
      st.setFileSend({
        id: null, active: true, path: p, name: name, size: size,
        total: size, sent: 0, rate_bps: 0, paused: false, canceled: false, done: false, error: null,
      });
    }
    const ui = comet().ui;
    if (ui && typeof ui.openModal === 'function') {
      try { ui.openModal('filesend'); } catch (_) { openFileModal(); }
    } else {
      openFileModal();
    }
    toast(t('send.fileWillSend', { path: p }), 'ok');
    try {
      const res = await ipc.sendFile(p, 4096);
      if (res && res.id != null && run === fileRunToken) {
        const cur = state().fileSend;
        if (cur && cur.active && !cur.done && st && typeof st.setFileSend === 'function') {
          st.setFileSend(Object.assign({}, cur, { id: res.id }));
        }
      }
    } catch (err) {
      if (run === fileRunToken) {
        const msg = (err && (err.context || err.message || err.code)) || String(err);
        if (st && typeof st.setFileSend === 'function') {
          st.setFileSend(Object.assign({}, state().fileSend || {}, {
            active: false, paused: false, canceled: false, done: true, error: msg,
          }));
        } else {
          reportError(err, t('send.fileFailed'));
          renderFileModal();
        }
      }
    } finally {
      if (run === fileRunToken) {
        fileStarting = false;
        renderControls();
      }
    }
    return true;
  }

  function handleFileUpdate() {
    const f = state().fileSend;
    if (fileModalEl && !fileModalEl.classList.contains('hidden')) renderFileModal();
    if (f && f.done && !fileDoneHandled) {
      fileDoneHandled = true;
      fileStarting = false;
      fileCancelRequested = false;
      filePaused = false;
      const hasError = !!f.error;
      const canceled = !!f.canceled;
      let msg = '';
      let kindMsg = '';
      try {
        if (hasError) {
          reportError({ code: 'ERR_FILE_IO', context: f.error }, t('send.fileFailed'));
          msg = t('send.fileFailed');
        } else if (canceled) {
          msg = t('send.fileCanceled');
          kindMsg = 'warn';
        } else {
          msg = t('send.fileDone', { name: f.name || '' });
          kindMsg = 'ok';
        }
        const st = store();
        if (msg && !hasError && st && typeof st.addEvent === 'function') st.addEvent(msg, 'send');
      } catch (_) { /* ignore */ }
      if (fileModalEl && !fileModalEl.classList.contains('hidden')) renderFileModal();
      if (!hasError) {
        if (canceled) {
          if (msg) toast(msg, kindMsg || 'warn');
          if (fileModalEl && !fileModalEl.classList.contains('hidden')) closeFileModalNow();
        } else {
          if (msg) toast(msg, 'ok');
          if (fileCloseTimer) clearTimeout(fileCloseTimer);
          fileCloseTimer = setTimeout(function () {
            fileCloseTimer = 0;
            if (isBusy()) return;
            if (fileModalEl && !fileModalEl.classList.contains('hidden')) closeFileModalNow();
          }, 320);
        }
      }
    }
    renderLoopState();
  }

  // ---- 发送 -----------------------------------------------------------------

  function pushHistory(text) {
    if (typeof text !== 'string' || !text.length) return;
    const max = historyMax();
    updateConfig(function (cfg) {
      const old = Array.isArray(cfg.history) ? cfg.history : [];
      const next = [text];
      for (let i = 0; i < old.length; i += 1) {
        const h = old[i];
        if (typeof h === 'string' && h.length > 0 && h !== text) next.push(h);
        if (next.length >= max) break;
      }
      cfg.history = next.slice(0, max);
    });
  }

  /** 按当前编辑器 + 模式 + 新行 + 校验配置构造载荷（手动发送与循环发送共用）。 */
  function buildEditorPayload(forceNoNewline) {
    const cfgSend = sendConfig();
    const mode = normalizeMode(cfgSend.mode);
    const newline = normalizeNewline(cfgSend.newline);
    const text = els.sendText ? els.sendText.value : '';
    const util = getUtil();
    const checksum = typeof util.checksumConfig === 'function' ? util.checksumConfig(cfgSend) : null;
    const appendNewline = forceNoNewline !== true;
    let built = null;
    try {
      built = util.buildManualPayload({ mode: mode, text: text, newline: newline, appendNewline: appendNewline, checksum: checksum });
    } catch (err) {
      return { text: text, built: null, error: err };
    }
    return { text: text, built: built, error: null };
  }

  /** 循环次数解析：0 = 无限（count=null），1..4294967295 = 有限次数；其余非法。 */
  function parseLoopCount(raw) {
    const s = String(raw == null ? '' : raw).trim();
    if (!/^\d+$/.test(s)) return { ok: false };
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n < 0 || n > 4294967295) return { ok: false };
    const value = String(n);
    return { ok: true, value: value, count: n === 0 ? null : n };
  }

  /** 提交循环次数：合法则规范化并记录最近合法值；空/非法则恢复最近合法值。 */
  function commitLoopCount() {
    if (!els.loopCount) return false;
    const wrap = els.loopCount.closest('.send-mini');
    const r = parseLoopCount(els.loopCount.value);
    if (!r.ok) {
      els.loopCount.value = lastLoopCount;
      if (wrap) wrap.classList.remove('invalid');
      return false;
    }
    els.loopCount.value = r.value;
    lastLoopCount = r.value;
    if (wrap) wrap.classList.remove('invalid');
    return true;
  }

  function loopPreview(text, bytes) {
    const raw = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    const base = raw || (bytes && bytes.length ? Array.from(bytes.slice(0, 12)).map(function (b) { return (b & 0xff).toString(16).toUpperCase().padStart(2, '0'); }).join(' ') : '—');
    return base.length > 28 ? base.slice(0, 27) + '…' : base;
  }

  async function onLoopClick() {
    const ipc = comet().ipc;
    if (loopRestartInFlight) return;
    if (pendingLoopRestart && activeLoopId == null) {
      cancelLoopRestart();
      toast(t('send.loopStopped'), 'warn');
      return;
    }
    if (activeLoopId != null) {
      if (!ipc || typeof ipc.loopCancel !== 'function') return;
      loopStopRequested = true;
      try {
        await ipc.loopCancel(activeLoopId);
      } catch (err) {
        loopStopRequested = false;
        reportError(err, t('send.loopFailed'));
      }
      return;
    }
    if (!isOpen()) {
      toast(t('send.needOpen'), 'warn');
      return;
    }
    if (kind === 'file' || isBusy()) {
      toast(t('send.disabledInFile'), 'warn');
      return;
    }
    if (!ipc || typeof ipc.loopStart !== 'function') {
      toast(t('send.loopFailed'), 'err');
      return;
    }
    const wrapI = els.loopInterval ? els.loopInterval.closest('.send-mini') : null;
    const wrapC = els.loopCount ? els.loopCount.closest('.send-mini') : null;
    if (wrapI) wrapI.classList.remove('invalid');
    if (wrapC) wrapC.classList.remove('invalid');
    const minMs = Math.max(1, Number(sendConfig().loop_min_interval_ms) || 1);
    const rawI = els.loopInterval ? String(els.loopInterval.value || '').trim() : '';
    const interval = /^\d+$/.test(rawI) ? Number(rawI) : NaN;
    let valid = true;
    if (!Number.isInteger(interval) || interval < minMs || interval > 60000) {
      if (wrapI) wrapI.classList.add('invalid');
      valid = false;
    }
    commitLoopCount();
    const countRes = parseLoopCount(els.loopCount ? els.loopCount.value : lastLoopCount);
    let count = null;
    if (!countRes.ok) {
      if (wrapC) wrapC.classList.add('invalid');
      valid = false;
    } else {
      count = countRes.count;
    }
    if (!valid) {
      toast(t('send.loopInvalid'), 'err');
      return;
    }
    const res = buildEditorPayload(false);
    if (res.error) {
      reportError(res.error, t('send.failed'));
      return;
    }
    const built = res.built;
    if (!built || !built.ok) {
      renderEditor();
      toast(t('send.hexInvalid'), 'err');
      return;
    }
    if (built.sourceCount === 0) {
      renderEditor();
      toast(t('send.empty'), 'warn');
      return;
    }
    try {
      const loopB64 = toB64(built.bytes);
      const started = await ipc.loopStart(loopB64, interval, count);
      if (!started || started.id == null) throw { code: 'ERR_INTERNAL', context: 'loop_start' };
      activeLoopId = started.id;
      loopStopRequested = false;
      const preview = loopPreview(res.text, built.bytes);
      activeLoopSpec = { id: started.id, b64: loopB64, interval: interval, count: count, preview: preview, sent: 0 };
      const st = store();
      if (st && typeof st.upsertLoop === 'function') {
        st.upsertLoop({
          id: started.id, interval_ms: interval, count: count, sent: 0, skipped: 0,
          active: true, preview: preview,
        });
      }
      renderLoopState();
      const msg = t('send.loopStarted', { ms: interval });
      toast(msg, 'ok');
      if (st && typeof st.addEvent === 'function') st.addEvent(msg, 'send');
    } catch (err) {
      reportError(err, t('send.loopFailed'));
    }
  }

  /**
   * 发送当前编辑器内容。
   * @param {boolean} [forceNoNewline] true = 不追加新行（Ctrl+Shift+Enter）；否则按 config.send.newline 追加。
   * @returns {Promise<boolean>} 是否实际发送成功（sendBytes 返回 true）。
   */
  async function send(forceNoNewline) {
    if (kind === 'file') return startFileSend();
    if (isBusy() || !root || !els.sendText) return false;
    const api = comet();

    if (!isOpen()) {
      toast(t('send.needOpen'), 'warn');
      return false;
    }

    const res = buildEditorPayload(forceNoNewline);
    if (res.error) {
      reportError(res.error, t('send.failed'));
      return false;
    }
    const text = res.text;
    const built = res.built;

    if (!built || !built.ok) {
      renderEditor();
      toast(t('send.hexInvalid'), 'err');
      return false;
    }

    if (built.sourceCount === 0) {
      renderEditor();
      toast(t('send.empty'), 'warn');
      return false;
    }

    if (!api.app || typeof api.app.sendBytes !== 'function') {
      toast(t('send.failed'), 'err');
      return false;
    }

    sending = true;
    renderConnState();
    try {
      const ok = await api.app.sendBytes(built.bytes, { mode: 'manual', prefix: t('send.failed') });
      if (ok === true) {
        textDraft = text;
        clearEditorError();
        renderEditor();
        pushHistory(text);
        toast(t('send.sent', { n: built.bytes.length }), 'ok');
        return true;
      }
      return false;
    } catch (err) {
      reportError(err, t('send.failed'));
      return false;
    } finally {
      sending = false;
      renderConnState();
    }
  }

  // ---- 交互事件 -------------------------------------------------------------

  /** 事件处理器里触发发送：绝不产生未捕获的 Promise rejection（send 内部已兜底，这里再保一层）。 */
  function fireSend(forceNoNewline) {
    try {
      const p = send(forceNoNewline);
      if (p && typeof p.catch === 'function') {
        p.catch(function (err) {
          reportError(err, t('send.failed'));
          sending = false;
          renderConnState();
        });
      }
    } catch (err) {
      reportError(err, t('send.failed'));
    }
  }

  function focusEditor() {
    if (els.sendText && typeof els.sendText.focus === 'function') {
      try {
        els.sendText.focus();
      } catch (_) {
        /* ignore */
      }
    }
  }

  function insertTwoSpaces() {
    if (kind !== 'text') return;
    const ta = els.sendText;
    if (!ta) return;
    const start = typeof ta.selectionStart === 'number' ? ta.selectionStart : ta.value.length;
    const end = typeof ta.selectionEnd === 'number' ? ta.selectionEnd : start;
    const insert = '  ';
    if (typeof ta.setRangeText === 'function') {
      ta.setRangeText(insert, start, end, 'end');
    } else {
      ta.value = ta.value.slice(0, start) + insert + ta.value.slice(end);
      const pos = start + insert.length;
      try {
        ta.selectionStart = pos;
        ta.selectionEnd = pos;
      } catch (_) {
        /* ignore */
      }
    }
    onTextInput();
  }

  function onModeClick(e) {
    const btn = e.target && e.target.closest ? e.target.closest('button[data-mode]') : null;
    if (!btn || btn.disabled) return;
    const mode = btn.dataset.mode === 'hex' ? 'hex' : 'text';
    if (mode === normalizeMode(sendConfig().mode)) return;
    updateConfig(function (cfg) {
      if (!cfg.send) cfg.send = {};
      cfg.send.mode = mode;
    });
    // updateConfig 通常会同步 emit('config')；这里再主动刷新，保证 UI 立即一致。
    renderMode();
    renderEditor();
  }

  function onNewlineChange() {
    const nl = normalizeNewline(els.newlineSelect.value);
    if (nl === normalizeNewline(sendConfig().newline)) return;
    updateConfig(function (cfg) {
      if (!cfg.send) cfg.send = {};
      cfg.send.newline = nl;
    });
    renderNewline();
    renderEditor();
  }

  function anyModalOpen() {
    return !!document.querySelector('.modal-wrap:not(.hidden)');
  }

  function isEditableTarget(target) {
    if (!target || target.nodeType !== 1) return false;
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (target.isContentEditable) return true;
    return !!(target.closest && target.closest('[contenteditable="true"], [contenteditable=""]'));
  }

  function onTextareaKeydown(e) {
    // IME 组词中：不拦截 Enter/Tab/Esc，交给输入法提交/取消。
    if (e.isComposing || e.keyCode === 229) return;

    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      if (anyModalOpen()) return;
      if (kind !== 'text') return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      fireSend(e.shiftKey === true);
      return;
    }
    if (enterToSend && e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      if (anyModalOpen()) return;
      if (kind !== 'text') return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      fireSend(false);
      return;
    }
    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && kind === 'text') {
      e.preventDefault();
      insertTwoSpaces();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      try {
        els.sendText.blur();
      } catch (_) {
        /* ignore */
      }
    }
  }

  /**
   * 全局 Ctrl+Enter 兜底（main 不转发）：焦点不在编辑器、且不在可编辑控件 / 模态中时发送当前编辑器内容。
   * 编辑器内的 Ctrl+Enter / Ctrl+Shift+Enter 由 onTextareaKeydown 处理并阻止冒泡，不会重复触发。
   */
  function onDocumentKeydownGlobal(e) {
    if (e.defaultPrevented) return;
    if (e.repeat) return;
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key !== 'Enter') return;
    if (e.isComposing || e.keyCode === 229) return;
    if (!initialized || !root || !els.sendText) return;
    if (kind !== 'text') return;
    const target = e.target;
    if (target && target.closest && target.closest('#send-text')) return;
    if (isEditableTarget(target)) return;
    if (anyModalOpen()) return;
    e.preventDefault();
    fireSend(e.shiftKey === true);
  }

  function historyExpanded() {
    return !!(els.btnHistory && els.btnHistory.getAttribute('aria-expanded') === 'true');
  }

  function onDocumentClick(e) {
    // main.js 的全局 click 也会关闭 .menu；即便它先把 hidden 加上，这里仍把 aria-expanded 同步回来。
    if (!isHistoryOpen() && !historyExpanded()) return;
    const target = e.target;
    if (target && target.closest && target.closest('#menu-history, #btn-history')) return;
    closeHistory();
  }

  function onDocumentKeydownMenu(e) {
    if (e.key !== 'Escape') return;
    if (isHistoryOpen() || historyExpanded()) closeHistory();
  }

  function bindEvents() {
    if (els.kindSeg) {
      els.kindSeg.addEventListener('click', function (e) {
        const b = e.target && e.target.closest ? e.target.closest('button[data-kind]') : null;
        if (!b || b.disabled) return;
        setKind(b.dataset.kind);
      });
    }
    if (els.modeSeg) els.modeSeg.addEventListener('click', onModeClick);
    els.newlineSelect.addEventListener('change', onNewlineChange);
    if (els.checksumSelect) {
      els.checksumSelect.addEventListener('change', function () {
        const cs = normalizeChecksum(els.checksumSelect.value);
        updateConfig(function (cfg) {
          if (!cfg.send) cfg.send = {};
          cfg.send.append_checksum = cs;
        });
        renderChecksum();
      });
    }
    if (els.btnChecksumParams) els.btnChecksumParams.addEventListener('click', openChecksumParams);
    if (els.btnLoop) els.btnLoop.addEventListener('click', function () { onLoopClick(); });
    if (els.loopInterval) els.loopInterval.addEventListener('input', function () {
      const w = els.loopInterval.closest('.send-mini');
      if (w) w.classList.remove('invalid');
    });
    if (els.loopCount) {
      els.loopCount.addEventListener('input', function () {
        const w = els.loopCount.closest('.send-mini');
        if (w) w.classList.remove('invalid');
      });
      els.loopCount.addEventListener('blur', function () { commitLoopCount(); });
      els.loopCount.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          commitLoopCount();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          els.loopCount.value = lastLoopCount;
          const w = els.loopCount.closest('.send-mini');
          if (w) w.classList.remove('invalid');
          els.loopCount.blur();
        }
      });
    }
    els.sendText.addEventListener('input', onTextInput);
    els.sendText.addEventListener('keydown', onTextareaKeydown);
    els.btnSend.addEventListener('click', function () {
      fireSend(false);
    });
    if (els.kbdHint) els.kbdHint.addEventListener('click', function (e) {
      e.preventDefault();
      if (kind !== 'text') return;
      enterToSend = !enterToSend;
      renderKindUI();
      devLog('SEND shortcut mode=' + (enterToSend ? 'enter' : 'ctrl+enter'));
      focusEditor();
    });
    if (els.btnClearEditor) els.btnClearEditor.addEventListener('click', onClearClick);
    if (els.btnHexPreview) els.btnHexPreview.addEventListener('click', showHexPreview);
    if (els.btnPickFile) els.btnPickFile.addEventListener('click', function () {
      const p = chooseFile();
      if (p && typeof p.catch === 'function') {
        p.catch(function (err) { reportError(err, t('send.fileFailed')); });
      }
    });
    els.btnCollapse.addEventListener('click', function () {
      const cur = !!(config().ui && config().ui.send_collapsed);
      updateConfig(function (cfg) {
        if (!cfg.ui) cfg.ui = {};
        cfg.ui.send_collapsed = !cur;
      });
      renderCollapse();
    });
    els.btnHistory.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      toggleHistory();
    });
    els.menuHistory.addEventListener('click', function (e) {
      const target = e.target;
      if (!target || !target.closest) return;
      const clearBtn = target.closest('[data-clear-history]');
      if (clearBtn) {
        e.preventDefault();
        e.stopPropagation();
        clearHistory();
        return;
      }
      const item = target.closest('[data-history-index]');
      if (item) {
        e.preventDefault();
        e.stopPropagation();
        pickHistory(Number(item.dataset.historyIndex));
      }
    });

    document.addEventListener('click', onDocumentClick);
    document.addEventListener('keydown', onDocumentKeydownMenu);
    document.addEventListener('keydown', onDocumentKeydownGlobal);
    window.addEventListener('resize', function () {
      if (isHistoryOpen()) closeHistory();
    });
  }

  // ---- 生命周期 -------------------------------------------------------------

  function renderAll() {
    if (!root || !els.sendText) return;
    applyI18n();
    renderNewline();
    renderChecksum();
    syncActiveLoop();
    renderKindUI();
    renderLoopState();
    if (fileModalEl && !fileModalEl.classList.contains('hidden')) renderFileModal();
    if (isHistoryOpen()) renderHistory();
  }

  function onStoreEvent(kind) {
    if (!initialized) return;
    if (kind === 'config') {
      renderAll();
    } else if (kind === 'conn') {
      renderConnState();
    } else if (kind === 'loops') {
      renderLoopState();
    } else if (kind === 'file') {
      handleFileUpdate();
    }
  }

  function init() {
    if (initialized) {
      renderAll();
      return;
    }
    const panel = document.getElementById('send-panel') || document.querySelector('.send-panel');
    if (!panel) {
      console.warn('[sendpanel] #send-panel not found; skipped init');
      return;
    }
    root = panel;
    els = {};

    // 若 Lead 的 index.html 仍带旧 G2 发送区内容，整体替换为 G3 结构。
    root.innerHTML = template();

    function pick(sel) {
      return root.querySelector(sel);
    }
    els.modeSeg = pick('#send-mode-seg');
    els.newlineSelect = pick('#newline-select');
    els.checksumSelect = pick('#checksum-select');
    els.btnChecksumParams = pick('#btn-checksum-params');
    els.loopInterval = pick('#loop-interval');
    els.loopCount = pick('#loop-count');
    els.btnLoop = pick('#btn-loop');
    els.loopIcon = pick('#loop-btn-icon');
    els.loopText = pick('#loop-btn-text');
    els.kindSeg = pick('#send-kind-seg');
    els.btnHistory = pick('#btn-history');
    els.menuHistory = pick('#menu-history');
    els.historyList = pick('#history-list');
    els.btnClearHistory = pick('#btn-clear-history');
    els.kbdHint = pick('#send-kbd-hint');
    els.btnCollapse = pick('#btn-send-collapse');
    els.collapseIcon = pick('#send-collapse-icon');
    els.editorWrap = pick('#editor-wrap') || pick('.editor-wrap');
    els.sendText = pick('#send-text');
    els.editorError = pick('#editor-error');
    els.editorMeta = pick('#editor-meta');
    els.editorTail = pick('#editor-tail');
    els.btnSend = pick('#btn-send');
    els.btnClearEditor = pick('#btn-clear-editor');
    els.btnHexPreview = pick('#btn-hex-preview');
    els.btnPickFile = pick('#btn-pick-file');

    if (!els.sendText || !els.btnSend || !els.menuHistory) {
      console.warn('[sendpanel] #send-panel markup incomplete');
      return;
    }

    ensureModal();
    ensureChecksumModal();
    ensureFileModal();
    bindEvents();

    const st = store();
    if (st && typeof st.subscribe === 'function') {
      st.subscribe(function (kind) {
        onStoreEvent(kind);
      });
    }

    initialized = true;
    renderAll();
  }

  window.Comet = window.Comet || {};
  window.Comet.sendpanel = {
    init: init,
    send: send,
    focusEditor: focusEditor,
    openChecksumParams: openChecksumParams,
    onPortReopenStart: onPortReopenStart,
    resumeLoopAfterReopen: resumeLoopAfterReopen,
    cancelLoopRestart: cancelLoopRestart,
  };
})();
