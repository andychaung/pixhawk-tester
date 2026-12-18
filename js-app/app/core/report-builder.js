'use strict';

/**
 * 报告组装（计划 12.2 / 12.3 / 12.4）。
 *
 * - buildReport：会话 + 结果 + state → 结构化 JSON 报告（字段映射见 report-schema.js）；
 * - sealReport：对报告内容计算 SHA-256（可识别后续修改，12.4-3）；
 * - buildReportHtml：同一份数据渲染用户可读 HTML（与机器可读 JSON 同源，12.3）；
 * - 未采集数据一律 null + missingFields 标记（12.4-5），绝不虚构；
 * - 既有 txt / evidence@1 导出保持原样（12.3 兼容性），本模块只增不改。
 */

import { REPORT_SCHEMA, validateReport } from './report-schema.js';
import { aggregateOverall, aggregateLevels, LEVEL_LABELS } from './judgment-engine.js';
import { attemptsOf } from './recheck-policy.js';
import { canonicalJson, sha256Hex } from './evidence-store.js';

/**
 * 组装结构化检测报告。
 *
 * @param {{sessionId:string, startedAt:string, endedAt:string|null}} session
 * @param {Array} results 本轮结果（已 normalize，含 level/reasonCode/evidence）
 * @param {object} state 检测状态（firmware/topology/profile/hwVersion/resultHistory…）
 * @param {object} opts 补充环境：appVersion/commit/configVersion/protocolVersion/
 *   thresholdVersion/judgeStamp/fixtures/manualRecords/notes/planItems/evidenceHashes
 */
export function buildReport(session, results, state = {}, opts = {}) {
  const list = Array.isArray(results) ? results : [];
  const missingFields = [];
  const need = (v, name) => {
    if (v === null || v === undefined || v === '') { missingFields.push(name); return null; }
    return v;
  };

  const fw = state.firmware || null;
  const profile = state.profile || null;
  const history = state.resultHistory || null;
  const clonePlain = (value) => {
    if (value === null || value === undefined) return null;
    try { return JSON.parse(JSON.stringify(value)); } catch (_) { return null; }
  };
  const identityInventory = Object.values(state.sensorIdentityInventory || {});
  const identityHistory = state.sensorIdentityHistory instanceof Map
    ? [...state.sensorIdentityHistory.values()] : [];
  const identityEvents = Array.isArray(state.sensorIdentityEvents) ? state.sensorIdentityEvents : [];
  const hasReviewRecords = Array.isArray(state.manualReviewRecords);
  const manualRecords = hasReviewRecords ? state.manualReviewRecords : (opts.manualRecords ?? []);
  const manualConfirmations = hasReviewRecords ? (opts.manualRecords ?? []) : [];
  const sensorIdentity = {
    total: identityInventory.length,
    identifiedByDeviceId: identityInventory.filter((x) => Number.isInteger(x?.deviceId)).length,
    unidentified: identityInventory.filter((x) => !x?.physicalToken).length,
    changedSlots: new Set(identityEvents.map((x) => x?.slotKey).filter(Boolean)).size,
    inventory: clonePlain(identityInventory) || [],
    latestBySlot: clonePlain(identityHistory) || [],
    changes: clonePlain(identityEvents) || [],
  };
  const profileInventory = {
    profile: clonePlain(profile),
    diff: clonePlain(state.inventoryDiff),
  };
  const executionPlan = clonePlain(opts.executionPlan ?? state.lastExecutionPlan ?? null);
  if (!executionPlan) missingFields.push('executionPlan');

  const judgement = aggregateOverall(list, { planItems: opts.planItems ?? null });
  const levels = aggregateLevels(list, { planItems: opts.planItems ?? null });

  const items = list.map((r) => {
    if (!r.level) missingFields.push(`items.${r.id || r.name || '?'}.level`);
    const attempts = history ? attemptsOf(history, r.id) : [];
    return {
      id: r.id ?? null,
      group: r.groupLabel || '',
      name: r.label || r.name || r.id || '',
      level: r.level ?? null,
      status: r.status,
      required: r.required ?? null,
      durationSec: Number.isFinite(r.duration) ? r.duration : null,
      reasonCode: r.reasonCode ?? null,
      reasonText: r.reasonText ?? r.detail ?? '',
      detail: r.detail || '',
      // 6.4 阈值结构（metric/unit/warning/failure/source/validationStatus）
      threshold: r.threshold ?? null,
      // 原始数据摘要 / 关键统计量 / 数据质量（stage2 起挂在 evidence）
      evidence: r.evidence ?? null,
      recheckAttempts: attempts,
    };
  });

  const byStatus = { PASS: 0, WARN: 0, FAIL: 0, SKIP: 0, ERROR: 0 };
  for (const r of list) if (r.status in byStatus) byStatus[r.status] += 1;

  const report = {
    schema: REPORT_SCHEMA,
    sessionId: session.sessionId,
    startedAt: session.startedAt,
    endedAt: need(session.endedAt, 'endedAt'),

    board: {
      model: need(fw?.board || state.topology?.boardModel || null, 'board.model'),
      hwVersion: need(state.hwVersion || null, 'board.hwVersion'),
      identity: profile?.profileId
        ? { profileId: profile.profileId, configured: profile.configured !== false }
        : need(null, 'board.identity'),
    },
    platform: need(state.firmwareType || null, 'platform'),
    firmwareEnv: {
      firmwareVersion: need(fw?.label || null, 'firmwareEnv.firmwareVersion'),
      protocolVersion: need(opts.protocolVersion ?? null, 'firmwareEnv.protocolVersion'),
      evidence: fw?.evidence || [],
    },
    softwareEnv: {
      appVersion: need(opts.appVersion ?? null, 'softwareEnv.appVersion'),
      commit: need(opts.commit ?? null, 'softwareEnv.commit'),
      configVersion: need(opts.configVersion ?? null, 'softwareEnv.configVersion'),
    },
    profileThreshold: {
      profileId: profile?.profileId ?? null,
      profileVersion: profile?.profileVersion ?? null,
      thresholdVersion: need(opts.thresholdVersion ?? null, 'profileThreshold.thresholdVersion'),
      judgeStamp: need(opts.judgeStamp ?? null, 'profileThreshold.judgeStamp'),
    },
    // 设备身份、Profile 清单差异与执行计划：JSON/HTML 同源，未知状态不推断。
    profileInventory,
    sensorIdentity,
    executionPlan,

    judgement: {
      overall: judgement.overall,
      complete: judgement.complete,
      reasonCode: judgement.reasonCode,
      reason: judgement.reason,
      ruleStamp: need(opts.judgeStamp ?? null, 'judgement.ruleStamp'),
    },
    statistics: {
      total: list.length,
      byStatus,
      durationSec: Math.round(list.reduce((n, r) => n + (r.duration || 0), 0) * 10) / 10,
    },
    // 三级分别呈现（计划 10.4-4）：各自结论、完成率、全项完成判定
    levels,

    items,
    recheckRecords: Object.fromEntries(
      list.filter((r) => (history ? attemptsOf(history, r.id).length : 0) > 1)
        .map((r) => [r.id, attemptsOf(history, r.id)]),
    ),
    manualRecords: clonePlain(manualRecords) || [],
    manualConfirmations: clonePlain(manualConfirmations) || [],
    notes: opts.notes ?? '',
    fixtures: need(opts.fixtures ?? null, 'fixtures'),

    // 原始/判定分仓哈希（evidence-store，12.4-3）
    evidenceHashes: opts.evidenceHashes ?? null,
    missingFields,
  };

  return report;
}

/** 封印报告：对内容计算 SHA-256（12.4-3 识别后续修改）。 */
export async function sealReport(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new TypeError('报告必须是对象');
  }
  const { hashes: _previousSeal, ...body } = report;
  const contentHash = await sha256Hex(canonicalJson(body));
  report.hashes = {
    reportSha256: contentHash,
    algorithm: 'SHA-256',
    scope: 'canonical-json(report_without_hashes)',
    sealedAt: new Date().toISOString(),
  };
  return report;
}

/** Verify the report digest without mutating the supplied report. */
export async function verifySealedReport(report) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return { status: 'INVALID_REPORT', verified: false, message: '报告必须是对象' };
  }
  const seal = report.hashes;
  if (!seal) return { status: 'UNSEALED', verified: false, message: '报告未封印' };
  if (seal.algorithm !== 'SHA-256'
    || (seal.scope !== undefined && seal.scope !== 'canonical-json(report_without_hashes)')
    || !/^[0-9a-f]{64}$/i.test(seal.reportSha256 || '')) {
    return { status: 'INVALID_INTEGRITY_METADATA', verified: false, message: '报告摘要元数据无效' };
  }
  const { hashes: _seal, ...body } = report;
  let actual;
  try { actual = await sha256Hex(canonicalJson(body)); }
  catch (error) {
    return { status: 'INTEGRITY_UNAVAILABLE', verified: false, message: error?.message || String(error) };
  }
  const verified = actual.toLowerCase() === seal.reportSha256.toLowerCase();
  return {
    status: verified ? 'VERIFIED' : 'INTEGRITY_MISMATCH',
    verified,
    message: verified ? '报告 SHA-256 完整性校验通过' : '报告内容与封印摘要不一致',
    digest: seal.reportSha256,
  };
}

// --------------------------------------------------------------------------
// HTML 渲染（12.3 用户可读；与 JSON 同源，不重新计算任何判定）
// --------------------------------------------------------------------------

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const STATUS_CLASS = { PASS: 's-pass', WARN: 's-warn', FAIL: 's-fail', SKIP: 's-skip', ERROR: 's-error' };

function levelLine(lv) {
  const rate = lv.rate === null || lv.rate === undefined ? '—' : `${Math.round(lv.rate * 100)}%`;
  return `<div class="level-card">
    <div class="level-name">${esc(lv.label)}</div>
    <div class="badge ${STATUS_CLASS[lv.overall] || ''}">${esc(lv.overall)}</div>
    <div class="rate">完成率 ${rate}（${lv.executed}/${lv.planned}）</div>
  </div>`;
}

function missingLine(name) {
  return `<li><code>${esc(name)}</code> —— 未采集，明确标记缺失</li>`;
}

export function buildReportHtml(report) {
  const m = (v) => (v === null || v === undefined ? '<span class="missing">未采集</span>' : esc(v));
  const itemsHtml = report.items.map((it) => {
    const th = it.threshold
      ? `<pre>${esc(JSON.stringify(it.threshold, null, 2))}</pre>`
      : '<span class="missing">未记录阈值</span>';
    const ev = it.evidence
      ? `<pre>${esc(JSON.stringify(it.evidence, null, 2))}</pre>`
      : '<span class="missing">无原始数据摘要</span>';
    const rc = (it.recheckAttempts || []).length > 1
      ? `<p>复测 ${it.recheckAttempts.length} 次：${it.recheckAttempts.map((a) => esc(a.status)).join(' → ')}</p>`
      : '';
    return `<details class="item ${STATUS_CLASS[it.status] || ''}">
      <summary>
        <span class="badge ${STATUS_CLASS[it.status] || ''}">${esc(it.status)}</span>
        <span class="name">${esc(it.name)}</span>
        <span class="lvl">${esc(it.level || '未标级')}</span>
        <span class="req">${it.required === false ? '可选' : '必需'}</span>
        <span class="why">${esc(it.reasonText)}</span>
      </summary>
      <div class="body">
        <p>${esc(it.detail)}</p>
        <p>原因码：<code>${esc(it.reasonCode)}</code>${it.durationSec !== null ? ` · 耗时 ${esc(it.durationSec)} s` : ''}</p>
        <h4>判定阈值（实际生效）</h4>${th}
        <h4>原始数据摘要 / 数据质量</h4>${ev}
        ${rc}
      </div>
    </details>`;
  }).join('\n');

  const missingHtml = report.missingFields.length
    ? `<div class="warn-box"><strong>以下数据未采集（明确标记缺失，不虚构）：</strong><ul>${report.missingFields.map(missingLine).join('')}</ul></div>`
    : '';
  const profileInventoryHtml = `<h2>Profile 与预期/实际设备清单</h2><pre>${esc(JSON.stringify(report.profileInventory, null, 2))}</pre>`;
  const sensorIdentityHtml = `<h2>逐实例传感器身份与变化记录</h2><pre>${esc(JSON.stringify(report.sensorIdentity, null, 2))}</pre>`;
  const executionPlanHtml = report.executionPlan
    ? `<h2>检测计划执行状态</h2><pre>${esc(JSON.stringify(report.executionPlan, null, 2))}</pre>`
    : '<h2>检测计划执行状态</h2><p class="missing">未采集，无法区分未选择与已选择未执行</p>';
  const manualRecords = [
    ...(Array.isArray(report.manualRecords) ? report.manualRecords : []),
    ...(Array.isArray(report.manualConfirmations) ? report.manualConfirmations : []),
  ];
  const manualRecordsHtml = `<h2>人工复核/豁免审计（不覆盖原始判定）</h2>`
    + (manualRecords.length
      ? `<table><thead><tr><th>时间</th><th>检测项</th><th>动作</th><th>操作员</th><th>复核人</th><th>原因</th></tr></thead><tbody>${manualRecords.map((r) =>
        `<tr><td>${esc(r.at || r.createdAt || '—')}</td><td>${esc(r.itemId || r.testId || '—')}</td><td>${esc(r.action || 'REVIEW')}</td><td>${esc(r.operator || '—')}</td><td>${esc(r.reviewer || '—')}</td><td>${esc(r.reason || r.note || '—')}</td></tr>`
      ).join('')}</tbody></table>`
      : '<p>无人工复核记录。</p>');

  const completionBox = report.levels?.fullCompletion === false
    ? `<div class="warn-box"><strong>不能宣称全项目完成：</strong>${esc(report.levels.fullCompletionReason || '')}</div>`
    : '';

  const hashLines = [
    report.hashes?.reportSha256 ? `<li>报告内容 SHA-256：<code>${esc(report.hashes.reportSha256)}</code></li>` : '',
    report.evidenceHashes?.raw ? `<li>原始证据仓 SHA-256：<code>${esc(report.evidenceHashes.raw)}</code></li>` : '',
    report.evidenceHashes?.verdicts ? `<li>判定证据仓 SHA-256：<code>${esc(report.evidenceHashes.verdicts)}</code></li>` : '',
  ].filter(Boolean).join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Pixhawk 检测报告 ${esc(report.sessionId)}</title>
<style>
  body { font-family: "Segoe UI", "Microsoft YaHei", sans-serif; margin: 24px auto; max-width: 960px; color: #1c2733; }
  h1 { font-size: 22px; } h2 { font-size: 16px; margin-top: 28px; border-bottom: 1px solid #dde3ea; padding-bottom: 4px; }
  .meta { display: grid; grid-template-columns: 160px 1fr; gap: 4px 12px; font-size: 13px; margin: 12px 0; }
  .meta dt { color: #5b6b7c; } .meta dd { margin: 0; }
  .badge { display: inline-block; min-width: 62px; text-align: center; border-radius: 4px; padding: 2px 8px; font-size: 12px; font-weight: 600; color: #fff; }
  .s-pass { background: #2e9e5b; } .s-warn { background: #d99a1a; } .s-fail { background: #d24545; }
  .s-skip { background: #8a97a5; } .s-error { background: #e2701a; }
  .levels { display: flex; gap: 12px; margin: 14px 0; }
  .level-card { flex: 1; border: 1px solid #dde3ea; border-radius: 8px; padding: 12px; text-align: center; }
  .level-name { font-weight: 600; margin-bottom: 6px; } .rate { font-size: 12px; color: #5b6b7c; margin-top: 6px; }
  .overall { font-size: 15px; margin: 10px 0; }
  .warn-box { background: #fff7e6; border: 1px solid #f0d090; border-radius: 6px; padding: 10px 14px; font-size: 13px; margin: 12px 0; }
  .warn-box ul { margin: 6px 0 0 18px; }
  .item { border: 1px solid #dde3ea; border-radius: 6px; margin: 8px 0; padding: 8px 12px; }
  .item summary { cursor: pointer; display: flex; gap: 10px; align-items: center; flex-wrap: wrap; font-size: 13px; }
  .item .name { font-weight: 600; } .item .lvl, .item .req { color: #5b6b7c; font-size: 12px; }
  .item .why { color: #333; font-size: 12px; flex: 1; min-width: 200px; }
  .item .body { margin-top: 8px; font-size: 13px; }
  .item pre { background: #f6f8fa; border-radius: 6px; padding: 8px; overflow: auto; font-size: 12px; }
  .missing { color: #a3620f; font-style: italic; }
  table.stats td, table.stats th { border: 1px solid #dde3ea; padding: 4px 12px; font-size: 13px; }
  code { background: #f0f3f6; padding: 1px 5px; border-radius: 4px; font-size: 12px; }
  footer { margin-top: 26px; font-size: 12px; color: #5b6b7c; }
</style>
</head>
<body>
<h1>Pixhawk 产线检测报告</h1>
<dl class="meta">
  <dt>会话 ID</dt><dd><code>${esc(report.sessionId)}</code></dd>
  <dt>开始 / 结束</dt><dd>${esc(report.startedAt)} → ${m(report.endedAt)}</dd>
  <dt>板型号 / 硬件版本</dt><dd>${m(report.board.model)} / ${m(report.board.hwVersion)}</dd>
  <dt>平台</dt><dd>${m(report.platform)}</dd>
  <dt>固件 / 协议</dt><dd>${m(report.firmwareEnv.firmwareVersion)} / ${m(report.firmwareEnv.protocolVersion)}</dd>
  <dt>软件版本 / 提交号 / 配置</dt><dd>${m(report.softwareEnv.appVersion)} / ${m(report.softwareEnv.commit)} / ${m(report.softwareEnv.configVersion)}</dd>
  <dt>Profile / 阈值版本</dt><dd>${m(report.profileThreshold.profileId)} v${m(report.profileThreshold.profileVersion)} / 判据 ${m(report.profileThreshold.judgeStamp)}</dd>
</dl>

<div class="overall">总体结论：<span class="badge ${STATUS_CLASS[report.judgement.overall] || ''}">${esc(report.judgement.overall)}</span>
  —— ${esc(report.judgement.reason)}</div>

<h2>三级检测（分别呈现，互不代表）</h2>
<div class="levels">${[report.levels.levels.basic, report.levels.levels.deep, report.levels.levels.dynamic].map(levelLine).join('')}</div>
${completionBox}

${profileInventoryHtml}
${sensorIdentityHtml}
${executionPlanHtml}
${manualRecordsHtml}

<h2>统计</h2>
<table class="stats"><tr><th>总数</th><th>PASS</th><th>WARN</th><th>FAIL</th><th>SKIP</th><th>ERROR</th><th>总耗时</th></tr>
<tr><td>${report.statistics.total}</td><td>${report.statistics.byStatus.PASS}</td><td>${report.statistics.byStatus.WARN}</td>
<td>${report.statistics.byStatus.FAIL}</td><td>${report.statistics.byStatus.SKIP}</td><td>${report.statistics.byStatus.ERROR}</td>
<td>${report.statistics.durationSec} s</td></tr></table>

${missingHtml}

<h2>检测项（展开查看证据）</h2>
${itemsHtml}

<h2>证据哈希（识别后续修改）</h2>
<ul>${hashLines || '<li class="missing">未封印（未采集）</li>'}</ul>

<footer>本报告由 Pixhawk 产线检测工具生成 · schema ${esc(report.schema)} · 与机器可读 JSON 同源渲染 · 判据 ${esc(report.profileThreshold.judgeStamp || '未记录')}</footer>
</body>
</html>`;
}

export { validateReport };
