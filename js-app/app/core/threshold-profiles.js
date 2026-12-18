'use strict';

/**
 * 型号化阈值档案校验（计划 4.1/4.2 · 阶段 4 · REM-03）。
 *
 * 设计边界（阶段纪律）：
 *   1. **纯数据校验，零接线**——本模块不被判定链路（registry/ap-judge/sensors/
 *      judgment-engine）引用，加载档案不会改变任何判定结果；判定仍走 ap-thresholds.js
 *      与 sensors.js 的既有出口。
 *   2. **UNVERIFIED 机器锁**——validationStatus 只允许 UNVERIFIED，effectiveVersion
 *      在 UNVERIFIED 下必须为 null：REM-02/REM-03 未关闭前，任何档案都不能表述为
 *      「已验证」或「已生效」。
 *   3. **与运行时阈值强一致**——档案里保存的数值必须与 thresholdSpec() 当前值逐位
 *      相同，防止配置与判据悄悄漂移；改判据必须同步档案并走 Git 审核。
 *   4. **样本诚实**——sampleCount 必须等于实际记录的轮次数；每个阈值条目必须写明
 *      样本依据（sampleCount=0 也要解释为什么是 0）。
 */

import { THRESHOLD_PAIRS, thresholdSpec } from './ap-thresholds.js';
import {
  VEC_QUALITY_POLICY, BARO_QUALITY_POLICY, GPS_QUALITY_POLICY, BATT_QUALITY_POLICY,
} from './sensors.js';

export const PROFILE_SCHEMA = 'threshold-profile/1';
export const PROFILE_FIRMWARES = Object.freeze(['PX4', 'ArduPilot']);
export const PROFILE_REVIEW_STATES = Object.freeze(['pending', 'approved', 'rejected']);

/** 计划 6.4 六对统一阈值——档案必须逐条覆盖，不多不少。 */
export const PAIR_METRICS = Object.freeze(Object.keys(THRESHOLD_PAIRS));

/** PX4 路线质量门控（sensors.js），档案如声明必须与运行时完全一致。 */
export const QUALITY_GATES = Object.freeze({
  VEC: VEC_QUALITY_POLICY,
  BARO: BARO_QUALITY_POLICY,
  GPS: GPS_QUALITY_POLICY,
  BATT: BATT_QUALITY_POLICY,
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const LINE_OPS = new Set(['>', '<']);

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * 校验一份型号化阈值档案。
 * @param {object} p 档案对象（app/config/thresholds 下 JSON 的解析结果）
 * @returns {string[]} 错误清单；空数组 = 通过
 */
export function validateProfile(p) {
  const errs = [];
  const bad = (m) => errs.push(m);

  if (!p || typeof p !== 'object') return ['档案不是对象'];

  if (p.schema !== PROFILE_SCHEMA) bad(`schema 必须为 ${PROFILE_SCHEMA}（实际 ${String(p.schema)}）`);
  if (typeof p.profileId !== 'string' || !p.profileId.trim()) bad('profileId 缺失');
  if (!PROFILE_FIRMWARES.includes(p.firmware)) bad(`firmware 必须为 ${PROFILE_FIRMWARES.join('/')}（实际 ${String(p.firmware)}）`);
  if (typeof p.thresholdVersion !== 'string' || !p.thresholdVersion.trim()) bad('thresholdVersion 缺失（生效版本链路必须可追溯）');

  // —— 计划 4.1：硬件维度 ——
  const hw = p.hardware;
  if (!hw || typeof hw !== 'object') {
    bad('hardware 缺失');
  } else {
    if (typeof hw.boardId !== 'string' || !hw.boardId.trim()) bad('hardware.boardId 缺失');
    if (typeof hw.model !== 'string' || !hw.model.trim()) bad('hardware.model 缺失（适用硬件型号是档案的首要字段）');
    if (hw.mcu === null && !(typeof hw.mcuNote === 'string' && hw.mcuNote.trim())) {
      bad('hardware.mcu 为 null 时必须写 mcuNote 说明未读取原因');
    }
    if (!hw.sensors || typeof hw.sensors !== 'object') bad('hardware.sensors 缺失');
  }

  // —— 计划 4.1：固件维度 ——
  const fv = p.firmwareVersion;
  if (!fv || typeof fv !== 'object' || typeof fv.type !== 'string' || !fv.type.trim()) {
    bad('firmwareVersion.type 缺失');
  } else if (fv.version === null && !(typeof fv.note === 'string' && fv.note.trim())) {
    bad('firmwareVersion.version 为 null 时必须写 note 说明未读取原因');
  }

  // —— 计划 4.1：环境与供电维度（缺失必须显式 null + 说明，禁止编造）——
  const env = p.environment;
  const ENV_KEYS = ['temperatureC', 'humidityPct', 'supplyVoltageV', 'supplyMethod'];
  if (!env || typeof env !== 'object') {
    bad('environment 缺失（环境/供电是计划 4.1 必填维度）');
  } else {
    let anyNull = false;
    for (const k of ENV_KEYS) {
      if (!(k in env)) { bad(`environment.${k} 缺失（没有就显式 null）`); continue; }
      const v = env[k];
      const okVal = v === null || (typeof v === 'string' && v.trim() !== '') || isFiniteNum(v);
      if (!okVal) bad(`environment.${k} 必须为数值/字符串/显式 null（实际 ${JSON.stringify(v)}）`);
      if (v === null) anyNull = true;
    }
    if (anyNull && !(typeof env.note === 'string' && env.note.trim())) {
      bad('environment 存在 null 字段时必须写 note 说明未记录原因');
    }
  }

  // —— 计划 4.1：阈值清单（六对统一阈值逐条 + 单位/依据/样本数量/审核状态）——
  const list = p.thresholds;
  if (!Array.isArray(list)) {
    bad('thresholds 不是数组');
  } else {
    const metrics = list.map((t) => t && t.metric);
    if (metrics.length !== PAIR_METRICS.length) {
      bad(`thresholds 必须恰为 ${PAIR_METRICS.length} 条六对统一阈值（实际 ${metrics.length}）`);
    }
    for (const m of PAIR_METRICS) {
      if (!metrics.includes(m)) bad(`thresholds 缺少 ${m}`);
    }
    for (const t of list) {
      if (!t || typeof t !== 'object') { bad('thresholds 含非对象条目'); continue; }
      const tag = `thresholds[${String(t.metric)}]`;
      if (typeof t.unit !== 'string' || !t.unit.trim()) bad(`${tag}.unit 缺失`);
      if (typeof t.reference !== 'string' || !t.reference.trim()) bad(`${tag}.reference 缺失（参考依据必须写清出处）`);
      if (!Number.isInteger(t.sampleCount) || t.sampleCount < 0) bad(`${tag}.sampleCount 必须为 ≥0 的整数`);
      if (typeof t.sampleNote !== 'string' || !t.sampleNote.trim()) bad(`${tag}.sampleNote 缺失（样本 0 也要解释为什么是 0）`);
      if (t.validationStatus !== 'UNVERIFIED') {
        bad(`${tag}.validationStatus 只允许 UNVERIFIED（REM-02/REM-03 未关闭前的机器锁，实际 ${String(t.validationStatus)}）`);
      }
      for (const lineName of ['warning', 'failure']) {
        const ln = t[lineName];
        if (!ln || typeof ln !== 'object') { bad(`${tag}.${lineName} 判线缺失`); continue; }
        if (!LINE_OPS.has(ln.operator)) bad(`${tag}.${lineName}.operator 必须为 > 或 <`);
        if (!isFiniteNum(ln.value)) bad(`${tag}.${lineName}.value 必须为有限数值`);
      }
    }
  }

  // —— 质量门控（如声明，必须与 sensors.js 运行时一致）——
  if (p.qualityGates !== undefined) {
    if (!Array.isArray(p.qualityGates)) {
      bad('qualityGates 不是数组');
    } else {
      for (const g of p.qualityGates) {
        const tag = `qualityGates[${String(g && g.gate)}]`;
        const rt = QUALITY_GATES[g && g.gate];
        if (!rt) { bad(`${tag} 未知门控名`); continue; }
        if (g.source !== rt.source) bad(`${tag}.source 与 sensors.js 不一致`);
        if (g.validationStatus !== 'UNVERIFIED') bad(`${tag}.validationStatus 只允许 UNVERIFIED`);
        if (g.maxAgeSec !== rt.maxAgeSec) bad(`${tag}.maxAgeSec 与 sensors.js 不一致（${g.maxAgeSec} ≠ ${rt.maxAgeSec}）`);
        if ((g.minSamples ?? null) !== (rt.minSamples ?? null)) bad(`${tag}.minSamples 与 sensors.js 不一致`);
      }
    }
  }

  // —— 样本记录（4.1 测试数据维度 + 样本诚实）——
  const s = p.samples;
  if (!s || typeof s !== 'object' || !Array.isArray(s.rounds)) {
    bad('samples.rounds 缺失');
  } else {
    if (p.sampleCount !== s.rounds.length) {
      bad(`sampleCount(${String(p.sampleCount)}) 必须等于 samples.rounds 轮次数(${s.rounds.length})——样本数不得虚报`);
    }
    for (const [i, r] of s.rounds.entries()) {
      if (!r || typeof r.id !== 'string' || !r.id.trim()) bad(`samples.rounds[${i}].id 缺失`);
      if (!r || typeof r.source !== 'string' || !r.source.trim()) bad(`samples.rounds[${i}].source 缺失（原始数据出处必须可追溯）`);
    }
    if (Array.isArray(s.environmentRuns) && s.environmentRuns.length === 0
      && !(typeof s.environmentRunsNote === 'string' && s.environmentRunsNote.trim())) {
      bad('environmentRuns 为空时必须写 environmentRunsNote 说明（计划 4.2 第 3 步状态）');
    }
  }

  // —— 审核状态与生效版本（4.2 第 7/8 步）——
  if (!PROFILE_REVIEW_STATES.includes(p.reviewStatus)) {
    bad(`reviewStatus 必须为 ${PROFILE_REVIEW_STATES.join('/')}（实际 ${String(p.reviewStatus)}）`);
  }
  if (p.validationStatus !== 'UNVERIFIED') {
    bad(`validationStatus 只允许 UNVERIFIED（阶段纪律机器锁，实际 ${String(p.validationStatus)}）`);
  }
  if (p.validationStatus === 'UNVERIFIED' && p.effectiveVersion !== null) {
    bad('UNVERIFIED 档案的 effectiveVersion 必须为 null（未审核生效的阈值不得标生效版本）');
  }
  if (p.reviewStatus === 'pending' && p.reviewedBy !== null) {
    bad('reviewStatus=pending 时 reviewedBy 必须为 null');
  }
  if (typeof p.createdAt !== 'string' || !DATE_RE.test(p.createdAt)) bad('createdAt 必须为 YYYY-MM-DD');
  if (typeof p.note !== 'string' || !p.note.trim()) bad('note 缺失（档案必须写明证据不足项）');

  return errs;
}

/**
 * 档案阈值数值与运行时 thresholdSpec() 的一致性检查。
 * @returns {string[]} 不一致清单；空数组 = 档案与当前判据逐位一致
 */
export function runtimeThresholdMismatches(p) {
  const out = [];
  if (!p || !Array.isArray(p.thresholds)) return ['thresholds 不是数组'];
  for (const t of p.thresholds) {
    const spec = thresholdSpec(t.metric);
    const tag = `thresholds[${String(t.metric)}]`;
    if (!spec) { out.push(`${tag} 运行时不存在该指标`); continue; }
    if (t.unit !== spec.unit) out.push(`${tag}.unit 漂移：档案 ${t.unit} ≠ 运行时 ${spec.unit}`);
    for (const lineName of ['warning', 'failure']) {
      const rt = spec[lineName];
      const ln = t[lineName];
      if (!rt || !ln) {
        if (!!rt !== !!ln) out.push(`${tag}.${lineName} 存在性漂移（运行时 ${rt ? '有' : '无'}，档案 ${ln ? '有' : '无'}）`);
        continue;
      }
      if (ln.operator !== rt.operator) out.push(`${tag}.${lineName}.operator 漂移：${ln.operator} ≠ ${rt.operator}`);
      if (ln.value !== rt.value) out.push(`${tag}.${lineName}.value 漂移：${ln.value} ≠ ${rt.value}`);
    }
  }
  return out;
}
