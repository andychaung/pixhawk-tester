# PX4 交付前问题与验证清单

本清单对应 `feature/v2.0.2-firmware-security` 分支的 2026-12-18 软件回归结果。自动化代码门禁已通过；下列条目是尚未完成的真实硬件/工位/视觉验收，不代表自动化测试仍有失败。

| ID | 优先级 | 未完成事项 | 当前状态 | 关闭条件 |
|---|---|---|---|---|
| HW-001 | Release Blocker | 真实飞控串口连接、设备识别、断开/重连 | NOT VERIFIED | 在目标 PX4/AP 板卡上完成完整连接生命周期并留存日志 |
| HW-002 | Release Blocker | IMU/MAG/BARO/GPS/电池阈值实测校准 | NOT VERIFIED | 使用可追溯参考仪器、按型号/固件/Profile 建立并批准阈值 |
| HW-003 | Release Blocker | Ethernet Link/IP/Ping、CAN、GPS、电池、PWM/UART/RC 外设工位 | NOT VERIFIED | 对应外设、线缆、对端与治具齐备后逐项执行 |
| HW-004 | Release Blocker | SD/FRAM/EEPROM 实物读通路、断电保持及介质故障路径 | NOT VERIFIED | 使用批准样板与安全恢复方案完成只读和受控写入验证；FRAM 持久化写默认仍关闭 |
| HW-005 | Release Blocker | 六面姿态、旋转、振动、温升、EMI、电源瞬态 | NOT VERIFIED | 受控治具、校准证书和安全限值齐备后执行 |
| UI-001 | Release Blocker | 1280×720、1366×768、Windows 缩放、键盘和屏幕阅读器实机验收 | NOT VERIFIED | 在目标 Windows 设备上完成截图/录屏、键盘路径和可访问性检查 |
| FW-001 | Release Blocker | 真实 DFU/串口 Bootloader/ST-LINK 设备探测与既有烧录流程回归 | NOT VERIFIED | 在隔离工位、使用批准固件和恢复流程完成验证；本轮未执行烧录 |
| RUN-001 | Release Blocker | 真实硬件任务运行中取消、断流恢复和长时间稳定性 | NOT VERIFIED | 通过受控工装完成运行中取消、恢复及持续运行测试 |

## 自动化问题状态

- 最新成功验证的代码基线：`a11efca0a2e981d67861efa578ebee0eb6a283c1`。
- 自动化测试套件：36/36 通过。
- 静态审计：63/63 通过。
- P0 回归：19/19 通过。
- UI 静态检查：112/112 通过。
- Electron 无硬件双轮启动/IPC 冒烟：PASS。
- Windows portable 构建与制品上传：PASS。

## 交付限制

- 不能把 WARN、SKIP、未执行或未知状态折算成 PASS。
- 人工复核/豁免只追加审计记录，不修改原始检测结论；不要求在专家技能中加入泛化的人工签字/签名。
- 不新增固件烧录/升级能力；既有固件页面的真实硬件路径仍需隔离工位验证。
- SD/FRAM 读取默认策略保持不变；FRAM 持久化写默认关闭。
- 在上述 Release Blocker 关闭前，项目保持 `SOFTWARE_DELIVERY / INTERNAL_TEST`，不得标记为产线放行或 RELEASED。
