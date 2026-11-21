'use strict';

/**
 * 飞控固件类型识别（注意：与 core/firmware.js 的固件文件解析无关）。
 *
 * 产线要适配所有厂家/所有固件，不能只看端口名或写死板型。判定顺序：
 *   1. HEARTBEAT 的 autopilot 字段（MAV_AUTOPILOT）：12=PX4、3=ArduPilot；
 *   2. autopilot 未登记时探测 NSH `ver all`：回显里有 PX4/NuttX 判 PX4，
 *      有 ArduPilot 字样判 ArduPilot；
 *   3. 两者都没有 → 通用/自定义固件（只有 MAVLink，没有 NSH shell）。
 *
 * 只有 PX4 系（及其衍生固件）有 NSH shell，传感器数据可走 listener；
 * ArduPilot 与自定义固件只能走 MAVLink 数据源。
 */

import { stripAnsi } from './link.js';

export const FW = {
  PX4: 'px4',
  ARDUPILOT: 'ardupilot',
  GENERIC: 'generic',
};

export const FW_LABEL = {
  px4: 'PX4',
  ardupilot: 'ArduPilot',
  generic: '通用/自定义固件',
};

const AUTOPILOT_NAMES = {
  0: '通用（未声明）',
  3: 'ArduPilot',
  4: 'OpenPilot',
  8: '无效/未初始化',
  12: 'PX4',
  22: 'Betaflight',
};

export function autopilotName(id) {
  if (id === undefined || id === null || id === '') return '未知';
  return AUTOPILOT_NAMES[id] || `未登记固件(${id})`;
}

/** HEARTBEAT → 固件族；无法判定返回 null。 */
export function firmwareFromHeartbeat(hb) {
  const ap = Number(hb?.autopilot);
  if (ap === 12) return FW.PX4;
  if (ap === 3) return FW.ARDUPILOT;
  return null;
}

/** NSH `ver all` 回显 → 固件族；无法判定返回 null。 */
export function firmwareFromShell(text) {
  const clean = stripAnsi(text || '');
  if (!clean.trim()) return null;
  if (/ardupilot|ardupilotmega|\bapm:\s*px/i.test(clean)) return FW.ARDUPILOT;
  if (/\bpx4\b|nuttx/i.test(clean)) return FW.PX4;
  return null;
}

/** 从 `ver all` 回显里取板型标识（如 px4_fmu-v6x）。 */
export function boardFromShell(text) {
  const clean = stripAnsi(text || '');
  const m = /BOARD:\s*(\S+)/i.exec(clean) || /\bboard\s+(\S+)/i.exec(clean);
  return m ? m[1] : null;
}

/**
 * 识别飞控固件。返回：
 *   { type, label, custom, autopilotId, autopilotName, hasShell, board, evidence[] }
 * evidence 是判定依据，逐条写进界面/日志，便于追溯为什么这么判。
 */
export async function detectFirmware(conn, { shellProbe = true, timeout = 5.0 } = {}) {
  const evidence = [];
  const hb = conn?.heartbeatInfo || null;
  let type = firmwareFromHeartbeat(hb);
  if (type) {
    evidence.push(`HEARTBEAT 声明 autopilot=${hb.autopilot}（${autopilotName(hb.autopilot)}）`);
  } else if (hb) {
    evidence.push(`HEARTBEAT 的 autopilot=${hb.autopilot ?? '未回显'}（${autopilotName(hb.autopilot)}）不是已知固件族`);
  } else {
    evidence.push('未收到 HEARTBEAT');
  }

  let shell = null;
  if (!type && shellProbe && conn) {
    try {
      shell = await conn.sendNshCommand('ver all', { timeout, maxRetries: 0 });
    } catch (_) {
      shell = '';
    }
    const st = firmwareFromShell(shell);
    if (st) {
      type = st;
      evidence.push(`NSH \`ver all\` 回显识别为 ${FW_LABEL[st]}`);
    } else if (shell && shell.trim()) {
      evidence.push('NSH `ver all` 有回显但没有已知固件标识，按自定义固件处理');
    } else {
      evidence.push('NSH 无回显（无 shell 通道），按通用/自定义固件处理');
    }
  }

  const resolved = type || FW.GENERIC;
  const hasShell = !!(shell && shell.trim());
  const board = hasShell ? boardFromShell(shell) : null;
  if (board) evidence.push(`板型标识：${board}`);
  return {
    type: resolved,
    label: FW_LABEL[resolved],
    custom: resolved === FW.GENERIC,
    autopilotId: hb?.autopilot ?? null,
    autopilotName: autopilotName(hb?.autopilot),
    hasShell,
    board,
    evidence,
  };
}
