'use strict';

import { ctx, describePort, looksPixhawkPort } from '../ui/session.js';
import { parseFirmware, summarizeFirmware } from '../core/firmware.js';
import {
  flashDfu, getGrantedDfuDevices, requestDfuDevice, describeUsb, hasWebUsb, isTrustedDfuVendor,
} from '../core/dfu.js';
import { flashPx4, Px4Bootloader } from '../core/px4boot.js';
import { SerialLink } from '../core/link.js';
import { h, clear, fmtBytes, fmtStamp, hex, parseHexAddress } from '../ui/dom.js';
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
      h('p', { text: '参考生产烧录流程：USB DFU 或 PX4 串口 Bootloader。写操作会擦除固件区，必须人工确认后执行。' })),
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
        h('label', { class: 'check', title: '勾选后先擦除再写入；取消则只写不擦，仅空白区可用' }, optErase, '烧录前擦除 FLASH', h('small', { text: '（bootloader 全片 / 应用按区）' })),
        h('label', { class: 'check' }, optVerify, '校验写入内容'),
        h('label', { class: 'check' }, optRun, '烧录后运行'),
        h('label', { class: 'check', title: '串口路径用 GET_CRC 校验整片；DFU 回读并非所有实现都支持' }, optFull, '全片校验', h('small', { text: '（串口 CRC / DFU 尽力回读）' })),
        h('label', { class: 'check', title: 'DfuSe 标准不支持写 USB 描述符，需要厂商专用工具' }, optUsbDesc, '写入 USB 描述符', h('small', { text: '（需专用工具，暂不可用）' })),
      ),
      h('div', { class: 'hint-line' },
        'bootloader 只能走 DFU 路径写入（支持官方 .px4 / .bin / .hex / .dfu）；串口 Bootloader 只能写 PX4 应用。'
        + '同时选择 bootloader 和 PX4 时，会先写 bootloader、自动跳转运行，再用 bootloader 串口写应用。'),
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
      h('div', { class: 'flash-progress' },
        h('div', { class: 'progress-track' }, progressBar), pctNode),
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

  function setProgress(written, total) {
    const pct = total > 0 ? Math.min(100, Math.round((written / total) * 100)) : 0;
    progressBar.style.width = `${pct}%`;
    pctNode.textContent = `${pct}%`;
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
  }

  // ---------------------------------------------------------------------
  // 固件文件
  // ---------------------------------------------------------------------

  async function pickFirmware(kind) {
    try {
      const path = await window.native.pickFile({ title: kind === 'boot' ? '选择 Bootloader 固件' : '选择 PX4 固件', filters: DFU_FILTERS });
      if (!path) return;
      const file = await window.native.readFile(path);
      let parsed;
      try {
        parsed = await parseFirmware(file);
      } catch (err) {
        throw new Error(`固件解析失败：${err.message || err}`);
      }
      if (kind === 'boot') {
        const img = parsed.image || (parsed.segments.length === 1 ? parsed.segments[0].data : null);
        if (!img || !img.length) {
          throw new Error('bootloader 文件没有可写入的镜像');
        }
        if (img.length > 0x20000) {
          throw new Error(`这个文件有 ${fmtBytes(img.length)}，超过 bootloader 区 128 KB；`
            + '看起来是 PX4 应用固件，请放到第 3 张卡片');
        }
      }
      const entry = { ...file, parsed };
      if (kind === 'boot') {
        bootFile = entry;
        bootPath.value = path;
        renderFileSummary(bootSummary, entry, 'boot');
        log('info', `已载入 bootloader：${file.name}（${fmtBytes(file.size)}）`);
      } else {
        px4File = entry;
        px4Path.value = path;
        renderFileSummary(px4Summary, entry, 'px4');
        log('info', `已载入 PX4 固件：${file.name}（${fmtBytes(file.size)}）`);
      }
      updatePlan();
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
        dfuInfo.trusted ? null : h('div', { class: 'flash-note danger', style: 'margin-top:8px' },
          '这不是已知的 PX4/STM32 厂商（0x0483 / 0x26ac / 0x3185）。'
          + '自动模式不会选中它；若仍要烧录，请确认它就是待烧的飞控 bootloader。'),
      );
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
        }
      } else {
        if (dfuDevice) log('warn', 'DFU 设备已不在位（可能已跳转运行）');
        dfuDevice = null;
        dfuInfo = null;
      }
    } catch (err) {
      log('warn', `DFU 检测失败：${err.message || err}`);
    }
    renderDfu();
  }

  detectCheck.addEventListener('change', () => {
    autoDetect = detectCheck.checked;
    scheduleDetect();
  });
  detectBtn.addEventListener('click', () => detectDfu({ prompt: true }));
  chooseDfuBtn.addEventListener('click', () => detectDfu({ prompt: true }));
  dropDfuBtn.addEventListener('click', () => {
    dfuDevice = null; dfuInfo = null;
    log('info', '已取消 DFU 设备选择');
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
  // 模式
  // ---------------------------------------------------------------------

  function setMode(next) {
    mode = next;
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
      // .px4（PX4FWv1）只有整块 image；HEX/DFU/BIN 则用解析出的段
      if (bootFile.parsed.image) {
        segs.push({ address: bootAddress, data: bootFile.parsed.image, source: 'bootloader' });
      } else {
        for (const s of bootFile.parsed.segments) {
          segs.push({ address: s.address ?? bootAddress, data: s.data, source: 'bootloader' });
        }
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

  /** 应用固件能否走串口 bootloader 写入（只有 .px4 包和裸 .bin）。 */
  function canSerialApp() {
    return !!px4File && (px4File.parsed.format === 'px4' || px4File.parsed.format === 'bin');
  }

  /** DFU 写 bootloader → 自动跳转 → 串口写应用。 */
  function isTwoStage(ch) {
    return ch === 'dfu' && !!bootFile && canSerialApp();
  }

  // ---------------------------------------------------------------------
  // 开始烧录
  // ---------------------------------------------------------------------

  function confirmBody(ch, segs) {
    const kv = h('div', { class: 'kv' });
    const add = (k, v) => kv.append(h('span', { text: k }), h('b', { text: v }));
    const twoStage = isTwoStage(ch);
    add('通道', ch === 'dfu'
      ? (twoStage ? 'USB DFU → 串口 Bootloader' : 'USB DFU')
      : 'PX4 串口 Bootloader');
    add('设备', ch === 'dfu'
      ? `${dfuInfo?.name || 'DFU'}（${dfuInfo?.vidPid || ''}）`
      : (blLink?.isOpen ? `${blPortLabel} @ 115200` : '未连接'));
    add('Bootloader', bootFile ? `${bootFile.name}（${fmtBytes(bootFile.size)}）` : '不写');
    add('PX4 固件', px4File ? `${px4File.name}（${fmtBytes(px4File.size)}）` : '不写');
    if (ch === 'dfu') {
      if (twoStage) {
        const bootBytes = segs.filter((s) => s.source === 'bootloader').reduce((n, s) => n + s.data.length, 0);
        add('顺序', '① DFU 写 bootloader → ② 自动跳转运行 → ③ BL 串口写 PX4 应用');
        add('擦除', opts.erase
          ? 'DFU 阶段全片擦除；应用阶段 CHIP_ERASE 应用区'
          : 'DFU 阶段不擦除；应用阶段 CHIP_ERASE 应用区');
        add('Bootloader', `${fmtBytes(bootBytes)} → ${hex(bootAddress)}`);
        add('应用', `${fmtBytes(serialImage()?.length || 0)} → ${hex(appAddress)}`);
        add('board_id', String(px4File?.parsed?.meta?.board_id ?? '不校验（裸 BIN）'));
      } else {
        add('擦除', !opts.erase ? '不擦除（仅空白区可用）'
          : bootFile ? '全片擦除（随后重写 bootloader）' : '按扇区擦除 PX4 应用区');
        add('写入', `${segs.length} 段 / ${fmtBytes(segs.reduce((n, s) => n + s.data.length, 0))}`);
        add('地址', segs.map((s) => `${hex(s.address)}+${Math.round(s.data.length / 1024)}K`).join('  '));
        if (bootFile && px4File) {
          add('顺序', '先写 bootloader，再写 PX4 应用（同一次 DFU 会话）');
        }
      }
    } else {
      add('擦除', 'CHIP_ERASE（PX4 bootloader 擦除应用区）');
      add('镜像', `${fmtBytes(serialImage()?.length || 0)}（应用区）`);
      add('board_id', String(px4File?.parsed?.meta?.board_id ?? '不校验（裸 BIN）'));
    }
    add('时间', fmtStamp());
    const warn = h('div', { class: 'flash-note', style: 'margin-top:10px' },
      h('b', { text: '确认后立即执行：' }),
      twoStage
        ? 'bootloader 写完后会自动跳转运行；如果飞控是用 BOOT/DFU 按键进入 DFU 的，请在这一步松开按键，否则会重新进入 DFU。'
        : '',
      '烧录过程中不要断电或拔线。中止或失败可能留下半写固件，需重新完整烧录。');
    return h('div', {}, kv, warn);
  }

  async function startFlash() {
    if (flashing) return;
    const ch = currentChannel();
    const twoStage = isTwoStage(ch);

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
        const yes = await confirmDialog({
          title: '串口路径不会写 Bootloader',
          body: 'PX4 串口 bootloader 只能写应用区，所选的 bootloader 文件会被忽略。若需要更新 bootloader，请使用 USB DFU 路径。继续烧录 PX4 固件？',
          okText: '继续烧 PX4', danger: false,
        });
        if (!yes) return;
      }
    }

    if (ch === 'dfu' && dfuInfo && !dfuInfo.trusted) {
      const ok = await confirmDialog({
        title: 'DFU 设备厂商未知',
        subtitle: '这不像 PX4 / STM32 bootloader。',
        body: `当前设备 ${dfuInfo.name || '未命名'}（${dfuInfo.vidPid}）不在已知厂商列表`
          + '（0x0483 / 0x26ac / 0x3185）内。把 PX4 固件写进去可能损坏无关设备。'
          + '只有确认它就是待烧录的飞控 bootloader 时才继续。',
        okText: '我确认，仍要烧录', danger: true, wide: true,
      });
      if (!ok) return;
    }

    let segs = [];
    if (ch === 'dfu') {
      segs = buildDfuSegments();
      if (!segs.length) { toast('没有可写入的段', 'err'); return; }
      const overlap = findOverlap(segs);
      if (overlap) {
        toast(`写入段地址重叠：${hex(overlap.prev.address)}+${overlap.prev.data.length} 与 ${hex(overlap.next.address)}；`
          + '请只选 bootloader 或 PX4 其中一个', 'err', 5200);
        return;
      }
    }

    const yes = await confirmDialog({
      title: '确认开始烧录？',
      subtitle: '写 Flash 属于不可逆操作，请核对文件与通道。',
      body: confirmBody(ch, segs),
      okText: '确认烧录', danger: true, wide: true,
    });
    if (!yes) return;

    aborted = false;
    setFlashing(true);
    setProgress(0, 1);
    log('warn', `===== 开始烧录（${ch === 'dfu' ? 'USB DFU' : '串口 Bootloader'}）=====`);
    const started = Date.now();

    try {
      if (ch === 'dfu') {
        if (twoStage) {
          // 生产流程：DFU 写 bootloader → 跳转运行 → bootloader 串口写应用
          const bootSegs = segs.filter((s) => s.source === 'bootloader');
          const beforeKeys = new Set((await listSerialPorts()).map(portKey));

          log('info', '阶段 1/2：USB DFU 写入 bootloader');
          setProgress(0, bootSegs.reduce((n, s) => n + s.data.length, 0));
          await flashDfu(dfuDevice, bootSegs.map((s) => ({ address: s.address, data: s.data })), {
            startAddress: bootAddress,
            eraseMode: opts.erase ? 'mass' : 'none',
            pageSize: 0x20000,
            verify: opts.verify || opts.fullVerify,
            runAfter: true, // 必须让 bootloader 运行，才能进入串口阶段
            onProgress: (w, t) => setProgress(w, t),
            log: (level, msg) => log(level === 'info' ? 'info' : level, msg),
            aborted: () => aborted,
          });
          dfuDevice = null;
          dfuInfo = null;
          renderDfu();
          log('ok', 'Bootloader 写入完成，已发出跳转运行命令');
          log('info', '等待 bootloader 串口重新枚举（若是按 BOOT/DFU 键进入，请现在松开）…');
          ctx.status('等待 bootloader 串口…', 'busy');
          setProgress(0, 1);

          const found = await waitBootloaderLink(beforeKeys);
          if (!found) {
            // 有 DFU 设备重新出现，说明板子又进了 ROM DFU：多半是 BOOT0/BOOT 仍被按住
            let backToDfu = false;
            try {
              const devs = await getGrantedDfuDevices();
              backToDfu = devs.some((d) => d.vendorId === 0x0483 && d.productId === 0xdf11);
            } catch (_) { /* noop */ }
            if (backToDfu) {
              log('warn', '飞控又回到 STM32 ROM DFU（0483:DF11）');
              throw new Error('烧录后飞控没有运行新 bootloader，而是回到了 ROM DFU：'
                + 'BOOT0 / BOOT 按键/跳线仍被按住。请松开后拔插 USB（或重新上电），再重新烧录。');
            }
            throw new Error('未发现 bootloader 串口。请确认已松开 BOOT/DFU 按键；'
              + '若设备管理器出现「未知 USB 设备（代码 43）」，请拔插 USB 或重新上电后再试；'
              + '也可以点「连接 Bootloader 串口」手动选择后，再点开始烧录 PX4');
          }
          adoptBootloaderLink(found.link, found.port);

          log('info', '阶段 2/2：串口写入 PX4 应用');
          const image = serialImage();
          const expectedBoardId = px4File?.parsed?.format === 'px4'
            ? (px4File.parsed.meta?.board_id ?? null) : null;
          log('info', `写入镜像 ${fmtBytes(image.length)}，board_id=${expectedBoardId ?? '不校验'}`);
          const res = await flashPx4(blLink, image, {
            expectedBoardId,
            verify: opts.verify,
            runAfter: opts.runAfter,
            onProgress: (w, t) => setProgress(w, t),
            log: (level, msg) => log(level === 'info' ? 'info' : level, msg),
            aborted: () => aborted,
          });
          setProgress(image.length, image.length);
          log('ok', `应用烧录完成：board_id=${res.device.boardId}，${res.bytes} 字节，`
            + `总耗时 ${((Date.now() - started) / 1000).toFixed(1)} s`);
          toast('Bootloader + PX4 烧录完成', 'ok', 5000);
          ctx.status('Bootloader + PX4 烧录完成', 'ok');
          if (opts.runAfter) {
            await sleep(800);
            await closeBootloaderSerial();
          }
        } else {
          await flashDfu(dfuDevice, segs.map((s) => ({ address: s.address, data: s.data })), {
            startAddress: bootAddress,
            eraseMode: opts.erase ? (bootFile ? 'mass' : 'pages') : 'none',
            pageSize: 0x20000,
            verify: opts.verify || opts.fullVerify,
            runAfter: opts.runAfter,
            onProgress: (w, t) => setProgress(w, t),
            log: (level, msg) => log(level === 'info' ? 'info' : level, msg),
            aborted: () => aborted,
          });
          log('ok', `DFU 烧录完成（${((Date.now() - started) / 1000).toFixed(1)} s）`);
          toast('DFU 烧录完成', 'ok', 4500);
          ctx.status('DFU 烧录完成', 'ok');
          if (opts.runAfter) setTimeout(() => detectDfu(), 1800);
        }
      } else {
        const image = serialImage();
        const expectedBoardId = px4File?.parsed?.format === 'px4'
          ? (px4File.parsed.meta?.board_id ?? null) : null;
        log('info', `写入镜像 ${fmtBytes(image.length)}，board_id=${expectedBoardId ?? '不校验'}`);
        const res = await flashPx4(blLink, image, {
          expectedBoardId,
          verify: opts.verify,
          runAfter: opts.runAfter,
          onProgress: (w, t) => setProgress(w, t),
          log: (level, msg) => log(level === 'info' ? 'info' : level, msg),
          aborted: () => aborted,
        });
        setProgress(image.length, image.length);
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
      if (aborted) {
        log('warn', '烧录已被操作员中止。Flash 可能处于半写状态，请重新完整烧录。');
        toast('已中止烧录；请重新完整烧录', 'warn', 5200);
        ctx.status('烧录中止（可能半写）', 'err');
      } else {
        log('err', `烧录失败：${err.message || err}`);
        toast(`烧录失败：${err.message || err}`, 'err', 6000);
        ctx.status(`烧录失败：${err.message || err}`, 'err');
      }
    } finally {
      setFlashing(false);
      setProgress(100, 100);
    }
  }

  startBtn.addEventListener('click', startFlash);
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
    h('div', { class: 'flash-grid' }, dfuCard, bootCard, px4Card),
    buildRunCard(),
  ));

  renderDfu();
  renderBlStatus();
  setMode('auto');
  log('info', '烧录页就绪。写 Flash 前必须确认文件、通道与地址。');
  log('info', 'DFU 路径需要 Windows 已绑定 WinUSB 驱动；串口路径需要飞控处于 bootloader。');

  return {
    element: root,
    activate() {
      active = true;
      scheduleDetect();
      updatePlan();
    },
    deactivate() {
      active = false;
      if (detectTimer) { clearInterval(detectTimer); detectTimer = null; }
    },
  };
}
