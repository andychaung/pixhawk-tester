'use strict';

/**
 * 硬件拓扑识别：按实际在位的器件生成检测项目，不写死板型。
 *
 * 数据来源（按可信度）：
 *   1. uorb top 的发布实例数 —— 现场真值，板上有几路就报几路；
 *   2. dmesg 的驱动注册行 —— uorb 读不到时的备选（只能证明器件在，不证明它在发布）；
 *   3. 都读不到 → 退回 V6X 默认路数，并标注「拓扑未确认」。
 *
 * 不在拓扑里表达的功能件（SD 卡槽、IO、以太网、CAN、EEPROM）由各自检测项自己
 * 判定「板上不存在 → SKIP」，避免对别的板型误报失败。
 */

import { parseSensorRegistry, topicAccepts } from './sensors.js';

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
export async function detectTopology(conn, state, { firmwareType = 'px4' } = {}) {
  const base = defaultTopology();
  if (!conn) return base;
  if (firmwareType !== 'px4') {
    return { ...base, confirmed: false, note: '该固件无 NSH shell，拓扑由 MAVLink 上报推算' };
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
    return {
      ...base,
      ...rc,
      gps: base.gps,
      battery: base.battery,
      confirmed: false,
      source: 'dmesg 驱动注册行',
      note: 'uorb top 不可读，路数按启动日志的驱动注册行推断（发布实例数未确认）',
    };
  }
  return { ...base, confirmed: false, note: 'uorb top 与 dmesg 都读不到，路数按 V6X 默认值显示' };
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
