'use strict';

/**
 * ArduPilot 遥测采集（MAVLink 数据源）。
 *
 * ArduPilot 没有 NSH shell，listener/uorb/bsondump 这些 PX4 通路在 AP 上都不存在，
 * 所以 AP 的传感器数据只能从 MAVLink 消息流取。本模块只负责"把消息流变成可统计的
 * 采样窗口"，不做任何判定——判定在 ap-judge.js。
 *
 * 官方单位（common.xml）：
 *   RAW_IMU / SCALED_IMU   xacc/yacc/zacc mG，xgyro/ygyro/zgyro mrad/s，
 *                          xmag/ymag/zmag mgauss，temperature cdegC
 *   HIGHRES_IMU            m/s²，rad/s，gauss，abs_pressure hPa，temperature degC
 *   SCALED_PRESSURE        press_abs hPa，temperature cdegC（气压计自身温度）
 *   GPS_RAW_INT            fix_type / satellites_visible / eph / epv
 *   BATTERY_STATUS         voltages[] mV（单体电压），current_battery cA
 *   SYS_STATUS             传感器位掩码、voltage_battery mV、current_battery cA
 *   AUTOPILOT_VERSION      flight_sw_version / board_version / uid
 *   PARAM_VALUE            param_value、param_count（固件声明的参数总数）
 *
 * 采样窗口按时间切片取用，不额外等待：订阅在连接阶段就建立，检测项取"最近 N 秒"。
 */

import { MAV } from './mavlink.js';
import { summarizeBootTexts } from './ap-readiness.js';

export const MG_TO_MS2 = 9.80665e-3;
export const MRAD_TO_RAD = 1e-3;
export const MGAUSS_TO_GA = 1e-3;
export const HPA_TO_PA = 100;

export const IMU_MSG_IDS = [MAV.RAW_IMU, MAV.SCALED_IMU, MAV.HIGHRES_IMU];

/**
 * 多实例 IMU / 多路气压的消息来源。
 *
 * ArduPilot 只有一套内置 IMU，额外实例由外接设备（如 CAN 罗盘、外置 IMU）以
 * SCALED_IMU2 / SCALED_IMU3 上报；气压计同理：SCALED_PRESSURE 是主气压计，
 * SCALED_PRESSURE2/3 是 BARO2/BARO3。每条采样都带实例号，逐实例判定时才不会混算。
 */
export const IMU_INSTANCE_SRC = {
  0: ['RAW_IMU', 'SCALED_IMU', 'HIGHRES_IMU'],
  1: ['SCALED_IMU2'],
  2: ['SCALED_IMU3'],
};
export const BARO_INSTANCE_SRC = {
  0: ['SCALED_PRESSURE', 'HIGHRES_IMU'],
  1: ['SCALED_PRESSURE2'],
  2: ['SCALED_PRESSURE3'],
};

const SRC_NAME = {
  [MAV.RAW_IMU]: 'RAW_IMU',
  [MAV.SCALED_IMU]: 'SCALED_IMU',
  [MAV.HIGHRES_IMU]: 'HIGHRES_IMU',
  [MAV.SCALED_IMU2]: 'SCALED_IMU2',
  [MAV.SCALED_IMU3]: 'SCALED_IMU3',
  [MAV.SCALED_PRESSURE]: 'SCALED_PRESSURE',
  [MAV.SCALED_PRESSURE2]: 'SCALED_PRESSURE2',
  [MAV.SCALED_PRESSURE3]: 'SCALED_PRESSURE3',
};

function num(v) {
  if (v === undefined || v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// 需要判断非法数值的测量字段不能在采集层静默丢弃 NaN/Infinity。
function rawNumber(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string' && /^[-+]?inf$/i.test(v)) return v.startsWith('-') ? -Infinity : Infinity;
  if (typeof v === 'string' && /^[-+]?nan$/i.test(v)) return NaN;
  return Number(v);
}

// 温度字段必须保留 NaN/Infinity，供判定层识别非法传感器输出；缺字段才是 null。
function temperature(v, divisor = 1) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string' && /^[-+]?inf$/i.test(v)) {
    return (v.startsWith('-') ? -Infinity : Infinity) / divisor;
  }
  if (typeof v === 'string' && /^[-+]?nan$/i.test(v)) return NaN;
  return Number(v) / divisor;
}

function axis3(get) {
  return [get('x'), get('y'), get('z')];
}

export class ApTelemetry {
  constructor() {
    this.conn = null;
    this.off = null;
    this.imu = [];          // 归一化 IMU / 压力 / 温度采样
    this.gps = [];
    this.batt = [];
    this.vib = [];
    this.can = [];
    this.rc = [];
    this.sys = null;
    this.sysAt = 0;
    this.version = null;
    this.texts = [];
    this.params = new Map();  // param_id → {value, type, count}
    this.paramCount = null;   // 固件声明的参数总数
    this.stamps = new Map();  // msgId → [到达时间戳]
    this.startedAt = Date.now();
    this.lastMsgAt = 0;
  }

  push(msg) {
    const now = Date.now();
    this.lastMsgAt = now;
    const arr = this.stamps.get(msg.id) || [];
    arr.push(now);
    if (arr.length > 600) arr.splice(0, arr.length - 300);
    this.stamps.set(msg.id, arr);

    const f = msg.fields || {};
    switch (msg.id) {
      case MAV.RAW_IMU:
      case MAV.SCALED_IMU:
        this.imu.push({
          t: now,
          src: SRC_NAME[msg.id],
          imuInst: 0,
          baroInst: null,
          gyro: axis3((k) => { const v = num(f[`${k}gyro`]); return v === null ? null : v * MRAD_TO_RAD; }),
          accel: axis3((k) => { const v = num(f[`${k}acc`]); return v === null ? null : v * MG_TO_MS2; }),
          mag: axis3((k) => { const v = num(f[`${k}mag`]); return v === null ? null : v * MGAUSS_TO_GA; }),
          temp: temperature(f.temperature, 100),
          tempSrc: 'imu',
          press: null,
        });
        break;
      case MAV.SCALED_IMU2:
      case MAV.SCALED_IMU3:
        // 外接 IMU 实例：与主 IMU 同单位（mG / mrad/s / mgauss / cdegC）
        this.imu.push({
          t: now,
          src: SRC_NAME[msg.id],
          imuInst: msg.id === MAV.SCALED_IMU2 ? 1 : 2,
          baroInst: null,
          gyro: axis3((k) => { const v = num(f[`${k}gyro`]); return v === null ? null : v * MRAD_TO_RAD; }),
          accel: axis3((k) => { const v = num(f[`${k}acc`]); return v === null ? null : v * MG_TO_MS2; }),
          mag: axis3((k) => { const v = num(f[`${k}mag`]); return v === null ? null : v * MGAUSS_TO_GA; }),
          temp: f.temperature === undefined ? null : num(f.temperature) / 100,
          tempSrc: 'imu',
          press: null,
        });
        break;
      case MAV.HIGHRES_IMU:
        this.imu.push({
          t: now,
          src: SRC_NAME[msg.id],
          imuInst: 0,
          baroInst: 0,
          gyro: axis3((k) => num(f[`${k}gyro`])),
          accel: axis3((k) => num(f[`${k}acc`])),
          mag: axis3((k) => num(f[`${k}mag`])),
          temp: temperature(f.temperature),
          tempSrc: 'imu',
          press: f.abs_pressure === undefined ? null : num(f.abs_pressure) * HPA_TO_PA,
        });
        break;
      case MAV.SCALED_PRESSURE:
      case MAV.SCALED_PRESSURE2:
      case MAV.SCALED_PRESSURE3:
        this.imu.push({
          t: now,
          src: SRC_NAME[msg.id],
          imuInst: null,
          baroInst: msg.id === MAV.SCALED_PRESSURE ? 0 : (msg.id === MAV.SCALED_PRESSURE2 ? 1 : 2),
          gyro: null,
          accel: null,
          mag: null,
          temp: f.temperature === undefined ? null : num(f.temperature) / 100,
          tempSrc: 'baro',
          press: f.press_abs === undefined ? null : num(f.press_abs) * HPA_TO_PA,
        });
        break;
      case MAV.GPS_RAW_INT:
        this.gps.push({
          t: now,
          fix: num(f.fix_type),
          sats: num(f.satellites_visible),
          lat: num(f.lat),
          lon: num(f.lon),
          alt: num(f.alt),
          eph: num(f.eph),
          epv: num(f.epv),
        });
        break;
      case MAV.BATTERY_STATUS:
        this.batt.push({
          t: now,
          voltages: Array.isArray(f.voltages) ? f.voltages.map(rawNumber) : [],
          current: num(f.current_battery),
          remaining: num(f.battery_remaining),
          id: num(f.id),
        });
        break;
      case MAV.SYS_STATUS:
        this.sys = f;
        this.sysAt = now;
        break;
      case MAV.AUTOPILOT_VERSION:
        this.version = f;
        break;
      case MAV.STATUSTEXT:
        this.texts.push({ t: now, text: String(f.text || ''), severity: num(f.severity) });
        break;
      case MAV.VIBRATION:
        this.vib.push({
          t: now,
          x: num(f.vibration_x), y: num(f.vibration_y), z: num(f.vibration_z),
          clip0: num(f.clipping_0), clip1: num(f.clipping_1), clip2: num(f.clipping_2),
        });
        break;
      case MAV.CAN_FRAME:
        this.can.push({ t: now, bus: num(f.bus), id: num(f.id), len: num(f.len) });
        break;
      case MAV.RC_CHANNELS_RAW:
      case MAV.RC_CHANNELS: {
        const chans = [];
        for (let i = 1; i <= 18; i++) {
          const v = num(f[`chan${i}_raw`]);
          if (v !== null) chans.push(v);
        }
        if (chans.length) this.rc.push({ t: now, chans, rssi: num(f.rssi) });
        break;
      }
      case MAV.PARAM_VALUE: {
        const id = String(f.param_id || '').replace(/\0/g, '');
        if (id) {
          const prev = this.params.get(id);
          this.params.set(id, {
            value: num(f.param_value),
            type: num(f.param_type),
            count: num(f.param_count),
            index: num(f.param_index),
            at: prev ? prev.at : now,      // 首次收到的时间
            lastAt: now,                   // 最近一次收到的时间（用于"本轮收到几条"）
          });
        }
        const c = num(f.param_count);
        if (c !== null && c > 0) this.paramCount = c;
        break;
      }
      default:
        break;
    }

    if (this.imu.length > 1500) this.imu.splice(0, this.imu.length - 1000);
    if (this.gps.length > 300) this.gps.splice(0, this.gps.length - 200);
    if (this.batt.length > 300) this.batt.splice(0, this.batt.length - 200);
    if (this.vib.length > 300) this.vib.splice(0, this.vib.length - 200);
    if (this.can.length > 300) this.can.splice(0, this.can.length - 200);
    if (this.rc.length > 300) this.rc.splice(0, this.rc.length - 200);
    if (this.texts.length > 120) this.texts.splice(0, this.texts.length - 60);
  }

  /** 最近 windowMs 毫秒的采样窗口。 */
  window(windowMs = 3000) {
    const from = Date.now() - windowMs;
    return {
      from,
      to: Date.now(),
      imu: this.imu.filter((s) => s.t >= from),
      gps: this.gps.filter((s) => s.t >= from),
      batt: this.batt.filter((s) => s.t >= from),
    };
  }

  /** 窗口内某个来源的采样条数。 */
  countOf(win, src) {
    return win.imu.filter((s) => s.src === src).length;
  }

  /**
   * 选出窗口内的 IMU 主来源：优先 RAW_IMU（未滤波原始值），其次 SCALED_IMU，
   * 最后 HIGHRES_IMU。三者是同一颗器件的不同编码，不混算。
   *
   * inst 参数指定实例：0 = 内置 IMU，1/2 = SCALED_IMU2/3 上报的外接 IMU。
   */
  pickImuSource(win, inst = 0) {
    const order = IMU_INSTANCE_SRC[inst] || [];
    let best = null;
    for (const name of order) {
      const n = this.countOf(win, name);
      if (n && (!best || n > best.n)) best = { id: name, name, n };
    }
    return best;
  }

  /** 窗口内出现过数据的 IMU 实例号（升序）。 */
  imuInstances(win) {
    const set = new Set();
    for (const s of win.imu) {
      if (s.imuInst === null || s.imuInst === undefined) continue;
      set.add(s.imuInst);
    }
    return [...set].sort((a, b) => a - b);
  }

  /** 窗口内出现过有效气压的实例号（升序）。 */
  baroInstances(win) {
    const set = new Set();
    for (const s of win.imu) {
      if (s.baroInst === null || s.baroInst === undefined) continue;
      if (!Number.isFinite(s.press)) continue;
      set.add(s.baroInst);
    }
    return [...set].sort((a, b) => a - b);
  }

  /** 取某个来源的采样记录。 */
  records(win, src) {
    return win.imu.filter((s) => s.src === src);
  }

  /** 取某个实例的记录：kind = 'imu' | 'baro'。 */
  recordsFor(win, inst, kind) {
    if (kind === 'baro') {
      return win.imu.filter((s) => s.baroInst === inst && Number.isFinite(s.press));
    }
    const src = this.pickImuSource(win, inst);
    return src ? this.records(win, src.name) : [];
  }

  /** 某个实例的主来源名（没有数据时返回空串）。 */
  sourceFor(win, inst, kind) {
    if (kind === 'baro') {
      const names = BARO_INSTANCE_SRC[inst] || [];
      let best = null;
      for (const name of names) {
        const n = this.countOf(win, name);
        if (n && (!best || n > best.n)) best = { name, n };
      }
      return best ? best.name : '';
    }
    const src = this.pickImuSource(win, inst);
    return src ? src.name : '';
  }

  /** 最近窗口内的消息速率（Hz）。 */
  rate(id, windowMs = 2000) {
    const arr = this.stamps.get(id) || [];
    if (arr.length < 2) return 0;
    const from = Date.now() - windowMs;
    let n = 0;
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i] < from) break;
      n += 1;
    }
    if (n < 2) return 0;
    return (n - 1) / (windowMs / 1000);
  }

  /** IMU 数据流实测速率（各来源里最快的那个），Hz。 */
  imuRate(windowMs = 2000) {
    let best = 0;
    for (const id of [MAV.RAW_IMU, MAV.SCALED_IMU, MAV.HIGHRES_IMU, MAV.SCALED_IMU2, MAV.SCALED_IMU3]) {
      const r = this.rate(id, windowMs);
      if (r > best) best = r;
    }
    return best;
  }

  /**
   * 开机固件消息汇总（只作展示，不参与器件判定）。
   * 生产板是初始化状态，固件上电自报的一堆"没就绪"属正常输出。
   */
  bootSummary() {
    return summarizeBootTexts(this.texts.map((x) => x.text));
  }

  /**
   * 等板子从"刚上电"进入"稳定出数"。
   *
   * 生产板刚烧完上电时驱动还在初始化，这时取数会把"没准备好"误判成"器件坏"。
   * 判据：收到 SYS_STATUS，且 IMU 数据流已连续稳定流出一段时间。
   *
   * @returns {{ready:boolean, reason:string, elapsedMs:number}}
   */
  async waitReady({ timeoutMs = 8000, settleMs = 1000, minHz = 5 } = {}) {
    const started = Date.now();
    let flowingSince = 0;
    for (;;) {
      const now = Date.now();
      const hz = this.imuRate(2000);
      if (hz >= minHz) {
        if (!flowingSince) flowingSince = now;
      } else {
        flowingSince = 0;
      }
      const stable = !!flowingSince && (now - flowingSince) >= settleMs;
      if (this.sys && stable) {
        return {
          ready: true,
          reason: `SYS_STATUS 已到、IMU 数据流稳定（${hz.toFixed(1)} Hz）`,
          elapsedMs: now - started,
        };
      }
      if (now - started >= timeoutMs) {
        const why = !this.sys ? '未收到 SYS_STATUS' : `IMU 数据流未稳定（${hz.toFixed(1)} Hz）`;
        return {
          ready: false,
          reason: `${why}——等满 ${(timeoutMs / 1000).toFixed(0)} s 仍未就绪`,
          elapsedMs: now - started,
        };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** 距离最后一条消息过去了多少秒。 */
  lastAge() {
    if (!this.lastMsgAt) return Infinity;
    return (Date.now() - this.lastMsgAt) / 1000;
  }

  /** 等待条件成立；超时后返回最后一次求值结果。 */
  async waitFor(predicate, timeoutMs = 3000, stepMs = 40) {
    const started = Date.now();
    for (;;) {
      if (predicate(this)) return true;
      if (Date.now() - started >= timeoutMs) return predicate(this);
      await new Promise((r) => setTimeout(r, stepMs));
    }
  }
}

/**
 * 建立（或复用）遥测通道，并订阅 ArduPilot 需要的数据流。
 * 返回 null 表示链路不可用。
 */
export async function ensureApTelemetry(conn, state) {
  if (!conn) return null;
  let t = state?.apTelemetry;
  if (!t || t.conn !== conn) {
    t = new ApTelemetry();
    t.conn = conn;
    t.off = conn.onTelemetry((msg) => t.push(msg));
    if (state) state.apTelemetry = t;
  }
  await requestApStreams(conn);
  return t;
}

/**
 * 订阅 ArduPilot 数据流。
 * ArduPilot 的 IMU/压力/电池等流默认不发，必须显式请求：
 *   - REQUEST_DATA_STREAM：RAW_SENSORS(1) / EXTENDED_STATUS(2) / EXTRA1(6)
 *   - MESSAGE_INTERVAL：逐条消息设定频率
 * 两种都发：不同 ArduPilot 版本支持的组合不一样。
 * RAW_SENSORS 请求 50 Hz：默认 10 Hz 的采样帧数太少，判不了噪声 σ，也抓不住毛刺。
 */
export async function requestApStreams(conn) {
  if (!conn?.link?.codec) return;
  const intervals = [
    [MAV.SYS_STATUS, 500000],
    [MAV.GPS_RAW_INT, 200000],
    [MAV.RAW_IMU, 20000],
    [MAV.SCALED_IMU, 20000],
    [MAV.HIGHRES_IMU, 20000],
    [MAV.SCALED_PRESSURE, 200000],
    [MAV.SCALED_PRESSURE2, 200000],
    [MAV.SCALED_PRESSURE3, 200000],
    [MAV.SCALED_IMU2, 20000],
    [MAV.SCALED_IMU3, 20000],
    [MAV.BATTERY_STATUS, 500000],
    [MAV.VIBRATION, 500000],
    [MAV.CAN_FRAME, 500000],
    [MAV.RC_CHANNELS_RAW, 100000],
    [MAV.RC_CHANNELS, 100000],
  ];
  for (const [id, us] of intervals) {
    try { await conn.setMessageInterval(id, us); } catch (_) { /* 固件可能不支持该消息 */ }
  }
  for (const [stream, rate] of [[1, 50], [2, 2], [6, 10]]) {
    try { await conn.link.write(conn.link.codec.requestDataStream(stream, rate)); } catch (_) { /* noop */ }
  }
  // AUTOPILOT_VERSION 只在请求时回（固件版本/板型/UID）
  try { conn.requestMessage(MAV.AUTOPILOT_VERSION).catch(() => {}); } catch (_) { /* noop */ }
}
