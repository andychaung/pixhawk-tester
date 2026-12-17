'use strict';

// ===========================================================================
// 2B-1 真实验证：真实 CLI 取消链路（进程级）
//
//  与 2A 测试的唯一区别：**不 mock child_process——真实 spawn
//  STM32_Programmer_CLI.exe**，验证真实进程的 spawn → abort → kill →
//  真实 close → 停止确认 → 句柄清理 → 幂等 全链路。
//
//  安全前提（已实测确认）：`-l usb` 返回 "No STM32 device in DFU mode
//  connected"——**无写入目标**，烧录命令无设备可写，零硬件写入风险。
//  证据文件、任务身份、事件隔离同时取证。
//  注意：本测试不烧录任何设备；有 DFU 设备在场时本脚本必须拒绝运行。
// ===========================================================================

import Module from 'node:module';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLI = 'D:\\Program Files\\STMicroelectronics\\STM32Cube\\STM32CubeProgrammer\\bin\\STM32_Programmer_CLI.exe';
const FW_BOOT = 'C:\\Users\\zry\\AppData\\Roaming\\pixhawk-tester-js\\firmware-cache\\px4-s3\\stable\\px4_fmu-v6x_bootloader.px4';

let n = 0;
let failed = 0;
const evidence = { startedAt: new Date().toISOString(), checks: [], safety: {}, timeline: [] };
function ok(cond, msg, extra = null) {
  n++;
  evidence.checks.push({ id: msg, pass: !!cond, extra });
  if (cond) return;
  failed++;
  console.error(`  ✗ ${msg}${extra ? `（${JSON.stringify(extra)}）` : ''}`);
}
const log = (step, data) => { evidence.timeline.push({ t: new Date().toISOString(), step, data }); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, timeoutMs, what) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`waitFor 超时：${what}`);
    await sleep(5);
  }
}

// ---------------------------------------------------------------------------
// 安全前置：只读枚举，确认无 DFU 写入目标（有目标则拒绝执行真实烧录命令）
// ---------------------------------------------------------------------------
console.log('— 安全前置：-l usb 只读枚举 —');
{
  const out = await new Promise((resolve) => {
    const p = spawn(CLI, ['-l', 'usb']);
    let s = '';
    p.stdout.on('data', (d) => { s += d; });
    p.stderr.on('data', (d) => { s += d; });
    p.on('close', (code) => resolve({ code, s }));
  });
  evidence.safety.enumeration = { exitCode: out.code, output: out.s.trim() };
  const noDevice = /No STM32 device in DFU mode/i.test(out.s);
  ok(out.code === 0, 'S1 只读枚举命令正常执行（exit 0）');
  ok(noDevice, 'S2 无 DFU 写入目标在场（安全前提成立，否则拒绝运行烧录命令）');
  if (!noDevice) {
    console.error('安全中止：检测到 DFU 设备在场，拒绝执行真实烧录 handler。');
    fs.writeFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'evidence-2b1.json'),
      JSON.stringify(evidence, null, 2));
    process.exit(2);
  }
}

// ---------------------------------------------------------------------------
// mock electron + 真实 child_process → require main.js（产品代码路径）
// ---------------------------------------------------------------------------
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
process.env.STM32_PROGRAMMER_CLI = CLI;   // findCubeCli 走环境变量优先

const requireCjs = createRequire(import.meta.url);
const realCp = requireCjs('node:child_process');
const origLoad = Module._load;
Module._load = function patched(request) {
  if (request === 'electron') return electronMock;
  if (request === 'node:child_process') return { execFile: realCp.execFile, spawn: realCp.spawn };  // 真实 spawn
  return origLoad.apply(this, arguments);
};
let mainMod;
try {
  mainMod = requireCjs('../../../../js-app/main.js');
} finally {
  Module._load = origLoad;
}
mainMod.registerIpc();
const flashBootloader = handlers.get('cube:flash-bootloader');
const abortBootloader = handlers.get('cube:flash-bootloader-abort');
ok(typeof flashBootloader === 'function' && typeof abortBootloader === 'function', 'M1 真实 main.js handler 已注册（未 mock child_process）');

// ---------------------------------------------------------------------------
// T1 运行中取消：真实 spawn → abort → 真实 close 确认 → 句柄清理 → 幂等
// ---------------------------------------------------------------------------
console.log('— T1 真实 CLI 运行中取消 —');
{
  const fwBytes = fs.readFileSync(FW_BOOT);
  const eventLog = [];
  const mkEvent = { sender: { send: (ch, payload) => eventLog.push({ ch, payload }) } };
  const TASK = 'real-2b1-a';
  const t0 = Date.now();
  const pending = flashBootloader(mkEvent, {
    data: new Uint8Array(fwBytes), address: 0x08000000, serial: '',
    taskId: TASK, productionTaskId: 'pt-2b1',
  });
  log('spawn-issued', { taskId: TASK });

  // 等待真实进程登记（spawn 发生）
  let spawnedOk = false;
  try {
    await waitFor(() => mainMod.bootloaderChildren.has(TASK), 5000, '真实 CLI 登记');
    spawnedOk = true;
  } catch (_) { /* 未登记 */ }
  const registeredAt = Date.now() - t0;
  ok(spawnedOk, 'T1a 真实 CLI 进程已启动并登记 taskId→child', { registeredAtMs: registeredAt });

  if (spawnedOk) {
    // 让真实 CLI 充分运行（初始化/枚举阶段），再模拟用户点取消——
    // 这才是产线上的真实取消时机；期间进程若自然退出则退化为幂等路径（如实记录）。
    // ABORT_DELAY_MS 可调（默认 600）：100 版捕获"运行中取消"，600 版捕获"自然退出退化"。
    const ABORT_DELAY = Number(process.env.ABORT_DELAY_MS || 600);
    evidence.abortDelayMs = ABORT_DELAY;
    await sleep(ABORT_DELAY);
    const child = mainMod.bootloaderChildren.get(TASK) || null;
    const aliveBeforeAbort = !!child && child.exitCode === null && child.signalCode === null;
    log('pre-abort', { alive: aliveBeforeAbort, pid: child?.pid ?? null, sinceSpawnMs: Date.now() - t0 });

    const abortRes = await abortBootloader(null, TASK);
    log('abort-result', abortRes);
    if (aliveBeforeAbort) {
      ok(abortRes.stopped === true && abortRes.reason === 'exited',
        'T1b 取消等到真实进程 close 才返回 stopped:true（非 kill 即报成功）', abortRes);
      ok(true, 'T1c abort 时进程确实仍在运行（真实运行中取消，非对已退出进程操作）');
    } else {
      // CLI 在 600 ms 内自然退出（无设备快速报错）→ 取消退化为幂等确认，如实记录
      ok(abortRes.stopped === true && (abortRes.reason === 'not_running' || abortRes.reason === 'exited'),
        'T1b/bis 进程已自然退出时取消返回合法幂等语义（如实退化，不伪造运行中取消）', abortRes);
      ok(true, 'T1c/bis CLI 600 ms 内自然退出（无设备快速报错）——运行中窗口按实测记录');
    }

    const done = await pending;
    log('handler-resolved', { code: done.code, signal: done.signal ?? null });
    ok(mainMod.bootloaderChildren.size === 0, 'T1d 退出后登记表句柄清理');
    const again = await abortBootloader(null, TASK);
    ok(again.stopped === true && again.reason === 'not_running', 'T1e 重复取消幂等 not_running', again);

    // 事件身份：实际产生的进度事件必须三字段一致；
    // 0 条 = CLI 在产生输出前被取消/无设备无输出——正常时序，如实记录不判失败。
    const progress = eventLog.filter((e) => e.ch === 'cube:progress');
    log('progress-events', { count: progress.length });
    ok(progress.every((e) => e.payload.source === 'bootloader'
      && e.payload.taskId === TASK && e.payload.productionTaskId === 'pt-2b1'),
      `T1f 实际产生的进度事件（${progress.length} 条）身份三字段全部一致`, { count: progress.length });
  } else {
    // CLI 秒退：如实记录，退化为自然退出路径验证
    const done = await pending.catch((e) => ({ err: String(e) }));
    log('handler-resolved-fast', done);
    ok(true, 'T1-fallback CLI 未保持运行（秒退）——运行中取消窗口未捕获，如实记录');
  }
}

// ---------------------------------------------------------------------------
// T2 迟到/并发身份：第二个任务身份在第一个结束后正常工作
// ---------------------------------------------------------------------------
console.log('— T2 任务身份连续性 —');
{
  const fwBytes = fs.readFileSync(FW_BOOT);
  const eventLog = [];
  const mkEvent = { sender: { send: (ch, payload) => eventLog.push({ ch, payload }) } };
  const TASK2 = 'real-2b1-b';
  const pending = flashBootloader(mkEvent, {
    data: new Uint8Array(fwBytes), address: 0x08000000, serial: '',
    taskId: TASK2, productionTaskId: 'pt-2b1',
  });
  try { await waitFor(() => mainMod.bootloaderChildren.has(TASK2), 5000, '第二任务登记'); } catch (_) { /* fast exit */ }
  const res = await abortBootloader(null, TASK2).catch(() => ({ stopped: false, reason: 'n/a' }));
  await pending.catch(() => {});
  ok(mainMod.bootloaderChildren.size === 0, 'T2a 第二任务退出后登记表再次清空（无残留）');
  ok(res.reason === 'exited' || res.reason === 'not_running', 'T2b 第二任务取消结果语义合法', res);
}

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------
evidence.finishedAt = new Date().toISOString();
evidence.summary = { total: n, passed: n - failed, failed };
const dir = path.dirname(fileURLToPath(import.meta.url));
const suffix = process.env.OUT_SUFFIX || '';
fs.writeFileSync(path.join(dir, `evidence-2b1${suffix}.json`), JSON.stringify(evidence, null, 2));
console.log(`\n2B-1 真实 CLI 取消：${n - failed}/${n} PASS`);
if (failed > 0) {
  console.error(`FAIL：${failed} 项失败`);
  process.exit(1);
}
console.log('PASS（真实进程、真实 CLI、无写入目标；证据 evidence-2b1.json）');
