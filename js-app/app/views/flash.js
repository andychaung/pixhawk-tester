'use strict';

import { ctx, describePort, looksPixhawkPort } from '../ui/session.js';
import { parseFirmware, summarizeFirmware } from '../core/firmware.js';
import {
  flashDfu, getGrantedDfuDevices, requestDfuDevice, describeUsb, hasWebUsb, isTrustedDfuVendor,
  hasDfuInterface, DfuSession,
} from '../core/dfu.js';
import { flashPx4, Px4Bootloader } from '../core/px4boot.js';
import { SerialLink } from '../core/link.js';
import { h, clear, fmtBytes, hex, parseHexAddress } from '../ui/dom.js';
import { toast, confirmDialog } from '../ui/overlay.js';

const DFU_FILTERS = [
  { name: '固件文件', extensions: ['bin', 'hex', 'ihex', 'dfu', 'px4'] },
  { name: '所有文件', extensions: ['*'] },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createFlashView(root) {
  let mode = 'auto';                 // auto | manual
  let manualChannel = 'dfu';         // dfu | serial
  let dfuDevice = null;
  let dfuInfo = null;
  let otherDfu = [];                 // 已授权但不是 PX4/STM32 的 DFU 设备
  let autoDetect = true;
  let detectTimer = null;
  let bootFile = null;               // { name, path, size, sha256, parsed }
  let px4File = null;
  let bootAddress = 0x08000000;
  let appAddress = 0x08020000;
  let blLink = null;                 // SerialLink（bootloader 裸流）
  let blPortLabel = '';
  let flashing = false;
  let aborted = false;
  let active = false;
  let logLines = 0;
  // 自动烧录：DFU 设备出现时武装，烧过或掉线即解除；冷却期防止写完后设备
  // 又回 DFU（例如 BOOT 键没松）时立刻重写一遍形成死循环。
  let autoFlashArmed = false;
  let autoFlashCooldownUntil = 0;
  let lastFirmwareChangeAt = 0;
  // 操作员点过「取消选择」后，这次插入的设备就不再自动烧；拔掉重插才恢复。
  let autoFlashDismissed = false;

  const opts = {
    erase: true,
    verify: true,
    runAfter: true,
    fullVerify: false,
    usbDesc: false,
  };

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
      h('h2', {}, '生产烧录 ', h('em', { text: 'Bootloader / PX4' })),
      h('p', { text: '参考生产烧录流程：USB DFU 或 PX4 串口 Bootloader。写操作会擦除固件区；自动模式下检测到 DFU 设备且固件已选好就会直接开始，不再弹确认，请先核对文件。' })),
    h('div', { class: 'spacer' }),
    modeSeg,
  );

  // ---- USB DFU 卡片 ----------------------------------------------------

  const detectCheck = h('input', { type: 'checkbox', checked: true });
  const dfuDeviceBox = h('div', { class: 'device-box' });
  const detectBtn = h('button', { class: 'btn sm', text: '检测 / 刷新' });
  const chooseDfuBtn = h('button', { class: 'btn sm primary', text: '选择 DFU 设备' });
  const dropDfuBtn = h('button', { class: 'btn sm ghost', text: '取消选择' });

  const dfuCard = h('div', { class: 'card flash-card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'fc-title' },
        h('span', { class: 'num', text: '1' }),
        h('h3', { text: 'USB DFU 设备' }),
        h('div', { class: 'spacer' }),
        h('label', { class: 'check' }, detectCheck, '自动检测'))),
    h('div', { class: 'card-body' },
      dfuDeviceBox,
      h('div', { class: 'row' }, detectBtn, chooseDfuBtn, h('div', { class: 'spacer' }), dropDfuBtn),
      h('div', { class: 'flash-note' },
        h('b', { text: 'Windows 驱动提示：' }),
        'WebUSB 访问 DFU 需要设备绑定 WinUSB 驱动（可用 Zadig 把 “STM32 BOOTLOADER” 设为 WinUSB）。'
        + '看不到设备时，请改用右侧「PX4 串口 Bootloader」路径。'),
    ),
  );

  // ---- Bootloader 固件卡片 --------------------------------------------

  const bootPath = h('input', { class: 'input', readonly: true, placeholder: 'bootloader.px4 / .bin / .hex / .dfu' });
  const bootSummary = h('div', { class: 'file-summary', text: '未选择文件' });
  const bootAddrInput = h('input', { class: 'input mono', value: hex(0x08000000) });
  const bootClearBtn = h('button', { class: 'link-btn muted', text: '清除' });
  const bootBrowseBtn = h('button', { class: 'btn sm primary', text: '浏览…' });

  const optErase = h('input', { type: 'checkbox', checked: true });
  const optVerify = h('input', { type: 'checkbox', checked: true });
  const optRun = h('input', { type: 'checkbox', checked: true });
  const optFull = h('input', { type: 'checkbox' });
  const optUsbDesc = h('input', { type: 'checkbox', disabled: true });

  const bootCard = h('div', { class: 'card flash-card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'fc-title' },
        h('span', { class: 'num', text: '2' }),
        h('h3', { text: 'Bootloader 固件' }),
        h('div', { class: 'spacer' }),
        bootClearBtn)),
    h('div', { class: 'card-body' },
      h('div', { class: 'file-row' }, bootPath, bootBrowseBtn),
      bootSummary,
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' },
          h('label', { text: '起始地址（裸 BIN）' }),
          bootAddrInput)),
      h('div', { class: 'option-list' },
        h('label', { class: 'check', title: '勾选后先擦除再写入；取消则只写不擦，仅空白区可用' }, optErase, '烧录前擦除 FLASH', h('small', { text: '（按 128 KB 扇区）' })),
        h('label', { class: 'check' }, optVerify, '校验写入内容'),
        h('label', { class: 'check' }, optRun, '烧录后运行'),
        h('label', { class: 'check', title: '串口路径用 GET_CRC 校验整片；DFU 回读并非所有实现都支持' }, optFull, '全片校验', h('small', { text: '（串口 CRC / DFU 尽力回读）' })),
        h('label', { class: 'check', title: 'DfuSe 标准不支持写 USB 描述符，需要厂商专用工具' }, optUsbDesc, '写入 USB 描述符', h('small', { text: '（需专用工具，暂不可用）' })),
      ),
      h('div', { class: 'hint-line' },
        'bootloader 只能走 DFU 路径写入（支持官方 .px4 / .bin / .hex / .dfu）；串口 Bootloader 只能写 PX4 应用。'
        + '同时选中 bootloader 和 PX4 时按产线流程执行：bootloader 用 STM32CubeProgrammer 写入并全片擦除，'
        + '复位进入 bootloader 后，应用按 QGroundControl 同款串口协议上传（比整包走 ROM DFU 快得多）。'
        + '未安装 STM32CubeProgrammer 时自动退回单次 DFU 写入两段。'),
    ),
  );

  // ---- PX4 固件卡片 ----------------------------------------------------

  const px4Path = h('input', { class: 'input', readonly: true, placeholder: 'px4_fmu-v6x_default.px4 / .bin' });
  const px4Summary = h('div', { class: 'file-summary', text: '未选择文件' });
  const px4AddrInput = h('input', { class: 'input mono', value: hex(0x08020000) });
  const px4ClearBtn = h('button', { class: 'link-btn muted', text: '清除' });
  const px4BrowseBtn = h('button', { class: 'btn sm primary', text: '浏览…' });
  const rebootBlBtn = h('button', { class: 'btn sm', text: '重启进入 Bootloader' });
  const openBlBtn = h('button', { class: 'btn sm', text: '连接 Bootloader 串口' });
  const closeBlBtn = h('button', { class: 'btn sm ghost', text: '断开' });
  const blStatus = h('div', { class: 'file-summary', text: 'Bootloader 串口未连接' });

  const px4Card = h('div', { class: 'card flash-card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'fc-title' },
        h('span', { class: 'num', text: '3' }),
        h('h3', { text: 'PX4 固件' }),
        h('div', { class: 'spacer' }),
        px4ClearBtn)),
    h('div', { class: 'card-body' },
      h('div', { class: 'file-row' }, px4Path, px4BrowseBtn),
      px4Summary,
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' },
          h('label', { text: '应用起始地址（裸 BIN，FMUv6X 默认 0x08020000）' }),
          px4AddrInput)),
      h('div', { class: 'divider' }),
      h('div', { class: 'row' }, rebootBlBtn, openBlBtn, closeBlBtn),
      blStatus,
      h('div', { class: 'hint-line' },
        '串口路径与 QGC 相同：先把飞控切到 bootloader，再选择出现的串口。'
        + '点击「重启进入 Bootloader」后飞控会重启，USB 串口可能重新枚举，等待 3 秒再点「连接 Bootloader 串口」。'),
    ),
  );

  // ---- PX4 官方固件卡片 ------------------------------------------------

  const fwState = { channels: [], loaded: false, loading: false, busy: false };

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

  const officialCard = h('div', { class: 'card official-card' },
    h('div', { class: 'card-head' },
      h('div', { class: 'fc-title' },
        h('span', { class: 'num wide', text: 'PX4' }),
        h('h3', { text: '官方固件（在线下载并烧录）' }),
        h('div', { class: 'spacer' }),
        fwRefreshBtn)),
    h('div', { class: 'official-body' },
      h('div', { class: 'row fw-row' },
        fwChannelSelect,
        fwInfo,
        h('label', { class: 'check fw-boot-check', title: 'DFU 路径会先写 bootloader 再写应用；串口路径只写应用' },
          fwBootCheck, '同时更新 Bootloader'),
        h('div', { class: 'spacer' }),
        fwFillBtn, fwFlashBtn),
      h('div', { class: 'fw-progress' },
        h('div', { class: 'progress-track' }, fwBar),
        fwPct),
      h('div', { class: 'row' }, fwStatus),
      h('div', { class: 'hint-line' },
        '与 QGroundControl 同源：从 PX4 构建服务器 px4-travis.s3.amazonaws.com 下载 px4_fmu-v6x 固件。'
        + '首次下载受线路影响可能需要数分钟，之后同一通道复用本地缓存（几秒）。'
        + '下载完成后自动填到下方「Bootloader / PX4 固件」卡片，再点「开始烧录」直接执行（不再弹确认）；'
        + '「下载并烧录」会在检测到 DFU 设备或 Bootloader 串口后直接开始写入。'),
    ),
  );

  // ---------------------------------------------------------------------
  // 运行卡片
  // ---------------------------------------------------------------------

  const channelSelect = h('select', { class: 'select', style: 'width:150px' },
    h('option', { value: 'dfu', text: 'USB DFU' }),
    h('option', { value: 'serial', text: '串口 Bootloader' }));
  const channelRow = h('div', { class: 'row hidden', style: 'gap:8px' },
    h('span', { class: 'hint-line', text: '烧录通道' }), channelSelect,
    h('span', { class: 'hint-line', text: '手动模式可指定通道；自动模式优先 DFU' }));
  const startBtn = h('button', { class: 'btn green lg', text: '⇩ 开始烧录（自动顺序）' });
  const stopBtn = h('button', { class: 'btn danger', text: '中止', disabled: true });
  const clearLogBtn = h('button', { class: 'btn sm ghost', text: '清空日志' });
  const pctNode = h('div', { class: 'pct', text: '0%' });
  const progressBar = h('div', { class: 'progress-bar' });
  const stageNode = h('div', { class: 'fp-label', text: '就绪' });
  const progressWrap = h('div', { class: 'flash-progress' },
    h('div', { class: 'fp-top' }, stageNode, pctNode),
    h('div', { class: 'progress-track' }, progressBar));
  const logNode = h('div', { class: 'flash-log' });
  const planLine = h('div', { class: 'hint-line', style: 'margin-top:7px' });

  function buildRunCard() {
    return h('div', { class: 'card flash-run' },
      h('div', { class: 'flash-run-head' },
        h('div', { class: 'fc-title' },
          h('span', { class: 'num', text: '4' }),
          h('h3', { text: '执行烧录' })),
        h('div', { class: 'spacer' }),
        clearLogBtn, stopBtn, startBtn),
      channelRow,
      progressWrap,
      planLine,
      logNode);
  }

  // ---------------------------------------------------------------------
  // 日志 / 进度
  // ---------------------------------------------------------------------

  function log(level, message) {
    const cls = level === 'ok' ? 'l-ok' : level === 'warn' ? 'l-warn' : level === 'err' ? 'l-err' : level === 'debug' ? 'l-dim' : 'l-info';
    const t = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const line = h('div', { class: cls, text: `[${p(t.getHours())}:${p(t.getMinutes())}:${p(t.getSeconds())}] ${message}` });
    logNode.append(line);
    logLines++;
    while (logNode.childElementCount > 500) logNode.firstChild.remove();
    logNode.scrollTop = logNode.scrollHeight;
  }

  function setProgress(written, total, label) {
    const pct = total > 0 ? Math.min(100, Math.round((written / total) * 100)) : 0;
    progressBar.style.width = `${pct}%`;
    pctNode.textContent = `${pct}%`;
    if (label) stageNode.textContent = label;
  }

  function setProgressState(state) {
    progressWrap.classList.toggle('done', state === 'done');
    progressWrap.classList.toggle('failed', state === 'failed');
  }

  function setFlashing(on) {
    flashing = on;
    startBtn.disabled = on;
    stopBtn.disabled = !on;
    bootBrowseBtn.disabled = on;
    px4BrowseBtn.disabled = on;
    rebootBlBtn.disabled = on;
    openBlBtn.disabled = on;
    closeBlBtn.disabled = on;
    chooseDfuBtn.disabled = on;
    detectBtn.disabled = on;
    channelSelect.disabled = on;
    startBtn.textContent = on ? '烧录中…' : '⇩ 开始烧录（自动顺序）';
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
  async function installFirmwareEntry(kind, file) {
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
          + '看起来是 PX4 应用固件，请放到第 3 张卡片');
      }
      const first = segs[0].address;
      const lastSeg = segs[segs.length - 1];
      const end = lastSeg.address + lastSeg.data.length;
      if (first < bootAddress || end > bootAddress + 0x20000) {
        throw new Error(`bootloader 数据地址 ${hex(first)}–${hex(end)} 超出 `
          + `${hex(bootAddress)}–${hex(bootAddress + 0x1ffff)}；请确认选的是 bootloader 专用文件、起始地址正确`);
      }
      bootFile = { ...file, parsed, segments: segs };
      bootPath.value = file.path || file.name;
      renderFileSummary(bootSummary, bootFile, 'boot');
      log('info', `已载入 bootloader：${file.name}（${fmtBytes(file.size)}，${segs.length} 段 / ${fmtBytes(bytes)}）`);
    } else {
      px4File = { ...file, parsed };
      px4Path.value = file.path || file.name;
      renderFileSummary(px4Summary, px4File, 'px4');
      log('info', `已载入 PX4 固件：${file.name}（${fmtBytes(file.size)}）`);
    }
    updatePlan();
    lastFirmwareChangeAt = Date.now();
    return kind === 'boot' ? bootFile : px4File;
  }

  async function pickFirmware(kind) {
    try {
      const path = await window.native.pickFile({ title: kind === 'boot' ? '选择 Bootloader 固件' : '选择 PX4 固件', filters: DFU_FILTERS });
      if (!path) return;
      const file = await window.native.readFile(path);
      await installFirmwareEntry(kind, file);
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
    if (kind === 'px4' && entry.parsed.format === 'px4') {
      const bid = entry.parsed.meta?.board_id;
      if (bid !== undefined) node.append(h('div', { text: `board_id=${bid}（串口烧录前会与 bootloader 核对）` }));
    }
  }

  function clearFile(kind) {
    if (flashing) return;
    if (kind === 'boot') {
      bootFile = null; bootPath.value = ''; bootSummary.classList.remove('ok'); bootSummary.textContent = '未选择文件';
    } else {
      px4File = null; px4Path.value = ''; px4Summary.classList.remove('ok'); px4Summary.textContent = '未选择文件';
    }
    updatePlan();
    lastFirmwareChangeAt = Date.now();
  }

  bootBrowseBtn.addEventListener('click', () => pickFirmware('boot'));
  px4BrowseBtn.addEventListener('click', () => pickFirmware('px4'));
  bootClearBtn.addEventListener('click', () => clearFile('boot'));
  px4ClearBtn.addEventListener('click', () => clearFile('px4'));

  bootAddrInput.addEventListener('change', () => {
    const v = parseHexAddress(bootAddrInput.value);
    if (v === null) { bootAddrInput.value = hex(bootAddress); toast('起始地址格式无效（示例 0x08000000）', 'warn'); return; }
    bootAddress = v;
    bootAddrInput.value = hex(v);
  });
  px4AddrInput.addEventListener('change', () => {
    const v = parseHexAddress(px4AddrInput.value);
    if (v === null) { px4AddrInput.value = hex(appAddress); toast('应用地址格式无效（示例 0x08020000）', 'warn'); return; }
    appAddress = v;
    px4AddrInput.value = hex(v);
  });

  // ---------------------------------------------------------------------
  // DFU 设备
  // ---------------------------------------------------------------------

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
      if (!dfuInfo.trusted) {
        dfuDeviceBox.append(h('div', { class: 'flash-note danger', style: 'margin-top:8px' },
          '这不是已知的 PX4/STM32 厂商（0x0483 / 0x26ac / 0x3185）。'
          + '自动模式不会选中它；若仍要烧录，请确认它就是待烧的飞控 bootloader。'));
      }
    } else if (!hasWebUsb()) {
      dfuDeviceBox.append(h('div', { class: 'device-empty', text: '当前环境不支持 WebUSB' }));
    } else {
      dfuDeviceBox.append(
        h('div', { class: 'device-empty', text: '未发现已授权的 DFU 设备' }),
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
    try {
      let devices = await getGrantedDfuDevices();
      if (!devices.length && prompt) {
        try {
          const dev = await requestDfuDevice();
          if (dev) devices = [dev];
        } catch (err) {
          if (err?.name !== 'NotFoundError') log('warn', `选择 USB 设备失败：${err.message || err}`);
        }
      }
      // 已知厂商优先；自动轮询只接受已知厂商，避免把固件写进键盘/摄像头等 DFU 设备
      devices.sort((a, b) => Number(isTrustedDfuVendor(b)) - Number(isTrustedDfuVendor(a)));
      const trusted = devices.filter(isTrustedDfuVendor);
      otherDfu = devices.filter((d) => !isTrustedDfuVendor(d));
      const chosen = trusted[0] || (prompt ? devices[0] : null);
      if (chosen) {
        const changed = dfuDevice !== chosen;
        dfuDevice = chosen;
        dfuInfo = describeUsb(dfuDevice);
        if (changed) {
          log(dfuInfo.trusted ? 'ok' : 'warn',
            `发现 DFU 设备：${dfuInfo.name || '未命名'}（${dfuInfo.vidPid}）`
            + (dfuInfo.trusted ? '' : ' —— 厂商未知，自动模式不会选它'));
          // 新设备（或重新插入）才武装自动烧录；冷却期内出现的不自动写。
          autoFlashArmed = !autoFlashDismissed && dfuInfo.trusted && Date.now() >= autoFlashCooldownUntil;
        }
      } else {
        if (dfuDevice) log('warn', 'DFU 设备已不在位（可能已跳转运行）');
        dfuDevice = null;
        dfuInfo = null;
        autoFlashArmed = false;
        autoFlashDismissed = false;
      }
    } catch (err) {
      log('warn', `DFU 检测失败：${err.message || err}`);
    }
    renderDfu();
    if (autoFlashArmed && dfuDevice) maybeAutoFlash();
  }

  function maybeAutoFlash() {
    if (!autoFlashArmed) return;
    if (mode !== 'auto' || flashing || fwState.busy) return;
    if (!dfuDevice || !dfuInfo?.trusted) return;
    if (!bootFile && !px4File) return; // 等固件选好；每 2.5 s 轮询会再检查
    // 刚选完文件先等 4 s，给操作员留出再选另一个文件（boot + 应用）的时间。
    if (Date.now() - lastFirmwareChangeAt < 4000) return;
    autoFlashArmed = false;
    log('warn', '自动模式：DFU 设备与固件都就绪，直接开始烧录（不弹确认）');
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
    autoFlashArmed = false;
    autoFlashDismissed = true;
    log('info', '已取消 DFU 设备选择（本次插入不再自动烧录）');
    renderDfu();
  });

  function scheduleDetect() {
    if (detectTimer) { clearInterval(detectTimer); detectTimer = null; }
    if (active && autoDetect) {
      detectTimer = setInterval(() => { if (active && autoDetect && !flashing) detectDfu(); }, 2500);
    }
  }

  // ---------------------------------------------------------------------
  // Bootloader 串口
  // ---------------------------------------------------------------------

  function renderBlStatus() {
    clear(blStatus);
    blStatus.classList.toggle('ok', !!blLink?.isOpen);
    if (blLink?.isOpen) {
      blStatus.textContent = `已连接 ${blPortLabel || '串口'} @ 115200（裸流模式）`;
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
      log('ok', `Bootloader 串口已打开：${blPortLabel} @ 115200`);
      renderBlStatus();
      toast('Bootloader 串口已连接，可开始烧录', 'ok');
    } catch (err) {
      log('err', `打开 Bootloader 串口失败：${err.message || err}`);
      toast(`打开失败：${err.message || err}`, 'err', 5200);
    }
  }

  async function closeBootloaderSerial() {
    const link = blLink;
    blLink = null;
    if (link) {
      try { await link.close(); } catch (_) { /* noop */ }
      log('info', 'Bootloader 串口已关闭');
    }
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

  async function waitBootloaderLink(beforeKeys, timeoutMs = 25000) {
    const t0 = Date.now();
    let asked = false;
    while (Date.now() - t0 < timeoutMs) {
      if (aborted) return null;
      const ports = (await listSerialPorts()).filter((p) => !p.getInfo?.().bluetoothServiceClassId);
      const fresh = ports.filter((p) => !beforeKeys.has(portKey(p)));
      const px4Fresh = fresh.filter(looksPixhawkPort);
      const px4Known = ports.filter(looksPixhawkPort);
      const candidates = [...new Set([...px4Fresh, ...px4Known, ...fresh])];
      for (const port of candidates) {
        if (aborted) return null;
        const link = await probeBootloaderLink(port);
        if (link) return { port, link };
      }
      if (!asked && Date.now() - t0 > 1800) {
        asked = true;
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
      body: '将向飞控发送 MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN（param1=3）。飞控会重启，USB 串口可能重新枚举；'
        + '等待约 3 秒后点击「连接 Bootloader 串口」。此操作不写 Flash。',
      okText: '重启到 Bootloader', danger: true,
    });
    if (!yes) return;
    try {
      log('warn', '发送重启到 bootloader 命令…');
      await ctx.conn.reboot({ bootloader: true });
      log('ok', '命令已发送。等待飞控重启…');
      toast('已发送重启命令，等待 3 秒后连接 Bootloader 串口', 'ok', 5200);
    } catch (err) {
      log('err', `重启命令失败：${err.message || err}`);
      toast(`重启命令失败：${err.message || err}`, 'err');
      return;
    }
    setTimeout(async () => {
      try { await ctx.disconnect({ quiet: true }); } catch (_) { /* noop */ }
      log('info', '已释放 MAVLink 连接；请点击「连接 Bootloader 串口」');
    }, 1200);
  });

  openBlBtn.addEventListener('click', connectBootloaderSerial);
  closeBlBtn.addEventListener('click', closeBootloaderSerial);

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

  function syncFwButtons() {
    const idle = !flashing && !fwState.busy;
    fwChannelSelect.disabled = !idle;
    fwBootCheck.disabled = !idle;
    fwRefreshBtn.disabled = !idle || fwState.loading;
    fwFillBtn.disabled = !idle;
    fwFlashBtn.disabled = !idle;
    fwRefreshBtn.textContent = fwState.loading ? '查询中…' : '刷新信息';
  }

  async function loadReleases(force = false) {
    if (typeof window.native?.listFirmwareReleases !== 'function') {
      setFwStatus('在线固件功能需要桌面版（Electron）环境', 'err');
      return;
    }
    if (fwState.loading) return;
    fwState.loading = true;
    syncFwButtons();
    setFwStatus('正在查询 PX4 构建服务器（与 QGC 同源）…');
    try {
      const res = await window.native.listFirmwareReleases({ force });
      fwState.channels = Array.isArray(res?.channels) ? res.channels : [];
      fwState.loaded = fwState.channels.some((c) => c.app?.ok || c.bootloader?.ok);
      updateFwInfo();
      if (!res?.ok) {
        setFwStatus(res?.error || 'PX4 构建服务器不可达', 'err');
      } else {
        setFwStatus('已连接 PX4 构建服务器：下载地址与 QGroundControl 相同', 'ok');
      }
    } catch (err) {
      setFwStatus(`查询构建服务器失败：${err.message || err}`, 'err');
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
        log('warn', '没有等到 Bootloader 串口，再尝试检测 DFU 设备');
      } catch (err) {
        log('warn', `重启到 bootloader 失败：${err.message || err}`);
      }
    }
    await detectDfu();
    return dfuDevice ? 'dfu' : null;
  }

  async function downloadAndUse({ flash }) {
    if (flashing || fwState.busy) return;
    if (fwState.loading) { toast('构建信息还在查询，请稍候', 'warn'); return; }
    const channel = fwChannelSelect.value;
    const name = channelLabel();

    fwState.busy = true;
    startBtn.disabled = true;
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
      log('ok', `官方应用固件已填入第 3 张卡片${version ? `（${version}）` : ''}`);

      if (fwBootCheck.checked) {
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
        log('info', '未勾选「同时更新 Bootloader」，只更新 PX4 应用');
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
        toast('固件已填入，但未检测到 DFU 设备或 Bootloader 串口；连接后点「开始烧录」', 'warn', 6500);
        log('warn', '官方固件已就绪；请选择 DFU 设备或连接 Bootloader 串口后再开始烧录');
        dfuCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }
      log('info', `烧录通道：${target === 'dfu' ? 'USB DFU' : '串口 Bootloader'}（${name}）`);
      fwState.busy = false;
      syncFwButtons();
      await startFlash();
    } catch (err) {
      setFwStatus(`下载 / 准备烧录失败：${err.message || err}`, 'err');
      log('err', `官方固件流程失败：${err.message || err}`);
      toast(`官方固件流程失败：${err.message || err}`, 'err', 6000);
    } finally {
      fwState.busy = false;
      startBtn.disabled = flashing;
      syncFwButtons();
    }
  }

  fwChannelSelect.addEventListener('change', () => { updateFwInfo(); syncFwButtons(); });
  fwRefreshBtn.addEventListener('click', () => loadReleases(true));
  fwFillBtn.addEventListener('click', () => downloadAndUse({ flash: false }));
  fwFlashBtn.addEventListener('click', () => downloadAndUse({ flash: true }));

  if (typeof window.native?.onFirmwareProgress === 'function') {
    window.native.onFirmwareProgress((info) => {
      if (!fwState.busy || !info) return;
      const label = info.kind === 'bootloader' ? 'Bootloader' : '应用固件';
      const size = info.total > 0
        ? `${fmtBytes(info.received)} / ${fmtBytes(info.total)}`
        : fmtBytes(info.received);
      setFwStatus(`正在下载${label} ${size}…`);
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
    channelRow.classList.toggle('hidden', next !== 'manual');
    updatePlan();
  }
  modeButtons.auto.addEventListener('click', () => setMode('auto'));
  modeButtons.manual.addEventListener('click', () => setMode('manual'));
  channelSelect.addEventListener('change', () => { manualChannel = channelSelect.value; updatePlan(); });

  function currentChannel() {
    if (mode === 'manual') return manualChannel;
    if (dfuDevice) return 'dfu';
    if (blLink?.isOpen) return 'serial';
    return dfuDevice ? 'dfu' : 'serial';
  }

  function updatePlan() {
    const ch = currentChannel();
    const autoIdle = mode === 'auto' && !dfuDevice && !blLink?.isOpen;
    const chName = autoIdle ? '自动（优先 DFU，否则串口 Bootloader）'
      : `${ch === 'dfu' ? 'USB DFU' : '串口 Bootloader'}${mode === 'auto' ? '（自动）' : '（手动）'}`;
    const parts = [`通道：${chName}`];
    if (ch === 'dfu') parts.push(dfuDevice ? `设备 ${dfuInfo?.name || 'DFU'}` : '未选择 DFU 设备');
    else parts.push(blLink?.isOpen ? `串口 ${blPortLabel}` : 'Bootloader 串口未连接');
    parts.push(bootFile ? `Bootloader ${bootFile.name}` : 'Bootloader 未选');
    parts.push(px4File ? `PX4 ${px4File.name}` : 'PX4 未选');
    planLine.textContent = parts.join(' · ');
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
    if (px4File.parsed.format === 'px4') return px4File.parsed.image;
    if (px4File.parsed.format === 'bin') return px4File.parsed.segments[0]?.data || null;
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
   * dfuIDLE。这里用 WebUSB 发 DFU_DETACH 让芯片复位并运行新 bootloader。
   */
  async function detachDfuToRun() {
    const deadline = Date.now() + 12000;
    let lastErr = '';
    while (Date.now() < deadline) {
      let devices = [];
      try { devices = await getGrantedDfuDevices(); } catch (_) { devices = []; }
      // 同一颗芯片在重枚举后可能留下失效的旧句柄：每轮把所有候选都试一遍。
      const ordered = [
        ...devices.filter((d) => d.vendorId === 0x0483 && d.productId === 0xdf11),
        ...devices.filter((d) => !(d.vendorId === 0x0483 && d.productId === 0xdf11) && isTrustedDfuVendor(d)),
        ...devices.filter((d) => !isTrustedDfuVendor(d)),
      ];
      for (const dev of ordered) {
        const session = new DfuSession(dev, (level, msg) => log(level, msg));
        try {
          let st = await session.open();
          // CLI 的 -v 是 UPLOAD 回读，结束时设备停在 dfuUPLOAD_IDLE；先 ABORT 回
          // dfuIDLE，DETACH 才会被 ROM 接受。在非 IDLE 状态下硬发 DETACH 会让
          // 这颗 ROM 卡死（USB 不响应，只能拔插），所以状态不对就宁可不动。
          if (st.state !== 0 && st.state !== 2) {
            try { await session.abort(); st = await session.getStatus(); } catch (_) { /* 见下 */ }
          }
          if (st.state !== 0 && st.state !== 2) {
            lastErr = `设备状态 ${st.state}，不发 DETACH（避免卡死）`;
            try { await session.close(); } catch (_) { /* noop */ }
            continue;
          }
          await session.detach();
          await session.close();
          log('ok', '已发送 DFU_DETACH，bootloader 开始运行');
          return true;
        } catch (err) {
          lastErr = String(err.message || err);
          try { await session.close(); } catch (_) { /* noop */ }
        }
      }
      await sleep(500);
    }
    log('warn', `DFU_DETACH 未成功${lastErr ? `：${lastErr}` : ''}；继续等待 bootloader 串口`);
    return false;
  }

  /**
   * QGC 式产线流程：
   * 1) STM32CubeProgrammer 以 -e all 全片擦除并写入 bootloader；
   * 2) 发出 DFU_DETACH，bootloader 重新枚举成串口，等待它应答 GET_SYNC；
   * 3) 用 QGC 上传协议写应用（CHIP_ERASE → PROG_MULTI 252 B → GET_CRC）。
   * 应用走 USB CDC 串口，比整包 1.9 MB 走 ROM DFU 快得多。
   */
  async function flashCubeThenSerial(started) {
    const image = serialImage();
    if (!image) throw new Error('PX4 文件不能走串口 bootloader（只支持 .px4 / .bin）');
    const bin = bootBinary();
    if (!bin) throw new Error('bootloader 文件地址异常，无法拼成连续 BIN；请改用 DFU 路径');

    const expectedBoardId = px4File?.parsed?.format === 'px4'
      ? (px4File.parsed.meta?.board_id ?? null) : null;
    log('warn', '===== 产线流程：CubeProgrammer 写 bootloader（全片擦除）→ 串口上传应用 =====');
    log('info', `bootloader ${fmtBytes(bin.length)} 写入 ${hex(bootAddress)}；`
      + `应用 ${fmtBytes(image.length)} 随后走串口，board_id=${expectedBoardId ?? '不校验'}`);

    // CLI 会让 DFU 设备消失再以 bootloader 串口出现：先记下现有端口，
    // 等新端口（或重新应答 GET_SYNC 的旧端口）。
    const beforeKeys = new Set((await listSerialPorts()).map(portKey));

    let lastLine = '';
    let phase = '擦除';
    const off = window.native.onCubeCliProgress((line) => {
      if (line === lastLine) return;   // 进度条原地刷新，重复行不再刷屏
      lastLine = line;
      log('info', `[Cube] ${line}`);
      if (/download|writing/i.test(line)) phase = '写入';
      else if (/eras/i.test(line)) phase = '擦除';
      const m = /(\d{1,3})\s*%/.exec(line);
      if (m) {
        const pct = Math.min(99, Number(m[1]));
        setProgress(pct, 100, `CubeProgrammer · ${phase} bootloader ${pct}%`);
      }
    });
    setProgress(0, 100, 'CubeProgrammer · 全片擦除 + 写 bootloader（请勿断电）');
    stageNode.textContent = 'CubeProgrammer · 写 bootloader';

    let res;
    try {
      res = await window.native.flashBootloaderCli({ data: bin, address: bootAddress });
    } finally {
      try { off(); } catch (_) { /* noop */ }
    }
    if (aborted) throw new Error('已中止（bootloader 已写入，应用未写入）');
    if (!res?.ok) {
      log('warn', 'CLI 失败提示：确认板子处于 ROM DFU（设备管理器里应为 STM32 Bootloader / DFU in FS Mode，'
        + 'VID 0483:PID DF11），必要时按住 BOOT 重新上电再试。');
      throw new Error(`STM32CubeProgrammer 写 bootloader 失败（code=${res?.code ?? '?'}）：`
        + (res?.error || '详见上方 [Cube] 日志'));
    }
    log('ok', `bootloader 写入完成（${fmtBytes(bin.length)}），镜像已通过 CLI 校验`);

    stageNode.textContent = '复位运行 bootloader';
    await detachDfuToRun();

    setProgress(0, image.length, '等待 bootloader 串口（约 3–10 s）…');
    stageNode.textContent = '等待 bootloader 串口';
    const found = await waitBootloaderLink(beforeKeys, 30000);
    if (!found) {
      throw new Error('bootloader 已写入，但 30 s 内没等到它的串口应答。'
        + '如果设备管理器里仍显示 STM32 Bootloader，说明板子还停在 DFU（BOOT 键被按住 / 跳线未拔）：'
        + '松开后复位或重新上电，再点「开始烧录」重走一遍');
    }
    adoptBootloaderLink(found.link, found.port);
    stageNode.textContent = '串口 · 擦除并写入 PX4 应用';

    // bootloader 的写指针初值是 fw_size，PROG_MULTI 之前必须先 CHIP_ERASE（否则一律回 INVALID），
    // QGC 的 px_uploader 也是每次都擦。这里擦的是应用区，不会碰刚写好的 bootloader。
    log('info', '按 QGC 流程：先 CHIP_ERASE 清应用区，再 PROG_MULTI 写应用（252 B/包）');
    setProgress(0, image.length, `串口 · 擦除应用区（约 15 s）…`);
    const r = await flashPx4(found.link, image, {
      expectedBoardId,
      verify: opts.verify,
      runAfter: opts.runAfter,
      erase: true,
      onProgress: (w) => setProgress(w, image.length,
        `串口 · 写入 PX4 应用（${fmtBytes(w)} / ${fmtBytes(image.length)}）`),
      log: (level, msg) => log(level === 'info' ? 'info' : level, msg),
      aborted: () => aborted,
    });
    setProgress(image.length, image.length, '烧录完成：Bootloader + PX4 应用');
    setProgressState('done');
    log('ok', `产线流程完成：board_id=${r.device.boardId}，应用 ${r.bytes} 字节，`
      + `总耗时 ${((Date.now() - started) / 1000).toFixed(1)} s`);
    toast('Bootloader + PX4 应用烧录完成', 'ok', 4500);
    ctx.status('烧录完成，等待飞控重启', 'ok');
    if (opts.runAfter) {
      await sleep(800);
      await closeBootloaderSerial();
    }
  }

  // ---------------------------------------------------------------------
  // 开始烧录
  // ---------------------------------------------------------------------

  async function startFlash({ auto = false } = {}) {
    if (flashing) return;
    if (fwState.busy) { toast('官方固件还在下载，请稍候再开始烧录', 'warn'); return; }
    const ch = currentChannel();

    if (!bootFile && !px4File) { toast('请先选择 Bootloader 或 PX4 固件', 'warn'); return; }
    if (ch === 'dfu' && !dfuDevice) {
      toast('未选择 USB DFU 设备；请点「选择 DFU 设备」，或切到串口 Bootloader', 'warn', 4500);
      return;
    }
    if (ch === 'serial') {
      if (!px4File) { toast('串口 Bootloader 只能写 PX4 应用，请选择 PX4 固件', 'warn'); return; }
      if (!serialImage()) {
        toast('串口 Bootloader 只接受 .px4 包或裸 .bin；HEX/DFU 请走 DFU 路径', 'err', 5200);
        return;
      }
      if (!blLink?.isOpen) { toast('请先连接 Bootloader 串口', 'warn'); return; }
      if (bootFile) {
        log('warn', '串口路径只能写应用区：已选 bootloader 文件会被忽略（需要更新 bootloader 请走 USB DFU）');
      }
    }

    if (ch === 'dfu' && dfuInfo && !dfuInfo.trusted) {
      log('warn', `DFU 设备 ${dfuInfo.name || '未命名'}（${dfuInfo.vidPid}）厂商未知；`
        + '这是你手动选择的设备，按当前选择写入');
    }

    let segs = [];
    let useCubeFlow = false;
    if (ch === 'dfu') {
      // 同时写 bootloader + 应用，且本机装了 STM32CubeProgrammer：
      // 走产线流程（CLI 全片擦除写 bootloader → 复位 → 串口按 QGC 协议写应用）。
      useCubeFlow = Boolean(bootFile && px4File && serialImage() && bootBinary()
        && await cubeCliAvailable());
      if (!useCubeFlow) {
        segs = buildDfuSegments();
        if (!segs.length) { toast('没有可写入的段', 'err'); return; }
        const overlap = findOverlap(segs);
        if (overlap) {
          toast(`写入段地址重叠：${hex(overlap.prev.address)}+${overlap.prev.data.length} 与 ${hex(overlap.next.address)}；`
            + '请只选 bootloader 或 PX4 其中一个', 'err', 5200);
          return;
        }
        const badApp = px4File && !px4File.parsed.image
          ? segs.find((s) => s.source === 'px4' && s.address < appAddress) : null;
        if (badApp) {
          toast(`PX4 卡片的 HEX 数据从 ${hex(badApp.address)} 开始，落在应用区 ${hex(appAddress)} 之前；`
            + '请确认选的是链接到应用地址的固件（否则会覆盖 bootloader）', 'err', 6500);
          return;
        }
      }
    }

    // 不再弹确认框：点击「开始烧录」或自动模式检测到 DFU 后立即写入。
    // 写入前把实际动作打进日志，出问题时可以从日志回溯。
    log('warn', `===== 开始烧录（${auto ? '自动' : '手动'}，${ch === 'dfu'
      ? `USB DFU ${dfuInfo?.vidPid || ''}`
      : '串口 Bootloader'}）=====`);
    log('info', `设备：${ch === 'dfu'
      ? `${dfuInfo?.name || 'DFU'}（${dfuInfo?.vidPid || ''}）`
      : (blPortLabel || '串口')}`
      + ` · Bootloader ${bootFile ? bootFile.name : '不写'}`
      + ` · PX4 ${px4File ? px4File.name : '不写'}`);

    aborted = false;
    autoFlashArmed = false;
    setFlashing(true);
    setProgressState(null);

    const dfuBytes = useCubeFlow
      ? (bootBinary()?.length || 0) + (serialImage()?.length || 0)
      : segs.reduce((n, s) => n + s.data.length, 0);
    const appBytes = ch === 'serial' ? (serialImage()?.length || 0) : 0;
    setProgress(0, ch === 'dfu' ? dfuBytes : appBytes, '准备写入…');
    log('warn', `===== 开始烧录（${ch === 'dfu' ? 'USB DFU' : '串口 Bootloader'}）=====`);
    const started = Date.now();

    try {
      if (ch === 'dfu' && useCubeFlow) {
        await flashCubeThenSerial(started);
      } else if (ch === 'dfu') {
        // 没有 CubeProgrammer、或只选了其中一段：所有段都在同一个 ROM DFU 会话里写完再跳转。
        // 不再"先跳转、再用串口写应用"：只要旧应用还留在 Flash 里，bootloader
        // 就会直接启动它，串口阶段永远等不到 bootloader，板子还会停在半更新状态。
        const label = bootFile && px4File
          ? 'USB DFU · 写入 Bootloader + PX4 应用'
          : (bootFile ? 'USB DFU · 写入 Bootloader' : 'USB DFU · 写入 PX4 应用');
        setProgress(0, dfuBytes, `${label}（${fmtBytes(dfuBytes)}）`);
        await flashDfu(dfuDevice, segs.map((s) => ({ address: s.address, data: s.data })), {
          startAddress: bootAddress,
          // H7 的全片擦除在部分 ROM 版本上并不可靠，统一按 128 KB 扇区擦除，
          // 覆盖所选文件实际占用的地址范围（只选应用时不会碰 bootloader 区）。
          eraseMode: opts.erase ? 'pages' : 'none',
          pageSize: 0x20000,
          verify: opts.verify || opts.fullVerify,
          runAfter: opts.runAfter,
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
        if (opts.runAfter) setTimeout(() => detectDfu(), 1800);
      } else {
        const image = serialImage();
        if (!image) throw new Error('当前 PX4 文件不能走串口 bootloader（只支持 .px4 / .bin）');
        const expectedBoardId = px4File?.parsed?.format === 'px4'
          ? (px4File.parsed.meta?.board_id ?? null) : null;
        log('info', `写入镜像 ${fmtBytes(image.length)}，board_id=${expectedBoardId ?? '不校验'}`);
        setProgress(0, image.length, `串口 · 写入 PX4 应用（0 B / ${fmtBytes(image.length)}）`);
        const res = await flashPx4(blLink, image, {
          expectedBoardId,
          verify: opts.verify,
          runAfter: opts.runAfter,
          onProgress: (w) => setProgress(w, image.length,
            `串口 · 写入 PX4 应用（${fmtBytes(w)} / ${fmtBytes(image.length)}）`),
          log: (level, msg) => log(level === 'info' ? 'info' : level, msg),
          aborted: () => aborted,
        });
        setProgress(image.length, image.length, '烧录完成：PX4 应用');
        setProgressState('done');
        log('ok', `串口烧录完成：board_id=${res.device.boardId}，${res.bytes} 字节，`
          + `${((Date.now() - started) / 1000).toFixed(1)} s`);
        toast('PX4 固件烧录完成', 'ok', 4500);
        ctx.status('PX4 烧录完成，等待飞控重启', 'ok');
        if (opts.runAfter) {
          await sleep(800);
          await closeBootloaderSerial();
        }
      }
      log('ok', '===== 烧录流程结束 =====');
      log('info', '提示：重新连接飞控后，用「基础测试 / 启动日志」确认新固件正常启动。');
    } catch (err) {
      // 失败/中止时保留中断处的百分比：进度条停在哪里，操作员就知道写到了哪里。
      setProgressState('failed');
      if (aborted) {
        stageNode.textContent = '已中止（Flash 可能半写）';
        log('warn', '烧录已被操作员中止。Flash 可能处于半写状态，请重新完整烧录。');
        toast('已中止烧录；请重新完整烧录', 'warn', 5200);
        ctx.status('烧录中止（可能半写）', 'err');
      } else {
        stageNode.textContent = '烧录失败';
        log('err', `烧录失败：${err.message || err}`);
        if (ch === 'dfu' && /DFU|errVENDOR|transfer error/i.test(String(err.message || err))) {
          log('warn', 'DFU 设备可能已进入错误/无响应状态：拔掉 USB，重新按住 BOOT 上电进入 DFU 后再试。');
        }
        toast(`烧录失败：${err.message || err}`, 'err', 6000);
        ctx.status(`烧录失败：${err.message || err}`, 'err');
      }
    } finally {
      setFlashing(false);
      // 烧完先冷却：若板子又回到 DFU（比如 BOOT 键没松），不要在下一轮轮询里
      // 立刻再写一遍；重新插拔才会再次自动烧录。
      autoFlashArmed = false;
      autoFlashCooldownUntil = Date.now() + 8000;
    }
  }

  startBtn.addEventListener('click', () => startFlash());
  stopBtn.addEventListener('click', () => {
    if (!flashing) return;
    aborted = true;
    log('warn', '操作员点击中止…（等待当前块结束）');
    stopBtn.disabled = true;
  });
  clearLogBtn.addEventListener('click', () => { clear(logNode); logLines = 0; });

  // 选项绑定
  optErase.addEventListener('change', () => { opts.erase = optErase.checked; });
  optVerify.addEventListener('change', () => { opts.verify = optVerify.checked; });
  optRun.addEventListener('change', () => { opts.runAfter = optRun.checked; });
  optFull.addEventListener('change', () => { opts.fullVerify = optFull.checked; });
  optUsbDesc.addEventListener('change', () => { opts.usbDesc = optUsbDesc.checked; });

  // ---------------------------------------------------------------------
  // 初始化
  // ---------------------------------------------------------------------

  root.append(h('div', { class: 'flash-view' },
    hero,
    officialCard,
    h('div', { class: 'flash-grid' }, dfuCard, bootCard, px4Card),
    buildRunCard(),
  ));

  updateFwInfo();
  renderDfu();
  renderBlStatus();
  setMode('auto');
  log('info', '烧录页就绪。写 Flash 前请先核对文件、通道与地址；点击「开始烧录」会直接写入，不再弹确认。');
  log('info', 'DFU 路径需要 Windows 已绑定 WinUSB 驱动；串口路径需要飞控处于 bootloader。');
  log('info', '「官方固件」从 PX4 构建服务器（与 QGC 同源）拉取 px4_fmu-v6x 固件，下载后直接填入卡片。');
  cubeCliAvailable().then((ok) => {
    if (ok) log('ok', '检测到 STM32CubeProgrammer：同时选中 bootloader + PX4 时，'
      + 'bootloader 用它全片擦除写入，复位后应用走 QGC 同款串口上传（比整包 DFU 快）。');
  });

  return {
    element: root,
    activate() {
      active = true;
      scheduleDetect();
      updatePlan();
      if (!fwState.loaded && !fwState.loading) loadReleases();
    },
    deactivate() {
      active = false;
      if (detectTimer) { clearInterval(detectTimer); detectTimer = null; }
    },
  };
}
