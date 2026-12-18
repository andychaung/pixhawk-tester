'use strict';

import { testEthernetPhy } from '../app/core/hardware.js';
import { PASS, FAIL, WARN } from '../app/core/sensors.js';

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
    eq(command, 'ifconfig eth0', '读取 eth0 接口状态');
    return output;
  } };
}

console.log('— Ethernet 驱动注册/MAC 有效，未勾选 ping 时不依赖 Link —');
{
  const r = await testEthernetPhy(mockConn('eth0\tLink encap:Ethernet HWaddr B2:B3:1C:92:54:8E\n          BROADCAST MULTICAST'));
  eq(r.status, WARN, 'Link DOWN + ping 未勾选 → WARN（PHY 物理层未验证）');
  ok(r.detail.includes('B2:B3:1C:92:54:8E'), 'PASS 详情保留 MAC 地址');
  ok(r.detail.includes('未勾选「以太网 ping」'), 'PASS 详情说明判定模式');
  ok(r.detail.includes('未验证 PHY 物理收发'), 'WARN 详情明确 PHY 物理层边界');
}

console.log('— 已勾选 ping 时，Link DOWN 不冒充通信通过 —');
{
  const r = await testEthernetPhy(mockConn('eth0\tLink encap:Ethernet HWaddr B2:B3:1C:92:54:8E\n          BROADCAST MULTICAST'), { pingSelected: true });
  eq(r.status, WARN, 'Link DOWN + ping 已勾选 → WARN，等待通信项给出结论');
}

console.log('— Link UP 且 MAC 有效 → PASS —');
{
  const r = await testEthernetPhy(mockConn('eth0\tLink encap:Ethernet HWaddr B2:B3:1C:92:54:8E\n          UP RUNNING BROADCAST'));
  eq(r.status, PASS, 'Link UP → PASS');
}

console.log('— 无效 MAC 必须 FAIL —');
for (const mac of ['00:00:00:00:00:00', 'FF:FF:FF:FF:FF:FF', 'B3:B3:1C:92:54:8E']) {
  const r = await testEthernetPhy(mockConn(`eth0 Link encap:Ethernet HWaddr ${mac}`));
  eq(r.status, FAIL, `无效 MAC ${mac} → FAIL`);
}

console.log(`\nethernet-verdict: 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
