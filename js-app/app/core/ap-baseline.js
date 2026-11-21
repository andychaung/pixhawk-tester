'use strict';

/**
 * 实测良品基线（ArduPilot 路线，可选）。
 *
 * 现状：**未采集**。没有基线时，全部判据走「器件规格通道」（ap-thresholds.js 里的
 * spec 值），基线只是把可疑线与噪声线收紧，不会放松判坏线。
 *
 * 采集方法（不需要额外的上位机）：
 *   1. 在若干块「已知良品」上跑一遍基础检测（ArduPilot 固件）；
 *   2. 每轮结束点「导出证据 JSON」，得到该板各指标的统计量；
 *   3. 把多块板的统计量汇总（同一指标取跨板均值与跨板标准差），
 *      按下面的结构填进本文件；
 *   4. 重新打包后，判据自动切到「规格 + 基线」双轨（见 ap-thresholds.js）。
 *
 * 每个指标的结构固定为 { mean, std, n }：
 *   mean —— 多块良品该指标的均值
 *   std  —— 多块良品该指标的跨板标准差（不是单板内的采样标准差）
 *   n    —— 参与统计的板数
 *
 * 指标含义（都是"板子静置在台面上"的稳态量）：
 *   gyroBias  —— 每轴静止零偏绝对值（rad/s）
 *   gyroNoise —— 每轴静止噪声 σ（rad/s）
 *   accelNorm —— 静置 |a|（m/s²）
 *   accelNoise—— 静置 |a| 的 σ（m/s²）
 *   magNorm   —— 静置 |m|（Gauss）
 *   magNoise  —— 静置 |m| 的 σ（Gauss）
 *   baroNoise —— 静置气压 σ（Pa）
 */

export const AP_BASELINE = {
  capturedAt: null,
  boards: 0,
  note: '未采集良品基线：判据走器件规格通道（阈值来自器件 datasheet 与 MAVLink 线序）。',
  gyroBias: null,
  gyroNoise: null,
  accelNorm: null,
  accelNoise: null,
  magNorm: null,
  magNoise: null,
  baroNoise: null,
};

/** 基线是否可用（至少有一项统计量）。 */
export function baselineAvailable(baseline = AP_BASELINE) {
  if (!baseline) return false;
  return ['gyroBias', 'gyroNoise', 'accelNorm', 'accelNoise', 'magNorm', 'magNoise', 'baroNoise']
    .some((k) => {
      const s = baseline[k];
      return s && Number.isFinite(Number(s.mean)) && Number.isFinite(Number(s.std));
    });
}

/** 基线摘要（一行文字），写进界面与报告，让每条结论都能说清依据。 */
export function baselineSummary(baseline = AP_BASELINE) {
  if (!baselineAvailable(baseline)) {
    return `良品基线：未采集（判据依据 = 器件规格 ${baseline?.note || ''}）`;
  }
  const items = [];
  for (const k of ['gyroBias', 'gyroNoise', 'accelNorm', 'accelNoise', 'magNorm', 'magNoise', 'baroNoise']) {
    const s = baseline[k];
    if (s && Number.isFinite(Number(s.mean))) {
      items.push(`${k} ${Number(s.mean).toFixed(4)}±${Number(s.std).toFixed(4)}（n=${s.n ?? '?'}）`);
    }
  }
  return `良品基线：${baseline.capturedAt || '未标注日期'}，${baseline.boards || '?'} 块 —— ${items.join('；')}`;
}
