'use strict';

import { judgeVecSensor, testBaro, testGps, testBattery, clearSensorCache } from './sensors.js';
import { testFramRead, testParamStoreReadable, testFramWriteRoundtrip, testBaseEeprom, testImuEeprom, testSdCard } from './memory.js';
import { testDmesg, testIo, testEthernetPhy, testEthernetPing } from './hardware.js';
import { testCanLoopback } from './can.js';
import { buildApGroups, ensureApTelemetry } from './ardupilot.js';
import { FW } from './fwdetect.js';
import { defaultTopology } from './topology.js';

export const GROUP_ORDER = ['boot', 'gyro', 'accel', 'mag', 'baro', 'gps', 'battery', 'storage', 'hardware', 'can'];

/**
 * 按探测到的拓扑生成检测项目组。
 * 路数（陀螺/加计/磁/气压/GPS）来自实际在位器件，别的板型不会被硬套 V6X 的 3 路 IMU。
 * 板上没有的功能件（EEPROM、IO、以太网、SD、CAN）不生成"必然失败"的项目，
 * 由各自检测项在板上确认「不存在」后判 SKIP。
 */
export function buildGroups(topology, { firmware = FW.PX4 } = {}) {
  // ArduPilot 与自定义固件都没有 NSH shell：检测项全部走 MAVLink 数据源，项目清单也不同。
  if (firmware === FW.ARDUPILOT || firmware === FW.GENERIC) return buildApGroups(topology);
  const t = { ...defaultTopology(), ...(topology || {}) };
  const groups = [];

  groups.push({
    id: 'boot', label: '启动日志', hint: '必须整轮最先跑', accent: 'blue',
    items: [{ id: 'boot:dmesg', label: '启动日志检查 (dmesg)', default: true, run: (c) => testDmesg(c) }],
  });

  groups.push({
    id: 'gyro', label: '陀螺仪', hint: t.gyro ? `${t.gyro} 路 IMU` : '本板未识别到陀螺', accent: 'cyan',
    items: Array.from({ length: t.gyro }, (_, i) => ({
      id: `gyro:${i}`, label: `IMU #${i + 1}`, default: true,
      run: (c, s) => judgeVecSensor(c, s, `陀螺仪 IMU#${i + 1}`, 'sensor_gyro', 'ω', 'rad/s', 'gyro', i),
    })),
  });

  groups.push({
    id: 'accel', label: '加速度计', hint: t.accel ? `${t.accel} 路 IMU` : '本板未识别到加速度计', accent: 'cyan',
    items: Array.from({ length: t.accel }, (_, i) => ({
      id: `accel:${i}`, label: `IMU #${i + 1}`, default: true,
      run: (c, s) => judgeVecSensor(c, s, `加速度计 IMU#${i + 1}`, 'sensor_accel', 'a', 'm/s²', 'accel', i),
    })),
  });

  groups.push({
    id: 'mag', label: '磁力计', hint: t.mag ? `${t.mag} 路` : '本板未识别到磁力计', accent: 'cyan',
    items: Array.from({ length: t.mag }, (_, i) => ({
      id: `mag:${i}`, label: `#${i + 1}`, default: i === 0,
      run: (c, s) => judgeVecSensor(c, s, `磁力计 #${i + 1}`, 'sensor_mag', 'm', 'Ga', 'mag', i),
    })),
  });

  groups.push({
    id: 'baro', label: '气压计', hint: t.baro ? `${t.baro} 路` : '本板未识别到气压计', accent: 'cyan',
    items: Array.from({ length: t.baro }, (_, i) => ({
      id: `baro:${i}`, label: `气压 #${i + 1}`, default: true,
      run: (c, s) => testBaro(c, s, i),
    })),
  });

  if (t.gps > 0) {
    groups.push({
      id: 'gps', label: 'GPS', hint: '需外接模块', accent: 'cyan',
      items: Array.from({ length: t.gps }, (_, i) => ({
        id: `gps:${i}`, label: `GPS #${i + 1}`, default: false,
        run: (c, s) => testGps(c, s, i),
      })),
    });
  }

  if (t.battery > 0) {
    groups.push({
      id: 'battery', label: '电池', hint: '需电源模块', accent: 'cyan',
      items: [{ id: 'battery:0', label: '电压/电流', default: false, run: (c, s) => testBattery(c, s) }],
    });
  }

  groups.push({
    id: 'storage', label: '存储器', hint: 'FRAM / EEPROM / SD', accent: 'violet',
    items: [
      { id: 'storage:fram', label: 'FRAM (FMU) 读通路', default: true, run: (c) => testFramRead(c) },
      { id: 'storage:param', label: '参数区可读性 (bsondump)', default: true, run: (c, s) => testParamStoreReadable(c, s) },
      { id: 'storage:write', label: 'FRAM 写通路自检 (param save→复读)', default: true, run: (c) => testFramWriteRoundtrip(c) },
      { id: 'storage:base', label: 'BASE 板 EEPROM', default: true, run: (c) => testBaseEeprom(c) },
      { id: 'storage:imu', label: 'IMU 板 EEPROM', default: true, run: (c) => testImuEeprom(c) },
      { id: 'storage:sd', label: 'SD 卡', default: true, run: (c) => testSdCard(c) },
    ],
  });

  groups.push({
    id: 'hardware', label: '硬件检测', hint: 'IO / 以太网', accent: 'amber',
    items: [
      { id: 'hardware:io', label: 'IO 协处理器', default: true, run: (c) => testIo(c) },
      { id: 'hardware:phy', label: '以太网 PHY', default: true, run: (c, s) => testEthernetPhy(c, { pingSelected: s.pingSelected }) },
      { id: 'hardware:ping', label: '以太网 ping (需网线)', default: false, run: (c) => testEthernetPing(c) },
    ],
  });

  groups.push({
    id: 'can', label: 'CAN 总线', hint: '需 CAN1↔CAN2 跳线', accent: 'rose',
    items: [
      { id: 'can:loop', label: 'CAN 环回收发 (CAN1<->CAN2)', default: false, run: (c, s) => testCanLoopback(c, s) },
    ],
  });

  return groups;
}

/** 项目清单（组 + 扁平列表）。 */
export function buildPlan(topology, opts = {}) {
  const groups = buildGroups(topology, opts);
  const items = groups.flatMap((g) => g.items.map((it) => ({ ...it, groupId: g.id, groupLabel: g.label })));
  return { groups, items };
}

export function defaultSelection(items) {
  const set = new Set();
  for (const it of items || []) if (it.default) set.add(it.id);
  return set;
}

export function getItem(items, id) {
  return (items || []).find((it) => it.id === id) || null;
}

/**
 * 按 GUI 顺序执行选中项。返回结果数组，单项异常不影响后续项。
 * plan: { groups, items }；不传则按 state.topology 现生成（PX4 通路）。
 */
export async function runSelected(conn, state, selectedIds, {
  plan = null, onStart = () => {}, onResult = () => {}, onLog = () => {}, isAborted = () => false,
} = {}) {
  const selected = new Set(selectedIds);
  const groups = plan?.groups || buildGroups(state.topology, { firmware: state.firmwareType });
  const items = plan?.items || groups.flatMap((g) => g.items.map((it) => ({ ...it, groupId: g.id, groupLabel: g.label })));
  state.pingSelected = selected.has('hardware:ping');
  clearSensorCache(state);
  const results = [];
  // 检测项之间要能互相印证（如健康位 vs 数据流结论），把已跑结果挂到 state 上
  state.lastResults = results;

  const needsUorb = [...selected].some((id) => /^(gyro|accel|mag|baro|gps|battery):/.test(id));
  if (state.firmwareType === FW.ARDUPILOT) {
    // ArduPilot：订阅 MAVLink 数据流并等第一批数据到位（不等就判会误报"没数据"）
    onLog('info', '订阅 ArduPilot MAVLink 数据流…');
    const t = await ensureApTelemetry(conn, state);
    if (t) {
      await t.waitFor((x) => x.imu.length >= 5 || !!x.sys, 2000);
      onLog('info', `ArduPilot 遥测：IMU 采样 ${t.imu.length} 条，`
        + `${t.sys ? '已收到 SYS_STATUS' : '未收到 SYS_STATUS'}`);
      // 刚上电时驱动还在初始化，这时取数会把"没准备好"误判成"器件坏"。
      // 等到 SYS_STATUS 到位且 IMU 数据流稳定出数，再开始判定。
      const settleMs = Number(state?.apSettleTimeoutMs) || 8000;
      const ready = await t.waitReady({ timeoutMs: settleMs });
      state.apReady = ready;
      onLog(ready.ready ? 'info' : 'warn', `板子就绪：${ready.reason}`);
    }
  }
  if (needsUorb) {
    onLog('info', '采 uorb top 速率表（内核 2s 窗口）…');
    state.uorbTop = await conn.getUorbTop({ force: true });
    if (!Object.keys(state.uorbTop || {}).length) onLog('warn', 'uorb top 表为空，传感器存在性判定会失败；请重试');
    onLog('info', '读硬件版本（ver all）…');
    state.hwVersion = await conn.getHwVersion();
    state.imuGyroRateMax = null;
    if ([...selected].some((id) => /^(gyro|accel):/.test(id))) {
      onLog('info', '读 IMU_GYRO_RATEMAX（陀螺/加计发布率下限依据）…');
      state.imuGyroRateMax = await conn.getImuGyroRateMax({ force: true });
      if (state.imuGyroRateMax === null) {
        onLog('warn', 'IMU_GYRO_RATEMAX 读取失败：陀螺/加计按固件默认 400 Hz 计算下限，结论只给 WARN');
      } else {
        onLog('info', `IMU_GYRO_RATEMAX = ${state.imuGyroRateMax} Hz（下限取标称×0.8）`);
      }
    }
  }

  for (const groupId of GROUP_ORDER) {
    const group = groups.find((g) => g.id === groupId);
    if (!group) continue;
    for (const item of group.items) {
      if (!selected.has(item.id)) continue;
      if (isAborted()) { onLog('warn', '已停止：未执行的项目保持未测'); return results; }
      onStart(item);
      const t0 = performance.now();
      let result;
      try {
        if (item.skip) {
          result = { name: item.label, status: 'SKIP', detail: item.skip };
        } else {
          result = await item.run(conn, state);
        }
      } catch (err) {
        result = { name: item.label, status: 'FAIL', detail: `Exception: ${err?.message || err}` };
      }
      const duration = (performance.now() - t0) / 1000;
      const final = { ...result, id: item.id, groupId: group.id, groupLabel: group.label, label: item.label, duration };
      results.push(final);
      onResult(final);
    }
  }
  return results;
}
