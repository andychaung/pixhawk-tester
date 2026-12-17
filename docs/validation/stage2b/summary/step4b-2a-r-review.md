# Step 4B-2A-R 身份 JSON Schema 与证据结构兼容性只读复核

> 执行时间：2026-12-16 17:35 (China Standard Time, UTC+8) · 执行人：Codex · **只读复核**
> Branch：`feature/v2.0.2-firmware-security` · HEAD：`8786fb7e07fecd6845b310ff9efc7b5c5f434e74` · App 2.0.1
> 执行前工作区：20 行 porcelain · 执行后：20 行 porcelain（一致）

## 结论：**PASS**（14 项检查 / 0 失败；首轮 1 项断言缺陷已修正并披露）

## 一、Schema 检查（4B2AR-01）

| 检查 | 结果 |
|---|---|
| schemaVersion 2 定义 | **文件内自声明**（`schemaVersion: 2` + `evidenceSchema` 5 个描述字段）——**项目无正式 schema 文件、无校验器、无读取代码**（见下方说明） |
| 原有 Schema | 项目中不存在身份 JSON 的正式 schema。`profile-store.js:78` / `test-v201-profiles.mjs:208` 的 `schemaVersion` 属 **PROFILE_SCHEMA_VERSION（V2.0.1 profiles）**，与身份 JSON 无关，不混淆 |
| 校验器兼容性 | 无业务校验器消费身份 JSON → **无代码层冲突**；约束靠文档约定（风险见结论区） |
| 历史数据兼容性 | `device-identity-gaps.json` 保持 `schemaVersion: 1` 原状（4A 快照只读）；v1/v2 两文件并存、职责分离（快照 vs 现行），**无迁移需求** |
| JSON 消费位置 | 全库 Grep：**代码库（js-app/）零消费方**；4 个文档引用方（step4b-1r-review.json、device-board-mapping.md、README、review.md）全部存在且可解析 |
| 字段语义变化 | 状态枚举 4 态与语义**未变**；`evidence` 元素 string→object 是**结构升级**，唯一历史消费方（4B-1R 检查脚本）只断言 `Array.isArray`（元素类型未约束）且已删除 → 无残留假设 |
| **结论** | **兼容（PASS）**——但 schemaVersion 2 仅自声明、无强制约束，属已知限制（本轮不修 schema，按任务书报告） |

## 二、证据质量检查（4B2AR-02）

| 指标 | 数量 |
|---|---|
| confirmed 字段 | **5**（A.vidPid、A.mi、B.vidPid、B.actualPurpose、prototype.model） |
| 有直接证据 | **5 / 5** |
| 证据条目：user_statement | 6 |
| 证据条目：historical_record | 7 |
| 证据条目：physical_label | **0**（本轮零实物资料——未把任何陈述标为实物验证） |
| 缺失证据的 confirmed | **0** |
| 证据结构违规（缺 source/observedAt/recordedBy/description 或类型非法） | **0** |
| unknown 字段 value≠null | **0**（全部保持 null + note 说明所需证据） |

## 三、设备关联矩阵（4B2AR-03）

- 设备 A → 样机：`pending_user_confirmation`（无证据，关闭=设备标签/关联资料）✅ 独立记录
- 设备 B → 样机：`pending_user_confirmation`（仅用途陈述，**不证明物理对应**）✅ 与用途分离
- 设备 B → 具体接口：`pending_user_confirmation`（用途 confirmed、接口名 unknown，两字段分离）✅
- 样机 → Revision：`pending_user_confirmation`（model confirmed ≠ Revision 确认）✅ 未扩大
- 样机 → IO/Main MCU：`pending_user_confirmation`（IO=Stage1 UNKNOWN、Main=设计示例不可用）✅
- JSON `boardMapping` 5 条 = md 表格 5 行，每条含状态/证据/关闭条件 ✅

## 四、G1/G2 复核（4B2AR-04）

- **G1 = OPEN**：5 项逐条（型号✓ / Revision✗ / 板卡唯一标识✗ / 样机对应✗ / 处理器身份✗）——「仅 1 项满足」
- **G2 = OPEN**：4 项逐条（A 用途✗ / B 用途△ / 标识字段✗ / 板卡关联✗）——「0 项完全满足」
- 计数仅作进度展示，逐条条件均有明确、稳定的定义（关闭条件文本在 README 追踪表与 JSON reason 中可验证）
- Serial 缺失有独立风险说明（g2Reason「缺失原因已记录，不虚构」）；两台 Serial 实测均 `unknown/null`，无虚构替代值 ✅

## 五、过程披露：首轮检查失败记录

- 首轮 `4B2AR-04a` = **FAIL**：检查脚本正则断言字面 `1/5`、`0/4`，而 reason 采用逐条文字表述（「5 项仅 1 项满足」）——**属检查脚本断言缺陷，非数据缺陷**。
- 修正断言为「逐条条件关键词 + 满足计数表述」后重跑：14/14 PASS。原始首轮结果保留于本节文字记录（临时结果文件已被终版覆盖，故以本节为准）。

## 六、文件与工作区

- 新增：`summary/step4b-2a-r-review.md`、`summary/step4b-2a-r-review.json`（本报告）
- 修改：无（身份 JSON/README/mapping 均只读）· 删除：无（仅清理临时检查脚本）
- 业务源码修改：**0** · 硬件操作：**0** · 历史快照 gaps.json：未覆盖（schemaVersion=1 复核通过）

## 七、结论

- 本轮结果：**Step 4B-2A-R = PASS**（schema/证据/矩阵/G1G2 四组检查全过）
- 已知限制（不修，按任务书报告）：schemaVersion 2 仅文件内自声明，项目无正式 schema/校验器；建议后续在获得授权时补一个最小 JSON Schema 文件。
- 未执行：G3/G4/G5、现场资料登记（U-01~U-07 待用户提供）、任何硬件操作
- 停止点：**是**——完成后停止，不修改 schema 或业务源码，不自动进入 4B-2A-D 或 G3
