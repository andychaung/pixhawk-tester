'use strict';

// ===========================================================================
// V2.0.3 Stage 2C-3 专项测试：IO/Main 烧录执行互斥（T01~T15）
//
//  - main.js 经 Module._load mock 'electron' / 'node:child_process' 后 require，
//    用 FakeChild 验证主进程原子互斥、拒绝路径、释放规则与异常恢复；
//  - flash.js 静态断言渲染层申请/释放/入口禁用联动（闭包 UI 不做动态仿真）；
//  - 全部离线执行：不启动真实 CLI、不连接任何设备、不执行真实烧录。
// 注意：本文件全部为 Mock 断言，Mock 通过 ≠ 真实硬件通过；互斥验证通过
//       ≠ NRST 并行风险已解除（HW-03 保持 BLOCKED）。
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

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.pid = 4242;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.exitCode = null;
    this.signalCode = null;
    this.killCalls = 0;
    this.onKill = null;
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
let spawnMode = 'manual';   // manual | auto-verified | throw
function spawnMock(cmd) {
  if (String(cmd).toLowerCase().includes('taskkill')) {
    const c = new FakeChild();
    setImmediate(() => c.emitClose(0));
    return c;
  }
  if (spawnMode === 'throw') throw new Error('spawn failed');
  const c = new FakeChild();
  spawned.push(c);
  if (spawnMode === 'auto-verified') {
    setImmediate(() => {
      c.stdout.emit('data', Buffer.from('Download verified successfully\r\n'));
      c.emitClose(0);
    });
  }
  return c;
}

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
mainMod.registerIpc();

const acquireH = handlers.get('cube:flash-acquire');
const releaseH = handlers.get('cube:flash-release');
const flashStlink = handlers.get('cube:flash-stlink');
const flashBoot = handlers.get('cube:flash-bootloader');
const abortStlink = handlers.get('cube:stlink-abort');
const abortBoot = handlers.get('cube:flash-bootloader-abort');
ok([acquireH, releaseH, flashStlink, flashBoot, abortStlink, abortBoot].every((f) => typeof f === 'function'), 'MC01 六个目标 handler 已注册');
const fx = () => mainMod.flashExecutionRef;
const resetFx = () => { fx().owner = null; fx().taskId = null; fx().state = 'IDLE'; mainMod.stlinkTaskRef = null; mainMod.bootloaderChildren.clear(); };
const mkEvent = (log) => ({ sender: { send: (c, p) => log.push({ c, p }), isDestroyed: () => false } });
const SEG = [{ address: 0x08000000, data: [1, 2, 3, 4] }];
const BOOT = { data: [112, 71, 0, 0], address: 0x08000000, serial: 'SN1' };

// ===========================================================================
// T01 IO 运行时启动 Main → Main 被拒，不产生 Main 子进程
// ===========================================================================
console.log('— T01~T04 双向互斥与竞争 —');
{
  resetFx();
  const a1 = await acquireH(null, 'IO', 'io-t1');
  eq(a1.granted, true, 'T01a IO 获得执行资源');
  spawned.length = 0;
  const r = await flashBoot(mkEvent([]), { ...BOOT, taskId: 'main-t1' });
  eq([r.ok, r.rejected], [false, true], 'T01b IO 占用时 Main handler 被拒');
  ok(String(r.error).includes('IO 烧录正在执行'), 'T01c 拒绝原因明确指向 IO 占用');
  eq(spawned.length, 0, 'T01d 未产生任何 Main 子进程');
  eq(fx().owner, 'IO', 'T01e 资源仍归 IO');
  const rel = await releaseH(null, 'IO', 'io-t1');
  eq(rel.released, true, 'T01f IO 结束后释放');
}

// ===========================================================================
// T02 Main 运行时启动 IO → IO 被拒，不产生 ST-LINK 子进程
// ===========================================================================
{
  resetFx();
  const a1 = await acquireH(null, 'MAIN', 'main-t2');
  eq(a1.granted, true, 'T02a Main 获得执行资源');
  spawned.length = 0;
  const r = await flashStlink(mkEvent([]), { segments: SEG, taskId: 'io-t2' });
  eq([r.ok, r.rejected], [false, true], 'T02b Main 占用时 IO handler 被拒');
  ok(String(r.error).includes('Main 烧录正在执行'), 'T02c 拒绝原因明确指向 Main 占用');
  eq(spawned.length, 0, 'T02d 未产生任何 ST-LINK 子进程');
  await releaseH(null, 'MAIN', 'main-t2');
}

// ===========================================================================
// T03 同时竞争启动 → 只有一个成功（事件循环内同步原子）
// ===========================================================================
{
  resetFx();
  const [a1, a2] = [await acquireH(null, 'IO', 'io-t3'), await acquireH(null, 'MAIN', 'main-t3')];
  eq([a1.granted, a2.granted], [true, false], 'T03 竞争：恰一个 granted（原子申请）');
  await releaseH(null, 'IO', 'io-t3');
}

// ===========================================================================
// T04 同路径重复点击 → 不产生重复任务/子进程
// ===========================================================================
{
  resetFx();
  // a) 渲染层重复 acquire 同 owner 同 taskId：幂等
  const a1 = await acquireH(null, 'IO', 'io-t4');
  const a2 = await acquireH(null, 'IO', 'io-t4');
  eq([a1.granted, a2.granted, a2.reentrant], [true, true, true], 'T04a 同任务重复申请幂等 granted');
  // b) 主进程 handler 层：活动任务重复请求不产生第二个子进程
  spawned.length = 0;
  spawnMode = 'manual';
  const logs = [];
  const p1 = flashStlink(mkEvent(logs), { segments: SEG, taskId: 'io-t4' });
  await waitFor(() => spawned.length === 1, 3000, 'T04 首次 spawn');
  const dup = await flashStlink(mkEvent([]), { segments: SEG, taskId: 'io-t4' });
  eq([dup.ok, dup.rejected], [false, true], 'T04b 活动任务重复请求被主进程拒绝');
  eq(spawned.length, 1, 'T04c 未产生第二个子进程');
  spawned[0].stdout.emit('data', Buffer.from('Download verified successfully\r\n'));
  spawned[0].emitClose(0);
  const res = await p1;
  eq(res.ok, true, 'T04d 首次请求正常完成');
  eq(fx().state, 'IDLE', 'T04e 完成后资源释放（T05 前置）');
}

// ===========================================================================
// T05 IO 正常完成 → 释放，Main 随后可启动
// ===========================================================================
console.log('— T05~T08 完成与失败的释放 —');
{
  resetFx();
  spawned.length = 0;
  spawnMode = 'auto-verified';
  const a1 = await acquireH(null, 'IO', 'io-t5');
  eq(a1.granted, true, 'T05a IO 获得资源');
  const res = await flashStlink(mkEvent([]), { segments: SEG, taskId: 'io-t5' });
  eq(res.ok, true, 'T05b IO 正常完成');
  eq(fx().state, 'IDLE', 'T05c 完成后主进程自动释放（任务表释放点=互斥释放点）');
  const a2 = await acquireH(null, 'MAIN', 'main-t5b');
  eq(a2.granted, true, 'T05d Main 随后可以启动');
  await releaseH(null, 'MAIN', 'main-t5b');
  spawnMode = 'manual';
}

// ===========================================================================
// T06 Main 正常完成 → 渲染层释放后 IO 随后可启动
// ===========================================================================
{
  resetFx();
  const a1 = await acquireH(null, 'MAIN', 'main-t6');
  eq(a1.granted, true, 'T06a Main 获得资源');
  const rel = await releaseH(null, 'MAIN', 'main-t6');   // 模拟渲染层 finally 释放
  eq(rel.released, true, 'T06b 无活动句柄时释放成功');
  eq(fx().state, 'IDLE', 'T06c 状态 IDLE');
  const a2 = await acquireH(null, 'IO', 'io-t6');
  eq(a2.granted, true, 'T06d IO 随后可以启动');
  await releaseH(null, 'IO', 'io-t6');
}

// ===========================================================================
// T07 IO 启动失败 → 确认无活动进程后释放
// ===========================================================================
{
  resetFx();
  spawned.length = 0;
  spawnMode = 'throw';
  const a1 = await acquireH(null, 'IO', 'io-t7');
  eq(a1.granted, true, 'T07a IO 获得资源');
  const res = await flashStlink(mkEvent([]), { segments: SEG, taskId: 'io-t7' });
  eq(res.ok, false, 'T07b 启动失败返回 ok:false');
  eq(fx().state, 'IDLE', 'T07c 确认无活动进程后释放');
  spawnMode = 'manual';
}

// ===========================================================================
// T08 Main 启动失败 → 确认无活动进程后释放
// ===========================================================================
{
  resetFx();
  spawnMode = 'throw';
  const a1 = await acquireH(null, 'MAIN', 'main-t8');
  eq(a1.granted, true, 'T08a Main 获得资源');
  let res = null;
  let threw = false;
  try {
    res = await flashBoot(mkEvent([]), { ...BOOT, taskId: 'main-t8' });
  } catch (_) { threw = true; }
  // 无论 handler 返回失败还是冒泡（实现差异如实断言），都必须已释放资源
  ok(threw || (res && res.ok === false), 'T08b 启动失败如实上报');
  eq(fx().state, 'IDLE', 'T08c 确认无活动进程后释放（失败路径不泄漏占用）');
  spawnMode = 'manual';
}

// ===========================================================================
// T09 IO 取消停止未确认 → 保持占用，Main 不得启动
// ===========================================================================
console.log('— T09~T12 取消与占用保持 —');
{
  resetFx();
  spawned.length = 0;
  spawnMode = 'manual';
  const a1 = await acquireH(null, 'IO', 'io-t9');
  eq(a1.granted, true, 'T09a IO 获得资源');
  const logs = [];
  const p = flashStlink(mkEvent(logs), { segments: SEG, taskId: 'io-t9' });
  await waitFor(() => spawned.length === 1, 3000, 'T09 spawn');
  const c = spawned[0];                       // onKill=null：杀不掉、无 close
  const rAbort = await abortStlink(null, null);
  eq([rAbort.stopped, rAbort.reason], [false, 'timeout'], 'T09b 取消停止未确认（3s 无退出证据）');
  eq(fx().state, 'RUNNING', 'T09c 停止未确认 → 资源保持占用（不提前释放）');
  const a2 = await acquireH(null, 'MAIN', 'main-t9');
  eq(a2.granted, false, 'T09d IO 未确认期间 Main 被拒');
  c.emitClose(0);                             // 进程最终真实退出
  const res = await p;
  await sleep(10);
  eq(fx().state, 'IDLE', 'T09e 真实退出收尾后资源释放');
}

// ===========================================================================
// T10 Main 取消停止未确认 → 保持占用，IO 不得启动（渲染层 release 得到 held）
// ===========================================================================
{
  resetFx();
  spawned.length = 0;
  spawnMode = 'manual';
  const a1 = await acquireH(null, 'MAIN', 'main-t10');
  eq(a1.granted, true, 'T10a Main 获得资源');
  const p = flashBoot(mkEvent([]), { ...BOOT, taskId: 'main-t10' });
  await waitFor(() => spawned.length === 1, 3000, 'T10 spawn');
  const c = spawned[0];
  const rAbort = await abortBoot(null, 'main-t10');
  eq(rAbort.stopped, false, 'T10b 取消停止未确认');
  const rel = await releaseH(null, 'MAIN', 'main-t10');   // 模拟渲染层 finally 释放
  eq([rel.released, rel.held], [false, true], 'T10c 未确认退出 → held，资源不释放');
  const a2 = await acquireH(null, 'IO', 'io-t10');
  eq(a2.granted, false, 'T10d Main 未确认期间 IO 被拒');
  c.emitClose(0);                             // 真实退出 → dropBootloaderChild 兜底释放
  await p;
  await sleep(10);
  eq(fx().state, 'IDLE', 'T10e 真实退出后主进程兜底释放');
}

// ===========================================================================
// T11 IO 取消并确认停止 → 正确结算后释放
// ===========================================================================
{
  resetFx();
  spawned.length = 0;
  spawnMode = 'manual';
  await acquireH(null, 'IO', 'io-t11');
  const p = flashStlink(mkEvent([]), { segments: SEG, taskId: 'io-t11' });
  await waitFor(() => spawned.length === 1, 3000, 'T11 spawn');
  const c = spawned[0];
  c.onKill = () => c.emitClose(0);            // kill 后真实退出
  const rAbort = await abortStlink(null, null);
  eq(rAbort.stopped, true, 'T11a 取消确认停止');
  const res = await p;
  eq(res.cancelled, true, 'T11b handler 标记 cancelled（渲染层据此结算 CANCELLED）');
  eq(fx().state, 'IDLE', 'T11c 确认停止并收尾后释放资源');
}

// ===========================================================================
// T12 Main 取消并确认停止 → 正确结算后释放
// ===========================================================================
{
  resetFx();
  spawned.length = 0;
  spawnMode = 'manual';
  await acquireH(null, 'MAIN', 'main-t12');
  const p = flashBoot(mkEvent([]), { ...BOOT, taskId: 'main-t12' });
  await waitFor(() => spawned.length === 1, 3000, 'T12 spawn');
  const c = spawned[0];
  c.onKill = () => c.emitClose(0);
  const rAbort = await abortBoot(null, 'main-t12');
  eq(rAbort.stopped, true, 'T12a 取消确认停止');
  const rel = await releaseH(null, 'MAIN', 'main-t12');
  ok(rel.released === true || rel.reason === 'already_idle',
    `T12b 确认停止后资源已释放（渲染层释放或主进程 close 兜底，reason=${rel.reason}）`);
  await p;
  eq(fx().state, 'IDLE', 'T12c 状态 IDLE，可再次启动');
}

// ===========================================================================
// T13 旧任务迟到释放 → 不得释放新任务占用的资源
// ===========================================================================
console.log('— T13~T15 迟到/幂等/UI不一致 —');
{
  resetFx();
  await acquireH(null, 'IO', 'io-new');
  const rel = await releaseH(null, 'IO', 'io-old');   // 旧任务迟到释放
  eq([rel.released, rel.reason], [false, 'task_mismatch'], 'T13a 旧 taskId 释放被拒');
  eq(fx().taskId, 'io-new', 'T13b 新任务资源未被误释放');
  const a = await acquireH(null, 'MAIN', 'main-t13');
  eq(a.granted, false, 'T13c 新任务仍占用，Main 仍被拒');
  await releaseH(null, 'IO', 'io-new');
}

// ===========================================================================
// T14 重复释放/错 owner → 幂等且不污染状态
// ===========================================================================
{
  resetFx();
  const r1 = await releaseH(null, 'IO', 'x');          // 空闲时释放
  eq(r1.reason, 'already_idle', 'T14a 空闲释放幂等 already_idle');
  await acquireH(null, 'IO', 'io-t14');
  const r2 = await releaseH(null, 'MAIN', 'io-t14');   // 错 owner
  eq([r2.released, r2.reason], [false, 'owner_mismatch'], 'T14b 错 owner 释放被拒');
  eq(fx().owner, 'IO', 'T14c 资源归属未被污染');
  const r3 = await releaseH(null, 'IO', 'io-t14');
  eq(r3.released, true, 'T14d 正确释放');
  const r4 = await releaseH(null, 'IO', 'io-t14');
  eq(r4.reason, 'already_idle', 'T14e 重复释放幂等');
}

// ===========================================================================
// T15 UI 与主进程状态不一致 → 主进程仍拒绝非法启动（最终防线）
// ===========================================================================
{
  resetFx();
  await acquireH(null, 'IO', 'io-t15');               // 主进程已占（UI 可能没禁用）
  spawned.length = 0;
  const r = await flashBoot(mkEvent([]), { ...BOOT, taskId: 'main-t15' });   // 渲染层"绕过"申请直接调
  eq([r.ok, r.rejected], [false, true], 'T15a 未申请直接调 Main handler → 主进程仍拒绝');
  eq(spawned.length, 0, 'T15b 无子进程产生');
  await releaseH(null, 'IO', 'io-t15');
  // 静态防线：渲染层申请/释放/入口禁用与主进程广播均存在
  const flashSrc = fs.readFileSync(fileURLToPath(new URL('../app/views/flash.js', import.meta.url)), 'utf8');
  const preloadSrc = fs.readFileSync(fileURLToPath(new URL('../preload.js', import.meta.url)), 'utf8');
  const mainSrc = fs.readFileSync(fileURLToPath(new URL('../main.js', import.meta.url)), 'utf8');
  ok(flashSrc.includes("acquireFlash?.('IO'") && flashSrc.includes("acquireFlash?.('MAIN'"), 'T15c 两个渲染层入口均有主进程申请');
  ok(flashSrc.includes("releaseFlash?.('MAIN'"), 'T15d Main 出口有资源释放（含 held 处理）');
  ok(flashSrc.includes('dfuStartBtn.disabled = ioBusy') && flashSrc.includes('stlinkStartBtn.disabled = mainBusy'), 'T15e 入口禁用联动存在');
  ok(preloadSrc.includes('acquireFlash:') && preloadSrc.includes('releaseFlash:') && preloadSrc.includes('onFlashMutex:'), 'T15f preload 三个互斥通道存在');
  ok(mainSrc.includes("'flash:mutex'") && mainSrc.includes('broadcastFlashMutex'), 'T15g 主进程状态广播存在');
}

// ===========================================================================
// 汇总
// ===========================================================================
console.log(`\nStage 2C-3 IO/Main 执行互斥：${n - failed}/${n} PASS`);
if (failed > 0) {
  console.error(`FAIL：${failed} 项失败`);
  process.exit(1);
}
console.log('PASS（全部为 Mock 断言：真实硬件并行安全仍 NOT VERIFIED / HW-03 BLOCKED）');
