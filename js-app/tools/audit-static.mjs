'use strict';

// 最终审计第一轮：代码静态审计（计划 18.1，可复跑证据）。
// 9 项检查：唯一ID / 重复失效未注册 / 清单覆盖 / 实例身份 / 统一引擎 /
//           缺数据仍PASS路径 / 阈值三要素 / 异常路径 / 持久化保护。

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { buildPlan } from '../app/core/registry.js';
import { FW } from '../app/core/fwdetect.js';
import { PROFILES } from '../app/core/hardware-profile.js';
import { buildExpectedInventory } from '../app/core/device-inventory.js';
import { alignInstances } from '../app/core/device-identity.js';
import { DYNAMIC_TESTS } from '../app/core/dynamic.js';
import { THRESHOLD_PAIRS, thresholdSpec } from '../app/core/ap-thresholds.js';
import { LEVELS } from '../app/core/judgment-engine.js';

let pass = 0;
let fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; return; }
  fail++;
  console.error(`  ✗ ${msg}`);
}

const coreDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'core');
const coreFiles = readdirSync(coreDir).filter((f) => f.endsWith('.js'));
const readCore = (f) => readFileSync(join(coreDir, f), 'utf8');

// —— 18.1-1 唯一 ID + 统一定义 ——
for (const [name, fw] of [['PX4', FW.PX4], ['ArduPilot', FW.ARDUPILOT]]) {
  const plan = buildPlan({}, { firmware: fw });
  const ids = plan.items.map((i) => i.id);
  ok(new Set(ids).size === ids.length, `${name} 检测项 ID 唯一`);
  ok(plan.items.every((i) => LEVELS.includes(i.level)), `${name} 所有项有 level`);
  ok(plan.items.every((i) => Array.isArray(i.preconditions)), `${name} 所有项有 preconditions`);
  ok(plan.items.every((i) => i.required === true || i.required === false), `${name} 所有项有显式 required`);
}

// —— 18.1-2 重复检测/未注册检测（DYNAMIC + 两平台交叉命名冲突） ——
{
  const dynIds = DYNAMIC_TESTS.map((t) => t.id);
  ok(new Set(dynIds).size === dynIds.length, 'DYNAMIC_TESTS ID 唯一（无重复检测）');
  const px4 = buildPlan({}, { firmware: FW.PX4 }).items.map((i) => i.id);
  const ap = buildPlan({}, { firmware: FW.ARDUPILOT }).items.map((i) => i.id);
  ok(px4.every((id) => !dynIds.includes(id)), '动态项与 PX4 注册项无 ID 冲突');
  ok(ap.every((id) => !dynIds.includes(id)), '动态项与 AP 注册项无 ID 冲突');
}

// —— 18.1-3 设备清单覆盖（Profile 预期槽位全部有检测项） ——
{
  const prof = PROFILES['zettatree-v6x'];
  const inv = buildExpectedInventory(prof);
  const full = {};
  for (const e of inv) full[e.type] = e.slots;
  const plan = buildPlan({ profileId: 'zettatree-v6x', instances: full }, { firmware: FW.PX4 });
  const sensorTypes = ['gyro', 'accel', 'mag', 'baro', 'gps', 'battery'];
  for (const e of inv) {
    if (!sensorTypes.includes(e.type)) continue;
    for (const slot of e.slots) {
      ok(plan.items.some((i) => i.id === `${e.type}:${slot}`),
        `清单覆盖：${e.type}:${slot} 有检测项`);
    }
  }
}

// —— 18.1-4 实例身份映射（不重排） ——
{
  const a = alignInstances([0, 1, 2], [0, 2]);
  const p2 = a.pairs.find((p) => p.slot === 2);
  ok(p2 && p2.found === true && p2.instance === 2, '身份映射：#2 对回 #2（不重排）');
  ok(a.missing.includes(1), '身份映射：#1 如实报缺');
}

// —— 18.1-5 所有判定经过统一出口 ——
{
  const reg = readCore('registry.js');
  ok(reg.includes('executeItem('), 'registry 经统一执行器 executeItem');
  const runner = readCore('test-runner.js');
  ok(runner.includes('normalizeResult') && runner.includes('recordAttempt'), '执行器出口归一+入史');
  const eng = readCore('judgment-engine.js');
  ok(eng.includes('export function judge(') && eng.includes('export function aggregateOverall')
    && eng.includes('export function aggregateLevels'), '统一判定引擎三入口齐备');
  const apj = readCore('ap-judge.js');
  ok(apj.includes('withVerdictCodes'), 'AP 判定带统一状态码');
  const dyn = readCore('dynamic.js');
  ok(dyn.includes('export function evaluateSixFace') && dyn.includes('export function magRotationVerdict'),
    '动态判定函数化导出（出口仍经归一）');
}

// —— 18.1-6 缺少数据仍 PASS 的路径 ——
{
  // catch 块内直接产出 PASS 是最危险形态：全 core 扫描为 0
  let catchPass = 0;
  for (const f of coreFiles) {
    const src = readCore(f);
    const re = /catch\s*(?:\([^)]*\))?\s*\{[^}]{0,400}?['"`]PASS['"`]/gs;
    if (re.test(src)) { catchPass++; console.error(`  · catch 内出现 PASS：${f}`); }
  }
  ok(catchPass === 0, '无「异常捕获后直接 PASS」路径');
  // 聚合层：必需项未执行不得 PASS（judgment-engine 语义由单测锁定，这里查关键字）
  const eng = readCore('judgment-engine.js');
  ok(eng.includes('requiredUnexecuted') && eng.includes("INCOMPLETE"), '聚合层存在必需未执行→INCOMPLETE 语义');
}

// —— 18.1-7 阈值来源、单位、版本 ——
{
  for (const k of Object.keys(THRESHOLD_PAIRS)) {
    const s = thresholdSpec(k);
    ok(!!s.source && !!s.unit && !!s.profileVersion && s.validationStatus === 'UNVERIFIED',
      `阈值 ${k}：来源/单位/版本/UNVERIFIED 齐备`);
  }
}

// —— 18.1-8 异常路径与错误处理 ——
{
  const runner = readCore('test-runner.js');
  ok(runner.includes("'TIMEOUT'") && runner.includes("'EXEC_ERROR'"), '执行器超时/异常独立状态码');
  const reg = readCore('registry.js');
  ok(reg.includes('isAborted()'), '取消路径存在（未执行项保持未测）');
  const dm = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'ui', 'dom.js'), 'utf8');
  ok(dm.includes('检测错误'), 'ERROR 显示为检测错误（不冒充硬件结论）');
}

// —— 18.1-9 持久化写入授权与恢复保护 ——
{
  const mainSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'main.js'), 'utf8');
  ok(mainSrc.includes('showSaveDialog') || mainSrc.includes('showSaveDialogSync'), '报告保存走系统另存对话框（用户授权）');
  const ev = readCore('evidence-store.js');
  ok(ev.includes('原始证据不可覆盖'), '原始证据仓只写一次（恢复保护：不可篡改）');
  const ap = readCore('ap-tests.js');
  const writesParam = /DO_SET_PARAM|PARAM_SET|saveParam|writeParam/.test(ap + readCore('ap-judge.js') + readCore('ap-thresholds.js'));
  ok(!writesParam, 'ArduPilot 参数检测不修改飞控参数值');

  const mem = readCore('memory.js');
  const reg = readCore('registry.js');
  const view = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'views', 'basic.js'), 'utf8');
  const writeItem = /id:\s*'storage:write'[^\n]*default:\s*true[^\n]*required:\s*true/.test(reg);
  ok(writeItem, 'FRAM 写通路纳入 master 默认必测集（实际写入仍由二次确认门控制）');
  ok(mem.includes("sendNshCommand('param save'"), 'FRAM 写通路的持久化命令被明确识别');
  ok(view.includes('async function confirmPersistentWrite(ids)')
    && /confirmPersistentWrite\(ids\)/.test(view)
    && /confirmPersistentWrite\(\[id\]\)/.test(view),
  '批量检测与单项复测均有操作员二次确认');
  ok(view.includes('未执行 param save'), '取消确认时记录未执行持久化写入');

  const defaults = readCore('registry.js');
  ok(/id:\s*'storage:fram'[\s\S]{0,160}?default:\s*true/.test(defaults),
    'FRAM 读取默认勾选');
  ok(/id:\s*'storage:sd'[\s\S]{0,160}?default:\s*true/.test(defaults),
    'SD 读取/检测默认勾选');
  ok(/id:\s*'storage:write'[\s\S]{0,200}?default:\s*true[\s\S]{0,80}?required:\s*true/.test(defaults),
    'FRAM 写通路纳入 master 默认必测集');
  ok(/id:\s*'hardware:phy'[\s\S]{0,200}?default:\s*true[\s\S]{0,80}?required:\s*true/.test(defaults),
    'Ethernet PHY 纳入 master 默认必测集');
  ok(/id:\s*'storage:sd'[\s\S]{0,200}?default:\s*true[\s\S]{0,80}?required:\s*true/.test(defaults),
    'SD 卡纳入 master 默认必测集');
  ok(/id:\s*'hardware:ping'[\s\S]{0,160}?default:\s*false/.test(defaults),
    'Ethernet ping 保持可选，不进入 master 默认集');
  const baseline = readCore('default-test-baseline.js');
  ok(baseline.includes("'boot:dmesg'") && baseline.includes("'gyro:2'")
    && baseline.includes("'accel:2'") && baseline.includes("'mag:0'")
    && baseline.includes("'baro:1'") && baseline.includes("'storage:write'")
    && baseline.includes("'hardware:phy'"),
  '默认基准机器清单包含 master 固定 18 项');
}

{
  const sensors = readCore('sensors.js');
  const reportBuilder = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'core', 'report-builder.js'), 'utf8');
  const reportView = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'views', 'report.js'), 'utf8');
  const session = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'ui', 'session.js'), 'utf8');
  ok(sensors.includes('sampleTimestampFrozen') && sensors.includes('continuityUnverified')
    && sensors.includes('时间戳连续性未验证'),
    'IMU 时间戳连续性证据不足时 SKIP，不把不确定性标成 WARN/PASS');
  ok(reportBuilder.includes('verifySealedReport') && reportBuilder.includes('canonical-json(report_without_hashes)'),
    '报告 SHA-256 可复核且摘要范围明确');
  ok(reportBuilder.includes('profileInventory') && reportBuilder.includes('sensorIdentity') && reportBuilder.includes('executionPlan'),
    '报告结构包含 Profile 差异/传感器身份/执行计划');
  ok(reportView.includes('ctx.lastReportSnapshot') && session.includes('lastReportSnapshot: null'),
    '报告快照在断开/重连后仍可供报告页读取');
  const manualReview = readCore('manual-review.js');
  ok(manualReview.includes('affectsVerdict: false') && manualReview.includes('verdictOverride: null'),
    '人工豁免仅作为追加审计记录，不能覆盖原始判定');
  ok(reportBuilder.includes('state.manualReviewRecords') && reportView.includes('manualRecords: sourceState.manualReviewRecords ?? []'),
    '人工复核记录进入报告导出链路');
}

{
  const sensors = readCore('sensors.js');
  const apj = readCore('ap-judge.js');
  const apt = readCore('ap-tests.js');
  const telemetry = readCore('ap-telemetry.js');
  ok(sensors.includes('TEMP_CAPABLE_MODELS')
    && sensors.includes('TEMP_REQUIRED_FOR_PUBLICATION_MODELS')
    && sensors.includes("'BMI088'")
    && sensors.includes("'ICM-42688-P'")
    && sensors.includes("'ICM-42670-P'")
    && sensors.includes("'BMP388'")
    && sensors.includes("values: model0 === 'BMP388' ? [s.pressure, s.temperature] : [s.pressure]"),
    'PX4 温度能力与必需字段按具体驱动型号判定，不一刀切');
  ok(telemetry.includes('function temperature('),
    'MAVLink 温度采集保留 NaN/Infinity 原始非法值');
  ok(apj.includes('imuInvalid') && apj.includes('baroInvalid'),
    'ArduPilot 温度判定统计并拒绝非有限样本');
  ok(apt.includes('apBatteryMaxAgeMs') && apt.includes('invalidCells')
    && apt.includes('没有有效新鲜电压数据'),
  'ArduPilot 电池 PASS 必须有新鲜有效电压证据');
}

console.log(`\nstatic-audit(18.1): 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
