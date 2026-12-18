'use strict';

// 离线自检：产线初始化状态噪声剥离（R17）。
// 生产板是刚烧完的初始化状态，固件上电自报的一堆"没就绪"属正常输出，
// 绝不能据此把好板判坏。这里验证：健康位分级、文本分类、健康位与数据流交叉验证。

import {
  classifySensorBits, classifyBootText, summarizeBootTexts, SENSOR_BIT,
} from '../app/core/ap-readiness.js';
import { ApTelemetry } from '../app/core/ap-telemetry.js';
import { testApSensorBits, testApBootState } from '../app/core/ap-tests.js';
import {
  testApGyro, testApAccel, testApMag, testApBaro, testApTemp,
  testApLink, testApFirmware, testApStillness, testApImuRate,
} from '../app/core/ap-tests.js';
import { MAV } from '../app/core/mavlink.js';
import { PASS, FAIL, WARN, SKIP } from '../app/core/sensors.js';

let n = 0;
let failed = 0;
const ok = (c, m) => {
  n++;
  if (c) { console.log('ok   ' + m); return; }
  failed++;
  console.error('FAIL ' + m);
};
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), `${m}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`);

function mkConn() {
  const now = Date.now();
  return {
    heartbeatInfo: { autopilot: 3, sysid: 1, compid: 1, type: 2 },
    heartbeats: [now - 1000, now],
    lastHeartbeat: now,
    link: { baudRate: 57600 },
    async requestParamList() {},
    async requestMessage() { return null; },
  };
}

function mkState(t, extra = {}) {
  return { apTelemetry: t, apTimeout: 5, apRecheckTimeoutMs: 60, apParamTimeout: 300, ...extra };
}

/** 造一个只带 SYS_STATUS 的遥测。 */
function mkTelemetry({ present, enabled, health, gps = 0, texts = [] }) {
  const t = new ApTelemetry();
  t.push({ id: MAV.SYS_STATUS, name: 'SYS_STATUS', fields: {
    onboard_control_sensors_present: present,
    onboard_control_sensors_enabled: enabled,
    onboard_control_sensors_health: health,
    voltage_battery: 0,
  } });
  for (let i = 0; i < gps; i++) {
    t.push({ id: MAV.GPS_RAW_INT, name: 'GPS_RAW_INT', fields: {
      fix_type: 0, satellites_visible: 0, lat: 0, lon: 0, alt: 0, eph: 0, epv: 0,
    } });
  }
  for (const text of texts) {
    t.push({ id: MAV.STATUSTEXT, name: 'STATUSTEXT', fields: { severity: 6, text } });
  }
  return t;
}

// ---------------------------------------------------------------------
console.log('— 健康位分级 —');
{
  // 生产板最常见的组合：陀螺/加计/磁/气压都健康，GPS 没定位、RC 没接
  const c = classifySensorBits({
    present: 0x0f | 0x20 | 0x10000,
    enabled: 0x0f | 0x20 | 0x10000,
    health: 0x0f,
  });
  eq(c.deviceBad.map((b) => b.name), [], 'GPS/RC 不健康不算自带器件问题');
  eq(c.externalNotReady.map((b) => b.name), ['GPS', 'RC 接收'], 'GPS/RC 归入外部依赖位');
  eq(c.featureNotReady.length, 0, '功能位不在前两类里');
}
{
  const c = classifySensorBits({ present: 0x0f, enabled: 0x0f, health: 0x07 });
  eq(c.deviceBad.map((b) => b.key), ['baro'], '气压位不健康归到自带器件');
  eq(c.deviceOk.map((b) => b.key), ['gyro', 'accel', 'mag'], '健康的自带器件位单列');
}
{
  // 解锁检查是功能位，不是器件位
  const c = classifySensorBits({
    present: SENSOR_BIT.PREARM_CHECK, enabled: SENSOR_BIT.PREARM_CHECK, health: 0,
  });
  eq(c.deviceBad.length, 0, '解锁检查位不判器件');
  eq(c.featureNotReady.length, 1, '解锁检查位归功能位');
}
{
  const c = classifySensorBits({ present: 0, enabled: 0, health: 0 });
  eq(c.deviceBad.length, 0, '固件没启用任何位时不判器件');
  eq(c.externalNotReady.length, 0, '固件没启用时不列外部依赖位');
}

// ---------------------------------------------------------------------
console.log('— 固件文本分类 —');
{
  eq(classifyBootText('PreArm: Compass not calibrated').kind, 'external', '未标定 → 外部条件');
  eq(classifyBootText('Arming disabled: PreArm: Throttle failsafe').kind, 'external', '解锁被拦 → 外部条件');
  eq(classifyBootText('GPS: waits for shared').kind, 'external', 'GPS 未就绪 → 外部条件');
  eq(classifyBootText("EKF2: Warning: Isn't GPS ready").kind, 'external', 'EKF 等 GPS → 外部条件');
  eq(classifyBootText('Failed to initialise EKF2').kind, 'external', 'EKF 初始化失败（无 GPS）→ 外部条件');
  eq(classifyBootText('APM:Copter V4.5.0 (0e0b1e1e)').kind, 'init', '版本横幅 → 启动信息');
  eq(classifyBootText('IMU0: SPI:BMI088 Accel/Gyro').kind, 'init', '器件探测行 → 启动信息');
  eq(classifyBootText('Failed to open /dev/spidev1.0').kind, 'hardware', '打不开设备 → 硬件可疑');
  eq(classifyBootText('Bus error on SPI 2').kind, 'hardware', '总线错误 → 硬件可疑');
}
{
  const s = summarizeBootTexts(['APM:Copter V4.5.0', 'PreArm: Compass not calibrated', 'Failed to open /dev/ttyS5', 'random note']);
  eq(s.total, 4, '统计总数');
  eq(s.init.length, 1, '启动信息 1 条');
  eq(s.external.length, 1, '外部条件 1 条');
  eq(s.hardware.length, 1, '硬件可疑 1 条');
  eq(s.other.length, 1, '其它 1 条');
}

// ---------------------------------------------------------------------
console.log('— 传感器位自检：剥离初始化状态噪声 —');
{
  // 回归：GPS 没定位 + RC 没接 —— 旧口径会 FAIL，好板被误判
  const t = mkTelemetry({
    present: 0x0f | 0x20 | 0x10000, enabled: 0x0f | 0x20 | 0x10000, health: 0x0f,
  });
  const r = await testApSensorBits(mkConn(), mkState(t));
  eq(r.status, PASS, `GPS/RC 未就绪不再判坏（${r.detail}）`);
  ok(r.detail.includes('GPS'), '明细里点名 GPS');
  ok(r.detail.includes('不判器件'), '写明未就绪不判器件');
}
{
  // 自带器件位不健康且没有数据流反证 → 固件自证，判坏
  const t = mkTelemetry({ present: 0x0f, enabled: 0x0f, health: 0x07 });
  const r = await testApSensorBits(mkConn(), mkState(t));
  eq(r.status, FAIL, `气压位不健康且无反证 → FAIL（${r.detail}）`);
  ok(r.detail.includes('气压计'), '点名气压计');
}
{
  // 自带器件位不健康，但数据流判定通过 → 健康位未刷新，以数据流为准
  const t = mkTelemetry({ present: 0x0f, enabled: 0x0f, health: 0x07 });
  const st = mkState(t, { lastResults: [{ id: 'ap:baro', name: '气压计', status: PASS, evidence: {} }] });
  const r = await testApSensorBits(mkConn(), st);
  eq(r.status, PASS, `数据流通过则不以健康位判坏（${r.detail}）`);
  ok(r.detail.includes('以数据流为准'), '写明以数据流为准');
}
{
  // 自带器件位不健康，数据流也失败 → 两路一致，判坏
  const t = mkTelemetry({ present: 0x0f, enabled: 0x0f, health: 0x07 });
  const st = mkState(t, { lastResults: [{ id: 'ap:baro', name: '气压计', status: FAIL, evidence: {} }] });
  const r = await testApSensorBits(mkConn(), st);
  eq(r.status, FAIL, '健康位与数据流都指向异常 → FAIL');
  ok(r.detail.includes('两路证据一致'), '写明两路证据一致');
}
{
  // 自带器件位不健康，数据流因板子未静止跳过 → 不判器件
  const t = mkTelemetry({ present: 0x0f, enabled: 0x0f, health: 0x07 });
  const st = mkState(t, {
    lastResults: [{ id: 'ap:baro', name: '气压计', status: SKIP, evidence: { motion: ['板子未静止'] } }],
  });
  const r = await testApSensorBits(mkConn(), st);
  eq(r.status, WARN, '未静止跳过时只警告不判坏');
  ok(r.detail.includes('不判器件'), '写明不判器件');
}
{
  // health 全 0（老固件/自定义固件）→ 不能当成全不健康
  const t = mkTelemetry({ present: 0x0f, enabled: 0x0f, health: 0 });
  const r = await testApSensorBits(mkConn(), mkState(t));
  eq(r.status, WARN, 'health 全 0 → WARN（固件未上报健康位，不能判 PASS）');
  ok(r.detail.includes('未上报健康位'), '写明固件未上报健康位');
}

// ---------------------------------------------------------------------
console.log('— 开机自检信息（只说明不改状态） —');
{
  const t = mkTelemetry({
    present: 0x0f, enabled: 0x0f, health: 0x0f,
    texts: ['APM:Copter V4.5.0', 'PreArm: Compass not calibrated', 'Failed to open /dev/ttyS5'],
  });
  const r = await testApBootState(mkConn(), mkState(t));
  eq(r.status, PASS, '开机自检信息不改变判定状态');
  ok(r.detail.includes('不参与器件健康判定'), '写明不参与器件判定');
  eq(r.evidence.external, 1, '统计外部条件未就绪 1 条');
  eq(r.evidence.hardware, 1, '统计硬件可疑 1 条');
  ok(r.evidence.hardwareLines.length === 1, '硬件可疑消息原文带出来');
}
{
  const t = mkTelemetry({ present: 0x0f, enabled: 0x0f, health: 0x0f });
  const r = await testApBootState(mkConn(), mkState(t));
  eq(r.status, WARN, '没有固件文本 → WARN（开机自检证据缺失）');
  ok(r.detail.includes('未收到固件文本消息'), '写明没有固件文本');
}

// ---------------------------------------------------------------------
console.log('— 就绪等待 —');
{
  const t = new ApTelemetry();
  const r = await t.waitReady({ timeoutMs: 300, settleMs: 0, minHz: 1 });
  eq(r.ready, false, '没有数据流时不等成');
  ok(r.reason.includes('未收到 SYS_STATUS'), '写明缺 SYS_STATUS');
}
{
  const t = new ApTelemetry();
  t.push({ id: MAV.SYS_STATUS, name: 'SYS_STATUS', fields: {
    onboard_control_sensors_present: 0x0f, onboard_control_sensors_enabled: 0x0f,
    onboard_control_sensors_health: 0x0f, voltage_battery: 0,
  } });
  for (let i = 0; i < 12; i++) {
    t.push({ id: MAV.RAW_IMU, name: 'RAW_IMU', fields: {
      xacc: 0, yacc: 0, zacc: 1000, xgyro: 0, ygyro: 0, zgyro: 0,
      xmag: 0, ymag: 0, zmag: 300, temperature: 2500,
    } });
  }
  const r = await t.waitReady({ timeoutMs: 500, settleMs: 0, minHz: 1 });
  eq(r.ready, true, `有 SYS_STATUS + 数据流 → 就绪（${r.reason}）`);
}

// ---------------------------------------------------------------------
console.log('— 初始化状态整机回归：好板不得判坏 —');
{
  // 造一台"刚烧完、没标定、没接外部模块"的生产板：
  // 陀螺/加计/磁/气压都在位且健康，GPS 没定位、RC 没接，固件自报一堆未就绪消息。
  const t = new ApTelemetry();
  t.push({ id: MAV.SYS_STATUS, name: 'SYS_STATUS', fields: {
    onboard_control_sensors_present: 0x0f | 0x20 | 0x10000,
    onboard_control_sensors_enabled: 0x0f | 0x20 | 0x10000,
    onboard_control_sensors_health: 0x0f,
    voltage_battery: 0, current_battery: -1,
  } });
  t.push({ id: MAV.AUTOPILOT_VERSION, name: 'AUTOPILOT_VERSION', fields: {
    flight_sw_version: (4 << 24) | (5 << 16) | (0 << 8) | 255, board_version: 1179,
  } });
  let seed = 987654321;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed / 0x7fffffff) * 2 - 1;
  };
  for (let i = 0; i < 60; i++) {
    t.push({ id: MAV.RAW_IMU, name: 'RAW_IMU', fields: {
      xacc: Math.round(rnd() * 3), yacc: Math.round(rnd() * 3), zacc: 1000 + Math.round(rnd() * 3),
      xgyro: Math.round(rnd() * 3), ygyro: Math.round(rnd() * 3), zgyro: Math.round(rnd() * 3),
      xmag: Math.round(rnd() * 6), ymag: Math.round(rnd() * 6), zmag: 300 + Math.round(rnd() * 6),
      temperature: 2500 + Math.round(rnd() * 20),
    } });
    t.push({ id: MAV.SCALED_PRESSURE, name: 'SCALED_PRESSURE', fields: {
      press_abs: 1008.5 + rnd() * 0.02, press_diff: 0, temperature: 2500 + Math.round(rnd() * 20),
    } });
  }
  for (let i = 0; i < 3; i++) {
    t.push({ id: MAV.GPS_RAW_INT, name: 'GPS_RAW_INT', fields: {
      fix_type: 0, satellites_visible: 0, lat: 0, lon: 0, alt: 0, eph: 0, epv: 0,
    } });
  }
  for (const text of [
    'APM:Copter V4.5.0 (0e0b1e1e)',
    'IMU0: SPI:BMI088 Accel/Gyro',
    'BARO0: SPI:BMP388',
    'COMPASS0: SPI:BMM150',
    'GPS: waits for shared',
    'PreArm: Compass not calibrated',
    "EKF2: Warning: Isn't GPS ready",
    'Arming disabled: PreArm: Compass not calibrated',
  ]) {
    t.push({ id: MAV.STATUSTEXT, name: 'STATUSTEXT', fields: { severity: 6, text } });
  }

  const state = mkState(t, { lastResults: [] });
  const order = [
    ['ap:bootstate', testApBootState],
    ['ap:link', testApLink],
    ['ap:firmware', testApFirmware],
    ['ap:still', testApStillness],
    ['ap:gyro', testApGyro],
    ['ap:accel', testApAccel],
    ['ap:mag', testApMag],
    ['ap:baro', testApBaro],
    ['ap:temp', testApTemp],
    ['ap:rate', testApImuRate],
    ['ap:sensors', testApSensorBits],
  ];
  for (const [id, fn] of order) {
    const r = await fn(mkConn(), state);
    state.lastResults.push({ id, name: r.name, status: r.status, evidence: r.evidence });
    ok(r.status !== FAIL, `${id} 在初始化状态下不判坏（${r.status}：${String(r.detail).slice(0, 80)}）`);
  }
  const sensors = state.lastResults.find((r) => r.id === 'ap:sensors');
  eq(sensors.status, PASS, '传感器位自检在初始化状态下通过');
}

console.log(`${n} assertions, ${failed} failed`);
if (failed) process.exitCode = 1;
