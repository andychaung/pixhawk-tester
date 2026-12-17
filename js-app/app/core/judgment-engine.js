'use strict';

/**
 * 统一判定引擎（改造计划 6.3 聚合规则 / 6.4 阈值求值）。
 *
 * 聚合规则（计划 6.3 原文）：
 *   1. 存在 FAIL（无论必需与否），整体不能为 PASS；
 *   2. 存在 ERROR，整体必须提示「检测不完整」（程序错误≠硬件故障）；
 *   3. 存在必需检测项 SKIP 或必需项未执行，整体不能宣称全部通过；
 *   4. WARN 保留，不被后续 PASS 覆盖；
 *   5. 只有全部必需检测项有效完成且 PASS，才允许完整通过；
 *   6. 可选项 SKIP 不导致整体失败，但必须在报告中展示；
 *   7. 每个状态必须有 reasonCode / reasonText / evidence（由 result-model 保证）；
 *   8. 复测不覆盖初次结果（recheck-policy 保证历史）。
 *
 * 必需性口径（过渡，阶段 7 三级检测体系细化）：
 *   item.required 显式字段优先；缺省时按 default===true 视为必需。
 */

import { normalizeResult } from './result-model.js';

/**
 * 判定片段构造：新代码路径统一走这里，保证 6.3-7 字段齐全。
 * @param {{status:string, code?:string, text?:string, detail?:string,
 *          evidence?:object, threshold?:object}} p
 */
export function judge({ status, code, text, detail, evidence, threshold, ...rest }) {
  return normalizeResult({
    ...rest,
    status,
    reasonCode: code,
    reasonText: text ?? detail,
    detail: detail ?? text,
    evidence: evidence ?? {},
    threshold: threshold ?? null,
  });
}

/** 结果的必需性（过渡口径，见文件头）。 */
export function isRequiredResult(r) {
  if (r?.required === true) return true;
  if (r?.required === false) return false;
  return r?.default === true;
}

/**
 * 整板/整轮聚合（计划 6.3）。
 *
 * @param {Array} results 本轮结果（已 normalize）
 * @param {{planItems?:Array}} [opts] 计划项清单——用于发现「必需项未执行」
 * @returns {{
 *   overall:'PASS'|'WARN'|'FAIL'|'INCOMPLETE', complete:boolean,
 *   reasonCode:string, reason:string,
 *   fails:Array, errors:Array, warns:Array,
 *   requiredSkipped:Array, optionalSkipped:Array, requiredUnexecuted:Array,
 * }}
 */
export function aggregateOverall(results, { planItems = null } = {}) {
  const list = Array.isArray(results) ? results : [];
  const byId = new Map(list.map((r) => [r.id, r]));
  const fails = list.filter((r) => r.status === 'FAIL');
  const errors = list.filter((r) => r.status === 'ERROR');
  const warns = list.filter((r) => r.status === 'WARN');
  const requiredSkipped = list.filter((r) => r.status === 'SKIP' && isRequiredResult(r));
  const optionalSkipped = list.filter((r) => r.status === 'SKIP' && !isRequiredResult(r));
  const requiredUnexecuted = (planItems || []).filter(
    (it) => it.required !== false && !byId.has(it.id),
  );

  const brief = (arr) => arr.slice(0, 5).map((r) => r.id).join('、')
    + (arr.length > 5 ? ` 等 ${arr.length} 项` : '');

  let overall;
  let reasonCode;
  let reason;
  if (fails.length) {
    overall = 'FAIL';
    reasonCode = 'FAIL_PRESENT';
    reason = `存在失败项：${brief(fails)}`;
  } else if (errors.length) {
    overall = 'INCOMPLETE';
    reasonCode = 'EXEC_ERROR_PRESENT';
    reason = `检测程序异常（非硬件故障），检测不完整：${brief(errors)}`;
  } else if (requiredUnexecuted.length) {
    overall = 'INCOMPLETE';
    reasonCode = 'REQUIRED_UNEXECUTED';
    reason = `必需检测项未执行，不能宣称全部通过：${brief(requiredUnexecuted)}`;
  } else if (requiredSkipped.length) {
    overall = 'INCOMPLETE';
    reasonCode = 'REQUIRED_SKIP';
    reason = `必需检测项跳过，检测不完整：${brief(requiredSkipped)}`;
  } else if (warns.length) {
    overall = 'WARN';
    reasonCode = 'WARN_PRESENT';
    reason = `存在告警项（不升级为失败）：${brief(warns)}`;
  } else {
    overall = 'PASS';
    reasonCode = 'ALL_REQUIRED_PASSED';
    reason = optionalSkipped.length
      ? `全部必需项通过（可选项跳过 ${optionalSkipped.length} 项，见报告明细）`
      : '全部检测项通过';
  }

  return {
    overall,
    complete: overall === 'PASS' || overall === 'WARN',
    reasonCode,
    reason,
    fails,
    errors,
    warns,
    requiredSkipped,
    optionalSkipped,
    requiredUnexecuted,
  };
}

/** 三级检测体系（计划 10.1-10.4）。 */
export const LEVELS = ['basic', 'deep', 'dynamic'];
export const LEVEL_LABELS = { basic: '基础检测', deep: '深度检测', dynamic: '高级动态检测' };

/**
 * 三级分别聚合（计划 10.4 分级规则）：
 *   - 基础 PASS ≠ 深度 PASS ≠ 高级动态 PASS——三级各自独立结论与完成率；
 *   - 任一级别未执行 → fullCompletion=false（未执行高级不得宣称全项目完成）；
 *   - 结果缺 level 时按基础级兜底（真实路径 registry/DYNAMIC_TESTS 均已挂 level）。
 *
 * @param {Array} results 本轮结果（已 normalize，含 level）
 * @param {{planItems?:Array}} [opts] 计划项清单（含 level）——用于完成率分母与未执行发现
 */
export function aggregateLevels(results, { planItems = null } = {}) {
  const list = Array.isArray(results) ? results : [];
  const levels = {};
  for (const lv of LEVELS) {
    const sub = list.filter((r) => (r.level ?? 'basic') === lv);
    const subPlan = (planItems || []).filter((it) => (it.level ?? 'basic') === lv);
    const agg = aggregateOverall(sub, { planItems: subPlan });
    // 完成率分母：计划项数；无计划清单时按级别全项计（三级都是整机检测的组成部分，
    // 未执行的级别按 0 计入，不得因缺清单而显示"完成"）。
    const planned = subPlan.length || sub.length || 1;
    // "该级是否检测完整"：FAIL/WARN 是结论（检测完成），必需项未执行/必需 SKIP/程序异常
    // 才是不完整——全项完成判定用这个，不用 overall（避免把"检出失败"误当"没检完"）。
    const executedComplete = sub.length > 0
      && agg.requiredUnexecuted.length === 0
      && agg.requiredSkipped.length === 0
      && agg.errors.length === 0;
    levels[lv] = {
      label: LEVEL_LABELS[lv],
      ...agg,
      executed: sub.length,
      planned,
      rate: planned ? sub.length / planned : null,
      executedComplete,
    };
  }
  const notExecutedLevels = LEVELS.filter((lv) => levels[lv].executed === 0);
  const incompleteLevels = LEVELS.filter((lv) => levels[lv].executed > 0 && !levels[lv].executedComplete);
  const fullCompletion = notExecutedLevels.length === 0 && incompleteLevels.length === 0;
  const fullCompletionReasonCode = notExecutedLevels.length
    ? 'LEVEL_NOT_EXECUTED'
    : (incompleteLevels.length ? 'LEVEL_INCOMPLETE' : 'ALL_LEVELS_EXECUTED');
  const fullCompletionReason = notExecutedLevels.length
    ? `以下级别未执行，不能宣称整机已完成全项目检测：${notExecutedLevels.map((lv) => LEVEL_LABELS[lv]).join('、')}`
    : (incompleteLevels.length
      ? `以下级别已执行但检测不完整（存在必需项未执行/必需跳过/程序异常）：${incompleteLevels.map((lv) => LEVEL_LABELS[lv]).join('、')}`
      : '三个级别均已执行且完整');
  return {
    levels,
    notExecutedLevels,
    incompleteLevels,
    fullCompletion,
    fullCompletionReasonCode,
    fullCompletionReason,
  };
}
