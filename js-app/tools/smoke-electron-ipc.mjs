// V2.0.3 Stage 2B —— 2B-2 无硬件 Electron IPC 冒烟测试
//
// 范围（用户确认的两组拆分中的"无硬件组"）：
//   真实 Electron 主进程/渲染进程/preload 注入/IPC 往返/事件订阅退订/窗口关闭资源清理。
// 安全边界（只读，不碰硬件）：
//   - 不调用任何会 spawn CLI 的接口（flashBootloaderCli / flashStlink / probeDfuDevices / stlinkList 等一律不碰）；
//   - 唯一调用的写路径接口是 abortCubeBootloader('smoke-nonexistent-task')：
//     对不存在的任务幂等返回 not_running，不启动进程、不触碰设备——仅验证桥接连通性与取消契约；
//   - 不构成"运行中取消"验证（设备相关组仍为 NOT VERIFIED）。
//
// 方式：electron --remote-debugging-port 启动真实应用 → CDP Runtime.evaluate 在渲染层取证。
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '..');
const evidenceDir = path.resolve(appDir, '..', 'docs', 'validation', 'stage2b', 'electron-ipc');
const PORT = 9333;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function ok(id, cond, detail) {
  results.push({ id, pass: Boolean(cond), detail });
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${id} ${detail || ''}`);
}

const EXPECTED_APIS = [
  'pickFile', 'readFile', 'saveReport', 'ping', 'appInfo', 'openDevTools',
  'listFirmwareReleases', 'downloadFirmware', 'onFirmwareProgress',
  'listApBoards', 'apInfo', 'downloadApFirmware', 'onApFirmwareProgress',
  'chooseSerial', 'requestSerialPort', 'preferSerialVendor', 'requestUsbDevice', 'chooseUsb',
  'cubeCliInfo', 'probeDfuDevices', 'flashBootloaderCli', 'stlinkList', 'flashStlink',
  'abortStlink', 'abortCubeBootloader', 'onCubeCliProgress',
  'onSerialPickRequest', 'onSerialAutoSelected', 'onUsbPickRequest', 'onUsbAutoSelected',
];

/** 单一 onmessage 分发（诊断实测可用）+ pending map；避免逐次 addEventListener 超时后泄漏 */
let cdpSeq = 1;
function attachCdp(ws) {
  ws._pending = new Map();
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(String(ev.data)); } catch (_) { return; }
    const entry = msg.id != null ? ws._pending.get(msg.id) : null;
    if (!entry) return;   // 事件通知（executionContextCreated 等）或已超时的迟到响应
    ws._pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
    else entry.resolve(msg.result?.result);
  };
}

function cdpEvaluate(ws, expression, timeoutMs = 8000) {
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
      // 只附着真实应用页面（排除导航期的 about:blank/untitled target）
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl && t.url.includes('index.html'));
      if (page) return page;
    } catch (_) { /* server 未就绪 */ }
    await sleep(300);
  }
  throw new Error('CDP endpoint 未就绪（应用启动超时）');
}

/** 等页面加载完成：导航期间 evaluate 会被丢弃，必须等 document.readyState=complete */
async function waitPageReady(ws, attempts = 60) {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await cdpEvaluate(ws, `({
        readyState: document.readyState,
        appReady: Boolean(
          document.querySelector('#view-basic .device-overview')
          && document.querySelector('#view-advanced .adv-card')
          && document.querySelector('#view-flash .flash-view')
          && [...document.querySelectorAll('#view-report button')].some((node) => node.textContent.includes('导出 JSON'))
        )
      })`, 2500);
      if (r?.value?.appReady
        && (r.value.readyState === 'complete' || r.value.readyState === 'interactive')) {
        return r.value.readyState;
      }
    } catch (_) { /* 导航中或视图模块仍在挂载时重试 */ }
    await sleep(400);
  }
  return null;
}

const SMOKE_EXPRESSION = `(async () => {
  const out = {};
  out.hasNative = typeof window.native === 'object' && window.native !== null;
  const expected = ${JSON.stringify(EXPECTED_APIS)};
  out.missingApis = expected.filter((k) => typeof window.native?.[k] !== 'function');
  out.extraApiCount = out.hasNative ? Object.keys(window.native).length - expected.length : -1;
  out.title = document.title;
  out.readyState = document.readyState;
  out.navViews = [...document.querySelectorAll('#navTabs .tab')].map((node) => node.dataset.view);
  out.viewIds = [...document.querySelectorAll('#viewHost > .view')].map((node) => node.id);
  out.advancedCardCount = document.querySelectorAll('#view-advanced .adv-card').length;
  out.flashMounted = Boolean(document.querySelector('#view-flash .flash-view'));
  out.deviceOverviewMounted = Boolean(document.querySelector('#view-basic .device-overview'));
  out.reportActions = [...document.querySelectorAll('#view-report button')].map((node) => node.textContent.trim());
  try { out.appInfo = await window.native.appInfo(); } catch (e) { out.appInfoError = String(e); }
  // 真实 IPC 往返：不存在的 taskId → 主进程 handler 幂等返回（不 spawn、不碰设备）
  try { out.abortResult = await window.native.abortCubeBootloader('smoke-nonexistent-task'); }
  catch (e) { out.abortError = String(e); }
  // 事件订阅 / 安静期 / 退订
  const events = [];
  const off = window.native.onCubeCliProgress((ev) => events.push(ev));
  out.unsubscribeIsFn = typeof off === 'function';
  await new Promise((r) => setTimeout(r, 200));
  out.eventsDuringQuiet = events.length;
  off();
  return out;
})()`;

async function runOnce(round) {
  console.log(`— 第 ${round} 轮：启动真实 Electron 应用 —`);
  const child = spawn(path.join(appDir, 'node_modules', 'electron', 'dist', 'electron.exe'), ['.', `--remote-debugging-port=${PORT}`], {
    cwd: appDir, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const procLog = [];
  child.stdout.on('data', (d) => procLog.push(String(d)));
  child.stderr.on('data', (d) => procLog.push(String(d)));

  const exited = new Promise((resolve) => child.once('exit', (code, sig) => resolve({ code, sig })));
  try {
    const page = await waitCdp();
    ok(`R${round}-01`, true, `应用启动且 renderer 可附着（target=${page.title || 'untitled'}）`);

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', () => rej(new Error('WS 连接失败'))); });
    attachCdp(ws);
    ws.send(JSON.stringify({ id: 0, method: 'Runtime.enable' }));
    await sleep(500);
    const ready = await waitPageReady(ws);
    ok(`R${round}-01b`, Boolean(ready), `页面加载完成（readyState=${ready}）`);

    const val = await cdpEvaluate(ws, SMOKE_EXPRESSION);
    if (val?.subtype === 'error') throw new Error(val.description || 'evaluate 抛错');
    const r = val?.value || {};

    ok(`R${round}-02`, r.hasNative === true, 'preload contextBridge 注入 window.native');
    ok(`R${round}-03`, Array.isArray(r.missingApis) && r.missingApis.length === 0,
      `preload API 清单完整（31 项，缺失：${JSON.stringify(r.missingApis)}）`);
    ok(`R${round}-04`, r.readyState === 'complete' || r.readyState === 'interactive', `页面加载状态=${r.readyState}，title=${r.title}`);
    ok(`R${round}-05`, r.appInfo && !r.appInfoError, `真实 IPC 往返 app:info → ${JSON.stringify(r.appInfo)}`);
    ok(`R${round}-06`, r.abortResult && r.abortResult.stopped === true && r.abortResult.reason === 'not_running',
      `取消桥接契约：abortCubeBootloader(不存在任务) → ${JSON.stringify(r.abortResult)}（幂等，无副作用）`);
    ok(`R${round}-07`, r.unsubscribeIsFn === true && r.eventsDuringQuiet === 0,
      `cube:progress 订阅/退订可用，安静期事件数=${r.eventsDuringQuiet}（无硬件无伪造事件）`);
    const expectedViews = ['basic', 'advanced', 'report', 'flash'];
    ok(`R${round}-09`, expectedViews.every((view) => r.navViews?.includes(view))
      && expectedViews.every((view) => r.viewIds?.includes(`view-${view}`)),
    `四个主页面导航和容器均存在：${JSON.stringify({ nav: r.navViews, views: r.viewIds })}`);
    ok(`R${round}-10`, Number.isInteger(r.advancedCardCount) && r.advancedCardCount > 0
      && r.flashMounted && r.deviceOverviewMounted,
    `高级动态测试卡片=${r.advancedCardCount}，固件页挂载=${r.flashMounted}，设备总览=${r.deviceOverviewMounted}`);
    ok(`R${round}-11`, r.reportActions?.includes('导出 JSON') && r.reportActions?.includes('导出 HTML')
      && r.reportActions?.includes('记录人工复核'),
    `报告导出和审计入口保留：${JSON.stringify(r.reportActions)}`);

    ws.send(JSON.stringify({ id: 999, method: 'Browser.close' }));
    try { ws.close(); } catch (_) { /* noop */ }
  } catch (err) {
    ok(`R${round}-00`, false, `冒烟异常：${err.message || err}`);
  } finally {
    // 资源清理：确保子进程退出，不残留
    const forceTimer = setTimeout(() => { try { child.kill(); } catch (_) { /* noop */ } }, 5000);
    const exitInfo = await Promise.race([exited, sleep(8000).then(() => null)]);
    clearTimeout(forceTimer);
    if (exitInfo) ok(`R${round}-08`, true, `窗口关闭后 Electron 进程退出（code=${exitInfo.code}, signal=${exitInfo.sig}）`);
    else {
      try { child.kill(); } catch (_) { /* noop */ }
      const after = await Promise.race([exited, sleep(3000).then(() => null)]);
      ok(`R${round}-08`, Boolean(after), after ? `强杀后退出（code=${after.code}）` : '进程未退出（残留）');
    }
    await sleep(500);   // 端口释放
  }
  return procLog.join('');
}

console.log('V2.0.3 Stage 2B · 2B-2 无硬件 Electron IPC 冒烟测试');
console.log(`执行时间: ${new Date().toISOString()} (UTC) / ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} (CST)`);
console.log('安全边界: 不调用任何 spawn CLI 接口；唯一取消调用为不存在 taskId 的幂等查询。\n');

const startedAt = new Date().toISOString();
const log1 = await runOnce(1);
const log2 = await runOnce(2);   // IPC-05：反复启动关闭

const failed = results.filter((x) => !x.pass);
const summary = {
  case: '2B-2 无硬件 Electron IPC 冒烟（两组拆分中的无硬件组）',
  executedAt: { utc: startedAt, cst: new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }), timezone: 'China Standard Time (UTC+8)' },
  executor: 'Codex (automated smoke script tools/smoke-electron-ipc.mjs)',
  environment: {
    app: require('../package.json').version,
    gitHead: process.env.GITHUB_SHA || 'not-provided-by-runner',
    os: `${process.platform} ${process.arch}`,
    electron: require('../package.json').devDependencies.electron,
    cli: 'STM32CubeProgrammer (未使用)',
  },
  deviceIdentity: '无（本轮不连接任何硬件；两台接入设备均未触碰）',
  scope: '进程通信/preload 注入/IPC 往返契约/事件订阅退订/窗口关闭资源清理',
  outOfScope: '真实 CLI 取消、真实进度事件、IO/Main 双任务、结果聚合（设备相关组，仍 NOT VERIFIED）',
  rounds: 2,
  assertions: results,
  conclusion: failed.length === 0 ? 'PASS（仅限无硬件冒烟范围；2B-2 完整用例仍 NOT VERIFIED）' : 'FAIL',
  conclusionType: failed.length === 0 ? 'PASS' : 'FAIL',
};

mkdirSync(evidenceDir, { recursive: true });
const stamp = startedAt.slice(0, 10) + '-' + startedAt.slice(11, 19).replace(/:/g, '');
const outFile = path.join(evidenceDir, `smoke-${stamp}.json`);
writeFileSync(outFile, JSON.stringify(summary, null, 2), 'utf-8');
const logFile = path.join(evidenceDir, `smoke-${stamp}.log`);
writeFileSync(logFile, `=== round 1 stdout/stderr ===\n${log1}\n=== round 2 stdout/stderr ===\n${log2}\n`, 'utf-8');

console.log(`\n结论: ${summary.conclusion}`);
console.log(`证据: ${outFile}`);
console.log(`日志: ${logFile}`);
process.exit(failed.length === 0 ? 0 : 1);
