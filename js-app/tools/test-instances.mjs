'use strict';

// 离线断言：多传感器逐实例判定（差模 / 共模 / 器件自证）。
// 覆盖 PX4（uorb 实例）与 ArduPilot（MAVLink 实例 SCALED_IMU2/3、SCALED_PRESSURE2/3）两条路线。
// 用法：node tools/test-instances.mjs

import { judgeVecSensor, testBaro, clearSensorCache, PASS, FAIL, WARN } from '../app/core/sensors.js';
import { ApTelemetry, testApGyro, testApAccel, testApBaro } from '../app/core/ardupilot.js';
import { MAV } from '../app/core/mavlink.js';
import { peerRelation, relationNote, PEER_MODE } from '../app/core/instances.js';

let n = 0;
let bad = 0;
const ok = (c, m) => {
  n++;
  if (!c) { bad++; console.error('FAIL ' + m); } else console.log('ok   ' + m);
};

const G = 9.80665;

const DMESG = [
  'bmi088_accel #0 on SPI bus 3',
  'bmi088_gyro #0 on SPI bus 3',
  'icm42688p #1 on SPI bus 2',
  'icm42670p #2 on SPI bus 1',
  'bmm150 #0 on I2C bus 4 address 0x10',
  'bmp388 #0 on I2C bus 4 address 0x77',
  'bmp388 #1 on I2C bus 2',
].join('\n');

function gyroBlock(inst, x = 0.0012, y = -0.0008, z = 0.0021) {
  return `Instance ${inst}:
timestamp: 123456789 (0.01 seconds ago)
x: ${x}
y: ${y}
z: ${z}
temperature: 31.5
device_id: ${1000 + inst} (Type: 0x66, SPI:3)
error_count: 0
clip_counter: [0, 0, 0]
samples: 8
`;
}

function accelBlock(inst, z = 9.79) {
  return `Instance ${inst}:
timestamp: 123456789 (0.01 seconds ago)
x: 0.02
y: -0.03
z: ${z}
temperature: 31.5
device_id: ${1100 + inst} (Type: 0x6a, SPI:3)
error_count: 0
clip_counter: [0, 0, 0]
samples: 8
`;
}

function baroBlock(inst, pressure = 100850.0) {
  return `Instance ${inst}:
timestamp: 123456789 (0.02 seconds ago)
pressure: ${pressure}
temperature: 30.2
device_id: ${3000 + inst} (Type: 0x68, I2C:4 (0x77))
error_count: 0
`;
}

function makeConn(dmesg, listeners) {
  const calls = new Map();
  return {
    getDmesg: async () => dmesg,
    sendNshCommand: async (cmd) => {
      const m = /^listener (\\w+)$/.exec(cmd);
      if (!m || !listeners[m[1]]) return '';
      const count = calls.get(m[1]) || 0;
      calls.set(m[1], count + 1);
      // 模拟健康传感器流：每次独立 listener 快照的样本时间戳前进。
      return listeners[m[1]].replace(/timestamp: (\\d+)/g,
        (_all, value) => `timestamp: ${Number(value) + count * 100000}`);
    },
  };
}

function makeState(rates) {
  const s = { hwVersion: '0x003', imuGyroRateMax: 400, uorbTop: rates };
  clearSensorCache(s);
  return s;
}

// ---------------------------------------------------------------------
console.log('— 互证框架 —');
{
  eq(peerRelation({ ok: false }, [{ ok: true }, { ok: true }]).mode, PEER_MODE.OUTLIER, '只有本路偏离 → 差模');
  eq(peerRelation({ ok: false }, [{ ok: false }, { ok: false }]).mode, PEER_MODE.COMMON, '全部同向偏离 → 共模');
  eq(peerRelation({ ok: false }, [{ ok: false }, { ok: true }]).mode, PEER_MODE.MIXED, '部分偏离 → 混合');
  eq(peerRelation({ ok: true }, [{ ok: false }]).mode, PEER_MODE.PEERS_BAD, '本路正常但同板其它异常');
  eq(peerRelation({ ok: true }, []).mode, PEER_MODE.SINGLE, '只有一路 → 无对照');
  ok(relationNote(PEER_MODE.OUTLIER, { selfLabel: '本路(#1)' }).includes('指向本器件'), '差模结论指向本器件');
  ok(relationNote(PEER_MODE.COMMON, { selfLabel: '本路(#1)' }).includes('不判器件'), '共模结论不判器件');
}

// ---------------------------------------------------------------------
console.log('— PX4：陀螺差模 vs 共模 —');
{
  // 三路同时零偏超差 → 共模 → 不判器件
  const conn = makeConn(DMESG, {
    sensor_gyro: gyroBlock(0, 0.3, 0.1, 0.2) + gyroBlock(1, 0.3, 0.1, 0.2) + gyroBlock(2, 0.3, 0.1, 0.2),
  });
  const st = makeState({ sensor_gyro: { 0: 400, 1: 400, 2: 400 } });
  const r = await judgeVecSensor(conn, st, '陀螺 #1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  ok(r.status === WARN, `三路同时零偏超差 → 不判器件（实际 ${r.status}）`);
  ok(r.detail.includes('共模'), '结论写明共模');
  ok(r.evidence && r.evidence.peerMode === PEER_MODE.COMMON, '证据里带共模归因');
}
{
  // 只有本路零偏超差 → 差模 → 判这一颗
  const conn = makeConn(DMESG, {
    sensor_gyro: gyroBlock(0, 0.3, 0.1, 0.2) + gyroBlock(1) + gyroBlock(2),
  });
  const st = makeState({ sensor_gyro: { 0: 400, 1: 400, 2: 400 } });
  const r = await judgeVecSensor(conn, st, '陀螺 #1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  ok(r.status === FAIL, `只有本路零偏超差 → 判本器件（实际 ${r.status}）`);
  ok(r.detail.includes('差模'), '结论写明差模');
  ok(r.evidence.peerMode === PEER_MODE.OUTLIER, '证据里带差模归因');
  const p = await judgeVecSensor(conn, st, '陀螺 #2', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 1);
  ok(p.status === PASS, '同板正常的那一路不受牵连');
}
{
  // 器件自证（打端点）即使同板全一样也照判坏
  const conn = makeConn(DMESG, {
    sensor_gyro: gyroBlock(0, 40.0, 0.1, 0.2) + gyroBlock(1, 40.0, 0.1, 0.2) + gyroBlock(2, 40.0, 0.1, 0.2),
  });
  const st = makeState({ sensor_gyro: { 0: 400, 1: 400, 2: 400 } });
  const r = await judgeVecSensor(conn, st, '陀螺 #1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  ok(r.status === FAIL, `打端点（器件自证）→ 仍判坏（实际 ${r.status}）`);
}

// ---------------------------------------------------------------------
console.log('— PX4：加计差模 vs 共模 —');
{
  const conn = makeConn(DMESG, {
    sensor_accel: accelBlock(0, 12.5) + accelBlock(1, 12.5) + accelBlock(2, 12.5),
  });
  const st = makeState({ sensor_accel: { 0: 200, 1: 400, 2: 400 } });
  const r = await judgeVecSensor(conn, st, '加计 #1', 'sensor_accel', 'a', 'm/s²', 'accel', 0);
  ok(r.status === WARN, `三路模长同时超差 → 不判器件（实际 ${r.status}）`);
  ok(r.detail.includes('共模'), '结论写明共模');
}
{
  const conn = makeConn(DMESG, {
    sensor_accel: accelBlock(0, 12.5) + accelBlock(1) + accelBlock(2),
  });
  const st = makeState({ sensor_accel: { 0: 200, 1: 400, 2: 400 } });
  const r = await judgeVecSensor(conn, st, '加计 #1', 'sensor_accel', 'a', 'm/s²', 'accel', 0);
  ok(r.status === FAIL, `只有本路模长超差 → 判本器件（实际 ${r.status}）`);
  ok(r.detail.includes('差模'), '结论写明差模');
}

// ---------------------------------------------------------------------
console.log('— PX4：多路气压互证 —');
{
  const conn = makeConn(DMESG, {
    sensor_baro: baroBlock(0, 100850.0) + baroBlock(1, 101900.0),
  });
  const st = makeState({ sensor_baro: { 0: 50, 1: 23 } });
  const r1 = await testBaro(conn, st, 1);
  ok(r1.status === FAIL, `两路气压差 1050 Pa → 偏离路判坏（实际 ${r1.status}）`);
  ok(r1.detail.includes('差模'), '结论写明差模');
  const r0 = await testBaro(conn, st, 0);
  ok(r0.status === PASS, '参考路不判坏');
  ok(r0.evidence.peerMode === PEER_MODE.PEERS_BAD, '参考路证据标出同板另一路异常');
}
{
  const conn = makeConn(DMESG, {
    sensor_baro: baroBlock(0, 100850.0) + baroBlock(1, 100860.0),
  });
  const st = makeState({ sensor_baro: { 0: 50, 1: 23 } });
  const r1 = await testBaro(conn, st, 1);
  ok(r1.status === PASS, `两路气压差 10 Pa → 两路都通过（实际 ${r1.status}）`);
}

// ---------------------------------------------------------------------
console.log('— ArduPilot：多实例 IMU / 气压 —');
{
  const t = new ApTelemetry();
  for (let i = 0; i < 40; i++) {
    t.push({ id: MAV.RAW_IMU, fields: { xacc: 0, yacc: 0, zacc: 1000, xgyro: 10, ygyro: 0, zgyro: 0, xmag: 0, ymag: 0, zmag: 300, temperature: 2500 } });
  }
  const r = await testApGyro(mkApConn(), mkApState(t));
  ok(r.status === PASS, `单实例陀螺正常 → PASS（实际 ${r.status}）`);
  ok(r.detail.includes('无同板对照'), '写明同板只有一路');
  ok(r.evidence.instances.length === 1, '证据里有一路实例');
}
{
  // 两个 IMU 实例：外接 IMU 零偏超差 → 差模 → 判外接那一颗
  const t = new ApTelemetry();
  for (let i = 0; i < 40; i++) {
    t.push({ id: MAV.RAW_IMU, fields: { xacc: 0, yacc: 0, zacc: 1000, xgyro: 10, ygyro: 0, zgyro: 0, xmag: 0, ymag: 0, zmag: 300, temperature: 2500 } });
    t.push({ id: MAV.SCALED_IMU2, fields: { xacc: 0, yacc: 0, zacc: 1000, xgyro: 300, ygyro: 200, zgyro: -150, xmag: 0, ymag: 0, zmag: 300, temperature: 2500 } });
  }
  const r = await testApGyro(mkApConn(), mkApState(t));
  ok(r.evidence.instances.length === 2, `两个 IMU 实例分别判定（实际 ${r.evidence.instances.length}）`);
  ok(r.status === FAIL, `外接 IMU 零偏超差 → 判坏（实际 ${r.status}）`);
  const rows = r.evidence.instances;
  ok(rows[0].status === PASS && rows[1].status === FAIL, '内置实例正常、外接实例判坏');
  ok(rows[1].peerMode === PEER_MODE.OUTLIER, '外接实例标为差模');
  ok(rows[0].peerMode === PEER_MODE.PEERS_BAD, '内置实例标出同板另一路异常');
}
{
  // 两个 IMU 实例同时零偏超差 → 共模 → 不判器件
  const t = new ApTelemetry();
  for (let i = 0; i < 40; i++) {
    t.push({ id: MAV.RAW_IMU, fields: { xacc: 0, yacc: 0, zacc: 1000, xgyro: 300, ygyro: 200, zgyro: -150, xmag: 0, ymag: 0, zmag: 300, temperature: 2500 } });
    t.push({ id: MAV.SCALED_IMU2, fields: { xacc: 0, yacc: 0, zacc: 1000, xgyro: 300, ygyro: 200, zgyro: -150, xmag: 0, ymag: 0, zmag: 300, temperature: 2500 } });
  }
  const r = await testApGyro(mkApConn(), mkApState(t));
  ok(r.status !== FAIL, `两实例同时超差 → 不判器件（实际 ${r.status}）`);
  ok(r.evidence.instances.every((x) => x.peerMode === PEER_MODE.COMMON), '两路都标为共模');
}
{
  // 两路气压差 1000 Pa → 偏离路判坏
  const t = new ApTelemetry();
  for (let i = 0; i < 40; i++) {
    t.push({ id: MAV.SCALED_PRESSURE, fields: { press_abs: 1013.2 + (i % 3) * 0.05, temperature: 2500 } });
    t.push({ id: MAV.SCALED_PRESSURE2, fields: { press_abs: 1025.2 + (i % 3) * 0.05, temperature: 2500 } });
  }
  const r = await testApBaro(mkApConn(), mkApState(t));
  ok(r.evidence.instances.length === 2, `两个气压实例分别判定（实际 ${r.evidence.instances.length}）`);
  const rows = r.evidence.instances;
  ok(rows[0].status === FAIL || rows[1].status === FAIL, '气压互差超限 → 至少一路判坏');
  ok(r.status === FAIL, `气压互差 1000 Pa → 判坏（实际 ${r.status}）`);
}

function mkApConn() {
  const now = Date.now();
  return {
    heartbeatInfo: { autopilot: 3, sysid: 1, compid: 1, type: 2 },
    heartbeats: [now - 1000, now],
    lastHeartbeat: now,
    link: { baudRate: 57600 },
    async requestParamList() {},
    async requestMessage() { return null; },
    async sendCommandLong() { return null; },
  };
}

function mkApState(t) {
  return { apTelemetry: t, apTimeout: 5, apRecheckTimeoutMs: 60, apParamTimeout: 300 };
}

function eq(a, b, m) {
  ok(JSON.stringify(a) === JSON.stringify(b), `${m}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`);
}

console.log(`${n} assertions, ${bad} failed`);
if (bad) process.exit(1);
