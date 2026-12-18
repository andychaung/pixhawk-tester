# 变更记录（CHANGELOG）

> 规则（计划 16.2）：
> 1. 检测软件版本、硬件 Profile 版本、阈值版本**分别管理**（本文件三线并列记录）；
> 2. 每次发布记录 Git commit；
> 3. 每次阈值变更记录变更原因和验证证据（明细见 `THRESHOLDS.md` 变更表）；
> 4. 每次新增检测项必须更新 `DETECTION-MATRIX.md`；
> 5. 每次删除或改变旧检测项必须记录**兼容性影响**；
> 6. 文档不得落后于实际代码状态。

## [2026-12-18] 主分支默认测试基准校准

- 以 master `8e9f567205776c27e6722cd6e799127db6d9e16b` 为唯一 PX4 默认测试基准，锁定 18 项与顺序；新增 `default-test-baseline.js` 和回归测试。
- 恢复 FRAM 写通路、Ethernet PHY 默认选择；SD 卡、FRAM 写通路均纳入默认必测；FRAM 写入仍保留独立确认门。
- Profile/未识别拓扑不得改变默认传感器槽位；mag #2/#3、GPS、电池、ping、CAN 保持可选。
- 对齐默认传感器、存储、IO、Ethernet 的缺失证据/新鲜度判定；SD 卡只记录实际容量，不设无官方依据的最小容量门槛；保留 UNVERIFIED 作为独立校准状态。
- GitHub Actions Windows quality gates #105（Run ID `50257376858`）对代码提交 `6fe947f03e76a315123f110eb827c01149b62c01` 验证成功：离线测试 37/37、静态审计 67/67、Electron 启动/IPC/UI 冒烟通过、Windows portable 构建通过。真机硬件验证未执行，阈值仍为 UNVERIFIED。详见 `docs/TEST-RESULTS.md`。

## 版本线（当前）

| 版本线 | 当前值 | 位置 |
|--------|--------|------|
| 检测软件版本 | 2.0.1（**保持不动**——用户裁决） | `js-app/package.json` |
| 硬件 Profile 版本 | zettatree-v6x **1.0.0** | `app/core/hardware-profile.js` |
| 阈值版本 | PX4 `R16-2026.11.21` / AP `R17` | `ap-judge.js` / `ap-thresholds.js` / `basic.js` |
| 报告 schema | `pixhawk-tester/report@1` | `app/core/report-schema.js` |

## [未发布] 工程化改造（计划阶段 0–12 执行中）

> 基线：`feature/v2.0.2-firmware-security` @ `3e4f5c49`；本次为单次集中整改周期，
> 终审（阶段 13）通过后统一提交并补 commit 号（16.2-2）。

### 检测能力与判定（含 6 个 P0 关闭）

- **P0-01** 检测项按硬件 Profile 预期槽位 ∪ 实际实例生成，缺失在计划层报出（阶段 1）
- **P0-02** 实例真实编号保留（#0/#2 不重排，标签 IMU #3）（阶段 1）
- **P0-03** 磁 360° 改按累计转角判覆盖：满一周首尾平行不再误判，90° 不再冒充（阶段 6）
- **P0-04** 六面加速度单面 WARN 不再升级整体 FAIL（阶段 6）
- **P0-05** 陀螺噪声门与运动门解耦（双侧信号交叉门控），噪声不再被"板未静止"遮蔽（阶段 5）
- **P0-06** CAN 方向矩阵：每端口有发有收才 PASS，单向环通判 FAIL（阶段 4）
- 链路/配置问题 → SKIP「待复测」不判器件故障；未安装 → SKIP（阶段 4，计划 7.5）

### 架构与工程（阶段 2/3/7/8/9/10/11）

- 统一数据质量（data-quality/measurement/sample-buffer，八检查六态门控）
- 统一判定引擎与五态+ERROR 语义、复测历史只增不覆盖、6.4 阈值结构（全部 UNVERIFIED）
- 三级检测体系（basic/deep/dynamic）+ 依赖排序 + 统一执行器（超时/异常独立 ERROR）
- 报告与证据追溯：13 类信息 JSON+HTML 同源、raw/verdicts 双仓 SHA-256、缺失标 missingFields
- 界面：未执行/失败/不适用三态可区分、单项证据详情与复测入口、检测报告页
- 测试体系：run-tests 四分组统一入口、npm scripts、P0 专用回归七条
- 硬件实测矩阵 8 场景 + 记录模板，全部**待实测**；阈值/矩阵验证状态诚实性由 hardware 组锁定

### 兼容性影响（16.2-5）

- 检测项 id/分组结构不变；结果对象**新增** level/reasonCode/reasonText/evidence/threshold
  字段（旧字段与既有 txt/`evidence@1` 导出保持兼容，`report-builder` 只增不改）。
- 旧导出（txt、evidence JSON）**保留**；新增结构化报告（report@1）与 HTML 导出。
- `statusText` 新增 ERROR→「检测错误」；聚合 overall 新增 `INCOMPLETE`（显示为
  INCOMPLETE，不冒充 PASS/FAIL）。
- 烧录功能、烧录参数与 PASS/FAIL 判据、版本号 2.0.1：**无变更**（用户裁决）。

## [历史] 基线（3e4f5c49 之前）

- v2.0.2 固件安全基础模块、v2.0.3 Stage2A/2C 任务管理与烧录完整性（详见
  `docs/V2.0.*` 各审查报告与本仓库早期提交记录）。
