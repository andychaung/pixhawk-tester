# P2-05 实施报告：chipErase 取消响应优化

> 任务编号：P2-05｜执行时间：2026-12-17 09:20:05 → 09:24:20 (China Standard Time, UTC+8)
> Branch：`feature/v2.0.2-firmware-security`（未动）· HEAD：`8786fb7`（未动）· 版本 2.0.1（未动）

## 1. 结论：**PASS**

10/10 专项断言 + 12 套件回归 0 失败；中止响应从**最长 40 s** 降至实测 ~210 ms（≤1 s 验收标准），成功判据未放宽。

## 2. 实际修改文件及修改内容

| 文件 | 修改内容 | SHA256（后） |
|---|---|---|
| js-app/app/core/px4boot.js | `readExact`/`readAck` 增加可选 `aborted` 参数（默认 null，向后兼容）；`chipErase({aborted})` 接线；`flashPx4` 调用处传入 `aborted`（+11/-6，本轮前无未提交改动，diff 为纯变更） | c87d72f28b697bb3af38cd80997bf2aa9d9b6be82852c8e868a273faa2e91130 |
| js-app/tools/test-v203-p205-chip-erase-abort.mjs | 新增 T01-T04 专项（10 断言） | 2a3b655d09be87fd948df021f89f94f452aa93d417d5b4cccba8ba7488389aab |

## 3. chipErase 取消响应说明（步骤 1 定位输出）

**调用链**（实际代码复核，非按报告盲改）：
```
flash.js（串口/cube 分支）→ flashPx4（px4boot.js L277）
  → bl.chipErase({ aborted })   ← 本次接线（原为 chipErase() 不接收中止）
    → send(CHIP_ERASE) → readAck(CHIP_ERASE, 40000, aborted)
      → readExact(2, 40000, aborted)
```

**定位结论（与任务书描述的差异，如实记录）**：
- 任务书称"当前等待 1000 ms 才返回"——**实际代码为 `readAck(CHIP_ERASE, 40000)`，事件驱动**：`_waitData` 在数据到达时立即唤醒（**任意应答即返回本已成立**），完全无应答才等满 40000 ms；
- **真实缺口**：`chipErase()` **完全不检查 aborted**——用户中止后流程继续干等擦除 ACK，**最长 40 s**（比任务书描述的 1000 ms 更严重）；flash.js:2444 的 `sleep(1000)` 是 DETACH 重试间隔，与本问题无关。

**修复实现**：
- `readExact` 循环内每轮检查 `aborted()`（**中止先到立即抛"用户中止"**，检测粒度 ≤100 ms = `_waitData` 上限）；
- 数据先到缓冲则照常返回、**不查中止**（应答与中止竞态按先到者结算，只结算一次——T03d 验证）；
- 超时逻辑、INSYNC/OK 判据、40000 ms 上限、命令帧格式**全部未动**。

## 4. T01-T04 测试结果（10/10 PASS，无 NOT_RUN）

| 编号 | 场景 | 结果 | 关键断言 |
|---|---|---|---|
| T01 | 任意应答立即返回 | PASS (3) | 50 ms 注入应答 → <500 ms 返回（≪40000）；成功日志照常；命令帧格式不变（0x23+EOC） |
| T02 | 完全无应答才超时 | PASS (2) | 注入 300 ms 上限 → ~300 ms 抛"响应超时"，未提前放弃 |
| T03 | 中止时立即返回 | PASS (4) | 200 ms 置中止 → ~210 ms 抛"用户中止"（≤1 s 达标，远小于 40 s）；数据先到时成功不受影响（竞态只结算一次） |
| T04 | erase 成功仍由 OK ACK 决定 | PASS (1) | 非 OK 应答（FAILED）仍判失败——成功判据未放宽 |

## 5. 专项测试与必要回归统计

- 新增专项：**10/10 PASS**
- 回归 **12 套件 0 失败**：P2-04 28、2C-4 33、2C-3 62、2C-2 59、2A 145、v201 147、v202 139、firmware-plan 40、ardupilot 108、readiness 58、smoke 18（无硬件范围）
- 语法检查：px4boot.js / link.js / flash.js OK
- **未修改**：`program` 的 writeMulti 中止频率（按任务书仅作参考，不强制）；erase 成功判据、超时上限、命令帧、互斥机制、版本号。

## 6. 工作区保护

- 执行前 27 行 porcelain → 执行后 29 行（+1 px4boot.js 进入 M、+1 新测试文件）；用户既有修改**完整保留**；
- 分支/HEAD/版本未变；无 reset/clean/checkout/commit/push。

## 7. 真实硬件验证状态

**NOT VERIFIED**——全部为 mock link 断言；真实串口上的擦除耗时、中止时序、ACK 行为待真实设备验证。Mock 通过 ≠ 真实硬件通过。

## 8. 下一项任务：P2-06（detectDfu 定时器治理）

仅列出，**不提前实施**；本轮明确不做：P2-03 整板结果 UI、真实硬件并行验证、全项目审查。

**完成后立即停止。**
