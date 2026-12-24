/* 单一状态源：config / ports / 连接状态 / 统计。对外只读快照 + 订阅。 */
(function () {
  'use strict';

  const state = {
    config: null,
    ports: [],
    conn: { state: 'closed', port: null, error: null },
    stats: { rx_bytes: 0, tx_bytes: 0, dropped_chunks: 0, dropped_bytes: 0, overrun: 0 },
    diagnostics: null,
    version: '',
    /** G3：诊断面板「最近事件」（新→旧，最多 50；{ts,text,kind}）。 */
    events: [],
    /** G4：活动循环任务（来自 loop_start 返回/loop://tick 事件）。 */
    loops: [],
    /** G4：当前/最近文件发送进度（file://progress 事件 + 发送前元数据）。 */
    fileSend: null,
    /** G5：自动重连状态快照（reconnect.js 状态机通过 setReconnect 同步）。 */
    reconnect: null,
    /** G7：接收原始字节自动保存运行态（autosave://status 事件/autosave_status）。 */
    autosave: { active: false, path: '', name: '', bytes: 0, file_bytes: 0, segments: 0, error: null },
  };

  const listeners = new Set();

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function emit(kind, payload) {
    for (const fn of listeners) {
      try {
        fn(kind, payload, state);
      } catch (err) {
        console.error('[store] listener error:', err);
      }
    }
  }

  window.Comet = window.Comet || {};
  window.Comet.store = {
    /** 只读访问：state.config / state.ports / state.conn / state.stats … */
    state,
    subscribe,
    setConfig(config) {
      state.config = config;
      emit('config', config);
    },
    setPorts(ports) {
      state.ports = ports;
      emit('ports', ports);
    },
    setConn(patch) {
      state.conn = Object.assign({}, state.conn, patch);
      emit('conn', state.conn);
    },
    setStats(stats) {
      if (stats) state.stats = stats;
      emit('stats', state.stats);
    },
    setDiagnostics(diag) {
      state.diagnostics = diag;
      state.version = (diag && diag.version) || state.version;
      emit('diagnostics', diag);
    },
    /** 追加最近事件（诊断面板/错误详情/状态栏共用）；自动带时间戳并保留最近 50 条。 */
    addEvent(text, kind) {
      const item = { ts: Date.now(), text: String(text == null ? '' : text), kind: kind || 'info' };
      state.events.unshift(item);
      if (state.events.length > 50) state.events.length = 50;
      emit('events', item);
    },
    setLoops(loops) {
      state.loops = Array.isArray(loops) ? loops.slice() : [];
      emit('loops', state.loops);
    },
    /** 新增/更新/移除一个循环任务（active=false、done=true 或 canceled 时移除）。 */
    upsertLoop(task) {
      if (!task || task.id == null) return;
      const id = String(task.id);
      const idx = state.loops.findIndex((t) => String(t.id) === id);
      if (task.active === false) {
        if (idx >= 0) state.loops.splice(idx, 1);
      } else if (idx >= 0) {
        state.loops[idx] = Object.assign({}, state.loops[idx], task);
      } else {
        state.loops.push(Object.assign({ active: true }, task));
      }
      emit('loops', state.loops);
    },
    removeLoop(id) {
      const key = String(id);
      const next = state.loops.filter((t) => String(t.id) !== key);
      if (next.length !== state.loops.length) {
        state.loops = next;
        emit('loops', state.loops);
      }
    },
    setFileSend(file) {
      state.fileSend = file ? Object.assign({}, file) : null;
      emit('file', state.fileSend);
    },
    setReconnect(rc) {
      state.reconnect = rc ? Object.assign({}, rc) : null;
      emit('reconnect', state.reconnect);
    },
    setAutosave(snap) {
      const base = { active: false, path: '', name: '', bytes: 0, file_bytes: 0, segments: 0, error: null };
      state.autosave = snap ? Object.assign(base, snap) : base;
      emit('autosave', state.autosave);
    },
  };
})();
