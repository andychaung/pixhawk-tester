'use strict';

/**
 * 统一测试入口（计划 14.5）。
 *
 *   node tools/run-tests.mjs                 跑 unit + integration + regression（默认不含硬件）
 *   node tools/run-tests.mjs --group unit    只跑指定组
 *   node tools/run-tests.mjs --list          列出分组不执行
 *
 * 分组约定（14.6-6：硬件实测与模拟测试明确区分）：
 *   unit        —— 纯算法/阈值/状态转换（离线，不起 Electron）
 *   integration —— 链路级：检测执行→判定→报告、Readiness、Electron IPC/任务
 *   regression  —— P0 缺陷专用回归（14.4 七条）
 *   hardware    —— test-hardware-*.mjs（阶段 11 真机脚本；默认不跑，显式 --group hardware 才执行）
 *
 * smoke-electron-ipc.mjs（Electron 启动冒烟）不属以上组，单独执行。
 * 退出码：任一套件失败 → 非零（14.6-3）；输出明确的通过/失败数量（14.6-4）。
 * 全部套件均为离线模拟，不连接真实硬件、不写入板上数据（14.6-5）。
 */

import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const toolsDir = dirname(fileURLToPath(import.meta.url));

const REGRESSION = ['test-regression.mjs'];
const INTEGRATION = [
  'test-registry-scheduling.mjs',
  'test-report-evidence.mjs',
  'test-report-view-state.mjs',
  'test-readiness.mjs',
  'test-ardupilot.mjs',
  'test-safety-guards.mjs',
  'test-ui-stage9.mjs',
];

function classify(all) {
  const groups = { unit: [], integration: [], regression: [], hardware: [] };
  for (const f of all) {
    if (REGRESSION.includes(f)) groups.regression.push(f);
    else if (/^test-hardware-.*\.mjs$/.test(f)) groups.hardware.push(f);
    else if (INTEGRATION.includes(f) || /^test-v203-.*\.mjs$/.test(f)) groups.integration.push(f);
    else groups.unit.push(f);
  }
  return groups;
}

const args = process.argv.slice(2);
const groupIdx = args.indexOf('--group');
const wanted = groupIdx >= 0 ? args[groupIdx + 1] : null;
const listOnly = args.includes('--list');

const all = readdirSync(toolsDir)
  .filter((f) => /^test-.*\.mjs$/.test(f))
  .sort();
const groups = classify(all);

if (listOnly) {
  for (const [name, files] of Object.entries(groups)) {
    console.log(`${name}（${files.length}）：${files.join(', ') || '—'}`);
  }
  process.exit(0);
}

const GROUP_NAMES = ['unit', 'integration', 'regression'];
let selected;
if (wanted) {
  if (!groups[wanted]) {
    console.error(`未知分组：${wanted}（可选：${Object.keys(groups).join(', ')}）`);
    process.exit(2);
  }
  selected = [wanted];
} else {
  selected = GROUP_NAMES;   // 默认不含 hardware（14.6-5/6）
}

let totalPass = 0;
let totalFail = 0;
const failures = [];

for (const g of selected) {
  const files = groups[g];
  console.log(`\n=== 分组 ${g}（${files.length} 套件）===`);
  if (!files.length) {
    if (g === 'hardware') {
      console.log('硬件实测组暂无套件——阶段 11 真机验证前保持为空，不与模拟测试混同（14.6-6）。');
    } else {
      console.log('（该分组暂无套件）');
    }
    continue;
  }
  for (const f of files) {
    const r = spawnSync(process.execPath, [join(toolsDir, f)], { stdio: 'inherit' });
    const okRun = r.status === 0;
    if (okRun) totalPass += 1;
    else { totalFail += 1; failures.push(f); }
    console.log(`${okRun ? '✔' : '✘'} ${f}`);
  }
}

console.log(`\n=== 汇总：套件通过 ${totalPass} / 失败 ${totalFail}（分组：${selected.join(', ')}）===`);
if (failures.length) console.log(`失败套件：${failures.join(', ')}`);
process.exit(totalFail ? 1 : 0);
