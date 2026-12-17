'use strict';

/**
 * 统一测量数据模型（改造计划 5.2）。
 *
 * 所有关键传感器检测拿到的测量数据都带同一套质量信息（quality 四标志），
 * 判定层只消费该模型，不再各自散装处理时间、采样数量与异常值。
 * 缺失字段一律 null（如实），不虚构数据。
 */

let _seq = 0;

export function newMeasurementId(prefix = 'meas') {
  _seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${_seq.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 构建测量模型。
 *
 * @param {object} p
 * @param {string} p.metric     指标名（如 gyro_x / pressure / voltage）
 * @param {string} p.unit       单位
 * @param {string} p.source     数据源：PX4_LISTENER | MAVLINK | ...
 * @param {string[]|number[]} [p.samples] 有效样本值
 * @param {number} [p.invalidSamples]      无效样本数（NaN/Inf/格式错误）
 * @param {number|null} [p.sampleCount]    平台报告的样本总数；null = 平台未报告（如实 null，
 *                                         不得用轴值个数冒充样本数）；undefined = 按 samples 推导
 * @param {number[]} [p.timestamps]        时间戳序列（平台提供时）
 * @param {number|null} [p.ageSec]         数据年龄（秒，含缓存偏移，见 data-quality.effectiveAgeSec）
 * @param {{regressions:number,gaps:number,maxGapMsSeen:number|null}|null} [p.continuity] 时间连续性统计
 * @param {object} [p.policy] 本测量采用的质量阈值（来源/验证状态随行）
 */
export function buildMeasurement({
  testSessionId = null,
  metric,
  unit,
  source,
  topic = null,
  instance = null,
  deviceKey = null,
  deviceId = null,
  samples = [],
  invalidSamples = 0,
  sampleCount = null,
  timestamps = [],
  durationMs = null,
  sampleRateHz = null,
  droppedSamples = null,
  ageSec = null,
  fetchedAtMs = null,
  continuity = null,
  policy = {},
  nowMs = Date.now(),
}) {
  const finite = samples.filter((v) => typeof v === 'number' && Number.isFinite(v));
  let dur = durationMs;
  if (dur === null && timestamps.length >= 2) {
    const ts = timestamps.filter((t) => typeof t === 'number' && Number.isFinite(t)).sort((a, b) => a - b);
    if (ts.length >= 2) dur = ts[ts.length - 1] - ts[0];
  }
  const firstT = timestamps.length ? timestamps[0] : null;
  const lastT = timestamps.length ? timestamps[timestamps.length - 1] : null;
  return {
    measurementId: newMeasurementId(),
    testSessionId,
    metric: metric || '',
    unit: unit || '',
    source,
    topic,
    instance,
    deviceKey,
    deviceId,
    samples: finite,
    sampleCount: sampleCount === null ? null : (sampleCount ?? finite.length),
    invalidSamples,
    droppedSamples,                       // 平台未提供 → null（如实）
    firstTimestamp: firstT,
    lastTimestamp: lastT,
    durationMs: dur,
    sampleRateHz,
    ageSec,
    fetchedAtMs,
    capturedAtMs: nowMs,
    continuity,
    policy,
    // quality 四标志由 data-quality.evaluateQuality 回填（null = 未验证）
    quality: { fresh: null, complete: null, identityVerified: null, sufficient: null },
    qualityStatus: 'VALID',
    qualityChecks: [],
    qualityReasons: [],
  };
}
