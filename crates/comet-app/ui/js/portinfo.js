/* 端口详情弹窗（G3）：只读表格 + 缺失字段降级「（不可用）」+ 复制信息。
 * 依赖（Lead 提供）：Comet.i18n、Comet.store、Comet.ipc.listPorts、Comet.ui.{toast,reportError,copyText,registerModal}。
 * 数据：port = config.serial.port（空则 conn.port / 工具栏下拉选中）；ports 列表缺失时按需 listPorts 一次。
 * 驱动路径当前 PortInfo 无此字段（G5 补全）→ 显示「（不可用）」并 title 提示；其余字段缺失同样降级。
 */
(function () {
  'use strict';

  let inited = false;
  let isOpen = false;
  let root = null;
  let el = {};
  let renderedLang = null;
  let fetching = false;
  let offStore = null;

  function C() { return window.Comet || {}; }
  function t(key, vars) { return C().i18n.t(key, vars); }
  function store() { return C().store; }
  function state() { return (store() && store().state) || {}; }
  function byId(id) { return root ? root.querySelector('#' + id) : null; }

  function toast(msg, kind) {
    const ui = C().ui;
    if (ui && typeof ui.toast === 'function') ui.toast(msg, kind);
  }

  function currentLang() {
    const cfg = state().config;
    return cfg && cfg.lang === 'en' ? 'en' : 'zh';
  }

  function hasText(v) {
    return v !== null && v !== undefined && String(v).trim() !== '';
  }

  function hex4(v) {
    if (!hasText(v)) return '';
    const n = Number(v);
    if (!isFinite(n) || n < 0) return '';
    return '0x' + Math.trunc(n).toString(16).toUpperCase().padStart(4, '0');
  }

  const TEMPLATE = [
    '<div class="modal-head">',
    '  <span id="portinfo-title" data-i18n="port.title">端口详情</span>',
    '  <span class="grow"></span>',
    '  <button type="button" class="ibtn" data-close-modal data-i18n-title="common.close" data-i18n-aria="common.close">',
    '    <svg class="icon" aria-hidden="true"><use href="#i-close"></use></svg>',
    '  </button>',
    '</div>',
    '<div class="modal-body">',
    '  <table class="tbl portinfo-tbl">',
    '    <tbody>',
    '      <tr><td data-i18n="port.name">端口名称</td><td class="mono-cell" id="portinfo-name"></td></tr>',
    '      <tr><td data-i18n="port.type">设备类型</td><td id="portinfo-type"></td></tr>',
    '      <tr><td data-i18n="port.vid">VID</td><td class="mono-cell" id="portinfo-vid"></td></tr>',
    '      <tr><td data-i18n="port.pid">PID</td><td class="mono-cell" id="portinfo-pid"></td></tr>',
    '      <tr><td data-i18n="port.serial">序列号</td><td class="mono-cell" id="portinfo-serial"></td></tr>',
    '      <tr><td data-i18n="port.manufacturer">制造商</td><td id="portinfo-manufacturer"></td></tr>',
    '      <tr><td data-i18n="port.product">产品</td><td id="portinfo-product"></td></tr>',
    '      <tr><td data-i18n="port.driver">驱动路径</td><td class="mono-cell" id="portinfo-driver"></td></tr>',
    '      <tr><td data-i18n="port.state">状态</td><td><span class="portinfo-state" id="portinfo-state"><span class="dot idle" id="portinfo-dot"></span><span id="portinfo-state-text"></span></span></td></tr>',
    '    </tbody>',
    '  </table>',
    '  <div class="note portinfo-note" data-i18n="port.note"></div>',
    '</div>',
    '<div class="modal-foot">',
    '  <button type="button" class="btn sm ghost" id="btn-copy-portinfo" data-i18n="port.copy" data-i18n-title="port.copy">复制信息</button>',
    '  <span class="spacer"></span>',
    '  <button type="button" class="btn sm" id="portinfo-close" data-close-modal data-i18n="common.close">关闭</button>',
    '</div>',
  ].join('\n');

  // ---- 数据解析 -------------------------------------------------------------

  function selectedPort() {
    const s = state();
    const cfg = s.config || {};
    const serial = cfg.serial || {};
    const conn = s.conn || {};
    if (hasText(serial.port)) return String(serial.port);
    if (hasText(conn.port)) return String(conn.port);
    const sel = document.getElementById('port-select');
    if (sel && hasText(sel.value)) return String(sel.value);
    return '';
  }

  function findPort(port) {
    const ports = state().ports;
    if (!port || !Array.isArray(ports)) return null;
    for (let i = 0; i < ports.length; i += 1) {
      if (ports[i] && ports[i].port === port) return ports[i];
    }
    return null;
  }

  /**
   * 当前弹窗视图模型（所有文案已本地化；缺失字段 → 不可用 / 占位）。
   * opened 仅在当前连接处于 open 且端口一致时为 true。
   */
  function computeView() {
    const s = state();
    const port = selectedPort();
    const info = port ? findPort(port) : null;
    const conn = s.conn || {};
    const unavailable = t('port.unavailable');
    const dash = t('set.pendingValue');
    const opened = !!port && conn.state === 'open' && (!hasText(conn.port) || String(conn.port) === port);
    const stateText = opened ? t('port.opened') : t('port.closed');

    if (!port) {
      return {
        port: '',
        name: t('port.none'), nameNa: true,
        type: dash, typeNa: true,
        vid: dash, vidNa: true,
        pid: dash, pidNa: true,
        serial: dash, serialNa: true,
        manufacturer: dash, manufacturerNa: true,
        product: dash, productNa: true,
        driver: dash, driverNa: true, driverTip: false,
        opened: false, stateText: stateText,
      };
    }

    const vidRaw = info ? info.vid : null;
    const pidRaw = info ? info.pid : null;
    const usb = !!(info && (hasText(vidRaw) || hasText(pidRaw)));
    const vid = hex4(vidRaw);
    const pid = hex4(pidRaw);
    const serial = info && hasText(info.serial) ? String(info.serial) : '';
    const manufacturer = info && hasText(info.manufacturer) ? String(info.manufacturer) : '';
    const product = info && hasText(info.product) ? String(info.product) : '';
    // PortInfo 当前无 driver 字段；若 G5 增补 driver / driver_path 则自动展示（仅对原始字符串做 textContent 写入）。
    const driverRaw = info && hasText(info.driver) ? info.driver : (info && hasText(info.driver_path) ? info.driver_path : '');
    const driver = hasText(driverRaw) ? String(driverRaw) : '';

    return {
      port: port,
      name: port, nameNa: false,
      type: usb ? t('port.usb') : t('port.virtual'), typeNa: false,
      vid: vid || unavailable, vidNa: !vid,
      pid: pid || unavailable, pidNa: !pid,
      serial: serial || unavailable, serialNa: !serial,
      manufacturer: manufacturer || unavailable, manufacturerNa: !manufacturer,
      product: product || unavailable, productNa: !product,
      driver: driver || unavailable, driverNa: !driver, driverTip: !driver,
      opened: opened, stateText: stateText,
    };
  }

  function setNa(node, on) {
    if (node) node.classList.toggle('na', !!on);
  }

  // ---- 渲染 -----------------------------------------------------------------

  function render() {
    if (!root || !el.name) return;
    const v = computeView();
    const set = (node, text) => { if (node && node.textContent !== text) node.textContent = text; };

    set(el.name, v.name);
    set(el.type, v.type);
    set(el.vid, v.vid);
    set(el.pid, v.pid);
    set(el.serial, v.serial);
    set(el.manufacturer, v.manufacturer);
    set(el.product, v.product);
    set(el.driver, v.driver);
    set(el.stateText, v.stateText);

    setNa(el.name, v.nameNa);
    setNa(el.type, v.typeNa);
    setNa(el.vid, v.vidNa);
    setNa(el.pid, v.pidNa);
    setNa(el.serial, v.serialNa);
    setNa(el.manufacturer, v.manufacturerNa);
    setNa(el.product, v.productNa);
    setNa(el.driver, v.driverNa);

    if (el.driver) el.driver.title = v.driverNa ? t('port.driverTip') : String(v.driver);
    if (el.state) el.state.classList.toggle('open', !!v.opened);
    if (el.dot) el.dot.className = 'dot ' + (v.opened ? 'ok' : 'idle');
  }

  function syncStaticTexts() {
    if (!root) return;
    if (C().i18n && typeof C().i18n.apply === 'function') C().i18n.apply(root);
  }

  function copyPayload() {
    const v = computeView();
    return [
      t('port.name') + ': ' + v.name,
      t('port.type') + ': ' + v.type,
      t('port.vid') + ': ' + v.vid,
      t('port.pid') + ': ' + v.pid,
      t('port.serial') + ': ' + v.serial,
      t('port.manufacturer') + ': ' + v.manufacturer,
      t('port.product') + ': ' + v.product,
      t('port.driver') + ': ' + v.driver,
      t('port.state') + ': ' + v.stateText,
    ].join('\n');
  }

  async function copyInfo() {
    const ui = C().ui;
    let ok = false;
    try {
      if (ui && typeof ui.copyText === 'function') ok = await ui.copyText(copyPayload());
    } catch (_) { ok = false; }
    if (ok) toast(t('port.copied'), 'ok');
    else toast(t('rx.copyFailed'), 'err');
  }

  // ---- 数据刷新 -------------------------------------------------------------

  /** store.state.ports 为空时（尚未刷新/确实无端口）按需拉取一次；失败保持占位，不打断弹窗。 */
  function refreshPortsIfNeeded() {
    const s = store();
    if (!s || !s.state) return;
    if (Array.isArray(s.state.ports) && s.state.ports.length) return;
    if (fetching) return;
    const ipc = C().ipc;
    if (!ipc || typeof ipc.listPorts !== 'function') return;
    fetching = true;
    Promise.resolve()
      .then(() => ipc.listPorts())
      .then((ports) => {
        if (Array.isArray(ports)) store().setPorts(ports);
      })
      .catch(() => { /* 保持占位 */ })
      .then(() => {
        fetching = false;
        if (isOpen) render();
      });
  }

  function onStoreEvent(kind) {
    if (!isOpen || !root) return;
    if (kind === 'config') {
      const lang = currentLang();
      if (lang !== renderedLang) {
        renderedLang = lang;
        syncStaticTexts();
      }
      render();
    } else if (kind === 'ports' || kind === 'conn') {
      render();
    }
  }

  // ---- 模态生命周期 ---------------------------------------------------------

  function focusFirst() {
    if (!el.headClose) return;
    try { el.headClose.focus({ preventScroll: true }); } catch (_) {
      try { el.headClose.focus(); } catch (__) { /* ignore */ }
    }
  }

  function open() {
    renderedLang = currentLang();
    isOpen = true;
    root.classList.remove('hidden');
    syncStaticTexts();
    render();
    refreshPortsIfNeeded();
    focusFirst();
    if (typeof requestAnimationFrame === 'function') {
      // 若 openModal 在 layer 仍隐藏时调用 open()，同步 focus 可能失败：下一帧补一次（不抢弹窗内已有焦点）。
      requestAnimationFrame(() => {
        if (isOpen && root && !root.contains(document.activeElement)) focusFirst();
      });
    }
  }

  function close() {
    isOpen = false;
    fetching = false;
    if (root) root.classList.add('hidden');
  }

  // ---- 初始化 ---------------------------------------------------------------

  function init() {
    if (inited) return;
    const c = window.Comet || {};
    if (!c.i18n || !c.store) {
      console.warn('[portinfo] Comet.i18n / Comet.store 不可用，跳过端口详情初始化');
      return;
    }

    let layer = document.getElementById('modal-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'modal-layer';
      layer.className = 'modal-wrap hidden';
      document.body.appendChild(layer);
    }

    root = document.getElementById('dlg-portinfo');
    if (!root) {
      root = document.createElement('div');
      root.id = 'dlg-portinfo';
      root.className = 'modal sm hidden';
      root.setAttribute('role', 'dialog');
      root.setAttribute('aria-modal', 'true');
      root.setAttribute('aria-labelledby', 'portinfo-title');
      root.innerHTML = TEMPLATE;
      layer.appendChild(root);
    }

    el = {
      name: byId('portinfo-name'),
      type: byId('portinfo-type'),
      vid: byId('portinfo-vid'),
      pid: byId('portinfo-pid'),
      serial: byId('portinfo-serial'),
      manufacturer: byId('portinfo-manufacturer'),
      product: byId('portinfo-product'),
      driver: byId('portinfo-driver'),
      state: byId('portinfo-state'),
      stateText: byId('portinfo-state-text'),
      dot: byId('portinfo-dot'),
      btnCopy: byId('btn-copy-portinfo'),
      closeBtn: byId('portinfo-close'),
      headClose: root.querySelector('.modal-head [data-close-modal]'),
    };

    if (el.btnCopy) el.btnCopy.addEventListener('click', copyInfo);

    inited = true;
    renderedLang = currentLang();
    syncStaticTexts();
    render();

    if (c.ui && typeof c.ui.registerModal === 'function') {
      c.ui.registerModal('portinfo', { open: open, close: close });
    } else {
      console.warn('[portinfo] Comet.ui.registerModal 不可用');
    }

    if (typeof c.store.subscribe === 'function') {
      offStore = c.store.subscribe((kind) => onStoreEvent(kind));
    }
  }

  window.Comet = window.Comet || {};
  window.Comet.portinfo = {
    init: init,
    // 供自动化/调试只读检查：当前视图模型（已本地化；非契约必需）
    snapshot: function () { return isOpen ? computeView() : null; },
  };
})();
