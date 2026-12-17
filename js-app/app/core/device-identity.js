'use strict';

/**
 * 设备实例身份（改造计划 4.3-4~6）。
 *
 * - 稳定内部标识：topic + 真实实例号（uORB 真实编号），禁止用数组下标当身份；
 * - 实例对齐：预期槽位 vs 实际发现按真实编号一一对应，编号不连续时保留原编号
 *   （#0、#2 不得被重排成 #0、#1，P0-02）；
 * - 身份字段：dmesg 注册行的 driver/model/bus/addr 与 listener 的 device_id
 *   作为辅助证据（可获得时记录，不可获得时为 null，不虚构）。
 */

/**
 * 稳定设备标识。
 * @param {string} topic   uORB topic（如 sensor_gyro）
 * @param {number} instance 真实实例号
 * @param {{deviceId?:number|null}} [identity] 可获得的身份字段
 */
export function stableDeviceKey(topic, instance, identity = null) {
  const base = `${topic}#${instance}`;
  const did = identity?.deviceId;
  if (did !== null && did !== undefined && did !== '') return `${base}+dev${did}`;
  return base;
}

/**
 * 预期槽位与实际发现对齐（保留真实编号，不压缩重排）。
 *
 * @param {number[]} expectedSlots 预期槽位（来自 Profile）
 * @param {number[]|null|undefined} discovered 实际发现的真实实例号；
 *        null/undefined = 实例明细未确认 → 不做缺失裁决（found 标 null）
 * @returns {{
 *   confirmed: boolean,
 *   pairs: Array<{slot:number, instance:number, found:boolean|null}>,
 *   missing: number[], extras: number[]
 * }}
 */
export function alignInstances(expectedSlots, discovered) {
  const exp = [...new Set(expectedSlots || [])].sort((a, b) => a - b);
  if (discovered === null || discovered === undefined) {
    return {
      confirmed: false,
      pairs: exp.map((slot) => ({ slot, instance: slot, found: null })),
      missing: [],
      extras: [],
    };
  }
  const found = new Set(discovered);
  const expSet = new Set(exp);
  return {
    confirmed: true,
    pairs: exp.map((slot) => ({ slot, instance: slot, found: found.has(slot) })),
    missing: exp.filter((s) => !found.has(s)),
    extras: [...discovered].filter((i) => !expSet.has(i)).sort((a, b) => a - b),
  };
}

/**
 * 从 dmesg 注册行条目生成身份描述（有几分说几分，缺字段不补）。
 * @param {{model?:string, bus?:string, busNum?:number, addr?:string|null, inst?:number}|null} regEntry
 */
export function describeIdentity(regEntry) {
  if (!regEntry) return '';
  const parts = [];
  if (regEntry.model) parts.push(regEntry.model);
  if (regEntry.bus && regEntry.busNum !== undefined && regEntry.busNum !== null) {
    parts.push(`${regEntry.bus} bus ${regEntry.busNum}`);
  }
  if (regEntry.addr) parts.push(regEntry.addr);
  return parts.join(' / ');
}
