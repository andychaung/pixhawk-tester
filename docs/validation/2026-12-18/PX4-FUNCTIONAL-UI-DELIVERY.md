# PX4 功能与界面优化交付记录

日期：2026-12-18  
分支：`feature/v2.0.2-firmware-security`  
本轮验证代码提交：`a11efca0a2e981d67861efa578ebee0eb6a283c1`  
后续文档归档提交：`320cf89c82914d27ca691a41f5dab029c8e13e56`、`04601af631cccecbea7a4d5de0e47528c47a1e9f`

## 1. 交付内容

### 功能与安全边界
- 传感器数据质量增加默认新鲜度要求；缺少样本时间戳时不再默认判为有效。
- 以太网驱动/MAC 可读与 PHY 物理链路分开；MAC 有效但 Link DOWN 时标记 WARN，不能冒充 PHY PASS。
- ArduPilot health 位图全 0、开机自检文本缺失、参数列表不完整等证据不足场景标记为未验证/WARN，不推断为 PASS 或硬件 FAIL。
- FRAM 写前快照无输出时不执行持久化写入；保留默认关闭和授权门。
- SD 命令/链路异常不能被误归因为介质硬件故障；清理状态不明时明确留痕。
- 报告分别保留人工复核/豁免审计与旧版操作员确认记录；人工豁免不改变原始 PASS/FAIL。
- 修正测试夹具：独立 listener 快照使用递增样本时间戳，避免把静态测试数据误判为真实数据冻结。

### 界面优化
- 首页设备总览：连接状态、端口/SYS-COMP、固件、板型、Profile、判据版本和准备提示。
- 检测清单：必需/可选标识、前置条件提示、明确的分组全选/清空和展开/收起按钮。
- 结果筛选：全部、PASS、FAIL、WARN、ERROR、SKIP、未执行；未执行项目不被隐藏。
- 报告页：设备/Profile/判据摘要、跳过状态、人工复核审计、JSON/HTML 导出入口。
- 模态框焦点进入、Tab 焦点约束、关闭后焦点恢复；设备/总体状态辅助播报。
- 深色/浅色主题和窄屏布局补齐。
- ST-LINK/CubeProgrammer 探测延迟至操作员进入固件页后，避免基础检测启动时触发烧录工具探测。

## 2. 自动化验收结果

验证平台：GitHub Actions `windows-latest`，Node.js 22，Electron 45.2.3。

| 检查项 | 结果 |
|---|---:|
| Unit / Integration / Regression 测试套件 | **36/36 通过，0 失败** |
| P0 回归断言 | **19/19 通过** |
| UI 静态断言 | **112/112 通过** |
| 静态安全/架构审计 | **63/63 通过** |
| 报告证据专项 | **138/138 通过** |
| Electron 无硬件启动/IPC 冒烟 | **两轮均 PASS** |
| Windows portable build | **成功** |
| Windows portable artifact 上传 | **成功** |
| Electron smoke evidence 上传 | **成功** |

Electron 冒烟覆盖：
- 31 项 preload API 完整；
- 基础/高级/报告/固件四个主视图全部挂载；
- 高级动态测试卡片 13 张；
- 首页设备总览、报告 JSON/HTML 导出及人工复核入口存在；
- app:info、幂等取消桥接、事件订阅/退订正常；
- 两轮启动后 Electron 进程均正常退出。
- 冒烟过程未连接飞控、未执行固件烧录，也未执行真实硬件测试。

## 3. Windows 交付制品

验证工作流：  
https://github.com/andychaung/pixhawk-tester/actions/runs/50248679068

- Portable 应用 artifact：`PIXhawkTesterJS-windows-portable-a11efca0a2e981d67861efa578ebee0eb6a283c1`
- Artifact 大小：226,738,893 bytes（约 216 MiB）
- Artifact ID：`17205390895`
- 保留期：14 天，到期时间 2027-01-01 UTC
- Electron 冒烟证据 artifact ID：`17203844539`，约 75 KB，保留 30 天

请在上面的 GitHub Actions 工作流页面的 Artifacts 区域下载 portable 应用和冒烟证据。Artifact 需要有仓库访问权限的 GitHub 账户。

## 4. 未完成的真实环境验收

本轮没有真实飞控/工装，因此以下事项仍为 NOT VERIFIED：
- 真实串口连接、断开、重连与长时间运行；
- 实际 USB/DFU/ST-LINK 设备探测和真实烧录路径；
- SD/FRAM/EEPROM 实物读写、断电保持及介质故障注入；
- GPS、电池、Ethernet 对端、CAN、PWM/UART/RC 等外设工位；
- 六面姿态、旋转、振动、温升、EMI 和电源瞬态测试；
- 不同显示分辨率、Windows 缩放、实际键盘与屏幕阅读器验收；
- 真实硬件任务运行中取消与恢复；
- 经验阈值的实测校准和正式放行标准批准。

## 5. 交付判定

**软件源码、自动化测试、静态审计、Electron 无硬件回归和 Windows portable 构建：本轮通过。**

**硬件验收与产线放行：未通过/未执行，项目状态仍为 SOFTWARE_DELIVERY / INTERNAL_TEST，不得标记为 RELEASED。**

本轮未新增密钥要求、未增加固件烧录/升级能力、未开启 FRAM 默认持久化写入，也未将人工复核/豁免变成覆盖原始判定的签字机制。
