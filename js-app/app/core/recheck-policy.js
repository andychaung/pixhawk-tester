'use strict';

/**
 * 复测策略（改造计划 6.3-8）：
 *   复测结果不能直接覆盖初次结果；必须保留两次记录和最终采用规则。
 *
 * 采用规则（显式、可配置，不隐藏）：
 *   'latest' —— 以最近一次为准（默认；产线复测通常以此为准）
 *   'worst'  —— 取历史中最严重的一次（保守口径）
 * 历史无论采用哪条规则都完整保留，报告可展示每次尝试。
 */

export const ADOPT_POLICIES = Object.freeze({ LATEST: 'latest', WORST: 'worst' });
export const DEFAULT_ADOPT_POLICY = ADOPT_POLICIES.LATEST;

/** 严重度序（用于 'worst' 采用规则）：未验证(SKIP) 比 告警 更保守。 */
const SEVERITY = { FAIL: 5, ERROR: 4, SKIP: 3, WARN: 2, PASS: 1 };

export function createHistory() {
  return { attempts: new Map(), adoptPolicy: DEFAULT_ADOPT_POLICY };
}

/**
 * 记录一次检测尝试（含复测）。同一 id 的所有尝试按序保留，永不覆盖。
 */
export function recordAttempt(history, result, { nowMs = Date.now() } = {}) {
  if (!history || !result?.id) return history;
  const list = history.attempts.get(result.id) || [];
  list.push({
    attempt: list.length + 1,
    atMs: nowMs,
    status: result.status,
    reasonCode: result.reasonCode ?? null,
    reasonText: result.reasonText ?? result.detail ?? '',
    detail: result.detail ?? '',
    evidence: result.evidence ?? {},
  });
  history.attempts.set(result.id, list);
  return history;
}

/** 某检测项的完整尝试历史（初次在前）。 */
export function attemptsOf(history, id) {
  return (history?.attempts?.get(id) || []).slice();
}

/**
 * 按采用规则取最终结果记录。
 * @returns {{attempt:number, status:string, ...}|null}
 */
export function finalOf(history, id, policy = null) {
  const list = attemptsOf(history, id);
  if (!list.length) return null;
  const p = policy || history?.adoptPolicy || DEFAULT_ADOPT_POLICY;
  if (p === ADOPT_POLICIES.WORST) {
    return list.reduce((acc, a) => ((SEVERITY[a.status] ?? 0) > (SEVERITY[acc.status] ?? 0) ? a : acc));
  }
  return list[list.length - 1];
}

/** 复测概览（报告用）：哪些项复测过、各几次、最终采用状态。 */
export function summarizeHistory(history, policy = null) {
  const items = [];
  let totalAttempts = 0;
  for (const [id, list] of history?.attempts || []) {
    totalAttempts += list.length;
    if (list.length > 1) {
      items.push({
        id,
        attempts: list.length,
        statuses: list.map((a) => a.status),
        final: finalOf(history, id, policy)?.status ?? null,
        adoptedPolicy: policy || history?.adoptPolicy || DEFAULT_ADOPT_POLICY,
      });
    }
  }
  return { retriedItems: items, totalAttempts, historySize: history?.attempts?.size ?? 0 };
}
