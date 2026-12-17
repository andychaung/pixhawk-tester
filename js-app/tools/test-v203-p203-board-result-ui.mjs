'use strict';

// ===========================================================================
// P2-03 专项测试：整板结果 UI（仅聚合展示）（T01~T07）
//
//  - summarizeBoard（模块级导出）做**动态**快照测试；渲染接线做**静态**断言；
//  - 明确验证「只展示不判定」：renderBoardResult 不得调用聚合/结算函数；
//  - 不访问 DOM/硬件（flash.js 闭包 UI 不离线仿真，边界如实标注）。
// 注意：Mock 通过 ≠ 真实硬件通过。
// ===========================================================================

import {
  createProductionTask, createChildTask, settleChildTask,
  aggregateProductionTask, summarizeBoard,
} from '../app/views/flash.js';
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
  ok(JSON.stringify(a) === JSON.stringify(b), `${msg}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`.replace(/$/, '）'));
}

// ===========================================================================
// T01 无任务 → null（UI 隐藏）
// ===========================================================================
console.log('— T01/T02 summarizeBoard 快照（动态） —');
{
  eq(summarizeBoard(null), null, 'T01 无整板任务返回 null');
}

// ===========================================================================
// T02 快照字段完整（任务号/状态/overall/子任务/路由）
// ===========================================================================
{
  const pt = createProductionTask();
  const io = createChildTask(pt, 'io');
  const main = createChildTask(pt, 'main', 'cube-dfu-serial');
  const s = summarizeBoard(pt);
  eq(s.taskId, pt.productionTaskId, 'T02a 任务号');
  eq(s.status, 'RUNNING', 'T02b 任务状态');
  eq(s.overall, null, 'T02c 未结算 overall=null');
  eq(s.io.status, 'RUNNING', 'T02d IO 子任务状态');
  eq(s.io.source, 'stlink', 'T02e IO 来源');
  eq(s.main.status, 'RUNNING', 'T02f Main 子任务状态');
  eq(s.main.route, 'cube-dfu-serial', 'T02g Main 路由');
}

// ===========================================================================
// T04 结算后 overall 反映聚合结果（FAILED 优先，展示与规则一致）
// ===========================================================================
console.log('— T04/T05 结算与单路（动态） —');
{
  const pt = createProductionTask();
  const io = createChildTask(pt, 'io');
  const main = createChildTask(pt, 'main', 'serial');
  settleChildTask(io, 'PASSED');
  settleChildTask(main, 'FAILED', 'bootloader 擦除失败');
  aggregateProductionTask(pt);
  const s = summarizeBoard(pt);
  eq(s.overall, 'FAILED', 'T04a 展示的整板结果 = FAILED（与 FAILED 优先裁决一致）');
  eq(s.io.status, 'PASSED', 'T04b IO 子状态独立展示');
  eq(s.main.status, 'FAILED', 'T04c Main 子状态独立展示');
}

// ===========================================================================
// T05 单路兼容：只有 IO 或只有 Main 也能展示
// ===========================================================================
{
  const pt1 = createProductionTask();
  const io = createChildTask(pt1, 'io');
  settleChildTask(io, 'PASSED');
  aggregateProductionTask(pt1);
  const s1 = summarizeBoard(pt1);
  eq(s1.overall, 'PASSED', 'T05a 单路 IO：整板 = 该路结果');
  eq(s1.main, null, 'T05b 单路 IO：Main 为 null（UI 显示未开始）');
  const pt2 = createProductionTask();
  const main = createChildTask(pt2, 'main', 'webusb-dfu');
  settleChildTask(main, 'CANCELLED');
  aggregateProductionTask(pt2);
  const s2 = summarizeBoard(pt2);
  eq(s2.overall, 'CANCELLED', 'T05c 单路 Main：整板 = 该路结果');
  eq(s2.io, null, 'T05d 单路 Main：IO 为 null');
}

// ===========================================================================
// T06 刷新调用点（静态）：创建×2 + 结算×2 + 挂载
// T03 未结算显示 RUNNING（静态）
// T07 只展示不判定（静态）：renderBoardResult 体内无聚合/结算调用
// ===========================================================================
console.log('— T03/T06/T07 渲染接线（静态） —');
{
  const src = fs.readFileSync(new URL('../app/views/flash.js', import.meta.url), 'utf8');
  const calls = (src.match(/renderBoardResult\(\);/g) || []).length;
  ok(calls >= 4, `T06a renderBoardResult 调用点 ≥4（创建×2+结算×2，实际 ${calls}）`);
  ok(src.includes("const overall = s.overall || 'RUNNING';"), 'T03 未结算时整板显示 RUNNING（不谎报结果）');
  ok(src.includes('hero,\n    boardResultBox,'), 'T06b 展示条挂载于 hero 之后');
  const fnIdx = src.indexOf('function renderBoardResult()');
  const fnBlock = src.slice(fnIdx, fnIdx + 900);
  ok(!fnBlock.includes('aggregateProductionTask') && !fnBlock.includes('settleChildTask'),
    'T07a 渲染函数不调用聚合/结算（仅展示，不参与判定）');
  ok(fnBlock.includes('summarizeBoard(productionTask)'), 'T07b 渲染数据源为只读快照');
}

// ===========================================================================
// 汇总
// ===========================================================================
console.log(`\nP2-03 整板结果 UI：${n - failed}/${n} PASS`);
if (failed > 0) {
  console.error(`FAIL：${failed} 项失败`);
  process.exit(1);
}
console.log('PASS（summarizeBoard 动态、渲染接线静态；真实烧录整板展示 NOT VERIFIED）');
