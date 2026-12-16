# 固件资产清单（V2.0.2 盘点 · 第一轮）

> 分支 `feature/v2.0.2-firmware-security`。原则：**无证据字段一律标 PENDING，不猜测**。
> 盘点范围：`js-app/`（排除 node_modules、release 构建产物）。

## 1. 仓库内固件文件盘点

**结论：仓库不含任何业务固件文件。**

- Glob `**/*.{px4,apj,bin,hex,dfu}` 命中的全部是 `node_modules` / Electron 运行时的 `.bin`（snapshot_blob 等），无 `.px4/.apj/.hex/.dfu` 业务固件。
- 因此固件资产 = **运行时三来源**，不存在"随仓库分发的固定固件集合"。

| 来源 | 入口 | 证据 |
|------|------|------|
| 操作员本地选择 | 三列固件选择器 → `parseFirmware` | flash.js L231-L245 |
| 官方在线下载 | 「官方固件」卡 → `loadReleases()` 查构建系统 → channels | flash.js L303-L305、L1451、L1615-L1621 |
| 构建产物（ST-LINK 用） | 操作员选 `.bin/.hex` 单文件 | flash.js L231-L245（stlink 过滤） |

## 2. 固件格式与可解析字段（firmware.js 证据）

统一入口 `parseFirmware(file)` [firmware.js L198-L258](../js-app/app/core/firmware.js)，按格式分流：

| 格式 | 识别依据 | 可得字段（有证据） | 证据行号 |
|------|----------|--------------------|----------|
| `.px4`（现行 JSON 包） | `meta.magic === 'PX4FWv1'` | `meta.image / image_size / version / board_id / git_identity` | L141-L163、L260-L287 |
| `.px4`（旧二进制包） | `PX4` magic | `meta` + `image` | L108-L123 |
| `.apj` | `APJFWv1` | `board_id / image_size / image_maxsize / summary / git_identity` | L166-L191 |
| `.hex/.ihex` | Intel HEX 记录 | `segments[{address,data}]`（**无 board_id、无版本**） | L198-L258 |
| `.dfu` | DFU suffix | `segments`（**无 board_id、无版本**） | L198-L258 |
| 裸 `.bin` | 兜底 | `image`（**无 board_id、无版本、无地址语义**） | L198-L258 |

**固件侧字段消费现状**：

- `meta.board_id` → 仅串口路径作 `expectedBoardId` 传给 `flashPx4`（flash.js L2515、px4boot.js L268-L285）
- `meta.version / git_identity / summary` → 仅用于界面固件卡片展示（summarizeFirmware L260-L287），**不参与任何烧录校验**
- 文件 SHA-256 / 签名：**不存在**（全仓无 hash/signature 校验固件的代码）→ V2.0.2 新增

## 3. 逐固件资产表

由于仓库无固定固件文件，下表按**可出现的固件类别**登记；具体单件固件（文件名/大小/版本）在产线现场随选择而定，**其身份信息必须由 V2.0.2 Manifest 补齐**：

| # | 固件类别 | 文件名 | 类型 | Firmware Target | 固件版本 | 构建信息 | 适用 boardId | 适用 Revision | MCU | Flash | 烧录协议 | 烧录后读取实际版本 |
|---|----------|--------|------|-----------------|----------|----------|--------------|---------------|-----|-------|----------|--------------------|
| 1 | PX4 应用 | PENDING（运行时选择/下载） | `.px4` | `meta.board_id`（有则） | `meta.version`（有则） | `meta.git_identity` | `meta.board_id` | **PENDING**（固件无 Rev 字段） | PENDING（需 Manifest） | PENDING | 串口 QGC 协议 `flashPx4` | **PENDING（无流程）** |
| 2 | PX4 Bootloader | PENDING | 裸 `.bin` | 无 | **PENDING** | **PENDING** | **PENDING（bin 无 board_id）** | PENDING | PENDING | PENDING | DFU / CubeProgrammer CLI | PENDING |
| 3 | ArduPilot 应用 | PENDING | `.apj` | `board_id` | `git_identity`（commit，非语义版本） | `git_identity/summary` | `board_id` | PENDING | PENDING | PENDING | 串口 `flashPx4`（AP 变体） | PENDING |
| 4 | HEX 应用/恢复 | PENDING | `.hex` | **PENDING（无 target 字段）** | **PENDING** | **PENDING** | **PENDING** | PENDING | PENDING | PENDING | DFU 段写入 / ST-LINK | PENDING |
| 5 | BIN 应用/恢复 | PENDING | `.bin` | **PENDING** | **PENDING** | **PENDING** | **PENDING** | PENDING | PENDING | PENDING | DFU 段 / ST-LINK / Cube CLI | PENDING |

> 表中 PENDING 项即验收清单第 1 项「建立完整固件资产清单」的待补缺口：**需要产线提供实际固件集 + 各自 Manifest**（见 firmware-security-design.md §2）。

## 4. 烧录后版本读取现状

- **不存在烧录后版本复核流程**：全仓无 `AUTOPILOT_VERSION` / `flight_sw_version` 的消费代码；`ap-telemetry.js L18-L19` 仅定义了 MAVLink 字段结构，未被烧录流程调用。
- 结论：验收项「烧录后版本复核」当前为 **PENDING（能力缺口）**，V2.0.2 需新增（设计见 security-design §10，依赖 MAVLink `AUTOPILOT_VERSION` 或 bootloader 读回，具体手段待确认 §H）。

## 5. 固件 ↔ 硬件匹配的现有能力与缺口

| 检查维度 | 现状 | 缺口 |
|----------|------|------|
| boardId（固件↔设备） | ✅ px4/apj 格式、串口路径（flashPx4） | hex/bin 无 board_id；DFU/bootloader/ST-LINK 段不查 |
| 工单型号（预期↔实际） | ✅ V2.0.1 `evaluateFlashGate` 四门禁 | ST-LINK 第五入口缺失 |
| Revision | ❌ 完全无 | 固件与设备均无 Rev 读取手段 → 需 Manifest + 现场确认（§H） |
| MCU / Flash | ❌ 完全无 | bootloader `GET_DEVICE` 可得 flashSize/mcu 类信息，未消费 |
| Firmware Target | 部分 | 依赖 `meta.board_id`，无 target 字符串与 profile 的映射校验 |
| 文件完整性（SHA-256）/ 签名 | ❌ 不存在 | V2.0.2 新增 |
