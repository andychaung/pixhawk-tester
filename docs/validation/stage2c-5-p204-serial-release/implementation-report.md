# P2-04 实施报告：Main 串口烧录资源释放治理

> 任务编号：P2-04｜执行时间：2026-12-17 09:03:09 → 09:12:20 (China Standard Time, UTC+8)
> Branch：`feature/v2.0.2-firmware-security`（未动）· HEAD：`8786fb7`（未动）· 版本 2.0.1（未动）

## 1. 结论：**PASS**

28/28 专项断言 + 11/11 套件回归通过；blLink 与 isOpen 生命周期一致、旧任务不碰新连接、原始错误不被清理异常覆盖。

## 2. 实际修改文件及内容

| 文件 | 修改内容 | SHA256（后） |
|---|---|---|
| js-app/app/core/link.js | `disconnected` 状态位 + `isOpen` 语义修正 + `close()` 幂等/失败不伪报（+26/-5，本轮前无未提交改动，diff 为纯变更） | 9f9f3e803947e4eaf5bb53956562e76efb815f780274d099c3f498c502698aff |
| js-app/app/views/flash.js | `closeBootloaderSerial(expectedLink)` 统一清理入口 + cube 路径失败清理 + 成功收尾 close 防抛错 + 按钮监听改箭头 | ecbadfa49c59d5f425ed40f45fa34e8038c3bd9e4a7a27e8246c20d0b1bb6f77 |
| js-app/tools/test-v203-p204-serial-resource-release.mjs | 新增 T01-T10 专项（28 断言） | e1d6c8d0970cde5badcae811b2037a67583c1f96fc85d0641f62895a760ba20c |

未修改：IO/Main 互斥、烧录参数/协议、其他烧录路径、版本号。

## 3. blLink 与 isOpen 生命周期修复说明

**问题（2C-1 P2-04 + 本轮定位）**：
- `closeBootloaderSerial` 先置 `blLink = null` 再 close、close 错误被吞 → **底层没关也显示已关**（虚假一致）；
- `SerialLink.close()` 吞掉 `port.close()` 错误且无条件 `port = null` → **伪报关闭成功**；
- 拔插断开后 `port` 引用仍在 → `isOpen`（`!!port`）继续显示 true（死连接）；
- 失败/中止路径不清理 cube 任务中 adopt 的串口（资源泄漏）；
- 无身份校验的清理可能让旧任务迟到动作关掉新连接。

**修复后语义**：

| 场景 | 行为 |
|---|---|
| `isOpen` | `!!port && !disconnected`——**确认断开才更新为 false**（disconnect 事件即置位） |
| `close()` 成功 | `port = null` → isOpen=false，emit closed |
| `close()` 失败且无断开证据 | **throw** `串口关闭失败：<原因>`，**保留 port**（isOpen 仍 true，可重试）——不伪报 |
| `close()` 时已确认断开 | 视为已关闭 → 摘 port（合法状态更新），不抛错 |
| 重复 close | 幂等：无 port 直接返回，零副作用 |
| `closeBootloaderSerial(expectedLink)` | ① 幂等；② 身份不符（旧任务迟到）直接返回**不碰新连接**；③ **close 成功才摘 blLink 槽**（失败保留真实状态并 throw） |
| cube 路径（任务中 adopt 的连接） | adopt 后整体包 try：**失败/中止 → 按身份清理**（`blLink === adoptedLink` 才关）；成功 runAfter 收尾 close 失败仅 warn **不改判成功** |
| serial 分支（用户手动连接） | 失败/中止**保留**用户连接（快速重试入口不变）；成功 runAfter 收尾 close 失败仅 warn |
| 清理异常 vs 原始错误 | 清理在前、`throw err`（原始错误）在后；清理失败仅 `log('warn' …不影响原始错误…)`——**原始异常不丢失** |
| 资源所有者 | 任务前连接 = 用户资源（保留）；cube 任务中 adopt = 任务资源（失败必清）——以 `adoptedLink` 身份标记区分 |

## 4. T01-T10 测试结果（28/28 PASS，无 NOT_RUN）

| 编号 | 场景 | 结果 | 方式 | 关键断言 |
|---|---|---|---|---|
| T01 | 正常完成释放一次 | PASS (5) | 动态 | 底层 close 恰一次；重复关闭零副作用 |
| T02 | startFlash 启动失败清理 | PASS (4) | 静态 | adoptedLink 身份标记、失败按身份清理、门禁在保护范围内 |
| T03 | 烧录中途异常 | PASS (1) | 静态 | 统一清理 + 重抛原始错误（正则匹配 catch 结构） |
| T04 | 用户中止不提前确认关闭 | PASS (3) | 动态 | close 失败前 isOpen 保持 true，按真实结果上报 |
| T05 | 串口意外断开 | PASS (4) | 动态 | 断开即 isOpen=false；收尾关闭恰好一次、再清理幂等 |
| T06 | close 操作失败 | PASS (4) | 动态 | 明确抛错不伪报、保留真实状态、恢复后重试成功 |
| T07 | 重复清理 | PASS (1) | 动态 | 三轮清理底层仍只关一次 |
| T08 | 旧任务迟到事件 | PASS (2) | 静态 | 身份校验拒绝误清；成功且同一连接才摘槽 |
| T09 | 原始异常与清理异常并存 | PASS (3) | 静态 | 清理失败仅附加记录、清理在前重抛在后、成功判定不被收尾清理改写 |
| T10 | 失败后重新启动 | PASS (3) | 动态 | 旧资源残留不阻塞新连接、迟到清理不碰新连接、正常收尾 |

**方式边界**：SerialLink 生命周期为**动态 Mock**（mock WebSerialPort）；flash.js 闭包层为**静态源码断言**（闭包 UI 无法离线动态仿真）。

## 5. 专项测试与必要回归统计

- 新增专项：**28/28 PASS**
- 回归 **11 套件 0 失败**：2C-4 DFU 超时 33、2C-3 互斥 62、2C-2 取消 59、2A 任务管理 145、v201 147、v202 139、firmware-plan 40、ardupilot 108、readiness 58、smoke 18（无硬件范围）
- 语法检查：link.js / flash.js OK

## 6. 工作区保护

- 执行前 25 行 porcelain → 执行后 27 行（+1 link.js 进入 M、+1 新测试文件）；用户既有修改**完整保留**；
- 分支/HEAD/版本未变；无 reset/clean/checkout/commit/push。

## 7. 真实硬件验证状态

**NOT VERIFIED**——全部为 Mock/静态断言；未连接真实串口设备、未执行真实烧录；WebSerial 实际断开/close 错误行为待真实设备验证。Mock 通过 ≠ 真实硬件通过。

## 8. 下一项任务：P2-05（chipErase 取消响应优化）

仅列出，**不提前实施**；同列本轮明确不做：P2-06 detectDfu 定时器治理、P2-03 整板结果 UI、真实硬件并行验证、全项目审查。

**完成后立即停止。**
