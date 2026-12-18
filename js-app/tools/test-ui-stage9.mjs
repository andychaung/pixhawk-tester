'use strict';

// 离线自检：界面与操作流程改造（工程化改造计划 阶段 9 / 计划 13）。
// 验收（13.6）：
//   1 用户能清楚区分检测未执行 / 检测失败 / 检测不适用
//   2 每个异常结果能展开查看原因
//   3 高级检测具备明确操作指导
//   4 界面不会自行覆盖核心判定结果（只读渲染）
//   5 基础、深度、高级三级结果独立呈现
// 视图层无法在 Node 里起 DOM，沿用 p203 模式：渲染接线做静态断言。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const app = join(here, '..', 'app');
const read = (p) => readFileSync(join(app, p), 'utf8');

let pass = 0;
let fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; return; }
  fail++;
  console.error(`  ✗ ${msg}`);
}
function has(src, needle, msg) {
  ok(src.includes(needle), msg || `包含「${needle}」`);
}

const html = read('index.html');
const renderer = read('renderer.js');
const basic = read('views/basic.js');
const report = read('views/report.js');
const detail = read('views/test-detail.js');
const advanced = read('views/advanced.js');
const guided = read('views/guided.js');
const css = read('styles/app.css');
const overlay = read('ui/overlay.js');
const flash = read('views/flash.js');
const lightCss = read('styles/theme-light.css');
const smoke = readFileSync(join(here, 'smoke-electron-ipc.mjs'), 'utf8');

console.log('— 全页面导航与功能入口完整性 —');
for (const [view, label] of [
  ['basic', '基础测试'], ['advanced', '高级测试'], ['report', '检测报告'], ['flash', '固件烧录'],
]) {
  has(html, `data-view="${view}"`, `${label}导航入口保留`);
  has(html, `id="view-${view}"`, `${label}页面容器保留`);
}
has(renderer, 'views.basic = createBasicView', '基础测试视图挂载');
has(renderer, 'views.advanced = createAdvancedView', '高级动态测试视图挂载');
has(renderer, 'views.report = createReportView', '报告视图挂载');
has(renderer, 'views.flash = createFlashView', '固件烧录视图挂载');
has(advanced, 'for (const test of DYNAMIC_TESTS)', '高级页按动态测试注册表生成全部卡片');
has(advanced, 'cardNodes.set(test.id', '高级测试卡片保留逐项进入入口');
has(advanced, "catChips.set('all', allChip)", '高级页保留全部分类筛选');
has(advanced, 'DYNAMIC_CATEGORIES', '高级测试分类入口由注册表驱动');
has(flash, 'createFlashView', '固件烧录页实现仍可访问');
has(flash, 'dfuLaneCard', 'DFU 烧录通道仍挂载');
has(flash, 'serialLaneCard', '串口烧录通道仍挂载');
has(flash, 'stlinkLaneCard', 'ST-LINK 烧录通道仍挂载');
has(flash, 'stlinkProbeStarted', 'ST-LINK 探测采用延迟初始化');
has(flash, 'if (!stlinkProbeStarted)', '仅进入固件页时启动只读探测');
has(lightCss, 'html[data-theme="light"]', '浅色主题覆盖仍保留');
has(smoke, 'appReady: Boolean', 'Electron 启动回归等待全部视图挂载后再断言');
has(smoke, "#view-advanced .adv-card", 'Electron 回归检查高级动态测试卡片');
has(css, '@media', '响应式布局断点仍保留');

console.log('— 报告页接线（13.5） —');
has(html, 'data-view="report"', '导航有报告页签');
has(html, 'id="view-report"', '有报告视图容器');
has(renderer, "import { createReportView } from './views/report.js'", 'renderer 导入报告视图');
has(renderer, 'views.report = createReportView', 'renderer 挂载报告视图');
has(report, 'buildReport(', '组装结构化报告');
has(report, 'sealReport(', '导出前封印哈希');
has(report, 'buildReportHtml(', '导出 HTML（12.3 双格式）');
has(report, "ext: isHtml ? 'html' : 'json'", 'saveReport 带扩展名');
has(report, 'lastResults', '读取 basic 页同一份结果（不重算判定）');
has(report, '不能宣称全项目完成', '全项完成警示（10.4-3）');
has(report, 'missingFields', '缺失数据明示（12.4-5）');
has(report, '会话 ID', '追溯入口：会话 ID（13.5-5）');
has(report, 'SHA-256', '追溯入口：证据哈希');
has(report, 'levelCard(report.levels.levels.basic', '基础级独立呈现');
has(report, 'levelCard(report.levels.levels.deep', '深度级独立呈现');
has(report, 'levelCard(report.levels.levels.dynamic', '高级级独立呈现');
has(report, '摘要', '失败/警告/未完成摘要（13.5-3）');
has(report, 'report-device-grid', '报告首屏展示设备/固件/Profile/判据摘要');
has(report, 'SKIP', '报告摘要区分跳过与通过');
ok(report.includes("h('details'") || report.includes('<details'), '单项证据可展开（13.5-4）');
has(report, '未采集', '缺失字段 UI 标记未采集');
ok(/导出 JSON/.test(report) && /导出 HTML/.test(report), '双格式导出按钮');
has(report, '记录人工复核', '报告页提供人工复核记录入口');
has(report, 'WAIVER_APPROVED', '人工豁免批准仅留痕');
has(report, '不覆盖原始判定', '人工复核明确不得改判');
has(report, 'appendManualReviewRecord', '人工复核使用追加式记录 API');

console.log('— 13.6-4：界面只读，不覆盖判定 —');
for (const [name, src] of [['report.js', report], ['test-detail.js', detail]]) {
  const assigns = src.match(/\.status\s*=[^=]/g) || [];
  eq0(assigns.length, `${name} 无 .status 赋值（只读渲染）`);
}
function eq0(n, msg) { ok(n === 0, `${msg}（实际 ${n} 处）`); }

console.log('— 单项详情组件（13.3 / 13.6-2） —');
has(detail, 'renderTestDetail', '组件导出');
has(detail, '判定阈值', '显示阈值（13.3）');
has(detail, 'warning', '阈值含警告线');
has(detail, 'failure', '阈值含判坏线');
has(detail, '实际测量值与统计量', '显示实际测量值（13.3）');
has(detail, '数据质量', '显示数据质量（13.3）');
has(detail, '复测记录', '显示复测记录（12.2-12）');
has(detail, '复测本项', '复测入口（13.3 允许复测）');
has(detail, '不覆盖初次结果', '复测不覆盖证据的说明');
has(detail, '未采集（明确标记缺失）', '缺失数据明确标记');

console.log('— 基础检测界面（13.2） —');
has(basic, "import { renderTestDetail } from './test-detail.js'", '详情接入组件');
has(basic, 'unrunRow', '未执行行渲染');
has(basic, "text: '未执行'", '未执行状态独立文案（≠SKIP 不适用）');
has(basic, '本轮未勾选（可选项', '可选项未执行的说明');
has(basic, '必需项未执行时总体判 INCOMPLETE', '未执行 ≠ 失败的说明（13.6-1）');
has(basic, 'nameCell', '名称单元格（必需/可选标）');
has(basic, 'device-overview', '首页首屏设备识别/准备总览');
has(basic, "makeStat('错误', 'error')", 'ERROR 与硬件 FAIL 分开展示');
has(basic, "setFilter('error')", 'ERROR 有独立筛选入口');
has(basic, "setFilter('pass')", 'PASS 有独立筛选入口');
has(basic, "setFilter('skip')", 'SKIP 有独立筛选入口');
has(basic, "setFilter('unrun')", '未执行项目有独立筛选入口');
has(basic, 'const showUnrun = filter === \'all\' || filter === \'unrun\'', '未执行项在全部/未执行筛选中可见');
has(basic, 'item.required === false', '检测清单逐项标记必需/可选');
has(basic, 'group-select-btn', '分组提供明确的全选/清空按钮');
has(basic, 'group-collapse-btn', '分组提供独立展开/收起按钮');
has(basic, 'item.preconditions', '逐项前置条件支持数组提示');
has(basic, "'可选'", '可选标签（13.2-3 视觉区分）');
has(basic, "'必需'", '必需标签（未执行必需项醒目）');
has(basic, 'invBanner', '设备缺失提示条（13.2-4）');
has(basic, 'inventoryDiff', '缺失数据来自 Profile 预期清单');
has(basic, 'updateInventoryBanner', '缺失提示随结果刷新');
has(basic, 'createSession(', '会话建档（12.2-1）');
has(basic, 'endSession(', '会话收口（12.2-2）');
has(basic, 'ctx.state.lastPlan', '计划挂 state（报告完成率分母）');
has(basic, 'recheckOne', '单项复测函数');
has(basic, 'attemptsOf', '详情带复测历史');
ok(/runSelected\(ctx\.conn, ctx\.state, \[id\]/.test(basic), '复测只跑选中单项');
has(basic, '不隐藏未执行项', '注释明确不隐藏未执行项');

console.log('— 高级检测操作指导（13.4 / 13.6-3） —');
ok(guided.includes('confirmDialog'), '引导流程有安全确认');
ok(advanced.includes('confirmDialog'), '高级页有危险操作确认');
ok(advanced.includes('剩余'), '采集过程显示剩余时间/步骤');
ok(advanced.includes('createManualRecord'), '人工确认结果单独记录（13.4-5）');
ok(guided.includes('placementCheck') || guided.includes('放置') || guided.includes('placement'),
  '引导流程有放置/完成条件检查（13.4-2 数据是否足够）');

console.log('— 模态框键盘可访问性 —');
has(overlay, 'firstFormField', '模态框打开后焦点进入表单');
has(overlay, 'onModalKeydown', 'Tab/Shift+Tab 焦点限制在模态框');
has(overlay, 'previousFocus.focus()', '关闭后焦点返回触发控件');

console.log('— 样式落位 —');
has(css, '.inv-banner', '缺失提示样式');
has(css, '.opt-tag', '可选标样式');
has(css, '.row-unrun', '未执行行样式');
has(css, '.status-pill.unrun', '未执行状态胶囊样式');
has(css, '.level-card', '三级卡片样式');
has(css, '.td-section', '详情组件样式');
has(css, '.report-item', '报告单项展开样式');
has(css, '.device-overview', '设备总览卡片样式');
has(css, '.stat.error', 'ERROR 计数样式');
has(css, '.manual-review-form', '人工复核表单样式');
has(css, '.report-device-grid', '报告设备元数据网格样式');

console.log(`\nui-stage9: 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
