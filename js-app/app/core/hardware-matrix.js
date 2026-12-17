'use strict';

/**
 * 硬件实测测试矩阵与记录模板（计划 15.1 / 15.2）。
 *
 * 状态纪律（计划 15 警示 / 14.6-6）：
 *   - 无真实板卡与已知故障样本前，所有场景一律「待实测」；
 *   - 模拟测试只能证明程序在给定输入下按预期工作，不能证明真实硬件的故障检出率；
 *   - 没有真机证据时，阈值不得标记为已完成硬件验证（validationStatus 恒为 UNVERIFIED）；
 *   - 本模块只承载矩阵与记录结构，不连接任何硬件、不产生任何"已验证"结论。
 */

/** 计划 15.1 测试矩阵：至少覆盖以下 8 个场景。 */
export const HARDWARE_SCENARIOS = Object.freeze([
  {
    id: 'normal',
    name: '正常板',
    inject: '无（基线）',
    verify: '全部预期设备能够识别，基本指标稳定',
  },
  {
    id: 'sensor-missing',
    name: '传感器缺失',
    inject: '断开/屏蔽一路 IMU（或临时改动 Profile 制造预期差异）',
    verify: '预期设备缺失能够被发现（P0-01）',
  },
  {
    id: 'sensor-stalled',
    name: '传感器断流',
    inject: '停止一路传感器数据发布（拔供电/停驱动）',
    verify: '新鲜度和断流检测有效，不误判为该路硬件故障（计划 7.5）',
  },
  {
    id: 'sensor-frozen',
    name: '传感器冻结',
    inject: '驱动侧冻结或回放完全恒定的数据',
    verify: '数据重复、静态冻结能够被识别',
  },
  {
    id: 'data-anomaly',
    name: '数据异常',
    inject: '注入 NaN、Infinity、极端值样本',
    verify: '异常值处理正确，不产生荒谬结论',
  },
  {
    id: 'instance-mismatch',
    name: '多实例错配',
    inject: '互换两路 IMU 的接线/ID',
    verify: '设备身份与检测项目匹配，不错误归并/重排（P0-02）',
  },
  {
    id: 'interface-open',
    name: '接口断开',
    inject: '拔网线 / 断 CAN 跳线 / 断 USB',
    verify: '物理链路异常不会被错误 PASS（P0-06）',
  },
  {
    id: 'storage-error',
    name: '存储异常',
    inject: '写保护 / 坏块 / 拔 SD',
    verify: '读写失败、恢复失败能够被识别',
  },
]);

/** 计划 15.2：每个测试项必须记录的字段。 */
export const RECORD_REQUIRED_FIELDS = Object.freeze([
  'scenarioId',        // 对应矩阵场景
  'rawData',           // 原始数据
  'algorithmResult',   // 算法判定结果
  'humanReview',       // 人工复核结论
  'misjudgeLog',       // 误报、漏报记录
  'boundaryCases',     // 边界案例记录
  'executedAt',        // 执行时间
  'operator',          // 执行人
]);

/** 新建一条硬件实测记录（未执行 → 全字段 null + 待实测，不虚构）。 */
export function createHardwareRecord(scenarioId) {
  return {
    scenarioId,
    status: '待实测',
    rawData: null,
    algorithmResult: null,
    humanReview: null,
    misjudgeLog: null,
    boundaryCases: null,
    executedAt: null,
    operator: null,
  };
}

/** 矩阵总览：verified 恒为 0——没有真机证据不得报告任何"已验证"。 */
export function hardwareMatrixStatus() {
  return {
    total: HARDWARE_SCENARIOS.length,
    verified: 0,
    pending: HARDWARE_SCENARIOS.map((s) => s.id),
    note: '无真实板卡与已知故障样本——全部场景待实测；模拟测试通过不代表硬件验证完成。',
  };
}
