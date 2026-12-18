# 软件可观测能力边界清单（REM-05 · 计划 5.1/5.2）

> 建立日期：2026-12-18 · 依据：FOLLOWUP 审计 REM-05 + 最终验收整改计划第七节
> 原则：**软件报告状态与物理证据严格分层；未证实能力保留 WARN/SKIP，不升 PASS。**

## 一、传感器身份（计划 5.1）

| 可观测信号 | 来源 | 能证明 | 不能证明 | 补充独立证据所需 |
|---|---|---|---|---|
| `SYS_STATUS.onboard_control_sensors_present/enabled/health` 位 | MAVLink（固件自报） | 固件认为某类传感器在位/启用/健康 | **物理器件身份、实例数、是否换件错装**——协议不提供实例数 | 板端脚本（AP 侧诊断）、外部治具 |
| `INS_GYR_ID / INS_ACC_ID / INS_MAG_ID` 参数 | MAVLink 参数区（驱动注册 dev id） | 固件侧器件身份线索，可辅助核对换件/错装 | **参数在册 ≠ 物理在位**——参数可被改写、可与实际硬件不符 | 板端脚本读总线枚举、治具断开/接入对照 |
| 数据流（RAW_IMU / SCALED_IMU / SCALED_PRESSURE 等） | MAVLink 帧 | 该路数据源在持续产出、未冻结/未断流 | 数据源存在 ≠ 物理传感器身份已证明（计划 3.2 禁止事项） | 治具受控断开该路，验证检测能发现缺失 |
| PX4 `uorb top` 实例表 / `dmesg` 驱动注册行 | NSH shell | 固件内驱动与发布实例的在位情况 | 驱动注册 ≠ 器件电气正常（dmesg 行只能证明器件在，不证明它在发布） | 受控断开 IMU（治具）对照 |

**已落地的判定语义（测试锁定 `tools/test-evidence-boundary.mjs`）：**

- `testApSensorBits` 结论 detail 固定携带：「以上为固件自报的软件报告状态，非物理器件身份；
  ArduPilot 协议不提供实例数，物理在位需板端脚本或外部治具确认」；
- 未收到 SYS_STATUS → **SKIP**（"无法做器件自证，不是器件故障"）；
- `detectApTopology` 注明「不上报传感器实例数，路数按 1 显示」，无 SYS_STATUS 时
  `confirmed=false` 不冒充已确认；
- `testApKeyParams` PASS 结论携带：「INS_*_ID 为固件侧器件身份线索……参数在册≠物理在位证明」。

## 二、CAN 分层（计划 5.2）

| 层次 | 检测内容 | 本工具当前证据 | 结论语义 |
|---|---|---|---|
| **L1** | MAVLink CAN 消息观察 | AP 路线收到 `CAN_FRAME` | **WARN**：只证明转发通道有数据；无帧 → SKIP。文案显式标注「证据分层 L1」，L2/L3 均未验证（`ap-tests.js testApCan`） |
| **L2** | CAN 控制器与驱动状态 | PX4 路线 `uavcan status` 双端口帧增量方向矩阵 | 双向矩阵全覆盖 → PASS，但 detail 标注「L2 控制器收发与跳线段通路已证」；单向/无接收 → **FAIL**（P0-06，`can.js verdictCan`） |
| **L3** | 收发器与物理总线状态 | **无**（本机无示波器/逻辑分析仪/治具） | L2 PASS 文案固定标注「L3 总线电平/终端电阻/长线质量需外部治具（示波器等）确认」 |

**禁止事项复核（计划 3.2）：** CAN 帧收到 ≠ 物理层正常——已由 `test-safety-guards.mjs`
（有帧 WARN / 无帧 SKIP + 「未验证控制器收发」文案）与 `test-evidence-boundary.mjs`（L1/L2/L3 术语）双重锁定；
静态断言 `app/core` 下无「物理层正常」越界表述。

## 三、其他接口的同类边界（已有，复核在册）

| 接口 | 现有边界文案 | 位置 |
|---|---|---|
| Ethernet | 「本项只能证明接口已注册，未验证 PHY 物理收发，需连接网线并执行 ping/链路测试后确认」 | `hardware.js testEthernetPhy`（WARN，不误判 FAIL） |
| CAN（AP） | 「不能判 CAN 硬件通过」+ L1 分层 | `ap-tests.js testApCan` |
| CAN（PX4） | 方向矩阵 + L3 治具提示 | `can.js verdictCan` |

## 四、REM-05 未闭合项（需硬件/治具，如实标注）

1. AP 端专用诊断协议/板端脚本补充传感器物理身份——**待 AP 侧脚本能力接入**；
2. L3 CAN 物理层测量——**待示波器/逻辑分析仪/治具**；
3. 受控断开传感器的身份检出对照——**待治具**（与 REM-02 H03 受控注入同源）。

以上未完成前，REM-05 保持开启；本清单与测试仅保证**边界表述诚实**，不代表物理证据已补齐。
