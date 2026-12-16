'use strict';

// ============================================================================
// 身份识别与冲突判断（验收：完成身份识别和冲突判断模块）
//
// 核心原则①：型号识别与型号选择必须分离。
//   observed（设备自报的事实）≠ expected（工单/操作员选择的预期）。
//   选择 A 不等于设备就是 A——必须由 identify() 给出事实结论，
//   再由 evaluateExpected() 对照预期，不一致即阻止生产流程。
//
// status 语义：
//   known    识别依据唯一命中一个型号
//   unknown  没有任何型号的识别依据命中（或依据不足）
//   conflict 命中不唯一 / 观测依据互相矛盾（如 boardId 指 A、USB 指 B）
// ============================================================================

import { loadProfiles, getProfile } from './profile-store.js';

const usbKey = (u) => `${u.vid & 0xffff}:${u.pid & 0xffff}`;

function parseVidPid(str) {
  if (typeof str !== 'string') return null;
  const m = str.trim().match(/^(?:0x)?([0-9a-f]{1,4})\s*[:/]\s*(?:0x)?([0-9a-f]{1,4})$/i);
  if (!m) return null;
  return { vid: parseInt(m[1], 16), pid: parseInt(m[2], 16) };
}

/**
 * 识别观测到的设备身份。
 * @param {object} observed
 *   vidPid   '0483:df11' 形式的 USB VID:PID（ROM DFU 或 bootloader 枚举）
 *   boardId  bootloader 自报的 board_id（bootloader 阶段才有）
 *   serial   USB 序列号（可选，冲突裁决的辅助依据）
 * @returns {{status:'known'|'unknown'|'conflict', profileId:string|null,
 *            boardIdCandidates:string[], evidence:string[], reason:string}}
 */
export function identify(observed = {}) {
  const profiles = loadProfiles();
  const evidence = [];
  const vp = parseVidPid(observed.vidPid);
  const boardId = Number.isInteger(observed.boardId) ? observed.boardId : null;

  // —— USB 层：rom-dfu 是通用芯片依据，只能做"排除"，不能做"确认" ——
  let usbMatches = [];
  if (vp) {
    usbMatches = profiles.filter((p) => p.identity.usb.some((u) => u.vid === vp.vid && u.pid === vp.pid));
    evidence.push(`usb ${vp.vid.toString(16).padStart(4, '0')}:${vp.pid.toString(16).padStart(4, '0')} → ${usbMatches.length} 个候选`);
    const isRomDfu = vp.vid === 0x0483 && vp.pid === 0xdf11;
    if (isRomDfu) evidence.push('rom-dfu 为 STM32 通用枚举，不能单独确定型号');
  } else if (observed.vidPid) {
    return {
      status: 'unknown', profileId: null, boardIdCandidates: [], evidence,
      reason: `无法解析的 VID/PID：${observed.vidPid}`,
    };
  }

  // —— boardId 层：bootloader 自报，是型号识别的主依据 ——
  if (boardId === null) {
    if (vp) {
      return {
        status: 'unknown', profileId: null, boardIdCandidates: [], evidence,
        reason: '尚未取得 boardId：ROM DFU 阶段无法确定型号，需进入 bootloader 阶段识别',
      };
    }
    return {
      status: 'unknown', profileId: null, boardIdCandidates: [], evidence, reason: '无任何识别依据',
    };
  }

  const boardMatches = profiles.filter((p) => p.identity.boardIds.includes(boardId));
  evidence.push(`boardId ${boardId} → ${boardMatches.map((p) => p.id).join('、') || '无匹配'}`);
  if (!boardMatches.length) {
    return {
      status: 'unknown', profileId: null, boardIdCandidates: [], evidence,
      reason: `boardId ${boardId} 不在资产清单中`,
    };
  }

  // —— 冲突裁决 1：boardId 命中多个型号（同 ID 变体），必须再取依据 ——
  if (boardMatches.length > 1) {
    if (vp) {
      const narrowed = boardMatches.filter((p) => p.identity.usb.some((u) => u.vid === vp.vid && u.pid === vp.pid));
      // rom-dfu 对所有 STM32 型号都成立 → 无法裁决
      const isRomDfu = vp.vid === 0x0483 && vp.pid === 0xdf11;
      if (!isRomDfu && narrowed.length === 1) {
        evidence.push(`USB 依据将候选收窄到 ${narrowed[0].id}`);
        return { status: 'known', profileId: narrowed[0].id, boardIdCandidates: boardMatches.map((p) => p.id), evidence, reason: 'boardId+USB 唯一命中' };
      }
      if (!isRomDfu && narrowed.length === 0) {
        return {
          status: 'conflict', profileId: null, boardIdCandidates: boardMatches.map((p) => p.id), evidence,
          reason: `boardId 指向 ${boardMatches.map((p) => p.id).join('/')}，但 USB 依据与两者都不符`,
        };
      }
    }
    return {
      status: 'conflict', profileId: null, boardIdCandidates: boardMatches.map((p) => p.id), evidence,
      reason: `boardId ${boardId} 同时属于 ${boardMatches.map((p) => p.id).join('、')}，需补充依据（USB 序列号/固件目标）裁决`,
    };
  }

  // —— 唯一命中，再做"依据互相矛盾"检查（冲突裁决 2） ——
  const hit = boardMatches[0];
  if (vp && usbMatches.length && !usbMatches.includes(hit)) {
    return {
      status: 'conflict', profileId: null, boardIdCandidates: [hit.id], evidence,
      reason: `boardId 指向 ${hit.id}，但 USB ${vp.vid.toString(16)}:${vp.pid.toString(16)} 只属于 ${usbMatches.map((p) => p.id).join('、')}`,
    };
  }
  // bootloader 类 USB 依据若存在，必须也属于命中型号
  const isRomDfu = vp && vp.vid === 0x0483 && vp.pid === 0xdf11;
  if (vp && !isRomDfu && !hit.identity.usb.some((u) => u.vid === vp.vid && u.pid === vp.pid)) {
    return {
      status: 'conflict', profileId: null, boardIdCandidates: [hit.id], evidence,
      reason: `boardId 指向 ${hit.id}，但其 USB 枚举 ${vp.vid.toString(16)}:${vp.pid.toString(16)} 不在该型号的识别依据中`,
    };
  }

  return { status: 'known', profileId: hit.id, boardIdCandidates: [hit.id], evidence, reason: '识别依据唯一命中' };
}

/**
 * 预期与事实对照（原则①的落地）。
 * @param {string|null} expectedProfileId 工单/操作员选择的预期型号
 * @param {object} result identify() 的返回值
 * @returns {{allow:boolean, code:'OK'|'ANY'|'UNKNOWN'|'CONFLICT'|'MISMATCH', message:string}}
 */
export function evaluateExpected(expectedProfileId, result) {
  if (!result || result.status === 'unknown') {
    return { allow: false, code: 'UNKNOWN', message: `设备身份未知：${result?.reason || '无识别结果'}，禁止进入生产流程` };
  }
  if (result.status === 'conflict') {
    return { allow: false, code: 'CONFLICT', message: `设备身份冲突：${result.reason}，禁止进入生产流程` };
  }
  if (!expectedProfileId) {
    return { allow: true, code: 'ANY', message: `已识别 ${result.profileId}（未限定工单型号）` };
  }
  if (expectedProfileId !== result.profileId) {
    const exp = getProfile(expectedProfileId);
    return {
      allow: false, code: 'MISMATCH',
      message: `工单预期 ${exp?.displayName || expectedProfileId}，实际识别为 ${result.profileId}，型号不符，禁止继续`,
    };
  }
  const p = getProfile(result.profileId);
  return { allow: true, code: 'OK', message: `工单预期与实际识别一致：${p?.displayName || result.profileId}` };
}
