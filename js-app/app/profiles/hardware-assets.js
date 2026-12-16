'use strict';

// ============================================================================
// V2.0.1 真实硬件型号资产清单
//
// 每个型号的识别依据、MCU/Flash/Bootloader、Firmware Target、传感器配置
// 都必须有代码或官方资料证据，evidence 字段注明出处。
// 未拿到实证的字段一律标 confirmed:false，禁止用默认值冒充实测配置。
//
// 证据来源：
//   [AP]  app/core/ap-boardmap.js（tools/gen-ap-boardmap.mjs 从官方 .apj 头生成）
//   [BL]  app/core/px4boot.js / app/views/flash.js（bootloader 协议与 USB 枚举）
//   [PX4] PX4 官方硬件文档（pixhawk6x 传感器配置）
// ============================================================================

// STM32 ROM DFU：所有 STM32 芯片系统 Bootloader 的通用 VID/PID，只能证明
// "是一块 STM32"，不能证明型号——识别必须等到 bootloader 阶段的 boardId。
export const STM32_ROM_DFU = Object.freeze({ vid: 0x0483, pid: 0xdf11, role: 'rom-dfu' });

// PX4 USB bootloader 枚举（flash.js looksBootloaderPort 白名单证据）
export const PX4_USB_BOOTLOADER = Object.freeze({ vid: 0x3162, pid: 0x004b, role: 'px4-bootloader' });

/**
 * 资产清单。rev 字段为硬件 Revision：同一型号不同 Rev 走独立配置（原则②）。
 * sensors / interfaces只有拿到实测或官方配置后才填并改 confirmed:true。
 */
export const HARDWARE_ASSETS = Object.freeze([
  {
    id: 'pixhawk6x',
    displayName: 'Pixhawk 6X',
    vendor: 'Holybro',
    status: 'active',
    evidence: { boardId: '[AP] AP_BOARD_MAP.Pixhawk6X=53', mcu: '[PX4] pixhawk6x 硬件文档' },
    identity: {
      boardIds: [53],                       // [AP] Pixhawk6X: 53（含 -bdshot 同 ID 变体）
      usb: [STM32_ROM_DFU, PX4_USB_BOOTLOADER],
      mcu: 'STM32H743',
      flashSize: 0x200000,                  // 2 MB
      bootloader: 'px4-usb',
      confirmed: true,
    },
    firmwareTarget: { px4: 'pixhawk6x', ap: 'Pixhawk6X', confirmed: true },   // [AP][BL]
    revisions: [
      {
        rev: 'V1',
        confirmed: false,
        note: '硬件 Rev 差异（传感器/供电/接口）待产线实测确认，确认前不启用独立阈值',
        sensors: [],
        interfaces: [],
        testOverrides: null,
      },
    ],
    sensorsConfirmed: true,
    sensors: ['ICM-42688-P ×2', 'BMI088', 'MS5611', 'IST8310'],   // [PX4] pixhawk6x 标准配置
    profileVersion: '2.0.1-001',
    change: {
      changedBy: 'v2.0.1-upgrade',
      approvedBy: 'pending',                // 批准人待产线负责人签署
      date: '2026-12-16',
      changes: ['从 R14 资产与代码证据生成 Profile 骨架'],
    },
    criteriaVersion: 'R17',                  // 关联的检测判据方案版本（ap-thresholds）
  },
  {
    id: 'arkv6x',
    displayName: 'ARKV6X',
    vendor: 'ARK Electronics',
    status: 'active',
    evidence: { boardId: '[AP] AP_BOARD_MAP.ARKV6X=57' },
    identity: {
      boardIds: [57],
      usb: [STM32_ROM_DFU, PX4_USB_BOOTLOADER],
      mcu: 'STM32H743',
      flashSize: 0x200000,
      bootloader: 'px4-usb',
      confirmed: true,
    },
    firmwareTarget: { px4: 'arkv6x', ap: 'ARKV6X', confirmed: true },
    revisions: [
      { rev: 'V1', confirmed: false, note: 'Rev 差异待确认', sensors: [], interfaces: [], testOverrides: null },
    ],
    sensorsConfirmed: false,
    sensors: [],
    profileVersion: '2.0.1-001',
    change: {
      changedBy: 'v2.0.1-upgrade',
      approvedBy: 'pending',
      date: '2026-12-16',
      changes: ['从 R14 资产与代码证据生成 Profile 骨架'],
    },
    criteriaVersion: 'R17',
  },
  {
    id: 'cubeorange',
    displayName: 'CubeOrange',
    vendor: 'Hex/ProfiCNC',
    status: 'active',
    evidence: { boardId: '[AP] AP_BOARD_MAP.CubeOrange=140' },
    identity: {
      boardIds: [140],
      usb: [STM32_ROM_DFU],                 // Cube 系用自家 bootloader，不讲 PX4 USB 协议
      mcu: 'STM32H743',
      flashSize: 0x200000,
      bootloader: 'cubepilot',
      confirmed: true,
    },
    firmwareTarget: { px4: null, ap: 'CubeOrange', confirmed: true },
    revisions: [
      { rev: 'V1', confirmed: false, note: 'Rev 差异待确认', sensors: [], interfaces: [], testOverrides: null },
    ],
    sensorsConfirmed: false,
    sensors: [],
    profileVersion: '2.0.1-001',
    change: {
      changedBy: 'v2.0.1-upgrade',
      approvedBy: 'pending',
      date: '2026-12-16',
      changes: ['从 R14 资产与代码证据生成 Profile 骨架'],
    },
    criteriaVersion: 'R17',
  },
  {
    id: 'cuav-v6x-v2',
    displayName: 'CUAV V6X V2',
    vendor: 'CUAV',
    status: 'active',
    evidence: { boardId: '[AP] AP_BOARD_MAP.CUAV-V6X-v2=7001' },
    identity: {
      boardIds: [7001],
      usb: [STM32_ROM_DFU, PX4_USB_BOOTLOADER],
      mcu: 'STM32H743',
      flashSize: 0x200000,
      bootloader: 'px4-usb',
      confirmed: true,
    },
    firmwareTarget: { px4: 'cuav_v6x', ap: 'CUAV-V6X-v2', confirmed: true },
    revisions: [
      { rev: 'V1', confirmed: false, note: 'Rev 差异待确认', sensors: [], interfaces: [], testOverrides: null },
    ],
    sensorsConfirmed: false,
    sensors: [],
    profileVersion: '2.0.1-001',
    change: {
      changedBy: 'v2.0.1-upgrade',
      approvedBy: 'pending',
      date: '2026-12-16',
      changes: ['从 R14 资产与代码证据生成 Profile 骨架'],
    },
    criteriaVersion: 'R17',
  },
  {
    id: 'pixhawk6x-bdshot',
    displayName: 'Pixhawk 6X (bdshot)',
    vendor: 'Holybro',
    status: 'active',
    evidence: { boardId: '[AP] AP_BOARD_MAP.Pixhawk6X-bdshot=53（与 Pixhawk6X 同 ID）' },
    identity: {
      boardIds: [53],                       // 与 pixhawk6x 共用 53 → 身份冲突源，必须靠 USB/固件目标区分
      usb: [STM32_ROM_DFU, PX4_USB_BOOTLOADER],
      mcu: 'STM32H743',
      flashSize: 0x200000,
      bootloader: 'px4-usb',
      confirmed: true,
    },
    firmwareTarget: { px4: 'pixhawk6x', ap: 'Pixhawk6X-bdshot', confirmed: true },
    revisions: [
      { rev: 'V1', confirmed: false, note: 'Rev 差异待确认', sensors: [], interfaces: [], testOverrides: null },
    ],
    sensorsConfirmed: true,
    sensors: ['ICM-42688-P ×2', 'BMI088', 'MS5611', 'IST8310'],
    profileVersion: '2.0.1-001',
    change: {
      changedBy: 'v2.0.1-upgrade',
      approvedBy: 'pending',
      date: '2026-12-16',
      changes: ['从 R14 资产与代码证据生成 Profile 骨架'],
    },
    criteriaVersion: 'R17',
  },
]);

export const ASSET_EVIDENCE_NOTE = Object.freeze(
  'boardId 来自官方 .apj 头（ap-boardmap.js）；PX4 bootloader VID/PID 来自 flash.js 白名单；'
  + '未确认字段一律 confirmed:false，禁止冒充实测值。',
);
