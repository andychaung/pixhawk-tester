'use strict';

import { SerialLink, PixhawkLink } from '../core/link.js';
import { fmtClock } from './dom.js';

/**
 * 全局会话：串口链路 / 飞控连接 / 运行状态 / 日志。
 * 所有视图共享同一个连接，避免重复占用串口。
 */

const MAX_LOGS = 2500;

export const ctx = {
  link: null,
  conn: null,
  connected: false,
  connecting: false,
  intentionalClose: false,
  port: null,
  portLabel: '—',
  baud: 57600,
  state: {},
  // Last completed run remains available to report/export views after disconnect or reconnect.
  lastReportSnapshot: null,
  running: false,
  logs: [],
  listeners: new Set(),
  startedAt: Date.now(),
  lastError: '',

  on(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  },

  emit(type, payload) {
    for (const fn of [...this.listeners]) {
      try { fn(type, payload); } catch (err) { console.error('listener error', err); }
    }
  },

  log(level, message) {
    const entry = { at: Date.now(), level: level || 'info', message: String(message ?? '') };
    this.logs.push(entry);
    if (this.logs.length > MAX_LOGS) this.logs.splice(0, this.logs.length - MAX_LOGS);
    this.emit('log', entry);
  },

  status(message, kind = 'idle') {
    this.emit('status', { message, kind });
  },

  snapshot() {
    const link = this.link;
    const heartbeatAge = this.conn?.lastHeartbeat
      ? (Date.now() - this.conn.lastHeartbeat) / 1000
      : null;
    return {
      connected: this.connected,
      connecting: this.connecting,
      portLabel: this.portLabel,
      baud: this.baud,
      rxBytes: link?.rxBytes || 0,
      txBytes: link?.txBytes || 0,
      heartbeatAge,
      heartbeatInfo: this.conn?.heartbeatInfo || null,
    };
  },

  async connect(port, baud = this.baud) {
    if (this.connecting) return false;
    if (this.connected) return true;
    if (!port) throw new Error('未选择串口');
    this.connecting = true;
    this.intentionalClose = false;
    this.lastError = '';
    this.port = port;
    this.baud = Number(baud) || 57600;
    this.emit('connection', { phase: 'connecting' });
    this.status(`正在打开 ${this.portLabel} @ ${this.baud}…`, 'busy');
    this.log('info', `打开串口 ${this.portLabel} @ ${this.baud}`);

    const link = new SerialLink((level, msg) => this.log(level, msg));
    const conn = new PixhawkLink(link, (level, msg) => this.log(level, msg));
    this.link = link;
    this.conn = conn;
    this.state = {};

    link.on('state', (st) => {
      if (!st.connected && this.connected && !this.intentionalClose) {
        this.connected = false;
        this.emit('connection', { phase: 'lost' });
        this.status('串口连接已断开', 'err');
        this.log('warn', `串口断开（${st.reason || 'unknown'}）`);
      }
    });

    try {
      await conn.open(port, this.baud);
      this.connected = true;
      this.connecting = false;
      this.lastError = '';
      const hb = conn.heartbeatInfo;
      const sys = hb ? `SYS ${hb.sysid ?? '?'} / COMP ${hb.compid ?? '?'}` : '心跳正常';
      this.log('ok', `连接成功：${sys}`);
      this.status(`已连接 ${this.portLabel}`, 'ok');
      this.emit('connection', { phase: 'connected' });
      return true;
    } catch (err) {
      this.connecting = false;
      this.connected = false;
      this.lastError = err?.message || String(err);
      this.log('err', `连接失败：${this.lastError}`);
      this.status(`连接失败：${this.lastError}`, 'err');
      try { await link.close(); } catch (_) { /* noop */ }
      this.link = null;
      this.conn = null;
      this.emit('connection', { phase: 'failed', error: this.lastError });
      throw err;
    }
  },

  async disconnect({ quiet = false } = {}) {
    this.intentionalClose = true;
    const conn = this.conn;
    const link = this.link;
    this.conn = null;
    this.link = null;
    this.connected = false;
    try { conn?.detach(); } catch (_) { /* noop */ }
    try { await link?.close(); } catch (_) { /* noop */ }
    this.state = {};
    if (!quiet) {
      this.log('info', '已断开连接');
      this.status('未连接', 'idle');
    }
    this.emit('connection', { phase: 'disconnected' });
  },

  /** 刷新已授权串口列表（不会弹系统选择框）。 */
  async grantedPorts() {
    if (!navigator.serial) return [];
    try {
      // Web Serial 的标准方法是 getPorts()；getDevices() 是 WebUSB 的，别混用
      if (typeof navigator.serial.getPorts === 'function') return await navigator.serial.getPorts();
      if (typeof navigator.serial.getDevices === 'function') return await navigator.serial.getDevices();
      return [];
    } catch (_) { return []; }
  },

  discardDmesgCache() {
    if (this.conn) this.conn.dmesg = null;
  },

  timeLabel(at) {
    return fmtClock(new Date(at));
  },
};

/** 把 Web Serial port 描述成一行可读文字。 */
export function describePort(port) {
  const info = port?.getInfo?.() || {};
  const vid = info.usbVendorId;
  const pid = info.usbProductId;
  if (vid === undefined) return '串口设备';
  return `USB ${vid.toString(16).toUpperCase().padStart(4, '0')}:${(pid ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;
}

export function looksPixhawkPort(port) {
  const info = port?.getInfo?.() || {};
  // 0x3162: FMUv6X / ZP-MH743 这一代板子的 USB VID（bootloader 与应用共用）
  // 0x1b8c: PX4 官方 VID（ZP-MH743 的 PX4 应用固件用的是 1B8C:0036）
  return [0x26ac, 0x2da3, 0x1209, 0x1b8c, 0x3162, 0x317d, 0x3185].includes(info.usbVendorId);
}
