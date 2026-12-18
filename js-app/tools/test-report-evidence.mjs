'use strict';

// 离线自检：检测报告与证据追溯（工程化改造计划 阶段 8 / 计划 12）。
// 12.2 报告必须记录 13 类信息；12.3 JSON + HTML 双格式且保留既有导出；
// 12.4 证据完整性：原始/结论分开、重判不篡改、哈希识别修改、缺失明确标记、
//      不能只存 PASS/FAIL 字符串。

import { createSession, endSession, isOpen } from '../app/core/test-session.js';
import { createEvidenceStore, canonicalJson, sha256Hex } from '../app/core/evidence-store.js';
import { REPORT_SCHEMA, REPORT_REQUIRED_FIELDS, validateReport, ITEM_STATUSES } from '../app/core/report-schema.js';
import { buildReport, sealReport, verifySealedReport, buildReportHtml } from '../app/core/report-builder.js';
import { createHistory, recordAttempt } from '../app/core/recheck-policy.js';
import { sealEvidencePayload, verifyEvidenceJson } from '../app/core/evidence-integrity.js';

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

console.log('— 检测会话（12.2-1/2） —');
{
  const s = createSession({ port: 'COM3' });
  ok(!!s.sessionId && s.sessionId.length >= 8, '会话 ID 非空');
  ok(!!s.startedAt, '开始时间存在');
  eq(s.endedAt, null, '进行中结束时间为 null');
  ok(isOpen(s), 'isOpen=true');
  eq(s.meta.port, 'COM3', '会话 meta 保留');
  endSession(s, '2026-12-17T09:00:00.000Z');
  eq(s.endedAt, '2026-12-17T09:00:00.000Z', '结束时间写入');
  endSession(s, '2026-12-17T10:00:00.000Z');
  eq(s.endedAt, '2026-12-17T09:00:00.000Z', '结束幂等：不覆盖首记');
  ok(!isOpen(s), 'isOpen=false');
  const s2 = createSession();
  ok(s2.sessionId !== s.sessionId, '会话 ID 唯一');
}

console.log('— 证据存储（12.4） —');
{
  const store = createEvidenceStore();
  store.putRaw('gyro:0/samples', { n: 100, mean: 0.001 });
  ok(store.hasRaw('gyro:0/samples'), '原始证据写入');
  let threw = false;
  try { store.putRaw('gyro:0/samples', { n: 999, mean: 9 }); } catch (e) { threw = String(e.message).includes('不可覆盖'); }
  ok(threw, '12.4-2：原始证据二次写入被拒绝（重判不得篡改）');
  ok(Object.isFrozen(store.getRaw('gyro:0/samples')), '原始证据深度冻结');
  store.appendVerdict('gyro:0/samples', { attempt: 1, status: 'PASS' });
  store.appendVerdict('gyro:0/samples', { attempt: 2, status: 'WARN' });
  eq(store.getVerdicts('gyro:0/samples').length, 2, '判定记录追加不覆盖');
  const snap = store.snapshot();
  ok('gyro:0/samples' in snap.raw && 'gyro:0/samples' in snap.verdicts, '12.4-1：原始与结论分仓保存（互不覆盖）');
  eq(snap.raw['gyro:0/samples'].n, 100, '判定追加后原始测量原样');
  const h1 = await store.hashes();
  ok(/^[0-9a-f]{64}$/.test(h1.raw) && /^[0-9a-f]{64}$/.test(h1.verdicts), '两仓均有 SHA-256');
  store.appendVerdict('gyro:0/samples', { attempt: 3, status: 'FAIL' });
  const h2 = await store.hashes();
  eq(h2.raw, h1.raw, '追加判定不改原始仓哈希');
  ok(h2.verdicts !== h1.verdicts, '判定仓哈希随内容变化（可识别修改）');
}
{
  const a = canonicalJson({ b: 1, a: { d: 2, c: 3 } });
  const b = canonicalJson({ a: { c: 3, d: 2 }, b: 1 });
  eq(a, b, '规范化 JSON 键序无关（哈希稳定前提）');
  const h1 = await sha256Hex('x');
  const h2 = await sha256Hex('x');
  const h3 = await sha256Hex('y');
  eq(h1, h2, '同内容同哈希');
  ok(h1 !== h3 && /^[0-9a-f]{64}$/.test(h1), '不同内容不同哈希（hex 64）');
}

// --------------------------------------------------------------------------
// 报告组装
// --------------------------------------------------------------------------
function mkResult(id, level, status, extra = {}) {
  return {
    id, label: `检测项 ${id}`, level, status, required: true, duration: 0.4,
    reasonCode: { PASS: 'ALL_CHECKS_PASSED', WARN: 'WARN_RECORDED', FAIL: 'CHECK_FAILED', SKIP: 'SKIPPED', ERROR: 'EXECUTION_ERROR' }[status],
    reasonText: `${id} 的原因说明`, detail: `${id} 详情`, groupLabel: '组',
    evidence: null, threshold: null, ...extra,
  };
}

const TH64 = {
  metric: 'gyro.noise', unit: 'rad/s', warning: 0.05, failure: 0.15,
  source: 'EMPIRICAL', validationStatus: 'UNVERIFIED', profileVersion: '1.0.0',
};

console.log('— 报告组装（12.2 十三类信息） —');
const session = createSession({ port: 'COM3' });
endSession(session, '2026-12-17T09:30:00.000Z');
const history = createHistory();
recordAttempt(history, mkResult('gyro:0', 'deep', 'FAIL'));
recordAttempt(history, { ...mkResult('gyro:0', 'deep', 'WARN'), reasonText: '复读降级' });

const fullResults = [
  mkResult('boot:dmesg', 'basic', 'PASS'),
  mkResult('storage:sd', 'basic', 'SKIP', { required: false, reasonText: '未安装该器件' }),
  mkResult('gyro:0', 'deep', 'FAIL', {
    threshold: TH64,
    evidence: { measurement: { sampleCount: 100, mean: 0.2 }, quality: { status: 'OK', ageSec: 0.4 } },
  }),
  mkResult('accel6', 'dynamic', 'PASS'),
];
const fullState = {
  firmwareType: 'px4',
  firmware: { label: 'PX4 v1.15.2', board: 'v6x', evidence: ['ver all'] },
  hwVersion: 'V6X-001',
  profile: { profileId: 'zettatree-v6x', profileVersion: '1.0.0', configured: true },
  inventoryDiff: {
    confirmed: true, note: 'profile inventory confirmed',
    matched: [{ type: 'gyro', instance: 0 }], missing: [], extra: [],
  },
  sensorIdentityInventory: {
    'gyro#0': { topic: 'sensor_gyro', instance: 0, deviceId: 12345, physicalToken: 'device:12345' },
  },
  sensorIdentityEvents: [{
    slotKey: 'sensor_gyro#0', at: '2026-12-17T09:10:00.000Z',
    previous: { deviceId: 111 }, current: { deviceId: 12345 },
  }],
  manualReviewRecords: [{ at: '2026-12-18T01:00:00.000Z', itemId: 'gyro:0', action: 'WAIVER_REQUESTED', operator: 'operator-1', reason: '等待实验室复测；不改变原始判定' }],
  resultHistory: history,
};
const fullOpts = {
  appVersion: '2.0.1', commit: 'abc1234', configVersion: 'profile-1.0.0',
  protocolVersion: 'uorb+nsh', thresholdVersion: 'ap-baseline-v1', judgeStamp: 'R17',
  fixtures: { canLoopback: '跳线', applicable: true },
  manualRecords: [{ test: 'buzzer', status: 'PASS', at: '2026-12-17T09:20:00Z' }],
  notes: '操作员 A',
  planItems: [
    { id: 'boot:dmesg', level: 'basic', required: true },
    { id: 'storage:sd', level: 'basic', required: false },
    { id: 'gyro:0', level: 'deep', required: true },
    { id: 'accel6', level: 'dynamic', required: true },
    { id: 'mag360', level: 'dynamic', required: true },
  ],
  evidenceHashes: { raw: 'a'.repeat(64), verdicts: 'b'.repeat(64) },
  executionPlan: [
    { id: 'boot:dmesg', selected: true, executionStatus: 'PASS', required: true },
    { id: 'storage:sd', selected: false, executionStatus: 'NOT_SELECTED', required: false },
    { id: 'gyro:0', selected: true, executionStatus: 'FAIL', required: true },
    { id: 'mag360', selected: true, executionStatus: 'NOT_RUN', required: true },
  ],
};
const report = buildReport(session, fullResults, fullState, fullOpts);

{
  eq(report.schema, REPORT_SCHEMA, 'schema 正确');
  eq(report.sessionId, session.sessionId, '12.2-1 会话 ID');
  eq(report.startedAt, session.startedAt, '12.2-2 开始时间');
  eq(report.endedAt, session.endedAt, '12.2-2 结束时间');
  eq(report.board.model, 'v6x', '12.2-3 板型号');
  eq(report.board.hwVersion, 'V6X-001', '12.2-3 硬件版本');
  eq(report.board.identity.profileId, 'zettatree-v6x', '12.2-3 设备身份');
  eq(report.platform, 'px4', '12.2-4 平台');
  eq(report.firmwareEnv.firmwareVersion, 'PX4 v1.15.2', '12.2-5 固件版本');
  eq(report.firmwareEnv.protocolVersion, 'uorb+nsh', '12.2-5 协议版本');
  eq(report.softwareEnv.appVersion, '2.0.1', '12.2-6 软件版本');
  eq(report.softwareEnv.commit, 'abc1234', '12.2-6 提交号');
  eq(report.softwareEnv.configVersion, 'profile-1.0.0', '12.2-6 配置版本');
  eq(report.profileThreshold.profileVersion, '1.0.0', '12.2-7 Profile 版本');
  eq(report.profileInventory.diff.confirmed, true, '报告保留 Profile 清单确认状态');
  eq(report.sensorIdentity.inventory[0].deviceId, 12345, '报告保留逐实例物理身份观测');
  eq(report.sensorIdentity.changes.length, 1, '报告保留会话内身份变化事件');
  eq(report.executionPlan[1].executionStatus, 'NOT_SELECTED', '报告区分未选择项目');
  eq(report.executionPlan[3].executionStatus, 'NOT_RUN', '报告区分已选择但未执行项目');
  eq(report.manualRecords[0].action, 'WAIVER_REQUESTED', '报告保留人工豁免申请审计记录');
  eq(report.manualRecords[0].reason, '等待实验室复测；不改变原始判定', '人工复核原因保留且不改判');
  eq(report.profileThreshold.thresholdVersion, 'ap-baseline-v1', '12.2-7 阈值版本');
  eq(report.judgement.ruleStamp, 'R17', '12.2-10 判定规则版本');
  eq(report.missingFields.length, 0, `全量信息无缺失（实际：${report.missingFields.join(',')}）`);

  const gyro = report.items.find((i) => i.id === 'gyro:0');
  eq(gyro.level, 'deep', '12.2-8 检测级别');
  eq(gyro.status, 'FAIL', '12.2-8 执行状态');
  eq(gyro.reasonCode, 'CHECK_FAILED', '12.2-11 原因码');
  ok(!!gyro.reasonText, '12.2-11 原因文本');
  eq(gyro.threshold.unit, 'rad/s', '12.2-10 阈值带单位（6.4 结构）');
  eq(gyro.threshold.validationStatus, 'UNVERIFIED', '阈值验证状态透传');
  eq(gyro.evidence.measurement.sampleCount, 100, '12.2-9 原始数据摘要');
  eq(gyro.evidence.quality.status, 'OK', '12.2-9 数据质量');
  ok(JSON.stringify(gyro).length > 80, '12.2-6：不是只存 PASS/FAIL 字符串');

  eq(report.recheckRecords['gyro:0'].length, 2, '12.2-12 复测记录（2 次尝试）');
  eq(report.manualRecords.length, 1, '12.2-12 人工确认记录');
  eq(report.notes, '操作员 A', '12.2-12 操作说明');
  eq(report.fixtures.canLoopback, '跳线', '12.2-13 测试夹具');

  eq(report.statistics.total, 4, '统计总数');
  eq(report.statistics.byStatus.FAIL, 1, '统计 FAIL 数');
  eq(report.levels.levels.basic.overall, 'PASS', '基础级独立结论');
  eq(report.levels.levels.deep.overall, 'FAIL', '深度级独立结论');
  eq(report.levels.levels.dynamic.executed, 1, '高级级执行数');
  eq(report.levels.fullCompletion, false, '存在计划未执行项 → 不宣称全项完成（mag360 未执行）');
  ok(Array.isArray(report.levels.notExecutedLevels), '未执行级别列表存在');

  const issues = validateReport(report);
  eq(issues, [], `报告结构自检通过（实际：${issues.join('；')}）`);
  for (const f of REPORT_REQUIRED_FIELDS) ok(f in report, `必填字段存在：${f}`);
}

console.log('— 缺失数据明确标记（12.4-5） —');
{
  const openSession = createSession();
  const minimal = buildReport(openSession, [mkResult('boot:dmesg', 'basic', 'PASS')], {}, {});
  eq(minimal.endedAt, null, '未结束 → null');
  ok(minimal.missingFields.includes('endedAt'), 'endedAt 缺失被标记');
  ok(minimal.missingFields.includes('board.model'), 'board.model 缺失被标记');
  ok(minimal.missingFields.includes('softwareEnv.commit'), 'commit 缺失被标记');
  ok(minimal.missingFields.includes('fixtures'), 'fixtures 缺失被标记');
  ok(minimal.missingFields.includes('profileThreshold.thresholdVersion'), '阈值版本缺失被标记');
  eq(minimal.board.model, null, '缺失字段值为 null（不虚构）');
  ok(minimal.missingFields.includes('executionPlan'), '缺少执行计划时明确标记不可区分未选择/未执行');
  const issues = validateReport(minimal);
  eq(issues, [], '缺失版报告结构仍合格');
}
{
  const noLevel = buildReport(session, [mkResult('x', undefined, 'PASS')], fullState, fullOpts);
  ok(noLevel.missingFields.some((f) => f.startsWith('items.') && f.endsWith('.level')), '缺 level 的项被逐项标记');
}

console.log('— 报告封印（12.4-3 哈希识别修改） —');
{
  const r = buildReport(session, fullResults, fullState, fullOpts);
  await sealReport(r);
  ok(/^[0-99a-f]{64}$|^[0-9a-f]{64}$/.test(r.hashes.reportSha256), '报告 SHA-256 存在');
  eq((await verifySealedReport(r)).status, 'VERIFIED', '封印后报告摘要可验证');
  const originalDigest = r.hashes.reportSha256;
  await sealReport(r);
  eq((await verifySealedReport(r)).status, 'VERIFIED', '重复封印保持幂等且可验证');
  eq(r.hashes.reportSha256, originalDigest, '重复封印不把旧摘要纳入新摘要');
  const again = await sealReport(buildReport(session, fullResults, fullState, fullOpts));
  eq(again.hashes.reportSha256, r.hashes.reportSha256, '同内容同哈希（可复算）');
  const tampered = buildReport(session, fullResults, fullState, fullOpts);
  tampered.items[0].status = 'FAIL';
  await sealReport(tampered);
  ok(tampered.hashes.reportSha256 !== r.hashes.reportSha256, '篡改后哈希变化（可识别）');
  const changedAfterSeal = { ...r, items: r.items.map((it, i) => i ? it : { ...it, status: 'FAIL' }) };
  eq((await verifySealedReport(changedAfterSeal)).status, 'INTEGRITY_MISMATCH', '封印后修改内容会被验证器检出');
  eq((await verifySealedReport({ ...r, hashes: { algorithm: 'SHA-1', reportSha256: 'abc' } })).status,
    'INVALID_INTEGRITY_METADATA', '不支持的摘要算法或格式明确拒绝');
  eq((await verifySealedReport({ ...r, hashes: { ...r.hashes, scope: 'untrusted-scope' } })).status,
    'INVALID_INTEGRITY_METADATA', '未知摘要范围明确拒绝');
  eq((await verifySealedReport({})).status, 'UNSEALED', '未封印报告不伪装成已验证');
}

console.log('— HTML 报告（12.3 用户可读、与 JSON 同源） —');
{
  const r = buildReport(session, fullResults, fullState, fullOpts);
  await sealReport(r);
  const html = buildReportHtml(r);
  ok(html.startsWith('<doctype') || html.startsWith('<!doctype'), '完整 HTML 文档');
  ok(html.includes(r.sessionId), '含会话 ID');
  ok(html.includes('基础检测') && html.includes('深度检测') && html.includes('高级动态检测'), '三级分别展示');
  ok(html.includes('完成率'), '三级完成率展示（10.4-4）');
  ok(html.includes('不能宣称全项目完成'), '未完成项警示（10.4-3）');
  ok(html.includes('CHECK_FAILED'), '单项原因码可见');
  ok(html.includes('gyro.noise'), '展开可见阈值 metric');
  ok(html.includes('<details'), '单项证据可展开（13.5 预告）');
  ok(html.includes(r.hashes.reportSha256), '含报告哈希');
  ok(html.includes(r.evidenceHashes.raw), '含证据仓哈希');
  ok(html.includes('逐实例传感器身份与变化记录'), 'HTML 展示逐实例身份与变化记录');
  ok(html.includes('12345'), 'HTML 展示已观测 device_id');
  ok(html.includes('NOT_SELECTED') && html.includes('NOT_RUN'), 'HTML 区分未选择与已选择未执行');
  ok(html.includes('WAIVER_REQUESTED') && html.includes('不改变原始判定'), 'HTML 展示人工复核/豁免申请且不覆盖判定');
}
{
  const openSession = createSession();
  const minimal = buildReport(openSession, [mkResult('x', 'basic', 'PASS', { detail: '<script>alert(1)</script>' })], {}, {});
  const html = buildReportHtml(minimal);
  ok(html.includes('未采集'), '缺失数据在 HTML 明示未采集');
  ok(!html.includes('<script>alert(1)</script>'), '用户内容不落原始 HTML（防注入）');
  ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), '用户内容已转义');
}


console.log('— evidence@1 兼容性与完整性（版本/结构/篡改） —');
{
  const base = {
    schema: 'pixhawk-tester/evidence@1',
    schemaExtensions: ['sensor-identity-inventory@1', 'sensor-identity-events@1', 'profile-inventory-diff@1', 'execution-plan@1', 'manual-review-records@1'],
    generatedAt: '2026-12-18T00:00:00.000Z',
    summary: { total: 2, pass: 1, warn: 1, fail: 0, skip: 0 },
    items: [{ id: 'gyro:0', status: 'PASS' }, { id: 'accel:0', status: 'WARN' }],
    sensorIdentityEvents: [],
    manualReviewRecords: [{ id: 'review-1', itemId: 'gyro:0', action: 'WAIVER_REQUESTED', operator: 'operator-1', reason: '等待复测；不改变原始判定', at: '2026-12-18T01:00:00.000Z', auditOnly: true, affectsVerdict: false, verdictOverride: null }],
  };
  const sealedText = await sealEvidencePayload(base);
  const verified = await verifyEvidenceJson(sealedText);
  eq(verified.status, 'VERIFIED', '新报告封印后可验证');
  eq(verified.verified, true, '新报告 SHA-256 验证通过');
  eq(verified.counts.total, 2, '验证返回统计');
  eq((await verifyEvidenceJson(sealedText)).status, 'VERIFIED', '人工复核扩展纳入已知 Schema 扩展');
  const forgedReview = JSON.parse(sealedText);
  forgedReview.manualReviewRecords[0].affectsVerdict = true;
  eq((await verifyEvidenceJson(JSON.stringify(forgedReview))).status, 'INVALID_STRUCTURE',
    '人工复核证据企图改判时拒绝封印/校验');

  const reordered = JSON.parse(sealedText);
  const reorderedText = JSON.stringify({
    integrity: reordered.integrity,
    items: reordered.items,
    summary: reordered.summary,
    generatedAt: reordered.generatedAt,
    sensorIdentityEvents: reordered.sensorIdentityEvents,
    schemaExtensions: reordered.schemaExtensions,
    schema: reordered.schema,
  });
  eq((await verifyEvidenceJson(reorderedText)).status, 'VERIFIED',
    'JSON 键顺序/空白变化不影响规范化摘要');

  const tampered = JSON.parse(sealedText);
  tampered.items[0].status = 'FAIL';
  eq((await verifyEvidenceJson(JSON.stringify(tampered))).status, 'INTEGRITY_MISMATCH',
    '修改证据内容后摘要不匹配');

  const legacy = { ...base };
  const legacyResult = await verifyEvidenceJson(JSON.stringify(legacy));
  eq(legacyResult.status, 'LEGACY_UNVERIFIED', '旧版无摘要报告仍可读取但明确未验证');
  eq(legacyResult.readable, true, '旧版报告可读取');

  const oldScopeBody = { ...base };
  const oldScopeDigest = await sha256Hex(JSON.stringify(oldScopeBody));
  const oldScopeText = JSON.stringify({
    ...oldScopeBody,
    integrity: {
      algorithm: 'SHA-256',
      scope: 'JSON.stringify(payload_without_integrity)',
      digest: oldScopeDigest,
    },
  });
  eq((await verifyEvidenceJson(oldScopeText)).status, 'VERIFIED',
    '旧版 insertion-order 摘要格式继续兼容读取');

  const unknown = { ...base, schemaExtensions: [...base.schemaExtensions, 'future-extension@9'] };
  const unknownResult = await verifyEvidenceJson(await sealEvidencePayload(unknown));
  eq(unknownResult.status, 'VERIFIED_WITH_UNKNOWN_EXTENSIONS', '未知扩展不阻断摘要验证');
  eq(unknownResult.semanticCompatible, false, '未知扩展明确标记语义不兼容');

  const badDigest = JSON.parse(sealedText);
  badDigest.integrity.digest = 'abcd';
  eq((await verifyEvidenceJson(JSON.stringify(badDigest))).status, 'INVALID_INTEGRITY_METADATA',
    '摘要长度错误被拒绝');

  const missingCount = { ...base, summary: { pass: 1 } };
  let rejected = false;
  try { await sealEvidencePayload(missingCount); } catch (e) { rejected = String(e.message).includes('summary.total'); }
  ok(rejected, '缺少 summary.total 时拒绝封印');

  const badStructure = { ...base, summary: { total: 3 } };
  rejected = false;
  try { await sealEvidencePayload(badStructure); } catch (e) { rejected = String(e.message).includes('数量不一致'); }
  ok(rejected, '封印前检查 summary.total 与 items 一致');

  const duplicate = { ...base, items: [...base.items, { id: 'gyro:0', status: 'FAIL' }], summary: { total: 3 } };
  rejected = false;
  try { await sealEvidencePayload(duplicate); } catch (e) { rejected = String(e.message).includes('重复'); }
  ok(rejected, '重复检测项 ID 不允许封印');

  const unsupported = { ...base, schema: 'pixhawk-tester/evidence@2' };
  eq((await verifyEvidenceJson(JSON.stringify(unsupported))).status, 'UNSUPPORTED_SCHEMA',
    '未知主 schema 版本明确拒绝解释');
}

console.log(`\nreport-evidence: 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
