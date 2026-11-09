'use strict';

/**
 * 自动引导测试（六面重力 / 陀螺三轴 / 磁罗盘 360°）。
 *
 * 与手动项的区别：
 *  - 大尺寸方向图示 + 动画，明确告诉操作员哪一面朝下、绕哪根轴转；
 *  - 六面重力不靠按钮触发：持续读 sensor_accel，识别到目标面稳定朝下
 *    （方向、主轴、模长、倾斜都满足且连续 4 帧稳定）后自动采集并进入下一面；
 *  - 陀螺/磁罗盘按提示倒计时自动开始采集，采完自动进入下一项。
 *
 * 只做读操作，不写 Flash、不改参数。中途退出会保留已完成项。
 */

import { ctx } from '../ui/session.js';
import {
  SIX_FACES, DYNAMIC_TESTS, sixFaceResult, placementCheck, evaluateSixFace,
  captureGyroBaseline, captureGyroAxis, captureMagRotation,
} from '../core/dynamic.js';
import { sampleTopic } from '../core/sensors.js';
import { h, clear } from '../ui/dom.js';
import { confirmDialog, toast } from '../ui/overlay.js';
import { droneSceneHTML, TILE_LABEL } from './drone3d.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TEST_BY_ID = new Map(DYNAMIC_TESTS.map((t) => [t.id, t]));
const FACE_ORDER = [4, 5, 0, 1, 2, 3]; // 先正常平放（+Z 朝下），再依次翻面
const STABLE_NEEDED = 4;

const axisCn = { x: 'X', y: 'Y', z: 'Z' };

function pill(status) {
  const text = { PASS: '通过', WARN: '警告', FAIL: '失败' }[status] || status;
  return h('span', { class: `status-pill ${String(status).toLowerCase()}`, text });
}

function faceStageHTML(face, recorded = {}) {
  const done = Object.keys(recorded).length;
  const tiles = FACE_ORDER.map((fid) => {
    const isActive = fid === face.id;
    const isDone = Boolean(recorded[fid]);
    return `<div class="q3-tile${isActive ? ' active' : ''}${isDone ? ' recorded' : ''}" data-face="${fid}">
      ${droneSceneHTML(fid)}
      <div class="q3-tile-label">${TILE_LABEL[fid]}</div>
      ${isActive ? '<i class="q3-tile-dot"></i>' : ''}
      ${isDone ? '<i class="q3-tile-check">✓</i>' : ''}
    </div>`;
  }).join('');
  return `<div class="q3-stage">
    <div class="q3-strip-head"><b>${done} / 6</b><span>已识别</span>
      <em>${done ? '继续放下一面，放稳后自动识别' : '把飞控放稳，识别后自动进入下一面'}</em></div>
    <div class="q3-grid6">${tiles}</div>
    <div class="q3-active-tip"><i>↓</i><span><b>${face.label}</b> 贴桌面 · ${face.hint}</span></div>
  </div>`;
}

function gyroStageHTML(axis) {
  return `<div class="q3-gyro gyro spin-${axis}">
    ${droneSceneHTML(5, { big: true })}
    <div class="gb-target">绕 ${axisCn[axis]} 轴转动 90°</div>
    <div class="gb-hint-anim">↻</div>
  </div>`;
}

function gyroBaseStageHTML() {
  return `<div class="q3-gyro">
    ${droneSceneHTML(5, { big: true })}
    <div class="gb-target">保持静置</div>
    <div class="q3-still-hint">不要移动或敲击板子，正在采集零偏基线</div>
  </div>`;
}

function magStageHTML() {
  return `<div class="gb-wrap mag">
    <svg class="gb-svg" viewBox="0 0 340 300" aria-hidden="true">
      <circle cx="170" cy="156" r="108" class="mag-ring"/>
      <circle cx="170" cy="156" r="82" class="mag-ring mag-ring-soft"/>
      <g class="mag-ticks">
        <line x1="170" y1="52" x2="170" y2="66"/><line x1="170" y1="246" x2="170" y2="260"/>
        <line x1="66" y1="156" x2="80" y2="156"/><line x1="260" y1="156" x2="274" y2="156"/>
        <line x1="96" y1="82" x2="106" y2="92"/><line x1="234" y1="220" x2="244" y2="230"/>
        <line x1="244" y1="82" x2="234" y2="92"/><line x1="106" y1="220" x2="96" y2="230"/>
      </g>
      <g class="mag-needle">
        <polygon points="170,78 186,166 170,190 154,166" class="mag-n"/>
        <polygon points="170,234 154,166 170,190 186,166" class="mag-s"/>
        <circle cx="170" cy="156" r="9" class="mag-hub"/>
      </g>
      <text x="170" y="34" class="mag-t">N</text>
      <text x="170" y="290" class="mag-t">S</text>
    </svg>
    <div class="gb-target">水平旋转一整圈</div>
    <div class="gb-hint-anim mag-spin">⟳</div>
  </div>`;
}

export async function runMotionGuide({ conn, state, plan, sessions, onRecord }) {
  const chosen = plan.filter((id) => TEST_BY_ID.has(id));
  if (!chosen.length) return { completed: false, aborted: false };

  const steps = [];
  for (const id of chosen) {
    if (id === 'accel6') for (const fid of FACE_ORDER) steps.push({ kind: 'face', face: SIX_FACES[fid], testId: id });
    else if (id === 'gyro3') {
      steps.push({ kind: 'gyro-base', testId: id });
      for (const axis of ['x', 'y', 'z']) steps.push({ kind: 'gyro-axis', axis, testId: id });
    } else if (id === 'mag360') steps.push({ kind: 'mag', testId: id });
  }

  const session = (id) => {
    let s = sessions.get(id);
    if (!s) { s = {}; sessions.set(id, s); }
    return s;
  };
  const accelSession = session('accel6');
  if (chosen.includes('accel6')) accelSession.faces = {};
  const gyroSession = session('gyro3');
  if (chosen.includes('gyro3')) {
    gyroSession.baseline = null;
    gyroSession.axes = {};
  }
  const magSession = session('mag360');
  if (chosen.includes('mag360')) magSession.capture = null;

  // ---------------------------------------------------------------------
  // 覆盖层
  // ---------------------------------------------------------------------

  const mask = h('div', { class: 'guide-mask' });
  const headTitle = h('h2', { class: 'guide-title' });
  const headSub = h('div', { class: 'guide-sub' });
  const stepBadge = h('div', { class: 'guide-stepbadge' });
  const stageHost = h('div', { class: 'guide-stage' });
  const statusTitle = h('div', { class: 'guide-status-t' });
  const statusSub = h('div', { class: 'guide-status-s' });
  const barFill = h('i');
  const barNode = h('div', { class: 'guide-bar' }, barFill);
  const metricVals = [h('b'), h('b'), h('b'), h('b')];
  const metricBox = h('div', { class: 'guide-metrics' },
    ...['X', 'Y', 'Z', '|a|'].map((label, i) => h('div', { class: 'gm' }, h('span', { text: label }), metricVals[i])));
  const dotsNode = h('div', { class: 'guide-dots' });
  const hintNode = h('div', { class: 'guide-note' });
  const skipBtn = h('button', { class: 'btn sm ghost', text: '跳过本步' });
  const retryBtn = h('button', { class: 'btn sm', text: '重新检测' });
  const exitBtn = h('button', { class: 'btn sm danger', text: '退出引导' });

  const panel = h('div', { class: 'guide-panel' },
    h('div', { class: 'guide-head' },
      h('div', { class: 'guide-kicker', text: '自动引导测试' }),
      headTitle, headSub,
      h('div', { class: 'spacer' }),
      stepBadge,
      exitBtn),
    h('div', { class: 'guide-main' },
      stageHost,
      h('div', { class: 'guide-aside' },
        h('div', { class: 'guide-status' }, statusTitle, statusSub),
        barNode,
        metricBox,
        dotsNode,
        hintNode,
        h('div', { class: 'guide-actions' }, retryBtn, skipBtn))),
  );
  mask.append(panel);
  document.body.append(mask);

  let aborted = false;
  // 跳过请求单独成标志：在结果动画/步骤切换期间点「跳过」也不会丢，
  // 由下一步真正消费并只标记那一步，避免误伤已经完成的面。
  let skipRequested = false;
  let retryRequested = false;
  let guideDone = false;
  let exitPending = false;
  let closedEarly = false;
  const state0 = { get aborted() { return aborted || !ctx.connected; } };
  const finished = [];
  let currentStep = null;

  const close = () => { mask.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); requestExit(); }
  };
  document.addEventListener('keydown', onKey);

  async function requestExit() {
    if (guideDone) {
      close();
      guideResolve({ completed: true, aborted });
      return;
    }
    if (aborted || exitPending) return;
    exitPending = true;
    try {
      const ok = await confirmDialog({
        title: '退出自动引导？',
        body: '已完成的项目会保留结果；未完成的面/轴不会记录。',
        okText: '退出', danger: true,
      });
      if (ok) {
        aborted = true;
        // 立即收起界面，不让操作员干等正在进行的采样/倒计时；
        // 后台仍会把已完成项写入记录。
        closedEarly = true;
        close();
        toast('已退出自动引导，已完成的项目已保留', 'warn');
        guideResolve({ completed: true, aborted: true });
      }
    } finally {
      exitPending = false;
    }
  }

  function resetSkipBtn() {
    skipBtn.disabled = false;
    skipBtn.textContent = '跳过本步';
  }
  function requestSkip() {
    if (skipRequested || skipBtn.disabled) return;
    skipRequested = true;
    skipBtn.disabled = true;
    skipBtn.textContent = '跳过中…';
  }
  function beginSkippableStep() {
    skipBtn.classList.remove('hidden');
    if (!skipRequested) resetSkipBtn();
  }
  exitBtn.addEventListener('click', requestExit);
  retryBtn.addEventListener('click', () => { skipRequested = false; resetSkipBtn(); retryRequested = true; });
  skipBtn.addEventListener('click', requestSkip);

  function setStage(html) {
    stageHost.innerHTML = html;
  }

  function setStatus(title, sub, kind = '') {
    statusTitle.textContent = title;
    statusTitle.className = `guide-status-t ${kind}`;
    statusSub.textContent = sub || '';
  }

  function setBar(fraction) {
    barFill.style.width = `${Math.max(0, Math.min(1, fraction)) * 100}%`;
  }

  function setMetrics(values) {
    const list = values || ['—', '—', '—', '—'];
    metricVals.forEach((b, i) => { b.textContent = list[i] ?? '—'; });
  }

  function setHint(text) {
    hintNode.textContent = text || '';
  }

  function renderDots() {
    clear(dotsNode);
    steps.forEach((step, i) => {
      const node = h('i');
      if (i < stepIndex) node.className = 'done';
      else if (i === stepIndex) node.className = 'now';
      dotsNode.append(node);
    });
  }

  function setHead(step) {
    const test = TEST_BY_ID.get(step.testId);
    const sub = {
      face: '按图示把飞控放稳，工具会自动识别，成功后自动进入下一面。',
      'gyro-base': '把飞控静置在桌面，自动采集静止零偏基线。',
      'gyro-axis': `握住板子，按图示绕 ${axisCn[step.axis]} 轴转动约 90° 再回位。`,
      mag: '远离磁源，在水平面缓慢旋转一整圈。',
    }[step.kind];
    headTitle.textContent = test?.name || '自动引导';
    headSub.textContent = sub || '';
    stepBadge.textContent = `第 ${stepIndex + 1}/${steps.length} 步`;
  }

  let stepIndex = 0;
  let guideResolve;
  const resultPromise = new Promise((r) => { guideResolve = r; });

  // ---------------------------------------------------------------------
  // 六面：等待放置 → 自动采集
  // ---------------------------------------------------------------------

  async function waitForPlacement(face) {
    setStage(faceStageHTML(face, accelSession.faces));
    setHead(currentStep);
    retryBtn.classList.remove('hidden');
    beginSkippableStep();
    let stable = [];
    let hintAt = 0;
    setStatus('等待放置…', `请把 ${face.label}（${face.hint}）放稳；识别后自动进入下一面。`);
    setBar(0);
    setMetrics(['—', '—', '—', '—']);
    setHint('识别条件：目标轴朝下、板面基本水平、连续 4 次读数稳定。');

    while (!state0.aborted) {
      if (skipRequested) {
        skipRequested = false;
        if (currentStep) currentStep.skipped = true;
        return { skipped: true, sample: null };
      }
      if (retryRequested) {
        retryRequested = false;
        stable = [];
        setBar(0);
        setStatus('重新检测…', `请把 ${face.label} 放稳，工具会自动识别。`);
      }
      let s = null;
      try {
        const map = await sampleTopic(conn, state, 'sensor_accel', { force: true });
        s = map?.[0] || null;
      } catch (err) {
        setStatus('读数失败', `${err.message || err}（稍后重试）`, 'err');
        await sleep(600);
        continue;
      }
      if (!s || s.x === null || s.y === null || s.z === null) {
        setStatus('等待加速度数据…', 'sensor_accel 暂无有效快照', 'warn');
        await sleep(500);
        continue;
      }
      const chk = placementCheck(face, s);
      setMetrics([s.x.toFixed(2), s.y.toFixed(2), s.z.toFixed(2), chk.norm ? chk.norm.toFixed(2) : '—']);
      if (chk.ok) {
        const prev = stable[stable.length - 1];
        const dev = prev ? Math.hypot(s.x - prev.x, s.y - prev.y, s.z - prev.z) : 0;
        if (!prev || dev < 1.5) stable.push({ x: s.x, y: s.y, z: s.z });
        else stable = [{ x: s.x, y: s.y, z: s.z }];
      } else {
        stable = [];
        if (Date.now() > hintAt) {
          hintAt = Date.now() + 6000;
          setStatus('等待放置…', `还没识别到：${chk.reasons.slice(0, 2).join('、')}`, '');
        }
      }
      setBar(stable.length / STABLE_NEEDED);
      if (stable.length >= STABLE_NEEDED) {
        const avg = stable.reduce((a, b) => ({ x: a.x + b.x / STABLE_NEEDED, y: a.y + b.y / STABLE_NEEDED, z: a.z + b.z / STABLE_NEEDED }), { x: 0, y: 0, z: 0 });
        return { skipped: false, sample: avg };
      }
      await sleep(320);
    }
    return { skipped: false, sample: null, aborted: true };
  }

  async function doFace(step) {
    const face = step.face;
    const res = await waitForPlacement(face);
    if (res.aborted) return false;
    if (res.skipped || !res.sample) {
      setStatus('已跳过此面', '可退出后在手动页补采，或继续下一面。', 'warn');
      await sleep(650);
      return true;
    }
    const cap = sixFaceResult(face, res.sample);
    accelSession.faces[face.id] = cap;
    const tile = stageHost.querySelector(`.q3-tile[data-face="${face.id}"]`);
    if (tile) {
      tile.classList.add('recorded');
      if (!tile.querySelector('.q3-tile-check')) {
        tile.insertAdjacentHTML('beforeend', '<i class="q3-tile-check">✓</i>');
      }
      const count = stageHost.querySelector('.q3-strip-head b');
      if (count) count.textContent = `${Object.keys(accelSession.faces).length} / 6`;
    }
    setBar(1);
    setMetrics([cap.x.toFixed(2), cap.y.toFixed(2), cap.z.toFixed(2), cap.norm.toFixed(2)]);
    setStatus(cap.status === 'PASS' ? '✓ 已识别，自动记录' : '✓ 已识别（读数需注意）',
      cap.detail, cap.status === 'PASS' ? 'ok' : 'warn');
    stageHost.classList.add('guide-ok');
    setTimeout(() => stageHost.classList.remove('guide-ok'), 900);
    setHint(`${Object.keys(accelSession.faces).length}/6 面已识别`);
    await sleep(1100);
    return true;
  }

  async function finishAccel(hadSkip) {
    const caps = SIX_FACES.map((f) => accelSession.faces[f.id]).filter(Boolean);
    if (!caps.length) return;
    const verdict = evaluateSixFace(caps);
    const payload = hadSkip && verdict.status === 'PASS'
      ? { ...verdict, status: 'WARN', detail: `${verdict.detail}（有面被跳过，按未完成处理）` }
      : verdict;
    onRecord('accel6', payload);
    finished.push({ id: 'accel6', status: payload.status, detail: payload.detail });
    if (!aborted) await showTestDone('accel6', payload);
  }

  // ---------------------------------------------------------------------
  // 陀螺仪三轴 / 磁罗盘
  // ---------------------------------------------------------------------

  async function countdown(seconds, title, sub, shouldStop = null) {
    const stopped = () => state0.aborted || (shouldStop && shouldStop());
    for (let i = seconds; i > 0; i--) {
      if (stopped()) return false;
      setStatus(String(i), `${title}（${i} 秒后开始）`, 'count');
      setBar((seconds - i) / seconds);
      await sleep(1000);
    }
    if (stopped()) return false;
    setStatus('采集中…', sub, 'busy');
    setBar(0);
    return true;
  }

  async function doGyroBase() {
    retryBtn.classList.add('hidden');
    skipBtn.classList.add('hidden');
    setStage(gyroBaseStageHTML());
    setHead(currentStep);
    setMetrics(['—', '—', '—', '—']);
    setHint('静止基线用于区分「手抖动/零偏」与真实转动。');
    if (!(await countdown(2, '保持静置', '采集 1.8 s 零偏基线'))) return false;
    try {
      const res = await captureGyroBaseline(conn, state, 1800, () => state0.aborted);
      if (state0.aborted) return false;
      gyroSession.baseline = res;
      setBar(1);
      setMetrics(['—', '—', '—', `${res.samples} 帧`]);
      setStatus('基线完成', `静止峰值 ${(res.peak * 180 / Math.PI).toFixed(2)} dps（${res.status === 'PASS' ? '正常' : '零偏偏大，未校准可解释一部分'}）`,
        res.status === 'PASS' ? 'ok' : 'warn');
      await sleep(1000);
      return true;
    } catch (err) {
      setStatus('基线采集失败', err.message || String(err), 'err');
      await sleep(1500);
      return true;
    }
  }

  async function doGyroAxis(step) {
    retryBtn.classList.add('hidden');
    beginSkippableStep();
    setStage(gyroStageHTML(step.axis));
    setHead(currentStep);
    setMetrics(['0', '0.0 dps', '—', '—']);
    setHint('转动时保持板子姿态平稳，转到约 90° 再回位；峰值应明显落在目标轴。');
    if (!(await countdown(3, `准备绕 ${axisCn[step.axis]} 轴转动`, '采集 5 s', () => skipRequested))) {
      if (skipRequested) {
        skipRequested = false;
        step.skipped = true;
        setStatus('已跳过此轴', '本次数据未记录。', 'warn');
        await sleep(400);
        return true;
      }
      return false;
    }
    let count = 0; let peak = 0;
    try {
      const res = await captureGyroAxis(conn, state, step.axis, 5000, (s, n) => {
        if (skipRequested) return;
        count = n;
        peak = Math.max(peak, Math.abs(s[step.axis]));
        setMetrics([String(n), `${(peak * 180 / Math.PI).toFixed(1)} dps`, '—', '—']);
        setBar(n / 22);
      }, () => state0.aborted || skipRequested);
      if (state0.aborted) return false;
      if (skipRequested) {
        skipRequested = false;
        step.skipped = true;
        setStatus('已跳过此轴', '本次数据未记录。', 'warn');
        await sleep(400);
        return true;
      }
      gyroSession.axes[step.axis] = res;
      setBar(1);
      setMetrics([String(res.samples), `${(Math.max(res.peak.x, res.peak.y, res.peak.z) * 180 / Math.PI).toFixed(1)} dps`, res.ratio ? `${res.ratio.toFixed(1)}×` : '—', '—']);
      setStatus(res.status === 'PASS' ? `✓ ${axisCn[step.axis]} 轴通过` : `${axisCn[step.axis]} 轴 ${res.status === 'FAIL' ? '失败' : '需复测'}`,
        res.detail, res.status === 'PASS' ? 'ok' : res.status === 'FAIL' ? 'err' : 'warn');
      await sleep(1200);
      return true;
    } catch (err) {
      setStatus('采集失败', err.message || String(err), 'err');
      await sleep(1500);
      return true;
    }
  }

  async function finishGyro(hadSkip) {
    const list = ['x', 'y', 'z'].map((a) => gyroSession.axes[a]).filter(Boolean);
    if (!list.length) return;
    const statuses = list.map((x) => x.status);
    let status = statuses.includes('FAIL') ? 'FAIL' : statuses.includes('WARN') ? 'WARN' : 'PASS';
    if (list.length < 3) status = 'WARN';
    const baselineTxt = gyroSession.baseline
      ? `静止基线峰值 ${(gyroSession.baseline.peak * 180 / Math.PI).toFixed(1)} dps（${gyroSession.baseline.status}）`
      : '未采集静止基线';
    const detail = list.length === 3
      ? `${baselineTxt}；` + ['x', 'y', 'z'].map((a) => `${a.toUpperCase()}: ${gyroSession.axes[a].detail}`).join('；')
      : `只完成 ${list.length}/3 轴${hadSkip ? '（有轴被跳过）' : ''}；${baselineTxt}`;
    const payload = { status, detail, data: { baseline: gyroSession.baseline, axes: gyroSession.axes } };
    onRecord('gyro3', payload);
    finished.push({ id: 'gyro3', status, detail });
    if (!aborted) await showTestDone('gyro3', payload);
  }

  async function doMag() {
    retryBtn.classList.add('hidden');
    beginSkippableStep();
    setStage(magStageHTML());
    setHead(currentStep);
    setMetrics(['0', '—', '—', '—']);
    setHint('旋转时保持板子水平，尽量匀速转满 360°；不要在金属桌/磁铁附近测。');
    const consumeSkip = async () => {
      skipRequested = false;
      currentStep.skipped = true;
      setStatus('已跳过磁罗盘', '本次数据未记录。', 'warn');
      await sleep(400);
      return true;
    };
    if (!(await countdown(3, '准备水平旋转', '采集 14 s', () => skipRequested))) {
      if (skipRequested) return consumeSkip();
      return false;
    }
    let first = null; let minNorm = Infinity; let count = 0;
    try {
      const res = await captureMagRotation(conn, state, 14000, (s, n) => {
        if (skipRequested) return;
        const norm = Math.sqrt(s.x ** 2 + s.y ** 2 + s.z ** 2);
        minNorm = Math.min(minNorm, norm);
        if (!first) first = { x: s.x, y: s.y, z: s.z };
        const dot = first.x * s.x + first.y * s.y + first.z * s.z;
        const angle = Math.acos(Math.max(-1, Math.min(1, dot / Math.max(Math.hypot(first.x, first.y, first.z) * norm, 1e-9)))) * 180 / Math.PI;
        count = n;
        setMetrics([String(n), `${norm.toFixed(3)} G`, `${angle.toFixed(0)}°`, '—']);
        setBar(n / 26);
      }, () => state0.aborted || skipRequested);
      if (state0.aborted) return false;
      if (skipRequested) return consumeSkip();
      magSession.capture = res;
      onRecord('mag360', res);
      finished.push({ id: 'mag360', status: res.status, detail: res.detail });
      setBar(1);
      setStatus(res.status === 'PASS' ? '✓ 磁罗盘 360° 通过' : `磁罗盘 ${res.status === 'FAIL' ? '失败' : '需复测'}`,
        res.detail, res.status === 'PASS' ? 'ok' : res.status === 'FAIL' ? 'err' : 'warn');
      await sleep(1400);
      return true;
    } catch (err) {
      setStatus('采集失败', err.message || String(err), 'err');
      await sleep(1500);
      return true;
    }
  }

  async function showTestDone(id, payload) {
    setStatus(payload.status === 'PASS' ? '本项通过' : payload.status === 'FAIL' ? '本项失败' : '本项需复测',
      payload.detail, payload.status === 'PASS' ? 'ok' : payload.status === 'FAIL' ? 'err' : 'warn');
    setStage(`<div class="guide-done ${payload.status.toLowerCase()}">
      <div class="guide-done-ico">${payload.status === 'PASS' ? '✓' : payload.status === 'FAIL' ? '✕' : '!'}</div>
      <div class="guide-done-t">${TEST_BY_ID.get(id)?.name || id}</div>
      <div class="guide-done-s">${payload.detail}</div>
    </div>`);
    setBar(1);
    retryBtn.classList.add('hidden');
    skipBtn.classList.add('hidden');
    await sleep(1600);
  }

  // ---------------------------------------------------------------------
  // 主流程
  // ---------------------------------------------------------------------

  setMetrics(['—', '—', '—', '—']);
  stepIndex = 0;
  renderDots();

  let lastTestId = null;
  for (let i = 0; i < steps.length; i++) {
    if (state0.aborted) break;
    stepIndex = i;
    currentStep = steps[i];
    if (currentStep.testId !== lastTestId) {
      lastTestId = currentStep.testId;
      skipRequested = false;
      resetSkipBtn();
    }
    renderDots();
    setHead(currentStep);

    if (currentStep.kind === 'face') {
      const ok = await doFace(currentStep);
      if (!ok) break;
    } else if (currentStep.kind === 'gyro-base') {
      const ok = await doGyroBase();
      if (!ok) break;
    } else if (currentStep.kind === 'gyro-axis') {
      const ok = await doGyroAxis(currentStep);
      if (!ok) break;
    } else if (currentStep.kind === 'mag') {
      const ok = await doMag();
      if (!ok) break;
    }
  }

  // 收尾：每个计划内、有数据的测试都记录一次
  const hadSkip = new Set();
  for (const s of steps) if (s.skipped) hadSkip.add(s.testId);
  if (chosen.includes('accel6') && Object.keys(accelSession.faces).length) {
    await finishAccel(hadSkip.has('accel6'));
  }
  if (chosen.includes('gyro3') && (gyroSession.baseline || Object.keys(gyroSession.axes).length)) {
    await finishGyro(hadSkip.has('gyro3'));
  }

  if (closedEarly) return { completed: true, aborted: true };

  if (!finished.length) {
    close();
    toast(aborted ? '已退出自动引导，未记录任何结果' : '没有采集到可用结果，未写入记录', 'warn');
    return { completed: false, aborted: true };
  }

  // 汇总页
  headTitle.textContent = aborted ? '已退出自动引导' : '自动引导完成';
  headSub.textContent = '已完成项目已写入高级测试记录；可关闭后查看详情或补测。';
  stepBadge.textContent = `${finished.length} 项已记录`;
  setMetrics(['—', '—', '—', '—']);
  setHint('');
  setStatus(aborted ? '已退出自动引导' : '自动引导完成',
    '已完成项目已写入高级测试记录；可关闭后查看详情或补测。', aborted ? 'warn' : 'ok');
  setStage(`<div class="guide-done summary">
    <div class="guide-done-t">本轮自动引导结果</div>
    <div class="guide-sum-list">${finished.map((f) => `<div class="guide-sum-row">
      <span>${TEST_BY_ID.get(f.id)?.name || f.id}</span>
      <b class="g-${String(f.status).toLowerCase()}">${f.status}</b></div>`).join('')}</div>
  </div>`);
  setBar(1);
  retryBtn.classList.add('hidden');
  skipBtn.classList.add('hidden');
  guideDone = true;
  exitBtn.textContent = '关闭';
  exitBtn.className = 'btn sm primary';
  exitBtn.onclick = () => { close(); guideResolve({ completed: true, aborted }); };

  return resultPromise;
}
