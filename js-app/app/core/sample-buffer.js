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
      let regressions = 0;
      let duplicates = 0;
      let gaps = 0;
      let maxGapMsSeen = null;
      let durationMs = null;
      let rateHz = null;

      // Evaluate continuity in arrival order; sorting would hide timestamp regressions.
      for (let i = 1; i < tsOrdered.length; i++) {
        const delta = tsOrdered[i] - tsOrdered[i - 1];
        if (delta < 0) {
          regressions++;
          continue;
        }
        if (delta === 0) {
          duplicates++;
          continue;
        }
        if (maxGapMsSeen === null || delta > maxGapMsSeen) maxGapMsSeen = delta;
        if (maxGapMs !== null && delta > maxGapMs) gaps++;
      }

      if (tsOrdered.length >= 2 && regressions === 0 && duplicates === 0) {
        durationMs = tsOrdered[tsOrdered.length - 1] - tsOrdered[0];
        if (durationMs > 0) rateHz = (tsOrdered.length - 1) / (durationMs / 1000);
      }

      return {
        total,
        validCount: validList.length,
        invalidCount,
        firstT: tsOrdered.length ? tsOrdered[0] : null,
        lastT: tsOrdered.length ? tsOrdered[tsOrdered.length - 1] : null,
        durationMs,
        rateHz,
        gaps,
        maxGapMsSeen,
        regressions,
        duplicates,
        continuityEvaluated: maxGapMs !== null,
        rateValid: regressions === 0 && duplicates === 0 && rateHz !== null,
      };
    },
  };
  return api;
}
