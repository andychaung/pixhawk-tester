# Pixhawk Tester — PX4/Pixhawk 工厂检测烧录工具

> 工程化改造后文档 · 对应软件版本 **2.0.1** · 文档状态与代码同步维护（计划 16.2-6）

## 项目用途

面向 PX4/Pixhawk 系列飞控的产线检测与固件烧录一体工具（Electron 桌面应用）：
自动识别板卡与固件平台（PX4 / ArduPilot），执行基础、深度、高级动态三级检测，
输出结构化检测报告（JSON + HTML）与可追溯证据；并提供固件烧录能力
（烧录功能按用户裁决保持既有实现与 PASS/FAIL 判据，不在检测整改范围内改动）。

## 安装与运行

```bash
cd js-app
npm install
npm start          # 启动应用（等价 electron .）
npm run dev        # 开发模式
npm run build      # 打包构建
npm run dist       # NSIS 安装包（x64）
```

## 测试（计划 14.5 统一入口）

```bash
npm test                # unit + integration + regression（默认不碰硬件）
npm run test:unit       # 纯算法/阈值/状态转换
npm run test:integration # 链路级：执行→判定→报告、Readiness、Electron IPC
npm run test:regression # P0 缺陷专用回归（七条）
npm run test:hardware   # 硬件矩阵诚实性校验（离线；真机场景全部「待实测」）
node tools/smoke-electron-ipc.mjs   # Electron 启动冒烟（单独执行）
```

## 检测能力（三级体系）

| 级别 | 内容 | 代表检测项 |
|------|------|-----------|
| 基础检测 basic | 识别/启动/接口可访问性 | 启动日志、FRAM/SD 可读、ping/phy/IO、AP 链路与传感器位 |
| 深度检测 deep | 传感器统计、参数与存储读写、通信质量 | 陀螺/加计/磁/气压噪声与零偏、FRAM 写通路、AP 参数系统、CAN 环回 |
| 高级动态 dynamic | 整机动态操作 | 六面加速度、陀螺旋转、磁 360°、重启稳定性、电源、PWM/串口/RC/以太网/蜂鸣器 |

- 三级**独立呈现、互不代表**（基础 PASS ≠ 深度 PASS）；未执行高级不得宣称全项目完成。
- 五态语义：PASS / WARN / FAIL / SKIP（不适用/缺数据待复测）/ ERROR（程序执行错误，绝不映射 PASS）。
- 逐项含 reasonCode/reasonText、6.4 阈值结构（含单位与验证状态）、原始数据与质量证据。
- 检测项清单的机器可读真源：`js-app/app/core/registry.js`（PX4/AP 注册）与
  `dynamic.js DYNAMIC_TESTS`（高级动态），对应文档 `docs/DETECTION-MATRIX.md`。

## 关键文档索引

| 文档 | 内容 |
|------|------|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 系统架构、模块职责与数据流 |
| [docs/DETECTION-MATRIX.md](docs/DETECTION-MATRIX.md) | 检测项目、平台、硬件要求与判定条件 |
| [docs/HARDWARE-PROFILES.md](docs/HARDWARE-PROFILES.md) | 支持板型与预期硬件清单 |
| [docs/THRESHOLDS.md](docs/THRESHOLDS.md) | 阈值、来源、适用范围与验证状态 |
| [docs/TEST-PLAN.md](docs/TEST-PLAN.md) | 单元/集成/回归/硬件实测计划 |
| [docs/SAFETY.md](docs/SAFETY.md) | 持久化写入、接口输出与人工操作安全要求 |
| [docs/RELEASE-CHECKLIST.md](docs/RELEASE-CHECKLIST.md) | 发布前验收清单 |
| [docs/CHANGELOG.md](docs/CHANGELOG.md) | 代码与检测规则变更记录 |
| [docs/engineering-refactor/HARDWARE-TEST-MATRIX.md](docs/engineering-refactor/HARDWARE-TEST-MATRIX.md) | 硬件实测 8 场景矩阵（全部待实测） |

## 边界声明

- **无真机验证证据**：所有阈值 `validationStatus = UNVERIFIED`，硬件场景一律「待实测」；
  模拟测试通过 ≠ 真实硬件故障检出率（计划 15 警示）。
- 烧录侧 NRST/Boot/供电操作、烧录参数与 PASS/FAIL 判据保持原状（用户裁决）。
- 检测数据质量门控的 age 语义、Profile 缺失抓取等行为在真机上的表现标「待实测」。
