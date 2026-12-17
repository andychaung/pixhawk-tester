'use strict';

// ===========================================================================
// P2-04 专项测试：Main 串口烧录资源释放治理（T01~T10）
//
//  - SerialLink（link.js，ESM）以 mock WebSerialPort 替身做**动态**生命周期测试；
//  - flash.js 闭包层（closeBootloaderSerial 身份校验、失败清理、原始错误保留）
//    以**静态源码断言**覆盖（闭包 UI 无法离线动态仿真，边界如实标注）；
//  - 不访问 navigator.serial、不连接任何真实串口设备。
// 注意：Mock 通过 ≠ 真实硬件通过。
// ===========================================================================

import { SerialLink } from '../app/core/link.js';
import fs from 'node:fs';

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

function mockPort(opts = {}) {
  const listeners = {};
  return {
    closeCalls: 0,
    closeFail: opts.closeFail || null,
    readable: { getReader: () => ({ read: async () => new Promise(() => {}), cancel: async () => {} }) },
    writable: { getWriter: () => ({ write: async () => {}, releaseLock() {} }) },
    async open() {},
    getWriter() { return { write: async () => {}, releaseLock() {} }; },
    addEventListener(ev, cb) { (listeners[ev] ||= []).push(cb); },
    removeEventListener(ev, cb) {
      const a = listeners[ev] || [];
      const i = a.indexOf(cb);
      if (i >= 0) a.splice(i, 1);
    },
    async close() {
      this.closeCalls += 1;
      if (this.closeFail) throw new Error(this.closeFail);
    },
    fireDisconnect() { for (const cb of listeners['disconnect'] || []) cb(); },
  };
}
const LOGS = [];
const mkLink = () => new SerialLink((level, msg) => LOGS.push(`${level}: ${msg}`));

// ===========================================================================
// T01 正常关闭 → 资源正确释放一次（且重复关闭零副作用）
// ===========================================================================
console.log('— T01/T06/T07 SerialLink.close 生命周期（动态） —');
{
  const link = mkLink();
  const port = mockPort();
  await link.open(port, 115200);
  ok(link.isOpen, 'T01a 打开后 isOpen=true');
  await link.close();
  eq(port.closeCalls, 1, 'T01b 底层 close 恰好一次');
  eq(link.isOpen, false, 'T01c 关闭后 isOpen=false（真实状态）');
  await link.close();                                   // 重复清理
  eq(port.closeCalls, 1, 'T01d 重复清理零副作用（不二次释放）');
}

// ===========================================================================
// T06 close 操作失败 → 不伪报关闭成功（保留真实 isOpen，错误可识别）
// ===========================================================================
{
  const link = mkLink();
  const port = mockPort({ closeFail: 'InvalidStateError: 底层忙' });
  await link.open(port, 115200);
  let err = null;
  try { await link.close(); } catch (e) { err = e; }
  ok(err !== null && String(err.message).includes('串口关闭失败'), 'T06a close 失败明确抛错（不静默伪报成功）');
  ok(link.isOpen, 'T06b 失败后 isOpen 仍 true（保留真实状态，可重试）');
  // 重试路径：底层恢复后可真正关闭
  port.closeFail = null;
  await link.close();
  eq(link.isOpen, false, 'T06c 重试成功后状态更新为已关闭');
  eq(port.closeCalls, 2, 'T06d 重试确实再次调用底层 close');
}

// ===========================================================================
// T07 重复清理 → 幂等（T01 已验，补充多轮）
// ===========================================================================
{
  const link = mkLink();
  const port = mockPort();
  await link.open(port, 115200);
  await link.close();
  await link.close();
  await link.close();
  eq(port.closeCalls, 1, 'T07 三轮清理后底层仍只关闭一次');
}

// ===========================================================================
// T05 串口意外断开 → 状态正确，无重复关闭
// ===========================================================================
console.log('— T05 断开 / T04 中止不提前确认 / T10 重启 —');
{
  const link = mkLink();
  const port = mockPort();
  await link.open(port, 115200);
  ok(link.isOpen, 'T05a 断开前 isOpen=true');
  port.fireDisconnect();
  eq(link.isOpen, false, 'T05b 确认断开后 isOpen 立即更新为 false（不继续显示已打开）');
  await link.close();                                   // 对已断开连接做一次收尾
  eq(port.closeCalls, 1, 'T05c 收尾关闭恰好一次（不重复操作底层）');
  await link.close();
  eq(port.closeCalls, 1, 'T05d 再次清理幂等');
}

// ===========================================================================
// T04 用户中止 → 不提前确认连接关闭（close 未成功前状态保持真实）
// ===========================================================================
{
  const link = mkLink();
  const port = mockPort({ closeFail: 'busy' });
  await link.open(port, 115200);
  // 中止路径调用清理：失败前 isOpen 不得被提前置 false
  ok(link.isOpen, 'T04a 清理发起前 isOpen=true');
  let err = null;
  try { await link.close(); } catch (e) { err = e; }
  ok(err !== null, 'T04b 中止清理按真实关闭结果上报（失败=抛错，不提前确认已关）');
  ok(link.isOpen, 'T04c 关闭未确认前 isOpen 保持 true（不虚假标记已关闭）');
}

// ===========================================================================
// T10 失败后重新启动烧录 → 新任务/新连接正常启动，旧资源不干扰
// ===========================================================================
{
  const oldLink = mkLink();
  const oldPort = mockPort({ closeFail: 'stuck' });
  await oldLink.open(oldPort, 115200);
  try { await oldLink.close(); } catch (_) { /* 旧连接关闭失败，资源残留 */ }
  const newLink = mkLink();
  const newPort = mockPort();
  await newLink.open(newPort, 115200);                  // 新任务新连接
  ok(newLink.isOpen, 'T10a 新连接正常打开（不被旧任务残留阻塞）');
  // 旧任务迟到的清理动作只作用于旧实例
  try { await oldLink.close(); } catch (_) { /* noop */ }
  ok(newLink.isOpen, 'T10b 旧任务迟到清理不影响新连接');
  await newLink.close();
  eq(newLink.isOpen, false, 'T10c 新任务正常收尾');
}

// ===========================================================================
// T02 / T03 / T08 / T09：flash.js 闭包层（静态断言，边界如实标注）
// ===========================================================================
console.log('— T02/T03/T08/T09 flash.js 清理流程（静态断言） —');
{
  const src = fs.readFileSync(new URL('../app/views/flash.js', import.meta.url), 'utf8');
  // T02 startFlash 启动失败：cube 路径任务资源在 try 内，失败路径有清理
  ok(src.includes('const adoptedLink = found.link;'), 'T02a 任务中创建的串口资源有身份标记');
  ok(src.includes('if (blLink === adoptedLink) await closeBootloaderSerial(adoptedLink);'), 'T02b 失败路径按身份清理任务资源');
  ok(src.includes('const idGate = evaluateFlashGate'), 'T02c 门禁（启动期失败源之一）位于清理保护范围内');
  // T03 烧录中途异常：清理执行且原始错误重抛
  ok(/} catch \(err\) \{\s*\n\s*\/\/ 失败\/中止[\s\S]*?throw err;\s*\n\s*\}/.test(src), 'T03a 中途异常进入统一清理并重抛原始错误');
  // T08 旧任务迟到事件：身份校验拒绝误清新连接
  ok(src.includes('if (expectedLink && blLink !== expectedLink)'), 'T08a 迟到清理被身份校验拒绝（不碰新任务连接）');
  ok(src.includes('if (blLink === link) blLink = null'), 'T08b 只有 close 成功且仍是同一连接才摘槽');
  // T09 原始异常与清理异常同时发生：原始异常不丢失
  ok(src.includes('清理串口失败（不影响原始错误：'), 'T09a 清理失败仅附加记录，标明不影响原始错误');
  const catchIdx = src.indexOf('if (blLink === adoptedLink) await closeBootloaderSerial(adoptedLink);');
  const throwIdx = src.indexOf('throw err;', catchIdx);
  ok(catchIdx > 0 && throwIdx > catchIdx, 'T09b 清理在前、原始错误重抛在后（顺序保证不被覆盖）');
  // 成功路径收尾关闭失败不改判成功（保持原语义）
  ok(src.includes('收尾关闭串口失败（烧录已成功）'), 'T09c 成功路径清理错误不覆盖成功判定');
}

// ===========================================================================
// 汇总
// ===========================================================================
console.log(`\nP2-04 串口资源释放治理：${n - failed}/${n} PASS`);
if (failed > 0) {
  console.error(`FAIL：${failed} 项失败`);
  process.exit(1);
}
console.log('PASS（SerialLink 为动态 Mock 测试；flash.js 闭包层为静态断言；真实串口硬件 NOT VERIFIED）');
