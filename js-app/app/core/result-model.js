'use strict';

/**
 * 统一结果模型（改造计划 6.2 / 6.3-7）。
 *
 * 状态语义（计划 6.2）：
 *   PASS  —— 检测正常完成
 *   WARN  —— 发现需要关注的问题，但不足以判坏
 *   FAIL  —— 检测完成且确认异常
 *   SKIP  —— 当前条件不适用或无法验证
 *   ERROR —— 检测程序执行错误（内部执行状态，绝不得映射为 PASS；
 *            硬件是否故障必须另行判定）
 *
 * 每个结果必须带 reasonCode / reasonText / evidence（计划 6.3-7）：
 * 源头缺失时由 normalizeResult 兜底补齐，保证出口一致。
 */

export const ResultStatus = Object.freeze({
  PASS: 'PASS',
  WARN: 'WARN',
  FAIL: 'FAIL',
  SKIP: 'SKIP',
  ERROR: 'ERROR',
});

export const TERMINAL_STATUSES = new Set(Object.values(ResultStatus));

const DEFAULT_REASON_CODE = Object.freeze({
  PASS: 'ALL_CHECKS_PASSED',
  WARN: 'WARN_RECORDED',
  FAIL: 'CHECK_FAILED',
  SKIP: 'SKIPPED',
  ERROR: 'EXECUTION_ERROR',
});

export function isTerminalStatus(status) {
  return TERMINAL_STATUSES.has(status);
}

/**
 * 结果出口归一：补齐 reasonCode / reasonText / evidence，透传既有字段。
 * 已带 reasonCode 的结果原样保留（源头给了更精确的码，不覆盖）。
 */
export function normalizeResult(result) {
  const status = result?.status;
  const reasonCode = result?.reasonCode
    || DEFAULT_REASON_CODE[status]
    || 'UNKNOWN_STATUS';
  return {
    ...result,
    status,
    reasonCode,
    reasonText: result?.reasonText ?? result?.detail ?? '',
    evidence: result?.evidence ?? {},
  };
}

/** 结构自检：返回问题列表（空 = 合格）。测试与终审用。 */
export function validateResult(result) {
  const issues = [];
  if (!result || typeof result !== 'object') return ['结果不是对象'];
  if (!isTerminalStatus(result.status)) issues.push(`状态非法：${String(result.status)}`);
  if (!result.reasonCode) issues.push('缺 reasonCode');
  if (!result.reasonText) issues.push('缺 reasonText');
  if (!result.evidence || typeof result.evidence !== 'object') issues.push('缺 evidence');
  return issues;
}
