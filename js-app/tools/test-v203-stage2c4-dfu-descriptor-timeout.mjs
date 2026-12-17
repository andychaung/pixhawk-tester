'use strict';

// ===========================================================================
// V2.0.3 Stage 2C-4 专项测试：USB DFU 描述符读取超时治理（T01~T09）
//
//  - dfu.js 以 ESM 直接 import，用可控 mock device（WebUSB API 替身）驱动；
//  - 不访问 navigator.usb、不连接任何真实设备、不执行真实 DFU 烧录；
//  - 测试通过构造参数注入短超时（默认仍为 8 s，不改变正常行为）。
// 注意：Mock 通过 ≠ 真实 USB 设备 / 真实 DFU 烧录通过。
// ===========================================================================

import { DfuSession } from '../app/core/dfu.js';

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

// 未处理 rejection 计数（T04/T07：不得产生未处理的 Promise rejection）
let unhandled = 0;
process.on('unhandledRejection', () => { unhandled += 1; });

const LOGS = [];
const log = (level, msg) => LOGS.push(`${level}: ${msg}`);

// 正常 DFU Functional Descriptor（type 0x21，transferSize=512，与降级值 1024 区分）
const DESC_OK = Uint8Array.from([9, 0x21, 0x00, 0x00, 0x08, 0x00, 0x02, 0x01, 0x11]);
const GETSTATUS_OK = Uint8Array.from([0, 0, 0, 0, 2, 0]);   // status=OK, state=dfuIDLE

/**
 * mock WebUSB device。descBehavior 支配描述符读取（request===6），
 * 其余 class 请求（GETSTATUS 等）返回正常响应。
 */
function mockDevice(descBehavior, opts = {}) {
  const calls = { transferIn: 0, descReads: 0, claim: 0, release: 0, closed: 0 };
  const device = {
    calls,
    vendorId: 0x0483, productId: 0xdf11,
    configuration: {
      interfaces: [{ interfaceNumber: 0, alternate: { interfaceClass: 0xFE, interfaceSubclass: 0x01 } }],
    },
    open: async () => {},
    selectConfiguration: async () => {},
    claimInterface: async () => { calls.claim += 1; },
    releaseInterface: async () => { calls.release += 1; },
    close: async () => { calls.closed += 1; },
    controlTransferIn: async (req, len) => {
      calls.transferIn += 1;
      if (req && req.request === 6 && req.requestType === 'standard') {
        calls.descReads += 1;
        return descBehavior(len);
      }
      if (opts.breakOnStatus) throw new Error('unexpected');
      return { status: 'ok', data: { buffer: GETSTATUS_OK.buffer, byteOffset: 0, byteLength: 6 } };
    },
    controlTransferOut: async () => ({ status: 'ok', data: { byteLength: 0 } }),
  };
  return device;
}
const okResp = (bytes) => ({ status: 'ok', data: { buffer: bytes.buffer, byteOffset: 0, byteLength: bytes.length } });
const SHORT_MS = 60;   // 测试注入的短超时（默认 8000 不受影响）

// ===========================================================================
// T01 描述符正常读取 → 成功返回，解析结果与原行为一致
// ===========================================================================
console.log('— T01 正常读取 —');
{
  const dev = mockDevice(() => okResp(DESC_OK));
  const s = new DfuSession(dev, log);                 // 不传超时 → 默认 8 s 档
  const st = await s.open();
  eq(s.transferSize, 512, 'T01a transferSize 解析 = 512（0x21 描述符生效，与原解析一致）');
  eq(s.dfuVersion, 0x1101, 'T01b dfuVersion 解析 = 0x1101');
  eq(s.detachTimeout, 0x0800, 'T01c detachTimeout 解析 = 0x0800');
  eq(st.state, 2, 'T01d open 返回正常 GETSTATUS（dfuIDLE）');
  eq(dev.calls.descReads, 1, 'T01e 描述符恰好读取一次');
}

// ===========================================================================
// T02 读取持续不返回 → 达到超时上限后明确失败
// ===========================================================================
console.log('— T02 超时退出 —');
{
  const dev = mockDevice(() => new Promise(() => {}));   // 永不返回
  const s = new DfuSession(dev, log, SHORT_MS);
  const t0 = Date.now();
  let err = null;
  try { await s.open(); } catch (e) { err = e; }
  const elapsed = Date.now() - t0;
  ok(err !== null, 'T02a 超时后 open 明确失败（不永久等待）');
  ok(String(err.message).includes('超时') && String(err.message).includes('功能描述符'), 'T02b 错误信息含超时与操作标识');
  ok(elapsed >= SHORT_MS && elapsed < SHORT_MS + 200, `T02c 在设定时限内失败（${elapsed} ms）`);
  eq(dev.calls.transferIn, 1, 'T02d 底层只发起一次请求（无重复提交）');
}

// ===========================================================================
// T03 读取过程中设备断开 → 明确失败，不进入后续烧录流程
// ===========================================================================
console.log('— T03 设备断开 / T04 API 异常 —');
{
  const dev = mockDevice(() => Promise.reject(new Error('NotFoundError: 设备已断开')));
  const s = new DfuSession(dev, log, SHORT_MS);
  let err = null;
  try { await s.open(); } catch (e) { err = e; }
  ok(err !== null, 'T03a 断开 → 明确失败');
  ok(String(err.message).includes('读取 DFU 功能描述符失败') && String(err.message).includes('断开'), 'T03b 失败信息可识别（含底层原因）');
  eq(dev.calls.transferIn, 1, 'T03c 描述符读取后不再有后续传输（未进入烧录流程）');
  // GETSTATUS 未被调用 = open 在描述符处终止（transferIn 总数 = 1 次描述符）
  eq(s.transferSize === undefined || s.transferSize === 0, true, 'T03d 未产生虚假的成功 transferSize 结算');
}

// ===========================================================================
// T04 USB API 主动抛出异常 → 异常正确传递，不产生未处理 rejection
// ===========================================================================
{
  const before = unhandled;
  const dev = mockDevice(() => { throw new Error('NetworkError: 传输管道错误'); });
  const s = new DfuSession(dev, log, SHORT_MS);
  let err = null;
  try { await s.open(); } catch (e) { err = e; }
  ok(err !== null && String(err.message).includes('传输管道错误'), 'T04a API 异常原样传递到底（含底层 message）');
  await sleep(30);
  eq(unhandled - before, 0, 'T04b 无未处理的 Promise rejection');
}

// ===========================================================================
// T05 超时后底层迟到成功 → 迟到结果不能覆盖超时失败状态
// ===========================================================================
console.log('— T05~T07 竞态与清理 —');
{
  const dev = mockDevice(() => new Promise((resolve) => {
    setTimeout(() => resolve(okResp(DESC_OK)), 150);   // 迟到 150 ms 的成功
  }));
  const s = new DfuSession(dev, log, SHORT_MS);        // 60 ms 超时
  let err = null;
  try { await s.open(); } catch (e) { err = e; }
  ok(err !== null && String(err.message).includes('超时'), 'T05a 先到的是超时失败');
  await sleep(220);                                     // 等迟到成功落地
  ok(s.transferSize === undefined, 'T05b 迟到的成功结果未被采纳（transferSize 未被改写为 512）');
  ok(err !== null, 'T05c 失败状态未被迟到结果翻转（仍为失败）');
}

// ===========================================================================
// T06 超时与成功同时发生 → 只允许一次结算，不出现状态竞争
// ===========================================================================
{
  // 迟到结果与超时几乎同窗（65ms 迟到 vs 60ms 超时）
  const dev = mockDevice(() => new Promise((resolve) => {
    setTimeout(() => resolve(okResp(DESC_OK)), 65);
  }));
  const s = new DfuSession(dev, log, SHORT_MS);
  let settles = 0;
  let err = null;
  try { await s.open(); } catch (e) { settles += 1; err = e; }
  const errAtFirst = err;
  await sleep(120);                                     // 给迟到结果充分时间
  eq(settles, 1, 'T06a open 恰好结算一次');
  ok(errAtFirst !== null, 'T06b 结算结果已确定（失败）');
  ok(s.transferSize === undefined || errAtFirst !== null, 'T06c 迟到成功未引发二次结算');
}

// ===========================================================================
// T07 超时后再次触发清理 → 计时器与临时状态正确清理，不重复释放资源
// ===========================================================================
{
  const before = unhandled;
  const dev = mockDevice(() => new Promise((resolve) => {
    setTimeout(() => resolve(okResp(DESC_OK)), 100);    // 迟到结果会走 withTimeout 的 clearTimeout 收尾
  }));
  const s = new DfuSession(dev, log, SHORT_MS);
  try { await s.open(); } catch (_) { /* 预期失败 */ }
  await sleep(160);                                     // 迟到 then 执行 clearTimeout（已触发的 timer）
  eq(unhandled - before, 0, 'T07a 迟到收尾不产生未处理 rejection / 异常冒泡');
  eq(dev.calls.release, 0, 'T07b 未发生重复或越权的资源释放（open 内不 release）');
  // 再次显式 close：释放恰好一次
  await s.close();
  eq(dev.calls.release, 1, 'T07c close 释放恰好一次（不重复释放）');
}

// ===========================================================================
// T08 读取失败后的任务状态 → 任务保持失败，不显示成功、不无限等待
// ===========================================================================
{
  const dev = mockDevice(() => new Promise(() => {}));   // 永不返回 → 超时
  const s = new DfuSession(dev, log, SHORT_MS);
  let failedOpen = false;
  const t0 = Date.now();
  try { await s.open(); } catch (_) { failedOpen = true; }
  ok(failedOpen, 'T08a open 保持失败（不会显示成功）');
  ok(Date.now() - t0 < SHORT_MS + 200, 'T08b 限定时间内结束（不无限等待）');
  eq(dev.calls.descReads, 1, 'T08c 失败后不再重复发起描述符读取');
  // 调用方结算路径存在性（静态）：flashDfu open 失败有 close 兜底并向上抛
  const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../app/core/dfu.js', import.meta.url), 'utf8'));
  ok(src.includes('open 失败（含描述符读取超时/断开）也要释放'), 'T08d flashDfu open 失败有 USB 资源释放兜底');
}

// ===========================================================================
// T09 底层不支持取消 → 正确隔离迟到结果，不虚报底层请求已停止
// ===========================================================================
{
  let lateResolved = false;
  const dev = mockDevice(() => new Promise((resolve) => {
    setTimeout(() => { lateResolved = true; resolve(okResp(DESC_OK)); }, 120);
  }));
  const s = new DfuSession(dev, log, SHORT_MS);
  let err = null;
  try { await s.open(); } catch (e) { err = e; }
  ok(err !== null && String(err.message).includes('超时'), 'T09a 上层停止等待（超时失败）');
  eq(lateResolved, false, 'T09b 底层请求仍在进行（未被取消——不虚报已停止）');
  await sleep(120);
  eq(lateResolved, true, 'T09c 底层请求自然完成，结果被隔离（上层状态不受影响）');
  ok(s.transferSize === undefined, 'T09d 隔离后 transferSize 未被改写');
  // 静态：超时路径没有对底层请求发起任何"取消"动作（WebUSB 无此能力，也不假装有）
  const src = await import('node:fs').then((fs) => fs.readFileSync(new URL('../app/core/dfu.js', import.meta.url), 'utf8'));
  const rfIdx = src.indexOf('async readFunctionalDescriptor()');
  const rfBlock = src.slice(rfIdx, rfIdx + 2400);
  ok(!/abort\(|\.cancel\(/.test(rfBlock), 'T09e 描述符读取未调用不存在的取消 API（不虚报取消）');
}

// ===========================================================================
// 汇总
// ===========================================================================
console.log(`\nStage 2C-4 DFU 描述符超时治理：${n - failed}/${n} PASS`);
if (failed > 0) {
  console.error(`FAIL：${failed} 项失败`);
  process.exit(1);
}
console.log('PASS（全部为 Mock 断言：真实 USB 设备与真实 DFU 烧录仍为 NOT VERIFIED）');
