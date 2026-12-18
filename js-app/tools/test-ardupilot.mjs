'use strict';

// 离线自检：ArduPilot 检测后端（R17 判据模型，MAVLink 数据源）。
// 只用构造出来的 MAVLink 消息，不连真机；验证单位换算、判据分级、
// 运动门、复读确认、参数区语义、项目清单与动态通道守卫。

import {
  ApTelemetry, sensorBits, detectApTopology, buildApGroups,
  testApLink, testApFirmware, testApStillness,
  testApGyro, testApAccel, testApMag, testApBaro, testApTemp,
  testApGps, testApBattery, testApParams, testApKeyParams, testApParamRange,
  testApSensorBits, testApCan, testApImuRate,
} from '../app/core/ardupilot.js';
import { buildGroups, buildPlan } from '../app/core/registry.js';
import { MAV } from '../app/core/mavlink.js';
import { PASS, FAIL, WARN, SKIP, apSampleTopic } from '../app/core/sensors.js';
import { resolveThresholds, TH, AP_JUDGE_VERSION } from '../app/core/ap-thresholds.js';
import { assertCaptureChannel, assertNshShell } from '../app/core/dynamic.js';

let pass = 0;
let fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; return; }
  fail++;
  console.error(`  ✗ ${msg}`);
}
function eq(a, b, msg) {
  ok(JSON.stringify(a) === JSON.stringify(b), `${msg}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`);
}
function near(a, b, tol, msg) {
  ok(Math.abs(a - b) <= tol, `${msg}（期望 ≈${b}，实际 ${a}）`);
}

const G = 9.80665;

/** 假连接：心跳、身份、参数请求都做成可控的。 */
function mkConn({ onParamList = null, heartbeat = true } = {}) {
  const now = Date.now();
  return {
    heartbeatInfo: heartbeat ? { autopilot: 3, sysid: 1, compid: 1, type: 2 } : null,
    heartbeats: heartbeat ? [now - 1000, now] : [],
    lastHeartbeat: heartbeat ? now : 0,
    link: { baudRate: 57600 },
    async requestParamList() { if (onParamList) onParamList(); },
    async requestMessage() { return null; },
    async sendCommandLong() { return null; },
  };
}

function mkState(t, extra = {}) {
  return { apTelemetry: t, apTimeout: 5, apRecheckTimeoutMs: 60, apParamTimeout: 300, ...extra };
}

/** 伪随机（确定性）：给数据加抖动，避免"恒定"的假象。 */
let seed = 12345;
function rnd() {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return (seed / 0x7fffffff) * 2 - 1;
}

function rawImu({
  accelMg = [0, 0, 1000], gyroMrad = [0, 0, 0], magMgauss = [0, 0, 300],
  tempCdeg = 2500, jit = 0, accelJit = 0, magJit = 0, gyroJit = 0,
} = {}) {
  const j = (v, amp) => v + (amp ? Math.round(rnd() * amp) : 0);
  return {
    id: MAV.RAW_IMU,
    name: 'RAW_IMU',
    fields: {
      xacc: j(accelMg[0], accelJit), yacc: j(accelMg[1], accelJit), zacc: j(accelMg[2], accelJit),
      xgyro: j(gyroMrad[0], gyroJit), ygyro: j(gyroMrad[1], gyroJit), zgyro: j(gyroMrad[2], gyroJit),
      xmag: j(magMgauss[0], magJit), ymag: j(magMgauss[1], magJit), zmag: j(magMgauss[2], magJit),
      temperature: tempCdeg,
    },
  };
}

/** 往遥测里灌 n 帧 RAW_IMU（带抖动 → 模拟真实噪声）。 */
function pushRaw(t, n, opts = {}) {
  for (let i = 0; i < n; i++) t.push(rawImu(opts));
}

function pressure(hPa, tempCdeg = 2500) {
  return { id: MAV.SCALED_PRESSURE, name: 'SCALED_PRESSURE', fields: { press_abs: hPa, press_diff: 0, temperature: tempCdeg } };
}

// ---------------------------------------------------------------------
console.log('— 单位换算 —');
{
  const t = new ApTelemetry();
  t.push(rawImu());
  const s = t.imu[0];
  near(s.accel[2], G, 1e-6, 'mG → m/s²');
  near(s.gyro[2], 0, 1e-9, 'mrad/s → rad/s');
  near(s.mag[2], 0.3, 1e-9, 'mgauss → Ga');
  near(s.temp, 25, 1e-9, 'cdegC → ℃');
}
{
  const t = new ApTelemetry();
  t.push(pressure(1013.25));
  near(t.imu[0].press, 101325, 1e-6, 'hPa → Pa');
}
{
  const t = new ApTelemetry();
  t.push({ id: MAV.HIGHRES_IMU, name: 'HIGHRES_IMU', fields: {
    xacc: 0, yacc: 0, zacc: 9.81, xgyro: 0, ygyro: 0, zgyro: 0.01,
    xmag: 0, ymag: 0, zmag: 0.3, abs_pressure: 1013.25, diff_pressure: 0, temperature: 25.5,
  } });
  near(t.imu[0].press, 101325, 1e-3, 'HIGHRES_IMU abs_pressure hPa → Pa');
  near(t.imu[0].temp, 25.5, 1e-9, 'HIGHRES_IMU 温度直接是 ℃');
  near(t.imu[0].mag[2], 0.3, 1e-9, 'HIGHRES_IMU 磁单位是 gauss（不是 mgauss）');
}

console.log('— 速率统计 —');
{
  const t = new ApTelemetry();
  pushRaw(t, 12);
  ok(t.rate(MAV.RAW_IMU, 3000) > 1, `IMU 速率应 >1 Hz（实测 ${t.rate(MAV.RAW_IMU, 3000).toFixed(1)}）`);
  ok(t.rate(MAV.GPS_RAW_INT) === 0, '没收到过的消息速率为 0');
}

console.log('— SYS_STATUS 传感器位 —');
eq(sensorBits(0x0f), ['3D_GYRO', '3D_ACCEL', '3D_MAG', 'ABSOLUTE_PRESSURE'], '位 → 名称');
{
  const t = new ApTelemetry();
  t.push({ id: MAV.SYS_STATUS, name: 'SYS_STATUS', fields: {
    onboard_control_sensors_present: 0x2f, onboard_control_sensors_enabled: 0x2f,
    onboard_control_sensors_health: 0x2f, voltage_battery: 12100,
  } });
  const topo = detectApTopology(t);
  eq(topo.confirmed, true, '拓扑已确认');
  eq([topo.gyro, topo.accel, topo.mag, topo.baro, topo.gps], [1, 1, 1, 1, 1], '位 → 在位标记');
  ok(String(topo.note).includes('实例数'), '拓扑说明里写明 AP 不上报实例数');
}
{
  const topo = detectApTopology(new ApTelemetry());
  eq(topo.confirmed, false, '没有 SYS_STATUS → 未确认');
  eq(topo.gps, 0, '未确认时不猜 GPS');
}

console.log('— 陀螺判据（每轴独立） —');
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { gyroMrad: [10, -5, 8], gyroJit: 2, accelJit: 1, magJit: 1 });
  const r = await testApGyro(mkConn(), mkState(t));
  eq(r.status, PASS, `小零偏 → PASS（${r.detail}）`);
  ok(r.evidence && r.evidence.frames > 0, '结论带证据（帧数）');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { gyroMrad: [100, 60, -40], gyroJit: 2, accelJit: 1, magJit: 1 });
  const r = await testApGyro(mkConn(), mkState(t));
  eq(r.status, WARN, `可疑零偏 → WARN（${r.detail}）`);
  ok(r.detail.includes('不判坏'), 'WARN 文案写明不判坏');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { gyroMrad: [300, 200, -150], gyroJit: 2, accelJit: 1, magJit: 1 });
  const r = await testApGyro(mkConn(), mkState(t));
  eq(r.status, FAIL, `超差零偏 → FAIL（${r.detail}）`);
  ok(String(r.evidence?.recheck || '').includes('独立窗口'), 'FAIL 带复读确认记录');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { gyroMrad: [32700, 0, 0], accelJit: 1, magJit: 1 });
  const r = await testApGyro(mkConn(), mkState(t));
  eq(r.status, FAIL, `打端点 → FAIL（${r.detail}）`);
  ok(r.detail.includes('端点'), '端点结论点名端点');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelJit: 1, magJit: 1 });   // 陀螺全 0
  const r = await testApGyro(mkConn(), mkState(t));
  eq(r.status, FAIL, `整路恒 0（≥30 帧）→ FAIL（${r.detail}）`);
}
{
  const t = new ApTelemetry();
  pushRaw(t, 10, { accelJit: 1, magJit: 1 });   // 帧数不足
  const r = await testApGyro(mkConn(), mkState(t));
  eq(r.status, WARN, `整路恒 0 但样本不足 → WARN（${r.detail}）`);
  ok(r.detail.includes('样本'), '样本不足写明原因');
}
{
  const r = await testApGyro(mkConn(), mkState(new ApTelemetry()));
  eq(r.status, SKIP, '没有数据流 → SKIP（不是器件故障）');
  ok(r.detail.includes('不是器件故障'), 'SKIP 文案写明不是器件故障');
}

console.log('— 加速度判据 —');
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelJit: 1, magJit: 1 });
  eq((await testApAccel(mkConn(), mkState(t))).status, PASS, '1 g → PASS');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelMg: [0, 0, 940], accelJit: 1, magJit: 1 });
  const r = await testApAccel(mkConn(), mkState(t));
  eq(r.status, WARN, `偏离 0.5~1.0 → WARN（${r.detail}）`);
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelMg: [0, 0, 1250], accelJit: 1, magJit: 1 });
  eq((await testApAccel(mkConn(), mkState(t))).status, FAIL, '偏离 >1.0 → FAIL');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelMg: [0, 0, NaN], magJit: 1 });
  eq((await testApAccel(mkConn(), mkState(t))).status, FAIL, 'nan → FAIL');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { magJit: 1 });                 // 加计完全恒定
  const r = await testApAccel(mkConn(), mkState(t));
  eq(r.status, FAIL, `整路恒定（≥30 帧）→ FAIL（${r.detail}）`);
}

console.log('— 磁力计判据（R14：量级越界不判器件） —');
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { magMgauss: [0, 0, 300], magJit: 1, accelJit: 1 });
  eq((await testApMag(mkConn(), mkState(t))).status, PASS, '0.3 G → PASS');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { magMgauss: [0, 0, 5000], magJit: 1, accelJit: 1 });
  const r = await testApMag(mkConn(), mkState(t));
  eq(r.status, PASS, '5 G（硬磁偏置）→ 仍 PASS');
  ok(r.detail.includes('不判器件'), '越界文案写明不判器件');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { magMgauss: [0, 0, 5], magJit: 1, accelJit: 1 });
  eq((await testApMag(mkConn(), mkState(t))).status, FAIL, '塌陷（0.005 G）→ FAIL');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { magMgauss: [0, 0, 13500], magJit: 1, accelJit: 1 });
  eq((await testApMag(mkConn(), mkState(t))).status, FAIL, '打端点（13.5 G）→ FAIL');
}

console.log('— 气压与温度 —');
{
  const t = new ApTelemetry();
  for (let i = 0; i < 40; i++) t.push(pressure(1013.2 + rnd() * 0.2));
  const r = await testApBaro(mkConn(), mkState(t));
  eq(r.status, PASS, `1013 hPa → PASS（${r.detail}）`);
}
{
  const t = new ApTelemetry();
  for (let i = 0; i < 40; i++) t.push(pressure(200 + rnd() * 0.2));
  eq((await testApBaro(mkConn(), mkState(t))).status, FAIL, '200 hPa（量程外）→ FAIL');
}
{
  const t = new ApTelemetry();
  for (let i = 0; i < 40; i++) t.push(pressure(1013.2));   // 完全恒定
  eq((await testApBaro(mkConn(), mkState(t))).status, FAIL, '气压 σ=0（数据不更新）→ FAIL');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelJit: 1, magJit: 1, tempCdeg: 2500 });
  eq((await testApTemp(mkConn(), mkState(t))).status, PASS, '25℃ → PASS');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelJit: 1, magJit: 1, tempCdeg: 12000 });
  eq((await testApTemp(mkConn(), mkState(t))).status, FAIL, '120℃ → FAIL');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelJit: 1, magJit: 1, tempCdeg: NaN });
  eq((await testApTemp(mkConn(), mkState(t))).status, FAIL, '温度全为 NaN → FAIL，不得被过滤成无数据 SKIP');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelJit: 1, magJit: 1, tempCdeg: Infinity });
  eq((await testApTemp(mkConn(), mkState(t))).status, FAIL, '温度全为 Infinity → FAIL');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 39, { accelJit: 1, magJit: 1, tempCdeg: 2500 });
  t.push(rawImu({ tempCdeg: NaN }));
  eq((await testApTemp(mkConn(), mkState(t))).status, FAIL, '有效温度与 NaN 混合 → FAIL，不得忽略非法帧后 PASS');
}
{
  const t = new ApTelemetry();
  for (let i = 0; i < 40; i++) {
    t.push({ id: MAV.RAW_IMU, name: 'RAW_IMU', fields: {
      xacc: 0, yacc: 0, zacc: 1000, xgyro: 0, ygyro: 0, zgyro: 0,
      xmag: 0, ymag: 0, zmag: 300,
    } });
  }
  eq((await testApTemp(mkConn(), mkState(t))).status, SKIP, '温度字段未上报 → SKIP，不误判为非法温度');
}
{
  const t = new ApTelemetry();
  for (let i = 0; i < 40; i++) t.push(pressure(1013.2, 2500));
  eq((await testApTemp(mkConn(), mkState(t))).status, PASS, '只有气压计温度源也判温度');
}

console.log('— 运动门 —');
{
  // 板子被拿起：|a| 偏离 1 g 且在抖 → 不判器件
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelMg: [0, 0, 600], accelJit: 60, magJit: 1 });
  const r = await testApAccel(mkConn(), mkState(t));
  eq(r.status, SKIP, '板子被拿起（|a| 偏离且在抖）→ SKIP（不判器件）');
  ok(r.detail.includes('未静止'), 'SKIP 文案写明未静止');
}
{
  // |a| 稳定地偏离 1 g → 加计标度异常，由加计项判坏（不能被运动门吞掉）
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelMg: [0, 0, 600], accelJit: 2, magJit: 1 });
  const r = await testApAccel(mkConn(), mkState(t));
  eq(r.status, FAIL, `|a| 稳定偏离 1 g → FAIL（${r.detail}）`);
  ok(r.detail.includes('读数稳定'), '结论说明读数稳定（区别于板子在动）');
}
{
  // 陀螺零偏大但板子平放：不能被运动门吞掉（零偏要判出来）
  const t = new ApTelemetry();
  pushRaw(t, 40, { gyroMrad: [100, 60, -40], gyroJit: 2, accelJit: 1, magJit: 1 });
  const r = await testApGyro(mkConn(), mkState(t));
  eq(r.status, WARN, '零偏大但板子平放 → 仍给出零偏结论（WARN）');
  ok(r.detail.includes('零偏'), '结论点名零偏');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelJit: 2, magJit: 1, gyroJit: 120 });   // 采集期间抖动大（σ≈0.07 rad/s）
  const r = await testApStillness(mkConn(), mkState(t));
  eq(r.status, WARN, '采集期间有振动 → 静止置信 WARN');
}

console.log('— 复读确认（首轮失败不复现 → 降为警告） —');
{
  // 假遥测：第一个窗口坏、第二个窗口好
  const bad = [];
  for (let i = 0; i < 40; i++) {
    bad.push({ t: Date.now(), src: 'RAW_IMU', imuInst: 0, baroInst: null, gyro: [0.3, 0, 0], accel: [0, 0, G], mag: [0, 0, 0.3], temp: 25, tempSrc: 'imu', press: null });
  }
  const good = [];
  for (let i = 0; i < 40; i++) {
    good.push({ t: Date.now(), src: 'RAW_IMU', imuInst: 0, baroInst: null, gyro: [0.001, 0, 0], accel: [0, 0, G], mag: [0, 0, 0.3], temp: 25, tempSrc: 'imu', press: null });
  }
  let call = 0;
  const stub = {
    imu: [],
    window() {
      call += 1;
      const imu = call === 1 ? bad : good;
      return { from: Date.now() - 3000, to: Date.now(), imu, gps: [], batt: [] };
    },
    async waitFor() { return true; },
    pickImuSource() { return { id: MAV.RAW_IMU, name: 'RAW_IMU', n: 40 }; },
    records(win) { return win.imu; },
    countOf(win, src) { return win.imu.filter((s) => s.src === src).length; },
    imuInstances(win) { return [...new Set(win.imu.map((s) => s.imuInst).filter((v) => v !== null && v !== undefined))].sort(); },
    baroInstances(win) { return []; },
    sourceFor(win, inst) { return 'RAW_IMU'; },
    recordsFor(win, inst, kind) { return kind === 'baro' ? [] : win.imu.filter((s) => s.imuInst === inst); },
  };
  const r = await testApGyro(mkConn(), mkState(stub));
  eq(r.status, WARN, `复读未复现 → 降为 WARN（${r.detail}）`);
  ok(r.detail.includes('复测'), '降级文案要求复测');
}

console.log('— 链路 / 固件 / 静止置信 —');
{
  const r = await testApLink(mkConn(), mkState(new ApTelemetry()));
  eq(r.status, PASS, `心跳正常 → PASS（${r.detail}）`);
}
{
  const r = await testApLink(mkConn({ heartbeat: false }), mkState(new ApTelemetry()));
  eq(r.status, WARN, '没有心跳 → WARN（链路问题，不是器件）');
  ok(r.detail.includes('不是器件'), '写明不是器件问题');
}
{
  const t = new ApTelemetry();
  t.push({ id: MAV.AUTOPILOT_VERSION, name: 'AUTOPILOT_VERSION', fields: {
    capabilities: 1, flight_sw_version: (4 << 24) | (5 << 16) | (7 << 8) | 255,
    middleware_sw_version: 0, os_sw_version: 0, board_version: 12, uid: 123456,
  } });
  const r = await testApFirmware(mkConn(), mkState(t));
  eq(r.status, PASS, `版本可读 → PASS（${r.detail}）`);
  ok(r.detail.includes('4.5.7'), '解出版本号');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelJit: 1, magJit: 1, gyroJit: 1 });
  eq((await testApStillness(mkConn(), mkState(t))).status, PASS, '静止条件满足 → PASS');
}

console.log('— GPS / 电池 / CAN / 数据流 —');
{
  const t = new ApTelemetry();
  for (let i = 0; i < 4; i++) {
    t.push({ id: MAV.GPS_RAW_INT, name: 'GPS_RAW_INT', fields: { fix_type: 3, satellites_visible: 12, lat: 1, lon: 2, alt: 100, eph: 80, epv: 90 } });
  }
  eq((await testApGps(mkConn(), mkState(t))).status, PASS, '3D 定位 + 12 星 → PASS');
}
{
  const t = new ApTelemetry();
  for (let i = 0; i < 4; i++) {
    t.push({ id: MAV.GPS_RAW_INT, name: 'GPS_RAW_INT', fields: { fix_type: 0, satellites_visible: 3 } });
  }
  eq((await testApGps(mkConn(), mkState(t))).status, WARN, '无定位 → WARN');
}
eq((await testApGps(mkConn(), mkState(new ApTelemetry()))).status, SKIP, '没有 GPS 流 → SKIP');
{
  const t = new ApTelemetry();
  t.push({ id: MAV.BATTERY_STATUS, name: 'BATTERY_STATUS', fields: { voltages: [12100, 0, 0, 0, 0, 0, 0, 0, 0, 0], current_battery: 1500, battery_remaining: 87 } });
  t.push({ id: MAV.SYS_STATUS, name: 'SYS_STATUS', fields: { voltage_battery: 12100, current_battery: 1500 } });
  const r = await testApBattery(mkConn(), mkState(t));
  eq(r.status, PASS, `12.1 V → PASS（${r.detail}）`);
}
{
  const t = new ApTelemetry();
  t.push({ id: MAV.BATTERY_STATUS, name: 'BATTERY_STATUS', fields: { voltages: [3700, 0, 0, 0, 0, 0, 0, 0, 0, 0], current_battery: 100, battery_remaining: 50 } });
  const r = await testApBattery(mkConn(), mkState(t));
  eq(r.status, PASS, `单体 3.7 V → PASS（${r.detail}）`);
}
eq((await testApBattery(mkConn(), mkState(new ApTelemetry()))).status, SKIP, '无电压 → SKIP');
{
  const t = new ApTelemetry();
  t.push({ id: MAV.BATTERY_STATUS, name: 'BATTERY_STATUS', fields: {
    voltages: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], current_battery: 1500, battery_remaining: 87,
  } });
  eq((await testApBattery(mkConn(), mkState(t))).status, SKIP, '只有电流/剩余电量、没有电压 → SKIP，不得 PASS');
}
{
  const t = new ApTelemetry();
  t.push({ id: MAV.BATTERY_STATUS, name: 'BATTERY_STATUS', fields: {
    voltages: [12100, 0, 0, 0, 0, 0, 0, 0, 0, 0], current_battery: 1500, battery_remaining: 87,
  } });
  t.batt[0].t = Date.now() - 10000;
  eq((await testApBattery(mkConn(), mkState(t))).status, WARN, '电池电压数据陈旧 → WARN，不得使用旧帧 PASS');
}
{
  const t = new ApTelemetry();
  t.push({ id: MAV.BATTERY_STATUS, name: 'BATTERY_STATUS', fields: {
    voltages: [NaN, 0, 0, 0, 0, 0, 0, 0, 0, 0], current_battery: 100, battery_remaining: 50,
  } });
  eq((await testApBattery(mkConn(), mkState(t))).status, FAIL, '电池单体电压 NaN → FAIL');
}
{
  const t = new ApTelemetry();
  t.push({ id: MAV.SYS_STATUS, name: 'SYS_STATUS', fields: { voltage_battery: 12100 } });
  eq((await testApBattery(mkConn(), mkState(t))).status, PASS, '只有新鲜 SYS_STATUS 总压也可作为电压证据 PASS');
}
eq((await testApCan(mkConn(), mkState(new ApTelemetry()))).status, SKIP, '没有 CAN_FRAME → SKIP（MAVLink 下不可判）');
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelJit: 1, magJit: 1 });
  const r = await testApImuRate(mkConn(), mkState(t));
  eq(r.status, WARN, `数据流速率低 → WARN（${r.detail}）`);
  ok(r.detail.includes('不是器件'), '速率问题写明不是器件判据');
}

console.log('— 参数区（只读） —');
{
  const t = new ApTelemetry();
  const conn = mkConn({
    onParamList: () => {
      for (let i = 0; i < 6; i++) {
        t.push({ id: MAV.PARAM_VALUE, name: 'PARAM_VALUE', fields: { param_id: `P${i}`.padEnd(16, '\0'), param_value: 1.5, param_type: 9, param_count: 6, param_index: i } });
      }
    },
  });
  const r = await testApParams(conn, mkState(t));
  eq(r.status, PASS, `读到参数 → PASS（${r.detail}）`);
}
{
  const t = new ApTelemetry();
  const conn = mkConn({
    onParamList: () => {
      t.push({ id: MAV.PARAM_VALUE, name: 'PARAM_VALUE', fields: { param_id: 'BAD', param_value: NaN, param_type: 9, param_count: 1 } });
    },
  });
  eq((await testApParamRange(conn, mkState(t))).status, FAIL, '参数值非有限 → FAIL');
}
{
  const t = new ApTelemetry();
  eq((await testApParams(mkConn(), mkState(t))).status, WARN, '一个参数都读不到 → WARN（链路/超时未知，不判硬件故障）');
}
{
  const t = new ApTelemetry();
  const conn = mkConn({
    onParamList: () => {
      t.push({ id: MAV.PARAM_VALUE, name: 'PARAM_VALUE', fields: { param_id: 'INS_GYR_ID'.padEnd(16, '\0'), param_value: 9, param_type: 9, param_count: 1 } });
    },
  });
  const r = await testApKeyParams(conn, mkState(t));
  eq(r.status, FAIL, `关键参数越界 → FAIL（${r.detail}）`);
}
{
  const t = new ApTelemetry();
  const conn = mkConn({
    onParamList: () => {
      t.push({ id: MAV.PARAM_VALUE, name: 'PARAM_VALUE', fields: { param_id: 'INS_LOG_BAT_MASK'.padEnd(16, '\0'), param_value: 0, param_type: 9, param_count: 1 } });
    },
  });
  const r = await testApKeyParams(conn, mkState(t));
  eq(r.status, WARN, `关键参数缺失 → WARN（${r.detail}）`);
  ok(r.detail.includes('不判器件'), '缺失写明属版本差异，不判器件');
}
{
  const t = new ApTelemetry();
  const conn = mkConn({
    onParamList: () => {
      t.push({ id: MAV.PARAM_VALUE, name: 'PARAM_VALUE', fields: { param_id: 'FOO'.padEnd(16, '\0'), param_value: 2e9, param_type: 9, param_count: 1 } });
    },
  });
  eq((await testApParamRange(conn, mkState(t))).status, WARN, '参数值极端 → WARN');
}

console.log('— 传感器位自检（位运算） —');
{
  const t = new ApTelemetry();
  t.push({ id: MAV.SYS_STATUS, name: 'SYS_STATUS', fields: {
    onboard_control_sensors_present: 0x0f, onboard_control_sensors_enabled: 0x0f,
    onboard_control_sensors_health: 0x0b, voltage_battery: 0,
  } });
  const r = await testApSensorBits(mkConn(), mkState(t));
  eq(r.status, FAIL, `已启用但不健康 → FAIL（${r.detail}）`);
  ok(r.detail.includes('ABSOLUTE_PRESSURE'), '点名不健康的传感器');
}
{
  const t = new ApTelemetry();
  t.push({ id: MAV.SYS_STATUS, name: 'SYS_STATUS', fields: {
    onboard_control_sensors_present: 0x0f, onboard_control_sensors_enabled: 0x0f,
    onboard_control_sensors_health: 0x00, voltage_battery: 0,
  } });
  const r = await testApSensorBits(mkConn(), mkState(t));
  eq(r.status, WARN, `health 全 0 → WARN 未验证（${r.detail}）`);
  ok(r.detail.includes('未上报健康位'), '写明固件未上报健康位');
}
{
  const t = new ApTelemetry();
  t.push({ id: MAV.SYS_STATUS, name: 'SYS_STATUS', fields: {
    onboard_control_sensors_present: 0x0f, onboard_control_sensors_enabled: 0x0f,
    onboard_control_sensors_health: 0x0f, voltage_battery: 0,
  } });
  eq((await testApSensorBits(mkConn(), mkState(t))).status, PASS, '全部健康 → PASS');
}

console.log('— 阈值与基线（只收紧不放松） —');
{
  const th = resolveThresholds();
  eq(th.gyroBiasFail.value, TH.gyroBiasFail.v, '没有基线时阈值 = 规格值');
  eq(th.gyroBiasFail.basis, 'spec', '阈值带来源类别');
  ok(String(th.gyroBiasFail.source).length > 10, '阈值带推导说明');
  const loose = resolveThresholds({ gyroBias: { mean: 0.4, std: 0.2, n: 20 } });
  eq(loose.gyroBiasSuspect.value, TH.gyroBiasSuspect.v, '基线比规格宽松时不放松判据');
  const tight = resolveThresholds({ gyroBias: { mean: 0.01, std: 0.002, n: 20 } });
  ok(tight.gyroBiasSuspect.value < TH.gyroBiasSuspect.v, '基线更严时收紧可疑线');
  ok(tight.gyroBiasFail.value === TH.gyroBiasFail.v, '基线只收紧可疑线，不动判坏线');
}
{
  eq(AP_JUDGE_VERSION, 'R17', '判据版本是 R17');
}

console.log('— 项目清单 —');
{
  const groups = buildApGroups({ gyro: 1, accel: 1, mag: 1, baro: 1, gps: 1, battery: 1 });
  eq(groups.map((g) => g.id), ['boot', 'gyro', 'accel', 'mag', 'baro', 'gps', 'battery', 'storage', 'hardware', 'can'], '分组顺序与 PX4 一致');
  const ids = groups.flatMap((g) => g.items.map((i) => i.id));
  ok(ids.includes('ap:gyro') && ids.includes('ap:accel') && ids.includes('ap:mag'), 'AP 项目用 ap: 前缀');
  ok(!ids.some((id) => /^(gyro|accel|mag|baro|gps|battery):/.test(id)), 'AP 项目不与 PX4 的 uorb 判据混用');
  const px4Only = groups.flatMap((g) => g.items).filter((i) => i.skip);
  ok(px4Only.length >= 2, `PX4 专属项标为跳过（${px4Only.length} 项）`);
  ok(px4Only.every((i) => String(i.skip).includes('NSH')), '跳过原因写明 NSH 不可用');
}
{
  // AP 不上报实例数 → GPS/电池恒定列出（清单可复现）
  const ids = buildApGroups({}).flatMap((g) => g.items.map((i) => i.id));
  ok(ids.includes('ap:gps'), 'GPS 项恒定列出');
  ok(ids.includes('ap:battery'), '电池项恒定列出');
}
{
  const ap = buildGroups({ gyro: 1, accel: 1, mag: 1, baro: 1, gps: 0, battery: 0 }, { firmware: 'ardupilot' });
  ok(ap.some((g) => g.items.some((i) => i.id === 'ap:gyro')), 'registry 按固件派发到 ArduPilot 清单');
  const px4 = buildGroups({ gyro: 3, accel: 3, mag: 3, baro: 2 }, { firmware: 'px4' });
  ok(px4.some((g) => g.items.some((i) => i.id === 'gyro:0')), 'PX4 仍走原来的清单');
  const generic = buildGroups({}, { firmware: 'generic' });
  ok(generic.some((g) => g.items.some((i) => i.id === 'ap:gyro')), '自定义固件（无 shell）也走 MAVLink 清单');
}
{
  const plan = buildPlan({ gyro: 1, accel: 1, mag: 1, baro: 1, gps: 1, battery: 1 }, { firmware: 'ardupilot' });
  eq(plan.items.length, 19, `ArduPilot 计划共 19 项（实际 ${plan.items.length}）`);
  ok(plan.items.every((i) => i.groupId && i.groupLabel), '每项都带分组信息');
}

console.log('— 动态通道守卫 —');
{
  const t = new ApTelemetry();
  let threw = false;
  try { assertCaptureChannel({ firmwareType: 'ardupilot', apTelemetry: t }); } catch (_) { threw = true; }
  ok(!threw, 'ArduPilot 有遥测通道 → 采集守卫放行');
  threw = false;
  try { assertCaptureChannel({ firmwareType: 'ardupilot' }); } catch (_) { threw = true; }
  ok(threw, 'ArduPilot 缺遥测通道 → 守卫拦下并说明');
  threw = false;
  try { assertNshShell({ firmwareType: 'ardupilot' }); } catch (_) { threw = true; }
  ok(threw, 'ArduPilot 跑 NSH-only 项 → 拦下');
  threw = false;
  try { assertNshShell({ firmwareType: 'px4' }); } catch (_) { threw = true; }
  ok(!threw, 'PX4 跑 NSH-only 项 → 放行');
}

console.log('— 动态采集走 MAVLink —');
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelJit: 1, magJit: 1, gyroJit: 1 });
  const snap = apSampleTopic(t, 'sensor_accel');
  ok(!!snap && !!snap[0], '加计快照可取');
  near(Math.abs(snap[0].z), G, 0.2, '快照加计值与 1 g 一致');
  ok(typeof snap[0].age === 'number', '快照带新鲜度');
  eq(apSampleTopic(t, 'input_rc'), null, 'MAVLink 下没有 input_rc 快照（RC 走 RC_CHANNELS）');
}

console.log(`\nardupilot: ${pass} 项断言通过，${fail} 项失败`);
if (fail) process.exit(1);
