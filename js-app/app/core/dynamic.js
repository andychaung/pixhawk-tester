'use strict';

/**
 * 高级动态测试（全功能界面）。
 *
 * 原则：能实测的项一律真采数据（6 面重力、三轴转动、磁罗盘旋转、RC 输入、
 * CAN 环回、以太网 ping）；需要台架/治具/人眼确认的项做成**操作员引导项**，
 * 记录操作员结论与原始数据，不伪造自动判定。型式试验（温升/振动/EMI）明确
 * 标注"非产线项"。
 */

import { sampleTopic, PASS, FAIL, WARN } from './sensors.js';
import { testCanLoopback } from './can.js';
import { stripAnsi } from './link.js';

export const DYNAMIC_CATEGORIES = [
  { id: 'motion', label: '姿态与运动', icon: 'motion' },
  { id: 'power', label: '电源与复位', icon: 'power' },
  { id: 'io', label: '接口与总线', icon: 'io' },
  { id: 'env', label: '环境与指示', icon: 'env' },
];

export const DYNAMIC_TESTS = [
  {
    id: 'accel6', category: 'motion', name: '加速度计六面重力', priority: 'P0',
    mode: 'sixface', needs: '裸板 + 水平台面', time: '约 1 分钟',
    desc: '依次让 6 个面朝下静置，读取 |a| 与主轴方向。判据：每面 |a| 在 8.8~10.8 m/s²、'
      + '朝下轴 |a|≥7.5 且符号一致，六面之间同轴离差 < 1.0 m/s²。',
  },
  {
    id: 'gyro3', category: 'motion', name: '陀螺仪三轴转动', priority: 'P0',
    mode: 'gyro3', needs: '手动转动板子（或转台）', time: '约 40 秒',
    desc: '分别绕 X/Y/Z 轴转动 90° 后回位。判据：目标轴峰值 ≥30 dps 且明显大于另两轴；'
      + '静止基线与回位后残余 <5 dps（未校准零偏另见基础测试）。',
  },
  {
    id: 'mag360', category: 'motion', name: '磁力计 360° 旋转', priority: 'P1',
    mode: 'mag360', needs: '远离磁源，手动水平旋转一周', time: '约 20 秒',
    desc: '水平旋转 360° 采 raw 矢量。判据：|m| 不塌陷（>0.02 G），矢量方向变化 >20°、'
      + '至少两轴变化 >0.02 G。raw 未扣硬磁偏置，|m| 幅度本身不作判据（R14）。',
  },
  {
    id: 'reboot10', category: 'power', name: '重启/看门狗 ×10', priority: 'P0',
    mode: 'manual-cycles', cycles: 10, needs: 'USB 连接 + 每轮重连', time: '约 5 分钟',
    desc: '每轮下发重启（或触发看门狗），确认心跳恢复、dmesg 无新增硬件 ERROR。'
      + '每轮由操作员确认后记一次。',
  },
  {
    id: 'power10', category: 'power', name: '上电循环 ×10（断电/上电）', priority: 'P0',
    mode: 'manual-cycles', cycles: 10, needs: '可控电源或插拔 USB 供电', time: '约 6 分钟',
    desc: '完整断电 ≥2 s 后上电，确认每次都能启动、传感器实例齐全。记录每轮异常。'
      + '建议配合程控电源做欠压/斜坡测试。',
  },
  {
    id: 'brownout', category: 'power', name: '欠压/掉电复位', priority: 'P1',
    mode: 'manual', needs: '程控电源（可调 4.5~5.5 V）', time: '约 3 分钟',
    desc: '在 5.0 V 附近做慢斜坡与瞬时跌落，确认不出现异常复位、参数区不损坏。'
      + '记录复位阈值与现象。',
  },
  {
    id: 'pwm14', category: 'io', name: '14 通道 PWM 环回', priority: 'P0',
    mode: 'manual', needs: 'PWM 环回治具（输出→RC 输入）', time: '约 3 分钟',
    desc: '用治具把 14 路输出逐路回读到 RC 输入，核对通道映射与脉宽。'
      + '本工具不自动驱动电机输出；由操作员在治具上执行并记录结果。',
  },
  {
    id: 'uart', category: 'io', name: 'UART 环回（TELEM/GPS 口）', priority: 'P1',
    mode: 'manual', needs: 'TX/RX 短接跳线', time: '约 2 分钟',
    desc: '逐口短接 TX/RX，确认回环字节一致。记录端口与结果。',
  },
  {
    id: 'rc', category: 'io', name: 'RC 输入动态', priority: 'P1',
    mode: 'rc', needs: '遥控器/ SBUS 信号源', time: '约 20 秒',
    desc: '采集 input_rc：通道值在 800~2200 μs、至少 2 个通道随摇杆变化 >100 μs。',
  },
  {
    id: 'can', category: 'io', name: 'CAN 动态环回', priority: 'P1',
    mode: 'can', needs: 'CAN1↔CAN2 跳线', time: '约 25 秒',
    desc: '复用基础测试的 CAN1↔CAN2 多窗口环回，确认双向收发稳定。',
  },
  {
    id: 'eth', category: 'io', name: '以太网链路/吞吐', priority: 'P1',
    mode: 'eth', needs: '网线直连 PC', time: '约 10 秒',
    desc: '读取 eth0 IP/MAC，PC 侧 ping 4 包。吞吐需 iperf 另测，本项只判链路可达。',
  },
  {
    id: 'buzzer', category: 'env', name: '蜂鸣器 / LED / 安全开关', priority: 'P2',
    mode: 'manual', needs: '人眼/人耳确认', time: '约 1 分钟',
    desc: '逐项确认蜂鸣器音调、LED 状态、安全开关解锁/上锁动作。记录异常。',
  },
  {
    id: 'thermal', category: 'env', name: '温升 / 振动 / EMI（型式）', priority: 'P2',
    mode: 'manual', needs: '环境试验台', time: '型式试验',
    desc: '非产线项：高低温、随机振动、EMI 按产品规范执行，本页只做记录入口。',
  },
].map((t) => ({ ...t, level: 'dynamic' }));   // 统一元数据（计划 11.2）：高级动态级

/**
 * PX4 sensor_accel 是 FRD 机体系（+X 机头、+Y 右侧、+Z 朝下）的比力。
 * 静止平放时实测 z ≈ -9.81，因此「某轴正方向朝下」读数为负，
 * 六面的 expectSign 与朝向一一对应，不能按 FLU（Z 朝上）去写。
 */
export const SIX_FACES = [
  { id: 0, label: '+X 面朝下', expectAxis: 'x', expectSign: -1, hint: '机头方向朝下（按丝印 +X）' },
  { id: 1, label: '-X 面朝下', expectAxis: 'x', expectSign: 1, hint: '机尾方向朝下（机头朝上）' },
  { id: 2, label: '+Y 面朝下', expectAxis: 'y', expectSign: -1, hint: '右侧朝下' },
  { id: 3, label: '-Y 面朝下', expectAxis: 'y', expectSign: 1, hint: '左侧朝下' },
  { id: 4, label: '+Z 面朝下', expectAxis: 'z', expectSign: -1, hint: '底面朝下（正常平放）' },
  { id: 5, label: '-Z 面朝下', expectAxis: 'z', expectSign: 1, hint: '顶面朝下（倒扣）' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (v, n = 3) => (Number.isFinite(v) ? Number(v.toFixed(n)) : v);
const axisVal = (v, axis) => (axis === 'x' ? v.x : axis === 'y' ? v.y : v.z);

/**
 * 动态采集依赖一条"传感器采集通道"：
 *   - PX4：NSH 的 listener（uORB 快照）
 *   - ArduPilot：MAVLink 遥测（RAW/SCALED/HIGHRES_IMU）
 * 两者提供同样的三轴数据，判据代码共用；这里只检查通道本身能不能用。
 */
export function assertCaptureChannel(state) {
  const fw = state?.firmwareType;
  if (fw === 'ardupilot' || fw === 'ap') {
    if (!state?.apTelemetry) {
      throw new Error('ArduPilot 遥测通道未建立，无法采集传感器数据');
    }
    return;
  }
  if (fw && fw !== 'px4') {
    throw new Error('当前固件没有已知的传感器采集通道（listener / MAVLink），该动态项不适用');
  }
}

/**
 * 真正依赖 NSH shell 的项（ifconfig、uavcan status）只能跑在 PX4 上。
 * ArduPilot 没有 shell，这里直接拦下并说明原因。
 */
export function assertNshShell(state) {
  const fw = state?.firmwareType;
  if (fw && fw !== 'px4') {
    throw new Error('当前固件没有 NSH shell（该动态项依赖 NSH 命令），不适用于本固件');
  }
}

export async function captureSixFace(conn, state, face) {
  assertCaptureChannel(state);
  const map = await sampleTopic(conn, state, 'sensor_accel', { force: true });
  const s = map?.[0];
  if (!s || s.x === null || s.y === null || s.z === null) throw new Error('加速度计 IMU#1 无有效快照');
  return sixFaceResult(face, s);
}

/** 由一份 sensor_accel 快照生成六面单面结果（引导采集与手动采集共用）。 */
export function sixFaceResult(face, s) {
  const norm = Math.sqrt(s.x ** 2 + s.y ** 2 + s.z ** 2);
  const dominant = ['x', 'y', 'z'].reduce((a, b) => (Math.abs(s[a]) >= Math.abs(s[b]) ? a : b));
  const expected = axisVal(s, face.expectAxis);
  const directionOk = Math.sign(expected) === face.expectSign;
  const axisOk = dominant === face.expectAxis && Math.abs(expected) >= 7.5;
  const normOk = norm >= 8.8 && norm <= 10.8;
  const status = normOk && axisOk && directionOk ? PASS : WARN;
  return {
    faceId: face.id, label: face.label, x: s.x, y: s.y, z: s.z, norm,
    dominant, expectedAxis: face.expectAxis, directionOk, axisOk, normOk, status,
    detail: `X=${s.x.toFixed(3)}, Y=${s.y.toFixed(3)}, Z=${s.z.toFixed(3)}, |a|=${norm.toFixed(3)}, `
      + `主轴=${dominant.toUpperCase()}${Math.abs(expected).toFixed(2)}`
      + `${directionOk ? '' : '（方向与标签相反）'}${normOk ? '' : '（模长超 8.8~10.8）'}`
      + `${axisOk ? '' : '（主轴不匹配或幅值 <7.5）'}`,
  };
}

/**
 * 放置识别：判断当前加速度快照是否已经稳定落在目标面朝下的姿态。
 * 阈值比最终判据略宽（允许手持轻放），真正判定仍用 sixFaceResult。
 */
export function placementCheck(face, s) {
  if (!s || s.x === null || s.y === null || s.z === null) {
    return { ok: false, reasons: ['无有效读数'], norm: null, dominant: null };
  }
  const norm = Math.sqrt(s.x ** 2 + s.y ** 2 + s.z ** 2);
  const expected = axisVal(s, face.expectAxis);
  const dominant = ['x', 'y', 'z'].reduce((a, b) => (Math.abs(s[a]) >= Math.abs(s[b]) ? a : b));
  const others = ['x', 'y', 'z'].filter((a) => a !== face.expectAxis).map((a) => Math.abs(s[a]));
  const reasons = [];
  if (!(norm >= 8.6 && norm <= 11.2)) reasons.push(`|a|=${norm.toFixed(2)} 不在 8.6~11.2`);
  if (Math.sign(expected) !== face.expectSign) reasons.push('目标轴方向相反');
  if (Math.abs(expected) < 8.0) reasons.push('目标轴重力分量不足');
  if (dominant !== face.expectAxis) reasons.push('主轴不是目标轴');
  if (others.some((v) => v > 3.0)) reasons.push('板面倾斜过大');
  return { ok: reasons.length === 0, reasons, norm, dominant };
}

export function evaluateSixFace(captures) {
  if (captures.length < 6) {
    return { status: WARN, detail: `只采了 ${captures.length}/6 面，未完成`, data: captures };
  }
  // P0-04（计划 9）：单面 WARN 不得升级为整体 FAIL——WARN 的语义是
  // "待复测/边界值"，升级 FAIL 会把可复测项判成死案。只有 FAIL 面才整体 FAIL。
  const failFaces = captures.filter((c) => c.status === FAIL);
  const warnFaces = captures.filter((c) => c.status === WARN);
  const byAxis = { x: [], y: [], z: [] };
  for (const c of captures) byAxis[c.expectedAxis].push(Math.abs(axisVal(c, c.expectedAxis)));
  const spreads = Object.entries(byAxis).map(([axis, vals]) => ({ axis, spread: Math.max(...vals) - Math.min(...vals) }));
  const spreadBad = spreads.filter((s) => s.spread > 1.0);
  const data = { captures: captures.map(({ label, norm, dominant, status }) => ({ label, norm: round(norm), dominant, status })), spreads };
  if (failFaces.length) {
    return { status: FAIL, detail: `${failFaces.length} 面判失败：${failFaces.map((b) => b.label).join('、')}；`
      + `同轴离差 ${spreads.map((s) => `${s.axis.toUpperCase()}=${s.spread.toFixed(3)}`).join(', ')}`, data };
  }
  if (warnFaces.length) {
    return {
      status: WARN,
      detail: `${warnFaces.length} 面待复测（单面 WARN 不升级 FAIL）：`
        + warnFaces.map((b) => `${b.label}（${b.detail}）`).join('；')
        + `；同轴离差 ${spreads.map((s) => `${s.axis.toUpperCase()}=${s.spread.toFixed(3)}`).join(', ')}`
        + '——请核对面标签/摆放后复测',
      data,
    };
  }
  if (spreadBad.length) {
    return { status: WARN, detail: `六面方向与模长均通过，但同轴离差偏大：`
      + spreadBad.map((s) => `${s.axis.toUpperCase()} 轴 ${s.spread.toFixed(3)} m/s² > 1.0`).join('；')
      + `（未校准灵敏度误差可解释一部分，建议复测）`, data };
  }
  return { status: PASS, detail: `6/6 面方向一致、|a| 均在 8.8~10.8；`
    + `同轴离差 ${spreads.map((s) => `${s.axis.toUpperCase()}=${s.spread.toFixed(3)}`).join(', ')} m/s²`, data };
}

async function captureSamples(conn, state, topic, ms, onSample, interval = 260, shouldStop = null) {
  const end = Date.now() + ms;
  const samples = [];
  while (Date.now() < end) {
    if (shouldStop && shouldStop()) break;
    const map = await sampleTopic(conn, state, topic, { force: true });
    const s = map?.[0];
    if (s) {
      samples.push(s);
      if (onSample) onSample(s, samples.length);
    }
    await sleep(interval);
  }
  return samples;
}

export async function captureGyroBaseline(conn, state, ms = 1800, shouldStop = null) {
  assertCaptureChannel(state);
  const samples = await captureSamples(conn, state, 'sensor_gyro', ms, null, 260, shouldStop);
  let peak = 0; let axis = '-';
  for (const s of samples) {
    for (const a of ['x', 'y', 'z']) {
      if (Math.abs(s[a]) > peak) { peak = Math.abs(s[a]); axis = a; }
    }
  }
  return { samples: samples.length, peak, axis, status: peak < 0.087 ? PASS : WARN };
}

export async function captureGyroAxis(conn, state, axis, ms = 5000, onSample, shouldStop = null) {
  assertCaptureChannel(state);
  const samples = await captureSamples(conn, state, 'sensor_gyro', ms, onSample, 260, shouldStop);
  const peak = { x: 0, y: 0, z: 0 };
  let last = null;
  for (const s of samples) {
    for (const a of ['x', 'y', 'z']) peak[a] = Math.max(peak[a], Math.abs(s[a]));
    last = s;
  }
  const expected = peak[axis];
  const peers = ['x', 'y', 'z'].filter((a) => a !== axis).map((a) => peak[a]);
  const crosstalk = Math.max(...peers, 0);
  const ratio = expected / Math.max(crosstalk, 0.001);
  let status = FAIL; let detail;
  if (expected >= 0.5 && ratio >= 1.5) {
    status = PASS;
    detail = `绕 ${axis.toUpperCase()} 轴峰值 ${(expected * 180 / Math.PI).toFixed(1)} dps，`
      + `另两轴 ${(peers[0] * 180 / Math.PI).toFixed(1)}/${(peers[1] * 180 / Math.PI).toFixed(1)} dps，`
      + `主轴比 ${ratio.toFixed(1)}×`;
  } else if (expected >= 0.2) {
    status = WARN;
    detail = `绕 ${axis.toUpperCase()} 轴峰值仅 ${(expected * 180 / Math.PI).toFixed(1)} dps`
      + `（要求 ≥30 dps）或主轴比不足 1.5×（${ratio.toFixed(2)}×），请确认转动手势与轴向`;
  } else {
    detail = `绕 ${axis.toUpperCase()} 轴几乎无响应（峰值 ${(expected * 180 / Math.PI).toFixed(1)} dps）——`
      + '检查是否绕错轴或该轴数据异常';
  }
  return {
    axis, peak: { x: round(peak.x, 4), y: round(peak.y, 4), z: round(peak.z, 4) },
    ratio: round(ratio, 2), samples: samples.length, status, detail,
    last: last ? { x: round(last.x, 4), y: round(last.y, 4), z: round(last.z, 4) } : null,
  };
}

export async function captureMagRotation(conn, state, ms = 14000, onSample, shouldStop = null) {
  assertCaptureChannel(state);
  const samples = await captureSamples(conn, state, 'sensor_mag', ms, onSample, 300, shouldStop);
  return magRotationVerdict(samples.map((s) => ({ x: s.x, y: s.y, z: s.z })));
}

/** 磁力计旋转覆盖判定（纯函数；P0-03：累计航向转角替代首尾夹角，见函数内注释）。 */
export function magRotationVerdict(vecs) {
  if (vecs.length < 2) return { status: FAIL, detail: '磁力计采样不足', samples: vecs.length };
  const norms = vecs.map((v) => Math.sqrt(v.x ** 2 + v.y ** 2 + v.z ** 2));
  const first = vecs[0]; const last = vecs[vecs.length - 1];
  const dot = first.x * last.x + first.y * last.y + first.z * last.z;
  const angle = Math.acos(Math.max(-1, Math.min(1, dot / Math.max(norms[0] * norms[norms.length - 1], 1e-9)))) * 180 / Math.PI;
  const ranges = ['x', 'y', 'z'].map((a) => ({
    axis: a, range: Math.max(...vecs.map((v) => v[a])) - Math.min(...vecs.map((v) => v[a])),
  }));
  const minNorm = Math.min(...norms); const maxNorm = Math.max(...norms);
  const changedAxes = ranges.filter((r) => r.range > 0.02).length;
  // P0-03（计划 9）：首尾夹角不能度量旋转覆盖——转满一周首尾必然平行（夹角≈0，
  // 反被判"矢量几乎不变"），只转 30° 夹角就有 30°（反而满足旧 PASS）。
  // 改用航向累计转角（逐步求和，绕回安全）作覆盖判据；首尾夹角降级为证据。
  // 覆盖门限 300°/90° 为经验值（EMPIRICAL / UNVERIFIED，阶段 11 实测校准）。
  let totalYaw = 0;
  let prevHeading = null;
  for (const v of vecs) {
    const h = Math.atan2(v.y, v.x) * 180 / Math.PI;
    if (prevHeading !== null) {
      let d = h - prevHeading;
      while (d > 180) d -= 360;
      while (d < -180) d += 360;
      totalYaw += Math.abs(d);
    }
    prevHeading = h;
  }
  const data = {
    samples: vecs.length, minNorm: round(minNorm, 4), maxNorm: round(maxNorm, 4),
    angle: round(angle, 1), totalYaw: round(totalYaw, 1), ranges: ranges.map((r) => ({ axis: r.axis, range: round(r.range, 4) })),
  };
  if (minNorm < 0.02) return { status: FAIL, detail: `|m| 最小 ${minNorm.toFixed(4)} G 塌陷（<0.02 G），判该路异常`, data };
  if (totalYaw >= 300 && changedAxes >= 2) {
    return { status: PASS, detail: `累计旋转 ${totalYaw.toFixed(0)}°（≥300° 覆盖，EMPIRICAL/UNVERIFIED），`
      + `${changedAxes} 轴变化 >0.02 G，|m| ${minNorm.toFixed(3)}~${maxNorm.toFixed(3)} G；`
      + `首尾夹角 ${angle.toFixed(1)}° 仅作证据不作判据（转满一周首尾平行属正常）；`
      + 'raw 未扣硬磁偏置，模长幅度不作判据', data };
  }
  if (totalYaw >= 90 || changedAxes >= 1) {
    return { status: WARN, detail: `累计旋转 ${totalYaw.toFixed(0)}°（要求 ≥300°，EMPIRICAL/UNVERIFIED），`
      + `${changedAxes} 轴 >0.02 G，首尾夹角 ${angle.toFixed(1)}°——`
      + '未转满一周，请水平旋转一整圈后复测；周边有无磁源', data };
  }
  return { status: FAIL, detail: `矢量几乎不变（累计旋转 ${totalYaw.toFixed(0)}°，${changedAxes} 轴 >0.02 G，`
    + `首尾夹角 ${angle.toFixed(1)}°）——磁力计可能未更新或旋转未执行`, data };
}

function parseRcValues(raw) {
  const m = /values:\s*\[([^\]]*)\]/.exec(stripAnsi(raw || ''));
  if (!m) return null;
  return (m[1].match(/-?\d+/g) || []).map(Number);
}

export async function captureRc(conn, state, ms = 6000, onSample) {
  assertCaptureChannel(state);
  const frames = [];
  const isAp = !!state?.apTelemetry;
  if (isAp) {
    // ArduPilot：RC_CHANNELS_RAW / RC_CHANNELS（官方单位 µs）
    const t = state.apTelemetry;
    const end = Date.now() + ms;
    let seen = 0;
    while (Date.now() < end) {
      const all = t.rc;
      for (let i = seen; i < all.length; i++) {
        const f = all[i];
        if (!f.chans || !f.chans.length) continue;
        frames.push({ vals: f.chans.slice(), age: (Date.now() - f.t) / 1000, raw: `RC µs @${f.t}` });
        if (onSample) onSample(f.chans, frames.length);
      }
      seen = all.length;
      await sleep(280);
    }
  } else {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const map = await sampleTopic(conn, state, 'input_rc', { force: true });
      const s = map?.[0];
      if (s) {
        const vals = parseRcValues(s._raw);
        if (vals) {
          frames.push({ vals, age: s.age, raw: s._raw });
          if (onSample) onSample(vals, frames.length);
        }
      }
      await sleep(280);
    }
  }
  if (frames.length < 2) {
    return { status: FAIL, detail: `RC 快照不足（${frames.length} 帧）：未接 RC 或驱动未运行`, data: { frames: frames.length } };
  }
  const nCh = Math.max(...frames.map((f) => f.vals.length));
  const changed = [];
  for (let i = 0; i < nCh; i++) {
    const vals = frames.map((f) => f.vals[i]).filter((v) => v >= 800 && v <= 2200);
    if (vals.length >= 2 && Math.max(...vals) - Math.min(...vals) > 100) changed.push(i + 1);
  }
  const validCh = Array.from({ length: nCh }, (_, i) => i + 1)
    .filter((ch) => frames.some((f) => f.vals[ch - 1] >= 800 && f.vals[ch - 1] <= 2200));
  const data = { frames: frames.length, channels: nCh, validChannels: validCh.length, changed };
  if (!validCh.length) return { status: FAIL, detail: 'input_rc 所有通道都不在 800~2200 μs', data };
  if (changed.length >= 2) {
    return { status: PASS, detail: `${validCh.length} 个通道在有效范围，${changed.length} 个通道随摇杆变化`
      + `（CH${changed.join('/CH')}）`, data };
  }
  return { status: WARN, detail: `${validCh.length} 个通道有效，但只 ${changed.length} 个变化 >100 μs——`
    + '确认采集期间是否真的拨动了 ≥2 个摇杆', data };
}

export async function captureEthernet(conn, state) {
  assertNshShell(state);
  const ifc = stripAnsi(await conn.sendNshCommand('ifconfig eth0', { timeout: 4.0, maxRetries: 1 }) || '');
  const ipM = /inet addr:\s*([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)/.exec(ifc);
  const macM = /HWaddr\s+([0-9a-fA-F:]{17})/.exec(ifc);
  const ip = ipM ? ipM[1] : null;
  const mac = macM ? macM[1] : null;
  if (!ip || ip === '0.0.0.0' || /down/i.test(ifc)) {
    return { status: FAIL, detail: 'eth0 无有效 IP 或链路 DOWN（接网线后重试）', data: { ip, mac } };
  }
  const res = await window.native.ping(ip);
  const lossM = /\((\d+)%/.exec(res.output || '');
  const loss = lossM ? Number(lossM[1]) : 100;
  return {
    status: loss === 0 ? PASS : FAIL,
    detail: `eth0 ${ip}（MAC ${mac}）ping 4 包丢包 ${loss}%`
      + `${res.ok ? '' : '；ping 进程返回失败'}`,
    data: { ip, mac, loss, output: (res.output || '').trim().split('\n').slice(-2).join(' ') },
  };
}

export async function runCanDynamic(conn, state) {
  if (state?.apTelemetry) {
    // ArduPilot 的 CAN 只能从 MAVLink 观察（CAN_FRAME），无法主动做环回
    return {
      status: WARN,
      detail: 'ArduPilot 无 NSH shell，MAVLink 下不能主动做 CAN 环回；'
        + '需 CAN1↔CAN2 跳线 + 具备总线活动的现场验证，本项不自动判定',
      data: null,
    };
  }
  assertNshShell(state);
  const r = await testCanLoopback(conn, state);
  return { status: r.status, detail: r.detail, data: null };
}

export function createManualRecord(test, verdict, note) {
  return {
    status: verdict,
    level: 'dynamic',   // 统一元数据（计划 11.2）：人工记录属高级动态级
    detail: `${verdict === PASS ? '操作员确认通过' : verdict === WARN ? '操作员记录为可疑/待复测' : '操作员记录为失败'}`
      + `${note ? `：${note}` : '（未填写备注）'}`,
    data: { note, at: new Date().toISOString() },
  };
}
