'use strict';

import { ctx, describePort } from './session.js';

/**
 * 检测页自动连接：定时扫描已授权串口，插入即连、掉线后重连。
 * - 已授权列表里找不到飞控时，由主进程代调 requestPort（带用户手势）给当前
 *   新插入的设备补授权，再连接；换新板不需要先点「刷新」或「选择端口」。
 * - 支持 PX4 与 ArduPilot 应用固件；bootloader 口不参与，避免抢烧录串口。
 * - 烧录页激活或烧录进行中不连。
 * - 用户手动断开后暂停；重新插拔或手动连接成功后恢复。
 */

const FC_VIDS = [0x26ac, 0x2da3, 0x1b8c, 0x1209, 0x3162, 0x317d, 0x3185];
const BOOTLOADER_PIDS = [0x004b, 0x5741]; // PX4 bootloader / ArduPilot bootloader
const APP_PIDS = [0x0035, 0x0036, 0x5740];

const GRANT_INTERVAL = 4000; // 两次补授权请求的最小间隔
const RETRY_BASE = 4000;
const RETRY_MAX = 15000;

let timer = null;
let view = 'basic';
let blockUntil = 0;
let busy = false;
let lastKey = '';
let lastAt = 0;
let lastGrantAt = 0;
let granting = false;
let fails = 0;
let loggedKey = '';

function portInfo(port) {
  return port?.getInfo?.() || {};
}

function portKey(port) {
  const info = portInfo(port);
  return `${info.usbVendorId ?? '?'}:${info.usbProductId ?? '?'}:${info.serialNumber || ''}`;
}

function backoff() {
  return Math.min(RETRY_MAX, RETRY_BASE * Math.max(1, fails));
}

export function setAutoConnectView(name) {
  view = name;
  if (name !== 'flash') setTimeout(scan, 300);
}

/** 手动断开后暂停自动连接；拔插设备或手动连接成功后立即恢复。 */
export function blockAutoConnect(ms = 12000) {
  blockUntil = Date.now() + Math.max(1000, Number(ms) || 0);
}

export function pickAutoPort(ports) {
  const list = ports.filter((p) => !portInfo(p).bluetoothServiceClassId);
  const fc = list.filter((p) => FC_VIDS.includes(portInfo(p).usbVendorId));
  const usable = fc.filter((p) => !BOOTLOADER_PIDS.includes(portInfo(p).usbProductId));
  if (usable.length === 1) return usable[0];
  if (usable.length > 1) {
    // 同时挂了多块：优先跑应用固件的那个口
    return usable.find((p) => APP_PIDS.includes(portInfo(p).usbProductId)) || null;
  }
  // 唯一串口且厂商号未知（USB 转串口/数传）：仍试一次
  if (!fc.length && list.length === 1) return list[0];
  return null;
}

/** 让主进程带用户手势调一次 requestPort，给当前插入的设备补授权。 */
async function grantLivePort() {
  if (granting || !window.native?.requestSerialPort) return null;
  if (Date.now() - lastGrantAt < GRANT_INTERVAL) return null;
  lastGrantAt = Date.now();
  granting = true;
  try {
    const r = await window.native.requestSerialPort({ auto: true });
    if (!r?.ok) return null;
    const port = window.__serialAutoGranted;
    window.__serialAutoGranted = null;
    // 同一个筛选规则：蓝牙、bootloader 口不连
    return port && typeof port.open === 'function' ? pickAutoPort([port]) : null;
  } catch (_) {
    return null;
  } finally {
    granting = false;
  }
}

async function tryConnect(port) {
  if (ctx.connected || ctx.connecting || ctx.running) return false;
  const key = portKey(port);
  ctx.port = port;
  ctx.portLabel = describePort(port);
  if (loggedKey !== key) {
    loggedKey = key;
    ctx.log('info', `自动连接 ${ctx.portLabel}`);
  }
  try {
    await ctx.connect(port, 57600);
    fails = 0;
    lastKey = '';
    ctx.emit('auto-connected', { label: ctx.portLabel });
    return true;
  } catch (err) {
    lastKey = key;
    lastAt = Date.now();
    fails += 1;
    if (fails === 1) {
      ctx.log('warn', `自动连接未成功：${ctx.lastError || err?.message || err}`);
    }
    return false;
  }
}

async function scan() {
  if (busy || ctx.connected || ctx.connecting || ctx.running) return;
  if (view === 'flash' || window.__flashBusy) return;
  if (Date.now() < blockUntil || !navigator.serial) return;
  busy = true;
  try {
    let ports = [];
    try { ports = await ctx.grantedPorts(); } catch (_) { return; }
    if (view === 'flash' || window.__flashBusy || ctx.connected || ctx.connecting) return;

    const port = pickAutoPort(ports);
    if (port) {
      // 刚失败过的口按退避等待，避免空转
      if (portKey(port) === lastKey && Date.now() - lastAt < backoff()) return;
      if (await tryConnect(port)) return;
    }

    // 没有可用的已授权口，或原来的口已失效（拔掉/换板）：
    // 给当前设备补授权，拿到新的 SerialPort 后直接连。
    const fresh = await grantLivePort();
    if (!fresh) return;
    await tryConnect(fresh);
  } finally {
    busy = false;
  }
}

export function startAutoConnect() {
  if (timer) return;
  timer = setInterval(scan, 2500);
  ctx.on((type, payload) => {
    if (type === 'connection' && payload?.phase === 'connected') blockUntil = 0;
  });
  if (typeof navigator.serial?.addEventListener === 'function') {
    navigator.serial.addEventListener('connect', () => {
      // 刚插上设备：解除暂停并清掉旧端口的退避，等 USB 枚举稳定再连
      blockUntil = 0;
      lastKey = '';
      fails = 0;
      setTimeout(scan, 800);
    });
    navigator.serial.addEventListener('disconnect', () => {
      // 拔掉设备（通常是换板）：立即解除手动断开的暂停
      blockUntil = 0;
      lastKey = '';
      fails = 0;
      setTimeout(scan, 900);
    });
  }
  setTimeout(scan, 500);
}
