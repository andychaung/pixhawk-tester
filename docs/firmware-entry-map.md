# 固件烧录入口地图（V2.0.2 盘点 · 第一轮）

> 分支 `feature/v2.0.2-firmware-security`，基于 V2.0.1（`c9eafa0`）。
> 本轮只盘点、不改业务代码。行号以本分支当前代码为准。
> V2.0.1 门禁现状：`evaluateFlashGate` 来自 `app/profiles/index.js`。

## 0. 总览

| # | 入口 | 触发 | 门禁状态（V2.0.1） | 执行函数 |
|---|------|------|--------------------|----------|
| 1 | DFU 手动 | 「开始烧录」(DFU 列) | ✅ dfu-rom 芯片级 | `flashDfu` / `flashCubeThenSerial` |
| 2 | 自动烧录 | 2.5 s 轮询 DFU 插入 | ✅ dfu-rom 芯片级 | 复用 `startFlash({auto:true})` |
| 3 | 串口手动 | 「开始烧录」(串口列) | ✅ bootloader 全量 | `flashPx4` |
| 4 | Cube 产线 | DFU 列双固件 + 已装 CubeProgrammer | ✅ dfu-rom + 串口阶段 bootloader 全量 | CubeProgrammer CLI → `flashPx4` |
| 5 | **ST-LINK（附带发现）** | 「烧录 ST-LINK」 | ❌ **无任何门禁** | `native.flashStlink` → main.js CLI |

## 1. 入口 1：DFU 手动烧录

- **入口函数**：`dfuStartBtn` click → `startFlash({ channel: 'dfu' })`
  - 按钮定义 [flash.js L413](../js-app/app/views/flash.js)，绑定 [L2620](../js-app/app/views/flash.js)，主体 [startFlash L2420](../js-app/app/views/flash.js)
- **固件获取**：`laneFiles.dfu.boot / laneFiles.dfu.app`（[laneFiles L34](../js-app/app/views/flash.js)）；选择时 `parseFirmware`（[L231-L245](../js-app/app/views/flash.js)）；DFU 段由 `buildDfuSegments()` [L1969](../js-app/app/views/flash.js) 构造
- **设备身份获取**：`dfuInfo = describeUsb(dev)`（`detectDfu` [L820](../js-app/app/views/flash.js)）——只有 **VID:PID / serial / trusted**，无 boardId
- **是否调用 identify()**：否（间接经 `evaluateFlashGate({stage:'dfu-rom'})`，[L2453](../js-app/app/views/flash.js)，只做芯片级校验，identity=null）
- **boardId 检查**：❌ ROM DFU 阶段不可得
- **Revision 检查**：❌　**MCU 检查**：❌　**Firmware Target 检查**：❌（固件侧 `meta.board_id` 只在串口阶段被 `flashPx4` 校验）
- **最终执行**：`useCubeFlow` 为真 → 入口 4；否则 `flashDfu(...)`（[L2490 附近](../js-app/app/views/flash.js)）
- **绕过路径**：按钮不经 `maybeAutoFlash`，但仍在 `startFlash` 内过 dfu-rom 门禁，无绕过；**薄弱点在门禁粒度（芯片级≠型号级）**

## 2. 入口 2：自动烧录

- **入口函数**：`maybeAutoFlash()` [L901](../js-app/app/views/flash.js)，由 DFU 轮询（[L875](../js-app/app/views/flash.js)）在 `autoFlashArmed` 时触发
- **固件获取**：同入口 1（DFU 列），且要求 `lastFirmwareChangeAt` 超过 4 s、`bootFile||px4File` 齐备
- **设备身份获取**：`dfuInfo.vidPid`
- **identify()**：否；**门禁** `evaluateFlashGate({stage:'dfu-rom'})` [L911](../js-app/app/views/flash.js)，不放行即 `autoFlashArmed=false` 并提示
- **boardId / Revision / MCU / Target**：❌（与入口 1 相同，识别推迟到串口阶段）
- **最终执行**：`startFlash({ auto: true })` → 与入口 1/4 汇合
- **绕过路径**：无独立执行路径（复用 `startFlash`）✅；`autoFlashDismissed`/冷却只影响武装状态，不构成安全绕过

## 3. 入口 3：串口手动烧录

- **入口函数**：`serialStartBtn` click → `startFlash({ channel: 'serial' })`（绑定 [L2621](../js-app/app/views/flash.js)）
- **固件获取**：`laneFiles.serial.app`；`serialImage()` 限制 `.px4/.apj/.bin`
- **设备身份获取**：连接时 `identifyAdoptedLink(port)` [L1132](../js-app/app/views/flash.js)（GET_SYNC+GET_DEVICE）→ `applyDeviceInfo` [L1160](../js-app/app/views/flash.js) 写入 `idState.info.boardId`
- **identify()**：✅ 门禁内直接调用（`stage:'bootloader'`，[L2472](../js-app/app/views/flash.js)），先 `await blIdentifyTask`
- **boardId 检查**：✅（主依据）　**Revision**：❌　**MCU**：❌（`idState` 只有 vid/family/label）
- **Firmware Target 检查**：部分——`expectedBoardId = meta.board_id`（[L2515](../js-app/app/views/flash.js)）由 `flashPx4` 内比对（[px4boot.js L268-L285](../js-app/app/core/px4boot.js)）；**hex/bin 无 board_id 则不校验**
- **最终执行**：`flashPx4(blLink, image, ...)` [L2518](../js-app/app/views/flash.js)
- **绕过路径**：无其它串口执行点；识别失败（`idState.info` 空）→ 门禁判 unknown 阻止 ✅

## 4. 入口 4：Cube 产线烧录（DFU → bootloader → 串口）

- **入口函数**：`startFlash` dfu 分支判定 `useCubeFlow`（[L2480 附近](../js-app/app/views/flash.js)）→ `flashCubeThenSerial(started)` [L2122](../js-app/app/views/flash.js)
- **固件获取**：`bootBinary()`（bootloader）+ `serialImage()`（应用），要求 `bootFile && px4File && format!=='apj'`
- **设备身份获取**：DFU 阶段 `dfuInfo.serialNumber`（选靶用）；串口阶段 `adoptBootloaderLink` [L2257](../js-app/app/views/flash.js) 后 `identifyAdoptedLink`
- **identify()**：✅ 串口阶段（[L2273 门禁](../js-app/app/views/flash.js)，先等/补跑识别任务）
- **boardId 检查**：✅（门禁 + `flashPx4 expectedBoardId` 双层）　**Revision**：❌　**MCU**：❌
- **Firmware Target**：固件 `meta.board_id ↔ 设备 boardId`（`flashPx4` 内）；bootloader 段经 main.js `cube:flash-bootloader` [main.js L793-L923](../js-app/main.js) 写入，**无身份校验**（CLI 只认文件+地址）
- **最终执行**：CubeProgrammer `-w/-v/-g` → 串口 `flashPx4` [L2263](../js-app/app/views/flash.js)
- **绕过路径**：**bootloader 段写入（CLI）发生在串口身份门禁之前**——若串口阶段被门禁拦下，bootloader 已写入（半更新状态，非安全绕过但属一致性风险）

## 5. 附带发现：ST-LINK 通道 = 第五入口（无门禁）

- **入口**：`stlinkStartBtn` [L418](../js-app/app/views/flash.js) → `startStlinkFlash` [L2329](../js-app/app/views/flash.js) → `window.native.flashStlink` [L2375](../js-app/app/views/flash.js) → main.js `cube:flash-stlink`
- **身份**：`detectStlink` [L1916](../js-app/app/views/flash.js) 只枚举探针 sn，**不读目标板 boardId**
- **门禁**：**未调用 `evaluateFlashGate`，无 identify、无 boardId/Target 校验**
- **固件**：单文件 `.bin/.hex`，**无 `meta.board_id`，hex/bin 均不参与板型比对**
- 结论：ST-LINK 是当前唯一可完全绕过 V2.0.1 身份门禁的烧录路径，V2.0.2 必须纳入统一 Preflight/FlashGate。

## 6. main.js 侧烧录流程（IPC）

| handler | 位置 | 职责 | 身份校验 |
|---------|------|------|----------|
| `cube:flash-bootloader` | [main.js L793-L923](../js-app/main.js) | 临时 bin + CubeProgrammer `-w/-v/-g` | ❌ 无 |
| `cube:flash-stlink` | 同文件 ST-LINK 段 | 逐段 `-w addr -v` | ❌ 无 |
| `cube:dfu-detect` / `cube:stlink-list` / `cube:stlink-abort` | 同文件 | 枚举与中止 | n/a |

> main.js 本轮未改动（遵守禁止事项 2）。
