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

## 2026-12-18 后续整改验证状态（非执行结果）

> 本节与上方 2026-12-17 冻结提交的历史结果分开。上方 **26/26** 只适用于当时的冻结代码，不能作为当前分支的测试通过证明。

- 当前后续代码基线：`daa9e4ff01b668654021b2eb3a5069c45a3a0fcd`（其后仅追加本报告/计划文档）。
- 测试入口当前预期分组：unit 12 + integration 14 + regression 1 = **27 套件**。
- 静态审计脚本新增 FRAM 授权、温度非有限值和 AP 电池新鲜电压检查；按脚本新增断言数，预期为 **54 项**。
- 新增/扩展回归：`test-safety-guards.mjs`、`test-data-quality.mjs`、`test-ardupilot.mjs`、`test-px4-detection.mjs`。
- **当前状态：未执行。** 截至本报告更新时，当前代码提交没有关联的 GitHub Actions workflow run 或 commit status；本次会话也未取得可运行仓库测试的本地工作副本。因此不能声称 27/27、54/54 或 Electron 冒烟已通过。
- 真实硬件矩阵仍为 8 场景待实测；阈值仍为 `UNVERIFIED`。

执行验收命令（需在仓库 `js-app/` 目录）：

```bash
npm test
npm run test:hardware
node tools/smoke-electron-ipc.mjs
node tools/audit-static.mjs
```

任一命令失败时，应先修复并重新执行全套，再更新本节为实际日志与提交 SHA。


---

## 2026-12-18 主分支默认基准校准（本轮状态）

> 本节是后续校准记录，不把历史 26/26、27/27 或旧 CI 结果冒充本轮结果。

- 对照基准：master `8e9f567205776c27e6722cd6e799127db6d9e16b`。
- 固定 PX4 默认项目：18 项；清单与 Profile/no-Profile 回归已写入 `default-test-baseline.js`、`test-default-baseline.mjs`。
- 已同步校准默认传感器缺失/新鲜度、FRAM/EEPROM/SD、IO、Ethernet PHY 判定；更新相关回归用例与判定矩阵。
- 本轮最新代码提交：`ddf56ace7268efb00cdbc456b8dd6e8bea5bf218` 之后仍有追加提交；最终 HEAD 需以 GitHub 分支页面为准。
- 本轮自动化测试、Electron 冒烟、构建和真机测试：**未执行/未取得结果**。不得宣称本轮测试通过；打包后必须运行 `npm test`、`npm run audit:static`、`npm run test:electron` 和 Windows build，再进行真机验证。
