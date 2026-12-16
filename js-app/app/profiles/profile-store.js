'use strict';

// ============================================================================
// Profile 加载与版本管理（验收：完成配置加载与校验模块 / 版本可追溯）
//
// 追溯四问的查询入口：
//   当前用哪个 Profile 版本      → getProfileVersion(id)
//   当前用哪个检测方案版本        → getCriteriaVersion(id)（关联 ap-thresholds 判据版本）
//   修改了什么 / 谁批准的          → getChangeLog(id)
//   哪批产品用了这个版本          → listBatches(id) + recordBatchUsage()（产线写入）
// ============================================================================

import { HARDWARE_ASSETS } from './hardware-assets.js';
import { validateProfileSet, PROFILE_SCHEMA_VERSION } from './profile-schema.js';

let cache = null;
const batchUsage = new Map();   // profileId -> [{ batch, profileVersion, at }]

/** 加载并校验内置 Profile 集合；非法配置直接抛错（不允许带病上线）。 */
export function loadProfiles({ force = false } = {}) {
  if (cache && !force) return cache;
  const list = HARDWARE_ASSETS.map((p) => structuredClone(p));
  const errs = validateProfileSet(list);
  if (errs.length) {
    throw new Error(`Profile 配置校验失败（${errs.length} 项）：\n` + errs.join('\n'));
  }
  cache = Object.freeze(list);
  return cache;
}

/** 全部型号（active 优先，按 id 排序，顺序稳定）。 */
export function listProfiles() {
  return loadProfiles().slice().sort((a, b) => (a.status === b.status ? a.id.localeCompare(b.id) : (a.status === 'active' ? -1 : 1)));
}

export function getProfile(id) {
  return loadProfiles().find((p) => p.id === id) || null;
}

export function getProfileVersion(id) {
  return getProfile(id)?.profileVersion || null;
}

export function getCriteriaVersion(id) {
  return getProfile(id)?.criteriaVersion || null;
}

export function getChangeLog(id) {
  const p = getProfile(id);
  return p ? structuredClone(p.change) : null;
}

/** 某型号某 Revision 的独立配置（原则②：不同 Rev 各自读取）。 */
export function getRevision(id, rev) {
  const p = getProfile(id);
  if (!p) return null;
  return p.revisions.find((r) => r.rev === rev) || null;
}

/** 产线记录"哪批产品使用了这个版本"（原则③追溯闭环）。 */
export function recordBatchUsage(id, batch) {
  const p = getProfile(id);
  if (!p) throw new Error(`未知型号：${id}`);
  if (typeof batch !== 'string' || !batch.trim()) throw new Error('批次号不能为空');
  const arr = batchUsage.get(id) || [];
  arr.push({ batch: batch.trim(), profileVersion: p.profileVersion, at: new Date().toISOString() });
  batchUsage.set(id, arr);
  return arr[arr.length - 1];
}

export function listBatches(id) {
  return (batchUsage.get(id) || []).slice();
}

/** 版本管理总览（界面/审计用）。 */
export function describeVersioning() {
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    profiles: loadProfiles().map((p) => ({
      id: p.id,
      profileVersion: p.profileVersion,
      criteriaVersion: p.criteriaVersion,
      approvedBy: p.change.approvedBy,
      date: p.change.date,
    })),
  };
}
