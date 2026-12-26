/* 诊断面板模块（G3）：统计 / 循环任务占位 / 最近事件 / 复制诊断信息 / UI 帧 P99 实测。
 * 对外：window.Comet.diag = { init }（另暴露 p99Of / formatEventTime / previewText / buildDiagText 供纯函数自测）。
 * 约定：
 *  - 只渲染 #diag-panel 内部；显隐（.hidden）与分栏宽度由 Lead layout 依据 config.ui.diagnostics_visible 控制，
 *    本模块不改 #diag-panel / #diag-splitter 的显隐；关闭按钮只写 config。
 *  - 数据全部来自 store.state：stats / events / conn / diagnostics / config / loops / fileSend（无 mock）；循环任务为真实任务，可单项/全部取消。
 *  - 文案全部走 Comet.i18n.t；事件/用户文本一律 textContent 写入，不拼 HTML。
 *  - 依赖（Lead 提供）：Comet.i18n、Comet.format、Comet.store、Comet.app.updateConfig、Comet.ui.{copyText,toast}。
 *  - P99：requestAnimationFrame 实测相邻帧间隔，rolling 120 帧，nearest-rank 第 99 百分位，约每 500 ms 刷新一次；
 *    面板隐藏（.hidden 或 offsetParent===null）时暂停 rAF 并保持上次显示，重新可见时重置窗口继续；>1000 ms 的切后台间隔丢弃。
 */
(function () {
  'use strict';

  const C = (window.Comet = window.Comet || {});

  // ---- 常量 ----------------------------------------------------------------
  const P99_WINDOW = 120; // rolling window: 最近 120 个帧间隔
  const P99_UPDATE_MS = 500; // #diag-p99 约 500 ms 刷新一次
  const P99_MAX_GAP_MS = 1000; // 切后台/挂起造成的超长间隔不计入
  const EVENTS_LIMIT = 20; // 最近事件展示/导出条数
  const EVENT_TOAST_MAX = 40; // toast 中事件文案截断长度（字符）
  const WATCH_MS = 250; // 可见性看门狗：Lead 切换 .hidden 后及时启停 rAF
  const VERSION_FALLBACK = '1.1.0';
  const EMPTY_TIME = '--:--:--';
  const DASH = '—';

  // ---- 模块状态 ------------------------------------------------------------
  let panel = null;
  let inited = false;
  let unsubStore = null;
  let watchdogId = 0;
  let visListenerBound = false;
  let rafId = 0;
  let loopActive = false;
  let lastFrameTs = null;
  let samples = [];
  let lastP99Update = -1;
  let p99Value = null; // 最近一次实测 P99（ms）；隐藏期间保持

  // ---- 基础工具 ------------------------------------------------------------

  function t(key, vars) {
    const i18n = C.i18n;
    return i18n && typeof i18n.t === 'function' ? i18n.t(key, vars) : key;
  }

  function byId(id) {
    return document.getElementById(id);
  }

  function storeState() {
    const store = C.store;
    return (store && store.state) || {};
  }

  function warn(msg, err) {
    if (err !== undefined) console.warn('[diag] ' + msg, err);
    else console.warn('[diag] ' + msg);
  }

  function fmtBytesInt(n) {
    const f = C.format;
    if (f && typeof f.formatBytesInt === 'function') return f.formatBytesInt(n);
    return Math.round(Number(n) || 0).toLocaleString('en-US') + ' B';
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  // ---- 纯函数（可 Node 自测） ------------------------------------------------

  /** 最近 n 个帧间隔的 P99（nearest-rank，升序排序后取 ceil(0.99*n)-1 位）。空/非法 → null。 */
  function p99Of(values) {
    if (!values || typeof values.length !== 'number' || !values.length) return null;
    const arr = [];
    for (let i = 0; i < values.length; i += 1) {
      const n = Number(values[i]);
      if (Number.isFinite(n) && n > 0) arr.push(n);
    }
    if (!arr.length) return null;
    arr.sort((a, b) => a - b);
    const idx = Math.min(arr.length - 1, Math.max(0, Math.ceil(arr.length * 0.99) - 1));
    return arr[idx];
  }

  /** 事件时间戳 → 本地 HH:MM:SS。ts 为毫秒（Date.now）；兼容秒级数字与可解析字符串；非法 → --:--:--。 */
  function formatEventTime(ts) {
    let ms;
    if (typeof ts === 'number' && Number.isFinite(ts)) {
      ms = Math.abs(ts) < 1e11 ? ts * 1000 : ts;
    } else if (typeof ts === 'string' && ts) {
      ms = Date.parse(ts);
    } else {
      return EMPTY_TIME;
    }
    const d = new Date(ms);
    if (isNaN(d.getTime())) return EMPTY_TIME;
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  /** 事件文案压成单行并截断（用于 toast 的 {text}）；不用于复制（复制始终原文）。 */
  function previewText(text, max) {
    const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    const chars = Array.from(s);
    const limit = Math.max(1, Number(max) || EVENT_TOAST_MAX);
    if (chars.length <= limit) return s;
    return chars.slice(0, limit - 1).join('') + '…';
  }

  // ---- 数据快照 --------------------------------------------------------------

  function readStats() {
    const s = storeState().stats || {};
    const n = (v) => {
      const x = Number(v);
      return Number.isFinite(x) ? x : 0;
    };
    return {
      rx: n(s.rx_bytes),
      tx: n(s.tx_bytes),
      overrun: n(s.overrun),
      dropBytes: n(s.dropped_bytes),
      dropChunks: n(s.dropped_chunks),
      queue: n(s.queue_len),
      skips: n(s.loop_skips),
      timing: s.timing && typeof s.timing === 'object' ? s.timing : null,
    };
  }

  function loopsList() {
    const loops = storeState().loops;
    return Array.isArray(loops) ? loops.filter((l) => l && l.active !== false) : [];
  }

  function fileSending() {
    const f = storeState().fileSend;
    return !!(f && f.active);
  }

  function timingLine() {
    if (fileSending() && loopsList().length) return t('diag.loopPausedFile');
    const snap = readStats();
    const tm = snap.timing;
    if (tm && Number(tm.samples) > 0) {
      const f = (v) => Number(v || 0).toFixed(2);
      return t('diag.timingFmt', {
        p50: f(tm.p50_ms), p99: f(tm.p99_ms), max: f(tm.max_ms), n: Number(tm.samples) || 0,
      });
    }
    return t('diag.timingPending');
  }

  function loopMeta(loop) {
    const count = loop.count == null ? t('diag.loopCountInf') : String(loop.count);
    return t('diag.loopMetaFmt', {
      ms: Number(loop.interval_ms) || 0,
      count: count,
      sent: Number(loop.sent) || 0,
    });
  }

  function p99Text() {
    if (p99Value == null) return DASH;
    return t('diag.p99Fmt', { v: Number(p99Value).toFixed(1) });
  }

  function statTexts(snap) {
    return {
      rx: fmtBytesInt(snap.rx),
      tx: fmtBytesInt(snap.tx),
      overrun: t('diag.overrunFmt', { n: snap.overrun }),
      // 程序丢弃始终带 B 单位（formatBytesInt：千分位 + ' B'，与 “{v} B” 口径一致）
      drop: t('diag.dropFmt', { v: fmtBytesInt(snap.dropBytes) }),
      queue: t('diag.queueFmt', { n: snap.queue }),
      p99: p99Text(),
      skips: String(snap.skips),
    };
  }

  function eventsList() {
    const events = storeState().events;
    return Array.isArray(events) ? events : [];
  }

  function eventText(ev) {
    return ev && ev.text != null ? String(ev.text) : '';
  }

  function eventLine(ev) {
    return formatEventTime(ev && ev.ts) + ' ' + eventText(ev);
  }

  /** 连接状态行（复制用）：端口 + 状态；无独立 i18n key，用 tb.port / tb.noPort / state.* 组合。 */
  function connectionLine() {
    const st = storeState();
    const conn = st.conn || {};
    const diag = st.diagnostics || {};
    const cfg = st.config || {};
    const selected = cfg.serial && cfg.serial.port ? String(cfg.serial.port) : '';
    const port = conn.port ? String(conn.port) : diag.active_port ? String(diag.active_port) : selected;
    let stateText;
    if (conn.state === 'open') stateText = t('state.open');
    else if (conn.state === 'error') stateText = t('state.error');
    else stateText = t('state.closed');
    if (conn.state === 'error' && conn.error) {
      const code = typeof conn.error === 'string' ? conn.error : conn.error.code;
      if (code) stateText += ' [' + code + ']';
    }
    return t('tb.port') + ': ' + (port || t('tb.noPort')) + ' · ' + stateText;
  }

  /** 生成“复制诊断信息”多行文本（纯函数，仅读取当前 store/i18n 状态）。 */
  function buildDiagText() {
    const st = storeState();
    const diag = st.diagnostics || {};
    const version = diag.version || st.version || VERSION_FALLBACK;
    const lines = [];
    lines.push(t('diag.diagHeader', { version: version }));
    lines.push(t('set.configPath') + ': ' + (diag.config_path || st.config_path || DASH));
    lines.push(connectionLine());
    lines.push('');

    const snap = readStats();
    const v = statTexts(snap);
    lines.push(t('diag.stats'));
    lines.push(t('diag.rxBytes') + ': ' + v.rx);
    lines.push(t('diag.txBytes') + ': ' + v.tx);
    lines.push(t('diag.overrun') + ': ' + v.overrun);
    lines.push(t('diag.drop') + ': ' + v.drop);
    lines.push(t('diag.queue') + ': ' + v.queue);
    lines.push(t('diag.p99') + ': ' + v.p99);
    lines.push(t('diag.skips') + ': ' + v.skips);
    lines.push('');

    lines.push(t('diag.loop'));
    const activeLoops = loopsList();
    if (activeLoops.length) {
      for (const lp of activeLoops) {
        lines.push('#' + lp.id + ' ' + (lp.preview || '') + ' · ' + loopMeta(lp) + (fileSending() ? ' · ' + t('diag.loopPausedFile') : ''));
      }
    } else {
      lines.push(t('diag.noLoopTasks'));
    }
    lines.push(timingLine());
    lines.push('');

    const items = eventsList().slice(0, EVENTS_LIMIT);
    lines.push(t('diag.events'));
    if (items.length) {
      for (const ev of items) lines.push(eventLine(ev));
    } else {
      lines.push(t('diag.noEvents'));
    }
    return lines.join('\n');
  }

  // ---- 渲染 ------------------------------------------------------------------

  /** 把面板内 [data-i18n*] 静态文案按当前语言刷新（不依赖 Lead 的全局 apply 调用时序）。 */
  function syncLabels() {
    if (!panel || typeof panel.querySelectorAll !== 'function') return;
    if (typeof panel.setAttribute === 'function') panel.setAttribute('aria-label', t('diag.title'));
    panel.querySelectorAll('[data-i18n]').forEach((n) => {
      n.textContent = t(n.dataset.i18n);
    });
    panel.querySelectorAll('[data-i18n-title]').forEach((n) => {
      n.title = t(n.dataset.i18nTitle);
    });
    panel.querySelectorAll('[data-i18n-aria]').forEach((n) => {
      n.setAttribute('aria-label', t(n.dataset.i18nAria));
    });
  }

  function setVal(id, text, cls) {
    const el = byId(id);
    if (!el) return;
    el.textContent = text;
    el.classList.remove('ok', 'warn', 'err');
    if (cls) el.classList.add(cls);
    el.title = text; // 值过长被 ellipsis 截断时可悬停查看完整值
  }

  function renderStats() {
    const snap = readStats();
    const v = statTexts(snap);
    setVal('diag-rx', v.rx, '');
    setVal('diag-tx', v.tx, '');
    // 异常着色：驱动溢出 / 程序丢弃 → warn；正常溢出计数显示为 ok（与原型一致）
    setVal('diag-overrun', v.overrun, snap.overrun > 0 ? 'warn' : 'ok');
    setVal('diag-drop', v.drop, snap.dropBytes > 0 || snap.dropChunks > 0 ? 'warn' : '');
    setVal('diag-queue', v.queue, '');
    setVal('diag-p99', v.p99, '');
    setVal('diag-skips', v.skips, snap.skips > 0 ? 'warn' : '');
  }

  function renderEvents() {
    const box = byId('diag-events');
    if (!box) return;
    const items = eventsList().slice(0, EVENTS_LIMIT);
    box.textContent = '';
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'diag-empty diag-events-empty';
      empty.textContent = t('diag.noEvents');
      box.appendChild(empty);
      return;
    }
    const frag = document.createDocumentFragment();
    items.forEach((ev) => {
      const raw = eventText(ev);
      const kind = ev && typeof ev.kind === 'string' ? ev.kind : '';
      const row = document.createElement('div');
      row.className = 'err-item' + (kind === 'err' ? ' err' : kind === 'warn' ? ' warn' : '');
      row.setAttribute('role', 'button');
      row.setAttribute('tabindex', '0');
      row.title = t('common.copy');

      const time = document.createElement('span');
      time.className = 'time';
      time.textContent = formatEventTime(ev && ev.ts);

      const txt = document.createElement('span');
      txt.className = 'etext';
      txt.textContent = raw; // 防注入：事件文案一律 textContent

      row.appendChild(time);
      row.appendChild(txt);
      row.addEventListener('click', () => {
        copyEventText(raw);
      });
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          copyEventText(raw);
        }
      });
      frag.appendChild(row);
    });
    box.appendChild(frag);
  }

  function renderLoops() {
    const box = byId('diag-loop-list');
    const meta = byId('diag-timing');
    const cancelAll = byId('diag-cancel-all');
    const loops = loopsList();
    const paused = fileSending();
    if (meta) meta.textContent = timingLine();
    if (cancelAll) cancelAll.classList.toggle('hidden', !loops.length);
    if (!box) return;
    box.textContent = '';
    if (!loops.length) {
      const empty = document.createElement('div');
      empty.className = 'diag-empty';
      empty.textContent = t('diag.noLoopTasks');
      box.appendChild(empty);
    } else {
      const frag = document.createDocumentFragment();
      loops.forEach((lp) => {
        const row = document.createElement('div');
        row.className = 'loop-item';
        const badge = document.createElement('span');
        badge.className = 'badge';
        badge.textContent = paused ? t('diag.loopPausedFile') : t('diag.loopRunning');
        const name = document.createElement('span');
        name.className = 'lname';
        name.textContent = (lp.preview || ('#' + lp.id)) + ' · ' + loopMeta(lp) + (lp.skipped ? ' · ' + t('diag.loopSkippedFmt', { n: lp.skipped }) : '');
        name.title = name.textContent;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ibtn link diag-loop-cancel';
        btn.setAttribute('data-loop-cancel', String(lp.id));
        btn.title = t('diag.loopCancel');
        btn.setAttribute('aria-label', t('diag.loopCancel'));
        btn.textContent = '×';
        row.appendChild(badge);
        row.appendChild(name);
        row.appendChild(btn);
        frag.appendChild(row);
      });
      box.appendChild(frag);
    }
    if (meta) meta.textContent = timingLine();
  }

  function renderAll() {
    syncLabels();
    renderStats();
    renderLoops();
    renderEvents();
  }

  // ---- 剪贴板 / toast ---------------------------------------------------------

  function toast(msg, kind) {
    const ui = C.ui;
    if (ui && typeof ui.toast === 'function') {
      try {
        ui.toast(msg, kind || 'ok');
      } catch (err) {
        warn('toast failed', err);
      }
    }
  }

  /** 走 Lead 的 Comet.ui.copyText；返回 Promise<boolean>（不抛异常）。 */
  function copyToClipboard(text) {
    const ui = C.ui;
    if (!ui || typeof ui.copyText !== 'function') return Promise.resolve(false);
    try {
      return Promise.resolve(ui.copyText(text)).then(
        (ok) => ok !== false,
        () => false
      );
    } catch (err) {
      return Promise.resolve(false);
    }
  }

  function copyDiagnostics() {
    return copyToClipboard(buildDiagText()).then((ok) => {
      if (ok) toast(t('diag.copied'), 'ok');
      else toast(t('diag.copyFailed'), 'err');
      return ok;
    });
  }

  function copyEventText(raw) {
    return copyToClipboard(raw).then((ok) => {
      if (ok) toast(t('diag.copiedEvent', { text: previewText(raw, EVENT_TOAST_MAX) }), 'ok');
      else toast(t('diag.copyFailed'), 'err');
      return ok;
    });
  }

  // ---- 可见性 / rAF 帧间隔 P99 -------------------------------------------------

  function isVisible() {
    if (!panel) return false;
    if (panel.classList.contains('hidden')) return false;
    if (panel.hidden === true) return false;
    if (panel.offsetParent === null) return false;
    if (document.hidden === true) return false;
    return true;
  }

  function resetP99Window() {
    samples = [];
    lastFrameTs = null;
    lastP99Update = -1;
  }

  function startRaf() {
    if (loopActive) return;
    if (typeof window.requestAnimationFrame !== 'function') return;
    loopActive = true;
    resetP99Window();
    rafId = window.requestAnimationFrame(onFrame);
  }

  function stopRaf() {
    if (!loopActive) return;
    loopActive = false;
    if (rafId) {
      if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    resetP99Window(); // 隐藏时保持 p99Value 与显示值；重新可见时新窗口从零累计
  }

  /** rAF 回调：累计相邻帧间隔（丢弃 >1000ms 的切后台间隔），约每 500ms 计算并刷新 P99。 */
  function onFrame(ts) {
    rafId = 0;
    if (!loopActive) return;
    const now = typeof ts === 'number' && Number.isFinite(ts) ? ts : Date.now();
    if (lastFrameTs != null) {
      const dt = now - lastFrameTs;
      if (dt > 0 && dt <= P99_MAX_GAP_MS) {
        samples.push(dt);
        if (samples.length > P99_WINDOW) samples.shift();
      }
    }
    lastFrameTs = now;
    if (samples.length >= 2 && (lastP99Update < 0 || now - lastP99Update >= P99_UPDATE_MS)) {
      const next = p99Of(samples);
      if (next != null) {
        p99Value = next;
        lastP99Update = now;
        setVal('diag-p99', p99Text(), '');
      }
    }
    if (loopActive) rafId = window.requestAnimationFrame(onFrame);
  }

  /** 同步 rAF 启停（不负责重绘数据）：可见且未运行 → 启动；不可见且运行 → 暂停。 */
  function syncLoop() {
    if (!panel) return;
    const vis = isVisible();
    if (vis && !loopActive) startRaf();
    else if (!vis && loopActive) stopRaf();
  }

  /** 看门狗：Lead 通过 class/style/隐藏父级切换可见性时，及时启动/暂停 rAF 并刷新一次数据。 */
  function watchdogTick() {
    if (!panel) return;
    const vis = isVisible();
    if (vis && !loopActive) {
      renderAll();
      startRaf();
    } else if (!vis && loopActive) {
      stopRaf();
    }
  }

  // ---- store 订阅 -------------------------------------------------------------

  function onStoreChange(kind) {
    if (kind === 'config') {
      syncLoop(); // 显隐可能随 config.ui.diagnostics_visible 变化
      if (isVisible()) renderAll(); // 语言变化等：重刷静态文案 + 动态值单位
      return;
    }
    if (!isVisible()) return; // 仅面板可见时更新 DOM；重新可见时 watchdog/renderAll 全量刷新
    if (kind === 'stats') { renderStats(); renderLoops(); }
    else if (kind === 'events') renderEvents();
    else if (kind === 'loops' || kind === 'file') renderLoops();
    else if (kind === 'diagnostics' || kind === 'conn') renderAll();
  }

  function subscribe() {
    const store = C.store;
    if (!store || typeof store.subscribe !== 'function' || unsubStore) return;
    unsubStore = store.subscribe((kind) => onStoreChange(kind));
  }

  // ---- 交互 --------------------------------------------------------------------

  function onClose() {
    const app = C.app;
    if (!app || typeof app.updateConfig !== 'function') {
      warn('app.updateConfig unavailable');
      return;
    }
    try {
      app.updateConfig((cfg) => {
        if (!cfg) return;
        if (!cfg.ui) cfg.ui = {};
        cfg.ui.diagnostics_visible = false;
      });
    } catch (err) {
      warn('close failed', err);
    }
  }

  function bind() {
    const closeBtn = byId('diag-close');
    if (closeBtn) closeBtn.addEventListener('click', onClose);
    const copyBtn = byId('diag-copy');
    if (copyBtn) copyBtn.addEventListener('click', () => copyDiagnostics());
    const cancelAll = byId('diag-cancel-all');
    if (cancelAll) {
      cancelAll.addEventListener('click', () => {
        const ipc = C.ipc;
        if (ipc && typeof ipc.cancelAll === 'function') {
          Promise.resolve(ipc.cancelAll()).catch((err) => warn('cancel all failed', err));
        }
      });
    }
    const loopList = byId('diag-loop-list');
    if (loopList) {
      loopList.addEventListener('click', (e) => {
        const target = e.target && e.target.closest ? e.target.closest('[data-loop-cancel]') : null;
        if (!target) return;
        e.preventDefault();
        const id = Number(target.getAttribute('data-loop-cancel'));
        if (!Number.isFinite(id)) return;
        const ipc = C.ipc;
        if (ipc && typeof ipc.loopCancel === 'function') {
          Promise.resolve(ipc.loopCancel(id)).catch((err) => warn('loop cancel failed', err));
        }
      });
    }
  }

  // ---- 挂载 --------------------------------------------------------------------

  function mount() {
    panel.innerHTML = `
      <div class="panel-head">
        <span data-i18n="diag.title"></span>
        <span class="grow"></span>
        <button type="button" class="ibtn diag-close" id="diag-close" data-i18n-title="common.close" data-i18n-aria="common.close">
          <svg class="icon" aria-hidden="true" focusable="false"><use href="#i-close"/></svg>
        </button>
      </div>
      <div class="diag-body">
        <div class="diag-sec diag-sec-stats">
          <h4 data-i18n="diag.stats"></h4>
          <div class="kv">
            <span class="k" data-i18n="diag.rxBytes"></span><span class="v" id="diag-rx"></span>
            <span class="k" data-i18n="diag.txBytes"></span><span class="v" id="diag-tx"></span>
            <span class="k" data-i18n="diag.overrun"></span><span class="v ok" id="diag-overrun"></span>
            <span class="k" data-i18n="diag.drop"></span><span class="v" id="diag-drop"></span>
            <span class="k" data-i18n="diag.queue"></span><span class="v" id="diag-queue"></span>
            <span class="k" data-i18n="diag.p99"></span><span class="v" id="diag-p99">${DASH}</span>
            <span class="k" data-i18n="diag.skips"></span><span class="v" id="diag-skips"></span>
          </div>
        </div>
        <div class="diag-sec diag-sec-loop">
          <div class="diag-loop-head">
            <h4 data-i18n="diag.loop"></h4>
            <button type="button" class="diag-cancel-all hidden" id="diag-cancel-all" data-i18n="diag.cancelAll"></button>
          </div>
          <div id="diag-loop-list" class="diag-loop-list">
            <div class="diag-empty" data-i18n="diag.noLoopTasks"></div>
          </div>
          <div class="diag-meta" id="diag-timing"></div>
        </div>
        <div class="diag-sec diag-sec-events">
          <h4 data-i18n="diag.events"></h4>
          <div id="diag-events" class="diag-events"></div>
        </div>
        <div class="diag-foot">
          <button type="button" class="btn sm diag-copy-btn" id="diag-copy">
            <svg class="icon" aria-hidden="true" focusable="false"><use href="#i-copy"/></svg>
            <span data-i18n="diag.copy"></span>
          </button>
        </div>
      </div>
    `;
  }

  /** 模块入口（main.js 在 DOM 就绪后调用）。可重复调用：不重复绑定/启动。 */
  function init() {
    panel = document.getElementById('diag-panel');
    if (!panel) {
      warn('#diag-panel not found');
      return;
    }
    if (inited) {
      renderAll();
      syncLoop();
      return;
    }
    inited = true;
    mount();
    bind();
    subscribe();
    renderAll(); // 即使初始隐藏也先填入真实数据，供 Lead 显示时即时可用
    syncLoop();
    if (!watchdogId && typeof window.setInterval === 'function') {
      watchdogId = window.setInterval(watchdogTick, WATCH_MS);
    }
    if (!visListenerBound && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', watchdogTick);
      visListenerBound = true;
    }
  }

  C.diag = { init, p99Of, formatEventTime, previewText, buildDiagText };
})();
