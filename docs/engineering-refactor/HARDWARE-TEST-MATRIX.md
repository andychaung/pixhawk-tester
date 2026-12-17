# 硬件实测测试矩阵（工程化改造计划 阶段 11 / 计划 15）

> **状态：全部待实测（2026-12-17 建立）**
>
> ⚠️ 边界声明（计划 15 原文）：模拟测试只能证明程序在给定输入下按预期工作，不能证明真实
> 硬件的故障检出率。没有真实板卡和已知故障样本时，不能把阈值标记为已经完成硬件验证。
> 本项目当前**无真机验证证据**，矩阵 8 个场景一律「待实测」，全部阈值 `validationStatus`
> 恒为 `UNVERIFIED`——由 `tools/test-hardware-matrix.mjs`（hardware 组）强制校验。

## 15.1 测试矩阵（8 场景）

| # | 场景 | 注入方法 | 验证内容 | 记录要求 | 状态 |
|---|------|----------|----------|----------|------|
| 1 | 正常板 | 无（基线） | 全部预期设备能够识别，基本指标稳定 | 四类记录 | **待实测** |
| 2 | 传感器缺失 | 断开/屏蔽一路 IMU（或临时改动 Profile 制造预期差异） | 预期设备缺失能够被发现（P0-01） | 四类记录 | **待实测** |
| 3 | 传感器断流 | 停止一路传感器数据发布（拔供电/停驱动） | 新鲜度和断流检测有效，不误判为该路硬件故障（计划 7.5） | 四类记录 | **待实测** |
| 4 | 传感器冻结 | 驱动侧冻结或回放完全恒定的数据 | 数据重复、静态冻结能够被识别 | 四类记录 | **待实测** |
| 5 | 数据异常 | 注入 NaN、Infinity、极端值样本 | 异常值处理正确，不产生荒谬结论 | 四类记录 | **待实测** |
| 6 | 多实例错配 | 互换两路 IMU 的接线/ID | 设备身份与检测项目匹配，不错误归并/重排（P0-02） | 四类记录 | **待实测** |
| 7 | 接口断开 | 拔网线 / 断 CAN 跳线 / 断 USB | 物理链路异常不会被错误 PASS（P0-06） | 四类记录 | **待实测** |
| 8 | 存储异常 | 写保护 / 坏块 / 拔 SD | 读写失败、恢复失败能够被识别 | 四类记录 | **待实测** |

场景数据的机器可读定义：`app/core/hardware-matrix.js`（`HARDWARE_SCENARIOS`），执行状态汇总：
`hardwareMatrixStatus()`（`verified` 恒为 0，除非有真机证据驱动改写）。

## 15.2 每个测试项必须记录的字段

模板：`createHardwareRecord(scenarioId)` → 全字段 `null` + `status:'待实测'`（未执行不虚构）。

| 字段 | 内容 |
|------|------|
| `rawData` | 原始数据 |
| `algorithmResult` | 算法判定结果 |
| `humanReview` | 人工复核结论 |
| `misjudgeLog` | 误报、漏报记录 |
| `boundaryCases` | 边界案例记录 |
| `executedAt` / `operator` | 执行时间 / 执行人 |

原始测量与判定结论分别存入 `evidence-store.js` 双仓（raw / verdicts，SHA-256 可追溯），
报告经 `report-builder.js` 落 JSON + HTML。

## 阈值验证状态（当前）

| 阈值组 | 来源 | 验证状态 |
|--------|------|----------|
| AP 阈值对（`THRESHOLD_PAIRS` 六对，含静止门） | spec / empirical / protocol（逐条见 `ap-thresholds.js`） | **UNVERIFIED** |
| 质量门控策略（VEC/BARO/GPS/BATT，`sensors.js`） | EMPIRICAL | **UNVERIFIED** |
| 磁 360° 覆盖门限（300°/90°，`dynamic.js`） | EMPIRICAL | **UNVERIFIED** |
| 六面加速度容差（`dynamic.js`） | EMPIRICAL | **UNVERIFIED** |

任何一条要改 `VERIFIED`，必须附：真机场景记录（15.2 全字段）+ 判据变更原因 + Git commit。

## 执行方式（真机就绪后）

1. 在应用中连接目标板，按矩阵逐场景执行（场景 2/3/4/6/7/8 需要人工注入故障）；
2. 每场景用 `createHardwareRecord` 建记录，回填五类证据并附原始数据（evidence-store 双仓）；
3. 记录误报/漏报与边界案例，人工复核后由负责人签署 `operator`；
4. 全部场景有记录且复核通过，才允许逐条更新阈值 `validationStatus` 与本矩阵状态；
5. 运行 `node tools/run-tests.mjs --group hardware` 校验矩阵与验证状态诚实性。

## 关联

- 计划原文：`docs/engineering-refactor/工程化改造计划V1.0.html` 第十五节
- 硬件组套件：`js-app/tools/test-hardware-matrix.mjs`
- 矩阵模块：`js-app/app/core/hardware-matrix.js`
