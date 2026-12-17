'use strict';

// 离线自检：ArduPilot 检测整改（工程化改造计划 阶段 5）。
// P0-05：运动门控遮蔽陀螺噪声——拆分为双侧信号的交叉门控：
//   陀螺噪声判定以加计侧运动为门（陀螺 σ 本身是被测对象，不能当自己的门）；
//   加计判定以陀螺侧抖动为门；磁/气压用双侧合并门；
//   静止置信保留双侧合并门（WARN 语义不变）。

import {
  ApTelemetry, testApGyro, testApAccel, testApMag, testApStillness,
} from '../app/core/ardupilot.js';
import { motionGate } from '../app/core/ap-judge.js';
import { MAV } from '../app/core/mavlink.js';
import { PASS, WARN, FAIL, SKIP } from '../app/core/sensors.js';
import { resolveThresholds } from '../app/core/ap-thresholds.js';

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

const th = resolveThresholds();

function mkConn({ heartbeat = true } = {}) {
  const now = Date.now();
  return {
    heartbeatInfo: heartbeat ? { autopilot: 3, sysid: 1, compid: 1, type: 2 } : null,
    heartbeats: heartbeat ? [now - 1000, now] : [],
    lastHeartbeat: heartbeat ? now : 0,
    link: { baudRate: 57600 },
    async requestParamList() {},
    async requestMessage() { return null; },
    async sendCommandLong() { return null; },
  };
}

function mkState(t, extra = {}) {
  return { apTelemetry: t, apTimeout: 5, apRecheckTimeoutMs: 60, apParamTimeout: 300, ...extra };
}

let seed = 24680;
function rnd() {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return (seed / 0x7fffffff) * 2 - 1;
}
function j(v, amp) { return amp ? v + Math.round(rnd() * amp) : v; }

function rawImu({
  accelMg = [0, 0, 1000], gyroMrad = [0, 0, 0], magMgauss = [0, 0, 300],
  tempCdeg = 2500, accelJit = 0, magJit = 0, gyroJit = 0,
} = {}) {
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
function pushRaw(t, n, opts = {}) {
  for (let i = 0; i < n; i++) t.push(rawImu(opts));
}

// 直接构造记录（motionGate 单元用）
function recs(n, { gyroAmp = 0, accel = [0, 0, 9.80665], accelAmp = 0 } = {}) {
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({
      gyro: [rnd() * gyroAmp, rnd() * gyroAmp, rnd() * gyroAmp],
      accel: [j(accel[0], accelAmp), j(accel[1], accelAmp), j(accel[2], accelAmp)],
    });
  }
  return out;
}

console.log('— P0-05：motionGate 双侧信号拆分 —');
{
  // 陀螺噪声大（σ≈0.07 rad/s）但加计稳定 → 陀螺侧不过、加计侧过
  const g = motionGate(recs(80, { gyroAmp: 0.12 }), th);
  eq(g.gyroMotion.ok, false, '噪声大 → gyroMotion 不过');
  eq(g.accelMotion.ok, true, '加计稳定 → accelMotion 过（陀螺噪声有了判定通道）');
  eq(g.ok, false, '合并门仍不过（静止置信/磁/气压照旧拦）');
  ok(g.gyroMotion.reasons.length > 0, '陀螺侧带原因');
  ok(g.accelMotion.reasons.length === 0, '加计侧无原因');
}
{
  // 陀螺静、加计被拿起（偏离 1 g 且在抖）→ 加计侧不过、陀螺侧过
  const g = motionGate(recs(80, { accel: [0, 0, 8.6], accelAmp: 0.8 }), th);
  eq(g.accelMotion.ok, false, '加计偏离+抖 → accelMotion 不过');
  eq(g.gyroMotion.ok, true, '陀螺静 → gyroMotion 过');
  ok(g.accelMotion.reasons.some((r) => r.includes('拿起') || r.includes('放稳')), '加计侧原因点名板子在动');
}
{
  // 双静 → 全过（accelAmp 单位 m/s²）
  const g = motionGate(recs(80, { accelAmp: 0.2 }), th);
  eq(g.ok, true, '双侧都静 → 合并门过');
  eq(g.gyroMotion.ok, true, '双侧都静 → gyroMotion 过');
  eq(g.accelMotion.ok, true, '双侧都静 → accelMotion 过');
}

console.log('— P0-05：噪声大的陀螺必须判出来（缺陷场景回归） —');
{
  // 陀螺 σ≈0.069 rad/s（≥可疑线 0.05）、加计稳定：
  // 旧版：陀螺 σ 触发运动门 → SKIP → 噪声永不判；
  // 新版：加计侧门放行 → 噪声判据给出 WARN。
  const t = new ApTelemetry();
  pushRaw(t, 40, { gyroJit: 120, accelJit: 1, magJit: 1 });
  const r = await testApGyro(mkConn(), mkState(t));
  ok(r.status !== SKIP, `噪声大的陀螺不得被运动门吞掉（实际 ${r.status}）`);
  eq(r.status, WARN, '板子平放、陀螺噪声可疑 → WARN');
  ok(String(r.detail).includes('噪声'), '结论点名噪声');
}
{
  // σ≈0.29 rad/s（≥判坏线 0.15）→ FAIL（两窗口均超差，复读确认）
  const t = new ApTelemetry();
  pushRaw(t, 40, { gyroJit: 500, accelJit: 1, magJit: 1 });
  const r = await testApGyro(mkConn(), mkState(t));
  eq(r.status, FAIL, '板子平放、陀螺噪声超判坏线 → FAIL');
  ok(String(r.detail).includes('噪声'), 'FAIL 结论点名噪声');
}

console.log('— P0-05：交叉门控（被测信号的对侧当门） —');
{
  // 加计在动（偏离+抖）→ 陀螺判定不能用这份数据
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelMg: [0, 0, 900], accelJit: 80, magJit: 1 });
  const r = await testApGyro(mkConn(), mkState(t));
  eq(r.status, SKIP, '加计侧显示板子在动 → 陀螺判定 SKIP');
  ok(String(r.detail).includes('加计侧运动证据'), 'SKIP 点名加计侧证据');
}
{
  // 陀螺在抖 → 加计判定走合并门仍被拦（陀螺侧抖动属运动证据）
  const t = new ApTelemetry();
  pushRaw(t, 40, { gyroJit: 120, accelJit: 1, magJit: 1 });
  const r = await testApAccel(mkConn(), mkState(t));
  eq(r.status, SKIP, '陀螺侧抖动 → 加计判定 SKIP（合并门）');
  ok(String(r.detail).includes('陀螺'), 'SKIP 原因点名陀螺抖动');
}
{
  // 磁力计：双侧合并门——任一侧动都 SKIP
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelMg: [0, 0, 900], accelJit: 80, magJit: 1 });
  const r = await testApMag(mkConn(), mkState(t));
  eq(r.status, SKIP, '板子在动 → 磁力计判定 SKIP（合并门）');
  ok(String(r.detail).includes('运动证据'), 'SKIP 用合并门文案');
}

console.log('— 静止置信：双侧合并门语义不变 —');
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelJit: 2, magJit: 1, gyroJit: 120 });
  const r = await testApStillness(mkConn(), mkState(t));
  eq(r.status, WARN, '采集期间有振动 → 静止置信仍 WARN');
}
{
  const t = new ApTelemetry();
  pushRaw(t, 40, { accelJit: 1, magJit: 1, gyroJit: 1 });
  const r = await testApStillness(mkConn(), mkState(t));
  eq(r.status, PASS, '双侧都静 → 静止置信 PASS');
}

console.log(`\nap-detection: 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
