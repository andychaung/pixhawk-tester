'use strict';

import { ctx, describePort, looksPixhawkPort } from '../ui/session.js';
import { parseFirmware, summarizeFirmware } from '../core/firmware.js';
import {
  flashDfu, getGrantedDfuDevices, requestDfuDevice, describeUsb, hasWebUsb, isTrustedDfuVendor,
  hasDfuInterface, DfuSession,
} from '../core/dfu.js';
import { flashPx4, Px4Bootloader } from '../core/px4boot.js';
import { AP_BOARD_MAP } from '../core/ap-boardmap.js';
import { SerialLink, PixhawkLink } from '../core/link.js';
import { h, clear, fmtBytes, hex, parseHexAddress } from '../ui/dom.js';
import { toast, confirmDialog } from '../ui/overlay.js';
import { listProfiles, evaluateFlashGate } from '../profiles/index.js';

const DFU_FILTERS = [
  { name: '固件文件', extensions: ['bin', 'hex', 'ihex', 'dfu', 'px4', 'apj'] },
  { name: '所有文件', extensions: ['*'] },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ============================================================================
// V2.0.3 Stage 2A：生产任务身份与整板结果聚合（模块顶层，供自动化测试直测）
// - IO / Main 各自持有独立 taskId（闭包传递，禁止单一全局 currentTaskId）；
// - 状态机：PENDING → RUNNING → {PASSED|FAILED|CANCELLED|INCOMPLETE}，终态不可逆；
// - 终态只结算一次；重复/迟到事件被拒；聚合按 6.2 组合表且只结算一次。
// ============================================================================
let _taskSeq = 0;
export function newTaskId(prefix) {
  // 时间戳 + 进程内计数 + 随机：禁止单纯时间戳作为唯一 ID
  _taskSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${_taskSeq.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
const TERMINAL_STATES = new Set(['PASSED', 'FAILED', 'CANCELLED', 'INCOMPLETE']);
const CHILD_TRANSITIONS = {
  PENDING: ['RUNNING', 'CANCELLED', 'INCOMPLETE'],
  RUNNING: ['PASSED', 'FAILED', 'CANCELLED', 'INCOMPLETE'],
  PASSED: [], FAILED: [], CANCELLED: [], INCOMPLETE: [],
};
export function isTerminalState(s) { return TERMINAL_STATES.has(s); }
export function canTransition(from, to) {
  return Boolean(CHILD_TRANSITIONS[from] && CHILD_TRANSITIONS[from].includes(to));
}
export function createProductionTask() {
  const now = new Date().toISOString();
  return {
    productionTaskId: newTaskId('pt'),
    createdAt: now, startedAt: now, finishedAt: null,
    status: 'RUNNING',          // RUNNING | COMPLETED
    io: null, main: null,
    result: null,               // PASSED | FAILED | INCOMPLETE | CANCELLED | null(未结算)
  };
}
export function createChildTask(productionTask, kind, route = null) {
  const child = {
    taskId: newTaskId(kind === 'io' ? 'io' : 'main'),
    productionTaskId: productionTask.productionTaskId,
    source: kind === 'io' ? 'stlink' : 'main',
    route,                      // main：webusb-dfu | cube-dfu-serial | serial
    status: 'PENDING',
    progress: 0,
    startedAt: null, finishedAt: null,
    result: null, error: null,
  };
  child.status = 'RUNNING';
  child.startedAt = new Date().toISOString();
  productionTask[kind] = child;
  return child;
}
/** 结算子任务：终态只结算一次、非法转换拒绝。返回是否真正结算。 */
export function settleChildTask(child, result, error = null) {
  if (!child || isTerminalState(child.status)) return false;
  if (!canTransition(child.status, result)) return false;
  child.status = result;
  child.result = result;
  child.error = error;
  child.finishedAt = new Date().toISOString();
  return true;
}
/** cube:progress 事件路由：source / taskId / 父任务任一不符即丢弃（绝不更新 UI）。 */
export function routeCubeEvent(ev, expect) {
  if (!ev || typeof ev !== 'object') return false;
  if (expect.source && ev.source !== expect.source) return false;
  if (expect.taskId && ev.taskId !== expect.taskId) return false;
  if (expect.productionTaskId && ev.productionTaskId && ev.productionTaskId !== expect.productionTaskId) return false;
  return true;
}
/**
 * 整板聚合（任务书 6.2 + Stage 2A.2 用户裁决）：
 * - 双任务：都到终态才结算；PASSED 仅当双方各自原有成功判据（PASSED）；
 * - 任一 RUNNING/PENDING 不提前结算；
 * - 2A.2 裁决：任一 FAILED → 整板 FAILED（明确失败不被取消/不完整掩盖），
 *   只有没有 FAILED 时才继续判断 INCOMPLETE、CANCELLED 或 PASSED；
 * - 单任务（10.4 单路兼容）：整板 = 该路结果；
 * - 整板只结算一次（result 已有值即拒绝）。
 * 聚合只组合子任务已有结果，不改变任何单个处理器的检测判据与原始状态。
 */
export function aggregateProductionTask(pt) {
  if (!pt || pt.result !== null) return false;
  const io = pt.io;
  const main = pt.main;
  if (!io && !main) return false;
  const done = (t) => t && isTerminalState(t.status);
  let overall = null;
  if (io && main) {
    if (!done(io) || !done(main)) return false;
    if (io.status === 'PASSED' && main.status === 'PASSED') overall = 'PASSED';
    // 2A.2 裁决：任一 FAILED → FAILED（原 FAILED+CANCELLED=INCOMPLETE 已废止）
    else if (io.status === 'FAILED' || main.status === 'FAILED') overall = 'FAILED';
    // 无 FAILED：先看 INCOMPLETE，再双 CANCELLED
    else if (io.status === 'INCOMPLETE' || main.status === 'INCOMPLETE') overall = 'INCOMPLETE';
    else if (io.status === 'CANCELLED' && main.status === 'CANCELLED') overall = 'CANCELLED';
    else overall = 'INCOMPLETE';   // CANCELLED × PASSED（任务书 6.2）
  } else {
    const only = io || main;
    if (!done(only)) return false;
    overall = only.status;
  }
  pt.result = overall;
  pt.status = 'COMPLETED';
  pt.finishedAt = new Date().toISOString();
  return true;
}

// 当前整板生产任务（一块板一个任务；结算后下一次烧录自动开新任务）
let productionTask = null;
export function ensureProductionTask() {
  if (!productionTask || productionTask.status === 'COMPLETED') {
    productionTask = createProductionTask();
  }
  return productionTask;
}
export function getProductionTask() { return productionTask; }

/**
 * 整板结果展示数据（P2-03，仅聚合展示——不改聚合规则、不改判据）：
 * 从 ProductionTask 提取 UI 所需的只读快照，供渲染与自动化测试共用。
 */
export function summarizeBoard(pt) {
  if (!pt) return null;
  return {
    taskId: pt.productionTaskId,
    status: pt.status,
    overall: pt.result,            // null = 尚未结算
    io: pt.io ? { status: pt.io.status, source: pt.io.source } : null,
    main: pt.main ? { status: pt.main.status, route: pt.main.route } : null,
  };
}

/**
 * DFU 设备检测的世代守卫（P2-06，导出供自动化测试直测）：
 *  - begin() 发起一次检测并返回唯一世代号；旧世代的迟到结果一律作废
 *    （旧轮询不得覆盖新轮询的状态与渲染）；
 *  - release(my) 仅当前世代可释放 busy——旧调用的释放被忽略；
 *  - canPoll() 供轮询定时器做 in-flight 守卫：上一次检测未结束时跳过本轮，
 *    避免枚举慢时 2.5 s tick 堆叠并发枚举。
 */
export function createDetectGuard() {
  let gen = 0;
  let busy = false;
  return {
    begin() { const my = ++gen; busy = true; return my; },
    isCurrent: (my) => gen === my,
    generation: () => gen,
    release: (my) => { if (gen === my) busy = false; },
    canPoll: () => !busy,
  };
}

/**
 * Stage 2A.1：Cube CLI 取消轮询器（可单测的纯逻辑，视图闭包内无法离线驱动）。
 * - in-flight 守卫：上一次 abort IPC 未返回前不发起下一次，杜绝并发取消请求；
 * - 停止确认状态只在变化时回调一次（stopped:false 记录为 unconfirmed:*，不结算）；
 * - 本器只负责"请求停止并如实记录"，CANCELLED/INCOMPLETE 结算由调用方
 *   在观察到真实退出后决定，绝不由轮询结果直接决定。
 */
export function createAbortPoll({ intervalMs = 400, isAborted, sendAbort, onState = null }) {
  let inFlight = false;
  let lastState = null;
  const timer = setInterval(() => {
    if (!isAborted() || inFlight) return;
    inFlight = true;
    Promise.resolve()
      .then(() => sendAbort())
      .then((r) => {
        const state = r && r.stopped ? 'stopped' : `unconfirmed:${(r && r.reason) || 'no_result'}`;
        if (state !== lastState) {
          lastState = state;
          if (onState) onState(r || null);
        }
      })
      .catch(() => { /* IPC 异常不中断轮询 */ })
      .finally(() => { inFlight = false; });
  }, intervalMs);
  return { stop: () => clearInterval(timer) };
}

export function createFlashView(root) {
  let mode = 'auto';                 // auto | manual
  let dfuDevice = null;
  let dfuInfo = null;
  let otherDfu = [];                 // 已授权但不是 PX4/STM32 的 DFU 设备
  let autoDetect = true;
  let detectTimer = null;
  let detectRetryTimer = null;       // runAfter 后的延时重检句柄（P2-06：deactivate 必须清）
  const detectGuard = createDetectGuard();   // 检测世代守卫（P2-06）
  let bootFile = null;               // { name, path, size, sha256, parsed }（Bootloader 只有 DFU 列一份）
  let px4File = null;                // 流程用的应用固件（开始烧录时按通道从 laneFiles 取）
  // 每条通道独立的应用固件选择：DFU 与串口各选各的，互不影响；
  // ST-LINK 是单文件通道（仅 .bin / .hex），不参与 px4 流程
  const laneFiles = {
    dfu: { app: null },
    serial: { app: null },
    stlink: { entry: null, address: 0x08000000 },
  };
  let bootAddress = 0x08000000;
  let appAddress = 0x08020000;
  let blLink = null;                 // SerialLink（bootloader 裸流）
  let blPortLabel = '';
  let blIdentifyTask = null;         // 后台识别任务：烧录前必须等它结束
  let blWarn = '';                   // 串口已打开但无 bootloader 应答的提示
  // 插入 Bootloader 后的只读识别：GET_SYNC + GET_DEVICE，不擦不写。
  let autoIdentify = true;
  let idTimer = null;
  const idState = {
    probed: new Map(), baseline: new Set(), baselineReady: false, key: '', info: null, busy: false,
    rebootTried: new Set(), hot: new Set(), cooldownUntil: 0, ignoreConnectUntil: 0,
  };
  // Stage 2A：子任务结算 + 整板聚合。PASSED 只在现有业务成功点调用本函数写入
  // （不以子进程 exit code 代替原有成功判据）；整板只结算一次。
  function settleAndAggregate(task, result, error = null) {
    if (!task || !settleChildTask(task, result, error)) return;
    renderBoardResult();   // 子任务状态变化即刷新整板展示（P2-03）
    const pt = productionTask;
    if (pt && pt.productionTaskId === task.productionTaskId && aggregateProductionTask(pt)) {
      log('info', `===== 整板生产结果：${pt.result}（任务 ${pt.productionTaskId}）=====`);
      renderBoardResult();   // 整板结算后再刷一次（overall 落定）
    }
  }
  let flashing = false;
  let aborted = false;
  let active = false;
  let stlinkProbeStarted = false;
  let logLines = 0;
  // 自动烧录：DFU 设备出现时武装，烧过或掉线即解除；冷却期防止写完后设备
  // 又回 DFU（例如 BOOT 键没松）时立刻重写一遍形成死循环。
  let autoFlashArmed = false;
  let autoFlashCooldownUntil = 0;
  let lastFirmwareChangeAt = 0;
  // 操作员点过「取消选择」后，这次插入的设备就不再自动烧；拔掉重插才恢复。
  let autoFlashDismissed = false;
  // 多个 0483:DF11 同时在线时的签名：只提示一次，别每 2.5 s 刷屏
  let multiDfuSig = '';
  // V2.0.1 工单预期型号（原则①：型号选择与型号识别分离）。
  // 这里只是"操作员/工单的预期"，设备实际身份一律由 identify 从 boardId 得出；
  // 两者不一致即阻止烧录，绝不允许"选了 A 就把设备当成 A"。
  let expectedProfileId = null;   // null = 不限定（工程模式）
  let multiDfuList = [];   // 同时在线的可信 DFU 设备（>1 时要求按 SN 指定）
  let pinnedSn = '';       // 操作员指定的序列号：CLI 与 DETACH 都只认它
  // CubeProgrammer 只读预检结果（-l usb）：WebUSB 看不出降级态，只有 CLI 能看出
  let dfuProbe = { key: '', at: 0, busy: false, text: '', level: 'info' };
  // DFU 检测失败的日志节流：每 2.5 s 轮询一次，不节流会把日志刷满
  let lastDetectErr = { msg: '', at: 0 };
  let dfuEnumTimeoutAt = 0;  // 最近一次 WebUSB 枚举超时的时间（卡片上要显式提示）
  let stlinkDevices = [];    // CubeProgrammer 枚举出的 ST-LINK（SWD 通道）

  const laneOpts = {
    dfu: { erase: true, verify: true, runAfter: true, fullVerify: false },
    serial: { erase: true, verify: true, runAfter: true },
    stlink: { erase: true, verify: true, runAfter: true },
  };

  // ---- 整板结果展示条（P2-03：仅聚合展示，不参与判定） --------------------
  const boardResultBox = h('div', {
    style: 'display:none;margin:10px 0 0;padding:8px 12px;border-radius:8px;'
      + 'border:1px solid var(--line,#dce3ed);background:#f8fafc;font-size:13px;',
  });
  const BOARD_COLORS = {
    PASSED: '#16835d', FAILED: '#b42318',
    CANCELLED: '#b76b12', INCOMPLETE: '#b76b12',
    RUNNING: '#2459a6', PENDING: '#66758a',
  };
  function renderBoardResult() {
    const s = summarizeBoard(productionTask);
    if (!s) { boardResultBox.style.display = 'none'; return; }
    const chip = (label, st, suffix = '') => h('span', {
      style: `margin-right:14px;color:${BOARD_COLORS[st] || '#66758a'};font-weight:600`,
      text: `${label}: ${st || '未开始'}${suffix}`,
    });
    const overall = s.overall || 'RUNNING';   // 未结算 = RUNNING（任务进行中）
    clear(boardResultBox);
    boardResultBox.append(
      h('span', { style: 'color:#66758a;margin-right:14px', text: `整板任务 ${s.taskId}` }),
      chip('整板', overall),
      chip('IO', s.io?.status),
      chip('Main', s.main?.status, s.main?.route ? `（${s.main.route}）` : ''),
    );
    boardResultBox.style.display = '';
  }

  // ---------------------------------------------------------------------
  // 骨架
  // ---------------------------------------------------------------------

  const modeSeg = h('div', { class: 'mode-seg' });
  const modeButtons = {
    auto: h('button', { class: 'active', text: '自动模式' }),
    manual: h('button', { text: '手动模式' }),
  };
  modeSeg.append(modeButtons.auto, modeButtons.manual);

  const hero = h('div', { class: 'flash-hero' },
    h('div', {},
      h('h2', {}, '生产烧录 ', h('em', { text: 'Bootloader / PX4 / ArduPilot' })),
      h('p', { text: '自动模式检测到设备即开始烧录。' })),
    h('div', { class: 'spacer' }),
    modeSeg,
  );

  // ---- USB DFU 卡片 ----------------------------------------------------

  const detectCheck = h('input', { type: 'checkbox', checked: true });
  const dfuDeviceBox = h('div', { class: 'device-box' });
  const detectBtn = h('button', { class: 'btn sm', text: '检测 / 刷新' });
  const chooseDfuBtn = h('button', { class: 'btn sm primary', text: '选择 DFU 设备' });
  const dropDfuBtn = h('button', { class: 'btn sm ghost', text: '取消选择' });

  // DFU 设备控件（在 dfuLaneCard 里组装）

  // ---- 固件选择器：同一份文件状态，每条烧录通道列各显示一份（避免选错通道） ----
  const bootPickers = [];
  const px4Pickers = [];

  function makeBootPicker() {
    const path = h('input', { class: 'input', readonly: true, placeholder: 'bootloader.px4 / .bin / .hex / .dfu' });
    const summary = h('div', { class: 'file-summary', text: '未选择文件' });
    const addr = h('input', { class: 'input mono', value: hex(bootAddress) });
    const clearBtn = h('button', { class: 'link-btn muted', text: '清除' });
    const browseBtn = h('button', { class: 'btn sm primary', text: '浏览…' });
    const p = { path, summary, addr, clearBtn, browseBtn };
    bootPickers.push(p);
    browseBtn.addEventListener('click', () => pickFirmware('boot'));
    clearBtn.addEventListener('click', () => clearFile('boot'));
    addr.addEventListener('change', () => {
      const v = parseHexAddress(addr.value);
      if (v === null) { addr.value = hex(bootAddress); toast('起始地址格式无效（示例 0x08000000）', 'warn'); return; }
      bootAddress = v;
      refreshBootUi();
    });
    return h('div', { class: 'picker' },
      h('div', { class: 'file-row' }, path, browseBtn, clearBtn),
      summary,
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' },
          h('label', { text: '起始地址（裸 BIN）' }),
          addr)));
  }

  function makePx4Picker(lane) {
    const path = h('input', { class: 'input', readonly: true, placeholder: 'px4_*.px4 / *.apj / .bin' });
    const summary = h('div', { class: 'file-summary', text: '未选择文件' });
    const addr = h('input', { class: 'input mono', value: hex(appAddress) });
    const clearBtn = h('button', { class: 'link-btn muted', text: '清除' });
    const browseBtn = h('button', { class: 'btn sm primary', text: '浏览…' });
    const p = { lane, path, summary, addr, clearBtn, browseBtn };
    px4Pickers.push(p);
    browseBtn.addEventListener('click', () => pickFirmware('px4', lane));
    clearBtn.addEventListener('click', () => clearFile('px4', lane));
    addr.addEventListener('change', () => {
      const v = parseHexAddress(addr.value);
      if (v === null) { addr.value = hex(appAddress); toast('应用地址格式无效（示例 0x08020000）', 'warn'); return; }
      appAddress = v;
      refreshPx4Ui();
    });
    return h('div', { class: 'picker' },
      h('div', { class: 'file-row' }, path, browseBtn, clearBtn),
      summary,
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' },
          h('label', { text: '应用起始地址（默认 0x08020000）' }),
          addr)));
  }

  function refreshBootUi() {
    for (const p of bootPickers) {
      p.path.value = bootFile ? (bootFile.path || bootFile.name) : '';
      if (bootFile) renderFileSummary(p.summary, bootFile, 'boot');
      else { clear(p.summary); p.summary.classList.remove('ok'); p.summary.textContent = '未选择文件'; }
      p.addr.value = hex(bootAddress);
      p.browseBtn.disabled = flashing;
      p.clearBtn.disabled = flashing;
    }
  }

  function refreshPx4Ui() {
    for (const p of px4Pickers) {
      // 每列显示自己通道的文件，不再共用一份
      const file = laneFiles[p.lane]?.app || null;
      p.path.value = file ? (file.path || file.name) : '';
      if (file) renderFileSummary(p.summary, file, 'px4');
      else { clear(p.summary); p.summary.classList.remove('ok'); p.summary.textContent = '未选择文件'; }
      p.addr.value = hex(appAddress);
      p.browseBtn.disabled = flashing;
      p.clearBtn.disabled = flashing;
    }
    renderStlinkPicker();
  }

  function refreshFileUi() { refreshBootUi(); refreshPx4Ui(); }

  // ---- ST-LINK 单文件选择：只收 .bin / .hex，不接受 .px4 / .apj ----
  let stlinkPicker = null;

  function makeStlinkPicker() {
    const path = h('input', { class: 'input', readonly: true, placeholder: '仅支持 .bin / .hex' });
    const summary = h('div', { class: 'file-summary', text: '未选择文件' });
    const addr = h('input', { class: 'input mono', value: hex(laneFiles.stlink.address) });
    const clearBtn = h('button', { class: 'link-btn muted', text: '清除' });
    const browseBtn = h('button', { class: 'btn sm primary', text: '浏览…' });
    stlinkPicker = { path, summary, addr, clearBtn, browseBtn };
    browseBtn.addEventListener('click', pickStlinkFirmware);
    clearBtn.addEventListener('click', () => {
      if (flashing) return;
      laneFiles.stlink.entry = null;
      renderStlinkPicker();
    });
    addr.addEventListener('change', () => {
      const v = parseHexAddress(addr.value);
      if (v === null) { addr.value = hex(laneFiles.stlink.address); toast('烧录地址格式无效（示例 0x08000000）', 'warn'); return; }
      laneFiles.stlink.address = v;
      addr.value = hex(v);
    });
    return h('div', { class: 'picker' },
      h('div', { class: 'file-row' }, path, browseBtn, clearBtn),
      summary,
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' },
          h('label', { text: '烧录地址（.bin 使用，.hex 忽略）' }),
          addr)));
  }

  async function pickStlinkFirmware() {
    try {
      const p = await window.native.pickFile({
        title: '选择 ST-LINK 固件（仅 .bin / .hex）',
        filters: [{ name: 'ST-LINK 固件', extensions: ['bin', 'hex'] }],
      });
      if (!p) return;
      const file = await window.native.readFile(p);
      const lower = (file.name || '').toLowerCase();
      if (!lower.endsWith('.bin') && !lower.endsWith('.hex') && !lower.endsWith('.ihex')) {
        toast('ST-LINK 只支持 .bin 或 .hex', 'err');
        return;
      }
      const parsed = await parseFirmware(file);
      if (parsed.format !== 'bin' && parsed.format !== 'hex') {
        toast('ST-LINK 只支持 .bin 或 .hex（不接受 .px4 / .apj）', 'err');
        return;
      }
      laneFiles.stlink.entry = { ...file, parsed };
      renderStlinkPicker();
      log('info', `ST-LINK 选择：${file.name}（${fmtBytes(file.size)}）`);
    } catch (err) {
      toast(err.message || String(err), 'err', 5200);
      log('err', err.message || String(err));
    }
  }

  function renderStlinkPicker() {
    const p = stlinkPicker;
    if (!p) return;
    const e = laneFiles.stlink.entry;
    p.path.value = e ? (e.path || e.name) : '';
    if (e) renderFileSummary(p.summary, e, 'stlink');
    else { clear(p.summary); p.summary.classList.remove('ok'); p.summary.textContent = '未选择文件'; }
    p.addr.value = hex(laneFiles.stlink.address);
    p.browseBtn.disabled = flashing;
    p.clearBtn.disabled = flashing;
  }

  // ST-LINK 写入段：.hex 用文件自带地址；.bin 用界面输入的烧录地址
  function stlinkSegments() {
    const e = laneFiles.stlink.entry;
    if (!e) return [];
    if (e.parsed.format === 'hex') {
      return e.parsed.segments.map((s) => ({ address: s.address, data: s.data }));
    }
    const seg = e.parsed.segments?.[0];
    if (!seg) return [];
    return [{ address: laneFiles.stlink.address, data: seg.data }];
  }

  // 每条通道自己的烧录选项（三列各一份勾选框，互不影响）
  function makeOptions(lane) {
    const o = laneOpts[lane];
    const mk = (key, text, title) => {
      const cb = h('input', { type: 'checkbox', checked: o[key] });
      cb.addEventListener('change', () => { o[key] = cb.checked; });
      return h('label', { class: 'check', ...(title ? { title } : {}) }, cb, text);
    };
    const items = [
      mk('erase', '烧录前擦除 FLASH', '先擦除再写入；取消则只写不擦'),
      mk('verify', '校验写入内容'),
      mk('runAfter', '烧录后运行'),
    ];
    if (lane === 'dfu') items.push(mk('fullVerify', '全片校验', '写入后额外做整片校验'));
    return h('div', { class: 'option-list' }, items);
  }

  const rebootBlBtn = h('button', { class: 'btn sm', text: '重启进入 Bootloader' });
  const openBlBtn = h('button', { class: 'btn sm', text: '连接 Bootloader 串口' });
  const closeBlBtn = h('button', { class: 'btn sm ghost', text: '断开' });
  const autoIdCheck = h('input', { type: 'checkbox', checked: true });
  const autoIdLabel = h('label', {
    class: 'check',
    title: '插入设备后自动识别板型并进入 Bootloader；选版本后自动下载烧录',
  }, autoIdCheck, '插入自动识别');
  const blStatus = h('div', { class: 'file-summary', text: 'Bootloader 串口未连接' });

  // ---- 官方固件卡片（PX4 / ArduPilot） ---------------------------------

  const fwState = { channels: [], loaded: false, loading: false, busy: false };
  const apState = {
    boards: [], boardsKey: '', info: null, loading: false,
  };
  let fwFamily = 'px4';
  // 识别到“一个 board_id 对应多个板型”时，别再用默认 Pixhawk6X 覆盖成空
  let apDefaultFill = true;

  const officialBadge = h('span', { class: 'num wide', text: 'PX4' });
  const famSeg = h('div', { class: 'mode-seg' });
  const famButtons = {
    px4: h('button', { class: 'active', text: 'PX4' }),
    ap: h('button', { text: 'ArduPilot' }),
  };
  famSeg.append(famButtons.px4, famButtons.ap);

  const fwChannelSelect = h('select', { class: 'select', style: 'width:190px' },
    h('option', { value: 'stable', text: '稳定版（stable）' }),
    h('option', { value: 'beta', text: 'Beta 测试版（beta）' }),
    h('option', { value: 'master', text: '开发版（master）' }));
  const fwInfo = h('div', { class: 'fw-info hint-line', text: '正在查询 PX4 构建服务器…' });
  const fwRefreshBtn = h('button', { class: 'btn sm', text: '刷新信息' });
  const fwBootCheck = h('input', { type: 'checkbox', checked: true });
  const fwFillBtn = h('button', { class: 'btn sm primary', text: '下载并填入' });
  const fwFlashBtn = h('button', { class: 'btn sm green', text: '下载并烧录' });
  const fwStatus = h('div', { class: 'fw-status', text: '正在连接 PX4 构建服务器…' });
  const fwBar = h('div', { class: 'progress-bar' });
  const fwPct = h('div', { class: 'pct', text: '' });

  const apVehicleSelect = h('select', { class: 'select', style: 'width:150px' },
    h('option', { value: 'Copter', text: '多旋翼（Copter）' }),
    h('option', { value: 'Plane', text: '固定翼（Plane）' }),
    h('option', { value: 'Rover', text: '车/船（Rover）' }),
    h('option', { value: 'Sub', text: '水下（Sub）' }));
  const apChannelSelect = h('select', { class: 'select', style: 'width:150px' },
    h('option', { value: 'stable', text: '稳定版（stable）' }),
    h('option', { value: 'beta', text: 'Beta 测试版（beta）' }),
    h('option', { value: 'latest', text: '最新构建（latest）' }));
  const apBoardInput = h('input', {
    class: 'input', style: 'width:210px', list: 'ap-board-list',
    placeholder: '板型，如 Pixhawk6X',
  });
  const apBoardList = h('datalist', { id: 'ap-board-list' });

  const px4Row = h('div', { class: 'row fw-row' },
    fwChannelSelect,
    h('label', { class: 'check fw-boot-check', title: 'DFU 路径会先写 bootloader 再写应用；串口路径只写应用' },
      fwBootCheck, '同时更新 Bootloader'));
  const apRow = h('div', { class: 'row fw-row hidden' },
    apVehicleSelect, apChannelSelect, apBoardInput, apBoardList);
  const fwActionRow = h('div', { class: 'row fw-row' },
    famSeg,
    h('div', { class: 'spacer' }),
    fwFillBtn, fwFlashBtn);

  const officialCard = h('div', { class: 'card official-card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'fc-title' },
        officialBadge,
        h('h3', { text: '官方固件（在线下载并烧录）' }),
        h('div', { class: 'spacer' }),
        fwRefreshBtn)),
    h('div', { class: 'official-body' },
      fwActionRow,
      px4Row,
      apRow,
      h('div', { class: 'row' }, fwInfo),
      h('div', { class: 'fw-progress' },
        h('div', { class: 'progress-track' }, fwBar),
        fwPct),
      h('div', { class: 'row' }, fwStatus),
    ),
  );

  // ---------------------------------------------------------------------
  // 运行卡片
  // ---------------------------------------------------------------------

  // 三条烧录通道列：每列自带「设备 → 固件 → 选项 → 开始 → 进度」，
  // 用户在哪个通道烧，就在哪个通道下面选固件和选项，不会串。
  // ---------------------------------------------------------------------

  const stlinkDetectBtn = h('button', { class: 'btn sm', text: '检测 ST-LINK' });
  const stlinkStatus = h('div', { class: 'file-summary', text: 'ST-LINK 未检测' });
  const clearLogBtn = h('button', { class: 'btn sm ghost', text: '清空日志' });

  function makeProgress() {
    const pct = h('div', { class: 'pct', text: '0%' });
    const bar = h('div', { class: 'progress-bar' });
    const stage = h('div', { class: 'fp-label', text: '就绪' });
    const wrap = h('div', { class: 'flash-progress' },
      h('div', { class: 'fp-top' }, stage, pct),
      h('div', { class: 'progress-track' }, bar));
    return { wrap, bar, pct, stage };
  }

  // 主通道（DFU / 串口）互斥共用一条烧录流程：进度渲染到发起烧录的那一列
  const laneProgress = { dfu: makeProgress(), serial: makeProgress(), stlink: makeProgress() };
  let progressLane = 'dfu';

  // 每条通道自己的日志框；烧录流程期间 logLane 指向该通道，平时为 null（进系统日志）
  const laneLogNodes = {
    dfu: h('div', { class: 'flash-log lane-log' }),
    serial: h('div', { class: 'flash-log lane-log' }),
    stlink: h('div', { class: 'flash-log lane-log' }),
  };
  let logLane = null;

  const dfuStartBtn = h('button', { class: 'btn green lg', text: '开始烧录' });
  const dfuStopBtn = h('button', { class: 'btn danger', text: '中止', disabled: true });
  const serialStartBtn = h('button', { class: 'btn green lg', text: '开始烧录' });
  const serialStopBtn = h('button', { class: 'btn danger', text: '中止', disabled: true });
  // ST-LINK 是并行通道：独立启停，可与主通道同时烧第二块板
  const stlinkStartBtn = h('button', { class: 'btn green lg', text: '烧录 ST-LINK' });
  const stlinkStopBtn = h('button', { class: 'btn danger', text: '中止', disabled: true });

  // —— V2.0.1 工单预期型号（原则①：选择≠识别；识别结论只来自设备 boardId）——
  const expectedSel = h('select', {
    title: '工单要求的生产型号；设备实际识别结果与它不符、或身份未知/冲突时，烧录会被阻止',
  });
  expectedSel.append(h('option', { value: '', text: '不限定（工程模式）' }));
  for (const p of listProfiles()) {
    expectedSel.append(h('option', { value: p.id, text: `${p.displayName}（${p.profileVersion}）` }));
  }
  expectedSel.addEventListener('change', () => {
    expectedProfileId = expectedSel.value || null;
    log('info', expectedProfileId
      ? `工单预期型号：${listProfiles().find((p) => p.id === expectedProfileId)?.displayName || expectedProfileId}`
      : '已取消工单型号限定（未知/冲突身份仍会阻止烧录）');
  });
  const expectedRow = h('div', { class: 'row' },
    h('label', { text: '预期型号（工单）' }), expectedSel);

  const dfuLaneCard = h('div', { class: 'card flash-card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'fc-title' },
        h('h3', { text: 'USB DFU', title: 'DFU 需 WinUSB 驱动（Zadig）；看不到设备时改用串口 Bootloader' }))),
    h('div', { class: 'card-body' },
      h('div', { class: 'lane-sec lane-dev' },
        h('div', { class: 'lane-sub', text: '设备' }),
        dfuDeviceBox,
        h('div', { class: 'row' }, detectBtn, chooseDfuBtn, h('div', { class: 'spacer' }), dropDfuBtn),
        h('div', { class: 'row' }, h('label', { class: 'check' }, detectCheck, '自动检测')),
        expectedRow,
      ),
      h('div', { class: 'lane-sec lane-fw' },
        h('div', { class: 'lane-sub', text: '固件' }),
        makeBootPicker(),
        makePx4Picker('dfu'),
      ),
      h('div', { class: 'lane-sec lane-opt' },
        h('div', { class: 'lane-sub', text: '烧录选项' }),
        makeOptions('dfu'),
      ),
      h('div', { class: 'row' }, h('div', { class: 'spacer' }), dfuStopBtn, dfuStartBtn),
      laneProgress.dfu.wrap,
      laneLogNodes.dfu,
    ),
  );

  const serialLaneCard = h('div', { class: 'card flash-card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'fc-title' },
        h('h3', { text: '串口 Bootloader', title: '板子进入 Bootloader 后通过串口按 QGC 协议写应用' }))),
    h('div', { class: 'card-body' },
      h('div', { class: 'lane-sec lane-dev' },
        h('div', { class: 'lane-sub', text: '设备' }),
        h('div', { class: 'row' }, rebootBlBtn, openBlBtn, closeBlBtn),
        h('div', { class: 'row' }, autoIdLabel),
        blStatus,
      ),
      h('div', { class: 'lane-sec lane-fw' },
        h('div', { class: 'lane-sub', text: '固件（串口只写应用）' }),
        makePx4Picker('serial'),
      ),
      h('div', { class: 'lane-sec lane-opt' },
        h('div', { class: 'lane-sub', text: '烧录选项' }),
        makeOptions('serial'),
      ),
      h('div', { class: 'row' }, h('div', { class: 'spacer' }), serialStopBtn, serialStartBtn),
      laneProgress.serial.wrap,
      laneLogNodes.serial,
    ),
  );

  const stlinkLaneCard = h('div', { class: 'card flash-card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'fc-title' },
        h('h3', { text: 'ST-LINK (SWD)', title: '用 ST-Link 调试器直接写 Flash，可与其它通道并行烧第二块板' }))),
    h('div', { class: 'card-body' },
      h('div', { class: 'lane-sec lane-dev' },
        h('div', { class: 'lane-sub', text: '设备' }),
        h('div', { class: 'row' }, stlinkDetectBtn),
        stlinkStatus,
      ),
      h('div', { class: 'lane-sec lane-fw' },
        h('div', { class: 'lane-sub', text: '固件（仅 .bin / .hex，单文件）' }),
        makeStlinkPicker(),
      ),
      h('div', { class: 'lane-sec lane-opt' },
        h('div', { class: 'lane-sub', text: '烧录选项' }),
        makeOptions('stlink'),
      ),
      h('div', { class: 'row' }, h('div', { class: 'spacer' }), stlinkStopBtn, stlinkStartBtn),
      laneProgress.stlink.wrap,
      laneLogNodes.stlink,
    ),
  );

  const logNode = h('div', { class: 'flash-log' });
  const planLine = h('div', { class: 'hint-line', style: 'margin-top:7px' });

  function buildLogCard() {
    return h('div', { class: 'card flash-run' },
      h('div', { class: 'flash-run-head' },
        h('div', { class: 'fc-title' },
          h('h3', { text: '系统日志', title: '启动、设备检测、固件下载等；烧录过程日志在各通道自己的日志框里' })),
        h('div', { class: 'spacer' }),
        clearLogBtn),
      planLine,
      logNode);
  }

  // ---------------------------------------------------------------------
  // 日志 / 进度
  // ---------------------------------------------------------------------

  function log(level, message, lane = logLane) {
    const cls = level === 'ok' ? 'l-ok' : level === 'warn' ? 'l-warn' : level === 'err' ? 'l-err' : level === 'debug' ? 'l-dim' : 'l-info';
    const t = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const line = h('div', { class: cls, text: `[${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}] ${message}` });
    // 烧录流程期间写进对应通道的日志框；平时写系统日志
    const node = (lane && laneLogNodes[lane]) || logNode;
    node.append(line);
    if (node === logNode) {
      logLines++;
      while (logNode.childElementCount > 500) logNode.firstChild.remove();
    } else {
      while (node.childElementCount > 200) node.firstChild.remove();
    }
    node.scrollTop = node.scrollHeight;
  }

  function renderProgress(pr, pct, label) {
    const v = Math.max(0, Math.min(100, Math.round(pct)));
    pr.bar.style.width = `${v}%`;
    pr.pct.textContent = `${v}%`;
    if (label) pr.stage.textContent = label;
  }

  function setProgress(written, total, label) {
    const pct = total > 0 ? Math.min(100, Math.round((written / total) * 100)) : 0;
    renderProgress(laneProgress[progressLane], pct, label);
  }

  function setStage(text) {
    laneProgress[progressLane].stage.textContent = text;
  }

  function setProgressState(state) {
    const wrap = laneProgress[progressLane].wrap;
    wrap.classList.toggle('done', state === 'done');
    wrap.classList.toggle('failed', state === 'failed');
  }

  function setFlashing(on) {
    flashing = on;
    window.__flashBusy = on;
    dfuStartBtn.disabled = on;
    serialStartBtn.disabled = on;
    dfuStopBtn.disabled = !on;
    serialStopBtn.disabled = !on;
    dfuStartBtn.textContent = on ? '烧录中…' : '开始烧录';
    serialStartBtn.textContent = on ? '烧录中…' : '开始烧录';
    rebootBlBtn.disabled = on;
    openBlBtn.disabled = on;
    closeBlBtn.disabled = on;
    chooseDfuBtn.disabled = on;
    detectBtn.disabled = on;
    refreshFileUi();
    syncFwButtons();
  }

  // ---------------------------------------------------------------------
  // 固件文件
  // ---------------------------------------------------------------------

  /**
   * 规范成带绝对地址的写入段。
   * .px4 只有整块 image；HEX/DFU/BIN 用解析出的段。若 HEX 没有 flash 基址
   * （地址从 0x0000 开始），按卡片上的起始地址整体重定位。
   */
  function normalizeFirmwareSegments(parsed, baseAddress) {
    let segs = parsed.image
      ? [{ address: baseAddress, data: parsed.image }]
      : parsed.segments.map((s) => ({ address: s.address ?? baseAddress, data: s.data }));
    segs = segs.filter((s) => s.data && s.data.length);
    if (!segs.length) return [];
    const min = Math.min(...segs.map((s) => s.address));
    if (min < 0x08000000) {
      const delta = baseAddress - min;
      segs = segs.map((s) => ({ ...s, address: s.address + delta }));
    }
    return segs.sort((a, b) => a.address - b.address);
  }

  /** 解析并安装固件到对应的卡片（本地文件与在线下载共用）。 */
  async function installFirmwareEntry(kind, file, lane = null) {
    let parsed;
    try {
      parsed = await parseFirmware(file);
    } catch (err) {
      throw new Error(`固件解析失败：${err.message || err}`);
    }
    if (kind === 'boot') {
      const segs = normalizeFirmwareSegments(parsed, bootAddress);
      const bytes = segs.reduce((n, s) => n + s.data.length, 0);
      if (!bytes) {
        throw new Error('bootloader 文件没有可写入的镜像');
      }
      if (bytes > 0x20000) {
        throw new Error(`这个文件有 ${fmtBytes(bytes)}，超过 bootloader 区 128 KB；`
          + '看起来是应用固件，请放到串口通道的「固件」里');
      }
      const first = segs[0].address;
      const lastSeg = segs[segs.length - 1];
      const end = lastSeg.address + lastSeg.data.length;
      if (first < bootAddress || end > bootAddress + 0x20000) {
        throw new Error(`bootloader 数据地址 ${hex(first)}–${hex(end)} 超出 `
          + `${hex(bootAddress)}–${hex(bootAddress + 0x1ffff)}；请确认选的是 bootloader 专用文件、起始地址正确`);
      }
      bootFile = { ...file, parsed, segments: segs };
      refreshBootUi();
      log('info', `已载入 bootloader：${file.name}（${fmtBytes(file.size)}，${segs.length} 段 / ${fmtBytes(bytes)}）`);
    } else {
      px4File = { ...file, parsed };
      if (lane) {
        laneFiles[lane].app = px4File;      // 手动选择：只放进点选的那一列
      } else {
        // 官方固件下载 / 引导流程：两条通道各放一份，哪条都能烧
        laneFiles.dfu.app = px4File;
        laneFiles.serial.app = px4File;
      }
      refreshPx4Ui();
      const fam = parsed.format === 'apj' ? 'ArduPilot' : 'PX4';
      log('info', `已载入 ${fam} 固件：${file.name}（${fmtBytes(file.size)}）`);
    }
    updatePlan();
    lastFirmwareChangeAt = Date.now();
    return kind === 'boot' ? bootFile : px4File;
  }

  async function pickFirmware(kind, lane = null) {
    try {
      const title = kind === 'boot' ? '选择 Bootloader 固件' : '选择应用固件（PX4 .px4 / ArduPilot .apj）';
      const path = await window.native.pickFile({ title, filters: DFU_FILTERS });
      if (!path) return;
      const file = await window.native.readFile(path);
      await installFirmwareEntry(kind, file, lane);
    } catch (err) {
      toast(err.message || String(err), 'err', 5200);
      log('err', err.message || String(err));
    }
  }

  function renderFileSummary(node, entry, kind) {
    clear(node);
    node.classList.add('ok');
    const lines = summarizeFirmware(entry.parsed).lines.filter(Boolean);
    const head = h('div', { text: `${entry.name} · ${fmtBytes(entry.size)}` });
    const sub = h('div', { text: lines.join(' · ') });
    const hash = h('div', { text: `SHA256 ${entry.sha256.slice(0, 20)}… · ${entry.path}` });
    node.append(head, sub, hash);
    const fmt = entry.parsed.format;
    if (kind === 'px4' && (fmt === 'px4' || fmt === 'apj')) {
      const bid = entry.parsed.meta?.board_id;
      if (bid !== undefined) {
        node.append(h('div', { text: `board_id=${bid}` }));
      }
    }
  }

  function clearFile(kind, lane = null) {
    if (flashing) return;
    if (kind === 'boot') {
      bootFile = null;
      refreshBootUi();
    } else {
      if (lane) laneFiles[lane].app = null;
      else { laneFiles.dfu.app = null; laneFiles.serial.app = null; }
      px4File = laneFiles.dfu.app || laneFiles.serial.app || null;
      refreshPx4Ui();
    }
    updatePlan();
    lastFirmwareChangeAt = Date.now();
  }

  // ---------------------------------------------------------------------
  // DFU 设备
  // ---------------------------------------------------------------------

  function dfuIdText() {
    const key = String(dfuInfo?.serial || '') + '#' + String(dfuInfo?.vidPid || '');
    if (!dfuProbe.text || dfuProbe.key !== key) return 'CLI 身份：检测中…';
    return `CLI 身份：${dfuProbe.text}`;
  }

  // 只读地问一次 CubeProgrammer：它眼中的设备是什么。
  // 降级态的 H7 ROM DFU（上一次擦除被中断）能枚举、WebUSB 也看得到 SN，
  // 但 Product ID / SN 字符串读不出、Device ID unknown —— 这种设备一擦除就卡死。
  async function maybeProbeDfuIdentity() {
    if (!window.native.probeDfuDevices || !dfuDevice || !dfuInfo) return;
    const key = String(dfuInfo.serial || '') + '#' + String(dfuInfo.vidPid || '');
    if (dfuProbe.busy) return;
    // 探测失败（尤其是 CLI 卡死）后拉长间隔，别把 CLI 一遍遍堆成僵尸进程
    const ttl = dfuProbe.ok === false ? 60000 : 12000;
    if (dfuProbe.key === key && Date.now() - dfuProbe.at < ttl) return;
    dfuProbe = { ...dfuProbe, key, at: Date.now(), busy: true };
    let text = '';
    let level = 'info';
    try {
      const r = await window.native.probeDfuDevices();
      const list = r?.ok ? (r.devices || []) : [];
      const sn = String(dfuInfo.serial || '').trim();
      let mine = sn ? list.find((d) => String(d.serial || '').trim() === sn) : null;
      // 降级态恰恰是 CLI 读不出 SN：只有一台时仍然认它，后面会按 degraded 报出来
      if (!mine && list.length === 1) mine = list[0];
      if (!r?.ok) {
        text = `读不出（${r?.error || 'CLI 未返回'}）`;
        level = 'warn';
      } else if (!mine) {
        text = list.length
          ? `CLI 看到 ${list.length} 台 DFU，和界面选中的不一致`
          : 'CLI 没看到这台设备（可能被其他程序占用）';
        level = 'warn';
      } else if (mine.degraded) {
        text = '降级（Product ID / SN 为空）——必须先断电重上电，否则擦除必卡死';
        level = 'danger';
      } else if (mine.idUnknown && dfuInfo.vidPid === '0483:df11') {
        text = `Device ID 读不出（fw ${mine.fwVersion || '?'}）——降级态，先断电重上电`;
        level = 'danger';
      } else {
        text = `${mine.productId} · Device ID ${mine.deviceId}`;
      }
    } catch (err) {
      text = `探测失败（${err.message || err}）`;
      level = 'warn';
    }
    dfuProbe = { key, at: Date.now(), busy: false, text, level, ok: level === 'info' };
    if (dfuDevice) renderDfu();
  }

  function renderDfu() {
    clear(dfuDeviceBox);
    dfuDeviceBox.classList.toggle('connected', !!dfuDevice);
    if (dfuDevice && dfuInfo) {
      dfuDeviceBox.append(
        h('div', { class: 'db-top' },
          h('span', { class: `status-pill ${dfuInfo.trusted ? 'pass' : 'warn'}`, text: dfuInfo.trusted ? 'DFU' : '未知厂商' }),
          h('b', { text: dfuInfo.name || 'DFU 设备' })),
        h('div', { class: 'db-line', text: `VID:PID ${dfuInfo.vidPid}` }),
        h('div', { class: 'db-line', text: `SN ${dfuInfo.serial || '（无）'}` }),
        h('div', { class: 'db-line', text: '接口 class 0xFE · DFU 已授权' }),
      );
      // CubeProgrammer 自己看到的身份（只读 -l usb）：Product ID / SN / Device ID。
      // 降级态的 ROM DFU 在 WebUSB 里看起来一切正常（SN 还在设备节点属性里），
      // 只有 CLI 能看出它已经不应答类请求，所以这里必须显示 CLI 的视角。
      const idLine = h('div', { class: 'db-line', text: dfuIdText() });
      if (dfuProbe.level === 'warn') idLine.style.color = 'var(--amber)';
      if (dfuProbe.level === 'danger') idLine.style.color = 'var(--red)';
      dfuDeviceBox.append(idLine);
      maybeProbeDfuIdentity();
      if (!dfuInfo.trusted) {
        dfuDeviceBox.append(h('div', { class: 'flash-note danger', style: 'margin-top:8px' },
          '这不是已知的 PX4/STM32 厂商（0x0483 / 0x26ac / 0x3185）。'
          + '自动模式不会选中它；若仍要烧录，请确认它就是待烧的飞控 bootloader。'));
      }
    } else if (!hasWebUsb()) {
      dfuDeviceBox.append(h('div', { class: 'device-empty', text: '当前环境不支持 WebUSB' }));
    } else if (multiDfuList.length > 1) {
      // 多块 STM32 同时在 DFU：必须点名，否则 CLI 选一块、DETACH 发另一块。
      dfuDeviceBox.append(
        h('div', { class: 'device-empty', style: 'color:var(--amber)', text: `检测到 ${multiDfuList.length} 个 DFU 设备，请指定要烧录的一块` }),
        ...multiDfuList.map((d) => {
          const info = describeUsb(d);
          const sn = String(d.serialNumber || '').trim();
          const b = h('button', { class: 'btn sm', style: 'margin:4px 6px 0 0',
            text: `${info.vidPid} · sn=${sn || '（无 SN）'}` });
          b.addEventListener('click', () => {
            pinnedSn = sn;
            log('info', `已指定 DFU 设备：${info.vidPid} sn=${sn || '（无 SN）'}`);
            detectDfu();
          });
          return b;
        }),
        h('div', { class: 'flash-note', style: 'margin-top:8px' },
          '多块同时在线时，写入只认这里指定的序列号。'),
      );
    } else {
      dfuDeviceBox.append(
        Date.now() - dfuEnumTimeoutAt < 10000
          ? h('div', { class: 'device-empty', style: 'color:var(--red)',
            text: 'DFU 设备无响应，请断电后重新上电' })
          : h('div', { class: 'device-empty', text: '未发现已授权的 DFU 设备' }),
        otherDfu.length
          ? h('div', { class: 'hint-line', style: 'text-align:center;color:var(--amber)',
            text: `另有 ${otherDfu.length} 个非 PX4/STM32 的 DFU 设备（${otherDfu.map((d) => describeUsb(d).vidPid).join('、')}），自动模式已忽略` })
          : h('div', { class: 'hint-line', style: 'text-align:center',
            text: '飞控进入 bootloader 后点「检测 / 刷新」或「选择 DFU 设备」' }),
      );
    }
    updatePlan();
  }

  async function detectDfu({ prompt = false } = {}) {
    if (!hasWebUsb()) { renderDfu(); return; }
    // P2-06：世代归属 + 作废守卫——本次调用有自己的世代号；任何 await 之后，
    // 若已有更新的检测发起（世代前进）或视图已关闭（active=false），
    // 本次结果一律作废：不写状态、不渲染、不触发自动烧录。
    const gen = detectGuard.begin();
    try {
      let devices = await getGrantedDfuDevices();
      if (gen !== detectGuard.generation() || !active) return;
      lastDetectErr = { msg: '', at: 0 };
      dfuEnumTimeoutAt = 0;
      if (!devices.length && prompt) {
        try {
          const dev = await requestDfuDevice();
          if (dev) devices = [dev];
        } catch (err) {
          if (err?.name !== 'NotFoundError') log('warn', `选择 USB 设备失败：${err.message || err}`);
        }
        if (gen !== detectGuard.generation() || !active) return;
      }
      // 已知厂商优先；自动轮询只接受已知厂商，避免把固件写进键盘/摄像头等 DFU 设备
      devices.sort((a, b) => Number(isTrustedDfuVendor(b)) - Number(isTrustedDfuVendor(a)));
      const trusted = devices.filter(isTrustedDfuVendor);
      otherDfu = devices.filter((d) => !isTrustedDfuVendor(d));
      // 现场可能同时挂着多块 STM32（都枚举成 0483:DF11）。这时绝不能"挑第一个"：
      // CubeProgrammer 写的是它自己挑的那块，DETACH 又可能发给另一块，
      // 表现就是「bootloader 烧完不启动」。必须由操作员按序列号指定。
      multiDfuList = trusted.length > 1 ? trusted : [];
      let pinned = null;
      if (trusted.length > 1) {
        const sig = trusted.map((d) => describeUsb(d).vidPid + '#' + (d.serialNumber || '无SN')).join('、');
        if (pinnedSn) pinned = trusted.find((d) => String(d.serialNumber || '').trim() === pinnedSn) || null;
        if (!pinned) {
          if (multiDfuSig !== sig) {
            multiDfuSig = sig;
            log('warn', `检测到 ${trusted.length} 个 DFU 设备（${sig}），请指定序列号`);
          }
          dfuDevice = null;
          dfuInfo = null;
          autoFlashArmed = false;
          renderDfu();
          return;
        }
      }
      multiDfuSig = '';
      const chosen = pinned || trusted[0] || (prompt ? devices[0] : null);
      if (chosen) {
        const changed = dfuDevice !== chosen;
        dfuDevice = chosen;
        dfuInfo = describeUsb(dfuDevice);
        if (changed) {
          log(dfuInfo.trusted ? 'ok' : 'warn',
            `发现 DFU 设备：${dfuInfo.vidPid}${dfuInfo.trusted ? '' : '（厂商未知）'}`);
          // 新设备（或重新插入）才武装自动烧录；冷却期内出现的不自动写。
          autoFlashArmed = !autoFlashDismissed && dfuInfo.trusted && Date.now() >= autoFlashCooldownUntil;
          if (dfuInfo.trusted && Date.now() < autoFlashCooldownUntil) {
            // 刚写完就又以 ROM DFU 身份出现：芯片复位时 BOOT0 仍为高，会直接回到 DFU。
            log('warn', '又看到 DFU：BOOT 键可能仍按着，松开后拔插 USB');
          }
        }
      } else {
        if (dfuDevice) log('warn', 'DFU 设备已不在位（可能已跳转运行）');
        dfuDevice = null;
        dfuInfo = null;
        autoFlashArmed = false;
        autoFlashDismissed = false;
        pinnedSn = '';
        multiDfuList = [];
      }
    } catch (err) {
      // 失败结果同样受世代/窗口守卫：旧调用的失败不得覆盖新轮询的状态（T04）
      if (gen !== detectGuard.generation() || !active) return;
      const msg = String(err?.message || err);
      dfuDevice = null;
      dfuInfo = null;
      autoFlashArmed = false;
      if (/枚举设备超时/.test(msg)) dfuEnumTimeoutAt = Date.now();
      if (msg !== lastDetectErr.msg || Date.now() - lastDetectErr.at > 30000) {
        lastDetectErr = { msg, at: Date.now() };
        log('warn', `DFU 检测失败：${msg}`);
        if (/枚举设备超时/.test(msg)) {
          log('err', 'DFU 设备无响应，请断电后重新上电');
        }
      }
    } finally {
      detectGuard.release(gen);   // 仅当前世代释放 busy；旧调用的释放被忽略
    }
    if (gen !== detectGuard.generation() || !active) return;   // render 前终查
    renderDfu();
    if (autoFlashArmed && dfuDevice) maybeAutoFlash();
  }

  function maybeAutoFlash() {
    if (!autoFlashArmed) return;
    if (mode !== 'auto' || flashing || fwState.busy) return;
    if (!dfuDevice || !dfuInfo?.trusted) return;
    if (!bootFile && !px4File) return; // 等固件选好；每 2.5 s 轮询会再检查
    if (appFormat() === 'apj') return;  // .apj 只能串口上传，不在 DFU 侧自动开烧
    // 刚选完文件先等 4 s，给操作员留出再选另一个文件（boot + 应用）的时间。
    if (Date.now() - lastFirmwareChangeAt < 4000) return;
    // V2.0.1 身份门禁（验收 12）：未知/冲突身份不得进入自动烧录流程。
    // 入口只做芯片级校验（ROM DFU 无法定型号），识别与工单对照在 bootloader 阶段完成。
    const gate = evaluateFlashGate({
      stage: 'dfu-rom', expectedProfileId, observed: { vidPid: dfuInfo?.vidPid },
    });
    if (!gate.allow) {
      autoFlashArmed = false;
      log('err', `自动烧录已阻止：${gate.message}`);
      toast(gate.message, 'err', 6000);
      return;
    }
    autoFlashArmed = false;
    log('info', '自动烧录开始');
    toast('自动烧录已开始', 'info', 2600);
    startFlash({ auto: true });
  }

  detectCheck.addEventListener('change', () => {
    autoDetect = detectCheck.checked;
    scheduleDetect();
  });
  detectBtn.addEventListener('click', () => detectDfu({ prompt: true }));
  chooseDfuBtn.addEventListener('click', () => detectDfu({ prompt: true }));
  dropDfuBtn.addEventListener('click', () => {
    dfuDevice = null; dfuInfo = null;
    pinnedSn = '';
    autoFlashArmed = false;
    autoFlashDismissed = true;
    log('info', '已取消 DFU 设备选择（本次插入不再自动烧录）');
    renderDfu();
  });

  function scheduleDetect() {
    if (detectTimer) { clearInterval(detectTimer); detectTimer = null; }
    if (active && autoDetect) {
      // in-flight 守卫（P2-06）：上一次检测未结束时跳过本轮 tick，不叠加并发枚举
      detectTimer = setInterval(() => {
        if (active && autoDetect && !flashing && detectGuard.canPoll()) detectDfu();
      }, 2500);
    }
  }

  // ---------------------------------------------------------------------
  // Bootloader 串口
  // ---------------------------------------------------------------------

  function renderBlStatus() {
    clear(blStatus);
    const open = !!blLink?.isOpen;
    blStatus.classList.toggle('ok', open && !blWarn);
    if (open && blWarn) {
      blStatus.textContent = blWarn;
    } else if (open) {
      const tag = idState.info?.label ? ` · ${idState.info.label}` : '';
      blStatus.textContent = `已连接 ${blPortLabel || '串口'} @ 115200${tag}`;
    } else {
      blStatus.textContent = 'Bootloader 串口未连接';
    }
    updatePlan();
  }

  async function connectBootloaderSerial() {
    if (blLink?.isOpen) { toast('Bootloader 串口已连接', 'info'); return; }
    if (ctx.connected) {
      toast('请先断开飞控的 MAVLink 连接，再连接 Bootloader 串口', 'warn');
      return;
    }
    if (!navigator.serial) { toast('当前环境不支持 Web Serial', 'err'); return; }
    try {
      const port = await navigator.serial.requestPort();
      if (!port) return;
      blPortLabel = describePort(port);
      const link = new SerialLink((level, msg) => log(level === 'info' ? 'debug' : level, msg));
      await link.open(port, 115200);
      blLink = link;
      blWarn = '';
      log('ok', `Bootloader 串口已打开：${blPortLabel} @ 115200`);
      renderBlStatus();
      // 手动连接也读一次身份：成功才提示可烧录，失败当场说清楚，
      // 不再后台静默跑（否则识别未结束就点烧录，两个实例会互相抢应答）。
      try {
        await identifyAdoptedLink(port);
        toast('Bootloader 串口已连接', 'ok');
      } catch (err) {
        blWarn = '串口已打开，但无 bootloader 应答';
        renderBlStatus();
        log('warn', `bootloader 无应答（${err.message || err}）：板子可能仍在运行固件，`
          + '请点「重启进入 Bootloader」后重连');
        toast('无 bootloader 应答：请先让板子进入 Bootloader', 'warn', 5200);
      }
    } catch (err) {
      log('err', `打开 Bootloader 串口失败：${err.message || err}`);
      toast(`打开失败：${err.message || err}`, 'err', 5200);
    }
  }

  /**
   * 统一串口清理入口（P2-04）：
   *  - 幂等：无连接重复调用零副作用；
   *  - 身份校验：expectedLink 与当前 blLink 不符 = 旧任务迟到清理，不碰新连接；
   *  - 只有 close 真正成功才摘槽 blLink（失败保留真实 isOpen 状态，不伪报关闭）；
   *  - close 失败向上抛，由调用方决定附加还是结算（原始烧录错误优先，见调用点）。
   */
  async function closeBootloaderSerial(expectedLink = null) {
    const link = expectedLink || blLink;
    if (!link) { renderBlStatus(); return; }
    if (expectedLink && blLink !== expectedLink) {
      // 旧任务迟到事件：blLink 已是新任务的连接，不得释放新任务资源（T08）
      return;
    }
    try {
      await link.close();          // 失败会 throw（SerialLink.close 不伪报）
    } catch (err) {
      log('err', `Bootloader 串口关闭失败：${err.message || err}（连接状态以实际为准）`);
      renderBlStatus();
      throw err;
    }
    if (blLink === link) blLink = null;   // 成功且仍是同一连接才摘槽（防期间被替换）
    log('info', 'Bootloader 串口已关闭');
    renderBlStatus();
  }

  // ---------------------------------------------------------------------
  // 自动等待 / 授权 bootloader 串口
  // ---------------------------------------------------------------------

  function portKey(port) {
    const i = port?.getInfo?.() || {};
    return `${i.usbVendorId ?? ''}:${i.usbProductId ?? ''}:${port?.portId ?? ''}`;
  }

  async function listSerialPorts() {
    if (!navigator.serial?.getPorts) return [];
    try { return await navigator.serial.getPorts(); } catch (_) { return []; }
  }

  /** 通过主进程以“用户手势”触发 Web Serial 授权；主进程会自动选中 PX4 端口。 */
  async function grantSerialAccess() {
    if (!window.native?.requestSerialPort) return false;
    try {
      const r = await window.native.requestSerialPort();
      log('debug', `串口授权请求：${r?.result || (r?.ok ? 'ok' : '失败')}`);
      return Boolean(r?.ok);
    } catch (err) {
      log('warn', `串口授权请求失败：${err.message || err}`);
      return false;
    }
  }

  /**
   * bootloader 跳转运行后，等待它重新枚举为串口。
   * PX4 bootloader 与应用的 USB VID/PID 相同（3185:0035），portId 也可能沿用旧值，
   * 所以不能只看“新端口”，要用 GET_SYNC 逐个探测确认。
   */
  async function probeBootloaderLink(port) {
    let link = null;
    try {
      link = new SerialLink(() => {});
      await link.open(port, 115200);
      const bl = new Px4Bootloader(link, () => {});
      bl.start();
      try { await bl.sync(1); } finally { bl.stop(); }
      return link;
    } catch (_) {
      try { await link?.close(); } catch (_) { /* noop */ }
      return null;
    }
  }

  // ---------------------------------------------------------------------
  // 插入设备 → 识别硬件 → 选版本（对标 QGC）
  // ---------------------------------------------------------------------

  const AP_BUILD_SUFFIX = /-(bdshot|SimOnHardWare)$/i;

  /** board_id → 该机型下的板型目录；-bdshot 等变体去重，常用名排前面。 */
  function apBoardCandidates(boardId, vehicle) {
    const map = (AP_BOARD_MAP && AP_BOARD_MAP[vehicle]) || {};
    const picked = new Map();
    for (const dir of Object.keys(map)) {
      if (map[dir] !== Number(boardId)) continue;
      const base = dir.replace(AP_BUILD_SUFFIX, '');
      if (!picked.has(base) || dir === base) picked.set(base, dir);
    }
    const generic = (n) => (/^(fmuv|px4|apm)/i.test(n) ? 1 : 0);
    return [...picked.entries()]
      .map(([base, dir]) => ({ base, dir }))
      .sort((a, b) => generic(a.base) - generic(b.base)
        || a.base.length - b.base.length
        || a.base.localeCompare(b.base));
  }

  function apVehicleFor(boardId) {
    return ['Copter', 'Plane', 'Rover', 'Sub']
      .find((v) => apBoardCandidates(boardId, v).length) || '';
  }

  /** 候选板型置顶，其余保持官方目录顺序。 */
  function prioritizeBoardList(cands) {
    const names = cands.map((c) => c.dir);
    const all = Array.isArray(apState.boards) ? apState.boards : [];
    clear(apBoardList);
    for (const n of [...names, ...all.filter((x) => !names.includes(x))]) {
      apBoardList.append(h('option', { value: n }));
    }
  }

  /** 打开端口并读身份；成功时返回仍开着的 link，失败时自己关掉。 */
  async function probeBootloader(port) {
    let link = null;
    try {
      link = new SerialLink(() => {});
      await link.open(port, 115200);
      const bl = new Px4Bootloader(link, () => {});
      bl.start();
      let info;
      try {
        await bl.sync(2);
        info = await bl.getDevice();
      } finally {
        bl.stop();
      }
      return { link, info };
    } catch (_) {
      try { await link?.close(); } catch (_) { /* noop */ }
      return null;
    }
  }

  /**
   * 设备已经在跑固件（不是 bootloader）：用 MAVLink 让它重启进 bootloader，
   * 再等它重新枚举成串口。这一步就是 QGC 插入设备后自动做的。
   * 每个端口只试一次，避免反复给同一块板发重启命令。
   */
  async function rebootIntoBootloader(port) {
    const key = portKey(port);
    if (idState.rebootTried.has(key)) return false;
    idState.rebootTried.add(key);
    const vid = Number(port.getInfo?.().usbVendorId) || 0;
    let link = null;
    try {
      log('info', `检测到运行中的飞控 ${describePort(port)}，发送重启到 Bootloader`);
      setFwStatus('正在让飞控重启进 Bootloader…');
      link = new PixhawkLink(new SerialLink(() => {}), () => {});
      await link.open(port, 115200, { heartbeatTimeout: 4000 });
      // 板子收到命令就复位，ACK 常常来不及发出；等不到不算失败。
      await link.reboot({ bootloader: true, timeout: 1200 }).catch(() => {});
      try { link.detach(); } catch (_) { /* noop */ }
      try { await link.link.close(); } catch (_) { /* noop */ }
      link = null;
      await sleep(800);
      setFwStatus('等待 Bootloader 串口…');
      const found = await waitBootloaderLink(new Set(), 15000, vid);
      if (!found) {
        log('warn', `${describePort(port)} 重启后没等到 Bootloader 串口`);
        setFwStatus('没等到 Bootloader 串口，请拔插一次设备', 'warn');
        return false;
      }
      idState.probed.set(portKey(found.port), { at: Date.now(), fails: 0, done: true });
      adoptBootloaderLink(found.link, found.port);
      await identifyAdoptedLink(found.port);
      return true;
    } catch (err) {
      log('debug', `${describePort(port)} 没有 MAVLink 心跳，不是运行中的飞控（${err.message || err}）`);
      try { link?.detach(); } catch (_) { /* noop */ }
      try { await link?.link?.close(); } catch (_) { /* noop */ }
      return false;
    }
  }

  /**
   * 读一次设备身份（GET_SYNC + GET_DEVICE）。同一串口同一时间只允许一个
   * Px4Bootloader 实例：识别还在后台跑时就烧录，两个实例会互相吃掉应答字节，
   * 识别结束时 stop() 还会把串口切回 MAVLink 模式，烧录就报「无法同步」。
   * 所以这里把任务登记下来，烧录前必须先等它结束。
   */
  async function identifyAdoptedLink(port) {
    if (!blLink?.isOpen) return;
    const run = (async () => {
      const bl = new Px4Bootloader(blLink, () => {});
      bl.start();
      let info;
      try {
        await bl.sync(2);
        info = await bl.getDevice();
      } finally { bl.stop(); }
      blWarn = '';
      await applyDeviceInfo(port, info);
    })();
    blIdentifyTask = run;
    try {
      await run;
    } finally {
      if (blIdentifyTask === run) blIdentifyTask = null;
    }
  }

  async function applyDeviceInfo(port, info) {
    const vid = Number(port.getInfo?.().usbVendorId) || 0;
    const isAp = vid === 0x1209;
    const boardId = Number(info.boardId);
    let vehicle = apVehicleSelect.value;
    let cands = apBoardCandidates(boardId, vehicle);
    let vehicleChanged = false;
    if (!cands.length && isAp) {
      const alt = apVehicleFor(boardId);
      if (alt) {
        vehicle = alt;
        vehicleChanged = apVehicleSelect.value !== alt;
        apVehicleSelect.value = alt;
        cands = apBoardCandidates(boardId, alt);
      }
    }
    idState.key = portKey(port);
    idState.info = {
      boardId,
      vid,
      family: isAp ? 'ap' : 'px4',
      // PX4 的 board_id 不按 ArduPilot 的板型名去认（两家编号只有一部分重合）
      label: isAp
        ? (cands.length === 1 ? `${cands[0].base}（board_id ${boardId}）` : `board_id ${boardId}`)
        : `PX4 · board_id ${boardId}`,
    };
    renderBlStatus();
    log('ok', `识别到${isAp ? 'ArduPilot' : 'PX4'} board_id ${boardId}`
      + (isAp && cands.length === 1 ? `，板型 ${cands[0].base}` : ''));

    if (!isAp) {
      if (fwFamily !== 'px4') await setFwFamily('px4');
      const auto = blLink?.isOpen ? '，选版本后自动下载烧录' : '';
      setFwStatus(`已识别 PX4 · board_id ${boardId}${auto}`, 'ok');
      toast(`已识别 PX4（board_id ${boardId}）`, 'ok', 3600);
      return;
    }

    apBoardInput.value = cands.length === 1 ? cands[0].dir : '';
    if (vehicleChanged) apState.boardsKey = '';   // 机型变了要重新取列表
    const prevFill = apDefaultFill;
    apDefaultFill = cands.length === 1;
    try {
      await setFwFamily('ap');
    } finally {
      apDefaultFill = prevFill;
    }
    prioritizeBoardList(cands);
    if (cands.length === 1) {
      setFwStatus(`已识别 ${cands[0].base}（board_id ${boardId}），选版本后下载烧录`, 'ok');
      toast(`已识别 ${cands[0].base}`, 'ok', 3600);
    } else if (cands.length > 1) {
      const names = cands.slice(0, 4).map((c) => c.base).join(' / ');
      setFwStatus(`board_id ${boardId} 对应 ${cands.length} 个板型：${names}${cands.length > 4 ? ' 等' : ''}，请选择`, 'warn');
      toast('这个 board_id 被多个板型共用，请在板型下拉里选具体型号', 'warn', 6500);
    } else {
      setFwStatus(`已识别 bootloader（board_id ${boardId}），ArduPilot 没有对应板型`, 'warn');
    }
  }

  /** 端口是否值得再探测：没试过，或失败次数不多且已过重试间隔。 */
  function needsProbe(port) {
    const rec = idState.probed.get(portKey(port));
    if (!rec) return true;
    if (rec.done) return false;
    return (rec.fails || 0) < 3 && Date.now() - rec.at > 5000;
  }

  /** 只探测明确是 bootloader 的 USB ID，避免打开正在跑固件的飞控串口。 */
  function looksBootloaderPort(port) {
    const i = port?.getInfo?.() || {};
    const vid = i.usbVendorId;
    const pid = i.usbProductId;
    if (vid === undefined || pid === undefined) return false;
    const id = `${vid.toString(16)}:${pid.toString(16)}`;
    return id === '1209:5741' || id === '3162:4b';
  }

  /** 面板打开后 2 s 内先录一遍现有串口当基线，之后新插入的才识别。 */
  function startBaseline() {
    idState.baseline = new Set();
    idState.baselineReady = false;
    const t0 = Date.now();
    const tick = async () => {
      for (const p of await listSerialPorts()) idState.baseline.add(portKey(p));
      if (Date.now() - t0 < 2200 && active) setTimeout(tick, 400);
      else idState.baselineReady = true;
    };
    tick();
  }

  /**
   * allowReboot：这次是“设备插入”触发的。bootloader 不答应就认为板子在跑固件，
   * 用 MAVLink 让它重启进 bootloader（QGC 的做法）。轮询时不开这个开关，
   * 免得反复打搅正常运行中的飞控。
   */
  async function detectSerialDevice({ allowReboot = false } = {}) {
    if (!autoIdentify || flashing || blLink?.isOpen || idState.busy || ctx.connected) return;
    if (!idState.baselineReady || !navigator.serial?.getPorts) return;
    let ports = [];
    try { ports = await navigator.serial.getPorts(); } catch (_) { return; }
    ports = ports.filter((p) => !p.getInfo?.().bluetoothServiceClassId);
    const keys = new Set(ports.map(portKey));
    for (const k of [...idState.probed.keys()]) {
      if (!keys.has(k)) idState.probed.delete(k);
    }
    // 拔掉后再插回来要允许再试一次（重启命令只对“这一次插入”发一次）
    for (const k of [...idState.rebootTried]) {
      if (!keys.has(k)) idState.rebootTried.delete(k);
    }
    for (const k of [...idState.hot]) {
      if (!keys.has(k)) idState.hot.delete(k);
    }
    // 拔掉了：身份和识别记录一起作废，插回来重新认
    if (idState.key && !keys.has(idState.key)) {
      idState.key = '';
      idState.info = null;
      if (!blLink?.isOpen) renderBlStatus();
    }
    // hot：本次插入事件点名过的端口；面板刚打开那 2 s 里插入也算，不受基线影响
    const fresh = ports.filter((p) => (idState.hot.has(portKey(p)) || !idState.baseline.has(portKey(p)))
      && (looksBootloaderPort(p) || (allowReboot && looksPixhawkPort(p)))
      && needsProbe(p));
    if (!fresh.length) return;

    idState.busy = true;
    try {
      for (const port of fresh) {
        const key = portKey(port);
        const found = await probeBootloader(port);
        if (!found) {
          const prev = idState.probed.get(key) || { fails: 0 };
          const fails = (prev.fails || 0) + 1;
          idState.probed.set(key, { at: Date.now(), fails });
          if (fails >= 3) log('debug', `${describePort(port)} 没有 bootloader 应答，已忽略`);
          // 插进来的是“已经在跑固件”的飞控：重启进 bootloader 再识别
          if (allowReboot && looksPixhawkPort(port) && Date.now() >= idState.cooldownUntil
            && !idState.rebootTried.has(key)) {
            if (await rebootIntoBootloader(port)) return;
          }
          continue;
        }
        idState.probed.set(key, { at: Date.now(), fails: 0, done: true });
        adoptBootloaderLink(found.link, port);
        await applyDeviceInfo(port, found.info);
        return;
      }
    } finally {
      idState.busy = false;
    }
  }

  /**
   * 设备插入通知：Web Serial 的 connect 事件。只有真正的“插入”才允许
   * 把运行中的飞控重启进 bootloader；定时轮询只认已经在 bootloader 的设备。
   */
  let serialEventsWired = false;
  function wireSerialEvents() {
    if (serialEventsWired || typeof navigator.serial?.addEventListener !== 'function') return;
    serialEventsWired = true;
    navigator.serial.addEventListener('connect', (ev) => {
      if (!active || !autoIdentify) return;
      // 面板刚打开时插入也算：点名这个端口，不受 2 s 基线影响
      const port = ev?.port
        || (typeof ev?.target?.getInfo === 'function' ? ev.target : null);
      if (port) idState.hot.add(portKey(port));
      // 等 USB 枚举完成再探测
      setTimeout(() => {
        if (!active) return;
        if (Date.now() < idState.ignoreConnectUntil) {
          log('debug', '设备重新枚举，跳过本次自动识别');
          return;
        }
        detectSerialDevice({ allowReboot: true });
      }, 600);
    });
    navigator.serial.addEventListener('disconnect', () => {
      if (!active) return;
      setTimeout(() => { if (active) detectSerialDevice(); }, 400);
    });
  }

  async function waitBootloaderLink(beforeKeys, timeoutMs = 25000, preferVendor = 0) {
    const t0 = Date.now();
    // bootloader 的串口是刚枚举出来的，第一次请求授权时可能还没出现；
    // 每隔几秒重试一次，否则拿不到授权就只能干等到超时。
    let nextGrantAt = t0 + 1800;
    let grants = 0;
    while (Date.now() - t0 < timeoutMs) {
      if (aborted) return null;
      const ports = (await listSerialPorts()).filter((p) => !p.getInfo?.().bluetoothServiceClassId);
      const fresh = ports.filter((p) => !beforeKeys.has(portKey(p)));
      const px4Fresh = fresh.filter(looksPixhawkPort);
      const px4Known = ports.filter(looksPixhawkPort);
      const candidates = [...new Set([...px4Fresh, ...px4Known, ...fresh])];
      // 同时挂着多块飞控时，先试目标厂商（ArduPilot 0x1209 / PX4 0x3162），
      // 避免把另一块板的 bootloader 当成这次要写的那块。
      if (preferVendor) {
        candidates.sort((a, b) => Number(b.getInfo?.().usbVendorId === preferVendor)
          - Number(a.getInfo?.().usbVendorId === preferVendor));
      }
      for (const port of candidates) {
        if (aborted) return null;
        const link = await probeBootloaderLink(port);
        if (link) return { port, link };
      }
      if (grants < 8 && Date.now() >= nextGrantAt) {
        grants += 1;
        nextGrantAt = Date.now() + 4000;
        await grantSerialAccess();
        continue;
      }
      await sleep(400);
    }
    return null;
  }

  function adoptBootloaderLink(link, port) {
    blLink = link;
    blPortLabel = describePort(port);
    blWarn = '';
    renderBlStatus();
    log('ok', `Bootloader 串口已连接：${blPortLabel} @ 115200`);
    return link;
  }

  async function openBootloaderPort(port) {
    const link = new SerialLink((level, msg) => log(level === 'info' ? 'debug' : level, msg));
    await link.open(port, 115200);
    return adoptBootloaderLink(link, port);
  }

  rebootBlBtn.addEventListener('click', async () => {
    if (!ctx.connected || !ctx.conn) { toast('请先连接飞控，再下发重启到 bootloader', 'warn'); return; }
    const yes = await confirmDialog({
      title: '重启飞控进入 Bootloader？',
      body: '飞控将重启，不写 Flash。约 3 秒后点「连接 Bootloader 串口」。',
      okText: '重启到 Bootloader', danger: true,
    });
    if (!yes) return;
    try {
      log('warn', '发送重启到 bootloader 命令…');
      await ctx.conn.reboot({ bootloader: true });
      log('ok', '命令已发送。等待飞控重启…');
      toast('已发送，3 秒后连接 Bootloader 串口', 'ok', 5200);
    } catch (err) {
      log('err', `重启命令失败：${err.message || err}`);
      toast(`重启命令失败：${err.message || err}`, 'err');
      return;
    }
    setTimeout(async () => {
      try { await ctx.disconnect({ quiet: true }); } catch (_) { /* noop */ }
      log('info', '请点击「连接 Bootloader 串口」');
    }, 1200);
  });

  openBlBtn.addEventListener('click', connectBootloaderSerial);
  closeBlBtn.addEventListener('click', () => { closeBootloaderSerial().catch(() => {}); });
  autoIdCheck.addEventListener('change', () => {
    autoIdentify = autoIdCheck.checked;
    log('info', autoIdentify ? '插入自动识别已开启' : '插入自动识别已关闭');
  });

  // ---------------------------------------------------------------------
  // PX4 官方固件（在线）
  // ---------------------------------------------------------------------

  function currentChannelInfo() {
    return fwState.channels.find((c) => c.id === fwChannelSelect.value) || null;
  }

  function channelLabel() {
    const opt = fwChannelSelect.options[fwChannelSelect.selectedIndex];
    return opt ? opt.textContent.replace(/（.*?）/g, '').trim() : fwChannelSelect.value;
  }

  function setFwStatus(text, level) {
    fwStatus.textContent = text;
    fwStatus.classList.remove('ok', 'warn', 'err');
    if (level) fwStatus.classList.add(level);
  }

  function setFwProgress(pct, text) {
    const v = Math.max(0, Math.min(100, Number(pct) || 0));
    fwBar.style.width = `${v}%`;
    fwPct.textContent = text !== undefined ? text : (v > 0 ? `${v}%` : '');
  }

  function updateFwInfo() {
    if (fwFamily === 'ap') { renderApInfo(); return; }
    const c = currentChannelInfo();
    if (!c) {
      fwInfo.textContent = fwState.loading ? '正在查询构建信息…' : '尚未查询构建信息';
      return;
    }
    if (!c.app?.ok) {
      fwInfo.textContent = '该通道暂未查到构建（仍可尝试下载），请点「刷新信息」';
      return;
    }
    const when = c.app.updated ? new Date(c.app.updated).toLocaleString() : '时间未知';
    const boot = c.bootloader?.ok ? `Bootloader ${fmtBytes(c.bootloader.size)}` : 'Bootloader 不可用';
    fwInfo.textContent = `最新构建 ${when} · 应用 ${fmtBytes(c.app.size)} · ${boot}`;
  }

  // ---- ArduPilot 在线固件 ---------------------------------------------

  function apBoardName() {
    return String(apBoardInput.value || '').trim();
  }

  function apKey() {
    return `${apVehicleSelect.value}/${apChannelSelect.value}/${apBoardName()}`;
  }

  function apChannelLabel() {
    const opt = apChannelSelect.options[apChannelSelect.selectedIndex];
    return opt ? opt.textContent.replace(/（.*?）/g, '').trim() : apChannelSelect.value;
  }

  function renderApInfo() {
    const board = apBoardName();
    if (!board) { fwInfo.textContent = '填写或选择板型后可查询构建'; return; }
    if (apState.loading) { fwInfo.textContent = '正在查询 ArduPilot 固件目录…'; return; }
    const info = apState.info;
    if (!info || info.key !== apKey()) { fwInfo.textContent = '尚未查询该板型的构建'; return; }
    if (!info.ok) { fwInfo.textContent = '未查到该板型（检查名称、通道或点「刷新信息」）'; return; }
    const when = info.updated ? new Date(info.updated).toLocaleString() : '时间未知';
    fwInfo.textContent = `${info.version || '版本未知'} · 应用 ${fmtBytes(info.size || 0)} · ${when}`;
  }

  async function loadApBoards(force = false) {
    if (typeof window.native?.listApBoards !== 'function') {
      setFwStatus('在线固件功能需要桌面版（Electron）环境', 'err');
      return;
    }
    const vehicle = apVehicleSelect.value;
    const channel = apChannelSelect.value;
    const key = `${vehicle}/${channel}`;
    if (!force && apState.boardsKey === key) return;
    try {
      const res = await window.native.listApBoards({ vehicle, channel });
      if (!res?.ok) throw new Error(res?.error || '板型列表获取失败');
      const list = Array.isArray(res.list) ? res.list : [];
      apState.boards = list;
      apState.boardsKey = key;
      clear(apBoardList);
      for (const name of list) apBoardList.append(h('option', { value: name }));
      if (!apBoardName() && list.length && apDefaultFill) {
        const prefer = list.find((n) => n === 'Pixhawk6X') || list.find((n) => /pixhawk6x/i.test(n));
        if (prefer) apBoardInput.value = prefer;
      }
      log('info', `ArduPilot ${vehicle}/${channel}：${list.length} 个板型`);
      if (list.length) setFwStatus(`已连接 ArduPilot 固件服务器（${vehicle}/${apChannelLabel()}）`, 'ok');
    } catch (err) {
      log('warn', `ArduPilot 板型列表获取失败：${err.message || err}`);
      setFwStatus('无法获取 ArduPilot 板型列表，可手动填写板型名', 'warn');
    }
  }

  async function loadApInfo(force = false) {
    if (typeof window.native?.apInfo !== 'function') {
      setFwStatus('在线固件功能需要桌面版（Electron）环境', 'err');
      return;
    }
    const board = apBoardName();
    if (!board) { renderApInfo(); return; }
    const key = apKey();
    if (!force && apState.info?.key === key) { renderApInfo(); return; }
    apState.loading = true;
    renderApInfo();
    syncFwButtons();
    try {
      const res = await window.native.apInfo({
        vehicle: apVehicleSelect.value, channel: apChannelSelect.value, board,
      });
      apState.info = { ...(res || {}), key };
      renderApInfo();
      if (res?.ok) setFwStatus(`已查到 ${board} 的构建（${apChannelLabel()}）`, 'ok');
      else setFwStatus(res?.error || `没有查到 ${board} 的构建`, 'warn');
    } catch (err) {
      apState.info = { ok: false, key };
      renderApInfo();
      setFwStatus(`查询 ArduPilot 构建失败：${err.message || err}`, 'err');
    } finally {
      apState.loading = false;
      renderApInfo();
      syncFwButtons();
    }
  }

  async function setFwFamily(fam) {
    fwFamily = fam;
    famButtons.px4.classList.toggle('active', fam === 'px4');
    famButtons.ap.classList.toggle('active', fam === 'ap');
    officialBadge.textContent = fam === 'ap' ? 'AP' : 'PX4';
    px4Row.classList.toggle('hidden', fam !== 'px4');
    apRow.classList.toggle('hidden', fam !== 'ap');
    setFwProgress(0, '');
    if (fam === 'ap') {
      setFwStatus('选择机型、通道与板型后下载 .apj');
      await loadApBoards();
      if (apBoardName()) await loadApInfo();
    } else {
      if (!fwState.loaded && !fwState.loading) loadReleases();
      else updateFwInfo();
    }
    syncFwButtons();
  }

  function syncFwButtons() {
    const idle = !flashing && !fwState.busy;
    const apIdle = idle && !apState.loading;
    fwChannelSelect.disabled = !idle || fwFamily !== 'px4';
    fwBootCheck.disabled = !idle || fwFamily !== 'px4';
    apVehicleSelect.disabled = !apIdle || fwFamily !== 'ap';
    apChannelSelect.disabled = !apIdle || fwFamily !== 'ap';
    apBoardInput.disabled = !apIdle || fwFamily !== 'ap';
    fwRefreshBtn.disabled = !idle || fwState.loading || apState.loading;
    fwFillBtn.disabled = !idle;
    fwFlashBtn.disabled = !idle;
    fwRefreshBtn.textContent = (fwState.loading || apState.loading) ? '查询中…' : '刷新信息';
  }

  async function loadReleases(force = false) {
    if (typeof window.native?.listFirmwareReleases !== 'function') {
      setFwStatus('在线固件功能需要桌面版（Electron）环境', 'err');
      return;
    }
    if (fwState.loading) return;
    fwState.loading = true;
    syncFwButtons();
    setFwStatus('正在查询 PX4 构建服务器…');
    try {
      const res = await window.native.listFirmwareReleases({ force });
      fwState.channels = Array.isArray(res?.channels) ? res.channels : [];
      fwState.loaded = fwState.channels.some((c) => c.app?.ok || c.bootloader?.ok);
      updateFwInfo();
      if (fwFamily === 'px4') {
        if (!res?.ok) {
          setFwStatus(res?.error || 'PX4 构建服务器不可达', 'err');
        } else {
          setFwStatus('已连接 PX4 构建服务器', 'ok');
        }
      }
    } catch (err) {
      if (fwFamily === 'px4') setFwStatus(`查询构建服务器失败：${err.message || err}`, 'err');
    } finally {
      fwState.loading = false;
      updateFwInfo();
      syncFwButtons();
    }
  }

  async function downloadOne(channel, kind, label) {
    const res = await window.native.downloadFirmware({ channel, kind });
    if (!res?.ok) {
      if (res?.notFound) return null;
      throw new Error(res?.error || '下载失败');
    }
    if (res.cached) {
      log('info', `${label} 使用本地缓存：${res.name}（${fmtBytes(res.size)}）${res.offline ? '（服务器不可达）' : ''}`);
      setFwStatus(`${label} 使用本地缓存（${fmtBytes(res.size)}）`);
    } else {
      log('ok', `${label} 下载完成：${res.name}（${fmtBytes(res.size)}）`);
    }
    return window.native.readFile(res.path);
  }

  /**
   * 下载并烧录前找到目标：优先已选 DFU 设备，其次是已连接的 Bootloader 串口；
   * 若当前连着应用固件，则发一次重启到 bootloader 等它枚举。
   */
  async function ensureFlashTarget() {
    if (dfuDevice) return 'dfu';
    if (blLink?.isOpen) return 'serial';
    if (ctx?.connected && ctx?.conn?.reboot) {
      try {
        const beforeKeys = new Set((await listSerialPorts()).map(portKey));
        log('info', '检测到已连接的飞控，发送重启到 bootloader 命令…');
        setFwStatus('正在让飞控重启进入 Bootloader…');
        await ctx.conn.reboot({ bootloader: true });
        await sleep(1200);
        try { await ctx.disconnect({ quiet: true }); } catch (_) { /* noop */ }
        const found = await waitBootloaderLink(beforeKeys, 15000);
        if (found) {
          adoptBootloaderLink(found.link, found.port);
          return 'serial';
        }
        log('warn', '没等到 Bootloader 串口，改查 DFU');
      } catch (err) {
        log('warn', `重启到 bootloader 失败：${err.message || err}`);
      }
    }
    await detectDfu();
    return dfuDevice ? 'dfu' : null;
  }

  async function downloadAndUseAp({ flash }) {
    if (flashing || fwState.busy) return;
    if (typeof window.native?.downloadApFirmware !== 'function') {
      toast('在线固件功能需要桌面版（Electron）环境', 'err');
      return;
    }
    const vehicle = apVehicleSelect.value;
    const channel = apChannelSelect.value;
    const board = apBoardName();
    if (!board) { toast('请填写或选择板型（如 Pixhawk6X）', 'warn'); return; }

    fwState.busy = true;
    dfuStartBtn.disabled = true;
    serialStartBtn.disabled = true;
    syncFwButtons();
    setFwProgress(0, '');
    const t0 = Date.now();
    try {
      setFwStatus(`正在下载 ${vehicle}/${apChannelLabel()} / ${board} …`);
      const res = await window.native.downloadApFirmware({ vehicle, channel, board, kind: 'apj' });
      if (!res?.ok) {
        if (res?.notFound) throw new Error(`${vehicle}/${channel} 没有 ${board} 的 .apj，请核对板型名称`);
        throw new Error(res?.error || '下载失败');
      }
      if (res.cached) {
        log('info', `使用本地缓存：${res.name}（${fmtBytes(res.size)}）${res.offline ? '（服务器不可达）' : ''}`);
      } else {
        log('ok', `ArduPilot 固件下载完成：${res.name}（${fmtBytes(res.size)}）`);
      }
      const file = await window.native.readFile(res.path);
      const entry = await installFirmwareEntry('px4', file);
      const version = entry.parsed?.meta?.git_identity || '';
      setFwProgress(100, '100%');
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      setFwStatus(`已就绪：${board} ${version || '.apj'} · 用时 ${secs} s`, 'ok');
      if (!flash) {
        toast('ArduPilot 固件已填入应用固件选择框', 'ok', 3600);
        return;
      }
      if (!blLink?.isOpen) {
        setFwStatus('正在查找 Bootloader 串口…');
        try { await window.native?.preferSerialVendor?.(0x1209); } catch (_) { /* noop */ }
        const found = await waitBootloaderLink(new Set(), 8000, 0x1209);
        try { await window.native?.preferSerialVendor?.(0); } catch (_) { /* noop */ }
        if (found) adoptBootloaderLink(found.link, found.port);
      }
      if (!blLink?.isOpen) {
        setFwStatus('固件已就绪：请连接 Bootloader 串口后再烧录', 'warn');
        toast('请先连接 ArduPilot Bootloader 串口（.apj 不走 DFU）', 'warn', 5600);
        log('warn', '.apj 需要串口 Bootloader，未开始烧录');
        return;
      }
      fwState.busy = false;
      syncFwButtons();
      await startFlash();
    } catch (err) {
      setFwStatus(`下载 / 准备烧录失败：${err.message || err}`, 'err');
      log('err', `ArduPilot 固件流程失败：${err.message || err}`);
      toast(`失败：${err.message || err}`, 'err', 6000);
    } finally {
      fwState.busy = false;
      dfuStartBtn.disabled = flashing;
      serialStartBtn.disabled = flashing;
      syncFwButtons();
    }
  }

  async function downloadAndUse({ flash }) {
    if (fwFamily === 'ap') { await downloadAndUseAp({ flash }); return; }
    if (flashing || fwState.busy) return;
    if (fwState.loading) { toast('构建信息还在查询，请稍候', 'warn'); return; }
    const channel = fwChannelSelect.value;
    const name = channelLabel();

    fwState.busy = true;
    dfuStartBtn.disabled = true;
    serialStartBtn.disabled = true;
    syncFwButtons();
    setFwProgress(0, '');
    const t0 = Date.now();
    let bootUsed = false;
    try {
      setFwStatus(`正在下载 ${name} 应用固件…`);
      const appFile = await downloadOne(channel, 'app', `${name} 应用固件`);
      if (!appFile) throw new Error(`构建服务器的 ${channel} 通道没有 px4_fmu-v6x_default.px4`);
      const appEntry = await installFirmwareEntry('px4', appFile);
      const version = appEntry.parsed?.meta?.git_identity || '';
      log('ok', `官方应用固件已填入应用固件选择框${version ? `（${version}）` : ''}`);

      // 串口 bootloader 只能写应用区；Bootloader 本身要走 DFU/CubeProgrammer
      const serialMode = Boolean(blLink?.isOpen) && !dfuDevice;
      if (fwBootCheck.checked && serialMode) {
        log('info', 'Bootloader 串口已连接，本次只写应用（重写 Bootloader 请走 DFU）');
      } else if (fwBootCheck.checked) {
        setFwStatus(`正在下载 ${name} Bootloader…`);
        const bootAsset = await downloadOne(channel, 'bootloader', `${name} Bootloader`);
        if (bootAsset) {
          await installFirmwareEntry('boot', bootAsset);
          bootUsed = true;
          log('ok', `官方 Bootloader 已填入第 2 张卡片`);
        } else {
          log('warn', `${channel} 通道没有 Bootloader 文件，本次只更新 PX4 应用`);
          toast('该通道没有 Bootloader 文件，本次只更新 PX4 应用', 'warn', 5200);
        }
      } else {
        log('info', '只更新 PX4 应用');
      }

      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      setFwProgress(100, '100%');
      const parts = [`${name} ${version || '应用固件'}`.trim()];
      if (bootUsed) parts.push('Bootloader');
      setFwStatus(`已就绪：${parts.join(' + ')} · 用时 ${secs} s`, 'ok');
      if (!flash) {
        toast('官方固件已下载并填入', 'ok', 3600);
        return;
      }

      toast('固件已下载，正在准备烧录通道…', 'info', 3200);
      const target = await ensureFlashTarget();
      if (!target) {
        setFwStatus('固件已就绪：未检测到 DFU 设备或 Bootloader 串口', 'warn');
        toast('未检测到设备，连接后点「开始烧录」', 'warn', 5200);
        log('warn', '固件已就绪，等待设备');
        dfuLaneCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }
      log('info', `烧录通道：${target === 'dfu' ? 'USB DFU' : '串口 Bootloader'}（${name}）`);
      fwState.busy = false;
      syncFwButtons();
      await startFlash();
    } catch (err) {
      setFwStatus(`下载 / 准备烧录失败：${err.message || err}`, 'err');
      log('err', `固件流程失败：${err.message || err}`);
      toast(`失败：${err.message || err}`, 'err', 6000);
    } finally {
      fwState.busy = false;
      dfuStartBtn.disabled = flashing;
      serialStartBtn.disabled = flashing;
      syncFwButtons();
    }
  }

  /**
   * QGC 式一次到位：插入后已经识别到设备、Bootloader 串口也连着，
   * 选完版本就直接下载 → 擦除 → 烧录 → 校验 → 重启，不用再点按钮。
   */
  function maybeAutoFlashPicked() {
    if (!autoIdentify || !idState.info || flashing || fwState.busy) return;
    if (!blLink?.isOpen || aborted) return;
    if (fwFamily === 'ap' ? apState.loading : fwState.loading) return;
    if (Date.now() < idState.cooldownUntil) return;
    const fam = fwFamily === 'ap' ? 'ArduPilot' : 'PX4';
    log('info', `已选择 ${fam} 固件，自动开始下载并烧录`);
    toast('已选固件，自动开始烧录', 'info', 2800);
    downloadAndUse({ flash: true }).catch(() => {});
  }

  fwChannelSelect.addEventListener('change', () => {
    updateFwInfo();
    syncFwButtons();
    maybeAutoFlashPicked();
  });
  apVehicleSelect.addEventListener('change', () => {
    apState.info = null;
    loadApBoards(true).then(() => loadApInfo(true));
  });
  apChannelSelect.addEventListener('change', () => {
    apState.info = null;
    loadApBoards(true).then(() => loadApInfo(true)).then(() => maybeAutoFlashPicked());
  });
  apBoardInput.addEventListener('change', () => {
    loadApInfo(true).then(() => maybeAutoFlashPicked());
  });
  famButtons.px4.addEventListener('click', () => setFwFamily('px4'));
  famButtons.ap.addEventListener('click', () => setFwFamily('ap'));
  fwRefreshBtn.addEventListener('click', () => {
    if (fwFamily === 'ap') loadApBoards(true).then(() => loadApInfo(true));
    else loadReleases(true);
  });
  fwFillBtn.addEventListener('click', () => downloadAndUse({ flash: false }));
  fwFlashBtn.addEventListener('click', () => downloadAndUse({ flash: true }));

  if (typeof window.native?.onFirmwareProgress === 'function') {
    window.native.onFirmwareProgress((info) => {
      if (!fwState.busy || fwFamily !== 'px4' || !info) return;
      const label = info.kind === 'bootloader' ? 'Bootloader' : '应用固件';
      const size = info.total > 0
        ? `${fmtBytes(info.received)} / ${fmtBytes(info.total)}`
        : fmtBytes(info.received);
      setFwStatus(`正在下载${label} ${size}…`);
      setFwProgress(info.pct || 0, info.pct ? `${info.pct}%` : '');
    });
  }

  if (typeof window.native?.onApFirmwareProgress === 'function') {
    window.native.onApFirmwareProgress((info) => {
      if (!fwState.busy || fwFamily !== 'ap' || !info) return;
      const size = info.total > 0
        ? `${fmtBytes(info.received)} / ${fmtBytes(info.total)}`
        : fmtBytes(info.received);
      setFwStatus(`正在下载 ArduPilot 固件 ${size}…`);
      setFwProgress(info.pct || 0, info.pct ? `${info.pct}%` : '');
    });
  }

  // ---------------------------------------------------------------------
  // 模式
  // ---------------------------------------------------------------------

  function setMode(next) {
    mode = next;
    if (next === 'manual') autoFlashArmed = false;
    modeButtons.auto.classList.toggle('active', next === 'auto');
    modeButtons.manual.classList.toggle('active', next === 'manual');
    updatePlan();
  }
  modeButtons.auto.addEventListener('click', () => setMode('auto'));
  modeButtons.manual.addEventListener('click', () => setMode('manual'));
  stlinkDetectBtn.addEventListener('click', () => detectStlink());

  function renderStlink() {
    if (stlinkDevices.length === 1) {
      const d = stlinkDevices[0];
      stlinkStatus.textContent = `已检测 ${d.productId || 'ST-LINK'}${d.serial ? ` · sn=${d.serial}` : ''}`;
    } else if (stlinkDevices.length > 1) {
      stlinkStatus.textContent = `检测到 ${stlinkDevices.length} 个 ST-LINK，请只保留一块`;
    } else {
      stlinkStatus.textContent = '未检测到 ST-LINK（检查接线、驱动与供电）';
    }
  }

  async function detectStlink() {
    if (typeof window.native?.stlinkList !== 'function') {
      stlinkDevices = [];
      renderStlink();
      return;
    }
    stlinkStatus.textContent = '检测中…';
    try {
      const r = await window.native.stlinkList();
      stlinkDevices = r?.ok ? (r.devices || []) : [];
      if (!r?.ok) log('warn', `ST-LINK 检测失败：${r?.error || '未知原因'}`);
      else if (!stlinkDevices.length) log('info', 'CubeProgrammer 没有看到 ST-LINK');
    } catch (err) {
      stlinkDevices = [];
      log('warn', `ST-LINK 检测失败：${err.message || err}`);
    }
    renderStlink();
    updatePlan();
  }

  function appFormat() {
    return px4File?.parsed?.format || '';
  }

  function appFamily() {
    if (appFormat() === 'apj') return { id: 'ap', name: 'ArduPilot' };
    return { id: 'px4', name: 'PX4' };
  }

  // 自动流程该走哪条主通道（手动模式下点哪列就烧哪列，不走这里）
  function autoChannel() {
    if (appFormat() === 'apj') return 'serial';   // .apj 只能走串口 Bootloader
    if (dfuDevice) return 'dfu';
    if (blLink?.isOpen) return 'serial';
    return 'serial';
  }

  function updatePlan() {
    if (mode === 'auto') {
      const autoIdle = !dfuDevice && !blLink?.isOpen && appFormat() !== 'apj';
      planLine.textContent = autoIdle
        ? '自动模式：检测到 DFU 设备立即烧录；没有 DFU 时等串口 Bootloader 连接后烧应用。'
        : '自动模式：检测到设备自动开始烧录（优先 DFU）。';
    } else {
      planLine.textContent = '手动模式：在对应通道列点「开始烧录」；ST-LINK 列可与其它通道同时烧第二块板。';
    }
    scheduleAlign();   // 状态文本变化可能改变段高，重新对齐三列
  }

  // ---------------------------------------------------------------------
  // 拼装写入段
  // ---------------------------------------------------------------------

  function buildDfuSegments() {
    const segs = [];
    if (bootFile) {
      // 安装时已规范化：.px4 为整块 image，HEX/DFU 为合并后的绝对地址段
      const bootSegs = bootFile.segments?.length
        ? bootFile.segments
        : (bootFile.parsed.image
          ? [{ address: bootAddress, data: bootFile.parsed.image }]
          : bootFile.parsed.segments.map((s) => ({ address: s.address ?? bootAddress, data: s.data })));
      for (const s of bootSegs) {
        segs.push({ address: s.address, data: s.data, source: 'bootloader' });
      }
    }
    if (px4File) {
      if (px4File.parsed.segments.length) {
        for (const s of px4File.parsed.segments) {
          segs.push({ address: s.address ?? appAddress, data: s.data, source: 'px4' });
        }
      } else if (px4File.parsed.image) {
        segs.push({ address: appAddress, data: px4File.parsed.image, source: 'px4' });
      }
    }
    return segs.sort((a, b) => a.address - b.address);
  }

  function findOverlap(segs) {
    for (let i = 1; i < segs.length; i++) {
      const prev = segs[i - 1];
      if (segs[i].address < prev.address + prev.data.length) {
        return { prev, next: segs[i] };
      }
    }
    return null;
  }

  function serialImage() {
    if (!px4File) return null;
    const fmt = px4File.parsed.format;
    if (fmt === 'px4' || fmt === 'apj') return px4File.parsed.image;
    if (fmt === 'bin') return px4File.parsed.segments[0]?.data || null;
    return null;
  }

  // ---------------------------------------------------------------------
  // 产线流程：STM32CubeProgrammer 写 bootloader → bootloader 串口写应用
  // ---------------------------------------------------------------------

  let cubeCliCache = null;

  async function cubeCliAvailable() {
    if (typeof window.native?.flashBootloaderCli !== 'function') return false;
    if (cubeCliCache === null) {
      try { cubeCliCache = await window.native.cubeCliInfo(); } catch (_) { cubeCliCache = { ok: false }; }
      if (cubeCliCache?.ok) log('info', `STM32CubeProgrammer：${cubeCliCache.path}`);
      else log('info', '未找到 STM32CubeProgrammer；bootloader 仍走 ROM DFU 写入');
    }
    return Boolean(cubeCliCache?.ok);
  }

  /**
   * bootloader 的绝对地址段 → 从 bootAddress 起连续的 BIN（空隙填 0xFF）。
   * CLI 的 -w 是线性写，不能像 DfuSe 那样带地址；载入时已保证段落在
   * 0x08000000–0x0801FFFF 内，所以这里最多 128 KB。
   */
  function bootBinary() {
    if (!bootFile) return null;
    const segs = bootFile.segments?.length ? bootFile.segments : [];
    if (!segs.length) return null;
    let end = bootAddress;
    for (const s of segs) {
      if (s.address < bootAddress) return null;
      end = Math.max(end, s.address + s.data.length);
    }
    if (end > appAddress) return null;
    const out = new Uint8Array(end - bootAddress).fill(0xff);
    for (const s of segs) out.set(s.data, s.address - bootAddress);
    return out;
  }

  /**
   * CLI 在 USB DFU 下不能 -rst（那是 ST-LINK 才有的复位），写完镜像设备仍停在
   * dfuIDLE / dfuUPLOAD_IDLE。用 WebUSB 发 DFU_DETACH 让 ROM 复位并运行新 bootloader。
   *
   * 不要用 CubeProgrammer 的 `-detach`：CLI 帮助里它列在「Available commands for
   * STM32 MPU」下，是 MPU 专用。发给这颗 H7 的 ROM DFU 后芯片不会复位，反而会让
   * 后续类请求全部变成 transfer error（11-06 13:30 那次就死在这里）。
   */
  async function detachDfuToRun(preferSerial = '') {
    const wantSn = String(preferSerial || '').trim();
    const deadline = Date.now() + 12000;
    let lastErr = '';
    let asked = false;
    while (Date.now() < deadline) {
      let devices = [];
      try { devices = await getGrantedDfuDevices(); } catch (_) { devices = []; }
      // 只给 ST ROM DFU（0483:DF11）发 DETACH：摄像头等设备的 DFU 接口不能误伤，
      // PX4 bootloader 的 26ac/3185 也不在这条产线流程里。
      const romDfu = devices.filter((d) => d.vendorId === 0x0483 && d.productId === 0xdf11);
      // 应用重启换源后 WebUSB 授权会丢；拿不到设备时补一次带用户手势的请求，
      // 否则 DETACH 永远发不出去。
      if (!romDfu.length && !asked && typeof window.native?.requestUsbDevice === 'function') {
        asked = true;
        try {
          const r = await window.native.requestUsbDevice();
          log(r?.ok ? 'info' : 'warn', `请求 DFU 访问权限：${r?.result || (r?.ok ? 'ok' : '失败')}`);
        } catch (err) { lastErr = String(err.message || err); }
      }
      for (const dev of romDfu) {
        const devSn = String(dev.serialNumber || '').trim();
        if (wantSn && devSn && devSn !== wantSn) {
          lastErr = `跳过 sn=${devSn}（不是刚写入的那块）`;
          continue;
        }
        const session = new DfuSession(dev, (level, msg) => log(level, msg));
        try {
          const st = await session.open();
          // 09:50 唯一跑通的那次就是「open → 直接 DETACH → 马上 close」：
          // CLI -v 结束时设备停在 dfuUPLOAD_IDLE，DETACH 就是从这个状态发出去的。
          // 13:43 那次多了两步（ABORT 回 dfuIDLE 后再 DETACH、DETACH 后 1.5 s 还
          // 保持句柄并复查设备），结果 ROM 不复位、之后所有类请求 transfer error。
          // 所以这里既不要 ABORT 也不要 DETACH 后再碰设备。
          if (st.state === 10) {
            lastErr = '设备处于 dfuERROR，不发 DETACH';
            try { await session.close(); } catch (_) { /* noop */ }
            continue;
          }
          const sent = await session.detach();
          // 发完立刻释放句柄，而且之后几分钟内不要再碰这个 USB 设备：
          // 11-06 09:50 唯一一次跑通就是「DETACH → 马上 close」；13:43 那次在
          // DETACH 后还保持句柄 1.5 s 并又查了一次设备，ROM 直接卡死（GETSTATUS
          // 全是 transfer error，只能断电）。这里严格照 09:50 的顺序来。
          try { await session.close(); } catch (_) { /* noop */ }
          if (!sent) { lastErr = 'DFU_DETACH 控制传输失败'; continue; }
          log('info', 'DETACH 已发送，等待 bootloader 串口');
          return true;
        } catch (err) {
          lastErr = String(err.message || err);
          try { await session.close(); } catch (_) { /* noop */ }
        }
      }
      await sleep(500);
    }
    log('warn', `DETACH 未成功${lastErr ? `：${lastErr}` : ''}，继续等串口`);
    return false;
  }

  /**
   * QGC 式产线流程：
   * 1) STM32CubeProgrammer 以 -e all 全片擦除并写入 bootloader；
   * 2) 发出 DFU_DETACH，bootloader 重新枚举成串口，等待它应答 GET_SYNC；
   * 3) 用 QGC 上传协议写应用（CHIP_ERASE → PROG_MULTI 252 B → GET_CRC）。
   * 应用走 USB CDC 串口，比整包 1.9 MB 走 ROM DFU 快得多。
   */
  async function flashCubeThenSerial(started, mainTask) {
    const image = serialImage();
    if (!image) throw new Error('PX4 文件不能走串口 bootloader（只支持 .px4 / .bin）');
    const bin = bootBinary();
    if (!bin) throw new Error('bootloader 文件地址异常，无法拼成连续 BIN；请改用 DFU 路径');

    const expectedBoardId = px4File?.parsed?.format === 'px4'
      ? (px4File.parsed.meta?.board_id ?? null) : null;
    log('warn', `开始：bootloader ${fmtBytes(bin.length)} / 应用 ${fmtBytes(image.length)}`);

    // CLI 会让 DFU 设备消失再以 bootloader 串口出现：先记下现有端口，
    // 等新端口（或重新应答 GET_SYNC 的旧端口）。
    const beforeKeys = new Set((await listSerialPorts()).map(portKey));

    let lastLine = '';
    let phase = '擦除';
    const off = window.native.onCubeCliProgress((ev) => {
      // 主进程会发两类事件：{pct, phase}（百分比，CLI 的进度条不按行刷新）
      // 和 {line}（普通日志行）。
      if (ev && typeof ev === 'object') {
        // Stage 2A 事件隔离：只接受本 Main 子任务的 bootloader 来源事件；
        // 终态后的迟到事件与旧任务事件一律丢弃，不更新进度/日志/状态。
        if (!routeCubeEvent(ev, { source: 'bootloader', taskId: mainTask?.taskId, productionTaskId: mainTask?.productionTaskId })) return;
        if (mainTask && isTerminalState(mainTask.status)) return;
        if (ev.pct !== undefined && ev.pct !== null) {
          phase = ev.phase || phase;
          const pct = Math.max(0, Math.min(99, Number(ev.pct)));
          setProgress(pct, 100, `CubeProgrammer · ${phase} bootloader ${Number(ev.pct)}%`);
          setStage(`CubeProgrammer · ${phase} bootloader`);
          return;
        }
        if (typeof ev.line !== 'string') return;
        ev = ev.line;
      }
      const line = String(ev ?? '');
      if (!line || line === lastLine) return;   // 重复行不再刷屏
      lastLine = line;
      // 只保留结果/错误行；设备信息表和进度条对操作员没意义（百分比已单独显示）
      if (!/Available NVM size/i.test(line)
        && /(error|fail|not found|verified|complete|timeout|RUNNING Program|Start operation achieved)/i.test(line)) {
        log('info', `[Cube] ${line}`);
      }
      if (/download|writing/i.test(line)) phase = '写入';
      else if (/eras/i.test(line)) phase = '擦除';
      else if (/verify|read progress/i.test(line)) phase = '校验';
      const m = /(\d{1,3})\s*%/.exec(line);
      if (m) {
        const pct = Math.min(99, Number(m[1]));
        setProgress(pct, 100, `CubeProgrammer · ${phase} bootloader ${pct}%`);
      }
    });
    setProgress(0, 100, 'CubeProgrammer · 全片擦除 + 写 bootloader（请勿断电）');
    setStage('CubeProgrammer · 擦除 bootloader');

    // 不能先用 WebUSB 打开设备再交给 CLI：句柄释放要时间，CLI 会报
    // “Target device not found”。设备刚重枚举时也给它多一次机会。
    // sn= 锁定我们界面上选中的那一块：现场可能同时挂着两块 0483:DF11，
    // 不指定时 CLI 会自己挑，容易出现「写的 A、DETACH 发的 B」。
    const targetSn = String(dfuInfo?.serial || '').trim();

    // 只读预检：被硬中断过的 H7 ROM DFU 会停在「能枚举、类请求停摆」的降级态，
    // 这时候擦除必卡且会把芯片擦空，只能断电重上电，所以先拦下来。
    let probeDevices = [];
    try {
      const probe = await window.native.probeDfuDevices();
      if (probe?.ok && Array.isArray(probe.devices)) probeDevices = probe.devices;
    } catch (_) { /* 预检失败就按原流程走 */ }
    if (probeDevices.length > 1) {
      log('warn', `检测到 ${probeDevices.length} 个 DFU 设备，只写 sn=${targetSn || '自动'}`);
    }
    if (probeDevices.length) {
      const target = targetSn
        ? probeDevices.find((d) => String(d.serial || '').trim() === targetSn)
        : (probeDevices.length === 1 ? probeDevices[0] : null);
      const isRomDfu = Boolean(dfuDevice && dfuDevice.vendorId === 0x0483 && dfuDevice.productId === 0xdf11);
      if (target && (target.degraded || (isRomDfu && target.idUnknown))) {
        const msg = '设备处于降级状态（上次写入被中断），请断电后按住 BOOT 重新上电';
        log('err', msg);
        try { off(); } catch (_) { /* noop */ }
        throw new Error(msg);
      }
    }
    const flashOnce = (sn) => window.native.flashBootloaderCli({
      data: bin, address: bootAddress, serial: sn,
      taskId: mainTask?.taskId, productionTaskId: mainTask?.productionTaskId,
    });
    let res;
    // Stage 2A.1：Cube CLI 阶段可取消。轮询到 aborted 即按 taskId 精确发 abort；
    // in-flight 守卫保证上一次 IPC 未返回时不并发重复请求；停止确认状态只记录
    // 不结算——flashBootloaderCli 只在子进程真实 close（或看门狗强杀）后才 resolve，
    // CANCELLED 的最终结算还要经过下方的统一停止确认。
    const cancelPoll = createAbortPoll({
      isAborted: () => aborted,
      sendAbort: () => window.native.abortCubeBootloader?.(mainTask?.taskId),
      onState: (r) => {
        if (!(r && r.stopped)) log('warn', `取消请求未确认停止（${(r && r.reason) || '无响应'}），继续观察进程退出`);
      },
    });
    try {
      res = await flashOnce(targetSn);
      if (!res?.ok && /Target device not found/i.test(String(res?.output || ''))) {
        log('warn', '没找到设备，重试一次');
        await sleep(1500);
        res = await flashOnce(targetSn);
      }
      if (!res?.ok && targetSn && /(sn|serial|parameter|argument|invalid|unknown)/i.test(String(res?.output || ''))) {
        log('warn', 'CLI 不接受 sn=，改为不指定序列号重试');
        res = await flashOnce('');
      }
    } finally {
      cancelPoll.stop();
      try { off(); } catch (_) { /* noop */ }
    }
    if (aborted) {
      // Stage 2A.1：只有真实停止得到确认后才允许结算 CANCELLED。对已退出任务
      // abort 返回 not_running = 确认停止（幂等无害）；看门狗强杀（code=-2）等
      // 未确认场景 → 抛 stopUnconfirmed，由 catch 结算 INCOMPLETE，不谎报取消成功，
      // 句柄留在主进程登记表继续观察真实退出。
      let confirmed = false;
      try {
        const r = await window.native.abortCubeBootloader?.(mainTask?.taskId);
        confirmed = Boolean(r && r.stopped);
      } catch (_) { confirmed = false; }
      if (confirmed) throw new Error('已中止（bootloader 已写入，应用未写入）');
      const e = new Error('已中止，但停止未确认（CLI 可能仍在运行，追踪句柄已保留）');
      e.stopUnconfirmed = true;
      throw e;
    }
    if (!res?.ok) {
      if (/Target device not found/i.test(String(res?.output || ''))) {
        log('err', '找不到 DFU 设备，请按住 BOOT 重新上电');
      } else if (Number(res?.code) === -2) {
        log('err', 'CubeProgrammer 卡死，请拔插 USB 后重试');
      }
      throw new Error(`写 bootloader 失败（code=${res?.code ?? '?'}）`);
    }
    log('ok', `bootloader 已写入（${fmtBytes(bin.length)}）`);
    setProgress(100, 100, 'bootloader 写入完成');

    setStage('启动 bootloader');
    // CLI 的 -g 就是 GUI 的「烧录后运行」；只有它没报告运行时才用 DETACH 兜底。
    let detached = false;
    if (res?.ran) {
      log('ok', 'bootloader 启动中…');
    } else {
      await sleep(1500);
      let stillDfu = false;
      try {
        stillDfu = (await getGrantedDfuDevices()).some((d) => d.vendorId === 0x0483 && d.productId === 0xdf11);
      } catch (_) { /* noop */ }
      if (stillDfu) {
        log('warn', 'DFU 仍在线，发送 DETACH 复位');
        detached = await detachDfuToRun(targetSn);
        // DETACH 发出去就绝不能再补发：这颗 H7 的 ROM 只要再来一次类请求就会卡死。
        if (!detached) {
          log('warn', 'DETACH 未发出，重试一次');
          await sleep(1000);
          detached = await detachDfuToRun(targetSn);
        }
      }
    }

    setProgress(0, image.length, '等待 bootloader 串口…');
    setStage('等待 bootloader 串口');
    // 现场可能同时挂着别的飞控串口（ArduPilot 0x1209 也算 PX4 系）：等 bootloader 时
    // 按这块板的厂商号 0x3162 直选，避免弹选择框把自动流程卡住。
    try { await window.native?.preferSerialVendor?.(0x3162); } catch (_) { /* noop */ }
    const found = await waitBootloaderLink(beforeKeys, 45000);
    try { await window.native?.preferSerialVendor?.(0); } catch (_) { /* noop */ }
    if (!found) {
      let stillDfu = false;
      try {
        stillDfu = (await getGrantedDfuDevices()).some((d) => d.vendorId === 0x0483 && d.productId === 0xdf11);
      } catch (_) { /* noop */ }
      throw new Error('45 s 内没等到 bootloader 串口：'
        + (stillDfu ? '板子仍在 DFU，请松开 BOOT 后拔插 USB' : '请拔插一次 USB 后重试'));
    }
    adoptBootloaderLink(found.link, found.port);
    // 任务中创建的串口资源（P2-04）：失败/中止必须清理；身份校验防止误清新连接。
    const adoptedLink = found.link;
    try {
      // V2.0.1 身份门禁（验收 12）：cube 产线流程在写应用前同样要过身份关——
      // 等识别出 boardId，未知/冲突/与工单不符即中止，不让问题板混进产线。
      if (blIdentifyTask) await blIdentifyTask.catch(() => {});
      else await identifyAdoptedLink(found.port);
      const idGate = evaluateFlashGate({
        stage: 'bootloader', expectedProfileId,
        observed: { boardId: idState.info?.boardId },
      });
      if (!idGate.allow) throw new Error(idGate.message);
      log('info', `身份门禁：${idGate.message}`);
      setStage('串口 · 擦除并写入 PX4 应用');

      // bootloader 的写指针初值是 fw_size，PROG_MULTI 之前必须先 CHIP_ERASE（否则一律回 INVALID），
      // QGC 的 px_uploader 也是每次都擦。这里擦的是应用区，不会碰刚写好的 bootloader。
      setProgress(0, image.length, '擦除应用区…');
      const r = await flashPx4(found.link, image, {
        expectedBoardId,
        verify: laneOpts.dfu.verify,
        runAfter: laneOpts.dfu.runAfter,
        erase: true,
        onProgress: (w) => setProgress(w, image.length,
          `串口 · 写入 PX4 应用（${fmtBytes(w)} / ${fmtBytes(image.length)}）`),
        log: (level, msg) => log(level === 'info' ? 'info' : level, msg),
        aborted: () => aborted,
      });
      setProgress(image.length, image.length, '烧录完成：Bootloader + PX4 应用');
      setProgressState('done');
      log('ok', `烧录完成：应用 ${r.bytes} B，耗时 ${((Date.now() - started) / 1000).toFixed(1)} s`);
      toast('Bootloader + PX4 应用烧录完成', 'ok', 4500);
      ctx.status('烧录完成，等待飞控重启', 'ok');
      if (laneOpts.dfu.runAfter) {
        await sleep(800);
        // 成功路径的收尾关闭：关不掉不改判成功（保持原语义），但如实记录清理错误
        try { await closeBootloaderSerial(adoptedLink); }
        catch (closeErr) { log('warn', `收尾关闭串口失败（烧录已成功）：${closeErr.message || closeErr}`); }
      }
    } catch (err) {
      // 失败/中止（含身份门禁拒绝、烧录异常、中止）：清理任务中 adopt 的串口。
      // 清理异常只附加记录，绝不覆盖原始烧录错误（T09）。
      try {
        if (blLink === adoptedLink) await closeBootloaderSerial(adoptedLink);
      } catch (closeErr) {
        log('warn', `清理串口失败（不影响原始错误：${err.message || err}）：${closeErr.message || closeErr}`);
      }
      throw err;
    }
  }

  // ---------------------------------------------------------------------
  // ST-LINK（SWD）并行通道：独立于主通道的进度与启停，可与串口同时烧两块板
  // ---------------------------------------------------------------------

  let stlinkFlashing = false;
  let stlinkAborted = false;

  function setStlinkFlashing(on) {
    stlinkFlashing = on;
    stlinkStartBtn.disabled = on;
    stlinkStopBtn.disabled = !on;
    stlinkStartBtn.textContent = on ? '烧录中…' : '烧录 ST-LINK';
  }

  function setStlinkProgress(pct, label) {
    renderProgress(laneProgress.stlink, pct, label);
  }

  function setStlinkProgressState(state) {
    const wrap = laneProgress.stlink.wrap;
    wrap.classList.toggle('done', state === 'done');
    wrap.classList.toggle('failed', state === 'failed');
  }

  stlinkStartBtn.addEventListener('click', () => startStlinkFlash());

  // 2C-3：主进程互斥状态驱动另一条入口禁用（UI 联动只是提示——
  // 被拒时 acquire/handler 仍在主进程拒绝，UI 不能替代主进程判断）。
  window.native.onFlashMutex?.((ev) => {
    if (!ev || typeof ev !== 'object') return;
    const ioBusy = ev.owner === 'IO';
    const mainBusy = ev.owner === 'MAIN';
    dfuStartBtn.disabled = ioBusy;
    serialStartBtn.disabled = ioBusy;
    stlinkStartBtn.disabled = mainBusy;
    if (ev.state !== 'IDLE') {
      log('info', ev.owner === 'IO'
        ? 'IO 烧录占用执行资源：Main 入口已禁用'
        : 'Main 烧录占用执行资源：IO 入口已禁用');
    }
  });
  stlinkStopBtn.addEventListener('click', async () => {
    // 只发起中止并显示"正在停止"：最终状态由结算路径按停止确认结果设置，
    // 不以点击事件直接判定终态（2C-2 §五）。abort 重复调用幂等。
    stlinkAborted = true;
    setStlinkProgress(0, 'ST-LINK · 正在停止…（等待进程真实退出）');
    log('warn', 'ST-LINK 烧录：已请求中止，等待进程退出确认', 'stlink');
    try { await window.native.abortStlink?.(); } catch (_) { /* noop */ }
  });

  async function startStlinkFlash() {
    if (stlinkFlashing) return;
    if (!laneFiles.stlink.entry) { toast('请选择 .bin 或 .hex 固件', 'err'); return; }
    if (!(await cubeCliAvailable())) { toast('ST-LINK 烧录需要安装 STM32CubeProgrammer', 'err'); return; }
    if (!stlinkDevices.length) await detectStlink();
    if (stlinkDevices.length > 1) { toast(`检测到 ${stlinkDevices.length} 个 ST-LINK，请只保留一块`, 'err'); return; }
    if (!stlinkDevices.length) { toast('未检测到 ST-LINK：检查接线、驱动与供电', 'err'); return; }
    const segs = stlinkSegments();
    if (!segs.length) { toast('没有可写入的段', 'err'); return; }
    stlinkAborted = false;
    const ioTask = createChildTask(ensureProductionTask(), 'io');
    renderBoardResult();   // 任务创建即显示（P2-03）
    // 主进程互斥申请（2C-3）：被 Main 占用即拒绝，不产生子进程；
    // denied 时本任务记 INCOMPLETE（如实反映未执行），不谎报 FAILED/CANCELLED。
    const acq = await window.native.acquireFlash?.('IO', ioTask.taskId);
    if (acq && !acq.granted) {
      const reason = acq.error || '烧录执行资源被占用';
      toast(reason, 'err');
      log('err', `IO 烧录被拒绝：${reason}`);
      settleAndAggregate(ioTask, 'INCOMPLETE', reason);
      return;
    }
    setStlinkFlashing(true);
    setStlinkProgressState('');
    try {
      await flashStlinkFlow(segs, Date.now(), ioTask);
    } finally {
      setStlinkFlashing(false);
    }
  }

  async function flashStlinkFlow(segs, started, ioTask) {
    const total = segs.reduce((n, s) => n + s.data.length, 0);
    log('warn', `===== ST-LINK 烧录（${segs.length} 段 / ${fmtBytes(total)}）=====`, 'stlink');
    setStlinkProgress(0, 'ST-LINK · 连接中…');
    const off = window.native.onCubeCliProgress((ev) => {
      if (!ev || typeof ev !== 'object') return;
      // Stage 2A 事件隔离：非本任务 / 非 stlink 来源的事件一律丢弃；
      // 本任务已终态后的迟到事件同样丢弃，绝不改变任务结果。
      if (!routeCubeEvent(ev, { source: 'stlink', taskId: ioTask?.taskId, productionTaskId: ioTask?.productionTaskId })) return;
      if (ioTask && isTerminalState(ioTask.status)) return;
      if (ev.pct !== undefined && ev.pct !== null) {
        const pct = Math.max(0, Math.min(100, Number(ev.pct)));
        setStlinkProgress(pct, `ST-LINK · ${ev.phase || '烧录'} ${pct}%`);
        return;
      }
      if (typeof ev.line !== 'string' || !ev.line.trim()) return;
      // 只保留结果/警告/错误行；设备信息表和进度条对操作员没意义
      if (/(error|fail|warning|verified|complete|success|timeout|not found|refused)/i.test(ev.line)) {
        log(/error|fail|timeout|refused/i.test(ev.line) ? 'err' : 'info', `[ST-LINK] ${ev.line}`, 'stlink');
      }
    });
    try {
      const res = await window.native.flashStlink({
        taskId: ioTask?.taskId,
        productionTaskId: ioTask?.productionTaskId,
        segments: segs.map((s) => ({ address: s.address, data: s.data })),
        erase: laneOpts.stlink.erase,
        verify: laneOpts.stlink.verify,
        run: laneOpts.stlink.runAfter,
        serial: stlinkDevices[0]?.serial || '',
        // 写 bootloader 区（0x08000000）就跳 bootloader，否则直接跳写入地址
        runAddress: segs[0].address,
      });
      if (stlinkAborted) {
        // 停止确认（2C-2）：以 abort 返回的真实退出证据决定终态——
        // 不以点击事件或 kill 请求本身作为停止证据。
        let confirmed = false;
        try {
          const r = await window.native.abortStlink?.();
          confirmed = Boolean(r && r.stopped);
        } catch (_) { confirmed = false; }
        setStlinkProgressState('failed');
        if (confirmed) {
          setStlinkProgress(0, 'ST-LINK · 已安全停止（进程已确认退出）');
          log('warn', 'ST-LINK 烧录已中止（进程已确认退出）', 'stlink');
          settleAndAggregate(ioTask, 'CANCELLED');
        } else {
          setStlinkProgress(0, 'ST-LINK · 停止未确认（进程可能仍在运行）');
          log('err', 'ST-LINK 停止未确认：未观察到子进程真实退出，任务记为 INCOMPLETE', 'stlink');
          settleAndAggregate(ioTask, 'INCOMPLETE', '停止未确认：未观察到子进程真实退出');
        }
        return;
      }
      if (!res?.ok) {
        // 失败原因多半被上面的过滤器挡住了，把 CLI 最后几行原样补进日志
        const tail = String(res?.output || '').split('\n').filter(Boolean).slice(-8);
        for (const line of tail) log('err', `[ST-LINK] ${line}`, 'stlink');
        setStlinkProgressState('failed');
        setStlinkProgress(100, 'ST-LINK · 烧录失败');
        log('err', `ST-LINK 烧录失败：${res?.error || `退出码 ${res?.code ?? '?'}`}`, 'stlink');
        ctx.status('ST-LINK 烧录失败', 'bad');
        settleAndAggregate(ioTask, 'FAILED', res?.error || `退出码 ${res?.code ?? '?'}`);
        return;
      }
      setStlinkProgress(100, 'ST-LINK · 烧录完成');
      setStlinkProgressState('done');
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      log('ok', `ST-LINK 烧录完成${res.verified ? '，校验通过' : ''}（${secs} s）`, 'stlink');
      toast('ST-LINK 烧录完成', 'ok', 4500);
      ctx.status('ST-LINK 烧录完成', 'ok');
      settleAndAggregate(ioTask, 'PASSED');
    } catch (err) {
      setStlinkProgressState('failed');
      setStlinkProgress(100, 'ST-LINK · 烧录失败');
      log('err', `ST-LINK 烧录失败：${err.message || err}`, 'stlink');
      ctx.status('ST-LINK 烧录失败', 'bad');
      if (stlinkAborted) {
        // 中止路径同样必须有停止确认：未确认不谎报 CANCELLED（2C-2）。
        let confirmed = false;
        try {
          const r = await window.native.abortStlink?.();
          confirmed = Boolean(r && r.stopped);
        } catch (_) { confirmed = false; }
        if (confirmed) settleAndAggregate(ioTask, 'CANCELLED');
        else settleAndAggregate(ioTask, 'INCOMPLETE', '停止未确认：未观察到子进程真实退出');
      } else {
        settleAndAggregate(ioTask, 'FAILED', String(err?.message || err));
      }
    } finally {
      off();
    }
  }

  // ---------------------------------------------------------------------
  // 开始烧录
  // ---------------------------------------------------------------------

  async function startFlash({ auto = false, channel = null } = {}) {
    if (flashing) return;
    if (fwState.busy) { toast('官方固件还在下载，请稍候再开始烧录', 'warn'); return; }
    const ch = channel || autoChannel();
    // 按通道取该列自己选的应用固件（各列分开选择，互不同步）。
    // 自动流程（没指定通道）允许回退到任一列有文件的那份，避免"另一列没选"卡住自动烧录
    px4File = ch === 'serial' ? laneFiles.serial.app : laneFiles.dfu.app;
    if (!channel && !px4File) px4File = laneFiles.serial.app || laneFiles.dfu.app;
    progressLane = ch;   // 进度渲染到发起烧录的那一列
    if (ch === 'dfu' && px4File && appFormat() === 'apj') {
      toast('APJ 固件只能走串口烧录', 'err');
      return;
    }
    const fam = appFamily();

    if (!bootFile && !px4File) { toast('请先选择 Bootloader 或应用固件', 'warn'); return; }
    if (ch === 'dfu' && !dfuDevice) {
      toast('请先选择 DFU 设备', 'warn');
      return;
    }
    if (ch === 'serial') {
      if (!px4File) { toast('串口 Bootloader 只能写应用固件，请先选择', 'warn'); return; }
      if (!serialImage()) {
        toast('串口只接受 .px4 / .apj / .bin 文件', 'err');
        return;
      }
      if (!blLink?.isOpen) { toast('请先连接 Bootloader 串口', 'warn'); return; }
      if (bootFile) {
        log('warn', '串口路径只写应用，忽略 bootloader 文件');
      }
      // V2.0.1 身份门禁（验收 12）：先等识别出 boardId，再对照工单预期；
      // 未知型号 / 冲突身份 / 工单不符，一律不进入烧录流程。
      if (blIdentifyTask) await blIdentifyTask.catch(() => {});
      const gate = evaluateFlashGate({
        stage: 'bootloader', expectedProfileId,
        observed: { boardId: idState.info?.boardId },
      });
      if (!gate.allow) {
        log('err', `烧录已阻止：${gate.message}`);
        toast(gate.message, 'err', 6000);
        return;
      }
      log('info', `身份门禁：${gate.message}`);
    }

    if (ch === 'dfu' && dfuInfo && !dfuInfo.trusted) {
      log('warn', '厂商未知，按当前选择写入');
    }

    // V2.0.1 身份门禁（验收 12）：DFU 入口做芯片级校验——陌生枚举一律不进烧录；
    // 型号识别在 bootloader 阶段由 boardId 完成，入口绝不因工单选择而"认定"型号。
    if (ch === 'dfu') {
      const gate = evaluateFlashGate({
        stage: 'dfu-rom', expectedProfileId, observed: { vidPid: dfuInfo?.vidPid },
      });
      if (!gate.allow) {
        log('err', `烧录已阻止：${gate.message}`);
        toast(gate.message, 'err', 6000);
        return;
      }
      log('info', `身份门禁（DFU 入口）：${gate.message}`);
    }

    let segs = [];
    let useCubeFlow = false;
    if (ch === 'dfu') {
      // 同时写 bootloader + 应用，且本机装了 STM32CubeProgrammer：
      // 走产线流程（CLI 全片擦除写 bootloader → 复位 → 串口按 QGC 协议写应用）。
      useCubeFlow = Boolean(bootFile && px4File && appFormat() !== 'apj' && serialImage() && bootBinary()
        && await cubeCliAvailable());
      if (!useCubeFlow) {
        segs = buildDfuSegments();
        if (!segs.length) { toast('没有可写入的段', 'err'); return; }
        const overlap = findOverlap(segs);
        if (overlap) {
          toast(`写入段地址重叠：${hex(overlap.prev.address)}+${overlap.prev.data.length} 与 ${hex(overlap.next.address)}；`
            + '请只选 bootloader 或应用其中一个', 'err', 5200);
          return;
        }
        const badApp = px4File && !px4File.parsed.image
          ? segs.find((s) => s.source === 'px4' && s.address < appAddress) : null;
        if (badApp) {
          toast(`应用卡片的 HEX 数据从 ${hex(badApp.address)} 开始，落在应用区 ${hex(appAddress)} 之前；`
            + '请确认选的是链接到应用地址的固件（否则会覆盖 bootloader）', 'err', 6500);
          return;
        }
      }
    }

    // 不再弹确认框：点击「开始烧录」或自动模式检测到 DFU 后立即写入。
    const chLabel = ch === 'dfu' ? 'USB DFU' : '串口 Bootloader';
    logLane = ch;   // 本次流程的日志写进该通道自己的日志框
    log('warn', `===== 开始烧录（${auto ? '自动' : '手动'} · ${chLabel}）=====`, ch);
    log('info', `Bootloader ${bootFile ? bootFile.name : '—'} / ${fam.name} ${px4File ? px4File.name : '—'}`);

    aborted = false;
    autoFlashArmed = false;
    // Stage 2A：本次烧录的 Main 子任务（route 由已定分支得出；校验未过不会走到这里）
    const mainTask = createChildTask(ensureProductionTask(), 'main',
      ch === 'dfu' ? (useCubeFlow ? 'cube-dfu-serial' : 'webusb-dfu') : 'serial');
    renderBoardResult();   // 任务创建即显示（P2-03）
    // 主进程互斥申请（2C-3）：被 IO 占用即拒绝，不进入任何一条烧录路径；
    // denied 时本任务记 INCOMPLETE（如实反映未执行）。
    const acq = await window.native.acquireFlash?.('MAIN', mainTask.taskId);
    if (acq && !acq.granted) {
      const reason = acq.error || '烧录执行资源被占用';
      toast(reason, 'err');
      log('err', `Main 烧录被拒绝：${reason}`);
      settleAndAggregate(mainTask, 'INCOMPLETE', reason);
      return;
    }
    setFlashing(true);
    setProgressState(null);

    const dfuBytes = useCubeFlow
      ? (bootBinary()?.length || 0) + (serialImage()?.length || 0)
      : segs.reduce((n, s) => n + s.data.length, 0);
    const appBytes = ch === 'serial' ? (serialImage()?.length || 0) : 0;
    setProgress(0, ch === 'dfu' ? dfuBytes : appBytes, '准备写入…');
    const started = Date.now();

    try {
      if (ch === 'dfu' && useCubeFlow) {
        await flashCubeThenSerial(started, mainTask);
      } else if (ch === 'dfu') {
        // 没有 CubeProgrammer、或只选了其中一段：所有段都在同一个 ROM DFU 会话里写完再跳转。
        // 不再"先跳转、再用串口写应用"：只要旧应用还留在 Flash 里，bootloader
        // 就会直接启动它，串口阶段永远等不到 bootloader，板子还会停在半更新状态。
        const label = bootFile && px4File
          ? 'USB DFU · 写入 Bootloader + 应用'
          : (bootFile ? 'USB DFU · 写入 Bootloader' : 'USB DFU · 写入应用');
        setProgress(0, dfuBytes, `${label}（${fmtBytes(dfuBytes)}）`);
        await flashDfu(dfuDevice, segs.map((s) => ({ address: s.address, data: s.data })), {
          startAddress: bootAddress,
          // H7 的全片擦除在部分 ROM 版本上并不可靠，统一按 128 KB 扇区擦除，
          // 覆盖所选文件实际占用的地址范围（只选应用时不会碰 bootloader 区）。
          eraseMode: laneOpts.dfu.erase ? 'pages' : 'none',
          pageSize: 0x20000,
          verify: laneOpts.dfu.verify || laneOpts.dfu.fullVerify,
          runAfter: laneOpts.dfu.runAfter,
          onProgress: (w) => setProgress(w, dfuBytes,
            `${label}（${fmtBytes(w)} / ${fmtBytes(dfuBytes)}）`),
          log: (level, msg) => log(level === 'info' ? 'info' : level, msg),
          aborted: () => aborted,
        });
        setProgress(dfuBytes, dfuBytes, '烧录完成');
        setProgressState('done');
        log('ok', `DFU 烧录完成（${((Date.now() - started) / 1000).toFixed(1)} s）`);
        toast('DFU 烧录完成', 'ok', 4500);
        ctx.status('DFU 烧录完成', 'ok');
        if (laneOpts.dfu.runAfter) {
          // 延时重检句柄化（P2-06）：deactivate 时可清理，窗口关闭后不再触发状态写入
          if (detectRetryTimer) clearTimeout(detectRetryTimer);
          detectRetryTimer = setTimeout(() => { detectRetryTimer = null; detectDfu(); }, 1800);
        }
      } else {
        // 后台识别若还没结束，先等它：避免与烧录抢同一个串口的应答
        if (blIdentifyTask) await blIdentifyTask.catch(() => {});
        const image = serialImage();
        if (!image) throw new Error('当前文件不能走串口 bootloader（只支持 .px4 / .apj / .bin）');
        const fmt = px4File?.parsed?.format;
        const expectedBoardId = (fmt === 'px4' || fmt === 'apj')
          ? (px4File.parsed.meta?.board_id ?? null) : null;
        setProgress(0, image.length, `串口 · 写入${fam.name}应用（${fmtBytes(image.length)}）`);
        const res = await flashPx4(blLink, image, {
          expectedBoardId,
          family: fam.id,
          verify: laneOpts.serial.verify,
          runAfter: laneOpts.serial.runAfter,
          onProgress: (w) => setProgress(w, image.length,
            `串口 · 写入${fam.name}应用（${fmtBytes(w)} / ${fmtBytes(image.length)}）`),
          log: (level, msg) => log(level === 'info' ? 'info' : level, msg),
          aborted: () => aborted,
        });
        setProgress(image.length, image.length, `烧录完成：${fam.name}应用`);
        setProgressState('done');
        log('ok', `完成：应用 ${res.bytes} B，耗时 ${((Date.now() - started) / 1000).toFixed(1)} s`);
        toast(`${fam.name} 固件烧录完成`, 'ok', 4500);
        ctx.status(`${fam.name} 烧录完成`, 'ok');
        if (laneOpts.serial.runAfter) {
          await sleep(800);
          // 成功路径收尾关闭：关不掉不改判成功（保持原语义），如实记录清理错误（P2-04）
          try { await closeBootloaderSerial(); }
          catch (closeErr) { log('warn', `收尾关闭串口失败（烧录已成功）：${closeErr.message || closeErr}`); }
        }
      }
      // Stage 2A：三分支任一走完 = 业务原有成功判据达成（不看 CLI exit code）
      settleAndAggregate(mainTask, 'PASSED');
      log('ok', '===== 烧录流程结束 =====');
    } catch (err) {
      // 2A.1：停止未确认时不得谎报 CANCELLED（任务书 4.1 / 六）
      const unconfirmed = Boolean(aborted && err && err.stopUnconfirmed);
      // 失败/中止时保留中断处的百分比：进度条停在哪里，操作员就知道写到了哪里。
      setProgressState('failed');
      if (aborted) {
        setStage(unconfirmed ? '已中止（停止未确认，Flash 可能半写）' : '已中止（Flash 可能半写）');
        log('warn', unconfirmed ? `已中止，停止未确认：${err.message || err}` : '已中止，请重新完整烧录');
        toast('已中止烧录，请重新完整烧录', 'warn', 5200);
        ctx.status(unconfirmed ? '烧录中止（停止未确认）' : '烧录中止（可能半写）', 'err');
      } else {
        setStage('烧录失败');
        log('err', `烧录失败：${err.message || err}`);
        if (ch === 'dfu' && /DFU|errVENDOR|transfer error/i.test(String(err.message || err))) {
          log('warn', 'DFU 无响应，请按住 BOOT 重新上电后再试');
        }
        toast(`烧录失败：${err.message || err}`, 'err', 6000);
        ctx.status(`烧录失败：${err.message || err}`, 'err');
      }
      // Stage 2A.1：以流程真实结束为准结算——已确认停止 → CANCELLED；
      // 停止未确认 → INCOMPLETE（保留明确错误状态，不谎报取消成功）；非中止 → FAILED
      settleAndAggregate(mainTask,
        aborted ? (unconfirmed ? 'INCOMPLETE' : 'CANCELLED') : 'FAILED',
        (aborted && !unconfirmed) ? null : String(err?.message || err));
    } finally {
      setFlashing(false);
      // 释放执行资源（2C-3）：主进程按真实子进程证据裁决——停止未确认（句柄仍在）
      // 返回 held，资源继续占用（Main 入口保持禁用），由主进程在真实退出后兜底释放。
      try {
        const rel = await window.native.releaseFlash?.('MAIN', mainTask?.taskId);
        if (rel && rel.held) log('warn', '执行资源暂不释放：子进程停止未确认，Main 入口保持禁用');
      } catch (_) { /* noop */ }
      logLane = null;   // 流程结束，后续日志回到系统日志
      // 烧完先冷却：若板子又回到 DFU（比如 BOOT 键没松），不要在下一轮轮询里
      // 立刻再写一遍；重新插拔才会再次自动烧录。
      autoFlashArmed = false;
      // 60 s：写完（含应用上传）后板子若因 BOOT 键未松、或应用起不来又回 DFU，
      // 给操作员留出观察窗口，不会马上再来一遍；重新插拔可立即解除。
      autoFlashCooldownUntil = Date.now() + 60000;
      // 烧完板子会自己重启回应用：这段时间的“插入”事件是我们的设备在重新枚举，
      // 不能再把它踢回 bootloader，否则就成循环了。
      idState.cooldownUntil = Date.now() + 45000;
      idState.ignoreConnectUntil = Date.now() + 20000;
    }
  }

  dfuStartBtn.addEventListener('click', () => startFlash({ channel: 'dfu' }));
  serialStartBtn.addEventListener('click', () => startFlash({ channel: 'serial' }));
  function requestMainAbort() {
    if (!flashing) return;
    aborted = true;
    log('warn', '操作员点击中止…（等待当前块结束）');
    dfuStopBtn.disabled = true;
    serialStopBtn.disabled = true;
  }
  dfuStopBtn.addEventListener('click', requestMainAbort);
  serialStopBtn.addEventListener('click', requestMainAbort);
  clearLogBtn.addEventListener('click', () => {
    clear(logNode);
    logLines = 0;
    for (const key of Object.keys(laneLogNodes)) clear(laneLogNodes[key]);
  });

  // ---------------------------------------------------------------------
  // 初始化
  // ---------------------------------------------------------------------

  // ---------------------------------------------------------------------
  // 初始化：三条烧录通道列（设备→固件→选项→开始→进度 各自对应）+ 日志
  // ---------------------------------------------------------------------

  // 三列的「设备 / 固件 / 选项」三段等高对齐：取三列同段的最高值做 min-height，
  // 让小标题、分隔线、按钮行、进度条在三列之间横向成行
  let alignQueued = false;
  function alignLaneSections() {
    for (const cls of ['lane-dev', 'lane-fw', 'lane-opt']) {
      const els = [...root.querySelectorAll(`.${cls}`)];
      if (!els.length) continue;
      els.forEach((e) => { e.style.minHeight = ''; });
      const max = Math.max(...els.map((e) => e.offsetHeight));
      els.forEach((e) => { e.style.minHeight = `${max}px`; });
    }
  }
  function scheduleAlign() {
    if (alignQueued) return;
    alignQueued = true;
    requestAnimationFrame(() => { alignQueued = false; alignLaneSections(); });
  }
  window.addEventListener('resize', scheduleAlign);

  const partHead = (text) => h('div', { class: 'part-head' }, h('h2', { text }));

  root.append(h('div', { class: 'flash-view' },
    hero,
    boardResultBox,
    h('div', { class: 'flash-grid' }, dfuLaneCard, serialLaneCard, stlinkLaneCard),
    buildLogCard(),
    partHead('官方固件'),
    officialCard,
  ));

  updateFwInfo();
  syncFwButtons();
  renderDfu();
  renderBlStatus();
  setMode('auto');
  log('info', '就绪。点「开始烧录」直接写入。');
  // 不在应用启动时探测 ST-LINK/调用 CubeProgrammer；仅在操作员进入固件页时进行只读探测。
  // 这样基础检测启动不触发烧录工具进程，也避免未进入固件工位时扫描外设。
  // 渲染完成后与检测结果回来后再各对齐一次
  scheduleAlign();
  setTimeout(scheduleAlign, 500);

  return {
    element: root,
    activate() {
      active = true;
      if (!stlinkProbeStarted) {
        stlinkProbeStarted = true;
        cubeCliAvailable().then((ok) => {
          if (ok) log('ok', 'CubeProgrammer 可用');
        });
        detectStlink();
      }
      scheduleDetect();
      updatePlan();
      if (!fwState.loaded && !fwState.loading) loadReleases();
      if (!idTimer) {
        idTimer = setInterval(() => { if (active && !flashing) detectSerialDevice(); }, 3000);
      }
      idState.cooldownUntil = 0;
      startBaseline();
      wireSerialEvents();
    },
    deactivate() {
      active = false;
      if (detectTimer) { clearInterval(detectTimer); detectTimer = null; }
      if (detectRetryTimer) { clearTimeout(detectRetryTimer); detectRetryTimer = null; }
      if (idTimer) { clearInterval(idTimer); idTimer = null; }
    },
  };
}
