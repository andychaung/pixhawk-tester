'use strict';

import { ctx, describePort, looksPixhawkPort } from './ui/session.js';
import { startAutoConnect, setAutoConnectView, blockAutoConnect } from './ui/autoconnect.js';
import { h, clear } from './ui/dom.js';
import { pickerDialog, confirmDialog, toast, showModal } from './ui/overlay.js';
import { createBasicView, RULE_STAMP, AP_RULE_STAMP } from './views/basic.js';
import { createAdvancedView } from './views/advanced.js';
import { createFlashView } from './views/flash.js';
import { createReportView } from './views/report.js';

const navTabs = document.getElementById('navTabs');
const themeToggle = document.getElementById('themeToggle');
const themeToggleText = document.getElementById('themeToggleText');
const connBtn = document.getElementById('connBtn');
const connDot = document.getElementById('connDot');
const connTitle = document.getElementById('connTitle');
const connSub = document.getElementById('connSub');
const statusMsg = document.getElementById('statusMsg');
const statusDot = document.getElementById('statusDot');
const statusMeta = document.getElementById('statusMeta');

const views = {};
let activeView = 'basic';
let appInfo = null;

function mountViews() {
  views.basic = createBasicView(document.getElementById('view-basic'));
  views.advanced = createAdvancedView(document.getElementById('view-advanced'));
  views.report = createReportView(document.getElementById('view-report'));
  views.flash = createFlashView(document.getElementById('view-flash'));
}

function setView(name) {
  if (!views[name]) return;
  activeView = name;
  setAutoConnectView(name);
  for (const tab of navTabs.querySelectorAll('.tab')) {
    const selected = tab.dataset.view === name;
    tab.classList.toggle('active', selected);
    if (selected) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  for (const key of Object.keys(views)) {
    const v = views[key];
    const on = key === name;
    v.element.classList.toggle('active', on);
    if (on) v.activate?.();
    else v.deactivate?.();
  }
}

function updateHeader() {
  if (ctx.connecting) {
    connDot.className = 'conn-dot busy';
    connTitle.textContent = '连接中…';
    connSub.textContent = `${ctx.portLabel} @ ${ctx.baud}`;
    connBtn.textContent = '连接中…';
    connBtn.disabled = true;
    connBtn.className = 'btn btn-connect';
    return;
  }
  if (ctx.connected) {
    connDot.className = 'conn-dot on';
    connTitle.textContent = '已连接';
    const snap = ctx.snapshot();
    connSub.textContent = `${ctx.portLabel} · ${ctx.baud} · ↑${snap.txBytes} ↓${snap.rxBytes}`;
    connBtn.textContent = '断开';
    connBtn.disabled = false;
    connBtn.className = 'btn btn-connect';
  } else {
    connDot.className = 'conn-dot';
    connTitle.textContent = '未连接';
    connSub.textContent = ctx.lastError ? `上次失败：${ctx.lastError}` : '选择串口后连接飞控';
    connBtn.textContent = '连接';
    connBtn.disabled = false;
    connBtn.className = 'btn btn-connect primary';
  }
}

function setStatus(message, kind = 'idle') {
  statusMsg.textContent = message || '就绪';
  statusDot.className = 'status-dot'
    + (kind === 'ok' ? ' ok' : kind === 'busy' ? ' busy' : kind === 'err' ? ' err' : '');
}

// ---------------------------------------------------------------------------
// 日间 / 夜间模式
// ---------------------------------------------------------------------------

function applyTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  document.documentElement.style.colorScheme = next;
  try { localStorage.setItem('pixhawk.theme', next); } catch (_) {}
  const dark = next === 'dark';
  themeToggle.querySelector('.tt-ico').textContent = dark ? '☾' : '☀';
  themeToggleText.textContent = dark ? '夜间' : '日间';
  themeToggle.title = dark ? '切换到日间模式' : '切换到夜间模式';
  themeToggle.setAttribute('aria-label', themeToggle.title);
}

function toggleTheme() {
  applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
}

// ---------------------------------------------------------------------------
// 连接弹窗
// ---------------------------------------------------------------------------

async function portRows() {
  const ports = await ctx.grantedPorts();
  const seen = new Set();
  const out = [];
  for (const port of ports) {
    const info = port.getInfo?.() || {};
    if (seen.has(port)) continue;
    seen.add(port);
    out.push(port);
  }
  return out;
}

async function openConnectModal() {
  if (ctx.connecting) { toast('正在连接，请稍候', 'warn'); return; }
  if (ctx.connected) {
    const yes = await confirmDialog({
      title: '断开飞控连接？',
      body: '断开后正在运行的测试会立即停止，未完成的项目保持「未测」。',
      okText: '断开', danger: true,
    });
    if (yes) {
      blockAutoConnect();
      await ctx.disconnect();
    }
    return;
  }

  let ports = [];
  let selected = null;
  let busy = false;

  const select = h('select', { class: 'select', style: 'width:100%' });
  const hint = h('div', { class: 'hint-line' });
  const refreshBtn = h('button', { class: 'btn sm ghost', text: '刷新' });
  const pickBtn = h('button', { class: 'btn sm primary', text: '选择新端口…' });
  const baudSel = h('select', { class: 'select' });
  for (const b of [57600, 115200, 921600]) {
    baudSel.append(h('option', { value: String(b), text: `${b} bps`, selected: b === ctx.baud }));
  }

  const body = h('div', { style: 'display:flex;flex-direction:column;gap:12px' },
    h('div', { class: 'field' }, h('label', { text: '串口设备（Web Serial）' }), select),
    h('div', { class: 'row' }, refreshBtn, pickBtn, h('div', { class: 'spacer' }),
      h('div', { class: 'field', style: 'width:150px' }, h('label', { text: '波特率' }), baudSel)),
    hint,
    h('div', { class: 'flash-note' },
      h('b', { text: '提示：' }),
      '若端口被 Mission Planner 等程序占用，本工具会打开失败；请先在对方程序里断开。'
      + 'USB 直连 PX4 时波特率不影响通信，默认 57600 即可。'),
  );

  const connectBtn = h('button', { class: 'btn primary', text: '连接' });
  const modal = showModal({
    title: '连接 PIXhawk',
    subtitle: '选择飞控的 USB / TELEM 串口',
    body,
    footer: h('div', { class: 'modal-foot' },
      h('div', { class: 'spacer' }),
      h('button', { class: 'btn', text: '取消', onclick: () => modal.close() }),
      connectBtn),
  });

  const render = () => {
    clear(select);
    if (!ports.length) {
      select.append(h('option', { value: '', text: '（没有已授权的串口）' }));
      hint.textContent = '首次使用请点「选择新端口…」授权一个串口；授权后下次启动会自动列出。';
    } else {
      ports.forEach((port, i) => {
        const label = `${describePort(port)}${looksPixhawkPort(port) ? ' · PX4' : ''}`;
        select.append(h('option', { value: String(i), text: label }));
      });
      if (selected && ports.includes(selected)) select.value = String(ports.indexOf(selected));
      else selected = ports[0];
      hint.textContent = looksPixhawkPort(selected)
        ? '识别到 PX4 设备。点击「连接」开始握手。'
        : '未识别到 PX4 厂商号；仍可尝试连接（部分数传/转接板会透传）。';
    }
    connectBtn.disabled = !ports.length || busy;
  };

  select.addEventListener('change', () => {
    selected = ports[Number(select.value)] || null;
    render();
  });

  refreshBtn.addEventListener('click', async () => {
    refreshBtn.disabled = true;
    try {
      ports = await portRows();
      if (ports.length && !ports.includes(selected)) selected = ports[0];
    } catch (err) {
      toast(`刷新串口列表失败：${err?.message || err}`, 'err');
    } finally {
      refreshBtn.disabled = false;
      render();
    }
  });

  pickBtn.addEventListener('click', async () => {
    if (!navigator.serial?.requestPort) {
      toast('当前运行环境不支持 Web Serial，请使用受支持的桌面 Chromium/Electron 环境', 'warn');
      return;
    }
    try {
      const port = await navigator.serial.requestPort();
      if (port) {
        if (!ports.includes(port)) ports.push(port);
        selected = port;
        render();
        toast('已选择串口，点击「连接」开始握手', 'ok');
      }
    } catch (err) {
      if (err?.name !== 'NotFoundError') toast(`选择串口失败：${err.message || err}`, 'err');
    }
  });

  connectBtn.addEventListener('click', async () => {
    if (busy) return;
    if (!selected) { toast('请先选择串口设备', 'warn'); return; }
    busy = true;
    connectBtn.disabled = true;
    connectBtn.textContent = '连接中…';
    const baud = Number(baudSel.value) || 57600;
    modal.close();
    try {
      await ctx.connect(selected, baud);
      toast('飞控连接成功', 'ok');
    } catch (err) {
      toast(`连接失败：${err.message || err}`, 'err', 5200);
    }
  });

  try {
    ports = await portRows();
    if (!ports.length) ports = await navigator.serial?.getPorts?.() || [];
  } catch (err) {
    toast(`读取已授权串口失败：${err?.message || err}`, 'err');
    ports = [];
  }
  selected = ports[0] || null;
  render();
}

// ---------------------------------------------------------------------------
// 串口 / USB 选择请求（主进程转交）
// ---------------------------------------------------------------------------

function wireDevicePickers() {
  window.native.onSerialPickRequest(async (ports) => {
    const chosen = await pickerDialog({
      title: '选择串口设备',
      subtitle: '同时发现多个串口，请选择飞控所在端口',
      items: ports.map((p) => ({
        value: p.portId,
        title: p.displayName || p.portName,
        sub: `${p.portName}${p.serialNumber ? ` · SN ${p.serialNumber}` : ''}`
          + `${p.vendorId !== null && p.vendorId !== undefined ? ` · ${Number(p.vendorId).toString(16).toUpperCase().padStart(4, '0')}:${Number(p.productId || 0).toString(16).toUpperCase().padStart(4, '0')}` : ''}`,
        tag: looksPixhawkPort({ getInfo: () => ({ usbVendorId: p.vendorId }) }) ? 'PX4' : '',
      })),
    });
    await window.native.chooseSerial(chosen || '');
  });

  window.native.onSerialAutoSelected((port) => {
    if (port) {
      ctx.portLabel = port.displayName || port.portName || ctx.portLabel;
      updateHeader();
    }
  });

  window.native.onUsbPickRequest(async (devices) => {
    const chosen = await pickerDialog({
      title: '选择 USB 设备',
      subtitle: '选择 DFU 设备（interface class 0xFE）',
      items: devices.map((d) => ({
        value: d.deviceId,
        title: d.productName || d.deviceName || `USB ${d.vendorId}:${d.productId}`,
        sub: `${d.manufacturerName || ''} · ${Number(d.vendorId).toString(16).padStart(4, '0')}:${Number(d.productId).toString(16).padStart(4, '0')}`
          + `${d.serialNumber ? ` · SN ${d.serialNumber}` : ''}`,
        tag: (d.interfaces || []).some((it) => it.interfaceClass === 0xFE) ? 'DFU' : '',
      })),
    });
    await window.native.chooseUsb(chosen || '');
  });

  window.native.onUsbAutoSelected((device) => {
    ctx.lastUsb = device;
    ctx.log('info', `USB 自动选择：${device.productName || device.deviceName || 'device'}`);
  });
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

async function boot() {
  mountViews();
  wireDevicePickers();

  navTabs.addEventListener('click', (e) => {
    const tab = e.target.closest('.tab');
    if (tab) setView(tab.dataset.view);
  });

  connBtn.addEventListener('click', () => { openConnectModal(); });

  themeToggle.addEventListener('click', toggleTheme);
  applyTheme(document.documentElement.dataset.theme);

  ctx.on((type, payload) => {
    if (type === 'connection' || type === 'log') updateHeader();
    if (type === 'status') setStatus(payload.message, payload.kind);
    if (type === 'connection' && payload?.phase === 'connected') {
      setStatus(`已连接 ${ctx.portLabel}`, 'ok');
    }
  });

  setView('basic');
  updateHeader();
  statusMeta.textContent = `PX4 ${RULE_STAMP} · AP ${AP_RULE_STAMP}`;
  setStatus('就绪', 'idle');

  try {
    appInfo = await window.native.appInfo();
    statusMeta.textContent = `PX4 ${RULE_STAMP} · AP ${AP_RULE_STAMP} · JS ${appInfo.version} · Electron ${appInfo.electron}`;
    document.title = `ZettaTree PIXhawk 6X 产线检测工具 · ${appInfo.version}`;
    ctx.log('info', `应用启动：JS ${appInfo.version} / Electron ${appInfo.electron} / Chromium ${appInfo.chrome}`);
  } catch (err) {
    ctx.log('warn', `读取应用信息失败：${err?.message || err}`);
  }

  // 检测页自动扫描并连接已授权串口；插拔、掉线后自动重连。
  startAutoConnect();

  setInterval(() => {
    if (ctx.connected) updateHeader();
  }, 1000);

  window.addEventListener('error', (event) => {
    ctx.log('err', `未捕获异常：${event.message || event.error}`);
  });
  window.addEventListener('unhandledrejection', (event) => {
    ctx.log('err', `未处理 Promise：${event.reason?.message || event.reason}`);
  });
}

boot();
