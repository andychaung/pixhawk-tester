'use strict';

import { ctx } from '../ui/session.js';
import {
  DYNAMIC_CATEGORIES, DYNAMIC_TESTS, SIX_FACES,
  captureSixFace, evaluateSixFace, captureGyroBaseline, captureGyroAxis,
  captureMagRotation, captureRc, captureEthernet, runCanDynamic, createManualRecord,
} from '../core/dynamic.js';
import { h, clear, fmtStamp } from '../ui/dom.js';
import { toast, confirmDialog, openDrawer } from '../ui/overlay.js';
import { runMotionGuide } from './guided.js';

const MODE_LABEL = {
  sixface: '六面静态采集',
  gyro3: '三轴手动转动',
  mag360: '360° 旋转采集',
  'manual-cycles': '循环记录',
  manual: '操作员确认',
  rc: 'RC 实时采集',
  can: 'CAN 环回',
  eth: '以太网链路',
};

const worst = (list) => (list.includes('FAIL') ? 'FAIL' : list.includes('WARN') ? 'WARN' : 'PASS');
export function createAdvancedView(root) {
  const results = new Map();     // testId -> { status, detail, data, at }
  const sessions = new Map();    // testId -> 采集中间数据
  const cardNodes = new Map();
  let category = 'all';
  let activeTestId = null;
  let drawer = null;
  let activeBanner = null;

  // ---------------------------------------------------------------------
  // 外壳
  // ---------------------------------------------------------------------

  const statDone = makeHeroStat('已完成', '');
  const statPass = makeHeroStat('通过', 'pass');
  const statBad = makeHeroStat('问题', 'fail');
  const guideBtn = h('button', { class: 'btn primary lg adv-guide-btn', text: '▶ 自动引导测试' });
  guideBtn.addEventListener('click', () => openGuidePlan());
  const hero = h('div', { class: 'adv-hero' },
    h('div', { class: 'adv-hero-copy' },
      h('h2', {}, '高级动态测试 ', h('em', { text: '全功能界面' })),
      h('p', { text: '在基础产线项之外增加动态测试：六面重力、三轴转动、磁罗盘旋转、RC 输入、'
        + 'CAN/以太网动态、重启与上电循环。能实测的项目一律真采数据；需要治具或人眼确认的项目'
        + '按操作员记录，不伪造自动结论。型式试验（温升/振动/EMI）仅作记录入口。' })),
    h('div', { class: 'adv-hero-act' }, guideBtn,
      h('span', { class: 'adv-guide-sub', text: '识别放置方向 · 自动进入下一项' })),
    h('div', { class: 'spacer' }),
    h('div', { class: 'adv-score' }, statDone.node, statPass.node, statBad.node),
  );

  const catChips = new Map();
  const toolbar = h('div', { class: 'adv-toolbar' });
  const allChip = h('button', {
    class: 'filter-chip active', text: '全部',
    onclick: () => setCategory('all'),
  });
  catChips.set('all', allChip);
  toolbar.append(allChip);
  for (const cat of DYNAMIC_CATEGORIES) {
    const chip = h('button', {
      class: 'filter-chip', text: cat.label,
      onclick: () => setCategory(cat.id),
    });
    catChips.set(cat.id, chip);
    toolbar.append(chip);
  }
  toolbar.append(h('div', { class: 'spacer' }));
  const resetAllBtn = h('button', { class: 'btn sm ghost', text: '清空记录' });
  const reportBtn = h('button', { class: 'btn sm', text: '导出报告' });
  toolbar.append(resetAllBtn, reportBtn);

  const grid = h('div', { class: 'adv-grid' });
  const container = h('div', { class: 'adv-view' }, hero, toolbar, grid);
  root.append(container);

  function makeHeroStat(label, kind) {
    const b = h('b', { text: '0' });
    const node = h('div', { class: `stat ${kind}` }, b, h('span', { text: label }));
    return { node, b };
  }

  // ---------------------------------------------------------------------
  // 卡片
  // ---------------------------------------------------------------------

  for (const test of DYNAMIC_TESTS) {
    const statusHost = h('span');
    const name = h('span', { class: 'ac-name', text: test.name });
    const resultText = h('span', { class: 'txt', text: '尚未测试' });
    const resultHost = h('div', { class: 'ac-result' }, resultText);
    const openBtn = h('button', { class: 'btn sm primary', text: '进入测试' });
    openBtn.addEventListener('click', (e) => { e.stopPropagation(); openTest(test); });
    const card = h('div', { class: 'adv-card', dataset: { id: test.id } },
      h('div', { class: 'ac-top' },
        h('span', { class: `prio ${test.priority}`, text: test.priority }),
        name,
        statusHost),
      h('div', { class: 'ac-desc', text: test.desc }),
      h('div', { class: 'ac-meta' },
        h('span', { class: 'mode-tag', text: MODE_LABEL[test.mode] || test.mode }),
        h('span', { text: `需要：${test.needs}` }),
        h('span', { text: test.time })),
      resultHost,
      h('div', { class: 'row end' }, openBtn),
    );
    card.addEventListener('click', () => openTest(test));
    grid.append(card);
    cardNodes.set(test.id, { card, statusHost, resultText, openBtn });
    updateCard(test.id);
  }

  function updateCard(id) {
    const node = cardNodes.get(id);
    if (!node) return;
    const r = results.get(id);
    node.card.classList.remove('done-pass', 'done-fail', 'done-warn');
    clear(node.statusHost);
    if (!r) {
      node.statusHost.append(h('span', { class: 'status-pill pending', text: '未测' }));
      node.resultText.textContent = '尚未测试';
      node.openBtn.textContent = '进入测试';
      return;
    }
    node.statusHost.append(h('span', { class: `status-pill ${r.status.toLowerCase()}`, text: statusLabel(r.status) }));
    node.resultText.textContent = r.detail || '';
    node.openBtn.textContent = '查看 / 重测';
    node.card.classList.add(r.status === 'PASS' ? 'done-pass' : r.status === 'FAIL' ? 'done-fail' : 'done-warn');
    if (activeTestId === id && activeBanner) activeBanner();
  }

  function updateSummary() {
    let pass = 0; let fail = 0; let warn = 0;
    for (const r of results.values()) {
      if (r.status === 'PASS') pass++;
      else if (r.status === 'FAIL') fail++;
      else if (r.status === 'WARN') warn++;
    }
    statDone.b.textContent = String(results.size);
    statPass.b.textContent = String(pass);
    statBad.b.textContent = String(fail + warn);
  }

  function setCategory(cat) {
    category = cat;
    for (const [key, chip] of catChips) chip.classList.toggle('active', key === cat);
    for (const test of DYNAMIC_TESTS) {
      const node = cardNodes.get(test.id);
      if (node) node.card.classList.toggle('hidden', cat !== 'all' && test.category !== cat);
    }
  }

  // ---------------------------------------------------------------------
  // 通用
  // ---------------------------------------------------------------------

  function ensureConnected() {
    if (ctx.connected && ctx.conn) return true;
    toast('请先连接飞控（右上角「连接」或基础测试页的设备连接）', 'warn');
    return false;
  }

  function setStatusText(text, kind) {
    ctx.status(text, kind);
  }

  function record(test, payload) {
    const entry = { ...payload, at: Date.now() };
    results.set(test.id, entry);
    updateCard(test.id);
    updateSummary();
    ctx.log(payload.status === 'PASS' ? 'info' : payload.status === 'FAIL' ? 'err' : 'warn',
      `高级测试 / ${test.name}：${payload.status} — ${payload.detail}`);
    setStatusText(`${test.name}：${statusLabel(payload.status)}`,
      payload.status === 'PASS' ? 'ok' : payload.status === 'FAIL' ? 'err' : 'warn');
    return entry;
  }

  function clearResult(test) {
    results.delete(test.id);
    updateCard(test.id);
    updateSummary();
  }

  function statusLabel(status) {
    return { PASS: '通过', FAIL: '失败', WARN: '警告' }[status] || status;
  }

  function bannerNode(test, extraText = '') {
    const r = results.get(test.id);
    if (!r) {
      return h('div', { class: 'hint-line', style: 'margin-top:12px',
        text: extraText || '尚未得出判定。完成采集后会自动记录结果。' });
    }
    return h('div', { class: `result-banner ${r.status.toLowerCase()}` },
      h('span', { class: `status-pill ${r.status.toLowerCase()}`, text: statusLabel(r.status) }),
      h('div', { class: 'rb-text' }, h('b', { text: `${new Date(r.at).toLocaleTimeString()} · ` }), r.detail || ''));
  }

  function openTest(test) {
    if (drawer) { drawer.close(); drawer = null; }
    activeTestId = test.id;
    activeBanner = null;
    const session = sessions.get(test.id) || (() => { const s = {}; sessions.set(test.id, s); return s; })();

    let bodyNode;
    try {
      bodyNode = buildBody(test, session);
    } catch (err) {
      bodyNode = h('div', { class: 'empty-note', text: `构建界面失败：${err.message || err}` });
    }

    drawer = openDrawer({
      title: test.name,
      subtitle: `${test.priority} · ${MODE_LABEL[test.mode] || test.mode} · ${test.needs} · ${test.time}`,
      body: bodyNode,
      onClose: () => {
        drawer = null;
        activeTestId = null;
        activeBanner = null;
      },
    });
    activeBanner = () => {
      const host = drawer?.body?.querySelector?.('#adv-banner-host');
      if (!host) return;
      clear(host);
      host.append(bannerNode(test));
    };
  }

  // ---------------------------------------------------------------------
  // 自动引导
  // ---------------------------------------------------------------------

  let guideRunning = false;

  function askGuidePlan(defaultIds = ['accel6', 'gyro3', 'mag360']) {
    return new Promise((resolve) => {
      const options = [
        ['accel6', '六面重力', '按图示逐面放置，识别到目标面朝下后自动记录并翻到下一面'],
        ['gyro3', '陀螺仪三轴', '先采静止基线，再按倒计时分别绕 X/Y/Z 轴转动'],
        ['mag360', '磁罗盘 360°', '远离磁源，水平匀速旋转一整圈，自动采集 14 s'],
      ];
      const boxes = new Map();
      const body = h('div', { class: 'guide-plan' });
      for (const [id, name, desc] of options) {
        const cb = h('input', { type: 'checkbox', checked: defaultIds.includes(id), class: 'gp-cb' });
        boxes.set(id, cb);
        body.append(h('label', { class: 'guide-plan-row' },
          cb,
          h('div', { class: 'gp-txt' }, h('b', { text: name }), h('small', { text: desc }))));
      }
      body.append(h('div', { class: 'guide-plan-note',
        text: '引导过程只读传感器数据，不改参数、不写 Flash；随时可点「退出引导」。' }));
      const allBtn = h('button', {
        class: 'btn sm ghost', text: '全选',
        onclick: () => { for (const cb of boxes.values()) cb.checked = true; },
      });
      confirmDialog({
        title: '自动引导测试',
        subtitle: '选择要自动运行的动态项（需要飞控已连接）',
        body, okText: '开始引导', extra: allBtn,
      }).then((ok) => {
        if (!ok) return resolve(null);
        const plan = [...boxes].filter(([, cb]) => cb.checked).map(([id]) => id);
        if (!plan.length) { toast('至少选择一项', 'warn'); return resolve(null); }
        return resolve(plan);
      });
    });
  }

  async function openGuidePlan(defaultIds) {
    if (guideRunning) { toast('自动引导正在进行中', 'info'); return; }
    if (!ensureConnected()) return;
    const plan = await askGuidePlan(defaultIds);
    if (!plan) return;
    await startGuide(plan);
  }

  async function startGuide(plan) {
    if (guideRunning) return;
    if (!ensureConnected()) return;
    if (drawer) { drawer.close(); drawer = null; activeTestId = null; activeBanner = null; }
    guideRunning = true;
    try {
      const testById = new Map(DYNAMIC_TESTS.map((t) => [t.id, t]));
      await runMotionGuide({
        conn: ctx.conn,
        state: ctx.state,
        plan,
        sessions,
        onRecord: (id, payload) => {
          const test = testById.get(id);
          if (test) record(test, payload);
        },
      });
    } catch (err) {
      toast(`自动引导出错：${err.message || err}`, 'err');
    } finally {
      guideRunning = false;
    }
  }

  function buildBody(test, session) {
    const wrap = h('div');
    wrap.append(h('div', { class: 'adv-instructions' }, h('b', { text: '判据与操作：' }), test.desc));
    const bannerHost = h('div', { id: 'adv-banner-host' }, bannerNode(test));
    let content;
    switch (test.mode) {
      case 'sixface': content = buildSixFace(test, session, bannerHost); break;
      case 'gyro3': content = buildGyro3(test, session, bannerHost); break;
      case 'mag360': content = buildMag360(test, session, bannerHost); break;
      case 'rc': content = buildRc(test, session, bannerHost); break;
      case 'can': content = buildCan(test, session, bannerHost); break;
      case 'eth': content = buildEth(test, session, bannerHost); break;
      case 'manual-cycles': content = buildCycles(test, session, bannerHost); break;
      default: content = buildManual(test, session, bannerHost); break;
    }
    wrap.append(content, bannerHost);
    return wrap;
  }

  // ---------------------------------------------------------------------
  // 六面重力
  // ---------------------------------------------------------------------

  function buildSixFace(test, session, bannerHost) {
    session.faces ||= {};
    const gridNode = h('div', { class: 'face-grid' });
    const progress = h('div', { class: 'hint-line', style: 'margin-bottom:10px' });
    const resetBtn = h('button', { class: 'btn sm ghost', text: '清空六面数据' });
    const autoBtn = h('button', { class: 'btn sm primary', text: '自动引导（识别放置）' });
    autoBtn.addEventListener('click', () => openGuidePlan(['accel6']));
    const busyState = { value: false };

    const refreshBanner = () => {
      clear(bannerHost);
      bannerHost.append(bannerNode(test,
        `已采集 ${Object.keys(session.faces).length}/6 面，`
        + '请按顺序把对应面朝下静置后点击该面的「采集」。'));
    };

    const tryEvaluate = () => {
      const caps = SIX_FACES.map((f) => session.faces[f.id]).filter(Boolean);
      if (caps.length < 6) return;
      const verdict = evaluateSixFace(caps);
      record(test, verdict);
    };

    const renderGrid = () => {
      clear(gridNode);
      for (const face of SIX_FACES) {
        const cap = session.faces[face.id];
        const btn = h('button', { class: 'btn sm', text: cap ? '重新采集' : '采集' });
        const val = h('div', { class: `ft-val${cap ? (cap.status === 'PASS' ? ' ok' : ' bad') : ''}`,
          text: cap ? cap.detail : '尚未采集' });
        btn.addEventListener('click', async () => {
          if (busyState.value) return;
          if (!ensureConnected()) return;
          busyState.value = true;
          btn.disabled = true; btn.textContent = '采集中…';
          try {
            const res = await captureSixFace(ctx.conn, ctx.state, face);
            session.faces[face.id] = res;
            renderGrid();
            progress.textContent = `已采集 ${Object.keys(session.faces).length}/6 面`;
            tryEvaluate();
            refreshBanner();
          } catch (err) {
            toast(`采集失败：${err.message || err}`, 'err');
          } finally {
            busyState.value = false;
          }
        });
        const tile = h('div', { class: `face-tile${cap ? (cap.status === 'PASS' ? ' ok' : ' bad') : ''}` },
          h('div', { class: 'ft-top' },
            h('span', { class: 'ft-name', text: face.label }),
            h('span', { class: 'status-pill ' + (cap ? (cap.status === 'PASS' ? 'pass' : 'warn') : 'pending'),
              text: cap ? (cap.status === 'PASS' ? '正常' : '注意') : '待测' })),
          val,
          h('div', { class: 'ft-hint', text: face.hint }),
          btn);
        gridNode.append(tile);
      }
    };

    resetBtn.addEventListener('click', () => {
      session.faces = {};
      clearResult(test);
      renderGrid();
      progress.textContent = '已采集 0/6 面';
      refreshBanner();
    });

    renderGrid();
    progress.textContent = `已采集 ${Object.keys(session.faces).length}/6 面`;
    return h('div', {},
      h('div', { class: 'row', style: 'margin-bottom:9px' },
        h('span', { class: 'pill-soft', text: 'IMU #1 · sensor_accel' }),
        h('span', { class: 'hint-line', text: '每面放稳后自动识别，不必点采集' }),
        h('div', { class: 'spacer' }), autoBtn, resetBtn),
      progress, gridNode);
  }

  // ---------------------------------------------------------------------
  // 陀螺仪三轴
  // ---------------------------------------------------------------------

  function buildGyro3(test, session, bannerHost) {
    session.axes ||= {};
    const rows = new Map();
    const metrics = makeMetrics([
      ['样本数', '0'], ['主轴峰值', '0.0 dps'], ['计时', '—'],
    ]);
    const busyState = { value: false };
    let timer = null;

    const refreshBanner = () => {
      clear(bannerHost);
      bannerHost.append(bannerNode(test, '先采静止基线，再分别绕 X/Y/Z 轴转动 90° 后回位。'));
    };

    const evaluate = () => {
      if (!session.axes.x || !session.axes.y || !session.axes.z) return;
      const list = ['x', 'y', 'z'].map((a) => session.axes[a]);
      const status = worst(list.map((x) => x.status));
      const baselineTxt = session.baseline
        ? `静止基线峰值 ${(session.baseline.peak * 180 / Math.PI).toFixed(1)} dps（${session.baseline.status}）`
        : '未采集静止基线';
      record(test, {
        status,
        detail: `${baselineTxt}；` + ['x', 'y', 'z'].map((a) => `${a.toUpperCase()}: ${session.axes[a].detail}`).join('；'),
        data: { baseline: session.baseline, axes: session.axes },
      });
    };

    const stopTimer = () => { if (timer) { clearInterval(timer); timer = null; } };
    const countdown = (ms) => {
      stopTimer();
      const end = Date.now() + ms;
      metrics.set(2, `${(ms / 1000).toFixed(0)}s`);
      timer = setInterval(() => {
        const left = Math.max(0, end - Date.now());
        metrics.set(2, `${(left / 1000).toFixed(1)}s`);
        if (left <= 0) stopTimer();
      }, 100);
    };

    const setBusy = (on) => {
      busyState.value = on;
      for (const { btn } of rows.values()) btn.disabled = on;
      if (baselineBtn) baselineBtn.disabled = on;
    };

    const baselineLine = h('div', { class: 'axis-row' },
      h('span', { class: 'ax-name', text: '静止' }),
      h('span', { class: 'ax-desc', text: '板子静置在桌面，采集 1.8 s 零偏基线（未校准零偏另见基础测试）。' }),
      h('span', { class: 'ax-status' }),
      h('button', { class: 'btn sm', text: '采集基线' }));
    const baselineBtn = baselineLine.querySelector('button');
    baselineBtn.addEventListener('click', async () => {
      if (busyState.value) return;
      if (!ensureConnected()) return;
      setBusy(true);
      metrics.set(0, '0'); metrics.set(1, '0.0 dps');
      countdown(1800);
      try {
        const res = await captureGyroBaseline(ctx.conn, ctx.state, 1800);
        session.baseline = res;
        const st = baselineLine.querySelector('.ax-status');
        clear(st);
        st.append(h('span', { class: `status-pill ${res.status.toLowerCase()}`, text: statusLabel(res.status) }));
        baselineLine.querySelector('.ax-desc').textContent =
          `静止峰值 ${(res.peak * 180 / Math.PI).toFixed(2)} dps · ${res.samples} 个快照`
          + (res.status === 'PASS' ? '（<5 dps）' : '（>5 dps，未校准零偏可解释一部分）');
        evaluate();
        refreshBanner();
      } catch (err) {
        toast(`基线采集失败：${err.message || err}`, 'err');
      } finally {
        stopTimer(); setBusy(false); metrics.set(2, '—');
      }
    });

    const container = h('div', {}, metrics.node, baselineLine);

    for (const axis of ['x', 'y', 'z']) {
      const statusHost = h('span', { class: 'ax-status' });
      const btn = h('button', { class: 'btn sm', text: `采集 5 s（绕 ${axis.toUpperCase()} 轴转动）` });
      const row = h('div', { class: 'axis-row' },
        h('span', { class: 'ax-name', text: axis.toUpperCase() }),
        h('span', { class: 'ax-desc', text: `绕 ${axis.toUpperCase()} 轴约 90° 再回位，保持转动 3~5 秒。` }),
        statusHost, btn);
      rows.set(axis, { row, btn, statusHost });
      btn.addEventListener('click', async () => {
        if (busyState.value) return;
        if (!ensureConnected()) return;
        setBusy(true);
        metrics.set(0, '0'); metrics.set(1, '0.0 dps');
        countdown(5000);
        let peak = 0; let count = 0;
        try {
          const res = await captureGyroAxis(ctx.conn, ctx.state, axis, 5000, (s, n) => {
            count = n;
            peak = Math.max(peak, Math.abs(s[axis]));
            metrics.set(0, String(n));
            metrics.set(1, `${(peak * 180 / Math.PI).toFixed(1)} dps`);
          });
          session.axes[axis] = res;
          clear(statusHost);
          statusHost.append(h('span', { class: `status-pill ${res.status.toLowerCase()}`, text: statusLabel(res.status) }));
          btn.textContent = '重新采集';
          evaluate();
          refreshBanner();
        } catch (err) {
          toast(`采集失败：${err.message || err}`, 'err');
        } finally {
          stopTimer(); setBusy(false); metrics.set(2, '—');
        }
      });
      container.append(row);
    }

    const resetBtn = h('button', { class: 'btn sm ghost', text: '清空本轮数据' });
    const autoBtn = h('button', { class: 'btn sm primary', text: '自动引导三轴' });
    autoBtn.addEventListener('click', () => openGuidePlan(['gyro3']));
    resetBtn.addEventListener('click', () => {
      session.axes = {};
      session.baseline = null;
      for (const { statusHost } of rows.values()) clear(statusHost);
      for (const axis of ['x', 'y', 'z']) {
        rows.get(axis).btn.textContent = `采集 5 s（绕 ${axis.toUpperCase()} 轴转动）`;
      }
      clear(baselineLine.querySelector('.ax-status'));
      baselineLine.querySelector('.ax-desc').textContent =
        '板子静置在桌面，采集 1.8 s 零偏基线（未校准零偏另见基础测试）。';
      clearResult(test);
      refreshBanner();
    });
    container.append(h('div', { class: 'row end', style: 'margin-top:8px' }, autoBtn, resetBtn));
    refreshBanner();
    return container;
  }

  function makeMetrics(items) {
    const node = h('div', { class: 'live-metrics' });
    const values = [];
    for (const [label] of items) {
      const b = h('b', { text: '—' });
      values.push(b);
      node.append(h('div', { class: 'metric' }, h('span', { text: label }), b));
    }
    return {
      node,
      set(index, value) { if (values[index]) values[index].textContent = value; },
    };
  }

  // ---------------------------------------------------------------------
  // 磁力计 360°
  // ---------------------------------------------------------------------

  function buildMag360(test, session, bannerHost) {
    const metrics = makeMetrics([['样本数', '0'], ['最近 |m|', '—'], ['首尾夹角', '—']]);
    const progress = h('div', { class: 'hint-line', style: 'margin-bottom:10px',
      text: '把板子远离磁源，在水平面缓慢转满一圈；采集 14 秒。' });
    const startBtn = h('button', { class: 'btn primary', text: '开始 14 s 旋转采集' });
    const resetBtn = h('button', { class: 'btn sm ghost', text: '清空结果' });
    const autoBtn = h('button', { class: 'btn sm primary', text: '自动引导' });
    autoBtn.addEventListener('click', () => openGuidePlan(['mag360']));
    const busyState = { value: false };
    let timer = null;

    const refreshBanner = () => {
      clear(bannerHost);
      bannerHost.append(bannerNode(test, '尚未采集。请远离磁源、匀速旋转一周后重试。'));
    };

    startBtn.addEventListener('click', async () => {
      if (busyState.value) return;
      if (!ensureConnected()) return;
      busyState.value = true;
      startBtn.disabled = true; resetBtn.disabled = true;
      startBtn.textContent = '采集中…';
      metrics.set(0, '0'); metrics.set(1, '—'); metrics.set(2, '—');
      let first = null; let minNorm = Infinity; let count = 0;
      const end = Date.now() + 14000;
      timer = setInterval(() => {
        const left = Math.max(0, end - Date.now());
        progress.textContent = `采集中… 剩余 ${(left / 1000).toFixed(1)} s（保持旋转）`;
        if (left <= 0) { clearInterval(timer); timer = null; }
      }, 100);
      try {
        const res = await captureMagRotation(ctx.conn, ctx.state, 14000, (s, n) => {
          count = n;
          const norm = Math.sqrt(s.x ** 2 + s.y ** 2 + s.z ** 2);
          minNorm = Math.min(minNorm, norm);
          if (!first) first = { x: s.x, y: s.y, z: s.z };
          const dot = first.x * s.x + first.y * s.y + first.z * s.z;
          const angle = Math.acos(Math.max(-1, Math.min(1, dot / Math.max(Math.hypot(first.x, first.y, first.z) * norm, 1e-9)))) * 180 / Math.PI;
          metrics.set(0, String(n));
          metrics.set(1, `${norm.toFixed(3)} G`);
          metrics.set(2, `${angle.toFixed(1)}°`);
        });
        session.capture = res;
        record(test, res);
        progress.textContent = '采集完成。';
        refreshBanner();
      } catch (err) {
        toast(`采集失败：${err.message || err}`, 'err');
        progress.textContent = '采集失败，请重试。';
      } finally {
        if (timer) { clearInterval(timer); timer = null; }
        busyState.value = false;
        startBtn.disabled = false; resetBtn.disabled = false;
        startBtn.textContent = '重新采集 14 s';
      }
    });

    resetBtn.addEventListener('click', () => {
      session.capture = null;
      clearResult(test);
      metrics.set(0, '0'); metrics.set(1, '—'); metrics.set(2, '—');
      progress.textContent = '已清空。把板子远离磁源，在水平面缓慢转满一圈；采集 14 秒。';
      refreshBanner();
    });

    if (session.capture) {
      progress.textContent = '上次采集结果如下，可重新采集。';
      startBtn.textContent = '重新采集 14 s';
    }
    refreshBanner();
    return h('div', {},
      h('div', { class: 'row', style: 'margin-bottom:9px' },
        h('span', { class: 'pill-soft', text: 'sensor_mag #1 · raw' }),
        h('span', { class: 'hint-line', text: '未扣硬磁偏置，|m| 幅度不作判据' }),
        h('div', { class: 'spacer' }), autoBtn, resetBtn),
      metrics.node, progress,
      h('div', { class: 'row' }, startBtn));
  }

  // ---------------------------------------------------------------------
  // RC
  // ---------------------------------------------------------------------

  function buildRc(test, session, bannerHost) {
    const metrics = makeMetrics([['帧数', '0'], ['通道数', '0'], ['有效通道', '0']]);
    const progress = h('div', { class: 'hint-line', style: 'margin-bottom:10px',
      text: '给遥控器上电、对频后，在 6 秒内拨动至少两个摇杆。' });
    const startBtn = h('button', { class: 'btn primary', text: '开始 6 s 采集' });
    const resetBtn = h('button', { class: 'btn sm ghost', text: '清空结果' });
    let busy = false;

    const refreshBanner = () => {
      clear(bannerHost);
      bannerHost.append(bannerNode(test, '尚未采集。请确认 RC 接收机已连接并输出 SBUS/CRSF。'));
    };

    startBtn.addEventListener('click', async () => {
      if (busy) return;
      if (!ensureConnected()) return;
      busy = true; startBtn.disabled = true; resetBtn.disabled = true;
      startBtn.textContent = '采集中…';
      const end = Date.now() + 6000;
      const timer = setInterval(() => {
        const left = Math.max(0, end - Date.now());
        progress.textContent = `采集中… 剩余 ${(left / 1000).toFixed(1)} s（请拨动摇杆）`;
        if (left <= 0) clearInterval(timer);
      }, 100);
      try {
        const res = await captureRc(ctx.conn, ctx.state, 6000, (vals, n) => {
          metrics.set(0, String(n));
          metrics.set(1, String(vals.length));
          const valid = vals.filter((v) => v >= 800 && v <= 2200).length;
          metrics.set(2, String(valid));
        });
        session.result = res;
        record(test, res);
        progress.textContent = '采集完成。';
        refreshBanner();
      } catch (err) {
        toast(`采集失败：${err.message || err}`, 'err');
      } finally {
        clearInterval(timer);
        busy = false; startBtn.disabled = false; resetBtn.disabled = false;
        startBtn.textContent = '重新采集 6 s';
      }
    });

    resetBtn.addEventListener('click', () => {
      session.result = null;
      clearResult(test);
      refreshBanner();
    });

    if (session.result) startBtn.textContent = '重新采集 6 s';
    refreshBanner();
    return h('div', {}, metrics.node, progress, h('div', { class: 'row' }, startBtn, resetBtn));
  }

  // ---------------------------------------------------------------------
  // CAN / 以太网
  // ---------------------------------------------------------------------

  function buildCan(test, session, bannerHost) {
    const progress = h('div', { class: 'hint-line', style: 'margin-bottom:10px',
      text: '要求 CAN1_H↔CAN2_H、CAN1_L↔CAN2_L 跳线已接；多窗口判双向 RX 增长。' });
    const runBtn = h('button', { class: 'btn primary', text: '运行 CAN 动态环回' });
    let busy = false;
    const refreshBanner = () => {
      clear(bannerHost);
      bannerHost.append(bannerNode(test, '尚未运行。'));
    };
    runBtn.addEventListener('click', async () => {
      if (busy) return;
      if (!ensureConnected()) return;
      busy = true; runBtn.disabled = true; runBtn.textContent = '运行中…';
      progress.textContent = '正在多窗口采样 uavcan status（约 20~30 s）…';
      try {
        const res = await runCanDynamic(ctx.conn, ctx.state);
        session.result = res;
        record(test, res);
        progress.textContent = '运行完成。';
        refreshBanner();
      } catch (err) {
        toast(`CAN 测试失败：${err.message || err}`, 'err');
        progress.textContent = '运行失败，请检查跳线与 uavcan 是否启动。';
      } finally {
        busy = false; runBtn.disabled = false; runBtn.textContent = '重新运行';
      }
    });
    if (session.result) runBtn.textContent = '重新运行';
    refreshBanner();
    return h('div', {}, progress, h('div', { class: 'row' }, runBtn));
  }

  function buildEth(test, session, bannerHost) {
    const progress = h('div', { class: 'hint-line', style: 'margin-bottom:10px',
      text: '需要网线直连 PC，且飞控 eth0 已获取 IP（默认 192.168.0.3/24）。' });
    const runBtn = h('button', { class: 'btn primary', text: '读取 eth0 并 ping' });
    let busy = false;
    const refreshBanner = () => {
      clear(bannerHost);
      bannerHost.append(bannerNode(test, '尚未运行。'));
    };
    runBtn.addEventListener('click', async () => {
      if (busy) return;
      if (!ensureConnected()) return;
      busy = true; runBtn.disabled = true; runBtn.textContent = '检查中…';
      progress.textContent = '读取 ifconfig eth0 并 ping 4 包…';
      try {
        const res = await captureEthernet(ctx.conn, ctx.state);
        session.result = res;
        record(test, res);
        progress.textContent = '检查完成。';
        refreshBanner();
      } catch (err) {
        toast(`以太网检查失败：${err.message || err}`, 'err');
      } finally {
        busy = false; runBtn.disabled = false; runBtn.textContent = '重新检查';
      }
    });
    if (session.result) runBtn.textContent = '重新检查';
    refreshBanner();
    return h('div', {}, progress, h('div', { class: 'row' }, runBtn));
  }

  // ---------------------------------------------------------------------
  // 循环记录（重启 / 上电）
  // ---------------------------------------------------------------------

  function buildCycles(test, session, bannerHost) {
    session.records ||= [];
    const total = test.cycles || 10;
    const dots = h('div', { class: 'cycle-dots' });
    const summary = h('div', { class: 'hint-line', style: 'margin-bottom:9px' });
    const note = h('textarea', { class: 'input', rows: '2', placeholder: '本轮备注（可选）：异常现象/灯语/异味等' });
    const okBtn = h('button', { class: 'btn sm green', text: '本轮正常' });
    const badBtn = h('button', { class: 'btn sm danger', text: '本轮异常' });
    const undoBtn = h('button', { class: 'btn sm ghost', text: '撤销上一轮' });
    const rebootBtn = test.id === 'reboot10'
      ? h('button', { class: 'btn sm', text: '下发重启（本轮）' })
      : null;

    const refreshBanner = () => {
      clear(bannerHost);
      bannerHost.append(bannerNode(test, `已完成 ${session.records.length}/${total} 轮。`));
    };

    const evaluate = () => {
      if (session.records.length < total) return;
      const bad = session.records.filter((r) => !r.ok);
      const status = bad.length === 0 ? 'PASS' : bad.length === 1 ? 'WARN' : 'FAIL';
      const notes = bad.filter((r) => r.note).map((r) => `第${r.index}轮：${r.note}`).join('；');
      record(test, {
        status,
        detail: `${session.records.length} 轮中异常 ${bad.length} 轮`
          + (bad.length ? `（第 ${bad.map((r) => r.index).join('/')} 轮）` : '')
          + `${notes ? `；记录：${notes}` : ''}`
          + (status === 'WARN' ? '；单次异常建议追加 5 轮复测' : ''),
        data: { records: session.records },
      });
    };

    const render = () => {
      clear(dots);
      for (let i = 1; i <= total; i++) {
        const rec = session.records[i - 1];
        dots.append(h('span', {
          class: `cycle-dot${rec ? (rec.ok ? ' ok' : ' bad') : ''}`,
          text: String(i),
          title: rec ? (rec.ok ? '正常' : `异常${rec.note ? `：${rec.note}` : ''}`) : '未记录',
        }));
      }
      const good = session.records.filter((r) => r.ok).length;
      const bad = session.records.length - good;
      summary.textContent = `已完成 ${session.records.length}/${total} 轮 — 正常 ${good}，异常 ${bad}`
        + (session.records.length >= total ? '（已满，可撤销后重记）' : '');
      okBtn.disabled = badBtn.disabled = session.records.length >= total;
      undoBtn.disabled = session.records.length === 0;
      if (rebootBtn) rebootBtn.disabled = !ctx.connected || session.records.length >= total;
    };

    const add = (ok) => {
      if (session.records.length >= total) return;
      const noteText = note.value.trim();
      session.records.push({ index: session.records.length + 1, ok, note: noteText, at: Date.now() });
      note.value = '';
      render();
      evaluate();
      refreshBanner();
    };

    okBtn.addEventListener('click', () => add(true));
    badBtn.addEventListener('click', () => add(false));
    undoBtn.addEventListener('click', () => {
      if (!session.records.length) return;
      session.records.pop();
      if (session.records.length < total) clearResult(test);
      render();
      refreshBanner();
    });
    if (rebootBtn) {
      rebootBtn.addEventListener('click', async () => {
        if (!ensureConnected()) return;
        const yes = await confirmDialog({
          title: '下发重启命令？',
          body: '飞控会立即重启，USB 串口可能短暂断开。等待心跳恢复后，确认传感器实例齐全，再记录本轮结果。',
          okText: '重启', danger: true,
        });
        if (!yes) return;
        try {
          await ctx.conn.reboot();
          ctx.log('info', '已下发重启命令（PREFLIGHT_REBOOT_SHUTDOWN）');
          summary.textContent = '重启命令已下发，等待心跳恢复后记录本轮结果…';
        } catch (err) {
          toast(`重启命令失败：${err.message || err}`, 'err');
        }
      });
    }

    render();
    refreshBanner();
    return h('div', {},
      summary, dots,
      h('div', { class: 'manual-note' }, h('label', { text: '本轮备注' }), note),
      h('div', { class: 'adv-actions' }, okBtn, badBtn, undoBtn, rebootBtn),
      h('div', { class: 'hint-line', style: 'margin-top:10px' },
        test.id === 'reboot10'
          ? '流程：点击「下发重启」→ 等心跳恢复 → 确认传感器实例齐全 → 记「本轮正常」。异常请填写现象。'
          : '流程：完整断电 ≥2 s → 上电 → 确认正常启动、传感器实例齐全 → 记「本轮正常」。异常请填写现象。'));
  }

  // ---------------------------------------------------------------------
  // 操作员确认项
  // ---------------------------------------------------------------------

  function buildManual(test, session, bannerHost) {
    const note = h('textarea', { class: 'input', rows: '3',
      placeholder: '记录现象、端口、治具编号或异常细节（会写入报告）' });
    note.value = session.note || '';
    note.addEventListener('input', () => { session.note = note.value; });

    const refreshBanner = () => {
      clear(bannerHost);
      bannerHost.append(bannerNode(test, '选择结论后自动记录。'));
    };

    const apply = (verdict) => {
      const res = createManualRecord(test, verdict, note.value.trim());
      record(test, res);
      refreshBanner();
    };

    const passBtn = h('button', { class: 'btn green', text: '通过' });
    const warnBtn = h('button', { class: 'btn', text: '可疑 / 待复测' });
    const failBtn = h('button', { class: 'btn danger', text: '失败' });
    passBtn.addEventListener('click', () => apply('PASS'));
    warnBtn.addEventListener('click', () => apply('WARN'));
    failBtn.addEventListener('click', () => apply('FAIL'));

    const clearBtn = h('button', { class: 'btn sm ghost', text: '清除本项结论' });
    clearBtn.addEventListener('click', () => { clearResult(test); refreshBanner(); });

    refreshBanner();
    return h('div', {},
      h('div', { class: 'adv-instructions', style: 'margin-bottom:12px' },
        '这是操作员确认项：本工具不自动驱动输出或读取人眼/人耳结论。请按所需治具完成操作后记录结论；'
        + '「可疑」会按 WARN 计入报告，提醒补条件复测。'),
      h('div', { class: 'manual-note' }, h('label', { text: '备注' }), note),
      h('div', { class: 'adv-actions' }, passBtn, warnBtn, failBtn, h('div', { class: 'spacer' }), clearBtn));
  }

  // ---------------------------------------------------------------------
  // 报告
  // ---------------------------------------------------------------------

  function buildReport() {
    const lines = [];
    lines.push('PIXhawk 6X 高级动态测试报告（JS 版）');
    lines.push(`生成时间：${fmtStamp()}`);
    lines.push(`连接端口：${ctx.portLabel}`);
    let pass = 0; let fail = 0; let warn = 0;
    for (const r of results.values()) {
      if (r.status === 'PASS') pass++;
      else if (r.status === 'FAIL') fail++;
      else if (r.status === 'WARN') warn++;
    }
    lines.push(`已完成 ${results.size}/${DYNAMIC_TESTS.length} 项 — 通过 ${pass} / 失败 ${fail} / 警告 ${warn}`);
    lines.push('='.repeat(72));
    for (const test of DYNAMIC_TESTS) {
      const r = results.get(test.id);
      lines.push(`${r ? `[${r.status}]` : '[未测]'} ${test.priority} ${test.name}`
        + `${r ? ` — ${new Date(r.at).toLocaleString()}` : ''}`);
      if (r) {
        lines.push(`    ${r.detail || ''}`);
        if (r.data) {
          try {
            const json = JSON.stringify(r.data);
            lines.push(`    数据：${json.length > 1200 ? `${json.slice(0, 1200)}…（已截断）` : json}`);
          } catch (_) { /* noop */ }
        }
      } else {
        lines.push(`    未执行（需要：${test.needs}）`);
      }
    }
    lines.push('='.repeat(72));
    lines.push('说明：需要治具/人眼确认的项目为操作员记录，不冒充自动判定；型式试验仅作记录入口。');
    return lines.join('\n');
  }

  reportBtn.addEventListener('click', async () => {
    if (!results.size) { toast('还没有高级测试记录', 'warn'); return; }
    const text = buildReport();
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const name = `PIXhawk6X_高级测试_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.txt`;
    try {
      const saved = await window.native.saveReport({ defaultName: name, text });
      if (saved) { toast(`报告已保存：${saved}`, 'ok', 4200); ctx.log('info', `高级测试报告已保存：${saved}`); }
    } catch (err) {
      toast(`保存失败：${err?.message || err}`, 'err');
    }
  });

  resetAllBtn.addEventListener('click', async () => {
    if (!results.size) { toast('没有记录可清空', 'warn'); return; }
    const yes = await confirmDialog({
      title: '清空高级测试记录？', body: '所有已记录的结论和采集数据都会清除（不会影响飞控）。',
      okText: '清空', danger: true,
    });
    if (!yes) return;
    results.clear();
    sessions.clear();
    updateSummary();
    for (const test of DYNAMIC_TESTS) updateCard(test.id);
    toast('高级测试记录已清空', 'ok');
  });

  updateSummary();

  return {
    element: root,
    activate() {
      updateSummary();
    },
    deactivate() {
      if (drawer) { drawer.close(); drawer = null; }
    },
  };
}
