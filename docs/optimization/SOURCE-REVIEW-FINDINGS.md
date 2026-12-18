# 源码专项复核记录与本轮整改状态

> 日期：2026-12-18 · 分支：`feature/v2.0.2-firmware-security`  
> 本文记录源码静态复核结果。**没有运行测试、编译、Electron、CI 或硬件检测。**
>
> **基准覆盖说明（2026-12-18）：** 本文前述“FRAM 写默认关闭”“Ethernet PHY 默认关闭”“缺数据 SKIP”等判断是早期功能分支审查结论，已被后续 master 基准校准 supersede。当前 PX4 默认项目以 `docs/TEST-PLAN.md`、`docs/DETECTION-MATRIX.md` 和 `app/core/default-test-baseline.js` 为准；旧记录仅保留历史追溯。

## 1. 本轮发现并修复的源码问题

### SRC-P0-01：PX4IO 状态字段解析正则转义错误

- 文件：`js-app/app/core/hardware.js` / `testIo()`
- 原问题：动态 RegExp 的模板字符串中，空白匹配写成单反斜线 `\s*`。在模板字符串中这会被解释为普通字符转义，生成的正则不再按预期匹配空白字符，导致如 `status_init_ok: true` 这类标准输出可能无法被读取。
- 风险：有效的 IO 状态输出可能被误判为初始化状态缺失，从而误报 FAIL。
- 修复：改为模板字符串中正确的双反斜线转义，确保 RegExp 最终收到 `\s*` 和 `\w+`。
- 回归：新增 `js-app/tools/test-io-status-flags.mjs`，覆盖 true、false、FMU 初始化、PWM 告警分支。
- 验证状态：**代码已修改，测试未执行**。在回归通过前，不得将该缺陷标记为验证关闭。

### SRC-P0-02：自动连接后自动启动检测

- 文件：`js-app/app/views/basic.js`
- 原问题：自动连接事件在刷新硬件 Profile 后，通过 1.5 秒定时器自动调用 `startRun()`。用户只要打开工具且串口自动连接成功，就可能在没有明确点击开始的情况下执行检测。
- 风险：操作员未确认设备、治具、检测范围和安全条件时，检测可能自动开始。
- 修复：自动连接只负责识别固件/硬件和刷新检测清单；检测必须由操作员明确点击“运行选中”。
- 验证状态：**源码已修改，Electron 交互未实测**。

## 2. 仍需专项复核的代码风险

### SRC-P1-01：质量检查中“不可用项”不参与质量状态裁决

- 文件：`js-app/app/core/data-quality.js`
- 现状：当数据源不提供 age、预期设备身份、时间序列、样本数或采样率时，相关检查会记为 `ok=null`，不参与质量状态裁决。
- 风险：如果某个关键传感器/来源本应提供这些信息，却因解析回归或固件差异没有提供，质量状态仍可能是 VALID。
- 整改：已增加按检测项配置的关键证据要求。向量传感器要求 freshness 与 sufficiency 可评估，气压计要求 freshness 可评估；样本 age 缺失不再由缓存驻留时间代替。关键证据缺失返回 INSUFFICIENT/SKIP。
- 剩余：设备身份、连续性等可选观测仍按“不适用/不可观测”记录；其它数据源是否应将其设为必需，需结合协议能力和跨固件样本逐项确认。
- 状态：核心传感器路径已静态整改；跨固件回归验证待用户打包后执行。

### SRC-P1-02：启动日志完整性依赖少量指纹

- 文件：`js-app/app/core/hardware.js` / `testDmesg()`
- 现状：日志超过最小长度、无白名单外 ERROR 且命中至少一个启动指纹时，可能得到 PASS。
- 风险：部分启动日志若包含单个指纹但缺少其余启动片段，可能被当作完整日志。
- 建议：增加日志完整性证据（启动时间/启动边界/必要段落/采集覆盖范围）；不具备时 WARN“日志不完整”，不把单个指纹当成完整启动证明。
- 状态：待真实 PX4/AP 日志样本确认后调整，避免误伤不同固件版本。

### SRC-P1-03：采样时间序列统计口径

- 文件：`js-app/app/core/sample-buffer.js`
- 现状：回拨次数按到达顺序统计；采样率和间隔统计使用排序后的时间戳。
- 风险：乱序数据的 rate/gap 统计可能仍给出看似合理的数值，尽管 regressions 会单独记录。
- 建议：保留到达顺序统计与排序后分布两套指标；发生回拨时将速率结论标记为不可用，避免对异常序列给出有效采样率。
- 整改状态：当前实现按消息到达顺序统计回拨/重复；只要存在回拨或重复，采样率即标记无效（rateValid=false），不会用排序后的时间戳掩盖异常。最大间隔/断流评估仍依赖显式配置阈值。
- 剩余：边界回归测试尚未运行；需覆盖乱序、重复、回拨、单样本及阈值未配置场景。

### SRC-P1-04：经验阈值和型号覆盖

- 文件：`js-app/app/core/sensors.js`
- 现状：部分速率映射、偏置、量程和质量阈值是经验值，已有 UNVERIFIED 标记。
- 风险：新器件/新固件版本可能沿用不适用的保守值。
- 建议：把器件驱动版本、固件版本、Profile 修订纳入阈值适用范围；未知型号只输出证据不足或保守 WARN。
- 状态：依赖 REM-03 校准数据。

## 3. 本轮提交清单

- 整体优化方案：`docs/optimization/OVERALL-OPTIMIZATION-PLAN.md`
- 60 项细分测试覆盖目录：`docs/optimization/TEST-COVERAGE-MATRIX.csv`
- 判据科学性与阈值治理：`docs/optimization/VERDICT-CRITERIA-REVIEW.md`
- UI/UX 改进规范：`docs/optimization/UI-UX-IMPROVEMENT-SPEC.md`
- PX4IO 正则修复与回归测试文件。
- 自动连接后不再自动开始检测。
- 页面状态播报加入 aria-live，旧的 R14 静态占位改为“判据版本读取中…”。

## 4. 尚未完成、不能宣称关闭

- 本轮新增 PX4IO 回归测试尚未执行。
- 自动连接与手动开始流程尚未在 Electron 实机验收。
- H01 仍需已知良品板重新测试。
- H02/H03 仍需受控传感器异常/缺失/冻结/恢复样本。
- H04/H07/H08 仍需物理测试条件。
- H05 只读/坏介质和近期清理修正仍需回归。
- H06 需补链路/IP/对端通信与恢复证据。
- REM-03 阈值校准、REM-05 物理层治具、REM-06 UI 实机验收、REM-07 FRAM SOP 签署仍未完成。
- 现有固件烧录相关代码/入口未在本轮扩展；本轮没有新增烧录、升级、刷机能力。

## 5. 验证纪律

本轮遵循此前“先不测试”的要求。远端源码复读仅用于确认修改已写入，不等于运行验证。历史 31/31、54/54 结果不适用于本轮新增代码。正式产线结论保持 **NOT RELEASED**。


## 6. 检测项目保留与默认选择策略修正（2026-12-18）

- 前一轮曾误将需要外部条件的测试项目从操作员清单和高级测试入口移除；该做法已按用户澄清纠正。
- PX4/ArduPilot 的完整测试清单已恢复；高级动态测试页面与导航入口已恢复。
- GPS/电池等外接模块、Ethernet Link/Ping、CAN、动态姿态/外设/环境测试等保留功能，当前无对应条件时默认不勾选，由操作员在环境准备后手动选择。
- PX4 SD 卡检测默认勾选；FRAM 读取默认勾选；FRAM 持久化写入、Ethernet PHY/Link、Ethernet Ping、CAN 等仍默认关闭。
- ArduPilot 原有项目定义恢复，包含按固件能力标记的 PX4 专属占位说明；这些占位不应被误认为实际执行了检测。
- 覆盖矩阵恢复为完整 60 项，并新增 default_selected 与 execution_gate 字段区分默认选择与执行前置条件。
- 未选择项目必须保持“未选择/未执行”，不产生 PASS，也不应被误记为硬件 SKIP/FAIL。
- 本次仅进行源码/文档静态维护，未运行测试、编译、Electron、CI 或硬件检测；所有恢复与默认状态修改待验证。


## 7. 本轮源码整改记录（2026-12-18）

### SRC-P0-03：ArduPilot SYS_STATUS 全零健康位不得 PASS
- `js-app/app/core/ap-tests.js`：health 位图全 0 时由 PASS 改为 WARN/未验证；避免把“没有任何健康位被置位”当作健康证明，也不单凭该位图判硬件故障。

### SRC-P1-05：ArduPilot IMU 消息流分别评估
- RAW_IMU、SCALED_IMU、HIGHRES_IMU 分别记录速率和是否观测到。
- 不再用最高速率覆盖其他已观测到的慢流；未发布的流明确记为未观测，不直接归因器件故障。

### SRC-P1-06：ArduPilot 参数读取失败与硬件故障解耦
- PARAM_REQUEST_LIST 无响应或请求失败改为 WARN，记录超时/声明条数/接收条数，不再直接判参数存储器 FAIL。
- 无有效 param_count 时不宣称参数表完整；部分参数仍提示通信/超时与参数完整性待确认。
- 当前实现尚未增加基于 PARAM_REQUEST_READ 的缺失索引补读；需要在确认 MAVLink 连接对象的请求 API 与重试语义后另行实现。

### SRC-P1-07：Ethernet Ping 改为飞控侧对端验证
- `hardware.js`：不再 ping eth0 自身 IP；必须配置有效且不同于本机的对端 IPv4，并从飞控 eth0 发起 ping。
- `basic.js`：增加对端 IPv4 输入；未配置、配置为本机地址、命令输出无法解析或丢包时均不伪造 PASS，不单凭网络路径失败判 PHY 硬件 FAIL。
- 对端地址由操作员在连接后填写，仅在手动勾选 Ethernet Ping 时使用。

### SRC-P1-08：采样时间序列按到达顺序评估
- `sample-buffer.js`：不再排序时间戳后计算速率/断流；发现时间戳回拨时速率无效。
- 未配置 maxGapMs 时明确 `continuityEvaluated=false`，`data-quality.js` 不将未评估连续性当作通过。

### 验证边界
- 本轮仅做远端源码静态维护和复读；没有运行测试、编译、Electron、CI、硬件检测或故障注入。
- 以上代码修改均为待验证状态。正式产线结论继续为 **NOT RELEASED**。

### SRC-P1-09：ArduPilot 多电池按 battery id 独立判定
- `testApBattery()`：当同一会话收到多个 BATTERY_STATUS id 时，分别选择各 ID 最新样本、检查新鲜度/单体/整包电压；不再只拿最后一帧代表整套电池。
- 多电池场景不将 SYS_STATUS 的兼容总压分配给各电池；结果证据保留每个 battery id。
- 当前仍需用多电池模拟器/真实设备验证各固件的 BATTERY_STATUS 发布行为。

### SRC-P1-10：重复时间戳和采样率回退
- `sample-buffer.js`：重复时间戳独立计数；有回拨或重复时间戳时采样率置为无效。
- `data-quality.js`：将回拨/重复计数带入质量模型，避免使用备用传输速率掩盖无效的窗口采样率。

### SRC-P1-11：ArduPilot 参数索引覆盖审计
- `ap-telemetry.js` 保存 PARAM_VALUE.param_index；`testApParams()` 根据 param_count 检查索引覆盖、重复/缺失索引和索引元数据缺失。
- 发现缺项时报告索引列表并保持 WARN，不直接归因参数存储硬件故障。
- 连接层已确认具备 PARAM_REQUEST_READ 编码；新增 readParamIndex(index)，并先登记响应 resolver 再发送请求，避免快速响应竞态。参数审计对缺失/索引元数据不完整的表最多按索引补读 16 项，每项最多两次短超时；剩余缺项继续 WARN，不归因存储器硬件故障。

### SRC-P1-12：PX4 驱动错误计数增量
- `judgeVecSensor()` 与 `testBaro()` 对 PX4 listener 取两次独立快照，比较 error_count 增量；历史累计非零不再当成本轮新增故障。
- 增量大于零只追加驱动/总线错误 WARN 证据；计数回退记录为驱动重启/计数器复位，增量不作判断。只有两次快照 device_id 可匹配且内/外置属性未变化时才计算增量；缺少身份信息或身份变化时保留未评估。
- ArduPilot MAVLink 归一化数据没有 PX4 driver error_count，不因此制造警告；无法取得第二次有效计数时保留未评估，不将缺失当故障。


### SRC-P1-13：PX4 多实例传感器身份连续性
- `sensors.js`：listener 解析保留 `device_id`、`is_external`；向量传感器与气压计的驱动错误计数窗口只有在两次快照身份可匹配时才比较。
- 实例编号相同但 `device_id` 变化，或内/外置属性变化时，不跨设备相减累计 `error_count`；身份字段缺失时标记未评估，不产生硬件 FAIL。
- 该机制只解决同一检测窗口内的快照身份连续性，不代替 Profile 预期器件清单与跨重启设备追踪。


### SRC-P1-14：逐实例物理身份档案与会话内变化追踪
- 新增 `recordSensorIdentity()`：为每个 topic/真实实例号生成身份记录，包含 device_id、device type、型号/驱动、总线/地址、is_external、Profile 版本与预期槽位状态。
- 优先以 device_id 作为物理身份令牌；缺失时仅在型号/驱动/总线/地址证据存在时构造次级令牌；证据不足时不伪造物理身份。
- 在应用会话内按 topic#instance 保存最近身份；同一槽位物理令牌变化时记录 previous/current 并追加 WARN，不合并不同器件历史。
- Profile expectedDevices 透传到运行状态，身份档案可显示预期 logicalId、required、expectedCount 和已配置识别约束；现有实例编号对齐与检测项生成规则不变。
- 该记录是会话内追踪，不代表跨进程/跨设备持久数据库或已验证的器件唯一序列号。


### SRC-P1-15：检测报告身份追溯导出
- `basic.js` 的 TXT 报告与 JSON 证据导出增加会话 ID/起止时间、Profile 身份与版本、预期/实际清单差异、逐实例传感器身份清单及会话内身份变化摘要。
- JSON 增加 `sensorIdentity`、`profile`、`inventoryDiff`、`executionPlan` 顶层字段，同时保留原 `pixhawk-tester/evidence@1` schema 与既有字段，作为向后兼容的可选扩展。
- 执行计划逐项区分 `NOT_RUN`（已勾选但未取得结果）与 `NOT_SELECTED`（未勾选）；Profile 比对 `confirmed=false` 时明确标注未确认，不把空缺失列表解释为无缺失。
- 身份字段只导出已观测证据；不补造序列号，不把未知身份提升为已识别。文本报告包含身份摘要及逐实例简表。
- 本项为静态代码修改；未执行测试、编译或导出运行验证。

- 身份变化另以 `sensorIdentityEvents` 独立追加保存，避免最新槽位快照覆盖先前变化事件；TXT/JSON 报告导出事件时间、槽位及前后身份摘要。


### SRC-P1-16：证据 JSON 版本兼容与完整性校验
- 新增 `core/evidence-integrity.js`：导出时对 `pixhawk-tester/evidence@1` payload（不含 integrity 字段）计算 SHA-256，并将算法、摘要范围、摘要值；报告生成时间由 payload.generatedAt 提供写入 integrity 元数据。
- 增加证据 JSON 选择文件校验入口：验证 schema、必需字段、items 的 id/status、summary.total 与 items 数量一致性，并校验 SHA-256。
- 旧版 evidence@1 缺少 integrity 时仍可解析并读取摘要，但返回 `LEGACY_UNVERIFIED`，绝不伪装成校验通过；未知 schema/扩展、结构错误、摘要不匹配和 Web Crypto 不可用均分别标记。
- SHA-256 只用于检测内容变化，不是数字签名，不能证明报告作者身份或设备真实性；TXT 报告明确不属于摘要覆盖范围。
- 本项仅做源码静态维护和远端文件复读；未运行测试、编译、Electron、CI 或硬件检测。


### SRC-P1-17：报告数字签名的密钥管理与信任根边界

- 文件：`js-app/main.js`、`js-app/preload.js`、`js-app/app/views/basic.js`
- 现状：证据 JSON 已有 SHA-256 内容完整性校验，但尚无签名密钥、签名者身份或可信公钥来源。
- 本阶段：主进程通过 Electron `safeStorage.isEncryptionAvailable()` 探测操作系统安全存储；新增窄化 IPC 只返回能力状态，并校验调用方为主窗口。预加载层仅暴露只读状态查询。界面明确显示数字签名未启用、密钥未配置、无信任根；SHA-256 仍只代表内容完整性。
- 安全边界：本阶段不生成密钥、不导入私钥、不保存密钥、不签名、不验证签名、不自动信任自签公钥。安全存储不可用时明确拒绝进入密钥配置路径，绝不降级为明文私钥文件。
- 后续启用前置：明确机构/产线信任根的建立方式、签名者身份核验与授权、Ed25519 密钥生成/导入审批、safeStorage 加密存储、密钥轮换/吊销、可信公钥分发及离线验证策略。报告内携带的公钥只能用于候选验证，不能自动成为可信公钥。
- 验证状态：仅静态源码维护与远端复读；未运行测试、编译、Electron、CI 或硬件检测。数字签名功能仍为 **未启用**。


### SRC-P1-18：可信 Ed25519 公钥清单、指纹确认与吊销

- 文件：`js-app/main.js`、`js-app/preload.js`、`js-app/app/views/basic.js`
- 新增可信公钥管理：仅允许导入 Ed25519 SPKI `PUBLIC KEY` PEM；拒绝私钥 PEM、其他算法和重复指纹。导入前展示完整 SHA-256 指纹，必须由操作员确认已通过独立可信渠道核对后才写入清单。
- 支持查看清单、添加新公钥（用于轮换）和吊销现有公钥。吊销采用状态标记，保留原公钥、指纹、创建时间和吊销时间；已吊销指纹不能通过重复导入自动恢复。
- 清单使用 Electron 异步 `safeStorage` API 加密保存随机 HMAC 密钥，并用 HMAC-SHA256 保护清单完整性；支持安全存储密钥轮换提示。Linux 环境额外拒绝 `basic_text`/`unknown` 后端，避免将弱后端误认为系统密钥链。文件采用临时文件写入后原子替换。缺失/损坏/无法解密/校验失败均 fail closed，不自动重置或信任清单。
- 私钥不会被导入或保存。可信公钥管理不等于签名/验签已启用；报告签名、验签、签名者身份认证、组织级信任根分发仍未实现。
- 信任边界：本机制依赖当前操作系统用户的 safeStorage 保护与操作员独立核验指纹；不抵御已控制该用户会话/系统的恶意软件，也不提供组织级远程策略、硬件密钥或防回滚审计。备份/恢复信任根必须另行设计，不能简单复制未验证的本地文件。
- 验证状态：仅静态源码与远端复读；未运行测试、编译、Electron、CI 或硬件检测。数字签名功能仍为 **未启用**。


### SRC-P1-19：签名者身份与本机加密私钥生命周期

- 文件：`js-app/main.js`、`js-app/preload.js`、`js-app/app/views/basic.js`
- 新增主进程签名者密钥库：Ed25519 密钥在操作员明确点击并完成两次系统对话框确认后生成；签名者标签取自操作员指定的公钥导出文件名。创建前显示完整 SHA-256 公钥指纹，并说明密钥丢失/换机风险。
- 私钥仅在主进程内存中短暂处理，密钥库整体通过 Electron 异步 `safeStorage` 加密后原子写入 `userData`；Linux `basic_text`/`unknown` 与不可用后端 fail closed。密钥库读取时校验 Ed25519 算法、公私钥匹配和指纹；解密失败/结构异常不自动重置。
- 支持查看签名者记录、导出公开公钥、轮换（旧活动密钥标记 ROTATED）及吊销（REVOKED）；保留历史密钥记录。新公钥不会自动加入可信公钥清单，必须经独立指纹核验流程导入。
- 签名者密钥状态与可信公钥状态分离。私钥存在不代表签名者已被组织授权或可信；报告签名和验签 IPC 仍未实现，两个开关始终 false。
- 限制：当前没有密钥备份/恢复、组织身份认证、硬件密钥或防回滚能力。更换系统用户/设备或丢失系统安全存储可能导致私钥永久不可恢复；safeStorage 不能抵御已控制当前用户会话的恶意软件。
- 验证状态：仅静态源码维护与远端复读；未运行测试、构建、Electron、CI、硬件检测或故障注入。正式产线状态保持 **NOT RELEASED**。


### SRC-P1-20：报告总体结论必须反映检测计划完整性

- 文件：`js-app/app/views/basic.js`
- TXT 报告增加计划总数、已选择数、`NOT_SELECTED`、`NOT_RUN` 明细；状态汇总增加 `ERROR`，未知状态不会被隐式忽略。
- 总体结论采用保守优先级：`FAIL` > `ERROR` > `WARN` > `INCOMPLETE` > `PASS`。存在未选择、已选择未执行、SKIP 或未知状态时，不再输出总体 PASS；只有检测计划内全部项目均已执行且通过才输出 PASS。
- JSON 证据 summary 增加 planTotal、selected、error、unknown 和 verdict；未选择/未执行仍分别保留，不与通过项合并。
- 该修复不改变任何检测项目、判据、默认勾选或执行流程；未勾选项目仍是未选择，不是失败。
- 验证状态：静态源码复读；未运行测试、构建、Electron、CI 或硬件检测。正式产线状态仍为 **NOT RELEASED**。

### SRC-P1-21：检测证据不足与环境前置条件的状态边界

- 文件：`js-app/app/core/hardware.js`、`js-app/app/core/sensors.js`、`js-app/app/core/memory.js`、`js-app/app/core/registry.js`、`js-app/app/core/can.js`、`js-app/app/core/ap-tests.js`
- 启动日志为空/过短、IO 状态响应缺字段或字段值不可识别、Ethernet 响应缺 MAC 字段时，不再仅因证据缺失判硬件 FAIL；明确报告初始化失败、接口未建立、PWM 告警或非法 MAC 等可识别故障仍保留 FAIL。
- IO 状态字段缺失/未知时明确返回 WARN，不能因未发现显式 false 就落入 PASS。
- GPS、气压计、电池在 uORB 已发布但 listener 快照未取到时按 SKIP/待复测处理；GPS 低发布率/过期数据、电池缺失电压字段/过期数据/低于有效电压下限按 WARN，不把链路、采样或外部供电条件不明直接归为模块损坏。明确 NaN/Inf 仍保留异常判定。
- PX4 多电池项目将计划实例编号传入检测函数，逐项只检查对应 battery_status 实例，避免多个项目重复返回同一实例结果。
- FRAM/EEPROM readtest 命令不支持或输出无法识别时改为 WARN；FRAM 写通路无法取得写前快照时不执行盲写并返回 WARN，param save 无输出时标记写入结果未确认；SD 检测抛出未分类异常时标记 WARN，仍执行清理流程。
- CAN 环回的参数不可读、CAN 未使能、uavcan 状态不可读/未运行、计数缺失或无活动时改为 WARN；单接口不满足 CAN1↔CAN2 环回前置条件时 SKIP。已观测到部分方向收发但方向矩阵不完整仍 FAIL，完整双向矩阵仍 PASS。
- ArduPilot 未收到 STATUSTEXT 时由 PASS 改为 WARN，避免把缺少开机自检文本证据表达为已验证。
- 不删除任何检测项目，不改默认选择；SD 卡与 FRAM 读取保持默认勾选，FRAM 持久化写入保持默认关闭。外设/网络/CAN 依赖项仍由操作员在环境具备时手动选择。
- 验证状态：仅源码静态审查、GitHub 远端复读与差异核对；未运行测试、构建、Electron、CI、硬件检测或故障注入。上述变更须由用户后续统一打包验证，正式产线状态仍为 **NOT RELEASED**。
- 补充：IO 的 `alarm_pwm_error` 缺失或值不可识别时也返回 WARN；只有明确 false/0 才能作为无 PWM 告警证据，明确 true/1 仍判 FAIL。
- 补充：FRAM 写入后的第一次或第二次 `bsondump` 无输出时返回 WARN 并保留 persistentWrite 阶段证据；不把无法复读/链路中断直接归因 FRAM 故障。


### SRC-P1-23：传感器样本 age 缺失不得由缓存时间伪装为新鲜数据

- 文件：`js-app/app/core/data-quality.js`、`js-app/app/core/sensors.js`
- 原问题：`effectiveAgeSec()` 在平台样本 age 缺失时以零作为基准，再叠加缓存驻留时间；这只能说明快照被缓存多久，不能证明传感器样本何时更新。向量传感器/气压计的质量门控也允许关键新鲜度或采样充足性证据为 null 后继续判定。
- 修复：平台样本 age 缺失时保留 null，不用 fetchedAt 推导虚假的样本年龄；向量传感器要求 freshness 与 sample sufficiency 可评估，气压计要求 freshness 可评估。关键证据缺失时质量状态转为 INSUFFICIENT，经统一门控返回 SKIP/待复测，不进入 PASS 判定。
- 不把未知证据判为硬件 FAIL；不改变检测项目、默认勾选或采样阈值数值。GPS/电池原有显式新鲜度检查保持不变。
- 验证状态：仅静态源码审查与远端复读；未运行测试、构建、Electron、CI 或硬件检测。需由后续打包回归覆盖 age 缺失、缓存驻留、样本数缺失及正常有效样本路径。正式产线状态保持 **NOT RELEASED**。


## 8. 功能阶段后续补强（2026-12-18）

### SRC-P1-24：报告页结果源未闭环与断连后追溯丢失
- `basic.js` 运行结果原先只保存在视图局部变量，报告页却从 `ctx.state.lastResults` 读取；运行流程没有发布该字段，报告页可能显示无结果。
- 现在每次结果追加时同步发布共享结果；检测结束时冻结本轮执行计划（selected / NOT_RUN / NOT_SELECTED）。
- 在会话容器增加 `lastReportSnapshot`，保存完成会话的结果、Profile、身份清单、身份变化、检测计划和会话时间。断开/重连重置实时设备状态时，已完成报告仍可读取。
- TXT/JSON 与报告页使用同一轮冻结的选择状态，避免用户检测后修改勾选导致历史报告被重新解释。
- 验证：新增 `test-report-view-state.mjs` 并纳入 integration 组；尚未运行。

### SRC-P1-25：JSON/HTML 报告缺少身份与执行计划同源字段
- 结构化报告此前未携带逐实例传感器身份、Profile 预期/实际清单差异和逐项执行计划；HTML 因而无法完整呈现 TXT/证据 JSON 已有追溯信息。
- `report-builder.js` 现将 `profileInventory`、`sensorIdentity`、`executionPlan` 纳入 report@1 可选扩展字段，并在 HTML 中同源展示；旧版必需字段不变。
- `sealReport()` 现对去除旧 hashes 后的规范化内容封印，新增 `verifySealedReport()` 供报告文件复核；支持重复封印，不把摘要误称为签名或设备身份认证。
- evidence@1 声明 `sensor-identity-events@1` 扩展，完整性校验器识别该扩展。
- 验证：扩展 `test-report-evidence.mjs` 覆盖身份、事件、NOT_RUN/NOT_SELECTED、摘要复核和篡改；尚未运行。

### SRC-P1-26：IMU 样本时间戳不前进缺少冻结提示
- `judgeVecSensor()` 现在在同一 device_id 的两次独立 listener 快照间比较样本 timestamp；相同时间戳提示疑似冻结，回退提示连续性未验证。
- 该信号只追加 WARN 和前后时间戳证据，不直接判硬件 FAIL；静止姿态下数值稳定本身不作为冻结依据。
- `test-data-quality.mjs` 新增冻结场景，并补强重复/回拨时间戳与样本 age 缺失测试；同步修正旧测试中“用缓存驻留代替平台样本 age”的过期断言。
- 验证：尚未运行；真实冻结/恢复仍需实验室受控样本。

### SRC-P1-27：启动日志白名单分类缺少软件回归
- 新增 `test-boot-log.mjs`，覆盖空/短日志、无启动指纹、白名单外 ERROR 原文保留和已知非硬件白名单说明。
- 启动段完整性仍需真实 PX4/AP 多版本日志样本，不能仅凭软件构造样本关闭。

### 本轮验证边界
- 新增代码和测试仅提交到当前功能分支；未运行 `npm test`、静态审计、构建、Electron 或硬件测试。
- 本轮没有新增烧录/升级/刷机功能；没有开展密钥生成、密钥管理、签名或验签工作。
- 所有新增测试均为待运行状态；产线状态仍为 **NOT RELEASED**。


### SRC-P1-28：人工豁免/复核必须追加审计且不得覆盖判定
- 新增 `manual-review.js`：支持 ACKNOWLEDGED、RETEST_REQUESTED、WAIVER_REQUESTED、WAIVER_APPROVED、WAIVER_REJECTED 审计动作；要求项目 ID、操作员、原因，审批/驳回必须记录复核人。
- 记录不可变、历史只追加；每条记录固定 `auditOnly=true`、`affectsVerdict=false`、`verdictOverride=null`。豁免批准只是流程审计，不把 FAIL 改成 PASS，也不改变必需项或总体结论。
- TXT、evidence@1 JSON、report@1 JSON/HTML 均已接入人工复核记录导出；后续 UI 阶段只需提供记录入口，不应自行改写检测结果。
- 新增 `test-manual-review.mjs` 并纳入默认 unit 自动发现；静态审计增加防改判检查。
- 验证：尚未运行。审批人身份仍属于组织流程数据，当前记录本身不是数字签名或组织身份认证。
