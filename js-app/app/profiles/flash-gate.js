'use strict';

// ============================================================================
// 烧录门禁（验收：未知型号和冲突身份不能进入自动烧录流程）
//
// 两阶段观测，对应硬件事实：
//   stage 'dfu-rom'     STM32 ROM DFU：只有通用 VID/PID。能拦截"完全不在清单的
//                       芯片枚举"，但不能确认型号——通过门禁只代表"允许进入烧录"，
//                       不代表已识别（识别与选择分离：这里绝不写"已认定为 X"）。
//   stage 'bootloader'  bootloader 自报 boardId：完整 identify + 预期对照，
//                       unknown / conflict / mismatch 一律阻止后续流程。
// ============================================================================

import { identify, evaluateExpected } from './identity.js';
import { STM32_ROM_DFU, PX4_USB_BOOTLOADER } from './hardware-assets.js';

function parseVidPid(str) {
  if (typeof str !== 'string') return null;
  const m = str.trim().match(/^(?:0x)?([0-9a-f]{1,4})\s*[:/]\s*(?:0x)?([0-9a-f]{1,4})$/i);
  if (!m) return null;
  return { vid: parseInt(m[1], 16), pid: parseInt(m[2], 16) };
}

/**
 * 烧录门禁评估。
 * @param {object} args
 *   stage   'dfu-rom' | 'bootloader'
 *   expectedProfileId 工单预期型号（null = 未限定，但 unknown/conflict 仍阻止）
 *   observed { vidPid, boardId, serial }
 * @returns {{allow:boolean, code:string, message:string, identity:object|null}}
 */
export function evaluateFlashGate({ stage = 'bootloader', expectedProfileId = null, observed = {} } = {}) {
  // —— 阶段 1：ROM DFU 入口 ——
  if (stage === 'dfu-rom') {
    const vp = parseVidPid(observed.vidPid);
    if (!vp) {
      return { allow: false, code: 'UNKNOWN', message: '未取得 USB 身份，禁止进入自动烧录', identity: null };
    }
    const isRomDfu = vp.vid === STM32_ROM_DFU.vid && vp.pid === STM32_ROM_DFU.pid;
    const isKnownBoot = vp.vid === PX4_USB_BOOTLOADER.vid && vp.pid === PX4_USB_BOOTLOADER.pid;
    if (!isRomDfu && !isKnownBoot) {
      // 芯片级枚举不属于清单内任何已知依据 → 未知设备，阻止
      return {
        allow: false, code: 'UNKNOWN',
        message: `USB ${observed.vidPid} 不属于任何已知型号的识别依据，禁止进入自动烧录`,
        identity: null,
      };
    }
    // 通过 = 允许进入烧录（身份未定），bootloader 阶段必须再过完整门禁
    return {
      allow: true, code: 'DFU-ENTRY',
      message: '芯片级枚举符合已知平台，允许进入烧录；型号识别待 bootloader 阶段确认',
      identity: null,
    };
  }

  // —— 阶段 2：bootloader 阶段（boardId 可得） ——
  const id = identify(observed);
  const verdict = evaluateExpected(expectedProfileId, id);
  return { ...verdict, identity: id };
}
