'use strict';

// ===========================================================================
// P2-05 专项测试：chipErase 取消响应优化（T01~T04）
//
//  - px4boot.js（ESM）直接 import，用 mock link（setRawMode/on('raw')/write）
//    注入应答字节，验证「应答即返回 / 无应答才超时 / 中止立即返回 / 成功判据不变」；
//  - 不连接真实串口、不执行真实烧录。
// 注意：Mock 通过 ≠ 真实硬件通过。
// ===========================================================================

import { Px4Bootloader } from '../app/core/px4boot.js';

let n = 0;
let failed = 0;
function ok(cond, msg) {
  n++;
  if (cond) return;
  failed++;
  console.error(`  ✗ ${msg}`);
}
function eq(a, b, msg) {
  ok(JSON.stringify(a) === JSON.stringify(b), `${msg}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const INSYNC = 0x12;
const OK = 0x10;
const NOT_OK = 0x11;   // FAILED 语义（实际常量：INSYNC=0x12 OK=0x10 FAILED=0x11 EOC=0x20）

class MockLink {
  constructor() {
    this.handlers = {};
    this.raw = false;
    this.written = [];
  }
  setRawMode(v) { this.raw = v; }
  on(ev, cb) {
    (this.handlers[ev] ||= []).push(cb);
    return () => {
      const a = this.handlers[ev] || [];
      const i = a.indexOf(cb);
      if (i >= 0) a.splice(i, 1);
    };
  }
  async write(frame) { this.written.push(Uint8Array.from(frame)); }
  emitRaw(bytes) { for (const cb of this.handlers['raw'] || []) cb(Uint8Array.from(bytes)); }
}

const LOGS = [];
const mkBl = () => {
  const link = new MockLink();
  const bl = new Px4Bootloader(link, (lv, m) => LOGS.push(`${lv}: ${m}`), { family: 'px4' });
  bl.start();
  return { link, bl };
};

// ===========================================================================
// T01 任意应答立即返回（事件驱动，不等固定等待）
// ===========================================================================
console.log('— T01 应答即返回 / T04 成功判据不变 —');
{
  const { link, bl } = mkBl();
  const t0 = Date.now();
  const p = bl.chipErase({ aborted: () => false });
  await sleep(50);                       // 50 ms 后应答到达
  link.emitRaw([INSYNC, OK]);
  await p;
  const elapsed = Date.now() - t0;
  ok(elapsed < 500, `T01a 收到应答立即返回（${elapsed} ms ≪ 40000 ms 上限）`);
  ok(LOGS.some((l) => l.includes('擦除完成')), 'T01b 成功日志照常输出');
  const sent = link.written.find((f) => f[0] === 0x23);   // CHIP_ERASE 命令字 0x23
  ok(Boolean(sent) && sent[sent.length - 1] === 0x20, 'T01c CHIP_ERASE 命令已按原格式发出（EOC 收尾）');
}

// ===========================================================================
// T04 erase 成功仍必须由 bootloader 的 OK ACK 决定（判据不变）
// ===========================================================================
{
  const { link, bl } = mkBl();
  const p = bl.chipErase({ aborted: () => false });
  await sleep(30);
  link.emitRaw([INSYNC, NOT_OK]);        // 非 OK 应答
  let err = null;
  try { await p; } catch (e) { err = e; }
  ok(err !== null && /bootloader/.test(String(err.message)), 'T04a 非 OK 应答仍判失败（成功判据未放宽）');
}

// ===========================================================================
// T02 完全无应答 → 等到超时才失败（注入短超时验证 readAck 语义）
// ===========================================================================
console.log('— T02 无应答超时 / T03 中止立即返回 —');
{
  const { bl } = mkBl();
  const t0 = Date.now();
  let err = null;
  try { await bl.readAck(0x23, 300, () => false); } catch (e) { err = e; }   // 不注入任何应答
  const elapsed = Date.now() - t0;
  ok(err !== null && String(err.message).includes('响应超时'), 'T02a 无应答 → 超时失败');
  ok(elapsed >= 280 && elapsed < 800, `T02b 按超时上限等待（${elapsed} ms，未提前放弃）`);
}

// ===========================================================================
// T03 中止时立即返回（不等应答、不干等到 40 s 超时）
// ===========================================================================
{
  const { bl } = mkBl();
  let abortedFlag = false;
  setTimeout(() => { abortedFlag = true; }, 200);   // 200 ms 后用户点中止
  const t0 = Date.now();
  let err = null;
  try { await bl.chipErase({ aborted: () => abortedFlag }); } catch (e) { err = e; }
  const elapsed = Date.now() - t0;
  ok(err !== null && String(err.message).includes('用户中止'), 'T03a 中止被识别并立即抛出');
  ok(elapsed >= 190 && elapsed < 1000, `T03b 中止后 ≤1 s 内返回（实测 ${elapsed} ms，中止检测粒度 ≤100 ms）`);
  ok(elapsed < 40000, 'T03c 不再干等到 40 s 擦除超时');
}

// ===========================================================================
// 补充：应答先到时（中止标志后置）成功不受影响——竞态按先到者只结算一次
// ===========================================================================
{
  const { link, bl } = mkBl();
  const p = bl.chipErase({ aborted: () => true });   // 中止已置位，但应答已在缓冲
  link.emitRaw([INSYNC, OK]);                        // 应答先于中止检查进入缓冲
  let okRun = false;
  try { await p; okRun = true; } catch (_) { /* 若中止赢则失败 */ }
  ok(okRun, 'T03d 数据先到缓冲时照常成功（readExact 有数据不查中止，按先到者结算）');
}

// ===========================================================================
// 汇总
// ===========================================================================
console.log(`\nP2-05 chipErase 取消响应：${n - failed}/${n} PASS`);
if (failed > 0) {
  console.error(`FAIL：${failed} 项失败`);
  process.exit(1);
}
console.log('PASS（全部为 mock link 断言：真实串口烧录与中止行为仍为 NOT VERIFIED）');
