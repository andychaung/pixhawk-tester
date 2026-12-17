'use strict';

// ===========================================================================
// V2.0.3 Stage 2C-2 专项测试：ST-LINK 取消链路可靠性（T01~T14）
//
//  - main.js 经 Module._load mock 'electron' / 'node:child_process' 后 require，
//    用 FakeChild 验证「停止确认以真实退出证据为准」与多段段间取消；
//  - flash.js 以 ES module 直测任务模型 + 静态源码断言渲染层结算分支；
//  - 全部离线执行：不启动真实 CLI、不连接 ST-LINK/Pixhawk、不执行真实烧录。
// 注意：本文件全部为 Mock 断言，Mock 通过 ≠ 真实硬件通过。
// ===========================================================================

import Module from 'node:module';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';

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
async function waitFor(cond, timeoutMs = 3000, what = '条件') {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor 超时：${what}`);
    await sleep(5);
  }
}

// ===========================================================================
// 模块级：flash.js 任务模型（T11~T13 结算断言）
// ===========================================================================
globalThis.window = globalThis.window || {};
globalThis.document = globalThis.document || { addEventListener() {}, removeEventListener() {} };
const flashMod = await import('../app/views/flash.js');
const {
  isTerminalState, createChildTask, settleChildTask, aggregateProductionTask, createProductionTask,
} = flashMod;

// ===========================================================================
// FakeChild：可控事件时序（无真实进程）
// ===========================================================================
class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.pid = 4242;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.exitCode = null;
    this.signalCode = null;
    this.killCalls = 0;
    this.onKill = null;   // 测试定制：默认 kill 什么都不做（进程"杀不掉"）
  }
  kill() {
    this.killCalls += 1;
    if (this.onKill) return this.onKill();
    return true;
  }
  emitClose(code) {
    this.exitCode = code ?? 0;
    this.emit('close', code ?? 0);
  }
}

const spawned = [];
let manualMode = true;   // 手动模式：spawn 不产生任何自动行为，由测试编排时序
function spawnMock(cmd) {
  if (String(cmd).toLowerCase().includes('taskkill')) {
    const c = new FakeChild();
    setImmediate(() => c.emitClose(0));
    return c;
  }
  if (manualMode) {
    const c = new FakeChild();
    spawned.push(c);
    return c;
  }
  const c = new FakeChild();
  spawned.push(c);
  setImmediate(() => {
    c.stdout.emit('data', Buffer.from('Download verified successfully\r\n'));
    c.emitClose(0);
  });
  return c;
}

// ===========================================================================
// main.js mock 装载 + IPC handler 捕获
// ===========================================================================
const handlers = new Map();
const electronMock = {
  app: {
    getPath: () => os.tmpdir(),
    whenReady: () => new Promise(() => {}),
    on: () => {},
    getVersion: () => '0.0.0-test',
    quit: () => {},
  },
  BrowserWindow: class BrowserWindow { static getAllWindows() { return []; } },
  session: { defaultSession: {} },
  ipcMain: { handle: (name, fn) => handlers.set(name, fn), on: () => {} },
  dialog: {},
  net: { fetch: async () => { throw new Error('offline'); } },
};

process.env.STM32_PROGRAMMER_CLI = fileURLToPath(import.meta.url);
const requireCjs = createRequire(import.meta.url);
const realCp = requireCjs('node:child_process');
const origLoad = Module._load;
Module._load = function patched(request) {
  if (request === 'electron') return electronMock;
  if (request === 'node:child_process') return { execFile: realCp.execFile, spawn: spawnMock };
  return origLoad.apply(this, arguments);
};
let mainMod;
try {
  mainMod = requireCjs('../main.js');
} finally {
  Module._load = origLoad;
}
ok(typeof mainMod.registerIpc === 'function', 'MC01 main.js 可注入测试（registerIpc 导出）');
ok('stlinkTaskRef' in mainMod, 'MC02 stlinkTaskRef 访问器已导出（ST-LINK 任务生命周期可注入/断言）');
mainMod.registerIpc();

const abortStlink = handlers.get('cube:stlink-abort');
const flashStlink = handlers.get('cube:flash-stlink');
ok(typeof abortStlink === 'function' && typeof flashStlink === 'function', 'MC03 stlink abort/flash handler 已注册');

const mkEvent = (log) => ({ sender: { send: (channel, payload) => log.push({ channel, payload }), isDestroyed: () => false } });
const seg = (address, len = 8) => [{ address, data: Array.from({ length: len }, (_, i) => i) }];
const mkTask = (child = null) => ({ taskId: `io-t-${Math.random().toString(36).slice(2, 8)}`, active: true, child, cancelRequested: false });

// ===========================================================================
// T01 kill 后立即 close → 确认停止
// ===========================================================================
console.log('— T01~T06 停止确认（abort handler 层，FakeChild） —');
{
  const task = mkTask();
  const c = new FakeChild();
  c.onKill = () => c.emitClose(0);          // kill 后立刻真实退出
  task.child = c;
  mainMod.stlinkTaskRef = task;
  const r = await abortStlink(null, null);
  eq([r.stopped, r.reason], [true, 'exited'], 'T01a kill 后 close → stopped:true/exited');
  eq(task.child, null, 'T01b 确认退出后按身份清理句柄');
}

// ===========================================================================
// T02 kill 成功但 3 秒无退出证据 → stopped:false，句柄保留
// ===========================================================================
{
  const task = mkTask();
  const c = new FakeChild();                // onKill=null：杀不掉、无 close
  task.child = c;
  mainMod.stlinkTaskRef = task;
  const r = await abortStlink(null, null);
  eq([r.stopped, r.reason], [false, 'timeout'], 'T02a 3s 无退出证据 → stopped:false/timeout');
  ok(task.child === c, 'T02b 停止未确认 → 句柄保留（不释放仍可能活动的进程引用）');
  ok(c.killCalls >= 1, 'T02c 已实际发出 kill 请求（但请求≠停止证据）');
  // 迟到 close 的句柄清理由任务生命周期 listener 负责（真实 handler 场景
  // 在 T06d 覆盖）：注入式 child 未绑定 listener，此处不重复模拟。
  mainMod.stlinkTaskRef = null;
}

// ===========================================================================
// T03 kill 抛错，随后 close → 仍按真实退出证据确认
// ===========================================================================
{
  const task = mkTask();
  const c = new FakeChild();
  c.onKill = () => { throw new Error('kill failed'); };
  setTimeout(() => c.emitClose(0), 100);    // 进程随后自行退出
  task.child = c;
  mainMod.stlinkTaskRef = task;
  const r = await abortStlink(null, null);
  eq([r.stopped, r.reason], [true, 'exited'], 'T03 kill 抛错但随后 close → 按真实证据确认停止');
  eq(task.child, null, 'T03b 确认后清理句柄');
}

// ===========================================================================
// T04 先 exit 后 close（退出状态已写入、close 未派发）→ 预检确认
// ===========================================================================
{
  const task = mkTask();
  const c = new FakeChild();
  c.exitCode = 0;                          // exit 已发生、close 还没来
  task.child = c;
  mainMod.stlinkTaskRef = task;
  const r = await abortStlink(null, null);
  eq([r.stopped, r.reason], [true, 'exited'], 'T04 exitCode 预检 → 立即确认（不白等 close）');
  eq(c.killCalls, 0, 'T04b 已退出进程不再发 kill');
  eq(task.child, null, 'T04c 句柄清理');
}

// ===========================================================================
// T05 error（有 pid）后 close：error 不虚构退出、close 才清理、不误清新句柄
// ===========================================================================
console.log('— T05~T06 error/close 竞态（真实 flash-stlink handler + FakeChild） —');
{
  spawned.length = 0;
  const logs = [];
  const p = flashStlink(mkEvent(logs), { segments: seg(0x08000000), taskId: 'io-t5', productionTaskId: 'pt-t5' });
  await waitFor(() => spawned.length === 1, 3000, 'T05 spawn');
  const task = mainMod.stlinkTaskRef;
  const c = spawned[0];
  ok(task && task.child === c, 'T05a spawn 后 child 登记到当前任务');
  c.emit('error', new Error('boom'));       // 有 pid 的 error
  await sleep(10);
  ok(task.child === c, 'T05b 有 pid 的 error 不清理句柄（error ≠ 进程已退出）');
  c.emitClose(0);                           // close 随后到达
  const res = await p;
  eq(res.ok, false, 'T05c error 已按失败收尾（done(-1) 先于 close）');
  await sleep(10);
  eq(mainMod.stlinkTaskRef, null, 'T05d close 到达后任务表按身份释放（无重复结算/残留）');
}

// ===========================================================================
// T06 error 后一直没有 close（有 pid）→ abort 不得虚构退出确认
// ===========================================================================
{
  spawned.length = 0;
  const logs = [];
  const p = flashStlink(mkEvent(logs), { segments: seg(0x08000000), taskId: 'io-t6', productionTaskId: 'pt-t6' });
  await waitFor(() => spawned.length === 1, 3000, 'T06 spawn');
  const task = mainMod.stlinkTaskRef;
  const c = spawned[0];
  c.emit('error', new Error('boom'));
  await sleep(10);
  ok(task.child === c, 'T06a error 后句柄仍在（等待真实退出证据）');
  const r = await abortStlink(null, null);
  eq([r.stopped, r.reason], [false, 'timeout'], 'T06b 无 close 证据 → stopped:false（不虚构确认）');
  ok(task.child === c, 'T06c 未确认 → 句柄保留');
  c.emitClose(0);                           // 收尾
  await p;
  await sleep(10);
  eq(mainMod.stlinkTaskRef, null, 'T06d 最终真实退出后任务表释放');
}

// ===========================================================================
// T07 第一段完成、第二段启动前取消 → 不启动第二段
// ===========================================================================
console.log('— T07~T09 多段段间取消 —');
{
  spawned.length = 0;
  const logs = [];
  const p = flashStlink(mkEvent(logs), { segments: [...seg(0x08000000), ...seg(0x08010000)], taskId: 'io-t7', productionTaskId: 'pt-t7' });
  await waitFor(() => spawned.length === 1, 3000, 'T07 段1 spawn');
  const c = spawned[0];
  c.stdout.emit('data', Buffer.from('Download verified successfully\r\n'));
  c.emitClose(0);                           // 段1 正常完成；同一同步块内发起取消
  const rAbort = await abortStlink(null, null);
  const res = await p;
  eq([rAbort.stopped, rAbort.reason], [true, 'no_active_process'], 'T07a 段间取消 → 无进程需停，进程层确认成立');
  eq(spawned.length, 1, 'T07b 第二段未启动（段间取消不 spawn）');
  eq([res.ok, res.cancelled], [false, true], 'T07c handler 返回 cancelled:true/ok:false');
  eq(mainMod.stlinkTaskRef, null, 'T07d 任务收尾释放');
}

// ===========================================================================
// T08 第二段运行期间取消 → 确认当前 child 停止后结算
// ===========================================================================
{
  spawned.length = 0;
  const logs = [];
  const p = flashStlink(mkEvent(logs), { segments: [...seg(0x08000000), ...seg(0x08010000)], taskId: 'io-t8', productionTaskId: 'pt-t8' });
  await waitFor(() => spawned.length === 1, 3000, 'T08 段1 spawn');
  const c1 = spawned[0];
  c1.stdout.emit('data', Buffer.from('Download verified successfully\r\n'));
  c1.emitClose(0);
  await waitFor(() => spawned.length === 2, 3000, 'T08 段2 spawn');
  const task = mainMod.stlinkTaskRef;
  const c2 = spawned[1];
  ok(task && task.child === c2, 'T08a 段2 运行中 child 登记');
  c2.onKill = () => c2.emitClose(1);        // kill 后真实退出（非 0 码）
  const rAbort = await abortStlink(null, null);
  const res = await p;
  eq(rAbort.stopped, true, 'T08b 运行中取消 → 等到真实 close 才确认停止');
  eq(spawned.length, 2, 'T08c 未启动第三段（共 2 段）');
  eq(res.cancelled, true, 'T08d handler 标记 cancelled');
  eq(res.ok, false, 'T08e 取消场景不返回 ok:true');
  eq(mainMod.stlinkTaskRef, null, 'T08f 任务收尾释放');
}

// ===========================================================================
// T09 段间连续两次取消 → 幂等、结果一致、不重复结算
// ===========================================================================
{
  spawned.length = 0;
  const logs = [];
  const p = flashStlink(mkEvent(logs), { segments: [...seg(0x08000000), ...seg(0x08010000)], taskId: 'io-t9', productionTaskId: 'pt-t9' });
  await waitFor(() => spawned.length === 1, 3000, 'T09 段1 spawn');
  const c = spawned[0];
  c.stdout.emit('data', Buffer.from('Download verified successfully\r\n'));
  c.emitClose(0);
  const r1 = await abortStlink(null, null);
  const r2 = await abortStlink(null, null); // 段间重复点击
  const res = await p;
  eq(r1.stopped, true, 'T09a 第一次段间取消 → stopped:true');
  eq(r2.stopped, true, 'T09b 重复取消 → 仍 stopped:true（幂等，结果一致）');
  eq(spawned.length, 1, 'T09c 第二段未启动');
  eq(res.cancelled, true, 'T09d handler 结果一致');
  // 结算幂等：终态只结算一次
  const ioT = { status: 'RUNNING', result: null, error: null, finishedAt: null };
  eq(settleChildTask(ioT, 'CANCELLED'), true, 'T09e 首次结算成功');
  eq(settleChildTask(ioT, 'CANCELLED'), false, 'T09f 重复结算被拒绝（不重复结算）');
}

// ===========================================================================
// T10 旧 child 的 close 迟到，新任务已启动 → 不清新任务句柄
// ===========================================================================
console.log('— T10 迟到 close 的身份隔离 —');
{
  spawned.length = 0;
  // 旧任务：活动但 child 未退出
  const oldTask = mkTask(new FakeChild());
  mainMod.stlinkTaskRef = oldTask;
  // 新任务启动（handler 覆盖单槽）
  const logs = [];
  const p = flashStlink(mkEvent(logs), { segments: seg(0x08000000), taskId: 'io-t10', productionTaskId: 'pt-t10' });
  await waitFor(() => spawned.length === 1, 3000, 'T10 新任务 spawn');
  const newTask = mainMod.stlinkTaskRef;
  const newChild = spawned[0];
  ok(newTask !== oldTask && newTask.child === newChild, 'T10a 新任务持有自己的 child');
  // 旧 child 迟到 close（其 listener 绑定旧 task 引用）
  oldTask.child.emitClose(0);
  await sleep(10);
  eq(mainMod.stlinkTaskRef, newTask, 'T10b 迟到 close 不影响新任务的任务表');
  eq(newTask.child, newChild, 'T10c 迟到 close 不清新任务的 child 句柄');
  // 收尾新任务
  newChild.stdout.emit('data', Buffer.from('Download verified successfully\r\n'));
  newChild.emitClose(0);
  const res = await p;
  eq(res.ok, true, 'T10d 新任务正常完成');
  eq(mainMod.stlinkTaskRef, null, 'T10e 新任务收尾释放');
}

// ===========================================================================
// T11 取消后迟到的进度事件不覆盖终态（模块级 + 静态源码断言）
// ===========================================================================
console.log('— T11~T14 渲染层结算语义（模块级 + 静态断言，边界如实标注） —');
{
  const pt = createProductionTask();
  const ioT = createChildTask(pt, 'io');
  eq(settleChildTask(ioT, 'CANCELLED'), true, 'T11a 取消结算成功');
  ok(isTerminalState(ioT.status), 'T11b 进入终态');
  eq(settleChildTask(ioT, 'FAILED'), false, 'T11c 迟到失败事件不能覆盖终态');
  eq(settleChildTask(ioT, 'PASSED'), false, 'T11d 迟到成功事件不能覆盖终态');
  // 渲染层双保险的静态存在性（动态行为在闭包内，边界如实标注）
  const flashSrc = fs.readFileSync(fileURLToPath(new URL('../app/views/flash.js', import.meta.url)), 'utf8');
  ok(flashSrc.includes('if (ioTask && isTerminalState(ioTask.status)) return;'), 'T11e IO 回调存在终态丢弃防线');
  ok(flashSrc.includes('confirmed = Boolean(r && r.stopped)'), 'T11f 结算前执行停止确认（不以点击/kill 为证据）');
  ok(flashSrc.includes("settleAndAggregate(ioTask, 'INCOMPLETE', '停止未确认"), 'T11g 停止未确认 → INCOMPLETE（不谎报 CANCELLED）');
}

// ===========================================================================
// T12 正常多段全部完成 → 原有 PASSED 语义保持
// ===========================================================================
{
  const pt = createProductionTask();
  const ioT = createChildTask(pt, 'io');
  eq(settleChildTask(ioT, 'PASSED'), true, 'T12a 正常完成结算 PASSED');
  eq(aggregateProductionTask(pt), true, 'T12b 单任务聚合结算');
  eq(pt.result, 'PASSED', 'T12c 单路 = 该路结果（10.4 兼容）');
}

// ===========================================================================
// T13 子进程自然失败并退出 → FAILED，不误报 CANCELLED
// ===========================================================================
{
  // 渲染层：stlinkAborted=false 时 res.ok=false → FAILED（静态断言该分支存在）
  const flashSrc = fs.readFileSync(fileURLToPath(new URL('../app/views/flash.js', import.meta.url)), 'utf8');
  ok(flashSrc.includes("settleAndAggregate(ioTask, 'FAILED', res?.error"), 'T13a 非中止失败 → FAILED 分支存在');
  ok(!/stlinkAborted \? 'CANCELLED' : 'FAILED'/.test(flashSrc), 'T13b 旧的「中止即 CANCELLED」无确认写法已移除');
  // 模块级：FAILED 是合法终态且不被聚合误改
  const pt = createProductionTask();
  const ioT = createChildTask(pt, 'io');
  const mainT = createChildTask(pt, 'main', 'serial');
  settleChildTask(ioT, 'FAILED');
  settleChildTask(mainT, 'PASSED');
  eq(aggregateProductionTask(pt), true, 'T13c 聚合结算');
  eq(pt.result, 'FAILED', 'T13d 任一 FAILED → 整板 FAILED（2A.2 裁决保持）');
}

// ===========================================================================
// T14 重复 abort IPC → 同一任务结果一致且不重复结算
// ===========================================================================
{
  const task = mkTask();
  const c = new FakeChild();
  c.onKill = () => c.emitClose(0);
  task.child = c;
  mainMod.stlinkTaskRef = task;
  const r1 = await abortStlink(null, null);
  const r2 = await abortStlink(null, null); // 重复 IPC（任务已释放）
  const r3 = await abortStlink(null, null);
  eq(r1.stopped, true, 'T14a 首次取消确认停止');
  ok(r2.stopped === true && ['not_running', 'no_active_process'].includes(r2.reason),
    `T14b 重复取消 → 幂等 stopped:true（reason=${r2.reason}，任务已释放=not_running / 任务收尾中=no_active_process）`);
  eq(r3.stopped, true, 'T14c 第三次同样幂等（结果一致）');
  mainMod.stlinkTaskRef = null;
}

// ===========================================================================
// 汇总
// ===========================================================================
console.log(`\nStage 2C-2 ST-LINK 取消链路：${n - failed}/${n} PASS`);
if (failed > 0) {
  console.error(`FAIL：${failed} 项失败`);
  process.exit(1);
}
console.log('PASS（全部为 Mock 断言：真实 CLI 取消与硬件行为仍为 NOT VERIFIED）');
