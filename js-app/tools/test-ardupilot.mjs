'use strict';

// 离线自检：ArduPilot 检测后端（MAVLink 数据源）。
// 只用构造出来的 MAVLink 消息，不连真机；验证单位换算、判据分级与项目清单。

import {
  ApTelemetry, sensorBits, detectApTopology, buildApGroups,
  testApFirmware, testApGyro, testApAccel, testApMag, testApBaro,
  testApGps, testApBattery, testApParams, testApSensorBits,
} from '../app/core/ardupilot.js';
import { buildGroups, buildPlan } from '../app/core/registry.js';
import { MAV } from '../app/core/mavlink.js';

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

const fakeConn = {
  heartbeatInfo: { autopilot: 3, sysid: 1, compid: 1 },
  async requestParamList() {},
  async requestMessage() { return null; },
};

function mkTelemetry() {
  return new ApTelemetry();
}
function mkState(t) {
  return { apTelemetry: t, apTimeout: 5 };
}

function rawImu({ accelMg = [0, 0, 1000], gyroMrad = [0, 0, 0], magMgauss = [0, 0, 300], tempCdeg = 2500 } = {}) {
  return {
    id: MAV.RAW_IMU,
    name: 'RAW_IMU',
    fields: {
      xacc: accelMg[0], yacc: accelMg[1], zacc: accelMg[2],
      xgyro: gyroMrad[0], ygyro: gyroMrad[1], zgyro: gyroMrad[2],
      xmag: magMgauss[0], ymag: magMgauss[1], zmag: magMgauss[2],
      temperature: tempCdeg,
    },
  };
}

console.log('— 单位换算 —');
{
  const t = mkTelemetry();
  t.push(rawImu());
  const s = t.imu[0];
  near(s.accel[2], 9.80665, 1e-6, 'mG → m/s²');
  near(s.gyro[2], 0, 1e-9, 'mrad/s → rad/s');
  near(s.mag[2], 0.3, 1e-9, 'mgauss → Ga');
  near(s.temp, 25, 1e-9, 'cdegC → ℃');
}
{
  const t = mkTelemetry();
  t.push({ id: MAV.SCALED_PRESSURE, name: 'SCALED_PRESSURE', fields: { press_abs: 1013.25, press_diff: 0.02, temperature: 2500 } });
  near(t.imu[0].press, 101325, 1e-6, 'hPa → Pa');
}
{
  const t = mkTelemetry();
  t.push({ id: MAV.HIGHRES_IMU, name: 'HIGHRES_IMU', fields: {
    xacc: 0, yacc: 0, zacc: 9.81, xgyro: 0, ygyro: 0, zgyro: 0.01,
    xmag: 0, ymag: 0, zmag: 0.3, abs_pressure: 1013.25, diff_pressure: 0, temperature: 25.5,
  } });
  near(t.imu[0].press, 101325, 1e-3, 'HIGHRES_IMU abs_pressure hPa → Pa');
  near(t.imu[0].temp, 25.5, 1e-9, 'HIGHRES_IMU 温度直接是 ℃');
}

console.log('— 速率统计 —');
{
  const t = mkTelemetry();
  for (let i = 0; i < 12; i++) t.push(rawImu());
  ok(t.imuRate() > 1, `IMU 速率应 >1 Hz（实测 ${t.imuRate().toFixed(1)}）`);
  ok(t.rate(MAV.GPS_RAW_INT) === 0, '没收到过的消息速率为 0');
}

console.log('— SYS_STATUS 传感器位 —');
eq(sensorBits(0x0f), ['3D_GYRO', '3D_ACCEL', '3D_MAG', 'ABSOLUTE_PRESSURE'], '位 → 名称');
{
  const t = mkTelemetry();
  t.push({ id: MAV.SYS_STATUS, name: 'SYS_STATUS', fields: {
    onboard_control_sensors_present: 0x2f, onboard_control_sensors_enabled: 0x2f,
    onboard_control_sensors_health: 0x2f, voltage_battery: 12100,
  } });
  const topo = detectApTopology(t);
  eq(topo.confirmed, true, '拓扑已确认');
  eq([topo.gyro, topo.accel, topo.mag, topo.baro, topo.gps], [1, 1, 1, 1, 1], '位 → 路数');
}
{
  const topo = detectApTopology(mkTelemetry());
  eq(topo.confirmed, false, '没有 SYS_STATUS → 未确认');
  eq(topo.gps, 0, '未确认时不猜 GPS');
}

console.log('— 陀螺判据 —');
{
  const t = mkTelemetry();
  for (let i = 0; i < 12; i++) t.push(rawImu({ gyroMrad: [10, -5, 8] }));
  const r = await testApGyro(fakeConn, mkState(t));
  eq(r.status, 'PASS', `小零偏 → PASS（${r.detail}）`);
}
{
  const t = mkTelemetry();
  for (let i = 0; i < 12; i++) t.push(rawImu({ gyroMrad: [100, 60, -40] }));
  const r = await testApGyro(fakeConn, mkState(t));
  eq(r.status, 'WARN', `可疑零偏 → WARN（${r.detail}）`);
}
{
  const t = mkTelemetry();
  for (let i = 0; i < 12; i++) t.push(rawImu({ gyroMrad: [300, 200, -150] }));
  const r = await testApGyro(fakeConn, mkState(t));
  eq(r.status, 'FAIL', `超差零偏 → FAIL（${r.detail}）`);
}
{
  const r = await testApGyro(fakeConn, mkState(mkTelemetry()));
  eq(r.status, 'SKIP', '没有数据流 → SKIP（不是器件故障）');
  ok(r.detail.includes('不是器件故障'), 'SKIP 文案写明不是器件故障');
}

console.log('— 加速度判据 —');
{
  const t = mkTelemetry();
  for (let i = 0; i < 12; i++) t.push(rawImu({ accelMg: [0, 0, 1000] }));
  eq((await testApAccel(fakeConn, mkState(t))).status, 'PASS', '1 g → PASS');
}
{
  const t = mkTelemetry();
  for (let i = 0; i < 12; i++) t.push(rawImu({ accelMg: [0, 0, 940] }));
  eq((await testApAccel(fakeConn, mkState(t))).status, 'WARN', '偏离 0.5~1.0 → WARN');
}
{
  const t = mkTelemetry();
  for (let i = 0; i < 12; i++) t.push(rawImu({ accelMg: [0, 0, 1250] }));
  eq((await testApAccel(fakeConn, mkState(t))).status, 'FAIL', '偏离 >1.0 → FAIL');
}
{
  const t = mkTelemetry();
  for (let i = 0; i < 12; i++) t.push(rawImu({ accelMg: [0, 0, NaN] }));
  eq((await testApAccel(fakeConn, mkState(t))).status, 'FAIL', 'nan → FAIL');
}

console.log('— 磁力计判据（R14：越界不判坏） —');
{
  const t = mkTelemetry();
  for (let i = 0; i < 12; i++) t.push(rawImu({ magMgauss: [0, 0, 300] }));
  eq((await testApMag(fakeConn, mkState(t))).status, 'PASS', '0.3 G → PASS');
}
{
  const t = mkTelemetry();
  for (let i = 0; i < 12; i++) t.push(rawImu({ magMgauss: [0, 0, 5000] }));
  const r = await testApMag(fakeConn, mkState(t));
  eq(r.status, 'PASS', '5 G（硬磁偏置）→ 仍 PASS');
  ok(r.detail.includes('不判器件'), '越界文案写明不判器件');
}
{
  const t = mkTelemetry();
  for (let i = 0; i < 12; i++) t.push(rawImu({ magMgauss: [0, 0, 5] }));
  eq((await testApMag(fakeConn, mkState(t))).status, 'FAIL', '塌陷（0.005 G）→ FAIL');
}
{
  const t = mkTelemetry();
  for (let i = 0; i < 12; i++) t.push(rawImu({ magMgauss: [0, 0, 13500] }));
  eq((await testApMag(fakeConn, mkState(t))).status, 'FAIL', '打端点（13.5 G）→ FAIL');
}

console.log('— 气压判据 —');
{
  const t = mkTelemetry();
  for (let i = 0; i < 6; i++) {
    t.push({ id: MAV.SCALED_PRESSURE, name: 'SCALED_PRESSURE', fields: { press_abs: 1013.2, press_diff: 0, temperature: 2500 } });
  }
  const r = await testApBaro(fakeConn, mkState(t));
  eq(r.status, 'PASS', `1013 hPa → PASS（${r.detail}）`);
}
{
  const t = mkTelemetry();
  for (let i = 0; i < 6; i++) {
    t.push({ id: MAV.SCALED_PRESSURE, name: 'SCALED_PRESSURE', fields: { press_abs: 200, press_diff: 0, temperature: 2500 } });
  }
  eq((await testApBaro(fakeConn, mkState(t))).status, 'FAIL', '200 hPa（量程外）→ FAIL');
}

console.log('— GPS / 电池 / 参数 / 传感器位 —');
{
  const t = mkTelemetry();
  for (let i = 0; i < 4; i++) {
    t.push({ id: MAV.GPS_RAW_INT, name: 'GPS_RAW_INT', fields: { fix_type: 3, satellites_visible: 12, lat: 1, lon: 2, alt: 100, eph: 80, epv: 90 } });
  }
  eq((await testApGps(fakeConn, mkState(t))).status, 'PASS', '3D 定位 + 12 星 → PASS');
}
{
  const t = mkTelemetry();
  for (let i = 0; i < 4; i++) {
    t.push({ id: MAV.GPS_RAW_INT, name: 'GPS_RAW_INT', fields: { fix_type: 0, satellites_visible: 3 } });
  }
  eq((await testApGps(fakeConn, mkState(t))).status, 'WARN', '无定位 → WARN');
}
{
  eq((await testApGps(fakeConn, mkState(mkTelemetry()))).status, 'SKIP', '没有 GPS 流 → SKIP');
}
{
  const t = mkTelemetry();
  t.push({ id: MAV.BATTERY_STATUS, name: 'BATTERY_STATUS', fields: { voltages: [12100, 0, 0, 0, 0, 0, 0, 0, 0, 0], current_battery: 1500, battery_remaining: 87 } });
  const r = await testApBattery(fakeConn, mkState(t));
  eq(r.status, 'PASS', `12.1 V → PASS（${r.detail}）`);
}
{
  eq((await testApBattery(fakeConn, mkState(mkTelemetry()))).status, 'SKIP', '无电压 → SKIP');
}
{
  const t = mkTelemetry();
  for (let i = 0; i < 6; i++) {
    t.push({ id: MAV.PARAM_VALUE, name: 'PARAM_VALUE', fields: { param_id: `P${i}`.padEnd(16, '\0'), param_value: 1.5, param_type: 9, param_count: 6 } });
  }
  const r = await testApParams(fakeConn, mkState(t));
  eq(r.status, 'PASS', `读到参数 → PASS（${r.detail}）`);
}
{
  const t = mkTelemetry();
  t.push({ id: MAV.PARAM_VALUE, name: 'PARAM_VALUE', fields: { param_id: 'BAD', param_value: NaN, param_type: 9, param_count: 1 } });
  eq((await testApParams(fakeConn, mkState(t))).status, 'FAIL', '参数值非有限 → FAIL');
}
{
  const t = mkTelemetry();
  eq((await testApParams(fakeConn, mkState(t))).status, 'FAIL', '一个参数都读不到 → FAIL');
}
{
  const t = mkTelemetry();
  t.push({ id: MAV.SYS_STATUS, name: 'SYS_STATUS', fields: {
    onboard_control_sensors_present: 0x0f, onboard_control_sensors_enabled: 0x0f,
    onboard_control_sensors_health: 0x0b, voltage_battery: 0,
  } });
  const r = await testApSensorBits(fakeConn, mkState(t));
  eq(r.status, 'FAIL', `已启用但不健康 → FAIL（${r.detail}）`);
  ok(r.detail.includes('ABSOLUTE_PRESSURE'), '点名不健康的传感器');
}
{
  const t = mkTelemetry();
  t.push({ id: MAV.SYS_STATUS, name: 'SYS_STATUS', fields: {
    onboard_control_sensors_present: 0x0f, onboard_control_sensors_enabled: 0x0f,
    onboard_control_sensors_health: 0x0f, voltage_battery: 0,
  } });
  eq((await testApSensorBits(fakeConn, mkState(t))).status, 'PASS', '全部健康 → PASS');
}

console.log('— 固件版本 —');
{
  const t = mkTelemetry();
  t.push({ id: MAV.AUTOPILOT_VERSION, name: 'AUTOPILOT_VERSION', fields: {
    capabilities: 1, flight_sw_version: (4 << 24) | (5 << 16) | (7 << 8) | 255,
    middleware_sw_version: 0, os_sw_version: 0, board_version: 12, uid: 123456,
  } });
  const r = await testApFirmware(fakeConn, mkState(t));
  eq(r.status, 'PASS', `版本可读 → PASS（${r.detail}）`);
  ok(r.detail.includes('4.5.7'), '解出版本号');
}

console.log('— 项目清单 —');
{
  const groups = buildApGroups({ gyro: 1, accel: 1, mag: 1, baro: 1, gps: 1, battery: 1 });
  eq(groups.map((g) => g.id), ['boot', 'gyro', 'accel', 'mag', 'baro', 'gps', 'battery', 'storage', 'hardware', 'can'], '分组顺序与 PX4 一致');
  const ids = groups.flatMap((g) => g.items.map((i) => i.id));
  ok(ids.includes('ap:gyro') && ids.includes('ap:accel') && ids.includes('ap:mag'), 'AP 项目用 ap: 前缀');
  ok(!ids.some((id) => /^(gyro|accel|mag|baro|gps|battery):/.test(id)), 'AP 项目不与 PX4 的 uorb 判据混用');
  const px4Only = groups.flatMap((g) => g.items).filter((i) => i.skip);
  ok(px4Only.length >= 3, `PX4 专属项标为跳过（${px4Only.length} 项）`);
  ok(px4Only.every((i) => i.skip.includes('NSH')), '跳过原因写明 NSH 不可用');
}
{
  const groups = buildApGroups({ gyro: 1, accel: 1, mag: 1, baro: 1, gps: 0, battery: 0 });
  const ids = groups.flatMap((g) => g.items.map((i) => i.id));
  ok(!ids.includes('ap:gps'), '没接 GPS 就不生成 GPS 项');
  ok(!ids.includes('ap:battery'), '没接电源模块就不生成电池项');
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
  ok(plan.items.length === 12, `ArduPilot 计划共 12 项（实际 ${plan.items.length}）`);
  ok(plan.items.every((i) => i.groupId && i.groupLabel), '每项都带分组信息');
}

console.log(`\nardupilot: ${pass} 项断言通过，${fail} 项失败`);
if (fail) process.exit(1);
