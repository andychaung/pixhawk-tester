# PX4-BOARD-001 板卡与环境基线

| 字段 | 值 | 来源 |
|---|---|---|
| 板卡标识 | PX4-BOARD-001（本机在架真机） | 阶段3编号 |
| 通信接口 | USB 3185:0035 · 57600（Web Serial） | 应用连接状态 |
| board.model | `architecture` | 导出报告 board 字段（板型 Profile 未配置，如实为 architecture） |
| board.hwVersion | `0x008` | 导出报告 board 字段 |
| board.identity | `null`（missingFields 之一，不虚构） | 导出报告 |
| 固件类型 | PX4（HEARTBEAT autopilot=12） | firmwareEnv.evidence |
| 固件协议 | uorb+nsh | firmwareEnv |
| 传感器拓扑 | 陀螺/加计 2 路，气压 1（09:58 轮，uorb top 实际发布实例）；**10:53 正式轮为 3 路 + 气压 1**（新一次启动全在位） | 运行日志 09:58:54 / 10:53:10 |
| 软件版本 | JS 2.0.1 / Electron 45.2.3 / 应用 2.0.1 | 运行日志 09:56:12 |
| 判据戳 | R16-2026.11.21（judgeStamp / ruleStamp） | 导出报告 |
| Git SHA | `f46d014`（阶段3执行时 HEAD） | git rev-parse |
| 供电电压 / 环境温度 | **未记录**（本机无万用表/温度计操作能力） | — |
| 测试人员 | AI Agent（Computer Use 操作）；人工复核待签署 | — |
| 执行日期 | 2026-12-18 | — |

## 本板天然状态（阶段3取证所用，非受控注入）

- **气压 #1（BMP388）实例 0 缺失**：uorb top 无实例 0 → 检测判 FAIL（baro:0）
- **磁力计 0/0 未识别**：本板未识别到磁力计
- **IMU 板 EEPROM 读取失败**：mtd readtest -i 2 → got 0/7680 bytes → FAIL（storage:imu）
- **启动日志 1 条白名单外报错**：`icm45686: no instance started (no device on bus?)` → FAIL（boot:dmesg）
- **SD 卡状态随时间变化**：09:58 轮在位（读写 PASS 28.8 GiB），10:14 轮缺失（df 无卡 SKIP）——
  同板两种介质状态均有真实证据
- **以太网**：驱动已注册、MAC 有效（b2:b3…），无网线 → WARN（不误判 PHY FAIL）

## 轮间差异（如实记录，2026-12-18）

板卡于 10:52 复插后为**新一次启动**，10:53:10 正式轮与上午各轮存在真实波动：

| 项目 | 09:58 / 10:17 轮 | 10:53 正式轮 |
|---|---|---|
| 启动日志 (dmesg) | FAIL（icm45686 白名单外报错） | **PASS**（该次启动无此报错） |
| 陀螺/加计在位 | 2 路 | **3 路**（ICM-45686 全在位） |
| 气压 #1 | FAIL（实例 0 缺失） | **PASS**（23 Hz 在位） |
| IMU 板 EEPROM | FAIL（got 0/7680） | FAIL（分区不完整 缺 caldata/mft_rev/id）——**复现** |
| 磁力计 | 0/0 未识别 | 0/0 未识别——**恒缺失** |
| SD 卡 | 09:58 在位 PASS / 10:14 缺失 SKIP | 在位 PASS（28.8 GiB） |
| 以太网 PHY | WARN（无网线） | WARN（无网线）——**复现** |

结论：启动日志/气压/IMU 路数随启动轮次波动，EEPROM 故障与磁力计缺失为稳定复现的天然样本。
各轮差异已逐条进入 `test-results.csv`，不合并、不取平均。

## 待补字段（关闭 REM-02 前必须回填）

- 供电电压、环境温度（H07 需要）
- 人工复核签署（humanReview）
- ver all 完整输出存证
