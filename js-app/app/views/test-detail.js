'use strict';

/**
 * 单项证据详情面板（计划 13.3 / 13.6-2）。
 *
 * 只读展示：不修改 result 的任何字段——界面不得覆盖核心判定结果（13.6-4）。
 * 展示内容（13.3）：采样数量/数据质量/有效时间窗、阈值与实际测量值、
 * 异常原因（reasonCode/reasonText/detail）、复测记录，并提供单项复测入口。
 */

import { h, clear, statusText, fmtDuration } from '../ui/dom.js';

function jsonPre(value) {
  return h('pre', { text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) });
}

function section(title, node) {
  return h('div', { class: 'td-section' }, h('div', { class: 'td-title', text: title }), node);
}

/**
 * 把一个结果渲染进容器。
 * @param {HTMLElement} container
 * @param {object|null} result 已 normalize 的结果（null = 未选中/未执行）
 * @param {{attempts?:Array, onRecheck?:(id:string)=>void, unexecutedNote?:string}} opts
 */
export function renderTestDetail(container, result, opts = {}) {
  const { attempts = [], onRecheck = null, unexecutedNote = null } = opts;
  clear(container);

  if (!result) {
    container.append(h('div', { class: 'empty-note', text: unexecutedNote || '在结果表中点击一行查看完整信息。' }));
    return;
  }

  container.append(h('div', { class: 'hint-line', style: 'margin-bottom:8px' },
    `测试项目：${result.name || result.label || result.id || ''}\n`
    + `状态：${statusText(result.status)}    分组：${result.groupLabel || ''}`
    + `    耗时：${result.duration !== undefined ? fmtDuration(result.duration) : '—'}`
    + `    必需性：${result.required === false ? '可选' : '必需'}`
    + `${result.level ? `    级别：${result.level}` : ''}`));

  // 原因（13.6-2：每个异常结果能展开查看原因）
  container.append(section('判定原因', h('div', { class: 'td-kv' },
    h('div', {}, h('b', { text: '原因码：' }), h('code', { text: result.reasonCode || '—' })),
    h('div', { text: `原因：${result.reasonText || '—' }` }))));
  container.append(h('pre', { text: result.detail || '（无详细信息）' }));

  // 阈值与实际测量值（13.3）
  const th = result.threshold;
  if (th) {
    const rows = [
      ['指标', th.metric ?? '—'],
      ['单位', th.unit ?? '—'],
      ['警告线', th.warning ?? '—'],
      ['判坏线', th.failure ?? '—'],
      ['适用条件', th.conditions ? JSON.stringify(th.conditions) : '—'],
      ['阈值来源', `${th.source ?? '—'}（${th.validationStatus ?? '未标注验证状态'}）`],
    ];
    const table = h('table', { class: 'td-table' },
      h('tbody', {}, ...rows.map(([k, v]) => h('tr', {},
        h('td', { class: 'k', text: k }), h('td', { text: String(v) })))));
    container.append(section('判定阈值（实际生效）', table));
  } else {
    container.append(section('判定阈值（实际生效）',
      h('div', { class: 'muted small', text: '未随结果记录阈值（缺失，不虚构）' })));
  }

  // 采样数量 / 关键统计量 / 数据质量 / 时间窗（13.3、12.2-9）
  const ev = result.evidence || {};
  container.append(section('实际测量值与统计量',
    ev.measurement ? jsonPre(ev.measurement)
      : h('div', { class: 'muted small', text: '原始数据摘要：未采集（明确标记缺失）' })));
  container.append(section('数据质量',
    ev.quality ? jsonPre(ev.quality)
      : h('div', { class: 'muted small', text: '数据质量：未采集（明确标记缺失）' })));

  // 复测记录（12.2-12 / 13.3 复测入口）
  if (attempts.length > 1) {
    const list = h('div', { class: 'td-kv' },
      ...attempts.map((a, i) => h('div', {
        text: `第 ${i + 1} 次：${statusText(a.status)} — ${a.reasonText || a.detail || ''}`,
      })));
    container.append(section(`复测记录（共 ${attempts.length} 次，初次结果保留）`, list));
  }

  if (onRecheck) {
    const btn = h('button', {
      class: 'btn sm', text: '↻ 复测本项',
      onclick: () => onRecheck(result.id),
    });
    container.append(h('div', { class: 'td-actions' }, btn,
      h('span', { class: 'muted small', text: '复测只追加历史，不覆盖初次结果与他人证据' })));
  }
}
