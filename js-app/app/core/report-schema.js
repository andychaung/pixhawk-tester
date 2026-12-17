'use strict';

/**
 * 报告结构定义与自检（计划 12.2 必须记录的 13 类信息 → 字段映射）。
 *
 * 字段映射：
 *   1 检测会话 ID        → sessionId
 *   2 开始/结束时间      → startedAt / endedAt
 *   3 板型号/硬件版本/身份 → board { model, hwVersion, identity }
 *   4 PX4/AP 平台        → platform
 *   5 固件/协议版本      → firmwareEnv { firmwareVersion, protocolVersion }
 *   6 软件版本/提交号/配置 → softwareEnv { appVersion, commit, configVersion }
 *   7 Profile 及阈值版本  → profileThreshold { profileId, profileVersion, thresholdVersion, judgeStamp }
 *   8 检测项 ID/级别/状态 → items[ ].id / level / status
 *   9 原始数据摘要/统计量/质量 → items[ ].evidence（measurement / quality）
 *  10 判定规则/实际阈值/单位 → judgement.ruleStamp + items[ ].threshold（6.4 结构含 unit）
 *  11 五态原因           → items[ ].reasonCode / reasonText
 *  12 复测/人工确认/操作说明 → recheckRecords / manualRecords / notes
 *  13 夹具及环境（适用时） → fixtures
 *
 * 未采集到的数据必须明确标记缺失（12.4-5）：值为 null 且列入 missingFields，
 * 绝不省略字段假装存在，也绝不只保存 PASS/FAIL 字符串（12.4-6）。
 */

export const REPORT_SCHEMA = 'pixhawk-tester/report@1';

/** 顶层必填字段（12.2 全部 13 类信息的落点）。 */
export const REPORT_REQUIRED_FIELDS = Object.freeze([
  'schema', 'sessionId', 'startedAt', 'endedAt',
  'board', 'platform', 'firmwareEnv', 'softwareEnv', 'profileThreshold',
  'items', 'statistics', 'judgement', 'levels',
  'recheckRecords', 'manualRecords', 'notes', 'fixtures',
  'missingFields',
]);

/** 检测项允许的终态（计划 6.2 五态 + 聚合层 INCOMPLETE 仅用于整体，不入 item）。 */
export const ITEM_STATUSES = Object.freeze(['PASS', 'WARN', 'FAIL', 'SKIP', 'ERROR']);

/**
 * 报告结构自检。返回问题列表（空 = 合格）；测试与终审用。
 */
export function validateReport(report) {
  const issues = [];
  if (!report || typeof report !== 'object') return ['报告不是对象'];
  if (report.schema !== REPORT_SCHEMA) issues.push(`schema 非法：${String(report.schema)}`);
  for (const f of REPORT_REQUIRED_FIELDS) {
    if (!(f in report)) issues.push(`缺顶层字段：${f}`);
  }
  if (!Array.isArray(report.items)) {
    issues.push('items 不是数组');
  } else {
    const ids = new Set();
    for (const it of report.items) {
      if (!it.id) issues.push('检测项缺 id');
      else if (ids.has(it.id)) issues.push(`检测项 id 重复：${it.id}`);
      else ids.add(it.id);
      if (!it.level) issues.push(`检测项缺 level：${it.id || '?'}`);
      if (!ITEM_STATUSES.includes(it.status)) issues.push(`检测项状态非法：${it.id}=${String(it.status)}`);
      if (!it.reasonCode) issues.push(`检测项缺 reasonCode：${it.id || '?'}`);
      if (it.reasonText === undefined || it.reasonText === null) issues.push(`检测项缺 reasonText：${it.id || '?'}`);
    }
  }
  if (!Array.isArray(report.missingFields)) issues.push('missingFields 不是数组（未采集数据无处标记，违反 12.4-5）');
  return issues;
}
