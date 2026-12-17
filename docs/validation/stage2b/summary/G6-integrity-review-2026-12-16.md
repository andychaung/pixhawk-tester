# G6 证据完整性复核报告（2026-12-16）

## 执行信息

| 项 | 值 |
|---|---|
| 执行时间 | 2026-12-16 15:25:25 (China Standard Time, UTC+8)；哈希复核 UTC 2026-12-16T07:25:25.215Z |
| 执行工具 | Node.js v24.14.1 `crypto.createHash('sha256')`（**独立于清单生成端** PowerShell `Get-FileHash`）；PowerShell 5 只读检查 |
| 执行人 | Codex（G6 只读复核，未运行任何真实设备测试） |
| Git 分支 | `feature/v2.0.2-firmware-security`（与基线一致） |
| HEAD | `8786fb7e07fecd6845b310ff9efc7b5c5f434e74`（与基线一致） |
| 版本号 | `2.0.1`（未修改） |
| 工作区 | 执行前 5 M + 11 untracked，与基线预期一致；执行后新增仅本目录 3 个 G6 输出文件（位于已 untracked 的 `docs/validation/` 内），业务源码零修改 |
| 复核范围 | `summary/evidence-hashes.sha256` 全部条目 + 证据索引（README / three-layer-status / smoke JSON）一致性 |

## G6-A 独立哈希复核结果

清单条目总数：**10**

| 指标 | 数量 |
|---|---|
| **MATCH** | **10** |
| MISMATCH | 0 |
| MISSING | 0 |
| INVALID_MANIFEST_ENTRY | 0 |
| INVALID_PATH（越界/异常路径） | 0 |
| 重复路径 | 0 |
| 未被清单覆盖的证据文件 | 0 |
| 异常总数 | **0** |

逐文件明细（相对路径 / 大小 / 清单 SHA-256 = 实际 SHA-256）：

| 状态 | 相对路径 | 大小(B) | SHA-256（16 位前缀，全值见 log） |
|---|---|---|---|
| MATCH | docs/validation/stage2b/electron-ipc/smoke-2026-12-16.json | 1725 | `bab1a867eea35c09…` |
| MATCH | docs/validation/stage2b/electron-ipc/smoke-2026-12-16.log | 264 | `cea5a3411d8b8b77…` |
| MATCH | docs/validation/stage2b/electron-ipc/smoke-2026-12-16-063807.json | 1966 | `9b9a040f4531ab63…` |
| MATCH | docs/validation/stage2b/electron-ipc/smoke-2026-12-16-063807.log | 264 | `4d054d1576f98c2e…` |
| MATCH | docs/validation/stage2b/electron-ipc/smoke-2026-12-16-064236.json | 3908 | `64285e65c422d1e7…` |
| MATCH | docs/validation/stage2b/electron-ipc/smoke-2026-12-16-064236.log | 264 | `aaf58e8f7e61d1d4…` |
| MATCH | docs/validation/stage2b/environment/board-identification.txt | 2361 | `99104f96e07d1286…` |
| MATCH | docs/validation/stage2b/environment/git-status-snapshot.txt | 2210 | `f75959e9fee33b88…` |
| MATCH | docs/validation/stage2b/environment/host-and-tool-versions.txt | 1164 | `83e67440e9bc0809…` |
| MATCH | docs/validation/stage2b/environment/recovery-procedure.md | 1862 | `0e294f55803ab7ff…` |

**失败记录保留检查（任务书 3.7）**：首轮失败 `smoke-2026-12-16.json/.log`、二轮失败 `smoke-2026-12-16-063807.json/.log` —— 4/4 文件存在且在清单中，未被删除或覆盖。**OK**

未自动修复任何哈希；清单原样保留。

## G6-B 证据索引一致性检查结果

| 检查项 | 结果 |
|---|---|
| 测试时间及时区（UTC + China Standard Time UTC+8 双记录） | PASS（`executedAt.utc/cst/timezone`） |
| Git HEAD / App 2.0.1 / Electron 45.2.3 | PASS（JSON `environment` 与基线一致） |
| R1、R2 两轮记录 | PASS（`rounds: 2`） |
| 每轮 9 项断言、共 18 项 | PASS（ID：R1-01/01b/02…08 + R2 同构，`assertions:18, passed:18`） |
| preload 31 API 记录 | PASS（`缺失:[]`，31 项清单与 preload.js 一致） |
| `app:info` 真实 IPC 往返 | PASS（R1-05/R2-05 含返回值 version/electron/chrome/node） |
| `abortCubeBootloader` not_running 幂等契约 | PASS（R1-06/R2-06：`{stopped:true,reason:'not_running'}`） |
| `cube:progress` 订阅/退订 + 安静期 0 事件 | PASS（R1-07/R2-07） |
| 窗口关闭进程清理 | PASS（R1-08/R2-08 code=0） |
| 失败记录完整保留 | PASS（两份 FAIL JSON：6 项/8 项断言，conclusionType=FAIL） |
| 文档引用路径可定位 | PASS（索引路径缺失数 = 0：smoke JSON/LOG、evidence-hashes、environment 4 件、Stage1 报告相对引用均命中） |
| `not_running` 语义保留 | PASS（README L34-36、three-layer L23：仅表示未找到任务，不代表进程曾运行并停止，不得作为真实取消证据） |
| 18/18 范围限定保留 | PASS（README L37-41、three-layer L21-22：不证明真实 CLI 取消/双任务不串线/真实聚合/互不影响） |

## 最终 G6 四态结论

# **G6：PASS**

依据（判定规则第 6 节）：全部应归档文件存在（10/10），哈希全部一致（MATCH 10 / MISMATCH 0 / MISSING 0 / INVALID 0），证据索引完整（路径缺失 0、语义边界完整），两次失败记录完整保留，无未解释异常。

## 未验证事项与限制（不得扩大解释）

1. 本结论**仅覆盖归档完整性与索引一致性**，不构成任何真实硬件验证——2B-1 NOT VERIFIED、2B-2 设备相关组 NOT VERIFIED、2B-3 BLOCKED 均**不因本报告改变**（任务书第 10 节冻结状态）。
2. 哈希为归档记录值与独立复算的双向一致；**用户侧独立复核**仍待用户自行按清单复算（此前标注的"未复核"状态由本报告的独立工具复核部分补强，但用户本人复算未执行）。
3. 未重新运行任何冒烟或设备测试；未修改业务源码、版本号、判据；未执行 checkout/reset/clean/stash/commit/push。
4. G1~G5 保持 OPEN；关闭仍需各自的真实证据（追踪表见 README）。
