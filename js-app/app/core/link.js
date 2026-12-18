'use strict';

import { MavlinkCodec, MAV } from './mavlink.js';

/**
 * 串口链路：Web Serial 打开 + 读循环 + MAVLink 解帧。
 * 同一个 port 在「MAVLink 模式」和「裸流模式（PX4 bootloader）」之间切换，
 * 切换时读循环保持运行，只改变字节分发目标。
 */
export class SerialLink {
  constructor(log = () => {}) {
    this.log = log;
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.mode = 'mavlink';
    this.codec = new MavlinkCodec();
    this.handlers = { message: [], raw: [], state: [] };
    this.closed = false;
    this.disconnected = false;
    this.reading = false;
    this.rxBytes = 0;
    this.txBytes = 0;
    this.lastRxAt = 0;
    this.baudRate = 0;
    this.rawBuffer = [];
    this._onDisconnect = null;
  }

  static get supported() {
    return typeof navigator !== 'undefined' && 'serial' in navigator;
  }

  get isOpen() {
    // 连接可用 = 有底层 port 且未确认断开（P2-04：断开后不得继续显示"已打开"）
    return !!this.port && !this.disconnected;
  }

  on(event, cb) {
    (this.handlers[event] ||= []).push(cb);
    return () => {
      const arr = this.handlers[event] || [];
      const i = arr.indexOf(cb);
      if (i >= 0) arr.splice(i, 1);
    };
  }

  _emit(event, value) {
    for (const cb of this.handlers[event] || []) {
      try { cb(value); } catch (err) { this.log('warn', `链路回调异常: ${err}`); }
    }
  }

  async requestPort() {
    if (!SerialLink.supported) throw new Error('当前环境没有 Web Serial（需要 Electron/Chromium 安全上下文）');
    // 主进程会接管选择：能认出 PX4 就直接选；否则弹出自定义端口选择框。
    return navigator.serial.requestPort();
  }

  async open(port, baudRate = 57600) {
    if (this.port) await this.close();
    this.port = port;
    this.closed = false;
    this.disconnected = false;
    this.baudRate = baudRate;
    this.codec.reset();
    await this.port.open({
      baudRate,
      dataBits: 8,
      stopBits: 1,
      parity: 'none',
      flowControl: 'none',
      bufferSize: 4096,
    });
    this.writer = this.port.writable.getWriter();
    this._onDisconnect = () => {
      // 设备物理断开 = 确认连接已失效：立即更新 isOpen（步骤2.3"确认断开才更新"），
      // 后续 close 走幂等路径，不重复操作已断开的底层资源。
      this.disconnected = true;
      this.log('warn', '串口已断开');
      this._emit('state', { connected: false, reason: 'disconnect' });
    };
    this.port.addEventListener('disconnect', this._onDisconnect);
    this._startReadLoop();
    this._emit('state', { connected: true });
  }

  _startReadLoop() {
    if (this.reading) return;
    this.reading = true;
    const loop = async () => {
      while (!this.closed && this.port && this.port.readable) {
        let reader;
        try {
          reader = this.port.readable.getReader();
          this.reader = reader;
        } catch (_) { break; }
        try {
          while (!this.closed) {
            const { value, done } = await reader.read();
            if (done) break;
            if (value && value.length) {
              this.rxBytes += value.length;
              this.lastRxAt = Date.now();
              this._handleBytes(value);
            }
          }
        } catch (err) {
          if (!this.closed) this.log('warn', `串口读取中断: ${err.message || err}`);
        } finally {
          try { reader.releaseLock(); } catch (_) { /* noop */ }
          this.reader = null;
        }
        if (this.closed) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      this.reading = false;
    };
    loop();
  }

  _handleBytes(bytes) {
    if (this.mode === 'raw') {
      this.rawBuffer.push({ at: Date.now(), bytes: bytes.slice() });
      if (this.rawBuffer.length > 512) this.rawBuffer.splice(0, this.rawBuffer.length - 256);
      this._emit('raw', bytes);
      return;
    }
    const messages = this.codec.push(bytes);
    for (const msg of messages) this._emit('message', msg);
  }

  /** 切到裸流模式，返回切换前已收到的裸字节（清空缓冲）。 */
  setRawMode(enabled) {
    this.mode = enabled ? 'raw' : 'mavlink';
    if (enabled) {
      this.rawBuffer = [];
    } else {
      this.rawBuffer = [];
      this.codec.reset();
    }
  }

  /** 从最近收到的裸字节里等一段满足条件的数据。 */
  async waitRaw(predicate, timeoutMs = 2000, { consume = true } = {}) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const total = this.rawBuffer.reduce((n, x) => n + x.bytes.length, 0);
      const all = new Uint8Array(total);
      let off = 0;
      for (const x of this.rawBuffer) { all.set(x.bytes, off); off += x.bytes.length; }
      if (all.length && predicate(all)) {
        if (consume) this.rawBuffer = [];
        return all;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    return null;
  }

  clearRaw() {
    this.rawBuffer = [];
  }

  async write(bytes) {
    if (!this.writer) throw new Error('串口未打开');
    await this.writer.write(bytes);
    this.txBytes += bytes.length;
  }

  async close() {
    // 幂等（P2-04）：无底层 port = 已关闭/已断开清理完毕，重复调用零副作用。
    if (!this.port) {
      this.closed = true;
      this.reading = false;
      this.rawBuffer = [];
      return;
    }
    this.closed = true;
    try { if (this.reader) await this.reader.cancel(); } catch (_) { /* noop */ }
    await new Promise((r) => setTimeout(r, 40));
    try { if (this.writer) this.writer.releaseLock(); } catch (_) { /* noop */ }
    this.writer = null;
    try {
      if (this._onDisconnect && this.port) this.port.removeEventListener('disconnect', this._onDisconnect);
    } catch (_) { /* noop */ }
    this._onDisconnect = null;
    let closeErr = null;
    try { if (this.port) await this.port.close(); } catch (err) { closeErr = err; }
    if (!closeErr || this.disconnected) {
      // 底层关闭成功，或已确认设备断开（真实状态允许更新为已关闭）→ 摘除 port
      this.port = null;
      this.reading = false;
      this.rawBuffer = [];
      this._emit('state', { connected: false, reason: 'closed' });
      return;
    }
    // 关闭失败且无断开证据：保留 port（isOpen 反映真实状态），明确报错，不伪报关闭成功
    this.reading = false;
    throw new Error(`串口关闭失败：${closeErr.message || closeErr}`);
  }
}

/**
 * MAVLink 连接层：心跳、数据流请求、参数、命令、NSH 会话。
 * NSH 判据与 Python 版一致：清空旧缓冲 → 发命令 → 等「回显之后的 nsh>」，
 * 收不到就按 idle_timeout 收工；长度不足才重试。绝不主动发 Ctrl+C。
 */
export class PixhawkLink {
  constructor(link, log = () => {}) {
    this.link = link;
    this.log = log;
    this.targetSystem = 1;
    this.targetComponent = 1;
    this.lastHeartbeat = 0;
    this.heartbeatInfo = null;
    this.heartbeats = [];      // 心跳到达时间戳（链路质量判据用）
    this.textChunks = [];
    this.textBytes = 0;
    this.lastTextAt = 0;
    this.discardUntil = 0;
    this.dmesg = null;
    this.uorbTop = null;
    this.hwVersion = null;
    this.imuGyroRateMax = null;
    this.paramResolvers = [];
    this.ackResolvers = [];
    this.statustext = [];
    this.telemetry = [];
    this._unsub = null;
  }

  attach() {
    this._unsub = this.link.on('message', (msg) => this._onMessage(msg));
    this.link.on('state', (st) => {
      if (!st.connected) this.dmesg = null;
    });
  }

  detach() {
    if (this._unsub) this._unsub();
    this._unsub = null;
  }

  /**
   * 订阅所有 MAVLink 消息（ArduPilot 后端用：它没有 NSH shell，
   * 传感器数据只能从 MAVLink 消息流里取）。返回退订函数。
   */
  onTelemetry(cb) {
    this.telemetry.push(cb);
    return () => {
      const i = this.telemetry.indexOf(cb);
      if (i >= 0) this.telemetry.splice(i, 1);
    };
  }

  _onMessage(msg) {
    for (const cb of this.telemetry) {
      try { cb(msg); } catch (err) { this.log('warn', `遥测回调异常: ${err}`); }
    }
    if (msg.id === MAV.HEARTBEAT) {
      this.lastHeartbeat = Date.now();
      this.heartbeats.push(this.lastHeartbeat);
      if (this.heartbeats.length > 300) this.heartbeats.splice(0, this.heartbeats.length - 200);
      // 帧头里的 sysid/compid 不在 payload 里，合并进去供界面显示
      this.heartbeatInfo = { ...msg.fields, sysid: msg.sysid, compid: msg.compid };
      if (msg.sysid && msg.sysid < 255) this.targetSystem = msg.sysid;
      return;
    }
    if (msg.id === MAV.SERIAL_CONTROL) {
      const f = msg.fields;
      if (f.device !== undefined && f.device !== 10) return;
      if (f.text && f.count > 0) {
        if (Date.now() < this.discardUntil) return;
        this.textChunks.push(f.text);
        this.textBytes += f.count;
        this.lastTextAt = Date.now();
      }
      return;
    }
    if (msg.id === MAV.PARAM_VALUE) {
      for (let i = this.paramResolvers.length - 1; i >= 0; i--) {
        const r = this.paramResolvers[i];
        const idMatch = r.id !== null && r.id === msg.fields.param_id;
        const indexMatch = Number.isInteger(r.index) && r.index === Number(msg.fields.param_index);
        if (idMatch || indexMatch) {
          this.paramResolvers.splice(i, 1);
          r.resolve(msg);
        }
      }
      return;
    }
    if (msg.id === MAV.COMMAND_ACK) {
      for (let i = this.ackResolvers.length - 1; i >= 0; i--) {
        const r = this.ackResolvers[i];
        if (r.command === msg.fields.command) {
          this.ackResolvers.splice(i, 1);
          r.resolve(msg.fields);
        }
      }
      return;
    }
    if (msg.id === MAV.STATUSTEXT) {
      this.statustext.push({ at: Date.now(), ...msg.fields });
      if (this.statustext.length > 200) this.statustext.shift();
    }
  }

  async open(port, baudRate = 57600, { heartbeatTimeout = 8000 } = {}) {
    await this.link.open(port, baudRate);
    this.attach();
    await this._heartbeatBurst();
    const deadline = Date.now() + heartbeatTimeout;
    while (Date.now() < deadline) {
      if (Date.now() - this.lastHeartbeat < 1500) break;
      await new Promise((r) => setTimeout(r, 100));
      if (Date.now() - this.lastHeartbeat > 900) this._heartbeatBurst(1).catch(() => {});
    }
    if (!this.lastHeartbeat) throw new Error('未收到飞控心跳（检查端口/波特率/飞控是否上电）');
    await this.requestAllStreams();
    // 预抓 dmesg：NuttX 环形缓冲只有约 4KB，越早越完整
    this.getDmesg().catch((err) => this.log('warn', `预抓 dmesg 失败: ${err.message || err}`));
    this.getUorbTop({ retry: false }).catch((err) => this.log('warn', `预抓 uorb top 失败: ${err.message || err}`));
    return true;
  }

  async _heartbeatBurst(count = 3) {
    for (let i = 0; i < count; i++) {
      await this.link.write(this.link.codec.heartbeat());
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  async requestAllStreams() {
    // 只用官方 MAV_DATA_STREAM 取值 0~8：PX4 与 ArduPilot 都认这套编号
    const streams = [[1, 20], [2, 10], [3, 5], [6, 5]];
    for (const [id, rate] of streams) {
      try { await this.link.write(this.link.codec.requestDataStream(id, rate)); } catch (_) { /* noop */ }
    }
    const intervals = [[24, 200000], [124, 200000], [2, 500000], [65, 200000], [36, 200000],
      [29, 100000], [137, 100000], [105, 100000], [54, 200000]];
    for (const [id, us] of intervals) {
      try { await this.link.write(this.link.codec.messageInterval(id, us)); } catch (_) { /* noop */ }
    }
  }

  clearText() {
    this.textChunks = [];
    this.textBytes = 0;
  }

  /** 丢弃已到达/在途的 SHELL 输出（Python 的 flushInput 等价物）。 */
  async flush(discardMs = 60) {
    this.textChunks = [];
    this.textBytes = 0;
    this.discardUntil = Date.now() + discardMs;
    await new Promise((r) => setTimeout(r, discardMs));
  }

  _joined() {
    return this.textChunks.join('');
  }

  async sendNshCommand(cmd, {
    timeout = 3.0, maxRetries = 2, idleTimeout = 1.0, requireEcho = true, signal = null,
  } = {}) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      await this.flush(40);
      this.log('debug', `NSH> ${cmd}`);
      const payload = new TextEncoder().encode(`${cmd}\n`);
      await this.link.write(this.link.codec.serialControl(payload, { device: 10, flags: 6 }));
      const started = Date.now();
      const deadline = started + timeout * 1000;
      let lastSeen = Date.now();
      let lastLen = 0;
      while (Date.now() < deadline) {
        if (signal?.aborted) return this._joined();
        await new Promise((r) => setTimeout(r, 40));
        const joined = this._joined();
        if (joined.length !== lastLen) { lastLen = joined.length; lastSeen = Date.now(); }
        if (requireEcho) {
          const p = joined.indexOf(cmd);
          if (p >= 0 && joined.indexOf('nsh>', p + cmd.length) >= 0) break;
        } else if (joined.indexOf('nsh>') >= 0) {
          break;
        }
        if (Date.now() - lastSeen > idleTimeout * 1000 && Date.now() - started > 220) break;
      }
      const result = this._joined();
      this.log('debug', `NSH< ${result.length} chars`);
      if (result.length > 5) return result;
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, 300));
        this.log('debug', '响应过短，重试');
      } else {
        return result;
      }
    }
    return this._joined();
  }

  async getDmesg({ force = false, timeout = 8.0 } = {}) {
    if (!force && this.dmesg !== null && this.dmesg !== '') return this.dmesg;
    const out = await this.sendNshCommand('dmesg', { timeout });
    if (out && out.length > 5) this.dmesg = out;
    return out;
  }

  async getHwVersion() {
    if (this.hwVersion !== null) return this.hwVersion || null;
    this.hwVersion = '';
    for (let i = 0; i < 3; i++) {
      const out = await this.sendNshCommand('ver all', { timeout: 3.0 });
      const m = /HW FMUM ID:\s*(0x[0-9A-Fa-f]+)/i.exec(out || '');
      if (m) { this.hwVersion = m[1].toLowerCase(); break; }
      await new Promise((r) => setTimeout(r, 400));
    }
    return this.hwVersion || null;
  }

  /**
   * 读取 IMU_GYRO_RATEMAX（Hz）——陀螺/加计发布率下限按它计算，而不是写死 400。
   * 读不到返回 null：调用方必须退化到「固件默认 400 + WARN」，不能静默当 PASS。
   */
  async getImuGyroRateMax({ force = false, timeout = 4.0 } = {}) {
    if (!force && Number.isFinite(this.imuGyroRateMax)) return this.imuGyroRateMax;
    for (let i = 0; i < 2; i++) {
      let out = '';
      try {
        out = await this.sendNshCommand('param show IMU_GYRO_RATEMAX', { timeout });
      } catch (_) { /* 串口忙/超时：重试一次 */ }
      const parsed = parseImuGyroRateMax(out);
      if (parsed !== null) {
        this.imuGyroRateMax = parsed;
        return parsed;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    this.imuGyroRateMax = null;
    return null;
  }

  async getUorbTop({ timeout = 15.0, force = false, retry = true } = {}) {
    if (this.uorbTop && !force) return this.uorbTop;
    const out = await this.sendNshCommand('uorb top -1', {
      timeout, maxRetries: 0, idleTimeout: 3.5, requireEcho: true,
    });
    const clean = stripAnsi(out || '');
    const table = {};
    for (const line of clean.split('\n')) {
      const m = /^([a-z_0-9]+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line.trim());
      if (m) {
        (table[m[1]] ||= {})[Number(m[2])] = Number(m[4]);
      }
    }
    this.log('debug', `uorb top: ${Object.keys(table).length} topics`);
    if (Object.keys(table).length === 0 && retry) {
      await new Promise((r) => setTimeout(r, 500));
      return this.getUorbTop({ timeout, force: true, retry: false });
    }
    if (Object.keys(table).length) this.uorbTop = table;
    return table;
  }

  /** 订阅一条 MAVLink 消息的发送频率（ArduPilot 用）。 */
  async setMessageInterval(id, intervalUs) {
    await this.link.write(this.link.codec.messageInterval(id, intervalUs));
  }

  /** 请求固件回一张消息（ArduPilot 的 AUTOPILOT_VERSION 等只按需回）。 */
  requestMessage(id, timeout = 1500) {
    return this.sendCommandLong(512, [id, 0, 0, 0, 0, 0, 0], timeout); // MAV_CMD_REQUEST_MESSAGE
  }

  /** 拉全量参数表（ArduPilot 参数区可读性检查）。 */
  async requestParamList() {
    await this.link.write(this.link.codec.paramRequestList(this.targetSystem, this.targetComponent));
  }

  async _readParamResponse({ id = null, index = null }, timeout = 2000) {
    return new Promise(async (resolve, reject) => {
      const entry = { id, index, resolve: (msg) => { clearTimeout(entry.timer); resolve(msg); } };
      entry.timer = setTimeout(() => {
        const i = this.paramResolvers.indexOf(entry);
        if (i >= 0) this.paramResolvers.splice(i, 1);
        resolve(null);
      }, timeout);
      this.paramResolvers.push(entry);
      try {
        await this.link.write(this.link.codec.paramRequestRead(
          id || '', Number.isInteger(index) ? index : -1, this.targetSystem, this.targetComponent));
      } catch (err) {
        clearTimeout(entry.timer);
        const i = this.paramResolvers.indexOf(entry);
        if (i >= 0) this.paramResolvers.splice(i, 1);
        reject(err);
      }
    });
  }

  async readParam(paramId, timeout = 2000) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const msg = await this._readParamResponse({ id: paramId }, timeout);
      if (msg) return msg.fields.param_value;
    }
    return null;
  }

  /** 按 PARAM_VALUE.param_index 读取单个参数槽位；返回完整消息供调用方核对索引。 */
  async readParamIndex(index, timeout = 800) {
    if (!Number.isInteger(index) || index < 0 || index > 32767) return null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const msg = await this._readParamResponse({ index }, timeout);
      if (msg && Number(msg.fields.param_index) === index) return msg;
    }
    return null;
  }

  async sendCommandLong(command, params = [], timeout = 3000) {
    const [p1 = 0, p2 = 0, p3 = 0, p4 = 0, p5 = 0, p6 = 0, p7 = 0] = params;
    this.link.write(this.link.codec.commandLong(command, p1, p2, p3, p4, p5, p6, p7,
      this.targetSystem, this.targetComponent));
    return new Promise((resolve) => {
      const entry = {
        command,
        resolve: (ack) => { clearTimeout(timer); resolve(ack); },
      };
      const timer = setTimeout(() => {
        const i = this.ackResolvers.indexOf(entry);
        if (i >= 0) this.ackResolvers.splice(i, 1);
        resolve(null);
      }, timeout);
      this.ackResolvers.push(entry);
    });
  }

  async reboot({ bootloader = false, timeout = 5000 } = {}) {
    const before = this.lastHeartbeat;
    const ack = await this.sendCommandLong(MAV_CMD_PREFLIGHT_REBOOT_SHUTDOWN,
      bootloader ? [3, 0, 0, 0] : [1, 0, 0, 0], timeout);
    return { ack, before };
  }
}

export function stripAnsi(text) {
  return String(text || '').replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '');
}

/** 从 `param show IMU_GYRO_RATEMAX` 输出取正整数 Hz；读不到返回 null（不能猜）。 */
export function parseImuGyroRateMax(out) {
  const m = /(?:^|\n)\s*(?:[xX*+]\s+)?IMU_GYRO_RATEMAX\b[^:\n]*:\s*([-+]?\d+(?:\.\d+)?)/.exec(stripAnsi(out || ''));
  if (!m) return null;
  const value = Number(m[1]);
  return Number.isFinite(value) && value > 0 ? value : null;
}
