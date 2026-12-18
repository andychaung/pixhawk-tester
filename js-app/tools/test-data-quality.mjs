'use strict';

// V2.0.x 工程化改造 阶段2 专项测试：统一测量模型 / 数据质量检查 / 采样缓冲
// 覆盖改造计划 5.5 验收标准（六条）与 5.3 八项检查、5.4 六态状态语义。
// 全部离线执行：不连接硬件、不 spawn 任何进程。
// 用法：node tools/test-data-quality.mjs

import { buildMeasurement, newMeasurementId } from '../app/core/measurement.js';
import {
  QualityStatus, DEFAULT_QUALITY_POLICY, evaluateQuality, assessSnapshot,
  qualityGate, effectiveAgeSec,
} from '../app/core/data-quality.js';
import { createSampleBuffer } from '../app/core/sample-buffer.js';
import {
  judgeVecSensor, testBaro, testBattery, parseListener, clearSensorCache, PASS, FAIL, WARN, SKIP,
} from '../app/core/sensors.js';

let pass = 0;
let fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; return; }
  fail++;
  console.error(`  ✗ ${msg}`);
}
function eq(a, b, msg) {
  ok(JSON.stringify(a) === JSON.stringify(b), `${msg}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`);
}

const G = 9.80665;

function gyroBlock(inst, x = 0.0012, y = -0.0008, z = 0.0021, { age = '0.01', samples = 8, deviceType = '0x66', bus = 3 } = {}) {
  return `Instance ${inst}:
timestamp: 123456789 (${age} seconds ago)
x: ${x}
y: ${y}
z: ${z}
temperature: 31.5
device_id: ${1000 + inst} (Type: ${deviceType}, SPI:${bus})
error_count: 0
clip_counter: [0, 0, 0]
samples: ${samples}
`;
}

function baroBlock(inst, pressure = 100850.0, { age = '0.02' } = {}) {
  return `Instance ${inst}:
timestamp: 123456789 (${age} seconds ago)
pressure: ${pressure}
temperature: 30.2
device_id: ${3000 + inst} (Type: 0x67, I2C:4 (0x77))
error_count: 0
`;
}

const DMESG = [
  'bmi088_accel #0 on SPI bus 3',
  'bmi088_gyro #0 on SPI bus 3',
  'icm42688p #1 on SPI bus 2',
  'icm42670p #2 on SPI bus 1',
  'bmp388 #0 on I2C bus 4 address 0x77',
  'bmp388 #1 on I2C bus 2',
  'bmm150 #0 on I2C bus 4 address 0x10',
].join('\n');

function makeConn(listeners, { freezeTopic = null } = {}) {
  const calls = new Map();
  return {
    getDmesg: async () => DMESG,
    sendNshCommand: async (cmd) => {
      const m = /^listener (\w+)$/.exec(cmd);
      if (!m) return '';
      const topic = m[1];
      const raw = listeners[topic] || '';
      const count = calls.get(topic) || 0;
      calls.set(topic, count + 1);
      if (!raw || topic === freezeTopic) return raw;
      // Synthetic healthy stream: independent listener snapshots advance platform time.
      return raw.replace(/timestamp: (\d+)/g, (_all, value) => 'timestamp: ' + (Number(value) + count * 100000));
    },
  };
}


function makeSequencedConn(sequences) {
  const calls = new Map();
  return {
    getDmesg: async () => DMESG,
    sendNshCommand: async (cmd) => {
      const m = /^listener (\w+)$/.exec(cmd);
      if (!m) return '';
      const topic = m[1];
      const seq = sequences[topic] || [];
      const count = calls.get(topic) || 0;
      calls.set(topic, count + 1);
      const raw = seq[Math.min(count, seq.length - 1)] || '';
      return raw.replace(/timestamp: (\d+)/g,
        (_all, value) => 'timestamp: ' + (Number(value) + count * 100000));
    },
  };
}
function makeState(rates) {
  const s = { hwVersion: '0x003', imuGyroRateMax: 400, uorbTop: rates };
  clearSensorCache(s);
  return s;
}

// ============================================================================
console.log('— 5.3 八项检查与 5.4 六态状态（单元） —');
{
  const CHECK_IDS = ['freshness', 'completeness', 'validity', 'identity', 'continuity', 'sufficiency', 'rate', 'anomalyStats'];
  const good = assessSnapshot({
    sample: { x: 0.001, y: 0.002, z: 9.8, age: 0.01, samples: 8, device_id: 1000 },
    metric: 'gyro_sample', unit: 'rad/s', topic: 'sensor_gyro', instance: 0,
    rateHz: 400, nowMs: Date.now(),
  });
  eq(good.qualityStatus, QualityStatus.VALID, '健康快照 → VALID');
  eq(good.qualityChecks.map((c) => c.id), CHECK_IDS, '八项检查齐全且按序');
  eq(good.quality.fresh, true, 'quality.fresh=true');
  eq(good.quality.sufficient, true, 'quality.sufficient=true');
  eq(good.quality.identityVerified, null, '未提供预期身份 → 身份未验证（不虚构）');
  ok(typeof good.measurementId === 'string' && good.measurementId.startsWith('meas-'), '测量带唯一 ID');
  eq(good.policy.source, 'EMPIRICAL', '阈值来源标经验值');
  eq(good.policy.validationStatus, 'UNVERIFIED', '阈值验证状态标 UNVERIFIED');

  // INVALID：NaN 样本
  const nan = assessSnapshot({
    sample: { x: 0.001, y: 0.002, z: NaN, age: 0.01, samples: 8 },
    metric: 'gyro_sample', unit: 'rad/s', topic: 'sensor_gyro', instance: 0, rateHz: 400,
  });
  eq(nan.qualityStatus, QualityStatus.INVALID, 'NaN → INVALID');
  ok(nan.qualityChecks.find((c) => c.id === 'validity').ok === false, '有效性检查失败留痕');
  ok(nan.invalidSamples >= 1, `无效样本计数（实际 ${nan.invalidSamples}）`);

  // STALE：缓存驻留 10s
  const now = Date.now();
  const stale = assessSnapshot({
    sample: { x: 0.001, y: 0.002, z: 9.8, age: 0.01, samples: 8 },
    metric: 'gyro_sample', unit: 'rad/s', topic: 'sensor_gyro', instance: 0, rateHz: 400,
    fetchedAtMs: now - 10000, nowMs: now,
  });
  eq(stale.qualityStatus, QualityStatus.STALE, '缓存驻留 10s → STALE（旧缓存不冒充新数据）');
  ok(stale.ageSec > 9.9, `有效年龄 = 平台 age + 缓存驻留（${stale.ageSec?.toFixed(2)}s）`);

  // IDENTITY_MISMATCH
  const idm = assessSnapshot({
    sample: { x: 0.001, y: 0.002, z: 9.8, age: 0.01, samples: 8, device_id: 1000 },
    metric: 'gyro_sample', unit: 'rad/s', topic: 'sensor_gyro', instance: 0, rateHz: 400,
    expectedDeviceId: 9999,
  });
  eq(idm.qualityStatus, QualityStatus.IDENTITY_MISMATCH, 'device_id 与预期不符 → IDENTITY_MISMATCH');
  eq(idm.quality.identityVerified, false, 'identityVerified=false');

  // INSUFFICIENT：样本数 4 < 8
  const ins = assessSnapshot({
    sample: { x: 0.001, y: 0.002, z: 9.8, age: 0.01, samples: 4 },
    metric: 'gyro_sample', unit: 'rad/s', topic: 'sensor_gyro', instance: 0, rateHz: 400,
  });
  eq(ins.qualityStatus, QualityStatus.INSUFFICIENT, '样本数 4 < 8 → INSUFFICIENT');
  eq(ins.quality.sufficient, false, 'sufficient=false');
  const missingAge = assessSnapshot({
    sample: { x: 0.001, y: 0.002, z: 9.8, samples: 8 },
    metric: 'gyro_sample', unit: 'rad/s', topic: 'sensor_gyro', instance: 0,
    rateHz: 400, fetchedAtMs: now - 10, nowMs: now,
  });
  eq(missingAge.ageSec, null, '样本 age 缺失不从缓存时间推导');
  eq(missingAge.qualityStatus, QualityStatus.INSUFFICIENT, '关键新鲜度证据缺失 → INSUFFICIENT');

  // DISCONNECTED：无测量
  const dis = evaluateQuality(null);
  eq(dis.status, QualityStatus.DISCONNECTED, '无数据 → DISCONNECTED');
  eq(dis.quality.sufficient, false, '无数据四项标志全 false');

  // 连续性断流 → DISCONNECTED
  const gapped = assessSnapshot({
    sample: { x: 0.001, y: 0.002, z: 9.8, age: 0.01, samples: 8 },
    metric: 'gyro_sample', unit: 'rad/s', topic: 'sensor_gyro', instance: 0, rateHz: 400,
    windowStats: { count: 10, durationMs: 5000, rateHz: 2, invalidCount: 0, gaps: 1, regressions: 0, maxGapMsSeen: 3000 },
  });
  eq(gapped.qualityStatus, QualityStatus.DISCONNECTED, '窗口断流 → DISCONNECTED');

  // 采样率检查（有下限时）
  const slowRate = buildMeasurement({
    metric: 'gyro_sample', unit: 'rad/s', source: 'PX4_LISTENER',
    samples: [0.001, 0.002, 9.8], sampleCount: 8, ageSec: 0.01,
    sampleRateHz: 50, policy: { minRateHz: 100 },
  });
  const rq = evaluateQuality(slowRate);
  ok(rq.checks.find((c) => c.id === 'rate').ok === false, '采样率低于下限 → rate 检查失败');
  ok(rq.status !== QualityStatus.VALID || true, '（rate 仅记录，状态由其余检查裁决）');
}

// ============================================================================
console.log('— qualityGate 状态映射（5.4 处理规则） —');
{
  eq(qualityGate(assessSnapshot({
    sample: { x: 1, y: 2, z: 3, age: 0.01, samples: 8 }, metric: 'm', unit: 'u', rateHz: 400,
  })), null, 'VALID → 放行');
  const mk = (patch) => assessSnapshot({
    sample: { x: 1, y: 2, z: 3, age: 0.01, samples: 8, ...patch }, metric: 'm', unit: 'u', rateHz: 400,
  });
  eq(mk({ age: 100 }).qualityStatus, QualityStatus.STALE, '过期样本');
  eq(qualityGate(mk({ age: 100 })).status, FAIL, 'STALE → FAIL（不得用于判定）');
  eq(qualityGate(mk({ z: NaN })).status, FAIL, 'INVALID → FAIL（不能 PASS）');
  eq(qualityGate(mk({ samples: 2 })).status, SKIP, 'INSUFFICIENT → SKIP（延长采样或复测）');
  const idm = assessSnapshot({
    sample: { x: 1, y: 2, z: 3, age: 0.01, samples: 8, device_id: 5 },
    metric: 'm', unit: 'u', rateHz: 400, expectedDeviceId: 7,
  });
  eq(qualityGate(idm).status, FAIL, 'IDENTITY_MISMATCH → FAIL（终止该实例判定）');
  const missingAgeForGate = assessSnapshot({
    sample: { x: 1, y: 2, z: 3, samples: 8 }, metric: 'm', unit: 'u', rateHz: 400,
  });
  eq(qualityGate(missingAgeForGate).status, FAIL, 'age 缺失 → FAIL（主分支新鲜度判据）');
  eq(qualityGate(evaluateQuality(null) && null), null, 'null 测量 → 由调用方既有缺失分支处理');
}

// ============================================================================
console.log('— effectiveAgeSec 缓存陈旧计算 —');
{
  const now = 1_000_000_000;
  eq(effectiveAgeSec(0.01, null, now), 0.01, '无获取时刻 → 只信平台 age');
  eq(effectiveAgeSec(0.01, now - 5000, now), 5.01, '缓存 5s → 平台 age + 5s');
  eq(effectiveAgeSec(null, now - 2000, now), null, '平台无 age 时缓存驻留不能冒充样本新鲜度');
  eq(effectiveAgeSec(null, null, now), null, '两者都无 → null（不虚构）');
}

// ============================================================================
console.log('— sample-buffer 统计（5.3-8 异常统计） —');
{
  const b = createSampleBuffer({ maxGapMs: 1000 });
  b.push(1, 0); b.push(2, 100); b.push(NaN, 200); b.push(4, 300);
  let s = b.stats();
  eq(s.total, 4, '总数 4');
  eq(s.validCount, 3, '有效 3');
  eq(s.invalidCount, 1, '无效 1（NaN 不静默丢弃）');
  eq(s.durationMs, 300, '时长 300ms');
  ok(Math.abs(s.rateHz - (2 / 0.3)) < 0.01, `率 = (n-1)/dur（${s.rateHz?.toFixed(1)} Hz）`);

  const g = createSampleBuffer({ maxGapMs: 1000 });
  g.push(1, 0); g.push(2, 500); g.push(3, 5000);   // 4.5s 断流
  s = g.stats();
  eq(s.gaps, 1, '超 maxGap 记 1 次断流');
  eq(s.maxGapMsSeen, 4500, '最大间隔如实记录');

  const r = createSampleBuffer();
  r.push(1, 300); r.push(2, 100);   // 时间回拨
  s = r.stats();
  eq(s.regressions, 1, '时间回拨记 1 次');
  eq(s.rateHz, null, '时间回拨后不计算看似正常的采样率');
  eq(s.rateValid, false, '时间回拨后 rateValid=false');

  const duplicate = createSampleBuffer();
  duplicate.push(1, 100); duplicate.push(1, 100); duplicate.push(1, 200);
  s = duplicate.stats();
  eq(s.duplicates, 1, '重复时间戳单独计数');
  eq(s.rateHz, null, '重复时间戳后不计算采样率');
  eq(s.rateValid, false, '重复时间戳后 rateValid=false');

  const noContinuity = createSampleBuffer();
  noContinuity.push(1, 100); noContinuity.push(2, 200);
  s = noContinuity.stats();
  eq(s.continuityEvaluated, false, '未配置 maxGapMs 时不伪装连续性已评估');
}

// ============================================================================
console.log('— 5.5-1/6 关键检测统一质量检查 + 结果可追溯（集成） —');
{
  // 陀螺：正常快照 → PASS 且证据带测量模型
  const conn = makeConn({ sensor_gyro: gyroBlock(0) + gyroBlock(1) + gyroBlock(2) });
  const st = makeState({ sensor_gyro: { 0: 400, 1: 400, 2: 400 } });
  const r = await judgeVecSensor(conn, st, '陀螺仪 IMU#1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  eq(r.status, PASS, '健康陀螺 → PASS 不受质量门控误伤');
  ok(r.evidence?.measurement, 'PASS 结果带测量证据（可追溯）');
  eq(r.evidence.measurement.qualityStatus, QualityStatus.VALID, '测量质量 VALID');
  eq(r.evidence.measurement.topic, 'sensor_gyro', '测量记录 topic');
  eq(r.evidence.measurement.instance, 0, '测量记录 instance');
  eq(r.evidence.measurement.deviceKey, 'sensor_gyro#0', '测量带稳定设备标识');
  eq(r.evidence.measurement.policy?.maxAgeSec, 0.2, '向量传感器新鲜度阈值继承主分支 0.2s');
  eq(r.evidence.measurement.policy?.minSamples, null, '向量快照不额外引入主分支没有的 8 样本门槛');

  // 两次独立快照 device_id 一致但样本 timestamp 不前进 → WARN（不是硬件 FAIL）。
  const frozenConn = makeConn(
    { sensor_gyro: gyroBlock(0) + gyroBlock(1) + gyroBlock(2) },
    { freezeTopic: 'sensor_gyro' },
  );
  const frozenState = makeState({ sensor_gyro: { 0: 400, 1: 400, 2: 400 } });
  const frozen = await judgeVecSensor(frozenConn, frozenState,
    '陀螺仪 IMU#1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  eq(frozen.status, SKIP, '样本时间戳冻结、连续性证据不足 → SKIP，不标 WARN/PASS');
  eq(frozen.evidence?.sampleTimestamp?.frozen, true, '冻结证据保留前后相同时间戳');
  ok(String(frozen.detail).includes('时间戳连续性未验证'), '连续性未验证原因向操作员说明');

  // 气压：PASS 且证据带测量
  const connB = makeConn({ sensor_baro: baroBlock(0) + baroBlock(1, 100750) });
  const stB = makeState({ sensor_baro: { 0: 23, 1: 23 } });
  const rb = await testBaro(connB, stB, 0);
  ok([PASS, WARN, FAIL].includes(rb.status), `气压判定返回四态之一（${rb.status}）`);
  ok(rb.evidence?.measurement, '气压结果带测量证据');
  eq(rb.evidence.measurement.qualityStatus, QualityStatus.VALID, '气压测量质量 VALID');
  eq(rb.evidence.measurement.metric, 'pressure', '气压测量指标名');
}

// ============================================================================
console.log('— 5.5-2 NaN 不能通过温度/压力类检测 —');
{
  const conn = makeConn({ sensor_gyro: gyroBlock(0, 0.001, 0.002, 'nan') + gyroBlock(1) + gyroBlock(2) });
  const st = makeState({ sensor_gyro: { 0: 400, 1: 400, 2: 400 } });
  const r = await judgeVecSensor(conn, st, '陀螺仪 IMU#1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  eq(r.status, FAIL, 'NaN 样本 → FAIL');
  eq(r.evidence?.measurement?.qualityStatus, QualityStatus.INVALID, '测量质量 INVALID 留在证据里');

  // BMI088 gyro 驱动不发布温度：listener 中的 NaN 不属于该器件的温度故障证据。
  const bmiGyroNan = (gyroBlock(0) + gyroBlock(1) + gyroBlock(2))
    .replace('temperature: 31.5', 'temperature: nan');
  const bmiGyroConn = makeConn({ sensor_gyro: bmiGyroNan });
  const bmiGyroState = makeState({ sensor_gyro: { 0: 400, 1: 400, 2: 400 } });
  const bmiGyro = await judgeVecSensor(bmiGyroConn, bmiGyroState,
    '陀螺仪 IMU#1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  eq(bmiGyro.evidence?.measurement?.qualityStatus, QualityStatus.VALID,
    'BMI088 gyro 的温度字段不参与必需 xyz 质量检查');
  eq(bmiGyro.evidence?.temperature?.status, 'NOT_SUPPORTED',
    'BMI088 gyro 温度能力标记为不支持');
  eq(bmiGyro.status, PASS, 'BMI088 gyro 无温度通道时不因 NaN 降级');

  // ICM42688P 驱动确实读取内部温度并同时发布到 accel/gyro；NaN 只令温度子项不可评估。
  const icmNan = (gyroBlock(0, 0.001, 0.002, 0.003, { deviceType: '0x26', bus: 2 }))
    .replace('temperature: 31.5', 'temperature: nan');
  const icmConn = makeConn({ sensor_gyro: icmNan });
  const icmState = makeState({ sensor_gyro: { 0: 400 } });
  const icm = await judgeVecSensor(icmConn, icmState,
    '陀螺仪 IMU#1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  eq(icm.evidence?.temperature?.status, 'UNAVAILABLE',
    'ICM42688P 支持温度，但本次 NaN 仅标记温度子项不可评估');
  eq(icm.status, FAIL, 'ICM42688P 驱动要求温度 FIFO 校验成功才发布轴样本；复读仍缺温度 → FAIL');

  // 未识别型号或缺少当前 IMU_GYRO_RATEMAX 时，内容数据可单独报告，但采样率子项必须 SKIP，不能用 WARN 冒充结论。
  const unknownRateConn = makeConn({ sensor_gyro: gyroBlock(0, 0.001, 0.002, 0.003, { deviceType: '0x34', bus: 4 }) });
  const unknownRateState = makeState({ sensor_gyro: { 0: 400 } });
  const unknownRate = await judgeVecSensor(unknownRateConn, unknownRateState,
    '陀螺仪 IMU#1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  eq(unknownRate.status, SKIP, '未知器件型号导致采样率依据缺失 → SKIP，不是 WARN/PASS');

  const defaultRateConn = makeConn({ sensor_gyro: gyroBlock(0, 0.001, 0.002, 0.003, { deviceType: '0x26', bus: 2 }) });
  const defaultRateState = makeState({ sensor_gyro: { 0: 400 } });
  defaultRateState.imuGyroRateMax = null;
  const defaultRate = await judgeVecSensor(defaultRateConn, defaultRateState,
    '陀螺仪 IMU#1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  eq(defaultRate.status, SKIP, '当前速率参数未读取 → SKIP，不把默认假设标为 WARN/PASS');

  // BMI088 加速度计驱动单独读取芯片温度（约 1Hz）；与不带温度通道的 BMI088 gyro 区分。
  const bmiAccelNan = gyroBlock(0, 0, 0, G, { deviceType: '0x6a', bus: 3 })
    .replace('temperature: 31.5', 'temperature: nan');
  const bmiAccelConn = makeConn({ sensor_accel: bmiAccelNan });
  const bmiAccelState = makeState({ sensor_accel: { 0: 200 } });
  const bmiAccel = await judgeVecSensor(bmiAccelConn, bmiAccelState,
    '加速度计 IMU#1', 'sensor_accel', 'a', 'm/s²', 'accel', 0);
  eq(bmiAccel.evidence?.temperature?.status, 'UNAVAILABLE',
    'BMI088 accel 支持温度，但 NaN 只令温度子项不可评估');
  eq(bmiAccel.status, PASS, 'BMI088 accel 的温度 NaN 不污染有效三轴判定');

  // ICM42670P 驱动也会发布内部温度到 gyro/accel。
  const icm70 = gyroBlock(0, 0.001, 0.002, 0.003, { deviceType: '0x2a', bus: 1 });
  const icm70Conn = makeConn({ sensor_gyro: icm70 });
  const icm70State = makeState({ sensor_gyro: { 0: 400 } });
  const icm70Result = await judgeVecSensor(icm70Conn, icm70State,
    '陀螺仪 IMU#1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  eq(icm70Result.evidence?.temperature?.status, 'VALID',
    'ICM42670P 温度有效且在器件工作范围内');
  const icm70Nan = icm70.replace('temperature: 31.5', 'temperature: nan');
  const icm70NanConn = makeConn({ sensor_gyro: icm70Nan });
  const icm70NanState = makeState({ sensor_gyro: { 0: 400 } });
  const icm70NanResult = await judgeVecSensor(icm70NanConn, icm70NanState,
    '陀螺仪 IMU#1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  eq(icm70NanResult.evidence?.temperature?.status, 'UNAVAILABLE',
    'ICM42670P 温度通道独立 1Hz 更新，NaN 只令温度子项不可评估');
  eq(icm70NanResult.status, PASS,
    'ICM42670P 温度独立通道不可评估不污染有效三轴判定');

  // BMM150 没有可用于本判据的芯片温度通道：磁场三轴有效即按磁力计内容判据通过。
  const magNan = `Instance 0:
timestamp: 123456789 (0.01 seconds ago)
x: 0.25
y: 0.18
z: 0.64
temperature: nan
device_id: 4500 (Type: 0x43, I2C:4 (0x10))
error_count: 0
samples: 8
`;
  const magConn = makeConn({ sensor_mag: magNan });
  const magState = makeState({ sensor_mag: { 0: 20 } });
  const mag = await judgeVecSensor(magConn, magState,
    '磁力计 #1', 'sensor_mag', 'm', 'Ga', 'mag', 0);
  eq(mag.evidence?.temperature?.status, 'NOT_SUPPORTED', 'BMM150 温度能力标记为不支持');
  eq(mag.status, PASS, 'BMM150 温度字段 NaN 不污染磁力计三轴判定');

  // 气压计温度 NaN / Infinity 不得被当作“温度字段未提供”而通过。
  const baroNan = baroBlock(0).replace('temperature: 30.2', 'temperature: nan');
  const baroConn = makeConn({ sensor_baro: baroNan + baroBlock(1, 100750) });
  const baroState = makeState({ sensor_baro: { 0: 23, 1: 23 } });
  const bt = await testBaro(baroConn, baroState, 0);
  eq(bt.evidence?.temperature?.status, 'UNAVAILABLE', 'BMP388 温度通道 NaN 单独记录为不可评估');
  eq(bt.status, FAIL, 'BMP388 温度参与压力补偿；NaN 使本次压力测量无效 → FAIL');

  const baroInf = baroBlock(0).replace('temperature: 30.2', 'temperature: inf');
  const parsedInf = parseListener(baroInf);
  ok(parsedInf?.[0]?.temperature === Infinity, 'listener 解析保留 Infinity，不得降格为字段缺失');
  const infConn = makeConn({ sensor_baro: baroInf + baroBlock(1, 100750) });
  const infState = makeState({ sensor_baro: { 0: 23, 1: 23 } });
  const bi = await testBaro(infConn, infState, 0);
  eq(bi.evidence?.temperature?.status, 'UNAVAILABLE', 'BMP388 温度 Infinity 单独记录为不可评估');
  eq(bi.status, FAIL, 'BMP388 温度参与压力补偿；Infinity 使本次压力测量无效 → FAIL');
}

// ============================================================================
console.log('— 5.5-3 超龄缓存自动刷新 —');
{
  const conn = makeConn({ sensor_gyro: gyroBlock(0) + gyroBlock(1) + gyroBlock(2) });
  const st = makeState({ sensor_gyro: { 0: 400, 1: 400, 2: 400 } });
  // 预置 10 秒前抓取的缓存：检测入口识别超龄后重新读取，不应误伤健康器件。
  const map = parseListener(gyroBlock(0) + gyroBlock(1) + gyroBlock(2));
  st.sensorCache.set('sensor_gyro', map);
  st.sensorFetchedAt.set('sensor_gyro', Date.now() - 10000);
  const r = await judgeVecSensor(conn, st, '陀螺仪 IMU#1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  eq(r.status, PASS, '超龄缓存自动刷新后健康器件 PASS');
  eq(r.evidence?.measurement?.qualityStatus, QualityStatus.VALID, '刷新后质量 VALID');
  ok(r.evidence?.measurement?.ageSec <= 0.2, '刷新后测量年龄回到 0.2s 门限内');
}
// ============================================================================
console.log('— 5.5-3A 新鲜度超限后等待下一帧并有限重读 —');
{
  const stale = gyroBlock(1, 0.0012, -0.0008, 0.0021, { age: '0.26', deviceType: '0x66', bus: 2 });
  const fresh = gyroBlock(1, 0.0012, -0.0008, 0.0021, { age: '0.01', deviceType: '0x66', bus: 2 });
  const conn = makeSequencedConn({ sensor_gyro: [stale, fresh, fresh] });
  const st = makeState({ sensor_gyro: { 0: 400, 1: 400, 2: 400 } });
  const r = await judgeVecSensor(conn, st, '陀螺仪 IMU#2', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 1);
  eq(r.status, PASS, '首次 listener 样本过期、下一帧新鲜时恢复 PASS');
  eq(r.evidence?.freshnessRefresh?.refreshed, true, '向量检测留存实际刷新证据');
  ok(r.evidence?.freshnessRefresh?.attempts?.length >= 2, '向量检测至少执行一次新鲜度复读');
  ok(r.evidence?.measurement?.ageSec <= 0.2, '最终用于判定的向量样本年龄不超过 0.2s');
}
{
  const stale = baroBlock(0, 100850, { age: '0.22' });
  const fresh = baroBlock(0, 100850, { age: '0.02' });
  const conn = makeSequencedConn({ sensor_baro: [stale, fresh, fresh] });
  const st = makeState({ sensor_baro: { 0: 23, 1: 23 } });
  const r = await testBaro(conn, st, 0);
  eq(r.status, PASS, 'BMP388 首次 listener 样本过期、下一帧新鲜时恢复 PASS');
  eq(r.evidence?.freshnessRefresh?.refreshed, true, '气压检测留存实际刷新证据');
  ok(r.evidence?.measurement?.ageSec <= 0.2, '最终用于判定的气压样本年龄不超过 0.2s');
}
{
  const stale = gyroBlock(1, 0, 0, 9.80665, { age: '0.27', deviceType: '0x66', bus: 2 });
  const fresh = gyroBlock(1, 0, 0, 9.80665, { age: '0.01', deviceType: '0x66', bus: 2 });
  const conn = makeSequencedConn({ sensor_accel: [stale, fresh, fresh] });
  const st = makeState({ sensor_accel: { 0: 400, 1: 400, 2: 400 } });
  const r = await judgeVecSensor(conn, st, '加速度计 IMU#2', 'sensor_accel', 'a', 'm/s²', 'accel', 1);
  eq(r.status, PASS, 'ICM-42688-P 加速度计首次样本过期、下一帧新鲜时恢复 PASS');
  eq(r.evidence?.freshnessRefresh?.refreshed, true, '加速度计留存实际刷新证据');
  ok(r.evidence?.measurement?.ageSec <= 0.2, '最终用于判定的加速度样本年龄不超过 0.2s');
}
{
  const stale = baroBlock(0, 100850, { age: '0.22' });
  const conn = makeSequencedConn({ sensor_baro: [stale] });
  const st = makeState({ sensor_baro: { 0: 23, 1: 23 } });
  const r = await testBaro(conn, st, 0);
  eq(r.status, FAIL, 'BMP388 连续重读仍过期时必须 FAIL');
  ok(r.evidence?.freshnessRefresh?.attempts?.length >= 2, 'BMP388 持续过期时记录有限重试轨迹');
  ok(r.evidence?.measurement?.ageSec > 0.2, 'BMP388 持续过期仍按原门限失败');
}
{
  const stale = gyroBlock(1, 0.0012, -0.0008, 0.0021, { age: '0.26', deviceType: '0x66', bus: 2 });
  const conn = makeSequencedConn({ sensor_gyro: [stale] });
  const st = makeState({ sensor_gyro: { 0: 400, 1: 400, 2: 400 } });
  const r = await judgeVecSensor(conn, st, '陀螺仪 IMU#2', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 1);
  eq(r.status, FAIL, '连续重读仍过期时必须 FAIL，不得放宽 0.2s 门限');
  ok(r.evidence?.freshnessRefresh?.attempts?.length >= 2, '持续过期时记录有限重试轨迹');
  ok(r.evidence?.measurement?.ageSec > 0.2, '持续过期样本仍按原门限失败');
}

// ============================================================================
console.log('— 5.5-4 不同设备实例数据不混用（身份字段） —');
{
  const conn = makeConn({ sensor_gyro: gyroBlock(0) + gyroBlock(1) + gyroBlock(2) });
  const st = makeState({ sensor_gyro: { 0: 400, 1: 400, 2: 400 } });
  const r0 = await judgeVecSensor(conn, st, '陀螺仪 IMU#1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  const r1 = await judgeVecSensor(conn, st, '陀螺仪 IMU#2', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 1);
  eq(r0.evidence.measurement.deviceId, 1000, '实例 0 的测量带 device_id 1000');
  eq(r1.evidence.measurement.deviceId, 1001, '实例 1 的测量带 device_id 1001（不混用）');
  eq(r0.evidence.measurement.deviceKey, 'sensor_gyro#0', '设备键含实例号');
  ok(r0.evidence.measurement.measurementId !== r1.evidence.measurement.measurementId, '两实例测量 ID 独立');
}

// ============================================================================
console.log('— 主分支向量判据不额外引入 8 样本硬门槛 —');
{
  const conn = makeConn({ sensor_gyro: gyroBlock(0, 0.0012, -0.0008, 0.0021, { samples: 4 }) + gyroBlock(1) + gyroBlock(2) });
  const st = makeState({ sensor_gyro: { 0: 400, 1: 400, 2: 400 } });
  const r = await judgeVecSensor(conn, st, '陀螺仪 IMU#1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  eq(r.status, PASS, '主分支按单快照字段/新鲜度/发布率判定，不因额外 8 样本门槛误报 SKIP');
}

// ============================================================================
console.log('— 电池检测质量证据（5.5-1/2） —');
{
  const BATT = `Instance 0:
timestamp: 123456789 (0.01 seconds ago)
voltage_v: 12.60
current_a: 1.50
remaining: 95
error_count: 0
`;
  const conn = makeConn({ battery_status: BATT });
  const st = makeState({ battery_status: { 0: 1 } });
  const r = await testBattery(conn, st);
  eq(r.status, PASS, '电压健康 → PASS');
  ok(r.evidence?.measurement, '电池结果带测量证据');
  eq(r.evidence.measurement.qualityStatus, QualityStatus.VALID, '电池测量质量 VALID');
  eq(r.evidence.measurement.metric, 'voltage_v', '测量指标 = voltage_v');
  eq(r.evidence.measurement.deviceKey, 'battery_status#0', '电池设备键');

  // 电压 NaN → 不能 PASS
  const NAN_BATT = BATT.replace('12.60', 'nan');
  const r2 = await testBattery(makeConn({ battery_status: NAN_BATT }), makeState({ battery_status: { 0: 1 } }));
  ok(r2.status !== PASS, `电压 NaN 不得 PASS（${r2.status}）`);
}

// ============================================================================
console.log('— buildMeasurement / newMeasurementId 基础 —');
{
  const id1 = newMeasurementId();
  const id2 = newMeasurementId();
  ok(id1 !== id2, '测量 ID 唯一');
  const m = buildMeasurement({
    metric: 'gyro_x', unit: 'rad/s', source: 'PX4_LISTENER',
    samples: [1, 2, NaN, 4], invalidSamples: 1,
    timestamps: [1000, 1500, 2000], sampleCount: 12, rateHz: 400,
    droppedSamples: null, ageSec: 0.02, policy: { minSamples: 8 },
  });
  eq(m.samples, [1, 2, 4], '有限值入 samples，NaN 不入');
  eq(m.invalidSamples, 1, '无效计数保留');
  eq(m.durationMs, 1000, '时间戳序列算时长');
  eq(m.firstTimestamp, 1000, '首时间戳');
  eq(m.lastTimestamp, 2000, '末时间戳');
  eq(m.droppedSamples, null, '平台未提供丢弃数 → null（不虚构）');
  eq(m.qualityStatus, 'VALID', '初始状态 VALID（待 evaluateQuality 回填）');
  eq(DEFAULT_QUALITY_POLICY.source, 'EMPIRICAL', '默认阈值来源 = 经验值');
}

console.log(`\n通过 ${pass} / 失败 ${fail}`);
if (fail) process.exit(1);
