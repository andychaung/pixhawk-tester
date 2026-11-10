'use strict';

import { judgeVecSensor, testBaro, testGps, testBattery, clearSensorCache } from './sensors.js';
import { testFramRead, testParamStoreReadable, testFramWriteRoundtrip, testBaseEeprom, testImuEeprom, testSdCard } from './memory.js';
import { testDmesg, testIo, testEthernetPhy, testEthernetPing } from './hardware.js';
import { testCanLoopback } from './can.js';

export const GROUPS = [
  {
    id: 'boot', label: '启动日志', hint: '必须整轮最先跑', accent: 'blue',
    items: [{ id: 'boot:dmesg', label: '启动日志检查 (dmesg)', default: true, run: (c) => testDmesg(c) }],
  },
  {
    id: 'gyro', label: '陀螺仪', hint: '3 路 IMU', accent: 'cyan',
    items: [0, 1, 2].map((i) => ({
      id: `gyro:${i}`, label: `IMU #${i + 1}`, default: true,
      run: (c, s) => judgeVecSensor(c, s, `陀螺仪 IMU#${i + 1}`, 'sensor_gyro', 'ω', 'rad/s', 'gyro', i),
    })),
  },
  {
    id: 'accel', label: '加速度计', hint: '3 路 IMU', accent: 'cyan',
    items: [0, 1, 2].map((i) => ({
      id: `accel:${i}`, label: `IMU #${i + 1}`, default: true,
      run: (c, s) => judgeVecSensor(c, s, `加速度计 IMU#${i + 1}`, 'sensor_accel', 'a', 'm/s²', 'accel', i),
    })),
  },
  {
    id: 'mag', label: '磁力计', hint: 'R14：raw 模长越界只作说明', accent: 'cyan',
    items: [0, 1, 2].map((i) => ({
      id: `mag:${i}`, label: `#${i + 1}`, default: i === 0,
      run: (c, s) => judgeVecSensor(c, s, `磁力计 #${i + 1}`, 'sensor_mag', 'm', 'Ga', 'mag', i),
    })),
  },
  {
    id: 'baro', label: '气压计', hint: '2 路 BMP388', accent: 'cyan',
    items: [0, 1].map((i) => ({
      id: `baro:${i}`, label: `气压 #${i + 1}`, default: true,
      run: (c, s) => testBaro(c, s, i),
    })),
  },
  {
    id: 'gps', label: 'GPS', hint: '需外接模块', accent: 'cyan',
    items: [0, 1].map((i) => ({
      id: `gps:${i}`, label: `GPS #${i + 1}`, default: false,
      run: (c, s) => testGps(c, s, i),
    })),
  },
  {
    id: 'battery', label: '电池', hint: '需电源模块', accent: 'cyan',
    items: [{ id: 'battery:0', label: '电压/电流', default: false, run: (c, s) => testBattery(c, s) }],
  },
  {
    id: 'storage', label: '存储器', hint: 'FRAM / EEPROM / SD', accent: 'violet',
    items: [
      { id: 'storage:fram', label: 'FRAM (FMU) 读通路', default: true, run: (c) => testFramRead(c) },
      { id: 'storage:param', label: '参数区可读性 (bsondump)', default: true, run: (c, s) => testParamStoreReadable(c, s) },
      { id: 'storage:write', label: 'FRAM 写通路自检 (param save→复读)', default: true, run: (c) => testFramWriteRoundtrip(c) },
      { id: 'storage:base', label: 'BASE 板 EEPROM', default: true, run: (c) => testBaseEeprom(c) },
      { id: 'storage:imu', label: 'IMU 板 EEPROM', default: true, run: (c) => testImuEeprom(c) },
      { id: 'storage:sd', label: 'SD 卡', default: true, run: (c) => testSdCard(c) },
    ],
  },
  {
    id: 'hardware', label: '硬件检测', hint: 'IO / 以太网', accent: 'amber',
    items: [
      { id: 'hardware:io', label: 'IO 协处理器', default: true, run: (c) => testIo(c) },
      { id: 'hardware:phy', label: '以太网 PHY', default: true, run: (c, s) => testEthernetPhy(c, { pingSelected: s.pingSelected }) },
      { id: 'hardware:ping', label: '以太网 ping (需网线)', default: false, run: (c) => testEthernetPing(c) },
    ],
  },
  {
    id: 'can', label: 'CAN 总线', hint: '需 CAN1↔CAN2 跳线', accent: 'rose',
    items: [
      { id: 'can:loop', label: 'CAN 环回收发 (CAN1<->CAN2)', default: false, run: (c, s) => testCanLoopback(c, s) },
    ],
  },
];

export const ALL_ITEMS = GROUPS.flatMap((g) => g.items.map((it) => ({ ...it, groupId: g.id, groupLabel: g.label })));

export function defaultSelection() {
  const set = new Set();
  for (const it of ALL_ITEMS) if (it.default) set.add(it.id);
  return set;
}

export function getItem(id) {
  return ALL_ITEMS.find((it) => it.id === id) || null;
}

const GROUP_ORDER = ['boot', 'gyro', 'accel', 'mag', 'baro', 'gps', 'battery', 'storage', 'hardware', 'can'];

/**
 * 按 GUI 顺序执行选中项。返回结果数组，单项异常不影响后续项。
 */
export async function runSelected(conn, state, selectedIds, {
  onStart = () => {}, onResult = () => {}, onLog = () => {}, isAborted = () => false,
} = {}) {
  const selected = new Set(selectedIds);
  state.pingSelected = selected.has('hardware:ping');
  clearSensorCache(state);
  const results = [];

  const needsUorb = [...selected].some((id) => /^(gyro|accel|mag|baro|gps|battery):/.test(id));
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
    const group = GROUPS.find((g) => g.id === groupId);
    if (!group) continue;
    for (const item of group.items) {
      if (!selected.has(item.id)) continue;
      if (isAborted()) { onLog('warn', '已停止：未执行的项目保持未测'); return results; }
      onStart(item);
      const t0 = performance.now();
      let result;
      try {
        result = await item.run(conn, state);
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
