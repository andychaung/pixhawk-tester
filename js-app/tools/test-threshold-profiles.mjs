'use strict';

// 型号化阈值档案测试（计划 4.1/4.2 · 阶段 4 · REM-03）。
// 核心纪律：
//   1. 档案必须覆盖计划 4.1 全部维度（硬件/固件/环境/供电/传感器/测试数据）；
//   2. validationStatus 恒为 UNVERIFIED、effectiveVersion 恒为 null（REM-02/03 未关闭锁）；
//   3. 档案数值必须与运行时 thresholdSpec() 逐位一致（防配置漂移）；
//   4. 样本数量诚实（sampleCount = 实际轮次数）；
//   5. 零接线：判定链路不引用本模块——加载档案不改变任何判定行为。

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  validateProfile, runtimeThresholdMismatches, PAIR_METRICS, PROFILE_SCHEMA,
} from '../app/core/threshold-profiles.js';

let pass = 0;
let fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; return; }
  fail++;
  console.error(`  ✗ ${msg}`);
}

const root = dirname(fileURLToPath(import.meta.url));
const configDir = join(root, '..', 'app', 'config', 'thresholds');

console.log('— 档案枚举（双路线各至少一份，ID 唯一） —');
const files = [];
for (const sub of readdirSync(configDir, { withFileTypes: true })) {
  if (!sub.isDirectory()) continue;
  for (const f of readdirSync(join(configDir, sub.name))) {
    if (f.endsWith('.json')) files.push(`${sub.name}/${f}`);
  }
}
ok(files.length >= 2, `档案文件至少 2 份（实际 ${files.length}）`);
for (const fw of ['px4', 'ardupilot']) {
  ok(files.some((f) => f.startsWith(`${fw}/`)), `${fw}/ 路线至少一份档案`);
}
const profiles = files.map((f) => ({ file: f, data: JSON.parse(readFileSync(join(configDir, f), 'utf8')) }));
const ids = profiles.map((p) => p.data.profileId);
ok(new Set(ids).size === ids.length, 'profileId 唯一');

console.log('— 计划 4.1/4.2 结构校验（validateProfile） —');
for (const { file, data } of profiles) {
  const errs = validateProfile(data);
  ok(errs.length === 0, `${file} 结构通过（${errs.length ? errs.join(' | ') : '无错误'}）`);
  eqSchema(data, file);
}
function eqSchema(data, file) {
  ok(data.schema === PROFILE_SCHEMA, `${file} schema 版本正确`);
}

console.log('— UNVERIFIED 机器锁（REM-02/REM-03 未关闭） —');
for (const { file, data } of profiles) {
  eqStatus(data, file);
}
function eqStatus(data, file) {
  ok(data.validationStatus === 'UNVERIFIED', `${file} validationStatus=UNVERIFIED`);
  ok(data.effectiveVersion === null, `${file} effectiveVersion=null（未生效）`);
  ok(data.reviewStatus === 'pending', `${file} reviewStatus=pending（尚未进入审核签署）`);
  for (const t of data.thresholds) {
    ok(t.validationStatus === 'UNVERIFIED', `${file} 阈值 ${t.metric} 为 UNVERIFIED`);
  }
}

console.log('— 与运行时阈值逐位一致（防配置漂移） —');
for (const { file, data } of profiles) {
  const mm = runtimeThresholdMismatches(data);
  ok(mm.length === 0, `${file} 与 thresholdSpec() 一致（${mm.length ? mm.join(' | ') : '无数值漂移'}）`);
  const metrics = data.thresholds.map((t) => t.metric).sort();
  ok(JSON.stringify(metrics) === JSON.stringify([...PAIR_METRICS].sort()),
    `${file} 覆盖六对统一阈值且不多不少`);
}

console.log('— 静态兜底：配置目录不得出现 VERIFIED 字面量 —');
for (const { file } of profiles) {
  const src = readFileSync(join(configDir, file), 'utf8');
  ok(!/['"]VERIFIED['"]/.test(src), `${file} 无 VERIFIED 字面量（UNVERIFIED 不算）`);
}

console.log('— 样本诚实（sampleCount = 实际轮次数） —');
for (const { file, data } of profiles) {
  ok(data.sampleCount === data.samples.rounds.length,
    `${file} sampleCount(${data.sampleCount}) == rounds(${data.samples.rounds.length})`);
  ok(Array.isArray(data.samples.environmentRuns) && data.samples.environmentRuns.length === 0,
    `${file} 跨环境样本为空（4.2 第 3 步未执行，不虚构）`);
  for (const t of data.thresholds) {
    if (t.sampleCount === 0) {
      ok(/样本 0|样本0/.test(t.sampleNote), `${file} ${t.metric} 样本 0 有明确解释`);
    } else {
      ok(t.sampleNote.length > 10, `${file} ${t.metric} 样本依据已写明`);
    }
  }
}

console.log('— 零接线：判定链路不引用阈值档案（加载档案 = 零行为变化） —');
{
  const runtimeFiles = [
    ...readdirSync(join(root, '..', 'app', 'core')).filter((f) => f.endsWith('.js')).map((f) => join('app', 'core', f)),
    ...readdirSync(join(root, '..', 'app', 'views')).filter((f) => f.endsWith('.js')).map((f) => join('app', 'views', f)),
    'main.js',
  ];
  const offenders = [];
  for (const rel of runtimeFiles) {
    if (rel.endsWith('threshold-profiles.js')) continue;
    const src = readFileSync(join(root, '..', rel), 'utf8');
    if (src.includes('threshold-profiles')) offenders.push(rel);
  }
  ok(offenders.length === 0, `判定/视图/主进程零引用（违规：${offenders.join(', ') || '无'}）`);
}

console.log(`\nthreshold-profiles: 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
