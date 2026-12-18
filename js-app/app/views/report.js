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
import { toast } from '../ui/overlay.js';
import { buildReport, sealReport, buildReportHtml } from '../core/report-builder.js';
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
  const exportJsonBtn = h('button', { class: 'btn sm', text: '导出 JSON' });
  const exportHtmlBtn = h('button', { class: 'btn sm primary', text: '导出 HTML' });
  const body = h('div', { class: 'report-body' });
  const head = h('div', { class: 'results-head' },
    title, h('div', { class: 'spacer' }), refreshBtn, exportJsonBtn, exportHtmlBtn);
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
  exportJsonBtn.addEventListener('click', () => { exportReport('json').catch((e) => toast(`导出失败：${e.message}`, 'err')); });
  exportHtmlBtn.addEventListener('click', () => { exportReport('html').catch((e) => toast(`导出失败：${e.message}`, 'err')); });

  return {
    element: root,
    activate() { renderLive().catch((e) => ctx.log('err', `报告渲染失败：${e.message}`)); },
    deactivate() {},
  };
}
