/* quickpanel.js — 快捷发送面板 + 快捷按钮编辑弹窗 + 导入/导出 TOML（G3）。
 *
 * 归属：quick 模块。只渲染 #quick-panel 内部，并自建 #dlg-quickedit 追加到 #modal-layer。
 * 对外：window.Comet.quickpanel = { init }
 * 依赖（Lead）：Comet.app.{updateConfig,isOpen,sendBytes,recordEvent}、Comet.store、
 *   Comet.ui.{toast,reportError,registerModal,openModal,closeModal,confirm,copyText,escapeHtml}、
 *   Comet.i18n、Comet.sendutil（可选，用于 HEX/新行构造）；Comet.quicktoml 由本模块 quicktoml.js 提供。
 *
 * 分工：
 *   - 面板：页签分组（#quick-tabs）+ 按钮网格（#quick-grid）+ 底栏统计（#quick-foot）；Alt+1..9 快捷键。
 *   - 编辑弹窗（registerModal('quickedit')）：打开时深拷贝 config.quick 为工作副本，保存才 updateConfig。
 *   - 导入/导出 TOML：弹窗内部 #qe-io 面板切换，不另开模态。
 */
(function () {
  'use strict';

  const AT_COMMANDS = ['AT', 'AT+RST', 'ATE0', 'ATE1', 'AT+GMR', 'AT+CSQ', 'AT+CGMR', 'AT+CREG?'];
  const SHORTCUT_RE = /^alt\s*\+\s*([1-9])$/i;
  const NL_MAP = { none: [], lf: [0x0a], crlf: [0x0d, 0x0a], cr: [0x0d] };

  // ---- 运行态 ----------------------------------------------------------------
  let inited = false;
  let panel = null;
  let pEls = {};
  let modalEl = null;
  let mEls = {};
  let editing = false;
  let working = { groups: [] };
  let curGroup = 0; // 编辑弹窗当前组（0-based）
  let curBtn = -1; // 编辑弹窗当前按钮（0-based；-1=无选中）
  let panelCurGroup = 0; // 快捷面板当前组（0-based）
  let ioOpen = false;
  let ioMode = 'import';
  let groupPrompt = null; // { mode:'new'|'rename', index }
  let lastGroupClick = null; // { index, time }：真实鼠标双击时首击会重绘列表，用点击时序识别重命名
  let restoreFocus = null;
  let subscribed = false;
  let rectTimer = null; // 编辑弹窗布局变化后 80ms 重抓 RECTS:quickedit（自动化定位）
  // G7：未保存确认 / 右键菜单 / 指定选中打开
  let openTarget = null; // {gi, bi} 右键“编辑”指定打开位置
  let openSnapshot = '';
  let closeApproved = false;
  let closeConfirmPending = false;
  let ctxMenu = null;
  let ctxOpenFor = null;
  let ctxReturnFocus = null;
  // 面板卡片拖拽排序态：{ gi, bi, el, insertPos, to, targetEl }
  let dragState = null;
  let suppressClickUntil = 0;

  // ---- 基础访问器（全部对 Lead 运行时做防御式访问） -------------------------

  function comet() {
    return window.Comet || {};
  }

  function t(key, vars) {
    const i18n = comet().i18n;
    if (i18n && typeof i18n.t === 'function') return i18n.t(key, vars);
    return key;
  }

  function i18nApply(root) {
    const i18n = comet().i18n;
    if (i18n && typeof i18n.apply === 'function' && root) {
      try { i18n.apply(root); } catch (_) { /* ignore */ }
    }
  }

  function dlog(line) {
    try {
      const dev = comet().dev;
      if (dev && typeof dev.log === 'function') dev.log(String(line));
    } catch (_) { /* ignore */ }
  }

  /** 编辑弹窗可见时，布局变化后 80ms 以 tag=quickedit 重抓可见 [id] 坐标（防抖，供自动化定位）。 */
  function scheduleQuickRects() {
    if (!modalEl || modalEl.classList.contains('hidden')) return;
    if (rectTimer != null) {
      try { clearTimeout(rectTimer); } catch (_) { /* ignore */ }
      rectTimer = null;
    }
    rectTimer = setTimeout(function () {
      rectTimer = null;
      try {
        const dev = comet().dev;
        if (dev && typeof dev.rects === 'function') dev.rects('quickedit');
      } catch (_) { /* ignore */ }
    }, 80);
  }

  function cancelQuickRects() {
    if (rectTimer != null) {
      try { clearTimeout(rectTimer); } catch (_) { /* ignore */ }
    }
    rectTimer = null;
  }

  function toast(msg, kind) {
    const ui = comet().ui;
    if (ui && typeof ui.toast === 'function') {
      try { ui.toast(msg, kind || 'ok'); } catch (_) { /* ignore */ }
    }
  }

  function reportError(err, prefix) {
    const ui = comet().ui;
    if (ui && typeof ui.reportError === 'function') {
      try { ui.reportError(err, prefix); return; } catch (_) { /* fallthrough */ }
    }
    const detail = err && err.message ? err.message : '';
    toast((prefix ? prefix + ' · ' : '') + (detail || 'ERR_INTERNAL'), 'err');
  }

  function store() {
    return comet().store || null;
  }

  function state() {
    const st = store();
    return (st && st.state) || {};
  }

  function currentConfig() {
    return state().config || {};
  }

  function isOpen() {
    const c = comet();
    if (c.app && typeof c.app.isOpen === 'function') {
      try { return !!c.app.isOpen(); } catch (_) { /* fallthrough */ }
    }
    return (state().conn || {}).state === 'open';
  }

  function updateConfig(mutator) {
    const c = comet();
    if (c.app && typeof c.app.updateConfig === 'function') {
      return c.app.updateConfig(mutator);
    }
    // 兜底：正常运行始终走 Comet.app.updateConfig。
    const st = store();
    if (st && st.state && st.state.config) {
      let next;
      try { next = JSON.parse(JSON.stringify(st.state.config)); } catch (_) { next = Object.assign({}, st.state.config); }
      mutator(next);
      if (typeof st.setConfig === 'function') st.setConfig(next);
      return next;
    }
    throw new Error('config update unavailable');
  }

  function recordEvent(text, kind) {
    const c = comet();
    if (c.store && typeof c.store.addEvent === 'function') {
      try { c.store.addEvent(text, kind || 'info'); return; } catch (_) { /* fallthrough */ }
    }
    if (c.app && typeof c.app.recordEvent === 'function') {
      try { c.app.recordEvent(text, kind || 'info'); } catch (_) { /* ignore */ }
    }
  }

  async function confirmDialog(message, opts) {
    const ui = comet().ui;
    if (ui && typeof ui.confirm === 'function') {
      try { return !!(await ui.confirm(message, opts)); } catch (_) { return false; }
    }
    try { return !!(window.confirm && window.confirm(message)); } catch (_) { return false; }
  }

  async function copyTextSafe(text) {
    const ui = comet().ui;
    if (ui && typeof ui.copyText === 'function') {
      try { return (await ui.copyText(text)) !== false; } catch (_) { return false; }
    }
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) { /* fallthrough */ }
    return false;
  }

  // ---- 数据归一化 / 深拷贝 ---------------------------------------------------

  function normalizeMode(v) {
    return String(v == null ? '' : v).trim().toLowerCase() === 'hex' ? 'hex' : 'text';
  }

  function normalizeNewline(v) {
    const k = String(v == null ? '' : v).trim().toLowerCase();
    return NL_MAP[k] ? k : 'crlf';
  }

  function isQuickPayloadEmpty(mode, payload) {
    const su = comet().sendutil;
    if (su && typeof su.isPayloadEmpty === 'function') return su.isPayloadEmpty(mode, payload);
    const text = payload == null ? '' : String(payload);
    return normalizeMode(mode) === 'hex' ? text.trim() === '' : text.length === 0;
  }

  function normalizeShortcut(v) {
    const raw = String(v == null ? '' : v).trim();
    if (raw === '') return '';
    const m = SHORTCUT_RE.exec(raw);
    return m ? 'Alt+' + m[1] : raw;
  }

  function cloneQuick(q) {
    const src = q && typeof q === 'object' ? q : {};
    const groups = Array.isArray(src.groups) ? src.groups : [];
    return {
      groups: groups.map(function (g) {
        const gg = g && typeof g === 'object' ? g : {};
        const btns = Array.isArray(gg.buttons) ? gg.buttons : [];
        return {
          name: gg.name == null ? '' : String(gg.name),
          buttons: btns.map(function (b) {
            const bb = b && typeof b === 'object' ? b : {};
            return {
              label: bb.label == null ? '' : String(bb.label),
              mode: normalizeMode(bb.mode),
              payload: bb.payload == null ? '' : String(bb.payload),
              newline: normalizeNewline(bb.newline),
              shortcut: bb.shortcut == null ? '' : String(bb.shortcut),
            };
          }),
        };
      }),
    };
  }

  function groupsOf(cfg) {
    const q = cfg && cfg.quick;
    if (q && Array.isArray(q.groups)) return q.groups;
    return [];
  }

  function groupDisplayName(g) {
    const n = g && g.name != null ? String(g.name) : '';
    return n.trim() || '—';
  }

  function buttonDisplayName(b) {
    const label = b && b.label != null ? String(b.label) : '';
    if (label.trim()) return label.trim();
    const payload = b && b.payload != null ? String(b.payload) : '';
    const compact = payload.trim().replace(/\s+/g, ' ').slice(0, 32);
    return compact || t('quick.buttonName');
  }

  function countTotals(groups) {
    let buttons = 0;
    for (let i = 0; i < groups.length; i += 1) {
      const g = groups[i];
      if (g && Array.isArray(g.buttons)) buttons += g.buttons.length;
    }
    return { groups: groups.length, buttons: buttons };
  }

  // ---- 字节/HEX 工具（优先复用 Comet.sendutil，否则自解析） --------------------

  function encodeUtf8(text) {
    const s = text == null ? '' : String(text);
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s);
    if (typeof Buffer !== 'undefined') {
      const b = Buffer.from(s, 'utf8');
      return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    }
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
      else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
    return Uint8Array.from(out);
  }

  function concatBytes(a, b) {
    if (!b || b.length === 0) return a || new Uint8Array(0);
    if (!a || a.length === 0) return b;
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  function parseHexPayload(text) {
    const su = comet().sendutil;
    if (su && typeof su.parseHexBytes === 'function') return su.parseHexBytes(text);
    const src = text == null ? '' : String(text);
    const tokens = src.split(/\s+/).filter(function (x) { return x.length > 0; });
    const bytes = new Uint8Array(tokens.length);
    for (let i = 0; i < tokens.length; i += 1) {
      if (!/^[0-9A-Fa-f]{2}$/.test(tokens[i])) {
        return { ok: false, token: tokens[i], index: i + 1, errorCode: 'ERR_HEX_INVALID' };
      }
      bytes[i] = parseInt(tokens[i], 16);
    }
    return { ok: true, bytes: bytes, count: bytes.length };
  }

  function newlineBytesFallback(kind) {
    const arr = NL_MAP[normalizeNewline(kind)] || [];
    return new Uint8Array(arr);
  }

  /** 依据按钮 mode/payload/newline 构造发送字节（行尾独立于发送区当前设置）。 */
  function buildQuickPayload(btn, cfg) {
    const mode = normalizeMode(btn.mode);
    const text = btn.payload == null ? '' : String(btn.payload);
    const newline = normalizeNewline(btn.newline);
    const appendNewline = newline !== 'none';
    const su = comet().sendutil;
    const checksum = su && typeof su.checksumConfig === 'function' ? su.checksumConfig(cfg && cfg.send) : null;
    if (su && typeof su.buildManualPayload === 'function') {
      return su.buildManualPayload({ mode: mode, text: text, newline: newline, appendNewline: appendNewline, checksum: checksum });
    }
    let body;
    if (mode === 'hex') {
      body = parseHexPayload(text);
      if (!body || !body.ok) return body || { ok: false, errorCode: 'ERR_HEX_INVALID' };
    } else {
      body = { ok: true, bytes: encodeUtf8(text) };
    }
    const nl = appendNewline ? newlineBytesFallback(newline) : new Uint8Array(0);
    const bytes = concatBytes(body.bytes, nl);
    return { ok: true, bytes: bytes, count: bytes.length };
  }

  // ============================================================================
  // 一、快捷面板
  // ============================================================================

  function buildPanel() {
    panel.innerHTML = [
      '<div class="quick-head">',
      '  <span class="quick-title" data-i18n="quick.title"></span>',
      '  <span class="spacer"></span>',
      '  <button class="ibtn quick-edit-btn" id="btn-quick-edit" type="button" data-i18n-title="quick.edit" data-i18n-aria="quick.edit">',
      '    <svg class="icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><use href="#i-edit"/></svg>',
      '  </button>',
      '</div>',
      '<div class="quick-tabs" id="quick-tabs" role="tablist" data-i18n-aria="quick.groups"></div>',
      '<div class="qnew hidden" id="quick-newgroup">',
      '  <input class="ipt qnew-input" id="quick-newgroup-input" type="text" maxlength="40" autocomplete="off" spellcheck="false" data-i18n-placeholder="quick.groupNamePlaceholder" data-i18n-aria="quick.groupName">',
      '  <button class="ibtn qnew-btn" id="quick-newgroup-ok" type="button" data-i18n-title="common.confirm" data-i18n-aria="common.confirm"><svg class="icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><use href="#i-plus"/></svg></button>',
      '  <button class="ibtn qnew-btn" id="quick-newgroup-cancel" type="button" data-i18n-title="common.cancel" data-i18n-aria="common.cancel"><svg class="icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><use href="#i-close"/></svg></button>',
      '  <div class="qnew-err hidden" id="quick-newgroup-err" role="alert"></div>',
      '</div>',
      '<div class="quick-grid" id="quick-grid"></div>',
      '<div class="quick-foot" id="quick-foot">',
      '  <span class="quick-hint" data-i18n="quick.hint"></span>',
      '  <span class="quick-summary" id="quick-summary"></span>',
      '</div>',
    ].join('\n');

    pEls = {
      editBtn: panel.querySelector('#btn-quick-edit'),
      tabs: panel.querySelector('#quick-tabs'),
      grid: panel.querySelector('#quick-grid'),
      summary: panel.querySelector('#quick-summary'),
      newGroupBox: panel.querySelector('#quick-newgroup'),
      newGroupInput: panel.querySelector('#quick-newgroup-input'),
      newGroupOk: panel.querySelector('#quick-newgroup-ok'),
      newGroupCancel: panel.querySelector('#quick-newgroup-cancel'),
      newGroupErr: panel.querySelector('#quick-newgroup-err'),
    };
  }

  function bindPanel() {
    if (!pEls.editBtn) return;
    pEls.editBtn.addEventListener('click', function () { openEditor(null); });

    if (pEls.grid) {
      // 卡片拖拽排序：自实现指针拖拽（WebView2 中对 button 的原生 HTML5 拖放不可靠）
      pEls.grid.addEventListener('pointerdown', function (e) {
        if (e.button !== 0 || e.isPrimary === false) return;
        const btn = e.target && e.target.closest ? e.target.closest('.qbtn') : null;
        if (!btn || !pEls.grid.contains(btn)) return;
        const gi = parseInt(btn.dataset.groupIndex, 10);
        const bi = parseInt(btn.dataset.btnIndex, 10);
        const cfg = currentConfig();
        const g = groupsOf(cfg)[gi];
        const list = g && Array.isArray(g.buttons) ? g.buttons : [];
        if (!isFinite(gi) || !isFinite(bi) || bi < 0 || bi >= list.length || list.length < 2) return;
        if (isQuickDragging()) finishQuickDrag();
        dragState = {
          gi: gi,
          bi: bi,
          el: btn,
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          active: false,
          insertPos: bi,
          to: bi,
          targetEl: null,
          ghost: null,
          offX: 0,
          offY: 0,
        };
        try { btn.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      });

      window.addEventListener('pointermove', function (e) {
        if (!dragState || e.pointerId !== dragState.pointerId) return;
        const st = dragState;
        if (!st.active) {
          const dx = e.clientX - st.startX;
          const dy = e.clientY - st.startY;
          if (dx * dx + dy * dy < 36) return;
          startQuickDrag(e);
        }
        if (!st.active) return;
        if (e.cancelable) e.preventDefault();
        if (st.ghost) {
          st.ghost.style.left = (e.clientX - st.offX) + 'px';
          st.ghost.style.top = (e.clientY - st.offY) + 'px';
        }
        updateQuickDropTarget(e);
        // 靠近网格上下边缘时自动滚动，便于长列表拖拽
        if (pEls.grid) {
          const gr = pEls.grid.getBoundingClientRect();
          if (e.clientY < gr.top + 26) pEls.grid.scrollTop = Math.max(0, pEls.grid.scrollTop - 10);
          else if (e.clientY > gr.bottom - 26) pEls.grid.scrollTop += 10;
        }
      }, { passive: false });

      window.addEventListener('pointerup', function (e) {
        if (!dragState || e.pointerId !== dragState.pointerId) return;
        const st = dragState;
        if (!st.active) {
          finishQuickDrag();
          return;
        }
        updateQuickDropTarget(e);
        const from = st.bi;
        const to = st.to;
        const gi = st.gi;
        finishQuickDrag();
        suppressClickUntil = Date.now() + 350;
        if (to !== from && from >= 0 && to >= 0) {
          reorderQuickButtonAt(gi, from, to);
        }
      });

      window.addEventListener('pointercancel', function (e) {
        if (!dragState || e.pointerId !== dragState.pointerId) return;
        const active = dragState.active;
        finishQuickDrag();
        if (active) suppressClickUntil = Date.now() + 350;
      });

      window.addEventListener('blur', function () {
        if (dragState) finishQuickDrag();
      });

      pEls.grid.addEventListener('contextmenu', function (e) {
        if (isQuickDragging() && dragState.active) return;
        const btn = e.target && e.target.closest ? e.target.closest('.qbtn') : null;
        if (btn && pEls.grid.contains(btn)) {
          e.preventDefault();
          const gi = parseInt(btn.dataset.groupIndex, 10);
          const bi = parseInt(btn.dataset.btnIndex, 10);
          if (isFinite(gi) && isFinite(bi)) openCtxMenu(gi, bi, e.clientX, e.clientY);
          return;
        }
        if (!pEls.grid.contains(e.target)) return;
        e.preventDefault();
        openGridCtxMenu(panelCurGroup, e.clientX, e.clientY);
      });
      pEls.grid.addEventListener('keydown', function (e) {
        if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
        const btn = e.target && e.target.closest ? e.target.closest('.qbtn') : null;
        if (!btn || !pEls.grid.contains(btn)) return;
        e.preventDefault();
        const gi = parseInt(btn.dataset.groupIndex, 10);
        const bi = parseInt(btn.dataset.btnIndex, 10);
        const r = btn.getBoundingClientRect();
        if (isFinite(gi) && isFinite(bi)) openCtxMenu(gi, bi, r.left + 12, r.bottom + 2);
      });
    }

    pEls.tabs.addEventListener('click', function (e) {
      const tab = e.target && e.target.closest ? e.target.closest('.qtab') : null;
      if (!tab || !pEls.tabs.contains(tab)) return;
      if (tab.classList.contains('add')) {
        togglePanelNewGroup();
        return;
      }
      const idx = parseInt(tab.dataset.groupIndex, 10);
      if (!isFinite(idx)) return;
      closePanelNewGroup();
      panelCurGroup = idx;
      renderPanel();
    });
    pEls.tabs.addEventListener('contextmenu', function (e) {
      const tab = e.target && e.target.closest ? e.target.closest('.qtab') : null;
      if (!tab || tab.classList.contains('add') || !pEls.tabs.contains(tab)) return;
      const idx = parseInt(tab.dataset.groupIndex, 10);
      if (!isFinite(idx)) return;
      e.preventDefault();
      openGroupCtxMenu(idx, e.clientX, e.clientY);
    });
    pEls.tabs.addEventListener('keydown', function (e) {
      if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
      const tab = e.target && e.target.closest ? e.target.closest('.qtab') : null;
      if (!tab || tab.classList.contains('add') || !pEls.tabs.contains(tab)) return;
      const idx = parseInt(tab.dataset.groupIndex, 10);
      if (!isFinite(idx)) return;
      e.preventDefault();
      const r = tab.getBoundingClientRect();
      openGroupCtxMenu(idx, r.left + 12, r.bottom + 2);
    });

    pEls.grid.addEventListener('click', function (e) {
      if (Date.now() < suppressClickUntil) return;
      const btn = e.target && e.target.closest ? e.target.closest('.qbtn') : null;
      if (!btn || !pEls.grid.contains(btn)) return;
      const gi = parseInt(btn.dataset.groupIndex, 10);
      const bi = parseInt(btn.dataset.btnIndex, 10);
      if (!isFinite(gi) || !isFinite(bi)) return;
      const cfg = currentConfig();
      const g = groupsOf(cfg)[gi];
      const b = g && Array.isArray(g.buttons) ? g.buttons[bi] : null;
      if (!b) return;
      Promise.resolve(sendQuickButton(b, cfg)).catch(function (err) {
        reportError(err, t('send.failed'));
      });
    });

    if (pEls.newGroupBox) {
      pEls.newGroupBox.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          if (e.isComposing || e.keyCode === 229) return;
          e.preventDefault();
          e.stopPropagation();
          submitPanelNewGroup();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closePanelNewGroup();
        }
      });
    }
    if (pEls.newGroupOk) pEls.newGroupOk.addEventListener('click', submitPanelNewGroup);
    if (pEls.newGroupCancel) pEls.newGroupCancel.addEventListener('click', closePanelNewGroup);
    if (pEls.newGroupInput) {
      pEls.newGroupInput.addEventListener('input', function () {
        setPanelNewGroupError('');
      });
    }
  }

  function renderPanel() {
    if (!panel) return;
    if (ctxMenu && !ctxMenu.classList.contains('hidden')) closeCtxMenu(false);
    const cfg = currentConfig();
    const groups = groupsOf(cfg);
    if (groups.length === 0) {
      panelCurGroup = 0;
    } else if (!isFinite(panelCurGroup) || panelCurGroup < 0 || panelCurGroup >= groups.length) {
      panelCurGroup = 0;
    }
    const open = isOpen();
    i18nApply(panel);
    renderTabs(groups);
    renderGrid(groups, open);
    renderFoot(groups);
    panel.classList.toggle('quick-closed', !open);
  }

  function renderTabs(groups) {
    if (!pEls.tabs) return;
    pEls.tabs.textContent = '';
    const frag = document.createDocumentFragment();
    for (let i = 0; i < groups.length; i += 1) {
      const g = groups[i];
      const name = groupDisplayName(g);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'qtab' + (i === panelCurGroup ? ' active' : '');
      btn.id = 'quick-tab-' + i;
      btn.dataset.groupIndex = String(i);
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', i === panelCurGroup ? 'true' : 'false');
      btn.title = name;
      btn.textContent = name;
      frag.appendChild(btn);
    }
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'qtab add' + (pEls.newGroupBox && !pEls.newGroupBox.classList.contains('hidden') ? ' open' : '');
    add.id = 'quick-add-group';
    add.title = t('quick.newGroup');
    add.setAttribute('aria-label', t('quick.newGroup'));
    add.textContent = '+';
    frag.appendChild(add);
    pEls.tabs.appendChild(frag);
  }

  function renderGrid(groups, open) {
    if (!pEls.grid) return;
    if (isQuickDragging()) finishQuickDrag();
    pEls.grid.textContent = '';
    pEls.grid.classList.toggle('is-closed', !open);
    const group = groups[panelCurGroup] || null;
    const buttons = group && Array.isArray(group.buttons) ? group.buttons : [];
    if (!group || buttons.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'q-empty';
      empty.textContent = t('quick.empty');
      pEls.grid.appendChild(empty);
      return;
    }
    for (let i = 0; i < buttons.length; i += 1) {
      const b = buttons[i] || {};
      const mode = normalizeMode(b.mode);
      const label = buttonDisplayName(b);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'qbtn';
      btn.id = 'quick-btn-' + panelCurGroup + '-' + i;
      btn.dataset.groupIndex = String(panelCurGroup);
      btn.dataset.btnIndex = String(i);
      btn.dataset.mode = mode;
      if (buttons.length > 1) btn.classList.add('is-sortable');
      if (!open) btn.classList.add('is-closed');
      const sc = b.shortcut == null ? '' : String(b.shortcut).trim();
      btn.title = open ? (sc ? label + ' · ' + sc : label) : t('quick.notOpen');
      btn.setAttribute('aria-label', label + ' · ' + t(mode === 'hex' ? 'send.modeHex' : 'send.modeText'));
      const name = document.createElement('span');
      name.className = 'qname';
      name.textContent = label;
      const tag = document.createElement('span');
      tag.className = 'qtag' + (mode === 'hex' ? ' hex' : '');
      tag.textContent = t(mode === 'hex' ? 'send.modeHex' : 'send.modeText');
      btn.appendChild(name);
      btn.appendChild(tag);
      pEls.grid.appendChild(btn);
    }
  }

  // ---- 面板：卡片拖拽排序 -----------------------------------------------------

  function isQuickDragging() {
    return !!dragState;
  }

  function clearQuickDropMark() {
    if (!dragState) return;
    const el = dragState.targetEl;
    if (el) {
      el.classList.remove('drop-before', 'drop-after');
      dragState.targetEl = null;
    }
  }

  function startQuickDrag(e) {
    const st = dragState;
    if (!st || st.active || !st.el) return;
    const btn = st.el;
    const rect = btn.getBoundingClientRect();
    st.active = true;
    suppressClickUntil = Date.now() + 600;
    closeCtxMenu(false);
    btn.classList.add('is-dragging');
    if (pEls.grid) pEls.grid.classList.add('is-dragging');
    st.offX = Math.max(0, Math.min(rect.width, st.startX - rect.left));
    st.offY = Math.max(0, Math.min(rect.height, st.startY - rect.top));
    try {
      const ghost = btn.cloneNode(true);
      ghost.removeAttribute('id');
      ghost.classList.remove('is-closed', 'is-dragging', 'is-sortable', 'drop-before', 'drop-after');
      ghost.classList.add('qbtn-drag-ghost');
      ghost.style.position = 'fixed';
      ghost.style.left = (e.clientX - st.offX) + 'px';
      ghost.style.top = (e.clientY - st.offY) + 'px';
      ghost.style.width = rect.width + 'px';
      ghost.style.height = rect.height + 'px';
      ghost.style.margin = '0';
      ghost.style.pointerEvents = 'none';
      ghost.style.zIndex = '9999';
      ghost.style.willChange = 'left, top';
      document.body.appendChild(ghost);
      st.ghost = ghost;
    } catch (_) { /* ignore */ }
    dlog('QUICK drag start gi=' + st.gi + ' bi=' + st.bi);
  }

  function finishQuickDrag() {
    const st = dragState;
    dragState = null;
    if (!st) return;
    if (st.ghost && st.ghost.parentNode) st.ghost.parentNode.removeChild(st.ghost);
    if (st.el) {
      st.el.classList.remove('is-dragging');
      try {
        if (st.el.hasPointerCapture && st.el.hasPointerCapture(st.pointerId)) {
          st.el.releasePointerCapture(st.pointerId);
        }
      } catch (_) { /* ignore */ }
    }
    if (pEls.grid) {
      pEls.grid.classList.remove('is-dragging');
      const marked = pEls.grid.querySelectorAll('.drop-before, .drop-after');
      for (let i = 0; i < marked.length; i += 1) {
        marked[i].classList.remove('drop-before', 'drop-after');
      }
    }
  }

  /** 按指针位置计算插入槽位：取最近卡片，左/上半区插在其前，右/下半区插在其后。 */
  function updateQuickDropTarget(e) {
    if (!dragState || !pEls.grid) return;
    const cards = Array.prototype.slice.call(pEls.grid.querySelectorAll('.qbtn'));
    if (!cards.length) return;
    let best = null;
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < cards.length; i += 1) {
      const r = cards[i].getBoundingClientRect();
      const dx = e.clientX < r.left ? r.left - e.clientX : (e.clientX > r.right ? e.clientX - r.right : 0);
      const dy = e.clientY < r.top ? r.top - e.clientY : (e.clientY > r.bottom ? e.clientY - r.bottom : 0);
      const d = dx * dx + dy * dy;
      if (d < bestDist) {
        bestDist = d;
        best = cards[i];
        bestIdx = i;
      }
    }
    if (!best) return;
    const r = best.getBoundingClientRect();
    let after;
    if (e.clientY < r.top) after = false;
    else if (e.clientY > r.bottom) after = true;
    else after = e.clientX >= r.left + r.width / 2;
    const insertPos = bestIdx + (after ? 1 : 0);
    const from = dragState.bi;
    const to = from < insertPos ? insertPos - 1 : insertPos;
    dragState.insertPos = insertPos;
    dragState.to = to;
    clearQuickDropMark();
    if (best !== dragState.el && to !== from) {
      best.classList.add(after ? 'drop-after' : 'drop-before');
      dragState.targetEl = best;
    }
  }

  function reorderQuickButtonAt(gi, from, to) {
    if (from === to) return;
    let applied = null;
    try {
      applied = updateConfig(function (next) {
        if (!next.quick || !Array.isArray(next.quick.groups)) return;
        const g = next.quick.groups[gi];
        if (!g || !Array.isArray(g.buttons)) return;
        if (from < 0 || from >= g.buttons.length || to < 0 || to >= g.buttons.length || from === to) return;
        const moved = g.buttons.splice(from, 1)[0];
        g.buttons.splice(to, 0, moved);
      });
    } catch (err) {
      reportError(err);
      return;
    }
    if (!applied) {
      toast(t('send.failed'), 'err');
      return;
    }
    dlog('QUICK reordered gi=' + gi + ' from=' + from + ' to=' + to);
  }

  function renderFoot(groups) {
    if (!pEls.summary) return;
    const totals = countTotals(groups);
    const summary = t('quick.summary', { groups: totals.groups, buttons: totals.buttons });
    pEls.summary.textContent = summary;
    pEls.summary.title = summary;
  }

  // ---- 面板：新建分组（内联输入，不用 window.prompt） --------------------------

  function setPanelNewGroupError(message) {
    if (!pEls.newGroupErr) return;
    pEls.newGroupErr.textContent = message || '';
    pEls.newGroupErr.classList.toggle('hidden', !message);
  }

  function openPanelNewGroup() {
    if (!pEls.newGroupBox) return;
    pEls.newGroupBox.classList.remove('hidden');
    setPanelNewGroupError('');
    if (pEls.newGroupInput) {
      pEls.newGroupInput.value = '';
      pEls.newGroupInput.focus();
    }
    const add = pEls.tabs && pEls.tabs.querySelector('.qtab.add');
    if (add) add.classList.add('open');
  }

  const CTX_BUTTON_HTML = [
    '<button type="button" id="qctx-send" role="menuitem" data-qctx="send" data-i18n="quick.sendNow"></button>',
    '<button type="button" id="qctx-edit" role="menuitem" data-qctx="edit" data-i18n="quick.edit"></button>',
    '<button type="button" id="qctx-delete" role="menuitem" data-qctx="delete" data-i18n="quick.delete"></button>',
    '<div class="menu-sep"></div>',
    '<button type="button" id="qctx-up" role="menuitem" data-qctx="up" data-i18n="quick.moveUp"></button>',
    '<button type="button" id="qctx-down" role="menuitem" data-qctx="down" data-i18n="quick.moveDown"></button>',
    '<div class="menu-sep"></div>',
    '<button type="button" id="qctx-copy-payload" role="menuitem" data-qctx="copyPayload" data-i18n="quick.copyPayload"></button>',
    '<button type="button" id="qctx-copy-toml" role="menuitem" data-qctx="copyToml" data-i18n="quick.copyButtonToml"></button>',
  ].join('');

  const CTX_GROUP_HTML = [
    '<button type="button" id="qctx-rename-group" role="menuitem" data-qctx="renameGroup" data-i18n="quick.renameGroup"></button>',
    '<button type="button" id="qctx-delete-group" role="menuitem" data-qctx="deleteGroup" data-i18n="quick.delete"></button>',
    '<div class="menu-sep"></div>',
    '<button type="button" id="qctx-new-group" role="menuitem" data-qctx="newGroup" data-i18n="quick.newGroup"></button>',
    '<div class="menu-sep"></div>',
    '<button type="button" id="qctx-up-group" role="menuitem" data-qctx="upGroup" data-i18n="quick.moveGroupUp"></button>',
    '<button type="button" id="qctx-down-group" role="menuitem" data-qctx="downGroup" data-i18n="quick.moveGroupDown"></button>',
  ].join('');

  const CTX_GRID_HTML = [
    '<button type="button" id="qctx-new-button" role="menuitem" data-qctx="newButton" data-i18n="quick.buttonNew"></button>',
    '<button type="button" id="qctx-new-group-grid" role="menuitem" data-qctx="newGroup" data-i18n="quick.newGroup"></button>',
    '<div class="menu-sep"></div>',
    '<button type="button" id="qctx-open-editor" role="menuitem" data-qctx="openEditor" data-i18n="quick.openEditor"></button>',
    '<button type="button" id="qctx-import-toml" role="menuitem" data-qctx="importToml" data-i18n="quick.importTitle"></button>',
  ].join('');

  function openCtxMenu(gi, bi, x, y) {
    const cfg = currentConfig();
    const groups = groupsOf(cfg);
    const g = groups[gi];
    const b = g && Array.isArray(g.buttons) ? g.buttons[bi] : null;
    if (!b) return;
    showCtxMenu('button', { gi: gi, bi: bi }, x, y, 'quick.buttonActions', function (setDis) {
      setDis('send', !isOpen());
      setDis('edit', false);
      setDis('delete', false);
      setDis('up', bi <= 0);
      setDis('down', bi >= g.buttons.length - 1);
      const payload = b.payload == null ? '' : String(b.payload);
      setDis('copyPayload', payload.length === 0);
      setDis('copyToml', false);
    });
  }

  function openGroupCtxMenu(gi, x, y) {
    const cfg = currentConfig();
    const groups = groupsOf(cfg);
    const g = groups[gi];
    if (!g) return;
    showCtxMenu('group', { gi: gi }, x, y, 'quick.groupActions', function (setDis) {
      setDis('renameGroup', false);
      setDis('deleteGroup', groups.length <= 1);
      setDis('newGroup', false);
      setDis('upGroup', gi <= 0);
      setDis('downGroup', gi >= groups.length - 1);
    });
  }

  function openGridCtxMenu(gi, x, y) {
    const cfg = currentConfig();
    const groups = groupsOf(cfg);
    const hasGroup = !!(groups[gi]);
    showCtxMenu('grid', { gi: gi }, x, y, 'quick.panelActions', function (setDis) {
      setDis('newButton', !hasGroup);
      setDis('newGroup', false);
      setDis('openEditor', false);
      setDis('importToml', false);
    });
  }

  function showCtxMenu(kind, data, x, y, ariaKey, configure) {
    if (!ctxMenu) buildCtxMenu();
    if (!ctxMenu) return;
    closeCtxMenu();
    if (typeof document.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      try { document.dispatchEvent(new CustomEvent('comet:ctx-open')); } catch (_) { /* ignore */ }
    }
    const html = kind === 'group' ? CTX_GROUP_HTML : (kind === 'grid' ? CTX_GRID_HTML : CTX_BUTTON_HTML);
    ctxMenu.innerHTML = html;
    ctxMenu.setAttribute('aria-label', t(ariaKey));
    i18nApply(ctxMenu);
    ctxOpenFor = Object.assign({ kind: kind }, data || {});
    ctxReturnFocus = document.activeElement;
    const setDis = function (act, dis) {
      const it = ctxMenu.querySelector('button[data-qctx="' + act + '"]');
      if (it) it.disabled = !!dis;
    };
    if (typeof configure === 'function') configure(setDis);
    ctxMenu.classList.remove('hidden');
    const rect = ctxMenu.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;
    const left = Math.max(4, Math.min(x, vw - rect.width - 4));
    const top = Math.max(4, Math.min(y, vh - rect.height - 4));
    ctxMenu.style.left = left + 'px';
    ctxMenu.style.top = top + 'px';
    const first = ctxMenu.querySelector('button[data-qctx]:not(:disabled)');
    if (first) {
      try { first.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
    }
    dlog('QUICK ctx open kind=' + kind + ' ' + JSON.stringify(data || {}));
    const dev = comet().dev;
    if (dev && typeof dev.rects === 'function') {
      setTimeout(function () { try { dev.rects('ui'); } catch (_) { /* ignore */ } }, 60);
    }
  }

  function closeCtxMenu(restoreFocusToBtn) {
    if (ctxMenu && !ctxMenu.classList.contains('hidden')) {
      ctxMenu.classList.add('hidden');
    }
    ctxOpenFor = null;
    const target = ctxReturnFocus;
    ctxReturnFocus = null;
    if (restoreFocusToBtn && target && target.isConnected && typeof target.focus === 'function') {
      try { target.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
    }
  }

  function onCtxClick(e) {
    const item = e.target && e.target.closest ? e.target.closest('button[data-qctx]') : null;
    if (!item || item.disabled) return;
    const tgt = ctxOpenFor;
    const act = item.dataset.qctx;
    closeCtxMenu(false);
    if (!tgt || !act) return;
    dlog('QUICK ctx action=' + act + ' kind=' + (tgt.kind || 'button') + ' gi=' + tgt.gi + ' bi=' + tgt.bi);
    const kind = tgt.kind || 'button';
    if (kind === 'button') {
      if (act === 'send') {
        const cfg = currentConfig();
        const g = groupsOf(cfg)[tgt.gi];
        const b = g && Array.isArray(g.buttons) ? g.buttons[tgt.bi] : null;
        if (b) Promise.resolve(sendQuickButton(b, cfg)).catch(function (err) { reportError(err, t('send.failed')); });
      } else if (act === 'edit') {
        closePanelNewGroup();
        panelCurGroup = tgt.gi;
        renderPanel();
        openEditor({ gi: tgt.gi, bi: tgt.bi });
      } else if (act === 'delete') {
        Promise.resolve(deleteQuickButtonAt(tgt.gi, tgt.bi)).catch(function (err) { reportError(err); });
      } else if (act === 'up' || act === 'down') {
        moveQuickButtonAt(tgt.gi, tgt.bi, act === 'up' ? -1 : 1);
      } else if (act === 'copyPayload') {
        Promise.resolve(copyQuickPayload(tgt.gi, tgt.bi)).catch(function (err) { reportError(err); });
      } else if (act === 'copyToml') {
        Promise.resolve(copyQuickButtonToml(tgt.gi, tgt.bi)).catch(function (err) { reportError(err); });
      }
      return;
    }
    if (kind === 'group') {
      if (act === 'renameGroup') renameQuickGroupFromPanel(tgt.gi);
      else if (act === 'deleteGroup') Promise.resolve(deleteQuickGroupAt(tgt.gi)).catch(function (err) { reportError(err); });
      else if (act === 'newGroup') openPanelNewGroup();
      else if (act === 'upGroup' || act === 'downGroup') moveQuickGroupAt(tgt.gi, act === 'upGroup' ? -1 : 1);
      return;
    }
    if (kind === 'grid') {
      if (act === 'newButton') newQuickButtonFromPanel(tgt.gi);
      else if (act === 'newGroup') openPanelNewGroup();
      else if (act === 'openEditor') openEditor(null);
      else if (act === 'importToml') openImportTomlFromPanel();
    }
  }

  function onCtxKeyDown(e) {
    if (!ctxMenu) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeCtxMenu(true);
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = Array.from(ctxMenu.querySelectorAll('button[data-qctx]:not(:disabled)'));
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown'
      ? (idx < 0 ? 0 : (idx + 1) % items.length)
      : (idx < 0 ? items.length - 1 : (idx - 1 + items.length) % items.length);
    try { items[next].focus({ preventScroll: true }); } catch (_) { /* ignore */ }
  }

  function buildCtxMenu() {
    if (ctxMenu) return;
    ctxMenu = document.createElement('div');
    ctxMenu.id = 'menu-quick-ctx';
    ctxMenu.className = 'menu quick-ctx hidden';
    ctxMenu.setAttribute('role', 'menu');
    ctxMenu.setAttribute('aria-label', t('quick.buttonActions'));
    document.body.appendChild(ctxMenu);
    ctxMenu.addEventListener('click', onCtxClick);
    ctxMenu.addEventListener('keydown', onCtxKeyDown);
    document.addEventListener('comet:ctx-open', function () { closeCtxMenu(false); });
    document.addEventListener('click', function (e) {
      if (!ctxMenu || ctxMenu.classList.contains('hidden')) return;
      if (ctxMenu.contains(e.target)) return;
      closeCtxMenu(false);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || !ctxMenu || ctxMenu.classList.contains('hidden')) return;
      closeCtxMenu(false);
    }, true);
    window.addEventListener('resize', function () { closeCtxMenu(false); });
    window.addEventListener('blur', function () { closeCtxMenu(false); });
  }

  async function copyQuickPayload(gi, bi) {
    const cfg = currentConfig();
    const g = groupsOf(cfg)[gi];
    const b = g && Array.isArray(g.buttons) ? g.buttons[bi] : null;
    if (!b) return false;
    const payload = b.payload == null ? '' : String(b.payload);
    if (!payload) return false;
    const ok = await copyTextSafe(payload);
    toast(t(ok ? 'quick.copiedPayload' : 'rx.copyFailed'), ok ? 'ok' : 'err');
    return ok;
  }

  async function copyQuickButtonToml(gi, bi) {
    const cfg = currentConfig();
    const g = groupsOf(cfg)[gi];
    const b = g && Array.isArray(g.buttons) ? g.buttons[bi] : null;
    if (!b) return false;
    const qt = comet().quicktoml;
    if (!qt || typeof qt.stringifyQuickToml !== 'function') {
      toast(t('send.failed'), 'err');
      return false;
    }
    const normalized = cloneQuick({ groups: [{ name: g.name == null ? '' : String(g.name), buttons: [b] }] });
    const text = qt.stringifyQuickToml(normalized);
    const ok = await copyTextSafe(text);
    toast(t(ok ? 'quick.copiedToml' : 'rx.copyFailed'), ok ? 'ok' : 'err');
    return ok;
  }

  async function deleteQuickGroupAt(gi) {
    const cfg = currentConfig();
    const groups = groupsOf(cfg);
    if (groups.length <= 1) {
      toast(t('quick.groupDeleteLast'), 'warn');
      return false;
    }
    const g = groups[gi];
    if (!g) return false;
    const ok = await confirmDialog(t('quick.groupDeleteConfirm', {
      name: groupDisplayName(g),
      count: Array.isArray(g.buttons) ? g.buttons.length : 0,
    }), {
      title: t('quick.delete'),
      okText: t('quick.delete'),
      cancelText: t('common.cancel'),
      danger: true,
    });
    if (!ok) return false;
    let applied = null;
    try {
      applied = updateConfig(function (next) {
        if (!next.quick || !Array.isArray(next.quick.groups)) return;
        if (next.quick.groups[gi]) next.quick.groups.splice(gi, 1);
      });
    } catch (err) {
      reportError(err);
      return false;
    }
    if (!applied) {
      toast(t('send.failed'), 'err');
      return false;
    }
    if (panelCurGroup === gi) panelCurGroup = Math.max(0, gi - 1);
    else if (panelCurGroup > gi) panelCurGroup -= 1;
    toast(t('quick.groupDeleted'), 'ok');
    dlog('QUICK group deleted gi=' + gi);
    renderPanel();
    return true;
  }

  function moveQuickGroupAt(gi, delta) {
    const cfg = currentConfig();
    const groups = groupsOf(cfg);
    const j = gi + delta;
    if (!groups[gi] || j < 0 || j >= groups.length) return false;
    let applied = null;
    try {
      applied = updateConfig(function (next) {
        if (!next.quick || !Array.isArray(next.quick.groups)) return;
        const list = next.quick.groups;
        if (!list[gi] || !list[j]) return;
        const tmp = list[gi];
        list[gi] = list[j];
        list[j] = tmp;
      });
    } catch (err) {
      reportError(err);
      return false;
    }
    if (!applied) {
      toast(t('send.failed'), 'err');
      return false;
    }
    panelCurGroup = j;
    dlog('QUICK group moved gi=' + gi + ' -> ' + j);
    renderPanel();
    return true;
  }

  function renameQuickGroupFromPanel(gi) {
    const cfg = currentConfig();
    const groups = groupsOf(cfg);
    if (!groups[gi]) return;
    closePanelNewGroup();
    openEditor({ gi: gi, bi: 0 });
    if (editing && working.groups[gi]) {
      curGroup = gi;
      const g = working.groups[gi];
      curBtn = g && Array.isArray(g.buttons) && g.buttons.length ? 0 : -1;
      startGroupRename(gi);
    }
  }

  function newQuickButtonFromPanel(gi) {
    const cfg = currentConfig();
    const groups = groupsOf(cfg);
    if (!groups[gi]) {
      openEditor(null);
      return;
    }
    closePanelNewGroup();
    openEditor({ gi: gi, bi: 0 });
    if (editing && working.groups[gi]) {
      curGroup = gi;
      addButton();
    }
  }

  function openImportTomlFromPanel() {
    closePanelNewGroup();
    openEditor(null);
    if (editing) Promise.resolve(openIo('import')).catch(function (err) { reportError(err); });
  }

  async function deleteQuickButtonAt(gi, bi) {
    const cfg = currentConfig();
    const g = groupsOf(cfg)[gi];
    const b = g && Array.isArray(g.buttons) ? g.buttons[bi] : null;
    if (!b) return;
    const name = buttonDisplayName(b);
    const ok = await confirmDialog(t('quick.deleteConfirm', { name: name }), {
      title: t('quick.delete'),
      okText: t('quick.delete'),
      cancelText: t('common.cancel'),
      danger: true,
    });
    if (!ok) return;
    let applied = null;
    try {
      applied = updateConfig(function (next) {
        if (!next.quick || !Array.isArray(next.quick.groups)) return;
        const g2 = next.quick.groups[gi];
        if (g2 && Array.isArray(g2.buttons) && bi < g2.buttons.length) g2.buttons.splice(bi, 1);
      });
    } catch (err) {
      reportError(err);
      return;
    }
    if (!applied) {
      toast(t('send.failed'), 'err');
      return;
    }
    toast(t('quick.deleted'), 'ok');
    dlog('QUICK deleted gi=' + gi + ' bi=' + bi);
    recordEvent(t('quick.deleted'), 'quick');
  }

  function moveQuickButtonAt(gi, bi, delta) {
    let applied = null;
    try {
      applied = updateConfig(function (next) {
        if (!next.quick || !Array.isArray(next.quick.groups)) return;
        const g = next.quick.groups[gi];
        if (!g || !Array.isArray(g.buttons)) return;
        const j = bi + delta;
        if (bi < 0 || j < 0 || j >= g.buttons.length) return;
        const tmp = g.buttons[bi];
        g.buttons[bi] = g.buttons[j];
        g.buttons[j] = tmp;
      });
    } catch (err) {
      reportError(err);
      return;
    }
    if (!applied) {
      toast(t('send.failed'), 'err');
    } else {
      dlog('QUICK moved gi=' + gi + ' bi=' + bi + ' delta=' + delta);
    }
  }

  function closePanelNewGroup() {
    if (!pEls.newGroupBox) return;
    pEls.newGroupBox.classList.add('hidden');
    setPanelNewGroupError('');
    if (pEls.newGroupInput) pEls.newGroupInput.value = '';
    const add = pEls.tabs && pEls.tabs.querySelector('.qtab.add');
    if (add) add.classList.remove('open');
  }

  function togglePanelNewGroup() {
    if (!pEls.newGroupBox) return;
    if (pEls.newGroupBox.classList.contains('hidden')) openPanelNewGroup();
    else closePanelNewGroup();
  }

  function submitPanelNewGroup() {
    if (!pEls.newGroupInput) return;
    const name = pEls.newGroupInput.value.trim();
    if (!name) {
      const msg = t('quick.groupNameEmpty');
      setPanelNewGroupError(msg);
      toast(msg, 'warn');
      pEls.newGroupInput.focus();
      return;
    }
    const cfg = currentConfig();
    const groups = groupsOf(cfg);
    for (let i = 0; i < groups.length; i += 1) {
      if (groupDisplayName(groups[i]) === name) {
        const msg = t('quick.groupNameDuplicated');
        setPanelNewGroupError(msg);
        toast(msg, 'warn');
        pEls.newGroupInput.focus();
        return;
      }
    }
    const newIndex = groups.length;
    const prevGroup = panelCurGroup;
    panelCurGroup = newIndex;
    let applied = null;
    try {
      applied = updateConfig(function (next) {
        if (!next.quick || typeof next.quick !== 'object') next.quick = {};
        if (!Array.isArray(next.quick.groups)) next.quick.groups = [];
        next.quick.groups.push({ name: name, buttons: [] });
      });
    } catch (err) {
      panelCurGroup = prevGroup;
      reportError(err);
      return;
    }
    if (!applied) {
      panelCurGroup = prevGroup;
      toast(t('send.failed'), 'err');
      return;
    }
    closePanelNewGroup();
    toast(t('quick.groupAdded'), 'ok');
    renderPanel();
  }

  // ---- 面板：发送 & Alt+数字 --------------------------------------------------

  async function sendQuickButton(btn, cfg) {
    const name = buttonDisplayName(btn);
    if (!isOpen()) {
      toast(t('quick.notOpen'), 'warn');
      return;
    }
    const mode = normalizeMode(btn.mode);
    const payload = btn.payload == null ? '' : String(btn.payload);
    if (isQuickPayloadEmpty(mode, payload)) {
      toast(t('quick.payloadRequired', { name: name }), 'warn');
      return;
    }
    if (mode === 'hex') {
      const parsed = parseHexPayload(payload);
      if (!parsed || !parsed.ok) {
        toast(t('send.hexInvalidToken', {
          index: (parsed && parsed.index) || 1,
          token: parsed && parsed.token != null ? parsed.token : payload,
        }), 'err');
        return;
      }
    }
    let built;
    try {
      built = buildQuickPayload(btn, cfg);
    } catch (err) {
      reportError(err, t('send.failed'));
      return;
    }
    if (!built || !built.ok) {
      const token = built && built.token != null ? built.token : payload;
      toast(t('send.hexInvalidToken', { index: (built && built.index) || 1, token: token }), 'err');
      return;
    }
    if (!built.bytes || built.bytes.length === 0) {
      toast(t('quick.payloadRequired', { name: name }), 'warn');
      return;
    }
    const app = comet().app;
    if (!app || typeof app.sendBytes !== 'function') {
      toast(t('send.failed'), 'err');
      return;
    }
    let ok = false;
    try {
      ok = await app.sendBytes(built.bytes, { mode: 'quick', prefix: t('send.failed') });
    } catch (err) {
      reportError(err, t('send.failed'));
      return;
    }
    if (ok === false) return; // sendBytes 已 toast/reportError
    const msg = t('quick.sent', { name: name });
    toast(msg, 'ok');
    recordEvent(msg, 'info');
  }

  /** 解析按钮快捷键映射：显式 Alt+N 覆盖，其余数字回退到“当前组前 9 个按钮”。 */
  function resolveShortcutIndex(buttons, digit) {
    const map = {};
    const upto = Math.min(buttons.length, 9);
    for (let i = 0; i < upto; i += 1) map[i + 1] = i;
    const explicit = {};
    for (let i = 0; i < buttons.length; i += 1) {
      const b = buttons[i];
      const sc = b && b.shortcut != null ? String(b.shortcut).trim() : '';
      const m = SHORTCUT_RE.exec(sc);
      if (!m) continue;
      const d = parseInt(m[1], 10);
      if (!explicit[d]) {
        map[d] = i;
        explicit[d] = true;
      }
    }
    return Object.prototype.hasOwnProperty.call(map, digit) ? map[digit] : -1;
  }

  function digitFromEvent(e) {
    const code = e.code || '';
    const m = /^(?:Digit|Numpad)([1-9])$/.exec(code);
    if (m) return parseInt(m[1], 10);
    const key = e.key || '';
    if (/^[1-9]$/.test(key)) return parseInt(key, 10);
    return 0;
  }

  function editableFocus() {
    const ae = document.activeElement;
    if (!ae) return false;
    const tag = String(ae.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (ae.isContentEditable) return true;
    return false;
  }

  function anyModalVisible() {
    if (editing) return true;
    const ml = document.getElementById('modal-layer');
    if (ml && !ml.classList.contains('hidden')) return true;
    const cl = document.getElementById('confirm-layer');
    if (cl && !cl.classList.contains('hidden')) return true;
    return false;
  }

  function onGlobalKeyDown(e) {
    if (!e || e.altKey !== true || e.ctrlKey || e.metaKey) return;
    if (e.isComposing || e.repeat || e.defaultPrevented) return;
    const digit = digitFromEvent(e);
    if (!digit) return;
    if (editableFocus()) return;
    if (anyModalVisible()) return;
    const cfg = currentConfig();
    const groups = groupsOf(cfg);
    const g = groups[panelCurGroup];
    if (!g || !Array.isArray(g.buttons) || g.buttons.length === 0) return;
    const bi = resolveShortcutIndex(g.buttons, digit);
    if (bi < 0) return;
    const b = g.buttons[bi];
    if (!b) return;
    e.preventDefault();
    if (typeof e.stopPropagation === 'function') e.stopPropagation();
    Promise.resolve(sendQuickButton(b, cfg)).catch(function (err) {
      reportError(err, t('send.failed'));
    });
  }

  // ============================================================================
  // 二、快捷编辑弹窗
  // ============================================================================

  function modalTemplate() {
    return [
      '<div class="modal-head">',
      '  <span id="qe-title" data-i18n="quick.edit"></span>',
      '  <span class="spacer"></span>',
      '  <button class="ibtn" id="qe-close-x" type="button" data-close-modal="1" data-i18n-title="common.close" data-i18n-aria="common.close">',
      '    <svg class="icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><use href="#i-close"/></svg>',
      '  </button>',
      '</div>',
      '<div class="modal-body qe-body">',
      '  <div class="qe" id="qe-main">',
      '    <div class="qe-list" id="qe-list">',
      '      <div class="gtitle" data-i18n="quick.groups"></div>',
      '      <div class="qe-groups" id="qe-groups"></div>',
      '      <button class="btn sm ghost qe-add" id="qe-add-group" type="button"><svg class="icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><use href="#i-plus"/></svg><span data-i18n="quick.newGroup"></span></button>',
      '      <div class="qe-newgroup hidden" id="qe-newgroup">',
      '        <input class="ipt qe-newgroup-input" id="qe-newgroup-input" type="text" maxlength="40" autocomplete="off" spellcheck="false" data-i18n-placeholder="quick.groupNamePlaceholder" data-i18n-aria="quick.groupName">',
      '        <button class="ibtn qe-mini" id="qe-newgroup-ok" type="button" data-i18n-title="common.confirm" data-i18n-aria="common.confirm"><svg class="icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><use href="#i-plus"/></svg></button>',
      '        <button class="ibtn qe-mini" id="qe-newgroup-cancel" type="button" data-i18n-title="common.cancel" data-i18n-aria="common.cancel"><svg class="icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><use href="#i-close"/></svg></button>',
      '        <div class="qe-inline-err hidden" id="qe-newgroup-err" role="alert"></div>',
      '      </div>',
      '      <div class="gtitle qe-gtitle-buttons" data-i18n="quick.buttons"></div>',
      '      <div class="qe-buttons" id="qe-buttons"></div>',
      '      <div class="qe-empty hidden" id="qe-buttons-empty"></div>',
      '      <button class="btn sm ghost qe-add" id="qe-add-btn" type="button"><svg class="icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><use href="#i-plus"/></svg><span data-i18n="quick.buttonNew"></span></button>',
      '      <button class="btn sm ghost qe-add" id="qe-preset" type="button"><svg class="icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><use href="#i-refresh"/></svg><span data-i18n="quick.preset"></span></button>',
      '    </div>',
      '    <div class="qe-form" id="qe-form">',
      '      <div class="qe-form-empty hidden" id="qe-form-empty"><span data-i18n="quick.selectButton"></span></div>',
      '      <div class="form-row">',
      '        <label class="form-label" for="qe-name"><span data-i18n="quick.buttonName"></span></label>',
      '        <span class="form-ctl"><input class="ipt text qe-ipt" id="qe-name" type="text" maxlength="60" autocomplete="off" spellcheck="false" data-i18n-placeholder="quick.buttonNamePlaceholder"></span>',
      '      </div>',
      '      <div class="form-row">',
      '        <span class="form-label"><span data-i18n="quick.sendMode"></span></span>',
      '        <span class="form-ctl"><div class="seg" id="qe-mode-seg" role="group" data-i18n-aria="quick.sendMode">',
      '          <button type="button" data-mode="text" class="active" data-i18n="send.modeText" aria-pressed="true"></button>',
      '          <button type="button" data-mode="hex" data-i18n="send.modeHex" aria-pressed="false"></button>',
      '        </div></span>',
      '      </div>',
      '      <div class="form-row qe-row-payload">',
      '        <label class="form-label" for="qe-payload"><span data-i18n="quick.content"></span><small data-i18n="quick.contentHint"></small></label>',
      '        <span class="form-ctl qe-ctl-payload">',
      '          <textarea class="qe-textarea" id="qe-payload" spellcheck="false" data-i18n-placeholder="quick.contentHint"></textarea>',
      '        </span>',
      '      </div>',
      '      <div class="form-row qe-row-newline">',
      '        <span class="form-label"><span data-i18n="send.newline"></span></span>',
      '        <span class="form-ctl"><div class="seg qe-newline-seg" id="qe-newline-seg" role="group" data-i18n-aria="send.newline">',
      '          <button type="button" data-newline="none" data-i18n="send.newlineNone" aria-pressed="false"></button>',
      '          <button type="button" data-newline="lf" data-i18n="send.newlineLf" aria-pressed="false"></button>',
      '          <button type="button" data-newline="crlf" class="active" data-i18n="send.newlineCrlf" aria-pressed="true"></button>',
      '          <button type="button" data-newline="cr" data-i18n="send.newlineCr" aria-pressed="false"></button>',
      '        </div></span>',
      '      </div>',
      '      <div class="form-row qe-row-shortcut">',
      '        <label class="form-label" for="qe-shortcut"><span data-i18n="quick.shortcut"></span><small data-i18n="quick.shortcutHint"></small></label>',
      '        <span class="form-ctl"><input class="ipt text qe-ipt qe-ipt-shortcut" id="qe-shortcut" type="text" maxlength="12" autocomplete="off" spellcheck="false" placeholder="Alt+1"></span>',
      '      </div>',
      '      <div class="qe-form-err hidden" id="qe-form-err" role="alert"></div>',
      '    </div>',
      '  </div>',
      '  <div class="qe-io hidden" id="qe-io">',
      '    <div class="qe-io-head"><span class="qe-io-title" id="qe-io-title"></span></div>',
      '    <p class="qe-io-hint" data-i18n="quick.ioHint"></p>',
      '    <textarea class="qe-textarea qe-io-text" id="qe-io-text" spellcheck="false" autocomplete="off"></textarea>',
      '    <div class="qe-io-err hidden" id="qe-io-err" role="alert"></div>',
      '    <div class="qe-io-actions">',
      '      <button class="btn sm ghost" id="qe-io-copy" type="button" data-i18n="quick.copyToml"></button>',
      '      <button class="btn sm ghost" id="qe-io-file" type="button"></button>',
      '      <span class="spacer"></span>',
      '      <button class="btn sm" id="qe-io-close" type="button" data-i18n="common.close"></button>',
      '      <button class="btn sm" id="qe-io-merge" type="button" data-i18n="quick.merge"></button>',
      '      <button class="btn sm primary" id="qe-io-replace" type="button" data-i18n="quick.replace"></button>',
      '    </div>',
      '  </div>',
      '</div>',
      '<div class="modal-foot qe-foot" id="qe-foot">',
      '  <button class="btn sm ghost qe-icon-btn" id="qe-up" type="button" data-i18n-title="quick.moveUp" data-i18n-aria="quick.moveUp"><svg class="icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><use href="#i-up"/></svg></button>',
      '  <button class="btn sm ghost qe-icon-btn" id="qe-down" type="button" data-i18n-title="quick.moveDown" data-i18n-aria="quick.moveDown"><svg class="icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><use href="#i-down"/></svg></button>',
      '  <button class="btn sm ghost qe-del-btn" id="qe-delete" type="button"><svg class="icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><use href="#i-trash"/></svg><span data-i18n="quick.delete"></span></button>',
      '  <span class="spacer"></span>',
      '  <button class="btn sm ghost" id="qe-import" type="button" data-i18n="quick.import"></button>',
      '  <button class="btn sm ghost" id="qe-export" type="button" data-i18n="quick.export"></button>',
      '  <button class="btn sm" id="qe-cancel" type="button" data-close-modal="1" data-i18n="common.cancel"></button>',
      '  <button class="btn sm primary" id="qe-save" type="button" data-i18n="common.save"></button>',
      '</div>',
    ].join('\n');
  }

  function buildModal() {
    const layer = document.getElementById('modal-layer') || document.body;
    modalEl = document.createElement('div');
    modalEl.id = 'dlg-quickedit';
    modalEl.className = 'modal qe-modal hidden';
    modalEl.setAttribute('role', 'dialog');
    modalEl.setAttribute('aria-modal', 'true');
    modalEl.setAttribute('aria-labelledby', 'qe-title');
    modalEl.innerHTML = modalTemplate();
    layer.appendChild(modalEl);

    const ids = [
      'qe-main', 'qe-io', 'qe-io-title', 'qe-io-text', 'qe-io-err', 'qe-io-copy', 'qe-io-file', 'qe-io-merge',
      'qe-io-replace', 'qe-io-close', 'qe-groups', 'qe-buttons', 'qe-buttons-empty', 'qe-add-group',
      'qe-add-btn', 'qe-preset', 'qe-newgroup', 'qe-newgroup-input', 'qe-newgroup-ok',
      'qe-newgroup-cancel', 'qe-newgroup-err', 'qe-form', 'qe-name', 'qe-mode-seg', 'qe-payload',
      'qe-newline-seg', 'qe-shortcut', 'qe-form-err', 'qe-form-empty', 'qe-up', 'qe-down',
      'qe-delete', 'qe-import', 'qe-export', 'qe-cancel', 'qe-save', 'qe-foot',
    ];
    mEls = {};
    ids.forEach(function (id) {
      mEls[id] = modalEl.querySelector('#' + id);
    });
    // 友好别名
    mEls.main = mEls['qe-main'];
    mEls.io = mEls['qe-io'];
    mEls.ioTitle = mEls['qe-io-title'];
    mEls.ioText = mEls['qe-io-text'];
    mEls.ioErr = mEls['qe-io-err'];
    mEls.ioCopy = mEls['qe-io-copy'];
    mEls.ioFile = mEls['qe-io-file'];
    mEls.ioMerge = mEls['qe-io-merge'];
    mEls.ioReplace = mEls['qe-io-replace'];
    mEls.ioClose = mEls['qe-io-close'];
    mEls.groups = mEls['qe-groups'];
    mEls.buttons = mEls['qe-buttons'];
    mEls.buttonsEmpty = mEls['qe-buttons-empty'];
    mEls.addGroup = mEls['qe-add-group'];
    mEls.addBtn = mEls['qe-add-btn'];
    mEls.preset = mEls['qe-preset'];
    mEls.newgroup = mEls['qe-newgroup'];
    mEls.newgroupInput = mEls['qe-newgroup-input'];
    mEls.newgroupOk = mEls['qe-newgroup-ok'];
    mEls.newgroupCancel = mEls['qe-newgroup-cancel'];
    mEls.newgroupErr = mEls['qe-newgroup-err'];
    mEls.form = mEls['qe-form'];
    mEls.name = mEls['qe-name'];
    mEls.modeSeg = mEls['qe-mode-seg'];
    mEls.payload = mEls['qe-payload'];
    mEls.newlineSeg = mEls['qe-newline-seg'];
    mEls.shortcut = mEls['qe-shortcut'];
    mEls.formErr = mEls['qe-form-err'];
    mEls.formEmpty = mEls['qe-form-empty'];
    mEls.up = mEls['qe-up'];
    mEls.down = mEls['qe-down'];
    mEls.del = mEls['qe-delete'];
    mEls.importBtn = mEls['qe-import'];
    mEls.exportBtn = mEls['qe-export'];
    mEls.cancel = mEls['qe-cancel'];
    mEls.save = mEls['qe-save'];
    mEls.foot = mEls['qe-foot'];
    mEls.list = modalEl.querySelector('#qe-list');
  }

  function bindModal() {
    if (!modalEl) return;

    if (mEls.addGroup) mEls.addGroup.addEventListener('click', function () { openGroupPrompt('new'); });
    if (mEls.newgroupOk) mEls.newgroupOk.addEventListener('click', submitGroupPrompt);
    if (mEls.newgroupCancel) mEls.newgroupCancel.addEventListener('click', closeGroupPrompt);
    if (mEls.newgroupInput) {
      mEls.newgroupInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          if (e.isComposing || e.keyCode === 229) return;
          e.preventDefault();
          e.stopPropagation();
          submitGroupPrompt();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeGroupPrompt();
        }
      });
      mEls.newgroupInput.addEventListener('input', function () {
        setGroupPromptError('');
      });
    }
    if (mEls.addBtn) mEls.addBtn.addEventListener('click', addButton);
    if (mEls.preset) mEls.preset.addEventListener('click', loadAtPreset);
    if (mEls.up) mEls.up.addEventListener('click', function () { moveButton(-1); });
    if (mEls.down) mEls.down.addEventListener('click', function () { moveButton(1); });
    if (mEls.del) mEls.del.addEventListener('click', deleteButton);
    if (mEls.importBtn) mEls.importBtn.addEventListener('click', function () { openIo('import'); });
    if (mEls.exportBtn) mEls.exportBtn.addEventListener('click', handleExport);
    if (mEls.save) mEls.save.addEventListener('click', saveEditor);

    if (mEls.name) mEls.name.addEventListener('input', onNameInput);
    if (mEls.payload) mEls.payload.addEventListener('input', onPayloadInput);
    if (mEls.shortcut) mEls.shortcut.addEventListener('input', onShortcutInput);
    if (mEls.modeSeg) mEls.modeSeg.addEventListener('click', onModeClick);
    if (mEls.newlineSeg) mEls.newlineSeg.addEventListener('click', onNewlineClick);

    if (mEls.ioCopy) mEls.ioCopy.addEventListener('click', handleIoCopy);
    if (mEls.ioFile) mEls.ioFile.addEventListener('click', function () {
      Promise.resolve(handleIoFile()).catch(function (err) { reportError(err); });
    });
    if (mEls.ioMerge) mEls.ioMerge.addEventListener('click', function () { handleIoImport('merge'); });
    if (mEls.ioReplace) mEls.ioReplace.addEventListener('click', function () { handleIoImport('replace'); });
    if (mEls.ioClose) mEls.ioClose.addEventListener('click', closeIo);
    if (mEls.ioText) {
      mEls.ioText.addEventListener('input', function () {
        clearIoError();
        if (ioOpen) setIoTitleForMode();
      });
    }

    // data-close-modal 由 ui.js 委托；这里直接监听做幂等兜底（Lead 已确认可重复）。
    modalEl.querySelectorAll('[data-close-modal]').forEach(function (b) {
      b.addEventListener('click', function (ev) {
        const ui = comet().ui;
        if (ui && typeof ui.closeModal === 'function') {
          ev.preventDefault();
          ui.closeModal(); // 未保存修改由 beforeClose 拦截并二次确认，这里不强制关闭
        } else {
          ev.preventDefault();
          closeQuickEdit();
        }
      });
    });
  }

  // ---- 编辑弹窗：打开/关闭 ---------------------------------------------------

  function openEditor(target) {
    openTarget = target && isFinite(target.gi) ? { gi: Number(target.gi), bi: isFinite(target.bi) ? Number(target.bi) : 0 } : null;
    closeCtxMenu(false);
    const ui = comet().ui;
    const hadAppModal = !!(ui && typeof ui.openModal === 'function');
    if (hadAppModal) {
      try { ui.openModal('quickedit'); } catch (err) { console.warn('[quickpanel] openModal failed:', err); }
    }
    // 兜底：ui.openModal 未打开/未调用 open 时（正常不会发生），自行打开。
    if (modalEl && modalEl.classList.contains('hidden')) {
      const layer = document.getElementById('modal-layer');
      if (layer) layer.classList.remove('hidden');
      openQuickEdit();
    }
    openTarget = null;
  }

  function isQuickDirty() {
    if (!editing) return false;
    try {
      return JSON.stringify(cloneQuick(working)) !== openSnapshot;
    } catch (_) {
      return false;
    }
  }

  function clampWorkingSelection() {
    if (!working.groups.length) {
      curGroup = 0;
      curBtn = -1;
      return;
    }
    if (!isFinite(curGroup) || curGroup < 0 || curGroup >= working.groups.length) curGroup = 0;
    const g = working.groups[curGroup];
    if (!g || !Array.isArray(g.buttons) || g.buttons.length === 0) {
      curBtn = -1;
    } else if (!isFinite(curBtn) || curBtn < 0 || curBtn >= g.buttons.length) {
      curBtn = 0;
    }
  }

  function openQuickEdit() {
    if (!modalEl) return;
    const active = document.activeElement;
    restoreFocus = active && typeof active.focus === 'function' && active !== document.body ? active : null;
    editing = true;
    closeApproved = false;
    closeConfirmPending = false;
    lastGroupClick = null;
    const target = openTarget;
    openTarget = null;
    openSnapshot = '';
    working = cloneQuick(currentConfig().quick);
    // 右键“编辑”指定组/按钮；否则以快捷面板当前组为初始组（默认选中第一个按钮，与预览-05 一致）。
    let initGroup = target && isFinite(target.gi) ? target.gi : (isFinite(panelCurGroup) ? panelCurGroup : 0);
    if (!working.groups.length) {
      curGroup = 0;
      curBtn = -1;
    } else {
      if (!isFinite(initGroup) || initGroup < 0 || initGroup >= working.groups.length) initGroup = 0;
      curGroup = initGroup;
      const g0 = working.groups[curGroup];
      const count0 = g0 && Array.isArray(g0.buttons) ? g0.buttons.length : 0;
      if (target && isFinite(target.bi) && target.bi >= 0 && target.bi < count0) curBtn = target.bi;
      else curBtn = count0 ? 0 : -1;
    }
    openSnapshot = JSON.stringify(cloneQuick(working));
    ioOpen = false;
    ioMode = 'import';
    groupPrompt = null;
    closeGroupPrompt();
    clearFormError();
    clearIoError();
    modalEl.classList.remove('io-open');
    modalEl.classList.remove('hidden');
    if (mEls.main) mEls.main.classList.remove('hidden');
    if (mEls.io) mEls.io.classList.add('hidden');
    if (mEls.foot) mEls.foot.classList.remove('hidden');
    renderEditor();
    if (curBtn >= 0 && mEls.name) {
      try { mEls.name.focus(); } catch (_) { /* ignore */ }
    } else if (mEls.addGroup) {
      try { mEls.addGroup.focus(); } catch (_) { /* ignore */ }
    }
    dlog('QUICK open group=' + curGroup + ' btn=' + curBtn + ' targeted=' + (target ? 1 : 0));
    scheduleQuickRects(); // 聚焦完成后再抓一次（renderEditor 已排程，这里防抖重置为 80ms 后）
  }

  function closeQuickEdit() {
    cancelQuickRects();
    editing = false;
    ioOpen = false;
    groupPrompt = null;
    lastGroupClick = null;
    openTarget = null;
    openSnapshot = '';
    closeApproved = false;
    closeConfirmPending = false;
    if (modalEl) {
      modalEl.classList.add('hidden');
      modalEl.classList.remove('io-open');
    }
    if (mEls.io) mEls.io.classList.add('hidden');
    if (mEls.main) mEls.main.classList.remove('hidden');
    if (mEls.foot) mEls.foot.classList.remove('hidden');
    clearFormError();
    clearIoError();
    hideGroupPromptSilently();
    const target = restoreFocus;
    restoreFocus = null;
    if (target && target.isConnected && typeof target.focus === 'function') {
      try { target.focus(); } catch (_) { /* ignore */ }
    }
    dlog('QUICK closed');
  }

  // ---- 编辑弹窗：渲染 --------------------------------------------------------

  function renderEditor() {
    if (!modalEl) return;
    clampWorkingSelection();
    i18nApply(modalEl);
    renderGroupList();
    renderButtonList();
    renderForm();
    updateFooterState();
    scheduleQuickRects();
  }

  function renderGroupList() {
    if (!mEls.groups) return;
    mEls.groups.textContent = '';
    for (let i = 0; i < working.groups.length; i += 1) {
      const g = working.groups[i];
      const count = Array.isArray(g.buttons) ? g.buttons.length : 0;
      const row = document.createElement('div');
      row.className = 'qe-row qe-group-row' + (i === curGroup ? ' active' : '');
      row.id = 'qe-group-' + i;
      row.dataset.groupIndex = String(i);
      row.setAttribute('role', 'button');
      row.setAttribute('tabindex', '0');
      row.setAttribute('aria-pressed', i === curGroup ? 'true' : 'false');
      row.title = t('quick.renameGroup');

      const name = document.createElement('span');
      name.className = 'qe-row-name';
      name.textContent = groupDisplayName(g);
      row.appendChild(name);

      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.textContent = String(count);
      row.appendChild(tag);

      const renameBtn = document.createElement('button');
      renameBtn.type = 'button';
      renameBtn.className = 'qe-row-btn';
      renameBtn.dataset.renameGroup = String(i);
      renameBtn.title = t('quick.renameGroup');
      renameBtn.setAttribute('aria-label', t('quick.renameGroup'));
      renameBtn.appendChild(makeIcon('edit', 12));
      row.appendChild(renameBtn);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'qe-row-btn danger';
      delBtn.dataset.delGroup = String(i);
      delBtn.title = t('quick.delete');
      delBtn.setAttribute('aria-label', t('quick.delete'));
      delBtn.appendChild(makeIcon('close', 12));
      row.appendChild(delBtn);

      row.addEventListener('click', function (ev) {
        const rename = ev.target && ev.target.closest ? ev.target.closest('[data-rename-group]') : null;
        if (rename) {
          ev.stopPropagation();
          startGroupRename(i);
          return;
        }
        const del = ev.target && ev.target.closest ? ev.target.closest('[data-del-group]') : null;
        if (del) {
          ev.stopPropagation();
          Promise.resolve(deleteGroup(i)).catch(function (err) { reportError(err); });
          return;
        }
        const now = Date.now();
        if (lastGroupClick && lastGroupClick.index === i && now - lastGroupClick.time < 420) {
          lastGroupClick = null;
          startGroupRename(i);
          return;
        }
        lastGroupClick = { index: i, time: now };
        selectGroup(i);
      });
      row.addEventListener('dblclick', function (ev) {
        if (ev.target && ev.target.closest && ev.target.closest('[data-rename-group],[data-del-group]')) return;
        if (groupPrompt && groupPrompt.mode === 'rename' && groupPrompt.index === i) return;
        startGroupRename(i);
      });
      row.addEventListener('keydown', function (ev) {
        if (ev.target !== row) return;
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          selectGroup(i);
        }
      });
      mEls.groups.appendChild(row);
    }
  }

  function renderButtonList() {
    if (!mEls.buttons) return;
    mEls.buttons.textContent = '';
    const g = working.groups[curGroup];
    const buttons = g && Array.isArray(g.buttons) ? g.buttons : [];
    if (mEls.buttonsEmpty) {
      mEls.buttonsEmpty.classList.toggle('hidden', buttons.length > 0);
      mEls.buttonsEmpty.textContent = t(g ? 'quick.noButtons' : 'quick.selectButton');
    }
    for (let i = 0; i < buttons.length; i += 1) {
      const b = buttons[i] || {};
      const mode = normalizeMode(b.mode);
      const row = document.createElement('div');
      row.className = 'qe-row qe-btn-row' + (i === curBtn ? ' active' : '');
      row.id = 'qe-btn-' + i;
      row.dataset.btnIndex = String(i);
      row.setAttribute('role', 'button');
      row.setAttribute('tabindex', '0');
      row.setAttribute('aria-pressed', i === curBtn ? 'true' : 'false');

      const name = document.createElement('span');
      name.className = 'qe-row-name';
      name.textContent = buttonDisplayName(b);
      row.appendChild(name);

      const tag = document.createElement('span');
      tag.className = 'tag' + (mode === 'hex' ? ' hex' : '');
      tag.textContent = mode === 'hex' ? 'X' : 'T';
      tag.title = t(mode === 'hex' ? 'send.modeHex' : 'send.modeText');
      row.appendChild(tag);

      row.addEventListener('click', function () { selectButton(i); });
      row.addEventListener('keydown', function (ev) {
        if (ev.target !== row) return;
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          selectButton(i);
        }
      });
      mEls.buttons.appendChild(row);
    }
  }

  function currentButton() {
    const g = working.groups[curGroup];
    if (!g || !Array.isArray(g.buttons)) return null;
    return g.buttons[curBtn] || null;
  }

  function renderForm() {
    if (!mEls.form) return;
    const b = currentButton();
    const has = !!b;
    mEls.form.classList.toggle('is-disabled', !has);
    if (mEls.formEmpty) mEls.formEmpty.classList.toggle('hidden', has);
    const mode = has ? normalizeMode(b.mode) : 'text';
    if (mEls.name) {
      mEls.name.disabled = !has;
      mEls.name.value = has ? (b.label == null ? '' : String(b.label)) : '';
    }
    if (mEls.payload) {
      mEls.payload.disabled = !has;
      mEls.payload.value = has ? (b.payload == null ? '' : String(b.payload)) : '';
    }
    if (mEls.shortcut) {
      mEls.shortcut.disabled = !has;
      mEls.shortcut.value = has ? (b.shortcut == null ? '' : String(b.shortcut)) : '';
    }
    if (mEls.modeSeg) {
      mEls.modeSeg.querySelectorAll('button[data-mode]').forEach(function (btn) {
        const active = has && btn.dataset.mode === mode;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        btn.disabled = !has;
      });
    }
    const newline = has ? normalizeNewline(b.newline) : 'crlf';
    if (mEls.newlineSeg) {
      mEls.newlineSeg.querySelectorAll('button[data-newline]').forEach(function (btn) {
        const active = has && btn.dataset.newline === newline;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        btn.disabled = !has;
      });
    }
  }

  function updateFooterState() {
    const g = working.groups[curGroup];
    const buttons = g && Array.isArray(g.buttons) ? g.buttons : [];
    const hasBtn = curBtn >= 0 && curBtn < buttons.length;
    if (mEls.up) mEls.up.disabled = !hasBtn || curBtn <= 0;
    if (mEls.down) mEls.down.disabled = !hasBtn || curBtn >= buttons.length - 1;
    if (mEls.del) mEls.del.disabled = !hasBtn;
    if (mEls.addBtn) mEls.addBtn.disabled = !g;
    if (mEls.preset) mEls.preset.disabled = false;
  }

  function makeIcon(name, size) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(size || 13));
    svg.setAttribute('height', String(size || 13));
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(ns, 'use');
    use.setAttribute('href', '#i-' + name);
    svg.appendChild(use);
    return svg;
  }

  function updateButtonRowLabel(index) {
    if (!mEls.buttons) return;
    const row = mEls.buttons.querySelector('.qe-btn-row[data-btn-index="' + index + '"]');
    if (!row) return;
    const b = working.groups[curGroup] && working.groups[curGroup].buttons[index];
    const name = row.querySelector('.qe-row-name');
    if (name && b) name.textContent = buttonDisplayName(b);
  }

  function updateButtonRowTag(index) {
    if (!mEls.buttons) return;
    const row = mEls.buttons.querySelector('.qe-btn-row[data-btn-index="' + index + '"]');
    if (!row) return;
    const b = working.groups[curGroup] && working.groups[curGroup].buttons[index];
    if (!b) return;
    const mode = normalizeMode(b.mode);
    const tag = row.querySelector('.tag');
    if (tag) {
      tag.className = 'tag' + (mode === 'hex' ? ' hex' : '');
      tag.textContent = mode === 'hex' ? 'X' : 'T';
      tag.title = t(mode === 'hex' ? 'send.modeHex' : 'send.modeText');
    }
  }

  // ---- 编辑弹窗：表单绑定 ----------------------------------------------------

  function clearFormError() {
    if (!mEls.formErr) return;
    const wasVisible = !mEls.formErr.classList.contains('hidden');
    mEls.formErr.textContent = '';
    mEls.formErr.classList.add('hidden');
    if (wasVisible) scheduleQuickRects();
  }

  function showFormError(message) {
    if (!mEls.formErr) return;
    mEls.formErr.textContent = message || '';
    mEls.formErr.classList.toggle('hidden', !message);
    scheduleQuickRects();
  }

  function onNameInput() {
    const b = currentButton();
    if (!b) return;
    b.label = mEls.name.value;
    updateButtonRowLabel(curBtn);
    clearFormError();
  }

  function onPayloadInput() {
    const b = currentButton();
    if (!b) return;
    b.payload = mEls.payload.value;
    updateButtonRowLabel(curBtn);
    clearFormError();
  }

  function onShortcutInput() {
    const b = currentButton();
    if (!b) return;
    b.shortcut = mEls.shortcut.value;
    clearFormError();
  }

  function onNewlineClick(e) {
    const btn = e.target && e.target.closest ? e.target.closest('button[data-newline]') : null;
    if (!btn || !mEls.newlineSeg || !mEls.newlineSeg.contains(btn)) return;
    const b = currentButton();
    if (!b) return;
    b.newline = normalizeNewline(btn.dataset.newline);
    const newline = normalizeNewline(b.newline);
    mEls.newlineSeg.querySelectorAll('button[data-newline]').forEach(function (x) {
      const active = x.dataset.newline === newline;
      x.classList.toggle('active', active);
      x.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    clearFormError();
  }

  function onModeClick(e) {
    const btn = e.target && e.target.closest ? e.target.closest('button[data-mode]') : null;
    if (!btn || !mEls.modeSeg || !mEls.modeSeg.contains(btn)) return;
    const b = currentButton();
    if (!b) return;
    b.mode = btn.dataset.mode === 'hex' ? 'hex' : 'text';
    const mode = normalizeMode(b.mode);
    mEls.modeSeg.querySelectorAll('button[data-mode]').forEach(function (x) {
      const active = x.dataset.mode === mode;
      x.classList.toggle('active', active);
      x.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    updateButtonRowTag(curBtn);
    clearFormError();
  }

  // ---- 编辑弹窗：选择 / 新建 / 删除 / 上下移 / AT 预置 -------------------------

  function selectGroup(index) {
    if (!working.groups[index]) return;
    if (groupPrompt) closeGroupPrompt();
    if (index === curGroup) {
      // 已选中的组：不重绘列表（保证真实鼠标双击行可触发重命名）。
      clearFormError();
      return;
    }
    curGroup = index;
    const g = working.groups[index];
    curBtn = g.buttons && g.buttons.length ? 0 : -1;
    clearFormError();
    renderEditor();
  }

  function selectButton(index) {
    const g = working.groups[curGroup];
    if (!g || !Array.isArray(g.buttons) || !g.buttons[index]) return;
    if (curBtn === index) return;
    curBtn = index;
    clearFormError();
    renderButtonList();
    renderForm();
    updateFooterState();
    scheduleQuickRects();
  }

  function addButton() {
    if (!editing) return;
    const g = working.groups[curGroup];
    if (!g) {
      toast(t('quick.selectButton'), 'warn');
      return;
    }
    if (!Array.isArray(g.buttons)) g.buttons = [];
    g.buttons.push({ label: '', mode: 'text', payload: '', newline: 'crlf', shortcut: '' });
    curBtn = g.buttons.length - 1;
    clearFormError();
    renderEditor();
    if (mEls.name) {
      try { mEls.name.focus(); } catch (_) { /* ignore */ }
    }
  }

  function moveButton(delta) {
    const g = working.groups[curGroup];
    if (!g || !Array.isArray(g.buttons)) return;
    const j = curBtn + delta;
    if (curBtn < 0 || j < 0 || j >= g.buttons.length) return;
    const tmp = g.buttons[curBtn];
    g.buttons[curBtn] = g.buttons[j];
    g.buttons[j] = tmp;
    curBtn = j;
    clearFormError();
    renderEditor();
  }

  async function deleteButton() {
    const g = working.groups[curGroup];
    if (!g || !Array.isArray(g.buttons) || curBtn < 0 || !g.buttons[curBtn]) return;
    const name = buttonDisplayName(g.buttons[curBtn]);
    const ok = await confirmDialog(t('quick.deleteConfirm', { name: name }), {
      title: t('quick.delete'),
      okText: t('quick.delete'),
      cancelText: t('common.cancel'),
      danger: true,
    });
    if (!ok || !editing) return;
    const g2 = working.groups[curGroup];
    if (!g2 || !Array.isArray(g2.buttons) || !g2.buttons[curBtn]) return;
    g2.buttons.splice(curBtn, 1);
    if (g2.buttons.length === 0) curBtn = -1;
    else curBtn = Math.min(curBtn, g2.buttons.length - 1);
    clearFormError();
    renderEditor();
    toast(t('quick.deleted'), 'ok');
  }

  async function deleteGroup(index) {
    if (!editing) return;
    if (working.groups.length <= 1) {
      toast(t('quick.groupDeleteLast'), 'warn');
      return;
    }
    const g = working.groups[index];
    if (!g) return;
    const ok = await confirmDialog(t('quick.groupDeleteConfirm', {
      name: groupDisplayName(g),
      count: Array.isArray(g.buttons) ? g.buttons.length : 0,
    }), {
      title: t('quick.delete'),
      okText: t('quick.delete'),
      cancelText: t('common.cancel'),
      danger: true,
    });
    if (!ok || !editing) return;
    if (!working.groups[index]) return;
    working.groups.splice(index, 1);
    if (curGroup === index) {
      curGroup = Math.min(index, working.groups.length - 1);
      const ng = working.groups[curGroup];
      curBtn = ng && ng.buttons.length ? 0 : -1;
    } else if (curGroup > index) {
      curGroup -= 1;
    }
    if (groupPrompt) closeGroupPrompt();
    clearFormError();
    renderEditor();
    toast(t('quick.groupDeleted'), 'ok');
  }

  // ---- 编辑弹窗：新建/重命名分组（内联输入） ----------------------------------

  function setGroupPromptError(message) {
    if (!mEls.newgroupErr) return;
    mEls.newgroupErr.textContent = message || '';
    mEls.newgroupErr.classList.toggle('hidden', !message);
    scheduleQuickRects();
  }

  function openGroupPrompt(mode, index) {
    if (!mEls.newgroup) return;
    groupPrompt = { mode: mode === 'rename' ? 'rename' : 'new', index: mode === 'rename' ? index : -1 };
    mEls.newgroup.classList.remove('hidden');
    if (mEls.addGroup) mEls.addGroup.classList.add('hidden');
    setGroupPromptError('');
    if (mEls.newgroupInput) {
      const g = mode === 'rename' ? working.groups[index] : null;
      mEls.newgroupInput.value = g ? String(g.name == null ? '' : g.name) : '';
      mEls.newgroupInput.focus();
      if (mode === 'rename') {
        try { mEls.newgroupInput.select(); } catch (_) { /* ignore */ }
      }
    }
    scheduleQuickRects();
  }

  function hideGroupPromptSilently() {
    if (mEls.newgroup) mEls.newgroup.classList.add('hidden');
    if (mEls.addGroup) mEls.addGroup.classList.remove('hidden');
    if (mEls.newgroupInput) mEls.newgroupInput.value = '';
    setGroupPromptError('');
  }

  function closeGroupPrompt() {
    groupPrompt = null;
    hideGroupPromptSilently();
    scheduleQuickRects();
  }

  function startGroupRename(index) {
    if (!working.groups[index]) return;
    closeFormErrorOnly();
    openGroupPrompt('rename', index);
  }

  function closeFormErrorOnly() {
    clearFormError();
  }

  function submitGroupPrompt() {
    if (!groupPrompt || !mEls.newgroupInput) return;
    const name = mEls.newgroupInput.value.trim();
    if (!name) {
      const msg = t('quick.groupNameEmpty');
      setGroupPromptError(msg);
      toast(msg, 'warn');
      mEls.newgroupInput.focus();
      return;
    }
    const selfIndex = groupPrompt.mode === 'rename' ? groupPrompt.index : -1;
    for (let i = 0; i < working.groups.length; i += 1) {
      if (i === selfIndex) continue;
      if (groupDisplayName(working.groups[i]) === name) {
        const msg = t('quick.groupNameDuplicated');
        setGroupPromptError(msg);
        toast(msg, 'warn');
        mEls.newgroupInput.focus();
        return;
      }
    }
    if (groupPrompt.mode === 'rename') {
      const g = working.groups[selfIndex];
      if (g) g.name = name;
      closeGroupPrompt();
      clearFormError();
      renderEditor();
      return;
    }
    // 新建分组
    working.groups.push({ name: name, buttons: [] });
    curGroup = working.groups.length - 1;
    curBtn = -1;
    closeGroupPrompt();
    clearFormError();
    renderEditor();
    toast(t('quick.groupAdded'), 'ok');
    if (mEls.addBtn) {
      try { mEls.addBtn.focus(); } catch (_) { /* ignore */ }
    }
  }

  function uniqueGroupName(base) {
    const wanted = String(base);
    const used = {};
    for (let i = 0; i < working.groups.length; i += 1) used[groupDisplayName(working.groups[i])] = true;
    if (!used[wanted]) return wanted;
    for (let n = 2; n < 1000; n += 1) {
      const candidate = wanted + ' ' + n;
      if (!used[candidate]) return candidate;
    }
    return wanted + ' ' + Date.now();
  }

  function loadAtPreset() {
    if (!editing) return;
    let gi = -1;
    if (working.groups.length === 0) {
      working.groups.push({ name: uniqueGroupName(t('quick.atGroupName')), buttons: [] });
      gi = working.groups.length - 1;
    } else {
      const cur = working.groups[curGroup];
      if (cur && (!Array.isArray(cur.buttons) || cur.buttons.length === 0)) {
        gi = curGroup;
        if (!Array.isArray(cur.buttons)) cur.buttons = [];
      } else {
        working.groups.push({ name: uniqueGroupName(t('quick.atGroupName')), buttons: [] });
        gi = working.groups.length - 1;
      }
    }
    const target = working.groups[gi];
    if (!Array.isArray(target.buttons)) target.buttons = [];
    const startIndex = target.buttons.length;
    for (let i = 0; i < AT_COMMANDS.length; i += 1) {
      const cmd = AT_COMMANDS[i];
      target.buttons.push({ label: cmd, mode: 'text', payload: cmd, newline: 'crlf', shortcut: '' });
    }
    curGroup = gi;
    curBtn = startIndex;
    if (groupPrompt) closeGroupPrompt();
    clearFormError();
    renderEditor();
    toast(t('quick.presetAdded'), 'ok');
  }

  // ---- 编辑弹窗：保存校验 ----------------------------------------------------

  function validateWorking() {
    const seen = {};
    for (let gi = 0; gi < working.groups.length; gi += 1) {
      const g = working.groups[gi];
      const name = String(g && g.name != null ? g.name : '').trim();
      if (!name) {
        return { groupIndex: gi, buttonIndex: -1, message: t('quick.groupNameEmpty') };
      }
      if (seen[name]) {
        return {
          groupIndex: gi,
          buttonIndex: Array.isArray(g.buttons) && g.buttons.length ? 0 : -1,
          message: t('quick.groupNameDuplicated'),
        };
      }
      seen[name] = true;
      const buttons = Array.isArray(g.buttons) ? g.buttons : [];
      for (let bi = 0; bi < buttons.length; bi += 1) {
        const b = buttons[bi] || {};
        const display = buttonDisplayName(b);
        const payload = b.payload == null ? '' : String(b.payload);
        const mode = normalizeMode(b.mode);
        if (isQuickPayloadEmpty(mode, payload)) {
          return { groupIndex: gi, buttonIndex: bi, message: t('quick.payloadRequired', { name: display }) };
        }
        if (mode === 'hex') {
          const parsed = parseHexPayload(payload);
          if (!parsed || !parsed.ok) {
            return {
              groupIndex: gi,
              buttonIndex: bi,
              message: t('send.hexInvalidToken', {
                index: (parsed && parsed.index) || 1,
                token: parsed && parsed.token != null ? parsed.token : payload,
              }),
            };
          }
        }
        const rawShortcut = b.shortcut == null ? '' : String(b.shortcut).trim();
        if (rawShortcut !== '' && !SHORTCUT_RE.test(rawShortcut)) {
          return { groupIndex: gi, buttonIndex: bi, message: t('quick.shortcutInvalid') };
        }
      }
    }
    return null;
  }

  function normalizeWorkingForSave() {
    const out = [];
    for (let gi = 0; gi < working.groups.length; gi += 1) {
      const g = working.groups[gi];
      const buttons = Array.isArray(g.buttons) ? g.buttons : [];
      const normButtons = [];
      for (let bi = 0; bi < buttons.length; bi += 1) {
        const b = buttons[bi] || {};
        const mode = normalizeMode(b.mode);
        let payload = b.payload == null ? '' : String(b.payload);
        if (mode === 'hex') payload = payload.trim();
        let label = String(b.label == null ? '' : b.label).trim();
        if (!label) {
          label = payload.trim().replace(/\s+/g, ' ').slice(0, 32) || t('quick.buttonNew');
        }
        normButtons.push({
          label: label,
          mode: mode,
          payload: payload,
          newline: normalizeNewline(b.newline),
          shortcut: normalizeShortcut(b.shortcut),
        });
      }
      out.push({ name: String(g.name == null ? '' : g.name).trim(), buttons: normButtons });
    }
    return { groups: out };
  }

  async function saveEditor() {
    if (!editing) return;
    const problem = validateWorking();
    if (problem) {
      if (problem.groupIndex != null && problem.groupIndex >= 0 && problem.groupIndex < working.groups.length) {
        curGroup = problem.groupIndex;
        const g = working.groups[curGroup];
        if (problem.buttonIndex != null && problem.buttonIndex >= 0) curBtn = problem.buttonIndex;
        else curBtn = g && g.buttons && g.buttons.length ? 0 : -1;
      }
      clearFormError();
      renderEditor();
      showFormError(problem.message);
      toast(problem.message, 'err');
      return;
    }
    const normalized = normalizeWorkingForSave();
    let applied = null;
    try {
      applied = updateConfig(function (next) {
        next.quick = cloneQuick(normalized);
      });
    } catch (err) {
      reportError(err);
      return;
    }
    if (!applied) {
      toast(t('send.failed'), 'err');
      return;
    }
    working = cloneQuick(normalized);
    openSnapshot = JSON.stringify(cloneQuick(working));
    dlog('QUICK saved groups=' + normalized.groups.length + ' buttons=' + countTotals(normalized.groups).buttons);
    toast(t('quick.saved'), 'ok');
    const ui = comet().ui;
    if (ui && typeof ui.closeModal === 'function') ui.closeModal();
    else closeQuickEdit();
  }

  // ---- 编辑弹窗：导入/导出 TOML ----------------------------------------------

  function clearIoError() {
    if (!mEls.ioErr) return;
    const wasVisible = !mEls.ioErr.classList.contains('hidden');
    mEls.ioErr.textContent = '';
    mEls.ioErr.classList.add('hidden');
    if (wasVisible) scheduleQuickRects();
  }

  function showIoError(message) {
    if (mEls.ioErr) {
      mEls.ioErr.textContent = message || '';
      mEls.ioErr.classList.toggle('hidden', !message);
    }
    if (message) {
      toast(message, 'err');
      if (mEls.ioText) {
        try { mEls.ioText.focus(); } catch (_) { /* ignore */ }
      }
    }
    scheduleQuickRects();
  }

  function setIoTitleForMode() {
    if (mEls.ioTitle) mEls.ioTitle.textContent = t(ioMode === 'export' ? 'quick.exportTitle' : 'quick.importTitle');
    if (mEls.ioFile) {
      const label = t(ioMode === 'export' ? 'quick.exportToFile' : 'quick.chooseFile');
      mEls.ioFile.textContent = label;
      mEls.ioFile.setAttribute('aria-label', label);
    }
  }

  async function handleIoFile() {
    if (!editing || !ioOpen) return;
    const ipc = comet().ipc;
    if (!ipc) return;
    if (ioMode === 'export') {
      const text = mEls.ioText ? mEls.ioText.value : '';
      if (!text.trim()) {
        toast(t('quick.exportEmpty'), 'warn');
        return;
      }
      try {
        const path = await ipc.chooseSavePath('toml', 'quick-buttons.toml');
        if (!path) return;
        const res = await ipc.writeTextFile(path, text);
        const msg = t('quick.fileExported', { path: (res && res.path) || path });
        dlog('QUICK io export path=' + ((res && res.path) || path));
        toast(msg, 'ok');
        recordEvent(msg, 'quick');
      } catch (err) {
        reportError(err, t('quick.exportTitle'));
      }
      return;
    }
    try {
      const picked = await ipc.chooseOpenPath('toml');
      if (!picked || !picked.path) return;
      const res = await ipc.readTextFile(picked.path);
      dlog('QUICK io import path=' + picked.path + ' bytes=' + ((res && res.bytes) || 0));
      const text = res && res.text != null ? String(res.text) : '';
      if (mEls.ioText) {
        mEls.ioText.value = text;
        mEls.ioText.scrollTop = 0;
        try { mEls.ioText.focus(); } catch (_) { /* ignore */ }
      }
      clearIoError();
      const qt = comet().quicktoml;
      let valid = true;
      if (qt && typeof qt.parseQuickToml === 'function') {
        try {
          const parsed = qt.parseQuickToml(text);
          if (!parsed || !Array.isArray(parsed.groups) || !parsed.groups.length) {
            throw new Error('no [[groups]] found');
          }
        } catch (err) {
          valid = false;
          showIoError(t('quick.importInvalid', { msg: (err && err.message) || String(err) }));
        }
      }
      if (valid) toast(t('quick.fileImported', { name: picked.name || picked.path }), 'ok');
      if (mEls.ioText) { try { mEls.ioText.focus(); } catch (_) { /* ignore */ } }
    } catch (err) {
      reportError(err, t('quick.importTitle'));
    }
  }

  async function openIo(mode) {
    if (!editing || !mEls.io) return;
    if (groupPrompt) closeGroupPrompt();
    const wantExport = mode === 'export';
    const qt = comet().quicktoml;
    let text = '';
    if (wantExport) {
      if (!qt || typeof qt.stringifyQuickToml !== 'function') {
        toast(t('send.failed'), 'err');
        return;
      }
      try {
        text = qt.stringifyQuickToml({ groups: working.groups });
      } catch (err) {
        reportError(err);
        return;
      }
    }
    ioMode = wantExport ? 'export' : 'import';
    ioOpen = true;
    dlog('QUICK io mode=' + ioMode);
    clearIoError();
    setIoTitleForMode();
    if (mEls.main) mEls.main.classList.add('hidden');
    if (mEls.foot) mEls.foot.classList.add('hidden');
    if (mEls.io) mEls.io.classList.remove('hidden');
    modalEl.classList.add('io-open');
    if (mEls.ioText) {
      mEls.ioText.value = text;
      mEls.ioText.scrollTop = 0;
      try { mEls.ioText.focus(); } catch (_) { /* ignore */ }
    }
    scheduleQuickRects();
    if (wantExport) {
      const copied = await copyTextSafe(text);
      if (copied) toast(t('quick.copied'), 'ok');
      else if (editing && ioOpen) toast(t('rx.copyFailed'), 'warn');
    }
  }

  function closeIo() {
    if (!ioOpen) return;
    ioOpen = false;
    clearIoError();
    if (mEls.io) mEls.io.classList.add('hidden');
    if (mEls.main) mEls.main.classList.remove('hidden');
    if (mEls.foot) mEls.foot.classList.remove('hidden');
    if (modalEl) modalEl.classList.remove('io-open');
    if (mEls.ioText) mEls.ioText.value = '';
    // 回到编辑视图后聚焦当前表单
    if (curBtn >= 0 && mEls.name) {
      try { mEls.name.focus(); } catch (_) { /* ignore */ }
    }
    scheduleQuickRects();
  }

  function handleExport() {
    if (!editing) return;
    const totals = countTotals(working.groups);
    if (totals.buttons === 0) {
      toast(t('quick.exportEmpty'), 'warn');
      return;
    }
    Promise.resolve(openIo('export')).catch(function (err) { reportError(err); });
  }

  async function handleIoCopy() {
    if (!mEls.ioText) return;
    const text = mEls.ioText.value;
    if (!text) {
      toast(t('quick.exportEmpty'), 'warn');
      return;
    }
    const ok = await copyTextSafe(text);
    if (ok) toast(t('quick.copied'), 'ok');
    else toast(t('rx.copyFailed'), 'err');
  }

  function mergeQuick(base, incoming) {
    const out = cloneQuick(base);
    for (let gi = 0; gi < incoming.groups.length; gi += 1) {
      const ig = incoming.groups[gi];
      const name = String(ig.name == null ? '' : ig.name).trim();
      let found = null;
      for (let i = 0; i < out.groups.length; i += 1) {
        if (String(out.groups[i].name == null ? '' : out.groups[i].name).trim() === name) {
          found = out.groups[i];
          break;
        }
      }
      if (found) {
        for (let bi = 0; bi < ig.buttons.length; bi += 1) found.buttons.push(ig.buttons[bi]);
      } else {
        out.groups.push({ name: ig.name, buttons: ig.buttons.slice() });
      }
    }
    return out;
  }

  function handleIoImport(kind) {
    if (!editing) return;
    const qt = comet().quicktoml;
    if (!qt || typeof qt.parseQuickToml !== 'function') {
      showIoError(t('quick.importInvalid', { msg: 'quicktoml unavailable' }));
      return;
    }
    const text = mEls.ioText ? mEls.ioText.value : '';
    let parsed;
    try {
      parsed = qt.parseQuickToml(text);
    } catch (err) {
      showIoError(t('quick.importInvalid', { msg: (err && err.message) || String(err) }));
      return;
    }
    if (!parsed || !Array.isArray(parsed.groups) || parsed.groups.length === 0) {
      showIoError(t('quick.importInvalid', { msg: 'no [[groups]] found' }));
      return;
    }
    const imported = cloneQuick({ groups: parsed.groups });
    if (kind === 'merge') {
      working = mergeQuick(working, imported);
      if (curGroup >= working.groups.length) curGroup = 0;
      const g = working.groups[curGroup];
      if (g && g.buttons.length && curBtn < 0) curBtn = 0;
      if (g && curBtn >= g.buttons.length) curBtn = g.buttons.length - 1;
    } else {
      working = imported;
      curGroup = 0;
      curBtn = working.groups[0] && working.groups[0].buttons.length ? 0 : -1;
    }
    if (groupPrompt) closeGroupPrompt();
    clearFormError();
    closeIo();
    renderEditor();
    const totals = countTotals(working.groups);
    toast(t(kind === 'merge' ? 'quick.importedMerge' : 'quick.importedReplace', {
      groups: totals.groups,
      buttons: totals.buttons,
    }), 'ok');
  }

  // ============================================================================
  // 三、初始化
  // ============================================================================

  function onConfigChange() {
    renderPanel();
    if (editing && modalEl) i18nApply(modalEl);
  }

  function onConnChange() {
    renderPanel();
  }

  // 本文件在 main.js/ui.init 之前求值：提前注册 document capture，使编辑弹窗内联输入按 Esc
  // 只取消输入/重命名而不关闭整个弹窗（ui.js 的 Esc 监听是 document capture，注册较晚）。
  if (typeof document !== 'undefined') {
    document.addEventListener('keydown', function (e) {
      if (!e || e.key !== 'Escape' || !groupPrompt) return;
      if (ioOpen) return;
      const cl = document.getElementById('confirm-layer');
      if (cl && !cl.classList.contains('hidden')) return;
      const box = mEls.newgroup;
      if (!box || box.classList.contains('hidden')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      closeGroupPrompt();
      if (mEls.addGroup) {
        try { mEls.addGroup.focus(); } catch (_) { /* ignore */ }
      }
    }, true);
  }

  function init() {
    if (inited) return;
    inited = true;
    panel = document.getElementById('quick-panel');
    if (panel) {
      buildPanel();
      bindPanel();
    } else {
      console.warn('[quickpanel] #quick-panel not found');
    }
    buildModal();
    bindModal();
    i18nApply(panel);
    i18nApply(modalEl);

    // 注册模态：open/close 负责 root.hidden；ui.openModal 负责 layer/rects，ui.closeModal 负责 layer。
    const ui = comet().ui;
    if (ui && typeof ui.registerModal === 'function') {
      try {
        ui.registerModal('quickedit', {
          open: openQuickEdit,
          close: closeQuickEdit,
          // G7：未保存修改时拦截关闭并二次确认（Esc/遮罩/×/取消均走 closeModal）
          beforeClose: function () {
            if (closeApproved) {
              closeApproved = false;
              return true;
            }
            if (!editing || !isQuickDirty()) return true;
            if (closeConfirmPending) return false;
            dlog('QUICK close veto dirty');
            closeConfirmPending = true;
            Promise.resolve(confirmDialog(t('quick.hasUnsaved'), {
              title: t('quick.edit'),
              okText: t('quick.discard'),
              cancelText: t('common.cancel'),
              danger: true,
            })).then(function (ok) {
              closeConfirmPending = false;
              dlog('QUICK confirm ' + (ok ? 'yes' : 'no'));
              if (!ok || !editing) return;
              closeApproved = true;
              const u = comet().ui;
              if (u && typeof u.closeModal === 'function') u.closeModal();
              else closeQuickEdit();
            }).catch(function (err) {
              closeConfirmPending = false;
              reportError(err);
            });
            return false;
          },
        });
      } catch (err) {
        console.warn('[quickpanel] registerModal failed:', err);
      }
    } else {
      console.warn('[quickpanel] Comet.ui.registerModal unavailable');
    }

    document.addEventListener('keydown', onGlobalKeyDown);
    const st = store();
    if (st && typeof st.subscribe === 'function' && !subscribed) {
      subscribed = true;
      st.subscribe(function (kind) {
        if (kind === 'config') onConfigChange();
        else if (kind === 'conn') onConnChange();
      });
    }
    renderPanel();
  }

  window.Comet = window.Comet || {};
  window.Comet.quickpanel = { init: init };
})();
