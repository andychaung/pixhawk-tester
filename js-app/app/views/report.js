'use strict';

/**
 * 检测报告界面（计划 13.5）：
 *   - 展示整机总体结果，分别展示基础/深度/高级三个等级；
 *   - 失败项、警告项与未完成项摘要；
 *   - 展开单项证据和原始数据摘要（只读，不覆盖判定，13.6-4）；
 *   - 报告导出（JSON / HTML 同源）与检测记录追溯入口（会话 ID + 哈希）。
 * 数据来源与 basic 页同一份 state（lastResults / lastPlan / reportSession），
 * 本页不重新计算任何判定。
 */

import { ctx } from '../ui/session.js';
import { h, clear, statusText } from '../ui/dom.js';
import { toast, showModal } from '../ui/overlay.js';
import { buildReport, sealReport, buildReportHtml } from '../core/report-builder.js';
import { appendManualReviewRecord } from '../core/manual-review.js';
import { sealEvidencePayload } from '../core/evidence-integrity.js';
import { createSession } from '../core/test-session.js';
import { FW } from '../core/fwdetect.js';
import { RULE_STAMP, AP_RULE_STAMP } from './basic.js';

const STATUS_CLASS = { PASS: 's-pass', WARN: 's-warn', FAIL: 's-fail', SKIP: 's-skip', ERROR: 's-error' };

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function missingSpan(v) {
  return v === null || v === undefined || v === ''
    ? '<span class="muted">未采集</span>'
    : esc(v);
}

function fileStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function createReportView(root) {
  const title = h('h3', { text: '检测报告' });
  const refreshBtn = h('button', { class: 'btn sm ghost', text: '↻ 刷新' });
  const reviewBtn = h('button', { class: 'btn sm ghost', text: '记录人工复核' });
  const exportJsonBtn = h('button', { class: 'btn sm', text: '导出 JSON' });
  const exportHtmlBtn = h('button', { class: 'btn sm primary', text: '导出 HTML' });
  const body = h('div', { class: 'report-body' });
  const head = h('div', { class: 'results-head' },
    title, h('div', { class: 'spacer' }), refreshBtn, reviewBtn, exportJsonBtn, exportHtmlBtn);
  root.append(h('div', { class: 'card results-card' }, head, body));

  let lastReport = null;

  /** 用 basic 页同一份数据组装报告（不重算判定）。 */
  async function compose() {
    // Prefer the frozen last-run snapshot: ctx.state is intentionally reset on
    // disconnect/reconnect, but report history must remain available.
    const snapshot = ctx.lastReportSnapshot || null;
    const sourceState = snapshot?.state || ctx.state;
    const results = snapshot?.results || sourceState?.lastResults || [];
    if (!results.length) return null;
    const session = snapshot?.session || sourceState.reportSession || createSession({ port: ctx.portLabel });
    const display = session.endedAt ? session : { ...session, endedAt: new Date().toISOString() };
    let info = null;
    try { info = await window.native.appInfo(); } catch (_) { /* 缺失即标记 */ }
    const isAp = sourceState.firmwareType === FW.ARDUPILOT;
    return buildReport(display, results, sourceState, {
      appVersion: info?.version ?? null,
      commit: info?.commit ?? null,
      configVersion: null,
      protocolVersion: isAp ? 'MAVLink2' : 'uorb+nsh',
      thresholdVersion: isAp ? `AP ${AP_RULE_STAMP}` : null,
      judgeStamp: isAp ? AP_RULE_STAMP : RULE_STAMP,
      fixtures: null,
      planItems: snapshot?.planItems ?? sourceState.lastPlan?.items ?? null,
      executionPlan: snapshot?.executionPlan ?? sourceState.lastExecutionPlan ?? null,
      manualRecords: sourceState.manualReviewRecords ?? [],
      notes: '',
    });
  }

  function openManualReviewDialog() {
    if (!lastReport?.items?.length) { toast('没有可关联的检测项', 'warn'); return; }
    const itemSelect = h('select', { class: 'select' },
      ...lastReport.items.map((item) => h('option', {
        value: item.id,
        text: `${item.name || item.id}（${item.status}）`,
      })));
    const actionSelect = h('select', { class: 'select' },
      h('option', { value: 'ACKNOWLEDGED', text: '已知悉' }),
      h('option', { value: 'RETEST_REQUESTED', text: '要求复测' }),
      h('option', { value: 'WAIVER_REQUESTED', text: '申请豁免' }),
      h('option', { value: 'WAIVER_APPROVED', text: '批准豁免（仅留痕）' }),
      h('option', { value: 'WAIVER_REJECTED', text: '驳回豁免' }));
    const operatorInput = h('input', { class: 'input', type: 'text', placeholder: '操作员标识/工号' });
    const reviewerInput = h('input', { class: 'input', type: 'text', placeholder: '审批/复核人标识（批准或驳回时必填）' });
    const reasonInput = h('textarea', { class: 'input', rows: 4, placeholder: '填写复核原因、依据或后续处理要求' });
    const form = h('div', { class: 'manual-review-form' },
      h('div', { class: 'manual-review-warning', text: '人工复核仅追加审计记录。批准豁免也不会把 FAIL 改成 PASS，不会改变必需项或总体判定。' }),
      h('div', { class: 'field' }, h('label', { text: '关联检测项' }), itemSelect),
      h('div', { class: 'field' }, h('label', { text: '复核动作' }), actionSelect),
      h('div', { class: 'field' }, h('label', { text: '操作员（必填）' }), operatorInput),
      h('div', { class: 'field' }, h('label', { text: '复核人' }), reviewerInput),
      h('div', { class: 'field' }, h('label', { text: '原因/依据（必填）' }), reasonInput));
    let handle;
    const cancel = h('button', { class: 'btn', text: '取消', onclick: () => handle.close() });
    const save = h('button', { class: 'btn primary', text: '追加审计记录', onclick: async () => {
      try {
        const snapshot = ctx.lastReportSnapshot || null;
        const sourceState = snapshot?.state || ctx.state;
        const previous = sourceState.manualReviewRecords || [];
        const next = appendManualReviewRecord(previous, {
          itemId: itemSelect.value,
          action: actionSelect.value,
          operator: operatorInput.value,
          reviewer: reviewerInput.value,
          reason: reasonInput.value,
        });
        ctx.state.manualReviewRecords = next;
        if (snapshot) {
          const nextState = { ...snapshot.state, manualReviewRecords: next };
          let txtReport = snapshot.txtReport || '';
          const manualText = [
            `人工复核记录：${next.length} 条（仅审计留痕，不覆盖原始判定）`,
            ...next.map((record) =>
              `  - ${record.at} | ${record.itemId} | ${record.action} | ${record.operator} | ${record.reason}`),
          ].join('\n');
          if (txtReport) {
            const cleanText = txtReport.replace(/\n人工复核记录：[\s\S]*?(?=\n完整性说明：|$)/, '');
            const integrityAt = cleanText.indexOf('\n完整性说明：');
            txtReport = integrityAt >= 0
              ? `${cleanText.slice(0, integrityAt).trimEnd()}\n${manualText}${cleanText.slice(integrityAt)}`
              : `${cleanText.trimEnd()}\n${manualText}`;
          }
          let evidenceJson = snapshot.evidenceJson || null;
          try {
            if (evidenceJson) {
              const payload = JSON.parse(evidenceJson);
              delete payload.integrity;
              payload.manualReviewRecords = next;
              payload.schemaExtensions = [...new Set([...(payload.schemaExtensions || []), 'manual-review-records@1'])];
              evidenceJson = await sealEvidencePayload(payload);
            }
          } catch (error) {
            toast(`人工复核已记录，但 evidence@1 快照未能重新封印：${error?.message || error}`, 'warn', 5200);
          }
          ctx.lastReportSnapshot = {
            ...snapshot,
            state: nextState,
            txtReport,
            evidenceJson,
          };
        }
        handle.close();
        toast('人工复核记录已追加；原始检测结论未改变', 'ok');
        await renderLive();
      } catch (error) {
        toast(`记录失败：${error?.message || error}`, 'err');
      }
    } });
    handle = showModal({
      title: '追加人工复核记录',
      subtitle: '审计留痕，不覆盖检测结论',
      body: form,
      footer: h('div', { class: 'modal-foot' }, cancel, h('div', { class: 'spacer' }), save),
      wide: true,
    });
  }

  function levelCard(lv) {
    const rate = lv.rate === null || lv.rate === undefined ? '—' : `${Math.round(lv.rate * 100)}%`;
    return h('div', { class: 'level-card' },
      h('div', { class: 'level-name', text: lv.label }),
      h('span', { class: `status-pill ${String(lv.overall).toLowerCase()}`, text: lv.overall }),
      h('div', { class: 'rate muted', text: `完成率 ${rate}（${lv.executed}/${lv.planned}）` }));
  }

  function itemDetails(it) {
    const kv = [];
    kv.push(h('div', { text: `原因码：${it.reasonCode || '—'} — ${it.reasonText || '—'}` }));
    if (it.threshold) kv.push(h('pre', { text: `阈值：${JSON.stringify(it.threshold, null, 2)}` }));
    if (it.evidence) kv.push(h('pre', { text: `证据：${JSON.stringify(it.evidence, null, 2)}` }));
    else kv.push(h('div', { class: 'muted small', text: '原始数据摘要：未采集（明确标记缺失）' }));
    if ((it.recheckAttempts || []).length > 1) {
      kv.push(h('div', { class: 'muted small',
        text: `复测 ${it.recheckAttempts.length} 次：${it.recheckAttempts.map((a) => a.status).join(' → ')}` }));
    }
    return h('details', { class: `report-item ${STATUS_CLASS[it.status] || ''}` },
      h('summary', {},
        h('span', { class: `status-pill ${String(it.status).toLowerCase()}`, text: statusText(it.status) }),
        h('b', { text: it.name || it.id || '' }),
        h('span', { class: 'muted small', text: `${it.level || '未标级'} · ${it.required === false ? '可选' : '必需'}` }),
        h('span', { class: 'small', text: it.reasonText || '' })),
      h('div', { class: 'ri-body' }, ...kv));
  }

  async function renderLive() {
    clear(body);
    const report = await compose();
    lastReport = report;
    reviewBtn.disabled = !report?.items?.length;
    exportJsonBtn.disabled = !report;
    exportHtmlBtn.disabled = !report;
    if (!report) {
      body.append(h('div', { class: 'empty-note', text: '还没有检测结果——先到「基础测试」运行一轮，再回本页查看报告。' }));
      return;
    }

    // 整机总体 + 三级分别呈现（13.5-1/2）
    body.append(h('div', { class: 'report-overall' },
      h('span', { class: `status-pill ${String(report.judgement.overall).toLowerCase()}`, text: report.judgement.overall }),
      h('b', { text: report.judgement.reason })));
    body.append(h('div', { class: 'levels' },
      levelCard(report.levels.levels.basic),
      levelCard(report.levels.levels.deep),
      levelCard(report.levels.levels.dynamic)));
    body.append(h('div', { class: 'report-device-grid' },
      ...[
        ['固件', report.firmwareEnv?.firmwareVersion || report.platform || '未采集'],
        ['板型', report.board?.model || '未采集'],
        ['硬件版本', report.board?.hwVersion ? JSON.stringify(report.board.hwVersion) : '未采集'],
        ['Profile', report.profileThreshold?.profileId || '未匹配/未确认'],
        ['Profile 版本', report.profileThreshold?.profileVersion || '未采集'],
        ['判据版本', report.profileThreshold?.judgeStamp || report.judgement?.ruleStamp || '未采集'],
        ['设备身份实例', String(report.sensorIdentity?.total ?? 0)],
        ['执行计划项', String(report.executionPlan?.length ?? 0)],
      ].map(([label, value]) => h('div', { class: 'report-device-cell' },
        h('small', { text: label }), h('b', { text: value })))));
    if (report.levels.fullCompletion === false) {
      body.append(h('div', { class: 'inv-banner',
        text: `不能宣称全项目完成：${report.levels.fullCompletionReason}` }));
    }

    // 失败 / 警告 / 未完成摘要（13.5-3）
    const fails = report.items.filter((i) => i.status === 'FAIL');
    const errs = report.items.filter((i) => i.status === 'ERROR');
    const warns = report.items.filter((i) => i.status === 'WARN');
    const unrun = ['basic', 'deep', 'dynamic']
      .flatMap((k) => (report.levels.levels[k].requiredUnexecuted || [])
        .map((r) => `${report.levels.levels[k].label}: ${r.id || r}`));
    const sumLines = [
      fails.length ? `失败 ${fails.length} 项：${fails.map((i) => i.name).join('、')}` : '',
      errs.length ? `检测错误 ${errs.length} 项：${errs.map((i) => i.name).join('、')}（程序状态，非硬件故障）` : '',
      warns.length ? `警告 ${warns.length} 项：${warns.map((i) => i.name).join('、')}` : '',
      (report.statistics?.byStatus?.SKIP || 0) ? `跳过 ${report.statistics.byStatus.SKIP} 项（不适用/未满足条件，非通过）` : '',
      unrun.length ? `未完成（必需项未执行）：${unrun.join('、')}` : '',
    ].filter(Boolean);
    body.append(h('div', { class: 'summary-box' },
      h('b', { text: '摘要' }),
      ...(sumLines.length ? sumLines.map((t) => h('div', { text: t })) : [h('div', { text: '无失败、无警告、无未完成必需项。' })])));

    // 缺失数据明确标记（12.4-5）
    if (report.missingFields.length) {
      body.append(h('div', { class: 'inv-banner',
        text: `以下数据未采集（明确标记缺失，不虚构）：${report.missingFields.join('、')}` }));
    }

    // 检测记录追溯入口（13.5-5）：会话 ID + 证据哈希
    const trace = [
      `会话 ID：${report.sessionId}`,
      `开始 / 结束：${report.startedAt} → ${report.endedAt || '未结束'}`,
      report.evidenceHashes?.raw ? `原始证据仓 SHA-256：${report.evidenceHashes.raw}` : '证据仓哈希：未封印',
      report.evidenceHashes?.verdicts ? `判定证据仓 SHA-256：${report.evidenceHashes.verdicts}` : '',
    ].filter(Boolean);
    body.append(h('div', { class: 'summary-box trace' }, h('b', { text: '追溯' }),
      ...trace.map((t) => h('div', { class: 'mono small', text: t }))));

    const manualRecords = report.manualRecords || [];
    body.append(h('div', { class: 'summary-box manual-review-list' },
      h('b', { text: `人工复核/豁免审计（${manualRecords.length} 条；不覆盖原始判定）` }),
      ...(manualRecords.length
        ? manualRecords.map((record) => h('div', { class: 'manual-review-row' },
          h('b', { text: `${record.action} · ${record.itemId}` }),
          h('span', { class: 'muted small', text: `${record.at} · 操作员 ${record.operator}${record.reviewer ? ` · 复核人 ${record.reviewer}` : ''}` }),
          h('p', { text: record.reason })))
        : [h('div', { class: 'muted small', text: '暂无人工复核记录。' })])));

    // 单项证据展开（13.5-4）
    body.append(h('h4', { class: 'report-sub', text: `检测项（${report.items.length}，点击展开证据）` }));
    for (const it of report.items) body.append(itemDetails(it));
  }

  async function exportReport(kind) {
    if (!lastReport) { toast('还没有可导出的报告——先运行一轮检测', 'warn'); return; }
    const report = await compose();          // 导出时重新组装（含当前时间），再封印
    if (!report) { toast('还没有可导出的报告', 'warn'); return; }
    await sealReport(report);
    const isHtml = kind === 'html';
    const text = isHtml ? buildReportHtml(report) : JSON.stringify(report, null, 2);
    const name = `PIXhawk_检测报告_${fileStamp()}.${isHtml ? 'html' : 'json'}`;
    try {
      const saved = await window.native.saveReport({ defaultName: name, text, ext: isHtml ? 'html' : 'json' });
      if (saved) {
        toast(`报告已保存：${saved}`, 'ok', 4200);
        ctx.log('info', `报告（${kind}）已保存：${saved}；会话 ${report.sessionId}`);
      }
    } catch (err) {
      toast(`保存失败：${err?.message || err}`, 'err');
    }
  }

  refreshBtn.addEventListener('click', () => { renderLive().catch((e) => ctx.log('err', `报告刷新失败：${e.message}`)); });
  reviewBtn.addEventListener('click', openManualReviewDialog);
  exportJsonBtn.addEventListener('click', () => { exportReport('json').catch((e) => toast(`导出失败：${e.message}`, 'err')); });
  exportHtmlBtn.addEventListener('click', () => { exportReport('html').catch((e) => toast(`导出失败：${e.message}`, 'err')); });

  return {
    element: root,
    activate() { renderLive().catch((e) => ctx.log('err', `报告渲染失败：${e.message}`)); },
    deactivate() {},
  };
}
