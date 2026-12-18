'use strict';

/**
 * ArduPilot 检测项（R15）。
 *
 * 与 PX4 路线的分工：
 *   - PX4 走 NSH（listener/uorb/bsondump），判据在 core/sensors.js、core/memory.js；
 *   - ArduPilot 没有 shell，全部证据只能来自 MAVLink，本文件是 AP 的等价实现。
 *
 * 所有判据遵守同一套口径：
 *   - 器件自证（非有限值 / 打端点 / 整路恒定 / 固件自报不健康 / 参数区完全读不出）→ FAIL；
 *   - 数据不足（没数据流 / 板子没放稳）→ SKIP，并写明"不是器件故障"；
 *   - 超差但无自证（零偏、噪声、模长偏离）→ WARN，要求复测，不计入不良率；
 *   - 每条结论都带证据（样本数、窗口、来源、统计量）与阈值出处。
 *
 * R17（产线初始化状态）：
 *   生产板都是刚烧完的初始化状态，固件上电自报的一堆"没就绪"（GPS 没定位、
 *   罗盘没标定、EKF 没收敛、RC 没接、PreArm 拦截）属正常输出，不是器件故障。
 *   这些一律不参与器件判定，详见 core/ap-readiness.js。
 */

import { MAV } from './mavlink.js';
import { MAV_ENUMS } from './mavlink-defs.js';
import { PASS, FAIL, WARN, SKIP } from './sensors.js';
import { resolveThresholds, AP_JUDGE_VERSION, baselineSummary } from './ap-thresholds.js';
import {
  motionGate, judgeGyro, judgeAccel, judgeMag, judgeBaro, judgeTemp, stats, axisStats, normStats,
} from './ap-judge.js';
import { peerRelation, relationNote, PEER_MODE } from './instances.js';
import { classifySensorBits, SENSOR_BIT } from './ap-readiness.js';

/** 采集窗口（秒）。50 Hz 的 IMU 流在 3 s 内有 ~150 帧，够算 σ 与中位。 */
export const AP_WINDOW_MS = 3000;
/** 复读确认所需的最小新样本数。 */
const RECHECK_MIN_FRAMES = 20;

function telemetryOf(state) {
  return state?.apTelemetry || null;
}

function thresholdsOf(state) {
  if (!state.apThresholds) state.apThresholds = resolveThresholds();
  return state.apThresholds;
}

function waitMsOf(state, fallback = 2500) {
  return Number(state?.apTimeout) || fallback;
}

/** 复读确认的等待上限（离线自检可以调小，避免每条 FAIL 用例等满 4 s）。 */
function recheckTimeoutOf(state, fallback = 4000) {
  const v = Number(state?.apRecheckTimeoutMs);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

/** 取窗口内的 IMU 主来源与对应记录；没有则返回 null。 */
function imuPick(t, win) {
  const src = t.pickImuSource(win);
  if (!src) return null;
  return { src: src.name, records: t.records(win, src.name) };
}

/**
 * 复读确认：首轮判失败时再采一个独立窗口。
 * 两轮都失败 → 判坏（不是偶发）；复读未复现 → 降为 WARN（疑链路截断/瞬时坏值）。
 */
async function judgeWithRecheck(t, firstWin, judge, { timeoutMs = 4000 } = {}) {
  const first = judge(firstWin);
  if (first.status !== FAIL) {
    return { ...first, evidence: { ...(first.evidence || {}), recheck: '首轮非失败，未复读' } };
  }
  const tEnd = firstWin.to;
  await t.waitFor((x) => x.imu.filter((s) => s.t > tEnd).length >= RECHECK_MIN_FRAMES, timeoutMs);
  const second = t.window(AP_WINDOW_MS);
  const r2 = judge(second);
  if (r2.status === FAIL) {
    return {
      ...r2,
      detail: `${r2.detail}；第二个采集窗口同样异常，已复读确认`,
      evidence: { ...(r2.evidence || {}), recheck: '两个独立窗口均超差' },
    };
  }
  if (r2.status === WARN) {
    return {
      ...r2,
      detail: `复读结果：${r2.detail}`,
      evidence: { ...(r2.evidence || {}), recheck: '复读为警告' },
    };
  }
  return {
    ...first,
    status: WARN,
    detail: `首轮判失败但复读未复现（${first.detail}）——疑链路截断或瞬时坏值，`
      + '未复现不判器件，请静置复测',
    evidence: { ...(first.evidence || {}), recheck: '复读未复现，降为警告' },
  };
}

/** 运动门：板子被碰过/还在动 → 本轮数据不能用于器件判定。
 *  gateOn（P0-05 交叉门控，计划 8）：
 *    'accel' —— 用加计侧运动证据作门（陀螺噪声判定：陀螺 σ 本身是被测对象，不能当自己的门）；
 *    'gyro'  —— 用陀螺侧抖动作门（备用）；
 *    'both'  —— 双侧合并（加计/磁等静止类判据）。 */
function gateSkip(records, th, srcName, gateOn = 'both') {
  const gate = motionGate(records, th);
  const part = gateOn === 'accel' ? gate.accelMotion
    : gateOn === 'gyro' ? gate.gyroMotion
      : { ok: gate.ok, reasons: gate.reasons };
  if (part.ok) return null;
  const hintTxt = gate.hints?.length ? `；${gate.hints.join('；')}` : '';
  const what = gateOn === 'accel' ? '加计侧运动证据'
    : gateOn === 'gyro' ? '陀螺侧抖动证据'
      : '运动证据';
  return {
    status: SKIP,
    detail: `采集窗口内板子未静止（${what}）：${part.reasons.join('；')}${hintTxt}——`
      + '本轮数据不能用于器件判定，请把板子静置在台面上复测',
    evidence: { motion: part.reasons, hints: gate.hints || [], src: srcName, gateOn },
  };
}

/**
 * 逐实例取证：把一路采样换成"是否正常 / 是否器件自证 / 可比量"。
 *
 * 口径与 PX4 路线的 primaryVerdict 一致：
 *   - 器件自证（非有限值 / 打端点 / 整路恒定 / 量程外 / 物理不可能）→ 这一颗自证异常；
 *   - 只是超容差（零偏、噪声、模长偏离）→ 无自证，交给同板互证区分差模与共模。
 */
function apInstanceVerdict(kind, records, th) {
  const noData = { ok: false, selfEvidence: false, metric: null, metricText: '', reason: '无数据' };
  if (!records || !records.length) return noData;
  if (kind === 'baro') {
    const vals = records.map((r) => r?.press).filter((v) => Number.isFinite(v));
    const bad = records.filter((r) => r?.press !== null && r?.press !== undefined && !Number.isFinite(r.press)).length;
    if (!vals.length) {
      return { ok: false, selfEvidence: bad > 0, metric: null, metricText: '', reason: bad > 0 ? '气压全为非有限值' : '无气压数据' };
    }
    const st = stats(vals);
    const mt = `${st.median.toFixed(1)} Pa`;
    if (bad > 0) return { ok: false, selfEvidence: true, metric: st.median, metricText: mt, reason: `含 ${bad} 帧非有限值` };
    if (st.std === 0 && st.n >= 30) return { ok: false, selfEvidence: true, metric: st.median, metricText: mt, reason: '整路恒定' };
    if (st.median < th.baroMin.value || st.median > th.baroMax.value) {
      return { ok: false, selfEvidence: true, metric: st.median, metricText: mt, reason: '超出量程' };
    }
    return { ok: true, selfEvidence: false, metric: st.median, metricText: mt, reason: '' };
  }

  const st = axisStats(records, kind);
  if (!st.frames) return noData;
  const norms = normStats(records, kind);
  if (st.nonFinite > 0) {
    return { ok: false, selfEvidence: true, metric: null, metricText: '',
      reason: `读数含 ${st.nonFinite}/${st.frames} 帧非有限值` };
  }
  let maxAbs = null; let maxStd = null; let maxBias = null;
  for (const a of ['x', 'y', 'z']) {
    const s = st[a];
    if (s.max !== null) {
      const v = Math.max(Math.abs(s.min), Math.abs(s.max));
      if (maxAbs === null || v > maxAbs) maxAbs = v;
    }
    if (s.std !== null && (maxStd === null || s.std > maxStd)) maxStd = s.std;
    if (s.mean !== null) {
      const v = Math.abs(s.mean);
      if (maxBias === null || v > maxBias) maxBias = v;
    }
  }
  const allZeroStd = ['x', 'y', 'z'].every((a) => st[a].n > 0 && st[a].std !== null && st[a].std < 1e-9);
  // 陀螺的"数据不更新"判据与 ap-judge 一致：三轴恒为 0 才算（恒定在非零值上按零偏判）；
  // 加计 / 磁力计是"三轴 σ=0 即数据不更新"。
  const constAll = st.frames >= 30 && (kind === 'gyro'
    ? (allZeroStd && ['x', 'y', 'z'].every((a) => st[a].mean === 0))
    : allZeroStd);

  if (kind === 'gyro') {
    if (maxAbs !== null && maxAbs >= th.gyroRail.value) {
      return { ok: false, selfEvidence: true, metric: null, metricText: '', reason: '读数打端点' };
    }
    if (constAll) return { ok: false, selfEvidence: true, metric: null, metricText: '', reason: '整路恒定' };
    const mt = maxBias === null ? '' : `零偏 ${(maxBias * 180 / Math.PI).toFixed(1)} dps`;
    if (maxBias !== null && maxBias >= th.gyroBiasFail.value) {
      return { ok: false, selfEvidence: false, metric: maxBias, metricText: mt, reason: '零偏超差' };
    }
    if (maxStd !== null && maxStd >= th.gyroNoiseFail.value) {
      return { ok: false, selfEvidence: false, metric: maxStd,
        metricText: `σ ${(maxStd * 180 / Math.PI).toFixed(1)} dps`, reason: '噪声超差' };
    }
    return { ok: true, selfEvidence: false, metric: maxBias, metricText: mt, reason: '' };
  }

  if (kind === 'accel') {
    if (maxAbs !== null && maxAbs >= th.accelRail.value) {
      return { ok: false, selfEvidence: true, metric: null, metricText: '', reason: '读数打端点' };
    }
    if (constAll) return { ok: false, selfEvidence: true, metric: null, metricText: '', reason: '整路恒定' };
    if (maxBias !== null && maxBias > th.accelAxisMax.value) {
      return { ok: false, selfEvidence: true, metric: null, metricText: '', reason: '单轴读数超过 1 g' };
    }
    const dev = norms.median === null ? null : Math.abs(norms.median - 9.80665);
    const mt = dev === null ? '' : `|a| 偏离 1 g ${dev.toFixed(3)} m/s²`;
    if (dev !== null && dev > th.accelFailTol.value) {
      return { ok: false, selfEvidence: false, metric: dev, metricText: mt, reason: '模长超差' };
    }
    if (maxStd !== null && maxStd >= th.accelNoiseFail.value) {
      return { ok: false, selfEvidence: false, metric: maxStd,
        metricText: `σ ${maxStd.toFixed(3)} m/s²`, reason: '噪声超差' };
    }
    return { ok: true, selfEvidence: false, metric: dev, metricText: mt, reason: '' };
  }

  // 磁力计：|m| 逐颗硬磁偏置不同、不可跨实例比大小，这里只判"数据是否有效"
  if (maxAbs !== null && maxAbs >= th.magRail.value) {
    return { ok: false, selfEvidence: true, metric: null, metricText: '', reason: '读数打端点' };
  }
  if (constAll) return { ok: false, selfEvidence: true, metric: null, metricText: '', reason: '整路恒定' };
  if (norms.median !== null && norms.median < th.magCollapseMin.value) {
    return { ok: false, selfEvidence: true, metric: null, metricText: '', reason: '读数塌陷' };
  }
  return {
    ok: true,
    selfEvidence: false,
    metric: null,
    metricText: norms.median === null ? '' : `|m| ${norms.median.toFixed(4)} Ga`,
    reason: '',
  };
}

/**
 * 同板互证：给每颗器件算出差模 / 共模归因。
 * 共模只有在"其它实例也没有器件自证"时才成立——别路的硬故障解释不了本路的偏离。
 */
function apAttribute(rows) {
  const out = new Map();
  for (const r of rows) {
    const peers = rows.filter((p) => p.inst !== r.inst);
    const rel = peerRelation({ ok: r.ok }, peers.map((p) => ({ ok: p.ok })));
    const peerSelfBad = peers.some((p) => !p.ok && p.selfEvidence);
    let mode = rel.mode;
    if (mode === PEER_MODE.COMMON && peerSelfBad) mode = PEER_MODE.MIXED;
    const badLabels = peers.filter((p) => !p.ok).map((p) => `#${p.inst + 1}`);
    out.set(r.inst, {
      mode,
      peerBad: rel.peerBad,
      peerCount: rel.peerCount,
      note: relationNote(mode, {
        kindLabel: '同类器件',
        selfLabel: `本路(#${r.inst + 1})`,
        peerLabels: badLabels,
      }),
    });
  }
  return out;
}

/**
 * 同板多路气压一致性：同一块板同一气腔，读数应当一致。
 * 孤立的离群路 → 指向这一路；多路互差 → 板级/管路问题，不判器件。
 */
function apBaroCrossCheck(rows, th) {
  const vals = rows.map((r) => ({ inst: r.inst, p: r.verdict?.metric }))
    .filter((v) => Number.isFinite(v.p));
  if (vals.length < 2) return null;
  const tol = th.baroPeerMaxDiff.value;
  const per = new Map();
  if (vals.length === 2) {
    // 两路无法用中位数定位离群：沿用 PX4 路线的参考路口径（实例 1 为基准），偏离的那一路判坏
    const [a, b] = vals;
    const diff = Math.abs(a.p - b.p);
    const ref = a.inst <= b.inst ? a : b;
    const other = ref === a ? b : a;
    if (diff <= tol) {
      per.set(a.inst, { mode: PEER_MODE.CONSISTENT, diff, note: `与同板另一路差 ${diff.toFixed(1)} Pa，一致` });
      per.set(b.inst, { mode: PEER_MODE.CONSISTENT, diff, note: `与同板另一路差 ${diff.toFixed(1)} Pa，一致` });
    } else {
      per.set(ref.inst, { mode: PEER_MODE.PEERS_BAD, diff,
        note: `同板另一路 #${other.inst + 1} 与参考路 #${ref.inst + 1} 差 ${diff.toFixed(1)} Pa`
          + ` → 参考路按基准不判坏，偏离路另行判定` });
      per.set(other.inst, { mode: PEER_MODE.OUTLIER, diff,
        note: `差模：与同板参考路 #${ref.inst + 1} 差 ${diff.toFixed(1)} Pa`
          + ` > ${tol.toFixed(0)} Pa → 指向本器件` });
    }
    return { consensus: (a.p + b.p) / 2, per };
  }
  // 三路及以上：多数一致者为共识值
  const sorted = vals.map((v) => v.p).sort((x, y) => x - y);
  const mid = sorted.length >> 1;
  const consensus = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  for (const v of vals) {
    const diff = Math.abs(v.p - consensus);
    const others = vals.filter((x) => x.inst !== v.inst).map((x) => x.p);
    const spread = others.length ? Math.max(...others) - Math.min(...others) : 0;
    if (spread > tol) {
      per.set(v.inst, { mode: PEER_MODE.COMMON, diff, note: `共模：同板其它路彼此就差 ${spread.toFixed(1)} Pa`
        + `（>${tol.toFixed(0)} Pa）→ 指向板级/管路/气流，不判器件` });
    } else if (diff > tol) {
      per.set(v.inst, { mode: PEER_MODE.OUTLIER, diff,
        note: `差模：与同板共识 ${consensus.toFixed(1)} Pa 差 ${diff.toFixed(1)} Pa`
          + ` > ${tol.toFixed(0)} Pa → 指向本器件` });
    } else {
      per.set(v.inst, { mode: PEER_MODE.CONSISTENT, diff,
        note: `与同板共识 ${consensus.toFixed(1)} Pa 差 ${diff.toFixed(1)} Pa，一致` });
    }
  }
  return { consensus, per };
}

/**
 * 统一的传感器项外壳：逐实例取证 → 同板互证 → 汇总。
 *
 * 一块板上同类型器件可能有多颗（外接 IMU、多个气压计）。判定按实例分开做：
 *   - 每颗器件用自己的数据流与统计量下结论，不跨实例取平均；
 *   - 器件自证（非有限值 / 打端点 / 整路恒定 / 量程外）只判这一颗；
 *   - 超差但无自证的再看同板其它实例：只有这颗偏离 → 指向这颗；
 *     多颗同向偏离 → 指向板级/环境/摆放，不判器件。
 */
async function runSensorItem(state, { name, kind, judge, waitMs }) {
  const t = telemetryOf(state);
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  const th = thresholdsOf(state);
  const isBaro = kind === 'baro';
  await t.waitFor((x) => x.imu.length >= 5, waitMs);
  const win = t.window(AP_WINDOW_MS);
  const insts = isBaro ? t.baroInstances(win) : t.imuInstances(win);
  if (!insts.length) {
    return {
      name,
      status: SKIP,
      detail: isBaro
        ? '未收到 SCALED_PRESSURE/HIGHRES_IMU 的气压数据——ArduPilot 未上报该数据流'
          + '（不是器件故障，无法据此判坏）'
        : '未收到 RAW_IMU/SCALED_IMU/HIGHRES_IMU 数据——ArduPilot 未上报该数据流'
          + '（不是器件故障，无法据此判坏）',
      evidence: { frames: 0 },
    };
  }

  const rows = [];
  for (const inst of insts) {
    const src = t.sourceFor(win, inst, kind);
    const records = t.recordsFor(win, inst, kind);
    if (!records.length) continue;
    if (!isBaro) {
      // P0-05 交叉门控（计划 8）：陀螺噪声判定以加计侧运动为门——
      // 陀螺 σ 本身是被测对象，绝不能当自己的门（噪声越大越不判的循环屏蔽）。
      // 加计/磁保持双侧合并门："偏离且在抖 → SKIP 不判器件"是 R15 既有背书语义；
      // 合并门对加计噪声不存在循环屏蔽（norm 在容差内的抖动只进 hint，不拦停）。
      const gateOn = kind === 'gyro' ? 'accel' : 'both';
      const skip = gateSkip(records, th, src, gateOn);
      if (skip) {
        rows.push({ inst, src, status: SKIP, detail: skip.detail, evidence: skip.evidence, verdict: null });
        continue;
      }
    }
    const res = await judgeWithRecheck(t, win, (w) => judge(t.recordsFor(w, inst, kind), th, src),
      { timeoutMs: recheckTimeoutOf(state) });
    rows.push({
      inst,
      src,
      status: res.status,
      detail: res.detail,
      evidence: res.evidence,
      verdict: apInstanceVerdict(kind, records, th),
    });
  }
  if (!rows.length) {
    return { name, status: SKIP, detail: '窗口内没有可用采样（不是器件故障）', evidence: { frames: 0 } };
  }

  const attr = apAttribute(rows
    .filter((r) => r.verdict)
    .map((r) => ({ inst: r.inst, ok: !!r.verdict.ok, selfEvidence: !!r.verdict.selfEvidence })));
  const cross = isBaro ? apBaroCrossCheck(rows, th) : null;
  const finals = [];
  for (const r of rows) {
    const v = r.verdict;
    const a = attr.get(r.inst);
    const c = cross?.per.get(r.inst);
    let status = r.status;
    let detail = r.detail;
    let extra = '';
    if (c) {
      if (c.mode === PEER_MODE.OUTLIER) {
        status = FAIL;
        detail = `同板气压互差超限：${c.note}`;
      } else if (c.mode === PEER_MODE.COMMON) {
        if (status === FAIL && v && !v.selfEvidence) status = WARN;
        extra = c.note;
      }
    }
    if (status === FAIL && v && !v.selfEvidence && a?.mode === PEER_MODE.COMMON) {
      status = WARN;
      detail = `${detail}；${a.note}——多颗器件同时同向偏离，指向板级/环境/摆放，不判这一颗器件`;
    } else if (a && a.mode !== PEER_MODE.SINGLE) {
      extra = extra ? `${extra}；${a.note}` : a.note;
    }
    finals.push({ inst: r.inst, src: r.src, status, detail, extra, verdict: v, evidence: r.evidence });
  }

  const order = { [FAIL]: 0, [WARN]: 1, [SKIP]: 2, [PASS]: 3 };
  let itemStatus = PASS;
  for (const f of finals) {
    if (order[f.status] < order[itemStatus]) itemStatus = f.status;
  }
  const lines = finals.map((f) => {
    const metric = f.verdict?.metricText ? `，${f.verdict.metricText}` : '';
    const self = f.verdict?.selfEvidence ? '（器件自证）' : '';
    const why = f.verdict?.reason ? `，${f.verdict.reason}` : '';
    const extra = f.extra ? `；${f.extra}` : '';
    return `实例#${f.inst + 1}（${f.src || '无来源'}）：${f.status}${metric}${why}${self}——${f.detail}${extra}`;
  });
  const head = finals.length > 1
    ? `同板同类 ${finals.length} 路，逐实例判定：`
    : `同类器件仅 1 路（无同板对照）：`;
  const single = finals.length === 1 ? (finals[0].evidence || {}) : {};
  return {
    name,
    status: itemStatus,
    detail: `${head}${lines.join('；')}`,
    evidence: {
      ...single,
      instances: finals.map((f) => ({
        instance: f.inst + 1,
        source: f.src,
        status: f.status,
        metric: f.verdict?.metricText || '',
        reason: f.verdict?.reason || '',
        selfEvidence: !!f.verdict?.selfEvidence,
        peerMode: attr.get(f.inst)?.mode || '',
        peerNote: f.extra || attr.get(f.inst)?.note || '',
        motion: !!f.evidence?.motion,
        frames: f.evidence?.frames ?? f.evidence?.n ?? null,
      })),
    },
  };
}

// ---------------------------------------------------------------------
// 链路与身份
// ---------------------------------------------------------------------

export async function testApLink(conn, state) {
  const name = '链路质量与身份';
  const t = telemetryOf(state);
  const hb = conn?.heartbeatInfo || {};
  const hbTimes = conn?.heartbeats || [];
  const parts = [];
  if (hb.sysid !== undefined) parts.push(`sysid ${hb.sysid}/compid ${hb.compid}`);
  if (hb.autopilot !== undefined) parts.push(`autopilot=${hb.autopilot}${hb.autopilot === 3 ? '（ArduPilot）' : ''}`);
  if (hb.type !== undefined) {
    const typeTxt = { 1: '固定翼', 2: '四旋翼', 4: '地面站', 6: '六旋翼', 10: '八旋翼', 13: 'VTOL' }[hb.type];
    if (typeTxt) parts.push(`机型 ${typeTxt}`);
  }
  const baud = conn?.link?.baudRate;
  if (baud) parts.push(`串口 ${baud} bps`);

  const gaps = [];
  for (let i = 1; i < hbTimes.length; i++) gaps.push((hbTimes[i] - hbTimes[i - 1]) / 1000);
  const gapStat = stats(gaps);
  const age = conn?.lastHeartbeat ? (Date.now() - conn.lastHeartbeat) / 1000 : Infinity;
  const hbRate = conn ? (t?.rate(MAV.HEARTBEAT, 5000) || 0) : 0;

  if (!hbTimes.length) {
    return {
      name,
      status: WARN,
      detail: '未收到心跳——链路不可用，后续判据全部无意义（不是器件问题）',
      evidence: { heartbeats: 0 },
    };
  }
  const hbTxt = `心跳 ${hbTimes.length} 次/${(gapStat.mean || 0).toFixed(2)} s 平均间隔`
    + `（最大 ${(gapStat.max || 0).toFixed(2)} s），近 5 s 速率 ${hbRate.toFixed(1)} Hz`;
  if (age > 3) {
    return {
      name,
      status: WARN,
      detail: `心跳已中断 ${age.toFixed(1)} s（${hbTxt}）——链路问题，不是器件故障，请检查串口后复测`,
      evidence: { heartbeats: hbTimes.length, age },
    };
  }
  if (gapStat.max > 3) {
    return {
      name,
      status: WARN,
      detail: `心跳间隔抖动：最大间隔 ${gapStat.max.toFixed(2)} s（${hbTxt}）——串口链路不稳，判据结果可信度下降，请换线/换口复测`,
      evidence: { heartbeats: hbTimes.length, maxGap: gapStat.max },
    };
  }
  if (hb.autopilot !== undefined && hb.autopilot !== 3) {
    return {
      name,
      status: WARN,
      detail: `心跳 autopilot=${hb.autopilot}，不是 ArduPilot(3)——本组判据按 MAVLink 数据源走，若为自定义固件请对照参考${parts.join('，')}`,
      evidence: { heartbeats: hbTimes.length, autopilot: hb.autopilot },
    };
  }
  return {
    name,
    status: PASS,
    detail: `链路正常：${hbTxt}；${parts.join('，') || '（固件未回显身份字段）'}`,
    evidence: { heartbeats: hbTimes.length, rate: hbRate, maxGap: gapStat.max },
  };
}

export async function testApFirmware(conn, state) {
  const name = '固件版本与机型';
  const t = telemetryOf(state);
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  await t.waitFor((x) => !!x.version, waitMsOf(state));
  const parts = [];
  const v = t.version;
  if (v) {
    const sw = Number(v.flight_sw_version) >>> 0;
    const major = (sw >>> 24) & 0xff;
    const minor = (sw >>> 16) & 0xff;
    const patch = (sw >>> 8) & 0xff;
    const tag = sw & 0xff;
    const typeTxt = { 0: 'dev', 64: 'alpha', 128: 'beta', 192: 'rc', 255: 'release' }[tag] || `type=${tag}`;
    parts.push(`飞控版本 ${major}.${minor}.${patch}（${typeTxt}）`);
    if (v.board_version !== undefined && v.board_version !== null) parts.push(`板型版本 ${v.board_version}`);
    if (v.uid) parts.push(`UID ${v.uid}`);
  }
  const texts = t.texts.map((x) => x.text).filter(Boolean);
  const vehicle = texts.find((s) => /Ardu(Copter|Plane|Rover|Sub|Blimp|Tracker)/i.test(s));
  if (vehicle) parts.push(`机型文本「${vehicle.trim()}」`);
  if (!parts.length) {
    return {
      name,
      status: WARN,
      detail: '未收到 AUTOPILOT_VERSION / 机型文本：固件不回版本信息（无法核对固件版本），不影响硬件判据',
      evidence: { texts: texts.length },
    };
  }
  return { name, status: PASS, detail: parts.join('，'), evidence: { version: swVersion(v) } };
}

function swVersion(v) {
  if (!v) return null;
  const sw = Number(v.flight_sw_version) >>> 0;
  return `${(sw >>> 24) & 0xff}.${(sw >>> 16) & 0xff}.${(sw >>> 8) & 0xff}`;
}

// ---------------------------------------------------------------------
// 静止置信
// ---------------------------------------------------------------------

export async function testApStillness(conn, state) {
  const name = '静止置信';
  const t = telemetryOf(state);
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  const th = thresholdsOf(state);
  await t.waitFor((x) => x.imu.length >= 10, waitMsOf(state));
  const win = t.window(AP_WINDOW_MS);
  const picked = imuPick(t, win);
  if (!picked) {
    return { name, status: SKIP, detail: '未收到 IMU 数据，无法判断静止条件', evidence: { frames: 0 } };
  }
  const g = axisStats(picked.records, 'gyro');
  const a = axisStats(picked.records, 'accel');
  const gate = motionGate(picked.records, th);
  const perAxis = ['x', 'y', 'z']
    .map((ax) => `${ax.toUpperCase()} ${(g[ax].mean * 180 / Math.PI).toFixed(2)}/σ${(g[ax].std * 180 / Math.PI).toFixed(2)} dps`)
    .join('，');
  const accTxt = `加计 |a| 均值 ${a.x.mean === null ? '—' : ''}`;
  const normTxt = (() => {
    const norms = [];
    for (const r of picked.records) {
      const v = r.accel;
      if (Array.isArray(v) && v.length === 3 && v.every((x) => Number.isFinite(x))) {
        norms.push(Math.sqrt(v[0] ** 2 + v[1] ** 2 + v[2] ** 2));
      }
    }
    const s = stats(norms);
    return s.n ? `|a| 中位 ${s.median.toFixed(3)} m/s²` : '|a| 无有效值';
  })();
  const srcTxt = `${picked.records.length} 帧（${picked.src}），陀螺 ${perAxis}，${normTxt}`;
  const hintTxt = gate.hints?.length ? `；${gate.hints.join('；')}` : '';
  if (!gate.ok) {
    return {
      name,
      status: WARN,
      detail: `板子未静止：${gate.reasons.join('；')}${hintTxt}——静止类判据（磁/气压）本轮会判跳过，`
        + `陀螺/加计按对侧信号交叉门控（见对应项结论），请把板子静置在台面后重测（${srcTxt}）`,
      evidence: { frames: picked.records.length, reasons: gate.reasons, hints: gate.hints || [] },
    };
  }
  return {
    name,
    status: PASS,
    detail: `静止条件满足：采集期间无振动、板子平放且 |a| 在 1 g 附近（${srcTxt}）`
      + (hintTxt ? `；${hintTxt.replace(/^；/, '')}` : ''),
    evidence: { frames: picked.records.length, maxMean: gate.maxMean, maxStd: gate.maxStd },
  };
}

// ---------------------------------------------------------------------
// 传感器项
// ---------------------------------------------------------------------

export async function testApGyro(conn, state) {
  return runSensorItem(state, {
    name: '陀螺仪',
    kind: 'gyro',
    waitMs: waitMsOf(state),
    judge: (records, th, src) => judgeGyro(records, th, src),
  });
}

export async function testApAccel(conn, state) {
  return runSensorItem(state, {
    name: '加速度计',
    kind: 'accel',
    waitMs: waitMsOf(state),
    judge: (records, th, src) => judgeAccel(records, th, src),
  });
}

export async function testApMag(conn, state) {
  return runSensorItem(state, {
    name: '磁力计',
    kind: 'mag',
    waitMs: waitMsOf(state),
    judge: (records, th, src) => judgeMag(records, th, src),
  });
}

export async function testApBaro(conn, state) {
  return runSensorItem(state, {
    name: '气压计',
    kind: 'baro',
    waitMs: waitMsOf(state),
    judge: (records, th, src) => judgeBaro(records, th, src),
  });
}

export async function testApTemp(conn, state) {
  const name = '温度通道';
  const t = telemetryOf(state);
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  const th = thresholdsOf(state);
  await t.waitFor((x) => x.imu.length >= 5, waitMsOf(state));
  const win = t.window(AP_WINDOW_MS);
  const res = judgeTemp(win.imu, th);
  return { name, status: res.status, detail: res.detail, evidence: res.evidence };
}

// ---------------------------------------------------------------------
// 数据流
// ---------------------------------------------------------------------

export async function testApImuRate(conn, state) {
  const name = 'IMU 数据流';
  const t = telemetryOf(state);
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  const th = thresholdsOf(state);
  const raws = t.rate(MAV.RAW_IMU, 3000);
  const scaled = t.rate(MAV.SCALED_IMU, 3000);
  const hires = t.rate(MAV.HIGHRES_IMU, 3000);
  const baro = t.rate(MAV.SCALED_PRESSURE, 3000);
  const streams = [
    { id: 'RAW_IMU', rate: raws },
    { id: 'SCALED_IMU', rate: scaled },
    { id: 'HIGHRES_IMU', rate: hires },
  ];
  const active = streams.filter((x) => x.rate > 0);
  const absent = streams.filter((x) => x.rate <= 0).map((x) => x.id);
  const evidence = {
    streams: Object.fromEntries(streams.map((x) => [x.id, { rateHz: x.rate, observed: x.rate > 0 }])),
    baroRateHz: baro,
    requestedRawSensorsHz: 50,
    thresholdMinHz: th.imuRateMin.value,
    thresholdRatio: th.imuRateRatio.value,
  };
  const txt = `RAW ${raws.toFixed(1)} / SCALED ${scaled.toFixed(1)} / HIGHRES ${hires.toFixed(1)} Hz，气压流 ${baro.toFixed(1)} Hz`;
  if (!active.length) {
    return {
      name,
      status: WARN,
      detail: `窗口内没有观测到 RAW_IMU、SCALED_IMU 或 HIGHRES_IMU 数据（${txt}）；可能是 MAVLink 流配置/链路限制，不能据此判传感器硬件故障`,
      evidence,
    };
  }
  const slow = active.filter((x) => x.rate < th.imuRateMin.value
    || (x.id === 'RAW_IMU' && x.rate < 50 * th.imuRateRatio.value));
  if (slow.length) {
    return {
      name,
      status: WARN,
      detail: `以下已观测到的 IMU 消息流低于阈值：${slow.map((x) => `${x.id} ${x.rate.toFixed(1)} Hz`).join('、')}（${txt}）；`
        + '按消息类型分别评估，不以其他流的较高速率覆盖；这是链路/固件流率证据，不是器件判据，不单独作为器件故障判据',
      evidence,
    };
  }
  return {
    name,
    status: PASS,
    detail: `已观测到的 IMU 消息流均达到当前流率阈值（${txt}）`
      + (absent.length ? `；未观测到 ${absent.join('、')}，可能未配置发布，不将其当作器件故障` : ''),
    evidence,
  };
}

// ---------------------------------------------------------------------
// 参数区（只读）
// ---------------------------------------------------------------------

const KEY_PARAMS = ['INS_GYR_ID', 'INS_ACC_ID', 'INS_MAG_ID'];
const OPTIONAL_PARAMS = ['INS_LOG_BAT_MASK', 'AHRS_WIND_ENABLE', 'INS_HNTCH_ENABLE'];
/** ID 型参数：取值必须是合法实例索引，越界说明参数区损坏。 */
const ID_PARAMS = { INS_GYR_ID: 8, INS_ACC_ID: 8, INS_MAG_ID: 8 };

async function fetchParams(t, conn, timeoutMs) {
  const requestAt = Date.now();
  try {
    await conn.requestParamList();
  } catch (err) {
    return { error: err?.message || String(err), received: [], declared: t.paramCount ?? null, requestAt };
  }
  await t.waitFor((x) => x.paramCount && x.params.size >= x.paramCount, timeoutMs);
  const declared = t.paramCount;
  const collect = () => [...t.params.entries()]
    .filter(([, p]) => (p.lastAt || 0) >= requestAt)
    .map(([id, p]) => ({ id, ...p }));
  const summarize = (received) => {
    const indexes = new Set(received.map((p) => p.index).filter(Number.isInteger)
      .filter((i) => i >= 0 && Number.isInteger(declared) && i < declared));
    const indexedCount = received.filter((p) => Number.isInteger(p.index)).length;
    const indexMetadataComplete = indexedCount === received.length && received.length > 0;
    const missingIndexes = Number.isInteger(declared) && declared > 0 && received.length > 0
      ? Array.from({ length: declared }, (_, i) => i).filter((i) => !indexes.has(i))
      : null;
    return { received, indexes: [...indexes].sort((a, b) => a - b), missingIndexes, indexMetadataComplete };
  };
  let summary = summarize(collect());
  const repairLimit = 16;
  const repairIndexes = (summary.missingIndexes || []).slice(0, repairLimit);
  const repaired = [];
  if (typeof conn.readParamIndex === 'function') {
    for (const index of repairIndexes) {
      try {
        const msg = await conn.readParamIndex(index, 700);
        if (msg && Number(msg.fields?.param_index) === index) repaired.push(index);
      } catch (_) { /* 单槽位请求失败保留缺项，不归因硬件故障 */ }
    }
    summary = summarize(collect());
  }
  return {
    ...summary, declared, requestAt, repairedIndexes: repaired,
    repairAttempted: typeof conn.readParamIndex === 'function' ? repairIndexes.length : 0,
    repairLimit,
  };
}

export async function testApParams(conn, state) {
  const name = '参数区完整性';
  const t = telemetryOf(state);
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  const timeoutMs = Number(state?.apParamTimeout) || 20000;
  const r = await fetchParams(t, conn, timeoutMs);
  if (r.error) {
    return {
      name,
      status: WARN,
      detail: `PARAM_REQUEST_LIST 请求未成功：${r.error}；这是通信/协议请求失败，不能单独证明参数存储器故障`,
      evidence: { error: r.error },
    };
  }
  const got = r.received.length;
  const declared = r.declared;
  if (!got) {
    return {
      name,
      status: WARN,
      detail: `PARAM_REQUEST_LIST 后 ${timeoutMs / 1000} s 内没有收到 PARAM_VALUE——参数读取链路/流配置/超时均可能导致无响应；本次没有足够证据归因参数存储硬件故障`,
      evidence: { received: 0, declared, timeoutMs, transportOnly: true },
    };
  }
  if (declared && (got < declared || (r.missingIndexes && r.missingIndexes.length) || !r.indexMetadataComplete)) {
    const missing = r.missingIndexes;
    return {
      name,
      status: WARN,
      detail: `参数区尚未证明完整：收到 ${got} 项，固件声明 ${declared} 项`
        + (missing ? `；按 param_index 发现缺失索引 ${missing.length} 项（前 20 项：${missing.slice(0, 20).join(', ')}）` : (!r.indexMetadataComplete ? '；本轮部分 PARAM_VALUE 未提供有效 param_index，无法证明索引覆盖完整' : ''))
        + (r.repairAttempted ? `；已按索引尝试补读 ${r.repairAttempted} 项，成功补回 ${r.repairedIndexes.length} 项` : '；当前连接层未提供按索引补读能力')
        + '；剩余缺项可能来自链路丢包/响应超时，不直接判存储器硬件故障',
      evidence: { received: got, declared, indexedCount: r.indexes?.length || 0, indexMetadataComplete: r.indexMetadataComplete, missingIndexes: missing, repairedIndexes: r.repairedIndexes || [], repairAttempted: r.repairAttempted || 0, completenessVerified: false },
    };
  }
  if (declared && got > declared) {
    return {
      name,
      status: WARN,
      detail: `参数条数异常：收到 ${got} 项，固件声明 ${declared} 项——超出声明数，判读到的内容可能有重复或串扰`,
      evidence: { received: got, declared },
    };
  }
  if (!r.indexMetadataComplete) {
    return { name, status: WARN, detail: `收到 ${got} 项参数，但 PARAM_VALUE 索引元数据不完整；无法验证参数索引覆盖，不能判定参数表完整`, evidence: { received: got, declared, indexMetadataComplete: false } };
  }
  if (!Number.isInteger(declared) || declared <= 0) {
    return {
      name,
      status: WARN,
      detail: `收到 ${got} 项参数，但固件未提供有效 param_count；只能证明收到部分参数响应，不能证明参数表完整`,
      evidence: { received: got, declared, completenessVerified: false },
    };
  }
  return {
    name,
    status: PASS,
    detail: `参数区完整：收到 ${got} 项，与固件声明的 param_count（${declared}）一致`,
    evidence: { received: got, declared, completenessVerified: true },
  };
}

export async function testApKeyParams(conn, state) {
  const name = '关键参数核对';
  const t = telemetryOf(state);
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  const timeoutMs = Number(state?.apParamTimeout) || 20000;
  await fetchParams(t, conn, timeoutMs);
  const missing = KEY_PARAMS.filter((id) => !t.params.has(id));
  const optionalMissing = OPTIONAL_PARAMS.filter((id) => !t.params.has(id));
  const bad = [];
  for (const [id, max] of Object.entries(ID_PARAMS)) {
    const p = t.params.get(id);
    if (!p) continue;
    if (!Number.isFinite(p.value) || p.value < 0 || p.value >= max) {
      bad.push(`${id}=${p.value}`);
    }
  }
  const known = KEY_PARAMS
    .filter((id) => t.params.has(id))
    .map((id) => `${id}=${t.params.get(id).value}`)
    .join('，');
  if (bad.length) {
    return {
      name,
      status: FAIL,
      detail: `关键参数取值非法：${bad.join('，')}——实例索引越界不是正常配置，判参数区异常（已核对 ${known}）`,
      evidence: { bad },
    };
  }
  if (missing.length) {
    return {
      name,
      status: WARN,
      detail: `关键参数缺失：${missing.join('、')}（该固件版本可能改名或未启用）；`
        + `其余关键参数 ${known || '无'}——属版本差异，不判器件`,
      evidence: { missing, optionalMissing },
    };
  }
  return {
    name,
    status: PASS,
    detail: `关键参数齐全且取值合法：${known}`
      + (optionalMissing.length ? `（版本可选参数缺 ${optionalMissing.join('、')}，不影响）` : '')
      + '；INS_*_ID 为固件侧器件身份线索（驱动注册 dev id，计划 5.1 辅助核对换件/错装），'
      + '参数在册≠物理在位证明——物理确认需板端脚本或外部治具',
    evidence: { known, optionalMissing },
  };
}

export async function testApParamRange(conn, state) {
  const name = '参数值域';
  const t = telemetryOf(state);
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  const timeoutMs = Number(state?.apParamTimeout) || 20000;
  await fetchParams(t, conn, timeoutMs);
  const all = [...t.params.entries()];
  if (!all.length) {
    return { name, status: SKIP, detail: '未读到参数（参数区完整性项已报），本项无数据', evidence: { count: 0 } };
  }
  const bad = [];
  const extreme = [];
  let zero = 0;
  for (const [id, p] of all) {
    if (!Number.isFinite(p.value)) { bad.push(`${id}=${p.value}`); continue; }
    if (p.value === 0) zero += 1;
    if (Math.abs(p.value) > 1e6) extreme.push(`${id}=${p.value}`);
  }
  if (bad.length) {
    return {
      name,
      status: FAIL,
      detail: `参数值非有限：${bad.length} 项（如 ${bad.slice(0, 5).join('、')}）——判参数存储异常`,
      evidence: { count: all.length, bad: bad.slice(0, 10) },
    };
  }
  if (extreme.length) {
    return {
      name,
      status: WARN,
      detail: `参数值极端：${extreme.length} 项超出 ±1e6（如 ${extreme.slice(0, 5).join('、')}）`
        + '——AP 参数表里少见，请人工确认这些项是否为合理配置',
      evidence: { count: all.length, extreme: extreme.slice(0, 10) },
    };
  }
  return {
    name,
    status: PASS,
    detail: `参数值域正常：${all.length} 项全部为有限值（其中 ${zero} 项取值为 0，AP 的开关类参数多为 0，属正常）`,
    evidence: { count: all.length, zero },
  };
}

// ---------------------------------------------------------------------
// 传感器位自检
// ---------------------------------------------------------------------

export function sensorBits(mask) {
  const table = MAV_ENUMS?.MAV_SYS_STATUS_SENSOR || {};
  const m = Number(mask) >>> 0;
  return Object.entries(table)
    .filter(([bit]) => (m & Number(bit)) !== 0)
    .map(([, name]) => String(name).replace(/^MAV_SYS_STATUS_SENSOR_/, ''));
}

/**
 * 由 SYS_STATUS 推导在位硬件（AP 侧的"拓扑"）。
 * AP 只上报"有一套 IMU"，不报实例数；这里只给"有/无"，不给路数。
 */
export function detectApTopology(t) {
  const sys = t?.sys;
  if (!sys) {
    return {
      confirmed: false,
      source: 'MAVLink（未收到 SYS_STATUS）',
      gyro: 1, accel: 1, mag: 1, baro: 1, gps: 0, battery: 0,
      note: '未收到 SYS_STATUS：按 ArduPilot 常规配置显示（1 套 IMU/磁/气压），'
        + '连接后按固件自报的在位器件修正',
    };
  }
  const present = Number(sys.onboard_control_sensors_present) >>> 0;
  const bit = (v) => ((present & v) !== 0 ? 1 : 0);
  return {
    confirmed: true,
    source: 'SYS_STATUS 传感器位（MAVLink）',
    gyro: bit(0x01),
    accel: bit(0x02),
    mag: bit(0x04),
    baro: bit(0x08),
    gps: bit(0x20),
    battery: t?.batt?.length ? 1 : 0,
    note: `固件自报在位传感器：${sensorBits(present).join('、') || '无'}`
      + '（ArduPilot 不上报传感器实例数，路数按 1 显示）',
  };
}

/**
 * 健康位 → 对应传感器检测项。
 * 固件自报"已启用但不健康"时，要拿数据流结论交叉验证：
 * 健康位在初始化过程中可能还没刷新，数据流才是器件是否真的在工作的直接证据。
 */
const BIT_ITEM = { gyro: 'ap:gyro', accel: 'ap:accel', mag: 'ap:mag', baro: 'ap:baro' };

/** 取本轮已跑过的同名检测项结论（未跑过返回 null）。 */
function sensorItemResult(state, key) {
  const id = BIT_ITEM[key];
  if (!id) return null;
  const list = state?.lastResults || [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].id === id) return list[i];
  }
  return null;
}

/** 检测项是否因为"板子未静止"而跳过（这种跳过不是器件证据）。 */
function isMotionSkip(r) {
  if (!r) return false;
  if (r.evidence?.motion) return true;
  if (Array.isArray(r.evidence?.instances)) return r.evidence.instances.some((i) => i.motion);
  return false;
}

/**
 * 传感器位自检（R17：按位分级，剥离初始化状态噪声）。
 *
 * 旧口径是"已启用但未置健康位 → FAIL"，在产线上会把每台好板都判坏：
 * ArduPilot 上电后 GPS 没有定位、罗盘没标定、RC 没接，这些位本来就不会置健康。
 *
 * 新口径分三类：
 *   - 自带器件位（陀螺/加计/磁/气压）不健康 → 可能是器件异常，
 *     但要与数据流结论交叉验证：数据流通过就以数据流为准（健康位未刷新）；
 *   - 外部依赖位（GPS/光流/测距/RC/日志…）不健康 → 只说明"外部条件没满足"，
 *     属生产初始化状态的正常输出，不判器件；
 *   - 算法功能位（EKF/姿态/电机输出/解锁检查…）不是器件位，不看。
 */
export async function testApSensorBits(conn, state) {
  const name = '传感器位自检';
  const t = telemetryOf(state);
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  await t.waitFor((x) => !!x.sys, waitMsOf(state));
  const sys = t.sys;
  if (!sys) {
    return {
      name,
      status: SKIP,
      detail: '未收到 SYS_STATUS——固件未上报传感器位，无法做器件自证（不是器件故障）',
      evidence: {},
    };
  }
  const present = Number(sys.onboard_control_sensors_present) >>> 0;
  const enabled = Number(sys.onboard_control_sensors_enabled) >>> 0;
  const health = Number(sys.onboard_control_sensors_health) >>> 0;
  const presentList = sensorBits(present);
  const enabledList = sensorBits(enabled);
  const cls = classifySensorBits({ present, enabled, health });
  // REM-05（计划 5.1-4/5）：软件报告与物理证据分层——SYS_STATUS 位是固件自报的
  // 软件状态，不是物理器件身份；协议不提供实例数，物理在位需板端脚本或外部治具。
  const head = `固件自报在位 ${presentList.join('、') || '无'}；已启用 ${enabledList.join('、') || '无'}`
    + '（证据分层：以上为固件自报的软件报告状态，非物理器件身份；ArduPilot 协议不提供实例数，'
    + '物理在位需板端脚本或外部治具确认）';

  if (!presentList.length) {
    return {
      name,
      status: WARN,
      detail: `${head}——固件未自报任何在位传感器，传感器判据只能靠数据流`,
      evidence: { present, enabled, health },
    };
  }
  // health 全 0：固件根本没报健康位（老版本固件/自定义固件常见），
  // 不能当成"全部不健康"——那样好板会被误判。
  if (health === 0) {
    return {
      name,
      status: WARN,
      detail: `${head}；health 位图全 0（固件未上报健康位），按 MAVLink 位语义没有任何健康位被置位；无法区分固件未实现上报与传感器未健康，因此标记为未验证，不得据此 PASS 或单独判硬件故障；传感器判据需结合数据流复核`,
      evidence: { present, enabled, health },
    };
  }

  // --- 自带器件位：与数据流交叉验证 ---
  const deviceLines = [];
  let deviceFail = 0;
  let deviceWarn = 0;
  let deviceOk = 0;
  for (const b of cls.deviceBad) {
    const r = sensorItemResult(state, b.key);
    if (!r) {
      deviceFail += 1;
      deviceLines.push(`${b.name}：固件已启用但未置健康位，本轮没有该器件的数据流证据`
        + '——固件自报该路不健康属器件自证，判该器件异常');
      continue;
    }
    if (r.status === PASS) {
      deviceOk += 1;
      deviceLines.push(`${b.name}：固件健康位未刷新，但该器件数据流判定通过（${r.name}）`
        + '→ 以数据流为准，判正常');
      continue;
    }
    if (r.status === FAIL) {
      deviceFail += 1;
      deviceLines.push(`${b.name}：固件已启用但未置健康位，且该器件数据流判定失败（${r.name}）`
        + '→ 两路证据一致，判该器件异常');
      continue;
    }
    if (r.status === WARN) {
      deviceWarn += 1;
      deviceLines.push(`${b.name}：固件已启用但未置健康位，该器件数据流为警告（${r.name}）`
        + '→ 以数据流结论为准');
      continue;
    }
    if (isMotionSkip(r)) {
      deviceWarn += 1;
      deviceLines.push(`${b.name}：固件已启用但未置健康位，本轮因板子未静止未取到数据`
        + '→ 不判器件，请静置后复测');
      continue;
    }
    deviceFail += 1;
    deviceLines.push(`${b.name}：固件已启用但未置健康位，且没有收到该器件的数据流`
      + '→ 两路证据一致，判该器件异常');
  }

  // --- 外部依赖位：未就绪属初始化状态，不判器件 ---
  const externalLines = [];
  for (const b of cls.externalNotReady) {
    let extra = '';
    if (b.bit === SENSOR_BIT.GPS) {
      const alive = t.gps.length > 0;
      const sats = alive ? t.gps[t.gps.length - 1].sats : null;
      extra = alive
        ? `（模块在发数据，可见卫星 ${sats ?? '?'}，未定位是环境原因）`
        : '（未收到 GPS 数据流，模块未上报，无法据此判器件）';
    }
    externalLines.push(`${b.name}：${b.why}${extra}`);
  }

  const parts = [];
  if (deviceLines.length) parts.push(`自带器件健康位：${deviceLines.join('；')}`);
  if (externalLines.length) {
    parts.push(`未就绪但属初始化状态、不判器件的位：${externalLines.join('；')}`);
  }
  if (!parts.length) {
    parts.push(`健康位全部正常（${sensorBits(health).join('、') || '无'}）`);
  }
  const ev = {
    present, enabled, health,
    deviceBad: cls.deviceBad.map((b) => b.name),
    deviceOkByData: deviceOk,
    externalNotReady: cls.externalNotReady.map((b) => b.name),
  };
  if (deviceFail > 0) {
    return {
      name,
      status: FAIL,
      detail: `${head}——${parts.join('；')}`,
      evidence: ev,
    };
  }
  if (deviceWarn > 0) {
    return {
      name,
      status: WARN,
      detail: `${head}——${parts.join('；')}`,
      evidence: ev,
    };
  }
  return {
    name,
    status: PASS,
    detail: `${head}——${parts.join('；')}`,
    evidence: ev,
  };
}

/**
 * 开机自检信息（只说明，不改状态）。
 *
 * 生产板是初始化状态，固件上电自报的一堆"没就绪"（GPS 没定位、罗盘没标定、
 * EKF 没收敛、RC 没接、PreArm 拦截）属正常输出。这里把固件消息分类列出来，
 * 让人能看见，同时明确写清"不参与器件判定"。
 */
export async function testApBootState(conn, state) {
  const name = '开机自检信息';
  const t = telemetryOf(state);
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  const sum = t.bootSummary();
  if (!sum.total) {
    return {
      name,
      status: WARN,
      detail: '未收到固件文本消息（STATUSTEXT）——开机自检文本证据缺失，可能是固件未输出或 MAVLink 流未配置；本项未验证，不据此判硬件故障',
      evidence: { total: 0 },
    };
  }
  const parts = [
    `启动过程信息 ${sum.init.length} 条`,
    `外部条件未就绪 ${sum.external.length} 条`,
    `其它固件消息 ${sum.other.length} 条`,
  ];
  const detail = `固件共输出 ${sum.total} 条开机自检消息（${parts.join('，')}）；`
    + '以上为初始化状态的固件自述，不参与器件健康判定';
  const evidence = {
    total: sum.total,
    init: sum.init.length,
    external: sum.external.length,
    other: sum.other.length,
    hardware: sum.hardware.length,
    hardwareLines: sum.hardware.slice(0, 10),
    externalLines: sum.external.slice(0, 10),
  };
  if (sum.hardware.length) {
    return {
      name,
      status: PASS,
      detail: `${detail}；另有 ${sum.hardware.length} 条提示硬件访问异常（需人工确认，不自动判坏）：`
        + `${sum.hardware.slice(0, 5).join('；')}`,
      evidence,
    };
  }
  return { name, status: PASS, detail, evidence };
}

// ---------------------------------------------------------------------
// 电池
// ---------------------------------------------------------------------

export async function testApBattery(conn, state) {
  const name = '电池';
  const t = telemetryOf(state);
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  const th = thresholdsOf(state);
  const maxAgeMs = Number(state?.apBatteryMaxAgeMs) || 5000;
  await t.waitFor((x) => x.batt.length >= 1 || !!x.sys, waitMsOf(state));

  // BATTERY_STATUS carries a battery id. Keep each pack independent; SYS_STATUS
  // voltage is only a compatibility aggregate and must not be assigned to every pack.
  const latestById = new Map();
  for (const sample of t.batt) {
    const id = Number.isInteger(sample.id) ? sample.id : 'unknown';
    const previous = latestById.get(id);
    if (!previous || (sample.t || 0) >= (previous.t || 0)) latestById.set(id, sample);
  }
  if (latestById.size > 1) {
    const nowMulti = Date.now();
    const packs = [...latestById.entries()].map(([id, sample]) => {
      const ageMs = Number.isFinite(sample.t) ? Math.max(0, nowMulti - sample.t) : null;
      const fresh = ageMs !== null && ageMs <= maxAgeMs;
      const raw = Array.isArray(sample.voltages) ? sample.voltages : [];
      const invalid = raw.filter((v) => v !== null && v !== undefined && !Number.isFinite(v)).length;
      const cells = raw.filter((v) => Number.isFinite(v) && v > 0).map((v) => v / 1000);
      const packVoltage = cells.length ? cells.reduce((sum, v) => sum + v, 0) : null;
      const currentA = Number.isFinite(sample.current) ? sample.current / 100 : null;
      const remainingPct = Number.isFinite(sample.remaining) && sample.remaining >= 0 ? sample.remaining : null;
      const issues = [];
      if (!fresh) issues.push('数据过期/时间戳缺失');
      if (!cells.length) issues.push('无有效单体电压');
      if (invalid) issues.push(`非法电压 ${invalid} 项`);
      if (cells.some((v) => v < th.cellMin.value || v > th.cellMax.value)) issues.push('单体电压超出合理范围');
      if (packVoltage !== null && (packVoltage < th.packMin.value || packVoltage > th.packMax.value)) issues.push('整包电压超出合理范围');
      return {
        id, ageMs, fresh, cells, packVoltage, currentA, remainingPct, invalid,
        issues,
      };
    });
    const invalid = packs.some((p) => p.invalid > 0);
    const issues = packs.flatMap((p) => p.issues.map((issue) => `电池 ID ${p.id}: ${issue}`));
    const detail = packs.map((p) => `ID ${p.id}: ${p.packVoltage === null ? '电压未知' : p.packVoltage.toFixed(2) + ' V'}`
      + (p.currentA === null ? '' : `, ${p.currentA.toFixed(2)} A`)
      + (p.remainingPct === null ? '' : `, ${p.remainingPct}%`)).join('；');
    return {
      name,
      status: invalid ? FAIL : (issues.length ? WARN : PASS),
      detail: `按 BATTERY_STATUS battery id 分别检查 ${packs.length} 组电池：${detail}`
        + (issues.length ? `；${issues.join('；')}` : '；各电池数据均新鲜且在当前经验阈值范围内')
        + '。多电池场景不使用 SYS_STATUS 总压替代各电池读数。',
      evidence: { batteries: packs, maxAgeMs, source: 'BATTERY_STATUS' },
    };
  }

  const now = Date.now();
  const last = t.batt[t.batt.length - 1] || null;
  const battAgeMs = last && Number.isFinite(last.t) ? Math.max(0, now - last.t) : null;
  const sysAgeMs = Number.isFinite(t.sysAt) && t.sysAt > 0 ? Math.max(0, now - t.sysAt) : null;
  const battFresh = !!last && battAgeMs !== null && battAgeMs <= maxAgeMs;
  const sysFresh = !!t.sys && sysAgeMs !== null && sysAgeMs <= maxAgeMs;

  const rawVoltages = battFresh && Array.isArray(last?.voltages) ? last.voltages : [];
  const invalidCells = rawVoltages.filter((v) => v !== null && v !== undefined && !Number.isFinite(v)).length;
  const cells = rawVoltages.filter((v) => Number.isFinite(v) && v > 0).map((v) => v / 1000);
  const packRaw = sysFresh ? t.sys?.voltage_battery : null;
  const packFieldPresent = packRaw !== null && packRaw !== undefined;
  const packInvalid = packFieldPresent && !Number.isFinite(Number(packRaw));
  const packMv = packFieldPresent && !packInvalid ? Number(packRaw) : null;
  const pack = packMv !== null && packMv > 0 ? packMv / 1000 : null;
  const current = battFresh && Number.isFinite(last?.current) ? last.current / 100 : null;
  const remaining = battFresh && Number.isFinite(last?.remaining) ? last.remaining : null;

  if (invalidCells || packInvalid) {
    return {
      name,
      status: FAIL,
      detail: `电池电压含非有限值：单体非法 ${invalidCells} 项${packInvalid ? '，SYS_STATUS 总压非法' : ''}（nan/inf）——电压采样通路无效`,
      evidence: { invalidCells, packInvalid, battAgeMs, sysAgeMs },
    };
  }

  const parts = [];
  if (cells.length) parts.push(`单体 ${cells.map((v) => v.toFixed(2)).join('/')} V（${cells.length} 节）`);
  if (pack !== null) parts.push(`总压 ${pack.toFixed(2)} V`);
  if (current !== null) parts.push(`电流 ${current.toFixed(2)} A`);
  if (remaining !== null && remaining >= 0) parts.push(`电量 ${remaining}%`);

  // 电流/剩余电量不是电压证据；不能只凭辅助字段判电池在位并 PASS。
  if (!cells.length && pack === null) {
    const stale = (last && !battFresh) || (t.sys && !sysFresh);
    if (stale) {
      return {
        name,
        status: WARN,
        detail: `电池电压数据过期（BATTERY_STATUS ${battAgeMs === null ? '?' : (battAgeMs / 1000).toFixed(1)}s；SYS_STATUS ${sysAgeMs === null ? '?' : (sysAgeMs / 1000).toFixed(1)}s；上限 ${(maxAgeMs / 1000).toFixed(1)}s）——旧数据不得用于 PASS，请刷新链路后复测`,
        evidence: { battAgeMs, sysAgeMs, current, remaining },
      };
    }
    return {
      name,
      status: SKIP,
      detail: parts.length
        ? `收到电流/剩余电量等辅助字段（${parts.join('，')}），但没有有效新鲜电压数据；不足以判电池通过`
        : '未收到有效电池电压（BATTERY_STATUS.voltages 与 SYS_STATUS.voltage_battery 均不可用）——无可判定电压证据',
      evidence: { battAgeMs, sysAgeMs, current, remaining },
    };
  }

  // 单体电压合理性（只有一格且 ≤4.5 V 时按单体判；>6 V 时按整包判）
  const singleCellMode = cells.length === 1 && cells[0] <= 4.5;
  const badCells = singleCellMode
    ? cells.filter((v) => v < th.cellMin.value || v > th.cellMax.value)
    : [];
  if (badCells.length) {
    return {
      name,
      status: WARN,
      detail: `单体电压超出合理区间 ${th.cellMin.value}~${th.cellMax.value} V：${badCells.map((v) => v.toFixed(2)).join('、')} V`
        + `（${parts.join('，')}）——可能是电池未接或采样异常，请接好电池复测`,
      evidence: { cells, pack, battAgeMs, sysAgeMs },
    };
  }
  const cellSum = cells.length ? cells.reduce((sum, v) => sum + v, 0) : null;
  if (pack !== null) {
    if (pack < th.packMin.value || pack > th.packMax.value) {
      return {
        name,
        status: WARN,
        detail: `整包电压 ${pack.toFixed(2)} V 超出合理区间 ${th.packMin.value}~${th.packMax.value} V`
          + `（${parts.join('，')}）——电源模块未接或采样异常`,
        evidence: { cells, pack, battAgeMs, sysAgeMs },
      };
    }
    if (cellSum !== null && cells.length > 1 && Math.abs(cellSum - pack) > th.battCrossTol.value) {
      return {
        name,
        status: WARN,
        detail: `两路电压不一致：单体求和 ${cellSum.toFixed(2)} V vs SYS_STATUS 总压 ${pack.toFixed(2)} V`
          + `（差 ${Math.abs(cellSum - pack).toFixed(2)} V > ${th.battCrossTol.value} V）——采样通道不一致，请复测`,
        evidence: { cells, pack, cellSum, battAgeMs, sysAgeMs },
      };
    }
  }
  if (cellSum !== null && pack === null) {
    return {
      name,
      status: PASS,
      detail: `电池在位：单体求和 ${cellSum.toFixed(2)} V（${parts.join('，')}）`,
      evidence: { cells, cellSum, battAgeMs, sysAgeMs },
    };
  }
  return {
    name,
    status: PASS,
    detail: `电池在位：${parts.join('，')}`,
    evidence: { cells, pack, current, remaining, battAgeMs, sysAgeMs },
  };
}

// ---------------------------------------------------------------------
// GPS
// ---------------------------------------------------------------------

export async function testApGps(conn, state) {
  const name = 'GPS';
  const t = telemetryOf(state);
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  const th = thresholdsOf(state);
  await t.waitFor((x) => x.gps.length >= 3, waitMsOf(state));
  if (!t.gps.length) {
    return {
      name,
      status: SKIP,
      detail: '未收到 GPS_RAW_INT——该板未接 GPS 模块，或 ArduPilot 未开启 GPS 数据流'
        + '（不是模块故障）',
      evidence: {},
    };
  }
  const last = t.gps[t.gps.length - 1];
  const age = (Date.now() - last.t) / 1000;
  const rate = t.rate(MAV.GPS_RAW_INT, 3000);
  const fixTxt = { 0: '无定位', 1: '无定位', 2: '2D', 3: '3D', 4: '3D+DGPS', 5: 'RTK 浮点', 6: 'RTK 定点' }[last.fix] ?? `类型 ${last.fix}`;
  const valTxt = `定位 ${fixTxt}，可见卫星 ${last.sats ?? '?'}，更新率 ${rate.toFixed(1)} Hz`
    + (last.eph ? `，水平精度 ${(last.eph / 100).toFixed(2)} m` : '');
  if (age > th.gpsMaxAge.value) {
    return {
      name,
      status: WARN,
      detail: `GPS 数据不新鲜（${age.toFixed(1)} s 前更新，阈值 ${th.gpsMaxAge.value} s）(${valTxt})`
        + '——链路或模块未在输出，不判器件',
      evidence: { age, rate },
    };
  }
  if (last.fix === 0 || last.fix === 1) {
    return {
      name,
      status: WARN,
      detail: `GPS 模块在位且数据在更新，但没有定位解（${valTxt}）——室内/无星环境属正常，`
        + '需在有星环境复测',
      evidence: { rate, fix: last.fix },
    };
  }
  if ((last.sats ?? 0) < th.gpsMinSats.value) {
    return {
      name,
      status: WARN,
      detail: `已定位但可见卫星偏少（${last.sats} < ${th.gpsMinSats.value}）(${valTxt})——信号环境问题，不判器件`,
      evidence: { rate, sats: last.sats },
    };
  }
  return { name, status: PASS, detail: `GPS 正常：${valTxt}`, evidence: { rate, sats: last.sats, fix: last.fix } };
}

// ---------------------------------------------------------------------
// CAN
// ---------------------------------------------------------------------

export async function testApCan(conn, state) {
  const name = 'CAN 总线';
  const t = telemetryOf(state);
  if (!t) return { name, status: SKIP, detail: '未建立 MAVLink 遥测通道' };
  await t.waitFor((x) => x.can.length >= 1, waitMsOf(state, 1500));
  if (!t.can.length) {
    return {
      name,
      status: SKIP,
      detail: '未收到 CAN_FRAME——ArduPilot 默认不向地面站转发 CAN 帧，MAVLink 下无法判定 CAN 控制器状态'
        + '（该项需 AP 侧脚本/转发，本工具不判器件）',
      evidence: { frames: 0 },
    };
  }
  const buses = [...new Set(t.can.map((c) => c.bus))].filter((b) => b !== null);
  return {
    name,
    status: WARN,
    detail: `CAN 有帧在收：${t.can.length} 帧（总线 ${buses.join('/') || '?'}）——只证明 MAVLink 转发通道有数据；未验证控制器收发、物理总线或双向环回，不能判 CAN 硬件通过`
      + '（证据分层 L1=仅 MAVLink 消息观察；L2 控制器/驱动状态、L3 收发器与物理总线均未验证，需 AP 侧诊断或外部治具）',
    evidence: { frames: t.can.length, buses },
  };
}

// ---------------------------------------------------------------------
// 项目清单
// ---------------------------------------------------------------------

/**
 * ArduPilot 项目清单：
 * - 传感器/参数/电池/GPS/CAN 走 MAVLink 数据源；
 * - PX4 专属（NSH 才能做的存储/IO/以太网通路）列为跳过并写明原因，
 *   不用「没做」冒充「通过」；
 * - GPS/电池恒定出现：AP 不上报器件实例数，用"是否收到流"决定生成项目会导致
 *   同一块板两次运行清单不同，因此改为固定列出、由检测项自己判跳过。
 */
export function buildApGroups(topology) {
  const t = topology || {};
  const groups = [];

  groups.push({
    id: 'boot', label: '固件与链路', hint: '身份 / 心跳 / 静止条件', accent: 'blue',
    items: [
      { id: 'ap:bootstate', label: '开机自检信息', default: true, run: (c, s) => testApBootState(c, s) },
      { id: 'ap:link', label: '链路质量与身份', default: true, run: (c, s) => testApLink(c, s) },
      { id: 'ap:firmware', label: '固件版本与机型', default: true, run: (c, s) => testApFirmware(c, s) },
      { id: 'ap:still', label: '静止置信', default: true, run: (c, s) => testApStillness(c, s) },
    ],
  });

  groups.push({
    id: 'gyro', label: '陀螺仪', hint: 'MAVLink IMU 流 · 每轴判定', accent: 'cyan',
    items: [{ id: 'ap:gyro', label: '陀螺仪（每轴）', default: true, run: (c, s) => testApGyro(c, s) }],
  });

  groups.push({
    id: 'accel', label: '加速度计', hint: 'MAVLink IMU 流 · 每轴判定', accent: 'cyan',
    items: [{ id: 'ap:accel', label: '加速度计（每轴）', default: true, run: (c, s) => testApAccel(c, s) }],
  });

  groups.push({
    id: 'mag', label: '磁力计', hint: 'MAVLink IMU 流 · 每轴判定', accent: 'cyan',
    items: [{ id: 'ap:mag', label: '磁力计（每轴）', default: true, run: (c, s) => testApMag(c, s) }],
  });

  groups.push({
    id: 'baro', label: '气压与温度', hint: 'MAVLink 压力流', accent: 'cyan',
    items: [
      { id: 'ap:baro', label: '气压计', default: true, run: (c, s) => testApBaro(c, s) },
      { id: 'ap:temp', label: '温度通道', default: true, run: (c, s) => testApTemp(c, s) },
    ],
  });

  groups.push({
    id: 'gps', label: 'GPS', hint: '需外接模块', accent: 'cyan',
    items: [{ id: 'ap:gps', label: 'GPS', default: false, run: (c, s) => testApGps(c, s) }],
  });

  groups.push({
    id: 'battery', label: '电池', hint: '需电源模块', accent: 'cyan',
    items: [{ id: 'ap:battery', label: '电压/电流', default: false, run: (c, s) => testApBattery(c, s) }],
  });

  groups.push({
    id: 'storage', label: '参数区', hint: 'PARAM 协议（只读）', accent: 'violet',
    items: [
      { id: 'ap:params', label: '参数区完整性 (PARAM_REQUEST_LIST)', default: true, run: (c, s) => testApParams(c, s) },
      { id: 'ap:keyparams', label: '关键参数核对', default: true, run: (c, s) => testApKeyParams(c, s) },
      { id: 'ap:paramrange', label: '参数值域', default: true, run: (c, s) => testApParamRange(c, s) },
      { id: 'ap:px4-storage', label: 'FRAM / EEPROM / SD 读通路', default: false,
        skip: 'ArduPilot 无 NSH shell，mtd/bsondump/df 读通路无法在 MAVLink 下判定（该项仅 PX4 适用）' },
    ],
  });

  groups.push({
    id: 'hardware', label: '硬件检测', hint: '传感器位 / 数据流', accent: 'amber',
    items: [
      { id: 'ap:sensors', label: '传感器位自检 (SYS_STATUS)', default: true, run: (c, s) => testApSensorBits(c, s) },
      { id: 'ap:rate', label: 'IMU 数据流', default: true, run: (c, s) => testApImuRate(c, s) },
      { id: 'ap:px4-hw', label: 'IO 协处理器 / 以太网 PHY', default: false,
        skip: 'ArduPilot 无 NSH shell，px4io/ifconfig 无法判定（该项仅 PX4 适用）' },
    ],
  });

  groups.push({
    id: 'can', label: 'CAN 总线', hint: '需转发 CAN 帧', accent: 'rose',
    items: [{ id: 'ap:can', label: 'CAN 帧转发状态', default: false, run: (c, s) => testApCan(c, s) }],
  });

  // 统一元数据（计划 11.2）：三级检测等级 + 前置条件（计划 10.1/10.2 口径：
  // 基础 = 身份/链路/启动/存在性/采样率；深度 = 传感器统计、参数系统、通信质量）。
  // required 显式化（终审 18.1-1）：缺省按 default===true 过渡口径固化到定义上。
  for (const g of groups) {
    for (const it of g.items) {
      it.level = AP_ITEM_LEVEL[it.id] || 'deep';
      it.preconditions = g.id === 'boot' ? [] : ['device_identified'];
      it.required = it.required ?? (it.default === true);
    }
  }

  return groups;
}

/** ArduPilot 检测项三级归属（计划 10.1/10.2）；未列出的传感器/参数项归 deep。 */
const AP_ITEM_LEVEL = {
  'ap:bootstate': 'basic', 'ap:link': 'basic', 'ap:firmware': 'basic', 'ap:still': 'basic',
  'ap:sensors': 'basic', 'ap:rate': 'basic', 'ap:px4-storage': 'basic', 'ap:px4-hw': 'basic',
};

/** 报告用的判据说明。 */
export function apJudgeSummary() {
  return `ArduPilot 判据 ${AP_JUDGE_VERSION}；${baselineSummary()}`;
}
