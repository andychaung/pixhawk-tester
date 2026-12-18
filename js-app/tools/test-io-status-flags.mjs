'use strict';

import { testIo } from '../app/core/hardware.js';
import { PASS, FAIL } from '../app/core/sensors.js';

let pass = 0;
let fail = 0;
function eq(actual, expected, message) {
  if (actual === expected) { pass++; return; }
  fail++;
  console.error(`  ✗ ${message}（期望 ${expected}，实际 ${actual}）`);
}
function ok(value, message) {
  if (value) { pass++; return; }
  fail++;
  console.error(`  ✗ ${message}`);
}
function mockConn(output) {
  return { async sendNshCommand(command) {
    eq(command, 'px4io status', '读取 PX4IO 状态');
    return output;
  } };
}
const base = [
  'protocol 1 hardware 2 bootloader 3',
  'crc 0x1234',
].join('\n');

console.log('— PX4IO 状态标志带空格时必须正确解析 —');
{
  const r = await testIo(mockConn([
    base,
    'status_init_ok: true',
    'status_fmu_initialized: true',
    'status_arm_sync: true',
    'alarm_pwm_error: false',
  ].join('\n')));
  eq(r.status, PASS, '初始化与 FMU 接口均为 true → PASS');
  ok(r.detail.includes('status_init_ok') === false, '通过详情保留正常状态摘要');
}

console.log('— PX4IO 初始化失败不得 PASS —');
{
  const r = await testIo(mockConn([
    base,
    'status_init_ok: false',
    'status_fmu_initialized: true',
    'status_arm_sync: true',
    'alarm_pwm_error: false',
  ].join('\n')));
  eq(r.status, FAIL, 'status_init_ok=false → FAIL');
}

console.log('— PX4IO FMU 接口未建立不得 PASS —');
{
  const r = await testIo(mockConn([
    base,
    'status_init_ok: true',
    'status_fmu_initialized: false',
    'status_arm_sync: true',
    'alarm_pwm_error: false',
  ].join('\n')));
  eq(r.status, FAIL, 'status_fmu_initialized=false → FAIL');
}

console.log('— PX4IO PWM 告警不得 PASS —');
{
  const r = await testIo(mockConn([
    base,
    'status_init_ok: true',
    'status_fmu_initialized: true',
    'status_arm_sync: true',
    'alarm_pwm_error: true',
  ].join('\n')));
  eq(r.status, FAIL, 'alarm_pwm_error=true → FAIL');
}

console.log(`\nio-status-flags: 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
