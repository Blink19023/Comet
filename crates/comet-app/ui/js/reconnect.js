/* reconnect：G5 自动重连状态机（纯逻辑 + 依赖注入，可 Node 单测）。
 *
 * 状态：idle → waiting(每 interval 尝试) → attempting → waiting | idle(success) | exhausted(达到 max)
 * 取消：cancel() 随时停止（按钮 / 手动打开 / 取消勾选 / 参数变更）。
 * 真实打开动作与文案由 main.js 通过 deps 注入：
 *   init({ getConfig, tryOpen(params)->Promise<boolean|{ok,error}>, onState, onEvent, setTimeout, clearTimeout, now })
 *   create(deps) 返回独立实例（测试用）。
 */
(function (root) {
  'use strict';

  function createReconnect(deps) {
    const d = deps || {};
    const setT = typeof d.setTimeout === 'function' ? d.setTimeout : (fn, ms) => setTimeout(fn, ms);
    const clearT = typeof d.clearTimeout === 'function' ? d.clearTimeout : (id) => clearTimeout(id);
    const nowFn = typeof d.now === 'function' ? d.now : () => Date.now();

    let timer = null;
    let token = 0;
    let params = null;
    let st = {
      status: 'idle',
      attempt: 0,
      max: 10,
      interval_ms: 1000,
      port: '',
      next_at: 0,
      last_result: '',
      last_error: null,
    };

    function snap() {
      return Object.assign({}, st);
    }

    function emit() {
      if (typeof d.onState === 'function') {
        try { d.onState(snap()); } catch (_) { /* ignore */ }
      }
    }

    function fire(ev, extra) {
      if (typeof d.onEvent === 'function') {
        try { d.onEvent(ev, snap(), extra); } catch (_) { /* ignore */ }
      }
    }

    function clearTimer() {
      if (timer != null) {
        try { clearT(timer); } catch (_) { /* ignore */ }
        timer = null;
      }
    }

    function readConfig() {
      let cfg = {};
      if (typeof d.getConfig === 'function') {
        try { cfg = d.getConfig() || {}; } catch (_) { cfg = {}; }
      }
      const s = (cfg && cfg.serial) || {};
      let max = Math.round(Number(s.reconnect_max_attempts));
      if (!isFinite(max) || max < 1) max = 10;
      max = Math.min(max, 1000);
      let interval = Math.round(Number(s.reconnect_interval_ms));
      if (!isFinite(interval) || interval < 100) interval = 1000;
      interval = Math.min(interval, 60000);
      return { max: max, interval: interval };
    }

    function isActive() {
      return st.status === 'waiting' || st.status === 'attempting';
    }

    function schedule(my) {
      clearTimer();
      timer = setT(function () {
        timer = null;
        if (my !== token) return;
        attempt(my);
      }, st.interval_ms);
    }

    async function attempt(my) {
      if (my !== token || st.status !== 'waiting') return;
      st.attempt += 1;
      st.status = 'attempting';
      st.next_at = 0;
      emit();
      let ok = false;
      let err = null;
      try {
        const res = await d.tryOpen(params);
        ok = res === true || (res && res.ok === true);
        if (res && res.error) err = res.error;
      } catch (e) {
        ok = false;
        err = e;
      }
      if (my !== token) return;
      if (ok) {
        st.status = 'idle';
        st.attempt = 0;
        st.next_at = 0;
        st.last_result = 'success';
        st.last_error = null;
        emit();
        fire('success');
        return;
      }
      const errCode = (err && (err.code || err.context)) || (err ? String(err) : 'open_failed');
      st.last_error = String(errCode);
      if (st.attempt >= st.max) {
        st.status = 'exhausted';
        st.next_at = 0;
        st.last_result = 'exhausted';
        emit();
        fire('exhausted', st.last_error);
        return;
      }
      st.status = 'waiting';
      st.next_at = nowFn() + st.interval_ms;
      emit();
      fire('attemptFailed', st.last_error);
      schedule(my);
    }

    function start(nextParams) {
      if (isActive()) return false;
      clearTimer();
      token += 1;
      const my = token;
      const cfgVals = readConfig();
      params = nextParams ? Object.assign({}, nextParams) : null;
      st.max = cfgVals.max;
      st.interval_ms = cfgVals.interval;
      st.port = (params && params.port) || '';
      st.attempt = 0;
      st.last_error = null;
      st.last_result = '';
      st.status = 'waiting';
      st.next_at = nowFn() + st.interval_ms;
      emit();
      fire('start');
      schedule(my);
      return true;
    }

    function cancel(reason) {
      if (!isActive()) return false;
      token += 1;
      clearTimer();
      st.status = 'idle';
      st.attempt = 0;
      st.next_at = 0;
      st.last_result = 'cancelled';
      emit();
      fire('cancelled', reason || 'user');
      return true;
    }

    function reset() {
      if (isActive()) {
        token += 1;
        clearTimer();
      }
      st = {
        status: 'idle',
        attempt: 0,
        max: st.max,
        interval_ms: st.interval_ms,
        port: '',
        next_at: 0,
        last_result: '',
        last_error: null,
      };
      params = null;
      emit();
    }

    return {
      start: start,
      cancel: cancel,
      reset: reset,
      state: snap,
      isActive: isActive,
    };
  }

  const C = root.Comet = root.Comet || {};
  let current = createReconnect({});

  C.reconnect = {
    create: createReconnect,
    init: function (deps) {
      current = createReconnect(deps || {});
      return current;
    },
    start: function (params) { return current.start(params); },
    cancel: function (reason) { return current.cancel(reason); },
    reset: function () { current.reset(); },
    state: function () { return current.state(); },
    isActive: function () { return current.isActive(); },
  };
})(typeof window !== 'undefined' ? window : globalThis);
