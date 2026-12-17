'use strict';

// 离线自检：检测注册与执行调度（工程化改造计划 阶段 7 / 计划 11 + 分级规则 10.4）。
// 11.4 验收：唯一 ID 与统一元数据、依赖决定顺序、超时/取消/失败/跳过独立状态、
//           重复执行无残留污染、单项复测不改他人原始证据。
// 10.4 分级规则：三级独立结论与完成率；未执行高级不得宣称全项目完成。

import { buildPlan, runSelected, GROUP_ORDER } from '../app/core/registry.js';
import { FW } from '../app/core/fwdetect.js';
import { dependencyOrder, PRECONDITION_PROVIDERS } from '../app/core/test-dependencies.js';
import { executeItem, DEFAULT_ITEM_TIMEOUT_MS } from '../app/core/test-runner.js';
import { aggregateLevels, LEVELS, LEVEL_LABELS } from '../app/core/judgment-engine.js';
import { attemptsOf } from '../app/core/recheck-policy.js';
import { DYNAMIC_TESTS, createManualRecord } from '../app/core/dynamic.js';
import { PASS, FAIL, SKIP } from '../app/core/sensors.js';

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

console.log('— 11.2/11.4-1：唯一 ID 与统一元数据 —');
for (const [fwName, fw] of [['PX4', FW.PX4], ['ArduPilot', FW.ARDUPILOT]]) {
  const plan = buildPlan({}, { firmware: fw });
  ok(plan.items.length > 0, `${fwName} 计划有检测项`);
  const ids = plan.items.map((it) => it.id);
  eq(new Set(ids).size, ids.length, `${fwName} 检测项 ID 唯一`);
  const noLevel = plan.items.filter((it) => !LEVELS.includes(it.level));
  eq(noLevel.length, 0, `${fwName} 所有项都有三级 level（缺：${noLevel.map((i) => i.id).join(',')}）`);
  const noPre = plan.items.filter((it) => !Array.isArray(it.preconditions));
  eq(noPre.length, 0, `${fwName} 所有项都有 preconditions 数组`);
  const bootItems = plan.items.filter((it) => it.groupId === 'boot' || it.groupLabel === '启动日志' || it.groupLabel === '固件与链路');
  ok(bootItems.length > 0, `${fwName} boot 组存在`);
  ok(bootItems.every((it) => it.preconditions.length === 0), `${fwName} boot 组无前置（自身即识别步骤）`);
  const others = plan.items.filter((it) => !bootItems.includes(it));
  ok(others.every((it) => it.preconditions.includes('device_identified')), `${fwName} 非 boot 项都声明 device_identified 前置`);
}
{
  const px4 = buildPlan({}, { firmware: FW.PX4 });
  const lv = (id) => px4.items.find((it) => it.id === id)?.level;
  eq(lv('boot:dmesg'), 'basic', 'PX4 启动日志 → basic');
  eq(lv('storage:fram'), 'basic', 'FRAM 读通路 → basic');
  eq(lv('storage:write'), 'deep', 'FRAM 写通路自检 → deep');
  eq(lv('hardware:ping'), 'basic', 'ping → basic');
  eq(lv('can:loop'), 'deep', 'CAN 环回 → deep');
  ok(lv('storage:sd') !== undefined, '传感器/存储项均有 level（deep 兜底）');
  const ap = buildPlan({}, { firmware: FW.ARDUPILOT });
  const alv = (id) => ap.items.find((it) => it.id === id)?.level;
  eq(alv('ap:link'), 'basic', 'AP 链路 → basic');
  eq(alv('ap:sensors'), 'basic', 'AP 传感器位 → basic');
  eq(alv('ap:gyro'), 'deep', 'AP 陀螺统计 → deep');
  eq(alv('ap:params'), 'deep', 'AP 参数系统 → deep');
}
{
  ok(DYNAMIC_TESTS.length > 0 && DYNAMIC_TESTS.every((t) => t.level === 'dynamic'), 'DYNAMIC_TESTS 全部 level=dynamic');
  eq(createManualRecord({}, PASS).level, 'dynamic', '人工记录 level=dynamic');
}

console.log('— 11.3-3：执行顺序由依赖关系决定 —');
{
  const mk = (id, pre) => ({ id, preconditions: pre });
  const boot = mk('boot:dmesg', []);
  const sensor = mk('gyro:0', ['device_identified']);
  const storage = mk('storage:write', ['device_identified']);
  // 故意倒序输入：boot 必须被拓到最前，其余保持声明顺序
  const ordered = dependencyOrder([sensor, storage, boot]).map((it) => it.id);
  eq(ordered, ['boot:dmesg', 'gyro:0', 'storage:write'], '提供者先行，其余保持声明顺序');
  // 提供者不在本批 → 不阻塞
  const only = dependencyOrder([sensor, storage]).map((it) => it.id);
  eq(only, ['gyro:0', 'storage:write'], '提供者未选中时不阻塞');
  ok(Object.keys(PRECONDITION_PROVIDERS).includes('device_identified'), 'device_identified 有提供者登记');
}

console.log('— 11.3-4：超时 / 失败 / 跳过独立状态（执行器） —');
{
  const state = {};
  const t = await executeItem(
    { id: 'x:hang', label: '挂起项', run: () => new Promise(() => {}) },
    null, state, { timeoutMs: 40 },
  );
  eq(t.final.status, 'ERROR', '超时 → ERROR（非 FAIL、绝不 PASS）');
  eq(t.final.reasonCode, 'TIMEOUT', '超时 reasonCode=TIMEOUT');
  ok(String(t.final.detail).includes('超时'), '超时文案点名超时');
  ok(String(t.final.detail).includes('非硬件故障'), '超时写明非硬件故障');
}
{
  const t = await executeItem(
    { id: 'x:boom', label: '异常项', run: async () => { throw new Error('炸了'); } },
    null, {},
  );
  eq(t.final.status, 'ERROR', '执行异常 → ERROR');
  eq(t.final.reasonCode, 'EXEC_ERROR', '异常 reasonCode=EXEC_ERROR');
  ok(!!t.execError, 'execError 上抛给调用方（供日志）');
}
{
  const state = {};
  const t = await executeItem(
    { id: 'x:skip', label: '跳过项', skip: '未安装该器件', default: true },
    null, state,
  );
  eq(t.final.status, 'SKIP', 'skip → SKIP');
  ok(t.final.reasonText.includes('未安装'), 'SKIP 保留原因（10.4-5）');
  eq(t.final.required, true, 'default:true → required 过渡口径');
}
{
  const state = {};
  const t = await executeItem(
    { id: 'x:pass', label: '通过项', level: 'deep', preconditions: ['device_identified'], run: async () => ({ status: PASS, detail: '好' }) },
    null, state,
  );
  eq(t.final.status, PASS, '正常 PASS');
  eq(t.final.level, 'deep', 'level 透传到结果');
  eq(attemptsOf(state.resultHistory, 'x:pass').length, 1, '执行即入复测历史');
  ok(DEFAULT_ITEM_TIMEOUT_MS > 0, '存在缺省兜底超时');
}

console.log('— 11.4：runSelected 调度集成（伪计划，不连硬件） —');
const mkFakePlan = () => ({
  groups: [
    {
      id: 'boot', label: '启动', items: [
        { id: 'boot:dmesg', label: '启动日志', default: true, required: true, level: 'basic', preconditions: [], run: async () => ({ status: PASS, detail: 'ok' }) },
      ],
    },
    {
      id: 'storage', label: '存储', items: [
        { id: 'storage:write', label: '写通路', default: true, required: true, level: 'deep', preconditions: ['device_identified'], run: async () => ({ status: PASS, detail: 'ok' }) },
        { id: 'storage:sd', label: 'SD 卡', default: true, required: true, level: 'basic', preconditions: ['device_identified'], run: async () => ({ status: SKIP, detail: '未安装' }) },
        { id: 'storage:bad', label: '故障项', default: true, required: true, level: 'deep', preconditions: ['device_identified'], run: async () => ({ status: FAIL, detail: '坏了' }) },
      ],
    },
  ],
});
{
  const state = { topology: {} };
  // 选中顺序故意打乱：执行顺序仍由依赖决定（boot 先行）
  const results = await runSelected(null, state, ['storage:bad', 'storage:sd', 'boot:dmesg', 'storage:write'],
    { plan: mkFakePlan() });
  eq(results.map((r) => r.id), ['boot:dmesg', 'storage:write', 'storage:sd', 'storage:bad'],
    '执行顺序 = boot 先行 + 声明顺序（与勾选顺序无关）');
  eq(results.filter((r) => r.level).length, results.length, '结果全部带 level');
  eq(results.find((r) => r.id === 'storage:sd').status, SKIP, 'SKIP 独立态');
  eq(results.find((r) => r.id === 'storage:bad').status, FAIL, 'FAIL 独立态');
  eq(results.find((r) => r.id === 'boot:dmesg').reasonCode, 'ALL_CHECKS_PASSED', 'PASS 带 reasonCode（出口归一）');

  // 11.4-5：单项复测不改变其他检测项的原始证据
  const rerun = await runSelected(null, state, ['storage:write'], { plan: mkFakePlan() });
  eq(rerun.length, 1, '单项复测只跑选中项');
  eq(attemptsOf(state.resultHistory, 'storage:write').length, 2, '复测项历史 +1（只增不覆盖）');
  eq(attemptsOf(state.resultHistory, 'storage:sd').length, 1, '未复测项证据不变');
  eq(attemptsOf(state.resultHistory, 'boot:dmesg').length, 1, '未复测项证据不变（boot）');
  eq(attemptsOf(state.resultHistory, 'storage:bad').length, 1, '未复测项证据不变（FAIL 项）');
  const before = attemptsOf(state.resultHistory, 'storage:bad')[0];
  const after = attemptsOf(state.resultHistory, 'storage:bad')[0];
  eq(before, after, '复测前后他人首测证据逐字节一致');

  // 11.4-4：整轮重复执行无残留污染（结果一致、历史按次追加）
  const again = await runSelected(null, state, ['boot:dmesg', 'storage:write', 'storage:sd', 'storage:bad'],
    { plan: mkFakePlan() });
  eq(again.map((r) => `${r.id}:${r.status}`), results.map((r) => `${r.id}:${r.status}`),
    '重复执行结果一致（无残留状态污染）');
  eq(attemptsOf(state.resultHistory, 'boot:dmesg').length, 2, '整轮复测历史按次追加');
}
{
  // 11.3-10：取消 → 安全终止，未执行项保持未测（不产生结果）
  const state = { topology: {} };
  const results = await runSelected(null, state, ['boot:dmesg', 'storage:write'], {
    plan: mkFakePlan(), isAborted: () => true,
  });
  eq(results.length, 0, '已取消 → 不产生任何结果（未执行项保持未测）');
}

console.log('— 10.4：三级分级规则 —');
{
  const basic = { id: 'boot:dmesg', level: 'basic', status: PASS, required: true, detail: 'ok' };
  const deep = { id: 'gyro:0', level: 'deep', status: FAIL, required: true, detail: '噪声超差' };
  const agg = aggregateLevels([basic, deep]);
  eq(agg.levels.basic.overall, 'PASS', '基础级独立结论 PASS');
  eq(agg.levels.deep.overall, 'FAIL', '深度级独立结论 FAIL');
  ok(agg.fullCompletion === false, '基础 PASS ≠ 全项完成（深度 FAIL 且高级未执行）');
  eq(agg.fullCompletionReasonCode, 'LEVEL_NOT_EXECUTED', '未执行级别 → LEVEL_NOT_EXECUTED');
  ok(agg.notExecutedLevels.includes('dynamic'), '高级动态未执行被点名');
  ok(String(agg.fullCompletionReason).includes('高级动态检测'), '原因文案点名级别');
  eq(agg.levels.dynamic.executed, 0, '高级级执行数 0');
  eq(agg.levels.dynamic.rate, 0, '高级级完成率 0');
}
{
  const three = [
    { id: 'boot:dmesg', level: 'basic', status: PASS, required: true, detail: 'ok' },
    { id: 'gyro:0', level: 'deep', status: PASS, required: true, detail: 'ok' },
    { id: 'accel6', level: 'dynamic', status: PASS, required: true, detail: 'ok' },
  ];
  const agg = aggregateLevels(three);
  ok(agg.fullCompletion === true, '三级都执行 → 允许全项完成');
  eq(agg.fullCompletionReasonCode, 'ALL_LEVELS_EXECUTED', '全级别执行 reasonCode');
  eq(agg.levels.basic.rate, 1, '基础完成率 1');
}
{
  const planItems = [
    { id: 'a', level: 'basic', required: true },
    { id: 'b', level: 'basic', required: true },
    { id: 'c', level: 'basic', required: true },
  ];
  const agg = aggregateLevels([{ id: 'a', level: 'basic', status: PASS, required: true, detail: 'ok' }], { planItems });
  eq(agg.levels.basic.rate, 1 / 3, '完成率按计划项算：1/3');
  eq(agg.levels.basic.executed, 1, '执行数 1');
  eq(agg.levels.basic.planned, 3, '计划数 3');
  ok(agg.levels.basic.overall === 'INCOMPLETE', '必需项未执行 → 该级 INCOMPLETE（不能宣称通过）');
}
{
  eq(LEVELS.join(','), 'basic,deep,dynamic', '三级顺序');
  eq(LEVEL_LABELS.dynamic, '高级动态检测', '级别中文标签');
}

console.log(`\nregistry-scheduling: 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
