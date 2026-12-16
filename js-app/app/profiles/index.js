'use strict';

// ============================================================================
// V2.0.1 配置中心公共 API（验收：完成公共 API）
// 其它模块只允许从这里 import profiles 能力，不要深链内部文件。
// ============================================================================

export { HARDWARE_ASSETS, STM32_ROM_DFU, PX4_USB_BOOTLOADER, ASSET_EVIDENCE_NOTE } from './hardware-assets.js';
export { validateProfile, validateProfileSet, PROFILE_SCHEMA_VERSION } from './profile-schema.js';
export {
  loadProfiles, listProfiles, getProfile, getProfileVersion, getCriteriaVersion,
  getChangeLog, getRevision, recordBatchUsage, listBatches, describeVersioning,
} from './profile-store.js';
export { identify, evaluateExpected } from './identity.js';
export { evaluateFlashGate } from './flash-gate.js';
