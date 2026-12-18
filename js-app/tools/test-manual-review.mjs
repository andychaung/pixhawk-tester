'use strict';

// Manual review is append-only audit evidence. It cannot override a test verdict.
import {
  createManualReviewRecord,
  appendManualReviewRecord,
  validateManualReviewRecords,
} from '../app/core/manual-review.js';

let pass = 0;
let fail = 0;
function ok(value, message) {
  if (value) pass++;
  else { fail++; console.error(`  ✗ ${message}`); }
}
function throws(fn, fragment, message) {
  try { fn(); fail++; console.error(`  ✗ ${message}（未拒绝）`); }
  catch (error) { ok(String(error.message).includes(fragment), message); }
}

const base = {
  itemId: 'gyro:0',
  action: 'WAIVER_REQUESTED',
  operator: 'operator-1',
  reason: '等待实验室复测；不改变原始判定',
};

console.log('— 人工复核记录必需字段与审批角色 —');
{
  throws(() => createManualReviewRecord({ ...base, operator: '' }, 1000), '操作员', '缺操作员拒绝');
  throws(() => createManualReviewRecord({ ...base, reason: '' }, 1000), '原因', '缺原因拒绝');
  throws(() => createManualReviewRecord({ ...base, action: 'FORCE_PASS' }, 1000), '不受支持', '未知动作拒绝');
  throws(() => createManualReviewRecord({ ...base, action: 'WAIVER_APPROVED' }, 1000), '复核人', '批准豁免必须记录复核人');
  const approved = createManualReviewRecord({ ...base, action: 'WAIVER_APPROVED', reviewer: 'reviewer-1' }, 1000);
  ok(approved.reviewer === 'reviewer-1', '批准记录保留复核人');
}

console.log('— 豁免只留痕，绝不覆盖 FAIL/PASS —');
{
  const record = createManualReviewRecord(base, 2000);
  ok(Object.isFrozen(record), '记录对象不可变');
  ok(record.auditOnly === true && record.affectsVerdict === false && record.verdictOverride === null,
    '记录明确标记 auditOnly 且禁止改判');
  const history = appendManualReviewRecord([], base, 3000);
  const next = appendManualReviewRecord(history, {
    ...base, action: 'RETEST_REQUESTED', reason: '安排复测',
  }, 4000);
  ok(history.length === 1 && next.length === 2, '追加返回新数组，不修改旧历史');
  ok(history[0].action === 'WAIVER_REQUESTED', '旧记录保持不变');
  ok(validateManualReviewRecords(next).valid, '合法审计历史通过结构验证');
  throws(() => appendManualReviewRecord(history, { ...base, id: history[0].id }, 5000),
    'ID 重复', '重复记录 ID 拒绝');
  const forged = [{ ...record, affectsVerdict: true, verdictOverride: 'PASS' }];
  ok(!validateManualReviewRecords(forged).valid, '企图改判的记录结构被拒绝');
}

console.log(`manual-review: 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
