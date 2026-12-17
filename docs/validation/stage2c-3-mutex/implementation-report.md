# Stage 2C-3 实施报告：IO/Main 烧录互斥控制（STAGE-2C-3-P1-01）

> **结论：PASS**（软件层；真实硬件验证与 NRST 并行风险保持 NOT VERIFIED）

## 1. 执行时间与时区

- 开始：2026-12-16 晚间（步骤 1 仓库确认）· 结束：2026-12-17 08:33:05 (China Standard Time, UTC+8)
- 执行人：Codex · 模式：离线 Mock 自动化（不连接任何真实设备）

## 2. 执行前后 Branch / HEAD / App 版本

| 项 | 执行前 | 执行后 |
|---|---|---|
| Branch | feature/v2.0.2-firmware-security | 同（未动） |
| HEAD | 8786fb7e07fecd6845b310ff9efc7b5c5f434e74 | 同（未动） |
| App 版本 | 2.0.1 | 同（未动） |

## 3. 执行前后工作区状态

- 执行前：22 行 porcelain（步骤 1 实测）→ 执行后：23 行（+1 = 本轮新增测试文件 `test-v203-stage2c3-flash-mutex.mjs`）
- **用户既有未提交修改完整保留**：package×2、V2.0.2 docs、security/、Stage1/2A/2A1/2C1/2C2 文档、stage2b/、stage2c-2/、vendor/、build.js、electron-builder.yml 及既有源码改动均未覆盖、未删除、未重命名。
- 无 reset / clean / stash / checkout / commit / push。

## 4. 修改文件清单及目的

| 文件 | SHA256（后） | 目的 |
|---|---|---|
| js-app/main.js | 37200995e61b2bb5e89ecdcb693e2c23b3ced771a5b9267ef6840658c4ab355a | 互斥状态与原子函数、acquire/release IPC、两入口防线、释放点、状态广播 |
| js-app/app/views/flash.js | 4ca4309b5c05936866b2cbbaa8b030e39a725eb998bd3abad055202dccd9f750 | 两入口申请与拒绝结算、Main 出口释放（held 处理）、入口禁用联动 |
| js-app/preload.js | cad6b0abed308e440a6797fa8e3a414ded154b3aff0590b61ab8a0984a56d1b5 | **+4 行**：acquireFlash / releaseFlash / onFlashMutex 透传（见 §13 声明） |
| js-app/tools/test-v203-stage2c3-flash-mutex.mjs | a359b061fdf205bcc4fb683a7ec5437fa4118f1f0440a6469bf94fd55381ee79 | 新增 T01-T15（62 断言） |
| js-app/tools/test-v203-stage2a-task-management.mjs | 5412263097039ae72479b5312e12f103c26031469ba66ec98c4e3fec18217bed | **回归适配**（8.3-5 场景，见 §9 披露） |

main.js 修改前 SHA = 53219071f9dc656241a3d39f963aedfc090aaf8b1f56d4c2687e8c9e98e451c1（2C-2 交付值）；flash.js 修改前 = 0913bdcdeb78b4f6eac4f293c4c57054fe585826ebac4548b3fc666df5b98e49（2C-2 交付值）。preload.js 与 2A 测试的修改前 SHA 未在步骤 1 存档（如实标注），修改内容以本表目的栏与 diff 为准。

## 5. 互斥机制实际实现位置与关键函数

**主进程（最终防线，模块顶层 main.js）**：
- `flashExecution = { owner, taskId, state }`：IO 与 Main 共用的唯一互斥状态；
- `acquireFlash(owner, taskId)`（main.js:46-64）：**事件循环内同步完成**——IDLE→RUNNING 原子占用；同 owner 同 taskId（或任一 null）幂等 granted；否则返回明确拒绝原因；
- `releaseFlash(owner, taskId)`（main.js:67-86）：owner+taskId 校验（旧任务迟到释放 → `task_mismatch` 拒绝）；**真实子进程证据裁决**——IO 任务表仍在 / Main 句柄仍在 → `held:true` 不释放；
- `releaseStlinkSlot(task)`（main.js:89-95）：IO 任务表释放点 = 互斥释放点；
- `dropBootloaderChild(taskId)`（main.js:98-104）：Main 子进程生命周期终点（error/close）删句柄并**兜底释放**；
- `broadcastFlashMutex()`：acquire/IDLE 时向渲染层广播 `flash:mutex`；
- handlers：`cube:flash-acquire` / `cube:flash-release`（registerIpc 内）；
- 入口防线：`cube:flash-bootloader`（main.js:915-922：同任务重复请求拒绝 + acquire 被 IO 占即拒）、`cube:flash-stlink`（main.js:1171-1179：活动任务重复请求拒绝 + acquire 被 Main 占即拒）。

**渲染层（flash.js）**：
- `startStlinkFlash`（L2530-2539）：create ioTask → `acquireFlash('IO')` → denied：toast+log+settle INCOMPLETE+return（不产生子进程）；
- `startFlash`（L2744-2753）：create mainTask → `acquireFlash('MAIN')` → denied 同上（不进入任何路径）；
- `startFlash` finally（L2858-2864）：`releaseFlash('MAIN', mainTask.taskId)`——held 时 log 警告"入口保持禁用"；
- 入口禁用联动（L2841-2856）：订阅 `onFlashMutex`——IO 占用禁 dfu/serialStartBtn，MAIN 占用禁 stlinkStartBtn，IDLE 恢复（**UI 联动不替代主进程判断**）。

**preload.js**：`acquireFlash` / `releaseFlash` / `onFlashMutex` 三个通道透传。

## 6. 资源申请、占用、释放与异常恢复状态说明

| 任务状态 | 互斥资源处理 | 实现点 |
|---|---|---|
| 正常运行 | 持续占用 | acquire 后至释放点之间状态 RUNNING |
| 正常完成并结算 | 确认结束后释放 | IO：finishTask→releaseStlinkSlot；Main：渲染层 finally release（无句柄即成） |
| 烧录失败、确认无活动进程 | 释放 | IO：失败段 finishTask 同点；Main：handler 主出口 `!bootloaderChildren.has(taskId)` 释放（T08 防泄漏修复）+ 渲染层 release |
| 取消已发出、进程未确认停止 | **继续占用** | IO：任务表因 child 在而不释放；Main：release 返回 `held:true`（bootloaderChildren 仍在）——**不因 abort/kill 成功返回而释放** |
| 取消并确认进程停止 | 结算后释放 | abort stopped:true 删句柄 → 渲染层 settle → release 成功；或 close 兜底释放 |
| 进程异常退出 | 按真实退出证据释放 | error(无 pid)/close → dropBootloaderChild / releaseStlinkSlot |
| 启动失败且无活动进程 | 安全回滚 | acquire 后的失败出口全部走释放点（T07/T08） |
| 旧任务迟到释放 | 不释放新任务 | `task_mismatch` 拒绝（T13） |

## 7. 15 项测试逐项结果（62/62 PASS，全部 ACTUAL，无 NOT_RUN）

| 编号 | 场景 | 结果 | 关键断言 |
|---|---|---|---|
| T01 | IO 运行时启动 Main | PASS (6) | Main handler rejected、拒绝原因含"IO 烧录正在执行"、spawn=0 |
| T02 | Main 运行时启动 IO | PASS (5) | IO handler rejected、spawn=0 |
| T03 | IO/Main 同时竞争 | PASS (1) | 恰一个 granted（同步原子） |
| T04 | 同路径重复点击 | PASS (7) | acquire 幂等 reentrant；活动任务重复请求 rejected、spawn 仍=1 |
| T05 | IO 正常完成 | PASS (5) | 自动释放 → Main 随后 granted |
| T06 | Main 正常完成 | PASS (5) | 渲染层释放 → IO 随后 granted |
| T07 | IO 启动失败 | PASS (4) | spawn throw → ok:false → IDLE（无泄漏） |
| T08 | Main 启动失败 | PASS (4) | 失败如实上报 → **IDLE（本轮修复的泄漏点）** |
| T09 | IO 取消停止未确认 | PASS (6) | abort stopped:false → RUNNING 保持 → Main 被拒；真实退出后 IDLE |
| T10 | Main 取消停止未确认 | PASS (6) | release held:true → IO 被拒；真实退出后兜底 IDLE |
| T11 | IO 取消并确认停止 | PASS (4) | stopped:true → cancelled:true → IDLE |
| T12 | Main 取消并确认停止 | PASS (4) | 确认后释放（渲染层或 close 兜底）→ IDLE |
| T13 | 旧任务迟到释放 | PASS (4) | task_mismatch、新任务资源未被误释放、Main 仍被拒 |
| T14 | 重复 settle/释放 | PASS (5) | already_idle / owner_mismatch 幂等，归属不被污染 |
| T15 | UI 与主进程不一致 | PASS (8) | 绕过申请直接调 handler → 主进程仍拒绝、spawn=0；静态断言渲染层申请/释放/联动/preload/广播 7 项 |

## 8. 实际执行的测试命令及输出摘要

```
node tools\test-v203-stage2c3-flash-mutex.mjs
  → Stage 2C-3 IO/Main 执行互斥：62/62 PASS（两轮：首轮 60/62 暴露 T08 泄漏与 T12 断言过严，修复后全过）

全量回归（9 套件循环，exit 码判定）：
  test-v203-stage2a-task-management.mjs  OK（145 项，见 §9）
  test-v203-stage2c2-stlink-abort.mjs    OK（59 项 —— 2C-2 无回归）
  test-v203-stage2c3-flash-mutex.mjs     OK（62 项）
  test-v201-profiles.mjs                 OK（147）
  test-v202-firmware-security.mjs        OK（139）
  test-firmware-plan.mjs                 OK（40）
  test-ardupilot.mjs                     OK（108）
  test-readiness.mjs                     OK（58）
  smoke-electron-ipc.mjs                 OK（18，无硬件范围）
  → 9 OK / 0 FAIL

node --check：main.js / flash.js / preload.js → 全部 OK
```

## 9. 既有测试回归与适配披露（重要）

**2A 专项首轮回归失败（exit=1）**：`waitFor 超时：两个 CLI 并行启动`——定位为 **8.3-5 场景假设与 2C-3 新裁决冲突**（原场景同时启动两个 MAIN bootloader 任务；互斥下第二个必须被拒，非代码缺陷）。按"不得删除既有测试"处理：

- **不删除**，将 8.3-5 重编排为"互斥拒绝 + 顺序执行"：新增 AB16e/e2/f/g（第二任务 rejected、原因指向 Main 占用、spawn 不增、归属无污染）；AB17/18/20/21/22（取消成功、kill 生效、登记表清空、独立取消）语义保留；
- AB19（并行下取消 X 不影响 Y）在顺序编排下不再适用——其验证目的已由 **2C-2 T10（迟到 close 身份隔离）与 2C-3 T13（迟到释放不碰新任务）**覆盖；
- 适配后 **145/145 PASS**（原 141 + 新增 4）；
- **2C-2 专项 59/59 PASS，无回归**。

## 10. 真实硬件验证状态

**NOT VERIFIED**——本轮回执全部为 Mock/FakeChild 断言；未连接 Pixhawk/ST-LINK/USB/COM，未启动真实 STM32CubeProgrammer 烧录，未执行真实取消或破坏性测试。互斥的软件行为 ≠ 真实进程环境下的行为。

## 11. NRST 并行风险状态

**NOT VERIFIED（HW-03 保持 BLOCKED）**——本任务只保证"软件不会同时启动 IO/Main 烧录"，**不代表 NRST 共线风险已验证、不代表可以开放硬件并行烧录**。安全约束继续有效：互斥验证不等于并行开放。

## 12. 用户既有修改与残留状态

- 用户既有修改：**完整保留**（§3）；
- 未确认退出的子进程 / 残留资源占用：测试内 T09e/T10e/T05c/T08c 验证各路径最终 IDLE、句柄清空（`bootloaderChildren.size===0`、`stlinkTask===null`）；**真实运行环境下的残留状态 = NOT VERIFIED**。

## 13. 声明与待追认项

- **preload.js +4 行**（acquireFlash/releaseFlash/onFlashMutex 透传）：任务书"修改范围"表未列 preload，但渲染层申请/释放/状态广播必须经中间层——与 2C-2 `abortCubeBootloader` 追认先例同模式，**报告声明、待你追认**；不认可可回退（回退则渲染层申请/联动失效，主进程 handler 防线仍在）。
- 未修改：固件文件/地址/兼容性规则、擦除写入校验参数与顺序、NRST/Boot/供电时序、身份门禁、PASS/FAILED/CANCELLED/INCOMPLETE 语义、版本号；未顺手修复 P1-03 与 P2-02~P2-06；未做架构重构。
- 2A 测试 8.3-5 的修改为回归适配（§9），属测试编排调整，未删除任何测试项。

**八项验收条件逐项核对**：双向互斥（T01/T02）✓、无双重成功（T03）✓、主进程最终拒绝（T15）✓、未确认不释放（T09/T10）✓、恢复启动能力（T05-T08/T11/T12）✓、全部测试通过（62+145+59+492+18）✓、2C-2 无回归（59/59）✓、未改烧录参数/固件/硬件时序 ✓。

**本轮到此停止**：不自动继续 P1-03、P2 backlog、真实硬件验证或并行烧录开放工作，等待单独授权。
