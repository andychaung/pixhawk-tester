# 固件身份与烧录安全校验设计（V2.0.2）

> 分支 `feature/v2.0.2-firmware-security`。本轮仅设计，不改业务代码。
> 红线：不修改 R14/R17 判据、不改 V2.0.1 硬件配置、不删旧入口、不加绕过开关、不造密钥、不编造兼容关系。

## 一、ROM DFU 与 Bootloader 的授权边界（现状确认）

| # | 问题 | 确认结论 | 证据 |
|---|------|----------|------|
| 1 | ROM DFU 阶段读取什么硬件信息 | 仅 USB 描述符：VID:PID、serialNumber、manufacturer/trusted（`describeUsb`） | flash.js `detectDfu` L820 |
| 2 | ROM DFU 能否读 boardId | **不能**。0483:DF11 是 STM32 系统 Bootloader，不讲 PX4 协议；且多块板同 VID/PID | flash.js L826 注释、V2.0.1 D09 断言 |
| 3 | Bootloader 阶段如何获得 boardId | 串口/USB 打开后 PX4 协议 `GET_SYNC`+`GET_DEVICE`（`identifyAdoptedLink` → `applyDeviceInfo`） | flash.js L1132、L1160；px4boot.js L172-L185 |
| 4 | V2.0.1 型号确认发生在哪个阶段 | **bootloader 阶段**（`stage:'bootloader'` 门禁）；ROM DFU 只做芯片级放行（`DFU-ENTRY`，identity=null） | flash.js L2472、L2273；profiles/flash-gate.js |
| 5 | ROM DFU 允许烧录的文件类型 | `.px4/.apj→串口`、hex/dfu/bin→DFU 段写入、双固件+Cube→产线流程；**无格式与签名的额外限制** | flash.js `buildDfuSegments` L1969 |
| 6 | 普通应用固件与恢复固件混用风险 | **存在**：hex/bin 无 board_id/版本/用途字段，应用镜像与恢复镜像在 DFU/ST-LINK 路径可互换写入且无告警 | firmware.js L198-L258；entry-map §5 |

**V2.0.1 既定安全边界（V2.0.2 必须保持，只加强不放松）**：
ROM DFU 仅芯片级校验、未知/冲突身份不进自动烧录、工单 mismatch 阻止、boardId 53 双命中判冲突。

## 二、V2.0.2 统一校验体系设计

### 1. Manifest 数据结构（每固件一份，与固件同目录分发）

```jsonc
{
  "manifestVersion": "2.0.2",
  "firmware": {
    "fileName": "pixhawk6x_v2-app.bin",
    "sha256": "<64 hex>",              // 对固件文件整体哈希
    "size": 1048576,
    "format": "bin",                    // px4|apj|hex|dfu|bin
    "kind": "app",                      // bootloader|app|recovery（解决混用）
    "version": "1.16.0",                // 固件语义版本（构建方提供）
    "buildId": "<build 系统产物 ID>",    // 可 PENDING
    "gitCommit": "<commit>",            // 可 PENDING
    "builtAt": "2026-12-16T00:00:00Z"   // 可 PENDING
  },
  "compatibility": {
    "profileIds": ["pixhawk6x"],        // 允许写入的型号（V2.0.1 资产清单 id）
    "boardIds": [53],                   // 与 profile 交叉一致
    "revisions": ["V1"],                // 空数组 = 不限（必须显式声明）
    "mcu": "STM32H743",
    "flashSize": 0x200000,
    "apTarget": "Pixhawk6X",            // 可 PENDING
    "px4Target": "pixhawk6x"            // 可 PENDING
  },
  "authorization": {
    "issuer": "<签发方 ID>",
    "issuedAt": "<ISO8601>",
    "expiresAt": "<ISO8601>",           // 有效期
    "nonce": "<16B hex>",               // 防重放
    "batchScope": "<可选：限定批次>"     // 与 recordBatchUsage 关联
  },
  "signature": {
    "alg": "Ed25519",
    "keyId": "<公钥指纹前 16 位>",
    "value": "<base64>"                 // 对以上 JSON 规范化序列化后签名
  }
}
```

**字段验证**（验收 2）：`manifest-schema.js` 逐字段校验，规则复用 `profile-schema.js` 风格（错误数组、无证据即拒绝）。`kind` 缺失或与文件类型不符 → 拒绝。

### 2. SHA-256 验证方案

- 读取固件文件流式计算 SHA-256（WebCrypto `crypto.subtle.digest`，分块喂入避免大文件内存峰值）。
- 与 `manifest.firmware.sha256` 比对，**不一致立即拒绝**，不进入任何烧录执行函数。
- 计算时机：`parseFirmware` 成功后、Preflight 阶段（不改 parseFirmware 本身，由新模块包裹）。

### 3. 数字签名验证方案

- 算法 **Ed25519**（Node `crypto.verify(null, data, key, sig)`，主进程侧验证，密钥不暴露给渲染层）。
- 签名对象 = Manifest 中除 `signature` 外字段的 **RFC 8785 风格规范化 JSON**（键排序、无空白），保证跨端一致。
- 验证失败/缺签名/`alg` 不支持 → 拒绝。
- 验证放主进程 IPC `firmware:verify-manifest`，渲染层只拿 `{ok, reason}`，防止渲染层被注入后伪造结论。

### 4. 可信公钥管理

- `app/security/trusted-keys.json`：`[{ keyId, publicKey(base64), notBefore, notAfter, revoked }]`，随应用分发、只读。
- 校验：keyId 命中、当前时间在有效期内、未撤销；**过期或撤销 → 拒绝**。
- 轮换：新旧公钥并行窗口（notBefore/notAfter 重叠），撤销列表随版本更新下发。
- **本轮不创建任何生产密钥**（禁止事项 8）；文件先以结构 + 空列表落地，密钥由产线签发流程提供（§H）。

### 5. 硬件兼容性验证（复用 V2.0.1，不另起炉灶）

- 复用 `hardware-assets.js` / `profile-store.js` / `identity.js` / `index.js` 公共 API（禁止事项 4：不改其内容）。
- 校验链：`identify(observed)` 得 `profileId/boardId` → `manifest.compatibility`：
  - `profileId ∈ compatibility.profileIds` 且 `boardId ∈ compatibility.boardIds`
  - `identity.mcu === compatibility.mcu`（观测值来自 bootloader GET_DEVICE 可得字段，缺则按 §H 确认后决定是否降级）
  - `identity.flashSize === compatibility.flashSize`
  - `firmwareTarget`：`meta.board_id === boardId`（px4/apj 现有）+ `px4Target/apTarget` 与 profile 声明一致
- 任一不满足 → `CONFLICT`/`MISMATCH`，复用 `evaluateExpected` 的返回语义。

### 6. Revision 兼容策略

- `compatibility.revisions` 为空数组 = **显式声明不限 Rev**（仍需在 Manifest 写明，禁止省略）。
- 非空时：观测 Rev 来源当前不存在（设备不自报 Rev）→ 策略：
  1. 短期（V2.0.2）：Rev 由**工单输入**（预期型号旁的 Rev 选择，缺省按 profile 默认 Rev），Manifest 声明的 Rev 集合与工单 Rev 求交，空交集 → 阻止；
  2. 长期：等硬件提供 Rev 观测手段（§H）。
- 不同 Rev 的检测阈值差异继续走 V2.0.1 `revisions[].testOverrides`，本设计不触碰。

### 7. 统一 Preflight 接口

```js
// app/security/preflight.js（新增）
preflight({ channel, firmwareEntry, expectedProfileId, expectedRevision, observed })
  → { ok, checks: [{ id, level, detail }], manifest, errors[] }
```

检查项（顺序固定，全部通过才 ok）：
`manifest-schema` → `sha256` → `signature` → `key-trust` → `auth-validity(有效期+防重放)` →
`hardware-compat(boardId/mcu/flash/target)` → `revision-compat` → `kind-vs-channel(应用/恢复固件与通道匹配)`。

### 8. 统一 Flash Gate 接口

- 保留 V2.0.1 `evaluateFlashGate` 语义不变，新增包装：

```js
// app/security/flash-gate-v2.js（新增）
gateV2({ channel, ...args })
  = evaluateFlashGate(args)            // 第一层：V2.0.1 身份门禁（原样）
    && preflight({...})                // 第二层：V2.0.2 固件安全校验
```

- 第一层失败报 V2.0.1 既有 code（UNKNOWN/CONFLICT/MISMATCH），第二层失败报 `FW_*` 新 code（`FW_HASH`、`FW_SIG`、`FW_EXPIRED`、`FW_REPLAY`、`FW_INCOMPAT`、`FW_KIND`）。
- **四入口全部改为先过 `gateV2` 再进执行函数**（见 §11）。

### 9. 授权有效期及防重放

- `authorization.expiresAt`：Preflight 时校验 `issuedAt ≤ now ≤ expiresAt`（±5 min 时钟容差），过期 → `FW_EXPIRED`。
- 防重放：`nonce` 一次性——主进程维护 `usedNonces`（内存 + `logs/used-nonce.jsonl` 落盘），同一 nonce 第二次出现 → `FW_REPLAY`。
- `batchScope` 非空时与工单批次比对，不匹配 → `FW_INCOMPAT`。
- 注意：本方案防"固件包被复制后重放"，不防"攻击者自行签发"——那依赖 §4 密钥保密（§H）。

### 10. 烧录后验证方案

- 现状无任何读回（inventory §4）。V2.0.2 计划：
  1. **协议层**：串口路径 `flashPx4` 已有 CRC 校验（写入完整性）→ 保留；
  2. **版本复核**：烧录完成、设备重启回应用后，经 MAVLink `AUTOPILOT_VERSION`（`flight_sw_version`、`board_version`、`uid`）读取实际版本，与 `manifest.firmware.version` 比对；
  3. 比对失败/超时未读到 → 产线状态标 `VERIFY_FAIL`，不放行下工序；
  4. 读取手段依赖链路（QGC 协议已连着 vs 需新连 MAVLink）→ **待确认（§H）**。
- bootloader 段写入的复核：CubeProgrammer `-v` 已做（main.js `cube:flash-bootloader`），保持。

### 11. 四个烧录入口的最小改造方案

| 入口 | 改造点（最小） | 不动的部分 |
|------|----------------|------------|
| 1 DFU 手动 | `startFlash` dfu 分支：dfu-rom 门禁后追加 `gateV2`（hex/bin 补 kind 校验） | 段构建、flashDfu |
| 2 自动烧录 | `maybeAutoFlash`：dfu-rom 门禁后追加 `gateV2`（同入口 1 复用） | 武装/冷却逻辑 |
| 3 串口手动 | `startFlash` serial 分支：bootloader 门禁后追加 `gateV2` | identifyAdoptedLink、flashPx4 |
| 4 Cube 产线 | `flashCubeThenSerial`：**DFU 阶段写 bootloader 前**加 `gateV2`（把校验前移，消除"半更新"窗口）+ 串口阶段现有门禁保留 | CLI 调用、DETACH 时序 |
| 5 ST-LINK（附带） | `startStlinkFlash` 入口加 `gateV2`（观测缺 boardId 时按 unknown 处理，需 §H 决策） | main.js 执行段 |

> 所有改造只在**门禁调用点**插入，不删不改任何既有执行路径（禁止事项 1/5）。

### 12. 生产审计记录结构

```jsonc
// logs/audit-v202.jsonl（每行一条）
{
  "ts": "<ISO8601>",
  "event": "preflight|gate|flash|verify|deny",
  "channel": "dfu|serial|cube|stlink|auto",
  "firmware": { "fileName", "sha256", "version", "kind" },
  "manifest": { "keyId", "nonce", "expiresAt" },
  "device": { "profileId", "boardId", "serial", "vidPid" },
  "workorder": { "expectedProfileId", "expectedRevision", "batch" },
  "result": "ALLOW|DENY",
  "code": "OK|FW_*|UNKNOWN|CONFLICT|MISMATCH",
  "operator": "<系统用户>"
}
```

- 与 V2.0.1 `recordBatchUsage/listBatches` 关联：`flash` 成功事件同步写批次使用记录（复用，不重写）。
- 审计只追加、不提供删除 API。

## 三、现有烧录安全风险（输出 C）

1. **ST-LINK 第五入口零门禁**：无 identify、无 boardId、无 gateV2 前身——任何 bin/hex 可写任意地址（entry-map §5）。**高**
2. **hex/bin 无身份语义**：应用与恢复固件可互换（inventory §5、四-6）。**高**
3. **无完整性/签名**：任意文件可烧（inventory §2）。**高**
4. **Cube 产线 bootloader 先写后审**：串口门禁拦下时 bootloader 已写，板处半更新（entry-map §4）。**中**
5. **固件版本不参与校验**：`meta.version` 只展示（inventory §2）。**中**
6. **烧录后无版本复核**（inventory §4）。**中**
7. **DFU 入口身份仅芯片级**：V2.0.1 有意为之（边界），但缺 Manifest 层补强。**中**
8. **Revision 全链路无观测**（inventory §5）。**中**（依赖 §H）
9. **hex/bin 的 DFU 段地址仅防重叠/防覆盖 bootloader 区**，无来源可信性。**低-中**

## 四、新增文件与模块（输出 E）

| 文件 | 职责 |
|------|------|
| `app/security/manifest-schema.js` | Manifest 结构校验（风格同 profile-schema） |
| `app/security/preflight.js` | 8 项检查编排，输出结构化 checks |
| `app/security/flash-gate-v2.js` | `gateV2`：V2.0.1 门禁 + Preflight 双层包装 |
| `app/security/hash.js` | 流式 SHA-256 |
| `app/security/signature.js` | 规范化 JSON + Ed25519 验证（渲染层只调 IPC） |
| `app/security/auth-validity.js` | 有效期 + nonce 防重放 |
| `app/security/audit.js` | 审计写入 + 批次关联（调 recordBatchUsage） |
| `main.js` 新增 IPC | `firmware:verify-manifest`（签名/哈希在主进程算） |
| `app/security/trusted-keys.json` | 可信公钥（结构就位，**密钥留空待签发**） |
| `tools/test-v202-firmware-security.mjs` | 离线断言（见 G） |
| `docs/*`（本轮 3 份） | 盘点与设计 |

## 五、需要修改的现有文件清单（输出 F，下一轮执行）

| 文件 | 修改内容 | 风险控制 |
|------|----------|----------|
| `app/views/flash.js` | 5 个门禁调用点插入 `gateV2`；工单 Rev 选择（§6） | 只加调用，不删逻辑；逐入口提交 |
| `main.js` | 新增 `firmware:verify-manifest` IPC | 不动既有 cube:* 烧录 handler |
| `app/profiles/index.js` | 仅追加 re-export（若需） | 不改 V2.0.1 既有导出内容 |
| `package.json` | 版本 → 2.0.2 | — |

**不修改**：`ap-thresholds.js / ap-judge.js / ap-tests.js`（R14/R17 判据）、`hardware-assets.js / profile-store.js / identity.js`（V2.0.1 资产）。

## 六、自动化测试方案（输出 G）

`tools/test-v202-firmware-security.mjs`（沿用自写 ok/eq 风格）：

1. **Manifest 校验**：合法样本通过 + 每个必填字段缺失/非法各 1 断言（≈30）
2. **SHA-256**：已知向量（空串/abc）+ 篡改 1 字节必失败（≈8）
3. **签名**：测试密钥对签名通过、篡改 payload/过期 keyId/ revoked key 拒绝（≈15；**仅测试密钥，不入库**）
4. **硬件兼容**：profileId/boardIds/mcu/flash/target 各不匹配场景（≈15）
5. **Revision**：交集空/显式不限/工单缺省（≈8）
6. **有效期与防重放**：未生效/过期/nonce 重放/时钟容差（≈10）
7. **kind-通道匹配**：recovery 写 app 通道等（≈6）
8. **gateV2 分层**：第一层失败不跑第二层、code 不串（≈8）
9. **V2.0.1 回归锚点**：147 断言原样重跑（不改 V2.0.1 测试）
10. **四入口集成（离线 mock）**：mock execute 函数断言"未过 gateV2 绝不被调用"（≈12）

验收项 8-11（四入口门禁）以第 10 组 + 入口级断言覆盖；16 项中硬件在环项（13/14/15 的实测部分）需产线实机执行。

## 七、需要确认的硬件和固件信息（输出 H）

1. **实际固件集**：产线在烧的 bootloader / 应用 / 恢复固件文件清单（文件名、来源、版本、目标 boardId）——填补 inventory §3 的 PENDING。
2. **Manifest 签发方与密钥**：谁签发、Ed25519 密钥对如何生成与保管（本轮不创建）。
3. **Revision 观测手段**：设备能否自报 Rev（丝印/EEPROM/命令）？否则按工单输入策略是否可接受。
4. **烧录后版本复核链路**：靠哪条链路读 `AUTOPILOT_VERSION`（QGC 协议会话 / 独立 MAVLink 连接）？超时判失败的秒数？
5. **ST-LINK 是否要求同等门禁**：SWD 读不到 boardId 时，是"必须先经 DFU/串口识别"还是"接受工单+文件 Manifest 单因素"？
6. **恢复固件 vs 应用固件**的 `kind` 分类清单（解决混用）。
7. **授权有效期时长与批次绑定**粒度（每文件一次性 / 每班次 / 每批次）。
8. **时钟源**：产线电脑是否允许联网校时（影响 expiresAt 容差策略）。
