'use strict';

// V2.0.x 工程化改造 阶段1 专项测试：硬件 Profile / 预期设备清单 / 实例身份
// 覆盖改造计划 4.5 验收标准与 14.4 P0 回归第 1、2 条。
// 全部离线执行：不连接硬件、不 spawn 任何进程。
// 用法：node tools/test-device-inventory.mjs

import { resolveProfile, profileForTopology, profileSummary, PROFILE_VERSION } from '../app/core/hardware-profile.js';
import { buildExpectedInventory, diffInventory, inventorySummary } from '../app/core/device-inventory.js';
import { alignInstances, stableDeviceKey, describeIdentity } from '../app/core/device-identity.js';
import { detectTopology, instancesFromUorb } from '../app/core/topology.js';
import { buildGroups, buildPlan, planMeta } from '../app/core/registry.js';
import { judgeVecSensor, clearSensorCache, FAIL } from '../app/core/sensors.js';

let pass = 0;
let fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; return; }
  fail++;
  console.error(`  ✗ ${msg}`);
}
function eq(a, b, msg) {
  ok(JSON.stringify(a) === JSON.stringify(b), `${msg}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`);
}

const DMESG = [
  'bmi088_accel #0 on SPI bus 3',
  'bmi088_gyro #0 on SPI bus 3',
  'icm42688p #1 on SPI bus 2',
  'icm42670p #2 on SPI bus 1',
  'bmm150 #0 on I2C bus 4 address 0x10',
  'bmp388 #0 on I2C bus 4 address 0x77',
  'bmp388 #1 on I2C bus 2',
].join('\n');

// ============================================================================
console.log('— 4.5-6 Profile 解析与版本 —');
{
  const p = resolveProfile('px4_fmu-v6x');
  ok(!!p, '已知板型 px4_fmu-v6x 能解析出 Profile');
  eq(p?.profileVersion, PROFILE_VERSION, 'Profile 带版本号');
  eq(resolveProfile('px4_fmu-v99') , null, '未收录板型 → null（标未配置，不虚构）');
  eq(resolveProfile(''), null, '空板型 → null');
  eq(resolveProfile(null), null, 'null 板型 → null');
  ok(profileForTopology({ profileId: 'zettatree-v6x' })?.profileId === 'zettatree-v6x', '按拓扑 profileId 解析');
  eq(profileForTopology({}), null, '拓扑无 profileId → null');
  ok(profileSummary(null).includes('未配置'), '未配置 Profile 的摘要写明未配置');
  ok(profileSummary(p).includes(`v${PROFILE_VERSION}`), '已配置摘要带版本');
}

// ============================================================================
console.log('— 4.5-1/2 预期清单与差异比对 —');
{
  const p = resolveProfile('px4_fmu-v6x');
  const inv = buildExpectedInventory(p);
  ok(inv.length === 6, `V6X 预期清单 6 类（实际 ${inv.length}）`);
  const gyro = inv.find((e) => e.type === 'gyro');
  eq(gyro.slots, [0, 1, 2], '陀螺预期 3 槽位');
  eq(gyro.required, true, '陀螺为必需设备');
  eq(inv.find((e) => e.type === 'gps').required, false, 'GPS 为可选设备');
  eq(buildExpectedInventory(null), [], '无 Profile → 空清单');

  // 实例 #0、#2（缺 #1）：缺失必须被发现
  const d1 = diffInventory(inv, { gyro: [0, 2], accel: [0, 1, 2], mag: [0, 1, 2], baro: [0, 1], gps: [0], battery: [0] });
  eq(d1.confirmed, true, '实例明细可用 → 已裁决');
  ok(d1.missing.some((m) => m.type === 'gyro' && m.instance === 1), '预期 3 路只发现 2 路 → 缺失 gyro#1 被发现');
  ok(d1.matched.some((m) => m.type === 'gyro' && m.instance === 2), '真实实例 #2 按原编号命中（不重排）');
  eq(d1.missing.filter((m) => m.type === 'accel').length, 0, '齐全的类型无缺失');

  // Profile 外设备不得静默忽略
  const d2 = diffInventory(inv, { gyro: [0, 1, 2, 5], accel: [], mag: [], baro: [], gps: [], battery: [] });
  ok(d2.extra.some((x) => x.type === 'gyro' && x.instance === 5), '发现 Profile 外实例 #5 → 记入 extra');
  ok(d2.missing.some((m) => m.type === 'gps'), '未发现的 GPS 记入缺失（可选设备由调用方降级 SKIP）');

  // 实例明细不可用 → 不做裁决（不虚构缺失）
  const d3 = diffInventory(inv, null);
  eq(d3.confirmed, false, '明细不可用 → confirmed:false');
  eq(d3.missing.length, 0, '明细不可用 → 不做缺失裁决');
  ok(inventorySummary(d1, p).includes('缺失'), '差异摘要带缺失信息');
  ok(inventorySummary(d3, p).includes('不做预期/实际裁决'), '未裁决摘要如实写明');
}

// ============================================================================
console.log('— 4.5-1/3/4/5/7 Profile 模式检测项生成 —');
{
  const topo = {
    profileId: 'zettatree-v6x',
    confirmed: true,
    source: 'uorb top（实际发布实例）',
    gyro: 2, accel: 3, mag: 3, baro: 2, gps: 1, battery: 0,
    instances: { gyro: [0, 2], accel: [0, 1, 2], mag: [0, 1, 2], baro: [0, 1], gps: [0], battery: [] },
    note: '',
  };
  const groups = buildGroups(topo);
  const ids = groups.flatMap((g) => g.items.map((i) => i.id));

  // P0-01：发布者只有 2 路，预期 3 路 → 第 3 个检测项必须存在
  const gyroG = groups.find((g) => g.id === 'gyro');
  eq(gyroG.items.length, 3, '预期 3 路陀螺 → 3 个检测项（发布者 2 路不缩减检测项）');
  ok(ids.includes('gyro:1'), '预期存在但未发现的 gyro#1 仍有检测项（缺失不得无项）');

  // P0-02：实例 #0、#2 不得重排为 #0、#1
  const g2 = gyroG.items.find((i) => i.instance === 2);
  ok(!!g2, '真实实例 #2 存在检测项');
  eq(g2?.id, 'gyro:2', '实例 #2 的项目 id 保持 gyro:2（不压缩重排）');
  const g1 = gyroG.items.find((i) => i.instance === 1);
  eq(g1?.profileExpected, true, '缺失槽位标记为 Profile 预期项');

  // Profile 外设备生成额外检测项
  const topoExtra = { ...topo, instances: { ...topo.instances, gyro: [0, 1, 2, 5] }, gyro: 4 };
  const extraG = buildGroups(topoExtra).find((g) => g.id === 'gyro');
  eq(extraG.items.length, 4, 'Profile 外实例 #5 → 额外检测项（不静默忽略）');
  const x5 = extraG.items.find((i) => i.instance === 5);
  eq(x5?.extraDevice, true, '额外设备打 extraDevice 标记');
  ok(x5?.label.includes('Profile 外'), '额外设备标签写明 Profile 外');

  // 可选设备：确认未发现 → SKIP（不隐藏、不 FAIL）
  const gpsG = groups.find((g) => g.id === 'gps');
  ok(!!gpsG, 'Profile 模式下 GPS 组存在（未执行项不隐藏）');
  const gps1 = gpsG.items.find((i) => i.instance === 1);
  ok(!!gps1?.skip, `未发现的 GPS 槽位带 SKIP 原因（实际 ${JSON.stringify(gps1?.skip)}）`);
  const gps0 = gpsG.items.find((i) => i.instance === 0);
  ok(!gps0?.skip, '已发现的 GPS 槽位正常待测');
  const bat0 = groups.find((g) => g.id === 'battery').items.find((i) => i.instance === 0);
  ok(!!bat0?.skip, '未发现的电池实例带 SKIP 原因');

  // 实例明细未确认（null）→ 只按预期槽位生成，不做缺失裁决
  const topoUnconfirmed = { ...topo, instances: null, confirmed: false };
  const ug = buildGroups(topoUnconfirmed).find((g) => g.id === 'gyro');
  eq(ug.items.length, 3, '明细未确认 → 按预期 3 槽位生成');
  const umeta = planMeta(topoUnconfirmed);
  eq(umeta.inventory.confirmed, false, '明细未确认 → 计划元数据不裁决');
}

// ============================================================================
console.log('— master 固定默认槽位：无 Profile 也不能被实际路数缩减 —');
{
  const legacy = buildGroups({ gyro: 1, accel: 1, mag: 1, baro: 1, gps: 0, battery: 0 });
  const ids = legacy.flatMap((g) => g.items.map((i) => i.id));
  eq(legacy.find((g) => g.id === 'gyro').items.length, 3, '无 Profile：仍生成 master 规定的 3 路陀螺基准槽位');
  eq(legacy.find((g) => g.id === 'accel').items.length, 3, '无 Profile：仍生成 master 规定的 3 路加速度计基准槽位');
  eq(legacy.find((g) => g.id === 'mag').items.length, 1, '无 Profile：磁力计默认只生成 #1');
  eq(legacy.find((g) => g.id === 'baro').items.length, 2, '无 Profile：仍生成 master 规定的 2 路气压计基准槽位');
  const legacyGyro3 = legacy.find((g) => g.id === 'gyro').items.find((i) => i.id === 'gyro:2');
  eq(legacyGyro3?.required, true, '未识别板型时 master 基准的 IMU #3 仍为必需项');
  ok(!ids.includes('gps:0'), '无 Profile 且 gps=0 → 不生成 GPS 项（旧行为）');
  ok(!ids.includes('battery:0'), '无 Profile 且 battery=0 → 不生成电池项（旧行为）');
  const meta = planMeta({ gyro: 1 });
  eq(meta.profile.configured, false, '无 Profile → configured=false');
  ok(meta.profile.note.includes('未验证'), '未配置写明覆盖完整性未验证');
}

// ============================================================================
console.log('— 计划元数据（Profile 版本进入计划/报告，4.5-6） —');
{
  const topo = {
    profileId: 'zettatree-v6x',
    gyro: 3, accel: 3, mag: 3, baro: 2, gps: 2, battery: 1,
    instances: { gyro: [0, 1, 2], accel: [0, 1, 2], mag: [0, 1, 2], baro: [0], gps: [0, 1], battery: [0] },
  };
  const plan = buildPlan(topo);
  eq(plan.profile.configured, true, 'buildPlan 带 configured Profile');
  eq(plan.profile.profileVersion, PROFILE_VERSION, 'buildPlan 带 Profile 版本');
  eq(plan.inventory.confirmed, true, 'buildPlan 带预期/实际差异');
  eq(plan.inventory.missing.filter((m) => m.type === 'baro').length, 1, '气压预期 2 只发现 1 → 缺失 1');
  eq(plan.items.filter((it) => it.groupId === 'gyro').length, 3, '扁平清单同样按预期生成');
}

// ============================================================================
console.log('— 端到端：uORB 只发布 2 路 → 检测计划仍有 3 路陀螺（P0-01 主链路） —');
{
  const table = {
    sensor_gyro: { 0: 400, 1: 400 },          // 第 3 路完全不发布
    sensor_accel: { 0: 400, 1: 400, 2: 400 },
    sensor_mag: { 0: 20, 1: 20, 2: 20 },
    sensor_baro: { 0: 23, 1: 23 },
    sensor_gps: { 0: 10 },
    battery_status: { 0: 1 },
  };
  const conn = { async getUorbTop() { return table; }, async getDmesg() { return ''; } };
  const topo = await detectTopology(conn, {}, { firmwareType: 'px4', boardModel: 'px4_fmu-v6x' });
  eq(topo.profileId, 'zettatree-v6x', '板型可识别 → 拓扑挂上 Profile');
  eq(topo.instances.gyro, [0, 1], '实例明细保留真实编号');
  const plan = buildPlan(topo);
  eq(plan.profile.configured, true, '计划使用已配置 Profile');
  ok(plan.inventory.missing.some((m) => m.type === 'gyro' && m.instance === 2), '预期 gyro#2 未发布 → 比对判缺失');
  const gyroIds = plan.items.filter((it) => it.groupId === 'gyro').map((it) => it.id);
  eq(gyroIds, ['gyro:0', 'gyro:1', 'gyro:2'], '检测项仍为 3 路（发布者 2 路不缩减检测项）');

  // 板型识别不了 → 不挂 Profile（不虚构板型）
  const topoUnknown = await detectTopology(conn, {}, { firmwareType: 'px4', boardModel: '' });
  eq(topoUnknown.profileId, null, '板型未知 → profileId=null');
  eq(buildPlan(topoUnknown).profile.configured, false, '板型未知 → 计划标未配置');
}

// ============================================================================
console.log('— 4.5-7 缺失设备不能获得 PASS（judgeVecSensor 缺实例路径） —');
{
  const listeners = {};
  const conn = {
    getDmesg: async () => DMESG,
    sendNshCommand: async (cmd) => {
      const m = /^listener (\w+)$/.exec(cmd);
      return (m && listeners[m[1]]) || '';
    },
  };
  const st = { hwVersion: '0x003', imuGyroRateMax: 400, uorbTop: { sensor_gyro: { 0: 400, 1: 400 } } };
  clearSensorCache(st);
  const r = await judgeVecSensor(conn, st, '陀螺仪 IMU#3', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 2);
  eq(r.status, FAIL, '不存在的实例判 FAIL（缺失不得 PASS）');
  ok(String(r.detail).includes('不存在'), `缺失结论写明不存在（实际：${r.detail}）`);

  // 实例 #0 正常路径不受影响（回归）
  listeners.sensor_gyro = [
    'Instance 0:',
    'timestamp: 123456789 (0.01 seconds ago)',
    'x: 0.0012', 'y: -0.0008', 'z: 0.0021',
    'temperature: 31.5',
    'device_id: 1000 (Type: 0x66, SPI:3)',
    'error_count: 0',
    'clip_counter: [0, 0, 0]',
    'samples: 8',
    'Instance 1:',
    'timestamp: 123456789 (0.01 seconds ago)',
    'x: 0.0011', 'y: -0.0009', 'z: 0.0020',
    'temperature: 31.5',
    'device_id: 1001 (Type: 0x66, SPI:2)',
    'error_count: 0',
    'clip_counter: [0, 0, 0]',
    'samples: 8',
  ].join('\n');
  st.uorbTop = { sensor_gyro: { 0: 400, 1: 400 } };
  clearSensorCache(st);
  const p0 = await judgeVecSensor(conn, st, '陀螺仪 IMU#1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  ok(p0.status !== FAIL || !String(p0.detail).includes('不存在'), '存在的实例不走缺失路径');
}

// ============================================================================
console.log('— 实例身份工具（device-identity） —');
{
  eq(stableDeviceKey('sensor_gyro', 0), 'sensor_gyro#0', '稳定标识 = topic#实例号');
  eq(stableDeviceKey('sensor_gyro', 2, { deviceId: 1002 }), 'sensor_gyro#2+dev1002', '可获得 device_id 时并入标识');
  eq(stableDeviceKey('sensor_gyro', 2, { deviceId: null }), 'sensor_gyro#2', '无 device_id 不虚构');

  const a = alignInstances([0, 1, 2], [0, 2]);
  eq(a.confirmed, true, '明细可用 → 已裁决');
  eq(a.missing, [1], '缺失槽位 = [1]');
  eq(a.pairs.find((p) => p.slot === 2).instance, 2, '槽位 2 对齐实例 2（不重排）');
  eq(a.pairs.find((p) => p.slot === 1).found, false, '缺失槽位 found=false');
  eq(a.extras, [], '无 Profile 外实例');

  const b = alignInstances([0, 1], [0, 1, 4]);
  eq(b.extras, [4], 'Profile 外实例进 extras');

  const c = alignInstances([0, 1, 2], null);
  eq(c.confirmed, false, '明细 null → 不裁决');
  eq(c.missing, [], '明细 null → 不判缺失');
  eq(c.pairs.every((p) => p.found === null), true, '明细 null → found=null（未知）');

  const d = alignInstances([2, 0, 1], [1, 0]);
  eq(d.pairs.map((p) => p.slot), [0, 1, 2], '预期槽位排序去重');
  eq(d.missing, [2], '按真实编号判缺失');

  eq(describeIdentity(null), '', '无身份信息 → 空串（不虚构）');
  eq(describeIdentity({ model: 'bmi088', bus: 'SPI', busNum: 3, addr: null }), 'bmi088 / SPI bus 3', '身份描述拼装');
}

// ============================================================================
console.log('— instancesFromUorb 真实编号保留 —');
{
  const inst = instancesFromUorb({ sensor_gyro: { 0: 400, 2: 400 }, sensor_accel: { 0: 400 } });
  eq(inst.gyro, [0, 2], '不连续实例号原样保留（不压缩重排）');
  eq(inst.accel, [0], '单实例正常');
  eq(inst.mag, [], '未发布 → 空数组（不是 null：明细可读且确实没有）');
}

console.log(`\n通过 ${pass} / 失败 ${fail}`);
if (fail) process.exit(1);
