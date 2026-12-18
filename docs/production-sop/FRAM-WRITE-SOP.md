# 产线 SOP：FRAM 持久化写入（param save）操作规程

> 计划：《Pixhawk Tester v2.0.2 最终验收整改计划》第八节（阶段 6 · REM-07）
> 建立日期：2026-12-18 · 适用：PX4 路线「FRAM 写通路自检 (param save→复读)」检测项（`storage:write`）
> **风险声明：`param save` 不是普通读取操作，会把当前全部参数持久化写入 FRAM。不得绕过默认关闭和二次确认机制。**

## 一、安全门（工具侧已实现并测试锁定）

| 门 | 实现 | 锁定测试 |
|---|---|---|
| 默认关闭 | `storage:write` 检测项 `default: false`、`required: false`，不进默认检测选择 | `test-safety-guards.mjs`、`audit-static.mjs` 18.1-9 |
| 二次确认 | 批量检测与单项复测执行前均弹出 `confirmPersistentWrite` 显式确认（danger 样式，写明"不是只读操作"） | `test-safety-guards.mjs`（两处调用在位） |
| 取消即不写 | 取消后记录「操作员取消 FRAM 写通路…；未执行 param save」并终止，不执行任何写命令 | `test-fram-sop.mjs` |
| 盲写保护 | 写前快照（bsondump）不健康/无输出/命令缺失 → **不执行 param save**（FAIL/WARN + `persistentWrite:false`） | `test-fram-sop.mjs`（save 调用次数=0 断言） |
| 写后复核 | `param save` 后**两次独立读回**，字节数与节点清单完全一致才 PASS，否则 FAIL | `test-fram-sop.mjs` |
| 授权日志 | 确认通过后日志记录「操作员已确认 FRAM 持久化写入…——授权签署与记录见产线 FRAM SOP」 | `test-fram-sop.mjs`（静态） |

**禁止事项：**

1. 不得为提高检测覆盖率默认勾选 `storage:write` 或删除/绕过确认弹窗；
2. 不得删除本 SOP 或放宽测试判据以获得 PASS；
3. **产线若要求完全禁止持久化写入：保持 FRAM 检测项关闭**，不执行本 SOP 第 6 步，
   FRAM 写通路结论保持未测（不以读通路 PASS 冒充写通路已验）。

## 二、操作八步（计划 8 步表 · 工具与人工分工）

| # | 步骤 | 执行方 | 操作要求 |
|---|---|---|---|
| 1 | 确认板卡型号及序列号 | 人工 | 核对实物与工单；记录于检测报告 board 字段 |
| 2 | 读取并保存当前参数快照 | 工具 | 检测项自动执行写前 `bsondump` 快照并入 `evidence.snapshot`；**操作员确认快照可读后才继续** |
| 3 | 确认是否允许持久化写入 | 人工+工具 | 默认不允许；仅当本工位确需写通路验证时，由操作员在弹窗点「确认写入并检测」 |
| 4 | 检查供电稳定 | 人工 | 确认供电电压在板卡额定范围、连接可靠、无接触不良（写入中断电可能损坏参数区） |
| 5 | 由授权人员明确确认 | 人工 | 产线班组长/授权工程师签署（纸质或工单系统）；工具日志记录操作员确认时刻 |
| 6 | 执行测试 | 工具 | 执行 `param save` → 记录输出行数与错误行（`evidence.save`） |
| 7 | 重新读取参数并比较 | 工具 | 两次独立 `bsondump` 读回，字节数与节点清单一致才 PASS（`evidence.reread1/reread2`） |
| 8 | 记录执行结果、授权人和异常 | 人工+工具 | 结果与异常由工具写入检测报告与日志（`evidence.phase`：snapshot/save/reread/verified）；**授权人由第 5 步签署记录归档** |

## 三、异常处置

| 现象 | 判定 | 处置 |
|---|---|---|
| 快照打不开 / bsondump 无输出 | FAIL/WARN，**不写** | 检查 FRAM 挂载与链路，禁止跳过快照直接写 |
| `param save` 输出含 failed/error | FAIL（`evidence.saveFailedLines`） | 查供电与参数区；不得立即重试盲写 |
| 写后读不回完整包 | FAIL（`evidence.reread1`） | FRAM 写/读通路缺陷，隔离板卡，转维修 |
| 两次读回不一致 | FAIL（`evidence.reread1/2` 均在档） | 落盘不稳定，隔离板卡；保留报告证据 |
| 确认弹窗被取消 | 不写入 | 日志已记录；如需验证写通路，重新按本 SOP 走第 3~8 步 |

## 四、证据归档

- 检测报告 JSON：`items[storage:write].evidence`（snapshot / save / reread1 / reread2 / phase / persistentWrite）；
- 运行日志：确认行、取消行、检测结论行（含时间戳）；
- 授权签署：本 SOP 第 5 步记录，与报告一并归档，满足计划第 8 步「记录执行结果、授权人和异常」。
