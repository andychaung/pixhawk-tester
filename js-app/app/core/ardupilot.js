'use strict';

/**
 * ArduPilot 检测后端（MAVLink 数据源）。
 *
 * 背景：ArduPilot 没有 NSH shell，listener/uorb/bsondump/mtd 这些 PX4 通路
 * 在 AP 上都不存在，所以 AP 的传感器数据只能从 MAVLink 消息流取。
 * 本模块只服务于 ArduPilot（PX4 通路仍走 listener/NSH，不受影响）。
 *
 * 数据来源（全部为官方 MAVLink 消息，单位按官方 XML）：
 *   RAW_IMU / SCALED_IMU  xacc/yacc/zacc mG，xgyro/ygyro/zgyro mrad/s，
 *                         xmag/ymag/zmag mgauss，temperature cdegC
 *   HIGHRES_IMU           m/s²，rad/s，Ga，hPa，degC
 *   SCALED_PRESSURE       press_abs hPa，temperature cdegC
 *   GPS_RAW_INT           fix_type / satellites_visible / eph / epv
 *   BATTERY_STATUS        voltages[10] mV；SYS_STATUS voltage_battery mV
 *   SYS_STATUS            onboard_control_sensors_present/enabled/health
 *   AUTOPILOT_VERSION     flight_sw_version / board_version / uid
 *
 * 判据沿用未校准口径（R13/R14）：按 raw 判，量级越界不判坏，
 * 只有器件自证（固件自报不健康、读数非有限、塌陷、打量程端点）才判 FAIL。
 */

import { MAV } from './mavlink.js';
import { MAV_ENUMS } from './mavlink-defs.js';
import { PASS, FAIL, WARN, SKIP } from './sensors.js';

// ---- 官方单位换算 ----
const MG_TO_MS2 = 9.80665e-3;
const MRAD_TO_RAD = 1e-3;
const MGAUSS_TO_GA = 1e-3;
const HPA_TO_PA = 100;

// ---- 未校准判据阈值（与 core/sensors.js 的 R14 基线一致） ----
const GYRO_BIAS_SUSPECT = 0.05;   // rad/s
const GYRO_BIAS_MAX = 0.175;      // rad/s
const ACCEL_G = 9.81;
const ACCEL_SUSPECT_TOL = 0.5;
const ACCEL_FAIL_TOL = 1.0;
const MAG_MIN = 0.10;
const MAG_MAX = 1.50;
const MAG_COLLAPSE_MIN = 0.02;
const MAG_RAIL = 13.0 * 0.99;
const BARO_MIN = 30000.0;
const BARO_MAX = 120000.0;
const TEMP_MIN = -40;
const TEMP_MAX = 85;

// 官方 MAV_SYS_STATUS_SENSOR 位
const BIT_GYRO = 0x01;
const BIT_ACCEL = 0x02;
const BIT_MAG = 0x04;
const BIT_BARO = 0x08;
const BIT_GPS = 0x20;

const IMU_IDS = [MAV.RAW_IMU, MAV.SCALED_IMU, MAV.HIGHRES_IMU];

function toNum(v) {
  if (v === undefined || v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function norm(v) {
  if (!v || v.length !== 3) return null;
  if (!v.every((x) => Number.isFinite(x))) return null;
  return Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
}

function median(arr) {
  const a = (arr || []).filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

function dps(rad) {
  return (rad * 180 / Math.PI).toFixed(1);
}

/**
 * MAVLink 遥测收集器：把连接上收到的所有消息按需归一化成 SI 单位并缓存。
 * 速率用最近窗口内的到达时间统计，不受连接初期"首帧等待"影响。
 */
export class ApTelemetry {
  constructor() {
    this.conn = null;
    this.off = null;
    this.imu = [];        // 归一化后的 IMU / 压力采样
    this.gps = [];
    this.batt = [];
    this.sys = null;      // SYS_STATUS
    this.sysAt = 0;
    this.version = null;  // AUTOPILOT_VERSION
    this.texts = [];      // STATUSTEXT
    this.params = new Map();
    this.stamps = new Map(); // msgId → [到达时间戳]
  }

  push(msg) {
    const now = Date.now();
    const arr = this.stamps.get(msg.id) || [];
    arr.push(now);
    if (arr.length > 400) arr.splice(0, arr.length - 200);
    this.stamps.set(msg.id, arr);

    const f = msg.fields || {};
    switch (msg.id) {
      case MAV.RAW_IMU:
      case MAV.SCALED_IMU: {
        this.imu.push({
          t: now,
          src: msg.name || 'IMU',
          gyro: [f.xgyro, f.ygyro, f.zgyro].map((v) => {
            const n = toNum(v);
            return n === null ? null : n * MRAD_TO_RAD;
          }),
          accel: [f.xacc, f.yacc, f.zacc].map((v) => {
            const n = toNum(v);
            return n === null ? null : n * MG_TO_MS2;
          }),
          mag: [f.xmag, f.ymag, f.zmag].map((v) => {
            const n = toNum(v);
            return n === null ? null : n * MGAUSS_TO_GA;
          }),
          temp: f.temperature === undefined ? null : toNum(f.temperature) / 100,
          press: null,
        });
        break;
      }
      case MAV.HIGHRES_IMU: {
        this.imu.push({
          t: now,
          src: 'HIGHRES_IMU',
          gyro: [f.xgyro, f.ygyro, f.zgyro].map(toNum),
          accel: [f.xacc, f.yacc, f.zacc].map(toNum),
          mag: [f.xmag, f.ymag, f.zmag].map(toNum),
          temp: toNum(f.temperature),
          press: f.abs_pressure === undefined ? null : toNum(f.abs_pressure) * HPA_TO_PA,
        });
        break;
      }
      case MAV.SCALED_PRESSURE: {
        this.imu.push({
          t: now,
          src: 'SCALED_PRESSURE',
          gyro: null,
          accel: null,
          mag: null,
          temp: f.temperature === undefined ? null : toNum(f.temperature) / 100,
          press: f.press_abs === undefined ? null : toNum(f.press_abs) * HPA_TO_PA,
        });
        break;
      }
      case MAV.GPS_RAW_INT: {
        this.gps.push({
          t: now,
          fix: toNum(f.fix_type),
          sats: toNum(f.satellites_visible),
          lat: toNum(f.lat),
          lon: toNum(f.lon),
          alt: toNum(f.alt),
          eph: toNum(f.eph),
          epv: toNum(f.epv),
        });
        break;
      }
      case MAV.BATTERY_STATUS: {
        this.batt.push({
          t: now,
          voltages: Array.isArray(f.voltages) ? f.voltages.map(toNum) : [],
          current: toNum(f.current_battery),
          remaining: toNum(f.battery_remaining),
        });
        break;
      }
      case MAV.SYS_STATUS: {
        this.sys = f;
        this.sysAt = now;
        break;
      }
      case MAV.AUTOPILOT_VERSION: {
        this.version = f;
        break;
      }
      case MAV.STATUSTEXT: {
        this.texts.push({ t: now, text: String(f.text || '') });
        break;
      }
      case MAV.PARAM_VALUE: {
        const id = String(f.param_id || '').replace(/\0/g, '');
        if (id) this.params.set(id, { value: toNum(f.param_value), type: toNum(f.param_type), count: toNum(f.param_count) });
        break;
      }
      default:
        break;
    }

    if (this.imu.length > 800) this.imu.splice(0, this.imu.length - 500);
    if (this.gps.length > 200) this.gps.splice(0, this.gps.length - 100);
    if (this.batt.length > 200) this.batt.splice(0, this.batt.length - 100);
    if (this.texts.length > 100) this.texts.splice(0, this.texts.length - 50);
  }

  /** 最近窗口内的消息速率（Hz）。 */
  rate(id, windowMs = 2000) {
    const arr = this.stamps.get(id) || [];
    if (arr.length < 2) return 0;
    const now = Date.now();
    const from = now - windowMs;
    let n = 0;
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i] < from) break;
      n += 1;
    }
    if (n < 2) return 0;
    return (n - 1) / (windowMs / 1000);
  }

  /** IMU 三个来源里任一有速率就算有数据流。 */
  imuRate() {
    let r = 0;
    for (const id of IMU_IDS) r = Math.max(r, this.rate(id));
    return r;
  }

  lastAge() {
    let last = 0;
    for (const arr of this.stamps.values()) {
      const t = arr[arr.length - 1];
      if (t && t > last) last = t;
    }
    return last ? (Date.now() - last) / 1000 : Infinity;
  }

  async waitFor(predicate, timeoutMs = 3000, stepMs = 50) {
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
 *   - REQUEST_DATA_STREAM：RAW_SENSORS / EXTENDED_STATUS / EXTRA1
 *   - MESSAGE_INTERVAL：逐条消息设定频率
 * 两种都发：不同 ArduPilot 版本支持的组合不一样。
 */
export async function requestApStreams(conn) {
  if (!conn?.link?.codec) return;
  const intervals = [
    [MAV.SYS_STATUS, 500000],
    [MAV.GPS_RAW_INT, 200000],
    [MAV.RAW_IMU, 100000],
    [MAV.SCALED_IMU, 100000],
    [MAV.HIGHRES_IMU, 100000],
    [MAV.SCALED_PRESSURE, 200000],
    [MAV.BATTERY_STATUS, 500000],
  ];
  for (const [id, us] of intervals) {
    try { await conn.setMessageInterval(id, us); } catch (_) { /* 固件可能不支持该消息 */ }
  }
  for (const [stream, rate] of [[1, 10], [2, 2], [6, 10]]) {
    try { await conn.link.write(conn.link.codec.requestDataStream(stream, rate)); } catch (_) { /* noop */ }
  }
  // AUTOPILOT_VERSION 只在请求时回（固件版本/板型/UID）
  try { conn.requestMessage(MAV.AUTOPILOT_VERSION).catch(() => {}); } catch (_) { /* noop */ }
}

/** 解 SYS_STATUS 的传感器位 → 名称列表。 */
export function sensorBits(mask) {
  const table = MAV_ENUMS?.MAV_SYS_STATUS_SENSOR || {};
  const m = Number(mask) >>> 0;
  return Object.entries(table)
    .filter(([bit]) => (m & Number(bit)) !== 0)
    .map(([, name]) => String(name).replace(/^MAV_SYS_STATUS_SENSOR_/, ''));
}

/** 由 SYS_STATUS 推导在位硬件（AP 侧的"拓扑"）。 */
export function detectApTopology(t) {
  const sys = t?.sys;
  if (!sys) {
    return {
      confirmed: false,
      source: 'MAVLink（未收到 SYS_STATUS）',
      gyro: 1, accel: 1, mag: 1, baro: 1, gps: 0, battery: 0,
      note: '未收到 SYS_STATUS：按 ArduPilot 常规配置（1 组 IMU/磁/气压）显示，'
        + 'GPS/电池按实际收到的数据流再补',
    };
  }
  const present = Number(sys.onboard_control_sensors_present) >>> 0;
  const gps = (present & BIT_GPS) !== 0;
  return {
    confirmed: true,
    source: 'SYS_STATUS 传感器位（MAVLink）',
    gyro: (present & BIT_GYRO) ? 1 : 0,
    accel: (present & BIT_ACCEL) ? 1 : 0,
    mag: (present & BIT_MAG) ? 1 : 0,
    baro: (present & BIT_BARO) ? 1 : 0,
    gps: gps ? 1 : 0,
    battery: t.batt.length ? 1 : 0,
    note: `固件自报在位传感器：${sensorBits(present).join('、') || '无'}`,
  };
}

/** 取某一类 IMU 采样（优先 RAW_IMU，即未滤波原始值）。 */
function imuRows(t, key) {
  // 注意：这里只要求"有这一组三轴值"，不要求有限——nan/inf 是器件自证，
  // 要留给判据去判坏，不能在这里被过滤掉变成"没数据→跳过"。
  const all = (t?.imu || []).filter((s) => Array.isArray(s[key]) && s[key].length === 3);
  if (!all.length) return [];
  const raw = all.filter((s) => s.src === 'RAW_IMU');
  return raw.length ? raw : all;
}

/** 该组三轴里有没有非有限值（nan/inf）。 */
function hasInvalid(rows, key) {
  return rows.some((s) => s[key].some((v) => !Number.isFinite(v)));
}

function pressRows(t) {
  return (t?.imu || []).filter((s) => Number.isFinite(s.press));
}

function tempRows(t) {
  return (t?.imu || []).filter((s) => Number.isFinite(s.temp));
}

/** 等待 IMU 采样到位（最多 timeoutMs）。 */
async function waitImu(t, timeoutMs = 2500) {
  if (!t) return false;
  return t.waitFor((x) => imuRows(x, 'gyro').length >= 10
    || imuRows(x, 'accel').length >= 10, timeoutMs);
}

// ---------------------------------------------------------------------
// 检测项
// ---------------------------------------------------------------------

export async function testApFirmware(conn, state) {
  const name = '固件版本与机型';
  const waitMs = Number(state?.apTimeout) || 2500;
  const t = state?.apTelemetry;
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  await t.waitFor((x) => !!x.version, waitMs);
  const parts = [];
  const v = t.version;
  if (v) {
    const sw = Number(v.flight_sw_version) >>> 0;
    const major = (sw >>> 24) & 0xff;
    const minor = (sw >>> 16) & 0xff;
    const patch = (sw >>> 8) & 0xff;
    const tag = sw & 0xff;
    const typeTxt = { 0: 'dev', 64: 'alpha', 128: 'beta', 192: 'rc', 255: 'release' }[tag] || `type=${tag}`;
    parts.push(`飞控版本 ${major}.${minor}.${patch} (${typeTxt})`);
    if (v.board_version !== undefined) parts.push(`板型版本 ${v.board_version}`);
    if (v.uid !== undefined && v.uid !== null) parts.push(`UID ${v.uid}`);
  }
  const texts = t.texts.map((x) => x.text).filter(Boolean);
  const vehicle = texts.find((s) => /Ardu(Copter|Plane|Rover|Sub|Blimp)/i.test(s)) || null;
  if (vehicle) parts.push(`机型文本「${vehicle}」`);
  const hb = conn?.heartbeatInfo || {};
  if (hb.autopilot !== undefined) parts.push(`autopilot=${hb.autopilot}`);

  if (!parts.length) {
    return { name, status: WARN,
      detail: '未收到 AUTOPILOT_VERSION/STATUSTEXT：固件不回版本信息（无法核对固件版本），'
        + '不影响硬件判据' };
  }
  return { name, status: PASS, detail: parts.join('，') };
}

export async function testApGyro(conn, state) {
  const name = '陀螺仪';
  const waitMs = Number(state?.apTimeout) || 2500;
  const t = state?.apTelemetry;
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  await waitImu(t, waitMs);
  const rows = imuRows(t, 'gyro');
  if (!rows.length) {
    return { name, status: SKIP,
      detail: '未收到 RAW_IMU/SCALED_IMU/HIGHRES_IMU 的陀螺数据——ArduPilot 未上报该数据流'
        + '（不是器件故障，无法据此判坏）' };
  }
  const mags = rows.map((s) => norm(s.gyro)).filter((v) => v !== null);
  if (!mags.length) {
    return { name, status: FAIL,
      detail: `陀螺读数非有限值（nan/inf），共 ${rows.length} 帧——驱动输出无效，判该路异常` };
  }  const med = median(mags);
  const max = Math.max(...mags);
  const rate = t.imuRate();
  const src = rows[rows.length - 1].src;
  const badFrames = rows.length - mags.length;
  const badNote = badFrames ? `，其中 ${badFrames} 帧为非有限值（已剔除）` : '';
  const valTxt = `中位 |ω|=${med.toFixed(4)} rad/s（${dps(med)} dps），最大 ${max.toFixed(4)} rad/s`
    + `（${dps(max)} dps），${rate.toFixed(1)} Hz（${src}）${badNote}`;
  if (med >= GYRO_BIAS_MAX) {
    return { name, status: FAIL,
      detail: `静止零偏超差: 中位 |ω|=${med.toFixed(4)} rad/s（${dps(med)} dps）≥ ${GYRO_BIAS_MAX} rad/s`
        + `（${dps(GYRO_BIAS_MAX)} dps）——出厂不校准，raw 读数含零偏属正常，`
        + `但这个量级已超任何在规格内的料（同类料上限 ±10 dps）(${valTxt})` };
  }
  if (med >= GYRO_BIAS_SUSPECT) {
    return { name, status: WARN,
      detail: `静止零偏偏大（可疑，不判坏）: 中位 |ω|=${med.toFixed(4)} rad/s（${dps(med)} dps）`
        + `≥ 可疑线 ${GYRO_BIAS_SUSPECT} rad/s（${dps(GYRO_BIAS_SUSPECT)} dps），未超差`
        + `（${GYRO_BIAS_MAX} rad/s）(${valTxt})——未校准料本身就有几 dps 零偏，请静置勿碰复测一次` };
  }
  if (rate < 1) {
    return { name, status: WARN, detail: `陀螺数据更新过慢（${rate.toFixed(2)} Hz）(${valTxt})` };
  }
  return { name, status: PASS, detail: `静止零偏在未校准可接受范围内：${valTxt}` };
}

export async function testApAccel(conn, state) {
  const name = '加速度计';
  const waitMs = Number(state?.apTimeout) || 2500;
  const t = state?.apTelemetry;
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  await waitImu(t, waitMs);
  const rows = imuRows(t, 'accel');
  if (!rows.length) {
    return { name, status: SKIP,
      detail: '未收到 RAW_IMU/SCALED_IMU/HIGHRES_IMU 的加速度数据——ArduPilot 未上报该数据流'
        + '（不是器件故障，无法据此判坏）' };
  }
  const mags = rows.map((s) => norm(s.accel)).filter((v) => v !== null);
  if (!mags.length) {
    return { name, status: FAIL,
      detail: `加速度读数非有限值（nan/inf），共 ${rows.length} 帧——驱动输出无效，判该路异常` };
  }
  const med = median(mags);
  const dev = Math.abs(med - ACCEL_G);
  const rate = t.imuRate();
  const src = rows[rows.length - 1].src;
  const badFrames = rows.length - mags.length;
  const badNote = badFrames ? `，其中 ${badFrames} 帧为非有限值（已剔除）` : '';
  const valTxt = `中位 |a|=${med.toFixed(3)} m/s²，偏离 1 g ${dev.toFixed(3)} m/s²`
    + `（${(dev / 9.80665 * 1000).toFixed(0)} mg），${rate.toFixed(1)} Hz（${src}）${badNote}`;
  if (dev > ACCEL_FAIL_TOL) {
    return { name, status: FAIL,
      detail: `静置模长超差: 中位 |a|=${med.toFixed(3)} m/s²，偏离 1 g 达 ${dev.toFixed(3)} m/s²`
        + `（>${ACCEL_FAIL_TOL.toFixed(1)}），允许 ${(ACCEL_G - ACCEL_FAIL_TOL).toFixed(2)}~`
        + `${(ACCEL_G + ACCEL_FAIL_TOL).toFixed(2)}——模长与摆放姿态无关，未校准料也只能解释百分之几`
        + `(${valTxt})` };
  }
  if (dev > ACCEL_SUSPECT_TOL) {
    return { name, status: WARN,
      detail: `静置模长离群（可疑，不判坏）: 中位 |a|=${med.toFixed(3)} m/s²，偏离 ${dev.toFixed(3)} m/s²，`
        + `未超差（${ACCEL_FAIL_TOL.toFixed(1)}）但已超可疑线（${ACCEL_SUSPECT_TOL.toFixed(1)}）(${valTxt})` };
  }
  if (rate < 1) {
    return { name, status: WARN, detail: `加速度数据更新过慢（${rate.toFixed(2)} Hz）(${valTxt})` };
  }
  return { name, status: PASS, detail: `静置模长在未校准可接受范围内：${valTxt}` };
}

export async function testApMag(conn, state) {
  const name = '磁力计';
  const waitMs = Number(state?.apTimeout) || 2500;
  const t = state?.apTelemetry;
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  await waitImu(t, waitMs);
  const rows = imuRows(t, 'mag');
  if (!rows.length) {
    return { name, status: SKIP,
      detail: '未收到 RAW_IMU/SCALED_IMU/HIGHRES_IMU 的磁力计数据——ArduPilot 未上报该数据流'
        + '（MAVLink2 没有 SCALED_MAG，磁数据只能从 IMU 消息的 xmag/ymag/zmag 取）' };
  }
  const mags = rows.map((s) => norm(s.mag)).filter((v) => v !== null);
  if (!mags.length) {
    return { name, status: FAIL,
      detail: `磁力计读数非有限值（nan/inf），共 ${rows.length} 帧——驱动输出无效，判该路异常` };
  }
  const med = median(mags);
  const max = Math.max(...mags);
  const src = rows[rows.length - 1].src;
  const valTxt = `中位 |m|=${med.toFixed(4)} Ga，最大 ${max.toFixed(4)} Ga（${src}）`;
  if (max >= MAG_RAIL) {
    return { name, status: FAIL,
      detail: `磁力计读数打满量程: max|m_axis|=${max.toFixed(4)} Ga（≈±13 G 端点）`
        + `——地磁只有 0.25~0.65 G，raw 落到端点说明数据通路或芯片输出异常，判该路器件异常(${valTxt})` };
  }
  if (med < MAG_COLLAPSE_MIN) {
    return { name, status: FAIL,
      detail: `磁力计读数塌陷: 中位 |m|=${med.toFixed(4)} Ga < ${MAG_COLLAPSE_MIN} Ga（2 μT）`
        + `——地磁在任何朝向下都不会只剩这么点，判该路器件/数据通路异常(${valTxt})` };
  }
  if (med < MAG_MIN || med > MAG_MAX) {
    return { name, status: PASS,
      detail: `raw 模长 |m|=${med.toFixed(4)} Ga 在宽区间 ${MAG_MIN}~${MAG_MAX} 之外，`
        + `但器件证据正常（数据在更新、读数有限）——raw 未扣硬磁偏置，|m| 随摆放朝向与周边磁源变化，`
        + `这是场/姿态的证据、不是芯片证据，本项不判器件；需要罗盘精度请做 6 面场校准后再测（${valTxt}）` };
  }
  return { name, status: PASS, detail: `模长在未校准宽区间内：${valTxt}` };
}

export async function testApBaro(conn, state) {
  const name = '气压计';
  const waitMs = Number(state?.apTimeout) || 2500;
  const t = state?.apTelemetry;
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  await t.waitFor((x) => pressRows(x).length >= 5, waitMs);
  const rows = pressRows(t);
  if (!rows.length) {
    return { name, status: SKIP,
      detail: '未收到 SCALED_PRESSURE/HIGHRES_IMU 的气压数据——ArduPilot 未上报该数据流'
        + '（不是器件故障，无法据此判坏）' };
  }
  const vals = rows.map((s) => s.press);
  const med = median(vals);
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const src = rows[rows.length - 1].src;
  const valTxt = `中位 ${(med / 100).toFixed(2)} hPa（${med.toFixed(1)} Pa），`
    + `范围 ${(min / 100).toFixed(2)}~${(max / 100).toFixed(2)} hPa（${src}）`;
  if (!Number.isFinite(med)) {
    return { name, status: FAIL, detail: `气压读数为 nan——驱动输出无效，判该路异常（${valTxt}）` };
  }
  if (med < BARO_MIN || med > BARO_MAX) {
    return { name, status: FAIL,
      detail: `气压 ${med.toFixed(1)} Pa 超出 ${BARO_MIN.toFixed(0)}~${BARO_MAX.toFixed(0)}`
        + `（量程外不是校准能解释的，器件或总线异常）(${valTxt})` };
  }
  const temps = tempRows(t).map((s) => s.temp);
  const tMed = median(temps);
  const tempTxt = tMed === null ? '' : `，温度 ${tMed.toFixed(1)}℃`;
  if (tMed !== null && (tMed < TEMP_MIN || tMed > TEMP_MAX)) {
    return { name, status: FAIL,
      detail: `温度读数 ${tMed.toFixed(1)}℃ 超出芯片输出范围（${TEMP_MIN}~${TEMP_MAX}℃）`
        + `——温度通道与压力读数同源，判该路器件异常(${valTxt})` };
  }
  return { name, status: PASS, detail: `气压在合理区间：${valTxt}${tempTxt}` };
}

export async function testApGps(conn, state) {
  const name = 'GPS';
  const waitMs = Number(state?.apTimeout) || 2500;
  const t = state?.apTelemetry;
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  await t.waitFor((x) => x.gps.length >= 3, waitMs);
  if (!t.gps.length) {
    return { name, status: SKIP,
      detail: '未收到 GPS_RAW_INT——该板未接 GPS 模块或 ArduPilot 未开启 GPS 数据流'
        + '（不是模块故障）' };
  }
  const last = t.gps[t.gps.length - 1];
  const age = (Date.now() - last.t) / 1000;
  const rate = t.rate(MAV.GPS_RAW_INT);
  const fixTxt = { 0: '无定位', 1: '无定位', 2: '2D', 3: '3D', 4: '3D+DGPS' }[last.fix] ?? `类型 ${last.fix}`;
  const valTxt = `定位 ${fixTxt}，可见卫星 ${last.sats ?? '?'}，更新率 ${rate.toFixed(1)} Hz`
    + (last.eph ? `，水平精度 ${(last.eph / 100).toFixed(2)} m` : '');
  if (age > 3) {
    return { name, status: FAIL, detail: `GPS 数据不新鲜（${age.toFixed(1)}s 前更新）(${valTxt})` };
  }
  if (last.fix === 0 || last.fix === 1) {
    return { name, status: WARN,
      detail: `GPS 模块在位且数据在更新，但没有定位解（${valTxt}）——室内/无星环境属正常，`
        + '需在有星环境复测' };
  }
  if ((last.sats ?? 0) < 4) {
    return { name, status: WARN,
      detail: `已定位但可见卫星偏少（${last.sats}）(${valTxt})——信号环境问题，不判器件` };
  }
  return { name, status: PASS, detail: `GPS 正常：${valTxt}` };
}

export async function testApBattery(conn, state) {
  const name = '电池';
  const waitMs = Number(state?.apTimeout) || 2500;
  const t = state?.apTelemetry;
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  await t.waitFor((x) => x.batt.length >= 1, waitMs);
  let voltMv = null;
  let source = '';
  const last = t.batt[t.batt.length - 1];
  if (last) {
    const v = (last.voltages || []).find((x) => Number.isFinite(x) && x > 0);
    if (v !== undefined) { voltMv = v; source = 'BATTERY_STATUS'; }
    if (last.current !== null && last.current !== undefined) source += `，电流 ${(last.current / 100).toFixed(2)} A`;
  }
  if (voltMv === null && t.sys && Number(t.sys.voltage_battery) > 0) {
    voltMv = Number(t.sys.voltage_battery);
    source = 'SYS_STATUS';
  }
  if (voltMv === null) {
    return { name, status: SKIP,
      detail: '未收到有效电池电压（Battery_status.voltages / SYS_STATUS.voltage_battery 均为 0）'
        + '——该板未接电源模块或无电流采样，无可测项（不是模块故障）' };
  }
  const volts = voltMv / 1000;
  if (volts < 0.5) {
    return { name, status: FAIL, detail: `电压读数 ${volts.toFixed(3)} V 无效（电源模块未接或采样异常）` };
  }
  const remaining = last?.remaining;
  const remTxt = remaining !== null && remaining !== undefined && remaining >= 0
    ? `，电量 ${remaining}%` : '';
  return { name, status: PASS, detail: `电压 ${volts.toFixed(2)} V${remTxt}（来源 ${source}）` };
}

export async function testApParams(conn, state) {
  const name = '参数区可读性';
  const waitMs = Number(state?.apTimeout) || 2500;
  const t = state?.apTelemetry;
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  try { await conn.requestParamList(); } catch (err) {
    return { name, status: FAIL, detail: `拉取参数表失败：${err?.message || err}` };
  }
  await t.waitFor((x) => x.params.size >= 5, waitMs);
  if (!t.params.size) {
    return { name, status: FAIL,
      detail: 'PARAM_REQUEST_LIST 后未收到任何 PARAM_VALUE——参数区读不出来，判参数存储异常' };
  }
  const bad = [];
  for (const [id, p] of t.params) {
    if (p.value === null) bad.push(`${id}=非有限值`);
  }
  const sample = [...t.params.keys()].slice(0, 6).join('、');
  if (bad.length) {
    return { name, status: FAIL,
      detail: `参数区读到 ${t.params.size} 项，但 ${bad.length} 项数值为非有限值：`
        + `${bad.slice(0, 5).join('、')}——判参数存储异常` };
  }
  return { name, status: PASS,
    detail: `参数区可读：共 ${t.params.size} 项（示例 ${sample}${t.params.size > 6 ? ' …' : ''}）` };
}

export async function testApSensorBits(conn, state) {
  const name = '传感器位自检';
  const waitMs = Number(state?.apTimeout) || 2500;
  const t = state?.apTelemetry;
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  await t.waitFor((x) => !!x.sys, waitMs);
  const sys = t.sys;
  if (!sys) {
    return { name, status: SKIP,
      detail: '未收到 SYS_STATUS——固件未上报传感器位，无法做器件自证（不是器件故障）' };
  }
  const present = Number(sys.onboard_control_sensors_present) >>> 0;
  const enabled = Number(sys.onboard_control_sensors_enabled) >>> 0;
  const health = Number(sys.onboard_control_sensors_health) >>> 0;
  const presentList = sensorBits(present);
  const enabledList = sensorBits(enabled);
  const healthList = sensorBits(health);
  const unhealthy = enabledList.filter((n) => !healthList.includes(n));
  const head = `固件自报在位 ${presentList.join('、') || '无'}；已启用 ${enabledList.join('、') || '无'}`;
  if (unhealthy.length) {
    return { name, status: FAIL,
      detail: `${head}——固件自报「${unhealthy.join('、')}」已启用但不健康，判该器件异常` };
  }
  if (!presentList.length) {
    return { name, status: WARN, detail: `${head}——固件未自报任何在位传感器，传感器判据只能靠数据流` };
  }
  return { name, status: PASS, detail: `${head}；健康位全部正常（${healthList.join('、') || '无'}）` };
}

// ---------------------------------------------------------------------
// ArduPilot 的检测项目清单
// ---------------------------------------------------------------------

/**
 * ArduPilot 项目清单：
 * - 传感器/电池/GPS 走 MAVLink 数据源；
 * - PX4 专属（NSH shell 才能做的存储/IO/以太网/CAN 通路）列为跳过并写明原因，
 *   不用「没做」冒充「通过」。
 */
export function buildApGroups(topology) {
  const t = topology || {};
  const groups = [];

  groups.push({
    id: 'boot', label: '固件与平台', hint: '版本 / 机型 / UID', accent: 'blue',
    items: [{ id: 'ap:firmware', label: '固件版本与机型', default: true, run: (c, s) => testApFirmware(c, s) }],
  });

  groups.push({
    id: 'gyro', label: '陀螺仪', hint: 'MAVLink IMU 流', accent: 'cyan',
    items: [{ id: 'ap:gyro', label: '陀螺仪', default: true, run: (c, s) => testApGyro(c, s) }],
  });

  groups.push({
    id: 'accel', label: '加速度计', hint: 'MAVLink IMU 流', accent: 'cyan',
    items: [{ id: 'ap:accel', label: '加速度计', default: true, run: (c, s) => testApAccel(c, s) }],
  });

  groups.push({
    id: 'mag', label: '磁力计', hint: 'MAVLink IMU 流', accent: 'cyan',
    items: [{ id: 'ap:mag', label: '磁力计', default: true, run: (c, s) => testApMag(c, s) }],
  });

  groups.push({
    id: 'baro', label: '气压计', hint: 'MAVLink 压力流', accent: 'cyan',
    items: [{ id: 'ap:baro', label: '气压计', default: true, run: (c, s) => testApBaro(c, s) }],
  });

  if (t.gps > 0) {
    groups.push({
      id: 'gps', label: 'GPS', hint: '需外接模块', accent: 'cyan',
      items: [{ id: 'ap:gps', label: 'GPS', default: false, run: (c, s) => testApGps(c, s) }],
    });
  }

  if (t.battery > 0) {
    groups.push({
      id: 'battery', label: '电池', hint: '需电源模块', accent: 'cyan',
      items: [{ id: 'ap:battery', label: '电压/电流', default: false, run: (c, s) => testApBattery(c, s) }],
    });
  }

  groups.push({
    id: 'storage', label: '参数区', hint: 'PARAM 协议', accent: 'violet',
    items: [
      { id: 'ap:params', label: '参数区可读性 (PARAM_REQUEST_LIST)', default: true, run: (c, s) => testApParams(c, s) },
      { id: 'ap:px4-storage', label: 'FRAM / EEPROM / SD 读通路', default: true,
        skip: 'ArduPilot 无 NSH shell，mtd/bsondump/df 读通路无法在 MAVLink 下判定（该项仅 PX4 适用）' },
    ],
  });

  groups.push({
    id: 'hardware', label: '硬件检测', hint: '传感器位 / IO / 以太网', accent: 'amber',
    items: [
      { id: 'ap:sensors', label: '传感器位自检 (SYS_STATUS)', default: true, run: (c, s) => testApSensorBits(c, s) },
      { id: 'ap:px4-hw', label: 'IO 协处理器 / 以太网 PHY', default: true,
        skip: 'ArduPilot 无 NSH shell，px4io/ifconfig 无法判定（该项仅 PX4 适用）' },
    ],
  });

  groups.push({
    id: 'can', label: 'CAN 总线', hint: '需 CAN1↔CAN2 跳线', accent: 'rose',
    items: [
      { id: 'ap:can', label: 'CAN 环回收发 (CAN1<->CAN2)', default: false,
        skip: 'ArduPilot 无 NSH shell，CAN 环回需 NSH 指令（该项仅 PX4 适用）' },
    ],
  });

  return groups;
}
