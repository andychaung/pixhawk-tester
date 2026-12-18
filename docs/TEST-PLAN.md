# 测试计划（TEST-PLAN）

> 统一入口：`js-app/tools/run-tests.mjs`（计划 14.5）。分组、命令与退出码以本文件为准；
> 与代码同步维护（16.2-6）。

## 分组与命令

| 分组 | 命令 | 套件（当前） | 覆盖 |
|------|------|--------------|------|
| unit | `npm run test:unit` | 自动发现 | 核心算法正常/异常/边界：data-quality、judgment-engine、device-inventory、px4/ap/dynamic detection、report-evidence、registry-scheduling、instances、rate-models、mavlink-defs、firmware-plan、v201-profiles、v202-firmware-security |
| integration | `npm run test:integration` | 自动发现 | 链路级：readiness、ardupilot、registry-scheduling（执行→判定链）、report-evidence（报告链）、ui-stage9、test-safety-guards、v203-*（Electron IPC/任务管理/既有烧录中断恢复回归；本次不改烧录功能） |
| regression | `npm run test:regression` | 自动发现 | **P0 七条专用回归**（test-regression.mjs，19 断言） |
| hardware | `npm run test:hardware` | 自动发现 | 硬件矩阵诚实性（8 场景齐全、阈值全 UNVERIFIED、verified=0）；**不连真机** |
| （冒烟） | `node tools/smoke-electron-ipc.mjs` | — | Electron 启动冒烟，单独执行不入组 |

`npm test` 自动发现 `test-*.mjs` 并按规则分组执行 unit + integration + regression（**默认不含 hardware 组且不连接任何硬件**，14.6-5）。套件数量以运行时 `--list` 输出为准，不在文档中写死，避免新增/移动测试后文档与实际入口漂移。任一套件失败 → 汇总后**非零退出**（14.6-3）；输出明确通过/失败数量（14.6-4）。

## 默认产线测试基准（强制继承主分支）

唯一基准：主分支 `master`，基准提交 `8e9f567205776c27e6722cd6e799127db6d9e16b`。PX4 默认项目固定为 18 项，顺序固定为：启动日志；陀螺仪 #1–#3；加速度计 #1–#3；磁力计 #1；气压计 #1–#2；FRAM 读通路、参数区可读性、FRAM 写通路自检、BASE EEPROM、IMU EEPROM、SD 卡；IO 协处理器、以太网 PHY。对应机器清单在 `app/core/default-test-baseline.js`，由 `test-default-baseline.mjs` 锁定。

默认不选：磁力计 #2/#3、GPS #1/#2、电池、以太网 ping、CAN 环回。它们仍可手动选择，不得混入默认检测集合。无论是否识别到传感器、是否命中 Profile，计划都保留主分支规定的基础槽位；Profile 中额外磁力计 #2/#3 仍可显示但默认不选，缺失的基准槽位必须显式出结果，不能因拓扑计数为 0 而从计划中消失。

所有默认项目均为必需项。FAIL 阻断整板通过；WARN 保留为告警、不能显示全绿；必需项 SKIP、ERROR 或未执行均为 INCOMPLETE，不得宣称通过。可选项 SKIP 不阻断默认结论。FRAM 写通路虽然属于默认项目，但写入动作仍受独立操作员确认门保护；默认勾选不等于自动授权写入。

ArduPilot/Generic 保留各自可用的数据采集路径，不调用 PX4 NSH 项目；其测试项目必须与 PX4 基准在适用性和证据等级上明确区分，不得把不同采集路径的同名结果混为同一硬件结论。

## P0 专用回归清单（14.4，test-regression.mjs）

1. 预期 3 陀螺只发布 2 → 缺失项照常生成 + inventory 报缺（P0-01）
2. 实例 #0/#2 → 真实编号不重排，标签 IMU #3（P0-02）
3. 磁完整 360°（首尾≈1°）→ PASS（P0-03）
4. 磁只转 90° → 不得 PASS，点名未转满（P0-03）
5. 六面某面 WARN → 整体不升级 FAIL（P0-04）
6. 陀螺噪声 + 板静 → 不被运动门控 SKIP（P0-05）
7. 单向 CAN → FAIL；双向收发才 PASS（P0-06）

## 安全门专项回归

`test-safety-guards.mjs` 纳入 integration 组，离线锁定以下边界：

1. FRAM `storage:write` 是主分支默认检测项目；但执行前必须经操作员确认，取消后不得执行 `param save`；
2. ArduPilot 仅收到 MAVLink `CAN_FRAME` 时为 WARN，无帧为 SKIP，不得判控制器硬件 PASS；
3. 默认 PHY 项与 master 一致：MAC 有效但链路 DOWN、且本轮未勾选可选 ping 时为 PASS（只证明驱动注册/MAC，不宣称物理收发通过）；明确勾选 ping 后链路 DOWN 为 WARN。可选 ping 自身前置条件未满足时保留 WARN；
4. PX4 与 ArduPilot 温度 NaN/Infinity 必须 FAIL，真正未上报温度才 SKIP；
5. ArduPilot 电池必须具备 5 秒内有效电压证据，旧帧 WARN、只有电流/剩余电量 SKIP。

## 测试类型要求（14.3）

- 单元：正常、异常、边界（阈值临界值、缺数据、NaN/Infinity、状态转换）——
  分布于各 unit 套件；边界用例集中在 data-quality/judgment-engine/detection 套件。
- 集成：数据采集→检测执行→判定→报告完整链路（registry-scheduling + report-evidence）。
- 回归：旧功能不因整改退化（v201/v202/v203 系列 + ardupilot/rate-models）。
- 硬件实测：见 `docs/engineering-refactor/HARDWARE-TEST-MATRIX.md`（8 场景，全部待实测）。

## 退出与报告约定

- 每套件：末行打印 `通过 N / 失败 M`；断言失败打印 `✗ 说明`；`process.exit(fail?1:0)`。
- run-tests：逐套件 `✔/✘` + 分组小计 + 总汇总 + 失败清单。
- 全部套件离线构造数据，不连接真实硬件、不写入板上数据；测试失败不得被吞掉
  （stderr 不重定向丢弃 ✗ 行）。

## 缺口与后续

- 硬件组目前仅矩阵诚实性套件；真机脚本待阶段 11 场景执行时以 `test-hardware-*.mjs`
  落地（记录 15.2 五类证据）。
- UI 渲染为静态接线断言（Node 无 DOM）；真实渲染效果标「待实测」。
