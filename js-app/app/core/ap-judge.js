'use strict';

/**
 * ArduPilot 判据引擎（R15）。
 *
 * 这一层只做两件事：
 *   1. **把采样窗口变成统计量**（均值/σ/中位/极值/非有限值计数）；
 *   2. **按统一的证据模型给结论**：状态 + 明细 + 证据（样本数、窗口、来源、统计量）。
 *
 * 判坏的三条硬规矩（R15 的可信性基础）：
 *   - **器件自证才判 FAIL**：读数非有限、打量程端点、整路恒定、固件自报不健康、
 *     参数区完全读不出。只有这些才判器件坏。
 *   - **数据不足不判器件**：没数据流 → SKIP 并写明"不是器件故障"；
 *     板子没放稳（运动门不过）→ SKIP 并写明"请静置复测"。
 *   - **超差但没自证 → 只提示**：零偏偏大、噪声偏大、模长偏离 → WARN，复测后再看。
 *
 * 另外：**每轴独立判定**。只看模长会漏掉单轴坏/卡死（X 轴恒 0 时 |a| 仍是 1 g）。
 */

import { PASS, FAIL, WARN, SKIP } from './sensors.js';

const AXES = ['x', 'y', 'z'];

/**
 * "读数完全不变"的判坏门槛（帧数）。
 * 窗口太短时"完全不变"可能只是分辨率内的巧合，样本够了才算数据没在更新。
 */
const CONST_MIN_FRAMES = 30;

/** σ 是否为 0（带浮点容差：同样的输入两次算出的 σ 可能差 1e-15）。 */
function isZeroStd(s) {
  return !!s && s.std !== null && Number.isFinite(s.std) && s.std < 1e-9;
}

/** 基础统计量（只统计有限值）。 */
/**
 * 计划 6.3-7：判定器出口统一补 reasonCode / reasonText——
 * 源头归一，不等汇总层兜底。码格式 AP_<判定器>_<状态>，与 detail（reasonText）
 * 及 evidence 一起构成完整可追溯结论。
 */
function withVerdictCodes(fn, tag) {
  return (...args) => {
    const v = fn(...args);
    if (!v || typeof v !== 'object' || v.reasonCode) return v;
    return { ...v, reasonCode: `AP_${tag}_${v.status}`, reasonText: v.reasonText ?? v.detail ?? '' };
  };
}

export function stats(values) {
  const a = (values || []).filter((v) => Number.isFinite(v));
  if (!a.length) return { n: 0, mean: null, std: null, min: null, max: null, median: null };
  const mean = a.reduce((s, v) => s + v, 0) / a.length;
  const std = Math.sqrt(a.reduce((s, v) => s + (v - mean) ** 2, 0) / a.length);
  const sorted = a.slice().sort((x, y) => x - y);
  const mid = sorted.length >> 1;
  return {
    n: a.length,
    mean,
    std,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    median: sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2,
  };
}

/** 三轴统计：每轴独立给出 mean/std/极值，并统计非有限值的帧数。 */
export function axisStats(records, key) {
  const per = { x: [], y: [], z: [] };
  let nonFinite = 0;
  let frames = 0;
  for (const r of records || []) {
    const v = r?.[key];
    if (!Array.isArray(v) || v.length !== 3) continue;
    frames += 1;
    let bad = false;
    for (let i = 0; i < 3; i++) {
      const x = v[i];
      if (!Number.isFinite(x)) { bad = true; continue; }
      per[AXES[i]].push(x);
    }
    if (bad) nonFinite += 1;
  }
  const out = { frames, nonFinite };
  for (const a of AXES) out[a] = stats(per[a]);
  return out;
}

/** 三轴模长的统计量。 */
export function normStats(records, key) {
  const vals = [];
  for (const r of records || []) {
    const v = r?.[key];
    if (!Array.isArray(v) || v.length !== 3) continue;
    if (!v.every((x) => Number.isFinite(x))) continue;
    vals.push(Math.sqrt(v[0] ** 2 + v[1] ** 2 + v[2] ** 2));
  }
  return stats(vals);
}

function maxOf(obj, pick) {
  let m = null;
  for (const a of AXES) {
    const v = pick(obj[a]);
    if (v === null || v === undefined || !Number.isFinite(v)) continue;
    if (m === null || v > m) m = v;
  }
  return m;
}

const dps = (rad) => (rad === null || rad === undefined || !Number.isFinite(rad) ? '—' : (rad * 180 / Math.PI).toFixed(1));

/** 统计量格式化：没有有效样本时给出明确占位，不抛异常。 */
function fmt(v, digits = 3, unit = '') {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v.toFixed(digits)}${unit}`;
}

/**
 * 运动门：这轮数据能不能用于"静止量"判定。
 *
 * 只用**能区分"板子在动"和"器件有问题"的量**：
 *   - 陀螺 σ（逐样本抖动）：采集期间有振动/转动 → 不能判；
 *   - 加计 |a| 偏离 1 g **且** |a| 同时在抖：板子被拿起/未放稳 → 不能判。
 *
 * 关键区分（这是 R15 与旧版的差别）：
 *   - |a| **稳定**地偏离 1 g（σ 小）→ 是加计标度异常，属器件自证，放行给加计项判坏；
 *   - |a| **偏离且在抖**（σ 大）→ 是板子在动，拦下不判器件。
 * 陀螺**均值**不作为拦停条件：静止零偏本来就表现为常量均值，
 * 拿它拦停等于把"零偏偏大"这一项判据永远屏蔽掉。均值只作提示，
 * 由复读确认兜底（转动的板子第二个窗口不会同样超差，会被降级为警告）。
 *
 * P0-05 修复（计划 8）：陀螺 σ 同样不能作为陀螺噪声判定的拦停条件——
 * 噪声大本身就是 σ 大，拿它当门等于"噪声越大越不判"（循环屏蔽）。
 * 信号拆分为双侧：
 *   - gyroMotion（陀螺侧抖动）→ 进合并门（加计/磁等静止类判据），绝不进陀螺噪声判定的门；
 *   - accelMotion（加计侧运动证据）→ 陀螺噪声/零偏判定的门；
 *   - ok/reasons = 双侧合并 → 静止置信、磁等合并门语义照旧。
 */
export function motionGate(records, th) {
  const g = axisStats(records, 'gyro');
  const a = axisStats(records, 'accel');
  const reasons = [];        // 合并门（静止置信 / 磁 / 气压等静止类判据）
  const gyroReasons = [];    // 陀螺侧抖动证据——作为加计判定的门；
                             // 但陀螺噪声判定的被测对象就是它，绝不能拿它当自己的门（P0-05）
  const accelReasons = [];   // 加计侧运动证据——作为陀螺噪声/零偏判定的门
  const hints = [];
  if (!g.frames) {
    const noGyro = ['窗口内没有陀螺采样，无法判断板子是否静止'];
    return {
      ok: false, reasons: noGyro, hints,
      gyroMotion: { ok: false, reasons: noGyro },
      accelMotion: { ok: false, reasons: noGyro },
      gyro: g, accel: a, maxMean: null, maxStd: null, accelNorm: null,
    };
  }
  const maxMean = maxOf(g, (s) => (s.mean === null ? null : Math.abs(s.mean)));
  const maxStd = maxOf(g, (s) => s.std);

  // 陀螺抖动：采集期间台面在振或板子被碰（只进陀螺侧信号，见文件头 P0-05 说明）
  if (maxStd !== null && maxStd > th.stillGyroStd.value) {
    const axis = AXES.find((a2) => g[a2].std === maxStd);
    gyroReasons.push(`陀螺 ${axis.toUpperCase()} 轴逐样本 σ ${dps(maxStd)} dps（门限 ${dps(th.stillGyroStd.value)} dps）`
      + '——采集期间有振动或板子被碰过');
  }

  // 加计 |a| 与 1 g 的偏离、抖动
  const norms = [];
  for (const r of records || []) {
    const v = r?.accel;
    if (Array.isArray(v) && v.length === 3 && v.every((x) => Number.isFinite(x))) {
      norms.push(Math.sqrt(v[0] ** 2 + v[1] ** 2 + v[2] ** 2));
    }
  }
  const ns = stats(norms);
  if (ns.n) {
    const dev = Math.abs(ns.median - 9.80665);
    if (dev > th.stillAccelNormTol.value) {
      if (ns.std > th.stillAccelStd.value) {
        accelReasons.push(`|a| 中位 ${ns.median.toFixed(3)} m/s² 偏离 1 g 达 ${dev.toFixed(3)} m/s²，`
          + `且逐样本 σ ${ns.std.toFixed(3)} m/s²——板子被拿起或没放稳（不是器件问题）`);
      } else {
        hints.push(`|a| 中位 ${ns.median.toFixed(3)} m/s² 偏离 1 g 达 ${dev.toFixed(3)} m/s²，`
          + '但读数是稳定的——若板子确实平放静置，这是加计标度异常，由加速度项判定');
      }
    }
    if (ns.std > th.stillAccelStd.value && !accelReasons.length) {
      hints.push(`|a| 逐样本 σ ${ns.std.toFixed(3)} m/s² 偏大（门限 ${th.stillAccelStd.value}）`
        + '——请确认板子没被碰过');
    }
  }

  // 提示：陀螺均值偏大（零偏 or 还在转），不拦停
  if (maxMean !== null && maxMean > th.stillGyroMean.value) {
    const axis = AXES.find((a2) => g[a2].mean !== null && Math.abs(g[a2].mean) === maxMean);
    hints.push(`陀螺 ${axis.toUpperCase()} 轴均值 ${dps(maxMean)} dps`
      + `（门限 ${dps(th.stillGyroMean.value)} dps）——可能是未校准零偏，也可能是板子还在转，请确认静置后再看本项结论`);
  }

  reasons.push(...gyroReasons, ...accelReasons);
  return {
    ok: reasons.length === 0,
    reasons,
    gyroMotion: { ok: gyroReasons.length === 0, reasons: gyroReasons },
    accelMotion: { ok: accelReasons.length === 0, reasons: accelReasons },
    hints,
    gyro: g,
    accel: a,
    maxMean,
    maxStd,
    accelNorm: ns.n ? ns : null,
  };
}

function evidenceOf(parts) {
  return parts;
}

/**
 * 陀螺判定：每轴独立。
 */
function judgeGyroImpl(records, th, src = '') {
  const st = axisStats(records, 'gyro');
  const srcTxt = src ? `，来源 ${src}` : '';
  if (!st.frames) {
    return {
      status: SKIP,
      detail: '未收到 RAW_IMU/SCALED_IMU/HIGHRES_IMU 的陀螺数据——ArduPilot 未上报该数据流'
        + '（不是器件故障，无法据此判坏）',
      evidence: evidenceOf({ frames: 0 }),
    };
  }
  const perAxis = AXES.map((a) => `${a.toUpperCase()} 均值 ${dps(st[a].mean)} dps / σ ${dps(st[a].std)} dps`).join('，');
  const statTxt = `${st.frames} 帧${srcTxt}；${perAxis}`;
  if (st.nonFinite > 0) {
    return {
      status: FAIL,
      detail: `陀螺读数非有限值（nan/inf）${st.nonFinite}/${st.frames} 帧——驱动输出无效，判该路器件异常（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, nonFinite: st.nonFinite }),
    };
  }
  const maxAbs = maxOf(st, (s) => (s.max === null ? null : Math.max(Math.abs(s.min), Math.abs(s.max))));
  if (maxAbs !== null && maxAbs >= th.gyroRail.value) {
    return {
      status: FAIL,
      detail: `陀螺读数贴近协议量程端点（|ω|max ${dps(maxAbs)} dps，端点 ±${dps(th.gyroRail.value)} dps）`
        + '——raw 打到 i16 mrad/s 上限，属器件自证，判该路异常（' + statTxt + '）',
      evidence: evidenceOf({ frames: st.frames, maxAbs }),
    };
  }
  const allZero = AXES.every((a) => st[a].n > 0 && isZeroStd(st[a]) && st[a].mean === 0);
  if (allZero) {
    if (st.frames >= CONST_MIN_FRAMES) {
      return {
        status: FAIL,
        detail: `陀螺三轴在 ${st.frames} 帧里恒为 0（无任何输出）——驱动未取到器件数据或器件无响应，`
          + `判该路异常（${statTxt}）`,
        evidence: evidenceOf({ frames: st.frames, constMinFrames: CONST_MIN_FRAMES }),
      };
    }
    return {
      status: WARN,
      detail: `陀螺三轴在 ${st.frames} 帧里恒为 0——样本只有 ${st.frames} 帧（判坏需 ≥${CONST_MIN_FRAMES} 帧），`
        + '可能是分辨率内恰好没抖动，也可能是数据没在更新，请延长采集复测（' + statTxt + '）',
      evidence: evidenceOf({ frames: st.frames, constMinFrames: CONST_MIN_FRAMES }),
    };
  }
  const maxBias = maxOf(st, (s) => (s.mean === null ? null : Math.abs(s.mean)));
  const maxStd = maxOf(st, (s) => s.std);
  if (maxBias !== null && maxBias >= th.gyroBiasFail.value) {
    return {
      status: FAIL,
      detail: `静止零偏超差：最大单轴 |均值| ${dps(maxBias)} dps ≥ 判坏线 ${dps(th.gyroBiasFail.value)} dps`
        + `——${th.gyroBiasFail.source}（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, maxBias, maxStd }),
    };
  }
  if (maxBias !== null && maxBias >= th.gyroBiasSuspect.value) {
    return {
      status: WARN,
      detail: `静止零偏偏大（可疑，不判坏）：最大单轴 |均值| ${dps(maxBias)} dps ≥ 可疑线 ${dps(th.gyroBiasSuspect.value)} dps，`
        + `未超判坏线 ${dps(th.gyroBiasFail.value)} dps——${th.gyroBiasSuspect.source}（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, maxBias, maxStd }),
    };
  }
  if (maxStd !== null && maxStd >= th.gyroNoiseFail.value) {
    return {
      status: FAIL,
      detail: `静止随机噪声异常：最大单轴 σ ${dps(maxStd)} dps ≥ ${dps(th.gyroNoiseFail.value)} dps`
        + `——${th.gyroNoiseFail.source}（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, maxBias, maxStd }),
    };
  }
  if (maxStd !== null && maxStd >= th.gyroNoiseSuspect.value) {
    return {
      status: WARN,
      detail: `静止噪声偏大（可疑，不判坏）：最大单轴 σ ${dps(maxStd)} dps ≥ ${dps(th.gyroNoiseSuspect.value)} dps`
        + `——${th.gyroNoiseSuspect.source}；请确认台面是否振动后复测（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, maxBias, maxStd }),
    };
  }
  return {
    status: PASS,
    detail: `静止零偏与噪声均在未校准可接受范围内：最大单轴 |均值| ${dps(maxBias)} dps（判坏线 ${dps(th.gyroBiasFail.value)}），`
      + `最大单轴 σ ${dps(maxStd)} dps（${statTxt}）`,
    evidence: evidenceOf({ frames: st.frames, maxBias, maxStd }),
  };
}

/**
 * 加速度计判定：每轴独立 + 模长。
 */
function judgeAccelImpl(records, th, src = '') {
  const st = axisStats(records, 'accel');
  const norms = normStats(records, 'accel');
  const srcTxt = src ? `，来源 ${src}` : '';
  if (!st.frames) {
    return {
      status: SKIP,
      detail: '未收到 RAW_IMU/SCALED_IMU/HIGHRES_IMU 的加速度数据——ArduPilot 未上报该数据流'
        + '（不是器件故障，无法据此判坏）',
      evidence: evidenceOf({ frames: 0 }),
    };
  }
  const perAxis = AXES.map((a) => `${a.toUpperCase()} ${fmt(st[a].mean, 3)} / σ ${fmt(st[a].std, 3)}`).join('，');
  const statTxt = `${st.frames} 帧${srcTxt}；${perAxis}；|a| 中位 ${fmt(norms.median, 3)} m/s²`;
  if (st.nonFinite > 0) {
    return {
      status: FAIL,
      detail: `加速度读数非有限值（nan/inf）${st.nonFinite}/${st.frames} 帧——驱动输出无效，判该路器件异常（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, nonFinite: st.nonFinite }),
    };
  }
  const maxAbs = maxOf(st, (s) => (s.max === null ? null : Math.max(Math.abs(s.min), Math.abs(s.max))));
  if (maxAbs !== null && maxAbs >= th.accelRail.value) {
    return {
      status: FAIL,
      detail: `加速度读数贴近量程端点（|a_axis|max ${maxAbs.toFixed(2)} m/s²，端点 ±${th.accelRail.value.toFixed(2)}）`
        + `——raw 打端点，属器件自证，判该路异常（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, maxAbs }),
    };
  }
  const allConst = AXES.every((a) => st[a].n > 0 && isZeroStd(st[a]));
  if (allConst) {
    if (st.frames >= CONST_MIN_FRAMES) {
      return {
        status: FAIL,
        detail: `加速度三轴在 ${st.frames} 帧里完全恒定（σ=0）——数据未随时间更新，判该路器件/驱动异常（${statTxt}）`,
        evidence: evidenceOf({ frames: st.frames, constMinFrames: CONST_MIN_FRAMES }),
      };
    }
    return {
      status: WARN,
      detail: `加速度三轴在 ${st.frames} 帧里完全恒定（σ=0）——样本只有 ${st.frames} 帧（判坏需 ≥${CONST_MIN_FRAMES} 帧），`
        + '可能是分辨率内巧合，请延长采集复测（' + statTxt + '）',
      evidence: evidenceOf({ frames: st.frames, constMinFrames: CONST_MIN_FRAMES }),
    };
  }
  // 静止时任一轴的重力分量不可能超过 1 g
  const axisMax = maxOf(st, (s) => (s.mean === null ? null : Math.abs(s.mean)));
  if (axisMax !== null && axisMax > th.accelAxisMax.value) {
    const axis = AXES.find((a) => st[a].mean !== null && Math.abs(st[a].mean) === axisMax);
    return {
      status: FAIL,
      detail: `${axis.toUpperCase()} 轴平均读数 ${axisMax.toFixed(3)} m/s² 超过 1 g（${th.accelAxisMax.value.toFixed(3)}）`
        + `——${th.accelAxisMax.source}，判该轴读数异常（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, axisMax }),
    };
  }
  const dev = Math.abs(norms.median - 9.80665);
  const devMg = (dev / 9.80665 * 1000).toFixed(0);
  const normStd = norms.std === null ? 0 : norms.std;
  if (dev > th.accelFailTol.value) {
    // 偏离大但读数在抖 → 更像板子在动/被拿起，不判器件
    if (normStd > th.stillAccelStd.value) {
      return {
        status: WARN,
        detail: `静置模长离群且读数在抖：|a| 中位 ${norms.median.toFixed(3)} m/s²（偏离 ${dev.toFixed(3)} m/s² / ${devMg} mg），`
          + `逐样本 σ ${normStd.toFixed(3)} m/s²——读数不稳定，更可能是板子被移动或采样不稳，`
          + '不判器件，请把板子静置在台面上复测（' + statTxt + '）',
        evidence: evidenceOf({ frames: st.frames, dev, normMedian: norms.median, normStd }),
      };
    }
    return {
      status: FAIL,
      detail: `静置模长超差：|a| 中位 ${norms.median.toFixed(3)} m/s²，偏离 1 g 达 ${dev.toFixed(3)} m/s²（${devMg} mg）`
        + `> 判坏线 ${th.accelFailTol.value.toFixed(1)}，且读数稳定（σ ${normStd.toFixed(3)} m/s²）`
        + `——${th.accelFailTol.source}（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, dev, normMedian: norms.median, normStd }),
    };
  }
  const maxStd = maxOf(st, (s) => s.std);
  if (maxStd !== null && maxStd >= th.accelNoiseFail.value) {
    return {
      status: FAIL,
      detail: `静止随机噪声异常：最大单轴 σ ${maxStd.toFixed(3)} m/s² ≥ ${th.accelNoiseFail.value.toFixed(1)}`
        + `——${th.accelNoiseFail.source}（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, maxStd }),
    };
  }
  if (dev > th.accelSuspectTol.value) {
    return {
      status: WARN,
      detail: `静置模长离群（可疑，不判坏）：|a| 中位 ${norms.median.toFixed(3)} m/s²，偏离 ${dev.toFixed(3)} m/s²（${devMg} mg），`
        + `未超判坏线 ${th.accelFailTol.value.toFixed(1)}，已超可疑线 ${th.accelSuspectTol.value.toFixed(1)}`
        + `——${th.accelSuspectTol.source}（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, dev, normMedian: norms.median }),
    };
  }
  if (maxStd !== null && maxStd >= th.accelNoiseSuspect.value) {
    return {
      status: WARN,
      detail: `静止噪声偏大（可疑，不判坏）：最大单轴 σ ${maxStd.toFixed(3)} m/s² ≥ ${th.accelNoiseSuspect.value.toFixed(1)}`
        + `——${th.accelNoiseSuspect.source}；请确认台面是否振动后复测（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, maxStd }),
    };
  }
  return {
    status: PASS,
    detail: `静置模长在未校准可接受范围内：|a| 中位 ${norms.median.toFixed(3)} m/s²（偏离 1 g ${dev.toFixed(3)} m/s² / ${devMg} mg），`
      + `最大单轴 σ ${maxStd.toFixed(3)} m/s²（${statTxt}）`,
    evidence: evidenceOf({ frames: st.frames, dev, normMedian: norms.median, maxStd }),
  };
}

/**
 * 磁力计判定：每轴独立 + 模长。
 */
function judgeMagImpl(records, th, src = '') {
  const st = axisStats(records, 'mag');
  const norms = normStats(records, 'mag');
  const srcTxt = src ? `，来源 ${src}` : '';
  if (!st.frames) {
    return {
      status: SKIP,
      detail: '未收到 RAW_IMU/SCALED_IMU/HIGHRES_IMU 的磁力计数据——ArduPilot 未上报该数据流'
        + '（MAVLink 没有独立磁力计消息，磁数据只能从 IMU 消息的 xmag/ymag/zmag 取）',
      evidence: evidenceOf({ frames: 0 }),
    };
  }
  const perAxis = AXES.map((a) => `${a.toUpperCase()} ${fmt(st[a].mean, 4)} / σ ${fmt(st[a].std, 4)}`).join('，');
  const statTxt = `${st.frames} 帧${srcTxt}；${perAxis}；|m| 中位 ${fmt(norms.median, 4)} Ga`;
  if (st.nonFinite > 0) {
    return {
      status: FAIL,
      detail: `磁力计读数非有限值（nan/inf）${st.nonFinite}/${st.frames} 帧——驱动输出无效，判该路器件异常（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, nonFinite: st.nonFinite }),
    };
  }
  const maxAbs = maxOf(st, (s) => (s.max === null ? null : Math.max(Math.abs(s.min), Math.abs(s.max))));
  if (maxAbs !== null && maxAbs >= th.magRail.value) {
    return {
      status: FAIL,
      detail: `磁力计读数贴近量程端点（|m_axis|max ${maxAbs.toFixed(3)} Ga，端点 ±${th.magRail.value.toFixed(2)} Ga）`
        + `——${th.magRail.source}，判该路器件异常（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, maxAbs }),
    };
  }
  const allConst = AXES.every((a) => st[a].n > 0 && isZeroStd(st[a]));
  if (allConst) {
    if (st.frames >= CONST_MIN_FRAMES) {
      return {
        status: FAIL,
        detail: `磁力计三轴在 ${st.frames} 帧里完全恒定（σ=0）——数据未随时间更新，判该路器件/驱动异常（${statTxt}）`,
        evidence: evidenceOf({ frames: st.frames, constMinFrames: CONST_MIN_FRAMES }),
      };
    }
    return {
      status: WARN,
      detail: `磁力计三轴在 ${st.frames} 帧里完全恒定（σ=0）——样本只有 ${st.frames} 帧（判坏需 ≥${CONST_MIN_FRAMES} 帧），`
        + '请延长采集复测（' + statTxt + '）',
      evidence: evidenceOf({ frames: st.frames, constMinFrames: CONST_MIN_FRAMES }),
    };
  }
  if (norms.median < th.magCollapseMin.value) {
    return {
      status: FAIL,
      detail: `磁力计读数塌陷：|m| 中位 ${norms.median.toFixed(4)} Ga < ${th.magCollapseMin.value} Ga`
        + `——${th.magCollapseMin.source}（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, normMedian: norms.median }),
    };
  }
  const maxStd = maxOf(st, (s) => s.std);
  if (maxStd !== null && maxStd >= th.magNoiseFail.value) {
    return {
      status: FAIL,
      detail: `磁力计静止噪声异常：最大单轴 σ ${maxStd.toFixed(4)} Ga ≥ ${th.magNoiseFail.value}`
        + `——${th.magNoiseFail.source}（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, maxStd }),
    };
  }
  if (norms.median < th.magMin.value || norms.median > th.magMax.value) {
    return {
      status: PASS,
      detail: `raw 模长 |m| ${norms.median.toFixed(4)} Ga 在未校准宽区间 ${th.magMin.value}~${th.magMax.value} Ga 之外，`
        + `但器件证据正常（数据在更新、读数有限、未打端点）——raw 未扣硬磁偏置，|m| 随摆放朝向与周边磁源变化，`
        + `这是场/姿态的证据、不是芯片证据，本项不判器件；需要罗盘精度请做 6 面场校准后再测（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, normMedian: norms.median }),
    };
  }
  if (maxStd !== null && maxStd >= th.magNoiseSuspect.value) {
    return {
      status: WARN,
      detail: `磁力计静止噪声偏大（可疑，不判坏）：最大单轴 σ ${maxStd.toFixed(4)} Ga ≥ ${th.magNoiseSuspect.value}`
        + `——${th.magNoiseSuspect.source}（${statTxt}）`,
      evidence: evidenceOf({ frames: st.frames, maxStd }),
    };
  }
  return {
    status: PASS,
    detail: `模长在未校准宽区间内：|m| 中位 ${norms.median.toFixed(4)} Ga（${th.magMin.value}~${th.magMax.value} Ga），`
      + `最大单轴 σ ${maxStd.toFixed(4)} Ga（${statTxt}）`,
    evidence: evidenceOf({ frames: st.frames, normMedian: norms.median, maxStd }),
  };
}

/**
 * 气压判定：范围 + 噪声 + 是否在更新。
 */
function judgeBaroImpl(records, th, src = '') {
  const vals = [];
  let bad = 0;
  for (const r of records || []) {
    if (!Number.isFinite(r?.press)) { if (r?.press !== null && r?.press !== undefined) bad += 1; continue; }
    vals.push(r.press);
  }
  const st = stats(vals);
  const srcTxt = src ? `，来源 ${src}` : '';
  if (!st.n) {
    return {
      status: SKIP,
      detail: '未收到 SCALED_PRESSURE/HIGHRES_IMU 的气压数据——ArduPilot 未上报该数据流'
        + '（不是器件故障，无法据此判坏）',
      evidence: evidenceOf({ frames: 0 }),
    };
  }
  const statTxt = `${st.n} 帧${srcTxt}；中位 ${(st.median / 100).toFixed(2)} hPa（${st.median.toFixed(1)} Pa），`
    + `范围 ${(st.min / 100).toFixed(2)}~${(st.max / 100).toFixed(2)} hPa，σ ${st.std.toFixed(2)} Pa`;
  if (bad > 0) {
    return {
      status: FAIL,
      detail: `气压读数含非有限值 ${bad} 帧——驱动输出无效，判该路器件异常（${statTxt}）`,
      evidence: evidenceOf({ frames: st.n, bad }),
    };
  }
  if (st.std === 0) {
    return {
      status: FAIL,
      detail: `气压在 ${st.n} 帧里完全恒定（σ=0）——数据未随时间更新，判该路器件/驱动异常（${statTxt}）`,
      evidence: evidenceOf({ frames: st.n }),
    };
  }
  if (st.median < th.baroMin.value || st.median > th.baroMax.value) {
    return {
      status: FAIL,
      detail: `气压 ${st.median.toFixed(1)} Pa（${(st.median / 100).toFixed(2)} hPa）超出量程 `
        + `${th.baroMin.value}~${th.baroMax.value} Pa——量程外不是校准能解释的，判该路器件或总线异常（${statTxt}）`,
      evidence: evidenceOf({ frames: st.n, median: st.median }),
    };
  }
  if (st.std >= th.baroNoiseFail.value) {
    return {
      status: FAIL,
      detail: `气压静止噪声异常：σ ${st.std.toFixed(2)} Pa ≥ ${th.baroNoiseFail.value} Pa`
        + `——${th.baroNoiseFail.source}（${statTxt}）`,
      evidence: evidenceOf({ frames: st.n, std: st.std }),
    };
  }
  if (st.std >= th.baroNoiseSuspect.value) {
    return {
      status: WARN,
      detail: `气压静止噪声偏大（可疑，不判坏）：σ ${st.std.toFixed(2)} Pa ≥ ${th.baroNoiseSuspect.value} Pa`
        + `——${th.baroNoiseSuspect.source}（${statTxt}）`,
      evidence: evidenceOf({ frames: st.n, std: st.std }),
    };
  }
  return {
    status: PASS,
    detail: `气压在合理区间：${statTxt}（判坏区间 ${th.baroMin.value}~${th.baroMax.value} Pa）`,
    evidence: evidenceOf({ frames: st.n, median: st.median, std: st.std }),
  };
}

/**
 * 温度判定：IMU 温度与气压计温度**分源**判定，不混算中位。
 */
function judgeTempImpl(records, th) {
  const imuValues = records.filter((r) => r?.tempSrc === 'imu' && r.temp !== null && r.temp !== undefined).map((r) => r.temp);
  const baroValues = records.filter((r) => r?.tempSrc === 'baro' && r.temp !== null && r.temp !== undefined).map((r) => r.temp);
  const imuInvalid = imuValues.filter((v) => !Number.isFinite(v)).length;
  const baroInvalid = baroValues.filter((v) => !Number.isFinite(v)).length;
  const imu = stats(imuValues);
  const baro = stats(baroValues);
  const parts = [];
  const bad = [];
  if (imuInvalid) bad.push(`IMU 温度含非有限值 ${imuInvalid}/${imuValues.length} 帧（nan/inf）`);
  if (baroInvalid) bad.push(`气压计温度含非有限值 ${baroInvalid}/${baroValues.length} 帧（nan/inf）`);
  if (imu.n) {
    parts.push(`IMU 温度 ${imu.mean.toFixed(1)}℃（${imu.min.toFixed(1)}~${imu.max.toFixed(1)}℃，${imu.n} 帧）`);
    if (imu.mean < th.tempMin.value || imu.mean > th.tempMax.value) bad.push(`IMU 温度 ${imu.mean.toFixed(1)}℃ 超出 ${th.tempMin.value}~${th.tempMax.value}℃`);
  }
  if (baro.n) {
    parts.push(`气压计温度 ${baro.mean.toFixed(1)}℃（${baro.min.toFixed(1)}~${baro.max.toFixed(1)}℃，${baro.n} 帧）`);
    if (baro.mean < th.tempMin.value || baro.mean > th.tempMax.value) bad.push(`气压计温度 ${baro.mean.toFixed(1)}℃ 超出 ${th.tempMin.value}~${th.tempMax.value}℃`);
  }
  if (bad.length) {
    return {
      status: FAIL,
      detail: `${bad.join('；')}——${th.tempMin.source}，判该路器件异常（${parts.join('；')}）`,
      evidence: evidenceOf({ imuFrames: imu.n, baroFrames: baro.n, imuInvalid, baroInvalid }),
    };
  }
  if (!parts.length) {
    return {
      status: SKIP,
      detail: '未收到温度通道数据（RAW_IMU/SCALED_IMU/HIGHRES_IMU/SCALED_PRESSURE 的 temperature 字段均未上报）'
        + '——无法据此判器件',
      evidence: evidenceOf({ imuFrames: 0, baroFrames: 0 }),
    };
  }
  return {
    status: PASS,
    detail: `温度通道在器件输出范围内：${parts.join('；')}（范围 ${th.tempMin.value}~${th.tempMax.value}℃）`,
    evidence: evidenceOf({ imuFrames: imu.n, baroFrames: baro.n }),
  };
}

// 计划 6.3-7：五个判定器的对外出口统一带 reasonCode/reasonText（见 withVerdictCodes）。
export const judgeGyro = withVerdictCodes(judgeGyroImpl, 'GYRO');
export const judgeAccel = withVerdictCodes(judgeAccelImpl, 'ACCEL');
export const judgeMag = withVerdictCodes(judgeMagImpl, 'MAG');
export const judgeBaro = withVerdictCodes(judgeBaroImpl, 'BARO');
export const judgeTemp = withVerdictCodes(judgeTempImpl, 'TEMP');
