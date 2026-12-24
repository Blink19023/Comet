/* 分包器（纯字节层，不依赖 DOM）：把带微秒时间戳的原始 chunk 组装为日志条目。
 *
 * 模式（由「分包」开关决定；「时间戳」只是显示开关，不再改变组装方式）：
 *   line   : 按 \n / \r\n 切行，每行一条目；**不因空闲切分**（未收到换行就一直属于同一行）；
 *            整行时间戳 = 该行首字节时刻；残行空闲再久也不会重新打戳/另起一行。
 *   window : 固定窗口（勾选「分包」时），包首字节起 N ms 强制闭合；时间戳 = 包首字节时刻。
 *
 * 实时显示（尾快照）：每次 push 都输出 `tail:true, tailKey, final:false|true` 快照，显示层按
 * tailKey 原地替换尾条目 → 未换行的残行/慢速字符流即时显示并随数据到达原地增长；行尾 `\n`
 * 到达时用同 tailKey 的 `final:true` 条目替换（不重复、不强制换行）。
 *
 * 字节保真：
 *   - line 条目 raw **保留**行尾 `\n` / `\r\n`（文本渲染时去掉；HEX 显示必须保留 0x0A/0x0D，
 *     否则二进制里的 0x0A 会被当行分隔符吞掉）；
 *   - 单条目上限 64KB：只有**单行本身超过 64KB** 才会在 64KB 处分段（不丢字节）；
 *   - 一个 chunk 跨窗口时整体归入其首字节所在窗口（不再二次切分）。
 *
 * 条目形态：
 *   普通条目：{ kind:'rx', raw, wall_us, mono_us }
 *   尾快照  ：{ kind:'rx', raw, wall_us, mono_us, tail:true, tailKey, final:boolean }
 */
(function () {
  'use strict';
  const C = (window.Comet = window.Comet || {});

  const DEFAULT_MAX_ENTRY = 64 * 1024;
  const LF = 0x0a;
  const CR = 0x0d;

  function concat(parts, total) {
    if (parts.length === 0) return new Uint8Array(0);
    if (parts.length === 1) return parts[0];
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  }

  class Assembler {
    constructor(opts) {
      const o = opts || {};
      this.mode = 'line';
      this.windowMs = 20;
      this.maxEntryBytes = o.maxEntryBytes || DEFAULT_MAX_ENTRY;
      this.pending = null; // 当前未定稿缓冲：line 残行 / window 当前包
      this.lastDataMono = null;
      this.tailSeq = 0;
    }

    /** 切换模式/窗口。调用前应先 flush(旧模式) 或 discard。 */
    configure(mode, windowMs) {
      this.mode = mode === 'window' ? 'window' : 'line';
      const w = Number(windowMs);
      this.windowMs = Number.isFinite(w) && w >= 1 ? Math.min(65535, Math.floor(w)) : 20;
    }

    /**
     * 由界面开关推导组装模式：只有「时间戳开 + 勾选分包」才是固定窗口；
     * 其余（含时间戳关）一律按行——逐行记录各自首字节时间戳，仅显示列受时间戳开关控制，
     * 因此关闭时间戳期间收到的数据在重新打开时间戳后能按行显示真实时间。
     */
    effectiveMode(timestampOn, split, _hexMode) {
      return timestampOn && split === 'window' ? 'window' : 'line';
    }

    _newBuf(wall, mono) {
      return {
        parts: [],
        size: 0,
        firstWall: wall,
        firstMono: mono,
        lastMono: mono,
        key: ++this.tailSeq,
      };
    }

    /** 生成条目。tail=true 时带 tailKey/final 供显示层替换尾条目。 */
    _emit(buf, tail, final) {
      const entry = {
        kind: 'rx',
        raw: concat(buf.parts, buf.size),
        wall_us: buf.firstWall,
        mono_us: buf.firstMono,
      };
      if (tail) {
        entry.tail = true;
        entry.tailKey = buf.key;
        entry.final = !!final;
      }
      return entry;
    }

    push(chunk, out) {
      if (!chunk || !chunk.raw || chunk.raw.length === 0) return;
      this.lastDataMono = chunk.mono_us;
      if (this.mode === 'window') this._pushWindow(chunk, out);
      else this._pushLine(chunk, out);
    }

    // ---- 固定窗口（勾选分包；时间戳开） --------------------------------------

    _pushWindow(chunk, out) {
      const data = chunk.raw;
      const winUs = this.windowMs * 1000;
      let off = 0;
      while (off < data.length) {
        const remaining = data.length - off;
        if (this.pending) {
          const expired = chunk.mono_us - this.pending.firstMono >= winUs;
          const overflow = this.pending.size + remaining > this.maxEntryBytes;
          if (expired || overflow) {
            out.push(this._emit(this.pending, false));
            this.pending = null;
          }
        }
        if (!this.pending) {
          this.pending = this._newBuf(chunk.wall_us, chunk.mono_us);
        }
        const take = Math.min(remaining, this.maxEntryBytes - this.pending.size);
        const seg = data.subarray(off, off + take);
        this.pending.parts.push(seg);
        this.pending.size += seg.length;
        this.pending.lastMono = chunk.mono_us;
        off += take;
      }
    }

    // ---- 按行（唯一非窗口模式；不因空闲切分；残行输出尾快照即时显示） -----------

    _pushLine(chunk, out) {
      const data = chunk.raw;
      let start = 0;
      for (let i = 0; i < data.length; i += 1) {
        if (data[i] !== LF) continue;

        // 行尾分隔符：CRLF 或 LF（保留在 raw 中；文本渲染时去掉）
        const delimStart = i > start && data[i - 1] === CR ? i - 1 : i;
        const seg = data.subarray(start, delimStart);
        const delim = data.subarray(delimStart, i + 1);

        let parts;
        let total;
        let wall;
        let mono;
        let key = 0;
        let hadTail = false;
        if (this.pending) {
          parts = this.pending.parts;
          total = this.pending.size;
          wall = this.pending.firstWall;
          mono = this.pending.firstMono;
          key = this.pending.key;
          hadTail = true;
          this.pending = null;
        } else {
          parts = [];
          total = 0;
          wall = chunk.wall_us;
          mono = chunk.mono_us;
        }

        if (total + seg.length > this.maxEntryBytes && total > 0) {
          // 单行超 64KB：先定稿已缓存段（替换其尾快照），本段另起（同一行被 64KB 硬切）
          out.push({
            kind: 'rx',
            raw: concat(parts, total),
            wall_us: wall,
            mono_us: mono,
            tail: hadTail,
            tailKey: key,
            final: true,
          });
          parts = [];
          total = 0;
          wall = chunk.wall_us;
          mono = chunk.mono_us;
          hadTail = false;
          key = 0;
        }

        // 行内容 + 行尾分隔符
        const finalParts = parts.slice();
        if (seg.length) finalParts.push(seg);
        if (delim.length) finalParts.push(delim);
        const finalRaw = concat(finalParts, total + seg.length + delim.length);

        if (hadTail) {
          out.push({
            kind: 'rx',
            raw: finalRaw,
            wall_us: wall,
            mono_us: mono,
            tail: true,
            tailKey: key,
            final: true,
          });
        } else {
          out.push({ kind: 'rx', raw: finalRaw, wall_us: wall, mono_us: mono });
        }
        start = i + 1;
      }

      if (start < data.length) {
        const seg = data.subarray(start);
        let off = 0;
        while (off < seg.length) {
          const rem = seg.length - off;
          if (this.pending && this.pending.size + rem > this.maxEntryBytes) {
            // 单行超 64KB：定稿旧段（替换其尾快照），新段从本 chunk 时刻起算（硬切）
            out.push(this._emit(this.pending, true, true));
            this.pending = null;
          }
          if (!this.pending) {
            this.pending = this._newBuf(chunk.wall_us, chunk.mono_us);
          }
          const p = this.pending;
          const room = this.maxEntryBytes - p.size;
          const take = Math.min(rem, room);
          p.parts.push(seg.subarray(off, off + take));
          p.size += take;
          p.lastMono = chunk.mono_us;
          off += take;
          if (off < seg.length) {
            // 单个 chunk 本身超过 64KB：满 64KB 立即定稿并另起一段
            out.push(this._emit(p, true, true));
            this.pending = null;
          } else {
            out.push(this._emit(p, true, false)); // 尾快照：立即显示并随数据增长（绝不因空闲另起一行）
          }
        }
      }
    }

    // ---- 定时闭合（仅固定窗口到期；按行模式不因空闲切分/不重新打戳） -------------

    /**
     * 每帧调用：固定窗口到期 → 输出包。按行模式的残行保持"进行中"直到换行/64KB/显式 flush。
     * @param {number} nowMonoUs 当前单调时间（会话微秒，可用 lastDataMono + 帧间隔估算）
     * @param {Array} out 输出条目数组
     */
    tick(nowMonoUs, out) {
      const b = this.pending;
      if (!b || this.mode !== 'window') return;
      if (nowMonoUs - b.firstMono >= this.windowMs * 1000) {
        out.push(this._emit(b, false));
        this.pending = null;
      }
    }

    /**
     * 强制闭合：模式/窗口切换、标记行前、关闭会话调用。
     * @param {Array} out
     * @param {{discard?: boolean}} [opts] discard=true 时直接丢弃当前缓冲（清空接收区）
     */
    flush(out, opts) {
      const discard = !!(opts && opts.discard);
      const b = this.pending;
      if (!b) return;
      this.pending = null;
      if (discard) return;
      if (this.mode === 'window') out.push(this._emit(b, false));
      else out.push(this._emit(b, true, true));
    }

    /** 调试/测试：当前未闭合缓冲状态 */
    pendingInfo() {
      const b = this.pending;
      if (!b) return null;
      return {
        mode: this.mode,
        bytes: b.size,
        key: b.key,
        firstWall: b.firstWall,
        firstMono: b.firstMono,
        lastMono: b.lastMono,
      };
    }
  }

  C.packet = {
    Assembler,
    /** 组装模式：仅「时间戳开 + 分包」进入固定窗口；其余按行（逐行首字节时间戳，仅显示列受时间戳开关控制） */
    effectiveMode(timestampOn, split) {
      return timestampOn && split === 'window' ? 'window' : 'line';
    },
    DEFAULT_MAX_ENTRY,
  };
})();
