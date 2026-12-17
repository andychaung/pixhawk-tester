'use strict';

// ===========================================================================
// P2-06 专项测试：detectDfu 定时器与状态治理（T01~T07）
//
//  - 世代守卫 createDetectGuard 从 flash.js 导出，做**动态**语义测试；
//  - detectDfu / scheduleDetect / deactivate 的接线做**静态**源码断言
//    （闭包 UI 无法离线动态仿真，边界如实标注）；
//  - 不访问 navigator.usb、不连接任何真实设备。
// 注意：Mock 通过 ≠ 真实硬件通过。
// ===========================================================================

import { createDetectGuard } from '../app/views/flash.js';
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

const src = fs.readFileSync(new URL('../app/views/flash.js', import.meta.url), 'utf8');

// ===========================================================================
// T01 detectDfu 创建轮询定时器（静态）
// ===========================================================================
console.log('— T01/T02/T03 定时器创建与清理（静态） —');
{
  ok(/detectTimer = setInterval\(\(\) => \{[\s\S]{0,200}detectDfu\(\);[\s\S]{0,80}\}, 2500\)/.test(src),
    'T01a 轮询定时器存在且周期 2500 ms');
}

// ===========================================================================
// T02 重复调用清理旧轮询（静态：先清后建，单槽）
// ===========================================================================
{
  const schedIdx = src.indexOf('function scheduleDetect()');
  const schedBlock = src.slice(schedIdx, schedIdx + 500);
  ok(schedBlock.includes('if (detectTimer) { clearInterval(detectTimer); detectTimer = null; }'),
    'T02a scheduleDetect 先清理旧轮询再创建（不叠加定时器）');
}

// ===========================================================================
// T03 停止时清理所有相关定时器（静态：deactivate 全清）
// ===========================================================================
{
  const deactIdx = src.indexOf('deactivate() {');
  const deactBlock = src.slice(deactIdx, deactIdx + 400);
  ok(deactBlock.includes('clearInterval(detectTimer)'), 'T03a deactivate 清理 detectTimer');
  ok(deactBlock.includes('clearTimeout(detectRetryTimer)'), 'T03b deactivate 清理 detectRetryTimer（延时重检）');
  ok(deactBlock.includes('clearInterval(idTimer)'), 'T03c deactivate 清理 idTimer（识别轮询）');
}

// ===========================================================================
// T04 旧轮询不能覆盖新轮询结果（动态：世代守卫语义）
// ===========================================================================
console.log('— T04/T06 世代守卫（动态） —');
{
  const g = createDetectGuard();
  const oldGen = g.begin();
  ok(g.isCurrent(oldGen), 'T04a 首代发起后为当前代');
  ok(!g.canPoll(), 'T04b 检测进行中 busy=true（in-flight）');
  const newGen = g.begin();                       // 新轮询/新检测发起
  ok(newGen !== oldGen, 'T04c 新检测获得不同世代号');
  ok(!g.isCurrent(oldGen), 'T04d 旧轮询不再是当前代（其迟到结果必须作废）');
  ok(g.isCurrent(newGen), 'T04e 新轮询为当前代');
  g.release(oldGen);                             // 旧调用结束（迟到释放）
  ok(!g.canPoll(), 'T04f 旧代释放被忽略——busy 仍由新代持有');
  g.release(newGen);
  ok(g.canPoll(), 'T04g 仅当前代释放后 busy 解除');
}

// ===========================================================================
// T06 prompt（手动检测）期间轮询不叠加、不覆盖
// ===========================================================================
{
  const g = createDetectGuard();
  const manualGen = g.begin();                    // 用户点「选择 DFU 设备」
  ok(!g.canPoll(), 'T06a 手动检测进行中轮询被拒绝（不发起会覆盖 prompt 的新检测）');
  g.release(manualGen);
  ok(g.canPoll(), 'T06b 手动检测结束后轮询恢复');
}

// ===========================================================================
// T05 窗口结束后不得继续设置状态（静态：每次 await 后的守卫）
// ===========================================================================
{
  const guards = (src.match(/gen !== detectGuard\.generation\(\) \|\| !active/g) || []).length;
  ok(guards >= 3, `T05a detectDfu 内存在 ≥3 处「世代或窗口」双守卫（实际 ${guards} 处：枚举后/prompt 后/失败分支/渲染前）`);
  ok(src.includes('detectGuard.release(gen);   // 仅当前世代释放 busy'), 'T05b busy 释放按世代归属（finally 中）');
  const renderIdx = src.lastIndexOf('renderDfu();');
  const guardIdx = src.lastIndexOf('gen !== detectGuard.generation() || !active) return;');
  ok(guardIdx > 0 && renderIdx > guardIdx, 'T05c 渲染前有终查守卫（窗口关闭后不写 UI）');
}

// ===========================================================================
// T07 停止后不创建定时器（静态）+ 延时重检句柄化
// ===========================================================================
{
  const schedIdx = src.indexOf('function scheduleDetect()');
  const schedBlock = src.slice(schedIdx, schedIdx + 500);
  ok(schedBlock.includes('if (active && autoDetect)'), 'T07a 定时器仅在 active 时创建');
  ok(src.includes('detectRetryTimer = setTimeout(() => { detectRetryTimer = null; detectDfu(); }, 1800)'),
    'T07b 延时重检句柄化（可清理、触发后自清）');
}

// ===========================================================================
// 汇总
// ===========================================================================
console.log(`\nP2-06 detectDfu 定时器治理：${n - failed}/${n} PASS`);
if (failed > 0) {
  console.error(`FAIL：${failed} 项失败`);
  process.exit(1);
}
console.log('PASS（guard 为动态测试、接线为静态断言；真实 USB 枚举行为 NOT VERIFIED）');
