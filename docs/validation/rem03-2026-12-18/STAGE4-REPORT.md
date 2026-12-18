# 阶段 4 完成报告 — REM-03 PX4 / ArduPilot 阈值校准（框架建立，未校准完成）

> 计划：《Pixhawk Tester v2.0.2 最终验收整改计划》第六节（阶段 4 · 4.1/4.2）
> 执行日期：2026-12-18 · 基线 HEAD：`e899c73`（阶段 3 收尾提交）
> 结论先行：**型号化阈值档案框架与首批真机基线数据已入库；4.2 八步校准中仅第 1/2 步部分、
> 第 8 步以 UNVERIFIED 形态完成——REM-03 保持开启，阈值仍全部 UNVERIFIED。**

## 一、本阶段产出

### 1. 计划建议的配置目录（版本化入库）

```
js-app/app/config/thresholds/
├── px4/architecture.json          ← PX4-BOARD-001（model=architecture，判据 R16-2026.11.21）
└── ardupilot/zp-mh743.json        ← ArduPilot 板（4.8.0(dev)，板型版本 85393408，判据 R17）
```

每份档案记录计划 4.1 全维度与第 172 行要求的七要素：

| 要素 | px4/architecture | ardupilot/zp-mh743 |
|---|---|---|
| 适用硬件型号 | architecture · 0x008 · ICM-45686×3/BMP388（磁 0/0） | zp-mh743 · 板型 85393408 · 2 路 IMU/2 路磁 |
| 固件版本 | PX4 uorb+nsh，**版本号 null（未读取存证，不猜）** | ArduPilot 4.8.0（dev）（固件自报） |
| 单位 | 六对统一阈值逐条带单位 | 同左 |
| 参考依据 reference | 逐条注明 spec/empirical/physics 出处与推导 | 同左 |
| 样本数量 sampleCount | 逐条 0 或 1（σ 类指标如实为 0） | 逐条 1（09:56 轮 67/77 帧实测） |
| 审核状态 reviewStatus | pending（未进入签署） | pending |
| 生效版本 effectiveVersion | **null（未生效）** | **null（未生效）** |

环境/供电维度（温度/湿度/输入电压/供电方式）**全部显式 null + 未记录说明**——本机无测量工具，
不编造数值；器件自报温度（气压 32.50 ℃ / IMU 34.1 ℃）仅作参考记录。

### 2. 校验模块 `app/core/threshold-profiles.js`（纯函数、零接线）

- `validateProfile()`：计划 4.1/4.2 结构与诚实性校验（七要素、样本数=实际轮次、null 必须带说明）；
- `runtimeThresholdMismatches()`：档案数值与运行时 `thresholdSpec()` **逐位一致性**检查，防配置漂移；
- **UNVERIFIED 机器锁**：`validationStatus` 只允许 UNVERIFIED；UNVERIFIED 下 `effectiveVersion`
  必须为 null——REM-02/REM-03 未关闭前，任何档案无法表述为「已验证/已生效」；
- **零接线**：判定链路（registry/ap-judge/sensors/judgment-engine/视图/主进程）不引用本模块，
  加载档案不改变任何判定结果。

### 3. 测试 `tools/test-threshold-profiles.mjs`（49 断言全过）

覆盖：档案枚举与 ID 唯一、结构校验、UNVERIFIED 锁、运行时逐位一致、
配置目录无 VERIFIED 字面量、样本诚实、零接线静态扫描。
反向突变验证（临时对象，不落盘）：改 VERIFIED / 改 effectiveVersion / 改阈值数值 / 改 sampleCount
→ **4 类突变全部被检出**。

## 二、4.2 校准八步状态（如实）

| # | 步骤 | 状态 | 说明 |
|---|---|---|---|
| 1 | 收集正常板卡数据 | **部分** | PX4 n=1 轮（10:53 H01 正式轮）+ AP n=1 轮（09:56）；单轮单环境 |
| 2 | 收集已知异常板卡数据 | **部分** | 天然样本：IMU EEPROM FAIL（三轮复现）、AP 磁力计恒定 FAIL、参数异常 FAIL/WARN；独立故障板 PX4-BOARD-002 待实物 |
| 3 | 不同环境条件重复 | **未执行** | 需温箱/湿度/受控电源（environmentRuns 为空并注明） |
| 4 | 统计正常/异常分布 | **未执行** | 样本量不足（n=1），不出分布、不标 VERIFIED |
| 5 | 识别误报漏报 | **未执行** | 依赖第 3/4 步与多板对照 |
| 6 | 确定各型号适用阈值 | **未执行** | 沿用 R14/R16/R17 规格值原样入库，未调整任何数值 |
| 7 | 技术负责人审核 | **未执行** | reviewStatus=pending，reviewedBy=null |
| 8 | 版本化保存阈值配置 | **已执行（UNVERIFIED 形态）** | 配置目录 + Git 版本化 + 校验锁；生效版本仍为 null |

## 三、纪律自查

- **未改任何阈值数值**：档案数值与 `thresholdSpec()` 运行时逐位一致（测试强制）；
- **未改 validationStatus**：全部 UNVERIFIED，与阶段 3 矩阵执行方式第 4 条一致；
- **未接线到判定**：零引用静态扫描通过，四态 + ERROR 语义未触碰；
- **未编造环境/供电数据**：缺失维度显式 null + 原因说明；
- 烧录代码与版本 2.0.1 零改动；FRAM 写入路径未执行。

## 四、独立测试与基线（阶段 4 留档）

`docs/validation/rem03-2026-12-18/stage4-baseline-2026-12-18.log`（HEAD `e899c73`）：

- `run-tests.mjs`：**套件 29/29 通过**（较阶段 3 基线 +1：threshold-profiles 新套件）
- `audit-static.mjs`：**静态审计 54/54 通过**
- `smoke-electron-ipc.mjs`：**PASS**（`smoke-2026-12-18-033613.*`）

## 五、结论与 REM-03 状态

- **REM-03 保持开启**：校准八步中第 3~7 步未执行（缺环境/多板/审核条件），
  阈值仍全部 UNVERIFIED——不得用经验值宣称硬件合格。
- 关闭 REM-03 的前置：完成 4.2 第 3~7 步（多环境重复 → 分布统计 → 误报漏报 →
  定阈值 → 负责人审核），且 REM-02 八场景先全部实测（最终放行规则：REM-02 与 REM-03
  未关闭前不得宣布产线验收通过）。
- 下一步：阶段 5（REM-05 传感器身份与 CAN 物理层证据边界）。
