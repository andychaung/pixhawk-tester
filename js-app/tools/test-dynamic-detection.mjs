'use strict';

// 离线自检：动态检测整改（工程化改造计划 阶段 6）。
// P0-03：磁力计 360° 首尾夹角不能度量覆盖——转满一周首尾平行（旧版判 FAIL/WARN），
//         只转 30° 夹角就有 30°（旧版判 PASS）→ 改用累计航向转角（≥300° 覆盖）。
// P0-04：六面加速度单面 WARN 被升级为整体 FAIL → WARN 不升级，只提示复测。

import {
  SIX_FACES, sixFaceResult, evaluateSixFace, magRotationVerdict,
} from '../app/core/dynamic.js';
import { PASS, WARN, FAIL } from '../app/core/sensors.js';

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

// ---------------------------------------------------------------------
// 磁力计旋转轨迹构造：水平绕 z 轴，heading 从 0 转到 lastDeg
// ---------------------------------------------------------------------
function trajectory(lastDeg, { n = 40, amp = 0.3, z = 0.15 } = {}) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const h = (lastDeg * i / (n - 1)) * Math.PI / 180;
    out.push({ x: amp * Math.cos(h), y: amp * Math.sin(h), z });
  }
  return out;
}

console.log('— P0-03：累计旋转替代首尾夹角 —');
{
  // 缺陷场景 A：转满一周（0→358.8°），首尾夹角仅 1.2°：
  // 旧判据 angle>20 不满足 → WARN/FAIL（"矢量几乎不变"）；新判据累计 359° → PASS。
  const vecs = trajectory(358.8);
  const r = magRotationVerdict(vecs);
  eq(r.status, PASS, `转满一周（首尾夹角≈1°）→ PASS（${r.detail}）`);
  ok(r.data.totalYaw >= 300, `data.totalYaw ≥300（实际 ${r.data.totalYaw}）`);
  ok(r.data.angle <= 10, `首尾夹角仅作证据（实际 ${r.data.angle}°）`);
  ok(String(r.detail).includes('EMPIRICAL/UNVERIFIED'), '覆盖门限标注经验值');
}
{
  // 缺陷场景 B：只转 30°，首尾夹角 30°：
  // 旧判据 angle>20 && changedAxes≥2 → 误判 PASS；新判据累计 30° → WARN 未转满一周。
  const vecs = trajectory(30);
  const r = magRotationVerdict(vecs);
  eq(r.status, WARN, `只转 30°（旧版误 PASS）→ WARN（${r.detail}）`);
  ok(String(r.detail).includes('未转满'), 'WARN 点名未转满一周');
}
{
  // 卡死/未执行：矢量恒定 → 累计 0° → FAIL（保留"未更新或旋转未执行"语义）
  const vecs = trajectory(0, { n: 40 });   // lastDeg=0 → 全程恒定
  const r = magRotationVerdict(vecs);
  eq(r.status, FAIL, '矢量恒定 → FAIL');
  ok(String(r.detail).includes('未更新或旋转未执行'), 'FAIL 点名未更新/未执行');
}
{
  // 采样不足
  const r = magRotationVerdict([]);
  eq(r.status, FAIL, '无采样 → FAIL');
  ok(String(r.detail).includes('采样不足'), '点名采样不足');
}
{
  // |m| 塌陷优先于覆盖判据
  const vecs = trajectory(358.8, { amp: 0.005, z: 0 });
  const r = magRotationVerdict(vecs);
  eq(r.status, FAIL, '|m| 塌陷 → FAIL（即使转满一周）');
  ok(String(r.detail).includes('塌陷'), '点名塌陷');
}

// ---------------------------------------------------------------------
// 六面加速度
// ---------------------------------------------------------------------
function snap(face, val) {
  const s = { x: 0, y: 0, z: 0 };
  s[face.expectAxis] = face.expectSign * val;
  return s;
}
function goodFace(face) { return sixFaceResult(face, snap(face, 9.81)); }
function warnFace(face) { return sixFaceResult(face, snap(face, 8.0)); }   // 模长 8.0 超 8.8~10.8 → WARN

console.log('— P0-04：六面加速度 WARN 不升级 FAIL —');
{
  const caps = SIX_FACES.map(goodFace);
  ok(caps.every((c) => c.status === PASS), '6 面单面全 PASS');
  const r = evaluateSixFace(caps);
  eq(r.status, PASS, `6/6 全 PASS → 整体 PASS（${r.detail}）`);
}
{
  // 缺陷场景：5 面 PASS + 1 面 WARN（模长边界）——旧版 status!==PASS → 整体 FAIL；
  // 新版单面 WARN → 整体 WARN 并点名待复测面。
  const caps = SIX_FACES.map((f, i) => (i === 2 ? warnFace(f) : goodFace(f)));
  const r = evaluateSixFace(caps);
  eq(r.status, WARN, `5 PASS + 1 WARN（旧版误 FAIL）→ 整体 WARN（${r.detail}）`);
  ok(String(r.detail).includes('不升级 FAIL'), '结论写明单面 WARN 不升级');
  ok(String(r.detail).includes('+Y 面朝下'), '点名待复测的面');
}
{
  // FAIL 面仍然整体 FAIL（语义保留）
  const caps = SIX_FACES.map(goodFace);
  caps[4] = { ...caps[4], status: FAIL, detail: '模拟判失败' };
  const r = evaluateSixFace(caps);
  eq(r.status, FAIL, '存在 FAIL 面 → 整体 FAIL');
  ok(String(r.detail).includes('判失败'), 'FAIL 结论点名判失败的面');
}
{
  // 未采满 6 面 → WARN 未完成（语义保留）
  const caps = SIX_FACES.slice(0, 5).map(goodFace);
  const r = evaluateSixFace(caps);
  eq(r.status, WARN, '5/6 面 → WARN 未完成');
  ok(String(r.detail).includes('未完成'), '点名未完成');
}

console.log(`\n.updateDynamic: 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
