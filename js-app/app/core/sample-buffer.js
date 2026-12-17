'use strict';

/**
 * 采样缓冲（改造计划 5.3-8）：记录样本流并统计丢包/无效/断流，
 * 不只保留最后一个值。时间序列检查（回拨/断流/采样率）由它计算。
 *
 * 时间戳语义由调用方定义（平台时间或本地到达时刻），缓冲只做统计，不判业务。
 */

/**
 * @param {{maxGapMs?: number|null}} [opts] maxGapMs = 断流判定间隔（null = 不判断流）
 */
export function createSampleBuffer({ maxGapMs = null } = {}) {
  const samples = [];   // { t, v, valid } 按到达顺序

  const api = {
    push(value, tMs = null) {
      const valid = typeof value === 'number' && Number.isFinite(value);
      samples.push({ t: typeof tMs === 'number' && Number.isFinite(tMs) ? tMs : null, v: valid ? value : null, valid });
      return valid;
    },
    pushBatch(values, tMs = null) {
      for (const v of values || []) api.push(v, tMs);
    },
    get size() { return samples.length; },
    values() { return samples.filter((s) => s.valid).map((s) => s.v); },
    reset() { samples.length = 0; },

    /**
     * @returns {{total:number, validCount:number, invalidCount:number,
     *   firstT:number|null, lastT:number|null, durationMs:number|null,
     *   rateHz:number|null, gaps:number, maxGapMsSeen:number|null, regressions:number}}
     * dropped（平台侧丢弃数）缓冲无法得知 → 不在本结构内，由调用方如实填 null。
     */
    stats() {
      const total = samples.length;
      const validList = samples.filter((s) => s.valid);
      const invalidCount = total - validList.length;
      const tsOrdered = validList.filter((s) => s.t !== null).map((s) => s.t);
      const ts = [...tsOrdered].sort((a, b) => a - b);
      let regressions = 0;
      for (let i = 1; i < tsOrdered.length; i++) if (tsOrdered[i] < tsOrdered[i - 1]) regressions++;
      let durationMs = null;
      let rateHz = null;
      let gaps = 0;
      let maxGapMsSeen = null;
      if (ts.length >= 2) {
        durationMs = ts[ts.length - 1] - ts[0];
        for (let i = 1; i < ts.length; i++) {
          const gap = ts[i] - ts[i - 1];
          if (maxGapMs !== null && gap > maxGapMs) gaps++;
          if (maxGapMsSeen === null || gap > maxGapMsSeen) maxGapMsSeen = gap;
        }
        if (durationMs > 0) rateHz = (ts.length - 1) / (durationMs / 1000);
      }
      return {
        total,
        validCount: validList.length,
        invalidCount,
        firstT: ts.length ? ts[0] : null,
        lastT: ts.length ? ts[ts.length - 1] : null,
        durationMs,
        rateHz,
        gaps,
        maxGapMsSeen,
        regressions,
      };
    },
  };
  return api;
}
