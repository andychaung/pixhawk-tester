'use strict';

/**
 * 硬件拓扑识别：给出「实际在位」的器件发现结果，并按板型关联 Profile（计划 §4）。
 *
 * 数据来源（按可信度）：
 *   1. uorb top 的发布实例数与实例明细 —— 现场真值（instances 保留真实编号）；
 *   2. dmesg 的驱动注册行 —— uorb 读不到时的备选（只能证明器件在，不证明它在发布，
 *      此时 instances=null：实例明细未确认，不做缺失裁决）；
 *   3. 都读不到 → 退回 V6X 默认路数，并标注「拓扑未确认」。
 *
 * 本模块只回答「实际发现了什么」；「应该有什么」由 hardware-profile.js 的 Profile
 * 回答，检测项由两者比对生成（见 registry.buildGroups），不再用发现数量反推检测项。
 *
 * PX4 master 默认必测功能件（FRAM/EEPROM、SD、IO、Ethernet PHY）即使拓扑不描述也必须生成；
 * 缺失/无有效输出按 master 判 FAIL。CAN、Ethernet ping 等非默认项目才按适用性 SKIP/WARN。
 */

import { parseSensorRegistry, topicAccepts } from './sensors.js';
import { resolveProfile } from './hardware-profile.js';

/** 连接前的占位拓扑：按 ZettaTree V6X 显示，连上后按实际硬件重算。 */
export function defaultTopology() {
  return {
    confirmed: false,
    source: '板型默认值',
    gyro: 3,
    accel: 3,
    mag: 3,
    baro: 2,
    gps: 2,
    battery: 1,
    profileId: null,
    instances: null,
    note: '未连接飞控：暂按 V6X 默认路数显示，连接后按实际在位器件重算',
  };
}

export function countsFromUorb(table) {
  const c = (topic) => Object.keys(table?.[topic] || {}).length;
  return {
    gyro: c('sensor_gyro'),
    accel: c('sensor_accel'),
    mag: c('sensor_mag'),
    baro: c('sensor_baro'),
    gps: c('sensor_gps'),
    battery: c('battery_status'),
  };
}

/**
 * uORB 实例明细：每类传感器实际在发布的真实实例号（升序、保留真实编号）。
 * 与 countsFromUorb 的区别：这里保留 #0、#2 这种不连续编号，不压缩重排（P0-02）。
 * 计划 4.3-5/6：预期清单与实际发现分开保存，实际发现不用于反推检测项数量。
 */
export function instancesFromUorb(table) {
  const k = (topic) => Object.keys(table?.[topic] || {}).map(Number).sort((a, b) => a - b);
  return {
    gyro: k('sensor_gyro'),
    accel: k('sensor_accel'),
    mag: k('sensor_mag'),
    baro: k('sensor_baro'),
    gps: k('sensor_gps'),
    battery: k('battery_status'),
  };
}

/** dmesg 驱动注册行推断路数（uorb 不可读时的备选）。 */
export function countsFromRegistry(entries) {
  const pick = (topic) => (entries || []).filter((e) => topicAccepts(topic, e.driver)).length;
  return {
    gyro: pick('sensor_gyro'),
    accel: pick('sensor_accel'),
    mag: pick('sensor_mag'),
    baro: pick('sensor_baro'),
  };
}

/**
 * 探测拓扑。PX4 系走 NSH；其它固件（ArduPilot/自定义）没有 shell，
 * 由调用方传入 MAVLink 侧算出的拓扑。
 */
export async function detectTopology(conn, state, { firmwareType = 'px4', boardModel = '' } = {}) {
  const base = defaultTopology();
  // 板型可识别 → 挂 Profile（只补充身份/预期差异）；
  // 识别不了 → profileId 为 null，调用方标「未配置」，但 master 默认测试槽位仍固定生成。
  const profileId = resolveProfile(boardModel)?.profileId || null;
  if (!conn) return { ...base, profileId };
  if (firmwareType !== 'px4') {
    return {
      ...base,
      profileId,
      confirmed: false,
      note: '该固件无 NSH shell，拓扑由 MAVLink 上报推算',
    };
  }

  let table = state.uorbTop || null;
  if (!table || !Object.keys(table).length) {
    try {
      table = await conn.getUorbTop({ force: true });
    } catch (_) {
      table = {};
    }
  }
  const uc = countsFromUorb(table);
  if (uc.gyro + uc.accel + uc.mag + uc.baro > 0) {
    return {
      ...base,
      ...uc,
      profileId,
      instances: instancesFromUorb(table),
      confirmed: true,
      source: 'uorb top（实际发布实例）',
      note: '',
    };
  }

  let dmesg = '';
  try {
    dmesg = (await conn.getDmesg({ timeout: 8.0 })) || '';
  } catch (_) {
    dmesg = '';
  }
  const rc = countsFromRegistry(parseSensorRegistry(dmesg));
  if (rc.gyro + rc.accel + rc.mag + rc.baro > 0) {
    // uORB 实例明细不可用（发布实例数为 0 才会走到这）→ instances 保持 null：
    // 实例级裁决缺证据时不做「缺失」结论（不虚构，计划 4.3-10）。
    return {
      ...base,
      ...rc,
      profileId,
      gps: base.gps,
      battery: base.battery,
      confirmed: false,
      source: 'dmesg 驱动注册行',
      note: 'uorb top 不可读，路数按启动日志的驱动注册行推断（发布实例数未确认）',
    };
  }
  return { ...base, profileId, confirmed: false, note: 'uorb top 与 dmesg 都读不到，路数按 V6X 默认值显示' };
}

/** 拓扑摘要（一行文字），用于界面显示。 */
export function topologySummary(topo) {
  if (!topo) return '';
  const parts = [];
  if (topo.gyro) parts.push(`陀螺/加计 ${topo.gyro} 路`);
  if (topo.mag) parts.push(`磁 ${topo.mag}`);
  if (topo.baro) parts.push(`气压 ${topo.baro}`);
  if (topo.gps) parts.push(`GPS ${topo.gps}`);
  if (topo.battery) parts.push('电池 1');
  const head = parts.length ? parts.join('，') : '未识别到传感器';
  return `${head}（来源：${topo.source || '未知'}${topo.confirmed ? '' : '，未确认'}）`;
}
