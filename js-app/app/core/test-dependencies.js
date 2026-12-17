'use strict';

/**
 * 检测项依赖关系与执行排序（计划 11.3-3：先识别设备，再测试设备数据）。
 *
 * - 每个检测项声明 preconditions（统一元数据，计划 11.2）；
 * - 前置条件由提供者检测项满足（如 boot 组的启动日志/身份检查提供 device_identified）；
 * - dependencyOrder 做稳定拓扑排序：提供者在前；无依赖项保持声明顺序；
 *   提供者不在本批（未选中）时视为不构成阻塞——跳过不适用项不能卡死整轮。
 */

/** 前置条件 → 提供者检测项 id（任一提供者执行过即满足）。 */
export const PRECONDITION_PROVIDERS = {
  device_identified: ['boot:dmesg', 'ap:bootstate', 'ap:link'],
};

/** 条件是否已由 placed 集合（或本批根本没有提供者）满足。 */
export function preconditionMet(cond, items, placed) {
  const providers = PRECONDITION_PROVIDERS[cond] || [];
  const inBatch = providers.filter((pid) => items.some((it) => it.id === pid));
  if (!inBatch.length) return true;            // 本批没有提供者 → 不阻塞
  return inBatch.some((pid) => placed.has(pid));
}

/**
 * 稳定拓扑排序：所有前置满足的项按声明顺序依次取出。
 * 无依赖关系的项相对顺序不变（等价于声明顺序）；提供者缺失或成环时
 * 退化为声明顺序（不卡死整轮，顺序问题由日志/报告暴露）。
 */
export function dependencyOrder(items = []) {
  const list = [...items];
  const placed = new Set();
  const out = [];
  while (list.length) {
    let pick = list.findIndex((it) =>
      (it.preconditions || []).every((cond) => preconditionMet(cond, items, placed)));
    if (pick === -1) pick = 0;                 // 成环/前置互斥：按声明顺序兜底
    const [it] = list.splice(pick, 1);
    out.push(it);
    placed.add(it.id);
  }
  return out;
}
