/* IPC 封装：invoke 统一 params 形式 + 事件订阅 + ApiError 归一化 */
(function () {
  'use strict';

  const tauri = window.__TAURI__ || {};
  const core = tauri.core;
  const events = tauri.event;

  if (!core || !events) {
    console.error('[ipc] window.__TAURI__ 不可用：请确认 tauri.conf.json 的 withGlobalTauri=true');
  }

  /** 把 invoke 抛出的错误统一成 { code, os_code?, context? } */
  function normalizeError(err) {
    if (err && typeof err === 'object' && typeof err.code === 'string') return err;
    if (typeof err === 'string') {
      try {
        const parsed = JSON.parse(err);
        if (parsed && parsed.code) return parsed;
      } catch (_) {
        /* 非 JSON，按内部错误处理 */
      }
      return { code: 'ERR_INTERNAL', context: err };
    }
    if (err && typeof err.message === 'string') {
      return { code: 'ERR_INTERNAL', context: err.message };
    }
    return { code: 'ERR_INTERNAL', context: String(err) };
  }

  async function call(name, params) {
    try {
      return await core.invoke(name, { params: params || {} });
    } catch (err) {
      throw normalizeError(err);
    }
  }

  function on(eventName, handler) {
    return events.listen(eventName, (e) => handler(e.payload)).catch((err) => {
      console.error('[ipc] listen failed:', eventName, err);
    });
  }

  window.Comet = window.Comet || {};
  window.Comet.ipc = {
    getConfig: () => call('get_config'),
    defaultConfig: () => call('default_config'),
    setConfig: (config) => call('set_config', { config }),
    listPorts: () => call('list_ports'),
    openPort: (p) => call('open_port', p),
    closePort: () => call('close_port'),
    sendBytes: (b64, mode) => call('send_bytes', { b64, mode: mode || 'manual' }),
    loopStart: (b64, intervalMs, count) => call('loop_start', { b64, interval_ms: intervalMs, count: count == null ? null : count }),
    loopCancel: (id) => call('loop_cancel', { id }),
    loopCancelAll: () => call('loop_cancel_all'),
    cancelAll: () => call('cancel_all'),
    sendFile: (path, chunkBytes) => call('send_file', { path, chunk_bytes: chunkBytes || 4096 }),
    sendFileCancel: () => call('send_file_cancel'),
    sendFilePause: (paused) => call('send_file_pause', { paused: !!paused }),
    statFile: (path) => call('stat_file', { path: path == null ? '' : String(path) }),
    chooseOpenFile: () => call('choose_open_file'),
    chooseOpenPath: (kind) => call('choose_open_path', { kind: kind || '' }),
    readTextFile: (path) => call('read_text_file', { path: path == null ? '' : String(path) }),
    writeTextFile: (path, text) => call('write_text_file', { path, text: text == null ? '' : String(text) }),
    autosaveStart: (path, append) => call('autosave_start', { path, append: !!append }),
    autosaveStop: () => call('autosave_stop'),
    autosaveStatus: () => call('autosave_status'),
    control: (action) => call('control', { action }),
    getStats: () => call('get_stats'),
    diagnostics: () => call('diagnostics'),
    chooseSavePath: (kind, defaultName) => call('choose_save_path', { kind, default_name: defaultName || '' }),
    saveBuffer: (p) => call('save_buffer', p),
    debugLog: (line) => call('debug_log', { line }),
    readClipboardText: () => call('read_clipboard_text'),
    devFlags: () => call('dev_flags'),
    getWindowState: () => call('get_window_state'),
    applyWindowState: (p) => call('apply_window_state', p),
    showMainWindow: () => call('show_main_window'),
    setAlwaysOnTop: (flag) => call('set_always_on_top', { flag: !!flag }),
    windowMinimize: () => call('window_minimize'),
    windowToggleMaximize: () => call('window_toggle_maximize'),
    windowIsMaximized: () => call('window_is_maximized'),
    windowClose: () => call('window_close'),
    windowStartDrag: () => call('window_start_drag'),
    call,
    on,
  };
})();
