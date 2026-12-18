'use strict';

// V2.0.x 工程化改造 阶段4 专项测试：PX4 检测整改
// 覆盖 P0-06 CAN 方向矩阵、计划 7.5 链路/配置问题不判硬件故障、未安装判 SKIP。
// 全部离线执行：不连接硬件、不 spawn 任何进程。
// 用法：node tools/test-px4-detection.mjs

import { judgeCanDelta, verdictCan, CAN_RESULT_NAME } from '../app/core/can.js';
import { judgeVecSensor, clearSensorCache, PASS, WARN, FAIL, SKIP } from '../app/core/sensors.js';
import { testIo, testEthernetPhy, testEthernetPing } from '../app/core/hardware.js';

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

// ============================================================================
console.log('— P0-06 CAN 方向矩阵：单向回环不得判通过 —');
{
  const c0 = { '1': [0, 0, 0], '2': [0, 0, 0] };   // [rx, tx, err]

  // 单向：CAN1 只发、CAN2 只收（旧版 fullyOk 判 PASS 的缺陷场景）
  const oneWay = judgeCanDelta(c0, { '1': [0, 10, 0], '2': [10, 0, 0] });
  eq(oneWay.fullyOk, false, '单发一收不满足方向矩阵（每个端口都要有发送且收到）');
  const vw = verdictCan(oneWay);
  eq(vw.status, FAIL, 'P0-06：单向环通判 FAIL（旧版误判 PASS）');
  ok(vw.detail.includes('单向环通') && vw.detail.includes('反向'), `说明点名单向与反向未验证（${vw.detail.slice(0, 60)}…）`);
  ok(vw.detail.includes('才判通过'), '写明必须双向才判通过');

  // 真双向：每个端口都有发有收
  const bi = judgeCanDelta(c0, { '1': [10, 10, 0], '2': [10, 10, 0] });
  eq(bi.fullyOk, true, '每端口发+收 → 方向矩阵全覆盖');
  const vb = verdictCan(bi);
  eq(vb.status, PASS, '真双向判 PASS');
  ok(vb.detail.includes('方向矩阵全覆盖'), 'PASS 说明带方向矩阵证据');

  // 部分方向：CAN1 双向通、CAN2 无发送（反向未验证）
  const part = judgeCanDelta(c0, { '1': [10, 10, 0], '2': [10, 0, 0] });
  eq(part.fullyOk, false, 'CAN2 无发送 → 不全覆盖');
  const vp = verdictCan(part);
  eq(vp.status, FAIL, '部分方向判 FAIL');
  ok(vp.detail.includes('CAN2 无发送'), '点名未验证方向的端口');

  // 仅发送、无接收（跳线未接的典型形态）
  const txOnly = judgeCanDelta(c0, { '1': [0, 10, 0], '2': [0, 10, 0] });
  const vt = verdictCan(txOnly);
  eq(vt.status, WARN, '仅发送无接收 → WARN（环境未就绪与收发故障无法区分）');
  ok(vt.detail.includes('仅发送'), '说明仅发送');

  // 采样窗口无活动
  eq(verdictCan(judgeCanDelta(c0, c0)).status, WARN, '无收发活动 → WARN（没有有效硬件证据）');

  // 计数回退（重置/陈旧输出）→ 增量不可信
  eq(judgeCanDelta({ '1': [10, 10, 0], '2': [10, 10, 0] }, c0).valid, false, '负增量判不可信');
}

// ============================================================================
console.log('— 计划 7.5：链路/固件配置问题不判该路硬件故障 —');
{
  const DMESG = ['bmi088_gyro #0 on SPI bus 3', 'icm42688p #1 on SPI bus 2'].join('\n');
  const GYRO_BLOCK = (inst) => `Instance ${inst}:
timestamp: 123456789 (0.01 seconds ago)
x: 0.0012
y: -0.0008
z: 0.0021
temperature: 31.5
device_id: ${1000 + inst} (Type: 0x66, SPI:3)
error_count: 0
samples: 8
`;
  const makeConn = (listeners) => ({
    getDmesg: async () => DMESG,
    sendNshCommand: async (cmd) => {
      const m = /^listener (\w+)$/.exec(cmd);
      return (m && listeners[m[1]]) || '';
    },
  });
  const makeState = (uorbTop) => {
    const s = { hwVersion: '0x003', imuGyroRateMax: 400, uorbTop };
    clearSensorCache(s);
    return s;
  };

  // A. uorb top 整表为空 = 链路/Shell 未就绪 → 待复测，不判硬件
  const rA = await judgeVecSensor(makeConn({}), makeState({}), '陀螺 #1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  eq(rA.status, SKIP, '整表为空 → SKIP（待复测），不是 FAIL');
  ok(rA.detail.includes('表为空') && rA.detail.includes('待复测'), '说明数据源不可用与待复测');
  ok(rA.detail.includes('≠ 该路异常'), '明示数据源不可用不等于该路异常');

  // B. 整个 topic 不发布（其他 topic 正常）= 固件配置/驱动问题 → 不判该路硬件
  const rB = await judgeVecSensor(makeConn({}), makeState({ sensor_baro: { 0: 23 } }), '陀螺 #1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  eq(rB.status, SKIP, 'topic 未发布 → SKIP（配置/驱动问题）');
  ok(rB.detail.includes('固件未发布') && rB.detail.includes('不判该路硬件故障'), '说明配置问题不判硬件');

  // C. topic 在发布、该实例缺席（兄弟实例证明链路存活）→ 仍 FAIL（缺失不得 PASS）
  const rC = await judgeVecSensor(
    makeConn({ sensor_gyro: GYRO_BLOCK(0) + GYRO_BLOCK(1) }),
    makeState({ sensor_gyro: { 0: 400, 1: 400 } }),
    '陀螺 #3', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 2,
  );
  eq(rC.status, FAIL, '兄弟实例在发布而本实例缺席 → FAIL（局部异常，缺失不得 PASS）');
  ok(rC.detail.includes('不存在'), '结论写明实例不存在');

  // D. top 说在发布、listener 快照取不到 = 链路瞬时问题 → 待复测
  const rD = await judgeVecSensor(makeConn({}), makeState({ sensor_gyro: { 0: 400 } }), '陀螺 #1', 'sensor_gyro', 'ω', 'rad/s', 'gyro', 0);
  eq(rD.status, SKIP, '快照取不到但 top 显示在发布 → SKIP（待复测）');
  ok(rD.detail.includes('待复测') && rD.detail.includes('不判该路器件故障'), '说明不判器件故障');
}

// ============================================================================
console.log('— 未安装/链路无输出 → SKIP（不判故障） —');
{
  const conn = { sendNshCommand: async () => '', getDmesg: async () => '' };
  const io = await testIo(conn);
  eq(io.status, SKIP, 'px4io status 无输出（链路异常）→ SKIP 待复测');
  ok(io.detail.includes('待复测') && io.detail.includes('不判硬件故障'), 'IO 说明带待复测与不判故障');

  const phy = await testEthernetPhy(conn);
  eq(phy.status, SKIP, 'ifconfig 无输出（链路异常）→ SKIP 待复测');
  ok(phy.detail.includes('待复测') && phy.detail.includes('不判硬件故障'), '以太网说明带待复测与不判故障');

  const noIp = await testEthernetPing({
    sendNshCommand: async () => 'eth0 Link encap:Ethernet HWaddr 12:34:56:78:9A:BC\\n',
  });
  eq(noIp.status, WARN, 'eth0 无 IP / 未接线 → WARN 待复测，不判 PHY 故障');
  ok(noIp.detail.includes('不据此判 PHY 硬件故障'), 'ping 前置条件不满足时明确不判硬件故障');
}

// ============================================================================
console.log('— SKIP 语义进入聚合：必需待复测项 → 检测不完整（不 PASS） —');
{
  const { aggregateOverall } = await import('../app/core/judgment-engine.js');
  const { normalizeResult } = await import('../app/core/result-model.js');
  const results = [
    normalizeResult({ id: 'gyro:0', status: PASS, detail: 'ok', required: true }),
    normalizeResult({ id: 'gyro:1', status: SKIP, detail: '待复测', required: true }),
  ];
  const agg = aggregateOverall(results);
  eq(agg.overall, 'INCOMPLETE', '必需待复测 → 检测不完整');
  ok(agg.overall !== 'PASS', '待复测项不得被推定为正常');
}

console.log(`\n通过 ${pass} / 失败 ${fail}`);
if (fail) process.exit(1);
