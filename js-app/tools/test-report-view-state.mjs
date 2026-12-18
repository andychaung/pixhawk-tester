'use strict';

// Report page integration contract: the basic runner publishes the exact run
// snapshot, and the report view consumes it without recalculating verdicts.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'views');
const basic = readFileSync(join(root, 'basic.js'), 'utf8');
const report = readFileSync(join(root, 'report.js'), 'utf8');

let pass = 0;
let fail = 0;
function ok(condition, message) {
  if (condition) pass++;
  else { fail++; console.error(`  ✗ ${message}`); }
}

ok(basic.includes('ctx.state.lastResults = results;'),
  '基础检测页将本轮结果发布到共享 state');
ok(basic.includes('ctx.state.lastExecutionPlan = executionPlanSnapshot();'),
  '检测结束时冻结本轮选择与终态');
ok(report.includes('ctx.state?.lastResults || []'),
  '报告页从共享 state 读取同一份检测结果');
ok(report.includes('ctx.state.lastPlan?.items ?? null'),
  '报告聚合使用同一轮检测计划');
ok(!report.includes('aggregateOverall('),
  '报告视图不自行重新计算判定');

console.log(`report-view-state: 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
