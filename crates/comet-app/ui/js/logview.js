/* 接收日志视图（G2）：条目存储（10MB 环形驱逐）+ 行扁平化 + 固定行高 20px 虚拟列表
 * + 跟随/暂停胶囊 + 逐行/逐包时间戳 + HEX 按需序列化 + TXT/BIN 导出。
 *
 * 行模型：1 显示行 = 20px 固定高。
 *  - 文本模式：按 \n 切逻辑行，再按可视列宽（CJK=2 列）折行；
 *  - HEX 模式：按每行字节数切分（按需序列化可视行，不为全部数据生成字符串）；
 *  - 时间戳仅画在条目首行（按行模式=每行一条目→每行都有时间戳；固定窗口=每包一条目→包首行有时间戳）；
 *  - 固定窗口条目：续行时间戳列留空、包内每行保留 RX 徽标；按用户要求（2026-12-18）
 *    打开「分包」不加任何额外视觉效果（与普通行完全同样的行样式，无竖线/底色/缩进/间隔）。
 *  - 行内列序（DOM / 视觉 / 导出文本一致，用户要求 2026-12-18 修订 4）：
 *    [方向徽标 dir（最左）] → [时间戳 ts] → [正文 msg]；空徽标/空时间戳仍占列宽保持对齐。
 *
 * 虚拟化：只渲染可视区 ± OVERSCAN 行，行节点进池复用；新数据由 rAF 合帧；spacer 撑总高。
 */
(function () {
  'use strict';
  const C = (window.Comet = window.Comet || {});
  const F = C.format;
  const P = C.packet;

  const ROW_H = 20;
  const OVERSCAN = 12;
  const PAD_TOP = 6; // 与 CSS .log-scroll padding-top 一致
  const PAD_L = 12; // 与 CSS .log-scroll padding-left 一致
  const PAD_R = 12;
  const DIR_W = 26 + 8; // .dir 宽 26（最左列）+ gap 8
  const GAP = 8; // .log-row gap
  const ROW_PAD = 4; // .log-row 左右 padding 2+2
  const SAFETY = 8;
  const EMPTY_HINT_TS = 0;
  const DEFAULT_BUFFER_BYTES = 256 * 1024;
  const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
  // 显示行内存上限：原始字节上限（10/50/100MB）按行数放大后，每行对象+字符串开销可达数百字节；
  // 显示层按行数单独限量，旧行从日志视图驱逐，避免小行高速流把 WebView 渲染进程推到 GB 级。
  const DISPLAY_MAX_ROWS = 20000;

  function clamp(n, lo, hi) {
    return n < lo ? lo : n > hi ? hi : n;
  }

  function perfNow() {
    return typeof performance !== 'undefined' ? performance.now() : Date.now();
  }

  class LogView {
    /**
     * @param {object} opts
     *   el            滚动容器（.log-scroll）
     *   spacerEl      撑高元素
     *   layerEl       行层（绝对定位，承载行节点）
     *   emptyEl       空态提示
     *   capsuleEl     暂停胶囊容器
     *   newCountEl    胶囊内新数据计数
     *   jumpEl        胶囊内“跳到最新”
     *   onState(info) 跟随/暂停/缓冲/行数等状态变化回调
     *   onEvict(info) 缓冲驱逐提示回调
     */
    constructor(opts) {
      this.opts = opts;
      this.el = opts.el;
      this.spacer = opts.spacerEl;
      this.layer = opts.layerEl;
      this.emptyEl = opts.emptyEl;
      this.capsuleEl = opts.capsuleEl;
      this.newCountEl = opts.newCountEl;
      this.jumpEl = opts.jumpEl || null;

      this.settings = {
        timestamp: true,
        split: 'line',
        windowMs: 20,
        hexMode: false,
        encoding: 'utf-8',
        timestampFormat: 'hms.ms',
        autoWrap: true,
        autoScroll: true,
        showTx: true,
        bufferMaxBytes: DEFAULT_BUFFER_BYTES,
      };

      this.entries = [];
      // 行不逐个常驻：entries 里只记录每条的起始绝对行号和行数，渲染/导出时按需生成行；
      // _rowBase 为当前首条目的绝对行号（前端驱逐时递增）。
      this._totalRows = 0;
      this._rowBase = 0;
      this._nextRowAbs = 0;
      this._rowCacheEntry = null;
      this._rowCacheRows = null;
      this.totalRxBytes = 0;
      // 原始 RX 字节环形缓冲（与显示条目解耦）：BIN 导出/缓冲上限按此口径，逐字节保真
      this.rawChunks = [];
      this.rawBytes = 0;
      this.evictedBytes = 0;
      this.seq = 0;

      this.assembler = new P.Assembler();
      this.lastMonoUs = 0;
      this.lastChunkPerf = perfNow();

      this.pool = [];
      this.renderedFirst = -1;
      this.renderedLast = -1;
      this._pinnedKey = '';
      this.dirty = true;
      this.follow = true;
      this.userPaused = false;
      this.newCount = 0;
      this._inRender = false;
      this._ignoreScrollUntil = 0;
      this._rafId = 0;
      this._evictNotifiedAt = 0;

      this.charPx = 7.55;
      this.cols = 80;
      this.hexPerRow = 24;
      this.maxRowWidth = 0;
      // G3：字体/字号可配（默认 14px → 行高 20px，与固定行高基线一致）
      this.fontSize = 14;
      this.fontFamily = 'mono';
      this.rowH = ROW_H;
      this._rowVersion = 0;
      this._renderedVersion = -1;
      this._tailEntry = null; // 当前可原地替换的尾条目（按行模式的未定稿残行快照）

      this._measureChar();
      this._bind();
      this.applyCssVars();
      this._computeLayout();
    }

    // ---- 初始化/绑定 ------------------------------------------------------

    _measureChar() {
      try {
        const cv = document.createElement('canvas');
        const ctx = cv.getContext('2d');
        ctx.font = this.fontSize + 'px ' + this._fontStack();
        const w = ctx.measureText('0000000000').width / 10;
        if (w > 4 && w < 20) this.charPx = w;
      } catch (e) {
        /* 使用默认值 */
      }
    }

    _fontStack() {
      switch (this.fontFamily) {
        case 'consolas':
          return 'Consolas, "Cascadia Mono", "Microsoft YaHei", monospace';
        case 'yahei':
          return '"Microsoft YaHei", "Cascadia Mono", Consolas, monospace';
        case 'simsun':
          return 'SimSun, "Microsoft YaHei", "Cascadia Mono", Consolas, monospace';
        case 'mono':
        default:
          return '"Cascadia Mono", Consolas, "Microsoft YaHei", monospace';
      }
    }

    _bind() {
      this._onScroll = () => this._handleScroll();
      this.el.addEventListener('scroll', this._onScroll, { passive: true });

      this._onWheel = null;

      // 尺寸变化：重算列宽/折行（行数可能变化）
      if (typeof ResizeObserver !== 'undefined') {
        let lastW = 0;
        let timer = 0;
        this._ro = new ResizeObserver(() => {
          const w = this.el.clientWidth;
          if (Math.abs(w - lastW) < 2) return;
          lastW = w;
          clearTimeout(timer);
          timer = setTimeout(() => this._handleResize(), 120);
        });
        this._ro.observe(this.el);
      }
      if (this.jumpEl) {
        this.jumpEl.addEventListener('click', (e) => {
          e.preventDefault();
          this.jumpToLatest();
        });
      }
      // 防止滚轮把“跟随”误判为暂停：滚轮向上时由 scroll 事件自然触发暂停
    }

    applyCssVars() {
      const tsW = this.settings.timestamp ? F.tsColumnWidth(this.settings.timestampFormat) : 86;
      this.tsW = tsW;
      this.el.style.setProperty('--ts-w', tsW + 'px');
      this.el.style.setProperty('--fs-log', this.fontSize + 'px');
      this.el.style.setProperty('--row-h', this.rowH + 'px');
      this.el.style.fontFamily = this._fontStack();
      this.el.classList.toggle('no-ts', !this.settings.timestamp);
      this.el.classList.toggle('wrap-off', !this.settings.autoWrap);
      this.el.classList.toggle('hex-mode', !!this.settings.hexMode);
    }

    /** G3 设置-字体：日志字体族/字号即时生效（行高随字号 20–35px）。 */
    setAppearance(opts) {
      const o = opts || {};
      const fam = ['mono', 'consolas', 'yahei', 'simsun'].includes(o.fontFamily) ? o.fontFamily : this.fontFamily;
      let size = Number(o.fontSize);
      if (!isFinite(size) || size <= 0) size = this.fontSize;
      size = Math.min(24, Math.max(10, Math.round(size * 2) / 2));
      const rowH = Math.max(20, Math.round(size * 1.43));
      if (fam === this.fontFamily && size === this.fontSize && rowH === this.rowH) return;
      this.fontFamily = fam;
      this.fontSize = size;
      this.rowH = rowH;
      this._measureChar();
      this.applyCssVars();
      this._computeLayout();
      this.rebuildRows();
      this.dirty = true;
      this.render(true);
      this.emitState();
    }

    // ---- 尺寸/列宽 --------------------------------------------------------

    _contentWidth() {
      const w = this.el.clientWidth - PAD_L - PAD_R;
      return Math.max(120, w);
    }

    _computeLayout() {
      const contentW = this._contentWidth();
      const tsW = this.settings.timestamp ? this.tsW : 0;
      const msgW = contentW - tsW - DIR_W - GAP - ROW_PAD - SAFETY;
      this.cols = Math.max(8, Math.floor(msgW / this.charPx));
      // HEX 每行字节数：每字节 "XX " 占 3 列（末字节无尾空格）
      this.hexPerRow = Math.max(4, Math.floor((this.cols + 1) / 3));
    }

    // ---- 配置 -------------------------------------------------------------

    /** 应用接收设置（与 config.receive 对齐）。变更时先 flush 旧模式再重算行。 */
    configure(patch) {
      const prev = this.settings;
      const prevMode = this.effectiveMode();
      const next = Object.assign({}, prev, patch || {});
      // 归一化
      next.windowMs = clamp(Math.floor(Number(next.windowMs) || 20), 1, 65535);
      next.encoding = F.normalizeEncoding(next.encoding);
      next.timestampFormat = F.TS_FORMATS.includes(next.timestampFormat) ? next.timestampFormat : 'hms.ms';
      if (next.split !== 'window' && next.split !== 'line') next.split = 'line';
      next.bufferMaxBytes = Math.min(
        MAX_BUFFER_BYTES,
        Math.max(4096, Number(next.bufferMaxBytes) || DEFAULT_BUFFER_BYTES)
      );
      next.timestamp = !!next.timestamp;
      next.hexMode = !!next.hexMode;
      next.autoWrap = !!next.autoWrap;
      next.autoScroll = !!next.autoScroll;
      next.showTx = next.showTx !== false;

      this.settings = next;
      const nextMode = this.effectiveMode();
      const modeKindChanged = prevMode !== nextMode;
      const windowChanged = prev.windowMs !== next.windowMs;
      const txVisChanged = prev.showTx !== next.showTx;
      const rowLayoutChanged =
        prev.timestamp !== next.timestamp ||
        prev.hexMode !== next.hexMode ||
        prev.encoding !== next.encoding ||
        prev.timestampFormat !== next.timestampFormat ||
        prev.autoWrap !== next.autoWrap;

      if (modeKindChanged || windowChanged) {
        // 先按旧模式 flush，再用新配置重建
        this.flushPending();
        this.assembler.configure(nextMode, next.windowMs);
      }
      if (modeKindChanged || rowLayoutChanged) {
        this.applyCssVars();
        this._computeLayout();
      }
      if (modeKindChanged || rowLayoutChanged || txVisChanged) {
        this.rebuildRows();
        this.dirty = true;
        this.render(true);
      }
      if (prev.autoScroll !== next.autoScroll) {
        if (next.autoScroll) this.jumpToLatest();
        else this.pause();
      }
      this.emitState();
    }

    effectiveMode() {
      const s = this.settings;
      return P.effectiveMode(s.timestamp, s.split);
    }

    _handleResize() {
      this._computeLayout();
      this.rebuildRows();
      this.dirty = true;
      this.render(true);
    }

    // ---- 数据入口 ---------------------------------------------------------

    _touchData() {
      this.lastChunkPerf = perfNow();
    }

    /** 收原始 chunk：{ mono_us, wall_us, raw: Uint8Array } */
    pushChunk(chunk) {
      if (!chunk || !chunk.raw || chunk.raw.length === 0) return;
      this.lastMonoUs = chunk.mono_us || 0;
      this._touchData();
      this._appendRawRx(chunk.raw);
      const out = [];
      this.assembler.push(chunk, out);
      if (out.length) this.appendEntries(out);
      else this.emitState();
    }

    /** 原始 RX 字节缓冲（10MB 上限，按整 chunk 丢最旧）；BIN 导出与缓冲 chip 用此口径 */
    _appendRawRx(bytes) {
      const max = this.settings.bufferMaxBytes;
      this.rawChunks.push(bytes);
      this.rawBytes += bytes.length;
      let evicted = 0;
      while (this.rawBytes > max && this.rawChunks.length > 0) {
        const c = this.rawChunks.shift();
        this.rawBytes -= c.length;
        evicted += c.length;
      }
      if (evicted > 0) {
        this.evictedBytes += evicted;
        const now = perfNow();
        if (now - this._evictNotifiedAt > 4000) {
          this._evictNotifiedAt = now;
          if (this.opts.onEvict) {
            this.opts.onEvict({ evictedBytes: this.evictedBytes, usedBytes: this.rawBytes });
          }
        }
      }
    }

    /** TX 回显：先闭合当前 RX 包，保持时间顺序；回显不参与缓冲上限统计 */
    pushTxEcho(chunk) {
      if (!chunk || !chunk.raw || chunk.raw.length === 0) return;
      this.flushPending();
      this.appendEntries([
        {
          kind: 'tx',
          raw: chunk.raw,
          wall_us: chunk.wall_us,
          mono_us: chunk.mono_us,
        },
      ]);
    }

    /** 事件/标记行（EVT、错误、会话标记）。opts: { marker?: boolean } */
    addEvent(text, kind, opts) {
      const o = opts || {};
      this.flushPending();
      this.appendEntries([
        {
          kind: kind === 'err' ? 'err' : 'evt',
          text: String(text || ''),
          wall_us: o.wall_us != null ? o.wall_us : Date.now() * 1000,
          mono_us: o.mono_us != null ? o.mono_us : this.lastMonoUs,
          marker: !!o.marker,
          noFlush: true,
        },
      ]);
    }

    /** 强制闭合当前未完成包/残行（模式切换、关闭会话、标记行前） */
    flushPending() {
      const out = [];
      this.assembler.flush(out);
      if (out.length) this.appendEntries(out);
      if (!this.assembler.pendingInfo()) this._tailEntry = null;
    }

    /**
     * 追加条目（原始形态），返回新增条目数。
     * 支持 tail 快照：`{tail:true, tailKey, final}` → 按 tailKey 原地替换尾条目（实时显示/定稿），
     * 不产生重复行；普通条目（window 包、标记行、TX 回显、完整行）直接追加。
     */
    appendEntries(rawEntries) {
      if (!rawEntries || !rawEntries.length) return 0;
      const rowsBefore = this._totalRows;
      let added = 0;
      for (const raw of rawEntries) {
        if (raw.tail && raw.tailKey != null) {
          added += this._applyTailRaw(raw);
        } else {
          this._applyPlainRaw(raw);
          added += 1;
        }
      }
      this._evictIfNeeded();
      if (!this.follow) {
        // 暂停时“N 条新数据”按新增显示行计（尾快照原地增长只计新增行）
        const deltaRows = this._totalRows - rowsBefore;
        if (deltaRows > 0) this.newCount += deltaRows;
      }
      this.dirty = true;
      this._scheduleFrame();
      this.emitState();
      return added;
    }

    _makeEntry(raw) {
      return {
        id: ++this.seq,
        kind: raw.kind || 'rx',
        raw: raw.raw || null,
        text: raw.text != null ? String(raw.text) : null,
        wall_us: Number(raw.wall_us) || 0,
        mono_us: Number(raw.mono_us) || 0,
        marker: !!raw.marker,
        rowCount: 0,
        bytes: raw.raw ? raw.raw.length : 0,
        tailKey: 0,
      };
    }

    _appendEntryRows(entry) {
      let rowCount;
      if (this.settings.autoWrap) {
        rowCount = this._countRows(entry);
      } else {
        const rows = this._buildRows(entry);
        rowCount = rows.length;
        this._bumpWidth(rows);
      }
      entry.rowCount = rowCount;
      entry._startRow = this._nextRowAbs;
      this._nextRowAbs += entry.rowCount;
      this._totalRows += entry.rowCount;
      this.entries.push(entry);
      if (entry.kind === 'rx' && entry.raw) this.totalRxBytes += entry.raw.length;
    }

    _applyPlainRaw(raw) {
      // 普通条目进来即关闭尾指针（尾条目内容此前已由 final 快照定稿）
      this._tailEntry = null;
      this._appendEntryRows(this._makeEntry(raw));
    }

    /** 处理尾快照：同 tailKey → 替换尾条目；否则新开一个尾条目。返回新增条目数。 */
    _applyTailRaw(raw) {
      const key = raw.tailKey;
      const tail = this._tailEntry;
      if (tail && tail.tailKey === key && this.entries[this.entries.length - 1] === tail) {
        this._replaceTailEntry(tail, raw);
        return 0;
      }
      // 新尾条目（旧尾指针作废）
      this._tailEntry = null;
      const entry = this._makeEntry(raw);
      entry.tailKey = key;
      this._appendEntryRows(entry);
      if (!raw.final) this._tailEntry = entry;
      return 1;
    }

    /** 尾条目就地替换（行总在 rows 末尾）：追加增长/换行定稿不产生重复行。 */
    _replaceTailEntry(entry, raw) {
      const oldRows = entry.rowCount;
      const oldBytes = entry.raw ? entry.raw.length : 0;
      entry.raw = raw.raw || null;
      entry.wall_us = Number(raw.wall_us) || 0;
      entry.mono_us = Number(raw.mono_us) || 0;
      entry.bytes = entry.raw ? entry.raw.length : 0;
      if (this.settings.autoWrap) {
        entry.rowCount = this._countRows(entry);
      } else {
        const rows = this._buildRows(entry);
        entry.rowCount = rows.length;
        this._bumpWidth(rows);
      }
      const delta = entry.rowCount - oldRows;
      if (delta !== 0) {
        this._nextRowAbs += delta;
        this._totalRows += delta;
      }
      if (this._rowCacheEntry === entry) {
        this._rowCacheEntry = null;
        this._rowCacheRows = null;
      }
      if (entry.kind === 'rx' && entry.raw) this.totalRxBytes += entry.raw.length - oldBytes;
      if (raw.final) {
        entry.tailKey = 0;
        this._tailEntry = null;
      }
      this._rowVersion += 1;
      this.dirty = true;
    }

    /** 按需取显示行：可见区通常只涉及少量条目，不再为全部历史行常驻对象/文本。 */
    _rowAt(rowIndex) {
      if (rowIndex < 0 || rowIndex >= this._totalRows) return null;
      const abs = rowIndex + this._rowBase;
      const entries = this.entries;
      let lo = 0;
      let hi = entries.length - 1;
      let found = null;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const e = entries[mid];
        const start = e._startRow || 0;
        if (abs < start) hi = mid - 1;
        else if (abs >= start + e.rowCount) lo = mid + 1;
        else { found = e; break; }
      }
      if (!found) return null;
      let rows = this._rowCacheRows;
      if (this._rowCacheEntry !== found || !rows) {
        rows = this._buildRows(found);
        this._rowCacheEntry = found;
        this._rowCacheRows = rows;
      }
      const off = abs - (found._startRow || 0);
      return rows[off] || null;
    }

    // ---- 行构建 -----------------------------------------------------------

    _isByteEntry(entry) {
      return (entry.kind === 'rx' || entry.kind === 'tx') && !!entry.raw;
    }

    /**
     * 仅计算显示行数，不创建行对象/折行文本数组。
     * 行数语义必须与 _buildRows 保持一致：HEX 按字节行；文本按 \n 切分、行尾 CR 剥离、
     * autoWrap 时按可视列宽（CJK=2）折行，空行仍占 1 行。
     */
    _countRows(entry) {
      const s = this.settings;
      if (entry.kind === 'tx' && s.showTx === false) return 0;
      const isByte = this._isByteEntry(entry);
      const hex = s.hexMode && isByte;
      if (hex) {
        const n = entry.raw ? entry.raw.length : 0;
        return Math.max(1, Math.ceil(n / this.hexPerRow));
      }
      if (isByte) {
        const raw = entry.raw || new Uint8Array(0);
        let lf = 0;
        let tabs = 0;
        for (let i = 0; i < raw.length; i += 1) {
          const b = raw[i];
          if (b === 10) lf += 1;
          else if (b === 9) tabs += 1;
        }
        const countLogicalLines = () => {
          if (lf === 0) return 1;
          let lines = lf + 1;
          if (raw.length > 0 && raw[raw.length - 1] === 10) lines -= 1;
          return Math.max(1, lines);
        };
        if (!s.autoWrap) return countLogicalLines();
        // 字节长度（含 tab 展开增量）不超过列宽时，显示列宽必然不超过列宽（多字节字符宽度 ≤ 字节数），
        // 无需解码/折行即可确定每逻辑行 1 行，避免高速短行流产生大量临时字符串。
        if (raw.length + tabs * 3 <= this.cols) return countLogicalLines();
        let text = F.decodeBytes(raw, s.encoding);
        if (text.indexOf('\t') >= 0) text = text.replace(/\t/g, '    ');
        return this._countWrappedRows(text);
      }
      let text = entry.text != null ? entry.text : '';
      if (text.indexOf('\t') >= 0) text = text.replace(/\t/g, '    ');
      if (!s.autoWrap) {
        if (text.indexOf('\n') < 0) return 1;
        let lines = 1;
        for (let i = 0; i < text.length; i += 1) {
          if (text.charCodeAt(i) === 10) lines += 1;
        }
        if (text.endsWith('\n')) lines -= 1;
        return Math.max(1, lines);
      }
      return this._countWrappedRows(text);
    }

    /** 统计已解码文本在 autoWrap 下占用的显示行数（与 F.wrapText + split 语义一致）。 */
    _countWrappedRows(text) {
      const limit = Math.max(1, this.cols | 0);
      const len = text.length;
      let total = 0;
      let lineRows = 1;
      let w = 0;
      let has = false;
      for (let i = 0; i < len;) {
        const cp = text.codePointAt(i);
        const step = cp > 0xffff ? 2 : 1;
        if (cp === 10) {
          total += lineRows;
          lineRows = 1;
          w = 0;
          has = false;
          i += step;
          continue;
        }
        if (cp === 13 && (i + step >= len || text.charCodeAt(i + step) === 10)) {
          i += step;
          continue;
        }
        const cw = F.isWideChar && F.isWideChar(cp) ? 2 : 1;
        if (w + cw > limit && has) {
          lineRows += 1;
          w = 0;
          has = false;
        }
        w += cw;
        has = true;
        i += step;
      }
      if (!text.endsWith('\n')) total += lineRows;
      return Math.max(1, total);
    }

    _buildRows(entry) {
      const s = this.settings;
      // 发送回显过滤：关闭时日志仅显示 RX / EVT，TX 条目仍保留在 entries 中，重新勾选可恢复显示
      if (entry.kind === 'tx' && s.showTx === false) return [];
      // isPkt 只决定内容语义（包首行时间戳、包内每行 RX 徽标），不再对应任何额外视觉样式
      const isPkt = s.timestamp && s.split === 'window' && entry.kind === 'rx';
      const hex = s.hexMode && this._isByteEntry(entry);
      const rows = [];

      if (hex) {
        const raw = entry.raw;
        const per = this.hexPerRow;
        const n = raw.length;
        const count = Math.max(1, Math.ceil(n / per));
        for (let r = 0; r < count; r += 1) {
          const b0 = r * per;
          const b1 = Math.min(n, b0 + per);
          rows.push({
            entry,
            kind: entry.kind,
            hex: true,
            b0,
            b1,
            text: null,
            first: r === 0,
            last: r === count - 1,
            // HEX 每个字节行都标 RX（行即字节组）；时间戳仍只在条目首行
            badge: true,
            marker: false,
            wall_us: entry.wall_us,
            mono_us: entry.mono_us,
          });
        }
        return rows;
      }

      // 文本：解码（按条目独立解码）
      let text;
      if (this._isByteEntry(entry)) text = F.decodeBytes(entry.raw, s.encoding);
      else text = entry.text != null ? entry.text : '';
      text = text.replace(/\t/g, '    ');

      let lines;
      if (text.indexOf('\n') >= 0) {
        lines = text.split('\n');
        if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
        for (let i = 0; i < lines.length; i += 1) {
          if (lines[i].endsWith('\r')) lines[i] = lines[i].slice(0, -1);
        }
      } else {
        lines = [text.endsWith('\r') ? text.slice(0, -1) : text];
      }

      const wrap = s.autoWrap;
      const cols = this.cols;
      const marker = entry.marker || entry.kind === 'evt';
      for (let li = 0; li < lines.length; li += 1) {
        const pieces = wrap ? F.wrapText(lines[li], cols) : [lines[li]];
        for (let pi = 0; pi < pieces.length; pi += 1) {
          rows.push({
            entry,
            kind: entry.kind,
            hex: false,
            text: pieces[pi],
            first: rows.length === 0,
            last: false,
            // RX 徽标：固定窗口包内每行都有；普通文本每个逻辑行首行有、折行续行不重复
            badge: isPkt ? true : pi === 0,
            marker,
            wall_us: entry.wall_us,
            mono_us: entry.mono_us,
          });
        }
      }
      if (rows.length === 0) {
        rows.push({
          entry,
          kind: entry.kind,
          hex: false,
          text: '',
          first: true,
          last: true,
          badge: true,
          marker,
          wall_us: entry.wall_us,
          mono_us: entry.mono_us,
        });
      }
      rows[rows.length - 1].last = true;
      return rows;
    }

    rebuildRows() {
      this._totalRows = 0;
      this._rowBase = 0;
      this._nextRowAbs = 0;
      this.maxRowWidth = 0;
      this._rowCacheEntry = null;
      this._rowCacheRows = null;
      for (const e of this.entries) {
        if (this.settings.autoWrap) {
          e.rowCount = this._countRows(e);
        } else {
          const rows = this._buildRows(e);
          e.rowCount = rows.length;
          this._bumpWidth(rows);
        }
        e._startRow = this._nextRowAbs;
        this._nextRowAbs += e.rowCount;
        this._totalRows += e.rowCount;
      }
      this.renderedFirst = -1;
      this.renderedLast = -1;
      this._rowVersion += 1;
    }

    _trackMaxWidthAll() {
      if (this.settings.autoWrap) {
        this.maxRowWidth = 0;
        return;
      }
      this.maxRowWidth = 0;
      for (const e of this.entries) {
        this._bumpWidth(this._buildRows(e));
      }
    }

    /** 不换行模式：增量更新最大行宽（新行/尾快照增长时调用） */
    _bumpWidth(rows) {
      if (!rows || !rows.length) return;
      let m = this.maxRowWidth;
      for (const r of rows) {
        const w = this._rowWidth(r);
        if (w > m) m = w;
      }
      this.maxRowWidth = m;
    }

    _rowWidth(row) {
      const msg = this.rowText(row);
      return this.tsW + GAP + DIR_W + GAP + F.textCols(msg) * this.charPx + ROW_PAD + SAFETY;
    }

    rowText(row) {
      if (row.hex) return F.bytesToHex(row.entry.raw, row.b0, row.b1);
      return row.text;
    }

    // ---- 缓冲驱逐（10MB 上限，按整条丢最旧） -------------------------------

    _evictIfNeeded() {
      const max = this.settings.bufferMaxBytes;
      const overBytes = max > 0 && this.totalRxBytes > max;
      const overRows = this._totalRows > DISPLAY_MAX_ROWS;
      if (!overBytes && !overRows) return 0;
      let i = 0;
      let removeRows = 0;
      let removedTail = false;
      const tail = this._tailEntry;
      while (i < this.entries.length - 1 && ((max > 0 && this.totalRxBytes > max) || this._totalRows - removeRows > DISPLAY_MAX_ROWS)) {
        const e = this.entries[i];
        if (e.kind === 'rx' && e.raw) this.totalRxBytes -= e.raw.length;
        removeRows += e.rowCount;
        if (e === tail) removedTail = true;
        i += 1;
      }
      if (i === 0) return 0;
      this.entries.splice(0, i);
      this._rowBase += removeRows;
      this._totalRows -= removeRows;
      this._rowCacheEntry = null;
      this._rowCacheRows = null;
      for (let k = 0; k < this.pool.length; k += 1) {
        const n = this.pool[k];
        if (n._rowIndex >= removeRows) n._rowIndex -= removeRows;
        else if (n._rowIndex >= 0) {
          n._rowIndex = -1;
          n.style.display = 'none';
        }
      }
      if (removedTail) this._tailEntry = null;
      this.renderedFirst = -1;
      this.renderedLast = -1;
      if (!this.follow && this._totalRows > 0) {
        // 保持视口内容稳定：索引整体前移
        this._pendingTopAdjust = (this._pendingTopAdjust || 0) + removeRows * this.rowH;
      } else if (this.follow) {
        this._pendingTopAdjust = 0;
      }
      return removeRows;
    }

    // ---- 滚动/跟随 --------------------------------------------------------

    _nearBottom() {
      const el = this.el;
      return el.scrollTop + el.clientHeight >= el.scrollHeight - 6;
    }

    _handleScroll() {
      if (this._inRender) return;
      const now = perfNow();
      if (now < this._ignoreScrollUntil) return;
      const near = this._nearBottom();
      if (this.follow && !near) {
        // 用户主动上滚 → 暂停跟随，进入"已暂停滚动"状态
        this.follow = false;
        this.userPaused = true;
        this.newCount = 0;
        this._notifyFollow('scroll-up');
        this.emitState();
      } else if (!this.follow && this.userPaused && near && this.newCount >= 0) {
        // 用户滚回底部 → 恢复跟随
        this.follow = true;
        this.userPaused = false;
        this.newCount = 0;
        this._notifyFollow('scroll-bottom');
        this.emitState();
      }
      this.render(false);
    }

    jumpToLatest() {
      this.follow = true;
      this.userPaused = false;
      this.newCount = 0;
      this._pendingTopAdjust = 0;
      this.dirty = true;
      this.render(true);
      this._notifyFollow('jump');
      this.emitState();
    }

    pause() {
      this.follow = false;
      this.userPaused = true;
      this.newCount = 0;
      this._updateCapsule();
      this._notifyFollow('pause');
      this.emitState();
    }

    _notifyFollow(reason) {
      if (this.opts.onFollow) {
        try {
          this.opts.onFollow({ reason, follow: this.follow, userPaused: this.userPaused, newCount: this.newCount });
        } catch (e) {
          console.error(e);
        }
      }
    }

    togglePause() {
      if (this.follow) this.pause();
      else this.jumpToLatest();
    }

    setFollow(on) {
      if (on) this.jumpToLatest();
      else this.pause();
    }

    // ---- 渲染 -------------------------------------------------------------

    _scheduleFrame() {
      if (this._rafId) return;
      this._rafId = requestAnimationFrame(() => {
        this._rafId = 0;
        this._frame();
      });
    }

    start() {
      // G7：按需渲染（仅在 dirty 或固定窗口待闭合时调度 rAF）；空闲时停止循环，避免 WebView 持续合成/空转
      if (this._started) return;
      this._started = true;
      this._scheduleFrame();
    }

    _frame() {
      const perf = perfNow();
      const pending = this.assembler.pendingInfo();
      const windowPending = !!(pending && pending.mode === 'window' && this.assembler.mode === 'window');
      // 定时闭合：仅固定窗口到期（按行模式不因空闲切分/不重新打戳；残行保持进行中直到换行/64KB/flush）
      if (windowPending) {
        const estNow = this.lastMonoUs + (perf - this.lastChunkPerf) * 1000;
        const out = [];
        this.assembler.tick(estNow, out);
        if (out.length) this.appendEntries(out);
      }
      if (this.dirty) {
        this.dirty = false;
        this.render(false);
      }
      this._updateCapsule();
      if (this.dirty || (this.assembler.mode === 'window' && this.assembler.pendingInfo())) {
        this._scheduleFrame();
      }
    }

    _updateCapsule() {
      const cap = this.capsuleEl;
      if (!cap) return;
      const show = !this.follow && (this.userPaused || this.newCount > 0);
      cap.classList.toggle('hidden', !show);
      if (show && this.newCountEl) this.newCountEl.textContent = String(this.newCount);
    }

    _rowNodeOf(node) {
      let n = node;
      if (n && n.nodeType !== 1) n = n.parentElement;
      while (n && n !== this.layer) {
        if (n.classList && n.classList.contains('log-row')) return n;
        n = n.parentElement;
      }
      return null;
    }

    /** 读取日志区内当前原生选区覆盖的行号范围（用于滚动时固定选中行，不被虚拟列表复用带走）。 */
    _selectionPins() {
      if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return null;
      let sel = null;
      try { sel = window.getSelection(); } catch (_) { return null; }
      if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
      const range = sel.getRangeAt(0);
      if (!range) return null;
      const a = this._rowNodeOf(range.startContainer);
      const b = this._rowNodeOf(range.endContainer);
      if (!a || !b) return null;
      const ai = a._rowIndex;
      const bi = b._rowIndex;
      if (!(ai >= 0) || !(bi >= 0)) return null;
      return { lo: Math.min(ai, bi), hi: Math.max(ai, bi) };
    }

    render(force) {
      if (this._inRender) return;
      this._inRender = true;
      try {
        const el = this.el;
        const total = this._totalRows;
        const contentW = this._contentWidth();
        this.spacer.style.height = total * this.rowH + 'px';
        this.spacer.style.width = this.settings.autoWrap
          ? '100%'
          : Math.max(contentW, this.maxRowWidth || 0) + 'px';

        if (this.emptyEl) this.emptyEl.classList.toggle('hidden', total > 0);

        if (!this.settings.autoWrap && force) {
          this._trackMaxWidthAll();
          this.spacer.style.width = Math.max(contentW, this.maxRowWidth || 0) + 'px';
        }

        if (total === 0) {
          for (const n of this.pool) {
            n.style.display = 'none';
            n._rowIndex = -1;
          }
          this.renderedFirst = -1;
          this.renderedLast = -1;
          this._pinnedKey = '';
          this._pendingTopAdjust = 0;
          this._updateCapsule();
          return;
        }

        // 跟随 / 驱逐后的滚动位置
        if (this.follow) {
          this._pendingTopAdjust = 0;
          el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
        } else if (this._pendingTopAdjust) {
          const adj = this._pendingTopAdjust;
          this._pendingTopAdjust = 0;
          this._ignoreScrollUntil = perfNow() + 120;
          el.scrollTop = Math.max(0, el.scrollTop - adj);
        }

        const st = el.scrollTop;
        const viewH = el.clientHeight;
        let first = Math.floor((st - PAD_TOP) / this.rowH) - OVERSCAN;
        if (first < 0) first = 0;
        let last = Math.ceil((st - PAD_TOP + viewH) / this.rowH) + OVERSCAN;
        if (last > total - 1) last = total - 1;
        const count = Math.max(0, last - first + 1);

        const selPins = this._selectionPins();
        const pinnedKey = selPins ? (selPins.lo + '-' + selPins.hi) : '';
        if (
          !force &&
          first === this.renderedFirst &&
          last === this.renderedLast &&
          pinnedKey === this._pinnedKey &&
          !this._rebuildPending &&
          this._renderedVersion === this._rowVersion
        ) {
          this._updateCapsule();
          return;
        }
        this._rebuildPending = false;
        this._pinnedKey = pinnedKey;

        this.layer.style.transform = 'translateY(' + first * this.rowH + 'px)';

        // 选区覆盖的行节点保持 DOM 节点/文本不变（只随滚动更新 top），其余节点复用填充可见行
        const pinnedByRow = new Map();
        if (selPins) {
          for (let i = 0; i < this.pool.length; i += 1) {
            const n = this.pool[i];
            const ri = n._rowIndex;
            if (ri >= selPins.lo && ri <= selPins.hi) pinnedByRow.set(ri, n);
          }
        }
        const pinnedSet = new Set();
        for (const n of pinnedByRow.values()) pinnedSet.add(n);
        const avail = [];
        for (let i = 0; i < this.layer.children.length; i += 1) {
          const n = this.layer.children[i];
          if (!pinnedSet.has(n)) avail.push(n);
        }
        const usedVisible = new Set();
        const visibleNodes = [];
        let availIdx = 0;
        for (let idx = first; idx <= last; idx += 1) {
          let node = pinnedByRow.get(idx) || null;
          if (!node) {
            node = avail[availIdx] || null;
            availIdx += 1;
            if (!node) {
              node = this._createRowNode();
              this.pool.push(node);
            }
            this._fillRow(node, this._rowAt(idx), idx);
          }
          node.style.top = ((idx - first) * this.rowH) + 'px';
          node.style.display = '';
          usedVisible.add(node);
          visibleNodes.push(node);
        }
        for (const entry of pinnedByRow) {
          const idx = entry[0];
          const node = entry[1];
          if (!usedVisible.has(node)) {
            node.style.top = ((idx - first) * this.rowH) + 'px';
            node.style.display = '';
            usedVisible.add(node);
          }
        }
        const hidden = [];
        for (let i = 0; i < this.pool.length; i += 1) {
          const n = this.pool[i];
          if (pinnedSet.has(n) || usedVisible.has(n)) continue;
          n.style.display = 'none';
          n._rowIndex = -1;
          hidden.push(n);
        }

        // 维持 DOM 顺序与行号一致（保证原生选区复制顺序）；选区节点绝不移动，只移动未选中的节点
        if (pinnedByRow.size > 0) {
          const pinnedList = Array.from(pinnedByRow.entries())
            .sort(function (a, b) { return a[0] - b[0]; })
            .map(function (x) { return x[1]; });
          const firstPin = pinnedList[0];
          const lastPin = pinnedList[pinnedList.length - 1];
          const loIdx = firstPin._rowIndex;
          const hiIdx = lastPin._rowIndex;
          const low = [];
          const high = [];
          for (let i = 0; i < visibleNodes.length; i += 1) {
            const n = visibleNodes[i];
            if (pinnedSet.has(n)) continue;
            if (n._rowIndex < loIdx) low.push(n);
            else if (n._rowIndex > hiIdx) high.push(n);
          }
          low.sort(function (a, b) { return a._rowIndex - b._rowIndex; });
          high.sort(function (a, b) { return a._rowIndex - b._rowIndex; });
          const marker = document.createComment('');
          this.layer.insertBefore(marker, lastPin.nextSibling);
          for (let i = 0; i < low.length; i += 1) this.layer.insertBefore(low[i], firstPin);
          for (let i = 0; i < high.length; i += 1) this.layer.insertBefore(high[i], marker);
          for (let i = 0; i < hidden.length; i += 1) this.layer.appendChild(hidden[i]);
          if (marker.parentNode) marker.parentNode.removeChild(marker);
        } else {
          const ordered = visibleNodes.concat(hidden);
          let same = this.layer.children.length === ordered.length;
          if (same) {
            for (let i = 0; i < ordered.length; i += 1) {
              if (this.layer.children[i] !== ordered[i]) { same = false; break; }
            }
          }
          if (!same) {
            for (let i = 0; i < ordered.length; i += 1) this.layer.appendChild(ordered[i]);
          }
        }

        this.renderedFirst = first;
        this.renderedLast = last;
        this._renderedVersion = this._rowVersion;
        this._updateCapsule();
      } finally {
        this._inRender = false;
      }
    }

    _createRowNode() {
      const d = document.createElement('div');
      d.className = 'log-row';
      d._rowIndex = -1;
      // 列序：dir(最左) → ts → msg（DOM 顺序同时决定原生选区/复制文本的先后）
      const dir = document.createElement('span');
      dir.className = 'dir';
      const ts = document.createElement('span');
      ts.className = 'ts';
      const msg = document.createElement('span');
      msg.className = 'msg';
      d.append(dir, ts, msg);
      this.layer.appendChild(d);
      return d;
    }

    _fillRow(node, row, rowIndex) {
      const s = this.settings;
      node._rowIndex = rowIndex;
      let cls = 'log-row ' + row.kind;
      if (row.marker) cls += ' marker';
      node.className = cls;

      const dir = node.children[0];
      const ts = node.children[1];
      const msg = node.children[2];

      ts.textContent =
        s.timestamp && row.first ? F.formatTimestamp(row.wall_us, row.mono_us, s.timestampFormat) : '';
      let tag = '';
      if (row.badge) {
        if (row.kind === 'tx') tag = 'TX';
        else if (row.kind === 'evt' || row.kind === 'err') tag = 'EVT';
        else tag = 'RX';
      }
      dir.textContent = tag;
      dir.className = 'dir ' + row.kind + (tag ? '' : ' empty');

      msg.textContent = this.rowText(row);
      msg.className =
        'msg' +
        (row.hex ? ' hex' : '') +
        (row.kind === 'tx' ? ' tx' : '') +
        (row.kind === 'err' ? ' err' : '') +
        (row.marker ? ' marker' : '');
    }

    // ---- 清空/导出/复制 ---------------------------------------------------

    clear() {
      this.assembler.flush([], { discard: true });
      try {
        if (typeof window !== 'undefined' && window.getSelection) {
          const sel = window.getSelection();
          if (sel && sel.rangeCount && this.el.contains(sel.anchorNode)) sel.removeAllRanges();
        }
      } catch (_) { /* ignore */ }
      this.entries = [];
      this._totalRows = 0;
      this._rowBase = 0;
      this._nextRowAbs = 0;
      this._rowCacheEntry = null;
      this._rowCacheRows = null;
      this._pinnedKey = '';
      this._tailEntry = null;
      this.totalRxBytes = 0;
      this.rawChunks = [];
      this.rawBytes = 0;
      this.evictedBytes = 0;
      this.newCount = 0;
      this.maxRowWidth = 0;
      this.renderedFirst = -1;
      this.renderedLast = -1;
      this._rowVersion += 1;
      for (const n of this.pool) n.style.display = 'none';
      this._pendingTopAdjust = 0;
      this.dirty = true;
      this.render(true);
      this.emitState();
    }

    /** 当前显示格式文本（TXT 导出/复制全部） */
    buildText(opts) {
      const o = opts || {};
      const includeTs = o.includeTs != null ? !!o.includeTs : true;
      const s = this.settings;
      const parts = [];
      const appendRow = (row) => {
        let line = '';
        // 与显示顺序一致：徽标（最左）→ 时间戳 → 正文
        if (row.badge) {
          line += (row.kind === 'tx' ? 'TX' : row.kind === 'evt' || row.kind === 'err' ? 'EVT' : 'RX') + ' ';
        }
        if (includeTs && s.timestamp && row.first) {
          line += F.formatTimestamp(row.wall_us, row.mono_us, s.timestampFormat) + ' ';
        }
        line += this.rowText(row);
        parts.push(line);
      };
      for (const entry of this.entries) {
        for (const row of this._buildRows(entry)) appendRow(row);
      }
      return parts.join('\n') + (parts.length ? '\n' : '');
    }

    visibleText() {
      const s = this.settings;
      const parts = [];
      const a = Math.max(0, this.renderedFirst);
      const b = Math.min(this._totalRows - 1, this.renderedLast);
      for (let i = a; i <= b; i += 1) {
        const row = this._rowAt(i);
        if (!row) continue;
        let line = '';
        // 与显示顺序一致：徽标（最左）→ 时间戳 → 正文
        if (row.badge) {
          line += (row.kind === 'tx' ? 'TX' : row.kind === 'evt' || row.kind === 'err' ? 'EVT' : 'RX') + ' ';
        }
        if (s.timestamp && row.first) {
          line += F.formatTimestamp(row.wall_us, row.mono_us, s.timestampFormat) + ' ';
        }
        line += this.rowText(row);
        parts.push(line);
      }
      return parts.join('\n') + (parts.length ? '\n' : '');
    }

    /** 原始字节（仅 RX，按到达顺序） */
    buildBin() {
      const total = this.rawBytes;
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of this.rawChunks) {
        out.set(c, off);
        off += c.length;
      }
      return out;
    }

    // ---- 状态 -------------------------------------------------------------

    getBufferInfo() {
      return {
        usedBytes: this.rawBytes,
        maxBytes: this.settings.bufferMaxBytes,
        evictedBytes: this.evictedBytes,
        entries: this.entries.length,
        rows: this._totalRows,
        domRows: this.pool.length,
        follow: this.follow,
        paused: this.userPaused,
        newCount: this.newCount,
      };
    }

    emitState() {
      if (this.opts.onState) {
        try {
          this.opts.onState(this.getBufferInfo());
        } catch (e) {
          console.error(e);
        }
      }
    }
  }

  C.LogView = LogView;
  C.LOG_METRICS = { ROW_H, OVERSCAN, PAD_TOP };
})();
