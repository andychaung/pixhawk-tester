'use strict';

const ACTIONS = new Set([
  'ACKNOWLEDGED',
  'RETEST_REQUESTED',
  'WAIVER_REQUESTED',
  'WAIVER_APPROVED',
  'WAIVER_REJECTED',
]);
let sequence = 0;

/**
 * Create an append-only audit record for a manual review.
 * A waiver decision is recorded as workflow evidence only; it NEVER changes
 * the original test result, required flag, level verdict, or overall verdict.
 */
export function createManualReviewRecord(input, now = Date.now()) {
  const itemId = String(input?.itemId || '').trim();
  const action = String(input?.action || '').trim().toUpperCase();
  const operator = String(input?.operator || '').trim();
  const reason = String(input?.reason || '').trim();
  const reviewer = String(input?.reviewer || '').trim() || null;

  if (!itemId) throw new TypeError('人工复核记录必须指定 test item ID');
  if (!ACTIONS.has(action)) throw new TypeError('人工复核动作不受支持');
  if (!operator) throw new TypeError('人工复核记录必须填写操作员');
  if (!reason) throw new TypeError('人工复核记录必须填写原因');
  if (['WAIVER_APPROVED', 'WAIVER_REJECTED'].includes(action) && !reviewer) {
    throw new TypeError('豁免审批/驳回必须记录复核人');
  }
  const timestamp = new Date(now);
  if (!Number.isFinite(now) || Number.isNaN(timestamp.getTime())) throw new TypeError('人工复核时间无效');

  sequence += 1;
  return Object.freeze({
    id: String(input?.id || `manual-review-${now}-${sequence}`),
    itemId,
    action,
    operator,
    reviewer,
    reason,
    at: timestamp.toISOString(),
    auditOnly: true,
    affectsVerdict: false,
    verdictOverride: null,
  });
}

/** Return a new history array; existing records are never edited or removed. */
export function appendManualReviewRecord(history, input, now = Date.now()) {
  const current = Array.isArray(history) ? history : [];
  const record = createManualReviewRecord(input, now);
  if (current.some((item) => item?.id === record.id)) {
    throw new Error(`人工复核记录 ID 重复：${record.id}`);
  }
  return [...current, record];
}

export function validateManualReviewRecords(records) {
  if (!Array.isArray(records)) return { valid: false, errors: ['人工复核记录必须为数组'] };
  const errors = [];
  const ids = new Set();
  for (const [index, record] of records.entries()) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      errors.push(`records[${index}] 不是对象`);
      continue;
    }
    if (!record.id || ids.has(record.id)) errors.push(`records[${index}] ID 缺失或重复`);
    ids.add(record.id);
    if (!ACTIONS.has(record.action)) errors.push(`records[${index}] action 无效`);
    if (!record.itemId || !record.operator || !record.reason || !record.at) {
      errors.push(`records[${index}] 必需审计字段缺失`);
    }
    if (record.auditOnly !== true || record.affectsVerdict !== false || record.verdictOverride !== null) {
      errors.push(`records[${index}] 不得覆盖原始判定`);
    }
    if (['WAIVER_APPROVED', 'WAIVER_REJECTED'].includes(record.action) && !record.reviewer) {
      errors.push(`records[${index}] 豁免审批/驳回缺少复核人`);
    }
  }
  return { valid: errors.length === 0, errors };
}
