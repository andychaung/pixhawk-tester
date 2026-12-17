# Stage 2B 三层验证状态记录

> 记录时间：2026-12-16（China Standard Time, UTC+8）
> 基线：Git HEAD `8786fb7e07fecd6845b310ff9efc7b5c5f434e74` · App 2.0.1 · 分支 `feature/v2.0.2-firmware-security`
> 状态四态定义见 README「归档约束 2」：PASS / FAIL / NOT VERIFIED / BLOCKED。

## 三层结论

| 层 | 结论 | 依据 | 证据 |
|---|---|---|---|
| **2B-1 真实 CLI 取消** | **NOT VERIFIED** | 尚无可确认身份的目标设备（G1/G2）和恢复方案（G3），不能证明真实 CLI 取消链路有效。CLI v2.24.0 已安装是环境条件，不是验证证据 | 无（未执行） |
| **2B-2 真实 Electron IPC** | **PARTIAL PASS** | **无硬件组：18/18 断言 PASS**（2026-12-16 14:42 CST，两轮真实 Electron 启动/取证/关闭）。**设备相关组：NOT VERIFIED**（真实 CLI spawn/取消、双任务进度事件、结果聚合均未执行） | `electron-ipc/smoke-2026-12-16-064236.json` + `.log`（哈希见 `evidence-hashes.sha256`）；两次测试工具缺陷的失败记录 `smoke-2026-12-16.json`、`smoke-2026-12-16-063807.*` 一并保留 |
| **2B-3 Pixhawk 并行烧录** | **BLOCKED** | G1~G5 全部 OPEN：设备身份、恢复方案、硬件资料缺失，NRST 共线风险未标定。存在已确认的阻断条件，不能安全执行 | 无（禁止启动） |

## 阶段性总判定

**Stage 2B 尚未完成；无硬件 Electron IPC 冒烟子项通过。其余真实设备验证维持原状态。**

## 证据范围限定（不得扩大）

- 2B-2 无硬件组 18/18 PASS 仅证明：preload 注入完整（31 API）、页面加载、`app:info` 真实 IPC 往返、`abortCubeBootloader(不存在任务)` 幂等契约、`cube:progress` 订阅/退订与安静期零伪造事件、窗口关闭进程清理（两轮）。
- **不证明**：真实 CLI 可取消；`cube:progress` 在两个真实任务同时运行时不串线；真实 IO/Main 双任务正确聚合；取消一个任务不影响另一个真实任务。
- `not_running` 只表示"没有找到需要取消的任务"，**不表示**真实 CLI 进程曾运行并成功停止，**不得**作为真实取消成功证据。

## 执行边界（详见 README 冻结表）

允许：证据包归档与哈希记录、无硬件冒烟结果复核、不涉硬件的只读代码审查。
暂停：真实 CLI 破坏性取消、设备相关 IPC 验证、Pixhawk 单路真实烧录。
禁止/阻断：Pixhawk IO/Main 并行（BLOCKED）、NRST/Boot/供电时序调整（禁止）。

## 哈希复核状态

`evidence-hashes.sha256` 为归档时本机计算的记录值；用户尚未独立重新计算，用户侧复核状态 = **未复核**（可按清单随时复算比对）。
