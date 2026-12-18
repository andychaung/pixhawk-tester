'use strict';

import { judgeVecSensor, testBaro, testGps, testBattery, clearSensorCache } from './sensors.js';
import { testFramRead, testParamStoreReadable, testFramWriteRoundtrip, testBaseEeprom, testImuEeprom, testSdCard } from './memory.js';
import { testDmesg, testIo, testEthernetPhy, testEthernetPing } from './hardware.js';
import { testCanLoopback } from './can.js';
import { buildApGroups, ensureApTelemetry } from './ardupilot.js';
import { FW } from './fwdetect.js';
import { defaultTopology } from './topology.js';
import { profileForTopology } from './hardware-profile.js';
import { buildExpectedInventory, diffInventory } from './device-inventory.js';
import { alignInstances } from './device-identity.js';
import { dependencyOrder } from './test-dependencies.js';
import { executeItem } from './test-runner.js';
import { DEFAULT_BASELINE_SENSOR_SLOTS } from './default-test-baseline.js';

export const GROUP_ORDER = ['boot', 'gyro', 'accel', 'mag', 'baro', 'gps', 'battery', 'storage', 'hardware', 'can'];

/**
 * 传感器槽位生成（P0-01 / P0-02 核心，计划 4.3）。
 *
 * - Profile 模式：检测项 = 预期槽位 ∪ 实际发现实例。预期有、实际没发现的槽位
 *   照常生成检测项（由 judgeVecSensor 判「实例不存在」→ FAIL，缺失不得 PASS）；
 *   实际发现、Profile 没有的实例也生成检测项（额外设备记录，不静默忽略）。
 *   实例号一律用真实编号，不压缩重排（#0、#2 不会变成 #0、#1）。
 * - 默认测试槽位始终继承 master；Profile/实际发现只补充额外实例，不能删除或自动扩张默认项目。
 * - 无 Profile 时仍标注覆盖完整性未配置，但固定基准槽位照常生成并接受判定。
 */
function sensorSlots(kind, profile, inventory, topology, t) {
  const entry = inventory.find((e) => e.type === kind) || null;
  if (!profile) {
    // 主分支默认产线项目固定为 3 路陀螺、3 路加计、1 路磁力、2 路气压。
    // 实际发现数量只能增加额外实例，不能因未识别/缺失而把应测项目从计划中删掉。
    const n = Math.max(Number(t[kind]) || 0, (DEFAULT_BASELINE_SENSOR_SLOTS[kind] || []).length);
    const slots = Array.from({ length: n }, (_, i) => i);
    return { mode: 'actual', entry: null, align: null, slots, expectedSlots: slots };
  }
  const baselineSlots = DEFAULT_BASELINE_SENSOR_SLOTS[kind] || [];
  const expectedSlots = [...new Set([...(entry ? entry.slots : []), ...baselineSlots])].sort((a, b) => a - b);
  const discovered = Array.isArray(topology?.instances?.[kind]) ? topology.instances[kind] : null;
  const align = alignInstances(expectedSlots, discovered);
  const slots = [...new Set([...expectedSlots, ...(discovered || [])])].sort((a, b) => a - b);
  return { mode: 'profile', entry, align, slots, expectedSlots };
}

/** 传感器组 hint：Profile 模式给「预期 vs 发现」，否则沿用旧文案。 */
function sensorHint(kind, s, t, model) {
  if (s.mode !== 'profile') {
    const actual = Number(t[kind]) || 0;
    const baseline = (DEFAULT_BASELINE_SENSOR_SLOTS[kind] || []).length;
    if (baseline) {
      const extra = Math.max(0, actual - baseline);
      const observed = t.confirmed ? `实际发现 ${actual} 路` : `拓扑未确认，当前显示 ${actual} 路`;
      return `master 默认基准 ${baseline} 路，${observed}`
        + (extra ? `（另有 ${extra} 路额外实例，默认不选）` : '（缺失槽位仍保留并判定）');
    }
    if (kind === 'gyro') return actual ? `${actual} 路 IMU` : '本板未识别到陀螺';
    if (kind === 'accel') return actual ? `${actual} 路 IMU` : '本板未识别到加速度计';
    if (kind === 'mag') return actual ? `${actual} 路` : '本板未识别到磁力计';
    if (kind === 'baro') return actual ? `${actual} 路` : '本板未识别到气压计';
    return '';
  }
  const exp = s.entry?.expectedCount ?? 0;
  let hint = `${model} 预期 ${exp} 路`;
  if (!s.align?.confirmed) return `${hint}（实际发现未确认）`;
  hint += s.align.missing.length ? `，发现缺失 ${s.align.missing.length} 路` : '，预期槽位均有实例';
  if (s.align.extras.length) hint += `，Profile 外 ${s.align.extras.length} 路`;
  return hint;
}

/** 可选设备（GPS/电池）组 hint。 */
function optionalHint(kind, s, t, model, fallbackHint) {
  if (s.mode !== 'profile') return fallbackHint;
  const exp = s.entry?.expectedCount ?? 0;
  const unit = kind === 'gps' ? '座' : '路';
  let hint = `${model} 预期 ${exp} ${unit}`;
  if (s.entry?.note) hint += `（${s.entry.note}）`;
  if (!s.align?.confirmed) return `${hint}，实际未确认`;
  hint += `，发现 ${exp - s.align.missing.length}`;
  if (s.align.extras.length) hint += `，Profile 外 ${s.align.extras.length}`;
  return hint;
}

/**
 * 三路默认基准（master）：gyro 0–2、accel 0–2、mag 0、baro 0–1。
 * Profile 只补充身份/预期差异，不能删除基准槽位或把额外槽位自动扩入默认集。
 * FRAM/参数区/EEPROM/SD/IO/Ethernet PHY 同样固定生成并按 master 判定；缺失/无有效输出 FAIL。
 * GPS、电池、额外磁力计、Ethernet ping、CAN 等非默认项目按适用性保留可选/SKIP。
 */
export function buildGroups(topology, { firmware = FW.PX4 } = {}) {
  // ArduPilot 与自定义固件都没有 NSH shell：检测项全部走 MAVLink 数据源，项目清单也不同。
  if (firmware === FW.ARDUPILOT || firmware === FW.GENERIC) return buildApGroups(topology);
  const t = { ...defaultTopology(), ...(topology || {}) };
  const profile = profileForTopology(topology);
  const inventory = buildExpectedInventory(profile);
  const model = profile?.board?.model || '';
  const groups = [];

  groups.push({
    id: 'boot', label: '启动日志', hint: '必须整轮最先跑', accent: 'blue',
    items: [{ id: 'boot:dmesg', label: '启动日志检查 (dmesg)', default: true, required: true, run: (c) => testDmesg(c) }],
  });

  // 四类矢量/标量传感器组：基准槽位固定，Profile/实际发现实例只增加可选显示项。
  // 默认项目/必需性以 master 固定清单为准；Profile 负责身份与覆盖差异，不得改写默认项目。
  const pushSensorGroup = (kind, { id, label, accent, makeLabel, makeName, makeRun }) => {
    const s = sensorSlots(kind, profile, inventory, topology, t);
    const items = s.slots.map((inst) => {
      const inProfile = s.mode !== 'profile' || (s.entry ? s.entry.slots.includes(inst) : false);
      const extra = s.mode === 'profile' && !inProfile;
      const baselineSlot = (DEFAULT_BASELINE_SENSOR_SLOTS[kind] || []).includes(inst);
      // 默认项目和必需性均由 master 基准决定；Profile 的额外实例只展示/可手动选，
      // 不得把 #2/#3 磁力计等额外项自动扩入默认测试集。
      const useDefault = baselineSlot;
      const required = baselineSlot;
      const item = {
        id: `${id}:${inst}`,
        label: makeLabel(inst, extra),
        default: useDefault,
        required,
        instance: inst,
        run: (c, st) => makeRun(c, st, inst, makeName(inst)),
      };
      if (s.mode === 'profile') item.profileExpected = inProfile;
      if (extra) item.extraDevice = true;
      return item;
    });
    groups.push({ id, label, hint: sensorHint(kind, s, t, model), accent, items });
  };

  pushSensorGroup('gyro', {
    id: 'gyro', label: '陀螺仪', accent: 'cyan',
    makeLabel: (i, extra) => `IMU #${i + 1}${extra ? '（Profile 外）' : ''}`,
    makeName: (i) => `陀螺仪 IMU#${i + 1}`,
    makeRun: (c, s, i, name) => judgeVecSensor(c, s, name, 'sensor_gyro', 'ω', 'rad/s', 'gyro', i),
  });

  pushSensorGroup('accel', {
    id: 'accel', label: '加速度计', accent: 'cyan',
    makeLabel: (i, extra) => `IMU #${i + 1}${extra ? '（Profile 外）' : ''}`,
    makeName: (i) => `加速度计 IMU#${i + 1}`,
    makeRun: (c, s, i, name) => judgeVecSensor(c, s, name, 'sensor_accel', 'a', 'm/s²', 'accel', i),
  });

  pushSensorGroup('mag', {
    id: 'mag', label: '磁力计', accent: 'cyan',
    makeLabel: (i, extra) => `#${i + 1}${extra ? '（Profile 外）' : ''}`,
    makeName: (i) => `磁力计 #${i + 1}`,
    makeRun: (c, s, i, name) => judgeVecSensor(c, s, name, 'sensor_mag', 'm', 'Ga', 'mag', i),
  });

  pushSensorGroup('baro', {
    id: 'baro', label: '气压计', accent: 'cyan',
    makeLabel: (i, extra) => `气压 #${i + 1}${extra ? '（Profile 外）' : ''}`,
    makeName: (i) => `气压计 #${i + 1}`,
    makeRun: (c, s, i) => testBaro(c, s, i),
  });

  // GPS：可选设备（外接模块）。Profile 模式下预期槽位始终生成检测项；
  // 确认未发现 → SKIP（不隐藏未执行项，也不把未接入判成 FAIL）。
  const gpsS = sensorSlots('gps', profile, inventory, topology, t);
  if (profile || t.gps > 0) {
    const items = gpsS.slots.map((inst) => {
      const inProfile = gpsS.mode !== 'profile' || (gpsS.entry ? gpsS.entry.slots.includes(inst) : false);
      const extra = gpsS.mode === 'profile' && !inProfile;
      const found = gpsS.align?.confirmed
        ? (gpsS.align.pairs.find((p) => p.slot === inst)?.found ?? false)
        : null;
      const item = {
        id: `gps:${inst}`,
        label: `GPS #${inst + 1}${extra ? '（Profile 外）' : ''}`,
        default: false,
        required: false,          // 外接模块，可选（计划 6.3-6）
        instance: inst,
        run: (c, s) => testGps(c, s, inst),
      };
      if (gpsS.mode === 'profile') {
        item.profileExpected = inProfile;
        if (found === false) item.skip = '未发现 GPS 实例（外接模块未接入或未发布）';
      }
      if (extra) item.extraDevice = true;
      return item;
    });
    groups.push({
      id: 'gps', label: 'GPS', accent: 'cyan',
      hint: optionalHint('gps', gpsS, t, model, '需外接模块'),
      items,
    });
  }

  // 电池：可选设备（需电源模块），处置同 GPS。
  const batS = sensorSlots('battery', profile, inventory, topology, t);
  if (profile || t.battery > 0) {
    const items = batS.slots.map((inst) => {
      const inProfile = batS.mode !== 'profile' || (batS.entry ? batS.entry.slots.includes(inst) : false);
      const extra = batS.mode === 'profile' && !inProfile;
      const found = batS.align?.confirmed
        ? (batS.align.pairs.find((p) => p.slot === inst)?.found ?? false)
        : null;
      const item = {
        id: `battery:${inst}`,
        label: inst === 0 && !extra ? '电压/电流' : `电池 #${inst + 1}${extra ? '（Profile 外）' : ''}`,
        default: false,
        required: false,          // 需电源模块，可选（计划 6.3-6）
        instance: inst,
        run: (c, s) => testBattery(c, s, inst),
      };
      if (batS.mode === 'profile') {
        item.profileExpected = inProfile;
        if (found === false) item.skip = '未发现电池实例（需电源模块或未发布）';
      }
      if (extra) item.extraDevice = true;
      return item;
    });
    groups.push({
      id: 'battery', label: '电池', accent: 'cyan',
      hint: optionalHint('battery', batS, t, model, '需电源模块'),
      items,
    });
  }

  groups.push({
    id: 'storage', label: '存储器', hint: 'FRAM / EEPROM / SD', accent: 'violet',
    items: [
      { id: 'storage:fram', label: 'FRAM (FMU) 读通路', default: true, required: true, run: (c) => testFramRead(c) },
      { id: 'storage:param', label: '参数区可读性 (bsondump)', default: true, required: true, run: (c, s) => testParamStoreReadable(c, s) },
      { id: 'storage:write', label: 'FRAM 写通路自检 (param save→复读；需确认写入)', default: true, required: true, run: (c) => testFramWriteRoundtrip(c) },
      { id: 'storage:base', label: 'BASE 板 EEPROM', default: true, required: true, run: (c) => testBaseEeprom(c) },
      { id: 'storage:imu', label: 'IMU 板 EEPROM', default: true, required: true, run: (c) => testImuEeprom(c) },
      { id: 'storage:sd', label: 'SD 卡（需插入介质）', default: true, required: true, run: (c) => testSdCard(c) },
    ],
  });

  groups.push({
    id: 'hardware', label: '硬件检测', hint: 'IO / 以太网', accent: 'amber',
    items: [
      { id: 'hardware:io', label: 'IO 协处理器', default: true, required: true, run: (c) => testIo(c) },
      { id: 'hardware:phy', label: '以太网 PHY', default: true, required: true, run: (c, s) => testEthernetPhy(c, { pingSelected: s.pingSelected }) },
      { id: 'hardware:ping', label: '以太网对端 ping (需网线及对端 IP)', default: false, required: false, run: (c, s) => testEthernetPing(c, s) },
    ],
  });

  groups.push({
    id: 'can', label: 'CAN 总线', hint: '需 CAN1↔CAN2 跳线', accent: 'rose',
    items: [
      { id: 'can:loop', label: 'CAN 环回收发 (CAN1<->CAN2)', default: false, required: false, run: (c, s) => testCanLoopback(c, s) },
    ],
  });

  // 统一元数据（计划 11.2）：三级检测等级 + 前置条件。
  // 等级口径（计划 10.1/10.2）：基础 = 识别/启动/接口可访问性；
  // 深度 = 传感器统计、参数与存储读写一致性、通信质量（未列出的传感器项归深度）。
  for (const g of groups) {
    for (const it of g.items) {
      it.level = PX4_ITEM_LEVEL[it.id] || 'deep';
      it.preconditions = g.id === 'boot' ? [] : ['device_identified'];
    }
  }

  return groups;
}

/** PX4 检测项三级归属（计划 10.1/10.2）；未列出的传感器/统计项归 deep。 */
const PX4_ITEM_LEVEL = {
  'boot:dmesg': 'basic',
  'storage:fram': 'basic', 'storage:param': 'basic', 'storage:write': 'deep',
  'storage:base': 'basic', 'storage:imu': 'basic', 'storage:sd': 'basic',
  'hardware:io': 'basic', 'hardware:phy': 'basic', 'hardware:ping': 'basic',
  'can:loop': 'deep',
};

/** 项目清单（组 + 扁平列表）+ 计划元数据（Profile 身份与预期/实际差异）。 */
export function buildPlan(topology, opts = {}) {
  const groups = buildGroups(topology, opts);
  const items = groups.flatMap((g) => g.items.map((it) => ({ ...it, groupId: g.id, groupLabel: g.label })));
  return { groups, items, ...planMeta(topology) };
}

/**
 * 计划元数据：Profile 身份 + 预期/实际清单差异。
 * 进入 state（state.profile / state.inventoryDiff），供报告追溯（计划 4.5、12.2）。
 * 板型未识别 → profile.configured=false 并写明「覆盖完整性未验证」，不虚构。
 */
export function planMeta(topology) {
  const profile = profileForTopology(topology);
  if (!profile) {
    return {
      profile: {
        profileId: null,
        configured: false,
        note: '板型未配置 Profile：检测项按实际发现生成，覆盖完整性未验证',
      },
      inventory: null,
    };
  }
  const inventory = buildExpectedInventory(profile);
  const diff = diffInventory(inventory, topology?.instances ?? null);
  return {
    profile: {
      profileId: profile.profileId,
      profileVersion: profile.profileVersion,
      board: profile.board,
      source: profile.source,
      configured: true,
      expectedDevices: profile.expectedDevices,
    },
    inventory: diff,
  };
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

  // Profile 身份与预期/实际差异挂到 state（报告追溯用，计划 4.5/12.2）；
  // 缺失/Profile 外设备在开跑前先如实告知，不等结果出来才暴露（不隐藏未执行项）。
  const meta = plan?.profile ? plan : planMeta(state.topology);
  state.profile = meta.profile || null;
  state.inventoryDiff = meta.inventory || null;
  if (state.profile) {
    if (!state.profile.configured) {
      onLog('warn', state.profile.note);
    } else if (state.inventoryDiff) {
      const d = state.inventoryDiff;
      if (d.confirmed) {
        const miss = d.missing.map((m) => `${m.type}#${m.instance + 1}`).join('、');
        onLog(d.missing.length ? 'warn' : 'info',
          `预期清单比对（Profile ${state.profile.profileId} v${state.profile.profileVersion}）：命中 ${d.matched.length}`
          + (d.missing.length ? `，缺失 ${d.missing.length}（${miss}）` : '')
          + (d.extra.length ? `，Profile 外设备 ${d.extra.length}（${d.extra.map((m) => `${m.type}#${m.instance + 1}`).join('、')}）` : ''));
      } else {
        onLog('warn', `Profile ${state.profile.profileId} 已配置，但实例明细不可用，预期/实际比对未确认`);
      }
    }
  }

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

  // 执行顺序由依赖关系决定（计划 11.3-3）：稳定拓扑——提供者（boot 组）先行，
  // 其余保持声明顺序；只对选中项排序，未选中的提供者不构成阻塞。
  const ordered = dependencyOrder(
    GROUP_ORDER.flatMap((gid) => {
      const g = groups.find((x) => x.id === gid);
      return g ? g.items.map((it) => ({ ...it, groupId: g.id, groupLabel: g.label })) : [];
    }).filter((it) => selected.has(it.id)),
  );

  for (const item of ordered) {
    if (isAborted()) { onLog('warn', '已停止：未执行的项目保持未测'); return results; }
    onStart(item);
    // 单项执行统一走执行器（计划 11.3/11.4）：超时/异常 → ERROR 独立态，
    // 归一 + 入史都在执行器内完成（复测只增不覆盖）。
    const { final, execError } = await executeItem(item, conn, state);
    results.push(final);
    onResult(final);
    if (execError) onLog('err', `✗ ${item.label}: 检测程序异常 ${execError?.message || execError}（代码故障，不是硬件故障）`);
  }
  return results;
}
