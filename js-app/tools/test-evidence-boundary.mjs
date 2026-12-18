'use strict';

// REM-05 证据边界回归（计划 5.1/5.2 · 阶段 5）：
//   5.1 传感器身份——软件报告（SYS_STATUS 位 / INS_*_ID 参数）必须与物理证据分层，
//       实例数协议不提供不得臆造，缺物理证据保留 WARN/SKIP；
//   5.2 CAN 分层——L1 消息观察 ≠ L2 控制器/驱动 ≠ L3 物理总线；
//       L1 通过不得表述为 CAN 硬件通过，L3 需外部治具。
// 全部离线执行，不连接真实硬件。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  testApCan, testApSensorBits, detectApTopology, testApKeyParams,
} from '../app/core/ap-tests.js';
import { verdictCan, judgeCanDelta } from '../app/core/can.js';
import { PASS, WARN, SKIP } from '../app/core/sensors.js';

let pass = 0;
let fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; return; }
  fail++;
  console.error(`  ✗ ${msg}`);
}
function eq(a, b, msg) {
  ok(a === b, `${msg}（期望 ${b}，实际 ${a}）`);
}

console.log('— 5.2 AP CAN：L1 消息观察不得冒充 L2/L3 —');
{
  const telemetry = { can: [{ bus: 1, id: 0x123 }], waitFor: async () => true };
  const r = await testApCan({}, { apTelemetry: telemetry });
  eq(r.status, WARN, '有 CAN_FRAME → WARN（不是 PASS）');
  ok(/未验证控制器收发/.test(r.detail), '文案点名 L2 未验证（沿用既有断言词）');
  ok(/证据分层 L1/.test(r.detail), '文案标注 L1 层级');
  ok(/L2 控制器\/驱动状态、L3 收发器与物理总线均未验证/.test(r.detail), '文案点名 L2/L3 未验证');
  const empty = await testApCan({}, { apTelemetry: { can: [], waitFor: async () => false } });
  eq(empty.status, SKIP, '无 CAN_FRAME → SKIP（不臆测故障）');
}

console.log('— 5.1 AP 传感器位：软件报告 ≠ 物理器件身份 —');
{
  const sys = {
    onboard_control_sensors_present: 0x01 | 0x02 | 0x04 | 0x08,
    onboard_control_sensors_enabled: 0x01 | 0x02 | 0x04 | 0x08,
    onboard_control_sensors_health: 0,   // health 全 0 分支：detail 含 head
  };
  const r = await testApSensorBits({}, { apTelemetry: { sys, waitFor: async () => true } });
  ok([PASS, WARN].includes(r.status), `有 SYS_STATUS 给出结论（实际 ${r.status}）`);
  ok(/非物理器件身份/.test(r.detail), '结论声明固件自报不是物理身份');
  ok(/物理在位需板端脚本或外部治具确认/.test(r.detail), '结论写明物理确认所需手段');
  const noSys = await testApSensorBits({}, { apTelemetry: { sys: null, waitFor: async () => false } });
  eq(noSys.status, SKIP, '未收到 SYS_STATUS → SKIP');
  ok(/不是器件故障/.test(noSys.detail), 'SKIP 不冒充器件结论');
}

console.log('— 5.1 拓扑：不臆造实例数 —');
{
  const topo = detectApTopology({ sys: { onboard_control_sensors_present: 0x0f } });
  ok(topo.confirmed === true, '有 SYS_STATUS 时拓扑确认');
  ok(/不上报传感器实例数/.test(topo.note), '拓扑注明协议不提供实例数');
  const none = detectApTopology({});
  eq(none.confirmed, false, '无 SYS_STATUS 不冒充已确认');
}

console.log('— 5.1 关键参数：INS_*_ID 只是身份线索，非物理在位证明 —');
{
  const params = new Map([
    ['INS_GYR_ID', { value: 1, lastAt: 0 }],
    ['INS_ACC_ID', { value: 1, lastAt: 0 }],
    ['INS_MAG_ID', { value: 2, lastAt: 0 }],
  ]);
  const t = { params, paramCount: 3, waitFor: async () => true };
  const conn = {
    requestParamList: async () => { for (const p of params.values()) p.lastAt = Date.now(); },
  };
  const r = await testApKeyParams(conn, { apTelemetry: t, apParamTimeout: 50 });
  eq(r.status, PASS, '参数齐全且合法 → PASS');
  ok(/参数在册≠物理在位证明/.test(r.detail), 'PASS 结论带身份证据边界');
  ok(/器件身份线索/.test(r.detail), 'PASS 结论说明 ID 参数的辅助身份作用');
}

console.log('— 5.2 PX4 CAN 环回：L2 已证不得冒充 L3 —');
{
  const c0 = { '1': [0, 0, 0], '2': [0, 0, 0] };
  const both = verdictCan(judgeCanDelta(c0, { '1': [10, 10, 0], '2': [10, 10, 0] }));
  eq(both.status, PASS, '双向矩阵全覆盖 → PASS（P0-06 语义不变）');
  ok(/方向矩阵全覆盖/.test(both.detail), 'PASS 保留方向矩阵表述');
  ok(/L3/.test(both.detail) && /外部治具/.test(both.detail), 'PASS 写明 L3 需外部治具确认');
  const oneWay = verdictCan(judgeCanDelta(c0, { '1': [10, 10, 0], '2': [10, 0, 0] }));
  eq(oneWay.status, 'FAIL', '单向仍判 FAIL（P0-06）');
}

console.log('— 静态：边界文案落盘且无越界表述 —');
{
  const here = dirname(fileURLToPath(import.meta.url));
  const apSrc = readFileSync(join(here, '..', 'app', 'core', 'ap-tests.js'), 'utf8');
  const canSrc = readFileSync(join(here, '..', 'app', 'core', 'can.js'), 'utf8');
  ok(apSrc.includes('证据分层'), 'ap-tests.js 含证据分层表述');
  ok(apSrc.includes('非物理器件身份'), 'ap-tests.js 含软件/物理分层');
  ok(canSrc.includes('L3 总线电平'), 'can.js PASS 结论含 L3 边界');
  ok(!/物理层正常/.test(apSrc + canSrc), '无「物理层正常」越界表述');
}

console.log(`\nevidence-boundary: 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
