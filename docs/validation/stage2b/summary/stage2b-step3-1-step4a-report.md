# V2.0.3 Stage 2B — Step 3.1 + Step 4A Report

## 1. 执行环境

- 执行时间及 Windows 时区：2026-12-16 15:25–15:45 (China Standard Time, UTC+8)
- Windows 版本：Windows 11 家庭版 中文版 Build 26300
- Node.js 版本：v24.14.1（哈希用 `crypto.createHash('sha256')` 流式读取，针对原始字节）
- Git Branch：`feature/v2.0.2-firmware-security`（与预期基线一致）
- Git HEAD：`8786fb7e07fecd6845b310ff9efc7b5c5f434e74`（与预期基线一致）
- App Version：`2.0.1`（未修改）
- 执行性质：证据归档与资料只读审查；**未进行任何新的硬件探测、USB 枚举或设备访问**

## 2. Step 3.1 — 状态：**PASS**

- G6 文件定位：**3/3**（经实际文件系统确认，非按文件名推测）
  - `summary/G6-integrity-review-2026-12-16.md`（5305 B）
  - `summary/G6-integrity-review-2026-12-16.json`（2891 B）
  - `summary/G6-independent-verify.log`（2379 B）
- SHA-256 计算：**3/3**（Node 流式，原始字节，无格式化/换行转换）
  - md → `b8042ad4264009343225cbcba009ac894ae8adb72828df024b8d509aef098a53`
  - json → `cec58c51c31610fed553e1a1de0b49655744cb96014803b5470ef6623a044a70`
  - log → `7a9ed653752e4a67b2c7af349e1015fe9a811974a85dce24d76064a5a808772e`
- JSON 解析：成功，`g6Conclusion=PASS`、`hashReview(match/mismatch/missing)=10/0/0`
- 报告一致性：md 结论 `G6：PASS`、json `PASS`、log `G6-A 结论: PASS / MATCH: 10` —— **无未解释冲突**
- 新清单路径：`docs/validation/stage2b/summary/G6-output-hashes.sha256`（**仅含 3 个目标文件，不含自身**）
- 原始清单是否变化：**否** —— `evidence-hashes.sha256` 执行前后 SHA-256 均为 `cc1ae25845062ba1b71a951d291ad7bf356982b9c4cc48343a116987f5b12bbe`，仍为 10 条，未追加、未重排、未修改

## 3. Step 4A — 状态：**PASS**（资料审查完成；不等于 G1/G2 关闭）

- 设备 A（`VID_0C45&PID_6747&MI_02`）已证实信息：VID/PID、MI（仅作为 2026-12-16 实测记录值，`board-identification.txt` L12）；已记录：名称 "USB DFU"（历史描述，0C45=沁恒 WCH 非 STM32 ROM DFU）
- 设备 A 缺失信息：Manufacturer、Product、Serial Number（均**无现有证据**）、实际用途与所属板卡（**待用户确认**）
- 设备 B（`VID_3185&PID_0035` COM4）已证实信息：VID/PID（L16）；已记录：COM4 端口（非永久身份）、名称 "USB 串行设备"
- 设备 B 缺失信息：Manufacturer、Product、Serial Number、接口类型（**无现有证据**）、实际用途与所属板卡（**待用户确认**）
- 字段状态统计：设备 A 已证实 2 / 已记录 1 / 待确认 2 / 未知 3；设备 B 已证实 1 / 已记录 1 / 待确认 2 / 未知 4；关联硬件全局 5 字段（待确认 1、未知 4）
- G1 状态：**OPEN**（缺样机实物对应、型号 Revision、板卡唯一标识、探测命中记录）
- G2 状态：**OPEN**（两台用途未分别确认；Manufacturer/Product/Serial 无记录）
- 重要限定："其中之一是工程样机"仅为**已记录的用户陈述**，未归属到具体设备，未升级为身份确认

## 4. 工作区保护

- 原有修改是否保留：**是**（执行前后均 5 M + 11 untracked，与执行前快照一致）
- 新增文件：4 个（均经执行前"不存在"确认，无覆盖）
  - `summary/G6-output-hashes.sha256`
  - `summary/stage2b-step3-1-step4a-report.md`（本文件）
  - `environment/device-identity-review.md`
  - `environment/device-identity-gaps.json`
- 业务源码修改数量：**0**（main.js / preload.js / flash.js 零写入）
- 硬件操作数量：**0**（未运行 STM32_Programmer_CLI、未访问 COM4/USB/ST-LINK、未做 NRST/Boot/供电操作）
- 是否发生覆盖或删除：**否**（原始 10 项清单、既有证据与报告全部原样）

## 5. 未解决问题

- 问题：两台设备 Manufacturer/Product/Serial 及用途、板卡对应关系无任何现有证据；样机↔设备对应关系缺失。
- 影响：G1/G2 无法关闭；2B-1 NOT VERIFIED、2B-3 BLOCKED 状态不变。
- 需要用户确认的事项（供 Step 4B 清单）：
  1. 两台设备分别的实际用途，哪一台是工程样机；
  2. 工程样机准确型号、Revision、板卡唯一标识；
  3. 每台设备的 Manufacturer/Product/Serial（实物标签或现场枚举）；
  4. 设备与 IO/Main Processor 或其他接口的对应关系。

## 6. 最终结论

- Step 3.1：**PASS**
- Step 4A：**PASS**（资料审查完成；G1/G2 保持 OPEN——资料审查不能关闭，需 Step 4B 用户确认与另行授权的现场验证）
- Stage 2B 总体状态：**尚未完成**——2B-1 NOT VERIFIED / 2B-2 无硬件 PASS（仅 18/18 冒烟范围）/ 2B-2 设备相关 NOT VERIFIED / 2B-3 BLOCKED / G1~G5 OPEN / G6 PASS（范围不扩大）——全部保持不变
- 下一步建议（按任务书顺序单独评估，本轮不自动执行）：Step 4B 用户确认设备身份 → Step 5 G3 恢复预案 → Step 6 G4 硬件资料 → Step 7 G5 NRST 评估 → Step 8 重新评估真实验证启动条件
