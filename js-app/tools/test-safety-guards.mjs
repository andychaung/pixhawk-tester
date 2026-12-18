'use strict';

// Safety guard regressions for non-read-only and incomplete hardware evidence.
// Offline only: these tests never connect to a flight controller or write board data.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { buildPlan, defaultSelection } from '../app/core/registry.js';
import { FW } from '../app/core/fwdetect.js';
import { testApCan } from '../app/core/ap-tests.js';
import { testDmesg, testIo, testEthernetPhy } from '../app/core/hardware.js';
import { testSdCard } from '../app/core/memory.js';
import { PASS, WARN, SKIP } from '../app/core/sensors.js';

let pass = 0;
let fail = 0;
function ok(condition, message) {
  if (condition) { pass++; return; }
  fail++;
  console.error(`  ✗ ${message}`);
}
function eq(actual, expected, message) {
  ok(actual === expected, `${message}（期望 ${expected}，实际 ${actual}）`);
}

console.log('— FRAM 写通路属于主分支默认项目，但执行前必须二次确认 —');
{
  const plan = buildPlan({}, { firmware: FW.PX4 });
  const writeItem = plan.items.find((item) => item.id === 'storage:write');
  ok(!!writeItem, 'FRAM 写通路仍可在用户显式选择时执行');
  eq(writeItem?.default, true, 'FRAM 写通路纳入主分支默认检测选择');
  eq(writeItem?.required, true, 'FRAM 写通路是默认必测项');
  ok(defaultSelection(plan.items).has('storage:write'), '默认选择集合包含 storage:write');
}

console.log('— FRAM 写入必须在批量检测和单项复测前二次确认 —');
{
  const here = dirname(fileURLToPath(import.meta.url));
  const source = readFileSync(resolve(here, '../app/views/basic.js'), 'utf8');
  ok(source.includes('async function confirmPersistentWrite(ids)'), '基础检测视图实现持久化写入确认函数');
  ok(/if \(!\(await confirmPersistentWrite\(ids\)\)\)/.test(source), '批量检测执行前调用写入确认');
  ok(/if \(!\(await confirmPersistentWrite\(\[id\]\)\)\)/.test(source), '单项复测执行前调用写入确认');
  ok(source.includes('未执行 param save'), '取消确认明确记录不会执行 param save');
}

console.log('— ArduPilot CAN_FRAME 观察不得冒充 CAN 控制器硬件通过 —');
{
  const telemetry = { can: [{ bus: 1, id: 0x123 }], waitFor: async () => true };
  const result = await testApCan({}, { apTelemetry: telemetry });
  eq(result.status, WARN, '仅收到 MAVLink CAN_FRAME → WARN，而非 PASS');
  ok(/未验证控制器收发/.test(result.detail), '结果明确列出未验证的硬件能力');
  const empty = await testApCan({}, { apTelemetry: { can: [], waitFor: async () => false } });
  eq(empty.status, SKIP, '没有 CAN_FRAME → SKIP，不臆测控制器故障');
}

console.log('— 主分支默认硬件项目缺少证据不得 SKIP —');
{
  eq((await testDmesg({ getDmesg: async () => '' })).status, 'FAIL', '启动日志为空 → FAIL');
  eq((await testIo({ sendNshCommand: async () => '' })).status, 'FAIL', 'px4io status 无输出 → FAIL');
  eq((await testIo({ sendNshCommand: async () => 'protocol 5 hardware 2 bootloader 3 crc 0x6603896e' })).status,
    'FAIL', 'IO 固件版本有回显但缺少初始化状态字段 → FAIL');
  eq((await testEthernetPhy({ sendNshCommand: async () => '', getDmesg: async () => '' })).status, 'FAIL', 'eth0 无输出 → FAIL');
  eq((await testSdCard({ sendNshCommand: async () => '' })).status, 'FAIL', 'SD 卡未挂载 → FAIL');
}

console.log('— 以太网 PHY 默认项目继承主分支：未勾选 ping 时链路 DOWN 不阻断 PASS —');
{
  const conn = {
    sendNshCommand: async () => 'eth0 Link encap:Ethernet HWaddr 12:34:56:78:9A:BC\\n',
    getDmesg: async () => '',
  };
  const result = await testEthernetPhy(conn);
  eq(result.status, PASS, '未勾选可选 ping 时，MAC 有效且链路 DOWN → PASS（与 master 一致）');
  ok(/PHY 收发不在本项判定范围/.test(result.detail), '结果指出物理层尚未验证');
  const pingSelected = await testEthernetPhy(conn, { pingSelected: true });
  eq(pingSelected.status, WARN, '明确勾选 ping 时链路 DOWN → WARN');
}

console.log(`\\n通过 ${pass} / 失败 ${fail}`);
if (fail) process.exit(1);
