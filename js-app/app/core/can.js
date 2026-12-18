'use strict';

import { stripAnsi } from './link.js';
import { PASS, FAIL, WARN, SKIP } from './sensors.js';

export const CAN_RESULT_NAME = 'CAN 环回收发 (CAN1<->CAN2)';

function parseParamShow(output, paramName) {
  if (!output) return null;
  for (const line of stripAnsi(output).split('\n')) {
    if (!line.includes(paramName)) continue;
    let m = /curr:\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)/.exec(line);
    if (m) return Number(m[1]);
    let after = line.split(paramName)[1] || '';
    if (after.includes(':')) after = after.slice(after.lastIndexOf(':') + 1);
    const nums = after.match(/[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?/g);
    if (nums && nums.length) return Number(nums[0]);
  }
  return null;
}

export function parseUavcanStatus(output) {
  if (!output) return null;
  const text = stripAnsi(output);
  if (!text.trim()) return null;
  const low = text.toLowerCase();
  if (/unknown command|command not found/.test(low)) {
    return { running: false, unsupported: true, can: {}, raw: text };
  }
  if (/not running|not found/.test(low)) {
    return { running: false, unsupported: false, can: {}, raw: text };
  }
  const result = { running: true, unsupported: false, can: {}, raw: text };
  let current = null;
  for (const rawLine of text.split('\n')) {
    const s = rawLine.trim();
    const m = /^CAN(\d+)\s+status:/i.exec(s);
    if (m) {
      current = Number(m[1]);
      result.can[current] = {};
      continue;
    }
    if (current !== null) {
      if (s === '') { current = null; continue; }
      for (const [field, key] of [['HW errors', 'hw_errors'], ['IO errors', 'io_errors'],
        ['RX frames', 'rx_frames'], ['TX frames', 'tx_frames']]) {
        const fm = new RegExp(`${field}:\\s*(\\d+)`).exec(s);
        if (fm) result.can[current][key] = Number(fm[1]);
      }
    }
  }
  return result;
}

async function readStatus(conn, timeout = 8.0) {
  return parseUavcanStatus(await conn.sendNshCommand('uavcan status', { timeout }));
}

function counters(st) {
  const out = {};
  for (const [port, d] of Object.entries(st?.can || {})) {
    out[port] = [d.rx_frames || 0, d.tx_frames || 0, d.io_errors || 0];
  }
  return out;
}

async function samplePair(conn, seconds) {
  const st1 = await readStatus(conn);
  if (!st1 || !st1.running) return [null, null];
  const c1 = counters(st1);
  await new Promise((r) => setTimeout(r, seconds * 1000));
  const st2 = await readStatus(conn);
  if (!st2 || !st2.running) return [c1, null];
  return [c1, counters(st2)];
}

function judge(c1, c2) {
  const perPort = {};
  for (const port of [...new Set([...Object.keys(c1), ...Object.keys(c2)])].sort()) {
    const before = c1[port]; const after = c2[port];
    if (!before || !after) continue;
    perPort[port] = {
      rx: after[0] - before[0], tx: after[1] - before[1], err: after[2] - before[2],
    };
  }
  const valid = Object.values(perPort).every((d) => d.rx >= 0 && d.tx >= 0 && d.err >= 0);
  const totalRx = Object.values(perPort).reduce((n, d) => n + d.rx, 0);
  const totalTx = Object.values(perPort).reduce((n, d) => n + d.tx, 0);
  const totalErr = Object.values(perPort).reduce((n, d) => n + d.err, 0);
  const detail = Object.entries(perPort).sort(([a], [b]) => Number(a) - Number(b))
    .map(([p, d]) => `CAN${p}: ΔRX=${d.rx}, ΔTX=${d.tx}, ΔIO错误=${d.err}`).join('; ');
  const txPorts = Object.entries(perPort).filter(([, d]) => d.tx > 0).map(([p]) => p);
  const rxPorts = Object.entries(perPort).filter(([, d]) => d.rx > 0).map(([p]) => p);
  // P0-06 修复（计划 7）：方向矩阵验证——每个端口都必须"有发送且收到对端帧"，
  // 单发一收只是单向环通，绝不判"双向正常"。
  const ports = Object.keys(perPort);
  const allTx = ports.length > 0 && ports.every((p) => perPort[p].tx > 0);
  const allRx = ports.length > 0 && ports.every((p) => perPort[p].rx > 0);
  return {
    perPort, valid, detail, totalRx, totalTx, totalErr, txPorts, rxPorts,
    fullyOk: ports.length >= 2 && allTx && allRx,
  };
}

function verdict(v, note = '') {
  if (v.fullyOk) {
    const hint = v.totalErr > 0 ? `；存在错误计数 ${v.totalErr}（冗余发送相位重叠，不作判据）` : '';
    return { name: CAN_RESULT_NAME, status: PASS,
      detail: `双向环回正常：每个端口都有发送且收到对端帧（方向矩阵全覆盖）${hint} (${v.detail})${note}`
        + '；证据分层：L2 控制器收发与跳线段通路已证，L3 总线电平/终端电阻/长线质量需外部治具（示波器等）确认' };
  }
  if (v.totalRx > 0) {
    // P0-06：单向/部分方向环通必须判失败并给出方向矩阵，不得用单向回环判通过（计划 7）
    const oneWay = v.txPorts.length === 1 && v.rxPorts.length === 1 && v.txPorts[0] !== v.rxPorts[0];
    const parts = [];
    if (oneWay) {
      parts.push(`单向环通：CAN${v.txPorts[0]}→CAN${v.rxPorts[0]} 已通，反向 CAN${v.rxPorts[0]}→CAN${v.txPorts[0]} 未验证`);
    } else {
      const noTx = Object.entries(v.perPort).filter(([, d]) => d.tx === 0).map(([p]) => `CAN${p}`);
      const noRx = v.txPorts.filter((p) => !v.rxPorts.includes(p)).map((p) => `CAN${p}`);
      if (noTx.length) parts.push(`${noTx.join('、')} 无发送（该方向未验证）`);
      if (noRx.length) parts.push(`${noRx.join('、')} 未收到帧（接收通路或对端发送通路异常）`);
      if (!parts.length) parts.push('方向矩阵未全覆盖');
    }
    return { name: CAN_RESULT_NAME, status: FAIL,
      detail: `仅部分方向可达：${parts.join('；')}——必须每个端口都"有发送且收到对端帧"才判通过 (${v.detail})${note}` };
  }
  if (v.totalTx > 0) {
    const noAck = (v.totalRx === 0 && v.totalErr >= 0.8 * v.totalTx) ? '；IO错误数≈发送帧数，总线上无节点应答（ACK 缺失）' : '';
    return { name: CAN_RESULT_NAME, status: WARN, detail: `仅发送、无接收（可能是跳线/对端环境未就绪，也可能是收发通路异常；本结果不能单独归因硬件故障）`
      + `${noAck}(${v.detail})${note}` };
  }
  return { name: CAN_RESULT_NAME, status: WARN, detail: `采样窗口内无收发活动（可能是总线未配置、无外部环回连接或固件未周期发布；本项未验证）(${v.detail})${note}` };
}

// 单元测试出口：增量计算与方向裁决为纯函数（P0-06 回归用）
export { judge as judgeCanDelta, verdict as verdictCan };

export async function testCanLoopback(conn, state) {
  const name = CAN_RESULT_NAME;
  const sampleSeconds = 1.5;
  if (state.canEnable === undefined) {
    const out = await conn.sendNshCommand('param show UAVCAN_ENABLE', { timeout: 2.0 });
    if (/not found|unknown param|no such param/i.test(stripAnsi(out || ''))) {
      state.canEnable = null;
      state.canUnsupported = true;
    } else {
      state.canEnable = parseParamShow(out, 'UAVCAN_ENABLE');
    }
  }
  if (state.canUnsupported) {
    return { name, status: SKIP, detail: '本固件没有 UAVCAN_ENABLE 参数——该板型无 CAN 总线，无可测项（不是故障）' };
  }
  const en = state.canEnable;
  if (en === null || en === undefined) {
    return { name, status: WARN, detail: '无法读取 UAVCAN_ENABLE 参数（命令无有效回传），CAN 状态未验证；不据此判硬件故障' };
  }
  if (Number(en) === 0) {
    return { name, status: WARN, detail: 'CAN 未使能 (UAVCAN_ENABLE=0)，无法进行环回检测——'
      + '这是配置/参数状态，不是收发器焊接结论；产线出厂不做校准、也不写参数，'
      + '若参数包半截又没 SD 备份兜底，板子就跑固件默认值（本项以「参数区可读性」项的现场结论为准）' };
  }
  const st = await readStatus(conn);
  if (st === null) return { name, status: WARN, detail: '`uavcan status` 无有效回传（NSH 链路问题），CAN 计数未取得；不据此判硬件故障' };
  if (st.unsupported) {
    return { name, status: SKIP, detail: '本固件没有 uavcan 命令——该板型不支持 CAN 总线，无可测项（不是故障）' };
  }
  if (!st.running) return { name, status: WARN, detail: 'uavcan 模块未运行，可能是配置/启动状态；环回未执行，不据此判硬件故障' };
  const ports = Object.keys(st.can).map(Number).sort();
  if (ports.length < 2) {
    return { name, status: SKIP, detail: `uavcan status 仅报告 ${ports.length} 个 CAN 接口`
      + `（${ports.map((p) => `CAN${p}`).join('、') || '无'}），本项要求 CAN1↔CAN2 双接口环回；当前拓扑不适用，不判硬件故障` };
  }

  let best = null; let bestRank = -1; let invalidSeen = false;
  const rankOf = (v) => v.fullyOk ? 2 : (v.totalRx > 0 ? 1 : 0);

  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 300));
    const [c1, c2] = await samplePair(conn, sampleSeconds);
    if (c1 === null) { best ||= { name, status: WARN, detail: '无法读取 uavcan status 的 CAN 端口计数；本轮采样未验证' }; continue; }
    if (c2 === null) { best ||= { name, status: WARN, detail: '第二次 uavcan status 采样失败，无法计算帧增量；本轮采样未验证' }; continue; }
    const v = judge(c1, c2);
    if (!Object.keys(v.perPort).length) { best ||= { name, status: WARN, detail: 'uavcan status 未报告有效 CAN 端口计数；本轮采样未验证' }; continue; }
    if (!v.valid) { invalidSeen = true; continue; }
    const r = rankOf(v);
    if (r > bestRank) { bestRank = r; best = verdict(v); }
    if (r === 2) return best;
  }

  await conn.sendNshCommand('uavcan stop', { timeout: 4.0 });
  await new Promise((r) => setTimeout(r, 500));
  await conn.sendNshCommand('uavcan start', { timeout: 6.0 });
  await new Promise((r) => setTimeout(r, 2500));
  const st2 = await readStatus(conn);
  if (st2 && st2.running) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 300));
      const [c1, c2] = await samplePair(conn, sampleSeconds);
      if (!c1 || !c2) continue;
      const v = judge(c1, c2);
      if (!Object.keys(v.perPort).length) continue;
      if (!v.valid) { invalidSeen = true; continue; }
      const r = rankOf(v);
      if (r > bestRank) { bestRank = r; best = verdict(v, '；uavcan 重启后复测'); }
      if (r === 2) return best;
    }
  }
  if (best) return best;
  if (invalidSeen) {
    return { name, status: WARN, detail: '采样窗口内 CAN 计数出现负增量（帧计数器可能被重置或读到陈旧输出），'
      + '无法建立可信增量——请重新上电后复测；不据此判硬件故障' };
  }
  return { name, status: WARN, detail: '全程未能取得有效采样（uavcan status 不可读）；CAN 环回结果未验证，不据此判硬件故障' };
}
