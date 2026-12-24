/* G3 公共 UI 基础设施：toast / 错误摘要与错误详情 / 模态注册与开关 / 确认层 / 剪贴板。
 * 依赖：Comet.i18n、Comet.store、Comet.app（动态）、Comet.dev（动态）。
 */
(function () {
  'use strict';
  const C = (window.Comet = window.Comet || {});

  function $(id) { return document.getElementById(id); }
  function i18n() { return C.i18n; }

  // ---------------------------------------------------------------- toast
  function logToastBox(wrap) {
    try {
      const dev = C.dev;
      if (!dev || !dev.debug || typeof dev.log !== 'function') return;
      const vp = document.getElementById('viewport');
      if (!vp) return;
      const box = (r) => ({
        l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom),
        w: Math.round(r.width), h: Math.round(r.height),
      });
      const vr = vp.getBoundingClientRect();
      const wr = wrap.getBoundingClientRect();
      dev.log('TOASTBOX ' + JSON.stringify({
        vp: box(vr),
        wrap: box(wr),
        insetRight: Math.round(vr.right - wr.right),
        insetBottom: Math.round(vr.bottom - wr.bottom),
        items: Array.from(wrap.children).map((n) => box(n.getBoundingClientRect())),
        texts: Array.from(wrap.children).map((n) => String((n.lastChild && n.lastChild.textContent) || '').slice(0, 30)),
      }));
    } catch (_) { /* ignore */ }
  }

  function toast(msg, kind) {
    const wrap = $('toasts');
    if (!wrap) return;
    while (wrap.children.length >= 3) wrap.removeChild(wrap.firstElementChild);
    const node = document.createElement('div');
    node.className = 'toast ' + (kind || 'ok');
    const dot = document.createElement('span');
    dot.className = 'tdot';
    const txt = document.createElement('span');
    txt.textContent = String(msg == null ? '' : msg);
    node.append(dot, txt);
    wrap.appendChild(node);
    logToastBox(wrap);
    setTimeout(() => { try { node.remove(); } catch (_) { /* ignore */ } }, 2600);
  }

  // ---------------------------------------------------------------- 错误摘要 / 详情
  let lastError = null;

  function normalizeErr(err, fallbackCode) {
    if (err && typeof err === 'object') {
      if (typeof err.code === 'string') {
        return {
          code: err.code,
          os_code: err.os_code != null ? err.os_code : null,
          context: err.context != null ? String(err.context) : '',
        };
      }
      if (err.message) return { code: fallbackCode || 'ERR_INTERNAL', os_code: null, context: String(err.message) };
    }
    return { code: fallbackCode || 'ERR_INTERNAL', os_code: null, context: err != null ? String(err) : '' };
  }

  function pad(n, w) { return String(n).padStart(w || 2, '0'); }
  function fmtDateTime(ts) {
    const d = new Date(ts || Date.now());
    return (
      d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
      pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '.' + pad(d.getMilliseconds(), 3)
    );
  }

  function renderErrorChip() {
    const chip = $('status-error');
    const txt = $('status-error-text');
    if (!chip || !txt) return;
    if (!lastError) {
      chip.classList.add('hidden');
      txt.textContent = '';
      chip.title = '';
      return;
    }
    const t = i18n();
    const shortText = t.errorText(lastError.code);
    txt.textContent = t.t('status.errorChip', { text: shortText });
    chip.title = shortText + (lastError.context ? ' · ' + lastError.context : '');
    chip.classList.remove('hidden');
  }

  /**
   * 统一错误处理：状态栏错误摘要 + toast + 日志错误行 + 最近事件 + lastError（供错误详情）。
   * @returns {{code,os_code,context,time,source}}
   */
  function reportError(err, prefix) {
    const e = normalizeErr(err);
    lastError = { code: e.code, os_code: e.os_code, context: e.context, time: Date.now(), source: prefix || '' };
    if (C.dev && typeof C.dev.log === 'function') { try { C.dev.log('ERROR report ' + e.code); } catch (_) { /* ignore */ } }
    const t = i18n();
    const text = t.errorText(e.code);
    const detail = [];
    if (e.os_code != null) detail.push('os ' + e.os_code);
    if (e.context) detail.push(e.context);
    const toastMsg = (prefix ? prefix + '：' : '') + text + (detail.length ? ' (' + detail.join(' · ') + ')' : '');
    toast(toastMsg, 'err');
    const logMsg = (prefix ? prefix + '：' : '') + text + (e.context ? ' · ' + e.context : '');
    try { if (C.app && C.app.addLogEvent) C.app.addLogEvent(logMsg, 'err'); } catch (_) { /* ignore */ }
    try { C.store.addEvent((prefix ? prefix + '：' : '') + text + (e.context ? ' · ' + e.context : ''), 'err'); } catch (_) { /* ignore */ }
    renderErrorChip();
    setTimeout(() => logRects('error'), 260);
    return lastError;
  }

  function clearError() {
    if (!lastError) return;
    if (C.dev && typeof C.dev.log === 'function') { try { C.dev.log('ERROR clear ' + lastError.code); } catch (_) { /* ignore */ } }
    lastError = null;
    renderErrorChip();
  }

  function getLastError() { return lastError; }

  function errorDetailsText() {
    if (!lastError) return '';
    const t = i18n();
    const os = lastError.os_code != null
      ? t.t('err.osFmt', { code: lastError.os_code, hex: ('00000000' + (Number(lastError.os_code) >>> 0).toString(16).toUpperCase()).slice(-8) })
      : t.t('err.osNone');
    return [
      t.t('err.title') + ': ' + t.errorText(lastError.code),
      t.t('err.type') + ': ' + t.errorText(lastError.code) + ' (' + lastError.code + ')',
      t.t('err.os') + ': ' + os,
      t.t('err.context') + ': ' + (lastError.context || t.t('err.contextNone')),
      t.t('err.time') + ': ' + fmtDateTime(lastError.time),
      t.t('err.tip') + ': ' + t.errorTip(lastError.code),
    ].join('\n');
  }

  function fillErrorModal() {
    const e = lastError;
    if (!e) return;
    const t = i18n();
    const os = e.os_code != null
      ? t.t('err.osFmt', { code: e.os_code, hex: ('00000000' + (Number(e.os_code) >>> 0).toString(16).toUpperCase()).slice(-8) })
      : t.t('err.osNone');
    const set = (id, v) => { const n = $(id); if (n) n.textContent = v; };
    set('err-type', t.errorText(e.code) + ' (' + e.code + ')');
    set('err-os', os);
    set('err-context', e.context || t.t('err.contextNone'));
    set('err-time', fmtDateTime(e.time));
    set('err-tip', t.errorTip(e.code));
  }

  // ---------------------------------------------------------------- 模态
  const modals = {};
  let activeModal = null;
  let modalReturnFocus = null;

  function layerEl() { return $('modal-layer'); }

  function registerModal(name, handlers) {
    modals[name] = handlers || {};
  }

  function logRects(tag) {
    try { if (C.dev && C.dev.rects) C.dev.rects(tag); } catch (_) { /* ignore */ }
  }

  function openModal(name) {
    const m = modals[name];
    if (!m || !m.open) return;
    const layer = layerEl();
    if (!layer) return;
    if (activeModal && activeModal !== name && modals[activeModal] && modals[activeModal].close) {
      try { modals[activeModal].close(); } catch (_) { /* ignore */ }
    }
    if (!activeModal) {
      const ae = document.activeElement;
      modalReturnFocus = ae && ae !== document.body && typeof ae.focus === 'function' ? ae : null;
    }
    activeModal = name;
    layer.classList.remove('hidden');
    try { m.open(); } catch (err) { console.error('[ui] openModal failed:', name, err); }
    setTimeout(() => logRects('modal:' + name), 380);
  }

  function closeModal() {
    if (!activeModal) {
      const layer = layerEl();
      if (layer) layer.classList.add('hidden');
      return;
    }
    const m = modals[activeModal];
    // beforeClose 可拦截关闭（例如文件发送中按 Esc/遮罩/关闭按钮时改为请求取消并保留进度框）
    if (m && typeof m.beforeClose === 'function') {
      let allow = true;
      try { allow = m.beforeClose(); } catch (err) { console.error('[ui] modal beforeClose failed:', err); }
      if (allow === false) return;
    }
    activeModal = null;
    try { if (m && m.close) m.close(); } catch (err) { console.error('[ui] closeModal failed:', err); }
    const layer = layerEl();
    if (layer) layer.classList.add('hidden');
    const target = modalReturnFocus;
    modalReturnFocus = null;
    if (target && target.isConnected && typeof target.focus === 'function') {
      try { target.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
    }
  }

  function modalOpen() { return activeModal != null; }

  // ---------------------------------------------------------------- 确认层
  let confirmResolve = null;
  let confirmOpen = false;

  function closeConfirm(result) {
    const layer = $('confirm-layer');
    if (layer) layer.classList.add('hidden');
    confirmOpen = false;
    const r = confirmResolve;
    confirmResolve = null;
    if (r) r(!!result);
  }

  /** 确认对话框（可叠在模态之上）；返回 Promise<boolean>。 */
  function confirm(message, opts) {
    const o = opts || {};
    return new Promise((resolve) => {
      if (confirmResolve) closeConfirm(false);
      confirmResolve = resolve;
      confirmOpen = true;
      const t = i18n();
      const layer = $('confirm-layer');
      const title = $('confirm-title');
      const msg = $('confirm-message');
      const ok = $('confirm-ok');
      const cancel = $('confirm-cancel');
      if (title) title.textContent = o.title || t.t('common.confirm');
      if (msg) msg.textContent = String(message || '');
      if (ok) {
        ok.textContent = o.okText || t.t('common.confirm');
        ok.className = 'btn sm ' + (o.danger ? 'danger-btn' : 'primary');
        ok.style.background = o.danger ? 'var(--err)' : '';
        ok.style.borderColor = o.danger ? 'var(--err)' : '';
        ok.style.color = o.danger ? '#fff' : '';
      }
      if (cancel) cancel.textContent = o.cancelText || t.t('common.cancel');
      if (layer) layer.classList.remove('hidden');
      setTimeout(() => logRects('confirm'), 200);
      setTimeout(() => { try { (o.danger ? cancel : ok)?.focus(); } catch (_) { /* ignore */ } }, 30);
    });
  }

  // ---------------------------------------------------------------- 剪贴板 / 工具
  async function copyText(text) {
    const s = String(text == null ? '' : text);
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(s);
        return true;
      }
    } catch (_) { /* fallback */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = s;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch (_) {
      return false;
    }
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ---------------------------------------------------------------- 错误详情模态（Lead 内置）
  function installErrorModal() {
    const layer = layerEl();
    if (!layer || $('dlg-error')) return;
    const root = document.createElement('div');
    root.className = 'modal sm hidden';
    root.id = 'dlg-error';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.innerHTML = [
      '<div class="modal-head"><span style="color:var(--err)" data-i18n="err.title"></span><span class="grow"></span>',
      '<button class="ibtn" type="button" data-close-modal="1" data-i18n-aria="common.close"><svg class="icon"><use href="#i-close"/></svg></button></div>',
      '<div class="modal-body"><table class="tbl">',
      '<tr><td data-i18n="err.type"></td><td id="err-type"></td></tr>',
      '<tr><td data-i18n="err.os"></td><td class="mono-cell" id="err-os"></td></tr>',
      '<tr><td data-i18n="err.context"></td><td class="mono-cell" id="err-context"></td></tr>',
      '<tr><td data-i18n="err.time"></td><td class="mono-cell" id="err-time"></td></tr>',
      '<tr><td data-i18n="err.tip"></td><td id="err-tip"></td></tr>',
      '</table></div>',
      '<div class="modal-foot"><button class="btn sm ghost" type="button" id="btn-copy-error" data-i18n="err.copy"></button><span class="spacer"></span>',
      '<button class="btn sm primary" type="button" id="btn-error-ok" data-i18n="err.ok"></button></div>',
    ].join('');
    layer.appendChild(root);
    registerModal('error', {
      open() {
        root.classList.remove('hidden');
        i18n().apply(root);
        fillErrorModal();
      },
      close() { root.classList.add('hidden'); },
    });
    const copyBtn = root.querySelector('#btn-copy-error');
    if (copyBtn) copyBtn.addEventListener('click', async () => {
      const ok = await copyText(errorDetailsText());
      toast(i18n().t(ok ? 'err.copied' : 'rx.copyFailed'), ok ? 'ok' : 'err');
    });
    const okBtn = root.querySelector('#btn-error-ok');
    if (okBtn) okBtn.addEventListener('click', () => closeModal());
  }

  function openErrorDetails() {
    if (C.dev && typeof C.dev.log === 'function') { try { C.dev.log('ERROR details click has=' + (lastError ? '1' : '0')); } catch (_) { /* ignore */ } }
    if (!lastError) return;
    openModal('error');
  }

  // ---------------------------------------------------------------- 全局事件委托
  function installGlobalEvents() {
    const layer = layerEl();
    if (layer) {
      layer.addEventListener('mousedown', (e) => {
        if (e.target === layer) closeModal();
      });
    }
    const cl = $('confirm-layer');
    if (cl) {
      cl.addEventListener('mousedown', (e) => {
        if (e.target === cl) closeConfirm(false);
      });
    }
    const ok = $('confirm-ok');
    const cancel = $('confirm-cancel');
    if (ok) ok.addEventListener('click', () => closeConfirm(true));
    if (cancel) cancel.addEventListener('click', () => closeConfirm(false));

    document.addEventListener('click', (e) => {
      const closer = e.target && e.target.closest ? e.target.closest('[data-close-modal]') : null;
      if (closer) {
        e.preventDefault();
        closeModal();
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (confirmOpen) {
        e.preventDefault();
        e.stopPropagation();
        closeConfirm(false);
        return;
      }
      if (activeModal) {
        e.preventDefault();
        closeModal();
      }
    }, true);

    // G7：模态焦点陷阱（Tab 不逃逸到背景；与确认层一致）
    function focusableIn(root) {
      if (!root) return [];
      return Array.from(root.querySelectorAll(
        'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])'
      )).filter((n) => n.getClientRects().length > 0 && !n.hidden && n.getAttribute('aria-hidden') !== 'true');
    }
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab' || e.defaultPrevented) return;
      let root = null;
      if (confirmOpen) {
        root = $('dlg-confirm');
      } else if (activeModal) {
        const ml = $('modal-layer');
        if (ml) {
          const mods = Array.from(ml.querySelectorAll('.modal:not(.hidden)'));
          root = mods.length ? mods[mods.length - 1] : null;
        }
      }
      if (!root) return;
      const items = focusableIn(root);
      if (!items.length) {
        e.preventDefault();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const ae = document.activeElement;
      if (!root.contains(ae)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
        return;
      }
      if (e.shiftKey && ae === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && ae === last) {
        e.preventDefault();
        first.focus();
      }
    }, true);
  }

  function init() {
    installErrorModal();
    installGlobalEvents();
    // 状态栏错误入口：整块 button 及「详情」均可点开错误详情
    const chip = $('status-error');
    if (chip) chip.addEventListener('click', () => openErrorDetails());
  }

  C.ui = {
    init,
    toast,
    reportError,
    clearError,
    refreshErrorChip: renderErrorChip,
    getLastError,
    openErrorDetails,
    registerModal,
    openModal,
    closeModal,
    modalOpen,
    confirm,
    copyText,
    escapeHtml,
    fmtDateTime,
    reset: function () { activeModal = null; confirmOpen = false; confirmResolve = null; lastError = null; },
  };
})();
