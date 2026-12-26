/* Comet 主装配（G3）：工具栏 / 接收区控件 / 状态栏 / 布局记忆 / 主题语言 / 弹窗与错误 / 模块初始化。
 * 模块：quickpanel.js（快捷面板）、sendpanel.js（发送区）、diag.js（诊断）、settings.js / portinfo.js（弹窗）；
 * 日志视图/分包器/格式化保持 G2 模块。所有文案走 i18n。
 */
(function () {
  'use strict';

  const C = window.Comet;
  const ipc = C.ipc;
  const store = C.store;
  const i18n = C.i18n;
  const F = C.format;
  const encoder = new TextEncoder();
  // 发送区布局规则（方案 A + 文本/文件发送模式）：
  // - 展开后始终使用紧凑布局；顶栏保持 36px 原始高度，不随高度改样式；
  // - 同行/两行由 send.css 的 @container send-body 按主体内容区高度 >= 55px（24+24+7）自动切换，这里不再判断发送区总高；
  // - 最小拖动高度自动推导 = 顶边框 + 实际顶栏高度 + 主体上下 padding + 文本框最小高度（当前 1+36+12+24=73px）；
  //   下面 73 仅作为 sendpanel DOM 尚未初始化时的启动兜底。
  const SEND_MIN_H_FALLBACK = 73;
  // 波特率下拉常用值（输入框仍可编辑任意 1..u32 自定义波特率）
  const COMMON_BAUDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1500000, 2000000, 3000000];

  const el = {};
  let lv = null;
  let dev = { debug: false, flags: { debug_build: false, perf_rows: 0, perf_steps: 0 }, log: () => {}, rects: () => {} };

  let lastApplied = null;
  let lastSerialKey = null;
  let pendingOpen = null; // {mode:'open'|'reopen'|'reconnect', port, params}
  let pendingClose = null; // {port}
  let lastOpenParams = null;
  let ctlState = { dtr: true, rts: true, breakOn: false };
  let suppressClosedUntil = 0;
  let saveTimer = 0;
  let reopenTimer = 0;
  let baudHi = -1;
  let baudNav = false;
  let windowApplyTimer = 0;
  let winMaximized = false;
  let winMaxSyncTimer = 0;
  let titleLastClickAt = 0;
  let titleLastMaxToggleAt = 0;
  let lastGeom = null;
  let layoutRectTimer = 0;
  let resizeStateTimer = 0;
  let activeTab = 'log';
  let toolbarCompactLevel = 0;
  let toolbarCompactRaf = 0;
  let toolbarCompactForce = false;
  let toolbarCompactSig = '';
  let toolbarCompactObserver = null;

  function $(id) { return document.getElementById(id); }
  function t(key, vars) { return i18n.t(key, vars); }
  function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, Number(n) || 0)); }

  function cacheEls() {
    el.app = $('app');
    el.titlebarDrag = $('titlebar-drag');
    el.titlebarTitle = $('titlebar-title');
    el.btnWinMin = $('btn-win-min');
    el.btnWinMax = $('btn-win-max');
    el.winMaxIcon = $('win-max-icon');
    el.btnWinClose = $('btn-win-close');
    el.toolbar = $('toolbar');
    el.portGroup = $('port-group');
    el.paramsGroup = $('params-group');
    el.portSelect = $('port-select');
    el.btnRefresh = $('btn-refresh');
    el.btnPortInfo = $('btn-port-info');
    el.btnPortCtl = $('btn-port-ctl');
    el.menuPortCtl = $('menu-port-ctl');
    el.btnPortMore = $('btn-port-more');
    el.menuPortMore = $('menu-port-more');
    el.portMoreInfo = $('port-more-info');
    el.btnParamsMore = $('btn-params-more');
    el.menuParamsMore = $('menu-params-more');
    el.paramsMoreList = $('params-more-list');
    el.toolbarSpacer = $('toolbar-spacer');
    el.paramFields = Array.prototype.slice.call(document.querySelectorAll('#toolbar .param-field'));
    el.baudWrap = $('baud-wrap');
    el.baudInput = $('baud-input');
    el.btnBaudToggle = $('btn-baud-toggle');
    el.menuBaud = $('menu-baud');
    el.baudOptions = [];
    el.selectDataBits = $('select-data-bits');
    el.selectStopBits = $('select-stop-bits');
    el.selectParity = $('select-parity');
    el.selectFlow = $('select-flow');
    el.btnOpen = $('btn-open');
    el.chkReconnect = $('chk-reconnect');
    el.btnSidebar = $('btn-sidebar');
    el.btnDiag = $('btn-diag');
    el.btnTheme = $('btn-theme');
    el.themeIcon = $('theme-icon');
    el.btnLang = $('btn-lang');
    el.langLabel = $('lang-label');
    el.btnSettings = $('btn-settings');
    el.btnPin = $('btn-pin');

    el.quickPanel = $('quick-panel');
    el.quickSplitter = $('quick-splitter');
    el.diagPanel = $('diag-panel');
    el.diagSplitter = $('diag-splitter');
    el.sendSplitter = $('send-splitter');
    el.sendPanel = $('send-panel');

    el.tabLog = $('tab-log');
    el.tabTerm = $('tab-term');
    el.chkTimestamp = $('chk-timestamp');
    el.chkSplit = $('chk-split');
    el.splitWrap = $('split-wrap');
    el.windowField = $('window-field');
    el.windowInput = $('input-window');
    el.modeSeg = $('mode-seg');
    el.encSelect = $('enc-select');
    el.rxChip = $('rx-chip');
    el.txChip = $('tx-chip');
    el.dropChip = $('drop-chip');
    el.dropVal = $('drop-chip-val');
    el.chkWrap = $('chk-wrap');
    el.chkAutoscroll = $('chk-autoscroll');
    el.chkLogTx = $('chk-log-tx');
    el.chkLocalEcho = $('chk-local-echo');
    el.btnPause = $('btn-pause');
    el.btnClear = $('btn-clear');
    el.btnSave = $('btn-save');
    el.menuSave = $('menu-save');
    el.btnCopy = $('btn-copy');
    el.menuCopy = $('menu-copy');
    el.bufChip = $('buf-chip');

    el.logScroll = $('log-scroll');
    el.logSpacer = $('log-spacer');
    el.logLayer = $('log-layer');
    el.logEmpty = $('log-empty');
    el.pausePill = $('pause-pill');
    el.newCount = $('new-count');
    el.jumpLatest = $('jump-latest');
    el.termView = $('term-view');
    el.termHost = $('term-host');
    el.viewport = $('viewport');
    el.btnTermCopy = $('btn-term-copy');
    el.btnTermClear = $('btn-term-clear');

    el.statusDot = $('status-dot');
    el.statusText = $('status-text');
    el.statusRx = $('status-rx');
    el.statusTx = $('status-tx');
    el.statusDrop = $('status-drop');
    el.statusQueue = $('status-queue');
    el.statusRight = document.querySelector('.status-right');
    el.btnReconnectCancel = $('btn-reconnect-cancel');
    el.loopPill = $('loop-pill');
    el.loopPillText = $('loop-pill-text');
    el.autosaveChip = $('autosave-chip');
    el.statusError = $('status-error');
    el.statusErrorText = $('status-error-text');
    el.btnErrorDetails = $('btn-error-details');
  }

  // ---- 调试设施（仅 debug 构建日志生效；release 无输出） ---------------------

  async function setupDev() {
    try { dev.flags = await ipc.devFlags(); } catch (_) { /* keep defaults */ }
    dev.debug = !!(dev.flags && dev.flags.debug_build);
    dev.log = (line) => {
      if (!dev.debug) return;
      try { ipc.debugLog(String(line)).catch(() => {}); } catch (_) { /* ignore */ }
    };
    dev.rects = (tag) => {
      if (!dev.debug) return;
      try {
        const out = {};
        document.querySelectorAll('[id]').forEach((n) => {
          const r = n.getBoundingClientRect();
          if (r.width >= 1 && r.height >= 1) {
            const x = Math.round(r.left + r.width / 2);
            const y = Math.round(r.top + r.height / 2);
            if (x >= 0 && y >= 0 && x <= window.innerWidth && y <= window.innerHeight) out[n.id] = [x, y];
          }
        });
        dev.log((tag ? 'RECTS:' + tag : 'RECTS') + ' ' + JSON.stringify(out));
      } catch (e) { /* ignore */ }
    };
    C.dev = dev;
  }

  // ---- 配置映射 / 序列化 -----------------------------------------------------

  function receiveSettingsFromConfig(cfg) {
    const r = (cfg && cfg.receive) || {};
    return {
      timestamp: r.timestamp !== false,
      split: r.split === 'window' ? 'window' : 'line',
      windowMs: Number(r.window_ms) || 20,
      hexMode: !!r.hex_mode,
      encoding: F.normalizeEncoding(r.encoding),
      timestampFormat: r.timestamp_format || 'hms.ms',
      autoWrap: r.auto_wrap !== false,
      autoScroll: r.auto_scroll !== false,
      bufferMaxBytes: Number(r.buffer_max_bytes) || 256 * 1024,
      echo: r.echo !== false,
      showTx: r.show_tx !== false,
    };
  }

  function serialParams() {
    const c = (store.state.config && store.state.config.serial) || {};
    return {
      port: c.port || (el.portSelect && el.portSelect.value) || '',
      baud: Number(c.baud) || 115200,
      data_bits: Number(c.data_bits) || 8,
      stop_bits: Number(c.stop_bits) || 1,
      parity: c.parity || 'none',
      flow: c.flow || 'none',
      dtr: c.dtr_on_open !== false,
      rts: c.rts_on_open !== false,
    };
  }

  function validBaud(v) {
    return Number.isInteger(v) && v >= 1 && v <= 4294967295;
  }

  function parityLetter(p) {
    switch (p) {
      case 'odd': return 'O';
      case 'even': return 'E';
      case 'mark': return 'M';
      case 'space': return 'S';
      default: return 'N';
    }
  }

  function fmtParams(p) {
    return String(p.data_bits || 8) + parityLetter(p.parity) + String(p.stop_bits || 1);
  }

  function serialKey(s) {
    const c = s || {};
    return [c.port || '', c.baud || 115200, c.data_bits || 8, c.stop_bits || 1, c.parity || 'none', c.flow || 'none', c.dtr_on_open !== false, c.rts_on_open !== false].join('|');
  }

  function isOpen() {
    return !!(store.state.conn && store.state.conn.state === 'open');
  }

  function uiStateSummary(cfg) {
    const ui = cfg.ui || {};
    const groups = (cfg.quick && cfg.quick.groups) || [];
    return {
      theme: cfg.theme,
      lang: cfg.lang,
      always_on_top: !!cfg.always_on_top,
      window: cfg.window,
      ui: {
        quick_panel_visible: ui.quick_panel_visible !== false,
        quick_panel_width: ui.quick_panel_width,
        diagnostics_visible: !!ui.diagnostics_visible,
        diagnostics_width: ui.diagnostics_width,
        send_panel_height: ui.send_panel_height,
        send_collapsed: !!ui.send_collapsed,
        font_family: ui.font_family,
        font_size: ui.font_size,
        term_font_size: ui.term_font_size == null ? 13 : ui.term_font_size,
      },
      quick: { groups: groups.length, buttons: groups.reduce((n, g) => n + ((g.buttons || []).length), 0) },
      history: (cfg.history || []).length,
      send: {
        mode: cfg.send && cfg.send.mode,
        newline: cfg.send && cfg.send.newline,
        append_checksum: cfg.send && cfg.send.append_checksum,
        checksum_byte_order: cfg.send && cfg.send.checksum_byte_order,
        crc16_poly: cfg.send && cfg.send.crc16_poly,
        crc16_init: cfg.send && cfg.send.crc16_init,
        crc16_xorout: cfg.send && cfg.send.crc16_xorout,
        crc16_refin: cfg.send && cfg.send.crc16_refin,
        crc16_refout: cfg.send && cfg.send.crc16_refout,
        history_limit: cfg.send && cfg.send.history_limit,
        loop_min_interval_ms: cfg.send && cfg.send.loop_min_interval_ms,
        file_send_policy: cfg.send && cfg.send.file_send_policy,
        write_timeout_ms: cfg.send && cfg.send.write_timeout_ms,
      },
      loops: (store.state.loops || []).map((l) => ({ id: l.id, interval_ms: l.interval_ms, sent: l.sent, skipped: l.skipped, active: l.active })),
      fileSend: store.state.fileSend
        ? {
            active: !!store.state.fileSend.active,
            done: !!store.state.fileSend.done,
            paused: !!store.state.fileSend.paused,
            path: store.state.fileSend.path || '',
            name: store.state.fileSend.name || '',
            size: Number(store.state.fileSend.size) || 0,
            sent: Number(store.state.fileSend.sent) || 0,
            total: Number(store.state.fileSend.total) || 0,
            rate_bps: Number(store.state.fileSend.rate_bps) || 0,
            canceled: !!store.state.fileSend.canceled,
            error: store.state.fileSend.error || null,
          }
        : null,
      reconnect: store.state.reconnect
        ? { status: store.state.reconnect.status, attempt: Number(store.state.reconnect.attempt) || 0, max: Number(store.state.reconnect.max) || 0, interval_ms: Number(store.state.reconnect.interval_ms) || 0, port: store.state.reconnect.port || '', last_result: store.state.reconnect.last_result || '', last_error: store.state.reconnect.last_error || null }
        : null,
      port_infos: (store.state.ports || []).map((p) => ({ port: p.port, vid: p.vid == null ? null : p.vid, pid: p.pid == null ? null : p.pid, serial: p.serial || null, manufacturer: p.manufacturer || null, product: p.product || null, driver_path: p.driver_path || null })),
      status: {
        text: el.statusText ? el.statusText.textContent : '',
        dot: el.statusDot ? el.statusDot.className : '',
        reconnect_cancel: !!(el.btnReconnectCancel && !el.btnReconnectCancel.classList.contains('hidden')),
      },
      conn: store.state.conn,
      ports: (store.state.ports || []).map((p) => p.port),
      classes: {
        closed: el.app.classList.contains('closed'),
        quick_collapsed: el.app.classList.contains('quick-collapsed'),
        send_collapsed: el.app.classList.contains('send-collapsed'),
        // 布局已改为“展开即始终紧凑”；send_compact 保留旧调试字段语义（<168px），
        // 实际恒定紧凑状态见 send_always_compact。
        send_compact: !el.app.classList.contains('send-collapsed') && Number(ui.send_panel_height) < 168,
        send_always_compact: !el.app.classList.contains('send-collapsed'),
        send_two_row: isSendTwoRow(),
        diag_hidden: el.diagPanel ? el.diagPanel.classList.contains('hidden') : null,
        loop_pill: !!(el.loopPill && !el.loopPill.classList.contains('hidden')),
      },
      receive: {
        timestamp: cfg.receive && cfg.receive.timestamp,
        split: cfg.receive && cfg.receive.split,
        hex: cfg.receive && cfg.receive.hex_mode,
        local_echo: !cfg.receive || cfg.receive.echo !== false,
        show_tx: !cfg.receive || cfg.receive.show_tx !== false,
        auto_save: !!(cfg.receive && cfg.receive.auto_save),
        auto_save_path: (cfg.receive && cfg.receive.auto_save_path) || '',
      },
      serial_auto_open: !!(cfg.serial && cfg.serial.auto_open),
      autosave: normalizeAutosave(store.state.autosave),
      tab: activeTab,
      terminal: C.terminal && typeof C.terminal.state === 'function' ? C.terminal.state() : null,
    };
  }

  // ---- 配置保存 / 应用 -------------------------------------------------------

  function scheduleSaveConfig() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveConfigNow().catch((err) => { C.ui.reportError(err, t('set.saveFailed')); });
    }, 600);
  }

  async function saveConfigNow() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    if (!store.state.config) return;
    await ipc.setConfig(JSON.parse(JSON.stringify(store.state.config)));
  }

  function updateConfig(mutator) {
    const cur = store.state.config;
    if (!cur) return null;
    let next;
    try {
      next = JSON.parse(JSON.stringify(cur));
      mutator(next);
    } catch (err) {
      console.error('[config] update failed:', err);
      return null;
    }
    store.setConfig(next);
    scheduleSaveConfig();
    return next;
  }

  function updateThemeIcon() {
    const cfg = store.state.config || {};
    const mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
    const resolved = cfg.theme === 'system' ? (mq && mq.matches ? 'dark' : 'light') : (cfg.theme || 'dark');
    if (el.themeIcon) {
      const use = el.themeIcon.querySelector('use');
      if (use) use.setAttribute('href', resolved === 'dark' ? '#i-sun' : '#i-moon');
    }
  }

  // ---- 自绘标题栏窗口控制 ----------------------------------------------------

  function renderTitlebarTitle() {
    if (!el.titlebarTitle) return;
    const ver = String(store.state.version || '1.1.0').replace(/^v/i, '') || '1.1.0';
    el.titlebarTitle.textContent = 'Comet ' + ver;
  }

  function renderWinMaxButton() {
    if (el.winMaxIcon) {
      el.winMaxIcon.setAttribute('href', winMaximized ? '#i-win-restore' : '#i-win-max');
    }
    if (el.btnWinMax) {
      const label = t(winMaximized ? 'win.restore' : 'win.maximize');
      el.btnWinMax.title = label;
      el.btnWinMax.setAttribute('aria-label', label);
    }
  }

  function setWinMaximized(max) {
    winMaximized = !!max;
    renderWinMaxButton();
  }

  async function syncWinMaximized() {
    if (!ipc || typeof ipc.windowIsMaximized !== 'function') return;
    try {
      const max = await ipc.windowIsMaximized();
      setWinMaximized(max);
    } catch (_) { /* ignore */ }
  }

  function scheduleWinMaxSync() {
    clearTimeout(winMaxSyncTimer);
    winMaxSyncTimer = setTimeout(() => { winMaxSyncTimer = 0; syncWinMaximized(); }, 80);
  }

  async function toggleWinMaximized() {
    if (!ipc || typeof ipc.windowToggleMaximize !== 'function') return;
    titleLastMaxToggleAt = Date.now();
    try {
      const max = await ipc.windowToggleMaximize();
      setWinMaximized(max);
    } catch (_) {
      scheduleWinMaxSync();
    }
  }

  function bindWindowChrome() {
    if (el.titlebarDrag) {
      el.titlebarDrag.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        const now = Date.now();
        if (now - titleLastClickAt < 360) {
          titleLastClickAt = 0;
          e.preventDefault();
          toggleWinMaximized();
          return;
        }
        titleLastClickAt = now;
        e.preventDefault();
        if (ipc && typeof ipc.windowStartDrag === 'function') {
          try {
            const res = ipc.windowStartDrag();
            if (res && typeof res.catch === 'function') res.catch(() => {});
          } catch (_) { /* ignore */ }
        }
      });
      el.titlebarDrag.addEventListener('dblclick', (e) => {
        e.preventDefault();
        if (Date.now() - titleLastMaxToggleAt > 500) toggleWinMaximized();
      });
    }
    if (el.btnWinMin) {
      el.btnWinMin.addEventListener('click', () => {
        if (ipc && typeof ipc.windowMinimize === 'function') {
          try { ipc.windowMinimize().catch(() => {}); } catch (_) { /* ignore */ }
        }
      });
    }
    if (el.btnWinMax) {
      el.btnWinMax.addEventListener('click', () => { toggleWinMaximized(); });
    }
    if (el.btnWinClose) {
      el.btnWinClose.addEventListener('click', () => {
        if (ipc && typeof ipc.windowClose === 'function') {
          try { ipc.windowClose().catch(() => {}); } catch (_) { /* ignore */ }
        }
      });
    }
    window.addEventListener('resize', scheduleWinMaxSync);
    renderWinMaxButton();
    syncWinMaximized();
  }

  // 发送区最小拖动高度：按实际 DOM 尺寸自动推导（顶边框 + 实际顶栏高度 + 主体上下 padding + 文本框最小高度）
  function sendMinHeight() {
    const panel = el.sendPanel;
    if (!panel) return SEND_MIN_H_FALLBACK;
    const top = panel.querySelector('.send-top');
    const main = panel.querySelector('.send-main');
    if (!top || !main) return SEND_MIN_H_FALLBACK;
    const pcs = getComputedStyle(panel);
    const mcs = getComputedStyle(main);
    const textMin = parseFloat(pcs.getPropertyValue('--send-text-min-h')) || 24;
    return Math.ceil(
      (parseFloat(pcs.borderTopWidth) || 0) +
      top.getBoundingClientRect().height +
      (parseFloat(mcs.paddingTop) || 0) +
      (parseFloat(mcs.paddingBottom) || 0) +
      textMin
    );
  }

  // 读取当前布局结果（仅供调试状态使用；布局切换本身由 CSS 容器查询完成）：
  // 与 send.css 容器查询同一口径：主体内容区高度 >= 文本框最小高 + 按钮行高 + 行间距。
  function isSendTwoRow() {
    const main = el.sendPanel ? el.sendPanel.querySelector('.send-main') : null;
    if (!main) return false;
    const mcs = getComputedStyle(main);
    const contentH = main.getBoundingClientRect().height - (parseFloat(mcs.paddingTop) || 0) - (parseFloat(mcs.paddingBottom) || 0);
    const pcs = getComputedStyle(el.sendPanel);
    const need =
      (parseFloat(pcs.getPropertyValue('--send-text-min-h')) || 24) +
      (parseFloat(pcs.getPropertyValue('--send-action-row-h')) || 24) +
      (parseFloat(pcs.getPropertyValue('--send-row-gap')) || 7);
    return contentH >= need;
  }

  function applyLayout(cfg) {
    const ui = (cfg && cfg.ui) || {};
    const qw = clamp(ui.quick_panel_width == null ? 176 : ui.quick_panel_width, 140, 280);
    const dw = clamp(ui.diagnostics_width == null ? 264 : ui.diagnostics_width, 190, 400);
    el.app.style.setProperty('--quick-w', qw + 'px');
    el.app.style.setProperty('--diag-w', dw + 'px');

    // 面板显隐/折叠只由用户配置决定；拖动窗口缩放不再自动隐藏快捷面板或自动折叠发送区
    const quickVisible = ui.quick_panel_visible !== false;
    el.app.classList.toggle('quick-collapsed', !quickVisible);

    const sendCollapsed = !!ui.send_collapsed;
    // 先应用折叠态再测顶栏高度：折叠态顶栏 40px 不应影响展开时的最小高度计算
    el.app.classList.toggle('send-collapsed', sendCollapsed);
    const sh = clamp(ui.send_panel_height == null ? 172 : ui.send_panel_height, sendMinHeight(), 320);
    el.app.style.setProperty('--send-h', sh + 'px');
    // 始终紧凑布局：发送区展开时 send-compact 恒为 true（不再按高度切换）；顶栏高度不随之变化（固定 36px）
    el.app.classList.toggle('send-compact', !sendCollapsed);
    // 同行/两行布局不在这里切换：由 send.css 的 @container send-body 按主体内容区高度自动决定

    const diagVisible = !!ui.diagnostics_visible;
    if (el.diagPanel) el.diagPanel.classList.toggle('hidden', !diagVisible);
    if (el.diagSplitter) el.diagSplitter.classList.toggle('hidden', !diagVisible);

    if (el.btnSidebar) el.btnSidebar.classList.toggle('on', !!ui.quick_panel_visible);
    if (el.btnDiag) el.btnDiag.classList.toggle('on', diagVisible);
    if (dev.debug) {
      clearTimeout(layoutRectTimer);
      layoutRectTimer = setTimeout(() => { try { dev.rects('ui'); } catch (_) { /* ignore */ } }, 160);
    }
  }

  // ---- 工具栏自适应紧凑：只在横向空间不足时逐级隐藏/收起 ----------------

  function setToolbarCompactDom(level) {
    const bar = el.toolbar;
    if (!bar) return;
    bar.classList.toggle('tb-compact-1', level >= 1);
    bar.classList.toggle('tb-compact-2', level >= 2);
    bar.classList.toggle('tb-compact-3', level >= 3);
    if (!el.paramsGroup || !el.paramsMoreList || !el.paramFields) return;
    for (let i = 0; i < el.paramFields.length; i += 1) {
      const f = el.paramFields[i];
      if (level >= 3) {
        if (f.parentNode !== el.paramsMoreList) el.paramsMoreList.appendChild(f);
      } else if (f.parentNode !== el.paramsGroup) {
        el.paramsGroup.appendChild(f);
      }
    }
  }

  function updateToolbarCompact(force) {
    if (!el.toolbar || el.toolbar.clientWidth <= 0) return;
    const lang = (store.state.config && store.state.config.lang) || 'zh';
    const sig = el.toolbar.clientWidth + '|' + lang;
    if (!force && sig === toolbarCompactSig) return;
    toolbarCompactSig = sig;
    const prev = toolbarCompactLevel;
    let chosen = 3;
    let fit = false;
    for (let lvl = 0; lvl <= 3; lvl += 1) {
      setToolbarCompactDom(lvl);
      const overflow = el.toolbar.scrollWidth > el.toolbar.clientWidth + 0.5;
      // 从紧凑恢复时要求弹性留白至少多出 4px，避免临界宽度反复抖动
      const slack = lvl < prev ? 4 : 0;
      const spacerW = el.toolbarSpacer ? el.toolbarSpacer.getBoundingClientRect().width : 0;
      if (!overflow && (slack === 0 || spacerW >= 4 + slack)) {
        chosen = lvl;
        fit = true;
        break;
      }
    }
    if (!fit) {
      chosen = 3;
      setToolbarCompactDom(3);
    }
    if (chosen !== prev) {
      closeMenus();
      toolbarCompactLevel = chosen;
      if (dev.debug) {
        dev.log('TOOLBAR compact=' + chosen + ' client=' + el.toolbar.clientWidth + ' scroll=' + el.toolbar.scrollWidth + ' lang=' + lang);
      }
    }
  }

  function scheduleToolbarCompact(force) {
    if (force) toolbarCompactForce = true;
    if (toolbarCompactRaf) return;
    toolbarCompactRaf = requestAnimationFrame(() => {
      toolbarCompactRaf = 0;
      const f = toolbarCompactForce;
      toolbarCompactForce = false;
      updateToolbarCompact(f);
    });
  }

  function initToolbarCompact() {
    if (!el.toolbar) return;
    if (typeof ResizeObserver !== 'undefined' && !toolbarCompactObserver) {
      toolbarCompactObserver = new ResizeObserver(() => scheduleToolbarCompact());
      toolbarCompactObserver.observe(el.toolbar);
    }
    updateToolbarCompact(true);
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => scheduleToolbarCompact(true)).catch(() => {});
    }
  }

  function applyConfig() {
    const cfg = store.state.config;
    if (!cfg || !el.app) return;
    const prev = lastApplied;

    document.documentElement.dataset.theme = cfg.theme || 'system';
    el.app.dataset.theme = cfg.theme || 'system';
    el.app.dataset.lang = cfg.lang || 'zh';
    if (el.langLabel) el.langLabel.textContent = cfg.lang === 'en' ? '中' : 'EN';
    i18n.apply(document);
    if (!prev || prev.lang !== cfg.lang) scheduleToolbarCompact(true);
    updateThemeIcon();
    renderWinMaxButton();
    applyLayout(cfg);

    const ui = cfg.ui || {};
    const recvSettings = receiveSettingsFromConfig(cfg);
    if (C.terminal && typeof C.terminal.apply === 'function') {
      C.terminal.apply({
        fontSize: ui.term_font_size == null ? 13 : ui.term_font_size,
        theme: C.terminal.readTheme(),
        localEcho: recvSettings.echo,
        encoding: recvSettings.encoding,
      });
    }
    if (lv) {
      lv.setAppearance({ fontFamily: ui.font_family || 'mono', fontSize: ui.font_size == null ? 14 : ui.font_size });
      try { lv.configure(recvSettings); } catch (e) { console.error('[main] lv.configure:', e); }
      syncReceiveControls();
    }
    renderReceiveToolbar();
    renderAutosave();

    renderPortOptions();
    syncSerialControls(cfg);
    renderLoopPill();

    const sk = serialKey(cfg.serial || {});
    if (prev && lastSerialKey !== null && C.reconnect && C.reconnect.isActive()) {
      const oldS = prev.serial || {};
      const newS = cfg.serial || {};
      if (!newS.reconnect || sk !== lastSerialKey || oldS.reconnect_interval_ms !== newS.reconnect_interval_ms || oldS.reconnect_max_attempts !== newS.reconnect_max_attempts) {
        C.reconnect.cancel('config');
        renderConn();
        renderStatus();
      }
    }
    if (prev && lastSerialKey !== null && sk !== lastSerialKey) {
      if (pendingClose) {
        // 正在关闭：无需重开，下次打开使用最新参数
      } else if (pendingOpen) {
        // 打开/重开进行中：finishOpen 会对比已生效参数并按需补一次 reopen
      } else if (isOpen()) {
        scheduleReopen();
      }
    }
    lastSerialKey = sk;

    if (prev && !!prev.always_on_top !== !!cfg.always_on_top) {
      ipc.setAlwaysOnTop(!!cfg.always_on_top).catch(() => {});
    }
    if (el.btnPin) {
      el.btnPin.classList.toggle('on', !!cfg.always_on_top);
      const title = cfg.always_on_top ? t('tb.pinOn') : t('tb.pin');
      el.btnPin.title = title;
      el.btnPin.setAttribute('aria-label', title);
    }

    renderConn();
    renderPauseButton();
    renderChips();
    renderEmptyText();
    renderStatus();
    if (C.ui && C.ui.refreshErrorChip) C.ui.refreshErrorChip();
    if (dev.debug) dev.log('STATE ' + JSON.stringify(uiStateSummary(cfg)));
    lastApplied = JSON.parse(JSON.stringify(cfg));
  }

  function onWindowGeometry(g) {
    if (!g) return;
    // 仅窗口位置/尺寸/最大化状态确实变化时清除双击计时（避免快速拖动后误判双击；
    // 同时避免最大化窗口点击标题栏时因相同几何事件打断双击检测）
    const pg = lastGeom;
    if (pg) {
      const moved = Math.abs((Number(g.x) || 0) - (Number(pg.x) || 0)) > 1 ||
        Math.abs((Number(g.y) || 0) - (Number(pg.y) || 0)) > 1 ||
        Math.abs((Number(g.width) || 0) - (Number(pg.width) || 0)) > 1 ||
        Math.abs((Number(g.height) || 0) - (Number(pg.height) || 0)) > 1;
      if (moved) titleLastClickAt = 0;
    }
    const cfg = store.state.config;
    if (!cfg) return;
    if (!cfg.window) cfg.window = { width: 0, height: 0, x: 0, y: 0, maximized: false };
    if (g.maximized) {
      cfg.window.maximized = true;
    } else {
      cfg.window.width = Math.round(Number(g.width) || cfg.window.width || 0);
      cfg.window.height = Math.round(Number(g.height) || cfg.window.height || 0);
      cfg.window.x = Math.round(Number(g.x) || 0);
      cfg.window.y = Math.round(Number(g.y) || 0);
      cfg.window.maximized = false;
    }
    lastGeom = g;
    scheduleSaveConfig();
  }

  // ---- 渲染：连接 / 状态栏 / chips / 控件同步 --------------------------------

  function renderPortOptions() {
    if (!el.portSelect) return;
    const cfg = store.state.config;
    if (!cfg) return;
    const ports = store.state.ports || [];
    const want = (cfg.serial && cfg.serial.port) || '';
    const exists = want && ports.some((p) => p.port === want);
    el.portSelect.textContent = '';
    if (want && !exists) {
      const opt = document.createElement('option');
      opt.value = want;
      opt.textContent = want + ' · ' + t('tb.portMissing');
      el.portSelect.appendChild(opt);
    }
    if (!ports.length && !want) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = t('tb.noPorts');
      el.portSelect.appendChild(opt);
    }
    for (const p of ports) {
      const opt = document.createElement('option');
      opt.value = p.port;
      const extra = p.product || p.manufacturer || (p.vid != null ? 'USB ' + Number(p.vid).toString(16).toUpperCase() : '');
      opt.textContent = extra ? p.port + ' · ' + extra : p.port;
      el.portSelect.appendChild(opt);
    }
    el.portSelect.value = want || (ports[0] ? ports[0].port : '');
    const hasPort = !!el.portSelect.value;
    if (el.btnPortInfo) el.btnPortInfo.disabled = !hasPort;
    if (el.btnPortMore) el.btnPortMore.disabled = !hasPort;
    if (el.portMoreInfo) el.portMoreInfo.disabled = !hasPort;
  }

  function openPortInfo() {
    if (!el.portSelect || !el.portSelect.value) { C.ui.toast(t('tb.noPort'), 'warn'); return; }
    C.ui.openModal('portinfo');
  }

  function syncSerialControls(cfg) {
    const s = (cfg && cfg.serial) || {};
    if (!el.portSelect) return;
    renderPortOptions();
    if (el.baudInput && document.activeElement !== el.baudInput) {
      el.baudInput.value = String(s.baud == null ? 115200 : s.baud);
      el.baudInput.classList.remove('invalid');
    }
    updateBaudMenuState();
    const setVal = (node, v) => { if (node && node.value !== String(v)) node.value = String(v); };
    setVal(el.selectDataBits, s.data_bits == null ? 8 : s.data_bits);
    setVal(el.selectStopBits, s.stop_bits == null ? 1 : s.stop_bits);
    setVal(el.selectParity, s.parity || 'none');
    setVal(el.selectFlow, s.flow || 'none');
    if (el.chkReconnect) el.chkReconnect.checked = !!s.reconnect;
  }

  function syncReceiveControls() {
    if (!lv) return;
    const s = lv.settings;
    const setCheck = (node, v) => { if (node) node.checked = !!v; };
    setCheck(el.chkTimestamp, s.timestamp);
    setCheck(el.chkSplit, s.split === 'window');
    if (el.splitWrap) el.splitWrap.classList.toggle('hidden', !s.timestamp);
    if (el.windowField) el.windowField.classList.toggle('hidden', !(s.timestamp && s.split === 'window'));
    if (el.windowInput && document.activeElement !== el.windowInput) {
      el.windowInput.value = String(s.windowMs);
      el.windowInput.classList.remove('invalid');
    }
    setCheck(el.chkWrap, s.autoWrap);
    setCheck(el.chkAutoscroll, s.autoScroll);
    setCheck(el.chkLogTx, s.showTx !== false);
    setCheck(el.chkLocalEcho, s.echo !== false);
    if (el.encSelect) {
      el.encSelect.value = s.encoding;
      el.encSelect.disabled = !!s.hexMode;
    }
    if (el.modeSeg) {
      el.modeSeg.querySelectorAll('button').forEach((b) => {
        b.classList.toggle('active', (b.dataset.mode === 'hex') === !!s.hexMode);
      });
    }
  }

  /** G4：状态栏循环胶囊（文件发送期间显示暂停文案）。 */
  /** 接收区共用工具栏：清空/复制按当前页签分派语义（日志：清空确认/复制菜单；终端：清屏/复制全部）。 */
  function renderReceiveToolbar() {
    const isTerm = activeTab === 'term';
    if (el.btnClear) {
      const label = isTerm ? t('term.clear') : t('rx.clear');
      el.btnClear.textContent = label;
      el.btnClear.title = isTerm ? t('term.clearTitle') : '';
      el.btnClear.setAttribute('aria-label', label);
    }
    if (el.btnCopy) {
      const label = isTerm ? t('term.copyAll') : t('rx.copy');
      const sp = el.btnCopy.querySelector('span');
      if (sp) sp.textContent = label;
      const caret = el.btnCopy.querySelector('.icon-caret');
      if (caret) caret.classList.toggle('hidden', isTerm);
      el.btnCopy.title = isTerm ? t('term.copyAllTitle') : '';
      el.btnCopy.setAttribute('aria-label', label);
      el.btnCopy.setAttribute('aria-haspopup', isTerm ? 'false' : 'menu');
      el.btnCopy.setAttribute('aria-expanded', 'false');
    }
  }

  function renderLoopPill() {
    if (!el.loopPill) return;
    const loops = (store.state.loops || []).filter((l) => l && l.active !== false);
    if (!loops.length) {
      el.loopPill.classList.add('hidden');
      return;
    }
    const interval = loops[0].interval_ms || 1000;
    const f = store.state.fileSend;
    const fileActive = !!(f && f.active);
    if (el.loopPillText) {
      el.loopPillText.textContent = fileActive
        ? t('status.loopPausedFile', { ms: interval })
        : t('status.loopPill', { ms: interval });
    }
    el.loopPill.classList.remove('hidden');
  }

  function resetTransferState() {
    if ((store.state.loops || []).length) store.setLoops([]);
    if (C.sendpanel && typeof C.sendpanel.cancelLoopRestart === 'function') C.sendpanel.cancelLoopRestart();
    const f = store.state.fileSend;
    if (f && f.active) {
      store.setFileSend(Object.assign({}, f, { active: false, paused: false, done: true, canceled: true }));
    }
    renderLoopPill();
  }

  // ---- G7：接收原始字节自动保存 -----------------------------------------------

  function normalizeAutosave(payload) {
    const p = payload || {};
    return {
      active: !!p.active,
      path: p.path == null ? '' : String(p.path),
      name: p.name == null ? '' : String(p.name),
      bytes: Number(p.bytes) || 0,
      file_bytes: Number(p.file_bytes) || 0,
      segments: Number(p.segments) || 0,
      error: p.error == null ? null : String(p.error),
    };
  }

  let lastAutosaveError = '';

  function onAutosaveStatus(payload) {
    const snap = normalizeAutosave(payload);
    store.setAutosave(snap);
    renderAutosave();
    dev.log('AUTOSAVE ' + JSON.stringify({
      active: snap.active,
      name: snap.name,
      bytes: snap.bytes,
      file_bytes: snap.file_bytes,
      segments: snap.segments,
      error: snap.error || null,
    }));
    if (snap.error && snap.error !== lastAutosaveError) {
      lastAutosaveError = snap.error;
      store.addEvent(t('autosave.fileError', { msg: snap.error }), 'err');
      C.ui.reportError({ code: 'ERR_FILE_IO', context: snap.error }, t('autosave.failed'));
    } else if (!snap.error) {
      lastAutosaveError = '';
    }
  }

  function autosaveBaseName(snap) {
    if (snap.name) return snap.name;
    const p = String(snap.path || '');
    const parts = p.split(/[\\/]/);
    return parts[parts.length - 1] || 'auto';
  }

  function renderAutosave() {
    const snap = normalizeAutosave(store.state.autosave);
    const name = autosaveBaseName(snap);
    if (el.autosaveChip) {
      if (snap.active) {
        el.autosaveChip.textContent = t('autosave.chip', { name: name, bytes: F.formatBytes(snap.bytes) });
        el.autosaveChip.title = t('autosave.chipTitle', { path: snap.path || name });
        el.autosaveChip.classList.remove('hidden');
        el.autosaveChip.classList.toggle('warn', !!snap.error);
      } else {
        el.autosaveChip.classList.add('hidden');
        el.autosaveChip.textContent = '';
        el.autosaveChip.title = '';
      }
    }
    const btn = el.menuSave ? el.menuSave.querySelector('button[data-save="auto"]') : null;
    if (btn && !btn.disabled) {
      const label = snap.active ? t('rx.saveAutoOn', { name: name }) : t('rx.saveAuto');
      btn.textContent = label;
      btn.classList.toggle('active', snap.active);
      btn.setAttribute('aria-label', label);
    }
  }

  async function syncAutosave(enabled, path, append, opts) {
    const o = opts || {};
    const cur = normalizeAutosave(store.state.autosave);
    if (!enabled) {
      if (cur.active) {
        try {
          const res = normalizeAutosave(await ipc.autosaveStop());
          onAutosaveStatus(res);
          const msg = t('autosave.stopped', { name: res.name || autosaveBaseName(cur), bytes: F.formatBytes(res.bytes) });
          if (!o.silent) C.ui.toast(msg, 'ok');
          store.addEvent(msg, 'autosave');
        } catch (err) {
          C.ui.reportError(err, t('autosave.failed'));
          return false;
        }
      }
      return true;
    }
    const rawPath = path == null ? '' : String(path).trim();
    if (!rawPath) {
      if (!o.silent) C.ui.toast(t('autosave.noPath'), 'warn');
      return false;
    }
    if (cur.active && cur.path === rawPath) return true;
    try {
      const res = normalizeAutosave(await ipc.autosaveStart(rawPath, !!append));
      onAutosaveStatus(res);
      const msg = t(append ? 'autosave.resumed' : 'autosave.started', { name: res.name || rawPath });
      if (!o.silent) C.ui.toast(msg, 'ok');
      store.addEvent(msg, 'autosave');
      return true;
    } catch (err) {
      dev.log('AUTOSAVE failed ' + ((err && err.code) || String(err)));
      C.ui.reportError(err, t('autosave.failed'));
      return false;
    }
  }

  async function restoreAutosave() {
    try {
      const st = await ipc.autosaveStatus();
      if (st) onAutosaveStatus(st);
    } catch (_) { /* 后端未返回状态时按未启用处理 */ }
    const cfg = store.state.config || {};
    const r = cfg.receive || {};
    const cur = normalizeAutosave(store.state.autosave);
    if (r.auto_save === true) {
      const path = String(r.auto_save_path || '').trim();
      if (path && !cur.active) {
        dev.log('AUTOSAVE restore path=' + path);
        await syncAutosave(true, path, true, { silent: true });
      }
    } else if (cur.active) {
      await syncAutosave(false, '', false, { silent: true });
    }
    renderAutosave();
  }

  function ctlActionLabel(action) {
    const key =
      action === 'dtr_on' ? 'ctl.dtrOn' :
      action === 'dtr_off' ? 'ctl.dtrOff' :
      action === 'rts_on' ? 'ctl.rtsOn' :
      action === 'rts_off' ? 'ctl.rtsOff' :
      action === 'break_on' ? 'ctl.breakOn' :
      action === 'break_off' ? 'ctl.breakOff' : 'ctl.purge';
    return t(key);
  }

  function renderPortCtl() {
    const open = isOpen();
    if (el.btnPortCtl) {
      el.btnPortCtl.disabled = !open;
      el.btnPortCtl.title = open ? t('tb.portCtl') : t('send.needOpen');
      el.btnPortCtl.setAttribute('aria-label', t('tb.portCtl'));
    }
    const syncMenu = (menu, hideWhenClosed) => {
      if (!menu) return;
      if (hideWhenClosed && !open) menu.classList.add('hidden');
      menu.querySelectorAll('button[data-ctl]').forEach((b) => {
        const a = b.dataset.ctl;
        let on = false;
        if (a === 'dtr_on') on = ctlState.dtr;
        else if (a === 'dtr_off') on = !ctlState.dtr;
        else if (a === 'rts_on') on = ctlState.rts;
        else if (a === 'rts_off') on = !ctlState.rts;
        else if (a === 'break_on') on = ctlState.breakOn;
        else if (a === 'break_off') on = !ctlState.breakOn;
        b.classList.toggle('ctl-active', open && on);
        if (!hideWhenClosed) {
          b.disabled = !open;
          if (open) b.removeAttribute('title');
          else b.title = t('send.needOpen');
        }
      });
    };
    syncMenu(el.menuPortCtl, true);
    syncMenu(el.menuPortMore, false);
  }

  async function doControl(action) {
    if (!action) return;
    if (!isOpen()) {
      C.ui.toast(t('send.needOpen'), 'warn');
      return;
    }
    try {
      await ipc.control(action);
      if (action === 'dtr_on') ctlState.dtr = true;
      else if (action === 'dtr_off') ctlState.dtr = false;
      else if (action === 'rts_on') ctlState.rts = true;
      else if (action === 'rts_off') ctlState.rts = false;
      else if (action === 'break_on') ctlState.breakOn = true;
      else if (action === 'break_off') ctlState.breakOn = false;
      const msg = t('ctl.done', { action: ctlActionLabel(action) });
      C.ui.toast(msg, 'ok');
      store.addEvent(msg, 'ctl');
      dev.log('CTL ok ' + action + ' state=' + JSON.stringify(ctlState));
      renderPortCtl();
    } catch (err) {
      C.ui.reportError(err, t('ctl.failed'));
      dev.log('CTL err ' + action + ' ' + ((err && err.code) || ''));
    }
  }

  // ---- G5：自动重连 ------------------------------------------------------------

  function initReconnect() {
    if (!C.reconnect) return;
    C.reconnect.init({
      getConfig: () => store.state.config || {},
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
      now: () => Date.now(),
      tryOpen: async (params) => {
        const par = params || lastOpenParams || serialParams();
        if (!par || !par.port) return { ok: false, error: { code: 'ERR_PORT_NOT_FOUND' } };
        const p = { mode: 'reconnect', port: par.port, params: par };
        pendingOpen = p;
        renderConn();
        renderStatus();
        try {
          await ipc.openPort(par);
          saveConfigNow().catch(() => {});
          setTimeout(() => { if (pendingOpen === p) finishOpen(p); }, 420);
          return { ok: true };
        } catch (err) {
          if (pendingOpen === p) pendingOpen = null;
          renderConn();
          renderStatus();
          if (dev.debug) dev.log('RECONNECT attempt failed ' + ((err && err.code) || String(err)));
          return { ok: false, error: err };
        }
      },
      onState: (snap) => {
        store.setReconnect(snap);
        if (dev.debug) dev.log('RECONNECT state ' + JSON.stringify(snap));
      },
      onEvent: (ev, snap, extra) => {
        if (ev === 'start') {
          const sec = Math.max(1, Math.round((snap.interval_ms || 1000) / 1000));
          const text = t('log.reconnectStart', { interval: sec + 's', max: snap.max });
          C.app.addLogEvent(text, 'evt', { marker: true });
          store.addEvent(text, 'reconnect');
          if (dev.debug) dev.log('RECONNECT event start');
        } else if (ev === 'attemptFailed') {
          if (dev.debug) dev.log('RECONNECT event attemptFailed ' + snap.attempt + '/' + snap.max + ' ' + (extra || ''));
          store.addEvent(t('log.reconnectAttemptFailed', { n: snap.attempt, max: snap.max }), 'reconnect');
        } else if (ev === 'exhausted') {
          const text = t('log.reconnectFailed', { max: snap.max });
          C.app.addLogEvent(text, 'evt', { marker: true });
          store.addEvent(text, 'err');
          C.ui.toast(t('toast.reconnectFailed', { max: snap.max }), 'err');
          C.ui.reportError({ code: 'ERR_DEVICE_REMOVED', context: text }, '');
          if (dev.debug) dev.log('RECONNECT event exhausted');
          renderConn();
          renderStatus();
        } else if (ev === 'cancelled') {
          const text = t('log.reconnectCanceled');
          C.app.addLogEvent(text, 'evt', { marker: true });
          store.addEvent(text, 'reconnect');
          if (dev.debug) dev.log('RECONNECT event cancelled reason=' + (extra || ''));
        } else if (ev === 'success') {
          if (dev.debug) dev.log('RECONNECT event success');
        }
      },
    });
  }

  function maybeStartReconnect(errCode) {
    if (!C.reconnect) return false;
    if (C.reconnect.isActive()) return true;
    if (errCode && errCode !== 'ERR_DEVICE_REMOVED') return false;
    const cfg = store.state.config || {};
    const sc = cfg.serial || {};
    if (!sc.reconnect) return false;
    const params = lastOpenParams || serialParams();
    if (!params || !params.port) return false;
    if (dev.debug) dev.log('RECONNECT trigger port=' + params.port);
    return C.reconnect.start(params);
  }

  function renderConn() {
    const conn = store.state.conn || { state: 'closed' };
    const open = conn.state === 'open';
    const error = conn.state === 'error';
    const busyOpen = !!pendingOpen;
    const busyClose = !!pendingClose;
    el.app.classList.toggle('closed', !open);
    el.app.classList.toggle('conn-error', error && !open);
    if (el.btnOpen) {
      el.btnOpen.disabled = busyOpen || busyClose;
      el.btnOpen.textContent = busyOpen ? t('tb.opening') : busyClose ? t('tb.closing') : open ? t('tb.disconnect') : t('tb.open');
      el.btnOpen.setAttribute('aria-busy', busyOpen || busyClose ? 'true' : 'false');
    }
    if (el.portSelect) el.portSelect.disabled = busyOpen || busyClose;
    if (el.btnRefresh) el.btnRefresh.disabled = busyOpen || busyClose;
    const hasPort = !!(el.portSelect && el.portSelect.value);
    if (el.btnPortInfo) el.btnPortInfo.disabled = !hasPort;
    if (el.btnPortMore) el.btnPortMore.disabled = !hasPort;
    if (el.portMoreInfo) el.portMoreInfo.disabled = !hasPort;
    if (!hasPort && el.menuPortMore) {
      el.menuPortMore.classList.add('hidden');
      if (el.btnPortMore) el.btnPortMore.setAttribute('aria-expanded', 'false');
    }
    renderPortCtl();
    renderStatus();
  }

  function renderStatus() {
    const conn = store.state.conn || { state: 'closed' };
    const cfg = store.state.config || {};
    const rc = store.state.reconnect;
    const rcActive = !!(rc && (rc.status === 'waiting' || rc.status === 'attempting'));
    const rcExhausted = !!(rc && rc.status === 'exhausted');
    el.app.classList.toggle('reconnecting', rcActive);
    renderTitlebarTitle();
    if (el.statusDot) {
      el.statusDot.className = 'dot ' + (rcActive ? 'warn' : rcExhausted ? 'err' : pendingOpen ? 'warn' : conn.state === 'open' ? 'ok' : conn.state === 'error' ? 'err' : 'idle');
    }
    if (el.btnReconnectCancel) el.btnReconnectCancel.classList.toggle('hidden', !rcActive);
    if (el.statusText) {
      if (rcActive) {
        const n = Math.max(1, Math.min(rc.max, (Number(rc.attempt) || 0) + 1));
        const sec = Math.max(1, Math.round((rc.interval_ms || 1000) / 1000));
        el.statusText.textContent = t('status.reconnecting', { n: n, max: rc.max, sec: sec });
      } else if (rcExhausted) {
        el.statusText.textContent = t('status.reconnectFailed', { max: rc.max });
      } else if (pendingOpen) {
        el.statusText.textContent = t('status.opening', { port: pendingOpen.port || serialParams().port || '' });
      } else if (conn.state === 'open') {
        const par = serialParams();
        el.statusText.textContent = t('status.open', {
          port: conn.port || par.port,
          baud: par.baud,
          fmt: fmtParams(par),
          flow: t('flow.' + (par.flow || 'none')),
        });
      } else if (conn.state === 'error') {
        const le = C.ui && C.ui.getLastError ? C.ui.getLastError() : null;
        const code = (conn.error && conn.error.code) || (le && le.code) || 'ERR_INTERNAL';
        el.statusText.textContent = t('status.error', { text: i18n.errorText(code) });
      } else {
        el.statusText.textContent = t('status.closed');
      }
    }
    if (el.statusRx) el.statusRx.textContent = t('status.rx', { v: F.formatBytes((store.state.stats || {}).rx_bytes) });
    if (el.statusTx) el.statusTx.textContent = t('status.tx', { v: F.formatBytes((store.state.stats || {}).tx_bytes) });
    if (el.statusDrop) el.statusDrop.textContent = t('status.drop', { n: Number((store.state.stats || {}).dropped_chunks || 0) });
    if (el.statusQueue) el.statusQueue.textContent = t('status.queue', { n: Number((store.state.stats || {}).queue_len || 0) });
  }

  function renderChips() {
    const s = store.state.stats || {};
    if (el.rxChip) el.rxChip.textContent = F.formatBytesInt(s.rx_bytes);
    if (el.txChip) el.txChip.textContent = F.formatBytesInt(s.tx_bytes);
    if (el.dropVal) el.dropVal.textContent = String(Number(s.dropped_chunks || 0));
    if (el.dropChip) el.dropChip.classList.toggle('warn', Number(s.dropped_chunks || 0) > 0 || Number(s.overrun || 0) > 0);
    if (el.statusRx) el.statusRx.textContent = t('status.rx', { v: F.formatBytes(s.rx_bytes) });
    if (el.statusTx) el.statusTx.textContent = t('status.tx', { v: F.formatBytes(s.tx_bytes) });
    if (el.statusDrop) el.statusDrop.textContent = t('status.drop', { n: Number(s.dropped_chunks || 0) });
    if (el.statusQueue) el.statusQueue.textContent = t('status.queue', { n: Number(s.queue_len || 0) });
  }

  function renderPauseButton() {
    if (!el.btnPause || !lv) return;
    el.btnPause.textContent = lv.follow ? t('rx.pause') : t('rx.resume');
    el.btnPause.classList.toggle('primary', !lv.follow);
  }

  function renderEmptyText() {
    if (!el.logEmpty) return;
    el.logEmpty.textContent = isOpen() ? t('rx.emptyOpen') : t('rx.emptyClosed');
  }

  function onState() {
    if (!lv || !el.bufChip) return;
    renderPauseButton();
    const info = lv.getBufferInfo();
    el.bufChip.textContent = F.formatBufferMB(info.usedBytes, info.maxBytes);
    const chip = el.bufChip.closest('.stat-chip');
    if (chip) chip.classList.toggle('warn', info.maxBytes > 0 && info.usedBytes / info.maxBytes > 0.8);
  }

  // ---- 端口打开 / 关闭 / 重开（参数变更） -----------------------------------

  function finishOpen(p) {
    if (pendingOpen === p) pendingOpen = null;
    if (p.mode !== 'reopen') resetTransferState();
    if (p.mode !== 'reconnect' && C.reconnect) C.reconnect.reset();
    store.setConn({ state: 'open', port: p.port, error: null });
    C.ui.clearError();
    const par = p.params || serialParams();
    lastOpenParams = par;
    ctlState.dtr = par.dtr !== false;
    ctlState.rts = par.rts !== false;
    ctlState.breakOn = false;
    const fmt = fmtParams(par);
    const text = p.mode === 'reopen'
      ? t('log.paramReopened', { baud: par.baud, fmt })
      : p.mode === 'reconnect'
        ? t('log.reconnected', { port: p.port, baud: par.baud, fmt })
        : t('log.connected', { port: p.port, baud: par.baud, fmt, flow: t('flow.' + (par.flow || 'none')) });
    C.app.addLogEvent(text, 'evt', { marker: true });
    store.addEvent(text, p.mode === 'reconnect' ? 'reconnect' : 'conn');
    if (p.mode === 'reconnect') C.ui.toast(t('toast.reconnected', { port: p.port }), 'ok');
    if (lv) lv.jumpToLatest();
    renderConn();
    renderStatus();
    if (dev.debug) dev.log('OPEN ' + JSON.stringify({ mode: p.mode, port: p.port, params: par }));
    // 打开/重开过程中参数又被修改：待本次生效后自动按最新配置再重开一次
    const desired = serialParams();
    const needsAnotherReopen = serialKey(desired) !== serialKey(par) && !pendingClose && !(C.reconnect && C.reconnect.isActive());
    if (needsAnotherReopen) {
      scheduleReopen(60);
    } else if (p.mode === 'reopen' && C.sendpanel && typeof C.sendpanel.resumeLoopAfterReopen === 'function') {
      C.sendpanel.resumeLoopAfterReopen();
    }
  }

  function finishClosed(p) {
    if (pendingClose === p) pendingClose = null;
    // G6 边界：串口关闭先 flush 未闭合的残行/固定窗口包，再写关闭标记行（不丢尾字节）
    if (lv) lv.flushPending();
    const prevPort = (p && p.port) || (store.state.conn && store.state.conn.port) || (lastApplied && lastApplied.serial && lastApplied.serial.port) || '';
    store.setConn({ state: 'closed', port: null, error: null });
    resetTransferState();
    if (C.reconnect && !C.reconnect.isActive()) C.reconnect.reset();
    C.ui.clearError();
    const text = t('log.closed', { port: prevPort || '—' });
    C.app.addLogEvent(text, 'evt', { marker: true });
    store.addEvent(text, 'conn');
    renderConn();
    renderStatus();
    if (dev.debug) dev.log('CLOSED ' + prevPort);
  }

  async function openPort() {
    if (pendingOpen || pendingClose) return;
    if (C.reconnect && C.reconnect.isActive()) C.reconnect.cancel('manual');
    const par = serialParams();
    if (!par.port) { C.ui.toast(t('tb.noPort'), 'warn'); return; }
    if (!validBaud(par.baud)) {
      if (el.baudInput) el.baudInput.classList.add('invalid');
      C.ui.toast(t('tb.baudInvalid'), 'err');
      return;
    }
    const p = { mode: 'open', port: par.port, params: par };
    pendingOpen = p;
    renderConn();
    try {
      await ipc.openPort(par);
      C.ui.clearError();
      saveConfigNow().catch((err) => { C.ui.reportError(err, t('set.saveFailed')); });
      setTimeout(() => { if (pendingOpen === p) finishOpen(p); }, 500);
    } catch (err) {
      if (pendingOpen === p) pendingOpen = null;
      store.setConn({ state: 'error', port: null, error: err });
      C.ui.reportError(err, t('toast.openFailed'));
      renderConn();
      renderStatus();
    }
  }

  async function doReopen() {
    if (pendingOpen || pendingClose || !isOpen()) return;
    const par = serialParams();
    if (!par.port || !validBaud(par.baud)) return;
    const p = { mode: 'reopen', port: par.port, params: par };
    suppressClosedUntil = Date.now() + 2200;
    pendingOpen = p;
    renderConn();
    if (C.sendpanel && typeof C.sendpanel.onPortReopenStart === 'function') C.sendpanel.onPortReopenStart();
    try {
      await ipc.openPort(par);
      saveConfigNow().catch((err) => { C.ui.reportError(err, t('set.saveFailed')); });
      setTimeout(() => { if (pendingOpen === p) finishOpen(p); }, 500);
    } catch (err) {
      if (pendingOpen === p) pendingOpen = null;
      if (C.sendpanel && typeof C.sendpanel.cancelLoopRestart === 'function') C.sendpanel.cancelLoopRestart();
      store.setConn({ state: 'error', port: null, error: err });
      C.ui.reportError(err, t('toast.openFailed'));
      renderConn();
      renderStatus();
    }
  }

  function scheduleReopen(delay) {
    clearTimeout(reopenTimer);
    reopenTimer = setTimeout(() => { reopenTimer = 0; doReopen(); }, typeof delay === 'number' ? delay : 320);
  }

  async function closePort() {
    if (pendingOpen || pendingClose) return;
    if (C.reconnect && C.reconnect.isActive()) C.reconnect.cancel('close');
    const p = { port: (store.state.conn && store.state.conn.port) || serialParams().port };
    pendingClose = p;
    renderConn();
    try {
      await ipc.closePort();
      C.ui.clearError();
      setTimeout(() => { if (pendingClose === p) finishClosed(p); }, 400);
      const stats = await ipc.getStats().catch(() => null);
      if (stats) store.setStats(stats);
      renderChips();
      renderStatus();
    } catch (err) {
      if (pendingClose === p) pendingClose = null;
      C.ui.reportError(err, t('toast.closeFailed'));
      renderConn();
      renderStatus();
    }
  }

  async function togglePort() {
    if (pendingOpen || pendingClose) return;
    if (C.reconnect && C.reconnect.isActive() && !isOpen()) {
      C.reconnect.cancel('manual');
      renderConn();
      renderStatus();
    }
    if ((store.state.conn && store.state.conn.state === 'open') || isOpen()) await closePort();
    else await openPort();
  }

  function onPortState(payload) {
    if (!payload) return;
    if (dev.debug) dev.log('PORTSTATE ' + JSON.stringify({ state: payload.state, port: payload.port || null, code: (payload.error && payload.error.code) || null }));
    if (payload.state === 'open') {
      const port = payload.port || serialParams().port;
      if (pendingOpen && (!payload.port || payload.port === pendingOpen.port)) {
        finishOpen(pendingOpen);
      } else if (!pendingOpen) {
        finishOpen({ mode: 'open', port, params: serialParams() });
      }
      return;
    }
    if (payload.state === 'closed') {
      if (pendingOpen || Date.now() < suppressClosedUntil) return;
      finishClosed(pendingClose);
      return;
    }
    if (payload.state === 'error') {
      pendingOpen = null;
      pendingClose = null;
      resetTransferState();
      const err = payload.error || { code: 'ERR_DEVICE_REMOVED' };
      store.setConn({ state: 'error', port: null, error: err });
      if (lv) lv.flushPending();
      C.ui.reportError(err, t('err.title'));
      renderConn();
      renderStatus();
      if (err && err.code === 'ERR_DEVICE_REMOVED') maybeStartReconnect(err.code);
    }
  }

  function onPortsChanged(payload) {
    if (!payload || !Array.isArray(payload.ports)) return;
    store.setPorts(payload.ports);
    const cfg = store.state.config;
    if (cfg && cfg.serial && !cfg.serial.port && payload.ports.length) {
      updateConfig((c) => { if (!c.serial.port) c.serial.port = payload.ports[0].port; });
    } else {
      renderPortOptions();
      syncSerialControls(cfg);
    }
    const added = Array.isArray(payload.added) ? payload.added : [];
    const removed = Array.isArray(payload.removed) ? payload.removed : [];
    if (added.length || removed.length) {
      const parts = [];
      if (added.length) parts.push('+' + added.join(',+'));
      if (removed.length) parts.push('-' + removed.join(',-'));
      const msg = t('toast.portsHotplug', { list: parts.join(' ') });
      C.ui.toast(msg, removed.length ? 'warn' : 'ok');
      store.addEvent(msg, 'ports');
    }
    if (dev.debug) {
      dev.log('PORTS changed ' + JSON.stringify({ added: added, removed: removed, ports: payload.ports.map((p) => p.port) }));
      setTimeout(() => {
        try {
          dev.log('STATE ' + JSON.stringify(uiStateSummary(store.state.config)));
          dev.rects('ui');
        } catch (_) { /* ignore */ }
      }, 60);
    }
    renderConn();
  }

  async function refreshPorts(manual) {
    try {
      const prevList = (store.state.ports || []).map((p) => p.port);
      const prevJoined = prevList.join(',');
      const ports = (await ipc.listPorts()) || [];
      store.setPorts(ports);
      const cfg = store.state.config;
      // 未选择端口时自动选中第一个可用端口（不覆盖已保存/已选端口）
      if (cfg && cfg.serial && !cfg.serial.port && ports.length) {
        updateConfig((c) => { if (!c.serial.port) c.serial.port = ports[0].port; });
      } else {
        renderPortOptions();
        syncSerialControls(cfg);
      }
      const joined = ports.map((p) => p.port).join(',');
      if (manual || joined !== prevJoined) {
        if (ports.length) {
          const msg = t('toast.refreshed', { ports: ports.map((p) => p.port).join(', ') });
          C.ui.toast(msg, 'ok');
          store.addEvent(msg, 'ports');
        } else {
          C.ui.toast(t('toast.refreshedNone'), 'warn');
          store.addEvent(t('toast.refreshedNone'), 'ports');
        }
      }
      renderConn();
      return true;
    } catch (err) {
      C.ui.reportError(err, t('toast.refreshFailed'));
      return false;
    }
  }

  // ---- 发送（供 sendpanel/quickpanel 共用） ---------------------------------

  async function sendBytes(bytes, opts) {
    const o = opts || {};
    if (!isOpen()) {
      C.ui.toast(t('send.needOpen'), 'warn');
      return false;
    }
    if (!bytes || !bytes.length) {
      C.ui.toast(t('send.empty'), 'warn');
      return false;
    }
    try {
      await ipc.sendBytes(F.bytesToB64(bytes), o.mode || 'manual');
      C.ui.clearError();
      renderStatus();
      return true;
    } catch (err) {
      C.ui.reportError(err, o.prefix || t('send.failed'));
      renderStatus();
      return false;
    }
  }

  // ---- 日志导出 / 复制 / 清空 ------------------------------------------------

  function timestampName(ext) {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return 'comet-rx-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.' + ext;
  }

  async function exportTxt() {
    try {
      const text = lv.buildText({ includeTs: lv.settings.timestamp });
      if (!text) { C.ui.toast(t('rx.exportEmpty'), 'err'); return; }
      const path = await ipc.chooseSavePath('txt', timestampName('txt'));
      if (!path) return;
      const res = await ipc.saveBuffer({ path, format: 'txt', include_ts: lv.settings.timestamp, text });
      const msg = t('rx.exportTxtDone', { path: res.path, bytes: res.bytes });
      C.ui.toast(msg, 'ok');
      C.app.addLogEvent(msg, 'evt', { marker: true });
      store.addEvent(msg, 'export');
    } catch (err) {
      C.ui.reportError(err, t('rx.exportFailed'));
    }
  }

  async function exportBin() {
    try {
      const bytes = lv.buildBin();
      if (!bytes.length) { C.ui.toast(t('rx.exportEmpty'), 'err'); return; }
      const path = await ipc.chooseSavePath('bin', timestampName('bin'));
      if (!path) return;
      const res = await ipc.saveBuffer({ path, format: 'bin', include_ts: false, data_b64: F.bytesToB64(bytes) });
      const msg = t('rx.exportBinDone', { path: res.path, bytes: res.bytes });
      C.ui.toast(msg, 'ok');
      C.app.addLogEvent(msg, 'evt', { marker: true });
      store.addEvent(msg, 'export');
    } catch (err) {
      C.ui.reportError(err, t('rx.exportFailed'));
    }
  }

  async function copyView(mode) {
    const text = mode === 'visible' ? lv.visibleText() : lv.buildText({ includeTs: lv.settings.timestamp });
    if (!text) { C.ui.toast(t('rx.copyEmpty'), 'err'); return; }
    const ok = await C.ui.copyText(text);
    if (ok) {
      C.ui.toast(t(mode === 'visible' ? 'rx.copiedVisible' : 'rx.copiedAll', { chars: text.length }), 'ok');
      store.addEvent(mode === 'visible' ? t('rx.copyVisible') : t('rx.copyAll'), 'copy');
    } else {
      C.ui.toast(t('rx.copyFailed'), 'err');
    }
  }

  function clearReceive() {
    lv.clear();
    C.ui.toast(t('rx.clearDone'), 'ok');
    store.addEvent(t('rx.clearDone'), 'clear');
  }

  function logSelectionText() {
    if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return '';
    let sel = null;
    try { sel = window.getSelection(); } catch (_) { return ''; }
    if (!sel || !sel.rangeCount || sel.isCollapsed) return '';
    const range = sel.getRangeAt(0);
    if (!range) return '';
    const node = range.commonAncestorContainer;
    const elNode = node && node.nodeType === 1 ? node : (node && node.parentElement);
    if (!elNode || !el.logScroll || !el.logScroll.contains(elNode)) return '';
    return String(sel.toString() || '');
  }

  async function copyLogSelection(text) {
    const s = String(text == null ? '' : text);
    if (!s) return false;
    const ok = await C.ui.copyText(s);
    if (ok) {
      C.ui.toast(t('rx.copiedSelection', { chars: s.length }), 'ok');
      store.addEvent(t('common.copy'), 'copy');
    } else {
      C.ui.toast(t('rx.copyFailed'), 'err');
    }
    return ok;
  }

  // ---- 菜单 ------------------------------------------------------------------

  function closeMenus(except) {
    [el.menuSave, el.menuCopy].forEach((m) => { if (m && m !== except) m.classList.add('hidden'); });
    document.querySelectorAll('.menu').forEach((m) => {
      if (m !== except && m.id !== 'menu-save' && m.id !== 'menu-copy') m.classList.add('hidden');
    });
    if (el.btnSave && el.menuSave) el.btnSave.setAttribute('aria-expanded', (!el.menuSave.classList.contains('hidden')).toString());
    if (el.btnCopy && el.menuCopy) el.btnCopy.setAttribute('aria-expanded', (!el.menuCopy.classList.contains('hidden')).toString());
    if (el.btnPortCtl && el.menuPortCtl) el.btnPortCtl.setAttribute('aria-expanded', (!el.menuPortCtl.classList.contains('hidden')).toString());
    if (el.btnPortMore && el.menuPortMore) el.btnPortMore.setAttribute('aria-expanded', (!el.menuPortMore.classList.contains('hidden')).toString());
    if (el.btnParamsMore && el.menuParamsMore) el.btnParamsMore.setAttribute('aria-expanded', (!el.menuParamsMore.classList.contains('hidden')).toString());
    if (el.menuBaud && el.menuBaud.classList.contains('hidden')) {
      if (el.baudWrap) el.baudWrap.classList.remove('open');
      if (el.baudInput) el.baudInput.setAttribute('aria-expanded', 'false');
      baudHi = -1;
      baudNav = false;
      updateBaudMenuState();
    }
  }

  function bindMenus() {
    const toggle = (btn, menu) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = menu.classList.contains('hidden');
        closeMenus();
        if (willOpen) menu.classList.remove('hidden');
        btn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
        if (dev.debug) setTimeout(() => { try { dev.rects('ui'); } catch (_) { /* ignore */ } }, 80);
      });
    };
    toggle(el.btnSave, el.menuSave);
    if (el.btnCopy && el.menuCopy) {
      el.btnCopy.addEventListener('click', (e) => {
        e.stopPropagation();
        if (activeTab === 'term') {
          closeMenus();
          if (C.terminal && typeof C.terminal.copyAll === 'function') C.terminal.copyAll();
          return;
        }
        const willOpen = el.menuCopy.classList.contains('hidden');
        closeMenus();
        if (willOpen) el.menuCopy.classList.remove('hidden');
        el.btnCopy.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
        if (dev.debug) setTimeout(() => { try { dev.rects('ui'); } catch (_) { /* ignore */ } }, 80);
      });
    }
    if (el.btnPortCtl && el.menuPortCtl) toggle(el.btnPortCtl, el.menuPortCtl);
    if (el.btnPortMore && el.menuPortMore) toggle(el.btnPortMore, el.menuPortMore);
    if (el.btnParamsMore && el.menuParamsMore) toggle(el.btnParamsMore, el.menuParamsMore);

    const bindPortCtlMenu = (menu) => {
      if (!menu) return;
      menu.addEventListener('click', async (e) => {
        const info = e.target.closest('#port-more-info');
        if (info) {
          if (info.disabled) return;
          e.stopPropagation();
          closeMenus();
          openPortInfo();
          return;
        }
        const btn = e.target.closest('button[data-ctl]');
        if (!btn || btn.disabled) return;
        e.stopPropagation();
        closeMenus();
        await doControl(btn.dataset.ctl);
      });
    };
    bindPortCtlMenu(el.menuPortCtl);
    bindPortCtlMenu(el.menuPortMore);

    el.menuSave.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-save]');
      if (!btn || btn.disabled) return;
      e.stopPropagation();
      closeMenus();
      if (btn.dataset.save === 'txt') await exportTxt();
      else if (btn.dataset.save === 'bin') await exportBin();
      else if (btn.dataset.save === 'auto') {
        const snap = normalizeAutosave(store.state.autosave);
        if (snap.active) {
          const ok = await syncAutosave(false, '', false, {});
          if (ok) {
            updateConfig((c) => { if (c.receive) c.receive.auto_save = false; });
            saveConfigNow().catch(() => {});
          }
        } else {
          try {
            const path = await ipc.chooseSavePath('auto', timestampName('bin'));
            if (!path) return;
            const ok = await syncAutosave(true, path, false, {});
            if (ok) {
              updateConfig((c) => { if (c.receive) { c.receive.auto_save = true; c.receive.auto_save_path = path; } });
              saveConfigNow().catch(() => {});
            }
          } catch (err) {
            C.ui.reportError(err, t('autosave.failed'));
          }
        }
      }
    });
    el.menuCopy.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-copy]');
      if (!btn || btn.disabled) return;
      e.stopPropagation();
      closeMenus();
      await copyView(btn.dataset.copy);
    });
    document.addEventListener('click', (e) => {
      if (e.target && e.target.closest && (e.target.closest('.baud-wrap') || e.target.closest('#menu-params-more') || e.target.closest('.select-menu'))) return;
      closeMenus();
    });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenus(); });
  }

  // ---- 波特率组合框（可编辑输入 + 常用波特率下拉） ---------------------------

  function baudRawValid(raw) {
    const s = String(raw == null ? '' : raw).trim();
    const v = Number(s);
    return { s, v, ok: /^\d+$/.test(s) && validBaud(v) };
  }

  function updateBaudMenuState() {
    if (!el.menuBaud) return;
    const r = el.baudInput ? baudRawValid(el.baudInput.value) : { ok: false };
    const cur = r.ok ? r.v : null;
    (el.baudOptions || []).forEach((b, i) => {
      const v = Number(b.dataset.baud);
      const current = cur != null && v === cur;
      b.classList.toggle('is-current', current);
      b.classList.toggle('hi', i === baudHi);
      b.setAttribute('aria-selected', current ? 'true' : 'false');
    });
  }

  function baudMenuOpen() {
    return !!(el.menuBaud && !el.menuBaud.classList.contains('hidden'));
  }

  function renderBaudOptions() {
    if (!el.menuBaud) return;
    el.menuBaud.textContent = '';
    el.baudOptions = COMMON_BAUDS.map((v) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'baud-opt';
      b.dataset.baud = String(v);
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', 'false');
      b.textContent = String(v);
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        selectBaudOption(v);
      });
      el.menuBaud.appendChild(b);
      return b;
    });
    updateBaudMenuState();
  }

  function openBaudMenu() {
    if (!el.menuBaud) return;
    closeMenus(el.menuBaud);
    baudHi = -1;
    baudNav = false;
    el.menuBaud.classList.remove('hidden');
    if (el.baudWrap) el.baudWrap.classList.add('open');
    if (el.baudInput) el.baudInput.setAttribute('aria-expanded', 'true');
    updateBaudMenuState();
  }

  function closeBaudMenu() {
    if (!el.menuBaud) return;
    el.menuBaud.classList.add('hidden');
    if (el.baudWrap) el.baudWrap.classList.remove('open');
    if (el.baudInput) el.baudInput.setAttribute('aria-expanded', 'false');
    baudHi = -1;
    baudNav = false;
    updateBaudMenuState();
  }

  function moveBaudHi(dir) {
    const n = (el.baudOptions || []).length;
    if (!n) return;
    if (baudHi < 0) {
      const r = baudRawValid(el.baudInput.value);
      const idx = r.ok ? COMMON_BAUDS.indexOf(r.v) : -1;
      baudHi = idx >= 0 ? (idx + dir + n) % n : (dir > 0 ? 0 : n - 1);
    } else {
      baudHi = (baudHi + dir + n) % n;
    }
    baudNav = true;
    updateBaudMenuState();
    const node = el.baudOptions[baudHi];
    if (node && node.scrollIntoView) {
      try { node.scrollIntoView({ block: 'nearest' }); } catch (_) { /* ignore */ }
    }
  }

  function commitBaud(opts) {
    if (!el.baudInput) return false;
    const o = opts || {};
    const r = baudRawValid(el.baudInput.value);
    if (!r.ok) {
      el.baudInput.classList.add('invalid');
      if (o.toast !== false) C.ui.toast(t('tb.baudInvalid'), 'err');
      if (o.revert) {
        const s = (store.state.config && store.state.config.serial) || {};
        el.baudInput.value = String(s.baud == null ? 115200 : s.baud);
        el.baudInput.classList.remove('invalid');
        updateBaudMenuState();
      }
      return false;
    }
    if (el.baudInput.value !== r.s) el.baudInput.value = r.s;
    el.baudInput.classList.remove('invalid');
    const cur = store.state.config && store.state.config.serial;
    if (!cur) return true;
    if (Number(cur.baud) === r.v) return true;
    // 合法变更写回配置：串口已打开时由 applyConfig 防抖触发 reopen 使新波特率生效
    updateConfig((c) => { c.serial.baud = r.v; });
    return true;
  }

  function selectBaudOption(v) {
    if (!el.baudInput) return;
    el.baudInput.value = String(v);
    el.baudInput.classList.remove('invalid');
    commitBaud();
    closeBaudMenu();
  }

  // ---- 工具栏 / 接收控件绑定 -------------------------------------------------

  function bindToolbar() {
    renderBaudOptions();
    el.portSelect.addEventListener('change', () => {
      if (pendingOpen || pendingClose) return;
      const v = el.portSelect.value;
      updateConfig((c) => { c.serial.port = v; });
      store.addEvent('port → ' + v, 'ui');
    });

    el.btnRefresh.addEventListener('click', () => refreshPorts(true));

    el.btnPortInfo.addEventListener('click', openPortInfo);

    // 波特率：点击/聚焦展开常用下拉，本体可直接输入自定义值；失焦或回车提交
    let baudClickCloses = false;
    if (el.baudInput) {
      el.baudInput.addEventListener('mousedown', () => { baudClickCloses = baudMenuOpen(); });
      el.baudInput.addEventListener('focus', () => { if (!baudMenuOpen()) openBaudMenu(); });
      el.baudInput.addEventListener('click', () => {
        if (baudClickCloses) {
          baudClickCloses = false;
          closeBaudMenu();
          return;
        }
        if (!baudMenuOpen()) openBaudMenu();
      });
      el.baudInput.addEventListener('input', () => {
        const r = baudRawValid(el.baudInput.value);
        el.baudInput.classList.toggle('invalid', r.s !== '' && !r.ok);
        baudHi = -1;
        baudNav = false;
        if (!baudMenuOpen()) openBaudMenu();
        updateBaudMenuState();
      });
      el.baudInput.addEventListener('blur', () => {
        commitBaud({ revert: true });
        closeBaudMenu();
      });
      el.baudInput.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          if (!baudMenuOpen()) openBaudMenu();
          moveBaudHi(e.key === 'ArrowDown' ? 1 : -1);
          return;
        }
        if (e.key === 'Enter') {
          e.preventDefault();
          if (baudMenuOpen() && baudNav && baudHi >= 0 && el.baudOptions[baudHi]) {
            selectBaudOption(Number(el.baudOptions[baudHi].dataset.baud));
            return;
          }
          closeBaudMenu();
          el.baudInput.blur();
          return;
        }
        if (e.key === 'Escape' && baudMenuOpen()) {
          e.preventDefault();
          e.stopPropagation();
          closeBaudMenu();
        }
      });
    }
    if (el.btnBaudToggle) {
      el.btnBaudToggle.addEventListener('mousedown', (e) => e.preventDefault());
      el.btnBaudToggle.addEventListener('click', (e) => {
        e.stopPropagation();
        if (baudMenuOpen()) {
          closeBaudMenu();
        } else {
          if (document.activeElement !== el.baudInput) el.baudInput.focus();
          if (!baudMenuOpen()) openBaudMenu();
        }
      });
    }
    if (el.baudWrap) el.baudWrap.addEventListener('click', (e) => e.stopPropagation());

    el.selectDataBits.addEventListener('change', () => updateConfig((c) => { c.serial.data_bits = Number(el.selectDataBits.value) || 8; }));
    el.selectStopBits.addEventListener('change', () => updateConfig((c) => { c.serial.stop_bits = Number(el.selectStopBits.value) || 1; }));
    el.selectParity.addEventListener('change', () => updateConfig((c) => { c.serial.parity = el.selectParity.value || 'none'; }));
    el.selectFlow.addEventListener('change', () => updateConfig((c) => { c.serial.flow = el.selectFlow.value || 'none'; }));
    el.chkReconnect.addEventListener('change', () => {
      updateConfig((c) => { c.serial.reconnect = !!el.chkReconnect.checked; });
      if (!el.chkReconnect.checked) {
        if (C.reconnect) C.reconnect.cancel('toggle');
        renderConn();
        renderStatus();
      } else {
        const conn = store.state.conn || {};
        if (conn.state === 'error' && conn.error && conn.error.code === 'ERR_DEVICE_REMOVED') {
          maybeStartReconnect('ERR_DEVICE_REMOVED');
        }
      }
    });

    if (el.btnReconnectCancel) {
      el.btnReconnectCancel.addEventListener('click', () => {
        if (C.reconnect) C.reconnect.cancel('button');
        renderConn();
        renderStatus();
      });
    }

    el.btnOpen.addEventListener('click', () => togglePort());

    el.btnSidebar.addEventListener('click', () => toggleQuick());
    el.btnDiag.addEventListener('click', () => {
      updateConfig((c) => { c.ui.diagnostics_visible = !c.ui.diagnostics_visible; });
    });
    el.btnTheme.addEventListener('click', () => {
      const cfg = store.state.config || {};
      const mq = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
      const resolved = cfg.theme === 'system' ? (mq && mq.matches ? 'dark' : 'light') : (cfg.theme || 'dark');
      const next = resolved === 'dark' ? 'light' : 'dark';
      updateConfig((c) => { c.theme = next; });
      C.ui.toast(t('toast.themeChanged', { theme: t(next === 'dark' ? 'set.dark' : 'set.light') }), 'ok');
    });
    el.btnLang.addEventListener('click', () => {
      const cur = (store.state.config && store.state.config.lang) || 'zh';
      const next = cur === 'zh' ? 'en' : 'zh';
      updateConfig((c) => { c.lang = next; });
      C.ui.toast(t('toast.langChanged', { lang: next === 'en' ? 'English' : '简体中文' }), 'ok');
    });
    el.btnSettings.addEventListener('click', () => C.ui.openModal('settings'));
    el.btnPin.addEventListener('click', () => {
      const cur = store.state.config;
      if (!cur) return;
      const next = !cur.always_on_top;
      updateConfig((c) => { c.always_on_top = next; });
      C.ui.toast(t(next ? 'toast.pinnedOn' : 'toast.pinnedOff'), 'ok');
    });
  }

  function toggleQuick() {
    const cfg = store.state.config;
    if (!cfg) return;
    const ui = cfg.ui || {};
    const visible = ui.quick_panel_visible !== false;
    updateConfig((c) => { c.ui.quick_panel_visible = !visible; });
  }

  /** G6：日志 / 终端页签切换（两个视图都持续存活；终端始终消费接收数据，切换不重放/不清空/不丢数据）。 */
  function setReceiveTab(tab) {
    const next = tab === 'term' ? 'term' : 'log';
    activeTab = next;
    const isTerm = next === 'term';
    if (el.tabLog) {
      el.tabLog.classList.toggle('active', !isTerm);
      el.tabLog.setAttribute('aria-selected', !isTerm ? 'true' : 'false');
    }
    if (el.tabTerm) {
      el.tabTerm.classList.toggle('active', isTerm);
      el.tabTerm.setAttribute('aria-selected', isTerm ? 'true' : 'false');
    }
    if (el.viewport) el.viewport.classList.toggle('term-active', isTerm);
    if (el.app) el.app.classList.toggle('term-active', isTerm);
    if (C.ui && typeof C.ui.closeContextMenu === 'function') C.ui.closeContextMenu();
    closeMenus();
    renderReceiveToolbar();
    if (C.terminal && typeof C.terminal.setActive === 'function') C.terminal.setActive(isTerm);
    else if (el.termView) el.termView.classList.toggle('hidden', !isTerm);
    if (dev.debug) {
      dev.log('TERM tab=' + next + ' state=' + JSON.stringify(C.terminal && typeof C.terminal.state === 'function' ? C.terminal.state() : {}));
      setTimeout(() => {
        try {
          dev.log('STATE ' + JSON.stringify(uiStateSummary(store.state.config)));
          dev.rects('ui');
        } catch (_) { /* ignore */ }
      }, 180);
    }
  }

  function bindReceiveControls() {
    if (el.tabLog) el.tabLog.addEventListener('click', () => setReceiveTab('log'));
    if (el.tabTerm) el.tabTerm.addEventListener('click', () => setReceiveTab('term'));
    el.chkTimestamp.addEventListener('change', () => {
      updateConfig((c) => { c.receive.timestamp = !!el.chkTimestamp.checked; });
    });
    el.chkSplit.addEventListener('change', () => {
      updateConfig((c) => { c.receive.split = el.chkSplit.checked ? 'window' : 'line'; });
    });
    el.windowInput.addEventListener('input', () => {
      const raw = String(el.windowInput.value || '').trim();
      const v = Number(raw);
      const valid = /^\d+$/.test(raw) && v >= 1 && v <= 65535;
      el.windowInput.classList.toggle('invalid', !valid);
      if (!valid) return;
      clearTimeout(windowApplyTimer);
      windowApplyTimer = setTimeout(() => {
        if (store.state.config && store.state.config.receive.window_ms === v) return;
        updateConfig((c) => { c.receive.window_ms = v; });
      }, 180);
    });
    el.windowInput.addEventListener('blur', () => {
      if (el.windowInput.classList.contains('invalid')) {
        el.windowInput.value = String(lv ? lv.settings.windowMs : 20);
        el.windowInput.classList.remove('invalid');
      }
    });
    el.modeSeg.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => {
        if (!lv) return;
        const hex = b.dataset.mode === 'hex';
        if (hex === !!lv.settings.hexMode) return;
        updateConfig((c) => { c.receive.hex_mode = hex; });
      });
    });
    el.encSelect.addEventListener('change', () => {
      updateConfig((c) => { c.receive.encoding = el.encSelect.value; });
    });
    el.chkWrap.addEventListener('change', () => {
      updateConfig((c) => { c.receive.auto_wrap = !!el.chkWrap.checked; });
    });
    el.chkAutoscroll.addEventListener('change', () => {
      updateConfig((c) => { c.receive.auto_scroll = !!el.chkAutoscroll.checked; });
    });
    if (el.chkLogTx) {
      el.chkLogTx.addEventListener('change', () => {
        updateConfig((c) => {
          if (!c.receive) c.receive = {};
          c.receive.show_tx = !!el.chkLogTx.checked;
        });
        dev.log('CLICK showTx=' + (el.chkLogTx.checked ? 1 : 0));
      });
    }
    if (el.chkLocalEcho) {
      el.chkLocalEcho.addEventListener('change', () => {
        updateConfig((c) => {
          if (!c.receive) c.receive = {};
          c.receive.echo = !!el.chkLocalEcho.checked;
        });
        dev.log('CLICK localEcho=' + (el.chkLocalEcho.checked ? 1 : 0));
      });
    }
    el.btnPause.addEventListener('click', () => {
      if (!lv) return;
      lv.togglePause();
      renderPauseButton();
      dev.log('CLICK pause follow=' + lv.follow + ' userPaused=' + lv.userPaused + ' newCount=' + lv.newCount);
    });
    el.btnClear.addEventListener('click', () => {
      if (activeTab === 'term') {
        if (C.terminal && typeof C.terminal.clear === 'function') C.terminal.clear();
        return;
      }
      clearReceive();
    });
    if (el.logScroll) {
      el.logScroll.addEventListener('contextmenu', (e) => {
        if (!el.logScroll.contains(e.target)) return;
        e.preventDefault();
        e.stopPropagation();
        const selected = logSelectionText();
        const info = lv && typeof lv.getBufferInfo === 'function' ? lv.getBufferInfo() : { rows: 0 };
        C.ui.openContextMenu({
          id: 'menu-log-ctx',
          ariaLabel: t('rx.logActions'),
          x: e.clientX,
          y: e.clientY,
          items: [
            { labelKey: 'common.copy', disabled: !selected, action: function () { return copyLogSelection(selected); } },
            { labelKey: 'rx.copyAll', disabled: !(info.rows > 0), action: function () { return copyView('all'); } },
            { labelKey: 'common.clear', disabled: !(info.rows > 0), action: function () { clearReceive(); } },
          ],
        });
      });
    }
  }

  // ---- 键盘快捷键 ------------------------------------------------------------

  function bindGlobalKeys() {
    document.addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      const key = (e.key || '').toLowerCase();
      if (e.key === 'F5') {
        e.preventDefault();
        refreshPorts(true);
        return;
      }
      if (e.key === 'Escape') return; // ui.js 处理模态/确认；sendpanel 处理编辑器失焦
      if (C.ui && C.ui.modalOpen && C.ui.modalOpen()) return;
      if (mod && e.key === ',') {
        e.preventDefault();
        C.ui.openModal('settings');
        return;
      }
      if (mod && key === 'o') {
        e.preventDefault();
        togglePort();
        return;
      }
      if (mod && key === 'k') {
        e.preventDefault();
        if (activeTab === 'term') {
          if (C.terminal && typeof C.terminal.clear === 'function') C.terminal.clear();
        } else {
          clearReceive();
        }
        return;
      }
      if (mod && key === 'l' && activeTab === 'term') {
        e.preventDefault();
        if (C.terminal && typeof C.terminal.clear === 'function') C.terminal.clear();
        return;
      }
      if (mod && key === 's') {
        e.preventDefault();
        exportTxt();
        return;
      }
      if (mod && key === 'f') {
        e.preventDefault();
        if (C.sendpanel && C.sendpanel.focusEditor) C.sendpanel.focusEditor();
      }
    });
  }

  // ---- 布局拖拽 / 确认层交互 -------------------------------------------------

  function bindSplitters() {
    const bind = (node, onStart, onMove, onDone) => {
      if (!node) return;
      node.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const startX = e.clientX;
        const startY = e.clientY;
        const base = onStart();
        node.classList.add('dragging');
        document.body.classList.add('resizing');
        try { node.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
        const move = (ev) => { onMove(base, startX, startY, ev.clientX, ev.clientY); };
        const up = (ev) => {
          node.classList.remove('dragging');
          document.body.classList.remove('resizing');
          try { if (node.hasPointerCapture && ev && node.hasPointerCapture(ev.pointerId)) node.releasePointerCapture(ev.pointerId); } catch (_) { /* ignore */ }
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          window.removeEventListener('pointercancel', up);
          onDone && onDone(ev ? ev.clientX : 0, ev ? ev.clientY : 0);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
      });
    };

    const curVar = (name, fallback) => {
      const v = parseFloat(el.app.style.getPropertyValue(name));
      return Number.isFinite(v) ? v : fallback;
    };

    bind(el.quickSplitter, () => curVar('--quick-w', 176), (base, sx, sy, x) => {
      const w = clamp(base + (x - sx), 140, 280);
      el.app.style.setProperty('--quick-w', w + 'px');
    }, () => {
      const cfg = store.state.config;
      if (!cfg) return;
      const w = Math.round(parseFloat(el.app.style.getPropertyValue('--quick-w')) || 176);
      updateConfig((c) => { c.ui.quick_panel_width = clamp(w, 140, 280); });
      store.addEvent('layout quick width=' + w, 'ui');
    });
    el.quickSplitter.addEventListener('dblclick', () => updateConfig((c) => { c.ui.quick_panel_width = 176; }));

    bind(el.diagSplitter, () => curVar('--diag-w', 264), (base, sx, sy, x) => {
      const w = clamp(base - (x - sx), 190, 400);
      el.app.style.setProperty('--diag-w', w + 'px');
    }, () => {
      const w = Math.round(parseFloat(el.app.style.getPropertyValue('--diag-w')) || 264);
      updateConfig((c) => { c.ui.diagnostics_width = clamp(w, 190, 400); });
      store.addEvent('layout diag width=' + w, 'ui');
    });
    el.diagSplitter.addEventListener('dblclick', () => updateConfig((c) => { c.ui.diagnostics_width = 264; }));

    bind(el.sendSplitter, () => curVar('--send-h', 172), (base, sx, sy, x, y) => {
      const h = Math.round(clamp(base - (y - sy), sendMinHeight(), 320));
      el.app.style.setProperty('--send-h', h + 'px');
      // 拖拽中由 CSS 容器查询实时按内容区高度切同行/两行；始终紧凑、顶栏高度不变
      el.app.classList.add('send-compact');
    }, () => {
      const h = Math.round(parseFloat(el.app.style.getPropertyValue('--send-h')) || 172);
      updateConfig((c) => { c.ui.send_panel_height = clamp(h, sendMinHeight(), 320); });
      store.addEvent('layout send height=' + h, 'ui');
    });
    el.sendSplitter.addEventListener('dblclick', () => updateConfig((c) => { c.ui.send_panel_height = 172; }));

    // 窗口缩放只做重排与调试状态输出，不再自动隐藏快捷面板/自动折叠发送区（只由用户配置/按钮控制）
    window.addEventListener('resize', () => {
      applyLayout(store.state.config);
      scheduleToolbarCompact();
      if (dev.debug) {
        clearTimeout(resizeStateTimer);
        resizeStateTimer = setTimeout(() => {
          try {
            dev.log('STATE ' + JSON.stringify(uiStateSummary(store.state.config)));
            dev.rects('ui');
          } catch (_) { /* ignore */ }
        }, 220);
      }
    });
  }

  // ---- 事件订阅 --------------------------------------------------------------

  function subscribeEvents() {
    ipc.on('rx://batch', (payload) => {
      if (!payload || !payload.items || !payload.items.length) return;
      // G6：同一份原始 RX 字节流同时喂日志分包器与终端（终端按批次拼接 Uint8Array 直接 term.write，
      // 不经过 TextDecoder；无论当前显示日志还是终端页签都持续消费）
      const rawChunks = [];
      for (const item of payload.items) {
        const raw = F.b64ToBytes(item.b64);
        rawChunks.push(raw);
        if (lv) lv.pushChunk({ mono_us: item.mono_us, wall_us: item.wall_us, raw });
      }
      if (C.terminal && typeof C.terminal.write === 'function') {
        C.terminal.write(rawChunks);
      }
    });
    ipc.on('tx://echo', (payload) => {
      if (!payload) return;
      const raw = F.b64ToBytes(payload.b64);
      // 终端本地回显可关闭：关闭后终端不显示 TX 回显，仅显示设备返回数据；日志页 TX 回显不受影响
      if (C.terminal && typeof C.terminal.writeEcho === 'function') C.terminal.writeEcho(raw);
      if (lv) lv.pushTxEcho({ mono_us: payload.mono_us, wall_us: payload.wall_us, raw: raw });
      dev.log('TX echo len=' + (payload.len || 0));
    });
    ipc.on('port://state', onPortState);
    ipc.on('port://ports-changed', onPortsChanged);
    ipc.on('autosave://status', onAutosaveStatus);
    ipc.on('stats://tick', (payload) => {
      if (!payload) return;
      store.setStats(payload);
      renderChips();
    });
    ipc.on('error://event', (payload) => {
      const err = payload || { code: 'ERR_INTERNAL' };
      C.ui.reportError(err, '');
      renderStatus();
    });
    ipc.on('loop://tick', (payload) => {
      if (!payload || payload.id == null) return;
      store.upsertLoop(payload);
      renderLoopPill();
      dev.log('LOOP tick ' + JSON.stringify(payload));
    });
    ipc.on('file://progress', (payload) => {
      if (!payload || payload.id == null) return;
      const prev = store.state.fileSend || {};
      const next = Object.assign({}, prev, {
        id: payload.id,
        sent: Number(payload.sent) || 0,
        total: Number(payload.total) || prev.total || 0,
        rate_bps: Number(payload.rate_bps) || 0,
        paused: !!payload.paused,
        canceled: !!payload.canceled,
        done: !!payload.done,
        active: !payload.done,
        error: payload.error || null,
      });
      store.setFileSend(next);
      renderLoopPill();
      dev.log('FILE progress ' + JSON.stringify({ id: payload.id, sent: payload.sent, total: payload.total, done: payload.done, canceled: payload.canceled, paused: !!payload.paused }));
    });
    ipc.on('window://geometry', onWindowGeometry);
  }

  // ---- 性能基线（仅 debug 构建 + 环境变量；沿用 G2 逻辑） --------------------

  function showPerfOverlay(lines) {
    const box = document.createElement('div');
    box.id = 'perf-overlay';
    box.style.cssText =
      'position:fixed;top:52px;right:16px;z-index:80;background:#15181dee;color:#d4dae2;' +
      'border:1px solid #4d9bff;border-radius:6px;padding:10px 12px;font:11px/16px "Cascadia Mono",Consolas,monospace;' +
      'white-space:pre;box-shadow:0 8px 24px rgba(0,0,0,.5);pointer-events:none';
    box.textContent = lines.join('\n');
    document.body.appendChild(box);
  }

  function percentile(sorted, p) {
    if (!sorted.length) return 0;
    const idx = Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)));
    return sorted[idx];
  }

  async function runPerfHarness(rows, steps) {
    dev.log('PERF begin rows=' + rows + ' steps=' + steps);
    lv.follow = false;
    lv.userPaused = false;
    lv.dirty = false;
    const t0 = performance.now();
    const CHUNK = 2000;
    const baseWall = Date.now() * 1000;
    for (let start = 0; start < rows; start += CHUNK) {
      const end = Math.min(rows, start + CHUNK);
      const items = [];
      for (let i = start; i < end; i += 1) {
        const line = 'PERF ' + String(i).padStart(6, '0') + ' 0123456789 abcdefghijklmnopqrstuvwxyz K=' + ((i * 37) % 1000);
        items.push({ kind: 'rx', raw: encoder.encode(line), wall_us: baseWall + i * 1000, mono_us: i * 1000 });
      }
      lv.appendEntries(items);
    }
    lv.dirty = true;
    lv.render(true);
    const genMs = performance.now() - t0;
    const genInfo = {
      gen_ms: genMs, rows: lv.getBufferInfo().rows, entries: lv.entries.length,
      dom_rows: lv.pool.length, dom_total: document.querySelectorAll('*').length, used_bytes: lv.totalRxBytes,
    };
    dev.log('PERF gen ' + JSON.stringify(genInfo));
    await new Promise((r) => requestAnimationFrame(() => r()));
    await new Promise((r) => requestAnimationFrame(() => r()));
    const maxScroll = Math.max(0, lv.el.scrollHeight - lv.el.clientHeight);
    const proc = [];
    const gaps = [];
    let lastTs = 0;
    let step = 0;
    await new Promise((resolve) => {
      function frame(ts) {
        if (lastTs) gaps.push(ts - lastTs);
        lastTs = ts;
        const start = performance.now();
        step += 1;
        const pos = steps > 1 ? Math.floor((step / steps) * maxScroll) : maxScroll;
        lv.el.scrollTop = pos;
        lv.render(false);
        void lv.el.offsetHeight;
        proc.push(performance.now() - start);
        if (step < steps) requestAnimationFrame(frame);
        else resolve();
      }
      requestAnimationFrame(frame);
    });
    const ps = proc.slice().sort((a, b) => a - b);
    const gs = gaps.slice().sort((a, b) => a - b);
    const summary = {
      frames: proc.length,
      proc_p50: +percentile(ps, 0.5).toFixed(2),
      proc_p95: +percentile(ps, 0.95).toFixed(2),
      proc_p99: +percentile(ps, 0.99).toFixed(2),
      proc_max: +percentile(ps, 1).toFixed(2),
      gap_p50: +percentile(gs, 0.5).toFixed(2),
      gap_p99: +percentile(gs, 0.99).toFixed(2),
      gap_max: +percentile(gs, 1).toFixed(2),
      dom_rows: lv.pool.length,
      dom_total: document.querySelectorAll('*').length,
      rows: lv.getBufferInfo().rows,
      p99_le_16: percentile(ps, 0.99) <= 16 ? 1 : 0,
    };
    dev.log('PERF scroll ' + JSON.stringify(summary));
    lv.el.scrollTop = Math.floor(maxScroll * 0.42);
    lv.render(false);
    showPerfOverlay([
      'PERF · 10 万行滚动基准（debug 构建）',
      'rows            ' + summary.rows,
      'gen_ms          ' + genInfo.gen_ms.toFixed(1),
      'frame_proc  p50 ' + summary.proc_p50 + ' ms',
      '            p95 ' + summary.proc_p95 + ' ms',
      '            p99 ' + summary.proc_p99 + ' ms',
      '            max ' + summary.proc_max + ' ms',
      'rAF gap     p50 ' + summary.gap_p50 + ' ms',
      '            p99 ' + summary.gap_p99 + ' ms',
      'DOM 行节点      ' + summary.dom_rows + '（恒定）',
      'DOM 总节点      ' + summary.dom_total,
      'P99 ≤ 16ms      ' + (summary.p99_le_16 ? 'PASS' : 'FAIL'),
    ]);
    renderPauseButton();
  }

  // ---- 注册公共 API ----------------------------------------------------------

  function installAppApi() {
    C.app = {
      updateConfig,
      saveConfigNow,
      isOpen,
      serialParams,
      sendBytes,
      addLogEvent(text, kind, opts) { if (lv) lv.addEvent(text, kind || 'evt', opts); },
      recordEvent(text, kind) { store.addEvent(text, kind || 'info'); },
      refreshPorts: (manual) => refreshPorts(manual !== false),
      applyLayout: () => applyLayout(store.state.config),
      lastSerialKey: () => lastSerialKey,
      syncAutosave,
      autosaveState: () => normalizeAutosave(store.state.autosave),
    };
  }

  // ---- 启动 ------------------------------------------------------------------

  async function boot() {
    cacheEls();
    await setupDev();
    installAppApi();
    C.ui.init();
    initReconnect();

    store.subscribe((kind) => {
      if (kind === 'config') applyConfig();
    });

    lv = new C.LogView({
      el: el.logScroll,
      spacerEl: el.logSpacer,
      layerEl: el.logLayer,
      emptyEl: el.logEmpty,
      capsuleEl: el.pausePill,
      newCountEl: el.newCount,
      jumpEl: el.jumpLatest,
      onState,
      onEvict: (info) => {
        C.ui.toast(t('rx.evict', { bytes: F.formatBytes(info.evictedBytes) }), 'warn');
      },
      onFollow: (info) => { dev.log('FOLLOW ' + JSON.stringify(info)); },
    });
    lv.start();

    // G6：终端在订阅 rx://batch 前初始化（隐藏状态下也持续消费数据）
    if (C.terminal && typeof C.terminal.init === 'function') {
      try { C.terminal.init(); } catch (err) { console.error('[main] terminal init failed:', err); }
    }

    subscribeEvents();
    bindWindowChrome();
    bindToolbar();
    bindReceiveControls();
    bindMenus();
    bindSplitters();
    bindGlobalKeys();
    initToolbarCompact();
    window.addEventListener('beforeunload', () => { try { saveConfigNow().catch(() => {}); } catch (_) { /* ignore */ } });

    // 1) 配置
    let initialCfg = null;
    try {
      initialCfg = await ipc.getConfig();
      store.setConfig(initialCfg);
    } catch (err) {
      C.ui.reportError(err, '读取配置失败');
    }

    // 2) 诊断 / 版本 / 会话校正
    try {
      const diag = await ipc.diagnostics();
      store.setDiagnostics(diag);
      if (diag && diag.stats) store.setStats(diag.stats);
      if (diag && diag.version) { store.state.version = diag.version; renderTitlebarTitle(); }
      if (diag && diag.timing && diag.timing.session_alive && diag.active_port) {
        const port = diag.active_port;
        store.setConn({ state: 'open', port, error: null });
        const par = serialParams();
        const text = t('log.connected', { port, baud: par.baud, fmt: fmtParams(par), flow: t('flow.' + (par.flow || 'none')) });
        C.app.addLogEvent(text, 'evt', { marker: true });
        store.addEvent(text, 'conn');
        renderConn();
        renderStatus();
      }
      if (diag && diag.warning) C.ui.reportError({ code: 'ERR_INTERNAL', context: diag.warning }, '');
    } catch (err) {
      C.ui.reportError(err, '读取诊断信息失败');
    }

    // 3) 端口 + 窗口恢复（窗口几何由 Rust setup 在显示前预应用，避免默认窗口闪现）
    await refreshPorts(false);
    renderChips();
    renderConn();
    renderEmptyText();

    // 4) 模块初始化（各模块自建 DOM/订阅 store）
    for (const name of ['quickpanel', 'sendpanel', 'diag', 'settings', 'portinfo']) {
      try {
        if (C[name] && typeof C[name].init === 'function') C[name].init();
      } catch (err) {
        console.error('[main] module init failed:', name, err);
        C.ui.reportError({ code: 'ERR_INTERNAL', context: name + ': ' + (err && err.message ? err.message : err) }, '界面初始化失败');
      }
    }
    // 发送区 DOM 初始化后再应用一次布局：按实际顶栏/边框/padding 计算最小高度并修正 --send-h
    if (store.state.config) {
      applyLayout(store.state.config);
      scheduleToolbarCompact(true);
      // 等首屏布局/窗口恢复稳定后再输出一次最终 STATE（供自动化读取初始布局状态）
      if (dev.debug) {
        setTimeout(() => {
          try { dev.log('STATE ' + JSON.stringify(uiStateSummary(store.state.config))); } catch (_) { /* ignore */ }
        }, 400);
      }
    }

    // G7：恢复自动保存（先于自动打开端口，保证首帧 RX 即落入文件）
    await restoreAutosave();

    // G7：启动时自动打开上次端口（仅一次；失败走正常错误提示，不自动重试）
    const bootCfg = store.state.config;
    if (bootCfg && bootCfg.serial && bootCfg.serial.auto_open === true && !isOpen()) {
      const autoPort = String(bootCfg.serial.port || '').trim();
      if (autoPort && !pendingOpen && !pendingClose) {
        dev.log('AUTOOPEN port=' + autoPort);
        setTimeout(() => {
          if (!isOpen() && !pendingOpen && !pendingClose) openPort();
        }, 180);
      }
    }

    // 5) 语言切换时刷新主区动态文案/状态
    store.subscribe((kind) => {
      if (kind === 'config') {
        renderConn();
        renderStatus();
        renderChips();
        renderEmptyText();
        renderPauseButton();
        renderLoopPill();
        if (C.ui && C.ui.refreshErrorChip) C.ui.refreshErrorChip();
      } else if (kind === 'conn' || kind === 'loops' || kind === 'file' || kind === 'reconnect') {
        if (kind === 'reconnect') {
          renderConn();
          renderStatus();
        }
        renderLoopPill();
        if (dev.debug) {
          setTimeout(() => {
            try { dev.log('STATE ' + JSON.stringify(uiStateSummary(store.state.config))); } catch (_) { /* ignore */ }
            if (kind === 'reconnect') dev.rects('ui');
          }, 30);
        }
      }
    });
    if (window.matchMedia) {
      try {
        const mq = window.matchMedia('(prefers-color-scheme: dark)');
        if (mq.addEventListener) mq.addEventListener('change', () => {
          updateThemeIcon();
          if (C.terminal && typeof C.terminal.apply === 'function') {
            C.terminal.apply({ theme: C.terminal.readTheme() });
          }
        });
      } catch (_) { /* ignore */ }
    }

    // G7-fix：后端以 visible=false 隐藏创建并按上次配置预定位；首屏配置/布局/模块完成后再显示并聚焦，
    // 避免先闪现默认 1280×800 居中窗口再跳到上次关闭位置/大小（后端另有 4s 兜底显示）。
    try { await ipc.showMainWindow(); } catch (_) { /* 兜底显示 */ }
    await syncWinMaximized();
    if (dev.debug) {
      const shown = await ipc.getWindowState().catch(() => null);
      dev.log('WINDOW shown ' + JSON.stringify(shown || {}));
    }

    // 6) 调试输出（RECTS 供自动化定位；PERF 环境变量触发基准）
    if (dev.debug) {
      dev.log('BOOT ready size=' + window.innerWidth + 'x' + window.innerHeight);
      setTimeout(() => { dev.rects(''); }, 600);
    }
    if (dev.flags && dev.flags.perf_rows > 0) {
      setTimeout(() => { runPerfHarness(dev.flags.perf_rows, dev.flags.perf_steps || 300).catch((e) => dev.log('PERF error ' + (e && e.stack ? e.stack : e))); }, 300);
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
