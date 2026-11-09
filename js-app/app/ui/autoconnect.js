'use strict';

import { ctx, describePort } from './session.js';

/**
 * 检测页自动连接：定时扫描已授权串口，插入即连、掉线后重连。
 * - 只认 PX4 厂商号；0x1209（ArduPilot）与 bootloader 口不参与，避免抢烧录的串口。
 * - 烧录页激活或烧录进行中不连。
 * - 用户手动断开后暂停 30 s；重新插拔会立即恢复。
 */

const PX4_VIDS = [0x26ac, 0x2da3, 0x1b8c, 0x3162, 0x317d, 0x3185];
const PX4_BOOTLOADER_PIDS = [0x004b];

let timer = null;
let view = 'basic';
let blocked = false;
let blockUntil = 0;
let busy = false;
let lastKey = '';
let lastAt = 0;
let fails = 0;

function portInfo(port) {
  return port?.getInfo?.() || {};
}

export function setAutoConnectView(name) {
  view = name;
  if (name !== 'flash') setTimeout(scan, 300);
}

/** 手动断开后暂停自动连接；重新插拔或手动连接成功后恢复。 */
export function blockAutoConnect(ms = 0) {
  if (ms > 0) blockUntil = Date.now() + ms;
  else blocked = true;
}

export function pickAutoPort(ports) {
  const list = ports.filter((p) => !portInfo(p).bluetoothServiceClassId);
  const px = list.filter((p) => PX4_VIDS.includes(portInfo(p).usbVendorId));
  const usable = px.filter((p) => !PX4_BOOTLOADER_PIDS.includes(portInfo(p).usbProductId));
  if (usable.length === 1) return usable[0];
  if (usable.length > 1) {
    // 同时挂了多块：优先跑应用固件的那个口
    return usable.find((p) => [0x0035, 0x0036].includes(portInfo(p).usbProductId)) || null;
  }
  // 唯一串口且厂商号未知（USB 转串口/数传）：仍试一次
  if (!px.length && list.length === 1) return list[0];
  return null;
}

async function scan() {
  if (busy || blocked || ctx.connected || ctx.connecting || ctx.running) return;
  if (view === 'flash' || window.__flashBusy) return;
  if (Date.now() < blockUntil || !navigator.serial) return;
  let ports = [];
  try { ports = await ctx.grantedPorts(); } catch (_) { return; }
  if (view === 'flash' || window.__flashBusy || ctx.connected || ctx.connecting) return;
  const port = pickAutoPort(ports);
  if (!port) return;

  const key = `${portInfo(port).usbVendorId}:${portInfo(port).usbProductId}`;
  if (key === lastKey) {
    if (Date.now() - lastAt < Math.min(60000, 10000 * fails)) return;
  } else {
    fails = 0;
  }

  busy = true;
  try {
    ctx.port = port;
    ctx.portLabel = describePort(port);
    if (!fails) ctx.log('info', `自动连接 ${ctx.portLabel}`);
    await ctx.connect(port, 57600);
  } catch (err) {
    lastKey = key;
    lastAt = Date.now();
    fails += 1;
    if (fails === 1) {
      ctx.log('warn', `自动连接未成功：${ctx.lastError || err?.message || err}`);
    }
  } finally {
    busy = false;
  }
}

export function startAutoConnect() {
  if (timer) return;
  timer = setInterval(scan, 2500);
  ctx.on((type, payload) => {
    if (type === 'connection' && payload?.phase === 'connected') blocked = false;
  });
  if (typeof navigator.serial?.addEventListener === 'function') {
    navigator.serial.addEventListener('connect', () => {
      // 刚插上设备：解除手动断开的暂停，等 USB 枚举稳定再连
      blocked = false;
      blockUntil = 0;
      setTimeout(scan, 800);
    });
    navigator.serial.addEventListener('disconnect', () => setTimeout(scan, 900));
  }
  setTimeout(scan, 500);
}
