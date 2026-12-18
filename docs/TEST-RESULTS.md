# 自动化测试报告（TEST-RESULTS）

> 执行日期：2026-12-17 · 对应代码状态：工程化改造阶段 0–13 冻结提交（见 `git log -1`）
> 命令与分组定义见 `docs/TEST-PLAN.md`；本报告随冻结提交入库。

## 结果汇总

| 命令 | 范围 | 结果 |
|------|------|------|
| `npm test`（= `node tools/run-tests.mjs`） | unit 12 + integration 13 + regression 1 | **26/26 套件通过，失败 0，exit 0** |
| `npm run test:hardware` | 硬件矩阵诚实性（不连真机） | **1/1 通过，exit 0** |
| `node tools/smoke-electron-ipc.mjs` | Electron 启动冒烟 | **PASS**（日志 `docs/validation/stage2b/electron-ipc/smoke-2026-12-17-*.log`） |
| `node tools/audit-static.mjs` | 终审 18.1 静态审计九项 | **46/46 通过** |

## 分组明细（run-tests 汇总口径）

- **unit（12）**：ap-detection、data-quality、device-inventory、dynamic-detection、firmware-plan、
  instances、judgment-engine、mavlink-defs、px4-detection、rate-models、v201-profiles、v202-firmware-security
- **integration（13）**：ardupilot、readiness、registry-scheduling、report-evidence、ui-stage9、
  v203-p203/p204/p205/p206、v203-stage2a/stage2c2/stage2c3/stage2c4
- **regression（1）**：**P0 七条专用回归**（19 断言：P0-01 缺失发现、P0-02 编号不重排、
  P0-03 满周 PASS/90° 不冒充、P0-04 WARN 不升级、P0-05 噪声不被门控跳过、P0-06 单向 FAIL）
- **hardware（1）**：8 场景矩阵齐全、记录模板、verified=0、全部阈值 UNVERIFIED

## 覆盖说明（计划 14.3）

- 正常/异常/边界：质量门六态、NaN/Infinity、阈值临界、状态转换、超时/取消/复测均在各套件内；
- 故障注入：数据断流/冻结/缺失/单向 CAN/未安装等以离线构造数据注入（非真机注入）；
- 报告与证据：report-evidence 102 断言（13 类信息、缺失标记、封印哈希、HTML 转义）。

## 边界

- **全部为离线模拟测试**：不连接真实硬件、不写入板上数据；模拟通过**不能**证明真实硬件故障
  检出率（计划 15 警示）。真机验证结果见 `docs/engineering-refactor/HARDWARE-TEST-MATRIX.md`
  （当前 8 场景全部**待实测**）。
- 失败即非零退出：套件 `process.exit(fail?1:0)`，run-tests 汇总后非零退出，无吞失败路径。


---

## 2026-12-18 主分支默认基准校准与 Windows CI 验证

> 本节取代此前“未执行/未取得结果”的后续状态记录。历史 2026-12-17 的 26/26 仅适用于当时冻结代码，不代表本轮结果。

- 对照基准：master `8e9f567205776c27e6722cd6e799127db6d9e16b`。
- 被测代码提交：`6fe947f03e76a315123f110eb827c01149b62c01`（`feature/v2.0.2-firmware-security`）。
- GitHub Actions： [Windows quality gates #105](https://github.com/andychaung/pixhawk-tester/actions/runs/50257376858)，Run ID `50257376858`，结论 **success**。
- 离线 unit / integration / regression：**37/37 套件通过**。
- 静态安全与架构审计：**67/67 断言通过**。
- Electron 启动、IPC/UI 冒烟（无硬件）：**通过**。
- Windows portable 构建与上传：**通过**。
  - [下载 Windows portable 构建产物](https://github.com/andychaung/pixhawk-tester/actions/runs/50257376858/artifacts/17209146849)
  - Artifact SHA-256：`c1cf419bf0e05d7e0a8bd1f62ae6ea5a6cbc99de912a97cb0155d5b97ee7bc0e`
- Electron smoke 证据包：
  - [下载 smoke evidence](https://github.com/andychaung/pixhawk-tester/actions/runs/50257376858/artifacts/17209380864)
  - Artifact SHA-256：`3c65885536cc6000d787239bcd030227cdc252abbf739062704225e1c2749652`
- 首轮验证曾发现 3 个回归套件问题（数据质量测试变量作用域、旧固件计划测试仍期待动态缩减、PX4 阈值档案仍为 2 秒/8 样本）；修复后第二轮 #105 全部通过。
- **真机硬件验证未执行**：CI 使用离线 Mock，不连接 Pixhawk、不证明传感器/存储/PHY 的真实硬件状态；原 8 个真机验证场景继续保持待实测。
- 阈值档案仍为 `UNVERIFIED`。CI 通过表示软件按 master 默认运行判据工作，不等于完成阈值校准、硬件认证或产线放行。

### 本轮固定 PX4 默认测试基准

18 项：启动日志；陀螺仪 #1–#3；加速度计 #1–#3；磁力计 #1；气压计 #1–#2；FRAM 读通路、参数区可读性、FRAM 写通路自检、BASE EEPROM、IMU EEPROM、SD 卡；IO 协处理器、Ethernet PHY。

机器清单：`js-app/app/core/default-test-baseline.js`；回归：`js-app/tools/test-default-baseline.mjs`。GPS、电池、磁力计 #2/#3、Ethernet ping、CAN 环回不进入默认选择。FRAM 写通路虽默认选择，执行 `param save` 仍受独立确认门保护。
