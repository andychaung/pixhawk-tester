// 离线断言：速率判据按器件型号查表后，V6X 其它修订版不再逐条 WARN。
// 用法：node tools/test-rate-models.mjs
import { judgeVecSensor, testBaro, clearSensorCache } from '../app/core/sensors.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let n = 0;
const ok = (c, m) => {
  n++;
  if (!c) { console.error('FAIL ' + m); process.exitCode = 1; } else console.log('ok   ' + m);
};

const DMESG_REV3 = [
  'bmi088_accel #0 on SPI bus 3',
  'bmi088_gyro #0 on SPI bus 3',
  'icm42688p #1 on SPI bus 2',
  'icm42670p #2 on SPI bus 1',
  'bmm150 #0 on I2C bus 4 address 0x10',
  'bmp388 #0 on I2C bus 4 address 0x77',
  'bmp388 #1 on I2C bus 2',
].join('\n');

const DMESG_REV1 = [
  'icm20649 #0 on SPI bus 3',
  'icm42688p #1 on SPI bus 2',
  'icm42670p #2 on SPI bus 1',
  'bmm150 #0 on I2C bus 4 address 0x10',
  'bmp388 #0 on I2C bus 4 address 0x77',
  'bmp388 #1 on I2C bus 2',
].join('\n');

const DMESG_REV8 = [
  'icm45686 #0 on SPI bus 3',
  'icm45686 #1 on SPI bus 2',
  'icm45686 #2 on SPI bus 1',
  'bmm150 #0 on I2C bus 4 address 0x10',
  'icp20100 #0 on I2C bus 4 address 0x77',
  'bmp388 #1 on I2C bus 2',
].join('\n');

function accelBlock(inst, type, bus, busNum, addr, z = 9.79) {
  return `Instance ${inst}:
timestamp: 123456789 (0.01 seconds ago)
x: 0.02
y: -0.03
z: ${z}
temperature: 31.5
device_id: ${1000 + inst} (Type: ${type}, ${bus}:${busNum}${addr ? ` (${addr})` : ''})
error_count: 0
clip_counter: [0, 0, 0]
samples: 8
`;
}

function gyroBlock(inst, type, bus, busNum, addr) {
  return `Instance ${inst}:
timestamp: 123456789 (0.01 seconds ago)
x: 0.0012
y: -0.0008
z: 0.0021
temperature: 31.5
device_id: ${1000 + inst} (Type: ${type}, ${bus}:${busNum}${addr ? ` (${addr})` : ''})
error_count: 0
clip_counter: [0, 0, 0]
samples: 8
`;
}

function magBlock(inst) {
  return `Instance ${inst}:
timestamp: 123456789 (0.02 seconds ago)
x: 0.21
y: -0.05
z: 0.36
temperature: 30.0
device_id: ${2000 + inst} (Type: 0x43, I2C:4 (0x10))
error_count: 0
samples: 8
`;
}

function baroBlock(inst, type, bus, busNum, addr) {
  return `Instance ${inst}:
timestamp: 123456789 (0.02 seconds ago)
pressure: 100850.0
temperature: 30.2
device_id: ${3000 + inst} (Type: ${type}, ${bus}:${busNum}${addr ? ` (${addr})` : ''})
error_count: 0
`;
}

function makeConn(dmesg, listeners) {
  const calls = new Map();
  return {
    getDmesg: async () => dmesg,
    sendNshCommand: async (cmd) => {
      const m = /^listener (\w+)$/.exec(cmd);
      if (!m || !listeners[m[1]]) return '';
      const count = calls.get(m[1]) || 0;
      calls.set(m[1], count + 1);
      // 模拟健康传感器流：每次独立 listener 快照的样本时间戳前进。
      return listeners[m[1]].replace(/timestamp: (\d+)/g,
        (_all, value) => `timestamp: ${Number(value) + count * 100000}`);
    },
  };
}

function makeState(hwVersion, rates) {
  const s = { hwVersion, imuGyroRateMax: 400, uorbTop: rates };
  clearSensorCache(s);
  return s;
}

// --- rev3（0x003）回归：BMI088 加计半率仍 PASS 且带比例说明 ---
{
  const conn = makeConn(DMESG_REV3, {
    sensor_accel: accelBlock(0, '0x6a', 'SPI', 3) + accelBlock(1, '0x26', 'SPI', 2) + accelBlock(2, '0x2a', 'SPI', 1),
    sensor_gyro: gyroBlock(0, '0x66', 'SPI', 3) + gyroBlock(1, '0x26', 'SPI', 2) + gyroBlock(2, '0x2a', 'SPI', 1),
    sensor_mag: magBlock(0),
  });
  const st = makeState('0x003', {
    sensor_accel: { 0: 200, 1: 397, 2: 402 },
    sensor_gyro: { 0: 400, 1: 397, 2: 402 },
    sensor_mag: { 0: 20 },
  });
  const r = await judgeVecSensor(conn, st, '加计 #1', 'sensor_accel', 'a', 'm/s²', 'accel', 0);
  ok(r.status === 'PASS' && r.detail.includes('× 0.5'), 'rev3 BMI088 加计 200Hz PASS 带半率说明');
  const g = await judgeVecSensor(conn, st, '陀螺 #1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  ok(g.status === 'PASS' && !g.detail.includes('未识别'), 'rev3 陀螺 PASS 无版本 WARN');
  const m = await judgeVecSensor(conn, st, '磁 #1', 'sensor_mag', 'm', 'Ga', 'mag', 0);
  ok(m.status === 'PASS', 'rev3 磁 PASS');
}

// --- rev1（0x001，IMU1=ICM-20649）：全率判据生效，不再 fallback WARN ---
{
  const conn = makeConn(DMESG_REV1, {
    sensor_accel: accelBlock(0, '0x22', 'SPI', 3) + accelBlock(1, '0x26', 'SPI', 2) + accelBlock(2, '0x2a', 'SPI', 1),
    sensor_gyro: gyroBlock(0, '0x22', 'SPI', 3) + gyroBlock(1, '0x26', 'SPI', 2) + gyroBlock(2, '0x2a', 'SPI', 1),
  });
  const st = makeState('0x001', {
    sensor_accel: { 0: 400, 1: 397, 2: 402 },
    sensor_gyro: { 0: 400, 1: 397, 2: 402 },
  });
  const r = await judgeVecSensor(conn, st, '加计 #1', 'sensor_accel', 'a', 'm/s²', 'accel', 0);
  ok(r.status === 'PASS' && !r.detail.includes('未识别') && !r.detail.includes('未收录'),
    'rev1 ICM-20649 加计 400Hz PASS（全率判据，无 WARN）');
  const slow = makeState('0x001', { sensor_accel: { 0: 100, 1: 397, 2: 402 } });
  const f = await judgeVecSensor(conn, slow, '加计 #1', 'sensor_accel', 'a', 'm/s²', 'accel', 0);
  ok(f.status === 'FAIL' && f.detail.includes('标称 400 Hz'), 'rev1 加计掉到 100Hz 仍 FAIL 且点名标称');
}

// --- rev8（ICM-45686 / ICP20100 未收录）：保守下限 + PASS 说明，不 WARN ---
{
  const conn = makeConn(DMESG_REV8, {
    sensor_accel: accelBlock(0, '0x2b', 'SPI', 3) + accelBlock(1, '0x2b', 'SPI', 2) + accelBlock(2, '0x2b', 'SPI', 1),
    sensor_gyro: gyroBlock(0, '0x2b', 'SPI', 3) + gyroBlock(1, '0x2b', 'SPI', 2) + gyroBlock(2, '0x2b', 'SPI', 1),
    sensor_baro: baroBlock(0, '0x68', 'I2C', 4, '0x77') + baroBlock(1, '0x67', 'I2C', 2),
  });
  const st = makeState('0x008', {
    sensor_accel: { 0: 200, 1: 400, 2: 400 },
    sensor_gyro: { 0: 400, 1: 400, 2: 400 },
    sensor_baro: { 0: 50, 1: 23 },
  });
  const g = await judgeVecSensor(conn, st, '陀螺 #1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  ok(g.status === 'SKIP' && g.detail.includes('未验证'), 'rev8 ICM-45686 陀螺速率依据未验证 → SKIP');
  const a = await judgeVecSensor(conn, st, '加计 #1', 'sensor_accel', 'a', 'm/s²', 'accel', 0);
  ok(a.status === 'SKIP' && a.detail.includes('未验证'), 'rev8 ICM-45686 加计速率依据未验证 → SKIP');
  const b = await testBaro(conn, st, 0);
  ok(b.status === 'SKIP' && b.detail.includes('未验证'), 'rev8 ICP20100 气压速率依据未验证 → SKIP');
  const b2 = await testBaro(conn, st, 1);
  ok(b2.status === 'PASS' && !b2.detail.includes('未收录'), 'rev8 BMP388 气压按固定下限 PASS');
  const dead = makeState('0x008', { sensor_gyro: { 0: 40, 1: 400, 2: 400 } });
  const f = await judgeVecSensor(conn, dead, '陀螺 #1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  ok(f.status === 'FAIL', 'rev8 陀螺 40Hz 严重掉速仍 FAIL');
}

// --- 型号完全识别不出：采样率子项 SKIP，不把未知依据标为 WARN/PASS ---
{
  const conn = makeConn('', { sensor_gyro: gyroBlock(0, '0x99', 'SPI', 9) });
  const st = makeState(null, { sensor_gyro: { 0: 400 } });
  const r = await judgeVecSensor(conn, st, '陀螺 #1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  ok(r.status === 'SKIP' && r.detail.includes('采样率子项未验证'), '型号识别不出、速率依据缺失 → SKIP');
}

// --- 按板子实际速率判定：IMU_GYRO_RATEMAX 是多少就按多少判，不改板子参数 ---
{
  const conn = makeConn(DMESG_REV1, {
    sensor_gyro: gyroBlock(0, '0x22', 'SPI', 3) + gyroBlock(1, '0x26', 'SPI', 2) + gyroBlock(2, '0x2a', 'SPI', 1),
  });
  const st = makeState('0x001', { sensor_gyro: { 0: 200, 1: 397, 2: 402 } });
  st.imuGyroRateMax = 200;                       // 板子实际就配成 200 Hz
  const g = await judgeVecSensor(conn, st, '陀螺 #1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  ok(g.status === 'PASS' && g.detail.includes('IMU_GYRO_RATEMAX 200 Hz'),
    '板子实际 200Hz → 按 200Hz 判 PASS（不按 400Hz 判）');
  const slow = makeState('0x001', { sensor_gyro: { 0: 100, 1: 397, 2: 402 } });
  slow.imuGyroRateMax = 200;
  const f = await judgeVecSensor(conn, slow, '陀螺 #1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  ok(f.status === 'FAIL' && f.detail.includes('标称 200 Hz'),
    '板子实际 200Hz 却只发 100Hz → 仍 FAIL（按实际速率的下限）');
}

// --- 代码里不再改写飞控的速率参数 ---
{
  const root = path.resolve(fileURLToPath(new URL('../app/', import.meta.url)));
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) files.push(p);
    }
  };
  walk(root);
  const hits = files.filter((f) => /param\s+set\s+IMU_GYRO_RATEMAX/.test(fs.readFileSync(f, 'utf8')));
  ok(hits.length === 0, '代码里不再写 IMU_GYRO_RATEMAX（不改板子实际速率）');
  ok(!fs.existsSync(path.join(root, 'core', 'rate-config.js')), '速率统一模块已删除');
}

console.log(`${n} assertions, exit=${process.exitCode || 0}`);
