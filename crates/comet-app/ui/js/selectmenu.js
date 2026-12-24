/* selectmenu.js — 为所有原生 <select> 提供统一的自定义弹出层。
 *
 * 保留原生 <select> 作为值存储与事件源（现有模块直接读写 select.value / 监听 change），
 * 仅拦截鼠标/键盘弹出交互，改为渲染与波特率下拉框一致的 .select-menu 列表：
 *  - 选中项蓝色加粗（font-weight: 700）；
 *  - 悬停/键盘高亮、细滚动条、圆角面板与波特率菜单一致；
 *  - 支持方向键/Home/End/Enter/Space/Esc；点击外部、滚动、窗口失焦自动关闭。
 */
(function () {
  'use strict';

  const C = (window.Comet = window.Comet || {});
  let menu = null;
  let openSelect = null;
  let items = [];
  let hi = -1;
  let handledSelect = null;
  let handledAt = 0;

  function ensureMenu() {
    if (menu) return menu;
    const m = document.createElement('div');
    m.className = 'select-menu hidden';
    m.id = 'select-menu-popup';
    m.setAttribute('role', 'listbox');
    document.body.appendChild(m);
    menu = m;
    return m;
  }

  function isOpen() {
    return !!openSelect && !!menu && !menu.classList.contains('hidden');
  }

  function closeMenu(refocus) {
    const sel = openSelect;
    openSelect = null;
    items = [];
    hi = -1;
    if (menu) {
      menu.classList.add('hidden');
      menu.textContent = '';
    }
    if (sel) {
      sel.setAttribute('aria-expanded', 'false');
      if (refocus) {
        try { sel.focus({ preventScroll: true }); } catch (_) { try { sel.focus(); } catch (__) { /* ignore */ } }
      }
    }
  }

  function scrollHi() {
    const node = items[hi];
    if (node && node.scrollIntoView) {
      try { node.scrollIntoView({ block: 'nearest' }); } catch (_) { /* ignore */ }
    }
  }

  function setHi(index, show) {
    hi = index;
    for (let i = 0; i < items.length; i += 1) {
      items[i].classList.toggle('hi', !!show && i === hi);
    }
    scrollHi();
  }

  function moveHi(dir) {
    const n = items.length;
    if (!n) return;
    let idx = hi;
    if (idx < 0) {
      idx = openSelect && openSelect.selectedIndex >= 0 ? openSelect.selectedIndex : (dir > 0 ? -1 : n);
    }
    for (let step = 0; step < n; step += 1) {
      idx = (idx + dir + n) % n;
      if (!items[idx].disabled) {
        setHi(idx, true);
        return;
      }
    }
  }

  function moveEdge(toEnd) {
    const n = items.length;
    if (!n) return;
    if (toEnd) {
      for (let i = n - 1; i >= 0; i -= 1) {
        if (!items[i].disabled) { setHi(i, true); return; }
      }
    } else {
      for (let i = 0; i < n; i += 1) {
        if (!items[i].disabled) { setHi(i, true); return; }
      }
    }
  }

  function chooseIndex(idx) {
    const sel = openSelect;
    if (!sel) return;
    const opt = sel.options[idx];
    if (!opt || opt.disabled) return;
    const changed = sel.selectedIndex !== idx;
    closeMenu(false);
    if (changed) {
      sel.selectedIndex = idx;
      try { sel.dispatchEvent(new Event('input', { bubbles: true })); } catch (_) { /* ignore */ }
      try { sel.dispatchEvent(new Event('change', { bubbles: true })); } catch (_) { /* ignore */ }
    }
    try { sel.focus({ preventScroll: true }); } catch (_) { try { sel.focus(); } catch (__) { /* ignore */ } }
  }

  function openMenu(select, keyboard) {
    if (!select || select.tagName !== 'SELECT' || select.disabled) return;
    closeMenu(false);
    const opts = Array.prototype.slice.call(select.options || []);
    if (!opts.length) return;
    const m = ensureMenu();
    m.textContent = '';
    items = [];
    for (let idx = 0; idx < opts.length; idx += 1) {
      const opt = opts[idx];
      const b = document.createElement('button');
      b.type = 'button';
      b.setAttribute('role', 'option');
      b.dataset.index = String(idx);
      b.textContent = String(opt.textContent || opt.label || opt.value || '');
      if (opt.disabled) b.disabled = true;
      const current = idx === select.selectedIndex;
      b.classList.toggle('is-current', current);
      b.setAttribute('aria-selected', current ? 'true' : 'false');
      b.addEventListener('mousedown', function (e) { e.preventDefault(); });
      b.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        chooseIndex(idx);
      });
      m.appendChild(b);
      items.push(b);
    }
    const rect = select.getBoundingClientRect();
    m.style.minWidth = Math.max(24, Math.round(rect.width)) + 'px';
    m.style.left = '0px';
    m.style.top = '0px';
    m.classList.remove('hidden');
    openSelect = select;
    select.setAttribute('aria-expanded', 'true');
    hi = select.selectedIndex >= 0 ? select.selectedIndex : -1;
    if (keyboard && hi >= 0) items[hi].classList.add('hi');
    try { select.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
    const mw = m.offsetWidth;
    const mh = m.offsetHeight;
    const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement.clientHeight || 800;
    let left = rect.left;
    if (left + mw > vw - 4) left = Math.max(4, vw - 4 - mw);
    let top = rect.bottom + 4;
    if (top + mh > vh - 4) {
      const above = rect.top - 4 - mh;
      top = above >= 4 ? above : Math.max(4, vh - 4 - mh);
    }
    m.style.left = Math.round(left) + 'px';
    m.style.top = Math.round(top) + 'px';
    if (keyboard && hi >= 0) scrollHi();
    const dev = C.dev;
    if (dev && typeof dev.rects === 'function') {
      setTimeout(function () { try { dev.rects('selectmenu'); } catch (_) { /* ignore */ } }, 30);
    }
  }

  function selectForLabel(target) {
    const label = target && target.closest ? target.closest('label[for]') : null;
    if (!label) return null;
    const id = label.getAttribute('for');
    if (!id) return null;
    const sel = document.getElementById(id);
    return sel && sel.tagName === 'SELECT' ? sel : null;
  }

  function onMouseDown(e) {
    const target = e.target;
    if (menu && target && menu.contains(target)) return;
    if (e.button !== 0) {
      if (isOpen()) closeMenu(false);
      return;
    }
    const sel = target && target.closest ? target.closest('select') : null;
    if (sel) {
      if (sel.disabled) {
        if (isOpen()) closeMenu(false);
        return;
      }
      e.preventDefault();
      handledSelect = sel;
      handledAt = Date.now();
      if (isOpen() && openSelect === sel) {
        closeMenu(false);
        return;
      }
      openMenu(sel, false);
      return;
    }
    const labelSel = selectForLabel(target);
    if (labelSel) {
      handledSelect = labelSel;
      handledAt = Date.now();
      if (labelSel.disabled) {
        handledSelect = null;
        if (isOpen()) closeMenu(false);
        return;
      }
      e.preventDefault();
      if (isOpen() && openSelect === labelSel) {
        closeMenu(false);
        return;
      }
      openMenu(labelSel, false);
      return;
    }
    if (isOpen()) closeMenu(false);
  }

  function onClickCapture(e) {
    if (!handledSelect || Date.now() - handledAt > 600) return;
    const t = e.target;
    const clickedSelect = t && t.closest ? t.closest('select') : null;
    const clickedLabelSelect = selectForLabel(t);
    if (clickedSelect === handledSelect || clickedLabelSelect === handledSelect) {
      e.preventDefault();
    }
    handledSelect = null;
  }

  function onKeyDown(e) {
    if (isOpen()) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopImmediatePropagation();
        moveHi(e.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        e.stopImmediatePropagation();
        moveEdge(e.key === 'End');
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (hi >= 0 && items[hi] && !items[hi].disabled) chooseIndex(hi);
        else closeMenu(true);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeMenu(true);
        return;
      }
      if (e.key === 'Tab') {
        closeMenu(false);
        return;
      }
      return;
    }
    const target = e.target;
    if (!target || target.tagName !== 'SELECT' || target.disabled) return;
    if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      openMenu(target, true);
      return;
    }
    if (e.key === ' ' || e.key === 'Enter' || e.key === 'F4') {
      e.preventDefault();
      e.stopImmediatePropagation();
      openMenu(target, true);
    }
  }

  function init() {
    if (typeof document === 'undefined') return;
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('click', onClickCapture, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('scroll', function (e) {
      if (!isOpen()) return;
      const target = e.target;
      if (menu && target && menu.contains(target)) return;
      if (target === window || target === document) {
        closeMenu(false);
        return;
      }
      if (target && typeof target.contains === 'function' && target.contains(openSelect)) {
        closeMenu(false);
      }
    }, true);
    window.addEventListener('resize', function () { if (isOpen()) closeMenu(false); });
    window.addEventListener('blur', function () { if (isOpen()) closeMenu(false); });
  }

  init();
  C.selectmenu = {
    open: openMenu,
    close: closeMenu,
    isOpen: isOpen,
  };
})();
