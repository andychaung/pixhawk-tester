'use strict';

// P0 缺陷专用回归测试（计划 14.4 七条）——每个 P0 一条命名断言，任何整改不得使其退化。
//   1 预期 3 颗陀螺、实际只发布 2 颗 → 缺失项必须被发现（P0-01）
//   2 实例编号 #0、#2 → 不能错误重排（P0-02）
//   3 磁力计完整 360° → 不能因首尾相似而失败（P0-03）
//   4 磁力计只旋转 90° → 不能冒充完整 360°（P0-03）
//   5 六面加速度某面 WARN → 不能升级成 FAIL（P0-04）
//   6 陀螺噪声异常 → 不能在运动门控中被跳过（P0-05）
//   7 单个 CAN 端口活动 → 不能判双向回环通过（P0-06）

import { buildPlan } from '../app/core/registry.js';
import { FW } from '../app/core/fwdetect.js';
import { PROFILES } from '../app/core/hardware-profile.js';
import { buildExpectedInventory, diffInventory } from '../app/core/device-inventory.js';
import { alignInstances } from '../app/core/device-identity.js';
import { magRotationVerdict, evaluateSixFace, sixFaceResult, SIX_FACES } from '../app/core/dynamic.js';
import { judgeCanDelta, verdictCan } from '../app/core/can.js';
import { ApTelemetry, testApGyro } from '../app/core/ardupilot.js';
import { MAV } from '../app/core/mavlink.js';
import { PASS, WARN, FAIL, SKIP } from '../app/core/sensors.js';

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

const PROFILE_ID = 'zettatree-v6x';
const fullInstances = { gyro: [0, 1, 2], accel: [0, 1, 2], mag: [0, 1, 2], baro: [0, 1], gps: [0, 1], battery: [0] };

console.log('— P0-01：预期 3 颗陀螺、实际只发布 2 颗 → 缺失项必须被发现 —');
{
  const topo = { profileId: PROFILE_ID, instances: { ...fullInstances, gyro: [0, 1] } };
  const plan = buildPlan(topo, { firmware: FW.PX4 });
  const g2 = plan.items.find((it) => it.id === 'gyro:2');
  ok(!!g2, 'P0-01：未发布的预期槽位 gyro#3 仍生成检测项（不按发布者数量生成）');
  ok(g2?.required === true, 'P0-01：缺失的预期槽位是必需项（缺失不得 PASS）');
  const diff = diffInventory(buildExpectedInventory(PROFILES[PROFILE_ID]), topo.instances);
  ok(diff.missing.some((m) => m.type === 'gyro' && m.instance === 2),
    'P0-01：预期/实际比对发现 gyro#3 缺失（计划开跑前如实告知）');
}

console.log('— P0-02：实例编号 #0、#2 → 不能错误重排 —');
{
  const topo = { profileId: PROFILE_ID, instances: { ...fullInstances, gyro: [0, 2] } };
  const plan = buildPlan(topo, { firmware: FW.PX4 });
  const g2 = plan.items.find((it) => it.id === 'gyro:2');
  ok(!!g2 && g2.instance === 2, 'P0-02：#2 槽位检测项保持真实编号 instance=2');
  ok(g2 && g2.label.includes('#3'), `P0-02：标签按真实编号显示 IMU #3（不压缩重排），实际「${g2?.label}」`);
  const align = alignInstances([0, 1, 2], [0, 2]);
  const p2 = align.pairs.find((p) => p.slot === 2);
  const p1 = align.pairs.find((p) => p.slot === 1);
  ok(p2?.found === true && p1?.found === false, 'P0-02：实例对齐按真实槽位匹配（#1 缺失如实报缺，不挪位顶替）');
}

// 磁力计旋转轨迹：水平绕 z，heading 0 → lastDeg
function trajectory(lastDeg, { n = 40, amp = 0.3, z = 0.15 } = {}) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const h = (lastDeg * i / (n - 1)) * Math.PI / 180;
    out.push({ x: amp * Math.cos(h), y: amp * Math.sin(h), z });
  }
  return out;
}

console.log('— P0-03：磁力计 360° 覆盖判据 —');
{
  const full = magRotationVerdict(trajectory(358.8));   // 转满一周，首尾夹角 ≈1°
  eq(full.status, PASS, 'P0-03：完整 360°（首尾相似）不得判失败');
  ok(full.data.totalYaw >= 300, `P0-03：累计转角度量覆盖（${full.data.totalYaw}°）`);
  const quarter = magRotationVerdict(trajectory(90));    // 只转 90°，首尾夹角 90°
  ok(quarter.status !== PASS, `P0-03：只转 90° 不得冒充完整 360°（实际 ${quarter.status}）`);
  ok(String(quarter.detail).includes('未转满'), 'P0-03：90° 场景点名未转满一周');
}

console.log('— P0-04：六面加速度某面 WARN → 不能升级 FAIL —');
{
  const snap = (face, val) => {
    const s = { x: 0, y: 0, z: 0 };
    s[face.expectAxis] = face.expectSign * val;
    return s;
  };
  const caps = SIX_FACES.map((f, i) => sixFaceResult(f, snap(f, i === 2 ? 8.0 : 9.81)));
  eq(caps[2].status, WARN, 'P0-04：第 3 面单面为 WARN（模长 8.0 越界）');
  const r = evaluateSixFace(caps);
  eq(r.status, WARN, 'P0-04：单面 WARN 不得升级为整体 FAIL');
  ok(String(r.detail).includes('不升级'), 'P0-04：结论写明不升级');
}

console.log('— P0-05：陀螺噪声异常不能被运动门控跳过 —');
{
  // 缺陷场景：陀螺 σ≈0.069 rad/s（噪声）、加计静止——旧版被"板子未静止"吞掉（SKIP）
  let seed = 24680;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed / 0x7fffffff) * 2 - 1; };
  const j = (v, amp) => (amp ? v + Math.round(rnd() * amp) : v);
  const t = new ApTelemetry();
  for (let i = 0; i < 40; i++) {
    t.push({
      id: MAV.RAW_IMU, name: 'RAW_IMU',
      fields: {
        xacc: j(0, 1), yacc: j(0, 1), zacc: j(1000, 1),
        xgyro: j(0, 120), ygyro: j(0, 120), zgyro: j(0, 120),
        xmag: j(0, 1), ymag: j(0, 1), zmag: j(300, 1),
        temperature: 2500,
      },
    });
  }
  const now = Date.now();
  const conn = {
    heartbeatInfo: { autopilot: 3, sysid: 1, compid: 1, type: 2 },
    heartbeats: [now - 1000, now], lastHeartbeat: now, link: { baudRate: 57600 },
    async requestParamList() {}, async requestMessage() { return null; }, async sendCommandLong() { return null; },
  };
  const state = { apTelemetry: t, apTimeout: 5, apRecheckTimeoutMs: 60, apParamTimeout: 300 };
  const r = await testApGyro(conn, state);
  ok(r.status !== SKIP, `P0-05：噪声大的陀螺不得被运动门控跳过（实际 ${r.status}）`);
  ok([WARN, FAIL].includes(r.status), `P0-05：板子平放时噪声必须给出结论（实际 ${r.status}）`);
  ok(String(r.detail).includes('噪声'), 'P0-05：结论点名噪声');
}

console.log('— P0-06：单个 CAN 端口活动 → 不能判双向回环通过 —');
{
  const c0 = { '1': [0, 0, 0], '2': [0, 0, 0] };
  const oneWay = verdictCan(judgeCanDelta(c0, { '1': [0, 10, 0], '2': [10, 0, 0] }));
  eq(oneWay.status, FAIL, 'P0-06：仅单向可达判 FAIL（单发一收不得冒充双向）');
  ok(String(oneWay.detail).includes('单向环通') || String(oneWay.detail).includes('部分方向'),
    'P0-06：结论点名方向矩阵缺口');
  const both = verdictCan(judgeCanDelta(c0, { '1': [10, 10, 0], '2': [10, 10, 0] }));
  eq(both.status, PASS, 'P0-06：双向都有收发才 PASS（方向矩阵全覆盖）');
}

console.log(`\nregression(P0): 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
