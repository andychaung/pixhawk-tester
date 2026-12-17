'use strict';

/**
 * 预期设备清单与「预期 vs 实际」差异比对（改造计划 4.3）。
 *
 * - 预期清单（inventory）只来自 Profile，绝不按当前发现数量生成（P0-01）；
 * - 实际发现（discovered）来自设备发现：{ gyro:[0,2], accel:[...], ... }，
 *   值为 uORB 真实实例号（保留真实编号，禁止压缩重排，P0-02）；
 * - 两者分开保存；比对只在实例明细可用（disconfirmed=false 的另一侧）时裁决，
 *   明细不可用时标 confirmed:false——不能确认时不做缺失结论（不虚构）。
 */

/**
 * Profile → 预期清单（每类一条，槽位 = 预期实例号 0..N-1）。
 * @param {object|null} profile hardware-profile.js 的 Profile
 */
export function buildExpectedInventory(profile) {
  if (!profile) return [];
  return (profile.expectedDevices || []).map((d) => ({
    logicalId: d.logicalId,
    type: d.type,
    required: !!d.required,
    expectedCount: d.expectedCount,
    note: d.note || '',
    identification: {
      deviceId: d.identification?.deviceId ?? null,
      busType: d.identification?.busType ?? null,
      busAddress: d.identification?.busAddress ?? null,
    },
    slots: Array.from({ length: d.expectedCount }, (_, i) => i),
  }));
}

/**
 * 预期 vs 实际差异比对。
 *
 * @param {Array} inventory buildExpectedInventory 的输出
 * @param {Object|null} discovered { gyro:[0,2], ... } 实际发现实例号；
 *        null = 实例明细不可用 → 不做裁决（confirmed:false）
 * @returns {{confirmed:boolean, matched:Array, missing:Array, extra:Array, note:string}}
 *   missing = 预期有、实际没发现（必需项 → 检测项必须存在且不得 PASS）；
 *   extra   = 实际发现、Profile 未覆盖（生成额外设备记录，不得静默忽略）。
 */
export function diffInventory(inventory, discovered) {
  if (discovered === null || discovered === undefined) {
    return {
      confirmed: false,
      matched: [],
      missing: [],
      extra: [],
      note: '实例明细不可用（uORB 实例级发现未确认），不做预期/实际裁决',
    };
  }
  const diff = { confirmed: true, matched: [], missing: [], extra: [], note: '' };
  const covered = new Set();
  for (const entry of inventory || []) {
    const foundList = Array.isArray(discovered[entry.type]) ? discovered[entry.type] : [];
    const found = new Set(foundList);
    for (const slot of entry.slots) {
      if (found.has(slot)) {
        diff.matched.push({ type: entry.type, instance: slot, required: entry.required, logicalId: entry.logicalId });
        covered.add(`${entry.type}:${slot}`);
      } else {
        diff.missing.push({ type: entry.type, instance: slot, required: entry.required, logicalId: entry.logicalId });
      }
    }
  }
  for (const [type, list] of Object.entries(discovered)) {
    const inInventory = (inventory || []).some((e) => e.type === type);
    for (const inst of Array.isArray(list) ? list : []) {
      if (!inInventory || !covered.has(`${type}:${inst}`)) {
        diff.extra.push({ type, instance: inst });
      }
    }
  }
  return diff;
}

/** 差异摘要（一行，日志/报告用）。 */
export function inventorySummary(diff, profile) {
  const pv = profile ? `Profile ${profile.profileId} v${profile.profileVersion}` : 'Profile 未配置';
  if (!diff) return `${pv}：未做预期/实际比对`;
  if (!diff.confirmed) return `${pv}：${diff.note}`;
  const parts = [pv, `预期命中 ${diff.matched.length}`];
  if (diff.missing.length) {
    parts.push(`缺失 ${diff.missing.length}（${diff.missing.map((m) => `${m.type}#${m.instance + 1}`).join('、')}）`);
  }
  if (diff.extra.length) {
    parts.push(`Profile 外设备 ${diff.extra.length}（${diff.extra.map((m) => `${m.type}#${m.instance + 1}`).join('、')}）`);
  }
  return parts.join('，');
}
