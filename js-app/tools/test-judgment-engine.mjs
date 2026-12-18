'use strict';

// V2.0.x 工程化改造 阶段3 专项测试：统一判定引擎 / 结果模型 / 复测策略 / 阈值结构
// 覆盖改造计划 6.5 验收标准（七条）与 6.3 聚合八规则、6.4 阈值结构。
// 全部离线执行：不连接硬件、不 spawn 任何进程。
// 用法：node tools/test-judgment-engine.mjs

import { ResultStatus, normalizeResult, validateResult, isTerminalStatus } from '../app/core/result-model.js';
import { judge, aggregateOverall, isRequiredResult } from '../app/core/judgment-engine.js';
import {
  createHistory, recordAttempt, attemptsOf, finalOf, summarizeHistory, ADOPT_POLICIES,
} from '../app/core/recheck-policy.js';
import { thresholdSpec, evalThreshold, resolveThresholds, AP_JUDGE_VERSION } from '../app/core/ap-thresholds.js';
import { judgeTemp, judgeGyro } from '../app/core/ap-judge.js';
import { buildPlan } from '../app/core/registry.js';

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
const R = (id, status, extra = {}) => normalizeResult({ id, status, detail: `${id} 说明`, ...extra });

// ============================================================================
console.log('— 6.5-1 一致的结果模型（reasonCode/reasonText/evidence 齐全） —');
{
  for (const s of Object.values(ResultStatus)) {
    const r = normalizeResult({ id: 'x', status: s, detail: '某结论' });
    eq(validateResult(r), [], `${s} 归一后结构合格`);
    ok(typeof r.reasonCode === 'string' && r.reasonCode.length > 0, `${s} 带 reasonCode`);
    eq(r.reasonText, '某结论', `${s} reasonText 取自 detail`);
    eq(r.evidence, {}, `${s} 带 evidence 对象`);
  }
  const custom = normalizeResult({ id: 'x', status: 'FAIL', detail: 'd', reasonCode: 'QUALITY_STALE' });
  eq(custom.reasonCode, 'QUALITY_STALE', '源头精确码不被默认码覆盖');
  eq(validateResult({ id: 'x', status: 'BOGUS' }).length > 0, true, '非法状态被检出');
  eq(isTerminalStatus('ERROR') && !isTerminalStatus('RUNNING'), true, '终态集合含 ERROR');
  const j = judge({ status: 'FAIL', code: 'AGG_FAIL', text: '聚合失败', evidence: { k: 1 } });
  eq(j.reasonCode, 'AGG_FAIL', 'judge() 构造带精确码');
  eq(j.evidence, { k: 1 }, 'judge() 透传 evidence');
}

// ============================================================================
console.log('— 6.5-2/3 聚合：WARN 不升级 FAIL、FAIL 不被 PASS 覆盖（6.3-1/4） —');
{
  eq(aggregateOverall([R('a', 'WARN'), R('b', 'PASS')]).overall, 'WARN', 'WARN+PASS → WARN（不升级 FAIL，也不被 PASS 吃掉）');
  eq(aggregateOverall([R('b', 'PASS'), R('a', 'WARN')]).overall, 'WARN', '顺序反过来仍 WARN');
  eq(aggregateOverall([R('a', 'FAIL'), R('b', 'PASS')]).overall, 'FAIL', 'FAIL+PASS → FAIL（FAIL 不被覆盖）');
  eq(aggregateOverall([R('b', 'PASS'), R('a', 'FAIL')]).overall, 'FAIL', '顺序反过来仍 FAIL');
  eq(aggregateOverall([R('a', 'FAIL'), R('b', 'WARN')]).overall, 'FAIL', 'FAIL+WARN → FAIL');
}

// ============================================================================
console.log('— 6.5-4/5 程序错误与硬件故障区分、缺数据不 PASS（6.3-2/3/5） —');
{
  const errAgg = aggregateOverall([R('a', 'PASS'), R('b', 'ERROR')]);
  eq(errAgg.overall, 'INCOMPLETE', '存在 ERROR → 检测不完整（绝不是 PASS）');
  eq(errAgg.reasonCode, 'EXEC_ERROR_PRESENT', 'ERROR 聚合码');
  ok(errAgg.reason.includes('非硬件故障'), '聚合说明区分程序错误与硬件故障');
  eq(errAgg.complete, false, 'ERROR → complete=false');

  const skipAgg = aggregateOverall([R('a', 'PASS'), R('b', 'SKIP', { required: true })]);
  eq(skipAgg.overall, 'INCOMPLETE', '必需 SKIP → 不能宣称全部通过');
  eq(skipAgg.reasonCode, 'REQUIRED_SKIP', '必需 SKIP 聚合码');

  const failAgg = aggregateOverall([R('a', 'PASS'), R('b', 'FAIL', { required: false })]);
  eq(failAgg.overall, 'FAIL', '可选项 FAIL 同样阻断 PASS（FAIL 就是 FAIL）');

  const unexecAgg = aggregateOverall([R('storage:fram', 'PASS')], {
    planItems: [
      { id: 'storage:fram', required: true },
      { id: 'gyro:2', required: true },
      { id: 'gps:1', required: false },
    ],
  });
  eq(unexecAgg.overall, 'INCOMPLETE', '必需项未执行 → 检测不完整');
  eq(unexecAgg.reasonCode, 'REQUIRED_UNEXECUTED', '未执行聚合码');
  ok(unexecAgg.requiredUnexecuted.some((x) => x.id === 'gyro:2'), '未执行项被列出');
  eq(unexecAgg.requiredUnexecuted.some((x) => x.id === 'gps:1'), false, '可选项未执行不算未执行');

  // 全部必需 PASS + 可选 SKIP → 完整通过（6.3-5/6）
  const okAgg = aggregateOverall([R('a', 'PASS'), R('b', 'PASS'), R('gps:0', 'SKIP', { required: false })]);
  eq(okAgg.overall, 'PASS', '可选 SKIP 不阻断通过');
  eq(okAgg.optionalSkipped.length, 1, '可选 SKIP 被如实列出（报告展示）');
  eq(okAgg.complete, true, '完整通过 complete=true');

  // 只跑一半（无 planItems 时按已跑结果聚合；有 planItems 时查未执行）
  eq(isRequiredResult({ required: false }), false, '显式可选');
  eq(isRequiredResult({ default: true }), true, '过渡口径：默认勾选即必需');
  eq(isRequiredResult({}), false, '无信息 → 不按必需处理');
}

// ============================================================================
console.log('— 6.3-8 复测历史：不覆盖初次、保留全部尝试与采用规则 —');
{
  const h = createHistory();
  recordAttempt(h, R('gyro:0', 'FAIL'), { nowMs: 1000 });
  recordAttempt(h, R('gyro:0', 'PASS'), { nowMs: 2000 });
  eq(attemptsOf(h, 'gyro:0').length, 2, '两次尝试都保留（初次不被覆盖）');
  eq(attemptsOf(h, 'gyro:0')[0].status, 'FAIL', '初次记录仍在第一位');
  eq(finalOf(h, 'gyro:0').status, 'PASS', '默认 latest：以最近一次为准');
  eq(finalOf(h, 'gyro:0', ADOPT_POLICIES.WORST).status, 'FAIL', 'worst：取最严重一次');
  eq(finalOf(h, 'nonexistent'), null, '无记录 → null');
  const sum = summarizeHistory(h);
  eq(sum.retriedItems.length, 1, '复测项被汇总');
  eq(sum.retriedItems[0].statuses, ['FAIL', 'PASS'], '汇总含两次状态');
  eq(sum.retriedItems[0].adoptedPolicy, 'latest', '采用规则显式记录（不隐藏）');
  eq(sum.totalAttempts, 2, '总尝试数');
  // 单次记录也入历史（初次结果可追溯）
  recordAttempt(h, R('baro:0', 'PASS'));
  eq(attemptsOf(h, 'baro:0').length, 1, '初次尝试即入历史');
}

// ============================================================================
console.log('— 6.5-6 阈值结构：指标/单位/来源/验证状态（6.4） —');
{
  const spec = thresholdSpec('gyroBias');
  eq(spec.metric, 'gyroBias', '成对指标名');
  eq(spec.unit, 'rad/s', '单位齐全');
  ok(spec.warning && spec.warning.value === 0.05, `可疑线 0.05（实际 ${spec.warning?.value}）`);
  ok(spec.failure && spec.failure.value === 0.175, `判坏线 0.175（实际 ${spec.failure?.value}）`);
  ok(spec.warning.source.length > 10 && spec.failure.source.length > 10, '每条线带来源说明');
  eq(spec.validationStatus, 'UNVERIFIED', '验证状态标 UNVERIFIED');
  eq(spec.profileVersion, AP_JUDGE_VERSION, '带判据版本');
  ok('sampleRequirements' in spec && 'conditions' in spec, '6.4 结构字段齐全');

  const low = thresholdSpec('magMin');
  eq(low.warning !== null && low.failure === null, true, '明示只提示复测的线 → warning 角色（不判坏）');
  const cond = thresholdSpec('stillGyroMean');
  eq(cond.conditions !== null && cond.warning === null && cond.failure === null, true, '静止门 → conditions（不按数值判线）');
  eq(thresholdSpec('no_such_key'), null, '未知键 → null（不虚构）');

  const th = resolveThresholds();
  eq(evalThreshold(thresholdSpec('gyroBias'), 0.2).status, 'FAIL', '0.2 > 0.175 → FAIL');
  eq(evalThreshold(thresholdSpec('gyroBias'), 0.1).status, 'WARN', '0.1 过可疑线 → WARN（不升级 FAIL）');
  eq(evalThreshold(thresholdSpec('gyroBias'), 0.01).status, 'PASS', '0.01 在线内 → PASS');
  eq(evalThreshold(thresholdSpec('magMin'), 0.05).status, 'WARN', '磁模长偏低 → 只 WARN');
  eq(evalThreshold(thresholdSpec('baroMin'), 20000).status, 'FAIL', '气压超量程下限 → FAIL');
  eq(evalThreshold(thresholdSpec('gyroBias'), NaN).status, 'UNKNOWN', 'NaN → UNKNOWN（不得 PASS）');
  eq(evalThreshold(thresholdSpec('gyroBias'), 'abc').status, 'UNKNOWN', '非数值 → UNKNOWN');
  eq(evalThreshold(thresholdSpec('stillGyroMean'), 0.5).status, 'UNKNOWN', '前置条件不按数值裁决');
  const failDetail = evalThreshold(thresholdSpec('gyroBias'), 0.2).detail;
  ok(failDetail.includes('rad/s') || failDetail.includes('0.175'), 'FAIL 说明带阈值');
  ok(failDetail.includes('——'), 'FAIL 说明带来源（——后为 source）');
}

// ============================================================================
console.log('— AP 判定器出口 reasonCode（6.3-7 源头归一） —');
{
  const th = resolveThresholds();
  const t1 = judgeTemp([], th);
  eq(t1.status, 'SKIP', '无温度数据 → SKIP');
  eq(t1.reasonCode, 'AP_TEMP_SKIP', 'SKIP 带判定器级 reasonCode');
  eq(t1.reasonText, t1.detail, 'reasonText 与 detail 一致');
  const t2 = judgeTemp([{ temp: 25.0, tempSrc: 'imu' }], th);
  eq(t2.status, 'PASS', '温度在范围内 → PASS');
  eq(t2.reasonCode, 'AP_TEMP_PASS', 'PASS 带 reasonCode');
  ok(t2.evidence && typeof t2.evidence === 'object', '带 evidence');
  const g = judgeGyro([], th, '');
  ok(typeof g.reasonCode === 'string' && g.reasonCode.startsWith('AP_GYRO_'), `陀螺判定带码（${g.reasonCode}）`);
}

// ============================================================================
console.log('— registry 必需性与 Profile 模式默认（6.3 前置口径） —');
{
  // 无 Profile（过渡口径）：默认勾选即必需
  const legacy = buildPlan({ gyro: 1, accel: 1, mag: 1, baro: 1, gps: 0, battery: 0 });
  const lGyro = legacy.items.find((i) => i.id === 'gyro:0');
  eq(lGyro.required, true, '无 Profile：默认陀螺项 = 必需');
  eq(legacy.items.find((i) => i.id === 'gps:0')?.required, undefined, '无 Profile 且无 GPS 组');
  const lMag1 = legacy.items.find((i) => i.id === 'mag:1');
  eq(lMag1, undefined, '无 Profile：1 路磁只有 mag:0（旧行为）');

  // Profile 模式：默认项目仍严格服从 master 固定清单
  const topo = {
    profileId: 'zettatree-v6x',
    gyro: 3, accel: 3, mag: 3, baro: 2, gps: 1, battery: 0,
    instances: { gyro: [0, 1, 2], accel: [0, 1, 2], mag: [0, 1, 2], baro: [0, 1], gps: [0], battery: [] },
  };
  const plan = buildPlan(topo);
  const mag1 = plan.items.find((i) => i.id === 'mag:1');
  eq(mag1.default, false, 'Profile 模式：磁力计 #2 不进入 master 默认项目');
  eq(mag1.required, false, 'Profile 模式：磁力计 #2 为可选项');
  const gps0 = plan.items.find((i) => i.id === 'gps:0');
  eq(gps0.required, false, 'GPS 可选（计划 6.3-6）');
  eq(gps0.default, false, 'GPS 默认不勾选（外接模块）');
  // 默认运行覆盖全部必需项 → 聚合可完整通过
  const defaultIds = plan.items.filter((i) => i.default !== false).map((i) => i.id);
  const unexec = plan.items.filter((i) => i.required !== false && !defaultIds.includes(i.id));
  eq(unexec.length, 0, '默认勾选覆盖全部必需项（无必需未执行）');
}

console.log(`\n通过 ${pass} / 失败 ${fail}`);
if (fail) process.exit(1);
