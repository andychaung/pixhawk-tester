# STAGE-2C-4-P1-03 实施报告：USB DFU 描述符读取超时治理

## 1. 执行结论：**PASS**

正常读取行为不变、超时在限内明确失败、迟到结果不覆盖已结算状态、10/10 套件回归通过。真实 USB 设备与真实 DFU 烧录单独标记 NOT VERIFIED（§8）。

- 执行时间：2026-12-17 08:42:12 → 08:49:29 (China Standard Time, UTC+8)
- Branch：`feature/v2.0.2-firmware-security`（未动）· HEAD：`8786fb7e07fecd6845b310ff9efc7b5c5f434e74`（未动）· App：2.0.1（未动）

## 2. 修改文件

| 文件 | 修改内容 | SHA256（后） |
|---|---|---|
| js-app/app/core/dfu.js | ① `CTRL_TIMEOUT_MS = 8000` 集中常量；② `readFunctionalDescriptor` 加 withTimeout + 异常分层传递；③ 构造参数 `ctrlTimeoutMs`（默认 8 s，测试可注入）；④ ctrlIn/ctrlOut 字面 8000 → 常量；⑤ flashDfu 的 open 失败补 close 兜底 | e81eefae35b090a8d798c77b29e84c48f371382233e372ee3e2f94b9c9697d16 |
| js-app/tools/test-v203-stage2c4-dfu-descriptor-timeout.mjs | 新增 T01-T09 专项测试（33 断言） | bf9b7e0fd1c241896bc9cacfa059862a8e5c57fbe87d4061b45e119ab1221eeb |

- dfu.js 本轮前**无未提交改动**（不在工作区 M 列表），`git diff` 相对 HEAD 为纯本轮变更：**+37 / -7**。
- 工作区：23 行 → 25 行（+1 dfu.js 进入 M、+1 新测试文件）；用户既有修改完整保留；无 reset/clean/checkout/commit/push。
- **未修改**：烧录协议与解析规则、固件参数、其他烧录路径、IO/Main 互斥、界面结构、版本号。

## 3. 超时实现

- **超时时间**：`CTRL_TIMEOUT_MS = 8000`（dfu.js:42，集中定义）——描述符读取、`ctrlIn`、`ctrlOut` 三处统一引用，无散落魔法数字；正常设备毫秒级返回，8 s 宽松。
- **机制**：复用既有 `withTimeout(promise, ms, label)`（dfu.js:30）——`controlTransferIn` 本身无超时参数（WebUSB 限制），定时器 reject 带 `label+ms`；成功/失败两侧均 `clearTimeout`。
- **异常传递**：`readFunctionalDescriptor` 把**底层调用**（超时/断开/API 异常）单独 try 并向上抛 `读取 DFU 功能描述符失败：<原因>`；设备有响应但 status 非 ok、或响应中无 0x21 描述符 → **维持原降级 1024 B 容错**（正常行为不变）。调用方：`flashDfu`（open 失败 → close 兜底 → reject → 渲染层既有 catch 结算 FAILED）、识别路径 flash.js:2233 本就在 try 内。
- **底层取消能力**：WebUSB 控制传输**无取消 API**——超时仅表示上层停止等待，**不声称底层请求已终止**（测试 T09b/c 实测断言：底层请求仍在进行、自然完成后结果被隔离）。无任何虚构的 cancel/abort 调用（T09e 静态断言）。

## 4. 竞态处理

- `withTimeout` 外层 promise **一次性结算**：超时 reject 后，迟到的底层 resolve/reject 只会执行 `clearTimeout`（对已触发定时器幂等）与无效 settle——**迟到成功不可能翻转失败状态**（T05 实测：150 ms 迟到成功落地后 `transferSize` 未被改写、状态仍失败）；
- 不使用"取消成功"话术；超时与成功同窗（T06：65 ms 迟到 vs 60 ms 超时）仅结算一次；
- 失败后无残留：无未处理 rejection（T04b/T07a）、无重复资源释放（T07b/c：open 内不 release、close 恰一次）、flashDfu open 失败补 `session.close()` 兜底释放已 claim 接口（原结构 open 在 try 外，失败时会漏 close——本轮一并堵住）。

## 5. 专项测试：T01-T09（33/33 PASS，全部 ACTUAL，无 NOT_RUN）

| 编号 | 场景 | 结果 | 关键断言 |
|---|---|---|---|
| T01 | 正常读取 | PASS (5) | transferSize=512 / dfuVersion=0x1101 / detachTimeout=0x0800 解析与原行为一致，open 正常返回 |
| T02 | 持续不返回 | PASS (4) | 注入 60 ms 档 → 限内明确失败、错误含"超时+操作标识"、底层仅 1 次请求 |
| T03 | 设备断开 | PASS (4) | 明确失败含底层原因、后续无传输（未进入烧录流程）、无虚假成功结算 |
| T04 | API 主动抛异常 | PASS (2) | 原样传递（含底层 message）、零未处理 rejection |
| T05 | 超时后迟到成功 | PASS (3) | 失败先结算；迟到成功不改写 transferSize、不翻转状态 |
| T06 | 超时与成功同窗 | PASS (3) | open 恰好结算一次、无二次结算 |
| T07 | 超时后再次清理 | PASS (4) | 迟到收尾零异常、不重复释放、close 恰一次 |
| T08 | 失败后任务状态 | PASS (4) | 保持失败、限内结束、不重复读取、flashDfu 兜底存在（静态） |
| T09 | 底层不支持取消 | PASS (4) | 上层停止等待≠底层已停止（实测迟到请求仍在跑并自然完成被隔离）、无虚构取消调用 |

## 6. 回归测试（实际执行，10/10 OK）

| 套件 | 结果 |
|---|---|
| test-v203-stage2c4-dfu-descriptor-timeout.mjs（新增） | 33/33 PASS |
| test-v203-stage2c3-flash-mutex.mjs（IO/Main 互斥） | 62/62 PASS（互斥未受影响） |
| test-v203-stage2c2-stlink-abort.mjs | 59/59 PASS |
| test-v203-stage2a-task-management.mjs | 145/145 PASS |
| test-v201-profiles.mjs / test-v202-firmware-security.mjs | 147/147 · 139/139 |
| test-firmware-plan.mjs / test-ardupilot.mjs / test-readiness.mjs | 40/40 · 108/108 · 58/58 |
| smoke-electron-ipc.mjs（无硬件范围） | PASS |
| 合计 | **10 套件 0 失败** |

语法检查：dfu.js / flash.js / main.js / preload.js 全部 OK。

## 7. 工作区保护

- 原有修改**未被覆盖**（§2）；本轮新增：上述 2 个文件；修改：仅 dfu.js；
- 分支/HEAD/版本未变；无任何 Git 操作；IO/Main 互斥规则未改、未开放硬件并行。

## 8. 未验证事项

- **真实 USB 设备上的描述符读取：NOT VERIFIED**（全部 mock device 断言）；
- **真实 DFU 烧录（含超时设备的实机表现）：NOT VERIFIED**；
- 8 s 默认档在真实慢速设备上的适配性：待真实设备验证；
- 本报告仅证明软件逻辑测试结果，**Mock 通过 ≠ 真实硬件通过**。

## 9. 下一步（仅列出，不提前实施）

**P2-04：Main 串口烧录资源释放治理**（失败/中止路径的 `blLink` 释放与 `isOpen` 状态一致性）——待单独授权后实施。

**本轮边界复核**：本轮不做 Main 串口释放、chipErase 取消优化、detectDfu 定时器治理、整板结果 UI、全项目审查——均未触碰。任务到此停止。
