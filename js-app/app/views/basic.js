'use strict';

import { ctx, describePort, looksPixhawkPort } from '../ui/session.js';
import { blockAutoConnect } from '../ui/autoconnect.js';
import { buildPlan, defaultSelection, runSelected } from '../core/registry.js';
import { detectFirmware, boardFromShell, FW } from '../core/fwdetect.js';
import { detectTopology, defaultTopology, topologySummary } from '../core/topology.js';
import { ensureApTelemetry, detectApTopology, apJudgeSummary, thresholdSummary, resolveThresholds, AP_JUDGE_VERSION } from '../core/ardupilot.js';
import { aggregateOverall } from '../core/judgment-engine.js';
import { restoreFirmwareDefaults, FactoryResetError } from '../core/factory-reset.js';
import { matrixText } from '../core/instances.js';
import { h, clear, statusText, fmtDuration, fmtStamp } from '../ui/dom.js';
import { toast, confirmDialog, showModal } from '../ui/overlay.js';
import { renderTestDetail } from './test-detail.js';
import { createSession, endSession } from '../core/test-session.js';
import { attemptsOf } from '../core/recheck-policy.js';
import { sealEvidencePayload, verifyEvidenceJson } from '../core/evidence-integrity.js';

export const RULE_STAMP = 'R16-2026.11.21';
export const AP_RULE_STAMP = `${AP_JUDGE_VERSION}-2026.11.21`;

/** 本轮用的是哪套判据：PX4 走 R16（NSH 通路），ArduPilot 走 R17（MAVLink 通路）。 */
function isApFirmware() {
  const fw = ctx.state?.firmwareType;
  return fw === FW.ARDUPILOT || fw === FW.GENERIC;
}

function ruleStamp() {
  return isApFirmware() ? `${AP_RULE_STAMP}（ArduPilot · MAVLink 数据源）` : RULE_STAMP;
}

// 测试项名 + 实际器件型号（由 dmesg 的驱动/总线行解析，见 core/sensors.js）。
function resultTitle(r) {
  const base = r.label || r.name || '';
  return r.device ? `${base}（${r.device}）` : base;
}

export function createBasicView(root) {
  // 检测项目按实际在位硬件动态生成：连接前是占位拓扑，连上后按 uorb/固件重算。
  let plan = buildPlan(defaultTopology());
  let selection = defaultSelection(plan.items);
  let planReady = false;
  const itemNodes = new Map();
  const groupNodes = new Map();
  let results = [];
  let ranOnce = false;   // 是否跑过至少一轮（未执行项展示的前提）
  let running = false;
  let aborted = false;
  let currentId = null;
  let selectedResultId = null;
  let filter = 'all';
  let ports = [];
  let monitorTimer = null;
  let active = false;
  // 恢复默认配置：维护期间阻塞测试/连接；重启后的第一次重连不自动开测。
  let maintenance = false;
  let postReset = false;

  // ---------------------------------------------------------------------
  // DOM 骨架
  // ---------------------------------------------------------------------

  const badgeState = h('span', { class: 'pill-soft', text: '未连接' });
  const portSelect = h('select', { class: 'select', style: 'width:100%' });
  const baudSelect = h('select', { class: 'select' });
  for (const b of [57600, 115200, 921600]) {
    baudSelect.append(h('option', { value: String(b), text: `${b}`, selected: b === ctx.baud }));
  }
  const refreshBtn = h('button', { class: 'btn sm ghost', text: '刷新' });
  const pickBtn = h('button', { class: 'btn sm', text: '选择端口…' });
  const connectBtn = h('button', { class: 'btn primary', style: 'width:100%', text: '连接飞控' });
  // 破坏性维护动作：清空全部参数并重启。与连接/测试按钮分开，红色文字示警。
  const resetBtn = h('button', {
    class: 'btn sm ghost',
    style: 'width:100%;margin-top:8px;color:var(--red);border-color:rgba(239,83,80,.35)',
    text: '恢复默认配置',
    title: '把全部参数置为固件默认值并重启飞控（不可撤销）',
    disabled: true,
  });
  const connMeta = h('span', { text: '未连接' });
  const fwMeta = h('span', { class: 'muted', style: 'font-size:10px', text: '固件/拓扑：未识别' });
  const rxLabel = h('span', { class: 'rx', text: '↑0 ↓0' });
  const monitorCheck = h('input', { type: 'checkbox', checked: true });

  const connCard = h('div', { class: 'card conn-card' },
    h('div', { class: 'card-head' },
      h('h3', { text: '设备连接' }), h('div', { class: 'spacer' }), badgeState),
    h('div', { class: 'card-body' },
      h('div', { class: 'field' }, h('label', { text: '串口设备（Web Serial）' }), portSelect),
      h('div', { class: 'row', style: 'margin-top:7px' }, refreshBtn, pickBtn,
        h('div', { class: 'spacer' }),
        h('div', { class: 'field', style: 'width:92px' }, h('label', { text: '波特率' }), baudSelect)),
      connectBtn,
      resetBtn,
      h('div', { class: 'monitor-line' },
        h('label', { class: 'check' }, monitorCheck, '端口监控'),
        h('span', { class: 'muted', style: 'font-size:10px', text: '|' }),
        connMeta,
        rxLabel),
      h('div', { class: 'monitor-line' }, fwMeta),
    ),
  );

  const selCount = h('span', { class: 'count', text: '' });
  const planNote = h('span', { class: 'muted', style: 'font-size:10px', text: '' });
  const groupList = h('div', { class: 'group-list' });
  const ethernetPeerInput = h('input', {
    class: 'input',
    type: 'text',
    value: ctx.state?.ethernetPeerIp || '',
    placeholder: '例如 192.168.1.2',
    autocomplete: 'off',
    spellcheck: false,
  });
  ethernetPeerInput.addEventListener('change', () => {
    ctx.state.ethernetPeerIp = ethernetPeerInput.value.trim();
  });
  const selectionWrap = h('div', { class: 'selection-wrap' },
    h('div', { class: 'selection-head' },
      h('h2', { text: '检测项目' }),
      selCount,
      h('div', { class: 'spacer' }),
      h('button', {
        class: 'link-btn', text: '全选',
        onclick: () => { for (const it of plan.items) selection.add(it.id); syncChecks(); },
      }),      h('button', {
        class: 'link-btn muted', text: '清空',
        onclick: () => { selection.clear(); syncChecks(); },
      }),
      h('button', {
        class: 'link-btn muted', text: '默认',
        onclick: () => {
          selection.clear();
          for (const id of defaultSelection(plan.items)) selection.add(id);
          syncChecks();
        },
      })),
    h('div', { class: 'selection-note' }, planNote),
    h('div', { class: 'field', style: 'margin:8px 0' },
      h('label', { text: '以太网对端 IPv4（仅勾选对端 Ping 时使用）' }), ethernetPeerInput,
      h('span', { class: 'muted', style: 'font-size:10px', text: '请输入与飞控 eth0 同一网络内的对端地址；不会 ping 飞控自身地址。' })),
    groupList,
  );

  const overall = h('div', { class: 'overall', text: 'READY', role: 'status', 'aria-live': 'polite' });
  const statNodes = {
    pass: makeStat('通过', 'pass'),
    fail: makeStat('失败', 'fail'),
    warn: makeStat('警告', 'warn'),
    error: makeStat('错误', 'error'),
    skip: makeStat('跳过', 'skip'),
  };
  const runBtn = h('button', { class: 'btn primary', text: '▶ 运行选中' });
  const stopBtn = h('button', { class: 'btn danger', text: '■ 停止', disabled: true });
  const clearBtn = h('button', { class: 'btn ghost', text: '清空结果' });
  const reportBtn = h('button', { class: 'btn', text: '保存报告' });
  const evidenceBtn = h('button', { class: 'btn ghost', text: '证据 JSON' });
  const verifyEvidenceBtn = h('button', { class: 'btn ghost', text: '校验证据' });
  const signingStatusNode = h('span', { class: 'muted', text: '数字签名：未配置（SHA-256 仅用于完整性校验）' });
  const trustManageBtn = h('button', { class: 'btn ghost', text: '可信公钥管理' });
  const signerManageBtn = h('button', { class: 'btn ghost', text: '签名者密钥管理' });
  const evidenceFileInput = h('input', { type: 'file', accept: '.json,application/json', style: 'display:none' });

  const summaryRow = h('div', { class: 'summary-row' },
    overall,
    h('div', { class: 'stats' }, statNodes.pass.node, statNodes.fail.node, statNodes.warn.node, statNodes.error.node, statNodes.skip.node),
    h('div', { class: 'spacer' }),
    h('div', { class: 'summary-actions' }, clearBtn, reportBtn, evidenceBtn, verifyEvidenceBtn, evidenceFileInput, stopBtn, runBtn),
  );

  const deviceState = h('span', { class: 'device-state-pill', text: '未连接', role: 'status', 'aria-live': 'polite' });
  const deviceName = h('b', { text: '等待连接飞控' });
  const deviceFirmware = h('span', { text: '固件：未识别' });
  const deviceBoard = h('span', { text: '板型：未识别' });
  const deviceProfile = h('span', { text: 'Profile：未匹配' });
  const deviceRule = h('span', { text: `判据：${RULE_STAMP}` });
  const deviceNote = h('p', { class: 'device-overview-note', text: '连接飞控后自动识别设备；检测必须由操作员手动开始。' });
  const deviceOverview = h('section', { class: 'device-overview card', 'aria-label': '当前设备总览' },
    h('div', { class: 'device-overview-head' }, h('div', {}, h('small', { text: '当前设备' }), deviceName), deviceState),
    h('div', { class: 'device-overview-grid' }, deviceFirmware, deviceBoard, deviceProfile, deviceRule),
    deviceNote,
  );

  const progressBar = h('div', { class: 'progress-bar' });
  const progressText = h('span', { class: 'progress-text', text: '0 / 0' });
  const progressRow = h('div', { class: 'progress-wrap' },
    h('div', { class: 'progress-track' }, progressBar), progressText);

  const filterChips = {
    all: h('button', { class: 'filter-chip active', text: '全部', onclick: () => setFilter('all') }),
    pass: h('button', { class: 'filter-chip', text: '通过', onclick: () => setFilter('pass') }),
    fail: h('button', { class: 'filter-chip', text: '失败', onclick: () => setFilter('fail') }),
    warn: h('button', { class: 'filter-chip', text: '警告', onclick: () => setFilter('warn') }),
    error: h('button', { class: 'filter-chip', text: '错误', onclick: () => setFilter('error') }),
    skip: h('button', { class: 'filter-chip', text: '跳过', onclick: () => setFilter('skip') }),
    unrun: h('button', { class: 'filter-chip', text: '未执行', onclick: () => setFilter('unrun') }),
  };
  const resultCount = h('span', { class: 'muted', style: 'font-size:10.5px', text: '0 项' });
  const invBanner = h('div', { class: 'inv-banner hidden' });   // 设备缺失提示（13.2-4）
  const tbody = h('tbody');
  const resultsCard = h('div', { class: 'card results-card' },
    h('div', { class: 'results-head' },
      h('h3', { text: '检测结果' }),
      resultCount,
      h('div', { class: 'spacer' }),
      filterChips.all, filterChips.pass, filterChips.fail, filterChips.warn, filterChips.error, filterChips.skip, filterChips.unrun),
    invBanner,
    h('div', { class: 'table-wrap' },
      h('table', { class: 'results' },
        h('thead', {}, h('tr', {},
          h('th', { text: '状态' }),
          h('th', { text: '分组' }),
          h('th', { text: '测试项目' }),
          h('th', { text: '耗时' }),
          h('th', { text: '详细信息' }))),
        tbody)),
  );

  const tabProblem = h('button', { class: 'detail-tab active', text: '问题明细' });
  const tabItem = h('button', { class: 'detail-tab', text: '当前项' });
  const tabLog = h('button', { class: 'detail-tab', text: '运行日志' });
  const problemBadge = h('span', { class: 'badge hidden', text: '0' });
  tabProblem.append(problemBadge);
  const detailBody = h('div', { class: 'detail-body' });
  const detailCard = h('div', { class: 'card detail-card' },
    h('div', { class: 'detail-tabs' }, tabProblem, tabItem, tabLog),
    detailBody,
  );

  const mainCol = h('section', { class: 'main-col' },
    summaryRow, deviceOverview, progressRow, resultsCard, detailCard);
  const layout = h('div', { class: 'basic-layout' },
    h('aside', { class: 'side' }, connCard, selectionWrap),
    mainCol);
  root.append(layout);

  // ---------------------------------------------------------------------
  // 构建项目列表（按拓扑动态生成）
  // ---------------------------------------------------------------------

  function renderGroups() {
    clear(groupList);
    itemNodes.clear();
    groupNodes.clear();
    for (const group of plan.groups) {
      const countNode = h('span', { class: 'g-count', text: '0/0' });
      const itemsNode = h('div', { class: 'group-items' });
      const selectGroupBtn = h('button', {
        type: 'button', class: 'btn sm ghost group-select-btn', text: '全选',
        'aria-label': `全选${group.label}`,
      });
      const collapseGroupBtn = h('button', {
        type: 'button', class: 'btn sm ghost group-collapse-btn', text: '收起',
        'aria-expanded': 'true', 'aria-label': `收起${group.label}`,
      });
      const head = h('div', { class: 'group-head' },
        h('span', { class: 'g-name', text: group.label }),
        h('span', { class: 'g-hint', text: group.hint }),
        countNode, selectGroupBtn, collapseGroupBtn);
      for (const item of group.items) {
        const input = h('input', { type: 'checkbox', checked: selection.has(item.id) });
        const mini = h('span', { class: 'mini-status' });
        const requirement = h('span', {
          class: item.required === false ? 'opt-tag' : 'req-tag',
          text: item.required === false ? '可选' : '必需',
        });
        const conditions = Array.isArray(item.preconditions)
          ? item.preconditions.map((entry) => typeof entry === 'string'
            ? entry : (entry?.label || entry?.description || entry?.id || '')).filter(Boolean).join('；')
          : '';
        const condition = item.precondition || item.requirement || item.hint || conditions;
        const row = h('label', {
          class: 'check-row',
          title: condition || group.hint || item.label,
        }, input, h('span', { class: 'label', text: item.label }), requirement, mini);
        input.addEventListener('change', () => {
          if (input.checked) selection.add(item.id);
          else selection.delete(item.id);
          syncCounts();
        });
        itemsNode.append(row);
        itemNodes.set(item.id, { input, row, mini, item });
      }
      selectGroupBtn.addEventListener('click', () => {
        const ids = group.items.map((it) => it.id);
        const allOn = ids.length > 0 && ids.every((id) => selection.has(id));
        for (const id of ids) {
          if (allOn) selection.delete(id); else selection.add(id);
        }
        syncChecks();
      });
      collapseGroupBtn.addEventListener('click', () => {
        const collapsed = !itemsNode.classList.contains('hidden');
        itemsNode.classList.toggle('hidden', collapsed);
        collapseGroupBtn.textContent = collapsed ? '展开' : '收起';
        collapseGroupBtn.setAttribute('aria-expanded', String(!collapsed));
        collapseGroupBtn.setAttribute('aria-label', `${collapsed ? '展开' : '收起'}${group.label}`);
      });
      const node = h('div', { class: `group accent-${group.accent}` }, head, itemsNode);
      groupNodes.set(group.id, { node, group, countNode, selectGroupBtn, itemsNode, collapseGroupBtn });
      groupList.append(node);
    }
    syncChecks();
  }

  /**
   * 连上飞控后：识别固件 → 探测在位硬件 → 按实际拓扑重算检测项目。
   * 别的板型/别的固件不会套用 V6X 的项目清单，板上没有的器件不出现在项目里。
   */
  async function refreshPlan({ log = true } = {}) {
    if (!ctx.conn) return null;
    const fw = await detectFirmware(ctx.conn);
    ctx.state.firmware = fw;
    ctx.state.firmwareType = fw.type;

    let topo;
    if (fw.type === FW.ARDUPILOT || fw.type === FW.GENERIC) {
      // 无 NSH shell 的固件：在位硬件只能从 MAVLink 消息推（SYS_STATUS 传感器位）
      const t = await ensureApTelemetry(ctx.conn, ctx.state);
      if (t) await t.waitFor((x) => !!x.sys, 2500);
      topo = detectApTopology(t);
    } else {
      if (fw.type === FW.PX4 && !fw.board) {
        // 板型名（px4_fmu-v6x 之类）只在 NSH `ver all` 里：心跳判出 PX4 时没顺带取。
        // 必须在拓扑探测前拿到——Profile 按板型解析，晚拿会漏挂 Profile（计划 4.3）。
        const shell = await ctx.conn.sendNshCommand('ver all', { timeout: 4.0, maxRetries: 0 }).catch(() => '');
        const b = boardFromShell(shell);
        if (b) { fw.board = b; fw.evidence.push(`板型标识：${b}`); }
      }
      topo = await detectTopology(ctx.conn, ctx.state, { firmwareType: fw.type, boardModel: fw.board || '' });
    }
    ctx.state.topology = topo;
    if (fw.board) ctx.state.board = fw.board;
    if (fw.type === FW.PX4) {
      const hw = await ctx.conn.getHwVersion().catch(() => null);
      if (hw) ctx.state.hwVersion = hw;
    }
    const first = !planReady;
    plan = buildPlan(topo, { firmware: fw.type });
    if (first) {
      selection = defaultSelection(plan.items);
      planReady = true;
    } else {
      const keep = new Set([...selection].filter((id) => plan.items.some((it) => it.id === id)));
      for (const id of defaultSelection(plan.items)) keep.add(id);
      selection = keep;
    }
    renderGroups();
    updateConnCard();
    if (log) {
      ctx.log('info', `固件识别：${fw.label}（${fw.evidence.join('；')}）`);
      ctx.log('info', `硬件拓扑：${topologySummary(topo)}${topo.note ? `；${topo.note}` : ''}`);
    }
    return { fw, topo };
  }

  // ---------------------------------------------------------------------
  // 状态刷新
  // ---------------------------------------------------------------------

  function makeStat(label, kind) {
    const b = h('b', { text: '0' });
    const node = h('div', { class: `stat ${kind}` }, b, h('span', { text: label }));
    return { node, b };
  }

  function syncCounts() {
    let total = 0;
    for (const { group, countNode } of groupNodes.values()) {
      let on = 0;
      for (const it of group.items) {
        if (selection.has(it.id)) on++;
        total++;
      }
      countNode.textContent = `${on}/${group.items.length}`;
      const allOn = group.items.length > 0 && on === group.items.length;
      const controls = groupNodes.get(group.id);
      if (controls?.selectGroupBtn) {
        controls.selectGroupBtn.textContent = allOn ? '清空' : '全选';
        controls.selectGroupBtn.setAttribute('aria-label', `${allOn ? '取消全选' : '全选'}${group.label}`);
      }
    }
    selCount.textContent = `已选 ${selection.size}/${total}`;
  }

  function syncChecks() {
    for (const [id, node] of itemNodes) node.input.checked = selection.has(id);
    syncCounts();
  }

  function setFilter(next) {
    filter = next;
    for (const [key, chip] of Object.entries(filterChips)) chip.classList.toggle('active', key === next);
    renderResults();
  }

  function updateOverall() {
    if (running) {
      overall.className = 'overall running';
      overall.textContent = 'RUN';
      return;
    }
    if (postReset && !ctx.connected) {
      // 默认配置已恢复，飞控正在重启：明确区别于普通掉线。
      overall.className = 'overall running';
      overall.textContent = 'RESET';
      return;
    }
    if (!results.length) {
      overall.className = 'overall';
      overall.textContent = 'READY';
      return;
    }
    // 统一聚合（计划 6.3）：FAIL 优先；ERROR/必需 SKIP/必需未执行 → INCOMPLETE
    // （不得映射 PASS）；WARN 保留不升级；可选 SKIP 不阻断通过但如实展示。
    const agg = aggregateOverall(results, { planItems: plan?.items || [] });
    if (agg.overall === 'FAIL') { overall.className = 'overall fail'; overall.textContent = 'FAIL'; }
    else if (agg.overall === 'INCOMPLETE') { overall.className = 'overall warn'; overall.textContent = 'INCOMPLETE'; }
    else if (agg.overall === 'WARN') { overall.className = 'overall warn'; overall.textContent = 'WARN'; }
    else { overall.className = 'overall pass'; overall.textContent = 'PASS'; }
  }

  function updateStats() {
    const count = (s) => results.filter((r) => r.status === s).length;
    statNodes.pass.b.textContent = String(count('PASS'));
    statNodes.fail.b.textContent = String(count('FAIL'));
    statNodes.warn.b.textContent = String(count('WARN'));
    statNodes.error.b.textContent = String(count('ERROR'));
    statNodes.skip.b.textContent = String(count('SKIP'));
    updateDeviceOverview();
  }

  function updateDeviceOverview() {
    const fw = ctx.state?.firmware;
    const topo = ctx.state?.topology;
    const profile = ctx.state?.profile;
    let state = '未连接';
    let stateClass = 'idle';
    if (maintenance) { state = '维护中'; stateClass = 'warn'; }
    else if (running) { state = '检测中'; stateClass = 'busy'; }
    else if (ctx.connecting) { state = '连接中'; stateClass = 'busy'; }
    else if (ctx.connected && !fw) { state = '识别中'; stateClass = 'busy'; }
    else if (ctx.connected && topo?.confirmed === false) { state = '识别未确认'; stateClass = 'warn'; }
    else if (ctx.connected && !ranOnce) { state = '待检测'; stateClass = 'ready'; }
    else if (ctx.connected && results.length) { state = overall.textContent || '已检测'; stateClass = String(overall.textContent || '').toLowerCase(); }
    deviceState.textContent = state;
    deviceState.className = `device-state-pill ${stateClass}`;
    const hb = ctx.conn?.heartbeatInfo;
    deviceName.textContent = ctx.connected
      ? `${ctx.portLabel} · SYS ${hb?.sysid ?? '—'} / COMP ${hb?.compid ?? '—'}`
      : '等待连接飞控';
    deviceFirmware.textContent = `固件：${fw?.label || '未识别'}`;
    deviceBoard.textContent = `板型：${fw?.board || ctx.state?.board || '未识别'}`;
    deviceProfile.textContent = `Profile：${profile?.profileId || profile?.name || '未匹配/未确认'}`;
    deviceRule.textContent = `判据：${ruleStamp()}`;
    deviceNote.textContent = !ctx.connected
      ? '连接飞控后自动识别设备；检测不会自动开始。'
      : !fw ? '正在读取固件和硬件拓扑，请稍候。'
        : topo?.confirmed === false ? '硬件拓扑尚未确认；缺失设备不会被虚构为通过。'
          : '设备已识别。请检查检测项目与外设准备状态，再手动开始检测。';
  }

  /** 名称单元格：必需/可选视觉区分（13.2-3）——可选项带「可选」标，未执行必需项带「必需」标。 */
  function nameCell(text, tag, tagClass = 'opt-tag') {
    const td = h('td', { class: 'c-name', title: text }, h('span', { text }));
    if (tag) td.append(h('span', { class: tagClass, text: tag }));
    return td;
  }

  function rowFor(result) {
    const tr = h('tr', { dataset: { id: result.id } });
    tr.classList.add(`row-${String(result.status).toLowerCase()}`);
    if (result.id === selectedResultId) tr.classList.add('selected');
    tr.append(
      h('td', { class: 'c-status' }, h('span', { class: `status-pill ${String(result.status).toLowerCase()}`, text: statusText(result.status) })),
      h('td', { class: 'c-group', text: result.groupLabel || '' }),
      nameCell(resultTitle(result), result.required === false ? '可选' : null),
      h('td', { class: 'c-time', text: result.duration !== undefined ? fmtDuration(result.duration) : '—' }),
      h('td', { class: 'c-detail', title: result.detail || '', text: result.detail || '' }),
    );
    tr.addEventListener('click', () => {
      selectedResultId = result.id;
      setDetailTab('item');
      renderResults();
    });
    return tr;
  }

  function renderResults() {
    clear(tbody);
    let list = results;
    if (filter === 'pass') list = results.filter((r) => r.status === 'PASS');
    else if (filter === 'fail') list = results.filter((r) => r.status === 'FAIL');
    else if (filter === 'warn') list = results.filter((r) => r.status === 'WARN');
    else if (filter === 'error') list = results.filter((r) => r.status === 'ERROR');
    else if (filter === 'skip') list = results.filter((r) => r.status === 'SKIP');
    else if (filter === 'unrun') list = [];
    // 不把未执行项目隐藏起来（13.2-5）：跑过一轮后，计划里没有结果的项一律列出
    const unrun = ranOnce ? (plan?.items || []).filter((it) => !results.some((r) => r.id === it.id)) : [];
    const showUnrun = filter === 'all' || filter === 'unrun';
    if (!list.length && !(showUnrun && unrun.length)) {
      tbody.append(h('tr', {}, h('td', { colspan: 5, class: 'empty-row' },
        results.length ? '当前筛选下没有项目' : '尚未运行测试 — 勾选项目后点击「运行选中」')));
    } else {
      for (const r of list) tbody.append(rowFor(r));
      if (showUnrun) for (const it of unrun) tbody.append(unrunRow(it));
    }
    updateInventoryBanner();
    const visibleCount = list.length + (showUnrun ? unrun.length : 0);
    resultCount.textContent = filter === 'all'
      ? `${results.length} 已测${unrun.length ? ` · 未执行 ${unrun.length}` : ''}`
      : `${visibleCount} 项`;
    updateStats();
    updateOverall();
    updateProblemBadge();
    if (activeDetail === 'problem') renderProblem();
    if (activeDetail === 'item') renderSelectedDetail();
  }

  /** 设备缺失提示（13.2-4）：显示缺失设备名称与预期位置，来自 Profile 预期清单。 */
  function updateInventoryBanner() {
    const miss = ctx.state?.inventoryDiff?.missing || [];
    if (miss.length) {
      invBanner.classList.remove('hidden');
      invBanner.textContent = `预期设备缺失 ${miss.length}：`
        + `${miss.map((m) => `${m.type}#${m.instance + 1}`).join('、')}`
        + ' —— 来自硬件 Profile 预期清单（如实展示，不隐藏）';
    } else {
      invBanner.classList.add('hidden');
      invBanner.textContent = '';
    }
  }

  /** 未执行项行：与 SKIP（检测不适用）明确区分——未执行是"没测"，不是"测不了"。 */
  function unrunRow(item) {
    const tr = h('tr', { dataset: { id: item.id }, class: 'row-unrun' });
    tr.append(
      h('td', { class: 'c-status' }, h('span', { class: 'status-pill unrun', text: '未执行' })),
      h('td', { class: 'c-group', text: item.groupLabel || '' }),
      nameCell(item.label, item.required ? '必需' : '可选', item.required ? 'req-tag' : 'opt-tag'),
      h('td', { class: 'c-time', text: '—' }),
      h('td', { class: 'c-detail', text: item.required === false
        ? '本轮未勾选（可选项——如实展示，不阻断通过）'
        : '本轮未执行（未勾选或已停止）——必需项未执行时总体判 INCOMPLETE，不得宣称全部通过' }),
    );
    tr.addEventListener('click', () => { selectedResultId = item.id; setDetailTab('item'); renderResults(); });
    return tr;
  }

  function updateProblemBadge() {
    const bad = results.filter((r) => r.status === 'FAIL' || r.status === 'WARN');
    problemBadge.textContent = String(bad.length);
    problemBadge.classList.toggle('hidden', bad.length === 0);
  }

  function renderProblem() {
    clear(detailBody);
    if (!results.length) {
      detailBody.append(h('div', { class: 'empty-note', text: '【问题明细】尚未运行测试。' }));
      return;
    }
    const bad = results.filter((r) => r.status === 'FAIL' || r.status === 'WARN');
    if (!bad.length) {
      detailBody.append(h('div', { class: 'empty-note',
        text: `【问题明细】本轮 ${results.length} 项：无失败、无警告。（判据 ${ruleStamp()}）` }));
      return;
    }
    const nFail = bad.filter((r) => r.status === 'FAIL').length;
    detailBody.append(h('div', { class: 'hint-line', style: 'margin-bottom:9px',
      text: `本轮 ${results.length} 项：失败 ${nFail} 项、警告 ${bad.length - nFail} 项 —— 逐条完整列出（判据 ${ruleStamp()}）` }));
    const list = h('div', { class: 'problem-list' });
    bad.forEach((r, i) => {
      list.append(h('div', { class: `problem-item${r.status === 'WARN' ? ' warn' : ''}` },
        h('div', { class: 'pi-head' },
          h('span', { class: `status-pill ${String(r.status).toLowerCase()}`, text: statusText(r.status) }),
          h('span', { class: 'pi-name', text: `${i + 1}. ${resultTitle(r)}` }),
          h('span', { class: 'muted small', text: r.groupLabel || '' })),
        h('div', { class: 'pi-body', text: r.detail || '' })));
    });
    detailBody.append(list);
  }

  function renderSelectedDetail() {
    const r = results.find((x) => x.id === selectedResultId);
    if (!r) {
      const it = plan?.items?.find((x) => x.id === selectedResultId);
      renderTestDetail(detailBody, null, {
        unexecutedNote: it
          ? `未执行：${it.label}（${it.required === false ? '可选' : '必需'}）\n`
            + '本轮未产生结果——不隐藏未执行项；必需项未执行时总体判 INCOMPLETE。'
          : null,
      });
      return;
    }
    // 单项详情走统一组件（13.3/13.6-2）：阈值、实测统计、数据质量、复测记录、复测入口
    const attempts = ctx.state.resultHistory ? attemptsOf(ctx.state.resultHistory, r.id) : [];
    renderTestDetail(detailBody, r, { attempts, onRecheck: recheckOne });
  }

  /** 单项复测（13.3）：只重跑本项；初次结果与他人证据保留在复测历史中（不覆盖）。 */
  async function recheckOne(id) {
    if (running) { toast('测试进行中，完成后可复测', 'warn'); return; }
    if (!ctx.connected) { toast('请先连接飞控', 'warn'); return; }
    if (!planReady) { toast('请先运行一轮以识别硬件', 'warn'); return; }
    if (!(await confirmPersistentWrite([id]))) {
      ctx.log('warn', '操作员取消 FRAM 写通路复测；未执行 param save');
      return;
    }
    if (id === 'storage:write') {
      ctx.log('info', '操作员已确认 FRAM 持久化写入复测（param save）——授权签署与记录见产线 FRAM SOP');
    }
    ctx.log('info', `单项复测：${id}（初次结果保留，不覆盖）`);
    try {
      await runSelected(ctx.conn, ctx.state, [id], {
        plan,
        onStart(item) { markItem(item.id, 'RUNNING'); ctx.status(`复测：${item.label}`, 'busy'); },
        onResult(nr) {
          const i = results.findIndex((x) => x.id === id);
          if (i >= 0) results[i] = nr; else results.push(nr);
          markItem(nr.id, nr.status);
          ctx.log(nr.status === 'PASS' ? 'info' : (nr.status === 'FAIL' || nr.status === 'ERROR') ? 'err' : 'warn',
            `复测 ${resultTitle(nr)}：${nr.status} — ${nr.detail}`);
          renderResults();
        },
        onLog(level, message) { ctx.log(level, message); },
        isAborted() { return aborted || !ctx.connected; },
      });
      await persistReportSnapshot();
      ctx.status('复测完成', 'ok');
    } catch (err) {
      ctx.log('err', `复测异常：${err?.message || err}`);
      toast(`复测异常：${err?.message || err}`, 'err');
    }
  }

  function renderLog() {
    clear(detailBody);
    const pre = h('pre');
    const entries = ctx.logs.slice(-500);
    for (const entry of entries) {
      pre.append(h('span', { class: `log-${entry.level}`, text: `${timeOf(entry.at)} [${entry.level.toUpperCase()}] ${entry.message}\n` }));
    }
    detailBody.append(pre);
    detailBody.scrollTop = detailBody.scrollHeight;
    return pre;
  }

  function timeOf(at) {
    const d = new Date(at);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  let activeDetail = 'problem';
  function setDetailTab(tab) {
    activeDetail = tab;
    tabProblem.classList.toggle('active', tab === 'problem');
    tabItem.classList.toggle('active', tab === 'item');
    tabLog.classList.toggle('active', tab === 'log');
    if (tab === 'problem') renderProblem();
    else if (tab === 'item') renderSelectedDetail();
    else renderLog();
  }
  tabProblem.addEventListener('click', () => setDetailTab('problem'));
  tabItem.addEventListener('click', () => setDetailTab('item'));
  tabLog.addEventListener('click', () => setDetailTab('log'));
  ctx.on((type, payload) => {
    if (type === 'log' && activeDetail === 'log') {
      const pre = detailBody.querySelector('pre');
      if (pre) {
        pre.append(h('span', { class: `log-${payload.level}`,
          text: `${timeOf(payload.at)} [${payload.level.toUpperCase()}] ${payload.message}\n` }));
        detailBody.scrollTop = detailBody.scrollHeight;
      } else renderLog();
    }
  });

  // ---------------------------------------------------------------------
  // 串口控制
  // ---------------------------------------------------------------------

  async function refreshPorts({ keep = true } = {}) {
    const prev = ctx.port;
    ports = await ctx.grantedPorts();
    clear(portSelect);
    if (!ports.length) {
      portSelect.append(h('option', { value: '', text: '（无已授权串口）' }));
      portSelect.disabled = true;
      return;
    }
    portSelect.disabled = running || ctx.connected;
    ports.forEach((port, i) => {
      const label = `${describePort(port)}${looksPixhawkPort(port) ? ' · 飞控' : ''}`;
      portSelect.append(h('option', { value: String(i), text: label }));
    });
    const target = keep ? (prev && ports.includes(prev) ? prev : (ports.find(looksPixhawkPort) || ports[0])) : ports[0];
    if (target) portSelect.value = String(ports.indexOf(target));
  }

  refreshBtn.addEventListener('click', async () => {
    await refreshPorts();
    toast(`已刷新：${ports.length} 个已授权串口`, ports.length ? 'ok' : 'warn');
  });

  pickBtn.addEventListener('click', async () => {
    if (running) { toast('测试运行中，不能切换串口', 'warn'); return; }
    try {
      const port = await navigator.serial.requestPort();
      if (!port) return;
      if (!ports.includes(port)) ports.push(port);
      ctx.port = port;
      ctx.portLabel = describePort(port);
      clear(portSelect);
      portSelect.disabled = false;
      ports.forEach((p, i) => portSelect.append(h('option', { value: String(i), text: `${describePort(p)}${looksPixhawkPort(p) ? ' · 飞控' : ''}` })));
      portSelect.value = String(ports.indexOf(port));
      toast('端口已授权，点击「连接飞控」', 'ok');
      updateConnCard();
    } catch (err) {
      if (err?.name !== 'NotFoundError') toast(`选择端口失败：${err.message || err}`, 'err');
    }
  });

  portSelect.addEventListener('change', () => {
    const p = ports[Number(portSelect.value)];
    if (p) { ctx.port = p; ctx.portLabel = describePort(p); updateConnCard(); }
  });

  baudSelect.addEventListener('change', () => { ctx.baud = Number(baudSelect.value) || 57600; });

  connectBtn.addEventListener('click', async () => {
    if (maintenance) { toast('正在恢复默认配置，请等待完成', 'warn'); return; }
    if (ctx.connecting) return;
    if (ctx.connected) {
      const yes = await confirmDialog({
        title: '断开飞控连接？',
        body: running ? '测试正在运行，断开将立即停止本轮测试，未完成项保持未测。' : '断开后可重新选择端口连接。',
        okText: '断开', danger: true,
      });
      if (yes) { blockAutoConnect(); await ctx.disconnect(); }
      return;
    }
    let port = ports[Number(portSelect.value)] || ctx.port;
    if (!port) {
      try {
        port = await navigator.serial.requestPort();
        if (port) {
          ports.push(port);
          ctx.port = port;
          ctx.portLabel = describePort(port);
        }
      } catch (err) {
        if (err?.name !== 'NotFoundError') toast(`打开端口失败：${err.message || err}`, 'err');
        return;
      }
    }
    if (!port) return;
    try {
      await ctx.connect(port, Number(baudSelect.value) || 57600);
      toast('飞控连接成功', 'ok');
      await refreshPlan();
      if (postReset) {
        // 手动重连同样不自动开测：参数刚恢复默认，等操作员确认。
        postReset = false;
        updateOverall();
        ctx.status('飞控已按默认配置重新连接，请点击「运行选中」', 'warn');
      }
    } catch (err) {
      toast(`连接失败：${err.message || err}`, 'err', 5200);
    }
  });

  function hbLabel() {
    const hb = ctx.conn?.heartbeatInfo;
    return hb?.sysid != null ? `SYS ${hb.sysid} / COMP ${hb.compid ?? '?'} · ` : '';
  }

  /** 「恢复默认配置」只在已连接、且没有测试/维护动作时可用。 */
  function updateResetBtn() {
    resetBtn.disabled = !ctx.connected || ctx.connecting || running || maintenance || !hasNsh();
    resetBtn.title = hasNsh()
      ? '把全部参数置为固件默认值并重启飞控（不可撤销）'
      : '当前固件没有 NSH shell，恢复默认配置仅适用于 PX4';
  }

  /** NSH（listener/param 命令）只有 PX4 系有；其它固件走 MAVLink 通路。 */
  function hasNsh() {
    const fw = ctx.state?.firmwareType;
    return !fw || fw === FW.PX4;
  }

  function updateConnCard() {
    if (ctx.connected) {
      badgeState.textContent = '已连接';
      badgeState.style.color = 'var(--green)';
      badgeState.style.borderColor = 'rgba(46,204,113,.4)';
      connectBtn.textContent = '断开连接';
      connectBtn.className = 'btn danger';
      connectBtn.disabled = maintenance;
      portSelect.disabled = true;
      baudSelect.disabled = true;
      pickBtn.disabled = true;
      connMeta.textContent = hbLabel() + (ctx.conn?.heartbeatInfo ? '心跳正常' : '等待心跳');
    } else if (ctx.connecting) {
      badgeState.textContent = '连接中';
      badgeState.style.color = 'var(--amber)';
      badgeState.style.borderColor = 'rgba(245,165,36,.4)';
      connectBtn.textContent = '连接中…';
      connectBtn.className = 'btn primary';
      connectBtn.disabled = true;
      connMeta.textContent = '等待心跳…';
    } else {
      badgeState.textContent = '未连接';
      badgeState.style.color = '';
      badgeState.style.borderColor = '';
      connectBtn.textContent = '连接飞控';
      connectBtn.className = 'btn primary';
      connectBtn.disabled = maintenance;
      portSelect.disabled = maintenance || !ports.length || running;
      baudSelect.disabled = maintenance || running;
      pickBtn.disabled = maintenance || running;
      connMeta.textContent = ctx.lastError ? '上次连接失败' : '未连接';
    }
    const snap = ctx.snapshot();
    rxLabel.textContent = `↑${snap.txBytes} ↓${snap.rxBytes}`;
    const fw = ctx.state?.firmware;
    const topo = ctx.state?.topology;
    if (ctx.connected && fw) {
      fwMeta.textContent = `固件：${fw.label}${fw.board ? ` · ${fw.board}` : ''} · ${topologySummary(topo)}`;
      planNote.textContent = topo?.note || '';
    } else {
      fwMeta.textContent = '固件/拓扑：未识别';
      planNote.textContent = ctx.connected
        ? '正在识别固件与在位硬件…'
        : '连接飞控后按实际在位硬件生成检测项目（当前为占位清单）';
    }
    updateResetBtn();
    updateDeviceOverview();
  }

  ctx.on((type, payload) => {
    if (type === 'connection') {
      updateConnCard();
      if (ctx.connected) refreshPorts();
    }
    if (type === 'auto-connected') {
      if (maintenance) return;
      if (postReset) {
        // 恢复默认配置后的重连：参数刚被清零，不自动开测，由操作员确认后手动开始。
        postReset = false;
        updateOverall();
        ctx.status('飞控已按默认配置重启并重新连接，请点击「运行选中」', 'warn');
        return;
      }
      if (!active || !ctx.connected) return;
      // 自动连接只负责识别设备与刷新检测清单；检测必须由操作员明确点击开始。
      refreshPlan().then(() => {
        if (!active || !ctx.connected) return;
        ctx.status('设备已连接并完成识别，请检查检测清单后手动点击「运行选中」', 'ok');
      }).catch((err) => {
        ctx.log('err', `硬件识别失败：${err?.message || err}`);
        ctx.status('设备已连接，但硬件识别失败；请检查连接并手动刷新', 'warn');
      });
    }
  });

  // 每秒刷新计数器 / 心跳
  monitorTimer = setInterval(() => {
    if (!monitorCheck.checked) return;
    const snap = ctx.snapshot();
    if (ctx.connected) {
      rxLabel.textContent = `↑${snap.txBytes} ↓${snap.rxBytes}`;
      if (snap.heartbeatAge !== null) {
        connMeta.textContent = hbLabel() + (snap.heartbeatAge > 2.5
          ? `心跳 ${snap.heartbeatAge.toFixed(1)}s 前`
          : '心跳正常');
      }
    }
  }, 1000);

  // ---------------------------------------------------------------------
  // 运行 / 停止 / 清空 / 报告
  // ---------------------------------------------------------------------

  function setRunningUI(on) {
    running = on;
    ctx.running = on;
    runBtn.disabled = on;
    stopBtn.disabled = !on;
    clearBtn.disabled = on;
    reportBtn.disabled = on;
    evidenceBtn.disabled = on;
    verifyEvidenceBtn.disabled = on;
    refreshBtn.disabled = on;
    pickBtn.disabled = on || ctx.connected;
    portSelect.disabled = on || ctx.connected;
    baudSelect.disabled = on || ctx.connected;
    for (const node of itemNodes.values()) node.input.disabled = on;
    updateResetBtn();
    updateOverall();
    updateDeviceOverview();
  }

  function markItem(id, status) {
    const node = itemNodes.get(id);
    if (!node) return;
    node.row.classList.toggle('running', status === 'RUNNING');
    clear(node.mini);
    if (status === 'RUNNING') {
      node.mini.append(h('span', { class: 'status-pill running', text: '测试中' }));
    } else if (status) {
      node.mini.append(h('span', { class: `status-pill ${String(status).toLowerCase()}`, text: statusText(status) }));
    }
  }

  /** FRAM 写通路会调用 param save，必须由操作员显式确认；默认检测不触发持久化写入。 */
  async function confirmPersistentWrite(ids) {
    if (!(ids || []).includes('storage:write')) return true;
    return confirmDialog({
      title: '确认写入飞控参数存储',
      subtitle: 'FRAM 写通路检测不是只读操作',
      body: '本项将执行 PX4「param save」，把当前飞控参数写入 FRAM/参数存储，再进行读回校验。请确认当前参数状态允许保存，并确保供电稳定。未确认将不会执行写入。',
      okText: '确认写入并检测',
      cancelText: '取消',
      danger: true,
    });
  }

  async function startRun() {
    if (running) return;
    if (maintenance) { toast('正在恢复默认配置，请等待完成', 'warn'); return; }
    if (!ctx.connected) { toast('请先连接飞控', 'warn'); return; }
    let ids = [...selection];
    if (!ids.length) { toast('请至少勾选一个测试项目', 'warn'); return; }

    // 项目清单还没按实际硬件生成（手动连接后直接点运行）→ 先识别再测
    if (!planReady) {
      ctx.status('识别固件与在位硬件…', 'busy');
      await refreshPlan();
      ids = [...selection];
      if (!ids.length) { toast('请至少勾选一个测试项目', 'warn'); return; }
    }

    if (!(await confirmPersistentWrite(ids))) {
      ctx.log('warn', '操作员取消 FRAM 写通路检测；未执行 param save');
      return;
    }
    if (ids.includes('storage:write')) {
      ctx.log('info', '操作员已确认 FRAM 持久化写入，执行写通路检测（param save）——授权签署与记录见产线 FRAM SOP');
    }

    // 不改飞控的发布速率参数：按板子当前实际速率判定。
    // 速率下限在 sensors.js 里按 IMU_GYRO_RATEMAX 的实测值折算（见 rateMinFor）。

    results = [];
    ctx.state.lastResults = results;
    ranOnce = true;
    selectedResultId = null;
    aborted = false;
    // 检测会话（报告追溯，计划 12.2）：开跑建档，结束收口
    ctx.state.reportSession = createSession({ port: ctx.portLabel, baud: ctx.baud });
    ctx.state.lastExecutionPlan = null;
    ctx.state.lastPlan = plan;
    setRunningUI(true);
    setFilter('all');
    renderResults();
    progressBar.style.width = '0%';
    progressText.textContent = `0 / ${ids.length}`;
    let done = 0;

    ctx.log('info', `开始测试：${ids.length} 项`);
    ctx.status(`测试中 0/${ids.length}`, 'busy');

    const expected = new Set(ids);
    try {
      await runSelected(ctx.conn, ctx.state, ids, {
        plan,
        onStart(item) {
          currentId = item.id;
          markItem(item.id, 'RUNNING');
          ctx.status(`正在测试：${item.groupLabel} / ${item.label}（${done + 1}/${ids.length}）`, 'busy');
        },
        onResult(result) {
          results.push(result);
          ctx.state.lastResults = results;
          done++;
          markItem(result.id, result.status);
          progressBar.style.width = `${Math.round((done / ids.length) * 100)}%`;
          progressText.textContent = `${done} / ${ids.length}`;
          ctx.log(result.status === 'PASS' ? 'info' : (result.status === 'FAIL' || result.status === 'ERROR') ? 'err' : 'warn',
            `${result.groupLabel} / ${resultTitle(result)}：${result.status} — ${result.detail}`);
          renderResults();
        },
        onLog(level, message) {
          ctx.log(level, message);
        },
        isAborted() {
          return aborted || !ctx.connected;
        },
      });
    } catch (err) {
      ctx.log('err', `测试执行异常：${err?.message || err}`);
      toast(`测试执行异常：${err?.message || err}`, 'err', 5200);
    } finally {
      currentId = null;
      endSession(ctx.state.reportSession);
      // Freeze the exact operator selection and terminal states for downstream JSON/HTML reports.
      ctx.state.lastExecutionPlan = executionPlanSnapshot({ captureCurrent: true });
      await persistReportSnapshot();
      setRunningUI(false);
      progressBar.style.width = `${Math.round((done / Math.max(ids.length, 1)) * 100)}%`;
      progressText.textContent = `${done} / ${ids.length}`;
      if (aborted) ctx.status('已停止（未完成项保持未测）', 'warn');
      else if (!ctx.connected) ctx.status('连接中断，测试已停止', 'err');
      else {
        const fail = results.filter((r) => r.status === 'FAIL').length;
        const warn = results.filter((r) => r.status === 'WARN').length;
        const skip = results.filter((r) => r.status === 'SKIP').length;
        const parts = [`完成 ${results.length}/${ids.length} 项`];
        if (fail) parts.push(`失败 ${fail}`);
        if (warn) parts.push(`警告 ${warn}`);
        if (skip) parts.push(`跳过 ${skip}`);
        ctx.status(parts.join(' · '), fail ? 'err' : warn || skip ? 'warn' : 'ok');
      }
      renderResults();
      updateOverall();
      setDetailTab('problem');
      // 未产生结果的项目（中止/掉线）清掉「测试中」标记
      for (const id of ids) {
        if (!results.some((r) => r.id === id)) markItem(id, null);
      }
    }
  }

  // 数字签名状态由主进程安全存储能力探测提供；未配置密钥/信任根前始终明确显示未启用。
  if (window.native?.evidenceSigningStatus) {
    window.native.evidenceSigningStatus().then((status) => {
      if (!status?.ok) {
        signingStatusNode.textContent = '数字签名：不可用（主进程状态不可读）';
        return;
      }
      const trusted = status.trustedKeys || { active: 0, revoked: 0 };
      signingStatusNode.textContent = `数字签名：未启用（签名者 ${status.keyState}；活动签名者 ${status.signers?.active || 0}；可信公钥 ${trusted.active}；已吊销 ${trusted.revoked}；安全存储 ${status.secureStorage}）`;
      signingStatusNode.title = status.signerError || status.reason || 'SHA-256 不是数字签名';
    }).catch(() => {
      signingStatusNode.textContent = '数字签名：不可用（安全状态探测失败）';
    });
  }

  trustManageBtn.addEventListener('click', async () => {
    if (!window.native?.evidenceTrustManage) {
      toast('当前版本不支持可信公钥管理', 'warn');
      return;
    }
    trustManageBtn.disabled = true;
    try {
      const result = await window.native.evidenceTrustManage();
      if (result?.state === 'IMPORTED_AND_TRUSTED') {
        toast(`已加入可信公钥清单：${result.fingerprint}`, 'ok', 6000);
      } else if (result?.state === 'REVOKED') {
        toast(`已吊销公钥：${result.fingerprint}`, 'warn', 6000);
      } else if (result?.state === 'TRUST_STORE_ERROR' || result?.ok === false) {
        toast(result?.message || '可信公钥操作失败；信任清单保持关闭状态', 'err', 6000);
      }
      const status = await window.native.evidenceSigningStatus();
      if (status?.ok) {
        const trusted = status.trustedKeys || { active: 0, revoked: 0 };
        signingStatusNode.textContent = `数字签名：未启用（签名者 ${status.keyState}；活动签名者 ${status.signers?.active || 0}；可信公钥 ${trusted.active}；已吊销 ${trusted.revoked}；安全存储 ${status.secureStorage}）`;
        signingStatusNode.title = status.signerError || status.reason || 'SHA-256 不是数字签名';
      } else {
        signingStatusNode.textContent = '数字签名：不可用（可信清单完整性校验失败）';
      }
    } catch (err) {
      toast(`可信公钥管理失败：${err?.message || err}`, 'err', 6000);
    } finally {
      trustManageBtn.disabled = false;
    }
  });

  signerManageBtn.addEventListener('click', async () => {
    if (!window.native?.evidenceSignerManage) {
      toast('当前版本不支持签名者密钥管理', 'warn');
      return;
    }
    signerManageBtn.disabled = true;
    try {
      const result = await window.native.evidenceSignerManage();
      if (result?.state === 'SIGNER_CREATED') {
        toast(`签名者已创建：${result.label} · ${result.fingerprint}`, 'ok', 7000);
      } else if (result?.state === 'PUBLIC_KEY_EXPORTED') {
        toast(`公钥已导出：${result.fingerprint}`, 'ok', 6000);
      } else if (result?.state === 'SIGNER_REVOKED') {
        toast(`签名者已吊销：${result.fingerprint}`, 'warn', 6000);
      } else if (result?.ok === false) {
        toast(result?.message || '签名者密钥操作失败；密钥库保持锁定', 'err', 7000);
      }
      const status = await window.native.evidenceSigningStatus();
      if (status?.ok) {
        const trusted = status.trustedKeys || { active: 0, revoked: 0 };
        signingStatusNode.textContent = `数字签名：未启用（签名者 ${status.keyState}；活动签名者 ${status.signers?.active || 0}；可信公钥 ${trusted.active}；已吊销 ${trusted.revoked}；安全存储 ${status.secureStorage}）`;
        signingStatusNode.title = status.signerError || status.reason || '签名与验签仍关闭';
      }
    } catch (err) {
      toast(`签名者密钥管理失败：${err?.message || err}`, 'err', 7000);
    } finally {
      signerManageBtn.disabled = false;
    }
  });

  runBtn.addEventListener('click', () => { startRun(); });

  stopBtn.addEventListener('click', () => {
    if (!running) return;
    aborted = true;
    ctx.log('warn', '操作员点击停止：当前项完成后结束本轮');
    ctx.status('正在停止…', 'warn');
    stopBtn.disabled = true;
  });

  function clearResults() {
    results = [];
    selectedResultId = null;
    for (const [id] of itemNodes) markItem(id, null);
    progressBar.style.width = '0%';
    progressText.textContent = '0 / 0';
    renderResults();
    setDetailTab('problem');
  }

  clearBtn.addEventListener('click', () => {
    if (running) return;
    clearResults();
    ctx.status('结果已清空', 'idle');
  });

  // ---------------------------------------------------------------------
  // 维护：恢复固件默认配置（清参数 → 确认落盘 → reboot）
  // ---------------------------------------------------------------------

  /** 维护期间：测试、连接、端口操作全部让路，避免和 NSH 抢串口。 */
  function applyMaintenanceUI(on) {
    if (on) {
      connectBtn.disabled = true;
      refreshBtn.disabled = true;
      pickBtn.disabled = true;
      portSelect.disabled = true;
      baudSelect.disabled = true;
      runBtn.disabled = true;
      stopBtn.disabled = true;
      clearBtn.disabled = true;
      reportBtn.disabled = true;
      evidenceBtn.disabled = true;
      verifyEvidenceBtn.disabled = true;
      for (const node of itemNodes.values()) node.input.disabled = true;
      overall.className = 'overall running';
      overall.textContent = 'RESET';
    } else {
      updateConnCard();
      refreshBtn.disabled = running;
      runBtn.disabled = running;
      stopBtn.disabled = !running;
      clearBtn.disabled = running;
      reportBtn.disabled = running;
      evidenceBtn.disabled = running;
      verifyEvidenceBtn.disabled = running;
      for (const node of itemNodes.values()) node.input.disabled = running;
      updateOverall();
    }
    updateResetBtn();
  }

  async function startFactoryReset() {
    if (maintenance) return;
    if (running) { toast('测试进行中，请先停止测试', 'warn'); return; }
    if (!ctx.connected || !ctx.conn) { toast('请先连接飞控', 'warn'); return; }
    if (!hasNsh()) { toast('当前固件没有 NSH shell，恢复默认配置仅适用于 PX4', 'warn'); return; }

    const yes = await confirmDialog({
      title: '恢复默认配置',
      body: '确认将飞控恢复为固件默认配置并重启？\n\n'
        + '全部参数会被清为固件默认值（含机型、端口映射、校准数据），此操作不可撤销。',
      okText: '恢复并重启', danger: true,
    });
    if (!yes) { ctx.log('info', '已取消恢复默认配置'); return; }

    ctx.log('warn', '操作员确认：恢复默认配置（reset_all → 等待落盘 → 核对 → 保存 → reboot）');
    clearResults();
    maintenance = true;
    applyMaintenanceUI(true);
    ctx.status('正在恢复固件默认配置…（reset_all → 等待落盘 → 核对 → reboot）', 'busy');

    const conn = ctx.conn;
    try {
      const res = await restoreFirmwareDefaults(conn, {
        log: (m) => ctx.log('info', m),
      });
      const detail = Object.entries(res.verified || {})
        .map(([k, v]) => `${k}=${v}`).join('，') || '无';
      ctx.log('ok', `默认配置已恢复并落盘（${detail}），已发送 reboot`);
      postReset = true;
      ctx.status('默认配置已恢复并重启；等待飞控重新连接…', 'busy');
      toast('默认配置已恢复，飞控正在重启', 'ok', 5200);
      // 飞控正在重启：主动关闭本地连接，端口扫描会在重新枚举后自动重连。
      try { await ctx.disconnect({ quiet: true }); } catch (_) { /* noop */ }
    } catch (err) {
      const msg = err instanceof FactoryResetError
        ? err.message
        : `意外异常：${err?.message || err}`;
      ctx.log('err', `恢复默认配置失败：${msg}`);
      ctx.status('恢复默认配置失败，飞控未重启', 'err');
      showModal({
        title: '恢复默认配置失败',
        body: `${msg}\n\n飞控没有重启。请检查连接/参数区后重试。`,
      });
    } finally {
      maintenance = false;
      applyMaintenanceUI(false);
    }
  }

  resetBtn.addEventListener('click', () => { startFactoryReset(); });

  // ---------------------------------------------------------------------
  // 报告
  // ---------------------------------------------------------------------

  /** 证据行：把检测项附带的证据对象转成可读文本（没有证据的项不输出）。 */
  function evidenceLines(r) {
    const ev = r.evidence;
    if (!ev || typeof ev !== 'object' || !Object.keys(ev).length) return [];
    return Object.entries(ev)
      .filter(([, v]) => v !== null && v !== undefined && v !== '' && !(Array.isArray(v) && !v.length))
      .map(([k, v]) => `      · ${k}：${Array.isArray(v) ? v.join('/') : (typeof v === 'object' ? JSON.stringify(v) : v)}`);
  }

  const KIND_LABEL = { gyro: '陀螺仪', accel: '加速度计', mag: '磁力计', baro: '气压计' };

  /**
   * 传感器实例矩阵：每颗器件一行，带逐实例结论与同板互证归因。
   * PX4 路线按 uorb 实例取证，ArduPilot 路线按 MAVLink 实例（SCALED_IMU2/3、
   * SCALED_PRESSURE2/3）取证，两条路线共用同一张矩阵。
   */
  function sensorMatrix() {
    const groups = new Map();
    const push = (kind, row) => {
      if (!groups.has(kind)) groups.set(kind, { kind: KIND_LABEL[kind] || kind, rows: [] });
      groups.get(kind).rows.push(row);
    };
    for (const r of results) {
      const ev = r.evidence;
      if (!ev || typeof ev !== 'object') continue;
      if (Array.isArray(ev.instances)) {
        const kind = String(r.id || '').replace(/^ap:/, '');
        if (!KIND_LABEL[kind]) continue;
        for (const it of ev.instances) {
          push(kind, {
            instance: `#${it.instance}`,
            status: it.status,
            metric: it.metric || '',
            note: it.peerNote || '',
          });
        }
      } else if (KIND_LABEL[ev.kind] && Number.isFinite(ev.instance)) {
        push(ev.kind, {
          instance: `#${ev.instance + 1}`,
          status: r.status,
          metric: ev.metric || '',
          note: ev.peerNote || '',
        });
      }
    }
    return [...groups.values()];
  }

  /**
   * 开机自检信息：固件上电自述的未就绪消息（GPS 没定位、罗盘没标定、RC 没接……）。
   * 生产板是初始化状态，这些属正常输出，报告里单列出来让人能看见，
   * 但明确标注不参与器件健康判定。
   */
  function bootNoise() {
    const r = results.find((x) => x.id === 'ap:bootstate');
    if (!r) return null;
    const ev = r.evidence || {};
    return {
      total: ev.total || 0,
      init: ev.init || 0,
      external: ev.external || 0,
      other: ev.other || 0,
      hardware: ev.hardware || 0,
      externalLines: ev.externalLines || [],
      hardwareLines: ev.hardwareLines || [],
    };
  }

  /** 导出用的逐实例身份快照；只整理已观测字段，不补造序列号或物理身份。 */
  function sensorIdentitySnapshot() {
    const inventory = Object.values(ctx.state?.sensorIdentityInventory || {});
    const historyMap = ctx.state?.sensorIdentityHistory;
    const latestBySlot = historyMap instanceof Map ? [...historyMap.values()] : [];
    const changes = Array.isArray(ctx.state?.sensorIdentityEvents) ? ctx.state.sensorIdentityEvents : [];
    return {
      total: inventory.length,
      identifiedByDeviceId: inventory.filter((x) => Number.isInteger(x.deviceId)).length,
      unidentified: inventory.filter((x) => !x.physicalToken).length,
      changedSlots: new Set(changes.map((x) => x.slotKey)).size,
      inventory,
      latestBySlot,
      changes,
    };
  }

  /** Profile 预期/实际差异独立导出；confirmed=false 时不得把空缺列表解释为无缺失。 */
  function inventorySnapshot() {
    const p = ctx.state?.profile || null;
    const d = ctx.state?.inventoryDiff || null;
    return {
      profile: p ? {
        profileId: p.profileId || null,
        profileVersion: p.profileVersion || null,
        configured: !!p.configured,
        board: p.board || null,
        source: p.source || null,
        note: p.note || null,
        expectedDevices: p.expectedDevices || [],
      } : null,
      diff: d ? {
        confirmed: !!d.confirmed,
        note: d.note || '',
        matched: d.matched || [],
        missing: d.missing || [],
        extra: d.extra || [],
      } : null,
    };
  }

  function executionPlanSnapshot({ captureCurrent = false } = {}) {
    if (!captureCurrent && Array.isArray(ctx.state?.lastExecutionPlan)) {
      return ctx.state.lastExecutionPlan.map((item) => ({ ...item }));
    }
    const byId = new Map(results.map((r) => [r.id, r]));
    return (plan?.items || []).map((item) => {
      const result = byId.get(item.id);
      const chosen = selection.has(item.id);
      return {
        id: item.id,
        name: item.label || item.name || item.id,
        group: item.groupLabel || item.group || '',
        required: item.required !== false,
        selected: chosen,
        executionStatus: result?.status || (chosen ? 'NOT_RUN' : 'NOT_SELECTED'),
      };
    });
  }

  async function persistReportSnapshot() {
    const frozen = Array.isArray(ctx.state?.lastExecutionPlan)
      ? ctx.state.lastExecutionPlan : executionPlanSnapshot({ captureCurrent: true });
    const byId = new Map(results.map((item) => [item.id, item]));
    const executionPlan = frozen.map((item) => {
      const result = byId.get(item.id);
      return result ? { ...item, executionStatus: result.status } : { ...item };
    });
    ctx.state.lastResults = results;
    ctx.state.lastExecutionPlan = executionPlan;
    const reportState = {
      ...ctx.state,
      lastResults: results.map((item) => ({ ...item })),
      lastPlan: plan,
      lastExecutionPlan: executionPlan.map((item) => ({ ...item })),
      sensorIdentityInventory: { ...(ctx.state.sensorIdentityInventory || {}) },
      sensorIdentityHistory: ctx.state.sensorIdentityHistory instanceof Map
        ? new Map(ctx.state.sensorIdentityHistory) : ctx.state.sensorIdentityHistory,
      sensorIdentityEvents: [...(ctx.state.sensorIdentityEvents || [])],
      manualReviewRecords: [...(ctx.state.manualReviewRecords || [])],
      reportSession: ctx.state.reportSession
        ? { ...ctx.state.reportSession, meta: { ...(ctx.state.reportSession.meta || {}) } } : null,
    };
    ctx.lastReportSnapshot = {
      results: reportState.lastResults,
      state: reportState,
      session: reportState.reportSession,
      planItems: plan?.items ? plan.items.map((item) => ({ ...item })) : null,
      executionPlan: reportState.lastExecutionPlan,
    };
    // Cache the exact legacy TXT and evidence@1 exports with the completed run.
    ctx.lastReportSnapshot.txtReport = buildReport();
    try {
      ctx.lastReportSnapshot.evidenceJson = await buildEvidenceJson();
    } catch (error) {
      ctx.log('warn', `证据 JSON 快照封存失败：${error?.message || error}`);
    }
  }

  function buildReport() {
    const lines = [];
    const statusCount = (s) => results.filter((r) => r.status === s).length;
    lines.push('PIXhawk 产线检测报告（JS 版）');
    lines.push(`生成时间：${fmtStamp()}`);
    lines.push(`连接端口：${ctx.portLabel} @ ${ctx.baud}`);
    lines.push(`判据：${ruleStamp()}`);
    if (ctx.state?.firmware) {
      const fw = ctx.state.firmware;
      lines.push(`固件：${fw.label}${fw.board ? `（板型 ${fw.board}）` : ''} —— ${fw.evidence.join('；')}`);
    }
    if (ctx.state?.topology) {
      lines.push(`硬件拓扑：${topologySummary(ctx.state.topology)}${ctx.state.topology.note ? `；${ctx.state.topology.note}` : ''}`);
    }
    const profileData = inventorySnapshot();
    const profile = profileData.profile;
    const diff = profileData.diff;
    lines.push(`Profile：${profile?.profileId || '未配置'} ${profile?.profileVersion ? 'v' + profile.profileVersion : ''}${profile?.configured ? '' : '（覆盖完整性未验证）'}`);
    if (diff) {
      lines.push(`预期/实际清单：${diff.confirmed ? '已确认' : '未确认'}；命中 ${diff.matched.length}；缺失 ${diff.missing.length}；额外 ${diff.extra.length}`);
      for (const x of diff.missing) lines.push(`  缺失：${x.type}#${x.instance + 1}（${x.required ? '必需' : '可选'}）`);
      for (const x of diff.extra) lines.push(`  Profile 外设备：${x.type}#${x.instance + 1}`);
      if (!diff.confirmed && diff.note) lines.push(`  未确认原因：${diff.note}`);
    }
    const identity = sensorIdentitySnapshot();
    lines.push(`传感器身份清单：${identity.total} 路；device_id 已识别 ${identity.identifiedByDeviceId} 路；身份未知 ${identity.unidentified} 路；会话内身份变化 ${identity.changes.length} 次`);
    for (const x of identity.inventory) {
      const bus = x.bus ? `${x.bus.type || '?'}${x.bus.number ?? '?'}${x.bus.address ? '@' + x.bus.address : ''}` : '总线未知';
      lines.push(`  ${x.topic}#${x.instance}：device_id=${x.deviceId ?? '未知'}；${x.model || x.driver || '型号未知'}；${bus}；${x.isExternal === null ? '内外置未知' : x.isExternal ? '外置' : '内置'}；Profile=${x.profileInventoryStatus || '未比对'}`);
      if (x.identityChangedSincePreviousObservation) lines.push(`    最近一次观测身份变化：前序 device_id=${x.previous?.deviceId ?? '未知'}；当前身份未与前序历史合并`);
    }
    for (const event of identity.changes) {
      lines.push(`  身份变化事件 ${event.at}：${event.slotKey}；device_id ${event.previous?.deviceId ?? '未知'} → ${event.current?.deviceId ?? '未知'}；型号 ${event.previous?.model || '未知'} → ${event.current?.model || '未知'}`);
    }
    if (ctx.state?.reportSession) {
      lines.push(`检测会话：${ctx.state.reportSession.sessionId}；开始 ${ctx.state.reportSession.startedAt}；结束 ${ctx.state.reportSession.endedAt || '未收口'}`);
    }
    if (Number.isFinite(ctx.state?.imuGyroRateMax)) {
      lines.push(`实际发布速率：IMU_GYRO_RATEMAX = ${ctx.state.imuGyroRateMax} Hz（按实测速率判定，未修改飞控参数）`);
    }
    if (isApFirmware()) {
      lines.push(`判据口径：${apJudgeSummary()}`);
      lines.push(`生效阈值：${thresholdSummary(resolveThresholds())}`);
      if (ctx.state?.apReady) {
        lines.push(`开机就绪：${ctx.state.apReady.reason}`
          + `${ctx.state.apReady.ready ? '' : '（未就绪，相关判据结论可信度下降）'}`);
      }
    }
    const execution = executionPlanSnapshot();
    const executionCounts = {
      total: execution.length,
      selected: execution.filter((x) => x.selected).length,
      notRun: execution.filter((x) => x.executionStatus === 'NOT_RUN').length,
      notSelected: execution.filter((x) => x.executionStatus === 'NOT_SELECTED').length,
      skipped: execution.filter((x) => x.executionStatus === 'SKIP').length,
      error: execution.filter((x) => x.executionStatus === 'ERROR').length,
    };
    lines.push(`检测计划：${executionCounts.total} 项；已选择 ${executionCounts.selected}；未选择 ${executionCounts.notSelected}；已选择但未执行 ${executionCounts.notRun}`);
    lines.push(`本轮结果：${results.length} 项 — 通过 ${statusCount('PASS')} / 失败 ${statusCount('FAIL')}`
      + ` / 警告 ${statusCount('WARN')} / 跳过 ${statusCount('SKIP')} / 错误 ${statusCount('ERROR')}`);
    for (const item of execution) {
      if (item.executionStatus === 'NOT_SELECTED') lines.push(`  [NOT_SELECTED] ${item.group} / ${item.name}${item.required ? '（必需项未选择）' : ''}`);
      else if (item.executionStatus === 'NOT_RUN') lines.push(`  [NOT_RUN] ${item.group} / ${item.name}（已选择但未取得结果）`);
    }
    const matrix = sensorMatrix();
    if (matrix.length) {
      lines.push('传感器实例矩阵（逐实例结论 + 同板互证）：');
      lines.push(matrixText(matrix));
    }
    const noise = bootNoise();
    if (noise && noise.total) {
      lines.push('开机自检信息（初始化状态噪声，不参与器件判定）：');
      lines.push(`  启动过程信息 ${noise.init} 条 / 外部条件未就绪 ${noise.external} 条`
        + ` / 其它固件消息 ${noise.other} 条 / 提示硬件访问异常 ${noise.hardware} 条`);
      for (const l of noise.externalLines) lines.push(`  外部条件未就绪：${l}`);
      for (const l of noise.hardwareLines) lines.push(`  提示硬件访问异常（需人工确认）：${l}`);
    }
    const duration = results.reduce((n, r) => n + (r.duration || 0), 0);
    lines.push(`总耗时：${duration.toFixed(1)} s`);
    lines.push('='.repeat(72));
    for (const r of results) {
      lines.push(`[${r.status}] ${r.groupLabel || ''} / ${resultTitle(r)}`
        + `${r.duration !== undefined ? ` (${fmtDuration(r.duration)})` : ''}`);
      lines.push(`    ${r.detail || ''}`);
      lines.push(...evidenceLines(r));
    }
    lines.push('='.repeat(72));
    const fail = statusCount('FAIL');
    const error = statusCount('ERROR');
    const warn = statusCount('WARN');
    const skipped = statusCount('SKIP');
    const incomplete = executionCounts.notRun + executionCounts.notSelected + skipped;
    const unknownStatuses = results.filter((r) => !['PASS', 'FAIL', 'WARN', 'SKIP', 'ERROR'].includes(r.status)).length;
    if (fail) lines.push(`总体：FAIL（${fail} 项失败；另有 ${incomplete} 项未执行/未选择/跳过）`);
    else if (error) lines.push(`总体：ERROR（${error} 项执行错误；不得视为通过）`);
    else if (warn) lines.push(`总体：WARN（${warn} 项警告，需补条件复测；未执行/未选择/跳过 ${incomplete} 项）`);
    else if (incomplete || unknownStatuses) lines.push(`总体：INCOMPLETE（未执行/未选择/跳过 ${incomplete} 项；未知状态 ${unknownStatuses} 项；不构成完整通过）`);
    else lines.push('总体：PASS（检测计划内所有项目均已执行且通过）');
    lines.push(`说明：本报告由 ZettaTree 产线检测工具 JS 版生成；判据 ${ruleStamp()}。`);
    lines.push('完整性说明：SHA-256 摘要仅随“证据 JSON”导出；本 TXT 文本报告未附加摘要，不可作为完整性校验对象。');
    const manualReviews = ctx.state?.manualReviewRecords || [];
    lines.push(`人工复核记录：${manualReviews.length} 条（仅审计留痕，不覆盖原始判定）`);
    for (const record of manualReviews) {
      lines.push(`  - ${record.at || record.createdAt || '时间未知'} | ${record.itemId || record.testId || '项目未知'} | ${record.action || 'REVIEW'} | ${record.operator || '操作员未记录'} | ${record.reason || record.note || '未填写原因'}`);
    }
    return lines.join('\n');
  }

  /** 证据 JSON：每项结论 + 证据 + 生效阈值 + 判据版本，便于复核与基线采集。 */
  async function buildEvidenceJson() {
    const fw = ctx.state?.firmware;
    const execution = executionPlanSnapshot();
    const resultCounts = {
      fail: results.filter((r) => r.status === 'FAIL').length,
      error: results.filter((r) => r.status === 'ERROR').length,
      warn: results.filter((r) => r.status === 'WARN').length,
      skip: results.filter((r) => r.status === 'SKIP').length,
      notRun: execution.filter((x) => x.executionStatus === 'NOT_RUN').length,
      notSelected: execution.filter((x) => x.executionStatus === 'NOT_SELECTED').length,
      unknown: results.filter((r) => !['PASS', 'FAIL', 'WARN', 'SKIP', 'ERROR'].includes(r.status)).length,
    };
    const verdict = resultCounts.fail ? 'FAIL'
      : resultCounts.error ? 'ERROR'
        : resultCounts.warn ? 'WARN'
          : (resultCounts.skip + resultCounts.notRun + resultCounts.notSelected + resultCounts.unknown) ? 'INCOMPLETE'
            : 'PASS';
    const payload = {
      schema: 'pixhawk-tester/evidence@1',
      schemaExtensions: ['sensor-identity-inventory@1', 'sensor-identity-events@1', 'profile-inventory-diff@1', 'execution-plan@1', 'manual-review-records@1'],
      judge: isApFirmware() ? `${AP_RULE_STAMP}` : RULE_STAMP,
      judgeSummary: isApFirmware() ? apJudgeSummary() : '',
      generatedAt: new Date().toISOString(),
      session: ctx.state?.reportSession ? { ...ctx.state.reportSession, meta: { ...ctx.state.reportSession.meta } } : null,
      port: { label: ctx.portLabel, baud: ctx.baud },
      firmware: fw ? { label: fw.label, board: fw.board || null, evidence: fw.evidence } : null,
      topology: ctx.state?.topology || null,
      profile: inventorySnapshot().profile,
      inventoryDiff: inventorySnapshot().diff,
      sensorIdentity: sensorIdentitySnapshot(),
      executionPlan: execution,
      thresholds: isApFirmware() ? resolveThresholds() : null,
      summary: {
        total: results.length,
        planTotal: execution.length,
        selected: execution.filter((x) => x.selected).length,
        pass: results.filter((r) => r.status === 'PASS').length,
        fail: results.filter((r) => r.status === 'FAIL').length,
        warn: results.filter((r) => r.status === 'WARN').length,
        skip: results.filter((r) => r.status === 'SKIP').length,
        error: resultCounts.error,
        notRun: resultCounts.notRun,
        notSelected: resultCounts.notSelected,
        unknown: resultCounts.unknown,
        verdict,
      },
      sensorMatrix: sensorMatrix(),
      bootNoise: bootNoise(),
      ready: ctx.state?.apReady || null,
      manualReviewRecords: ctx.state?.manualReviewRecords || [],
      items: results.map((r) => ({
        id: r.id,
        group: r.groupLabel || '',
        name: resultTitle(r),
        status: r.status,
        duration: r.duration,
        detail: r.detail || '',
        evidence: r.evidence || null,
      })),
    };
    return sealEvidencePayload(payload);
  }

  reportBtn.addEventListener('click', async () => {
    if (!results.length) { toast('还没有结果可保存', 'warn'); return; }
    const text = ctx.lastReportSnapshot?.txtReport || buildReport();
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const name = `PIXhawk6X_检测报告_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.txt`;
    try {
      const saved = await window.native.saveReport({ defaultName: name, text });
      if (saved) {
        toast(`报告已保存：${saved}`, 'ok', 4200);
        ctx.log('info', `报告已保存：${saved}`);
      }
    } catch (err) {
      toast(`保存失败：${err?.message || err}`, 'err');
    }
  });

  evidenceBtn.addEventListener('click', async () => {
    if (!results.length) { toast('还没有结果可导出', 'warn'); return; }
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const name = `PIXhawk6X_检测证据_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.json`;
    try {
      const text = ctx.lastReportSnapshot?.evidenceJson || await buildEvidenceJson();
      const saved = await window.native.saveReport({ defaultName: name, text, ext: 'json' });
      if (saved) {
        toast(`证据已保存：${saved}`, 'ok', 4200);
        ctx.log('info', `证据 JSON 已保存：${saved}`);
      }
    } catch (err) {
      toast(`保存失败：${err?.message || err}`, 'err');
    }
  });

  verifyEvidenceBtn.addEventListener('click', () => {
    evidenceFileInput.value = '';
    evidenceFileInput.click();
  });

  evidenceFileInput.addEventListener('change', async () => {
    const file = evidenceFileInput.files?.[0];
    if (!file) return;
    try {
      const verdict = await verifyEvidenceJson(await file.text());
      const count = verdict.counts
        ? `；项目 ${verdict.counts.total}（PASS ${verdict.counts.pass} / FAIL ${verdict.counts.fail} / WARN ${verdict.counts.warn} / SKIP ${verdict.counts.skip}）`
        : '';
      const level = verdict.verified && verdict.semanticCompatible ? 'ok'
        : (['LEGACY_UNVERIFIED', 'LEGACY_UNVERIFIED_WITH_UNKNOWN_EXTENSIONS',
          'INTEGRITY_UNAVAILABLE', 'VERIFIED_WITH_UNKNOWN_EXTENSIONS'].includes(verdict.status) ? 'warn' : 'err');
      toast(`${verdict.status}：${verdict.message || ''}${count}`, level, 6500);
      ctx.log(level === 'ok' ? 'ok' : level === 'warn' ? 'warn' : 'error',
        `证据文件校验 ${file.name}：${verdict.status}；${verdict.message || ''}`);
    } catch (err) {
      toast(`证据校验失败：${err?.message || err}`, 'err');
      ctx.log('error', `证据文件校验失败：${err?.message || err}`);
    }
  });

  // ---------------------------------------------------------------------
  // 初始化
  // ---------------------------------------------------------------------

  renderGroups();
  renderResults();
  refreshPorts();
  updateConnCard();
  setDetailTab('problem');

  return {
    element: root,
    activate() {
      active = true;
      refreshPorts();
      updateConnCard();
      if (ctx.conn?.lastHeartbeat) ctx.status(`已连接 ${ctx.portLabel}`, 'ok');
    },
    deactivate() {
      active = false;
    },
  };
}
