/* 设置弹窗（G3）：6 页（通用/串口/接收/发送/字体/关于）+ 即时生效项（语言/主题/置顶）+ 校验/保存/恢复默认。
 * 依赖（Lead 提供）：Comet.i18n、Comet.store、Comet.ipc.{diagnostics,defaultConfig}、
 *   Comet.app.{updateConfig,saveConfigNow}、Comet.ui.{toast,confirm,reportError,copyText,registerModal,closeModal}。
 * 约定：打开时从 store.state.config 深拷贝 working 并回填控件；语言/主题/置顶修改即时 updateConfig（取消不回滚）；
 *   其余字段只改表单，点「保存」时校验通过才写回 config 对应字段（不动 quick/history/window 及其他未管理字段）。
 *   G4/G5/G6 未接入项保持 disabled 占位，不写回配置；G7 自动打开/自动保存已接入。
 */
(function () {
  'use strict';

  const PANES = ['general', 'serial', 'receive', 'send', 'font', 'about'];
  const DEFAULT_BUFFER = 256 * 1024;
  const BUFFERS = [16 * 1024 * 1024, 4 * 1024 * 1024, 1024 * 1024, 256 * 1024];
  const FONTS = ['mono', 'yahei', 'simsun', 'consolas'];

  let inited = false;
  let isOpen = false;
  let root = null;
  let el = {};
  let working = null;
  let renderedLang = null;
  let activePane = 'general';
  let busy = false;
  let diagPromise = null;
  let offStore = null;
  let rectTimer = 0;

  // ---- 运行时小工具 ---------------------------------------------------------

  function C() { return window.Comet || {}; }
  function t(key, vars) { return C().i18n.t(key, vars); }
  function store() { return C().store; }
  function byId(id) { return root ? root.querySelector('#' + id) : null; }

  function toast(msg, kind) {
    const ui = C().ui;
    if (ui && typeof ui.toast === 'function') ui.toast(msg, kind);
  }

  function reportError(err, prefix) {
    const ui = C().ui;
    if (ui && typeof ui.reportError === 'function') {
      try { ui.reportError(err, prefix); return; } catch (_) { /* 回退到 toast */ }
    }
    const i18n = C().i18n;
    const text = i18n && typeof i18n.errorText === 'function'
      ? i18n.errorText(err && err.code)
      : String(err || '');
    toast((prefix ? prefix + '：' : '') + text, 'err');
  }

  function clone(v) {
    try { return JSON.parse(JSON.stringify(v == null ? {} : v)); } catch (_) { return {}; }
  }

  function pick(value, allowed, fallback) {
    return allowed.indexOf(value) >= 0 ? value : fallback;
  }

  function currentLang() {
    const cfg = store() && store().state ? store().state.config : null;
    return cfg && cfg.lang === 'en' ? 'en' : 'zh';
  }

  function configPath() {
    const d = store() && store().state ? store().state.diagnostics : null;
    return d && typeof d.config_path === 'string' ? d.config_path : '';
  }

  function aboutVersion() {
    const s = store() && store().state ? store().state : {};
    const d = s.diagnostics || {};
    return d.version || s.version || '1.1.0';
  }

  function nearestBuffer(v) {
    const n = Number(v);
    if (!isFinite(n) || n <= 0) return DEFAULT_BUFFER;
    let best = BUFFERS[0];
    for (let i = 1; i < BUFFERS.length; i += 1) {
      if (Math.abs(BUFFERS[i] - n) < Math.abs(best - n)) best = BUFFERS[i];
    }
    return best;
  }

  function numText(v, fallback) {
    if (v === null || v === undefined || v === '') return String(fallback);
    const n = Number(v);
    if (!isFinite(n)) return String(fallback);
    return String(n);
  }

  /** 严格非负整数解析（十进制数字串）；非法/超安全整数 → null。 */
  function readInt(ctl) {
    const raw = String(ctl && ctl.value != null ? ctl.value : '').trim();
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    return Number.isSafeInteger(n) ? n : null;
  }

  // ---- 静态模板（无用户数据；动态值一律 textContent/value 写入） -------------

  const TEMPLATE = [
    '<div class="modal-head">',
    '  <span id="settings-title" data-i18n="set.title">设置</span>',
    '  <span class="grow"></span>',
    '  <button type="button" class="ibtn" data-close-modal data-i18n-title="common.close" data-i18n-aria="common.close">',
    '    <svg class="icon" aria-hidden="true"><use href="#i-close"></use></svg>',
    '  </button>',
    '</div>',
    '<div class="settings">',
    '  <nav class="snav" role="tablist" aria-orientation="vertical" data-i18n-aria="set.title">',
    '    <button type="button" id="set-pane-general" class="active" role="tab" aria-selected="true" aria-controls="settings-pane-general" tabindex="0" data-pane="general" data-i18n="set.general">通用</button>',
    '    <button type="button" id="set-pane-serial" role="tab" aria-selected="false" aria-controls="settings-pane-serial" tabindex="-1" data-pane="serial" data-i18n="set.serial">串口</button>',
    '    <button type="button" id="set-pane-receive" role="tab" aria-selected="false" aria-controls="settings-pane-receive" tabindex="-1" data-pane="receive" data-i18n="set.receive">接收</button>',
    '    <button type="button" id="set-pane-send" role="tab" aria-selected="false" aria-controls="settings-pane-send" tabindex="-1" data-pane="send" data-i18n="set.send">发送</button>',
    '    <button type="button" id="set-pane-font" role="tab" aria-selected="false" aria-controls="settings-pane-font" tabindex="-1" data-pane="font" data-i18n="set.font">字体</button>',
    '    <button type="button" id="set-pane-about" role="tab" aria-selected="false" aria-controls="settings-pane-about" tabindex="-1" data-pane="about" data-i18n="set.about">关于</button>',
    '  </nav>',

    // ------------------------------ 通用 ------------------------------
    '  <div class="pane" id="settings-pane-general" role="tabpanel" aria-labelledby="set-pane-general" data-pane-content="general">',
    '    <h3 data-i18n="set.general">通用</h3>',
    '    <p class="desc" data-i18n="set.generalDesc"></p>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-lang"><span data-i18n="set.uiLang">界面语言</span><small data-i18n="set.uiLangHint"></small></label>',
    '      <span class="form-ctl">',
    '        <select id="set-lang" class="select set-sel set-w150">',
    '          <option value="zh" data-i18n="set.langZh">简体中文</option>',
    '          <option value="en" data-i18n="set.langEn">English</option>',
    '        </select>',
    '      </span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-theme"><span data-i18n="set.theme">主题</span></label>',
    '      <span class="form-ctl">',
    '        <select id="set-theme" class="select set-sel set-w150">',
    '          <option value="system" data-i18n="set.followSystem">跟随系统</option>',
    '          <option value="dark" data-i18n="set.dark">深色</option>',
    '          <option value="light" data-i18n="set.light">浅色</option>',
    '        </select>',
    '      </span>',
    '    </div>',
    '    <div class="form-row">',
    '      <span class="form-label"><span data-i18n="set.alwaysOnTop">窗口置顶</span></span>',
    '      <span class="form-ctl">',
    '        <label class="chk"><input class="chk-input" type="checkbox" id="set-topmost" data-i18n-aria="set.alwaysOnTop"><span class="box"></span></label>',
    '      </span>',
    '    </div>',
    '    <div class="form-row">',
    '      <span class="form-label"><span data-i18n="set.autoOpen">启动时自动打开上次端口</span><small data-i18n="set.autoOpenHint"></small></span>',
    '      <span class="form-ctl">',
    '        <label class="chk"><input class="chk-input" type="checkbox" id="set-auto-open" data-i18n-aria="set.autoOpen"><span class="box"></span></label>',
    '      </span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-config-path"><span data-i18n="set.configPath">配置文件</span></label>',
    '      <span class="form-ctl">',
    '        <input id="set-config-path" class="ipt text set-path-ipt" type="text" readonly spellcheck="false" autocomplete="off" data-i18n-placeholder="set.pendingValue" data-i18n-aria="set.configPath">',
    '        <button type="button" class="btn sm ghost" id="btn-copy-config" data-i18n="set.copyPath" data-i18n-title="set.copyPath">复制路径</button>',
    '      </span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-log-level"><span data-i18n="set.logLevel">日志级别</span></label>',
    '      <span class="form-ctl">',
    '        <select id="set-log-level" class="select set-sel set-w120">',
    '          <option value="info">Info</option>',
    '          <option value="warn">Warn</option>',
    '          <option value="debug">Debug</option>',
    '        </select>',
    '      </span>',
    '    </div>',
    '  </div>',

    // ------------------------------ 串口 ------------------------------
    '  <div class="pane hidden" id="settings-pane-serial" role="tabpanel" aria-labelledby="set-pane-serial" data-pane-content="serial">',
    '    <h3 data-i18n="set.serial">串口</h3>',
    '    <p class="desc" data-i18n="set.serialDesc"></p>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-baud"><span data-i18n="set.defaultBaud">默认波特率</span></label>',
    '      <span class="form-ctl"><input id="set-baud" class="ipt num" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" data-i18n-aria="set.defaultBaud"></span>',
    '    </div>',
    '    <div class="form-row">',
    '      <span class="form-label"><span data-i18n="set.dtrOnOpen">打开时 DTR 置高</span></span>',
    '      <span class="form-ctl"><label class="chk"><input class="chk-input" type="checkbox" id="set-dtr" data-i18n-aria="set.dtrOnOpen"><span class="box"></span></label></span>',
    '    </div>',
    '    <div class="form-row">',
    '      <span class="form-label"><span data-i18n="set.rtsOnOpen">打开时 RTS 置高</span></span>',
    '      <span class="form-ctl"><label class="chk"><input class="chk-input" type="checkbox" id="set-rts" data-i18n-aria="set.rtsOnOpen"><span class="box"></span></label></span>',
    '    </div>',
    '    <div class="form-row">',
    '      <span class="form-label"><span data-i18n="set.autoReconnect">自动重连</span><small data-i18n="set.autoReconnectHint"></small></span>',
    '      <span class="form-ctl"><label class="chk"><input class="chk-input" type="checkbox" id="set-reconnect" data-i18n-aria="set.autoReconnect"><span class="box"></span></label></span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-retry-interval"><span data-i18n="set.retryInterval">重试间隔</span></label>',
    '      <span class="form-ctl"><input id="set-retry-interval" class="ipt num" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" data-i18n-aria="set.retryInterval"><span class="set-unit">ms</span></span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-retry-max"><span data-i18n="set.maxAttempts">最大重试次数</span></label>',
    '      <span class="form-ctl"><input id="set-retry-max" class="ipt num" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" data-i18n-aria="set.maxAttempts"></span>',
    '    </div>',
    '  </div>',

    // ------------------------------ 接收 ------------------------------
    '  <div class="pane hidden" id="settings-pane-receive" role="tabpanel" aria-labelledby="set-pane-receive" data-pane-content="receive">',
    '    <h3 data-i18n="set.receive">接收</h3>',
    '    <p class="desc" data-i18n="set.receiveDesc"></p>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-encoding"><span data-i18n="set.defaultEncoding">默认编码</span></label>',
    '      <span class="form-ctl">',
    '        <select id="set-encoding" class="select set-sel set-w130">',
    '          <option value="utf-8">UTF-8</option>',
    '          <option value="gbk">GBK</option>',
    '          <option value="iso-8859-1">ISO-8859-1</option>',
    '        </select>',
    '      </span>',
    '    </div>',
    '    <div class="form-row">',
    '      <span class="form-label"><span data-i18n="set.defaultTimestamp">默认开启时间戳</span></span>',
    '      <span class="form-ctl"><label class="chk"><input class="chk-input" type="checkbox" id="set-timestamp" data-i18n-aria="set.defaultTimestamp"><span class="box"></span></label></span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-ts-format"><span data-i18n="set.tsFormat">时间戳格式</span></label>',
    '      <span class="form-ctl">',
    '        <select id="set-ts-format" class="select set-sel set-w190">',
    '          <option value="hms.ms" data-i18n="set.tsHmsMs">HH:mm:ss.SSS</option>',
    '          <option value="hms.us" data-i18n="set.tsHmsUs">HH:mm:ss.SSSuuu</option>',
    '          <option value="full" data-i18n="set.tsFull">yyyy-MM-dd HH:mm:ss.SSS</option>',
    '          <option value="relative" data-i18n="set.tsRelative">相对秒</option>',
    '        </select>',
    '      </span>',
    '    </div>',
    '    <div class="form-row">',
    '      <span class="form-label"><span data-i18n="set.defaultSplit">默认分包</span></span>',
    '      <span class="form-ctl">',
    '        <label class="chk"><input class="chk-input" type="checkbox" id="set-split-window" data-i18n-aria="set.defaultSplitWindow"><span class="box"></span><span id="set-split-text"></span></label>',
    '        <input id="set-window-ms" class="ipt num" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" data-i18n-aria="set.defaultSplitWindow">',
    '        <span class="set-unit">ms</span>',
    '      </span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-buffer-max"><span data-i18n="set.bufferMax">接收缓冲上限</span></label>',
    '      <span class="form-ctl">',
    '        <select id="set-buffer-max" class="select set-sel set-w120">',
    '          <option value="16777216">16 MiB</option>',
    '          <option value="4194304">4 MiB</option>',
    '          <option value="1048576">1 MiB</option>',
    '          <option value="262144">256 KiB</option>',
    '        </select>',
    '      </span>',
    '    </div>',
    '    <div class="form-row">',
    '      <span class="form-label"><span data-i18n="set.autoSave">自动保存接收数据</span><small data-i18n="set.autoSaveHint"></small></span>',
    '      <span class="form-ctl"><label class="chk"><input class="chk-input" type="checkbox" id="set-autosave" data-i18n-aria="set.autoSave"><span class="box"></span></label></span>',
    '    </div>',
    '  </div>',

    // ------------------------------ 发送 ------------------------------
    '  <div class="pane hidden" id="settings-pane-send" role="tabpanel" aria-labelledby="set-pane-send" data-pane-content="send">',
    '    <h3 data-i18n="set.send">发送</h3>',
    '    <p class="desc" data-i18n="set.sendDesc"></p>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-send-mode"><span data-i18n="set.sendMode">默认发送模式</span></label>',
    '      <span class="form-ctl">',
    '        <select id="set-send-mode" class="select set-sel set-w130">',
    '          <option value="text" data-i18n="send.modeText">文本</option>',
    '          <option value="hex" data-i18n="send.modeHex">HEX</option>',
    '        </select>',
    '      </span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-newline"><span data-i18n="set.newline">新行</span></label>',
    '      <span class="form-ctl">',
    '        <select id="set-newline" class="select set-sel set-w130">',
    '          <option value="crlf" data-i18n="send.newlineCrlf">CRLF</option>',
    '          <option value="lf" data-i18n="send.newlineLf">LF</option>',
    '          <option value="cr" data-i18n="send.newlineCr">CR</option>',
    '          <option value="none" data-i18n="send.newlineNone">无</option>',
    '        </select>',
    '      </span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-checksum"><span data-i18n="set.checksum">校验</span><small data-i18n="set.checksumHint"></small></label>',
    '      <span class="form-ctl">',
    '        <select id="set-checksum" class="select set-sel set-w130">',
    '          <option value="none" data-i18n="send.checksumNone">无</option>',
    '          <option value="sum8" data-i18n="send.checksumSum8">Sum8</option>',
    '          <option value="crc16" data-i18n="send.checksumCrc16">CRC16</option>',
    '          <option value="crc32" data-i18n="send.checksumCrc32">CRC32</option>',
    '        </select>',
    '        <button type="button" class="btn sm ghost" id="set-checksum-params" data-i18n="set.params">参数</button>',
    '      </span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-checksum-order"><span data-i18n="set.checksumOrder">校验字节序</span></label>',
    '      <span class="form-ctl">',
    '        <select id="set-checksum-order" class="select set-sel set-w110">',
    '          <option value="little" data-i18n="set.littleEndian">小端</option>',
    '          <option value="big" data-i18n="set.bigEndian">大端</option>',
    '        </select>',
    '      </span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-history-limit"><span data-i18n="set.historyLimit">发送历史条数</span><small data-i18n="set.historyHint"></small></label>',
    '      <span class="form-ctl"><input id="set-history-limit" class="ipt num" type="text" value="50" data-i18n-aria="set.historyLimit"></span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-loop-min"><span data-i18n="set.loopMinInterval">循环发送最小间隔</span></label>',
    '      <span class="form-ctl"><input id="set-loop-min" class="ipt num" type="text" value="1" data-i18n-aria="set.loopMinInterval"><span class="set-unit">ms</span></span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-file-policy"><span data-i18n="set.fileSendPolicy">文件发送期间循环发送</span></label>',
    '      <span class="form-ctl">',
    '        <select id="set-file-policy" class="select set-sel set-w170">',
    '          <option value="pause" data-i18n="set.pausePolicy">暂停（推荐）</option>',
    '          <option value="interleave" data-i18n="set.interleavePolicy">允许交错</option>',
    '        </select>',
    '      </span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-write-timeout"><span data-i18n="set.writeTimeout">写超时</span><small data-i18n="set.writeTimeoutHint"></small></label>',
    '      <span class="form-ctl"><input id="set-write-timeout" class="ipt num" type="text" value="1000" data-i18n-aria="set.writeTimeout"><span class="set-unit">ms</span></span>',
    '    </div>',
    '  </div>',

    // ------------------------------ 字体 ------------------------------
    '  <div class="pane hidden" id="settings-pane-font" role="tabpanel" aria-labelledby="set-pane-font" data-pane-content="font">',
    '    <h3 data-i18n="set.font">字体</h3>',
    '    <p class="desc" data-i18n="set.fontDesc"></p>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-ui-font"><span data-i18n="set.uiFont">界面字体</span></label>',
    '      <span class="form-ctl">',
    '        <select id="set-ui-font" class="select set-sel set-w190" disabled>',
    '          <option value="system" data-i18n="set.fontSystem">跟随系统</option>',
    '        </select>',
    '      </span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-recv-font"><span data-i18n="set.recvFont">接收区字体</span></label>',
    '      <span class="form-ctl">',
    '        <select id="set-recv-font" class="select set-sel set-w190">',
    '          <option value="mono" data-i18n="set.fontMono">Cascadia Mono（等宽）</option>',
    '          <option value="yahei" data-i18n="set.fontYahei">Microsoft YaHei</option>',
    '          <option value="simsun" data-i18n="set.fontSimsun">SimSun（宋体）</option>',
    '          <option value="consolas" data-i18n="set.fontConsolas">Consolas</option>',
    '        </select>',
    '      </span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-font-size"><span data-i18n="set.fontSize">字号</span><small data-i18n="set.fontSizeHint"></small></label>',
    '      <span class="form-ctl"><input id="set-font-size" class="ipt num" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" data-i18n-aria="set.fontSize"><span class="set-unit">px</span></span>',
    '    </div>',
    '    <div class="form-row">',
    '      <label class="form-label" for="set-term-font-size"><span data-i18n="set.termFontSize">终端字号</span><small data-i18n="set.termFontSizeHint"></small></label>',
    '      <span class="form-ctl"><input id="set-term-font-size" class="ipt num" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" data-i18n-aria="set.termFontSize"><span class="set-unit">px</span></span>',
    '    </div>',
    '    <div class="form-row">',
    '      <span class="form-label"><span data-i18n="set.cjkNote">中文显示</span><small data-i18n="set.cjkHint"></small></span>',
    '      <span class="form-ctl"><span id="set-cjk-note" class="set-mono">msyh.ttc ✓</span></span>',
    '    </div>',
    '  </div>',

    // ------------------------------ 关于 ------------------------------
    '  <div class="pane hidden" id="settings-pane-about" role="tabpanel" aria-labelledby="set-pane-about" data-pane-content="about">',
    '    <h3 data-i18n="set.about">关于</h3>',
    '    <p class="desc" id="about-version"></p>',
    '    <div class="form-row">',
    '      <span class="form-label"><span data-i18n="set.buildInfo">构建信息</span></span>',
    '      <span class="form-ctl set-mono" data-i18n="set.buildValue"></span>',
    '    </div>',
    '    <div class="form-row">',
    '      <span class="form-label"><span data-i18n="set.license">许可</span></span>',
    '      <span class="form-ctl set-mono">MIT OR Apache-2.0</span>',
    '    </div>',
    '    <div class="form-row">',
    '      <span class="form-label"><span data-i18n="set.configPath">配置文件</span></span>',
    '      <span class="form-ctl set-mono set-about-path" id="about-config-path"></span>',
    '    </div>',
    '    <div class="note" data-i18n="set.aboutNote"></div>',
    '  </div>',
    '</div>',
    '<div class="modal-foot">',
    '  <button type="button" class="btn sm ghost" id="settings-reset" data-i18n="set.resetDefaults">恢复默认</button>',
    '  <span class="spacer"></span>',
    '  <button type="button" class="btn sm" id="settings-cancel" data-close-modal data-i18n="common.cancel">取消</button>',
    '  <button type="button" class="btn sm primary" id="settings-save" data-i18n="common.save">保存</button>',
    '</div>',
  ].join('\n');

  // ---- 控件引用 -------------------------------------------------------------

  function collectEls() {
    el = {
      snav: root.querySelector('.snav'),
      lang: byId('set-lang'),
      theme: byId('set-theme'),
      topmost: byId('set-topmost'),
      autoOpen: byId('set-auto-open'),
      configPath: byId('set-config-path'),
      btnCopyConfig: byId('btn-copy-config'),
      logLevel: byId('set-log-level'),
      baud: byId('set-baud'),
      dtr: byId('set-dtr'),
      rts: byId('set-rts'),
      reconnect: byId('set-reconnect'),
      retryInterval: byId('set-retry-interval'),
      retryMax: byId('set-retry-max'),
      encoding: byId('set-encoding'),
      timestamp: byId('set-timestamp'),
      tsFormat: byId('set-ts-format'),
      split: byId('set-split-window'),
      splitText: byId('set-split-text'),
      windowMs: byId('set-window-ms'),
      bufferMax: byId('set-buffer-max'),
      autosave: byId('set-autosave'),
      sendMode: byId('set-send-mode'),
      newline: byId('set-newline'),
      checksum: byId('set-checksum'),
      checksumParams: byId('set-checksum-params'),
      checksumOrder: byId('set-checksum-order'),
      historyLimit: byId('set-history-limit'),
      loopMin: byId('set-loop-min'),
      filePolicy: byId('set-file-policy'),
      writeTimeout: byId('set-write-timeout'),
      uiFont: byId('set-ui-font'),
      recvFont: byId('set-recv-font'),
      fontSize: byId('set-font-size'),
      termFontSize: byId('set-term-font-size'),
      cjkNote: byId('set-cjk-note'),
      aboutVersion: byId('about-version'),
      aboutConfigPath: byId('about-config-path'),
      reset: byId('settings-reset'),
      cancel: byId('settings-cancel'),
      save: byId('settings-save'),
    };
  }

  // ---- 动态文案 / 只读信息 ---------------------------------------------------

  function updateSplitText() {
    if (!el.split || !el.splitText) return;
    el.splitText.textContent = t(el.split.checked ? 'set.defaultSplitWindow' : 'set.defaultSplitLine');
  }

  function refreshPath() {
    const p = configPath();
    if (el.configPath) {
      if (el.configPath.value !== p) el.configPath.value = p;
      el.configPath.title = p || '';
    }
    if (el.aboutConfigPath) {
      el.aboutConfigPath.textContent = p || t('set.pendingValue');
      el.aboutConfigPath.title = p || '';
    }
    if (el.btnCopyConfig) el.btnCopyConfig.disabled = !p;
  }

  /** 刷新不挂在 data-i18n 上的动态文案（语言切换/诊断到达后调用）。 */
  function refreshDynamic() {
    if (!root) return;
    updateSplitText();
    if (el.aboutVersion) {
      el.aboutVersion.textContent = t('set.aboutDesc', { version: aboutVersion() });
    }
    refreshPath();
  }

  function ensureDiagnostics() {
    const s = store();
    if (!s) return Promise.resolve();
    if (s.state.diagnostics) { refreshPath(); return Promise.resolve(); }
    if (diagPromise) return diagPromise;
    const ipc = C().ipc;
    if (!ipc || typeof ipc.diagnostics !== 'function') return Promise.resolve();
    diagPromise = Promise.resolve()
      .then(() => ipc.diagnostics())
      .then((d) => {
        if (d && !store().state.diagnostics) store().setDiagnostics(d);
      })
      .catch(() => { /* 路径未加载时保持占位；不阻塞设置 */ })
      .then(() => {
        diagPromise = null;
        if (isOpen) refreshDynamic();
      });
    return diagPromise;
  }

  // ---- 表单填充 / 校验收集 ---------------------------------------------------

  function fillForm(cfg) {
    const c = cfg || {};
    const serial = c.serial || {};
    const receive = c.receive || {};
    const send = c.send || {};
    const ui = c.ui || {};

    // 通用（lang/theme/always_on_top 为即时生效项；其余仅表单）
    el.lang.value = c.lang === 'en' ? 'en' : 'zh';
    el.theme.value = pick(c.theme, ['system', 'dark', 'light'], 'system');
    el.topmost.checked = !!c.always_on_top;
    el.autoOpen.checked = serial.auto_open === true;
    el.logLevel.value = pick(ui.log_level, ['info', 'warn', 'debug'], 'info');

    // 串口
    el.baud.value = numText(serial.baud, 115200);
    el.dtr.checked = serial.dtr_on_open !== false;
    el.rts.checked = serial.rts_on_open !== false;
    el.reconnect.checked = !!serial.reconnect;
    el.retryInterval.value = numText(serial.reconnect_interval_ms, 1000);
    el.retryMax.value = numText(serial.reconnect_max_attempts, 10);

    // 接收
    el.encoding.value = pick(receive.encoding, ['utf-8', 'gbk', 'iso-8859-1'], 'utf-8');
    el.timestamp.checked = receive.timestamp !== false;
    el.tsFormat.value = pick(receive.timestamp_format, ['hms.ms', 'hms.us', 'full', 'relative'], 'hms.ms');
    el.split.checked = receive.split === 'window';
    el.windowMs.value = numText(receive.window_ms, 20);
    el.bufferMax.value = String(nearestBuffer(receive.buffer_max_bytes));
    el.autosave.checked = receive.auto_save === true;

    // 发送（可保存字段）
    el.sendMode.value = send.mode === 'hex' ? 'hex' : 'text';
    el.newline.value = pick(send.newline, ['crlf', 'lf', 'cr', 'none'], 'crlf');
    el.checksum.value = pick(send.append_checksum, ['none', 'sum8', 'crc16', 'crc32'], 'none');
    el.checksumOrder.value = send.checksum_byte_order === 'big' ? 'big' : 'little';
    // 发送（G4：历史条数/循环最小间隔/文件期间循环策略/写超时）
    el.historyLimit.value = numText(send.history_limit, 50);
    el.loopMin.value = numText(send.loop_min_interval_ms, 1);
    el.filePolicy.value = pick(send.file_send_policy, ['pause', 'interleave'], 'pause');
    el.writeTimeout.value = numText(send.write_timeout_ms, 1000);

    // 字体
    el.uiFont.value = 'system';
    el.recvFont.value = pick(ui.font_family, FONTS, 'mono');
    el.fontSize.value = numText(ui.font_size, 14);
    el.termFontSize.value = numText(ui.term_font_size, 13);

    updateSplitText();
  }

  function clearInvalid() {
    if (!root) return;
    root.querySelectorAll('.invalid').forEach((n) => n.classList.remove('invalid'));
  }

  function markInvalid(node, pane, invalid) {
    node.classList.add('invalid');
    invalid.push({ node: node, pane: pane });
  }

  /**
   * 读取并校验全部可保存字段。非法控件加 .invalid 并收集；不修改 working / config。
   * 规则（契约 §4.3）：baud 1..4294967295；retry interval ≥100；retry max ≥1（u32）；
   *   window 1..65535；font size 10..24（步进 1）；buffer 256 KiB / 1 / 4 / 16 MiB 白名单。
   * 仅 `ui-font` 展示占位保持 disabled 不校验；G7 auto-open/autosave 已接入校验/写回。
   */
  function collectForm() {
    const invalid = [];
    const mark = (node, pane) => markInvalid(node, pane, invalid);
    const sel = (node, allowed, pane) => {
      if (node && allowed.indexOf(node.value) >= 0) return node.value;
      if (node) mark(node, pane);
      return null;
    };
    const num = (node, min, max, pane) => {
      const n = readInt(node);
      if (n == null || n < min || n > max) { mark(node, pane); return null; }
      return n;
    };

    const lang = sel(el.lang, ['zh', 'en'], 'general');
    const theme = sel(el.theme, ['system', 'dark', 'light'], 'general');
    const logLevel = sel(el.logLevel, ['info', 'warn', 'debug'], 'general');

    const baud = num(el.baud, 1, 4294967295, 'serial');
    const retryInterval = num(el.retryInterval, 100, Number.MAX_SAFE_INTEGER, 'serial');
    const retryMax = num(el.retryMax, 1, 4294967295, 'serial');

    const encoding = sel(el.encoding, ['utf-8', 'gbk', 'iso-8859-1'], 'receive');
    const tsFormat = sel(el.tsFormat, ['hms.ms', 'hms.us', 'full', 'relative'], 'receive');
    const windowMs = num(el.windowMs, 1, 65535, 'receive');
    let bufferMax = null;
    if (el.bufferMax && BUFFERS.indexOf(Number(el.bufferMax.value)) >= 0) {
      bufferMax = Number(el.bufferMax.value);
    } else if (el.bufferMax) {
      mark(el.bufferMax, 'receive');
    }

    const sendMode = sel(el.sendMode, ['text', 'hex'], 'send');
    const newline = sel(el.newline, ['crlf', 'lf', 'cr', 'none'], 'send');
    const checksum = sel(el.checksum, ['none', 'sum8', 'crc16', 'crc32'], 'send');
    const checksumOrder = sel(el.checksumOrder, ['little', 'big'], 'send');
    const historyLimit = num(el.historyLimit, 1, 50, 'send');
    const loopMin = num(el.loopMin, 1, 60000, 'send');
    const filePolicy = sel(el.filePolicy, ['pause', 'interleave'], 'send');
    const writeTimeout = num(el.writeTimeout, 100, 60000, 'send');

    const recvFont = sel(el.recvFont, FONTS, 'font');
    const fontSize = num(el.fontSize, 10, 24, 'font');
    const termFontSize = num(el.termFontSize, 10, 24, 'font');

    return {
      invalid: invalid,
      data: {
        lang: lang,
        theme: theme,
        always_on_top: !!el.topmost.checked,
        auto_open: !!el.autoOpen.checked,
        log_level: logLevel,
        baud: baud,
        dtr: !!el.dtr.checked,
        rts: !!el.rts.checked,
        reconnect: !!el.reconnect.checked,
        retry_interval_ms: retryInterval,
        retry_max_attempts: retryMax,
        encoding: encoding,
        timestamp: !!el.timestamp.checked,
        ts_format: tsFormat,
        split: el.split.checked ? 'window' : 'line',
        window_ms: windowMs,
        buffer_max: bufferMax,
        auto_save: !!el.autosave.checked,
        send_mode: sendMode,
        newline: newline,
        checksum: checksum,
        checksum_order: checksumOrder,
        history_limit: historyLimit,
        loop_min: loopMin,
        file_policy: filePolicy,
        write_timeout: writeTimeout,
        recv_font: recvFont,
        font_size: fontSize,
        term_font_size: termFontSize,
      },
    };
  }

  // ---- 页签切换 -------------------------------------------------------------

  /** 切换页签后 ~120ms 输出当前可见控件坐标（G3 自动化定位：dev.rects → debug log `RECTS:settings:<pane>`）。 */
  function schedulePaneRects(name) {
    clearTimeout(rectTimer);
    rectTimer = setTimeout(() => {
      rectTimer = 0;
      if (!isOpen) return;
      const dev = C().dev;
      if (!dev || typeof dev.rects !== 'function') return;
      try { dev.rects('settings:' + name); } catch (_) { /* 调试输出失败不影响交互 */ }
    }, 120);
  }

  function activatePane(name, focusTab) {
    if (PANES.indexOf(name) < 0) name = 'general';
    activePane = name;
    root.querySelectorAll('.snav button[data-pane]').forEach((b) => {
      const on = b.dataset.pane === name;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
      if (on && focusTab) { try { b.focus({ preventScroll: true }); } catch (_) { /* ignore */ } }
    });
    root.querySelectorAll('.pane[data-pane-content]').forEach((p) => {
      p.classList.toggle('hidden', p.dataset.paneContent !== name);
    });
    schedulePaneRects(name);
  }

  function bindSnav() {
    if (!el.snav) return;
    el.snav.querySelectorAll('button[data-pane]').forEach((b) => {
      b.addEventListener('click', () => activatePane(b.dataset.pane));
    });
    el.snav.addEventListener('keydown', (e) => {
      let idx = PANES.indexOf(activePane);
      if (e.key === 'ArrowDown') idx = (idx + 1) % PANES.length;
      else if (e.key === 'ArrowUp') idx = (idx - 1 + PANES.length) % PANES.length;
      else if (e.key === 'Home') idx = 0;
      else if (e.key === 'End') idx = PANES.length - 1;
      else return;
      e.preventDefault();
      activatePane(PANES[idx], true);
    });
  }

  // ---- 即时生效项（语言/主题/置顶） ------------------------------------------

  function syncImmediateFromStore() {
    const cfg = (store() && store().state.config) || {};
    const lang = cfg.lang === 'en' ? 'en' : 'zh';
    const theme = pick(cfg.theme, ['system', 'dark', 'light'], 'system');
    const top = !!cfg.always_on_top;
    if (el.lang) el.lang.value = lang;
    if (el.theme) el.theme.value = theme;
    if (el.topmost) el.topmost.checked = top;
    if (working) { working.lang = lang; working.theme = theme; working.always_on_top = top; }
  }

  function applyImmediate(field, value) {
    if (!working) return;
    working[field] = value;
    const app = C().app;
    try {
      if (app && typeof app.updateConfig === 'function') {
        app.updateConfig((cfg) => { cfg[field] = value; });
      } else if (store() && store().state.config) {
        // 兜底：正常运行时 Lead 的 Comet.app.updateConfig 始终存在
        const next = clone(store().state.config);
        next[field] = value;
        store().setConfig(next);
      }
    } catch (err) {
      reportError(err);
      syncImmediateFromStore();
      return;
    }
    // 若 updateConfig 未同步 emit config：语言仍需刷新本弹窗动态文案
    if (field === 'lang') {
      const now = currentLang();
      if (now !== renderedLang) {
        renderedLang = now;
        try { C().i18n.apply(root); } catch (_) { /* ignore */ }
        refreshDynamic();
      }
    }
  }

  /** store 'config'：语言在别处（工具栏等）切换时刷新本弹窗静态/动态文案。 */
  function onConfigEvent() {
    if (!isOpen || !root) return;
    const lang = currentLang();
    if (lang !== renderedLang) {
      renderedLang = lang;
      try { C().i18n.apply(root); } catch (_) { /* ignore */ }
      refreshDynamic();
    }
  }

  function onDiagnosticsEvent() {
    if (!isOpen || !root) return;
    refreshDynamic();
  }

  // ---- 保存 / 恢复默认 / 复制路径 --------------------------------------------

  async function copyConfigPath() {
    if (!configPath()) await ensureDiagnostics();
    const p = configPath();
    if (!p) return;
    const ui = C().ui;
    let ok = false;
    try {
      if (ui && typeof ui.copyText === 'function') ok = await ui.copyText(p);
    } catch (_) { ok = false; }
    if (ok) toast(t('set.pathCopied'), 'ok');
    else toast(t('rx.copyFailed'), 'err');
  }

  function syncWorkingFromData(d) {
    if (!working) return;
    working.lang = d.lang;
    working.theme = d.theme;
    working.always_on_top = d.always_on_top;
    working.serial = Object.assign({}, working.serial, {
      baud: d.baud,
      dtr_on_open: d.dtr,
      rts_on_open: d.rts,
      auto_open: d.auto_open,
      reconnect: d.reconnect,
      reconnect_interval_ms: d.retry_interval_ms,
      reconnect_max_attempts: d.retry_max_attempts,
    });
    working.receive = Object.assign({}, working.receive, {
      encoding: d.encoding,
      timestamp: d.timestamp,
      timestamp_format: d.ts_format,
      split: d.split,
      window_ms: d.window_ms,
      buffer_max_bytes: d.buffer_max,
      auto_save: d.auto_save,
      auto_save_path: d.auto_save_path != null ? d.auto_save_path : (working.receive && working.receive.auto_save_path) || '',
    });
    working.send = Object.assign({}, working.send, {
      mode: d.send_mode,
      newline: d.newline,
      append_checksum: d.checksum,
      checksum_byte_order: d.checksum_order,
      history_limit: d.history_limit,
      loop_min_interval_ms: d.loop_min,
      file_send_policy: d.file_policy,
      write_timeout_ms: d.write_timeout,
    });
    working.ui = Object.assign({}, working.ui, {
      font_family: d.recv_font,
      font_size: d.font_size,
      term_font_size: d.term_font_size,
      log_level: d.log_level,
    });
  }

  function autoSaveDefaultName() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return 'comet-rx-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.bin';
  }

  async function onSave() {
    if (busy || !working || !root) return;
    clearInvalid();
    const res = collectForm();
    if (res.invalid.length) {
      const first = res.invalid[0];
      activatePane(first.pane);
      toast(t('set.invalid'), 'err');
      try { first.node.focus({ preventScroll: true }); } catch (_) { /* ignore */ }
      try { first.node.scrollIntoView({ block: 'nearest' }); } catch (_) { /* ignore */ }
      return;
    }
    const d = res.data;
    busy = true;
    if (el.save) el.save.disabled = true;
    try {
      const app = C().app;
      if (!app || typeof app.updateConfig !== 'function') {
        throw { code: 'ERR_INTERNAL', context: 'Comet.app.updateConfig 不可用' };
      }
      const curCfg = (store() && store().state && store().state.config) || {};
      const prevRecv = curCfg.receive || {};
      let autoPath = String(prevRecv.auto_save_path || '');
      let autoAppend = true;
      const autoSnap = app.autosaveState ? app.autosaveState() : null;
      if (d.auto_save) {
        if (autoSnap && autoSnap.active) {
          autoPath = String(autoSnap.path || autoPath);
        } else if (prevRecv.auto_save === true && autoPath) {
          autoAppend = true; // 追加恢复上次文件
        } else {
          const ipc = C().ipc;
          if (!ipc || typeof ipc.chooseSavePath !== 'function') {
            throw { code: 'ERR_INTERNAL', context: 'ipc.chooseSavePath 不可用' };
          }
          const picked = await ipc.chooseSavePath('auto', autoSaveDefaultName());
          if (!picked) {
            toast(t('set.autoSavePathCancelled'), 'warn');
            return;
          }
          autoPath = String(picked);
          autoAppend = false;
        }
      }
      // 只写回本弹窗管理的已启用字段；quick/history/window 与未管理字段保持当前 config 原值。
      const next = app.updateConfig((cfg) => {
        cfg.lang = d.lang;
        cfg.theme = d.theme;
        cfg.always_on_top = d.always_on_top;
        cfg.serial = Object.assign({}, cfg.serial, {
          baud: d.baud,
          dtr_on_open: d.dtr,
          rts_on_open: d.rts,
          auto_open: d.auto_open,
          reconnect: d.reconnect,
          reconnect_interval_ms: d.retry_interval_ms,
          reconnect_max_attempts: d.retry_max_attempts,
        });
        cfg.receive = Object.assign({}, cfg.receive, {
          encoding: d.encoding,
          timestamp: d.timestamp,
          timestamp_format: d.ts_format,
          split: d.split,
          window_ms: d.window_ms,
          buffer_max_bytes: d.buffer_max,
          auto_save: d.auto_save,
          auto_save_path: autoPath,
        });
        cfg.send = Object.assign({}, cfg.send, {
          mode: d.send_mode,
          newline: d.newline,
          append_checksum: d.checksum,
          checksum_byte_order: d.checksum_order,
          history_limit: d.history_limit,
          loop_min_interval_ms: d.loop_min,
          file_send_policy: d.file_policy,
          write_timeout_ms: d.write_timeout,
        });
        cfg.ui = Object.assign({}, cfg.ui, {
          font_family: d.recv_font,
          font_size: d.font_size,
          term_font_size: d.term_font_size,
          log_level: d.log_level,
        });
      });
      if (!next) throw { code: 'ERR_INTERNAL', context: 'Comet.app.updateConfig 未生效' };
      d.auto_save_path = autoPath;
      syncWorkingFromData(d);
      if (typeof app.saveConfigNow === 'function') await app.saveConfigNow();
      const ui = C().ui;
      if (ui && typeof ui.clearError === 'function') {
        try { ui.clearError(); } catch (_) { /* ignore */ }
      }
      let autoOk = true;
      if (typeof app.syncAutosave === 'function') {
        autoOk = await app.syncAutosave(d.auto_save, autoPath, autoAppend, { silent: false });
        if (!autoOk && d.auto_save) {
          // 启动失败（路径不可写等）时回退开关，避免下次启动反复报错；其余设置仍已保存。
          app.updateConfig((cfg) => { if (cfg.receive) cfg.receive.auto_save = false; });
          if (typeof app.saveConfigNow === 'function') await app.saveConfigNow();
        }
      }
      if (autoOk) toast(t('set.saved'), 'ok');
      if (ui && typeof ui.closeModal === 'function') ui.closeModal();
      else close();
    } catch (err) {
      reportError(err);
    } finally {
      busy = false;
      if (el.save) el.save.disabled = false;
    }
  }

  async function onReset() {
    if (busy || !working || !root) return;
    const ui = C().ui;
    if (!ui || typeof ui.confirm !== 'function') return;
    busy = true;
    if (el.reset) el.reset.disabled = true;
    try {
      let ok = false;
      try { ok = await ui.confirm(t('set.resetConfirm'), { danger: true }); } catch (_) { ok = false; }
      if (!ok) return;
      let def = null;
      try {
        const ipc = C().ipc;
        if (ipc && typeof ipc.defaultConfig === 'function') def = await ipc.defaultConfig();
        else if (ipc && typeof ipc.call === 'function') def = await ipc.call('default_config', {});
      } catch (err) {
        reportError(err);
        return;
      }
      if (!def || typeof def !== 'object') {
        reportError({ code: 'ERR_INTERNAL', context: 'default_config 返回为空' });
        return;
      }
      // 仅回填表单/working（含语言/主题/置顶默认值），不立即应用，保存后生效；当前实际 config 保持不变。
      working = clone(def);
      clearInvalid();
      fillForm(working);
      refreshDynamic();
      toast(t('set.resetLoaded'), 'ok');
    } finally {
      busy = false;
      if (el.reset) el.reset.disabled = false;
    }
  }

  // ---- 事件绑定 -------------------------------------------------------------

  function bindEvents() {
    bindSnav();

    el.lang.addEventListener('change', () => applyImmediate('lang', el.lang.value === 'en' ? 'en' : 'zh'));
    el.theme.addEventListener('change', () => applyImmediate('theme', pick(el.theme.value, ['system', 'dark', 'light'], 'system')));
    el.topmost.addEventListener('change', () => applyImmediate('always_on_top', !!el.topmost.checked));

    el.split.addEventListener('change', () => {
      updateSplitText();
      if (el.split.classList.contains('invalid')) el.split.classList.remove('invalid');
    });

    // 编辑即清除对应控件的 .invalid 标红
    const onEdit = (e) => {
      const tgt = e.target;
      if (tgt && tgt.classList && tgt.classList.contains('invalid')) tgt.classList.remove('invalid');
    };
    root.addEventListener('input', onEdit);
    root.addEventListener('change', onEdit);

    el.save.addEventListener('click', onSave);
    el.reset.addEventListener('click', onReset);
    el.btnCopyConfig.addEventListener('click', copyConfigPath);
    if (el.checksumParams) {
      el.checksumParams.addEventListener('click', function () {
        const sp = C().sendpanel;
        if (sp && typeof sp.openChecksumParams === 'function') sp.openChecksumParams();
      });
    }
    // 取消/关闭：data-close-modal 由 Comet.ui 全局委托处理（Esc/遮罩同理），这里只做 close() 清理。
  }

  // ---- 模态生命周期 ---------------------------------------------------------

  function focusFirst() {
    if (!el.lang) return;
    try { el.lang.focus({ preventScroll: true }); } catch (_) {
      try { el.lang.focus(); } catch (__) { /* ignore */ }
    }
  }

  function open() {
    const s = store();
    working = clone(s && s.state && s.state.config ? s.state.config : {});
    renderedLang = currentLang();
    isOpen = true;
    busy = false;
    clearInvalid();
    fillForm(working);
    activatePane('general');
    root.classList.remove('hidden');
    if (el.save) el.save.disabled = false;
    if (el.reset) el.reset.disabled = false;
    if (C().i18n && typeof C().i18n.apply === 'function') C().i18n.apply(root);
    refreshDynamic();
    focusFirst();
    // 若 openModal 在 layer 仍隐藏时调用 open()，同步 focus 可能失败：下一帧补一次（不抢弹窗内已有焦点）。
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (isOpen && root && !root.contains(document.activeElement)) focusFirst();
      });
    }
    ensureDiagnostics();
  }

  function close() {
    isOpen = false;
    busy = false;
    clearTimeout(rectTimer);
    rectTimer = 0;
    clearInvalid();
    working = null;
    if (root) root.classList.add('hidden');
  }

  // ---- 初始化 ---------------------------------------------------------------

  function init() {
    if (inited) return;
    const c = window.Comet || {};
    if (!c.i18n || !c.store) {
      console.warn('[settings] Comet.i18n / Comet.store 不可用，跳过设置弹窗初始化');
      return;
    }

    let layer = document.getElementById('modal-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.id = 'modal-layer';
      layer.className = 'modal-wrap hidden';
      document.body.appendChild(layer);
    }

    root = document.getElementById('dlg-settings');
    if (!root) {
      root = document.createElement('div');
      root.id = 'dlg-settings';
      root.className = 'modal lg hidden';
      root.setAttribute('role', 'dialog');
      root.setAttribute('aria-modal', 'true');
      root.setAttribute('aria-labelledby', 'settings-title');
      root.innerHTML = TEMPLATE;
      layer.appendChild(root);
    }

    collectEls();
    bindEvents();
    inited = true;
    renderedLang = currentLang();
    refreshDynamic();

    if (c.ui && typeof c.ui.registerModal === 'function') {
      c.ui.registerModal('settings', { open: open, close: close });
    } else {
      console.warn('[settings] Comet.ui.registerModal 不可用');
    }

    if (typeof c.store.subscribe === 'function') {
      offStore = c.store.subscribe((kind) => {
        if (kind === 'config') onConfigEvent();
        else if (kind === 'diagnostics') onDiagnosticsEvent();
      });
    }
  }

  window.Comet = window.Comet || {};
  window.Comet.settings = {
    init: init,
    // 供自动化/调试只读检查（非契约必需）：当前 working 快照
    snapshot: function () { return working ? clone(working) : null; },
  };
})();
