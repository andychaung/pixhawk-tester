'use strict';

// Startup log classification regression. This is an offline parser test only;
// it does not claim a complete physical boot sequence has been captured.
import { testDmesg } from '../app/core/hardware.js';
import { PASS, FAIL, WARN } from '../app/core/sensors.js';

let pass = 0;
let fail = 0;
function eq(actual, expected, message) {
  if (actual === expected) pass++;
  else { fail++; console.error(`  ✗ ${message}（期望 ${expected}，实际 ${actual}）`); }
}
function ok(value, message) {
  if (value) pass++;
  else { fail++; console.error(`  ✗ ${message}`); }
}

const makeConn = (log) => ({ getDmesg: async () => log });
const longTail = 'system startup diagnostic record '.repeat(5);

console.log('— 启动日志为空/过短/无启动指纹不得 PASS —');
{
  eq((await testDmesg(makeConn(''))).status, FAIL, '空日志 → FAIL（主分支默认判据）');
  eq((await testDmesg(makeConn('short log'))).status, FAIL, '短日志 → FAIL（主分支默认判据）');
  const noBoot = `runtime message without boot boundary\n${longTail}`;
  eq((await testDmesg(makeConn(noBoot))).status, WARN, '无启动过程指纹 → WARN');
}

console.log('— 白名单外 ERROR 必须保留并判 FAIL —');
{
  const log = `data rate: 250\nERROR [imu] unexpected initialization failure\n${longTail}`;
  const result = await testDmesg(makeConn(log));
  eq(result.status, FAIL, '未知 ERROR → FAIL');
  ok(result.detail.includes('unexpected initialization failure'), '未知错误原文进入证据');
}

console.log('— 白名单 ERROR 只作为非硬件告警记录 —');
{
  const log = `using network interface\nERROR [param] param import failed\n${longTail}`;
  const result = await testDmesg(makeConn(log));
  eq(result.status, PASS, '仅命中已知白名单 ERROR 且存在启动指纹 → 不误判硬件 FAIL');
  ok(result.detail.includes('参数包半截'), '白名单解释说明保留');
}

console.log(`boot-log: 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
