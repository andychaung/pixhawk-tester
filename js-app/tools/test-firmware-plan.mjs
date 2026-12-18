'use strict';

// 离线自检：固件识别 + 拓扑探测 + 检测项目动态生成。
import {
  detectFirmware, firmwareFromHeartbeat, firmwareFromShell, boardFromShell, FW,
} from '../app/core/fwdetect.js';
import {
  detectTopology, defaultTopology, countsFromUorb, countsFromRegistry, topologySummary,
} from '../app/core/topology.js';
import { buildGroups, buildPlan, defaultSelection } from '../app/core/registry.js';
import { parseSensorRegistry } from '../app/core/sensors.js';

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

console.log('— 固件识别 —');
eq(firmwareFromHeartbeat({ autopilot: 12 }), FW.PX4, 'autopilot=12 → PX4');
eq(firmwareFromHeartbeat({ autopilot: 3 }), FW.ARDUPILOT, 'autopilot=3 → ArduPilot');
eq(firmwareFromHeartbeat({ autopilot: 22 }), null, 'Betaflight 不是已知族 → null');
eq(firmwareFromHeartbeat({ autopilot: 0 }), null, 'autopilot=0 → null');
eq(firmwareFromHeartbeat(null), null, '没有心跳 → null');

eq(firmwareFromShell('NuttX v9.0.0\nBOARD: px4_fmu-v6x'), FW.PX4, 'NuttX 回显 → PX4');
eq(firmwareFromShell('ArduPilot v4.5.0 (0123abc)'), FW.ARDUPILOT, 'ArduPilot 回显 → ArduPilot');
eq(firmwareFromShell(''), null, '空回显 → null');
eq(boardFromShell('BOARD: px4_fmu-v6x\n...'), 'px4_fmu-v6x', '板型标识解析');

console.log('— detectFirmware —');
const mkConn = ({ hb = null, shell = '' } = {}) => ({
  heartbeatInfo: hb,
  async sendNshCommand(cmd) {
    if (cmd === 'ver all') return shell;
    return '';
  },
});

let fw = await detectFirmware(mkConn({ hb: { autopilot: 12 } }), { shellProbe: false });
eq(fw.type, FW.PX4, '心跳 PX4 → 类型 px4');
ok(fw.evidence.join('').includes('autopilot=12'), '心跳判据写进 evidence');

fw = await detectFirmware(mkConn({ hb: { autopilot: 3 } }), { shellProbe: false });
eq(fw.type, FW.ARDUPILOT, '心跳 ArduPilot → 类型 ardupilot');
eq(fw.hasShell, false, 'ArduPilot 无 shell');

fw = await detectFirmware(mkConn({ hb: { autopilot: 0 }, shell: 'NuttX v9\nBOARD: px4_fmu-v6x' }));
eq(fw.type, FW.PX4, '心跳未登记 + shell 识别 → px4');
eq(fw.board, 'px4_fmu-v6x', 'shell 板型带出');
eq(fw.hasShell, true, '有 shell 回显');

fw = await detectFirmware(mkConn({ hb: { autopilot: 0 }, shell: '' }));
eq(fw.type, FW.GENERIC, '心跳未登记 + 无 shell → 通用固件');
eq(fw.custom, true, '通用固件标记 custom');

console.log('— 拓扑计数 —');
eq(countsFromUorb({
  sensor_gyro: { 0: 400, 1: 400, 2: 400 },
  sensor_accel: { 0: 200, 1: 397, 2: 402 },
  sensor_mag: { 0: 20 },
  sensor_baro: { 0: 23, 1: 23 },
  sensor_gps: { 0: 10 },
  battery_status: { 0: 1 },
}), {
  gyro: 3, accel: 3, mag: 1, baro: 2, gps: 1, battery: 1,
}, 'uorb top 实例计数');

const DMESG = `
bmi088_accel #0 on SPI bus 1
bmi088_gyro #0 on SPI bus 1
bmm150 #0 on I2C bus 4 (0x10)
bmp388 #0 on I2C bus 4 (0x77)
`;
eq(countsFromRegistry(parseSensorRegistry(DMESG)), {
  gyro: 1, accel: 1, mag: 1, baro: 1,
}, 'dmesg 驱动注册行计数');

console.log('— detectTopology —');
const topoConn = {
  async getUorbTop() {
    return {
      sensor_gyro: { 0: 400, 1: 400, 2: 400 },
      sensor_accel: { 0: 200, 1: 397, 2: 402 },
      sensor_mag: { 0: 20 },
      sensor_baro: { 0: 23, 1: 23 },
    };
  },
  async getDmesg() { return DMESG; },
};
let topo = await detectTopology(topoConn, {}, { firmwareType: 'px4' });
eq(topo.confirmed, true, 'uorb 可读 → 拓扑已确认');
eq([topo.gyro, topo.accel, topo.mag, topo.baro], [3, 3, 1, 2], '拓扑路数');
eq(topo.source, 'uorb top（实际发布实例）', '拓扑来源');

const emptyConn = {
  async getUorbTop() { return {}; },
  async getDmesg() { return ''; },
};
topo = await detectTopology(emptyConn, {}, { firmwareType: 'px4' });
eq(topo.confirmed, false, '都读不到 → 未确认');
eq(topo.gyro, 3, '未确认时退回默认路数');

topo = await detectTopology(emptyConn, {}, { firmwareType: 'ardupilot' });
ok(topo.note.includes('MAVLink'), '非 PX4 固件标注由 MAVLink 推算');

eq(defaultTopology().gyro, 3, '占位拓扑默认 3 路陀螺');
ok(topologySummary(topo).includes('来源'), '拓扑摘要带来源');

console.log('— master 默认项目基准生成 —');
const oneImu = buildGroups({
  gyro: 1, accel: 1, mag: 1, baro: 1, gps: 0, battery: 0,
});
const ids = (groups) => groups.flatMap((g) => g.items.map((i) => i.id));
ok(!ids(oneImu).includes('gps:0'), '没有 GPS 时不生成 GPS 项');
ok(!ids(oneImu).includes('battery:0'), '没有电源模块时不生成电池项');
eq(oneImu.find((g) => g.id === 'gyro').items.length, 3, '实际仅发现 1 路陀螺，仍保留 master 3 个基准项目');
eq(oneImu.find((g) => g.id === 'baro').items.length, 2, '实际仅发现 1 路气压，仍保留 master 2 个基准项目');

const v6x = buildGroups({
  gyro: 3, accel: 3, mag: 1, baro: 2, gps: 2, battery: 1,
});
eq(v6x.find((g) => g.id === 'gyro').items.length, 3, '3 路陀螺 → 3 个项目');
eq(v6x.find((g) => g.id === 'mag').items.length, 1, 'master 默认磁力计只测 #1');
eq(v6x.find((g) => g.id === 'baro').items.length, 2, '气压 2 路 → 2 个项目');
eq(v6x.find((g) => g.id === 'gps').items.length, 2, 'GPS 2 座 → 2 个项目');

const plan = buildPlan({ gyro: 3, accel: 3, mag: 1, baro: 2, gps: 0, battery: 0 });
ok(plan.items.every((it) => it.groupId && it.groupLabel), '扁平项目带分组信息');
const sel = defaultSelection(plan.items);
ok(sel.has('gyro:0') && sel.has('accel:2'), '默认勾选含陀螺/加计全部路');
ok(!sel.has('gps:0'), '默认不勾选 GPS');
ok(sel.has('storage:fram') && sel.has('storage:write') && sel.has('storage:sd')
  && sel.has('hardware:io') && sel.has('hardware:phy'), '默认含 FRAM 读写、SD、IO 与 Ethernet PHY');
ok(!sel.has('hardware:ping') && !sel.has('can:loop'), '默认不含 Ethernet ping 与 CAN');

console.log(`\n通过 ${pass} / 失败 ${fail}`);
if (fail) process.exit(1);
