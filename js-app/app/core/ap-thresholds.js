'use strict';

/**
 * R15 判据阈值（ArduPilot 路线）。
 *
 * 设计原则（R15 相对旧版的改动）：
 *   1. **每条阈值都要能说出出处**——basis 标来源类别，source 写清推导依据，
 *      界面与报告都会带出来，操作员可以据此反驳结论。
 *   2. **判坏线只收不放**——良品基线（ap-baseline.js）只能把可疑线与噪声线收紧，
 *      绝不放松 FAIL 线，避免统计口径把坏件放过去。
 *   3. **数值沿用 R14 基线**——与 PX4 路线（core/sensors.js）保持同一套规格口径，
 *      两条固件路线对同一颗器件给出一致的结论。
 *
 * basis 含义：
 *   spec      —— 器件 datasheet / 行业规格推导的硬判据
 *   protocol  —— MAVLink 线序与量程决定的物理上限（不是器件规格）
 *   physics   —— 物理关系推出的上限（如静止时单轴重力分量不可能超过 1 g）
 *   empirical —— 工程经验值（噪声一类，规格书不给出的量）
 *   spec+base —— 规格值再叠加实测良品基线收紧
 */

import { AP_BASELINE, baselineAvailable, baselineSummary } from './ap-baseline.js';

export const AP_JUDGE_VERSION = 'R17';

export const TH = Object.freeze({
  // ---- 静止门（所有静止类判据的前置条件）----
  stillGyroMean: {
    v: 0.02, unit: 'rad/s', basis: 'empirical',
    source: '静止门：桌面静置时 MEMS 陀螺残余应 <1.2 dps；超过说明板子被碰过/台面在振，不能拿这轮数据判器件',
  },
  stillGyroStd: {
    v: 0.02, unit: 'rad/s', basis: 'empirical',
    source: '静止门：静止时陀螺逐样本 σ 应 <1.2 dps；超过说明采集期间有振动',
  },
  stillAccelNormTol: {
    v: 0.6, unit: 'm/s²', basis: 'spec',
    source: '静止门：|a| 应在 9.81±0.6 m/s² 内（未校准加速度计灵敏度误差 ±1%≈0.1 m/s²，余量 6 倍）',
  },
  stillAccelStd: {
    v: 0.25, unit: 'm/s²', basis: 'empirical',
    source: '静止门：静置 |a| 的 σ 应 <0.25 m/s²；超过说明板子没放稳',
  },

  // ---- 陀螺（每轴独立判定）----
  gyroBiasSuspect: {
    v: 0.05, unit: 'rad/s', basis: 'spec',
    source: '零偏可疑线 0.05 rad/s≈2.9 dps：未校准陀螺典型零偏就有几 dps，超线只提示复测，不判器件',
  },
  gyroBiasFail: {
    v: 0.175, unit: 'rad/s', basis: 'spec',
    source: '零偏判坏线 0.175 rad/s=10 dps：在规格内的料零偏上限约 ±10 dps，超出即超出器件规格',
  },
  gyroNoiseSuspect: {
    v: 0.05, unit: 'rad/s', basis: 'empirical',
    source: '静止噪声可疑线：单轴 σ 超 2.9 dps 属噪声偏大（未校准 + 台面），只提示复测',
  },
  gyroNoiseFail: {
    v: 0.15, unit: 'rad/s', basis: 'empirical',
    source: '静止噪声判坏线：单轴 σ 超 8.6 dps 属异常噪声（器件自证级），与零偏超差同源判坏',
  },
  gyroRail: {
    v: 30.0, unit: 'rad/s', basis: 'protocol',
    source: 'MAVLink RAW_IMU/SCALED_IMU 陀螺是 i16 mrad/s，协议上限 ±32.767 rad/s；贴近端点说明 raw 打端点（器件自证）',
  },

  // ---- 加速度计（每轴独立判定）----
  accelFailTol: {
    v: 1.0, unit: 'm/s²', basis: 'spec',
    source: '模长判坏容差 1.0 m/s²：未校准加速度计灵敏度误差 ±1%≈0.1 m/s²，取 10 倍余量；模长与摆放姿态无关',
  },
  accelSuspectTol: {
    v: 0.5, unit: 'm/s²', basis: 'spec',
    source: '模长可疑容差 0.5 m/s²：未校准好料实测偏离 ≤0.09 m/s²，本线偏保守，只提示复测',
  },
  accelAxisMax: {
    v: 9.80665 + 0.6, unit: 'm/s²', basis: 'physics',
    source: '静止时任一轴的重力分量不可能超过 1 g（9.80665 m/s²），留 0.6 余量；超过即该轴读数异常',
  },
  accelNoiseSuspect: {
    v: 0.3, unit: 'm/s²', basis: 'empirical',
    source: '静止噪声可疑线：单轴 σ 超 0.3 m/s² 属噪声偏大，只提示复测',
  },
  accelNoiseFail: {
    v: 1.0, unit: 'm/s²', basis: 'empirical',
    source: '静止噪声判坏线：单轴 σ 超 1.0 m/s² 属异常噪声（器件自证级）',
  },
  accelRail: {
    v: 16.0 * 9.80665 * 0.99, unit: 'm/s²', basis: 'spec',
    source: '加速度计量程 ±16 g（BMM/ICM 系列典型 ±16 g），贴近端点即 raw 打端点（器件自证）',
  },

  // ---- 磁力计 ----
  magMin: {
    v: 0.10, unit: 'Ga', basis: 'physics',
    source: '地磁 0.25~0.65 G（未扣硬磁偏置时 0.07~0.65 G），低于 0.10 G 属异常但只提示复测',
  },
  magMax: {
    v: 1.50, unit: 'Ga', basis: 'physics',
    source: '同上，raw 模长高于 1.50 G 属异常但只提示复测',
  },
  magCollapseMin: {
    v: 0.02, unit: 'Ga', basis: 'physics',
    source: '模长塌陷线 0.02 G（2 μT）：地磁在任何朝向下都不会只剩这么点，判该路器件/数据通路异常',
  },
  magRail: {
    v: 13.0 * 0.99, unit: 'Ga', basis: 'spec',
    source: 'BMM150 固定量程 ±1300 μT（±13 G），贴近端点即 raw 打端点（器件自证）',
  },
  magNoiseSuspect: {
    v: 0.05, unit: 'Ga', basis: 'empirical',
    source: '静止噪声可疑线：单轴 σ 超 0.05 G 属噪声偏大',
  },
  magNoiseFail: {
    v: 0.2, unit: 'Ga', basis: 'empirical',
    source: '静止噪声判坏线：单轴 σ 超 0.2 G 属异常噪声（器件自证级）',
  },

  // ---- 气压计 ----
  baroMin: { v: 30000.0, unit: 'Pa', basis: 'physics', source: '气压量程下限 300 hPa：超出量程不是校准能解释的' },
  baroMax: { v: 120000.0, unit: 'Pa', basis: 'physics', source: '气压量程上限 1200 hPa：超出量程不是校准能解释的' },
  baroNoiseSuspect: {
    v: 30.0, unit: 'Pa', basis: 'empirical',
    source: '静止噪声可疑线：BMP388 类器件静态 σ 约 1~5 Pa，超 30 Pa 属噪声偏大',
  },
  baroNoiseFail: {
    v: 100.0, unit: 'Pa', basis: 'empirical',
    source: '静止噪声判坏线：静态 σ 超 100 Pa 属异常噪声（器件自证级）',
  },
  baroPeerMaxDiff: {
    v: 500.0, unit: 'Pa', basis: 'spec',
    source: '同板两路气压差容差 500 Pa：同一块板同一气腔，两路读数差超过此值只可能是其中一路器件/管路'
      + '（R14 判据，PX4 路线同口径）；多路互差属板级/气流问题，不判器件',
  },

  // ---- 温度（IMU 与气压计分源判定，不混算）----
  tempMin: { v: -40.0, unit: '℃', basis: 'spec', source: '芯片温度通道输出范围 -40~85 ℃，超出即器件自证' },
  tempMax: { v: 85.0, unit: '℃', basis: 'spec', source: '芯片温度通道输出范围 -40~85 ℃，超出即器件自证' },

  // ---- 电池 ----
  cellMin: { v: 2.0, unit: 'V', basis: 'spec', source: '单体最低电压 2.0 V：低于此值单体已放电到极限或采样异常' },
  cellMax: { v: 4.5, unit: 'V', basis: 'spec', source: '单体最高电压 4.5 V：超过即采样异常（Li-ion/LiPo 满电 ≤4.35 V）' },
  packMin: { v: 6.0, unit: 'V', basis: 'spec', source: '整包电压下限 6.0 V（2S 起），低于此判电源模块未接或采样异常' },
  packMax: { v: 60.0, unit: 'V', basis: 'spec', source: '整包电压上限 60 V，超出即采样异常' },
  battCrossTol: {
    v: 0.5, unit: 'V', basis: 'empirical',
    source: '两路电压交叉一致性容差 0.5 V：BATTERY_STATUS 单体求和与 SYS_STATUS 总压差超过此值提示采样异常',
  },

  // ---- GPS ----
  gpsMaxAge: { v: 3.0, unit: 's', basis: 'empirical', source: 'GPS 数据新鲜度：超过 3 s 未更新判该路未在更新' },
  gpsMinSats: { v: 4, unit: '颗', basis: 'empirical', source: '定位后的最少可见星数 4 颗：少于则判信号环境问题，不判模块' },

  // ---- 数据流 ----
  imuRateMin: {
    v: 1.0, unit: 'Hz', basis: 'empirical',
    source: 'IMU 数据流最低有效速率 1 Hz：低于此说明流基本没在发（链路或固件配置问题，不是器件自证）',
  },
  imuRateRatio: {
    v: 0.5, unit: '', basis: 'empirical',
    source: '实测速率低于请求速率的 50% 判数据流掉速（链路或固件限流，不是器件判据）',
  },
});

/**
 * 解析实际生效的阈值：基线存在时按"只收紧"规则覆盖可疑线与噪声线。
 * 返回 { key → {value, unit, basis, source} }。
 */
export function resolveThresholds(baseline = AP_BASELINE) {
  const out = {};
  for (const [key, spec] of Object.entries(TH)) {
    out[key] = { value: spec.v, unit: spec.unit, basis: spec.basis, source: spec.source };
  }
  if (!baselineAvailable(baseline)) return out;

  const tighten = (key, candidate, why) => {
    const cur = out[key];
    if (!cur || !Number.isFinite(candidate)) return;
    if (candidate < cur.value) {
      out[key] = {
        value: candidate, unit: cur.unit, basis: 'spec+base',
        source: `${cur.source}；${why} → 收紧为 ${candidate}`,
      };
    } else {
      out[key] = {
        value: cur.value, unit: cur.unit, basis: 'spec+base',
        source: `${cur.source}；${why} 未更严，沿用规格值`,
      };
    }
  };

  const stat = (k) => {
    const s = baseline?.[k];
    if (!s) return null;
    const mean = Number(s.mean); const std = Number(s.std);
    if (!Number.isFinite(mean) || !Number.isFinite(std)) return null;
    return { mean, std, n: s.n };
  };

  const gb = stat('gyroBias');
  if (gb) tighten('gyroBiasSuspect', gb.mean + 2 * gb.std, `良品零偏基线 ${gb.mean.toFixed(4)}±${gb.std.toFixed(4)}（n=${gb.n ?? '?'}）+2σ`);

  const gn = stat('gyroNoise');
  if (gn) {
    tighten('gyroNoiseSuspect', gn.mean + 2 * gn.std, `良品陀螺噪声基线 ${gn.mean.toFixed(4)}±${gn.std.toFixed(4)}（n=${gn.n ?? '?'}）+2σ`);
    tighten('gyroNoiseFail', gn.mean + 4 * gn.std, `良品陀螺噪声基线 +4σ`);
  }

  const an = stat('accelNorm');
  if (an) tighten('accelSuspectTol', Math.abs(an.mean - 9.80665) + 3 * an.std, `良品 |a| 基线 ${an.mean.toFixed(3)}±${an.std.toFixed(3)}（n=${an.n ?? '?'}）+3σ`);

  const agn = stat('accelNoise');
  if (agn) {
    tighten('accelNoiseSuspect', agn.mean + 2 * agn.std, `良品加计噪声基线 +2σ`);
    tighten('accelNoiseFail', agn.mean + 4 * agn.std, `良品加计噪声基线 +4σ`);
  }

  const mn = stat('magNoise');
  if (mn) {
    tighten('magNoiseSuspect', mn.mean + 2 * mn.std, `良品磁噪声基线 +2σ`);
    tighten('magNoiseFail', mn.mean + 4 * mn.std, `良品磁噪声基线 +4σ`);
  }

  const bn = stat('baroNoise');
  if (bn) {
    tighten('baroNoiseSuspect', bn.mean + 2 * bn.std, `良品气压噪声基线 +2σ`);
    tighten('baroNoiseFail', bn.mean + 4 * bn.std, `良品气压噪声基线 +4σ`);
  }

  return out;
}

/** 阈值表的可读摘要（写进报告，让判据可复核）。 */
export function thresholdSummary(th = resolveThresholds()) {
  return Object.entries(th)
    .map(([k, t]) => `${k}=${t.value}${t.unit ? ` ${t.unit}` : ''}（${t.basis}）`)
    .join('；');
}

// ---------------------------------------------------------------------------
// 计划 6.4：统一阈值结构（metric/unit/warning/failure/sampleRequirements/
// conditions/source/validationStatus/profileVersion），与报告和检测矩阵共用。
// ---------------------------------------------------------------------------

/** 成对阈值：可疑线 → warning，判坏线 → failure。 */
export const THRESHOLD_PAIRS = Object.freeze({
  gyroBias: ['gyroBiasSuspect', 'gyroBiasFail'],
  gyroNoise: ['gyroNoiseSuspect', 'gyroNoiseFail'],
  accel: ['accelSuspectTol', 'accelFailTol'],
  accelNoise: ['accelNoiseSuspect', 'accelNoiseFail'],
  magNoise: ['magNoiseSuspect', 'magNoiseFail'],
  baroNoise: ['baroNoiseSuspect', 'baroNoiseFail'],
});

/** 低于阈值才算越界的方向键（其余默认高于阈值越界）。 */
const LOWER_BOUND_KEYS = new Set([
  'magMin', 'magCollapseMin', 'baroMin', 'tempMin', 'cellMin', 'packMin',
  'gpsMinSats', 'imuRateMin', 'imuRateRatio',
]);

/** 前置条件类（静止门）：不作为数值判线参与 PASS/FAIL。 */
const CONDITION_KEYS = new Set(['stillGyroMean', 'stillGyroStd', 'stillAccelNormTol', 'stillAccelStd']);

/** 明示"只提示复测/不判器件"的单线键 → warning 角色；其余单线键默认 failure 角色。 */
const WARNING_ONLY_KEYS = new Set(['magMin', 'magMax', 'gpsMinSats', 'imuRateMin', 'imuRateRatio', 'battCrossTol']);

function lineOf(key, th) {
  const t = th[key];
  if (!t) return null;
  return {
    key,
    operator: LOWER_BOUND_KEYS.has(key) ? '<' : '>',
    value: t.value,
    unit: t.unit,
    basis: t.basis,
    source: t.source,
  };
}

/**
 * 取统一阈值结构（计划 6.4）。
 * @param {string} key 阈值键（如 gyroBiasSuspect）或成对指标名（如 gyroBias）
 * @param {object} [baseline] 良品基线（resolveThresholds 只收紧规则照常生效）
 * @returns {object|null}
 */
export function thresholdSpec(key, baseline = AP_BASELINE) {
  const th = resolveThresholds(baseline);
  const pair = THRESHOLD_PAIRS[key];
  if (pair) {
    const warning = lineOf(pair[0], th);
    const failure = lineOf(pair[1], th);
    if (!warning && !failure) return null;
    return {
      metric: key,
      unit: failure?.unit ?? warning?.unit ?? '',
      warning,
      failure,
      sampleRequirements: null,   // 当前平台未统一声明；由调用方检测项按场景补充
      conditions: null,
      source: [warning?.source, failure?.source].filter(Boolean).join('；'),
      validationStatus: 'UNVERIFIED',
      profileVersion: AP_JUDGE_VERSION,
    };
  }
  const single = th[key];
  if (!single) return null;
  const isCondition = CONDITION_KEYS.has(key);
  const line = lineOf(key, th);
  // 角色：静止门 → conditions；"可疑/Suspect"线或明示只提示复测 → warning；其余（含判坏/Fail 线）→ failure
  const role = isCondition
    ? null
    : (WARNING_ONLY_KEYS.has(key) || key.includes('Suspect') ? 'warning' : 'failure');
  return {
    metric: key,
    unit: single.unit,
    warning: role === 'warning' ? line : null,
    failure: role === 'failure' ? line : null,
    sampleRequirements: null,
    conditions: isCondition ? [line] : null,
    source: single.source,
    validationStatus: 'UNVERIFIED',
    profileVersion: AP_JUDGE_VERSION,
  };
}

/**
 * 按统一阈值结构求值（计划 6.4）。
 * @returns {{status:'PASS'|'WARN'|'FAIL'|'UNKNOWN', line:object|null, detail:string}}
 *   UNKNOWN = 无有效数值或该键是前置条件——不得当作 PASS。
 */
export function evalThreshold(spec, value) {
  if (!spec) return { status: 'UNKNOWN', line: null, detail: '阈值不存在（不裁决）' };
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) {
    return { status: 'UNKNOWN', line: null, detail: `${spec.metric} 无有效数值（${String(value)}），不得判 PASS` };
  }
  const hit = (ln) => ln && (ln.operator === '<' ? num < ln.value : num > ln.value);
  if (hit(spec.failure)) {
    return {
      status: 'FAIL',
      line: spec.failure,
      detail: `${spec.metric}=${num}${spec.unit ? ` ${spec.unit}` : ''} 越过判坏线 ${spec.failure.operator}${spec.failure.value}`
        + `——${spec.failure.source}`,
    };
  }
  if (hit(spec.warning)) {
    return {
      status: 'WARN',
      line: spec.warning,
      detail: `${spec.metric}=${num}${spec.unit ? ` ${spec.unit}` : ''} 越过可疑线 ${spec.warning.operator}${spec.warning.value}`
        + `——${spec.warning.source}`,
    };
  }
  if (!spec.failure && !spec.warning) {
    return { status: 'UNKNOWN', line: null, detail: `${spec.metric} 是前置条件而非数值判线（不按数值裁决）` };
  }
  return { status: 'PASS', line: null, detail: `${spec.metric}=${num} 在判线内` };
}

export { AP_BASELINE, baselineAvailable, baselineSummary };
