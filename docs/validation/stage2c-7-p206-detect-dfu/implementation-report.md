# P2-06 实施报告：detectDfu 定时器与状态治理

> 任务编号：P2-06｜执行时间：2026-12-17 09:35:38 → 09:41:14 (China Standard Time, UTC+8)
> Branch：`feature/v2.0.2-firmware-security`（未动）· HEAD：`8786fb7`（未动）· 版本 2.0.1（未动）
> 依据：Stage 2C 修订总计划（最高级别指导文档）执行顺序第 1 项

## 1. 结论：**PASS**

19/19 专项断言 + 13 套件回归 0 失败；检测结果世代归属、in-flight 不叠加、停止时全量清理、窗口关闭后零状态写入。

## 2. 实际修改文件及修改内容

| 文件 | 修改内容 | SHA256（后） |
|---|---|---|
| js-app/app/views/flash.js | ① 导出 `createDetectGuard()` 世代守卫；② `detectDfu` 接入 gen/busy 守卫（枚举后、prompt 后、失败分支、渲染前四重检查）；③ 轮询回调加 `canPoll()` in-flight 守卫；④ `detectRetryTimer` 句柄化（原裸 setTimeout 1800）；⑤ deactivate 清理三定时器 | 616223e76b9857a017f292a55cc5c44a5d908d9266685af46e931688240cff41 |
| js-app/tools/test-v203-p206-detect-dfu-timer.mjs | 新增 T01-T07 专项（19 断言） | dac358c254adf1b61a0855f4a3e0606debdbd21e6124dd695f90436008da8381 |

**步骤 1 定位结论（与任务书描述的差异，如实记录）**：
- `scheduleDetect()` 本已是"先清后建"单槽——**定时器句柄本身不重复**；
- 真实缺陷在三处：① `detectDfu` 为 async 且**无世代守卫**——2.5 s 轮询、按钮、指定 SN、`await detectDfu()`、runAfter 延时重检可并发，**旧调用晚返回会覆盖新结果**（dfuDevice/lastDetectErr/renderDfu 污染）；② 轮询无 in-flight 守卫——枚举慢（上限 8 s）时 2.5 s tick 堆叠并发枚举；③ runAfter 的 `setTimeout(() => detectDfu(), 1800)` **无句柄**，视图 deactivate 后仍触发写状态。

## 3. 定时器/状态治理说明

- **世代归属**：每次 `detectDfu` 调用 `detectGuard.begin()` 获得唯一 gen；任何 await 之后 `gen !== generation() || !active` 即**作废返回**（不写状态、不渲染、不触发自动烧录）；失败分支同样受守卫（旧调用的失败不污染新轮询）；`finally` 中 `release(gen)` **仅当前代释放 busy**（旧代释放被忽略）。
- **in-flight**：轮询回调加 `detectGuard.canPoll()`——上一次检测未结束跳过本轮 tick，不叠加并发枚举；手动 prompt 检测期间轮询被拒（用户选择不被覆盖）。
- **停止清理**：deactivate 现清 **detectTimer + detectRetryTimer + idTimer** 三者；`scheduleDetect` 仅 `active && autoDetect` 时创建；延时重检句柄化（触发后自清、deactivate 可清）。
- **窗口守卫**：渲染前终查——窗口关闭后迟到结果零 UI 操作。

## 4. T01-T07 测试结果（19/19 PASS，无 NOT_RUN）

| 编号 | 场景 | 结果 | 方式 | 关键断言 |
|---|---|---|---|---|
| T01 | detectDfu 创建轮询定时器 | PASS (1) | 静态 | setInterval 2500 ms 存在 |
| T02 | 重复调用清理旧轮询 | PASS (1) | 静态 | scheduleDetect 先清后建 |
| T03 | 停止时清理定时器 | PASS (3) | 静态 | deactivate 清 detectTimer/detectRetryTimer/idTimer |
| T04 | 旧轮询不覆盖新轮询结果 | PASS (7) | **动态** | 新旧世代号不同、旧代作废、旧代释放被忽略、仅当前代解 busy |
| T05 | 窗口结束后不设置状态 | PASS (3) | 静态 | ≥3 处世代或窗口双守卫、按世代释放、渲染前终查 |
| T06 | prompt 不被轮询覆盖 | PASS (2) | **动态** | 手动检测中 canPoll=false（轮询拒绝）、结束后恢复 |
| T07 | 停止后不创建定时器 | PASS (2) | 静态 | 仅 active 时创建、延时重检句柄化 |

**方式边界**：世代守卫为动态测试；定时器接线为静态断言（闭包 UI 离线不可仿真）。

## 5. 专项测试与必要回归统计

- 新增专项：**19/19 PASS**
- 回归 **13 套件 0 失败**：P2-05 10、P2-04 28、2C-4 33、2C-3 62、2C-2 59、2A 145、v201 147、v202 139、firmware-plan 40、ardupilot 108、readiness 58、smoke 18（无硬件范围）
- 语法检查：flash.js / px4boot.js / link.js / dfu.js OK
- **未修改**：自动烧录策略（只改定时器与状态写入安全）、dfu.js 识别机制、身份门禁、互斥、烧录参数、版本号。

## 6. 工作区保护

- 执行前 29 行 porcelain → 执行后 30 行（+1 新测试文件；flash.js 本轮前已是 M，本次改动叠加其上，未覆盖既有修改）；
- 分支/HEAD/版本未变；无 reset/clean/checkout/commit/push。

## 7. 真实硬件验证状态

**NOT VERIFIED**——全部为 mock/静态断言；真实 USB 枚举并发、多设备指定、窗口关闭时序待真实设备验证。Mock 通过 ≠ 真实硬件通过。

## 8. 下一项任务：P2-03（整板结果 UI）

按总计划执行顺序：**P2-03 整板结果 UI（仅聚合展示）**——待单独授权后实施；本轮明确不做：P2 独立复核、真实硬件验证、全项目审查。

**完成后立即停止。**
