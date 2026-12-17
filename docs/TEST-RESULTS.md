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
