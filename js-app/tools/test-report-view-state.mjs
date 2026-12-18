'use strict';

// Report page integration contract: the basic runner publishes the exact run
// snapshot, and the report view consumes it without recalculating verdicts.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'app', 'views');
const basic = readFileSync(join(root, 'basic.js'), 'utf8');
const report = readFileSync(join(root, 'report.js'), 'utf8');
const session = readFileSync(join(root, '..', 'ui', 'session.js'), 'utf8');

let pass = 0;
let fail = 0;
function ok(condition, message) {
  if (condition) pass++;
  else { fail++; console.error(`  ✗ ${message}`); }
}

ok(basic.includes('ctx.state.lastResults = results;'),
  '基础检测页将本轮结果发布到共享 state');
ok(basic.includes('ctx.state.lastExecutionPlan = executionPlanSnapshot({ captureCurrent: true });'),
  '检测结束时冻结本轮选择与终态');
ok(report.includes('snapshot?.results || sourceState?.lastResults || []'),
  '报告页从共享 state 读取同一份检测结果');
ok(report.includes('snapshot?.planItems ?? sourceState.lastPlan?.items ?? null'),
  '报告聚合使用同一轮检测计划');
ok(basic.includes('ctx.lastReportSnapshot = {'),
  '检测结束时保存独立报告快照');
ok((basic.match(/persistReportSnapshot\(\);/g) || []).length >= 2,
  '整轮检测结束与单项复测后都刷新报告快照');
ok(session.includes('lastReportSnapshot: null'),
  '共享会话容器持有跨连接报告快照');
ok(report.includes('ctx.lastReportSnapshot || null'),
  '报告页优先读取冻结快照而非已重置的连接 state');
ok(basic.includes('ctx.lastReportSnapshot.txtReport = buildReport();')
  && basic.includes('ctx.lastReportSnapshot.evidenceJson = await buildEvidenceJson();'),
  'TXT 与 evidence@1 导出内容随本轮快照保存');
ok(basic.includes('ctx.lastReportSnapshot?.txtReport || buildReport()')
  && basic.includes('ctx.lastReportSnapshot?.evidenceJson || await buildEvidenceJson()'),
  '断连重连后基础页仍导出原会话 TXT/JSON');
ok(report.includes('snapshot?.executionPlan ?? sourceState.lastExecutionPlan ?? null'),
  '报告页使用本轮冻结的执行计划');
ok(!report.includes('aggregateOverall('),
  '报告视图不自行重新计算判定');

console.log(`report-view-state: 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
