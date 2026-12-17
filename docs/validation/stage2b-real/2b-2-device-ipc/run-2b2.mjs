'use strict';

// ===========================================================================
// 2B-2 设备相关组真实验证：真实 Electron IPC → 真实 CLI spawn/取消/事件身份
//
//  与无硬件组（smoke 18/18）的区别：本脚本经 preload → IPC → 主进程
//  **真实 spawn STM32_Programmer_CLI**，验证设备相关链路：
//    渲染层调用 → IPC → 真实子进程 → cube:progress（真实输出解析）→
//    经 preload 到达渲染层 → abortCubeBootloader 运行中取消 → 真实 close。
//
//  安全前提：脚本启动前执行 `-l usb` 只读枚举，**有 DFU 目标在场即拒绝运行**
//  （防止真实烧录命令写入设备）。无目标时 CLI 连接失败退出，零写入。
//  注意：无硬件组的 18/18 是另一组证据，本脚本不替代它，也不被它替代。
// ===========================================================================

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..', '..', '..', '..', 'js-app');
const PORT = 9334;
const CLI = 'D:\\Program Files\\STMicroelectronics\\STM32Cube\\STM32CubeProgrammer\\bin\\STM32_Programmer_CLI.exe';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function ok(id, cond, detail) {
  results.push({ id, pass: Boolean(cond), detail: detail ?? null });
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${id} ${detail ?? ''}`);
}

// ---------------------------------------------------------------------------
// 安全前置：只读枚举，有 DFU 目标则拒绝执行
// ---------------------------------------------------------------------------
console.log('— 安全前置：-l usb 只读枚举 —');
const safety = await new Promise((resolve) => {
  const p = spawn(CLI, ['-l', 'usb']);
  let s = '';
  p.stdout.on('data', (d) => { s += d; });
  p.stderr.on('data', (d) => { s += d; });
  p.on('close', (code) => resolve({ code, s }));
});
const noDevice = /No STM32 device in DFU mode/i.test(safety.s);
ok('S1 枚举执行', safety.code === 0, `exit=${safety.code}`);
ok('S2 无 DFU 写入目标（安全前提）', noDevice, safety.s.split('\n').find((l) => /No STM32|DF11/.test(l))?.trim());
if (!noDevice) {
  console.error('安全中止：DFU 设备在场，拒绝运行真实烧录 IPC。');
  mkdirSync(here, { recursive: true });
  writeFileSync(path.join(here, 'evidence-2b2.json'), JSON.stringify({ safety, aborted: true }, null, 2));
  process.exit(2);
}

// ---------------------------------------------------------------------------
// CDP 基建（与 smoke 同构）
// ---------------------------------------------------------------------------
let cdpSeq = 1;
function attachCdp(ws) {
  ws._pending = new Map();
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(String(ev.data)); } catch (_) { return; }
    const entry = msg.id != null ? ws._pending.get(msg.id) : null;
    if (!entry) return;
    ws._pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
    else entry.resolve(msg.result?.result);
  };
}
function cdpEvaluate(ws, expression, timeoutMs = 20000) {
  const id = cdpSeq++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws._pending.delete(id); reject(new Error('CDP evaluate timeout')); }, timeoutMs);
    ws._pending.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  });
}
async function waitCdp(timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && t.url.includes('index.html'));
      if (page) return page;
    } catch (_) { /* not ready */ }
    await sleep(300);
  }
  throw new Error('CDP endpoint 未就绪');
}
async function waitPageReady(ws, attempts = 25) {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await cdpEvaluate(ws, 'document.readyState', 2500);
      if (r?.value === 'complete' || r?.value === 'interactive') return r.value;
    } catch (_) { /* nav */ }
    await sleep(400);
  }
  return null;
}

// ---------------------------------------------------------------------------
// 设备相关表达式：真实 IPC spawn + 事件收集 + 运行中取消 + 幂等
// ---------------------------------------------------------------------------
const TASK = 'dev-2b2-a';
const EXPR = `(async () => {
  const out = { events: [], flashSettled: false };
  const off = window.native.onCubeCliProgress((ev) => out.events.push(ev));
  const TASK = ${JSON.stringify(TASK)};
  const flashP = window.native.flashBootloaderCli({
    data: new Uint8Array([0x70, 0x47, 0x00, 0x00]),
    address: 0x08000000, serial: '',
    taskId: TASK, productionTaskId: 'pt-2b2',
  }).then((r) => { out.flashSettled = true; out.flashResult = r; })
    .catch((e) => { out.flashSettled = true; out.flashError = String(e); });
  await new Promise((r) => setTimeout(r, 150));
  try { out.abortRes = await window.native.abortCubeBootloader(TASK); }
  catch (e) { out.abortError = String(e); }
  await flashP;
  await new Promise((r) => setTimeout(r, 120));
  off();
  out.totalEvents = out.events.length;
  out.identityOk = out.events.every((e) => e.source === 'bootloader'
    && e.taskId === TASK && e.productionTaskId === 'pt-2b2');
  try { out.abortAgain = await window.native.abortCubeBootloader(TASK); }
  catch (e) { out.abortAgainError = String(e); }
  return out;
})()`;

// ---------------------------------------------------------------------------
// 执行
// ---------------------------------------------------------------------------
console.log('— 启动真实 Electron 应用 —');
const child = spawn(path.join(appDir, 'node_modules', 'electron', 'dist', 'electron.exe'),
  ['.', `--remote-debugging-port=${PORT}`], {
    cwd: appDir, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
const procLog = [];
child.stdout.on('data', (d) => procLog.push(String(d)));
child.stderr.on('data', (d) => procLog.push(String(d)));

let ws = null;
let evaluateResult = null;
let evaluateError = null;
try {
  const page = await waitCdp();
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  attachCdp(ws);
  await waitPageReady(ws);
  await sleep(1200);   // 视图与 IPC 就绪
  console.log('— 执行设备相关 IPC 链路（真实 spawn / 取消 / 事件） —');
  evaluateResult = await cdpEvaluate(ws, EXPR, 30000);
} catch (e) {
  evaluateError = String(e?.message || e);
} finally {
  try { ws?.close(); } catch (_) { /* noop */ }
  child.kill();
  await sleep(600);
}

// ---------------------------------------------------------------------------
// 断言
// ---------------------------------------------------------------------------
const r = evaluateResult?.value ?? null;
if (evaluateError) {
  ok('E1 链路执行', false, evaluateError);
} else {
  ok('E1 链路执行', true, 'CDP 表达式完成');
  ok('E2 flash IPC 以真实结果收尾', r?.flashSettled === true,
    JSON.stringify({ result: r?.flashResult ?? null, error: r?.flashError ?? null }));
  const ab = r?.abortRes ?? null;
  const runtimeCancel = ab?.stopped === true && ab?.reason === 'exited';
  const degraded = ab?.stopped === true && ab?.reason === 'not_running';
  ok('E3 运行中取消（真实 close 确认）或如实退化', runtimeCancel || degraded,
    JSON.stringify({ abortRes: ab, mode: runtimeCancel ? 'runtime-cancel' : 'degraded-natural-exit' }));
  ok('E4 取消后无悬挂：重复取消幂等', r?.abortAgain?.stopped === true && r?.abortAgain?.reason === 'not_running',
    JSON.stringify(r?.abortAgain ?? null));
  ok('E5 全部真实事件身份三字段一致（经 preload 到达渲染层）', r?.identityOk === true,
    `events=${r?.totalEvents ?? 0}`);
  ok('E6 事件确实产生（真实 CLI 输出解析）', (r?.totalEvents ?? 0) > 0, `events=${r?.totalEvents ?? 0}`);
}

// ---------------------------------------------------------------------------
// 证据归档
// ---------------------------------------------------------------------------
const evidence = {
  startedAt: new Date().toISOString(),
  safety: { exitCode: safety.code, output: safety.s.trim(), noDevice },
  task: TASK,
  evaluateResult: r,
  evaluateError,
  appLogTail: procLog.join('').split('\n').slice(-40),
  summary: { total: results.length, passed: results.filter((x) => x.pass).length, failed: results.filter((x) => !x.pass).length },
  checks: results,
};
mkdirSync(here, { recursive: true });
writeFileSync(path.join(here, 'evidence-2b2.json'), JSON.stringify(evidence, null, 2));

const failed = results.filter((x) => !x.pass).length;
console.log(`\n2B-2 设备相关 IPC（真实链路）：${results.length - failed}/${results.length} PASS`);
if (failed > 0) {
  console.error(`FAIL：${failed} 项失败`);
  process.exit(1);
}
console.log('PASS（真实 Electron + 真实 IPC + 真实 CLI 进程；无写入目标；证据 evidence-2b2.json）');
