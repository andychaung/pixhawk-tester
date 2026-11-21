'use strict';

/**
 * ArduPilot 后端门面（R15）。
 *
 * 实现分散在三个模块，这里只做转发，方便其它视图按 "ardupilot.js" 统一引用：
 *   - ap-telemetry.js：MAVLink 遥测采集（原始帧、归一化、窗口、速率、参数表）
 *   - ap-judge.js     ：统计与判据引擎（每轴判定、静止门、证据模型）
 *   - ap-tests.js     ：检测项与项目清单
 *   - ap-thresholds.js：阈值表与良品基线
 *
 * ArduPilot 没有 NSH shell，listener/uorb/bsondump 在 AP 上都不存在，
 * 传感器数据只能来自 MAVLink 消息流（PX4 路线不受影响，仍走 listener/NSH）。
 */

export {
  ApTelemetry,
  ensureApTelemetry,
  requestApStreams,
  IMU_MSG_IDS,
  MG_TO_MS2,
  MRAD_TO_RAD,
  MGAUSS_TO_GA,
  HPA_TO_PA,
} from './ap-telemetry.js';

export {
  stats,
  axisStats,
  normStats,
  motionGate,
  judgeGyro,
  judgeAccel,
  judgeMag,
  judgeBaro,
  judgeTemp,
} from './ap-judge.js';

export {
  AP_JUDGE_VERSION,
  TH,
  resolveThresholds,
  thresholdSummary,
  baselineSummary,
  AP_BASELINE,
} from './ap-thresholds.js';

export {
  buildApGroups,
  detectApTopology,
  sensorBits,
  apJudgeSummary,
  AP_WINDOW_MS,
  testApLink,
  testApFirmware,
  testApStillness,
  testApGyro,
  testApAccel,
  testApMag,
  testApBaro,
  testApTemp,
  testApImuRate,
  testApParams,
  testApKeyParams,
  testApParamRange,
  testApSensorBits,
  testApBootState,
  testApBattery,
  testApGps,
  testApCan,
} from './ap-tests.js';
