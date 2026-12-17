'use strict';

// 硬件实测组套件（计划 15 / 14.6-6）：只校验测试矩阵与阈值验证状态的"诚实性"，
// 不连接任何硬件。核心纪律：无真机证据时，场景必须全为「待实测」、
// 阈值必须全为 UNVERIFIED——模拟测试通过不得被表述为硬件验证完成。

import { HARDWARE_SCENARIOS, RECORD_REQUIRED_FIELDS, createHardwareRecord, hardwareMatrixStatus } from '../app/core/hardware-matrix.js';
import { THRESHOLD_PAIRS, thresholdSpec } from '../app/core/ap-thresholds.js';
import { VEC_QUALITY_POLICY, BARO_QUALITY_POLICY, GPS_QUALITY_POLICY, BATT_QUALITY_POLICY } from '../app/core/sensors.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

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

console.log('— 测试矩阵（15.1 八场景） —');
eq(HARDWARE_SCENARIOS.length, 8, '矩阵至少 8 个场景');
const ids = HARDWARE_SCENARIOS.map((s) => s.id);
eq(new Set(ids).size, ids.length, '场景 ID 唯一');
for (const s of HARDWARE_SCENARIOS) {
  ok(s.name && s.inject && s.verify, `场景 ${s.id} 三要素齐全（名称/注入方法/验证点）`);
}

console.log('— 实测记录模板（15.2 四类记录） —');
{
  const rec = createHardwareRecord('normal');
  for (const f of RECORD_REQUIRED_FIELDS) ok(f in rec, `记录字段存在：${f}`);
  eq(rec.status, '待实测', '未执行记录状态为待实测');
  eq(rec.rawData, null, '原始数据未采集 → null（不虚构）');
  eq(rec.algorithmResult, null, '算法判定未采集 → null');
  eq(rec.humanReview, null, '人工复核未采集 → null');
  ok(rec.misjudgeLog === null && rec.boundaryCases === null, '误报/漏报与边界案例未采集 → null');
}

console.log('— 矩阵状态：无真机不得报已验证 —');
{
  const st = hardwareMatrixStatus();
  eq(st.total, 8, '总场景 8');
  eq(st.verified, 0, '已验证数恒为 0（无真机证据）');
  eq(st.pending.length, 8, '全部场景待实测');
  ok(st.note.includes('待实测') && st.note.includes('不代表'), '状态说明含模拟≠实测边界');
  ok(!JSON.stringify(HARDWARE_SCENARIOS).includes('已验证'), '矩阵文本不含「已验证」表述');
}

console.log('— 阈值验证状态（15 警示：不得标记已完成硬件验证） —');
{
  const keys = Object.keys(THRESHOLD_PAIRS);
  ok(keys.length > 0, '阈值对清单非空');
  for (const k of keys) {
    const spec = thresholdSpec(k);
    eq(spec.validationStatus, 'UNVERIFIED', `阈值 ${k} 验证状态为 UNVERIFIED`);
    ok(!!spec.source, `阈值 ${k} 有来源（15.2 来源/验证状态字段）`);
    ok(!!spec.unit, `阈值 ${k} 带单位`);
  }
  for (const [name, p] of Object.entries({
    VEC: VEC_QUALITY_POLICY, BARO: BARO_QUALITY_POLICY,
    GPS: GPS_QUALITY_POLICY, BATT: BATT_QUALITY_POLICY,
  })) {
    eq(p.validationStatus, 'UNVERIFIED', `质量策略 ${name} 为 UNVERIFIED`);
    eq(p.source, 'EMPIRICAL', `质量策略 ${name} 来源为经验值`);
  }
  const sensorsSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'core', 'sensors.js'), 'utf8');
  ok(!sensorsSrc.includes("validationStatus: 'VERIFIED'"), 'sensors.js 无 VERIFIED 标注（静态兜底）');
  const apSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'core', 'ap-thresholds.js'), 'utf8');
  ok(!apSrc.includes("'VERIFIED'") || !apSrc.includes("validationStatus: 'VERIFIED'"), 'ap-thresholds.js 无 VERIFIED 标注（静态兜底）');
}

console.log(`\nhardware-matrix: 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
