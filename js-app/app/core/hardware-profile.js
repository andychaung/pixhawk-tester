'use strict';

/**
 * 硬件 Profile：板型「应有什么」的唯一来源（改造计划 §4）。
 *
 * P0-01：检测项不能再由「当前 uORB 发布者数量」生成——完全失效的传感器不发布
 * 数据时，检测项会直接消失，形成检测盲区。Profile 先给出预期清单，实际发现
 * 只用于比对，绝不用实际数量反推预期。
 *
 * 板型未识别时 resolveProfile 返回 null：调用方按「实际发现」退化生成检测项，
 * 并必须标注「Profile 未配置、覆盖完整性未验证」（计划 4.3-10）——未配置既不
 * 当正常也不当故障，只标记待识别。
 *
 * Profile 内所有规格字段必须有来源；Revision 当前无法从公开资料确认的，
 * 一律标 'unknown'，不得虚构。
 */

export const PROFILE_VERSION = '1.0.0';

export const PROFILES = {
  // ZettaTree V6X（px4_fmu-v6x）：3 路 IMU、3 路磁、2 路气压、2 个 GPS 座、1 路电池。
  // 数量来源：本项目 defaultTopology 既有 V6X 默认配置（产品约定）；
  // Revision 未核实 → unknown（不虚构）。
  'zettatree-v6x': {
    profileId: 'zettatree-v6x',
    profileVersion: PROFILE_VERSION,
    board: { model: 'ZettaTree V6X', boardId: 'px4_fmu-v6x', revision: 'unknown' },
    source: '产品默认配置（Revision 未核实）',
    expectedDevices: [
      {
        logicalId: 'gyro', type: 'gyro', required: true, expectedCount: 3,
        identification: { deviceId: null, busType: null, busAddress: null },
      },
      {
        logicalId: 'accel', type: 'accel', required: true, expectedCount: 3,
        identification: { deviceId: null, busType: null, busAddress: null },
      },
      {
        logicalId: 'mag', type: 'mag', required: false, expectedCount: 3,
        note: '默认测试基准只检测磁力计 #1；#2/#3 为可选扩展项',
        identification: { deviceId: null, busType: null, busAddress: null },
      },
      {
        logicalId: 'baro', type: 'baro', required: true, expectedCount: 2,
        identification: { deviceId: null, busType: null, busAddress: null },
      },
      {
        logicalId: 'gps', type: 'gps', required: false, expectedCount: 2, note: '外接模块',
        identification: { deviceId: null, busType: null, busAddress: null },
      },
      {
        logicalId: 'battery', type: 'battery', required: false, expectedCount: 1, note: '需电源模块',
        identification: { deviceId: null, busType: null, busAddress: null },
      },
    ],
    capabilities: { can: true, ethernet: true, sdCard: true, fram: true, io: true },
  },
};

/** 板型标识（如 px4_fmu-v6x）→ Profile；未收录 → null（调用方标「未配置」）。 */
export function resolveProfile(boardId) {
  const key = String(boardId || '').trim().toLowerCase();
  if (!key) return null;
  for (const p of Object.values(PROFILES)) {
    if (p.board.boardId.toLowerCase() === key) return p;
  }
  return null;
}

/** 从拓扑对象解析 Profile（topology.profileId 由 detectTopology 按板型挂上）。 */
export function profileForTopology(topology) {
  const id = topology?.profileId;
  if (!id) return null;
  return PROFILES[id] || null;
}

/** Profile 一句话摘要（日志/报告用）。 */
export function profileSummary(profile) {
  if (!profile) return 'Profile 未配置（板型未识别，检测覆盖完整性未验证）';
  return `${profile.board.model} Profile v${profile.profileVersion}（${profile.board.boardId}）`;
}
