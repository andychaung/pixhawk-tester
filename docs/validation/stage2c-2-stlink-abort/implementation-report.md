# Stage 2C-2 实施报告：ST-LINK 取消链路可靠性修复（STAGE-2C-2-P1-02）

> 执行时间：2026-12-16 17:39:44 → 18:05 (China Standard Time, UTC+8)
> 执行人：Codex · 任务性质：单项代码修复 + 自动化回归测试

## 1. 执行前后状态

| 项 | 执行前 | 执行后 |
|---|---|---|
| 分支 | feature/v2.0.2-firmware-security | 同（未动） |
| HEAD | 8786fb7e07fecd6845b310ff9efc7b5c5f434e74 | 同（未动） |
| App 版本 | 2.0.1 | 同（未动） |
| 工作区 porcelain | 21 行（7 M + 14 untracked） | 22 行（+1 = 本轮测试文件；交付目录含于 docs/validation/） |
| 用户既有未提交修改 | 完整保留（package×2、V2.0.2 docs×3、security/、test-v202、Stage1/2A/2A1/2C1 报告、stage2b/、smoke、vendor、build.js、electron-builder.yml、preload、flash 既有改动、main 既有改动） | 完整保留，无覆盖/删除/重命名 |

## 2. 修改文件与前后 SHA256

| 文件 | 修改前 SHA256 | 修改后 SHA256 | 本轮改动 |
|---|---|---|---|
| js-app/main.js | 3d784e26ad1f28ffe9ebd7d5584349f3b1164347ffb07ce0f98ab72013a45a95 | 53219071f9dc656241a3d39f963aedfc090aaf8b1f56d4c2687e8c9e98e451c1 | ST-LINK 任务生命周期 + abort 停止确认 + error/close 句柄身份清理 + exports |
| js-app/app/views/flash.js | 98ed4ba8433c075dd5b524c0dc195c55105c724a0ae97eceae75f66e0504189f | 0913bdcdeb78b4f6eac4f293c4c57054fe585826ebac4548b3fc666df5b98e49 | 点击不再直接置终态 + 结算前停止确认（CANCELLED/INCOMPLETE） |
| js-app/tools/test-v203-stage2c2-stlink-abort.mjs | （新增） | 573e51a38e9380a84b507765a7354db1494db88c4b2b34fbd8ea56b29d5234bb | 新增 59 项专项断言 |
| js-app/preload.js | 1/0（未改） | 同 | **零改动**（abortStlink 通道复用，无参数扩展——单槽任务定位不需要 taskId） |

diff 全文见同目录 `diff-review.txt`（git diff 相对 HEAD，**含既有未提交修改**；本轮 hunk 边界已在报告 §6 声明）。

## 3. 完整调用链与关键函数位置

**中止链路（修复后）**：
```
stlinkStopBtn 点击 (flash.js:2511)
  → stlinkAborted=true + 显示"正在停止…" + fire abortStlink()（不置终态）
  → preload abortStlink() → IPC 'cube:stlink-abort' (main.js:1241)
      → 定位 stlinkTask（单槽，含段间活动任务）
      → cancelRequested=true（段间阻止后续段）
      → child 分支：无进程→no_active_process / exitCode 预检→exited /
        killTree + once('close') + 3s 窗口 → exited | timeout | kill_error
      → stopped:true 才按身份清句柄；stopped:false 句柄保留
  → flashStlinkFlow 结算前二次调用 abortStlink() 确认 (flash.js:2578-2590)
      → confirmed(stopped) ? settle CANCELLED : settle INCOMPLETE（不谎报）
  → settleAndAggregate → 整板聚合（FAILED 优先裁决不变）
```

**烧录主链（多段）**：`startStlinkFlash`(flash.js:2524) → `flashStlinkFlow`(2544) → IPC `cube:flash-stlink`(main.js:1059) → 任务创建 `stlinkTask`(main.js:1076-1083) → 段循环(1174) 每段前检查 `cancelRequested`(1177) → `runOne`(1085) spawn/进度/90s 静默/240s 看门狗 → `finishTask`(1170) 任务收尾。

## 4. 停止确认状态机

```
abort 请求
 ├─ 无 stlinkTask / 任务已彻底结束        → stopped:true  reason:not_running（幂等）
 ├─ 任务活动、无 child（段间）            → stopped:true  reason:no_active_process
 │                                          + cancelRequested 阻止后续段
 ├─ child.exitCode/signalCode 已置位      → stopped:true  reason:exited（预检，不白等）
 └─ killTree 后观察窗口（3s，与 bootloader abort 一致）
      ├─ close 到达                       → stopped:true  reason:exited（唯一清理点）
      └─ 窗口结束无退出证据               → stopped:false reason:timeout|kill_error
                                            句柄保留 → 渲染层 settle INCOMPLETE
```
规则落实：kill 请求 ≠ 停止证据；kill 成功 ≠ 停止证据；`stopped:true` 仅当真实退出证据（close / exitCode / signalCode）；3s 未确认如实 `stopped:false`；停止未确认不释放句柄、不结算 CANCELLED。

## 5. 多段段间取消处理

- 任务身份（`stlinkTask`）与当前段子进程（`task.child`）**分离**：段间 child=null 但任务 active；
- 取消请求定位到活动任务：置 `cancelRequested`；段间返回 `no_active_process`（无进程需停 = 进程层确认成立）；
- 段循环每段前检查：收到取消**不启动后续段**（返回 `cancelled:true`）；
- 运行中的段：kill → 等真实 close → 确认后收尾；
- 所有段完成且无取消 → 原有 PASSED 判据不变；
- `finishTask` 仅在无未确认退出子进程时释放任务表——**停止未确认时任务表保留**，供继续观察。

## 6. P2-01 error/close 句柄生命周期

- `error` **不等同进程已退出**：仅 `child.pid == null`（spawn 失败、进程从未存在）才清理句柄；
- 有 pid 的 error 保留句柄等待 `close` 的真实退出证据；
- `close` 清理按身份：`task.child === child` 才动 → **迟到的旧段/旧任务 close 不清新任务句柄**（T10）；
- 任务表释放三重条件：`!active && stlinkTask===task && !child`——error/close 竞态不重复结算、不误清。

## 7. 渲染层结算（flash.js）

| 场景 | 结算 | 依据 |
|---|---|---|
| 确认停止（stopped:true） | CANCELLED | 真实退出证据 |
| 停止未确认（stopped:false） | **INCOMPLETE** + error=「停止未确认…」 | 不谎报取消成功 |
| 非中止失败（res.ok=false / throw） | FAILED | 原有判据 |
| 正常完成 | PASSED | 原有判据 |
- 点击只发起中止+显示"正在停止…"，**不直接置终态**；
- 迟到进度事件：routeCubeEvent + isTerminalState 双防线（保持）；
- 终态只结算一次（settleChildTask 保持）；FAILED 优先聚合裁决**未改动**。

## 8. FakeChild 事件时序测试结果

见 `test-results.txt`：专项 **59/59 PASS**（T01-T14 全部 ACTUAL PASS，无 NOT_RUN）；
既有回归 492/492 PASS（141+147+139+40+108+58）+ smoke 18/18 PASS（无硬件范围）。
测试验证事件时序、任务身份、child 身份、终态与句柄状态（非仅返回值）。

## 9. 未解决风险与本轮未修改问题

- **P1-01 IO/Main 并发无互斥**：保持不修改（产品行为裁决，风险门禁继续记录；本轮 PASS ≠ 并行安全）；
- **P1-03 DFU 描述符无显式超时**：另立任务，未动；
- **P2-02/03/04/05/06**：未动（未顺手修复，遵守单项修复边界）；
- **真实验证边界**：真实 CLI kill/退出确认、真实 ST-LINK 烧录取消、真实 Electron IPC 取消集成 = **NOT VERIFIED**（仅 Mock）；
- 段间窗口语义 `no_active_process` 依赖单槽模型：一台电脑一个 ST-LINK 任务（现行设计），若未来引入并发 ST-LINK 需重新设计。

## 10. 声明

- **未操作真实硬件**：未连接/枚举/拔插 USB、COM、ST-LINK、Pixhawk；未执行真实 STM32CubeProgrammer 烧录或破坏性取消；
- 未修改固件地址、擦除/写入/校验参数、NRST/Boot/供电时序、身份门禁与检测判据、PASS/FAIL 语义、版本号；
- 未执行 checkout/reset/clean/stash/commit/push；用户既有修改完整保留；
- AC-01~AC-12 逐项证据：AC-01/02/03 → §4 状态机 + T01-T04/T06；AC-04 → T11g + §7；AC-05 → T07/T08；AC-06 → T05/T10 + §6；AC-07 → T09/T14；AC-08 → T12/T13 + 聚合未动；AC-09 → 59/59；AC-10 → 492/492 + smoke；AC-11 → §2；AC-12 → §1。

**结论：PASS**（软件层；真实 CLI 取消与硬件行为保持 NOT VERIFIED）。本轮到此停止，等待下一项明确授权。
