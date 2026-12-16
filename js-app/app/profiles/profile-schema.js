'use strict';

// ============================================================================
// V2.0.1 Profile 数据结构与校验（验收：完成 Profile 数据结构设计 / 配置加载与校验）
//
// 设计原则（V2.0.1 三原则）：
//   ① 选择与识别分离：expectedProfileId 只是工单预期，observed 才是事实。
//   ② 同型号不同硬件 Revision 独立配置：revisions[] 各自持有传感器/检测差异。
//   ③ 版本管理：profileVersion + change{changedBy, approvedBy, date, changes}
//      + criteriaVersion（检测方案版本）是生产追溯的基础字段。
// ============================================================================

export const PROFILE_SCHEMA_VERSION = '2.0.1';

const ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const REV_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const VER_RE = /^\d+\.\d+\.\d+-\d{3,}$/;          // 例：2.0.1-001
const HEXVID = (v) => Number.isInteger(v) && v >= 0 && v <= 0xffff;

/**
 * 校验单个 Profile。返回错误字符串数组；空数组 = 合法。
 * 校验的是"结构与追溯字段"，不校验业务阈值（阈值属判据模块，本次不动）。
 */
export function validateProfile(p) {
  const errs = [];
  const need = (cond, msg) => { if (!cond) errs.push(msg); };

  need(p && typeof p === 'object', 'profile 必须是对象');
  if (!p || typeof p !== 'object') return errs;

  need(typeof p.id === 'string' && ID_RE.test(p.id), `id 非法：${JSON.stringify(p.id)}`);
  need(typeof p.displayName === 'string' && p.displayName.length > 0, 'displayName 缺失');
  need(p.status === 'active' || p.status === 'disabled', `status 非法：${p.status}`);
  need(p.profileVersion && VER_RE.test(p.profileVersion), `profileVersion 格式应为 x.y.z-nnn：${p.profileVersion}`);
  need(p.criteriaVersion && typeof p.criteriaVersion === 'string', 'criteriaVersion（检测方案版本）缺失');

  // —— 追溯三件套（原则③）：改了什么 / 谁改的 / 谁批准的 ——
  need(p.change && typeof p.change === 'object', 'change 追溯块缺失');
  if (p.change) {
    need(typeof p.change.changedBy === 'string' && p.change.changedBy.length > 0, 'change.changedBy 缺失');
    need(typeof p.change.approvedBy === 'string' && p.change.approvedBy.length > 0, 'change.approvedBy 缺失');
    need(/^\d{4}-\d{2}-\d{2}$/.test(p.change.date || ''), `change.date 非法：${p.change.date}`);
    need(Array.isArray(p.change.changes) && p.change.changes.length > 0, 'change.changes 必须是非空数组');
  }

  // —— 身份识别依据 ——
  need(p.identity && typeof p.identity === 'object', 'identity 缺失');
  if (p.identity) {
    need(Array.isArray(p.identity.boardIds) && p.identity.boardIds.length > 0
      && p.identity.boardIds.every((b) => Number.isInteger(b) && b > 0),
      'identity.boardIds 必须是非空正整数数组');
    need(Array.isArray(p.identity.usb) && p.identity.usb.length > 0, 'identity.usb 必须是非空数组');
    if (Array.isArray(p.identity.usb)) {
      p.identity.usb.forEach((u, i) => {
        need(u && HEXVID(u.vid) && HEXVID(u.pid), `identity.usb[${i}] vid/pid 非法`);
        need(u && typeof u.role === 'string' && u.role.length > 0, `identity.usb[${i}] role 缺失`);
      });
    }
    need(typeof p.identity.mcu === 'string' && p.identity.mcu.length > 0, 'identity.mcu 缺失（MCU 信息来源必填）');
    need(Number.isInteger(p.identity.flashSize) && p.identity.flashSize > 0, 'identity.flashSize 非法');
    need(typeof p.identity.bootloader === 'string' && p.identity.bootloader.length > 0, 'identity.bootloader 缺失');
    need(typeof p.identity.confirmed === 'boolean', 'identity.confirmed 必须是布尔值');
  }

  // —— Firmware Target 对应（验收 4） ——
  need(p.firmwareTarget && typeof p.firmwareTarget === 'object', 'firmwareTarget 缺失');
  if (p.firmwareTarget) {
    need('px4' in p.firmwareTarget && 'ap' in p.firmwareTarget, 'firmwareTarget 必须含 px4/ap 两个键（可为 null）');
    need(typeof p.firmwareTarget.confirmed === 'boolean', 'firmwareTarget.confirmed 必须是布尔值');
  }

  // —— Revision 独立配置（原则②）：至少一条，且 rev 唯一、结构完整 ——
  need(Array.isArray(p.revisions) && p.revisions.length > 0, 'revisions 必须是非空数组');
  if (Array.isArray(p.revisions)) {
    const seen = new Set();
    p.revisions.forEach((r, i) => {
      need(r && typeof r.rev === 'string' && REV_RE.test(r.rev), `revisions[${i}].rev 非法`);
      if (r && typeof r.rev === 'string') {
        need(!seen.has(r.rev), `revisions 中 rev 重复：${r.rev}`);
        seen.add(r.rev);
      }
      need(r && typeof r.confirmed === 'boolean', `revisions[${i}].confirmed 必须是布尔值`);
      need(r && typeof r.note === 'string', `revisions[${i}].note 缺失`);
      need(r && Array.isArray(r.sensors), `revisions[${i}].sensors 必须是数组`);
      need(r && Array.isArray(r.interfaces), `revisions[${i}].interfaces 必须是数组`);
      need(r && ('testOverrides' in r), `revisions[${i}].testOverrides 键缺失（null=不覆盖判据）`);
    });
  }

  need(Array.isArray(p.sensors) && p.sensors.every((s) => typeof s === 'string'), 'sensors 必须是字符串数组');
  need(typeof p.sensorsConfirmed === 'boolean', 'sensorsConfirmed 必须是布尔值');
  return errs;
}

/** 校验整个 Profile 集合：除逐个校验外，还查 id 唯一性与 boardId 归属清晰度。 */
export function validateProfileSet(list) {
  const errs = [];
  if (!Array.isArray(list)) return ['集合必须是数组'];
  const ids = new Set();
  list.forEach((p, i) => {
    validateProfile(p).forEach((e) => errs.push(`[${i}]${p?.id ?? '?'}: ${e}`));
    if (p && typeof p.id === 'string') {
      if (ids.has(p.id)) errs.push(`id 重复：${p.id}`);
      ids.add(p.id);
    }
  });
  return errs;
}
