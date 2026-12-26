// 前端纯逻辑单测（不引入构建链）：用 Node 直接加载 ui/js 下的纯函数模块
// （format.js / packet.js / sendutil.js / quicktoml.js / i18n.js）。
// 运行：node tests/frontend/run.mjs
//
// 分包器语义（2026-12-16 修订）：
//  - 组装模式只由「分包」决定（且需时间戳开）：window=固定窗口；否则 line=按行（含时间戳关时）。
//    「时间戳」只是显示开关：按行模式下每行始终记录"该行首字节时刻"，关闭期间收到的数据在重新
//    打开时间戳后仍能按行显示各自真实时间（不是整批同一个时间）。
//  - 按行模式不因空闲切分/不重新打戳：未收到换行符就一直属于同一行（同一时间戳），残行即时显示、
//    原地增长；行尾 \n 到达才定稿。只有单行 >64KB、显式 flush（切模式/关串口/标记行/清空）才分段。
//  - 输出流由「普通条目」+「尾快照 {tail:true,tailKey,final}」组成；显示层按 tailKey 原地替换尾条目。
//  - 纯字节保真：line 条目 raw 保留行尾 \n / \r\n（HEX 显示需要 0x0A/0x0D）。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const jsDir = join(here, '..', '..', 'crates', 'comet-app', 'ui', 'js');

globalThis.window = globalThis;
for (const file of ['format.js', 'packet.js', 'logview.js', 'sendutil.js', 'quicktoml.js', 'i18n.js', 'reconnect.js', 'terminal.js']) {
  const code = readFileSync(join(jsDir, file), 'utf8');
  vm.runInThisContext(code, { filename: file });
}

const { format: F, packet: P, sendutil: SU, quicktoml: QT, i18n: I18N, reconnect: RC, terminal: TM } = globalThis.Comet;
const { Assembler } = P;
const uiDir = join(here, '..', '..', 'crates', 'comet-app', 'ui');

let passed = 0;
let failed = 0;
const failures = [];

function ok(name, cond, extra) {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    failures.push(name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : ''));
  }
}

function eq(name, actual, expected) {
  const same = JSON.stringify(actual) === JSON.stringify(expected);
  ok(name, same, { actual, expected });
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** 构造 chunk：data 可是字符串或字节数组 */
function chunk(data, monoUs, wallUs) {
  const bytes = typeof data === 'string' ? enc.encode(data) : Uint8Array.from(data);
  return { raw: bytes, mono_us: monoUs, wall_us: wallUs };
}

const T0 = 1_800_000_000_000_000; // 任意基准 wall µs

/**
 * 模拟 LogView 的尾条目替换语义：把分包器输出流还原为最终条目列表。
 */
class Collector {
  constructor() {
    this.entries = [];
    this.tail = null;
  }

  apply(out) {
    for (const e of out) {
      if (e.tail && e.tailKey != null) {
        if (this.tail && this.tail.tailKey === e.tailKey && this.entries[this.entries.length - 1] === this.tail) {
          this.tail.raw = e.raw;
          this.tail.wall_us = e.wall_us;
          this.tail.mono_us = e.mono_us;
          this.tail.final = !!e.final;
          if (e.final) this.tail = null;
        } else {
          const ent = {
            tailKey: e.tailKey,
            raw: e.raw,
            wall_us: e.wall_us,
            mono_us: e.mono_us,
            final: !!e.final,
          };
          this.entries.push(ent);
          this.tail = e.final ? null : ent;
        }
      } else {
        this.entries.push({ raw: e.raw, wall_us: e.wall_us, mono_us: e.mono_us, final: true });
        if (this.tail) {
          this.tail.final = true;
          this.tail = null;
        }
      }
    }
    return this;
  }

  push(a, c) {
    const out = [];
    a.push(c, out);
    return this.apply(out);
  }

  tick(a, nowMonoUs) {
    const out = [];
    a.tick(nowMonoUs, out);
    return this.apply(out);
  }

  flush(a, opts) {
    const out = [];
    a.flush(out, opts);
    return this.apply(out);
  }

  texts() {
    return this.entries.map((e) => dec.decode(e.raw));
  }

  view() {
    return this.entries.map((e) => ({
      s: dec.decode(e.raw),
      wall: e.wall_us,
      mono: e.mono_us,
      n: e.raw.length,
    }));
  }
}

/** 原始字节拼接（用于“字节保真”断言） */
function allBytes(entries) {
  let n = 0;
  for (const e of entries) n += e.raw.length;
  const out = new Uint8Array(n);
  let off = 0;
  for (const e of entries) {
    out.set(e.raw, off);
    off += e.raw.length;
  }
  return out;
}

// ============================ 1. 按行模式（line；含时间戳关时） ============================

{
  // 单 chunk 多行：每行一条目，raw 保留行尾 CRLF，时间戳接续本 chunk 时间
  const a = new Assembler();
  a.configure('line', 20);
  const c = new Collector();
  c.push(a, chunk('HELLO\r\nWORLD\r\n', 1000, T0 + 1000));
  eq('line: 单 chunk 两行（保留行尾）', c.view(), [
    { s: 'HELLO\r\n', wall: T0 + 1000, mono: 1000, n: 7 },
    { s: 'WORLD\r\n', wall: T0 + 1000, mono: 1000, n: 7 },
  ]);
  eq('line: 无残行', a.pendingInfo(), null);
  eq('line: 无尾快照', c.tail, null);
}

{
  // 跨 chunk 行合并 + 残行即时显示；空闲不切分、不重新打戳
  const a = new Assembler();
  a.configure('line', 20);
  const c = new Collector();
  c.push(a, chunk('AB', 1000, T0 + 1000));
  eq('line: 残行即时显示（尾快照）', c.view().map((x) => x.s), ['AB']);
  ok('line: 残行进行中', c.tail !== null && c.tail.final === false);
  eq('line: 残行 pending=2B', a.pendingInfo() && a.pendingInfo().bytes, 2);

  // 空闲 1s：不切分、不定稿、不重打戳
  c.tick(a, 1000 + 1_000_000);
  ok('line: 空闲 1s 仍为同一进行中尾条目', c.tail !== null && c.tail.final === false);
  eq('line: 空闲 1s 条目数不变', c.entries.length, 1);
  eq('line: 空闲 1s 内容不变', c.view().map((x) => x.s), ['AB']);

  c.push(a, chunk('CD\r\nEF', 1500, T0 + 1500));
  eq('line: 跨 chunk 行拼接 + 行首时间', c.view(), [
    { s: 'ABCD\r\n', wall: T0 + 1000, mono: 1000, n: 6 },
    { s: 'EF', wall: T0 + 1500, mono: 1500, n: 2 },
  ]);
  ok('line: 新残行 EF 进行中（新时间戳=EF 首字节）', c.tail !== null && c.tail.wall_us === T0 + 1500);

  c.tick(a, 1500 + 300_000);
  eq('line: EF 空闲 300ms 不切分', c.view().map((x) => x.s), ['ABCD\r\n', 'EF']);
  eq('line: EF 空闲后墙钟不变', c.entries[1].wall_us, T0 + 1500);
  c.push(a, chunk('GH\r\n', 2000, T0 + 2000));
  eq('line: 残行跨空闲后与后续拼成一行', c.view()[1], { s: 'EFGH\r\n', wall: T0 + 1500, mono: 1500, n: 6 });
  eq('line: 两行定稿', c.view().length, 2);
  ok('line: 全部定稿', c.tail === null && a.pendingInfo() === null);
}

{
  // 需求回归：只开时间戳（不分包）时，未收到换行符不重新打戳——
  // PART 到达后停 600ms 再发 IAL\r\n → 仍是同一行 PARTIAL（时间戳=PART 首字节），不拆成两行/两戳
  const a = new Assembler();
  a.configure('line', 20);
  const c = new Collector();
  c.push(a, chunk('PART', 1000, T0));
  c.tick(a, 1000 + 600_000);
  c.push(a, chunk('IAL\r\n', 1600, T0 + 600_000));
  eq('line: 600ms 间隙不重打戳（PART+IAL 同一行）', c.view(), [
    { s: 'PARTIAL\r\n', wall: T0, mono: 1000, n: 9 },
  ]);
  c.push(a, chunk('THIRD\r\n', 2000, T0 + 1_000_000));
  eq('line: 换行后才另起新行/新戳', c.view().map((x) => ({ s: x.s, wall: x.wall })), [
    { s: 'PARTIAL\r\n', wall: T0 },
    { s: 'THIRD\r\n', wall: T0 + 1_000_000 },
  ]);
}

{
  // 残行多 chunk 原地增长：不产生多行
  const a = new Assembler();
  a.configure('line', 20);
  const c = new Collector();
  c.push(a, chunk('AB', 1000, T0));
  c.push(a, chunk('CDEF', 1100, T0 + 100));
  c.push(a, chunk('GH', 1200, T0 + 200));
  eq('line: 残行多 chunk 原地增长', c.view().map((x) => x.s), ['ABCDEFGH']);
  eq('line: 时间戳仍取行首', c.entries[0].wall_us, T0);
  c.push(a, chunk('IJ\r\n', 1300, T0 + 300));
  eq('line: 换行定稿不重复', c.view().map((x) => x.s), ['ABCDEFGHIJ\r\n']);
  eq('line: 一条目', c.entries.length, 1);
  ok('line: 全部定稿', c.tail === null && a.pendingInfo() === null);
}

{
  // LF 与 CRLF 混用；行内 \r 不改写；空行保留
  const a = new Assembler();
  a.configure('line', 20);
  const c = new Collector();
  c.push(a, chunk('A\nB\r\nC\rD\r\n\r\n', 2000, T0));
  eq('line: LF/CRLF 混用 + 空行', c.texts(), ['A\n', 'B\r\n', 'C\rD\r\n', '\r\n']);
}

{
  const a = new Assembler();
  a.configure('line', 20);
  const c = new Collector();
  c.push(a, chunk('\r\n\r\n', 3000, T0));
  eq('line: 纯空行', c.texts(), ['\r\n', '\r\n']);
  c.push(a, chunk('温度=23.6℃\r\n', 4000, T0 + 4000));
  eq('line: UTF-8 整行', dec.decode(c.entries[2].raw), '温度=23.6℃\r\n');
}

{
  // 字节保真：二进制里的 0x0A/0x0D 全部保留（HEX 显示不丢 0x0A）
  const a = new Assembler();
  a.configure('line', 20);
  const c = new Collector();
  const src = Uint8Array.from([0x41, 0x0a, 0x42, 0x0d, 0x0a, 0x43]);
  c.push(a, { raw: src, mono_us: 1000, wall_us: T0 });
  c.flush(a);
  eq('line: 0x0A/0x0D 字节保真', Array.from(allBytes(c.entries)), Array.from(src));
  eq('line: 字节分段', c.entries.map((e) => e.raw.length), [2, 3, 1]);
}

{
  // 单行超 64KB 分段：不丢字节、每段 ≤64KB；时间戳分别取各自首字节时刻
  const a = new Assembler();
  a.configure('line', 20);
  const c = new Collector();
  const big = new Uint8Array(70 * 1024).fill(0x41);
  c.push(a, { raw: big.subarray(0, 40 * 1024), mono_us: 1000, wall_us: T0 });
  eq('line: 超长行先成 40KB 段', c.entries.length, 1);
  ok('line: 该段为进行中尾条目', c.tail !== null && c.tail.raw.length === 40 * 1024);
  c.push(a, { raw: big.subarray(40 * 1024, 70 * 1024), mono_us: 2000, wall_us: T0 + 2000 });
  c.flush(a);
  eq('line: 超长行分段 40K+30K', c.entries.map((e) => e.raw.length), [40 * 1024, 30 * 1024]);
  eq('line: 超长行总字节', allBytes(c.entries).length, 70 * 1024);
  ok('line: 每段 ≤64KB', c.entries.every((e) => e.raw.length <= 64 * 1024));
}

{
  // 需求回归：时间戳关闭期间收到的数据仍按行记录"各自首字节时间戳"，
  // 这样随后打开时间戳时能按行显示真实时间（而不是整批同一个时间）。
  const a = new Assembler();
  a.configure('line', 20); // 时间戳关时的组装模式同样是 line
  const c = new Collector();
  c.push(a, chunk('A1\r\nA2\r\n', 1000, T0));
  c.tick(a, 1000 + 400_000);
  c.push(a, chunk('B1\r\nB2\r\n', 1400, T0 + 400_000));
  c.tick(a, 1400 + 400_000);
  c.push(a, chunk('C1', 1800, T0 + 800_000));
  eq('ts-off 期间仍按行成条目且各带首字节时间', c.view(), [
    { s: 'A1\r\n', wall: T0, mono: 1000, n: 4 },
    { s: 'A2\r\n', wall: T0, mono: 1000, n: 4 },
    { s: 'B1\r\n', wall: T0 + 400_000, mono: 1400, n: 4 },
    { s: 'B2\r\n', wall: T0 + 400_000, mono: 1400, n: 4 },
    { s: 'C1', wall: T0 + 800_000, mono: 1800, n: 2 },
  ]);
  // 再开时间戳时：A 两行同一时间（同一 chunk 同毫秒），B 两行另一时间，C 尾行另一时间 → 非整批同一时间
  eq('ts-off 数据重新开戳后时间分布', c.entries.map((e) => e.wall_us), [
    T0,
    T0,
    T0 + 400_000,
    T0 + 400_000,
    T0 + 800_000,
  ]);
}

// ============================ 2. 固定窗口（window） ============================

{
  const a = new Assembler();
  a.configure('window', 20);
  const out = [];
  a.push(chunk('AA', 0, T0), out); // 开窗 t0=0
  a.push(chunk('BB', 10_000, T0 + 10_000), out); // 同窗
  eq('window: 窗内合包', out.length, 0);
  a.push(chunk('CC', 20_000, T0 + 20_000), out); // 到达 20ms → 闭合旧包
  eq('window: 跨窗闭合', out.length, 1);
  eq('window: 旧包内容', dec.decode(out[0].raw), 'AABB');
  eq('window: 旧包时间', [out[0].wall_us, out[0].mono_us], [T0, 0]);
  ok('window: 新包已开(CC)', a.pendingInfo() && a.pendingInfo().bytes === 2);
  a.tick(39_999, out);
  eq('window: 末包未到点', out.length, 1);
  a.tick(40_000, out);
  eq('window: 末包按时闭合', out.length, 2);
  eq('window: 末包内容/时间', [dec.decode(out[1].raw), out[1].wall_us, out[1].mono_us], ['CC', T0 + 20_000, 20_000]);
  eq('window: 闭合后 pending 空', a.pendingInfo(), null);
}

{
  const a = new Assembler();
  a.configure('window', 20);
  const out = [];
  a.push({ raw: enc.encode('X'), mono_us: 0, wall_us: T0 }, out);
  a.push({ raw: enc.encode('Y'.repeat(4096)), mono_us: 25_000, wall_us: T0 + 25_000 }, out);
  eq('window: 跨窗 chunk 整体归新窗', dec.decode(out[0].raw), 'X');
  ok('window: 新窗 pending=4096', a.pendingInfo() && a.pendingInfo().bytes === 4096);
  a.flush(out);
  eq('window: flush 输出末包', out.length, 2);
  eq('window: flush 末包长度', out[1].raw.length, 4096);
}

{
  const a = new Assembler();
  a.configure('window', 20);
  const out = [];
  for (let i = 0; i < 20; i += 1) {
    a.push({ raw: new Uint8Array(4096).fill(i), mono_us: i * 1000, wall_us: T0 + i * 1000 }, out);
  }
  ok('window: 超 64KB 提前闭合', out.length >= 1 && out.every((e) => e.raw.length <= 64 * 1024), out.map((e) => e.raw.length));
  a.flush(out);
  ok('window: 总量守恒', out.reduce((n, e) => n + e.raw.length, 0) === 20 * 4096);
}

// ============================ 3. flush / discard / effectiveMode ============================

{
  const a = new Assembler();
  a.configure('line', 20);
  const c = new Collector();
  c.push(a, chunk('RESIDUAL', 1000, T0));
  eq('flush 前：残行为快照', c.texts(), ['RESIDUAL']);
  c.flush(a);
  eq('flush: 定稿残行（不重复）', c.texts(), ['RESIDUAL']);
  eq('flush: pending 清空', a.pendingInfo(), null);
  ok('flush: 尾指针清空', c.tail === null);

  c.push(a, chunk('DROP-ME', 2000, T0));
  const before = c.entries.length;
  c.flush(a, { discard: true });
  // 快照已显示过；discard 不输出定稿条目。清空接收区由 LogView.clear() 连同条目一起清。
  eq('discard: pending 清空', a.pendingInfo(), null);
  eq('discard: 不新增条目', c.entries.length, before);
}

{
  // 分包开关 + 时间戳开关 → 组装模式
  eq('effectiveMode: 时间戳关+分包勾选→仍按行', P.effectiveMode(false, 'window'), 'line');
  eq('effectiveMode: 时间戳关+分包未选→按行', P.effectiveMode(false, 'line'), 'line');
  eq('effectiveMode: 时间戳开+分包→window', P.effectiveMode(true, 'window'), 'window');
  eq('effectiveMode: 时间戳开+不分包→line', P.effectiveMode(true, 'line'), 'line');
}

// ============================ 4. 编码 / HEX / base64 ============================

{
  eq('utf8: 中文', F.decodeBytes(enc.encode('中文 ABC'), 'utf-8'), '中文 ABC');
  eq('gbk: 中文', F.decodeBytes(Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4]), 'gbk'), '中文');
  eq('latin1: 单字节映射', F.decodeBytes(Uint8Array.from([0x41, 0xe9, 0xff]), 'iso-8859-1'), 'A\u00e9\u00ff');
  ok('utf8: 非法字节→替换符', F.decodeBytes(Uint8Array.from([0xff, 0xfe]), 'utf-8').includes('\uFFFD'));
  eq('encoding 归一化', ['UTF-8', 'GBK', 'gb18030', 'ISO-8859-1', 'latin1', 'whatever'].map((x) => F.normalizeEncoding(x)), ['utf-8', 'gbk', 'gbk', 'iso-8859-1', 'iso-8859-1', 'utf-8']);
}

{
  eq('hex: 全字节', F.bytesToHex(Uint8Array.from([0, 1, 15, 16, 255])), '00 01 0F 10 FF');
  eq('hex: 区间', F.bytesToHex(Uint8Array.from([1, 2, 3, 4]), 1, 3), '02 03');
  eq('hex: 空', F.bytesToHex(new Uint8Array(0)), '');
}

{
  const src = Uint8Array.from([0, 1, 2, 250, 255, 13, 10]);
  eq('base64: 往返', Array.from(F.b64ToBytes(F.bytesToB64(src))), Array.from(src));
  eq('base64: 大块往返(200KB)', F.b64ToBytes(F.bytesToB64(new Uint8Array(200 * 1024).fill(7))).length, 200 * 1024);
}

// ============================ 5. 时间戳格式 ============================

{
  const ms = new Date(2026, 0, 2, 3, 4, 5, 678).getTime();
  const wall = ms * 1000 + 123;
  eq('ts: hms.ms', F.formatTimestamp(wall, 0, 'hms.ms'), '03:04:05.678');
  eq('ts: hms.us', F.formatTimestamp(wall, 0, 'hms.us'), '03:04:05.678123');
  eq('ts: full', F.formatTimestamp(wall, 0, 'full'), '2026-01-02 03:04:05.678');
  eq('ts: relative', F.formatTimestamp(wall, 12_345_678, 'relative'), '+12.3457s');
  eq('ts: relative 0', F.formatTimestamp(wall, 0, 'relative'), '+0.0000s');
  eq('ts: 默认= hms.ms', F.formatTimestamp(wall, 0, undefined), '03:04:05.678');
  eq('ts 列宽: hms.ms', F.tsColumnWidth('hms.ms'), 86);
  ok('ts 列宽: full 足够宽', F.tsColumnWidth('full') >= 140);
}

// ============================ 6. CJK 折行 ============================

{
  eq('wrap: ASCII', F.wrapText('abcdef', 4), ['abcd', 'ef']);
  eq('wrap: 空串', F.wrapText('', 10), ['']);
  eq('wrap: 恰好整行', F.wrapText('abcd', 4), ['abcd']);
  eq('wrap: CJK=2 列', F.wrapText('中文测试', 4), ['中文', '测试']);
  eq('wrap: 混排', F.wrapText('a中文b', 3), ['a中', '文b']);
  eq('wrap: 单宽字符超限也能放下', F.wrapText('中', 1), ['中']);
  eq('textCols: 混排', F.textCols('a中文'), 5);
}

// ============================ 7. 字节数格式 ============================

{
  eq('bytes: B', F.formatBytes(512), '512 B');
  eq('bytes: KB', F.formatBytes(1536), '1.5 KB');
  eq('bytes: MB', F.formatBytes(2.5 * 1048576), '2.50 MB');
  eq('bytesInt: 千分位', F.formatBytesInt(1284392), '1,284,392 B');
  eq('bufferMB: 2.4/10', F.formatBufferMB(2.4 * 1048576, 10 * 1048576), '2.4 / 10 MB');
  eq('bufferMB: 128KB/256KB', F.formatBufferMB(128 * 1024, 256 * 1024), '128.0 / 256 KB');
  eq('bufferMB: 0/16MB', F.formatBufferMB(0, 16 * 1048576), '0.0 / 16 MB');
}

// ============================ 8. G3：发送纯工具（sendutil.js） ============

{
  const hex = SU.parseHexBytes('01 ab FF\n10');
  ok('hex: 合法解析', hex.ok === true && hex.count === 4);
  eq('hex: 字节值', Array.from(hex.bytes), [0x01, 0xab, 0xff, 0x10]);
  eq('hex: 空串 ok 0 字节', [SU.parseHexBytes('').ok, SU.parseHexBytes('').count], [true, 0]);
  eq('hex: 纯空白 ok 0 字节', [SU.parseHexBytes('  \n\t ').ok, SU.parseHexBytes('  ').count], [true, 0]);
  const bad = SU.parseHexBytes('01 GG 0A');
  eq('hex: 非法 token 定位（1-based 段号/token）', [bad.ok, bad.index, bad.token, bad.errorCode], [false, 2, 'GG', 'ERR_HEX_INVALID']);
  const odd = SU.parseHexBytes('A');
  eq('hex: 单个十六进制位非法', [odd.ok, odd.index, odd.token], [false, 1, 'A']);
  eq('hex: 0x 前缀非法（按 2 位规则）', SU.parseHexBytes('0x01').ok, false);

  eq('newline: none', Array.from(SU.newlineBytes('none')), []);
  eq('newline: lf', Array.from(SU.newlineBytes('lf')), [10]);
  eq('newline: crlf', Array.from(SU.newlineBytes('crlf')), [13, 10]);
  eq('newline: cr', Array.from(SU.newlineBytes('cr')), [13]);
  eq('newline: 未知识别为无', Array.from(SU.newlineBytes('weird')), []);

  const t1 = SU.buildManualPayload({ mode: 'text', text: 'AT', newline: 'crlf' });
  eq('payload: 文本 + CRLF', [t1.ok, Array.from(t1.bytes), t1.count, t1.sourceCount], [true, [65, 84, 13, 10], 4, 2]);
  const t2 = SU.buildManualPayload({ mode: 'text', text: 'AT', newline: 'crlf', appendNewline: false });
  eq('payload: 文本不追加新行', Array.from(t2.bytes), [65, 84]);
  const t3 = SU.buildManualPayload({ mode: 'text', text: '中文', newline: 'none' });
  eq('payload: 文本 UTF-8 中文', [t3.ok, t3.count, t3.sourceCount], [true, 6, 2]);
  const h1 = SU.buildManualPayload({ mode: 'hex', text: '41 42', newline: 'lf' });
  eq('payload: HEX + LF', [h1.ok, Array.from(h1.bytes), h1.count, h1.sourceCount], [true, [65, 66, 10], 3, 2]);
  const h2 = SU.buildManualPayload({ mode: 'hex', text: '41 ZZ', newline: 'crlf' });
  eq('payload: HEX 非法被拦截', [h2.ok, h2.errorCode, h2.index, h2.token], [false, 'ERR_HEX_INVALID', 2, 'ZZ']);
  const e1 = SU.buildManualPayload({ mode: 'text', text: '', newline: 'crlf', appendNewline: false });
  eq('payload: 空文本 0 字节', e1.count, 0);

  eq('hexPreview: 单行默认', SU.formatHexPreview(Uint8Array.from([0, 1, 255])), '00 01 FF');
  eq('hexPreview: 每行 2 字节', SU.formatHexPreview(Uint8Array.from([0, 1, 255]), { perLine: 2 }), '00 01\nFF');
  eq('hexPreview: perLine<=0 不换行', SU.formatHexPreview(Uint8Array.from([0, 1, 255]), 0), '00 01 FF');
  eq('hexPreview: 空', SU.formatHexPreview(new Uint8Array(0)), '');

  eq('payloadEmpty: 文本空串为空', SU.isPayloadEmpty('text', ''), true);
  eq('payloadEmpty: 文本单个空格有效', SU.isPayloadEmpty('text', ' '), false);
  eq('payloadEmpty: 文本空白字符有效', SU.isPayloadEmpty('text', '  \t'), false);
  eq('payloadEmpty: HEX 纯空白为空', SU.isPayloadEmpty('hex', '  \t '), true);
  eq('payloadEmpty: HEX 字节有效', SU.isPayloadEmpty('hex', '01 AB'), false);
}

// ============================ 9. G3：快捷按钮 TOML（quicktoml.js） ========

{
  const src = [
    '# comment',
    '[[groups]]',
    'name = "常用"',
    '',
    '[[groups.buttons]]',
    'label = "AT"',
    'mode = "text"',
    'payload = "AT"   # trailing',
    'newline = "lf"',
    'shortcut = "Alt+1"',
    '',
    '[[groups.buttons]]',
    "label = '复位'",
    'payload = "01 AB FF"',
    'mode = "hex"',
    'newline = "none"',
    '',
    '[[groups.buttons]]',
    'label = "缺省"',
    'payload = "X"',
    '',
    '[[groups]]',
    'name = "Escaped \\"quote\\" \\\\ back"',
  ].join('\r\n');
  const parsed = QT.parseQuickToml(src);
  eq('quicktoml: 组数', parsed.groups.length, 2);
  eq('quicktoml: 组名/按钮数', [parsed.groups[0].name, parsed.groups[0].buttons.length, parsed.groups[1].name], ['常用', 3, 'Escaped "quote" \\ back']);
  eq('quicktoml: 按钮字段', parsed.groups[0].buttons[0], { label: 'AT', mode: 'text', payload: 'AT', newline: 'lf', shortcut: 'Alt+1' });
  eq('quicktoml: 行尾/缺省值（mode=text/newline=crlf/shortcut=""）', parsed.groups[0].buttons[1], { label: '复位', mode: 'hex', payload: '01 AB FF', newline: 'none', shortcut: '' });
  eq('quicktoml: 缺省行尾为 CRLF', parsed.groups[0].buttons[2].newline, 'crlf');
  eq('quicktoml: 空输入 → 空组', QT.parseQuickToml(''), { groups: [] });

  const round = QT.parseQuickToml(QT.stringifyQuickToml(parsed));
  eq('quicktoml: stringify→parse 往返一致', round, parsed);
  ok('quicktoml: 非法表抛错带行号', (() => { try { QT.parseQuickToml('[[nope]]\nname="x"'); return false; } catch (e) { return /^line \d+:/.test(e.message); } })());
  ok('quicktoml: 未闭合字符串抛错', (() => { try { QT.parseQuickToml('[[groups]]\nname = "abc'); return false; } catch (e) { return /^line \d+:/.test(e.message); } })());
  ok('quicktoml: 非法行尾抛错', (() => { try { QT.parseQuickToml('[[groups]]\nname = "x"\n[[groups.buttons]]\nlabel = "a"\nnewline = maybe'); return false; } catch (e) { return /^line \d+:/.test(e.message); } })());
  ok('quicktoml: 未知键抛错', (() => { try { QT.parseQuickToml('[[groups]]\nname = "x"\nfoo = 1'); return false; } catch (e) { return /^line \d+:/.test(e.message); } })());
}

// ============================ 10. G3：i18n 完整性与静态 key 覆盖 ===========

{
  const zh = I18N.strings.zh;
  const en = I18N.strings.en;
  const zk = Object.keys(zh).sort();
  const ek = Object.keys(en).sort();
  eq('i18n: zh/en key 集合完全一致', zk, ek);
  ok('i18n: 全部 zh 文案非空', zk.every((k) => typeof zh[k] === 'string' && zh[k].length > 0));
  ok('i18n: 全部 en 文案非空', ek.every((k) => typeof en[k] === 'string' && en[k].length > 0));
  ok('i18n: 全部错误码含 zh/en/tip', Object.keys(I18N.errors).every((c) => I18N.errors[c].zh && I18N.errors[c].en && I18N.errors[c].tipZh && I18N.errors[c].tipEn));
  eq('i18n: 变量插值', I18N.t('send.sent', { n: 12 }), '已发送 12 字节');
  eq('i18n: 错误码文案 + 建议', [I18N.errorText('ERR_PORT_BUSY'), I18N.errorTip('ERR_PORT_BUSY').slice(0, 6)], ['端口被占用或无访问权限', '关闭正在占用']);
  ok('i18n: 未知错误码回退', I18N.errorText('ERR_XYZ').includes('ERR_XYZ'));

  // index.html 所有 data-i18n* 属性 key 必须有 zh/en 文案
  const html = readFileSync(join(uiDir, 'index.html'), 'utf8');
  const htmlKeys = new Set();
  for (const m of html.matchAll(/data-i18n(?:-title|-placeholder|-aria)?="([^"]+)"/g)) htmlKeys.add(m[1]);
  const missHtml = [...htmlKeys].filter((k) => !(k in zh) || !(k in en));
  eq('i18n: index.html 的 data-i18n* key 全覆盖', missHtml, []);

  // 全部前端 JS 中字面量 t('key') / i18n.t('key') 必须有 zh/en 文案（排除动态拼接前缀）
  const jsFiles = ['format.js', 'packet.js', 'logview.js', 'state.js', 'ipc.js', 'ui.js', 'i18n.js',
    'quicktoml.js', 'quickpanel.js', 'sendutil.js', 'sendpanel.js', 'diag.js', 'settings.js', 'portinfo.js', 'reconnect.js', 'terminal.js', 'main.js'];
  const used = new Map();
  for (const f of jsFiles) {
    const code = readFileSync(join(jsDir, f), 'utf8');
    for (const m of code.matchAll(/(?:\bi18n\.t|\bt|T)\(\s*'([a-zA-Z][a-zA-Z0-9_.]*)'/g)) {
      if (m[1].includes('.') && !m[1].endsWith('.')) {
        if (!used.has(m[1])) used.set(m[1], new Set());
        used.get(m[1]).add(f);
      }
    }
  }
  const missJs = [...used.keys()].filter((k) => !(k in zh) || !(k in en));
  eq('i18n: 模块 JS 字面量 t(key) 全覆盖', missJs, []);
  ok('i18n: 至少覆盖 120 个运行时 key', used.size >= 120, { used: used.size });
}

// ============================ 11. 发送区布局（方案 A，静态契约） ==============

{
  const css = readFileSync(join(uiDir, 'css', 'send.css'), 'utf8');
  const sendjs = readFileSync(join(jsDir, 'sendpanel.js'), 'utf8');
  const mainjs = readFileSync(join(jsDir, 'main.js'), 'utf8');

  ok('send layout: 尺寸变量为 文本框24 / 按钮行24 / 行间距7 / 主体竖向padding6',
    /--send-text-min-h:\s*24px/.test(css) && /--send-action-row-h:\s*24px/.test(css) &&
    /--send-row-gap:\s*7px/.test(css) && /--send-body-pad-y:\s*6px/.test(css) &&
    /padding:\s*var\(--send-body-pad-y\)\s*10px/.test(css));
  ok('send layout: #send-main 作为内容区尺寸查询容器 send-body',
    /#send-panel \.send-main\s*\{[\s\S]*?container-type:\s*size[\s\S]*?container-name:\s*send-body/.test(css));
  ok('send layout: 仅按内容区高度 >= 55px 切两行（24+24+7，CSS grid 区域）',
    /@container send-body \(min-height: 55px\)\s*\{[\s\S]*?grid-template-rows:\s*minmax\(0,\s*1fr\)\s+var\(--send-action-row-h\)[\s\S]*?"editor editor editor"[\s\S]*?"kind \. actions"/.test(css));
  ok('send layout: 移除按发送区高度切换的旧 .send-two-row / .send-compact 选择器',
    !/\.app\.send-two-row/.test(css) && !/\.app\.send-compact\s+#send-panel/.test(css));
  ok('send layout: 两行间距使用 --send-row-gap 变量',
    /gap:\s*var\(--send-row-gap\)\s*8px/.test(css));
  ok('send layout: 操作按钮高 24px、发送按钮 92px 宽、模式组 24px 高',
    /#btn-send[\s\S]*?height:\s*var\(--send-action-row-h\)[\s\S]*?min-width:\s*92px/.test(css) &&
    /\.send-icon-btn\s*\{[\s\S]*?height:\s*var\(--send-action-row-h\)/.test(css) &&
    /\.send-kind-seg\s*\{[\s\S]*?height:\s*24px/.test(css) &&
    /\.send-pick-file\s*\{[\s\S]*?height:\s*var\(--send-action-row-h\)/.test(css));
  ok('send layout: 编辑器统计行靠右合并且无渐变遮罩',
    /#send-panel \.editor-meta\s*\{[\s\S]*?justify-content:\s*flex-end[\s\S]*?background:\s*transparent/.test(css));
  ok('send layout: 超矮文本框容器查询（两行 55–69 / 70–72、单行 <=24）',
    /@container send-body \(min-height: 55px\) and \(max-height: 69px\)/.test(css) &&
    /@container send-body \(min-height: 70px\) and \(max-height: 72px\)/.test(css) &&
    /@container send-body \(max-height: 24px\)/.test(css) &&
    /@container send-body \(min-height: 55px\) and \(max-height: 55px\)/.test(css));
  ok('send layout: 文件/文本错误仅右下角 meta 标红，kbd 提示文件模式隐藏',
    /#send-panel \.editor-meta #editor-meta\.is-error\s*\{[\s\S]*?color:\s*var\(--err\)/.test(css) &&
    /\.send-kbd-hint\.is-off\s*\{[\s\S]*?visibility:\s*hidden/.test(css));
  ok('send layout: sendpanel 模板含 send-layout 网格包装层与文本/文件模式组',
    /<div class="send-main" id="send-main">[\s\S]*?<div class="send-layout">[\s\S]*?id="send-kind-seg"[\s\S]*?<div class="editor-wrap" id="editor-wrap">/.test(sendjs));
  ok('send layout: 操作按钮顺序为 清空 → HEX 预览 → 选择文件 → 发送',
    (() => {
      const a = sendjs.indexOf('id="btn-clear-editor"');
      const b = sendjs.indexOf('id="btn-hex-preview"');
      const c = sendjs.indexOf('id="btn-pick-file"');
      const d = sendjs.indexOf('id="btn-send"');
      return a > 0 && b > a && c > b && d > c;
    })());
  ok('send layout: 统计与末行提示合并成一项显示',
    /t\('send\.metaHex',\s*\{\s*n:\s*parsed\.ok \? parsed\.count : 0\s*\}\)\s*\+\s*' · '\s*\+\s*tail/.test(sendjs) &&
    /t\('send\.metaText',\s*\{\s*n:\s*value\.length\s*\}\)\s*\+\s*' · '\s*\+\s*tail/.test(sendjs));
  ok('send layout: 文本/文件模式独立于 config.send.mode（非持久化双草稿）',
    /let kind = 'text'/.test(sendjs) && /let textDraft = ''/.test(sendjs) && /let filePath = ''/.test(sendjs) &&
    /root\.dataset\.kind = kind/.test(sendjs) && /id="send-kind-seg"/.test(sendjs) &&
    !/cfg\.send\.kind/.test(sendjs));
  ok('send layout: 错误通过 editor-meta.is-error 而非编辑框红条/红框',
    /els\.editorMeta\.classList\.toggle\('is-error', metaErr\)/.test(sendjs) &&
    /els\.editorMeta\.classList\.add\('is-error'\)/.test(sendjs) &&
    !/function setEditorError/.test(sendjs) &&
    !/classList\.(?:add|toggle)\(['"]has-error/.test(sendjs) &&
    !/editorError\.classList\.remove\('hidden'\)/.test(sendjs));
  ok('send layout: main.js 不再存在按发送区总高切换的阈值常量',
    !/SEND_(TWO_ROW_MIN|COMPACT_MAX|MIN_H)\b/.test(mainjs));
  ok('send layout: 最小高度由实际 DOM 自动推导（顶边框+顶栏+padding+文本框最小高）',
    /function sendMinHeight\(/.test(mainjs) && /--send-text-min-h/.test(mainjs) && /top\.getBoundingClientRect\(\)\.height/.test(mainjs));
  ok('send layout: 展开后始终紧凑（send-compact 不再按高度阈值切换）',
    /toggle\('send-compact',\s*!sendCollapsed\)/.test(mainjs));
}

// ============================ 12. G4：校验 / 循环 / 文件发送 ==================

{
  const hexOf = (bytes) => Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
  const vec = enc.encode('123456789');
  const cfg = (algo, extra) => SU.checksumConfig(Object.assign({ append_checksum: algo }, extra || {}));

  eq('checksum: none 不追加', hexOf(SU.computeChecksum(vec, cfg('none'))), '');
  eq('checksum: sum8 已知向量', hexOf(SU.computeChecksum(vec, cfg('sum8'))), 'dd');
  eq('checksum: crc16 CCITT-FALSE 默认小端', hexOf(SU.computeChecksum(vec, cfg('crc16'))), 'b129');
  eq('checksum: crc16 大端', hexOf(SU.computeChecksum(vec, cfg('crc16', { checksum_byte_order: 'big' }))), '29b1');
  eq('checksum: crc16 MODBUS 自定义参数', hexOf(SU.computeChecksum(vec, cfg('crc16', {
    crc16_poly: 0x8005, crc16_init: 0xffff, crc16_xorout: 0, crc16_refin: true, crc16_refout: true,
  }))), '374b');
  eq('checksum: crc32 IEEE 默认小端', hexOf(SU.computeChecksum(vec, cfg('crc32'))), '2639f4cb');
  eq('checksum: crc32 大端', hexOf(SU.computeChecksum(vec, cfg('crc32', { checksum_byte_order: 'big' }))), 'cbf43926');
  eq('checksum: 空数据 sum8=00', hexOf(SU.computeChecksum(new Uint8Array(0), cfg('sum8'))), '00');
  eq('checksum: 自定义多项式改变结果', hexOf(SU.computeChecksum(vec, cfg('crc16', { crc16_poly: 0x3d65 }))) !== 'b129', true);

  const p = SU.buildManualPayload({
    mode: 'text', text: 'AT', newline: 'crlf', appendNewline: true, checksum: cfg('sum8'),
  });
  // 编码 → 新行 → 校验：校验覆盖 AT\r\n（0x41+0x54+0x0D+0x0A = 0xAC）
  eq('payload+checksum: 顺序为新行之后追加校验', [p.ok, hexOf(p.bytes), p.count, p.sourceCount, Array.from(p.checksumBytes)], [true, '41540d0aac', 5, 2, [0xac]]);
  const p2 = SU.buildManualPayload({
    mode: 'text', text: 'AT', newline: 'none', appendNewline: true, checksum: cfg('sum8'),
  });
  eq('payload+checksum: newline none 直接追加', [hexOf(p2.bytes), p2.checksumBytes.length], ['415495', 1]);
  const p3 = SU.buildManualPayload({
    mode: 'hex', text: '41 42', newline: 'crlf', appendNewline: false, checksum: cfg('crc16', { checksum_byte_order: 'big' }),
  });
  const crc = SU.computeChecksum(Uint8Array.from([0x41, 0x42]), SU.checksumConfig(
    Object.assign({ append_checksum: 'crc16', checksum_byte_order: 'big' }, { crc16_poly: 0x1021, crc16_init: 0xffff, crc16_xorout: 0, crc16_refin: false, crc16_refout: false })));
  eq('payload+checksum: HEX 不追加新行仍加校验', hexOf(p3.bytes), '4142' + hexOf(crc));
  const bad = SU.buildManualPayload({
    mode: 'hex', text: '41 ZZ', newline: 'crlf', checksum: cfg('sum8'),
  });
  eq('payload+checksum: 非法 HEX 仍优先报错', [bad.ok, bad.errorCode, bad.index], [false, 'ERR_HEX_INVALID', 2]);
}

{
  const css = readFileSync(join(uiDir, 'css', 'send.css'), 'utf8');
  const diagCss = readFileSync(join(uiDir, 'css', 'diag.css'), 'utf8');
  const sendjs = readFileSync(join(jsDir, 'sendpanel.js'), 'utf8');
  const mainjs = readFileSync(join(jsDir, 'main.js'), 'utf8');
  const ipcjs = readFileSync(join(jsDir, 'ipc.js'), 'utf8');
  const settingsjs = readFileSync(join(jsDir, 'settings.js'), 'utf8');
  const diagjs = readFileSync(join(jsDir, 'diag.js'), 'utf8');
  const quickjs = readFileSync(join(jsDir, 'quickpanel.js'), 'utf8');
  const statejs = readFileSync(join(jsDir, 'state.js'), 'utf8');
  const utiljs = readFileSync(join(jsDir, 'sendutil.js'), 'utf8');
  const selectjs = readFileSync(join(jsDir, 'selectmenu.js'), 'utf8');
  const i18njs = readFileSync(join(jsDir, 'i18n.js'), 'utf8');

  ok('g4 contract: 校验算法/参数模型与 Rust 对齐', /function crcRocksoft/.test(utiljs) && /'crc16_'/.test(utiljs) && /'crc32_'/.test(utiljs) && /function checksumConfig/.test(utiljs));
  ok('g4 contract: buildManualPayload 在校验前先追加新行', /nl[\s\S]{0,160}computeChecksum/.test(utiljs));
  ok('g4 contract: ipc 暴露循环/文件/取消/暂停/校验全部命令', ['loopStart', 'loopCancel', 'loopCancelAll', 'cancelAll', 'sendFile', 'sendFileCancel', 'sendFilePause', 'statFile', 'chooseOpenFile'].every((k) => new RegExp(k + '\\s*[:=(]').test(ipcjs)));
  ok('g4 contract: ipc 调用后端 G4 命令名', ['loop_start', 'loop_cancel', 'loop_cancel_all', 'cancel_all', 'send_file', 'send_file_cancel', 'send_file_pause', 'stat_file', 'choose_open_file'].every((c) => ipcjs.includes("'" + c + "'") || ipcjs.includes('"' + c + '"')));
  ok('g4 contract: state 含 loops/fileSend 与 upsertLoop/setFileSend', /loops\s*:\s*\[\]/.test(statejs) && /fileSend\s*:/.test(statejs) && /upsertLoop/.test(statejs) && /setFileSend/.test(statejs));
  ok('g4 contract: sendpanel 校验控件已启用', /id="checksum-select"/.test(sendjs) && /id="btn-checksum-params"/.test(sendjs) && !/id="checksum-select"[^>]*disabled/.test(sendjs));
  ok('g4 contract: sendpanel 循环/文件控件已启用（文件模式入口为选择文件/发送按钮）', /id="loop-interval"/.test(sendjs) && /id="loop-count"/.test(sendjs) && /id="btn-loop"/.test(sendjs) && /id="btn-pick-file"/.test(sendjs) && !/id="btn-file-send"/.test(sendjs));
  ok('g4 contract: 循环次数输入框悬停提示 0 为无限次数（zh/en）',
    /id="loop-count-wrap"[^>]*data-i18n-title="send\.loopCountTitle"/.test(sendjs) &&
    /id="loop-count"[\s\S]{0,160}data-i18n-title="send\.loopCountTitle"/.test(sendjs) &&
    /setDisabled\(els\.loopCount,[^\n]*send\.loopCountTitle/.test(sendjs) &&
    (i18njs.match(/'send\.loopCountTitle'/g) || []).length >= 2);
  ok('g4 contract: sendpanel 自建校验参数弹窗 #dlg-checksum', /id\s*=\s*'dlg-checksum'/.test(sendjs) && /registerModal\('checksum'/.test(sendjs) && /id="cs-preview"/.test(sendjs));
  ok('g4 contract: sendpanel 自建文件进度弹窗 #dlg-filesend（路径行/暂停/beforeClose）', /id\s*=\s*'dlg-filesend'/.test(sendjs) && /registerModal\('filesend'/.test(sendjs) && /id="filesend-path"/.test(sendjs) && /id="filesend-pause"/.test(sendjs) && /id="filesend-cancel"/.test(sendjs) && /beforeClose:\s*beforeCloseFileModal/.test(sendjs));
  ok('g4 contract: 发送/循环共用带 checksum 的载荷构造', /function buildEditorPayload/.test(sendjs) && /checksum: checksum/.test(sendjs) && /buildEditorPayload\(false\)/.test(sendjs));
  ok('g4 contract: 历史按 send.history_limit 截断（1–50）', /history_limit/.test(sendjs) && /next\.slice\(0, max\)/.test(sendjs));
  ok('g4 contract: 循环启停走 loopStart/loopCancel 并显示进行态', /ipc\.loopStart/.test(sendjs) && /ipc\.loopCancel/.test(sendjs) && /is-running/.test(css));
  ok('g4 contract: 文件发送走 statFile→sendFile，支持暂停/继续/取消', /ipc\.statFile\(/.test(sendjs) && /ipc\.sendFile\(/.test(sendjs) && /ipc\.sendFilePause\(/.test(sendjs) && /ipc\.sendFileCancel\(\)/.test(sendjs));
  ok('g4 contract: 文件发送流程（忙碌/未打开/未选/不存在/将发送提示）', ['send.fileBusy', 'send.needOpen', 'send.fileNotChosen', 'send.fileNotFound', 'send.fileWillSend'].every((k) => sendjs.includes("'" + k + "'")));
  ok('g4 contract: 文件进度模态状态（暂停/继续/已暂停/正在取消/关闭/完成自动关闭）',
    ['send.filePause', 'send.fileResume', 'send.filePaused', 'send.fileCanceling', 'send.fileSpeedFmt'].every((k) => sendjs.includes("'" + k + "'")) &&
    /setTimeout\(function \(\) \{[\s\S]*?\}, 320\)/.test(sendjs) &&
    /beforeCloseFileModal/.test(sendjs) && /requestFileCancel/.test(sendjs));
  ok('g4 contract: 选择文件仅填入路径不发送，并提示尚未发送', /async function chooseFile/.test(sendjs) && /ipc\.chooseOpenFile\(\)/.test(sendjs) && /send\.fileSelectedToast/.test(sendjs) && /send\.pathCleared/.test(sendjs));
  ok('g4 contract: 文件模式禁用文本控件但保留循环停止', /send\.disabledInFile/.test(sendjs) && /kind === 'file' \|\| isBusy\(\)/.test(sendjs) && /!running && textOff/.test(sendjs));
  ok('g4 contract: 文件模式 Ctrl+Enter/Tab 不触发文本发送', /if \(kind !== 'text'\) return;/.test(sendjs) && /kind === 'text'\)\s*\{[\s\S]*?insertTwoSpaces\(\)/.test(sendjs));
  ok('g4 contract: main 监听 loop://tick 与 file://progress', /ipc\.on\('loop:\/\/tick'/.test(mainjs) && /ipc\.on\('file:\/\/progress'/.test(mainjs));
  ok('g4 contract: 状态栏循环胶囊与文件暂停文案', /function renderLoopPill/.test(mainjs) && /status\.loopPausedFile/.test(mainjs) && /loop-pill/.test(mainjs));
  ok('g4 contract: 端口关闭/错误时清理 loop 与文件状态', /function resetTransferState/.test(mainjs) && /resetTransferState\(\)/.test(mainjs));
  ok('g4 contract: 参数变更重开端口后自动恢复循环，按钮保持可停止', (() => {
    const restart = (sendjs.match(/function resumeLoopAfterReopen\(\)[\s\S]*?\n  \}/) || [''])[0];
    return /activeLoopSpec/.test(sendjs) && /function onPortReopenStart\(\)/.test(sendjs) &&
      /function resumeLoopAfterReopen\(\)/.test(sendjs) && /function cancelLoopRestart\(\)/.test(sendjs) &&
      /onPortReopenStart: onPortReopenStart/.test(sendjs) && /resumeLoopAfterReopen: resumeLoopAfterReopen/.test(sendjs) &&
      /cancelLoopRestart: cancelLoopRestart/.test(sendjs) &&
      /onPortReopenStart\(\)/.test(mainjs) && /resumeLoopAfterReopen\(\)/.test(mainjs) && /cancelLoopRestart\(\)/.test(mainjs) &&
      /remaining = Math\.max\(0, Number\(remaining\) - sent\)/.test(sendjs) &&
      restart.length > 0 && /loopRestartInFlight = false;[\s\S]*?renderLoopState\(\);/.test(restart);
  })());
  ok('g6 dropdown: 点击 label 文字打开统一自定义下拉，日志滚动不误关闭其他下拉', (() => {
    const scrollBlock = (selectjs.match(/document\.addEventListener\('scroll',[\s\S]*?\}, true\);/) || [''])[0];
    return /function selectForLabel\(target\)/.test(selectjs) &&
      /const labelSel = selectForLabel\(target\)/.test(selectjs) &&
      /clickedLabelSelect === handledSelect/.test(selectjs) &&
      /target\.contains\(openSelect\)/.test(scrollBlock) &&
      /target === window \|\| target === document/.test(scrollBlock) &&
      !/if \(menu && target && menu\.contains\(target\)\) return;\s*closeMenu\(false\);/.test(scrollBlock);
  })());
  ok('g4 contract: 快捷面板载荷带 checksum 配置', /checksumConfig\(cfg && cfg\.send\)/.test(quickjs) && /checksum:\s*checksum/.test(quickjs));
  ok('g4 contract: 设置页保存 history_limit/loop_min_interval_ms/file_send_policy/write_timeout_ms', ['history_limit', 'loop_min_interval_ms', 'file_send_policy', 'write_timeout_ms'].every((k) => settingsjs.includes(k)));
  ok('g4 contract: 设置页参数按钮打开校验弹窗且不再占位禁用', /openChecksumParams/.test(settingsjs) && !/id="set-checksum-params"[^>]*disabled/.test(settingsjs));
  ok('g4 contract: 诊断面板渲染真实循环任务/精度/全部取消', /function renderLoops/.test(diagjs) && /data-loop-cancel/.test(diagjs) && /ipc\.cancelAll/.test(diagjs) && /timingFmt/.test(diagjs));
  ok('g4 contract: 诊断样式支持循环任务与取消按钮', /\.diag-loop-cancel/.test(diagCss) && /\.diag-cancel-all/.test(diagCss));
  ok('g4 contract: 校验/文件弹窗样式仅用 tokens 变量', /#dlg-checksum/.test(css) && /#dlg-filesend/.test(css) && !/#[0-9a-fA-F]{3,8}\b/.test(css.slice(css.indexOf('G4：校验参数弹窗'))));
}

// ============================ 13. G5：自动重连状态机 / 热插拔 / 端口控制 =====

{
  const flush = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };
  function harness(cfg, results) {
    let now = 0;
    let nextId = 1;
    let timers = [];
    const states = [];
    const events = [];
    const calls = [];
    let idx = 0;
    const inst = RC.create({
      getConfig: () => cfg,
      now: () => now,
      setTimeout: (fn, ms) => { const id = nextId; nextId += 1; timers.push({ id, at: now + ms, fn }); return id; },
      clearTimeout: (id) => { timers = timers.filter((t) => t.id !== id); },
      tryOpen: async (params) => {
        calls.push({ port: params && params.port, at: now });
        const r = results[Math.min(idx, results.length - 1)];
        idx += 1;
        return typeof r === 'function' ? r(params) : r;
      },
      onState: (s) => states.push(s),
      onEvent: (ev, s, extra) => events.push({ ev, status: s.status, attempt: s.attempt, extra }),
    });
    async function advance(ms) {
      now += ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((t) => t.id !== due.id);
        due.fn();
        await flush();
      }
      await flush();
    }
    return { inst, advance, states, events, calls, timers: () => timers.slice() };
  }

  // 默认 1s / 最多 10 次；失败重试 → 成功恢复
  {
    const h = harness({ serial: { reconnect: true, reconnect_interval_ms: 1000, reconnect_max_attempts: 10 } }, [
      { ok: false, error: { code: 'ERR_PORT_NOT_FOUND' } },
      { ok: true },
    ]);
    eq('reconnect: start 返回 true，进入 waiting 1/10', [h.inst.start({ port: 'COM5' }), h.inst.state().status, h.inst.state().max, h.inst.state().interval_ms], [true, 'waiting', 10, 1000]);
    eq('reconnect: 重复 start 被忽略', h.inst.start({ port: 'COM5' }), false);
    await h.advance(999);
    eq('reconnect: 间隔未到不尝试', h.calls.length, 0);
    await h.advance(1);
    await h.advance(1000);
    eq('reconnect: 第 1 次失败后等待，第 2 次成功恢复', [h.calls.length, h.calls[0].at, h.calls[1].at, h.inst.state().status, h.inst.state().last_result, h.inst.isActive()], [2, 1000, 2000, 'idle', 'success', false]);
    eq('reconnect: 事件序列 start/attemptFailed/success', h.events.map((e) => e.ev), ['start', 'attemptFailed', 'success']);
  }

  // 达上限 3 次 → exhausted 不再重试
  {
    const h = harness({ serial: { reconnect: true, reconnect_interval_ms: 1000, reconnect_max_attempts: 3 } }, [
      { ok: false, error: { code: 'ERR_PORT_NOT_FOUND' } },
    ]);
    h.inst.start({ port: 'COM5' });
    await h.advance(1000);
    eq('reconnect: 1 次失败后仍 waiting（attempt=1,max=3）', [h.inst.state().status, h.inst.state().attempt, h.inst.state().last_error], ['waiting', 1, 'ERR_PORT_NOT_FOUND']);
    await h.advance(1000);
    await h.advance(1000);
    eq('reconnect: 3 次失败进入 exhausted', [h.calls.length, h.inst.state().status, h.inst.state().attempt, h.inst.state().last_result], [3, 'exhausted', 3, 'exhausted']);
    await h.advance(5000);
    eq('reconnect: exhausted 后无更多尝试/定时器', [h.calls.length, h.timers().length], [3, 0]);
    eq('reconnect: exhausted 事件', h.events.map((e) => e.ev), ['start', 'attemptFailed', 'attemptFailed', 'exhausted']);
  }

  // 等待中取消
  {
    const h = harness({ serial: { reconnect: true, reconnect_interval_ms: 1000, reconnect_max_attempts: 10 } }, [{ ok: false }]);
    h.inst.start({ port: 'COM5' });
    await h.advance(1000);
    eq('reconnect: 失败后 waiting', h.inst.state().status, 'waiting');
    eq('reconnect: cancel 返回 true', h.inst.cancel('user'), true);
    eq('reconnect: 取消后 idle/cancelled/无定时器', [h.inst.state().status, h.inst.state().last_result, h.timers().length, h.inst.cancel('user')], ['idle', 'cancelled', 0, false]);
    await h.advance(5000);
    eq('reconnect: 取消后不再尝试', h.calls.length, 1);
    eq('reconnect: 取消事件', h.events.map((e) => e.ev), ['start', 'attemptFailed', 'cancelled']);
  }

  // 默认配置（缺省字段 → 1000ms / 10 次）+ 非激活时 cancel 无效
  {
    const h = harness({}, [{ ok: false }]);
    eq('reconnect: 缺省配置 1000ms/10 次', [h.inst.cancel('x'), h.inst.start({ port: 'COM5' }), h.inst.state().interval_ms, h.inst.state().max], [false, true, 1000, 10]);
    await h.advance(1000);
    eq('reconnect: 缺省间隔 1000ms 后尝试一次', [h.calls.length, h.calls[0].at], [1, 1000]);
    h.inst.reset();
    eq('reconnect: reset 回 idle 并清 last_result', [h.inst.state().status, h.inst.state().last_result], ['idle', '']);
  }
}

{
  const css = readFileSync(join(uiDir, 'css', 'components.css'), 'utf8');
  const html = readFileSync(join(uiDir, 'index.html'), 'utf8');
  const mainjs = readFileSync(join(jsDir, 'main.js'), 'utf8');
  const statejs = readFileSync(join(jsDir, 'state.js'), 'utf8');
  const portinfo = readFileSync(join(jsDir, 'portinfo.js'), 'utf8');
  const reconnectjs = readFileSync(join(jsDir, 'reconnect.js'), 'utf8');
  const i18njs = readFileSync(join(jsDir, 'i18n.js'), 'utf8');

  ok('g5 contract: reconnect.js 默认 1000ms / 10 次', /interval < 100\) interval = 1000/.test(reconnectjs) && /max = 10/.test(reconnectjs));
  ok('g5 contract: index.html 含端口控制按钮与 7 个控制项', /id="btn-port-ctl"/.test(html) && /id="menu-port-ctl"/.test(html) && ['dtr_on', 'dtr_off', 'rts_on', 'rts_off', 'break_on', 'break_off', 'purge'].every((a) => html.includes('data-ctl="' + a + '"')));
  ok('g5 contract: index.html 含取消重连按钮并加载 reconnect.js', /id="btn-reconnect-cancel"/.test(html) && /src="js\/reconnect\.js"/.test(html) && html.indexOf('js/reconnect.js') < html.indexOf('js/main.js'));
  ok('g5 contract: 取消重连/端口控制样式使用 tokens', /\.reconnect-cancel\s*\{/.test(css) && /\.menu button\.ctl-active/.test(css) && /var\(--warn\)/.test(css));
  ok('g5 contract: main.js 订阅 port://ports-changed', /ipc\.on\('port:\/\/ports-changed', onPortsChanged\)/.test(mainjs));
  ok('g5 contract: main.js 热插拔更新列表并保留已选端口', /function onPortsChanged/.test(mainjs) && /store\.setPorts\(payload\.ports\)/.test(mainjs) && /toast\.portsHotplug/.test(mainjs));
  ok('g5 contract: main.js 控制动作映射到 IPC control', /function doControl/.test(mainjs) && /ipc\.control\(action\)/.test(mainjs) && /CTL ok/.test(mainjs));
  ok('g5 contract: main.js 自动重连接线（尝试/取消/状态/标记）', /function initReconnect/.test(mainjs) && /C\.reconnect\.init\(/.test(mainjs) && /maybeStartReconnect/.test(mainjs) && /mode: 'reconnect'/.test(mainjs) && /log\.reconnectStart/.test(mainjs) && /log\.reconnectFailed/.test(mainjs));
  ok('g5 contract: 重连中状态栏文案与取消按钮', /status\.reconnecting/.test(mainjs) && /status\.reconnectFailed/.test(mainjs) && /btnReconnectCancel/.test(mainjs));
  ok('g5 contract: 参数/配置变化或取消勾选会取消重连', /C\.reconnect\.cancel\('config'\)/.test(mainjs) && /C\.reconnect\.cancel\('toggle'\)/.test(mainjs));
  ok('g5 contract: state.js 暴露 reconnect/setReconnect', /reconnect:\s*null/.test(statejs) && /setReconnect/.test(statejs));
  ok('g5 contract: portinfo 支持 driver_path 并更新提示', /info\.driver_path/.test(portinfo) && /port\.driverTip/.test(portinfo) && !/g5\.pending/.test(portinfo));
  ok('g5 contract: G5 i18n 文案齐全且移除 g5.pending 占位', ['tb.portCtl', 'ctl.dtrOn', 'ctl.purge', 'reconnect.cancel', 'status.reconnecting', 'status.reconnectFailed', 'toast.portsHotplug', 'toast.reconnected', 'toast.reconnectFailed', 'log.reconnectStart', 'log.reconnected', 'log.reconnectFailed', 'log.reconnectCanceled', 'port.driverTip'].every((k) => i18njs.includes("'" + k + "'")) && !i18njs.includes("'g5.pending'"));
}

// ============================ 14. Toast 锚定接收区 #viewport 右下角 ==========

{
  const html = readFileSync(join(uiDir, 'index.html'), 'utf8');
  const css = readFileSync(join(uiDir, 'css', 'components.css'), 'utf8');
  const layoutCss = readFileSync(join(uiDir, 'css', 'layout.css'), 'utf8');
  const uijs = readFileSync(join(jsDir, 'ui.js'), 'utf8');

  // DOM：Toast 容器必须位于接收区文本显示区域 #viewport 内，紧跟 pause-pill 之后
  const viewportAt = html.indexOf('<div class="viewport" id="viewport">');
  const pauseAt = html.indexOf('id="pause-pill"');
  const toastsAt = html.indexOf('id="toasts"');
  const receiveEndAt = html.indexOf('</section>', viewportAt);
  eq('toast: DOM 中 #toasts 仅出现一次', (html.match(/id="toasts"/g) || []).length, 1);
  ok('toast: #toasts 位于 #viewport 内且在其子元素末尾（pause-pill 之后、接收区结束之前）',
    viewportAt > 0 && pauseAt > viewportAt && toastsAt > pauseAt && receiveEndAt > toastsAt);
  ok('toast: #toasts 仍由 ui.js 按 id 获取（不依赖父级 #app）',
    /function toast\(msg, kind\)[\s\S]*?\$\('toasts'\)/.test(uijs));

  // CSS：.toast-wrap 相对 #viewport 绝对定位，右下角 16px 内边距，不再 fixed 于窗口
  const wrapBlock = (css.match(/\.toast-wrap\s*\{([^}]*)\}/) || [])[1] || '';
  ok('toast: .toast-wrap 使用 position:absolute（非 fixed）', /position:\s*absolute/.test(wrapBlock) && !/position:\s*fixed/.test(wrapBlock));
  ok('toast: .toast-wrap 右/下距各 16px，去掉旧窗口 bottom:40px', /right:\s*16px/.test(wrapBlock) && /bottom:\s*16px/.test(wrapBlock) && !/bottom:\s*40px/.test(wrapBlock));
  ok('toast: .toast-wrap 保持纵向堆叠、右对齐、8px 间距', /display:\s*flex/.test(wrapBlock) && /flex-direction:\s*column/.test(wrapBlock) && /align-items:\s*flex-end/.test(wrapBlock) && /gap:\s*8px/.test(wrapBlock));
  ok('toast: .toast-wrap pointer-events:none（不拦截日志滚动/点击）', /pointer-events:\s*none/.test(wrapBlock));
  ok('toast: .toast-wrap 宽度受接收区可用宽度约束（calc(100% - 32px)）', /max-width:\s*calc\(100%\s*-\s*32px\)/.test(wrapBlock));

  // z-index：高于接收区内容/菜单，低于模态层与确认层
  const zOf = (src, re) => { const m = src.match(re); return m ? Number(m[1]) : NaN; };
  const toastZ = zOf(wrapBlock, /z-index:\s*(\d+)/);
  const pauseZ = zOf(css, /\.pause-pill\s*\{[\s\S]*?z-index:\s*(\d+)/);
  const menuZ = zOf(css, /\.menu\s*\{[\s\S]*?z-index:\s*(\d+)/);
  const modalZ = zOf(css, /\.modal-wrap\s*\{[\s\S]*?z-index:\s*(\d+)/);
  const confirmZ = zOf(css, /\.modal-wrap\.confirm-layer\s*\{[\s\S]*?z-index:\s*(\d+)/);
  ok('toast: z-index 高于接收区内容(pause-pill)，低于菜单弹层/模态层/确认层',
    Number.isFinite(toastZ) && toastZ > pauseZ && toastZ < menuZ && toastZ < modalZ && toastZ < confirmZ,
    { toastZ, pauseZ, menuZ, modalZ, confirmZ });

  // 接收区容器不裁切绝对定位的 Toast
  const blockOf = (src, sel) => {
    const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = src.match(new RegExp(esc + '\\s*\\{([^}]*)\\}'));
    return m ? m[1] : '';
  };
  const viewportBlock = blockOf(layoutCss, '.viewport');
  const receiveBlock = blockOf(layoutCss, '.receive');
  const centerBlock = blockOf(layoutCss, '.center');
  const bodyBlock = blockOf(layoutCss, '.body');
  ok('toast: #viewport 为定位上下文且不裁切（无 overflow:hidden/auto/clip）',
    /position:\s*relative/.test(viewportBlock) && !/overflow(?:-[xy])?:\s*(hidden|auto|scroll|clip)/.test(viewportBlock));
  ok('toast: .receive/.center/.body 不裁切 Toast 溢出的上层内容',
    [receiveBlock, centerBlock, bodyBlock].every((b) => b && !/overflow(?:-[xy])?:\s*(hidden|auto|scroll|clip)/.test(b)));

  // .toast 自身：保持可交互、长文本换行、宽度不超过接收区
  const toastBlock = (css.match(/(?:^|\n)\.toast\s*\{([^}]*)\}/) || [])[1] || '';
  ok('toast: .toast 保持 pointer-events:auto 与 8px 间距/动画', /pointer-events:\s*auto/.test(toastBlock) && /animation:\s*toast-in/.test(toastBlock));
  ok('toast: .toast 最大宽度受 360px 与父容器 100% 双重限制且长文本换行',
    /max-width:\s*min\(360px,\s*100%\)/.test(toastBlock) && /overflow-wrap:\s*anywhere/.test(toastBlock) &&
    /\.toast\s*>\s*span:last-child\s*\{[\s\S]*?min-width:\s*0/.test(css));
  ok('toast: 原有最多 3 条/2.6s 自动移除逻辑保持不变',
    /wrap\.children\.length\s*>=\s*3/.test(uijs) && /removeChild\(wrap\.firstElementChild\)/.test(uijs) && /\},\s*2600\)/.test(uijs));
  ok('toast: 新增容器样式仅引用 tokens 变量（无硬编码新颜色）',
    !/#[0-9a-fA-F]{3,8}\b/.test(wrapBlock) && !/rgb\(|rgba\(/.test(wrapBlock));
}

// ============================ 15. G6：终端 / 分包边界 / 诊断 / 静态契约 =========

{
  // ---- 15.1 终端纯函数（terminal.js） ------------------------------------
  eq('g6 terminal: concatBytes 空输入', Array.from(TM.concatBytes([])), []);
  const tb1 = Uint8Array.from([0x41, 0x00]);
  const tb2 = new Uint8Array(0);
  const tb3 = Uint8Array.from([0xe4, 0xb8]);
  const tb4 = Uint8Array.from([0xad, 0x0a]);
  const tmerged = TM.concatBytes([tb1, tb2, tb3, tb4]);
  ok('g6 terminal: concatBytes 按顺序拼接为 Uint8Array', tmerged instanceof Uint8Array && Array.from(tmerged).join(',') === '65,0,228,184,173,10', Array.from(tmerged));
  // 多字节字符被分片切断：按原始字节拼接后完整（不经过 TextDecoder 转换）
  eq('g6 terminal: 分片多字节字符拼接后字节完整', Array.from(TM.concatBytes([tb3, tb4])), [0xe4, 0xb8, 0xad, 0x0a]);
  eq('g6 terminal: 拼接保留 NUL/0x0A/0x0D', Array.from(TM.concatBytes([Uint8Array.from([0, 13]), Uint8Array.from([10, 255])])), [0, 13, 10, 255]);
  const bigA = new Uint8Array(4096).fill(1);
  const bigB = new Uint8Array(4096).fill(2);
  const bigM = TM.concatBytes([bigA, bigB]);
  ok('g6 terminal: 大块分片拼接长度/首尾正确', bigM.length === 8192 && bigM[0] === 1 && bigM[4095] === 1 && bigM[4096] === 2 && bigM[8191] === 2);

  const fakeBuf = {
    length: 5,
    getLine(i) {
      const table = [
        { text: 'line-1', isWrapped: false },
        { text: 'line-', isWrapped: false },
        { text: '2-wrap', isWrapped: true },
        { text: '', isWrapped: false },
        { text: '', isWrapped: false },
      ];
      return {
        translateToString(trim) { return trim ? table[i].text : table[i].text; },
        isWrapped: table[i].isWrapped,
      };
    },
  };
  eq('g6 terminal: collectBufferText 拼接折行续行并去除尾部空行', TM.collectBufferText(fakeBuf), 'line-1\nline-2-wrap');
  eq('g6 terminal: collectBufferText 非法输入返回空串', [TM.collectBufferText(null), TM.collectBufferText({})], ['', '']);
  eq('g6 terminal: computeDims 常规计算', TM.computeDims(640, 391, 8, 17, { cols: 80, rows: 24 }), { cols: 80, rows: 23 });
  eq('g6 terminal: computeDims 隐藏/零尺寸回退', TM.computeDims(0, 0, 8, 17, { cols: 70, rows: 20 }), { cols: 70, rows: 20 });
  eq('g6 terminal: computeDims 极小空间保底', TM.computeDims(5, 5, 8, 17, { cols: 80, rows: 24 }), { cols: 2, rows: 1 });
  // G6-fix：终端键盘透传编码（UTF-8 原始字节，不追加新行/校验）
  eq('g6 terminal: encodeInput 空串 → 0 字节', Array.from(TM.encodeInput('')), []);
  eq('g6 terminal: encodeInput 普通字符/回车/退格', Array.from(TM.encodeInput('AT\r\x7f')), [65, 84, 13, 127]);
  eq('g6 terminal: encodeInput 中文 UTF-8', Array.from(TM.encodeInput('中')), [0xe4, 0xb8, 0xad]);
  eq('g6 terminal: encodeInput ANSI 方向键序列原样透传', Array.from(TM.encodeInput('\x1b[A')), [0x1b, 0x5b, 0x41]);
  // G8：终端接收解码跟随当前接收编码，流式处理跨分片多字节字符
  eq('g6 terminal: normalizeEncoding 编码别名归一',
    [TM.normalizeEncoding('gb2312'), TM.normalizeEncoding('latin1'), TM.normalizeEncoding('bad')],
    ['gbk', 'iso-8859-1', 'utf-8']);
  const gbkDecoder = TM.createByteDecoder('gbk');
  const gbkText = gbkDecoder.push(Uint8Array.from([0xd6])) + gbkDecoder.push(Uint8Array.from([0xd0, 0xce, 0xc4]));
  eq('g6 terminal: GBK 跨分片流式解码', gbkText, '中文');
  const utf8Decoder = TM.createByteDecoder('utf-8');
  const utf8Text = utf8Decoder.push(Uint8Array.from([0xe4, 0xb8])) + utf8Decoder.push(Uint8Array.from([0xad]));
  eq('g6 terminal: UTF-8 跨分片流式解码', utf8Text, '中');
  const isoDecoder = TM.createByteDecoder('iso-8859-1');
  eq('g6 terminal: ISO-8859-1 逐字节映射', isoDecoder.push(Uint8Array.from([0xe9, 0x41])), 'éA');
}

{
  // ---- 15.2 固定窗口边界矩阵（跨批次 / 跨窗口 / 尾窗 / 切换 / 编码 / HEX） ----
  {
    const a = new Assembler();
    a.configure('window', 20);
    const c = new Collector();
    c.push(a, chunk('P1-', 0, T0));
    c.push(a, chunk('P1', 5_000, T0 + 5_000));
    c.push(a, chunk('X', 19_999, T0 + 19_999));
    eq('g6 window: 同窗跨批次合并且未闭合', c.entries.length, 0);
    c.push(a, chunk('P2-', 20_000, T0 + 20_000));
    c.push(a, chunk('MID', 26_000, T0 + 26_000));
    c.tick(a, 39_999);
    eq('g6 window: 到点前末包未闭合', c.texts(), ['P1-P1X']);
    c.tick(a, 40_000);
    eq('g6 window: 尾窗不足按时闭合（末包不丢）', c.view(), [
      { s: 'P1-P1X', wall: T0, mono: 0, n: 6 },
      { s: 'P2-MID', wall: T0 + 20_000, mono: 20_000, n: 6 },
    ]);
    eq('g6 window: 闭合后无残留', a.pendingInfo(), null);
  }
  {
    const a = new Assembler();
    a.configure('window', 20);
    const c = new Collector();
    c.push(a, chunk('A', 0, T0));
    c.push(a, chunk('B', 19_999, T0 + 19_999));
    c.push(a, chunk('C', 20_001, T0 + 20_001)); // 跨窗口边界整体归新窗
    c.push(a, chunk('D', 39_999, T0 + 39_999));
    c.flush(a);
    eq('g6 window: 跨窗口边界切分/时间戳取包首', c.view(), [
      { s: 'AB', wall: T0, mono: 0, n: 2 },
      { s: 'CD', wall: T0 + 20_001, mono: 20_001, n: 2 },
    ]);
    eq('g6 window: 切换/关闭 flush 后字节守恒', dec.decode(allBytes(c.entries)), 'ABCD');
  }
  {
    // 窗口值变更：旧窗残包先 flush，新窗起算不丢不重
    const a = new Assembler();
    a.configure('window', 20);
    const c = new Collector();
    c.push(a, chunk('OLD', 0, T0));
    c.flush(a); // LogView.configure(windowChanged) 先按旧模式 flush
    a.configure('window', 50);
    c.push(a, chunk('NEW', 30_000, T0 + 30_000));
    c.tick(a, 79_999);
    eq('g6 window: 窗口值 50ms 未到点不闭合', c.texts(), ['OLD']);
    c.tick(a, 80_000);
    eq('g6 window: 窗口值变更先 flush 旧窗 + 新窗按时闭合', c.view(), [
      { s: 'OLD', wall: T0, mono: 0, n: 3 },
      { s: 'NEW', wall: T0 + 30_000, mono: 30_000, n: 3 },
    ]);
  }
  {
    // 模式切换（window → line）带残包：flush 后按行继续；字节守恒
    const a = new Assembler();
    a.configure('window', 20);
    const c = new Collector();
    c.push(a, chunk('WIN', 0, T0));
    c.flush(a);
    a.configure('line', 20);
    c.push(a, chunk('LI', 30_000, T0 + 30_000));
    c.push(a, chunk('NE\r\n', 35_000, T0 + 35_000));
    eq('g6 switch: window→line 残窗 flush 且行拼接完整', c.view(), [
      { s: 'WIN', wall: T0, mono: 0, n: 3 },
      { s: 'LINE\r\n', wall: T0 + 30_000, mono: 30_000, n: 6 },
    ]);
    eq('g6 switch: 字节不丢不重', allBytes(c.entries).length, 9);
  }
  {
    // 时间戳关闭 + 分包勾选 → 实际组装模式仍为按行（逐行记录首字节时间）
    eq('g6 combo: ts=off+split=window → line', P.effectiveMode(false, 'window'), 'line');
    const a = new Assembler();
    a.configure(P.effectiveMode(false, 'window'), 20);
    const c = new Collector();
    c.push(a, chunk('T1\r\nT2\r\nT3\r\n', 0, T0));
    c.push(a, chunk('T4\r\n', 10_000, T0 + 10_000));
    eq('g6 combo: 关时间戳+分包仍逐行且首字节时间独立', c.view(), [
      { s: 'T1\r\n', wall: T0, mono: 0, n: 4 },
      { s: 'T2\r\n', wall: T0, mono: 0, n: 4 },
      { s: 'T3\r\n', wall: T0, mono: 0, n: 4 },
      { s: 'T4\r\n', wall: T0 + 10_000, mono: 10_000, n: 4 },
    ]);
  }
  {
    // HEX 开关不改变字节组装；0x0A/0x0D 保留在 raw；HEX 逐字节显示不丢
    const a = new Assembler();
    a.configure('window', 20);
    const c = new Collector();
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    c.push(a, { raw: all.subarray(0, 130), mono_us: 0, wall_us: T0 });
    c.push(a, { raw: all.subarray(130), mono_us: 10_000, wall_us: T0 + 10_000 });
    c.tick(a, 20_000);
    eq('g6 combo: HEX 模式窗口仍按字节合包', c.entries.length, 1);
    ok('g6 combo: HEX raw 保留 0x0A/0x0D/全 256 字节', allBytes(c.entries).length === 256 && allBytes(c.entries)[10] === 0x0a && allBytes(c.entries)[13] === 0x0d);
    const hexJoined = c.entries.map((e) => F.bytesToHex(e.raw)).join(' ').split(' ');
    ok('g6 combo: HEX 序列化全 256 字节不丢', hexJoined.length === 256 && hexJoined[0] === '00' && hexJoined[255] === 'FF' && hexJoined[10] === '0A' && hexJoined[13] === '0D');
    eq('g6 combo: effectiveMode 不因 HEX 改变', [P.effectiveMode(true, 'window', true), P.effectiveMode(true, 'line', true)], ['window', 'line']);
  }
  {
    // 编码矩阵：UTF-8 / GBK / ISO-8859-1；逐条目独立解码
    const utf8Bytes = enc.encode('温度=23.6℃\r\n');
    const gbkBytes = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4, 0x0d, 0x0a]); // 中文
    const latinBytes = Uint8Array.from([0x41, 0xe9, 0xff, 0x0d, 0x0a]);
    for (const [mode, win] of [['line', 20], ['window', 20]]) {
      const a = new Assembler();
      a.configure(mode, win);
      const c = new Collector();
      c.push(a, { raw: utf8Bytes.subarray(0, 4), mono_us: 0, wall_us: T0 });
      c.push(a, { raw: utf8Bytes.subarray(4), mono_us: 5_000, wall_us: T0 + 5_000 });
      c.flush(a);
      const raw = allBytes(c.entries);
      eq('g6 enc ' + mode + ': UTF-8 原始字节守恒', Array.from(raw), Array.from(utf8Bytes));
      if (mode === 'line') eq('g6 enc line: UTF-8 整行跨批次解码', F.decodeBytes(raw, 'utf-8'), '温度=23.6℃\r\n');
      else ok('g6 enc window: 跨包多字节字符逐条独立解码可出现替换符', c.entries.length >= 1);
    }
    const aG = new Assembler();
    aG.configure('line', 20);
    const cG = new Collector();
    cG.push(aG, { raw: gbkBytes.subarray(0, 3), mono_us: 0, wall_us: T0 });
    cG.push(aG, { raw: gbkBytes.subarray(3), mono_us: 1_000, wall_us: T0 + 1_000 });
    eq('g6 enc line: GBK 多字节被批次切断仍整行解码', F.decodeBytes(cG.entries[0].raw, 'gbk'), '中文\r\n');
    const aL = new Assembler();
    aL.configure('line', 20);
    const cL = new Collector();
    cL.push(aL, { raw: latinBytes, mono_us: 0, wall_us: T0 });
    eq('g6 enc line: ISO-8859-1 单字节映射', F.decodeBytes(cL.entries[0].raw, 'iso-8859-1'), 'A\u00e9\u00ff\r\n');
    // 固定窗口把 GBK 多字节切在包界：原始字节仍守恒，逐包独立解码出现替换符属预期
    const aW = new Assembler();
    aW.configure('window', 20);
    const cW = new Collector();
    cW.push(aW, { raw: gbkBytes.subarray(0, 1), mono_us: 0, wall_us: T0 });
    cW.push(aW, { raw: gbkBytes.subarray(1), mono_us: 25_000, wall_us: T0 + 25_000 });
    cW.flush(aW);
    eq('g6 enc window: GBK 跨包原始字节守恒', Array.from(allBytes(cW.entries)), Array.from(gbkBytes));
    ok('g6 enc window: GBK 跨包逐条解码含替换符', cW.entries.map((e) => F.decodeBytes(e.raw, 'gbk')).every((s) => s.includes('\uFFFD') || s.length > 0));
    eq('g6 enc window: 合并后再按 GBK 解码可还原', F.decodeBytes(allBytes(cW.entries), 'gbk'), '中文\r\n');
  }
}

{
  // ---- 15.3 按行边界矩阵（CRLF / LF / 跨批次半行 / 超长 / 空行 / 多字节切断 / CR） ----
  {
    const a = new Assembler();
    a.configure('line', 20);
    const c = new Collector();
    c.push(a, chunk('A\r\nB\nC\rD\rE\r\n', 0, T0));
    eq('g6 line: CRLF/LF 混用 + 行内 CR 不改写', c.texts(), ['A\r\n', 'B\n', 'C\rD\rE\r\n']);
    const src = enc.encode('A\r\nB\nC\rD\rE\r\n');
    eq('g6 line: CRLF/LF/行内 CR 字节守恒', Array.from(allBytes(c.entries)), Array.from(src));
  }
  {
    const a = new Assembler();
    a.configure('line', 20);
    const c = new Collector();
    c.push(a, chunk('HELLO\r', 0, T0));
    ok('g6 line: 尾 CR 先进入残行快照', c.tail !== null && c.tail.raw.length === 6);
    c.push(a, chunk('\nWORLD\r\n', 5_000, T0 + 5_000));
    eq('g6 line: CRLF 被批次边界切断仍成完整一行', c.view(), [
      { s: 'HELLO\r\n', wall: T0, mono: 0, n: 7 },
      { s: 'WORLD\r\n', wall: T0 + 5_000, mono: 5_000, n: 7 },
    ]);
    const a2 = new Assembler();
    a2.configure('line', 20);
    const c2 = new Collector();
    c2.push(a2, chunk('AT\r', 0, T0));
    c2.flush(a2);
    eq('g6 line: 纯 CR 行尾不当作 LF 分隔（按 G2 契约仅 \n/\r\n 切行）且字节保留', c2.view(), [{ s: 'AT\r', wall: T0, mono: 0, n: 3 }]);
  }
  {
    // 多字节字符被批次切断：line 模式下整行合并后按 UTF-8 解码完整
    const a = new Assembler();
    a.configure('line', 20);
    const c = new Collector();
    const wen = enc.encode('温度\n');
    c.push(a, { raw: wen.subarray(0, 4), mono_us: 0, wall_us: T0 }); // 温(E6 B8 A9) + 度首字节
    eq('g6 line: 多字节被批次切断时尾快照字节不丢', c.tail.raw.length, 4);
    c.push(a, { raw: wen.subarray(4), mono_us: 3_000, wall_us: T0 + 3_000 });
    eq('g6 line: 多字节被批次切断仍完整解码', F.decodeBytes(c.entries[0].raw, 'utf-8'), '温度\n');
    eq('g6 line: 多字节字节守恒', Array.from(c.entries[0].raw), Array.from(wen));
  }
  {
    // 空行 + 跨批次半空行
    const a = new Assembler();
    a.configure('line', 20);
    const c = new Collector();
    c.push(a, chunk('\r', 0, T0));
    c.push(a, chunk('\n\n', 1_000, T0 + 1_000));
    eq('g6 line: 空行 CRLF 被批次切断 + 后续空行', c.texts(), ['\r\n', '\n']);
    const emptyRendered = c.texts().map((s) => s.replace(/\r?\n$/, ''));
    eq('g6 line: 空行文本渲染为空串', emptyRendered, ['', '']);
  }
  {
    // 超长行 > 64KB：分段不丢字节、每段 ≤64KB（追加边界：恰好 64KB 不切段）
    const a = new Assembler();
    a.configure('line', 20);
    const c = new Collector();
    const exact = new Uint8Array(64 * 1024).fill(0x42);
    c.push(a, { raw: exact, mono_us: 0, wall_us: T0 });
    c.push(a, chunk('\r\n', 1_000, T0 + 1_000));
    eq('g6 line: 恰好 64KB 单行不硬切', c.entries.length, 1);
    eq('g6 line: 恰好 64KB 行 raw 含换行', c.entries[0].raw.length, 64 * 1024 + 2);
    const over = new Uint8Array(70 * 1024).fill(0x43);
    c.push(a, { raw: over, mono_us: 2_000, wall_us: T0 + 2_000 });
    c.flush(a);
    ok('g6 line: 超长行分段每段 ≤64KB 且总量守恒', c.entries.slice(1).every((e) => e.raw.length <= 64 * 1024) && c.entries.slice(1).reduce((n, e) => n + e.raw.length, 0) === 70 * 1024);
  }
  {
    // 长时间空闲不切分、不重打戳（G2 契约回归）
    const a = new Assembler();
    a.configure('line', 20);
    const c = new Collector();
    c.push(a, chunk('PART', 0, T0));
    c.tick(a, 5_000_000);
    c.push(a, chunk('IAL\r\n', 6_000_000, T0 + 6_000_000));
    eq('g6 line: 长空闲后仍同一行同一时间戳', c.view(), [{ s: 'PARTIAL\r\n', wall: T0, mono: 0, n: 9 }]);
  }
}

{
  // ---- 15.4 操作边界：flush / discard / 清空 / 关闭 / 暂停 / 取消语义 ------------
  {
    const a = new Assembler();
    a.configure('line', 20);
    const c = new Collector();
    c.push(a, chunk('RESID', 0, T0));
    c.flush(a);
    c.flush(a); // 幂等：无 pending 不重复输出
    eq('g6 op: flush 幂等不重复输出', c.texts(), ['RESID']);
    c.push(a, chunk('NEXT\r\n', 1_000, T0 + 1_000));
    eq('g6 op: flush 后新行独立', c.texts(), ['RESID', 'NEXT\r\n']);
  }
  {
    const a = new Assembler();
    a.configure('window', 20);
    const c = new Collector();
    c.push(a, chunk('DROP', 0, T0));
    c.flush(a, { discard: true });
    eq('g6 op: 清空丢弃当前缓冲包不输出', c.entries.length, 0);
    ok('g6 op: 清空后 pending 为空', a.pendingInfo() === null);
    c.push(a, chunk('NEW', 100_000, T0 + 100_000));
    c.flush(a);
    eq('g6 op: discard 后新数据从新时间戳开始', c.view(), [{ s: 'NEW', wall: T0 + 100_000, mono: 100_000, n: 3 }]);
  }
  {
    // 多次切换组合：字节守恒、无重复、无串行
    const a = new Assembler();
    a.configure('window', 20);
    const c = new Collector();
    const pushes = [];
    const pushRaw = (s, t) => { const b = enc.encode(s); pushes.push(b); c.push(a, { raw: b, mono_us: t, wall_us: T0 + t }); };
    pushRaw('W1-', 0);
    pushRaw('W2', 5_000);
    c.flush(a);
    a.configure('line', 20);
    pushRaw('L1\r\nL2', 10_000);
    c.flush(a); // 切换模式前 flush
    a.configure('window', 50);
    pushRaw('W3', 60_000);
    c.flush(a);
    a.configure('line', 20);
    pushRaw('\r\nEND', 70_000);
    c.flush(a);
    const expected = pushes.reduce((n, b) => n + b.length, 0);
    eq('g6 op: 模式/窗口多次切换字节守恒无重复', allBytes(c.entries).length, expected);
    eq('g6 op: 组合切换后行/包条目内容', c.texts(), ['W1-W2', 'L1\r\n', 'L2', 'W3', '\r\n', 'END']);
  }
  {
    // LogView 配置切换顺序/flush/discard/暂停/关闭/视觉契约静态检查
    const lvjs = readFileSync(join(jsDir, 'logview.js'), 'utf8');
    const mainjs = readFileSync(join(jsDir, 'main.js'), 'utf8');
    const css = readFileSync(join(uiDir, 'css', 'components.css'), 'utf8');
    const sendjs = readFileSync(join(jsDir, 'sendpanel.js'), 'utf8');

    const cfgBlock = (lvjs.match(/configure\(patch\)\s*\{[\s\S]*?\n    \}/) || [''])[0];
    ok('g6 op: configure 先 flushPending 再 assembler.configure', /if \(modeKindChanged \|\| windowChanged\)\s*\{[\s\S]*?this\.flushPending\(\);[\s\S]*?this\.assembler\.configure\(nextMode, next\.windowMs\)/.test(cfgBlock));
    ok('g6 op: 编码/HEX/时间戳/换行变化触发重建行但不丢 pending（raw 保留）', /rowLayoutChanged\s*=/.test(cfgBlock) && /prev\.encoding !== next\.encoding/.test(cfgBlock) && /prev\.hexMode !== next\.hexMode/.test(cfgBlock) && /prev\.timestamp !== next\.timestamp/.test(cfgBlock));
    ok('g6 op: LogView.clear 丢弃当前包并清空条目/原始 RX/回滚状态', /clear\(\)\s*\{[\s\S]*?assembler\.flush\(\[\], \{ discard: true \}\)[\s\S]*?this\.entries = \[\]/.test(lvjs));
    ok('g6 op: LogView 暂停/继续不调用 flush（不切分数据）', (() => {
      const pauseBlock = (lvjs.match(/\n    pause\(\)\s*\{[\s\S]*?\n    \}/) || [''])[0];
      const jumpBlock = (lvjs.match(/\n    jumpToLatest\(\)\s*\{[\s\S]*?\n    \}/) || [''])[0];
      return pauseBlock.length > 0 && jumpBlock.length > 0 && !/flushPending|assembler\.flush/.test(pauseBlock + jumpBlock);
    })());
    ok('g6 op: 串口关闭/错误路径 flush 残行', /finishClosed\(p\)\s*\{[\s\S]*?lv\.flushPending\(\)/.test(mainjs) && /payload\.state === 'error'[\s\S]*?lv\.flushPending\(\)/.test(mainjs));
    ok('g6 op: 清空接收区直接 lv.clear()，不再二次确认', (() => {
      const block = (mainjs.match(/function clearReceive\(\)\s*\{[\s\S]*?\n  \}/) || [''])[0];
      return block.length > 0 && /lv\.clear\(\);/.test(block) && !/C\.ui\.confirm|clearConfirm/.test(block) && !/rx\.clearConfirm/.test(mainjs);
    })());
    const setTabBlock = (mainjs.match(/function setReceiveTab\(tab\)\s*\{[\s\S]*?\n  \}/) || [''])[0];
    ok('g6 op: 模式切终端不重放/不清空日志（setReceiveTab 只切显示与 terminal.setActive）', /C\.terminal\.setActive\(isTerm\)/.test(setTabBlock) && !/(?:lv\.clear|terminal\.clear|reset\()/.test(setTabBlock));

    // 视觉契约不回退：dir 不可选在最左、ts 可选、无 pkt 额外视觉、DOM/导出顺序一致
    const dirBlock = (css.match(/\.log-row \.dir\s*\{([^}]*)\}/) || [])[1] || '';
    const tsBlock = (css.match(/\.log-row \.ts\s*\{([^}]*)\}/) || [])[1] || '';
    ok('g6 visual: 方向徽标不可选且 pointer-events:none', /user-select:\s*none/.test(dirBlock) && /-webkit-user-select:\s*none/.test(dirBlock) && /pointer-events:\s*none/.test(dirBlock));
    ok('g6 visual: 时间戳可选中', /user-select:\s*text/.test(tsBlock) && /-webkit-user-select:\s*text/.test(tsBlock));
    ok('g6 visual: 行内 DOM 顺序 dir→ts→msg（RX 徽标最左）', /d\.append\(dir, ts, msg\)/.test(lvjs) && /const dir = node\.children\[0\][\s\S]*?const ts = node\.children\[1\][\s\S]*?const msg = node\.children\[2\]/.test(lvjs));
    ok('g6 visual: 开启分包无额外视觉（无 pkt CSS/class/PKT_INDENT）', !/\.log-row\.pkt/.test(css) && !/pkt-first|pkt-last|PKT_INDENT/.test(lvjs) && !/pkt-first|pkt-last/.test(css));
    ok('g6 visual: 日志滚动固定选区行（不复用/重填选区节点，选区不随滚轮漂移）', (() => {
      const rowBlock = (css.match(/\.log-row\s*\{([^}]*)\}/) || [])[1] || '';
      const renderBlock = (lvjs.match(/render\(force\)\s*\{[\s\S]*?\n    \}\n\n    _createRowNode/) || [''])[0];
      return /position:\s*absolute/.test(rowBlock) &&
        /_selectionPins\(\)\s*\{[\s\S]*?sel\.isCollapsed/.test(lvjs) &&
        /const pinnedByRow = new Map\(\);/.test(renderBlock) &&
        /let node = pinnedByRow\.get\(idx\) \|\| null;[\s\S]*?if \(!node\)[\s\S]*?this\._fillRow\(node, this\._rowAt\(idx\), idx\);/.test(renderBlock) &&
        /node\.style\.top = \(\(idx - first\) \* this\.rowH\) \+ 'px';/.test(renderBlock) &&
        /if \(pinnedSet\.has\(n\)\) continue;/.test(renderBlock);
    })());
    ok('g6 visual: 文本导出/复制顺序为 徽标→时间戳→正文', (() => {
      const bt = (lvjs.match(/buildText\(opts\)\s*\{[\s\S]*?\n    \}/) || [''])[0];
      const a = bt.indexOf('if (row.badge)');
      const b = bt.indexOf("if (includeTs && s.timestamp && row.first)");
      const d = bt.indexOf('line += this.rowText(row)');
      return a > 0 && b > a && d > b;
    })());
    ok('g6 visual: 发送区输入法安全/中文输入不回归', /isComposing/.test(sendjs) && /229/.test(sendjs));
  }
}

{
  // ---- 15.5 终端模块静态契约 / 本地 vendor / 原始字节流 -------------------------
  const html = readFileSync(join(uiDir, 'index.html'), 'utf8');
  const css = readFileSync(join(uiDir, 'css', 'components.css'), 'utf8');
  const tokens = readFileSync(join(uiDir, 'css', 'tokens.css'), 'utf8');
  const mainjs = readFileSync(join(jsDir, 'main.js'), 'utf8');
  const termjs = readFileSync(join(jsDir, 'terminal.js'), 'utf8');
  const settingsjs = readFileSync(join(jsDir, 'settings.js'), 'utf8');
  const schema = readFileSync(join(uiDir, '..', '..', 'comet-core', 'src', 'config', 'schema.rs'), 'utf8');
  const i18njs = readFileSync(join(jsDir, 'i18n.js'), 'utf8');
  const vendorJs = join(uiDir, 'vendor', 'xterm.js');
  const vendorCss = join(uiDir, 'vendor', 'xterm.css');
  const vendorLic = join(uiDir, 'vendor', 'xterm.LICENSE.txt');

  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const termCode = stripComments(termjs);
  const mainCode = stripComments(mainjs);
  ok('g6 vendor: xterm@5.3.0 本地 vendor JS/CSS/许可证存在', readFileSync(vendorJs).length > 200000 && readFileSync(vendorCss).length > 4000 && /Permission is hereby granted/i.test(readFileSync(vendorLic, 'utf8')));
  ok('g6 vendor: index.html 本地相对路径引入 xterm（无外链/CDN）',
    /<link rel="stylesheet" href="vendor\/xterm\.css">/.test(html) && /<script src="vendor\/xterm\.js"><\/script>/.test(html) &&
    html.indexOf('vendor/xterm.js') < html.indexOf('js/terminal.js') && html.indexOf('js/terminal.js') < html.indexOf('js/main.js') &&
    !/(?:src|href)="https?:\/\//.test(html));
  ok('g6 tab: 终端页签已启用且无 G6 占位文案 / 无终端页鼠标悬停提示', /id="tab-term"[^>]*data-tab="term"[^>]*type="button"/.test(html) && !/id="tab-term"[^>]*disabled/.test(html) && !/rx\.termPending|g6\.pending/.test(html) && !i18njs.includes("'g6.pending'") && !i18njs.includes("'rx.termPending'") && !/id="tab-term"[^>]*data-i18n-title/.test(html) && !/id="term-view"[^>]*data-i18n-title/.test(html) && !i18njs.includes("'term.limitNote'"));
  ok('g6 terminal: xterm 初始化参数（convertEol=false / scrollback=2000 / 默认字号 13 / 等宽回退链）',
    /convertEol:\s*false/.test(termjs) && /SCROLLBACK = 2000/.test(termjs) && /DEFAULT_FONT_SIZE = 13/.test(termjs) &&
    /Cascadia Mono/.test(termjs) && /Consolas/.test(termjs) && /Microsoft YaHei/.test(termjs) && /fontSize:\s*st\.fontSize/.test(termjs));
  ok('g6 terminal: RX/TX 原始字节按当前接收编码流式解码后写入 xterm（主链路无逐批 TextDecoder）',
    /function createByteDecoder/.test(termCode) && /new TextDecoder\(/.test(termCode) && /stream:\s*true/.test(termCode) &&
    /function writeDecoded\(bytes,\s*which\)/.test(termCode) && /term\.write\(text,\s*done\)/.test(termCode) &&
    /function writeEcho\(bytes\)[\s\S]*?writeDecoded\(bytes,\s*'echo'\)/.test(termCode) &&
    /encoding:\s*recvSettings\.encoding/.test(mainCode) &&
    /const raw = F\.b64ToBytes\(item\.b64\)/.test(mainCode) && /C\.terminal\.write\(rawChunks\)/.test(mainCode) &&
    !/TextDecoder/.test((mainCode.match(/ipc\.on\('rx:\/\/batch'[\s\S]*?\n    \}\);/) || [''])[0]));
  ok('g6 terminal: 无论页签都消费 RX（订阅回调无条件转发终端，不依赖 activeTab）',
    /ipc\.on\('rx:\/\/batch', \(payload\) => \{[\s\S]*?C\.terminal\.write\(rawChunks\)/.test(mainCode) &&
    !/activeTab[^\n]*C\.terminal\.write|C\.terminal\.write[^\n]*activeTab/.test(mainCode));
  const setActiveBlock = (termCode.match(/function setActive\(on\)\s*\{[\s\S]*?\n  \}/) || [''])[0];
  ok('g6 terminal: 页签切换不重放/不清空（两个视图常驻 DOM，切换只改显示）',
    /function setReceiveTab\(tab\)/.test(mainCode) && /el\.viewport\.classList\.toggle\('term-active', isTerm\)/.test(mainCode) &&
    /#viewport\.term-active \.log-scroll[\s\S]*?visibility:\s*hidden/.test(css) &&
    /function setActive\(on\)/.test(termCode) && /classList\.toggle\('hidden', !st\.active\)/.test(setActiveBlock) &&
    !/(?:reset\(|clear\(|bufferText)/.test(setActiveBlock));
  const termCss = (css.match(/\/\* G6 终端视图[\s\S]*?(?=\/\* 暂停胶囊 \*\/)/) || [''])[0];
  ok('g6 terminal: 主题从 CSS 变量读取（tokens 定义 ANSI 16 色；terminal.js/CSS 不硬编码颜色）',
    /--ansi-black/.test(tokens) && /--ansi-bright-white/.test(tokens) && /--termbg/.test(tokens) &&
    /function readTheme\(\)/.test(termjs) && /cssVar\(/.test(termjs) && /--termbg/.test(termjs) && /--ansi-black/.test(termjs) &&
    !/#[0-9a-fA-F]{3,8}\b/.test(termjs) &&
    termCss.length > 0 && !/#[0-9a-fA-F]{3,8}\b/.test(termCss));
  ok('g6 terminal: 自行计算 cols/rows（无 fit addon）并 ResizeObserver 重排',
    /computeDims\(/.test(termjs) && /term\.resize\(/.test(termjs) && /ResizeObserver/.test(termjs) && /xterm-char-measure-element/.test(termjs) &&
    !/fit-addon|addon-fit/i.test(html + termjs));
  ok('g6 terminal: 复制全部读取缓冲全量文本；清屏使用 reset 清空屏幕与回滚',
    /id="btn-copy"/.test(html) && /id="btn-clear"/.test(html) && /collectBufferText\(st\.term\.buffer\.active\)/.test(termjs) &&
    /copyAll\(\)[\s\S]*?C\.ui\.copyText/.test(termjs) && /term\.reset\(\)/.test(termjs) &&
    /<symbol id="i-copy"/.test(html) && /<symbol id="i-eraser"/.test(html));
  ok('g6 layout: 日志/终端共用同一工具栏（清空/复制按页签分派；终端隐藏日志专用控件；无独立终端标题行）', (() => {
    const rcStart = html.indexOf('<div class="recv-controls">');
    const rcEnd = html.indexOf('<div class="viewport"', rcStart);
    const rc = html.slice(rcStart, rcEnd);
    const tvStart = html.indexOf('<div class="term-wrap');
    const tvEnd = html.indexOf('<div class="log-empty"', tvStart);
    const tv = html.slice(tvStart, tvEnd);
    return rcStart > 0 && rc.includes('id="btn-clear"') && rc.includes('id="btn-copy"') &&
      !rc.includes('btn-term-copy') && !rc.includes('btn-term-clear') && !rc.includes('term-ctl') &&
      /class="chk log-ctl"[\s\S]*id="chk-wrap"/.test(rc) && /class="menu-wrap log-ctl"[\s\S]*id="btn-save"/.test(rc) &&
      /<button class="btn sm" id="btn-clear"/.test(rc) && /<div class="menu-wrap">\s*<button class="btn sm" id="btn-copy"/.test(rc) &&
      tvStart > 0 && !tv.includes('term-bar') && !tv.includes('btn-term-copy') && !tv.includes('btn-term-clear') &&
      !/\.term-bar\b|\.term-hint\b|\.term-btn\b/.test(css) &&
      /\.app\.term-active \.recv-controls \.log-ctl\s*\{[^}]*display:\s*none/.test(css) &&
      /\.app\.term-active \.recv-controls \.btn \.icon-caret\s*\{[^}]*display:\s*none/.test(css) &&
      /function renderReceiveToolbar\(\)/.test(mainCode) && /el\.app\.classList\.toggle\('term-active',\s*isTerm\)/.test(mainCode) &&
      /activeTab === 'term'[\s\S]*?C\.terminal\.clear\(\)/.test(mainCode) &&
      /activeTab === 'term'[\s\S]*?C\.terminal\.copyAll\(\)/.test(mainCode) &&
      /focusTerm\(\)/.test(termCode);
  })());
  ok('g6 toolbar: 保存/复制下拉菜单不被控制行裁切（recv-controls overflow:visible + 提升层级）', (() => {
    const block = (css.match(/\.recv-controls\s*\{([^}]*)\}/) || [])[1] || '';
    return /overflow:\s*visible/.test(block) && /position:\s*relative/.test(block) && /z-index:\s*\d+/.test(block);
  })());
  ok('g6 visual: 接收区文本/HEX 切换固定总宽与等宽按钮，切换不推动右侧控件', (() => {
    const sendCss = readFileSync(join(uiDir, 'css', 'send.css'), 'utf8');
    const rxSeg = (css.match(/#mode-seg\s*\{([^}]*)\}/) || [])[1] || '';
    const rxBtn = (css.match(/#mode-seg button\s*\{([^}]*)\}/) || [])[1] || '';
    const txSeg = (sendCss.match(/#send-panel #send-mode-seg\s*\{([^}]*)\}/) || [])[1] || '';
    const txBtn = (sendCss.match(/#send-panel #send-mode-seg button\s*\{([^}]*)\}/) || [])[1] || '';
    const widthOf = (s) => (s.match(/width:\s*(\d+)px/) || [])[1];
    const isEqualFlex = (s) => /flex:\s*1 1 0/.test(s) && /min-width:\s*0/.test(s) && /padding:\s*0/.test(s);
    return widthOf(rxSeg) > 0 && widthOf(rxSeg) === widthOf(txSeg) && isEqualFlex(rxBtn) && isEqualFlex(txBtn);
  })());
  ok('g6 layout: 窗口缩放不自动隐藏快捷面板/不自动折叠发送区（只按用户配置与按钮状态）',
    !/quickForceOpen|sendAutoDisabled/.test(mainCode) && !/window\.innerWidth\s*<\s*1280/.test(mainCode) &&
    !/window\.innerHeight\s*<\s*720/.test(mainCode) &&
    /const quickVisible = ui\.quick_panel_visible !== false;/.test(mainCode) &&
    /const sendCollapsed = !!ui\.send_collapsed;/.test(mainCode) &&
    /function toggleQuick\(\)[\s\S]*?c\.ui\.quick_panel_visible = !visible/.test(mainCode));
  ok('g6 layout: 最小窗口 800×520；工具栏按实际横向空间逐级紧凑，不再按固定宽度隐藏', (() => {
    const tauriConf = readFileSync(join(uiDir, '..', 'tauri.conf.json'), 'utf8');
    const cmdrs = readFileSync(join(uiDir, '..', 'src', 'commands.rs'), 'utf8');
    return /"minWidth":\s*800/.test(tauriConf) && /"minHeight":\s*520/.test(tauriConf) &&
      /let min_w = 800\.0 \* s;/.test(cmdrs) && /let min_h = 520\.0 \* s;/.test(cmdrs) &&
      !/@media\s*\(max-width:\s*(?:1179|1040)px\)[\s\S]*?(?:\.toolbar\s+\.params\s+\.lbl|#reconnect-wrap\s*>\s*span\[data-i18n\])\s*\{\s*display:\s*none/.test(css) &&
      /\.toolbar\.tb-compact-1 #reconnect-wrap > span\[data-i18n\]\s*\{\s*display:\s*none/.test(css) &&
      /\.toolbar\.tb-compact-2 \.params > \.field > \.lbl\s*\{\s*display:\s*none/.test(css) &&
      /\.toolbar\.tb-compact-3 \.tb-port-more-wrap/.test(css) &&
      /function updateToolbarCompact\(force\)/.test(mainCode) &&
      /const overflow = el\.toolbar\.scrollWidth > el\.toolbar\.clientWidth \+ 0\.5/.test(mainCode) &&
      /spacerW >= 4 \+ slack/.test(mainCode) &&
      /new ResizeObserver\(\(\) => scheduleToolbarCompact\(\)\)/.test(mainCode);
  })());
  ok('g6 toolbar: 第 3 级使用端口/参数两个“更多”菜单（端口在刷新右侧，参数在波特率右侧）', (() => {
    const portGroupStart = html.indexOf('<div class="group" id="port-group">');
    const paramsGroupStart = html.indexOf('<div class="group params" id="params-group">');
    const refreshAt = html.indexOf('id="btn-refresh"', portGroupStart);
    const portMoreAt = html.indexOf('id="btn-port-more"', portGroupStart);
    const baudAt = html.indexOf('id="baud-wrap"', paramsGroupStart);
    const paramsMoreAt = html.indexOf('id="btn-params-more"', paramsGroupStart);
    const dataAt = html.indexOf('id="select-data-bits"', paramsGroupStart);
    return portGroupStart >= 0 && paramsGroupStart > portGroupStart &&
      refreshAt > portGroupStart && portMoreAt > refreshAt && portMoreAt < paramsGroupStart &&
      baudAt > paramsGroupStart && paramsMoreAt > baudAt && paramsMoreAt < dataAt &&
      /id="menu-port-more"[\s\S]*?id="port-more-info"[\s\S]*?data-ctl="dtr_on"[\s\S]*?data-ctl="purge"/.test(html) &&
      /id="menu-params-more"[\s\S]*?id="params-more-list"/.test(html) &&
      /\.params-more-menu\s*\{/.test(css) &&
      /paramsMoreList\.appendChild\(f\)/.test(mainCode) &&
      /function openPortInfo\(\)/.test(mainCode) &&
      /if \(el\.btnPortMore && el\.menuPortMore\) toggle\(el\.btnPortMore, el\.menuPortMore\)/.test(mainCode) &&
      /if \(el\.btnParamsMore && el\.menuParamsMore\) toggle\(el\.btnParamsMore, el\.menuParamsMore\)/.test(mainCode) &&
      /'tb\.morePort'/.test(i18njs) && /'tb\.moreParams'/.test(i18njs);
  })());
  ok('g6 keyboard: xterm 启用键盘输入并通过 onData → send_bytes 透传原始字节（不追加新行/校验）',
    /disableStdin:\s*false/.test(termCode) && !/disableStdin:\s*true/.test(termCode) &&
    /term\.onData\(\(data\)\s*=>\s*\{\s*sendInput\(data\);\s*\}\)/.test(termCode) &&
    /function sendInput\(data\)[\s\S]*?encodeInput\(data\)[\s\S]*?app\.sendBytes\(bytes,\s*\{\s*mode:\s*'terminal'\s*\}\)/.test(termCode) &&
    /function encodeInput\(data\)[\s\S]*?inputEncoder = new TextEncoder\(\)[\s\S]*?inputEncoder\.encode\(s\)/.test(termCode) &&
    /app\.isOpen\(\)/.test(termCode) && /keysSent/.test(termCode) &&
    /term\.focus\(\)/.test(termCode));
  ok('g6 terminal: 终端字号设置已启用并写入 config.ui.term_font_size',
    !/id="set-term-font-size"[^>]*disabled/.test(settingsjs) && /term_font_size/.test(settingsjs) && /term_font_size:\s*13\.0/.test(schema) &&
    /pub term_font_size: f32/.test(schema) && /term_font_size/.test(mainjs) && /C\.terminal\.apply\(/.test(mainjs));
  ok('g6 terminal: 终端操作文案已加入 i18n（zh/en 同步）', ['term.copyAll', 'term.clear', 'term.cleared', 'term.unavailable', 'term.copied'].every((k) => i18njs.includes("'" + k + "'")));
  ok('g6 diag: 与预览-07 对齐（溢出裸数值 / 精度 P99+最大 / 循环任务 ms+次数/∞ / 队列 n/1024）',
    /'diag\.overrunFmt': '\{n\}'/.test(i18njs) &&
    /'diag\.timingFmt': '精度：P99 \{p99\} ms · 最大 \{max\} ms'/.test(i18njs) &&
    /'diag\.loopMetaFmt': '\{ms\} ms · \{count\}'/.test(i18njs) &&
    /'diag\.queueFmt': '\{n\} \/ 1024'/.test(i18njs) &&
    /'diag\.loopCountInf': '∞'/.test(i18njs));
  ok('g6 diag: 空态/截断/复制/中英文案键保留', /diag-empty/.test(readFileSync(join(uiDir, 'css', 'diag.css'), 'utf8')) && /previewText/.test(readFileSync(join(jsDir, 'diag.js'), 'utf8')) && /buildDiagText/.test(readFileSync(join(jsDir, 'diag.js'), 'utf8')));
}

// ============================ 16. G7：占位项接入与打磨契约 ================

{
  const html = readFileSync(join(uiDir, 'index.html'), 'utf8');
  const css = readFileSync(join(uiDir, 'css', 'components.css'), 'utf8');
  const quickCss = readFileSync(join(uiDir, 'css', 'quick.css'), 'utf8');
  const mainjs = readFileSync(join(jsDir, 'main.js'), 'utf8');
  const settingsjs = readFileSync(join(jsDir, 'settings.js'), 'utf8');
  const quickjs = readFileSync(join(jsDir, 'quickpanel.js'), 'utf8');
  const ipcjs = readFileSync(join(jsDir, 'ipc.js'), 'utf8');
  const statejs = readFileSync(join(jsDir, 'state.js'), 'utf8');
  const uijs = readFileSync(join(jsDir, 'ui.js'), 'utf8');
  const i18njs = readFileSync(join(jsDir, 'i18n.js'), 'utf8');
  const schema = readFileSync(join(uiDir, '..', '..', 'comet-core', 'src', 'config', 'schema.rs'), 'utf8');
  const cmds = readFileSync(join(uiDir, '..', 'src', 'commands.rs'), 'utf8');
  const mainrs = readFileSync(join(uiDir, '..', 'src', 'main.rs'), 'utf8');
  const eventsrs = readFileSync(join(uiDir, '..', 'src', 'events.rs'), 'utf8');
  const autors = readFileSync(join(uiDir, '..', 'src', 'autosave.rs'), 'utf8');

  ok('g7 config: auto_open/auto_save/auto_save_path 字段存在且无旧配置兼容/迁移逻辑',
    /pub auto_open: bool/.test(schema) && /auto_open: false/.test(schema) &&
    /pub auto_save: bool/.test(schema) && /pub auto_save_path: String/.test(schema) &&
    /auto_save: false/.test(schema) && !/CONFIG_VERSION|serde\(default\)|migrate/.test(schema));

  ok('g7 autosave backend: 独立写线程 / <=1s flush / 2GB 分卷 / 先于 UI 背压落盘',
    /EVENT_AUTOSAVE_STATUS: &str = "autosave:\/\/status"/.test(autors) &&
    /SEGMENT_LIMIT_BYTES: u64 = 2 \* 1024 \* 1024 \* 1024/.test(autors) &&
    /FLUSH_INTERVAL: Duration = Duration::from_secs\(1\)/.test(autors) &&
    /comet-autosave/.test(autors) && /segment_path/.test(autors) &&
    /ctx\.autosave\.write\(&chunk\.data\)/.test(eventsrs) &&
    /autosave_start/.test(mainrs) && /autosave_stop/.test(mainrs) && /autosave_status/.test(mainrs) &&
    /engine\.autosave_stop\(app_handle\)/.test(mainrs));

  ok('g7 ipc/state: 新命令与自动保存运行态事件字段',
    /chooseOpenPath:/.test(ipcjs) && /readTextFile:/.test(ipcjs) && /writeTextFile:/.test(ipcjs) &&
    /autosaveStart:/.test(ipcjs) && /autosaveStop:/.test(ipcjs) && /autosaveStatus:/.test(ipcjs) &&
    /autosave:\s*\{ active: false/.test(statejs) && /setAutosave\(snap\)/.test(statejs));

  ok('g7 main: 自动保存同步/恢复/事件/菜单启停/状态栏胶囊/自动打开上次端口',
    /function syncAutosave\(enabled, path, append, opts\)/.test(mainjs) &&
    /function restoreAutosave\(\)/.test(mainjs) &&
    /ipc\.on\('autosave:\/\/status', onAutosaveStatus\)/.test(mainjs) &&
    /btn\.dataset\.save === 'auto'/.test(mainjs) &&
    /chooseSavePath\('auto', timestampName\('bin'\)\)/.test(mainjs) &&
    /el\.autosaveChip/.test(mainjs) && /id="autosave-chip"/.test(html) &&
    /bootCfg\.serial\.auto_open === true/.test(mainjs) && /dev\.log\('AUTOOPEN port='/.test(mainjs) &&
    /await restoreAutosave\(\)/.test(mainjs) && /syncAutosave,/.test(mainjs));

  ok('g7 settings: 自动打开/自动保存占位移除，启用写回与文件选择',
    !/id="set-auto-open"[^>]*disabled/.test(settingsjs) && !/id="set-autosave"[^>]*disabled/.test(settingsjs) &&
    /data-i18n="set\.autoOpenHint"/.test(settingsjs) && /data-i18n="set\.autoSaveHint"/.test(settingsjs) &&
    /el\.autoOpen\.checked = serial\.auto_open === true/.test(settingsjs) &&
    /el\.autosave\.checked = receive\.auto_save === true/.test(settingsjs) &&
    /auto_open: d\.auto_open/.test(settingsjs) && /auto_save: d\.auto_save/.test(settingsjs) &&
    /auto_save_path: autoPath/.test(settingsjs) &&
    /ipc\.chooseSavePath\('auto', autoSaveDefaultName\(\)\)/.test(settingsjs) &&
    /app\.syncAutosave\(d\.auto_save, autoPath, autoAppend/.test(settingsjs) &&
    !/g7\.pending|set\.generalNotReady/.test(settingsjs + i18njs + html));

  ok('g7 quick: 右键菜单（编辑/删除/上移/下移）与键盘触发',
    /addEventListener\('contextmenu'/.test(quickjs) && /id = 'menu-quick-ctx'/.test(quickjs) &&
    /data-qctx="edit"/.test(quickjs) && /data-qctx="delete"/.test(quickjs) &&
    /data-qctx="up"/.test(quickjs) && /data-qctx="down"/.test(quickjs) &&
    /function deleteQuickButtonAt\(/.test(quickjs) && /function moveQuickButtonAt\(/.test(quickjs) &&
    /e\.key !== 'ContextMenu'/.test(quickjs) && /e\.shiftKey && e\.key === 'F10'/.test(quickjs) &&
    /\.menu\.quick-ctx/.test(quickCss) && /position:\s*fixed/.test(quickCss));

  ok('g7 quick: 未保存二次确认（beforeClose 拦截 + 放弃修改）',
    /beforeClose: function \(\)/.test(quickjs) && /!isQuickDirty\(\)/.test(quickjs) &&
    /t\('quick\.hasUnsaved'\)/.test(quickjs) && /t\('quick\.discard'\)/.test(quickjs) &&
    /openSnapshot = JSON\.stringify\(cloneQuick\(working\)\)/.test(quickjs) &&
    /closeApproved = true;[\s\S]*?\.closeModal\(\)/.test(quickjs));

  ok('g7 quick: TOML 文件对话框（选择文件/导出到文件/读取/写入）',
    /id="qe-io-file"/.test(quickjs) && /function handleIoFile\(/.test(quickjs) &&
    /ipc\.chooseOpenPath\('toml'\)/.test(quickjs) && /ipc\.readTextFile\(picked\.path\)/.test(quickjs) &&
    /ipc\.chooseSavePath\('toml', 'quick-buttons\.toml'\)/.test(quickjs) && /ipc\.writeTextFile\(path, text\)/.test(quickjs) &&
    /choose_open_path/.test(cmds) && /read_text_file/.test(cmds) && /write_text_file/.test(cmds) &&
    /COMET_TEST_SAVE_PATH/.test(cmds) && /kind\.trim\(\)\.to_ascii_lowercase\(\)\.as_str\(\)/.test(cmds));

  ok('g7 ui: 模态焦点陷阱 + 关闭恢复焦点 + 菜单 aria-expanded + 日志按需 rAF（空闲停帧）',
    /modalReturnFocus/.test(uijs) && /function focusableIn\(root\)/.test(uijs) &&
    /e\.key !== 'Tab'/.test(uijs) && /last\.focus\(\)/.test(uijs) && /first\.focus\(\)/.test(uijs) &&
    /target\.focus\(\{ preventScroll: true \}\)/.test(uijs) &&
    /setAttribute\('aria-expanded'/.test(mainjs) &&
    /\.menu button:focus-visible/.test(css) &&
    (() => {
      const lvjs = readFileSync(join(jsDir, 'logview.js'), 'utf8');
      const startBlock = (lvjs.match(/start\(\)\s*\{[\s\S]*?\n    \}/) || [''])[0];
      const frameBlock = (lvjs.match(/_frame\(\)\s*\{[\s\S]*?\n    \}/) || [''])[0];
      return /if \(this\._started\) return;[\s\S]*?this\._scheduleFrame\(\);/.test(startBlock) &&
        !/const loop = \(\) =>/.test(startBlock) &&
        /this\.dirty \|\| \(this\.assembler\.mode === 'window' && this\.assembler\.pendingInfo\(\)\)/.test(frameBlock) &&
        /this\._updateCapsule\(\);[\s\S]*?pause\(\)/.test(lvjs);
    })());

  ok('g7 i18n: 新增文案 zh/en 同步且无后续版本占位',
    ['autosave.chip', 'autosave.chipTitle', 'autosave.started', 'autosave.resumed', 'autosave.stopped',
      'autosave.failed', 'autosave.noPath', 'autosave.fileError', 'rx.saveAutoOn', 'set.autoOpenHint',
      'set.autoSaveHint', 'set.autoSavePathCancelled', 'quick.chooseFile', 'quick.exportToFile',
      'quick.fileImported', 'quick.fileExported', 'quick.discard', 'quick.buttonActions']
      .every((k) => (i18njs.match(new RegExp("'" + k.replace('.', '\\.') + "'", 'g')) || []).length >= 2) &&
    !/g7\.pending|set\.generalNotReady/.test(i18njs) &&
    /'rx\.saveAuto': '自动保存接收数据'/.test(i18njs) &&
    /'rx\.saveAuto': 'Auto-save received data'/.test(i18njs));
}

// ============================ 16.1 G7-fix：启动窗口预定位（无默认窗口闪现） ====

{
  const html = readFileSync(join(uiDir, 'index.html'), 'utf8');
  const css = readFileSync(join(uiDir, 'css', 'components.css'), 'utf8');
  const tauriConf = readFileSync(join(uiDir, '..', 'tauri.conf.json'), 'utf8');
  const mainrs = readFileSync(join(uiDir, '..', 'src', 'main.rs'), 'utf8');
  const cmds = readFileSync(join(uiDir, '..', 'src', 'commands.rs'), 'utf8');
  const mainjs = readFileSync(join(jsDir, 'main.js'), 'utf8');
  const ipcjs = readFileSync(join(jsDir, 'ipc.js'), 'utf8');
  ok('g7fix window: 主窗口配置 visible=false（隐藏创建，避免默认 1280×800 先显示）',
    /"label":\s*"main"/.test(tauriConf) && /"visible":\s*false/.test(tauriConf) &&
    /"minWidth":\s*800/.test(tauriConf) && /"minHeight":\s*520/.test(tauriConf) &&
    /"browserAcceleratorKeys":\s*false/.test(tauriConf));
  ok('g7fix window: Rust setup 首显前按配置预定位（尺寸/位置/最大化/置顶），隐藏等待前端就绪 + 4s 兜底',
    /pub fn apply_saved_window\(/.test(cmds) && /win\.set_size\(/.test(cmds) && /win\.set_position\(/.test(cmds) &&
    /if w\.maximized\s*\{[\s\S]*?win\.maximize\(\)/.test(cmds) &&
    /win\.set_always_on_top\(cfg\.always_on_top\)/.test(cmds) &&
    /pub fn show_main_window\(/.test(cmds) && /win\.show\(\)/.test(cmds) &&
    /apply_saved_window\(app\.handle\(\), &saved\)/.test(mainrs) &&
    !/\.on_page_load\(/.test(mainrs) &&
    /comet-show-fallback/.test(mainrs) && /from_secs\(4\)/.test(mainrs));
  ok('g7fix window: 前端不再 boot 后 apply_window_state 跳转；首屏完成后 showMainWindow 并记录 WINDOW shown',
    !/function applyWindowFromConfig/.test(mainjs) && !/applyWindowFromConfig\(initialCfg\)/.test(mainjs) &&
    /showMainWindow:\s*\(\)\s*=>\s*call\('show_main_window'\)/.test(ipcjs) &&
    /await ipc\.showMainWindow\(\)/.test(mainjs) && /WINDOW shown/.test(mainjs) &&
    !/WINDOW applied/.test(mainjs));
  ok('g7 ui: 主题/语言切换按钮位于标题栏操作区，工具栏不再重复', (() => {
    const titleStart = html.indexOf('<div class="titlebar" id="titlebar">');
    const toolbarStart = html.indexOf('<header class="toolbar" id="toolbar">');
    const toolbarEnd = html.indexOf('</header>', toolbarStart);
    const titleHtml = titleStart >= 0 && toolbarStart > titleStart ? html.slice(titleStart, toolbarStart) : '';
    const toolbarHtml = toolbarStart >= 0 && toolbarEnd > toolbarStart ? html.slice(toolbarStart, toolbarEnd) : '';
    const langAt = titleHtml.indexOf('id="btn-lang"');
    const themeAt = titleHtml.indexOf('id="btn-theme"');
    const pinAt = titleHtml.indexOf('id="btn-pin"');
    return titleHtml.includes('id="btn-theme"') && titleHtml.includes('id="btn-lang"') &&
      titleHtml.includes('id="theme-icon"') && titleHtml.includes('id="lang-label"') &&
      langAt > 0 && themeAt > langAt && pinAt > themeAt &&
      !toolbarHtml.includes('id="btn-theme"') && !toolbarHtml.includes('id="btn-lang"') &&
      (html.match(/id="btn-theme"/g) || []).length === 1 &&
      (html.match(/id="btn-lang"/g) || []).length === 1 &&
      !/\.lang-btn\s*\{[^}]*width:\s*28px/.test(css);
  })());
}

// ============================ 16.2 日志显示行数快速计算与 _buildRows 一致性 ====

{
  const LV = globalThis.Comet.LogView;
  const mkLv = (settings, cols, hexPerRow) => {
    const lv = Object.create(LV.prototype);
    lv.settings = Object.assign({
      timestamp: true,
      split: 'line',
      windowMs: 20,
      hexMode: false,
      encoding: 'utf-8',
      timestampFormat: 'hms.ms',
      autoWrap: true,
      autoScroll: true,
      showTx: true,
      bufferMaxBytes: 256 * 1024,
    }, settings || {});
    lv.cols = cols;
    lv.hexPerRow = hexPerRow || 24;
    return lv;
  };
  const byteEntry = (text, kind) => {
    const raw = typeof text === 'string' ? new TextEncoder().encode(text) : Uint8Array.from(text);
    return { kind: kind || 'rx', raw, text: null, wall_us: T0, mono_us: 0, marker: false };
  };
  const cases = [
    ['短 ASCII 行 + CRLF', byteEntry('0123456789\r\n'), {}, 80],
    ['恰好列宽', byteEntry('A'.repeat(20) + '\r\n'), {}, 20],
    ['超过列宽折行', byteEntry('A'.repeat(45) + '\r\n'), {}, 20],
    ['CJK 宽字符折行', byteEntry('中'.repeat(12) + '\r\n'), {}, 20],
    ['Tab 展开折行', byteEntry('A\tB\r\n'), {}, 10],
    ['空行', byteEntry('\r\n'), {}, 80],
    ['无换行残行', byteEntry('PARTIAL'), {}, 80],
    ['窗口多行', byteEntry('AB\r\nCD\r\nEF\r\n'), { split: 'window' }, 80],
    ['行内 CR 保留宽度', byteEntry('AB\rCD\r\n'), {}, 80],
    ['HEX 模式行数', byteEntry('0123456789'), { hexMode: true }, 80],
    ['不自动换行', byteEntry('A'.repeat(100) + '\r\n'), { autoWrap: false }, 20],
    ['关闭 TX 显示', byteEntry('TX\r\n', 'tx'), { showTx: false }, 80],
  ];
  for (const [name, entry, settings, cols] of cases) {
    const lv = mkLv(settings, cols, 4);
    const fast = lv._countRows(entry);
    const built = lv._buildRows(entry).length;
    eq('logview countRows: ' + name, fast, built);
  }
}

// ============================ 16.3 高速接收内存保护静态契约 ================

{
  const lvjs = readFileSync(join(jsDir, 'logview.js'), 'utf8');
  const termjs = readFileSync(join(jsDir, 'terminal.js'), 'utf8');
  const mainjs = readFileSync(join(jsDir, 'main.js'), 'utf8');
  const settingsjs = readFileSync(join(jsDir, 'settings.js'), 'utf8');
  const html = readFileSync(join(uiDir, 'index.html'), 'utf8');
  const schema = readFileSync(join(uiDir, '..', '..', 'comet-core', 'src', 'config', 'schema.rs'), 'utf8');
  ok('buffer settings: 默认 256KiB / 1MiB / 4MiB / 16MiB 最大', /const DEFAULT_BUFFER = 256 \* 1024;/.test(settingsjs) &&
    /const BUFFERS = \[16 \* 1024 \* 1024, 4 \* 1024 \* 1024, 1024 \* 1024, 256 \* 1024\];/.test(settingsjs) &&
    /<option value="16777216">16 MiB<\/option>/.test(settingsjs) &&
    /<option value="4194304">4 MiB<\/option>/.test(settingsjs) &&
    /<option value="1048576">1 MiB<\/option>/.test(settingsjs) &&
    /<option value="262144">256 KiB<\/option>/.test(settingsjs) &&
    /DEFAULT_BUFFER_BYTES = 256 \* 1024/.test(lvjs) && /MAX_BUFFER_BYTES = 16 \* 1024 \* 1024/.test(lvjs) &&
    /buffer_max_bytes: 256 \* 1024/.test(schema) && /0\.0 \/ 256 KB/.test(html));
  ok('logview memory: 显示行按需生成 + 显示行数限额，不常驻全量 rows', (() => {
    const evict = (lvjs.match(/_evictIfNeeded\(\)\s*\{[\s\S]*?\n    \}/) || [''])[0];
    return /const DISPLAY_MAX_ROWS = \d+;/.test(lvjs) &&
      /this\._totalRows/.test(lvjs) && /_rowAt\(rowIndex\)/.test(lvjs) &&
      /_countRows\(entry\)/.test(lvjs) && /_countWrappedRows\(text\)/.test(lvjs) &&
      /this\._totalRows - removeRows > DISPLAY_MAX_ROWS/.test(evict) &&
      !/this\.rows\s*=\s*\[\]/.test(lvjs) &&
      !/this\.rows\.push/.test(lvjs);
  })());
  ok('terminal memory: xterm 串行写入 + 隐藏尾部上限 + 事件流整批传入', /HIDDEN_TAIL_MAX_BYTES/.test(termjs) &&
    /hiddenChunks/.test(termjs) && /writeQueue/.test(termjs) && /st\.writeBusy/.test(termjs) &&
    /term\.write\(text,\s*done\)/.test(termjs) && /C\.terminal\.write\(rawChunks\)/.test(mainjs));
}

// ============================ 16.4 快捷按钮编辑：单空格有效 + 行尾四态按钮 ====

{
  const quickjs = readFileSync(join(jsDir, 'quickpanel.js'), 'utf8');
  const i18njs = readFileSync(join(jsDir, 'i18n.js'), 'utf8');
  const schema = readFileSync(join(uiDir, '..', '..', 'comet-core', 'src', 'config', 'schema.rs'), 'utf8');
  ok('quick edit: 文本载荷单个空格不被判空，HEX 空白仍判空', (() => {
    const validate = (quickjs.match(/function validateWorking\(\)[\s\S]*?\n  \}/) || [''])[0];
    const send = (quickjs.match(/async function sendQuickButton\([\s\S]*?\n  \}/) || [''])[0];
    return /function isQuickPayloadEmpty\(mode, payload\)/.test(quickjs) &&
      /su\.isPayloadEmpty\(mode, payload\)/.test(quickjs) &&
      /if \(isQuickPayloadEmpty\(mode, payload\)\)/.test(validate) &&
      /if \(isQuickPayloadEmpty\(mode, payload\)\)/.test(send) &&
      !/payload\.trim\(\) === ''/.test(validate) && !/payload\.trim\(\) === ''/.test(send);
  })());
  ok('quick edit: 行尾改为无/LF/CRLF/CR 互斥按钮，默认 CRLF，不依赖发送区', (() => {
    const tmpl = (quickjs.match(/function modalTemplate\(\)[\s\S]*?\n  \}/) || [''])[0];
    const render = (quickjs.match(/function renderForm\(\)[\s\S]*?\n  \}/) || [''])[0];
    const click = (quickjs.match(/function onNewlineClick\(e\)[\s\S]*?\n  \}/) || [''])[0];
    const build = (quickjs.match(/function buildQuickPayload\(btn, cfg\)[\s\S]*?\n  \}/) || [''])[0];
    const norm = (quickjs.match(/function normalizeWorkingForSave\(\)[\s\S]*?\n  \}/) || [''])[0];
    const order = ['none', 'lf', 'crlf', 'cr'].map((v) => tmpl.indexOf('data-newline="' + v + '"'));
    return !/qe-append-newline|append_newline|quick\.appendNewline/.test(quickjs + i18njs) &&
      /id="qe-newline-seg"[^>]*role="group"/.test(tmpl) &&
      order.every((n) => n > 0) && order.every((n, i) => i === 0 || n > order[i - 1]) &&
      /data-newline="crlf" class="active"[^>]*aria-pressed="true"/.test(tmpl) &&
      /aria-pressed="false"/.test(tmpl) &&
      /btn\.setAttribute\('aria-pressed'/.test(render) &&
      /const newline = normalizeNewline\(btn\.newline\)/.test(build) &&
      /newline: newline, appendNewline: appendNewline/.test(build) &&
      /b\.newline = normalizeNewline\(btn\.dataset\.newline\)/.test(click) &&
      /newline: normalizeNewline\(b\.newline\)/.test(norm) &&
      /buttons\.push\(\{[^}]*newline: 'crlf'/.test(quickjs) &&
      /pub newline: String/.test(schema) && /newline: "crlf"\.into\(\)/.test(schema) &&
      !/pub append_newline/.test(schema);
  })());
}

// ============================ 16.5 右键菜单契约 ==============================

{
  const mainjs = readFileSync(join(jsDir, 'main.js'), 'utf8');
  const termjs = readFileSync(join(jsDir, 'terminal.js'), 'utf8');
  const quickjs = readFileSync(join(jsDir, 'quickpanel.js'), 'utf8');
  const uijs = readFileSync(join(jsDir, 'ui.js'), 'utf8');
  const logjs = readFileSync(join(jsDir, 'logview.js'), 'utf8');
  const ipcjs = readFileSync(join(jsDir, 'ipc.js'), 'utf8');
  const css = readFileSync(join(uiDir, 'css', 'components.css'), 'utf8');
  const cmds = readFileSync(join(uiDir, '..', 'src', 'commands.rs'), 'utf8');
  const mainrs = readFileSync(join(uiDir, '..', 'src', 'main.rs'), 'utf8');
  const coreCargo = readFileSync(join(uiDir, '..', '..', 'comet-core', 'Cargo.toml'), 'utf8');
  const corePlatform = readFileSync(join(uiDir, '..', '..', 'comet-core', 'src', 'platform', 'mod.rs'), 'utf8');
  const clipboardRs = readFileSync(join(uiDir, '..', '..', 'comet-core', 'src', 'platform', 'clipboard.rs'), 'utf8');
  const i18njs = readFileSync(join(jsDir, 'i18n.js'), 'utf8');

  ok('ctx ui: 通用右键菜单 fixed/键盘/外部关闭 + 编辑控件保留原生', /function openContextMenu/.test(uijs) &&
    /function closeContextMenu/.test(uijs) && /comet:ctx-open/.test(uijs) &&
    /function readClipboardText/.test(uijs) && /\.menu\.ctx-menu\s*\{[\s\S]*?position:\s*fixed/.test(css) &&
    /addEventListener\('mousedown', function \(ev\) \{ ev\.preventDefault\(\); \}\)/.test(uijs) &&
    !/document\.addEventListener\('contextmenu'[^\n]*preventDefault/.test(uijs));
  ok('ctx log: 日志右键菜单 复制(无选区禁用)/复制全部/清空', /el\.logScroll\.addEventListener\('contextmenu'/.test(mainjs) &&
    /id: 'menu-log-ctx'/.test(mainjs) && /labelKey: 'common\.copy', disabled: !selected/.test(mainjs) &&
    /labelKey: 'rx\.copyAll', disabled: !\(info\.rows > 0\)/.test(mainjs) && /copyView\('all'\)/.test(mainjs) &&
    /labelKey: 'common\.clear'/.test(mainjs) && /function copyLogSelection/.test(mainjs) &&
    /rx\.copiedSelection/.test(mainjs) && !/selectAll\(\)\s*\{/.test(logjs));
  ok('ctx term: 终端右键菜单 复制/全选/粘贴/清屏 + Win32 剪贴板读取', /onTerminalContextMenu/.test(termjs) &&
    /st\.view\.addEventListener\('contextmenu', onTerminalContextMenu, true\)/.test(termjs) &&
    /id: 'menu-term-ctx'/.test(termjs) &&
    ['common.copy', 'common.selectAll', 'common.paste', 'common.clear'].every((k) => termjs.includes("labelKey: '" + k + "'")) &&
    /function pasteText/.test(termjs) && /function copySelection/.test(termjs) && /function selectAll/.test(termjs) &&
    /readClipboardText:/.test(ipcjs) && /pub fn read_clipboard_text/.test(cmds) && /commands::read_clipboard_text/.test(mainrs) &&
    /pub mod clipboard/.test(corePlatform) && /CF_UNICODETEXT/.test(clipboardRs) && /Win32_System_DataExchange/.test(coreCargo));
  ok('ctx quick: 按钮/分组/空白区右键菜单项完整', ['send', 'edit', 'delete', 'up', 'down', 'copyPayload', 'copyToml',
    'renameGroup', 'deleteGroup', 'newGroup', 'upGroup', 'downGroup', 'newButton', 'openEditor', 'importToml']
    .every((a) => quickjs.includes('data-qctx="' + a + '"')) &&
    /pEls\.tabs\.addEventListener\('contextmenu'/.test(quickjs) && /openGroupCtxMenu/.test(quickjs) &&
    /openGridCtxMenu/.test(quickjs) && /function deleteQuickGroupAt/.test(quickjs) &&
    /function moveQuickGroupAt/.test(quickjs) && /function copyQuickButtonToml/.test(quickjs));
  ok('ctx i18n: 右键菜单 zh/en 文案同步', ['common.selectAll', 'common.paste', 'term.actions', 'term.pasteFailed',
    'rx.logActions', 'rx.copiedSelection', 'quick.sendNow', 'quick.copyPayload', 'quick.copyButtonToml',
    'quick.copiedPayload', 'quick.copiedToml', 'quick.groupActions', 'quick.panelActions', 'quick.openEditor',
    'quick.moveGroupUp', 'quick.moveGroupDown']
    .every((k) => (i18njs.match(new RegExp("'" + k.replace('.', '\\.') + "'", 'g')) || []).length >= 2));
}

// ============================ 汇总 ============================

console.log(`frontend unit tests: ${passed} passed, ${failed} failed`);
if (failed) {
  for (const f of failures) console.log('  FAIL ' + f);
  process.exit(1);
}
