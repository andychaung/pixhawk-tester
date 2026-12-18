'use strict';

/**
 * 传感器判据（逐条移植 Python 版 R14）：
 *   - 实例清单/真实发布率：uorb top（内核 2s 窗口）
 *   - 数据内容/新鲜度：listener 快照
 *   - 未校准判据：raw 零偏/模长、量程端点、温度、同板互差
 *   - 磁力计 R14：raw 模长越界不再判 WARN，只写 PASS 说明；
 *     判器件的只剩 塌陷 / 打端点 / error_count / nan / 实例缺失 / 低速率。
 */

import { stripAnsi } from './link.js';
import { peerRelation, relationNote, PEER_MODE } from './instances.js';
import { recordSensorIdentity } from './device-identity.js';
import { assessSnapshot, qualityGate } from './data-quality.js';
import { createSampleBuffer } from './sample-buffer.js';

export const PASS = 'PASS';
export const FAIL = 'FAIL';
export const WARN = 'WARN';
export const SKIP = 'SKIP';

/**
 * 发布率下限：陀螺/加计按**飞控当前参数** IMU_GYRO_RATEMAX 计算，不再写死 400。
 * 每路比例按**器件型号**查表，不按硬件版本号：V6X 各修订（FMUM 0x001/0x002/0x003…）
 * 只是贴装芯片组合不同，发布调度由驱动决定，按型号查表即覆盖全部修订版。
 *
 * PX4 1.17.0（imu_gyro_parameters.c: PARAM_DEFINE_INT32(IMU_GYRO_RATEMAX, 400)；
 * PX4Accelerometer::get_max_rate_hz() = constrain(该参数, 100, 4000)）：
 *   gyro  各 IMU 驱动 —— topic 速率 = 参数值
 *         （BMI088 陀螺 DRDY 实测正常；ICM20649 源码 DataReadyInterruptConfigure
 *           直接 return false，走 ScheduleOnInterval 全率）
 *   accel ICM42688P / ICM42670P / ICM20649 —— topic 速率 = 参数值
 *         （前两者实测全率；ICM20649 加计与陀螺同批 FIFO 读出，源码确认全率）
 *   accel BMI088 / BMI055 —— topic 速率 = 参数值 / 2
 *         （该路走 2×interval 备份调度，8 样本/5 ms 一批；参数 400 实测 199、
 *           800 实测 399，随参数成比例，是调度方式不是掉速故障）
 * 下限 = 参数值 × 该路比例 × 0.8，容忍 uorb top 2 s 窗口统计抖动。
 * 参数读不到时按固件默认 400 计算，但 basis='default' 只能给 WARN。
 *
 * mag/baro 在 1.17 没有可配置的发布率参数，由驱动固定：
 *   BMM150 20 Hz（BMM150.cpp: 配置成功后 ScheduleOnInterval(50 ms)）
 *   BMP388 23.1 Hz（osr 16X/2X，43300 µs 一次强制转换）
 * 型号未收录（如新修订的 ICM-45686 / ICP20100）：调度/标称率未经实测或源码确认，
 * 取半率/保守下限只抓严重掉速，在 PASS 里说明，不逐台报 WARN。
 */
export const FALLBACK_RATE_MIN = { gyro: 50, accel: 50, mag: 16, baro: 18 };

export const IMU_RATE_DEFAULT_HZ = 400;   // PARAM_DEFINE_INT32(IMU_GYRO_RATEMAX, 400)
const IMU_RATE_MIN_HZ = 100;              // 固件 constrain 下限
const IMU_RATE_MAX_HZ = 4000;             // 固件 constrain 上限
const RATE_RATIO = 0.8;

// 陀螺：各 IMU 驱动 topic 速率 = 参数值（依据见文件头）。
export const GYRO_RATE_SCALE = {
  'BMI088': 1, 'BMI055': 1, 'ICM-42688-P': 1, 'ICM-42670-P': 1, 'ICM-20649': 1,
};

// 加计：BMI088/BMI055 半率备份调度（实测）；其余已确认全率。
export const ACCEL_RATE_SCALE = {
  'BMI088': 0.5, 'BMI055': 0.5, 'ICM-42688-P': 1, 'ICM-42670-P': 1, 'ICM-20649': 1,
};

// 型号未收录时的加计/陀螺保守比例：半率下限仍能抓「该跑 400 却只跑 <160」的严重掉速，
// 又不会把 DRDY 未布线导致的正常半率误判 FAIL。
const CONSERVATIVE_IMU_SCALE = 0.5;

// mag/baro 固定下限：20×0.8=16；23.1×0.8=18.5→18（向下取整更保守）。
export const MAG_RATE_MIN = { 'BMM150': 16 };
export const BARO_RATE_MIN = { 'BMP388': 18 };

const GYRO_BIAS_SUSPECT = 0.05;
const GYRO_BIAS_MAX = 0.175;
const ACCEL_G = 9.81;
const ACCEL_SUSPECT_TOL = 0.5;
const ACCEL_FAIL_TOL = 1.0;
const ACCEL_PEER_TOL = 0.5;
const GYRO_RAIL = (2000 * Math.PI / 180) * 0.99;
const ACCEL_RAIL = 16.0 * 9.80665 * 0.99;
const MAG_MIN = 0.10;
const MAG_MAX = 1.50;
const MAG_COLLAPSE_MIN = 0.02;
const MAG_RAIL = 13.0 * 0.99;
const BARO_MIN = 30000.0;
const BARO_MAX = 120000.0;
const BARO_PAIR_MAX_DIFF = 500.0;
const TEMP_MIN = -40.0;
const TEMP_MAX = 85.0;

// PX4 v1.17.0 驱动源码确认的温度通道能力（不是按所有 sensor_* 结构体一刀切）：
// BMI088 accel 驱动约 1Hz 读取内部温度；BMI088 gyro 驱动不发布温度。
// ICM42688P / ICM42670P 内部温度同时写入 accel 与 gyro uORB。
// BMM150 磁力计驱动不读取/发布温度；BMP388 barometer 驱动启用并发布温度。
// 未列入白名单的型号按“该驱动温度能力未确认”处理，不以 temperature 字段裁决器件。
const TEMP_CAPABLE_MODELS = Object.freeze({
  gyro: new Set(['ICM-42688-P', 'ICM-42670-P']),
  accel: new Set(['BMI088', 'ICM-42688-P', 'ICM-42670-P']),
  mag: new Set([]),
  baro: new Set(['BMP388']),
});
// ICM42688P 的 PX4 v1.14.3–v1.17.0 FIFO 路径均只有在 ProcessTemperature() 成功后才发布 accel/gyro；
// 因此“轴样本存在但温度缺失”属于驱动输出内部不一致，需独立复读确认。
const TEMP_REQUIRED_FOR_PUBLICATION_MODELS = new Set(['ICM-42688-P']);
const TEMP_RANGE_BY_MODEL = Object.freeze({
  'BMI088': { min: -40, max: 85, source: 'PX4 v1.17.0 BMI088 accel driver / datasheet operating range' },
  'ICM-42688-P': { min: -40, max: 85, source: 'PX4 v1.17.0 ICM42688P driver / device operating range' },
  'ICM-42670-P': { min: -40, max: 85, source: 'PX4 v1.17.0 ICM42670P driver / device operating range' },
  'BMP388': { min: -40, max: 85, source: 'PX4 v1.17.0 BMP388 driver / device operating range' },
});
// GPS 刷新率随接收机型号/配置（典型 5–10 Hz）；2 Hz 只用来判「还在更新」，
// 不参与定位精度判定，避免不同波特率/星况下把在位 GPS 判成故障。
const GPS_RATE_MIN = 2.0;
const BATT_AGE_MAX = 3.0;

// 数据质量阈值（改造计划 5）：全部 EMPIRICAL / UNVERIFIED——硬件实测（阶段 11）
// 完成前不得标记为已验证，也不得包装成厂商规格（计划 6.4）。
export const VEC_QUALITY_POLICY = {
  maxAgeSec: 0.2, minSamples: null, requiredValues: 3,
  requireFreshness: true, requireSufficiency: false,
  source: 'EMPIRICAL', validationStatus: 'UNVERIFIED',
};
export const BARO_QUALITY_POLICY = {
  maxAgeSec: 0.2, minSamples: null, requiredValues: 1,
  requireFreshness: true,
  source: 'EMPIRICAL', validationStatus: 'UNVERIFIED',
};
export const GPS_QUALITY_POLICY = { maxAgeSec: 1.5, minSamples: null, requiredValues: 0, source: 'EMPIRICAL', validationStatus: 'UNVERIFIED' };
export const BATT_QUALITY_POLICY = { maxAgeSec: BATT_AGE_MAX, minSamples: null, requiredValues: 1, source: 'EMPIRICAL', validationStatus: 'UNVERIFIED' };

export function clearSensorCache(state) {
  state.sensorCache = new Map();
  state.sensorFetchedAt = new Map();   // 快照实际获取时刻（陈旧缓存检测，计划 5.3-1）
}

const NUM = '([-+]?(?:nan|inf|\\d+(?:\\.\\d*)?(?:\\.\\d+)?(?:[eE][-+]?\\d+)?))';
const reNum = (key, flags = 'i') => new RegExp(`\\b${key}:\\s*${NUM}`, flags);

function toNum(s) {
  if (s === undefined || s === null) return null;
  if (/^[-+]?inf$/i.test(String(s))) return String(s).startsWith('-') ? -Infinity : Infinity;
  const v = Number(s);
  return Number.isNaN(v) && !/^[-+]?nan$/i.test(s) ? null : v;
}

function parseSample(block) {
  const s = { _raw: block };
  const grab = (key) => {
    const m = reNum(key).exec(block);
    return m ? toNum(m[1]) : null;
  };
  s.x = grab('x'); s.y = grab('y'); s.z = grab('z');
  s.pressure = grab('pressure');
  s.temperature = grab('temperature');
  const ts = /timestamp:\s*(\d+)/.exec(block);
  s.ts = ts ? Number(ts[1]) : null;
  const ago = /\(([-\d.]+) seconds ago\)/.exec(block);
  s.age = ago ? Number(ago[1]) : null;
  const did = /device_id:\s*(\d+)(?:\s*\(Type:\s*(0x[0-9A-Fa-f]+),\s*([^:\s]+):\s*(\d+)(?:\s*\((0x[0-9A-Fa-f]+)\))?)?/.exec(block);
  s.device_id = did ? Number(did[1]) : null;
  if (did && did[2]) {
    const busType = did[3].toUpperCase();
    const addr = did[5] && did[5].toLowerCase() !== '0x00' ? did[5].toLowerCase() : null;
    s.device_bus = { type: busType, num: Number(did[4]), addr };
    s.device_type = did[2].toLowerCase();
    s.device_desc = `Type ${did[2]}@${did[3]}:${did[4]}`;
  } else {
    s.device_bus = null;
    s.device_type = null;
    s.device_desc = '';
  }
  const ext = /is_external:\s*(true|false|1|0)/i.exec(block);
  s.is_external = ext ? /^(true|1)$/i.test(ext[1]) : null;
  const ec = /error_count:\s*(\d+)/.exec(block);
  s.error_count = ec ? Number(ec[1]) : null;
  const clip = /clip_counter:\s*\[([^\]]*)\]/.exec(block);
  s.clip = clip ? (clip[1].match(/-?\d+/g) || []).map(Number) : null;
  const smp = /samples:\s*(\d+)/.exec(block);
  s.samples = smp ? Number(smp[1]) : null;
  return s;
}

export function parseListener(text) {
  const clean = stripAnsi(text || '');
  const low = clean.toLowerCase();
  if (/not found|did not match|never published/.test(low)) return null;
  let blocks = clean.split(/(?=Instance\s+\d+:)/);
  if (!blocks.some((b) => /^\s*Instance\s+\d+:/.test(b)) && /timestamp:/.test(low)) {
    blocks = [`Instance 0: ${clean}`];
  }
  const map = {};
  for (const b of blocks) {
    const m = /^\s*Instance\s+(\d+):/.exec(b);
    if (!m) continue;
    map[Number(m[1])] = parseSample(b);
  }
  return Object.keys(map).length ? map : null;
}

// 驱动名 → 芯片型号。dmesg 的 "xxx #0 on SPI bus N" 行给出唯一真值：
// 同一路总线上只挂一颗器件时按总线就能定位型号，I2C 再按地址区分（如 I2C4 上 BMM150@0x10 / BMP388@0x77）。
const MODEL_NAMES = {
  bmi088: 'BMI088', bmi088_accel: 'BMI088', bmi088_gyro: 'BMI088',
  bmi055: 'BMI055', bmi055_accel: 'BMI055', bmi055_gyro: 'BMI055',
  icm42688p: 'ICM-42688-P', icm42670p: 'ICM-42670-P', icm45686: 'ICM-45686',
  icm40609d: 'ICM-40609-D', icm20649: 'ICM-20649', icm20689: 'ICM-20689',
  icm20948: 'ICM-20948', icm20602: 'ICM-20602', mpu6000: 'MPU-6000', mpu6500: 'MPU-6500',
  bmm150: 'BMM150', bmm350: 'BMM350',
  bmp388: 'BMP388', bmp390: 'BMP390', bmp280: 'BMP280', bmp085: 'BMP085', bmp581: 'BMP581',
  icp20100: 'ICP20100',
  ms5611: 'MS5611', ms5607: 'MS5607', spl06: 'SPL06', dps310: 'DPS310',
  ist8310: 'IST8310', ist8308: 'IST8308',
  ak09916: 'AK09916', ak8963: 'AK8963', hmc5883: 'HMC5883', lis3mdl: 'LIS3MDL',
  lsm303d: 'LSM303D', l3gd20: 'L3GD20', adxl372: 'ADXL372',
};

const MAG_DRIVER_RE = /^(bmm\d+|ist\d+|ak\d+|hmc\d+|lis3mdl|lsm303d|qmc\d+)$/;
const BARO_DRIVER_RE = /^(bmp\d+|ms5\d{3}|spl06|dps\d+|icp20100)$/;

function baseDriverName(driver) {
  return String(driver || '').toLowerCase().replace(/_(accel|gyro|mag|baro|temp|imu\d*)$/, '');
}

function modelNameOf(driver) {
  const d = String(driver || '').toLowerCase();
  return MODEL_NAMES[d] || MODEL_NAMES[baseDriverName(d)] || d.toUpperCase();
}

export function parseSensorRegistry(text) {
  const clean = stripAnsi(text || '');
  const out = [];
  const re = /^\s*(?:[A-Z]+\s+\[[^\]]*\]\s*)?([a-z][a-z0-9_]*)\s+#(\d+)\s+on\s+(SPI|I2C)\s+bus\s+(\d+)(?:\s+\(([^)]*)\))?(?:\s+address\s+(0x[0-9A-Fa-f]+))?/gm;
  let m;
  while ((m = re.exec(clean))) {
    out.push({
      driver: m[1].toLowerCase(),
      model: modelNameOf(m[1]),
      inst: Number(m[2]),
      bus: m[3].toUpperCase(),
      busNum: Number(m[4]),
      external: /external/i.test(m[5] || ''),
      addr: m[6] ? m[6].toLowerCase() : null,
    });
  }
  return out;
}

export function topicAccepts(topic, driver) {
  const d = String(driver || '').toLowerCase();
  if (topic === 'sensor_baro') return BARO_DRIVER_RE.test(d) || /_baro$/.test(d);
  if (topic === 'sensor_mag') return MAG_DRIVER_RE.test(d) || /_mag$/.test(d);
  if (topic === 'sensor_gyro') return !/_accel$/.test(d) && !BARO_DRIVER_RE.test(d) && !MAG_DRIVER_RE.test(d);
  if (topic === 'sensor_accel') return !/_gyro$/.test(d) && !BARO_DRIVER_RE.test(d) && !MAG_DRIVER_RE.test(d);
  return true;
}

// listener 的 device_id 行带驱动注册的器件类型（PX4 drv_sensor.h 的 DRV_*_DEVTYPE）。
// 型号以它为主：dmesg 是环形缓冲，运行期报错（如 UAVCAN 连续 ERROR）会把开机行冲掉，不能保证还在。
const DEVICE_TYPE_MODELS = {
  sensor_gyro: { '0x66': 'BMI088', '0x26': 'ICM-42688-P', '0x2a': 'ICM-42670-P' },
  sensor_accel: { '0x6a': 'BMI088', '0x26': 'ICM-42688-P', '0x2a': 'ICM-42670-P' },
  sensor_mag: { '0x43': 'BMM150' },
  sensor_baro: { '0x67': 'BMP388' },
};

// 本板（HW 0x003）应有的器件清单，仅在实例缺失、listener 又看不到那一路时用于点名型号。
const BOARD_SENSOR_MODELS = {
  '0x003': {
    sensor_gyro: ['BMI088', 'ICM-42688-P', 'ICM-42670-P'],
    sensor_accel: ['BMI088', 'ICM-42688-P', 'ICM-42670-P'],
    sensor_mag: ['BMM150'],
    sensor_baro: ['BMP388', 'BMP388'],
  },
};

function modelOfSample(topic, sample) {
  if (!sample || !sample.device_type) return '';
  return (DEVICE_TYPE_MODELS[topic] || {})[sample.device_type] || '';
}

function deviceText(e) {
  if (!e) return '';
  if (!e.bus || e.busNum === null || e.busNum === undefined) return e.model;
  const bus = e.bus === 'I2C'
    ? `I2C${e.busNum}${e.addr ? ` ${e.addr}` : ''}`
    : `SPI${e.busNum}`;
  return `${e.model} @ ${bus}`;
}

const registryCache = new WeakMap();

async function sensorRegistry(conn) {
  if (!conn) return [];
  if (registryCache.has(conn)) return registryCache.get(conn);
  const txt = await conn.getDmesg({ timeout: 8.0, force: false }).catch(() => '');
  const entries = parseSensorRegistry(txt || '');
  if (entries.length) registryCache.set(conn, entries);
  return entries;
}

function resolveSampleDevice(entries, sample, topic) {
  const db = sample && sample.device_bus;
  const model = modelOfSample(topic, sample);
  if (model) {
    return {
      driver: '', model, inst: null,
      bus: db ? db.type : null, busNum: db ? db.num : null, addr: db ? db.addr : null,
    };
  }
  if (!db) return null;
  const cands = entries.filter((e) => e.bus === db.type && e.busNum === db.num
    && (!db.addr || !e.addr || e.addr === db.addr)
    && topicAccepts(topic, e.driver));
  if (!cands.length) return null;
  if (db.addr) {
    const exact = cands.find((e) => e.addr === db.addr);
    if (exact) return exact;
  }
  return cands[0];
}

function countModels(list) {
  const m = new Map();
  for (const x of list) if (x) m.set(x, (m.get(x) || 0) + 1);
  return m;
}

// 实例缺失时点名「本板应有但当前没出现」的型号：
// 以已发布实例的 Type 为准，与本板配置（或 dmesg）做差集；只剩一个型号时可直接归因。
function missingDevice(registry, topic, state, instMap) {
  const present = countModels(Object.values(instMap || {}).map((s) => modelOfSample(topic, s)));
  const expected = BOARD_SENSOR_MODELS[state?.hwVersion]?.[topic]
    || registry.filter((e) => topicAccepts(topic, e.driver)).map((e) => e.model);
  if (!expected.length) return { model: '', models: [], text: '' };
  const need = countModels(expected);
  const models = [];
  for (const [model, n] of need) {
    if ((present.get(model) || 0) < n) models.push(model);
  }
  const text = models.length === 0 ? ''
    : models.length === 1 ? `按本板配置该路应为 ${models[0]}`
      : `按本板配置尚缺 ${models.join(' / ')}`;
  return { model: models.length === 1 ? models[0] : '', models, text };
}

export async function sampleTopic(conn, state, topic, { force = false } = {}) {
  // ArduPilot 没有 NSH shell，listener 不存在：数据从 MAVLink 遥测取，
  // 输出成与 listener 快照同构的 map，上层判据/引导流程不用分叉。
  if (state?.apTelemetry) return apSampleTopic(state.apTelemetry, topic);
  state.sensorCache ||= new Map();
  if (!force && state.sensorCache.has(topic)) return state.sensorCache.get(topic);
  if (force) state.sensorCache.delete(topic);
  const out = await conn.sendNshCommand(`listener ${topic}`, { timeout: 6.0 });
  const map = parseListener(out);
  state.sensorCache.set(topic, map);
  // 记录真实获取时刻：缓存命中时不得刷新，否则缓存驻留时间丢失，
  // 旧快照会因平台 age 不增长而冒充新数据（计划 5.3-1 新鲜度）。
  state.sensorFetchedAt ||= new Map();
  state.sensorFetchedAt.set(topic, Date.now());
  return map;
}

// 当 listener 返回的最新样本本身已过期时，不能把“重新执行了一次命令”
// 等同于“取得了新样本”。等待驱动发布下一帧并有限重读；门限始终不变。
const FRESHNESS_REFRESH_ATTEMPTS = 3;
const FRESHNESS_REFRESH_INTERVAL_MS = 60;

async function refreshStaleSnapshot(conn, state, topic, instance, initialMap, maxAgeSec) {
  let map = initialMap;
  let sample = map?.[instance];
  let previousTimestamp = Number.isFinite(sample?.ts) ? sample.ts : null;
  const attempts = [];
  const currentAge = () => {
    const fetchedAt = state?.sensorFetchedAt?.get(topic) ?? null;
    if (!Number.isFinite(sample?.age)) return null;
    const residence = Number.isFinite(fetchedAt) ? Math.max(0, (Date.now() - fetchedAt) / 1000) : 0;
    return sample.age + residence;
  };

  for (let attempt = 0; attempt <= FRESHNESS_REFRESH_ATTEMPTS; attempt++) {
    const ageSec = currentAge();
    const timestampAdvanced = attempt === 0 || previousTimestamp === null || !Number.isFinite(sample?.ts)
      || sample.ts > previousTimestamp;
    attempts.push({ attempt, ageSec, timestamp: Number.isFinite(sample?.ts) ? sample.ts : null,
      timestampAdvanced });
    if (ageSec !== null && ageSec <= maxAgeSec && timestampAdvanced) {
      return { map, attempts, refreshed: attempt > 0, fresh: true };
    }
    if (attempt === FRESHNESS_REFRESH_ATTEMPTS || ageSec === null) break;
    if (Number.isFinite(sample?.ts)) previousTimestamp = sample.ts;
    await new Promise((resolve) => setTimeout(resolve, FRESHNESS_REFRESH_INTERVAL_MS));
    const nextMap = await sampleTopic(conn, state, topic, { force: true });
    const nextSample = nextMap?.[instance];
    if (!nextSample) {
      attempts.push({ attempt: attempt + 1, ageSec: null, timestamp: null,
        timestampAdvanced: false, missingInstance: true });
      break;
    }
    map = nextMap;
    sample = nextSample;
  }
  return { map, attempts, refreshed: attempts.length > 1, fresh: false };
}

const AP_TOPIC_KEY = {
  sensor_gyro: 'gyro',
  sensor_accel: 'accel',
  sensor_mag: 'mag',
};

/** 从 ArduPilot 遥测里取该 topic 的最新快照，形状与 listener 快照一致。 */
export function apSampleTopic(t, topic) {
  const key = AP_TOPIC_KEY[topic];
  if (!key) return null;
  const win = t.window(3000);
  const src = t.pickImuSource(win);
  if (!src) return null;
  const recs = t.records(win, src.name).filter((r) => Array.isArray(r[key]) && r[key].length === 3);
  if (!recs.length) return null;
  const last = recs[recs.length - 1];
  const v = last[key];
  const age = (Date.now() - last.t) / 1000;
  // 采样窗口统计（计划 5.3）：时长/率/断流/回拨/非法轴值——
  // MAVLink 传输频率不等于传感器采样率，这里按记录到达时刻统计传输侧口径。
  const buf = createSampleBuffer({ maxGapMs: 1500 });
  let invalidAxes = 0;
  for (const r of recs) {
    buf.push(1, r.t);
    for (const x of r[key]) if (typeof x !== 'number' || !Number.isFinite(x)) invalidAxes++;
  }
  const ws = buf.stats();
  return {
    0: {
      x: v[0], y: v[1], z: v[2],
      age,
      ts: last.t,
      temperature: last.tempSrc === 'imu' ? last.temp : null,
      pressure: last.press,
      _raw: `MAVLink ${src.name} ${last.t ? new Date(last.t).toISOString() : ''}`,
      device_id: null,
      device_desc: `MAVLink ${src.name}`,
      device_bus: null,
      device_type: null,
      error_count: null,
      clip: null,
      samples: recs.length,
      _windowStats: {
        count: recs.length,
        durationMs: ws.durationMs,
        rateHz: ws.rateHz,
        invalidCount: invalidAxes,
        gaps: ws.gaps,
        regressions: ws.regressions,
        maxGapMsSeen: ws.maxGapMsSeen,
      },
    },
  };
}

/**
 * 单路发布率下限。model 为该实例的器件型号（listener device_type / dmesg 解析），
 * 与硬件版本号无关：同一驱动在任何修订版上的调度方式相同。
 * basis: param=按当前参数×已确认比例；default=参数读不到按固件默认（WARN）；
 *        baseline=驱动固定率；conservative=型号未收录取保守下限（PASS 里说明）；
 *        fallback=连型号都识别不出（WARN）。
 */
export function rateMinFor(state, topic, instance, kind, model = '') {
  const has = (t, k) => Object.prototype.hasOwnProperty.call(t, k);

  // 陀螺/加计：下限跟着飞控当前 IMU_GYRO_RATEMAX 走。
  if (topic === 'sensor_gyro' || topic === 'sensor_accel') {
    const table = topic === 'sensor_gyro' ? GYRO_RATE_SCALE : ACCEL_RATE_SCALE;
    const known = !!model && has(table, model);
    const scale = known ? table[model] : (model ? CONSERVATIVE_IMU_SCALE : null);
    if (scale === null) {
      return { min: FALLBACK_RATE_MIN[kind], basis: 'fallback', nominal: null, configured: null, scale: null, model };
    }
    const raw = Number(state?.imuGyroRateMax);
    const hasParam = Number.isFinite(raw) && raw > 0;
    const configured = hasParam
      ? Math.min(Math.max(raw, IMU_RATE_MIN_HZ), IMU_RATE_MAX_HZ)
      : IMU_RATE_DEFAULT_HZ;
    const nominal = configured * scale;
    return {
      min: Math.round(nominal * RATE_RATIO),
      nominal,
      configured,
      scale,
      basis: hasParam ? (known ? 'param' : 'conservative') : 'default',
      model,
    };
  }

  // 磁力计/气压计：1.17 无速率参数，按驱动固定值。
  const fixed = topic === 'sensor_mag' ? MAG_RATE_MIN : BARO_RATE_MIN;
  if (model && has(fixed, model)) {
    return { min: fixed[model], basis: 'baseline', nominal: null, configured: null, scale: null, model };
  }
  if (model) {
    return { min: FALLBACK_RATE_MIN[kind], basis: 'conservative', nominal: null, configured: null, scale: null, model };
  }
  return { min: FALLBACK_RATE_MIN[kind], basis: 'fallback', nominal: null, configured: null, scale: null, model };
}

const vec3 = (s) => (s && s.x !== null && s.y !== null && s.z !== null)
  ? Math.sqrt(s.x * s.x + s.y * s.y + s.z * s.z) : null;
const median = (arr) => {
  if (!arr.length) return null;
  const a = arr.slice().sort((x, y) => x - y);
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
};
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

function temperatureAssessment(kind, model, sample) {
  const supported = !!model && TEMP_CAPABLE_MODELS[kind]?.has(model);
  if (!supported) return { supported: false, status: 'NOT_SUPPORTED', model: model || null };
  const range = TEMP_RANGE_BY_MODEL[model] || { min: TEMP_MIN, max: TEMP_MAX, source: 'PX4 device operating range' };
  const t = sample?.temperature;
  // 温度是辅助通道，不得混入 xyz/pressure 的必需测量质量。
  // NaN/缺失只表示该次温度通道不可评估；不得将不确定性升级为 WARN/FAIL。
  if (t === null || t === undefined || !finite(t)) {
    return { supported: true, status: 'UNAVAILABLE', model, value: t ?? null, range };
  }
  if (t < range.min || t > range.max) {
    return { supported: true, status: 'OUT_OF_RANGE', model, value: t, range };
  }
  return { supported: true, status: 'VALID', model, value: t, range };
}

function devTag(s) {
  if (!s) return '';
  const head = s.device_id === null || s.device_id === undefined
    ? '器件号未回显'
    : `器件 ${s.device_id}${s.device_desc ? `（${s.device_desc}）` : ''}`;
  const ec = s.error_count === null || s.error_count === undefined
    ? ', error_count 未回显' : `, error_count=${s.error_count}`;
  return `${head}${ec}`;
}

/**
 * 单实例在"同类可比口径"上的判定结果（用于同板互证）。
 *
 * ok          —— 该实例在可比口径上是否正常
 * selfEvidence —— 偏离是否属于器件自证（非有限值 / 打端点 / 塌陷 / 量程外）。
 *                 自证才判这颗器件坏；只超容差、没有自证的偏离，若同板其它实例
 *                 也同样偏离，那是共模（板级/环境/摆放），不判器件。
 * metric      —— 可跨实例比较的量（陀螺读数量级、加计偏离 1 g、气压读数）。
 *                 磁力计不给 metric：逐颗硬磁偏置不同，|m| 不可跨实例比。
 */
function primaryVerdict(kind, s) {
  if (!s) return { ok: false, selfEvidence: true, text: '无数据' };
  const xyz = [s.x, s.y, s.z];
  if (xyz.some((v) => v === null || v === undefined) || !xyz.every(finite)) {
    return { ok: false, selfEvidence: true, text: '读数非有限值' };
  }
  if (kind === 'gyro') {
    const mx = Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z));
    if (mx >= GYRO_RAIL) return { ok: false, selfEvidence: true, text: '打端点', metric: mx };
    if (mx >= GYRO_BIAS_MAX) return { ok: false, selfEvidence: false, text: '零偏超差', metric: mx };
    return { ok: true, metric: mx };
  }
  if (kind === 'accel') {
    const n = vec3(s);
    const ax = Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z));
    if (ax >= ACCEL_RAIL) return { ok: false, selfEvidence: true, text: '打端点' };
    const dev = Math.abs(n - ACCEL_G);
    if (dev > ACCEL_FAIL_TOL) return { ok: false, selfEvidence: false, text: '模长超差', metric: dev };
    return { ok: true, metric: dev };
  }
  if (kind === 'mag') {
    const n = vec3(s);
    const mx = Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z));
    if (mx >= MAG_RAIL) return { ok: false, selfEvidence: true, text: '打端点' };
    if (n < MAG_COLLAPSE_MIN) return { ok: false, selfEvidence: true, text: '读数塌陷' };
    return { ok: true };
  }
  if (kind === 'baro') {
    const p = s.pressure;
    if (p === null || p === undefined || !Number.isFinite(p)) {
      return { ok: false, selfEvidence: true, text: '气压非有限值' };
    }
    if (p < BARO_MIN || p > BARO_MAX) return { ok: false, selfEvidence: true, text: '超出量程' };
    return { ok: true, metric: p };
  }
  return { ok: true };
}

/**
 * 同板互证上下文：本实例之外还有几路同类器件、其中几路同样偏离、归因结论。
 *
 * 判据（见 core/instances.js）：
 *   - 只有"本路偏离 + 其它路都正常"才算差模（指向本器件）；
 *   - "本路与其它路一起偏离"是共模（板级/环境/摆放），不指向某颗芯片；
 *   - 本路自证（nan/端点/塌陷/量程外）时，不因共模而降级——自证是最硬的证据。
 *
 * tolBad —— 其它路中"只是超容差、没有器件自证"的偏离路数（超容差可以被共模解释）。
 * selfBad —— 其它路中"器件自证"的偏离路数（自证不会被共模解释）。
 */
function peerContext(kind, instMap, instance) {
  const self = primaryVerdict(kind, instMap[instance]);
  const peers = Object.keys(instMap || {}).map(Number).filter((i) => i !== instance)
    .map((i) => ({ i, v: primaryVerdict(kind, instMap[i]) }));
  if (!peers.length) {
    return {
      count: 0, bad: 0, tolBad: 0, selfBad: 0, mode: PEER_MODE.SINGLE,
      self, peers, note: '同类器件仅一路，无同板对照',
    };
  }
  const bad = peers.filter((p) => !p.v.ok);
  const tolBad = peers.filter((p) => !p.v.ok && !p.v.selfEvidence);
  const selfBad = peers.filter((p) => !p.v.ok && p.v.selfEvidence);
  const rel0 = peerRelation({ ok: self.ok }, peers.map((p) => ({ ok: p.v.ok })));
  // 同板若已有实例"器件自证"异常（打端点/塌陷/非有限），共模解释不成立——那颗是硬故障，
  // 不能拿来解释本路的偏离；此时按部分偏离处理，仍指向本器件。
  const rel = rel0.mode === PEER_MODE.COMMON && selfBad > 0
    ? { ...rel0, mode: PEER_MODE.MIXED } : rel0;
  const labels = bad.map((p) => `#${p.i + 1}`);
  return {
    count: peers.length,
    bad: bad.length,
    tolBad: tolBad.length,
    selfBad: selfBad.length,
    mode: rel.mode,
    pureCommon: rel.mode === PEER_MODE.COMMON,
    peerBad: rel.peerBad,
    peerCount: rel.peerCount,
    self,
    peers,
    note: relationNote(rel.mode, {
      kindLabel: '同类器件',
      selfLabel: `本路(#${instance + 1})`,
      peerLabels: labels,
    }),
  };
}

function peersText(instMap, instance) {
  const others = Object.keys(instMap).map(Number).filter((i) => i !== instance)
    .map((i) => ({ i, s: instMap[i], n: vec3(instMap[i]) })).filter((p) => p.n !== null);
  if (!others.length) return '';
  return others.map((p) => `IMU#${p.i + 1} 模长 ${p.n.toFixed(3)}`).join('，');
}

function gyroPeers(instMap, instance) {
  const peers = Object.keys(instMap).map(Number).filter((i) => i !== instance)
    .map((i) => {
      const s = instMap[i];
      if (!s || s.x === null || s.y === null || s.z === null) return null;
      return `IMU#${i + 1} max|ω|=${Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z)).toFixed(4)}`;
    }).filter(Boolean);
  return peers.length ? `；同板对照 ${peers.join('，')}` : '';
}

function clipText(s) {
  return s.clip ? `${JSON.stringify(s.clip)}/${s.samples ?? '?'}` : '未回显';
}

/**
 * 单次快照判定。返回 {path, plaus, warns, notes, valTxt}
 */
export function contentJudge(kind, axisName, unit, instMap, instance, model = '') {
  const s = instMap[instance];
  const path = []; const plaus = []; const warns = []; const notes = [];
  let valTxt = '';
  let metric = '';
  // 同板互证：其余同类实例是否也在同一口径上偏离（差模 vs 共模）。
  const cross = peerContext(kind, instMap, instance);
  const crossTxt = cross.count ? `；同板互证：${cross.note}（同板同类 ${cross.count} 路，其中 ${cross.bad} 路同样偏离）` : '';

  if (s.age === null || s.age === undefined || s.age > 0.2) {
    path.push(`数据不新鲜（${s.age ?? '?'}s 前更新）`);
  }
  const xyz = [s.x, s.y, s.z];
  if (xyz.some((v) => v === null || v === undefined)) {
    path.push('缺少 x/y/z 数据');
  } else if (!xyz.every(finite)) {
    valTxt = `X=${s.x}, Y=${s.y}, Z=${s.z}（非有限值，无有效读数）`;
    plaus.push(`读数非有限值(nan/inf): X=${s.x}, Y=${s.y}, Z=${s.z}——驱动输出无效，判该路异常`);
  } else if (kind === 'gyro') {
    const mx = Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z));
    const nm = vec3(s);
    valTxt = `max|${axisName}|=${mx.toFixed(4)} rad/s（${(mx * 180 / Math.PI).toFixed(1)} dps），`
      + `‖ω‖=${nm.toFixed(4)}（${(nm * 180 / Math.PI).toFixed(1)} dps），`
      + `X=${s.x.toFixed(4)}, Y=${s.y.toFixed(4)}, Z=${s.z.toFixed(4)}`;
    metric = `max|${axisName}|=${mx.toFixed(4)} rad/s（${(mx * 180 / Math.PI).toFixed(1)} dps）`;
    const peerTxt = gyroPeers(instMap, instance);
    const clipped = (s.clip || []).some((c) => c > 0);
    const allClipped = !!s.samples && (s.clip || []).length === 3 && s.clip.every((c) => c >= s.samples);
    if (mx >= GYRO_RAIL) {
      if (clipped) {
        plaus.push(`陀螺读数打满量程（clipping）: max|${axisName}|=${mx.toFixed(4)} rad/s`
          + `（${(mx * 180 / Math.PI).toFixed(1)} dps ≈ ±2000 dps 端点），本批 clip_counter=${clipText(s)}`
          + (allClipped ? '（三轴每个样本都打端点）' : '')
          + `，X=${s.x.toFixed(4)}, Y=${s.y.toFixed(4)}, Z=${s.z.toFixed(4)}`
          + `——这不是零偏：零偏是静态小量，clipping 是 raw 落到量程端点；`
          + `固件侧 vehicle_imu 会独立报「Gyro ${instance} clipping, not safe to fly」，判该路器件异常。`
          + `先断电重上电复测：仍在端点即坏件${peerTxt}`);
      } else {
        plaus.push(`陀螺读数落在量程端点: max|${axisName}|=${mx.toFixed(4)} rad/s`
          + `（${(mx * 180 / Math.PI).toFixed(1)} dps），但 clip_counter=${clipText(s)}`
          + `——驱动没记到 clipping，更像数据通路返回的端点/哨兵值而非真实转速；`
          + `判该路读数无效，先断电重上电复测${peerTxt}`);
      }
    } else if (mx >= GYRO_BIAS_MAX) {
      if (cross.pureCommon) {
        warns.push(`静止零偏超差（共模，不判器件）: max|${axisName}|=${mx.toFixed(4)} rad/s`
          + `（${(mx * 180 / Math.PI).toFixed(1)} dps）≥ ${(GYRO_BIAS_MAX * 180 / Math.PI).toFixed(0)} dps；`
          + `同板 ${cross.count + 1} 路同时超差${crossTxt}`
          + `——多颗独立芯片的零偏是各自的常数，不可能同时同向超差，`
          + `更可能是采样瞬间板子被碰（真实转速会同时进入所有 IMU）或摆放/振动；`
          + `请把板子完全静置勿碰后复测，仅本路复测仍超差再按坏件处理`);
      } else {
        plaus.push(`静止零偏超差: max|${axisName}|=${mx.toFixed(4)} rad/s（${(mx * 180 / Math.PI).toFixed(1)} dps）`
          + ` ≥ ${GYRO_BIAS_MAX} rad/s（${(GYRO_BIAS_MAX * 180 / Math.PI).toFixed(0)} dps）`
          + `——出厂不校准，raw 读数含零偏属正常，但这个量级已超任何在规格内的料（同类料上限 ±10 dps）`
          + `${peerTxt}${crossTxt}`);
      }
    } else if (mx >= GYRO_BIAS_SUSPECT) {
      warns.push(`静止零偏偏大（可疑，不判坏）: max|${axisName}|=${mx.toFixed(4)} rad/s`
        + `（${(mx * 180 / Math.PI).toFixed(1)} dps）≥ 可疑线 ${GYRO_BIAS_SUSPECT} rad/s`
        + `（${(GYRO_BIAS_SUSPECT * 180 / Math.PI).toFixed(1)} dps），但未超差（${GYRO_BIAS_MAX} rad/s）`
        + `——未校准料本身就有几 dps 零偏，请静置勿碰复测一次${peerTxt}`);
    }
  } else if (kind === 'accel') {
    const norm = vec3(s);
    valTxt = `X=${s.x.toFixed(3)}, Y=${s.y.toFixed(3)}, Z=${s.z.toFixed(3)}, |a|=${norm.toFixed(3)}`;
    metric = `|a|=${norm.toFixed(3)} ${unit}（偏离 1 g ${Math.abs(norm - ACCEL_G).toFixed(3)} m/s²）`;
    const ax = Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z));
    if (ax >= ACCEL_RAIL) {
      plaus.push(`加速度计读数打满量程（clipping）: max|a_axis|=${ax.toFixed(1)} m/s²`
        + `（≈±16 g 端点），本批 clip_counter=${clipText(s)}——不是零偏或标度误差，是 raw 打端点；`
        + `判该路器件/受冲击异常，先静置断电重上电复测`);
    } else {
      const dev = Math.abs(norm - ACCEL_G);
      const peerNorms = Object.keys(instMap).map(Number).filter((i) => i !== instance)
        .map((i) => vec3(instMap[i])).filter((n) => n !== null);
      let peerTxt = ''; let peerDev = null; let excess = null;
      if (peerNorms.length >= 2) {
        const med = median(peerNorms);
        peerDev = median(peerNorms.map((n) => Math.abs(n - ACCEL_G)));
        excess = dev - peerDev;
        peerTxt = `；同板其它路 |a| 中位数 ${med.toFixed(3)}（只偏离 1 g ${peerDev.toFixed(3)}，`
          + `本路离群、比同板多偏 ${excess >= 0 ? '+' : ''}${excess.toFixed(3)}）`;
      }
      if (dev > ACCEL_FAIL_TOL) {
        if (cross.pureCommon) {
          warns.push(`静置模长超差（共模，不判器件）: |a|=${norm.toFixed(3)} ${unit}，偏离 1 g 达 ${dev.toFixed(3)} m/s²`
            + `（>${ACCEL_FAIL_TOL.toFixed(1)}）；同板 ${cross.count + 1} 路同时偏离${crossTxt}`
            + `——每颗芯片的零偏是各自独立的常数，不会同时同向超差；`
            + `真实加速度会同时进入所有 IMU（板子被移动/振动）或整体标度异常，`
            + `不是单颗器件问题。请把板子完全静置勿碰后复测`);
        } else {
          plaus.push(`静置模长超差: |a|=${norm.toFixed(3)} ${unit}，偏离 1 g 达 ${dev.toFixed(3)} m/s²`
            + `（>${ACCEL_FAIL_TOL.toFixed(1)}），允许 ${(ACCEL_G - ACCEL_FAIL_TOL).toFixed(2)}~`
            + `${(ACCEL_G + ACCEL_FAIL_TOL).toFixed(2)}——模长与摆放姿态无关，`
            + `未校准料也只能解释百分之几${peerTxt}${crossTxt}`);
        }
      } else if (peerDev !== null && dev > ACCEL_SUSPECT_TOL && excess > ACCEL_PEER_TOL) {
        warns.push(`同板离群（可疑，不判坏）: |a|=${norm.toFixed(3)} ${unit} 偏离 1 g ${dev.toFixed(3)} m/s²`
          + `（未超差线 ${ACCEL_FAIL_TOL.toFixed(1)}，但已超可疑线 ${ACCEL_SUSPECT_TOL.toFixed(1)}），`
          + `同板其它路只偏离 ${peerDev.toFixed(3)}，本路离群多 ${excess.toFixed(3)}`
          + ` > ${ACCEL_PEER_TOL.toFixed(1)}——未校准零偏逐颗独立、不是共模，同板互差只说明这颗离群；`
          + `${dev.toFixed(3)} m/s²（${(dev / 9.80665 * 1000).toFixed(0)} mg）仍在 ZGA 上限`
          + `（±80~150 mg）内，故不判器件。请静置复测；重启后仍离群再查该芯片`);
      } else if (dev > ACCEL_SUSPECT_TOL) {
        warns.push(`静置模长离群（可疑，不判坏）: |a|=${norm.toFixed(3)} ${unit}，偏离 ${dev.toFixed(3)} m/s²，`
          + `未超差（${ACCEL_FAIL_TOL.toFixed(1)}）但已超可疑线（${ACCEL_SUSPECT_TOL.toFixed(1)}），`
          + `未校准好料实测偏离 ≤0.09${peerTxt}`);
      }
    }
  } else {
    const norm = vec3(s);
    valTxt = `X=${s.x.toFixed(4)}, Y=${s.y.toFixed(4)}, Z=${s.z.toFixed(4)}, |m|=${norm.toFixed(4)}`;
    metric = `|m|=${norm.toFixed(4)} ${unit}`;
    const ec = s.error_count;
    const mx = Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z));
    // 磁力计 |m| 逐颗硬磁偏置不同，跨实例不可比大小；互证只比"数据是否有效"。
    const magAttrib = cross.count
      ? `同板互证：${cross.note}——磁力计 |m| 逐颗硬磁偏置不同、不可跨实例比大小，`
        + `这里只比"数据是否有效"（打端点/塌陷/非有限）`
      : '';
    if (mx >= MAG_RAIL) {
      plaus.push(`磁力计读数打满量程（clipping）: max|m_axis|=${mx.toFixed(4)} ${unit}`
        + `（≈±13 G 端点，BMM150 固定量程 ±1300 μT，无可编程档位），`
        + `X=${s.x.toFixed(4)}, Y=${s.y.toFixed(4)}, Z=${s.z.toFixed(4)}`
        + `——这不是场强过大：地磁只有 0.25~0.65 G；raw 落到端点说明数据通路或芯片输出异常，`
        + `判该路器件异常，先断电重上电复测${magAttrib}`);
    } else if (norm < MAG_COLLAPSE_MIN) {
      plaus.push(`磁力计读数塌陷: |m|=${norm.toFixed(4)} ${unit} < ${MAG_COLLAPSE_MIN} Ga（2 μT），`
        + `X=${s.x.toFixed(4)}, Y=${s.y.toFixed(4)}, Z=${s.z.toFixed(4)}`
        + `——地磁 0.25~0.65 G 在任何朝向下都不会只剩这么点（硬磁偏置最多把某个朝向抵消到 ~0.07 G，`
        + `本板实测最小值 0.0706），判该路器件/数据通路异常，先断电重上电复测${magAttrib}`);
    } else if (norm < MAG_MIN || norm > MAG_MAX) {
      if (ec) {
        plaus.push(`模长 |m|=${norm.toFixed(4)} ${unit} 超出未校准宽区间 ${MAG_MIN}~${MAG_MAX}，`
          + `且 error_count=${ec}（驱动读该器件已失败 ${ec} 次）——量级异常叠加总线读失败，`
          + `判该路器件/总线；先查外接罗盘的插座与线材，重插后复测仍在区间外即按坏件处理`);
      } else {
        notes.push(`raw 模长 |m|=${norm.toFixed(4)} ${unit} 在宽区间 ${MAG_MIN}~${MAG_MAX} 之外，`
          + `但器件证据正常（error_count=${ec ?? '未回显'}、实例在位、发布率达标）`
          + `——raw 未扣硬磁偏置，|m| 随摆放朝向与周边磁源变化（本板同一颗器件实测 0.07~0.42 G），`
          + `这是场/姿态的证据、不是芯片证据，本项不判器件、按 PASS；`
          + `若需要磁罗盘精度，请做 6 面场校准后再测`);
      }
    }
  }

  const tempModel = model || modelOfSample(
    kind === 'gyro' ? 'sensor_gyro' : kind === 'accel' ? 'sensor_accel' : 'sensor_mag', s);
  const temp = temperatureAssessment(kind, tempModel, s);
  if (temp.status === 'OUT_OF_RANGE') {
    plaus.push(`${temp.model} 温度读数 ${temp.value}℃ 超出该器件工作范围 ${temp.range.min}~${temp.range.max}℃（${temp.range.source}）`);
  } else if (temp.status === 'UNAVAILABLE') {
    if (TEMP_REQUIRED_FOR_PUBLICATION_MODELS.has(tempModel)) {
      plaus.push(`${tempModel} 驱动仅在温度 FIFO 校验成功后发布三轴样本，但当前 listener 样本温度缺失/非有限；驱动输出不一致，需独立复读确认`);
    } else {
      notes.push(`${temp.model} 温度通道本次未提供有效数值；温度子项不作结论，不影响有效三轴数据判定`);
    }
  }
  return { path, plaus, warns, notes, valTxt, metric, peer: cross };
}

function needsConfirm(kind, path, plaus) {
  if (kind === 'mag') {
    return plaus.some((p) => p.startsWith('磁力计读数塌陷') || p.startsWith('磁力计读数打满量程')
      || p.startsWith('读数非有限值'));
  }
  if (plaus.length) return true;
  return path.some((p) => p.startsWith('缺少 x/y/z') || p.startsWith('缺少 pressure')
    || p.startsWith('温度读数异常'));
}

async function magFieldCorroboration(conn) {
  const txt = (await conn.getDmesg().catch(() => '')) || '';
  if (/Strong magnetic interference|mag_field_disturbed/.test(txt)) {
    return '固件自身 preflight 也在报「Strong magnetic interference」'
      + '（EKF2 的 mag_field_disturbed 位 → estimatorCheck.cpp:176-195）——'
      + '与本路 raw 模长越界互相印证，指向现场磁场受扰而不是读数丢失';
  }
  return '';
}

async function gyroClipCorroboration(conn, instance) {
  const txt = (await conn.getDmesg().catch(() => '')) || '';
  if (txt.includes(`Gyro ${instance} clipping`)) {
    return `固件 vehicle_imu 同时报「Gyro ${instance} clipping, not safe to fly!」——`
      + '与 clip_counter 互相印证，指向该路 raw 打端点';
  }
  return '';
}

export async function judgeVecSensor(conn, state, name, topic, axisName, unit, kind, instance) {
  const table = state.uorbTop || {};
  const topicRates = table[topic] || {};
  const fails = [];
  const registry = await sensorRegistry(conn);
  // 同一 topic 的多实例检测会顺序执行；复用首个实例的快照可能在后续实例
  // 到达时已超过 0.2s。仅当“样本 age + 缓存驻留”仍在门限内才复用，
  // 否则重新读取整个 topic（所有实例仍来自同一份新快照）。
  const cachedAt = state?.sensorFetchedAt?.get(topic) ?? null;
  const cachedSample = state?.sensorCache?.get(topic)?.[instance];
  const cachedResidenceSec = Number.isFinite(cachedAt) ? Math.max(0, (Date.now() - cachedAt) / 1000) : Infinity;
  const cachedSampleAge = Number.isFinite(cachedSample?.age) ? cachedSample.age : Infinity;
  const refreshSnapshot = !cachedSample
    || cachedSampleAge + cachedResidenceSec > VEC_QUALITY_POLICY.maxAgeSec;
  let instMap = await sampleTopic(conn, state, topic, { force: refreshSnapshot });
  const freshnessRefresh = refreshStaleSnapshot(
    conn, state, topic, instance, instMap, VEC_QUALITY_POLICY.maxAgeSec,
  );
  const refreshed = await freshnessRefresh;
  instMap = refreshed.map;
  const model0 = resolveSampleDevice(registry, instMap?.[instance], topic)?.model || '';
  const { min: rateMin, basis, nominal, configured, scale } = rateMinFor(state, topic, instance, kind, model0);
  const rateUnverified = ['fallback', 'default', 'conservative'].includes(basis);

  if (topicRates[instance] === undefined) {
    const avail = Object.keys(topicRates).sort().join(',') || '无';
    // 主分支默认项目固定：缺少实例/数据时必须 FAIL，不得 SKIP 或从默认检测集合消失；
    // detail/reason 保留数据源问题说明，避免把软件链路问题误写成器件损坏。
    if (Object.keys(table).length === 0) {
      // uorb top 整表为空：默认检测缺少必需数据，按 master 返回 FAIL
      return { name, status: FAIL, device: '',
        evidence: { kind, instance, topic, metric: '数据源不可用', peerMode: '', peerNote: '', peers: [] },
        detail: `uorb top 表为空（链路忙或 shell 未就绪）——数据源不可用，无法判定该路器件`
          + '（数据源不可用 ≠ 该路异常），待复测' };
    }
    if (table[topic] === undefined) {
      // 整个 topic 不发布：固定必测项目缺失，按 master 返回 FAIL
      const miss0 = missingDevice(registry, topic, state, instMap);
      return { name, status: FAIL, device: miss0.model,
        evidence: { kind, instance, topic, metric: 'topic 未发布', peerMode: '', peerNote: '', peers: [] },
        detail: `固件未发布 ${topic}（固件配置或驱动问题，不判该路硬件故障）——待复测/查固件配置`
          + `（uorb top 仅见实例 ${avail}）${miss0.text ? `；${miss0.text}` : ''}` };
    }
    // topic 在发布、该实例缺席：同主题兄弟实例证明链路存活，缺失本路按 master FAIL
    const miss = missingDevice(registry, topic, state, instMap);
    const missTxt = miss.text ? `；${miss.text}` : '';
    return { name, status: FAIL, device: miss.model,
      evidence: { kind, instance, topic, metric: '实例不存在', peerMode: '', peerNote: '', peers: [] },
      detail: `uorb 实例 ${instance}（=项目名 #${instance + 1}）不存在`
        + `（uorb top 仅见实例 ${avail}，该路器件未焊或驱动未加载）${missTxt}` };
  }

  if (!instMap || instMap[instance] === undefined) {
    // uorb top 说该实例在发布、listener 快照却取不到：默认项目无有效快照，按 master FAIL；
    // 详情保留链路瞬时/解析问题说明，不能据此宣称硬件损坏。
    const avail = instMap ? Object.keys(instMap).sort().join(',') : '无';
    const miss = missingDevice(registry, topic, state, instMap);
    const missTxt = miss.text ? `；${miss.text}` : '';
    return { name, status: FAIL, device: miss.model,
      evidence: { kind, instance, topic, metric: '快照无数据', peerMode: '', peerNote: '', peers: [] },
      detail: `uorb top 显示实例 ${instance} 在发布，但 listener 快照取不到该实例`
        + `（快照仅见实例 ${avail}；链路瞬时问题或解析失败）——待复测，不判该路器件故障${missTxt}` };
  }

  const rate = topicRates[instance];
  const nominalTxt = (basis === 'param' || basis === 'default') && nominal
    ? `，该路标称 ${Math.round(nominal)} Hz`
      + (scale && scale !== 1 ? `（IMU_GYRO_RATEMAX ${Math.round(configured)} Hz × ${scale}）` : '')
    : basis === 'conservative'
      ? `，器件 ${model0} 发布调度未收录，按半率保守下限`
      : '';
  if (rate < rateMin - 1) fails.push(`刷新率 ${rate} Hz < 下限 ${rateMin.toFixed(0)} Hz${nominalTxt}（发布过慢）`);

  let { path, plaus, warns, notes, valTxt, metric, peer } = contentJudge(kind, axisName, unit, instMap, instance, model0);
  let note = '';
  if (needsConfirm(kind, path, plaus)) {
    const firstTxt = plaus.length ? valTxt : path.join('；');
    const m2 = await sampleTopic(conn, state, topic, { force: true });
    if (!m2 || m2[instance] === undefined) {
      note = '；复读采样失败（本次只有一次快照，按该次判定）';
    } else {
      const r2 = contentJudge(kind, axisName, unit, m2, instance, model0);
      instMap = m2; path = r2.path; warns = r2.warns; notes = r2.notes; valTxt = r2.valTxt;
      metric = r2.metric; peer = r2.peer;
      if (r2.plaus.length) {
        plaus = r2.plaus;
        if (r2.plaus.some((t) => t.includes('非有限值'))) {
          note = `；两次独立现采均无效（首轮 ${firstTxt} → 复读 ${r2.valTxt}），不是单次转换坏值`;
        } else {
          note = `；两次独立现采均超差（首轮 ${firstTxt} → 复读 ${r2.valTxt}），量级稳定，不是搬运或瞬时受扰`;
        }
      } else if (needsConfirm(kind, r2.path, [])) {
        plaus = [];
        const retryTxt = r2.path.join('；') + (r2.valTxt ? `；${r2.valTxt}` : '');
        note = `；两次独立现采均异常（首轮 ${firstTxt} → 复读 ${retryTxt}），不是串口偶发截断或单次转换坏值`;
      } else {
        plaus = [];
        notes = r2.notes.concat([`首轮快照 ${firstTxt} 曾出现异常，独立复读 ${r2.valTxt || '正常'} 未复现；`
          + `证据不足，不把未复现的一次性异常升级为 WARN/FAIL`]);
      }
    }
  }
  fails.push(...path, ...plaus);

  const dev = resolveSampleDevice(registry, instMap[instance], topic);
  const devModel = dev ? dev.model : '';
  const devInfo = deviceText(dev);
  const devLead = devInfo ? `器件 ${devInfo}：` : '';

  if (kind === 'mag' && [...fails, ...warns, ...notes].some((t) => t.includes('模长 |m|'))) {
    const cor = await magFieldCorroboration(conn);
    if (cor) notes.push(cor);
  }
  if (kind === 'gyro' && fails.some((t) => t.includes('打满量程（clipping）'))) {
    const cor = await gyroClipCorroboration(conn, instance);
    if (cor) warns.push(cor);
  }

  const s = instMap[instance];
  let detail = valTxt ? `${rate} Hz, ${valTxt}` : `${rate} Hz`;
  const dt = devTag(s);
  if (dt) detail += `, ${dt}`;
  if ((kind === 'gyro' || kind === 'accel') && s.clip) detail += `, clip=${JSON.stringify(s.clip)}/${s.samples}`;
  if (basis === 'fallback') {
    notes.push(`器件型号未识别；采样率子项未验证（保守参考下限 ${rateMin.toFixed(0)} Hz），不据此宣称采样率 PASS`);
  } else if (basis === 'default') {
    notes.push(`IMU_GYRO_RATEMAX 未读到；采样率子项未验证（固件默认值 ${IMU_RATE_DEFAULT_HZ} Hz 仅供参考），不据此宣称采样率 PASS`);
  } else if (basis === 'conservative') {
    notes.push(`器件 ${model0} 的发布调度未收录，按保守下限 ${rateMin.toFixed(0)} Hz 判定`
      + `（只抓严重掉速，未与标称率比对）`);
  }

  // error_count is cumulative since driver start; compare two fresh snapshots,
  // never treat a historical non-zero total as a fault from this test window.
  let errorDelta = null;
  const errorCountBaseline = state?.apTelemetry ? null : s.error_count;
  let errorCountLatest = null;
  let errorCountReset = false;
  let errorIdentityMatched = false;
  const errorSnapshot = state?.apTelemetry ? null : await conn.sendNshCommand(`listener ${topic}`, { timeout: 6.0 }).then(parseListener).catch(() => null);
  const errorSample = errorSnapshot?.[instance];
  if (Number.isInteger(errorSample?.error_count)) errorCountLatest = errorSample.error_count;
  const baselineDeviceId = s.device_id;
  const latestDeviceId = errorSample?.device_id ?? null;
  const baselineSampleTimestamp = Number.isFinite(s.ts) ? s.ts : null;
  const latestSampleTimestamp = Number.isFinite(errorSample?.ts) ? errorSample.ts : null;
  const samePhysicalDevice = Number.isInteger(baselineDeviceId)
    && Number.isInteger(latestDeviceId) && baselineDeviceId === latestDeviceId;
  const sampleTimestampFrozen = samePhysicalDevice
    && baselineSampleTimestamp !== null && latestSampleTimestamp !== null
    && latestSampleTimestamp === baselineSampleTimestamp;
  const sampleTimestampRegressed = samePhysicalDevice
    && baselineSampleTimestamp !== null && latestSampleTimestamp !== null
    && latestSampleTimestamp < baselineSampleTimestamp;
  const continuityUnverified = sampleTimestampFrozen || sampleTimestampRegressed;
  if (sampleTimestampFrozen) {
    notes.push('两次独立 listener 快照的传感器样本时间戳未前进；数据更新连续性未验证');
  } else if (sampleTimestampRegressed) {
    notes.push('两次独立 listener 快照的传感器样本时间戳回退；数据更新连续性未验证');
  }
  if (Number.isInteger(errorCountBaseline) && Number.isInteger(errorCountLatest)) {
    const externalChanged = typeof s.is_external === 'boolean'
      && typeof errorSample?.is_external === 'boolean'
      && s.is_external !== errorSample.is_external;
    if ((Number.isInteger(baselineDeviceId) && Number.isInteger(latestDeviceId) && baselineDeviceId !== latestDeviceId)
      || externalChanged) {
      notes.push(`两次 listener 快照器件身份/内外置属性变化（device_id ${baselineDeviceId ?? '?'} → ${latestDeviceId ?? '?'}）；error_count 子项未验证`);
    } else if (!Number.isInteger(baselineDeviceId) || !Number.isInteger(latestDeviceId)) {
      notes.push('两次 listener 快照缺少可匹配的 device_id；error_count 子项未验证');
    } else {
      errorIdentityMatched = true;
      if (errorCountLatest >= errorCountBaseline) {
        errorDelta = errorCountLatest - errorCountBaseline;
        if (errorDelta > 0) warns.push(`本次检测窗口驱动 error_count 增加 ${errorDelta}（${errorCountBaseline} → ${errorCountLatest}）；提示驱动/总线读失败，不单凭累计计数判器件损坏`);
      } else {
        errorCountReset = true;
        notes.push(`驱动 error_count 从 ${errorCountBaseline} 降至 ${errorCountLatest}，疑似驱动重启/计数器复位；本窗口增量未验证`);
      }
    }
  }

  const sensorIdentity = recordSensorIdentity(state, {
    topic, instance, sample: s, device: dev, profile: state?.profile, inventoryDiff: state?.inventoryDiff,
  });
  if (sensorIdentity.identityChangedSincePreviousObservation) {
    notes.push('本应用会话内该实例槽位的物理身份发生变化；本轮不跨身份合并历史证据，身份连续性未验证');
  }
  const evidence = {
    kind,
    instance,
    topic,
    sensorIdentity,
    sampleTimestamp: {
      baseline: baselineSampleTimestamp,
      latest: latestSampleTimestamp,
      frozen: sampleTimestampFrozen,
      regressed: sampleTimestampRegressed,
      evaluated: baselineSampleTimestamp !== null && latestSampleTimestamp !== null && samePhysicalDevice,
    },
    driverErrorCount: {
      baseline: errorCountBaseline ?? null,
      latest: errorCountLatest,
      delta: errorDelta,
      resetObserved: errorCountReset,
      baselineDeviceId: baselineDeviceId ?? null,
      latestDeviceId,
      identityMatched: errorIdentityMatched,
      baselineIsExternal: s.is_external ?? null,
      latestIsExternal: errorSample?.is_external ?? null,
      evaluated: errorDelta !== null,
    },
    metric: metric || '',
    freshnessRefresh: refreshed,
    temperature: temperatureAssessment(kind, devModel, s),
    peerMode: peer?.mode || '',
    peerNote: peer?.note || '',
    peerCount: peer?.count || 0,
    peers: (peer?.peers || []).map((p) => ({
      instance: p.i + 1,
      ok: !!p.v.ok,
      selfEvidence: !!p.v.selfEvidence,
      text: p.v.text || '',
    })),
  };

  // 数据质量门控（计划 5）：先做统一质量检查，证据挂测量模型（可追溯）；
  // 质量不合格（STALE/INVALID/INSUFFICIENT/身份不符）不得进入内容判定或 PASS。
  const meas = assessSnapshot({
    sample: instMap[instance],
    metric: `${kind}_sample`,
    unit,
    source: state?.apTelemetry ? 'MAVLINK' : 'PX4_LISTENER',
    topic, instance,
    // 向量器件的必需测量是 x/y/z；温度是独立的辅助诊断通道。
    // 温度 NaN 由 contentJudge/tempOk 记录 WARN，不得把有效三轴样本整体标成 INVALID。
    values: [instMap[instance].x, instMap[instance].y, instMap[instance].z],
    rateHz: rate,
    policy: VEC_QUALITY_POLICY,
    fetchedAtMs: state?.sensorFetchedAt?.get(topic) ?? null,
    // 判定快照在实际获取时刻的新鲜度；后续分析耗时不应反向污染已取得的样本。
    // 下一次实例调用会用当前时刻重新计算缓存驻留，并在超门限时刷新快照。
    nowMs: Date.now(),
    windowStats: instMap[instance]?._windowStats || null,
  });
  if (meas) evidence.measurement = meas;
  const qGate = meas ? qualityGate(meas) : null;
  if (qGate) {
    const content = [...fails, ...warns, ...notes];
    return {
      name, status: warns.length && qGate.status === PASS ? WARN : qGate.status, device: devModel, evidence,
      detail: `${devLead}${qGate.detail}${content.length ? `；内容判据：${content.join('；')}` : ''}`,
    };
  }

  if (fails.length) {
    return { name, status: FAIL, device: devModel, evidence,
      detail: `${devLead}${[...fails, ...warns, ...notes].join('；')} (${detail}${note})` };
  }
  if (warns.length) {
    return { name, status: WARN, device: devModel, evidence,
      detail: `${devLead}${[...warns, ...notes].join('；')}（实测 ${detail}）——按未校准判据不判坏` };
  }
  if (continuityUnverified) {
    return { name, status: SKIP, device: devModel, evidence,
      detail: `${devLead}本轮数据内容可读，但时间戳连续性未验证；不将不确定状态标为 WARN 或 PASS（实测 ${detail}）` };
  }
  if (rateUnverified) {
    return { name, status: SKIP, device: devModel, evidence,
      detail: `${devLead}轴数据内容判据已完成；采样率子项未验证（${notes.join('；') || '缺少型号/参数依据'}），不将未知采样率标为 WARN 或 PASS（实测 ${detail}）` };
  }
  let msg = `刷新率 ${detail}`;
  if (notes.length) msg += `；${notes.join('；')}`;
  if (basis === 'param' && scale !== null && scale !== 1) {
    msg += `；该路按 IMU_GYRO_RATEMAX ${Math.round(configured)} Hz × ${scale} 发布`;
  } else if (basis === 'param' && configured) {
    // 不改板子速率，按板子当前实际速率判定，结论里写明依据
    msg += `；按 IMU_GYRO_RATEMAX ${Math.round(configured)} Hz 实际速率判定`;
  }
  return { name, status: PASS, device: devModel, detail: msg, evidence };
}

/**
 * 同板多路气压互证。
 *
 * 气压是"同质可比量"：同一块板、同一气腔，各路读数应当一致，差值只可能来自器件或管路。
 *   - 两路：以参考路（实例 0）为基准，偏离的那一路判坏（沿用 R14 判据与归属）。
 *   - 三路及以上：以多数一致的共识值为准，孤立的离群路判坏；多路互差则属共模，不判器件。
 */
function baroPeerCompare(instMap, instance) {
  const all = Object.keys(instMap || {}).map(Number)
    .filter((i) => {
      const p = instMap[i] && instMap[i].pressure;
      return p !== null && p !== undefined && Number.isFinite(p);
    })
    .sort((a, b) => a - b)
    .map((i) => ({ i, p: instMap[i].pressure }));
  const self = all.find((o) => o.i === instance);
  if (!self || all.length < 2) {
    return { count: Math.max(0, all.length - 1), mode: PEER_MODE.SINGLE, diff: null, spread: null,
      note: '气压计仅一路，无同板对照' };
  }
  const peers = all.filter((o) => o.i !== instance);
  if (all.length === 2) {
    const other = peers[0];
    const diff = Math.abs(self.p - other.p);
    if (diff <= BARO_PAIR_MAX_DIFF) {
      return { count: 1, mode: PEER_MODE.CONSISTENT, diff, spread: 0,
        note: `同板两路一致（差 ${diff.toFixed(1)} Pa）` };
    }
    if (instance === 0) {
      return { count: 1, mode: PEER_MODE.PEERS_BAD, diff, spread: 0,
        note: `同板另一路 #${other.i + 1} 与参考路 #1 差 ${diff.toFixed(1)} Pa`
          + ` → 参考路按基准不判坏，偏离路另行判定` };
    }
    return { count: 1, mode: PEER_MODE.OUTLIER, diff, spread: 0,
      note: `差模：与同板参考路 #1 差 ${diff.toFixed(1)} Pa`
        + ` > ${BARO_PAIR_MAX_DIFF.toFixed(0)} Pa → 指向本器件` };
  }
  // 三路及以上：多数一致者为共识值
  const consensus = median(all.map((o) => o.p));
  const dev = Math.abs(self.p - consensus);
  const peerVals = peers.map((o) => o.p);
  const spread = Math.max(...peerVals) - Math.min(...peerVals);
  if (spread > BARO_PAIR_MAX_DIFF) {
    return { count: peers.length, mode: PEER_MODE.COMMON, diff: dev, spread,
      note: `共模：同板其它 ${peers.length} 路彼此就差 ${spread.toFixed(1)} Pa`
        + `（>${BARO_PAIR_MAX_DIFF.toFixed(0)} Pa）→ 指向板级/管路/气流，不判器件` };
  }
  if (dev > BARO_PAIR_MAX_DIFF) {
    return { count: peers.length, mode: PEER_MODE.OUTLIER, diff: dev, spread,
      note: `差模：与同板共识 ${consensus.toFixed(1)} Pa 差 ${dev.toFixed(1)} Pa`
        + ` → 指向本器件` };
  }
  return { count: peers.length, mode: PEER_MODE.CONSISTENT, diff: dev, spread,
    note: `同板各路一致（与共识差 ${dev.toFixed(1)} Pa）` };
}

function baroContent(instMap, instance) {
  const s = instMap[instance];
  const p = s.pressure;
  if (p === null || p === undefined) return { path: ['缺少 pressure 数据'], plaus: [], valTxt: '' };
  if (!Number.isFinite(p)) {
    return { path: [], plaus: ['气压读数为 nan——驱动输出无效，判该路异常'], valTxt: `${p}（非有限值，无有效读数）` };
  }
  const valTxt = `${p.toFixed(1)} Pa`;
  const plaus = [];
  const warns = [];
  const notes = [];
  if (p < BARO_MIN || p > BARO_MAX) {
    plaus.push(`气压 ${p.toFixed(1)} Pa 超出 ${BARO_MIN.toFixed(0)}~${BARO_MAX.toFixed(0)}`
      + `（量程外不是校准能解释的，器件或总线异常）`);
  }
  const cmp = baroPeerCompare(instMap, instance);
  if (cmp.mode === PEER_MODE.OUTLIER) {
    plaus.push(`同板气压互差超限: ${cmp.note}（同一块板同一气腔，相差这么多只可能是这一路）`);
  } else if (cmp.mode === PEER_MODE.COMMON) {
    warns.push(`同板气压互差超限（不判器件）: ${cmp.note}`);
  } else if (cmp.mode === PEER_MODE.PEERS_BAD) {
    notes.push(cmp.note);
  }
  return { path: [], plaus, warns, notes, valTxt, peer: cmp };
}

export async function testBaro(conn, state, instance) {
  const name = `气压计 #${instance + 1}`;
  const rates = (state.uorbTop || {}).sensor_baro || {};
  const registry = await sensorRegistry(conn);
  let instMap = await sampleTopic(conn, state, 'sensor_baro');
  if (rates[instance] === undefined) {
    const absent = Object.keys(rates).length === 0;
    const avail = Object.keys(rates).sort().join(',') || '无';
    const miss = missingDevice(registry, 'sensor_baro', state, instMap);
    const missTxt = miss.text ? `；${miss.text}` : '';
    return { name, status: FAIL, device: miss.model,
      evidence: { kind: 'baro', instance, topic: 'sensor_baro', metric: Object.keys(rates).length === 0 ? 'topic 未发布' : '实例不存在',
        peerMode: '', peerNote: '', peers: [] },
      detail: absent
        ? `uorb top 未发布 sensor_baro（可能是该板型未配置气压计或驱动未加载），无可测实例，不据此判器件故障${missTxt}`
        : `实例 ${instance} 不存在（uorb top 仅见实例 ${avail}，该路器件未焊或驱动未加载）${missTxt}` };
  }
  if (!instMap || instMap[instance] === undefined) {
    const avail = instMap ? Object.keys(instMap).sort().join(',') : '无';
    const miss = missingDevice(registry, 'sensor_baro', state, instMap);
    const missTxt = miss.text ? `；${miss.text}` : '';
    return { name, status: FAIL, device: miss.model,
      evidence: { kind: 'baro', instance, topic: 'sensor_baro', metric: '快照无数据',
        peerMode: '', peerNote: '', peers: [] },
      detail: `uorb top 显示实例 ${instance} 在发布，但 listener 快照未取得该实例（仅见 ${avail}）；数据源/解析可能瞬时异常，待复测，不判器件故障${missTxt}` };
  }
  const baroFreshnessRefresh = await refreshStaleSnapshot(
    conn, state, 'sensor_baro', instance, instMap, BARO_QUALITY_POLICY.maxAgeSec,
  );
  instMap = baroFreshnessRefresh.map;
  const rate = rates[instance];
  const model0 = resolveSampleDevice(registry, instMap[instance], 'sensor_baro')?.model || '';
  const { min: rateMin, basis } = rateMinFor(state, 'sensor_baro', instance, 'baro', model0);
  const rateUnverified = ['fallback', 'conservative'].includes(basis);
  const consNote = basis === 'conservative'
    ? `；器件 ${model0} 标称发布率未收录，按保守下限 ${rateMin} Hz 判定（只抓严重掉速）` : '';
  const fails = [];
  if (rate < rateMin - 1) fails.push(`刷新率 ${rate} Hz < ${rateMin} Hz（发布过慢）`);

  let c = baroContent(instMap, instance);
  let s = instMap[instance];
  if (s.age === null || s.age === undefined || s.age > 0.2) c.path.push(`数据不新鲜（${s.age ?? '?'}s 前更新）`);
  const baroTemp = temperatureAssessment('baro', model0, s);
  if (baroTemp.status === 'OUT_OF_RANGE') {
    c.plaus.push(`${model0} 温度读数 ${baroTemp.value}℃ 超出该器件工作范围 ${baroTemp.range.min}~${baroTemp.range.max}℃（${baroTemp.range.source}）`);
  } else if (baroTemp.status === 'UNAVAILABLE') {
    c.notes.push(`${model0} 温度通道本次未提供有效数值；温度子项不作结论，不影响有效气压数据判定`);
  }
  const warns = [];
  const notes = [];
  let note = '';
  if (needsConfirm('baro', c.path, c.plaus)) {
    const firstTxt = c.plaus.length ? c.valTxt : c.path.join('；');
    const m2 = await sampleTopic(conn, state, 'sensor_baro', { force: true });
    if (!m2 || m2[instance] === undefined) {
      note = '；复读采样失败（本次只有一次快照，按该次判定）';
    } else {
      const c2 = baroContent(m2, instance);
      const s2 = m2[instance];
      if (s2.age === null || s2.age === undefined || s2.age > 0.2) c2.path.push(`数据不新鲜（${s2.age ?? '?'}s 前更新）`);
      const temp2 = temperatureAssessment('baro', model0, s2);
      if (temp2.status === 'OUT_OF_RANGE') {
        c2.plaus.push(`${model0} 温度读数 ${temp2.value}℃ 超出该器件工作范围 ${temp2.range.min}~${temp2.range.max}℃（${temp2.range.source}）`);
      } else if (temp2.status === 'UNAVAILABLE') {
        c2.notes.push(`${model0} 温度通道本次未提供有效数值；温度子项不作结论，不影响有效气压数据判定`);
      }
      instMap = m2; s = s2; c = c2;
      if (c2.plaus.length) {
        note = `；两次独立现采均超差（首轮 ${firstTxt} → 复读 ${c2.valTxt}），不是瞬时气扰或堵住嘴吹`;
      } else if (needsConfirm('baro', c2.path, [])) {
        note = `；两次独立现采均异常（首轮 ${firstTxt} → 复读 ${c2.path.join('；')}${c2.valTxt ? `；${c2.valTxt}` : ''}），`
          + `不是串口偶发截断或单次转换坏值`;
      } else {
        c.plaus = [];
        notes.push(`首轮快照 ${firstTxt} 曾出现异常，独立复读 ${c2.valTxt || '正常'} 未复现；证据不足，不把一次性异常升级为 WARN/FAIL`);
      }
    }
  }
  warns.push(...(c.warns || []));
  notes.push(...(c.notes || []));
  fails.push(...c.path, ...c.plaus);
  if (basis === 'fallback') {
    notes.push(`器件型号未识别；气压计采样率子项未验证（保守参考下限 ${rateMin.toFixed(0)} Hz）`);
  }
  const dev = resolveSampleDevice(registry, instMap[instance], 'sensor_baro');
  const devModel = dev ? dev.model : '';
  const devInfo = deviceText(dev);
  const devLead = devInfo ? `器件 ${devInfo}：` : '';
  const t = s.temperature;
  const p = s.pressure;
  const tTxt = (t !== null && t !== undefined && Number.isFinite(t)) ? `, Temp: ${t.toFixed(2)} C` : '';
  const detail = (p !== null && p !== undefined) ? `${rate} Hz, ${(p / 100).toFixed(2)} hPa${tTxt}` : `${rate} Hz`;
  const errorSnapshot = await conn.sendNshCommand('listener sensor_baro', { timeout: 6.0 })
    .then(parseListener).catch(() => null);
  const errorSample = errorSnapshot?.[instance];
  const errorCountBaseline = s.error_count;
  const errorCountLatest = Number.isInteger(errorSample?.error_count) ? errorSample.error_count : null;
  const baselineDeviceId = s.device_id;
  const latestDeviceId = errorSample?.device_id ?? null;
  let errorDelta = null;
  let errorCountReset = false;
  let errorIdentityMatched = false;
  if (Number.isInteger(errorCountBaseline) && Number.isInteger(errorCountLatest)) {
    const externalChanged = typeof s.is_external === 'boolean'
      && typeof errorSample?.is_external === 'boolean'
      && s.is_external !== errorSample.is_external;
    if ((Number.isInteger(baselineDeviceId) && Number.isInteger(latestDeviceId) && baselineDeviceId !== latestDeviceId)
      || externalChanged) {
      notes.push(`两次 listener 快照器件身份/内外置属性变化（device_id ${baselineDeviceId ?? '?'} → ${latestDeviceId ?? '?'}）；error_count 子项未验证`);
    } else if (!Number.isInteger(baselineDeviceId) || !Number.isInteger(latestDeviceId)) {
      notes.push('两次 listener 快照缺少可匹配的 device_id；error_count 子项未验证');
    } else {
      errorIdentityMatched = true;
      if (errorCountLatest >= errorCountBaseline) {
        errorDelta = errorCountLatest - errorCountBaseline;
        if (errorDelta > 0) warns.push(`本次检测窗口驱动 error_count 增加 ${errorDelta}（${errorCountBaseline} → ${errorCountLatest}）；提示驱动/总线读失败，不单凭累计计数判器件损坏`);
      } else {
        errorCountReset = true;
        notes.push(`驱动 error_count 从 ${errorCountBaseline} 降至 ${errorCountLatest}，疑似驱动重启/计数器复位；本窗口增量未验证`);
      }
    }
  }
  const sensorIdentity = recordSensorIdentity(state, {
    topic: 'sensor_baro', instance, sample: s, device: dev, profile: state?.profile, inventoryDiff: state?.inventoryDiff,
  });
  if (sensorIdentity.identityChangedSincePreviousObservation) {
    notes.push('本应用会话内该实例槽位的物理身份发生变化；本轮不跨身份合并历史证据，身份连续性未验证');
  }
  const evidence = {
    kind: 'baro',
    instance,
    topic: 'sensor_baro',
    sensorIdentity,
    driverErrorCount: {
      baseline: errorCountBaseline ?? null,
      latest: errorCountLatest,
      delta: errorDelta,
      resetObserved: errorCountReset,
      baselineDeviceId: baselineDeviceId ?? null,
      latestDeviceId,
      identityMatched: errorIdentityMatched,
      baselineIsExternal: s.is_external ?? null,
      latestIsExternal: errorSample?.is_external ?? null,
      evaluated: errorDelta !== null,
    },
    metric: (p !== null && p !== undefined && Number.isFinite(p)) ? `${p.toFixed(1)} Pa` : '',
    freshnessRefresh: baroFreshnessRefresh,
    temperature: temperatureAssessment('baro', devModel, s),
    peerMode: c.peer?.mode || '',
    peerNote: c.peer?.note || '',
    peerCount: c.peer?.count || 0,
    peers: Object.keys(instMap || {}).map(Number).filter((i) => i !== instance)
      .map((i) => ({
        instance: i + 1,
        ok: Number.isFinite(instMap[i]?.pressure)
          && instMap[i].pressure >= BARO_MIN && instMap[i].pressure <= BARO_MAX,
        selfEvidence: false,
        text: Number.isFinite(instMap[i]?.pressure) ? `${instMap[i].pressure.toFixed(1)} Pa` : '无数据',
      })),
  };
  // 数据质量门控（计划 5）：证据挂测量模型；质量不合格不得进入内容判定或 PASS
  const meas = assessSnapshot({
    sample: s,
    metric: 'pressure',
    unit: 'Pa',
    source: state?.apTelemetry ? 'MAVLINK' : 'PX4_LISTENER',
    topic: 'sensor_baro',
    instance,
    rateHz: rate,
    policy: BARO_QUALITY_POLICY,
    // BMP388 的压力补偿依赖同次转换的温度（PX4 v1.17.0 同时启用 BMP3_PRESS|BMP3_TEMP，
    // get_sensor_data 成功后才发布 pressure 与 temperature）；两者都属于该型号有效压力样本。
    // 未审计的其他气压计型号不臆测温度字段要求，只验证 pressure。
    values: model0 === 'BMP388' ? [s.pressure, s.temperature] : [s.pressure],
    fetchedAtMs: state?.sensorFetchedAt?.get('sensor_baro') ?? null,
    nowMs: Date.now(),
    windowStats: s._windowStats || null,
  });
  if (meas) evidence.measurement = meas;
  const qGate = meas ? qualityGate(meas) : null;
  if (qGate) {
    const content = [...fails, ...warns, ...notes];
    return {
      name, status: qGate.status, device: devModel, evidence,
      detail: `${devLead}${qGate.detail}${content.length ? `；内容判据：${content.join('；')}` : ''}`,
    };
  }

  if (fails.length) {
    return { name, status: FAIL, device: devModel, evidence,
      detail: `${devLead}${[...fails, ...warns, ...notes].join('；')} (${detail}${note})` };
  }
  if (warns.length) {
    return { name, status: WARN, device: devModel, evidence,
      detail: `${devLead}${[...warns, ...notes].join('；')}（实测 ${detail}）——按未校准判据不判坏` };
  }
  if (rateUnverified) {
    return { name, status: SKIP, device: devModel, evidence,
      detail: `${devLead}气压读数内容判据已完成；采样率子项未验证，不将未知采样率标为 WARN 或 PASS（实测 ${detail}）` };
  }
  let msg = `刷新率 ${detail}${consNote}`;
  if (notes.length) msg += `；${notes.join('；')}`;
  return { name, status: PASS, device: devModel, detail: msg, evidence };
}

function numField(sample, key) {
  const m = new RegExp(`^\\s*${key}:\\s*([-+]?\\d+\\.?\\d*(?:[eE][-+]?\\d+)?)`, 'm').exec(sample?._raw || '');
  return m ? Number(m[1]) : null;
}

export async function testGps(conn, state, instance) {
  const name = `GPS #${instance + 1}`;
  const rates = (state.uorbTop || {}).sensor_gps || {};
  if (rates[instance] === undefined) {
    const avail = Object.keys(rates).sort().join(',') || '无';
    return { name, status: FAIL, detail: `sensor_gps 实例 ${instance} 不存在（uorb top 仅见实例 ${avail}）`
      + '——该端口未接 GPS 模块或该板型无此座，无可测项（不是模块故障）' };
  }
  const rate = rates[instance];
  const instMap = await sampleTopic(conn, state, 'sensor_gps');
  if (!instMap || instMap[instance] === undefined) {
    const avail = instMap ? Object.keys(instMap).sort().join(',') : '无';
    return { name, status: FAIL, detail: `uorb top 显示 GPS 实例 ${instance}，但 listener 快照未取得该实例（仅见 ${avail}）；数据源/解析可能瞬时异常，待复测，不判模块故障` };
  }
  const s = instMap[instance];
  // 数据质量（计划 5）：GPS 数值字段（fix_type/satellites）由下方 numField 单独取，
  // 质量模型聚焦新鲜度与来源；结论一律带可追溯测量证据。
  const meas = assessSnapshot({
    sample: s,
    metric: 'gps_frame',
    unit: '',
    source: state?.apTelemetry ? 'MAVLINK' : 'PX4_LISTENER',
    topic: 'sensor_gps',
    instance,
    // GPS 质量门只评估新鲜度/连续性；GPS 的 fix/坐标字段按 GPS 自身规则读取，
    // 不把通用 listener 解析到的 x/y/z/temperature 等非 GPS 必需字段混入有效性判定。
    values: [],
    rateHz: rate,
    policy: GPS_QUALITY_POLICY,
    fetchedAtMs: state?.sensorFetchedAt?.get('sensor_gps') ?? null,
    windowStats: s._windowStats || null,
  });
  const fails = [];
  if (rate < GPS_RATE_MIN) fails.push(`发布率 ${rate} Hz < ${GPS_RATE_MIN} Hz`);
  if (s.age === null || s.age === undefined || s.age > 1.5) fails.push(`数据不新鲜（${s.age ?? '?'}s 前更新）`);
  if (fails.length) {
    return { name, status: FAIL, evidence: meas ? { measurement: meas } : {},
      detail: `GPS 发布率/新鲜度未满足主分支判定标准（不单独归因硬件故障）：${fails.join('；')}` };
  }
  const qGate = meas ? qualityGate(meas) : null;
  if (qGate) {
    return { name, status: qGate.status, evidence: { measurement: meas }, detail: qGate.detail };
  }
  const fix = numField(s, 'fix_type');
  const sats = numField(s, 'satellites_visible');
  return { name, status: PASS, evidence: meas ? { measurement: meas } : {},
    detail: `GPS 在位并以 ${rate} Hz 更新`
    + `（定位类型 ${fix ?? '?'}/可见卫星 ${sats !== null ? Math.trunc(sats) : '?'}；${s.age.toFixed(2)}s 内有帧）` };
}

export async function testBattery(conn, state, instance = null) {
  const name = instance === null ? '电池' : (instance === 0 ? '电池' : `电池 #${instance + 1}`);
  const rates = (state.uorbTop || {}).battery_status || {};
  if (!Object.keys(rates).length) {
    return { name, status: FAIL, detail: 'battery_status 主题无实例——该板型未接电源模块或无电流采样，无可测项（不是模块故障）' };
  }
  const instMap = await sampleTopic(conn, state, 'battery_status');
  if (!instMap) return { name, status: FAIL, detail: 'uorb top 有 battery_status，但 listener 快照无数据；数据源/解析可能瞬时异常，待复测，不判电源模块故障' };
  const targets = instance === null
    ? Object.keys(instMap).map(Number).sort((a, b) => a - b)
    : [instance];
  if (instance !== null && rates[instance] === undefined) {
    return { name, status: FAIL, detail: `uorb top 未发布 battery_status 实例 ${instance}；本实例未验证，不判电源模块故障` };
  }
  if (instance !== null && instMap[instance] === undefined) {
    return { name, status: FAIL, detail: `uorb top 显示 battery_status 实例 ${instance}，但 listener 快照未取得；数据源/解析可能瞬时异常，待复测` };
  }
  for (const inst of targets) {
    const s = instMap[inst];
    if (!s) continue;
    const v = numField(s, 'voltage_v');
    if (v === null) {
      if (/^\s*voltage_v:\s*(nan|inf|-inf)\b/mi.test(s._raw || '')) {
        return { name, status: FAIL, detail: '电压读数为非有限值(nan/inf)，电源模块采样通路无效（判该路异常，不当成「电压低」）' };
      }
      continue;
    }
    if (v < 0.5) return { name, status: FAIL, detail: `电压读数 ${v.toFixed(2)} V 低于有效判定下限；可能未接外部电源/电源模块，也可能是采样异常，需在供电条件确认后复测` };
    if (s.age === null || s.age === undefined || s.age > BATT_AGE_MAX) {
      return { name, status: FAIL, detail: `电压 ${v.toFixed(2)} V 但数据不新鲜（${s.age ?? '?'}s 前更新）；通信/采样中断与模块异常尚不能区分，待复测` };
    }
    // 数据质量（计划 5）：电压测量挂统一质量模型，结论可追溯
    const meas = assessSnapshot({
      sample: s,
      metric: 'voltage_v',
      unit: 'V',
      source: state?.apTelemetry ? 'MAVLINK' : 'PX4_LISTENER',
      topic: 'battery_status',
      instance: inst,
      rateHz: rates[inst] ?? null,
      values: [v],
      policy: BATT_QUALITY_POLICY,
      fetchedAtMs: state?.sensorFetchedAt?.get('battery_status') ?? null,
      windowStats: s._windowStats || null,
    });
    const qGate = meas ? qualityGate(meas) : null;
    if (qGate) {
      return { name, status: qGate.status, evidence: { measurement: meas }, detail: qGate.detail };
    }
    const extra = [];
    const cur = numField(s, 'current_a');
    const rem = numField(s, 'remaining');
    if (cur !== null) extra.push(`电流 ${cur.toFixed(2)} A`);
    if (rem !== null && rem >= 0) extra.push(`电量 ${(rem * 100).toFixed(0)}%`);
    return { name, status: PASS, evidence: meas ? { measurement: meas } : {},
      detail: `电压 ${v.toFixed(2)} V${extra.length ? `, ${extra.join(' ')}` : ''}（${s.age.toFixed(2)}s 内有帧）` };
  }
  return { name, status: FAIL, detail: instance === null
    ? 'battery_status 有实例，但未取得有效 voltage_v 字段（主分支判定：缺少有效电压读数即失败）'
    : `battery_status 实例 ${instance} 未取得有效 voltage_v 字段（主分支判定：缺少有效电压读数即失败）` };
}

export { ACCEL_G, MAG_MIN, MAG_MAX, BARO_MIN, BARO_MAX, TEMP_MIN, TEMP_MAX };
