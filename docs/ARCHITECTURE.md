# 系统架构（ARCHITECTURE）

> 工程化改造后 · 与代码同步维护（计划 16.2-6）· 软件版本 2.0.1

## 总览

Electron 桌面应用，主进程负责串口/USB/文件系统与 IPC，渲染进程承载 UI 与检测编排；
检测核心为**纯函数优先**的 Node 可测模块（`js-app/app/core`），UI 只读渲染判定结果。

```
┌ Renderer (app/) ────────────────────────────────────────────┐
│ index.html 导航：基础测试 / 高级测试 / 检测报告 / 固件烧录      │
│ views/basic.js      基础+深度执行、结果表、未执行行、单项复测    │
│ views/advanced.js   高级动态引导（guided.js 步骤/安全确认）     │
│ views/report.js     报告页：三级卡片、摘要、证据展开、导出        │
│ views/test-detail.js 单项证据详情（只读）                       │
│ ui/dom|session|overlay  共享渲染上下文、日志、状态栏            │
└──────────────┬──────────────────────────────────────────────┘
               │ window.native.*（preload 白名单 IPC）
┌ Main (main.js) ───┴──────────────────────────────────────────┐
│ serial.*  串口读写 · usb-* DFU/px4bootloader · report:save   │
│ settings/window/menu · 烧录状态机（既有实现，保持现状）         │
└─────────────────────────────────────────────────────────────┘

┌ 检测核心 (app/core) —— 纯函数，离线可测 ─────────────────────┐
│ 编排：registry(注册/三级/依赖排序) → test-runner(统一执行器)   │
│       test-dependencies(前置拓扑)                            │
│ 采集：topology/detect·basic(板型) · sensors(PX4 uORB)        │
│       ap-telemetry(ApTelemetry MAVLink 镜像) · sample-buffer │
│ 质量：data-quality(八检查/六态) · measurement(样本数语义)      │
│ 判定：judgment-engine(judge/aggregateOverall/aggregateLevels)│
│       result-model(五态归一/reasonCode) · recheck-policy      │
│       (复测历史只增不覆盖) · ap-judge + ap-thresholds(6.4)    │
│ 设备：hardware-profile(PROFILES/预期清单) · device-inventory   │
│       (matched/missing/extra) · device-identity(真实编号)     │
│ 高级：dynamic.js(DYNAMIC_TESTS/六面/磁360) · ardupilot.js 门面│
│ 报告：test-session · evidence-store(raw/verdicts 双仓+SHA-256)│
│       report-builder(JSON/HTML 同源) · report-schema(13 类)   │
│ 安全：hardware-matrix(8 场景/待实测)                          │
└─────────────────────────────────────────────────────────────┘
```

## 关键数据流（一轮检测）

1. `basic.js detectTopology` → `boardModel` → `buildPlan(topology, opts)`
   —— Profile 槽位 ∪ 实际实例，每项带 `level/preconditions/required`；
   `buildExpectedInventory` + `diffInventory` 在开跑前报预期缺失。
2. `runSelected`：`dependencyOrder`（boot 先行）→ 每项 `executeItem`
   —— 超时（60s 兜底）/异常 → `ERROR`（TIMEOUT/EXEC_ERROR，绝不 PASS），
   SKIP 独立态保留原因；`normalizeResult` 归一 + `recordAttempt` 入复测历史。
3. 判定项内部：采集（质量门控 `evaluateQuality`）→ `judge()`（6.4 阈值对，
   PASS/WARN/FAIL/UNKNOWN）→ 结果带 `evidence.measurement/quality/threshold`。
4. 聚合：`aggregateOverall`（6.3 裁决序 FAIL>ERROR>必需未执行>必需SKIP>WARN>PASS）
   + `aggregateLevels`（三级独立结论/完成率/fullCompletion）。
5. 报告：`reportSession`（开跑建档/收口）→ `buildReport`（13 类信息、缺失标
   `missingFields`）→ `sealReport` SHA-256 → JSON/HTML 导出（既有 txt/evidence 兼容保留）。

## 状态与语义纪律

- 五态 + ERROR 内部态（6.2）；ERROR 显示「检测错误」，映射文本由 `dom.statusText` 统一。
- 链路/配置问题 → SKIP「待复测」，不得解释为器件硬件故障（计划 7.5）。
- 唯一 ID + 统一元数据（11.2）：id/level/required/preconditions/timeoutMs。
- 界面只读判定（13.6-4）：视图层不写 `.status`，复测只追加历史。

## 相关

- 检测项真源：`js-app/app/core/registry.js` / `dynamic.js`
- 测试入口：`js-app/tools/run-tests.mjs`（分组与退出码见 `docs/TEST-PLAN.md`）
