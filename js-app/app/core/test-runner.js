'use strict';

/**
 * 统一检测执行器（计划 11.3 / 11.4）。
 *
 * 状态语义（计划 6.2，本执行器是唯一出口）：
 *   - SKIP（未安装/不适用/缺数据待复测）与 ERROR（超时/程序异常）独立成态，绝不映射 PASS；
 *   - 超时策略（11.3-4）：item.timeoutMs 显式声明；缺省 DEFAULT_ITEM_TIMEOUT_MS 兜底
 *     （0 表示不设兜底）。超时记 ERROR / reasonCode TIMEOUT——程序执行状态，非硬件故障；
 *     迟到完成的结果直接丢弃，不覆盖已上报结论。
 *   - 取消（11.3-10）由调用方 isAborted 在项间检查，未执行项保持未测（不产生结果）。
 *   - 执行前后状态记录（11.3-7）：normalizeResult 归一 + recordAttempt 入历史
 *     （复测只增不覆盖，11.4-5 的证据隔离由此保证）。
 */

import { normalizeResult } from './result-model.js';
import { createHistory, recordAttempt } from './recheck-policy.js';

/** 缺省兜底超时（毫秒）。检测项多为 shell 读取，60 s 远大于正常耗时。 */
export const DEFAULT_ITEM_TIMEOUT_MS = 60000;

/**
 * 执行单个检测项并归一入史。
 * @returns {Promise<{final:object, execError:Error|null}>}
 */
export async function executeItem(item, conn, state, { timeoutMs } = {}) {
  const t0 = performance.now();
  // 超时策略（11.3-4）：调用参数 > item.timeoutMs 声明 > 缺省兜底；0 = 不设超时
  const limit = timeoutMs ?? item.timeoutMs ?? DEFAULT_ITEM_TIMEOUT_MS;
  let timer = null;
  let result;
  let execError = null;
  try {
    const runPromise = (async () => {
      if (item.skip) return { name: item.label, status: 'SKIP', detail: item.skip };
      return await item.run(conn, state);
    })();
    if (limit > 0) {
      result = await Promise.race([
        runPromise,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(Object.assign(new Error(`执行超过 ${limit} ms`), { timeout: true }));
          }, limit);
        }),
      ]);
      // 超时后迟到的完成/失败不得再产生任何副作用（结果不覆盖、异常不外泄）
      runPromise.then(() => {}, () => {});
    } else {
      result = await runPromise;
    }
  } catch (err) {
    execError = err;
    const isTimeout = !!err?.timeout;
    result = {
      name: item.label,
      status: 'ERROR',
      reasonCode: isTimeout ? 'TIMEOUT' : 'EXEC_ERROR',
      reasonText: String(err?.message || err),
      detail: isTimeout
        ? `检测执行超时（${limit} ms）——程序执行状态（非硬件故障），请复测`
        : `检测程序异常（非硬件故障）：${err?.message || err}`,
      evidence: { error: String(err?.stack || err) },
    };
  } finally {
    if (timer) clearTimeout(timer);
  }

  const duration = (performance.now() - t0) / 1000;
  const final = normalizeResult({
    ...result,
    id: item.id,
    groupId: item.groupId,
    groupLabel: item.groupLabel,
    label: item.label,
    duration,
    required: item.required ?? (item.default === true),
    level: item.level,
    preconditions: item.preconditions ?? [],
  });
  state.resultHistory ||= createHistory();
  recordAttempt(state.resultHistory, final);
  return { final, execError };
}
