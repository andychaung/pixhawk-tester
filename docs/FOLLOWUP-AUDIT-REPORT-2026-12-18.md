# 后续整改与深度审计报告（2026-12-18）

## 0. 审计对象与结论

- 仓库：`andychaung/pixhawk-tester`
- 分支：`feature/v2.0.2-firmware-security`
- 报告提交：本文件随当前分支提交入库
- 代码整改基线：`daa9e4ff01b668654021b2eb3a5069c45a3a0fcd`
- 最新文档提交（更新本报告前）：`805368b09f841129f663780d8701e254ba92fd34`

**结论：** 本轮源码复核发现并修复了若干会造成错误通过、错误失败或未经授权写入的缺陷；对应回归用例与静态审计检查已经补入仓库。由于当前提交没有 GitHub Actions workflow run / commit status，且本次会话未能在本地取得可执行的仓库工作副本，**当前版本的自动化测试尚未运行，不能宣称整改已通过测试或可直接用于产线放行**。

**2026-12-18 更新（REM-01 已关闭）：** 上述"测试尚未运行"状态已解除。已在提交
`d4747d33cca52aa2622e77740e6a5f4ef026dacf` 本地执行全部四项验证并完整留档于
`docs/validation/followup-2026-12-18/`（含 environment.txt 记录 SHA/日期/环境、
各命令完整输出与 EXITCODE）：

| 命令 | 结果 | 退出码 |
|---|---|---|
| `npm test`（run-tests：unit 12 + integration 14 + regression 1） | **27/27 套件通过** | 0 |
| `npm run test:hardware` | **通过**（矩阵诚实性，阈值 UNVERIFIED） | 0 |
| `node tools/smoke-electron-ipc.mjs` | **PASS** | 0 |
| `node tools/audit-static.mjs` | **54/54 通过** | 0 |

复跑中发现并修复了两处**测试代码**缺陷（被测源码零改动）：`test-data-quality.mjs`
误用不存在的 `Number.isInfinite`、`test-px4-detection.mjs` 未导入 `WARN`——两处均属
第 2 节所述新扩展测试在写入后从未运行的证据，修复见提交 `d4747d3`。
**REM-01 关闭；REM-02（硬件实测）仍未关闭。**

本轮没有新增固件烧录、固件升级或刷机能力，也没有修改既有烧录实现。

## 1. 本轮关闭的缺陷

| 编号 | 级别 | 文件 | 问题 | 整改 |
|---|---|---|---|---|
| FUP-01 | 高 | `registry.js`, `basic.js` | FRAM 写通路默认勾选，直接执行 `param save`，会持久化当前全部参数 | 改为默认关闭且 `required=false`；批量检测和单项复测均弹出明确确认；取消后不调用 `param save` |
| FUP-02 | 高 | `ap-tests.js` | ArduPilot 收到 `CAN_FRAME` 就判 CAN PASS，不能证明 CAN 控制器、收发器或物理总线正常 | 改为 WARN，明确仅证明 MAVLink 转发通道有帧；无帧为 SKIP |
| FUP-03 | 中 | `hardware.js` | eth0 已注册且 MAC 有效但 link DOWN，容易把接口注册误认为 PHY 已验证 | 改为 WARN，明确 PHY 物理收发未验证；ping 前置条件（无 IP/链路未就绪）改为 WARN，不直接判硬件 FAIL |
| FUP-04 | 高 | `sensors.js` | PX4 温度 `NaN` 被当成“未提供”，可能绕过温度判据 | 只有 null/undefined 才视为缺字段；已提供值必须是有限数且在范围内；解析层保留 Infinity 以便质量门拒绝 |
| FUP-05 | 高 | `ap-telemetry.js`, `ap-judge.js` | ArduPilot 温度采集把非有限值转为 null/0 或由统计函数静默过滤，可能出现错误 SKIP/PASS | 温度采集保留 NaN/Infinity；判定统计非法帧；非法值优先于无数据分支判 FAIL；真正未上报温度才 SKIP |
| FUP-06 | 高 | `ap-telemetry.js`, `ap-tests.js` | ArduPilot 电池可能只凭电流/剩余电量判 PASS，且没有限制电压数据新鲜度；非法电压被过滤 | 电池电压保留非法值；PASS 必须有 5 秒内有效电压证据；只有辅助字段为 SKIP，旧电压为 WARN，非有限电压为 FAIL |
| FUP-07 | 中 | `audit-static.mjs` | 原静态审计只检查 AP 参数写入命令，没有检查 PX4 FRAM 的 `param save` 授权链 | 加入默认关闭/非必需、持久化命令存在、批量与单项复测确认钩子、温度非有限值和 AP 电池新鲜度检查 |

## 2. 同步修改的测试与文档

### 自动化测试

- 新增 `js-app/tools/test-safety-guards.mjs`，纳入 integration 组。
- 扩展 `test-data-quality.mjs`：PX4 温度 NaN/Infinity 解析和判定。
- 扩展 `test-ardupilot.mjs`：ArduPilot 温度 NaN/Infinity、缺字段区分；电池仅辅助字段、过期电压、非法电压、总压单源场景。
- 扩展 `test-px4-detection.mjs`：以太网 ping 前置条件不满足时为 WARN。
- 扩展 `audit-static.mjs`：加入 FRAM 授权与温度/电池证据静态检查。

### 配置与文档

- `js-app/tools/run-tests.mjs`：新增安全门测试套件。
- `docs/SAFETY.md`：说明 FRAM 的真实持久化影响、显式授权条件、SD 卡临时文件写入与清理限制。
- `docs/DETECTION-MATRIX.md`：同步 FRAM、AP CAN、Ethernet、AP 电池的状态语义。
- `docs/TEST-PLAN.md`：补充安全门专项回归及温度、电池边界。
- `docs/TEST-RESULTS.md`：将 2026-12-17 历史结果与当前未执行状态分开，避免误把旧结果当成当前提交的测试证据。

## 3. 当前测试状态

**2026-12-18 实测（SHA `d4747d3`，日志 `docs/validation/followup-2026-12-18/`）：**

| 分组 | 套件数 | 实际结果 |
|---|---:|---|
| unit | 12 | 全部通过 |
| integration | 14 | 全部通过 |
| regression | 1 | 全部通过 |
| 合计 `npm test` | **27** | **27/27 通过，EXITCODE=0** |
| 硬件矩阵诚实性测试 | 1 | 通过，EXITCODE=0 |
| Electron IPC 冒烟 | — | PASS，EXITCODE=0 |
| 静态审计 | 54 | **54/54 通过，EXITCODE=0** |

口径说明：历史 `FINAL-AUDIT-REPORT.md` 的 27/27 与历史 `TEST-RESULTS.md` 的 26/26
差异源于计数口径（26 套件 + hardware 组 1 套 = 27）；本节为当前 SHA 的实测值，
以本节与留档日志为准。

环境与命令输出、退出码、执行环境与最终 SHA 均已保存在
`docs/validation/followup-2026-12-18/`（environment.txt / npm-test.log /
hardware.log / smoke.log / audit-static.log）。

## 4. 尚存问题与风险

| 编号 | 风险 | 遗留事项 | 关闭条件 |
|---|---|---|---|
| REM-01 | ~~阻断产线验收~~ **已关闭（2026-12-18）** | 当前代码测试未执行；历史 `FINAL-AUDIT-REPORT.md` 声称 27/27，而历史 `TEST-RESULTS.md` 表格写 26/26，存在结果口径不一致 | ✅ 已在 SHA `d4747d3` 执行全部自动化（27/27）、冒烟、静态审计（54/54），日志留档 `docs/validation/followup-2026-12-18/`，口径差异已在本报告第 3 节说明 |
| REM-02 | 阻断产线验收 | 无真实 Pixhawk 板卡、故障样本和治具实测；硬件矩阵 8 个场景仍待实测 | 正常板、已知异常板、缺失/断流、存储、接口和动态测试全部留存实测证据 |
| REM-03 | 高 | PX4/AP 阈值仍标记 `UNVERIFIED`；经验阈值不能当作芯片级或环境级已验证规格 | 按芯片型号、固件版本、温度/供电条件建立样本基线并审批阈值版本 |
| REM-04 | ~~中~~ **已关闭（2026-12-18）** | SD 卡检测会写临时文件；异常提前退出时可能残留 `.hwdiag_*` 文件 | ✅ `testSdCard` 改为 try/finally 统一清理（提交 `369d791`）：失败/异常必清理、清理失败 PASS→WARN 并记录残留、入口残留清扫只删 `.hwdiag_`+纯数字规则文件防误删；八场景异常注入测试 `test-sd-cleanup.mjs`（34 断言，提交 `2dae877`）；全量 28/28+冒烟+静态审计 54/54 绿，日志 `docs/validation/rem04-2026-12-18/` |
| REM-05 | 中 | ArduPilot 的 SYS_STATUS 传感器位不提供每个传感器的实例数/物理器件身份；CAN_FRAME 也不证明 CAN 控制器物理层 | 通过 AP 端专用诊断协议、板端脚本或外部治具补充独立证据；当前未证实的能力继续 WARN/SKIP |
| REM-06 | 中 | 部分高级动态项目是操作员引导/人工记录，不是全自动测量；UI 真实渲染未在 Electron 中逐项点验 | 完成 UI 手工验收，区分自动测量、半自动引导和人工记录，并保存操作证据 |
| REM-07 | 中 | FRAM 自检虽默认关闭且有二次确认，但执行时仍会保存当前全部参数 | 产线 SOP 必须明确授权人、参数状态确认、供电稳定和写后复核；如不允许任何持久化写入，应保持该项禁用 |

## 5. 功能边界核对

- 本轮新增功能仅为检测安全门、状态语义、数据质量判定和回归覆盖。
- 没有新增固件烧录、升级、刷机流程。
- 没有把 MAVLink CAN 帧观察升级为硬件 PASS。
- 没有把未接网线/无 IP 的网络前置条件直接判为 PHY 硬件 FAIL。
- 没有把未经真机验证的阈值标记为 VERIFIED。

## 6. 最终审计意见

当前分支已提交上述代码和测试整改，但由于 REM-01 与 REM-02 未关闭，结论为：

**代码整改：已提交，并已在 SHA `d4747d3` 通过全部自动化复跑确认（27/27 + 冒烟 + 静态审计 54/54，日志留档）。**  
**硬件检测能力：未完成真机验证（REM-02），不可据此宣告产线验收通过。**  
**遗留问题：REM-01、REM-04 已关闭；REM-02/03/05/06/07 仍在。**

后续只有在完成真实硬件验证（REM-02，进而按芯片/环境条件校准阈值 REM-03）后，
才能把本报告状态更新为最终验收通过。
