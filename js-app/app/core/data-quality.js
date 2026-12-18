'use strict';

/**
 * 数据质量检查（改造计划 5.3 / 5.4）。
 *
 * 八项检查：新鲜度、完整性、有效性、设备身份、时间连续性、采样充足性、采样率、异常统计。
 * 六态质量状态（计划 5.4 原文语义）：
 *   VALID            → 允许进入算法判定
 *   INSUFFICIENT     → 延长采样或 SKIP（不能判正常）
 *   STALE            → 不得用于当前判定
 *   INVALID          → 记录数据异常，不能 PASS
 *   IDENTITY_MISMATCH→ 终止该实例判定
 *   DISCONNECTED     → 记录断流并进入复测或 FAIL
 *
 * 所有阈值均标 source=EMPIRICAL / validationStatus=UNVERIFIED（计划 6.4：
 * 经验值必须标记为经验值，不得包装成厂商规格；硬件实测前一律待验证）。
 */

import { buildMeasurement } from './measurement.js';

export const QualityStatus = {
  VALID: 'VALID',
  INSUFFICIENT: 'INSUFFICIENT',
  STALE: 'STALE',
  INVALID: 'INVALID',
  IDENTITY_MISMATCH: 'IDENTITY_MISMATCH',
  DISCONNECTED: 'DISCONNECTED',
};

/** 默认质量阈值（经验值，未做硬件验证）。调用方可用 policy 覆盖。 */
export const DEFAULT_QUALITY_POLICY = {
  maxAgeSec: 3.0,          // 数据年龄上限（GPS 已有 1.5s、电池 3.0s 的既有先例）
  requireFreshness: true,  // 新鲜度是关键证据；缺失不得默认 VALID
  minSamples: null,        // 最低样本数；null = 平台不提供样本数，不裁决
  minDurationMs: null,
  minRateHz: null,         // 采样率下限；null = 不裁决
  requiredValues: 1,       // 完整性所需的最小有效值个数
  source: 'EMPIRICAL',
  validationStatus: 'UNVERIFIED',
};

/** 按数据源给出默认策略（MAVLink 传输频率≠传感器采样率，样本数口径不同）。 */
function defaultPolicyFor(source) {
  return source === 'MAVLINK' ? { minSamples: 3 } : { minSamples: 8 };
}

/**
 * 有效数据年龄 = 平台报告年龄 + 缓存驻留时间。
 * 快照被缓存后平台 age 不再增长，必须叠加 now-fetchedAt，否则旧缓存会冒充新数据。
 * @param {number|null} sampleAgeSec 平台报告的 "(N seconds ago)"
 * @param {number|null} fetchedAtMs 快照实际获取时刻（未知 → 只能信平台 age）
 */
export function effectiveAgeSec(sampleAgeSec, fetchedAtMs, nowMs = Date.now()) {
  const base = typeof sampleAgeSec === 'number' && Number.isFinite(sampleAgeSec) ? sampleAgeSec : null;
  // 获取快照的时刻只能计算缓存驻留时间，不能替代传感器样本自身的 age。
  // 若平台 age 缺失，不能把“刚读取到缓存”误当成“传感器刚更新”。
  if (base === null) return null;
  if (fetchedAtMs === null || fetchedAtMs === undefined) return base;
  const cacheAge = Math.max(0, (nowMs - fetchedAtMs) / 1000);
  return base + cacheAge;
}

/**
 * 八项质量检查 + 状态裁决。
 * 不可获得的检查项 ok=null（未验证），不参与状态裁决——不能确认时不虚构结论。
 *
 * @param {object|null} measurement buildMeasurement 的输出；null = 无数据
 * @param {{expectedDeviceId?: number|null}} [opts] 预期设备身份（提供时才做身份裁决）
 * @returns {{status:string, checks:Array, quality:object, reasons:string[]}}
 */
export function evaluateQuality(measurement, { expectedDeviceId = null } = {}) {
  if (!measurement) {
    return {
      status: QualityStatus.DISCONNECTED,
      checks: [{ id: 'presence', ok: false, detail: '无测量数据（数据源中断或未取到样本）' }],
      quality: { fresh: false, complete: false, identityVerified: false, sufficient: false },
      reasons: ['数据源中断'],
    };
  }
  const m = measurement;
  const p = { ...DEFAULT_QUALITY_POLICY, ...(m.policy || {}) };
  const checks = [];

  // 1 数据新鲜度
  let freshOk = null;
  if (typeof m.ageSec === 'number' && Number.isFinite(m.ageSec)) {
    freshOk = m.ageSec <= p.maxAgeSec;
    checks.push({
      id: 'freshness',
      ok: freshOk,
      detail: freshOk
        ? `数据年龄 ${m.ageSec.toFixed(2)}s ≤ 上限 ${p.maxAgeSec}s`
        : `数据年龄 ${m.ageSec.toFixed(2)}s > 上限 ${p.maxAgeSec}s（过期数据）`,
    });
  } else {
    checks.push({ id: 'freshness', ok: null, detail: '平台未提供数据年龄，不裁决' });
  }

  // 2 数据完整性（必需字段是否齐全）
  const required = p.requiredValues ?? 1;
  const got = (m.samples || []).length;
  const completeOk = got >= required && (m.sampleCount === null || m.sampleCount > 0);
  checks.push({
    id: 'completeness',
    ok: completeOk,
    detail: completeOk
      ? `有效值 ${got} ≥ 需求 ${required}`
      : `有效值仅 ${got}，少于需求 ${required}（必需字段缺失/为空）`,
  });

  // 3 数据有效性（NaN/Inf/格式错误）
  const validOk = (m.invalidSamples || 0) === 0;
  checks.push({
    id: 'validity',
    ok: validOk,
    detail: validOk ? '无非法样本' : `非法样本 ${m.invalidSamples} 个（NaN/Inf/格式错误）`,
  });

  // 4 设备身份（提供预期身份且样本带 device_id 时才裁决）
  let identityOk = null;
  if (expectedDeviceId !== null && expectedDeviceId !== undefined
      && m.deviceId !== null && m.deviceId !== undefined) {
    identityOk = m.deviceId === expectedDeviceId;
    checks.push({
      id: 'identity',
      ok: identityOk,
      detail: identityOk
        ? `device_id ${m.deviceId} 与预期一致`
        : `device_id ${m.deviceId} ≠ 预期 ${expectedDeviceId}（来源不匹配）`,
    });
  } else {
    checks.push({ id: 'identity', ok: null, detail: '未提供预期身份或样本无 device_id，身份未验证（不裁决）' });
  }

  // 5 时间连续性（有时间序列才裁决）
  let continuityOk = null;
  if (m.continuity) {
    const reg = m.continuity.regressions || 0;
    const duplicates = m.continuity.duplicates || 0;
    const gaps = m.continuity.gaps || 0;
    const evaluated = m.continuity.continuityEvaluated !== false;
    continuityOk = (reg > 0 || duplicates > 0) ? false : (evaluated ? gaps === 0 : null);
    checks.push({
      id: 'continuity',
      ok: continuityOk,
      detail: reg > 0 || duplicates > 0
        ? `时间戳异常：回拨 ${reg} 次、重复 ${duplicates} 次；采样率不作为有效证据`
        : (!evaluated
          ? '未配置断流间隔阈值；连续性未评估，不得视为通过'
          : (continuityOk
            ? `时间序列连续（回拨 0 次、断流 0 次${m.continuity.maxGapMsSeen != null ? `，最大间隔 ${Math.round(m.continuity.maxGapMsSeen)}ms` : ''}）`
            : `时间异常：断流 ${gaps} 次${m.continuity.maxGapMsSeen != null ? `，最大间隔 ${Math.round(m.continuity.maxGapMsSeen)}ms` : ''}`)),
    });
  } else {
    checks.push({ id: 'continuity', ok: null, detail: '无时间序列（单快照或平台未提供），不裁决' });
  }

  // 6 采样充足性
  let suffOk = null;
  let suffDetail;
  if (p.minSamples !== null && p.minSamples !== undefined && m.sampleCount !== null && m.sampleCount !== undefined) {
    suffOk = m.sampleCount >= p.minSamples;
    suffDetail = suffOk
      ? `样本数 ${m.sampleCount} ≥ 下限 ${p.minSamples}`
      : `样本数 ${m.sampleCount} < 下限 ${p.minSamples}（采样不足）`;
  } else if (p.minDurationMs !== null && p.minDurationMs !== undefined && m.durationMs !== null && m.durationMs !== undefined) {
    suffOk = m.durationMs >= p.minDurationMs;
    suffDetail = suffOk
      ? `采样时长 ${m.durationMs}ms ≥ 下限 ${p.minDurationMs}ms`
      : `采样时长 ${m.durationMs}ms < 下限 ${p.minDurationMs}ms（采样不足）`;
  } else {
    suffDetail = '平台未提供样本数/时长，充足性不裁决';
  }
  checks.push({ id: 'sufficiency', ok: suffOk, detail: suffDetail });

  const requiredEvidenceMissing = [];
  if (p.requireFreshness === true && freshOk === null) {
    requiredEvidenceMissing.push('未提供传感器样本 age，无法验证数据新鲜度');
  }
  if (p.requireSufficiency === true && suffOk === null) {
    requiredEvidenceMissing.push('未提供样本数/采样时长，无法验证采样充足性');
  }

  // 7 采样率（区分传输频率与传感器真实采样率，计划 5.3-7）
  let rateOk = null;
  let rateDetail;
  if (p.minRateHz !== null && p.minRateHz !== undefined && typeof m.sampleRateHz === 'number') {
    rateOk = m.sampleRateHz >= p.minRateHz;
    rateDetail = rateOk
      ? `采样率 ${m.sampleRateHz.toFixed(1)} Hz ≥ 下限 ${p.minRateHz} Hz`
      : `采样率 ${m.sampleRateHz.toFixed(1)} Hz < 下限 ${p.minRateHz} Hz`;
  } else {
    rateDetail = `采样率 ${typeof m.sampleRateHz === 'number' ? m.sampleRateHz.toFixed(1) : '?'} Hz`
      + `（源 ${m.source}${m.source === 'MAVLINK' ? '：传输频率不等于传感器采样率' : ''}）`
      + (p.minRateHz == null ? '，无下限不裁决' : '，无有效采样率不裁决');
  }
  checks.push({ id: 'rate', ok: rateOk, detail: rateDetail });

  // 8 异常统计（丢包/无效/中断必须留痕，不能只保留最后一个值）
  checks.push({
    id: 'anomalyStats',
    ok: true,
    detail: `无效样本 ${m.invalidSamples || 0}、丢弃 ${m.droppedSamples ?? '未提供'}、`
      + `断流 ${m.continuity ? (m.continuity.gaps || 0) : '未提供'}`,
  });

  // 状态裁决（优先级：非法 > 身份 > 过期 > 不足）
  let status = QualityStatus.VALID;
  const reasons = [];
  if (!validOk || !completeOk) {
    status = QualityStatus.INVALID;
    if (!validOk) reasons.push('存在非法样本（NaN/Inf/格式错误）');
    if (!completeOk) reasons.push('必需字段缺失/为空');
  } else if (identityOk === false) {
    status = QualityStatus.IDENTITY_MISMATCH;
    reasons.push('设备身份不匹配');
  } else if (freshOk === false) {
    status = QualityStatus.STALE;
    reasons.push('数据过期');
  } else if (requiredEvidenceMissing.length || suffOk === false) {
    status = QualityStatus.INSUFFICIENT;
    reasons.push(...requiredEvidenceMissing);
    if (suffOk === false) reasons.push('采样不足');
  } else if (continuityOk === false) {
    status = QualityStatus.DISCONNECTED;
    reasons.push('时间序列断流/回拨');
  }

  return {
    status,
    checks,
    quality: {
      fresh: freshOk,
      complete: completeOk,
      identityVerified: identityOk,
      sufficient: suffOk,
    },
    reasons,
  };
}

/**
 * 从单实例快照评估数据质量（sensors.js 各检测项的统一入口）。
 * @returns {object|null} 测量模型（含 qualityStatus/qualityChecks）；无样本 → null
 */
export function assessSnapshot({
  sample,
  metric,
  unit,
  source = 'PX4_LISTENER',
  topic = null,
  instance = null,
  values = null,             // 显式给值列表；默认取 x/y/z/pressure/temperature
  invalidSamples = 0,
  rateHz = null,
  expectedDeviceId = null,
  policy = {},
  fetchedAtMs = null,
  windowStats = null,        // 采样窗口统计（sample-buffer.stats() 形状）
  testSessionId = null,
  nowMs = Date.now(),
}) {
  if (!sample) return null;
  let vals;
  let inv = invalidSamples;
  if (Array.isArray(values)) {
    vals = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
    inv += values.length - vals.length;
  } else {
    vals = [];
    for (const v of [sample.x, sample.y, sample.z, sample.pressure, sample.temperature]) {
      if (v === null || v === undefined) continue;
      if (Number.isFinite(v)) vals.push(v);
      else inv++;
    }
  }
  if (windowStats) inv += windowStats.invalidCount || 0;

  const measurement = buildMeasurement({
    testSessionId,
    metric,
    unit,
    source,
    topic,
    instance,
    deviceKey: topic != null && instance !== null && instance !== undefined ? `${topic}#${instance}` : null,
    deviceId: sample.device_id ?? null,
    samples: vals,
    invalidSamples: inv,
    sampleCount: windowStats?.count ?? sample.samples ?? null,
    durationMs: windowStats?.durationMs ?? null,
    sampleRateHz: windowStats && windowStats.rateValid === false ? null : (windowStats?.rateHz ?? rateHz),
    droppedSamples: null,
    ageSec: effectiveAgeSec(sample.age, fetchedAtMs, nowMs),
    fetchedAtMs,
    continuity: windowStats
      ? {
        regressions: windowStats.regressions || 0,
        duplicates: windowStats.duplicates || 0,
        gaps: windowStats.gaps || 0,
        continuityEvaluated: windowStats.continuityEvaluated !== false,
        maxGapMsSeen: windowStats.maxGapMsSeen ?? null,
      }
      : null,
    policy: { ...DEFAULT_QUALITY_POLICY, ...defaultPolicyFor(source), ...policy },
    nowMs,
  });
  const q = evaluateQuality(measurement, { expectedDeviceId });
  measurement.quality = q.quality;
  measurement.qualityStatus = q.status;
  measurement.qualityChecks = q.checks;
  measurement.qualityReasons = q.reasons;
  return measurement;
}

/**
 * 质量门控：质量不合格时给出应返回的终态（计划 5.4 处理规则）。
 * @returns {null|{status:'PASS'|'FAIL'|'SKIP'|..., detail:string}} null = 放行进入算法判定
 */
export function qualityGate(measurement) {
  if (!measurement || measurement.qualityStatus === QualityStatus.VALID) return null;
  const failed = (measurement.qualityChecks || [])
    .filter((c) => c.ok === false)
    .map((c) => c.detail)
    .join('；');
  const tail = `（数据质量 ${measurement.qualityStatus}：${failed}）`;
  switch (measurement.qualityStatus) {
    case QualityStatus.INSUFFICIENT: {
      // 主分支传感器规则：样本 age 缺失即按新鲜度证据缺失处理（FAIL）；
      // 只有明确的样本量/窗口不足才保留 SKIP，不得把缺 age 降级为待复测后默认通过。
      const ageMissing = (measurement.qualityChecks || []).some((c) => c.id === 'freshness' && c.ok === null);
      return ageMissing
        ? { status: 'FAIL', detail: `缺少传感器 age，无法证明数据新鲜度${tail}` }
        : { status: 'SKIP', detail: `采样不足，不能判正常，建议复测${tail}` };
    }
    case QualityStatus.STALE:
      return { status: 'FAIL', detail: `过期数据不得用于当前判定${tail}` };
    case QualityStatus.IDENTITY_MISMATCH:
      return { status: 'FAIL', detail: `设备身份不匹配，终止该实例判定${tail}` };
    case QualityStatus.INVALID:
      return { status: 'FAIL', detail: `数据非法（NaN/Inf/必需字段缺失），不能 PASS${tail}` };
    case QualityStatus.DISCONNECTED:
      return { status: 'FAIL', detail: `数据源中断（断流），需复测${tail}` };
    default:
      return null;
  }
}
