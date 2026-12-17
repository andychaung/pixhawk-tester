'use strict';

// ===========================================================================
// V2.0.3 Stage 2A 专项测试：任务身份 / 事件隔离 / 取消 / 整板结果聚合
//
// 覆盖任务书 8.1~8.4 与 10.4 单路兼容。全部离线执行：
//  - flash.js 以 ES module 直测（任务模型、事件路由、聚合）；
//  - main.js 经 Module._load mock 'electron' / 'node:child_process' 后 require，
//    用假 child 验证「取消以真实进程退出为准」，不启动任何真实 CLI、不连硬件。
// 注意：本文件全部为 Mock 断言，Mock 通过 ≠ 真实硬件通过。
// ===========================================================================

import Module from 'node:module';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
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
// 8.1 生产任务身份（flash.js 单元直测）
// ===========================================================================
console.log('— 8.1 任务身份 —');
globalThis.window = globalThis.window || {};
globalThis.document = globalThis.document || { addEventListener() {}, removeEventListener() {} };
const flashMod = await import('../app/views/flash.js');
const {
  newTaskId, isTerminalState, canTransition,
  createProductionTask, createChildTask, settleChildTask,
  routeCubeEvent, aggregateProductionTask,
  ensureProductionTask, getProductionTask, createAbortPoll,
} = flashMod;

// ID01：格式 = 前缀 + 时间戳36进制 + 进程内计数 + 随机（禁纯时间戳）
const idSample = newTaskId('io');
ok(typeof idSample === 'string' && idSample.startsWith('io-'), 'ID01a taskId 带类型前缀');
ok(idSample.split('-').length >= 4, 'ID01b taskId 含时间戳/计数/随机三段（非纯时间戳）');
const ids = new Set();
for (let i = 0; i < 1000; i++) ids.add(newTaskId('main'));
eq(ids.size, 1000, 'ID02 连续生成 1000 个 taskId 无重复');

// ID03：IO / Main 子任务身份独立，且绑定同一整板任务
const pt0 = createProductionTask();
const io0 = createChildTask(pt0, 'io');
const main0 = createChildTask(pt0, 'main', 'cube-dfu-serial');
ok(io0.taskId !== main0.taskId, 'ID03a IO 与 Main 的 taskId 不同（无共享全局 currentTaskId）');
eq(io0.productionTaskId, pt0.productionTaskId, 'ID03b IO 子任务绑定整板任务');
eq(main0.productionTaskId, pt0.productionTaskId, 'ID03c Main 子任务绑定整板任务');
eq(io0.source, 'stlink', 'ID04a IO 子任务 source=stlink');
eq(main0.source, 'main', 'ID04b Main 子任务 source=main');
eq(main0.route, 'cube-dfu-serial', 'ID04c Main 子任务记录三条路径之一（route 保留）');
ok(pt0.io === io0 && pt0.main === main0, 'ID05 整板任务持有两个子任务引用');
eq([io0.status, main0.status], ['RUNNING', 'RUNNING'], 'ID06 子任务创建即进入 RUNNING');

// ID07：状态机与结算只生效一次
const childT = { status: 'RUNNING', result: null, error: null, finishedAt: null };
ok(canTransition('RUNNING', 'PASSED'), 'ID07a RUNNING→PASSED 合法');
ok(!canTransition('PASSED', 'FAILED'), 'ID07b PASSED→FAILED 非法（终态不可逆）');
ok(!canTransition('PENDING', 'PASSED'), 'ID07c PENDING→PASSED 非法（不能跳过 RUNNING 直接成功）');
ok(isTerminalState('CANCELLED') && !isTerminalState('RUNNING'), 'ID07d 终态集合正确');
ok(settleChildTask(childT, 'PASSED') === true, 'ID07e 首次结算成功');
ok(settleChildTask(childT, 'FAILED') === false && childT.status === 'PASSED', 'ID07f 重复结算被拒绝');
const childP = { status: 'PENDING', result: null, error: null, finishedAt: null };
ok(settleChildTask(childP, 'PASSED') === false, 'ID07g 非法转换被拒绝');
ok(settleChildTask(childP, 'CANCELLED') === true, 'ID07h PENDING→CANCELLED 合法（未开始即可取消）');

// 8.1-5：不同父任务之间的子任务不会互相混淆
const ptA = createProductionTask();
const ptB = createProductionTask();
const aIo = createChildTask(ptA, 'io');
const bIo = createChildTask(ptB, 'io');
const aMain = createChildTask(ptA, 'main', 'serial');
const bMain = createChildTask(ptB, 'main', 'serial');
ok(aIo.productionTaskId !== bIo.productionTaskId, 'ID08 不同父任务的同类型子任务父 ID 不同');
ok(aIo.taskId !== bIo.taskId && aMain.taskId !== bMain.taskId, 'ID09 不同父任务子任务 taskId 互不重复');
ok(ptA.io === aIo && ptB.io === bIo, 'ID10 各父任务只持有自己的子任务引用（不串引用）');

// ===========================================================================
// 8.2 事件隔离（渲染层路由 flash.js + 主进程事件身份 main.js）
// ===========================================================================
console.log('— 8.2 事件隔离 —');
const evOk = { source: 'stlink', taskId: 'io-1', productionTaskId: 'pt-1', pct: 40 };
ok(routeCubeEvent(evOk, { source: 'stlink', taskId: 'io-1', productionTaskId: 'pt-1' }) === true, 'EV01 身份全部匹配 → 接受');
ok(routeCubeEvent(evOk, { source: 'bootloader', taskId: 'io-1' }) === false, 'EV02 source 不符 → 丢弃（bootloader 收不到 stlink 事件）');
ok(routeCubeEvent(evOk, { source: 'stlink', taskId: 'io-2' }) === false, 'EV03 taskId 不符 → 丢弃（迟到事件不更新 UI）');
ok(routeCubeEvent(evOk, { source: 'stlink', taskId: 'io-1', productionTaskId: 'pt-2' }) === false, 'EV04 父任务不符 → 丢弃（上一块板的事件不串到新任务）');
ok(routeCubeEvent(null, { source: 'stlink' }) === false, 'EV05 空事件 → 丢弃');
ok(routeCubeEvent({ pct: 40 }, { source: 'stlink', taskId: 'io-1' }) === false, 'EV06 无身份的旧格式事件 → 丢弃（兼容防线）');
ok(routeCubeEvent({ source: 'stlink', taskId: 'io-1', pct: 40 }, { source: 'stlink', taskId: 'io-1' }) === true, 'EV07 source+taskId 匹配即接受');
// 双通道事件各自过滤：同一断言换 source 再验一次，确认不是硬编码 stlink
ok(routeCubeEvent({ source: 'bootloader', taskId: 'main-1', pct: 10 }, { source: 'bootloader', taskId: 'main-1' }) === true, 'EV08 bootloader 通道同样按身份接受');
ok(routeCubeEvent({ source: 'stlink', taskId: 'main-1', pct: 10 }, { source: 'bootloader', taskId: 'main-1' }) === false, 'EV09 bootloader 通道拒绝 stlink 事件（反向隔离）');

// 静态链路检查：taskId 必须贯穿「渲染层 → IPC payload → 主进程事件」
const fsStatic = await import('node:fs');
const { fileURLToPath: f2p } = await import('node:url');
const root = new URL('../', import.meta.url);
const flashSrc = fsStatic.readFileSync(f2p(new URL('app/views/flash.js', root)), 'utf8');
const preloadSrc = fsStatic.readFileSync(f2p(new URL('preload.js', root)), 'utf8');
const mainSrc = fsStatic.readFileSync(f2p(new URL('main.js', root)), 'utf8');
ok(flashSrc.includes('taskId: ioTask?.taskId') && flashSrc.includes('productionTaskId: ioTask?.productionTaskId'), 'EV10 IO 的 IPC payload 携带 taskId+productionTaskId');
ok(flashSrc.includes('taskId: mainTask?.taskId') && flashSrc.includes('productionTaskId: mainTask?.productionTaskId'), 'EV11 Main 的 IPC payload 携带 taskId+productionTaskId');
ok(flashSrc.includes('abortCubeBootloader?.(mainTask?.taskId)'), 'EV12 取消调用带精确 taskId（非全局中止）');
ok(preloadSrc.includes("abortCubeBootloader: (taskId) => ipcRenderer.invoke('cube:flash-bootloader-abort', taskId)"), 'EV13 preload 暴露按 taskId 的取消通道');
ok(mainSrc.includes("source: 'stlink'") && mainSrc.includes("source: 'bootloader'"), 'EV14 主进程两个 handler 各自绑定 source 身份');
// 终态之后的进度事件不会改变任务结果（渲染层双保险：路由过滤 + 终态丢弃）
ok(flashSrc.includes('if (mainTask && isTerminalState(mainTask.status)) return;'), 'EV15 Main 回调丢弃终态后的迟到事件');
ok(flashSrc.includes('if (ioTask && isTerminalState(ioTask.status)) return;'), 'EV16 IO 回调丢弃终态后的迟到事件');
ok(flashSrc.includes("routeCubeEvent(ev, { source: 'stlink', taskId: ioTask?.taskId"), 'EV17 IO 回调只接受 stlink 来源（error 不污染 Main 的前提）');
ok(flashSrc.includes("routeCubeEvent(ev, { source: 'bootloader', taskId: mainTask?.taskId"), 'EV18 Main 回调只接受 bootloader 来源（verified 不污染 IO 的前提）');
// 8.2-9：不同任务交错产生事件时互不串线
{
  const mk = (source, taskId) => ({ source, taskId, productionTaskId: 'pt-x', pct: 50 });
  const seq = [
    [mk('stlink', 'io-1'), { source: 'stlink', taskId: 'io-1' }, true, '交错1：IO 正常'],
    [mk('bootloader', 'main-1'), { source: 'stlink', taskId: 'io-1' }, false, '交错2：Main 事件不进 IO'],
    [mk('stlink', 'io-1'), { source: 'bootloader', taskId: 'main-1' }, false, '交错3：IO 事件不进 Main'],
    [mk('bootloader', 'main-1'), { source: 'bootloader', taskId: 'main-1' }, true, '交错4：Main 正常'],
    [mk('stlink', 'io-1'), { source: 'stlink', taskId: 'io-1' }, true, '交错5：回到 IO 仍正确'],
    [mk('stlink', 'io-0'), { source: 'stlink', taskId: 'io-1' }, false, '交错6：上一板的旧事件被丢弃'],
  ];
  for (const [ev, expect, want, label] of seq) {
    eq(routeCubeEvent(ev, expect), want, `EV19 ${label}`);
  }
}

// ===========================================================================
// 8.3 取消：以真实进程退出为准（main.js mock electron + 假 child）
// ===========================================================================
console.log('— 8.3 取消机制（mock 子进程，无真实 CLI / 无硬件） —');

class FakeChild extends EventEmitter {
  constructor(behavior) {
    super();
    this.pid = 4242;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.behavior = behavior;
    this.killCalls = 0;
    // 与真实 ChildProcess 一致：未退出时均为 null，退出后被设置
    this.exitCode = null;
    this.signalCode = null;
  }
  kill() {
    this.killCalls += 1;
    if (this.behavior === 'throw-on-kill') throw new Error('kill failed');
    if (this.behavior === 'close-on-kill') setImmediate(() => this.emitClose(1));
    // 'stuck'：杀掉也不退出 → 用于验证超时如实上报
  }
  /** 模拟真实退出序列：exitCode 先于 close 被置位（abort 的幂等预检依据） */
  emitClose(code) {
    this.exitCode = code ?? 0;
    this.emit('close', code ?? 0);
  }
}

const spawned = [];
let nextBehavior = 'auto-exit';
function spawnMock(cmd) {
  if (String(cmd).toLowerCase().includes('taskkill')) {
    const c = new FakeChild('auto-exit');
    setImmediate(() => c.emitClose(0));
    return c;
  }
  if (nextBehavior === 'spawn-throw') throw new Error('spawn failed');   // 启动失败路径
  const child = new FakeChild(nextBehavior);
  spawned.push(child);
  if (nextBehavior === 'auto-exit') {
    // 正常启动退出：吐进度后自行 close（模拟 CLI 正常完成）
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from(
        'Opening and parsing file\r\nDownload in Progress 50%\r\nDownload verified successfully\r\n',
      ));
      child.emitClose(0);
    });
  }
  return child;
}

const handlers = new Map();
const electronMock = {
  app: {
    getPath: () => os.tmpdir(),
    whenReady: () => new Promise(() => {}),   // 不走真实生命周期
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

// findCubeCli 走 STM32_PROGRAMMER_CLI 环境变量：指向本文件（仅 existsSync，绝不执行）
process.env.STM32_PROGRAMMER_CLI = fileURLToPath(import.meta.url);

const requireCjs = createRequire(import.meta.url);
const realCp = requireCjs('node:child_process');
const origLoad = Module._load;
Module._load = function patched(request, parent, isMain) {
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
ok(typeof mainMod.registerIpc === 'function' && mainMod.bootloaderChildren instanceof Map, 'MC01 main.js 可注入测试（registerIpc + bootloaderChildren 导出）');
mainMod.registerIpc();

const flashBootloader = handlers.get('cube:flash-bootloader');
const abortBootloader = handlers.get('cube:flash-bootloader-abort');
const flashStlink = handlers.get('cube:flash-stlink');
ok(typeof flashBootloader === 'function' && typeof abortBootloader === 'function' && typeof flashStlink === 'function', 'MC02 三个目标 IPC handler 已注册');
eq(mainMod.bootloaderChildren.size, 0, 'MC03 登记表初始为空');

const mkEvent = (log) => ({ sender: { send: (channel, payload) => log.push({ channel, payload }) } });
const BOOT_DATA = new Uint8Array([0x70, 0x47, 0x00, 0x00]);

// --- 8.3-1 无 taskId / 未知 taskId：幂等 ---
eq(await abortBootloader(null, null), { stopped: true, reason: 'no_task_id' }, 'AB01 无 taskId → no_task_id');
eq(await abortBootloader(null, 'no-such-task'), { stopped: true, reason: 'not_running' }, 'AB02 未知 taskId → not_running');

// --- 8.3-2 正常取消：kill 后必须等真实 close 才返回 stopped:true ---
{
  nextBehavior = 'close-on-kill';
  const log = [];
  const pending = flashBootloader(mkEvent(log), { data: BOOT_DATA, taskId: 'main-A', productionTaskId: 'pt-A' });
  await waitFor(() => spawned.length >= 1, 3000, 'CLI 启动');
  const childA = spawned[spawned.length - 1];
  eq(mainMod.bootloaderChildren.size, 1, 'AB03 运行中登记 taskId→child');
  const res = await abortBootloader(null, 'main-A');
  ok(res.stopped === true && res.reason === 'exited', 'AB04 取消等到真实 close 才返回 stopped:true');
  eq(childA.killCalls, 1, 'AB05 精确 kill 该 taskId 的 child');
  const done = await pending;
  ok(done.code === 1, 'AB06 被取消的 handler 以真实退出码收尾（非伪造成功）');
  eq(mainMod.bootloaderChildren.size, 0, 'AB07 退出后登记表清理');
  eq(await abortBootloader(null, 'main-A'), { stopped: true, reason: 'not_running' }, 'AB08 重复取消幂等 not_running');
  ok(log.every((e) => e.payload.source === 'bootloader' && e.payload.taskId === 'main-A' && e.payload.productionTaskId === 'pt-A'), 'AB09 该任务全部事件身份一致');
}

// --- 8.3-3 取消超时：3 s 未退出如实上报 stopped:false，迟到 close 再清理 ---
{
  nextBehavior = 'stuck';
  const pending = flashBootloader(mkEvent([]), { data: BOOT_DATA, taskId: 'main-B', productionTaskId: 'pt-B' });
  await waitFor(() => spawned.length >= 2, 3000, 'CLI 启动(B)');
  const childB = spawned[spawned.length - 1];
  const t0 = Date.now();
  const res = await abortBootloader(null, 'main-B');
  ok(Date.now() - t0 >= 2900, 'AB10 超时路径确实等待了 3 s（不是立即假装成功）');
  ok(res.stopped === false && res.reason === 'timeout', 'AB11 进程未退出 → stopped:false 如实上报');
  ok(mainMod.bootloaderChildren.has('main-B'), 'AB12 超时后登记表保留（等真实 close 再清理）');
  // 迟到的 close：只结算一次，之后重复取消仍是幂等
  childB.emitClose(0);
  await pending;
  ok(!mainMod.bootloaderChildren.has('main-B'), 'AB13 迟到 close 到达后登记表清理');
  eq(await abortBootloader(null, 'main-B'), { stopped: true, reason: 'not_running' }, 'AB14 迟到事件后重复取消仍幂等');
}

// --- 8.3-4 kill 抛错：kill 失败 ≠ 进程已退出 → stopped:false 且保留句柄（2A.1 修正） ---
{
  nextBehavior = 'throw-on-kill';
  const pending = flashBootloader(mkEvent([]), { data: BOOT_DATA, taskId: 'main-C', productionTaskId: 'pt-C' });
  await waitFor(() => spawned.length >= 3, 3000, 'CLI 启动(C)');
  const childC = spawned[spawned.length - 1];
  const res = await abortBootloader(null, 'main-C');   // kill 抛错后继续观察，3 s 无 close → 超时
  ok(res.stopped === false && res.reason === 'kill_error', 'AB15 kill 抛错 → stopped:false（kill 失败≠进程已退出）');
  ok(mainMod.bootloaderChildren.has('main-C'), 'AB16 kill_error 保留追踪句柄（不谎报停止、不清唯一句柄）');
  eq(childC.killCalls, 1, 'AB16b kill 确实被尝试调用（不是跳过）');
  childC.emitClose(0);   // 进程最终退出（迟到 close）
  await pending;
  ok(!mainMod.bootloaderChildren.has('main-C'), 'AB16c 真实 close 到达后句柄清理');
  eq(await abortBootloader(null, 'main-C'), { stopped: true, reason: 'not_running' }, 'AB16d 退出后重复取消幂等');
}

// --- 8.3-5 同通道双任务：2C-3 互斥（P1-01 裁决）下第二任务必须被拒；
//            取消隔离与登记表管理语义以"互斥拒绝 + 顺序执行"重新编排保持 ---
{
  nextBehavior = 'close-on-kill';
  const pendingX = flashBootloader(mkEvent([]), { data: BOOT_DATA, taskId: 'main-X', productionTaskId: 'pt-X' });
  await waitFor(() => spawned.length >= 4, 3000, 'CLI 启动(X)');
  // 2C-3：同通道（MAIN）第二个不同任务的并行请求必须被主进程拒绝
  const dupY = await flashBootloader(mkEvent([]), { data: BOOT_DATA, taskId: 'main-Y', productionTaskId: 'pt-Y' });
  ok(dupY.ok === false && dupY.rejected === true, 'AB16e 2C-3 互斥：同通道第二任务被拒（rejected）');
  ok(String(dupY.error || '').includes('MAIN') || String(dupY.error || '').includes('Main'), 'AB16e2 拒绝原因指向 Main 占用');
  eq(spawned.length, 4, 'AB16f 被拒请求未产生第二个子进程');
  eq(mainMod.flashExecutionRef.owner, 'MAIN', 'AB16g 资源归属仍为 MAIN（无残留污染）');
  const childX = spawned[spawned.length - 1];
  const resX = await abortBootloader(null, 'main-X');
  ok(resX.stopped === true, 'AB17 取消 X 成功');
  eq(childX.killCalls, 1, 'AB18 X 的 child 被 kill');
  ok(!mainMod.bootloaderChildren.has('main-X') && mainMod.bootloaderChildren.size === 0, 'AB20 登记表只删 X（X 收尾后清空）');
  await pendingX;
  // X 完全结束后 Y 可顺序启动（互斥下并行不再允许，独立取消语义保持）
  const pendingY = flashBootloader(mkEvent([]), { data: BOOT_DATA, taskId: 'main-Y', productionTaskId: 'pt-Y' });
  await waitFor(() => spawned.length >= 5, 3000, 'CLI 启动(Y，X 结束后)');
  const childY = spawned[spawned.length - 1];
  const resY = await abortBootloader(null, 'main-Y');
  ok(resY.stopped === true, 'AB21 Y 随后可独立取消');
  eq(childY.killCalls, 1, 'AB21b Y 的 child 被 kill（取消隔离保持）');
  await pendingY;
  eq(mainMod.bootloaderChildren.size, 0, 'AB22 任务全部收尾后登记表清空');
}

// --- 8.3-6 取消 handler 只操作 bootloader 表，绝不引用 stlinkChild ---
{
  const idx = mainSrc.indexOf("ipcMain.handle('cube:flash-bootloader-abort'");
  ok(idx > 0, 'AB23 取消 handler 存在');
  // 截取到 handler 自身的结尾（'  });'，内部缩进更深不会误匹配）
  const end1 = mainSrc.indexOf('\n  });', idx);
  const block = mainSrc.slice(idx, end1 > 0 ? end1 : idx + 1600);
  ok(!block.includes('stlinkChild'), 'AB24 取消 handler 不引用 stlinkChild（与 ST-LINK 通道隔离）');
  const sIdx = mainSrc.indexOf("ipcMain.handle('cube:stlink-abort'");
  const end2 = mainSrc.indexOf('\n  });', sIdx);
  const sBlock = mainSrc.slice(sIdx, end2 > 0 ? end2 : sIdx + 600);
  ok(!sBlock.includes('bootloaderChildren'), 'AB25 ST-LINK 取消不引用 bootloader 表（反向隔离）');
}

// --- 8.3-7 ST-LINK 侧事件同样带身份（handler 端到端） ---
{
  nextBehavior = 'auto-exit';
  const log = [];
  const res = await flashStlink(mkEvent(log), {
    segments: [{ address: 0x08000000, data: new Uint8Array([0x70, 0x47]) }],
    taskId: 'io-ID', productionTaskId: 'pt-S',
  });
  ok(res.ok === true, 'AB26 stlink mock 流程正常完成');
  ok(log.length > 0 && log.every((e) => e.payload.source === 'stlink' && e.payload.taskId === 'io-ID' && e.payload.productionTaskId === 'pt-S'), 'AB27 stlink 全部事件带 source+taskId+productionTaskId');
}

// --- 8.3-8 bootloader 侧事件端到端带身份（验收点1：身份贯穿完整调用链） ---
{
  nextBehavior = 'auto-exit';
  const log = [];
  const res = await flashBootloader(mkEvent(log), {
    data: BOOT_DATA, address: 0x08000000, serial: '', taskId: 'main-ID', productionTaskId: 'pt-ID',
  });
  ok(res.ok === true, 'AB28 bootloader mock 流程正常完成');
  ok(log.length >= 2, 'AB29 有进度/日志事件');
  ok(log.every((e) => e.payload.source === 'bootloader' && e.payload.taskId === 'main-ID' && e.payload.productionTaskId === 'pt-ID'), 'AB30 bootloader 全部事件带 source+taskId+productionTaskId');
  ok(log.some((e) => typeof e.payload.pct === 'number'), 'AB31 结构化 pct 事件存在');
  ok(log.some((e) => typeof e.payload.line === 'string'), 'AB32 行日志事件存在');
}

// --- 8.3-9 自然退出后收到取消请求：不重复结算、不影响其他任务 ---
{
  nextBehavior = 'auto-exit';
  const pending = flashBootloader(mkEvent([]), { data: BOOT_DATA, taskId: 'main-D', productionTaskId: 'pt-D' });
  await pending;   // 自然启动并退出
  eq(await abortBootloader(null, 'main-D'), { stopped: true, reason: 'not_running' }, 'AB33 自然退出后取消 → not_running（不重复结算）');
  ok(mainMod.bootloaderChildren.size === 0, 'AB34 自然退出后登记表已清理');
}

// --- 8.3-10 子进程启动失败：句柄不登记、状态正确 ---
{
  nextBehavior = 'spawn-throw';
  const res = await flashBootloader(mkEvent([]), { data: BOOT_DATA, taskId: 'main-E', productionTaskId: 'pt-E' });
  ok(res.ok === false && res.code === -1, 'AB35 spawn 失败 → ok:false（不伪造成功）');
  eq(mainMod.bootloaderChildren.size, 0, 'AB36 spawn 失败不登记句柄（无悬挂引用）');
  eq(await abortBootloader(null, 'main-E'), { stopped: true, reason: 'not_running' }, 'AB37 spawn 失败后取消 → not_running');
}

// --- 8.3-11 已退出进程的取消：exitCode 预检幂等，不再重复 kill（2A.1 新增） ---
{
  const childF = new FakeChild('stuck');
  childF.exitCode = 0;   // 模拟 exit 已发生、close 处理尚未删表的竞态窗口
  mainMod.bootloaderChildren.set('main-F', childF);
  const res = await abortBootloader(null, 'main-F');
  ok(res.stopped === true && res.reason === 'exited', 'AB38 已退出进程取消 → 幂等确认 exited（不误报 timeout）');
  eq(childF.killCalls, 0, 'AB39 已退出进程不再重复 kill');
  ok(!mainMod.bootloaderChildren.has('main-F'), 'AB40 预检路径清理句柄');
}

// ===========================================================================
// 8.4 整板结果聚合（flash.js 单元直测；PASSED 只由双方原有成功判据共同决定）
// ===========================================================================
console.log('— 8.4 整板结果聚合 —');
function makePair(ioStatus, mainStatus) {
  const pt = createProductionTask();
  const io = createChildTask(pt, 'io');
  const main = createChildTask(pt, 'main', 'webusb-dfu');
  if (ioStatus) settleChildTask(io, ioStatus);
  if (mainStatus) settleChildTask(main, mainStatus);
  return { pt, io, main };
}
// 验收点3：整板 PASS 必须双方各自 PASSED（子进程 exit code 不参与聚合）
{
  const { pt } = makePair('PASSED', 'PASSED');
  ok(aggregateProductionTask(pt) === true && pt.result === 'PASSED', 'AG01 双 PASSED → 整板 PASSED');
  eq(pt.status, 'COMPLETED', 'AG02 结算后整板任务 COMPLETED');
}
{
  const { pt } = makePair('PASSED', 'FAILED');
  ok(aggregateProductionTask(pt) === true && pt.result === 'FAILED', 'AG03 一 PASSED 一 FAILED → 整板 FAILED（exit code 不会救回来）');
}
{
  const { pt } = makePair('FAILED', 'PASSED');
  ok(aggregateProductionTask(pt) === true && pt.result === 'FAILED', 'AG04 反向：FAILED+PASSED → FAILED');
}
{
  const { pt } = makePair('FAILED', 'FAILED');
  ok(aggregateProductionTask(pt) === true && pt.result === 'FAILED', 'AG05 双 FAILED → FAILED');
}
{
  const { pt } = makePair('FAILED', 'CANCELLED');
  ok(aggregateProductionTask(pt) === true && pt.result === 'FAILED', 'AG06 FAILED+CANCELLED → FAILED（2A.2 裁决：失败不被取消掩盖）');
}
{
  const { pt } = makePair('CANCELLED', 'FAILED');
  ok(aggregateProductionTask(pt) === true && pt.result === 'FAILED', 'AG07 CANCELLED+FAILED → FAILED（对称格同规则）');
}
{
  const { pt } = makePair('CANCELLED', 'PASSED');
  ok(aggregateProductionTask(pt) === true && pt.result === 'INCOMPLETE', 'AG08 取消的路 + 另一路成功 → INCOMPLETE（绝不整板 PASSED）');
}
{
  const { pt } = makePair('PASSED', 'CANCELLED');
  ok(aggregateProductionTask(pt) === true && pt.result === 'INCOMPLETE', 'AG09 反向同样 INCOMPLETE');
}
{
  const { pt } = makePair('PASSED', 'INCOMPLETE');
  ok(aggregateProductionTask(pt) === true && pt.result === 'INCOMPLETE', 'AG10 INCOMPLETE+PASSED → INCOMPLETE');
}
{
  const { pt } = makePair('CANCELLED', 'CANCELLED');
  ok(aggregateProductionTask(pt) === true && pt.result === 'CANCELLED', 'AG11 双 CANCELLED → CANCELLED');
}
// 任一未到终态：不提前结算
{
  const { pt, io, main } = makePair('PASSED', null);
  ok(aggregateProductionTask(pt) === false && pt.result === null && pt.status === 'RUNNING', 'AG12 main 未开始 → 不提前结算');
  settleChildTask(main, 'RUNNING');
  ok(aggregateProductionTask(pt) === false && pt.result === null, 'AG13 main 仍 RUNNING → 不提前结算');
  ok(io.status === 'PASSED', 'AG14 子任务结果不受聚合失败影响');
}
// 只结算一次
{
  const { pt } = makePair('PASSED', 'PASSED');
  aggregateProductionTask(pt);
  const first = pt.result;
  const firstAt = pt.finishedAt;
  ok(aggregateProductionTask(pt) === false && pt.result === first && pt.finishedAt === firstAt, 'AG15 整板只结算一次（重复聚合被拒）');
}
// 无子任务
ok(aggregateProductionTask(createProductionTask()) === false, 'AG16 无子任务不结算');

// 完成顺序：IO 先 Main 后 / Main 先 IO 后（任意顺序完成）
{
  const pt = createProductionTask();
  const io = createChildTask(pt, 'io');
  const main = createChildTask(pt, 'main', 'webusb-dfu');
  settleChildTask(io, 'PASSED');
  ok(aggregateProductionTask(pt) === false && pt.result === null, 'AG17 IO 先完成、Main 未完成 → 不提前结算');
  settleChildTask(main, 'PASSED');
  ok(aggregateProductionTask(pt) === true && pt.result === 'PASSED', 'AG18 IO 先 Main 后完成 → 整板 PASSED');
}
{
  const pt = createProductionTask();
  const io = createChildTask(pt, 'io');
  const main = createChildTask(pt, 'main', 'serial');
  settleChildTask(main, 'PASSED');
  ok(aggregateProductionTask(pt) === false && pt.result === null, 'AG19 Main 先完成、IO 未完成 → 不提前结算');
  settleChildTask(io, 'PASSED');
  ok(aggregateProductionTask(pt) === true && pt.result === 'PASSED', 'AG20 Main 先 IO 后完成 → 整板 PASSED');
}
// 一个任务失败，另一个仍继续运行（失败不自动终止另一个子任务）
{
  const pt = createProductionTask();
  const io = createChildTask(pt, 'io');
  const main = createChildTask(pt, 'main', 'serial');
  settleChildTask(io, 'FAILED');
  ok(aggregateProductionTask(pt) === false && pt.result === null, 'AG21 IO 失败但 Main 仍在跑 → 整板不提前结算');
  ok(settleChildTask(main, 'PASSED') === true, 'AG22 失败不终止另一个：Main 仍可独立完成');
  ok(aggregateProductionTask(pt) === true && pt.result === 'FAILED', 'AG23 最终整板 FAILED（失败组合如实上报）');
}

// --- 10.4 单路兼容：只跑一条通道时，整板 = 该路原有结果 ---
console.log('— 10.4 单路兼容 —');
{
  const pt = createProductionTask();
  const io = createChildTask(pt, 'io');
  settleChildTask(io, 'PASSED');
  ok(aggregateProductionTask(pt) === true && pt.result === 'PASSED', 'SG01 仅 IO 跑且 PASSED → 整板 PASSED');
}
{
  const pt = createProductionTask();
  const main = createChildTask(pt, 'main', 'serial');
  settleChildTask(main, 'FAILED');
  ok(aggregateProductionTask(pt) === true && pt.result === 'FAILED', 'SG02 仅 Main 跑且 FAILED → 整板 FAILED');
}
{
  const pt = createProductionTask();
  const main = createChildTask(pt, 'main', 'webusb-dfu');
  settleChildTask(main, 'PASSED');
  ok(aggregateProductionTask(pt) === true && pt.result === 'PASSED', 'SG03 单路成功判据不变（原业务 PASSED 即 PASSED）');
}
{
  const pt = createProductionTask();
  createChildTask(pt, 'io');
  ok(aggregateProductionTask(pt) === false, 'SG04 单路仍在跑 → 不结算');
}

// --- ensureProductionTask：结算后自动开新任务，未结算任务复用 ---
{
  const a = ensureProductionTask();
  ok(a.status === 'RUNNING', 'EG01 首次获取创建 RUNNING 任务');
  ok(ensureProductionTask() === a, 'EG02 未完成任务复用（同一块板同一任务）');
  const io = createChildTask(a, 'io');
  settleChildTask(io, 'PASSED');
  aggregateProductionTask(a);
  eq(a.status, 'COMPLETED', 'EG03 单路完成后整板 COMPLETED');
  const b = ensureProductionTask();
  ok(b !== a && b.status === 'RUNNING', 'EG04 已结算任务之后自动开新任务');
  ok(getProductionTask() === b, 'EG05 getProductionTask 返回当前任务');
}

// ===========================================================================
// Stage 2A.1 补充：C 组取消轮询 / F 组任务独立性 / G 组原有路径 / 结算与身份
// ===========================================================================
console.log('— C 组：取消轮询（createAbortPoll，真实定时器驱动） —');
{
  // C-1/2：IPC 未返回期间不并发；返回后恢复发送；状态只回调一次
  let calls = 0;
  let stateCalls = 0;
  const poll = createAbortPoll({
    intervalMs: 10,
    isAborted: () => true,
    sendAbort: () => {
      calls += 1;
      return new Promise((r) => setTimeout(() => r({ stopped: true, reason: 'exited' }), 100));
    },
    onState: () => { stateCalls += 1; },
  });
  await sleep(90);   // 首次发送挂起 100 ms，期间所有 tick 必须被 in-flight 挡住
  eq(calls, 1, 'CP01 abort IPC 未返回时不并发发起下一次请求');
  await sleep(160);  // 首次返回（t≈110）后恢复轮询
  ok(calls >= 2, 'CP02 IPC 返回后恢复发送（停止轮询前不丢失观察）');
  eq(stateCalls, 1, 'CP03 stopped 状态只在变化时回调一次');
  poll.stop();
}
{
  // C-3/4/5：stopped:false 如实记录明确错误状态、状态不刷屏、未中止不发送
  let n0 = 0;
  const states = [];
  const poll = createAbortPoll({
    intervalMs: 10,
    isAborted: () => false,
    sendAbort: () => { n0 += 1; return Promise.resolve({ stopped: false, reason: 'timeout' }); },
    onState: (r) => states.push(r),
  });
  await sleep(45);
  eq(n0, 0, 'CP04 未中止时绝不发送取消请求');
  poll.stop();
  const poll2 = createAbortPoll({
    intervalMs: 10,
    isAborted: () => true,
    sendAbort: () => { n0 += 1; return Promise.resolve({ stopped: false, reason: 'timeout' }); },
    onState: (r) => states.push(r),
  });
  await sleep(60);
  ok(n0 >= 3, 'CP05 stopped:false 后继续重试（不放弃观察）');
  eq(states.length, 1, 'CP06 相同未确认状态只记录一次（不刷屏）');
  eq(states[0] && states[0].reason, 'timeout', 'CP07 回调携带明确错误状态（不假装取消成功）');
  poll2.stop();
}
{
  // C-6：IPC 异常不中断轮询
  let n1 = 0;
  const poll = createAbortPoll({
    intervalMs: 10,
    isAborted: () => true,
    sendAbort: () => {
      n1 += 1;
      if (n1 === 1) return Promise.reject(new Error('ipc broken'));
      return Promise.resolve({ stopped: true, reason: 'exited' });
    },
  });
  await sleep(80);
  ok(n1 >= 2, 'CP08 IPC 抛异常不中断轮询（恢复后继续发送）');
  poll.stop();
}
{
  // C-7：stop() 后不再发送
  let n2 = 0;
  const poll = createAbortPoll({
    intervalMs: 10,
    isAborted: () => true,
    sendAbort: () => { n2 += 1; return Promise.resolve({ stopped: true }); },
  });
  poll.stop();
  await sleep(40);
  eq(n2, 0, 'CP09 stop() 后不再发送任何请求');
}

console.log('— F 组：IO / Main 任务独立性 —');
{
  const before = mainMod.bootloaderChildren.size;
  nextBehavior = 'auto-exit';
  await flashStlink(mkEvent([]), {
    segments: [{ address: 0x08000000, data: new Uint8Array([0x70, 0x47]) }],
    taskId: 'io-F', productionTaskId: 'pt-F',
  });
  eq(mainMod.bootloaderChildren.size, before, 'F01 IO(ST-LINK) 流程不触碰 Main 登记表（不杀 Main 进程）');
  ok(!mainMod.bootloaderChildren.has('io-F'), 'F02 IO 的 taskId 不会注册进 Main 表（无错误复用）');
}

console.log('— G 组：原有三条 Main 路径与 IO 路径结构保留 —');
ok(
  flashSrc.includes('flashCubeThenSerial(started, mainTask)')
  && flashSrc.includes("else if (ch === 'dfu')")
  && flashSrc.includes('flashDfu')
  && flashSrc.includes('flashPx4('),
  'G01 三条 Main 分支（Cube+DFU+QGC / WebUSB DFU / 纯串口）结构均在',
);
ok(mainSrc.includes("'-c', 'port=SWD', 'mode=UR'"), 'G02 ST-LINK 命令行参数 mode=UR 原样保留');

console.log('— 结算与身份（2A.1） —');
{
  const pt = createProductionTask();
  const main = createChildTask(pt, 'main', 'cube-dfu-serial');
  settleChildTask(main, 'PASSED');
  ok(settleChildTask(main, 'CANCELLED') === false && main.status === 'PASSED', 'SC01 流程已成功结束后迟到的取消不能覆盖 PASSED（只结算一次）');
}
ok(
  flashSrc.includes('stopUnconfirmed') && flashSrc.includes("'INCOMPLETE' : 'CANCELLED'"),
  'SC02 停止未确认 → INCOMPLETE 分支存在（不谎报 CANCELLED）',
);
ok(mainSrc.includes('{ ...payload, ...evIds }'), 'EV20 stlink 事件身份合并顺序：evIds 在最后，payload 不可覆盖身份');
ok(mainSrc.includes('reason: killError ? \'kill_error\' : \'timeout\''), 'EV21 abort 超时按 kill 是否失败如实区分 reason');

// ===========================================================================
console.log(`\n总计 ${n} 项，失败 ${failed} 项（全部为离线 Mock 断言，Mock 通过 ≠ 真实硬件通过）`);
if (failed) process.exit(1);
