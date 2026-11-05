# Pixhawk v6x 硬件诊断工具 - 更新说明

## 判据 R14：磁力计 raw 模长越界只作说明，不再报 WARN（2026-10-24）

起因是产线反馈：

> 磁力计比较容易收到干扰，因此基本所有的磁力计在某个方向都会报 warn

随附一条实测（磁力计 #1）：`|m|=0.0830 Ga`、20 Hz、`X=0.0256, Y=-0.0073, Z=-0.0786`、
`error_count=0`、器件 `4395041（Type 0x43@I2C:4）`。

### 一、为什么这条 WARN 注定每个方向都会亮

`listener sensor_mag` 读的是驱动 raw，**没有扣硬磁偏置**（校准量在下游
`PX4Magnetometer` / EKF2 才用）。raw 是两段矢量的和：

```
raw = 地磁（随摆放朝向转，0.25~0.65 G） + 板载硬磁偏置（随板固定，本板约 0.36 G）
```

两段矢量方向不同，所以 |raw| 随朝向变化——**同一颗好芯片**在本板 6 次实测就横跨
0.0706 / 0.0830 / 0.1683 / 0.1821 / 0.2420 / 0.3989 G，期间 `error_count` 恒 0、
实例一直在位、20 Hz 正常。也就是说在 0.10~1.50 G 的窗里，「越界」反映的是摆放姿态与
周边磁源，不是芯片状态；R12 把它降成 WARN 仍然每个方向都会亮，警告密度本身就说明
它判的不是器件。

### 二、改了什么（阈值区间 0.10~1.50 一个字都没动）

- **普通模长越界不再产生 WARN**，改为 **PASS + 说明**（`_content_judge` 新增 `notes` 桶，
  只写进信息栏、不改变状态）。说明里照常印出 `|m|` 与区间、`error_count` / 实例 / 发布率
  三项状态，写明「这是场/姿态的证据、不是芯片证据，本项不判器件」，并给出「要罗盘精度请
  做 6 面场校准后再测」。
- **判器件的门收窄为六条**：
  1. 某轴 ≥ ±13 G × 0.99（BMM150 固定量程 ±1300 μT，没有可编程档位）→ 按 **clipping**
     定性，判器件；先复读一次。
  2. `|m| < 0.02 G`（2 μT）→ **读数塌陷**：地磁在任何朝向下都不会只剩这么点，判器件；
     先复读一次。
  3. 越界**且** `error_count>0` → 判器件/总线（R12 保留，不复读：累计计数）。
  4. nan/inf → 判该路异常（R14 起先复读一次再判，与陀螺/加计同一条 R9 纪律）。
  5. 实例不在位 / 发布率不达标（器件级证据，不变）。
  6. 字段缺失/温度越界（不变）。
- **复读范围**：磁的普通模长越界不判器件，自然不进复读；塌陷/端点/nan 先复读；`error_count>0`
  仍不复读（累计计数，复读既不会更硬也不会翻案）。
- **固件佐证归位**：dmesg 里确有 `Preflight Fail: Strong magnetic interference` 时写进说明，
  状态仍 PASS——它证明的是现场磁场受扰，恰好支持「不判器件」；没有就不提、不编造。
- 信息栏 PASS 项从此可能带一段说明（`刷新率 …；raw 模长 … 在宽区间 … 之外 …`），这是
  有意的：既不让警告泛滥，也不把证据藏起来。

### 三、离线断言

`_check_sensor_judge.py` **147 项全过**（原 135）。§13 整节重写为 R14（28 项），
fixture 直接用产线报告那条 0.0830 与台架板 0.0707：

- 0.0830 / `ec=0` → **PASS**，说明含 `|m|`、区间、三项证据、「不是芯片证据」「6 面」，
  且**只采一次**（不触发复读）；
- 0.0707 → 同样 PASS；区间内 0.181 → PASS 且不带越界说明；
- `ec=7` → FAIL（`error_count=7`、`失败 7 次`），不复读；
- `|m|≈0.0027`（塌陷）→ FAIL 且复读；首轮塌陷、复读正常 → WARN「未复现不判器件」；
- 某轴 12.9 G（端点）→ FAIL 且复读；nan → FAIL 且复读（「两次独立现采均无效」）；
- dmesg 有/无固件告警两种：有则引用、无则不编造；
- 源码纪律：`MAG_COLLAPSE_MIN` / `MAG_RAIL = 13.0` 在位、旧 R12「越界即 WARN + 三条处置」
  文案已删除、`notes` 有独立出口。

### 四、实测与打包（改完先上板，再打包）

- **全项回归**（`_t_full.py`，`_t_full_out12.txt`，软重启后立即跑）：**16 PASS / 1 WARN /
  2 FAIL，27 s**（R13 是 15/2/2；启动日志项因重启后缓冲新鲜由 FAIL/WARN 转 PASS）。
  - 磁力计 #1：`|m|=0.2254`、20 Hz、`error_count=0` → **PASS**，无任何磁相关 WARN；
  - 加速度计 IMU#2：只剩温度 WARN（`|a|=9.607`，偏 0.203，未到 0.5）；
  - 陀螺 IMU#2（同一颗 `2490386`）：复测时**已不再打端点**（`clip=[0,0,0]/20`），但
    `max|ω|=0.1762 rad/s`（10.1 dps）、两轮 0.1766→0.1762 一致、温度仍 −185.3℃ →
    按绝对线 **FAIL**。这是同一颗坏芯片的另一种表现，判据没有放松；
  - CAN 环回 FAIL：跳线未接（环境）。
  - **如实说明缺口**：今天板上 `|m|` 是 0.2254，落在宽区间内，所以「越界 → PASS + 说明」
    这条**没能在现场复现**；它由 `_check_sensor_judge.py` §13 用产线报告的原值
    （0.0830 / 0.0707）逐条守住，现场换一个朝向或靠近磁源即可走到该分支。
- **离线断言**：`_check_sensor_judge.py` 147 项、`_check_factory_reset.py` 48 项及其他
  五套 + `py_compile` 全过。
- **打包与校验**：`dist/PIXhawkTester.exe` **20,615,827 B @ 2026-10-24 14:36**；
  `_verify_exe_r14.py` 全绿——8/8 个 datas 模块 SHA-256 一致；PYZ 命中 R14 的
  `磁力计读数塌陷`、`磁力计读数打满量程（clipping）`、`在宽区间`、`不是芯片证据`、
  `6 面`、`本项不判器件、按 PASS`，旧 R12 的 `故不判器件。处置：① 把飞控与外接罗盘移离`
  已消失；GUI 为 `R14-2026.10.24`，旧版本号未回潮。
- **冒烟**：启动 exe → 自动连接 → 真实下发 `uorb top -1`（日志 `Rules: R14-2026.10.24`）；
  随后只关掉本次启动的进程，COM4 已交还。
- **CLI 版本号同步**：`pixhawk_tester.py` 头部仍印 `判据 R10-2026.10.23`，已改为
  `R14-2026.10.24`。CLI 不在 GUI exe 的 datas/PYZ 里，故 exe 无需重打——改完重跑
  `py_compile`、`_check_problem_report.py` 与 `_verify_exe_r14.py`，均通过（校验输出存
  `_out__verify_exe_r14.py.txt`）。

---

## 判据 R13：量程端点按 clipping 定性，加计互差与温度单独越界降级（2026-10-24）

起因是产线那一轮的「2 FAIL」：

```
1. 陀螺仪 IMU#2［失败］温度读数异常: -185.3261；静止零偏超差: max|ω|=34.9055 rad/s（1999.9 dps）
   ≥ 0.175 rad/s（10 dps）……X=34.9055, Y=34.9055, Z=34.9055, 器件 2490386……
2. 加速度计 IMU#2［失败］…|a|=9.168 … 本路离群多 0.626 > 0.5 → 判该路器件……
```

先只读取证（`_probe_r13_state.py`，COM4 @ 57600，`_r13_state_evidence.txt`）：
两条报错其实是**同一颗芯片**（IMU#2，`device_id 2490386`，ICM-42688-P@SPI:2），
但结论一真一假。

### 一、陀螺这一路：真坏件，但旧文案把 clipping 写成了零偏

| 观察（三次连采一致） | 结论 |
|---|---|
| 三轴恒为 34.90552 rad/s = 32767×2000/32768 dps = **±2000 dps 端点** | raw 打满量程，不是零偏（零偏是静态小量） |
| `clip_counter=[20, 20, 20]` / `samples=20` | 本批**每一个样本**都被限幅（clip_counter 是每批计数，不是累计值） |
| `error_count=0`、驱动 `bad_transfer/fifo_empty/fifo_overflow` 全 0、FIFO reset=1 | 总线/搬运没问题，是芯片陀螺通道本身 |
| `temperature=-185.3261℃`（超出 −40~85 ℃） | 与轴异常同源，作为佐证 |
| dmesg 连续刷 `WARN [vehicle_imu] Gyro 1 clipping, not safe to fly!` | 固件对 clip 增量的**独立**判据，与本工具互相印证 |
| 同板另两路 0.0106 / 0.0117 rad/s | 排除了整板受振 |

→ FAIL 结论是对的，但旧文案「静止零偏超差 1999.9 dps ≥ 10 dps」在物理上说不通
（10 dps 的判据是在抓零偏，1999.9 dps 是量程端点），现场也没法据此复核。

### 二、加速度计这一路：旧判据过严，误报

`|a|=9.168`（偏离 1 g 0.642 = **65 mg**）、同板其它路偏 0.013、互差 0.626。旧版拿
「互差 > 0.5」直接判器件，但：① 65 mg 仍在 ZGA 上限 **±80~150 mg** 内；② 未校准零偏是
**逐颗独立**的，旧注释说「出厂没校准对三路的影响是同向的」是错的——同板互差只能说明
这颗离群，不能证明它坏。同轮全项回归里这一路是 9.141（68 mg），量级没变。

### 三、改了什么（阈值区间不动）

- **量程端点优先按 `clip_counter` 定性**（陀螺 ≥1980 dps、加计 ≥±16 g 的 99%）：
  - clip 有非零 → 「**打满量程（clipping）**」，判该路器件，文案写明「这不是零偏」，
    印出 `clip_counter/samples`；若 dmesg 里确有固件 `Gyro N clipping` 告警就作为第二路
    证据引用（没有就不提，不编造）；
  - clip 全 0 → 「读数落在量程端点……更像数据通路返回的端点/哨兵值」，判读数无效。
  两种分支都不再写「静止零偏超差」。端点值仍走 R9 的复读纪律。
- **加计同板互差降为 WARN**：文案明说「不是共模」「仍在 ZGA 上限内」「故不判器件」，
  并给静置复测/重启后仍离群再查芯片的处置。**绝对偏差 > 1.0 m/s² 仍 FAIL**。
- **温度只是辅助字段**：单独越界只 WARN、不进复读；与轴异常同批出现才作为「同源」佐证
  并入 FAIL。
- 信息栏新增 `clip=[…]/samples`，PASS 项也能一眼看出不是 clipping。
- nan/inf、实例缺失、发布率不达标、量程超差两轮确认等器件级判据一律不变。

### 四、实测（改完先上板，再打包）

- **全项回归**（`_t_full.py`，`_t_full_out11.txt`）：**15 PASS / 2 WARN / 2 FAIL，27 s**。
  - 陀螺 IMU#2：FAIL，文案为「打满量程（clipping）… clip_counter=[20,20,20]/20（三轴每个
    样本都打端点）… 这不是零偏 … 固件 vehicle_imu 也在报」，温度作为同源佐证；
  - 加速度计 IMU#2：**WARN**（9.141 / 偏 0.669 = 68 mg / 互差 0.657，「不是共模、不判器件」）；
  - 其余 15 项 PASS；另一条 WARN 是启动段被运行期日志覆盖（上电太久），另一条 FAIL 是
    CAN 跳线未接（环境）。
- **离线断言**：`_check_sensor_judge.py` **135 项**（原 113；新增 §14 端点/降级 15 项、
  §15 源码纪律 5 项），fixture 全部取自 `_r13_state_evidence.txt` 的实拍数值；
  `_check_factory_reset.py` 48 项、其余五套与 `py_compile` 全通过。
- **打包与校验**：`dist/PIXhawkTester.exe` **20,613,305 B @ 2026-10-24 14:12**；
  `_verify_exe_r13.py` 全绿——8/8 个 datas 模块 SHA-256 一致；PYZ 命中 R13 的 11 条新文案
  （`打满量程（clipping）`、`这不是零偏`、`三轴每个样本都打端点`、`读数落在量程端点`、
  `同板离群（可疑，不判坏）`、`不是共模`、`ZGA 上限`、`本项不判器件`、`同批温度读数`…），
  旧的 `与同板其它路互差` 已消失；GUI 为 `R13-2026.10.24`，旧版本号未回潮。
- **冒烟**：启动 exe → 自动连接 → 真实下发 `uorb top -1` / `listener …` / `ifconfig eth0`；
  随后只关掉本次启动的两个进程，COM4 交还。
- **如实说明**：本轮板子在 `SYS_AUTOSTART=0`（未套机型）下实测，传感器判据不受影响；
  产线出正式结论时建议按目标机型配置复测。

### 改动文件

`sensor_tests.py`（R13 端点门/互差降级/温度分级/`clip_counter`+`samples` 解析/固件佐证）、
`pixhawk_tester_gui.py`（`RULE_REV = "R13-2026.10.24"` + 变更说明）、
`_check_sensor_judge.py`（§6/§8b 改写 + 新增 §14/§15）、`_probe_r13_state.py`、
`_verify_exe_r13.py`、`测试方案.md`（v1.12 头部、§二 判据表与复读表、§三、§九、§十 实测⑧）、
`Pixhawk_v6x_检测指令.xlsx`（判定总则）、`UPDATE_NOTES.md`。

## 判据 R11+R12：结论要能钉到器件，磁量级越界不再误判器件（2026-10-24）

起因是产线那一轮的「1 FAIL + 1 WARN」：

```
1. 陀螺仪 IMU#2［警告］静止零偏偏大（可疑，不判坏）: max|ω|=0.0701 rad/s（4.0 dps）…
   同板其它路 max|ω| = #0=0.0121, #2=0.0125 rad/s
2. 磁力计 #1［失败］模长 |m|=0.0706 Ga 超出未校准宽区间 0.1~1.5…（两次独立现采均超差…
   量级稳定，不是搬运或瞬时受扰）
```

两条都不是「板子坏了」，但各自暴露了一个真实的判据/文案缺陷——今天都用板上取证改掉了。

### 一、先取证：磁力计这一路到底是什么状态（只读，COM4 @ 57600）

证据：`_mag1_fail_evidence.txt`（第 1 轮）、`_mag1_fail_evidence2.txt`（第 2 轮）、
`_r11_r12_live_evidence.txt`（7 项回归）、`_t_full_out10.txt`（全项回归）。

| 观察 | 结论 |
|---|---|
| `sensor_mag` **只有 1 个实例**：`device_id 4395041 (Type: 0x43, I2C:4 (0x10))` = `bmm150 #0 on I2C bus 4 (external)` | 本板磁力计只有这一颗；`uorb` 里 `sensor_mag` 实例 0 就是它 |
| dmesg 里的 `WARN [SPI_I2C] ist8310: no instance started (no device on bus?)` | **不是本轮新坏**：`_boot_dmesg_after_resave.txt`、`_bson_after_reboot_evidence.txt` 里早就存在，这颗 IST8310 在这块板上从来没起来过 |
| 同一颗器件的 raw 模长轨迹：0.3977~0.4160（历史 `_t_full_out*.txt`）→ **0.0706**（产线实拍）→ 0.1764~0.1821（17 h 后 5 次连采）→ 0.1683（7 项回归）→ **0.2420**（全项回归） | 模长在 0.07~0.42 之间**自己来回了 6 倍**，而器件号、总线、实例号全程没变 |
| 期间 `error_count` **恒为 0**、实例一直在位、发布率 20 Hz 正常、三次读数 X/Y/Z 都在小幅变化 | 驱动能读、总线通、芯片在响应——**没有任何器件级异常** |
| 板上 `listener sensor_mag_raw` → `Topic sensor_mag_raw did not match any known topics`；`CAL_MAG0_ZOFF=-0.5075` 但 raw Z=-0.046 | 我们读的确实是**未经校准的原始场**（校准量在 `VehicleIMU`/`VehicleMagnetometer` 下游叠加，`msg/` 里没有 `*_raw` 消息）——顺带给 R8「按未校准 raw 判」又补了一条板上实证 |
| 取数同时段 dmesg 在刷 `WARN [health_and_arming_checks] Preflight Fail: Strong magnetic interference` | 固件自己也判了磁场受扰（`EKF2.cpp:1657` 的 `mag_field_disturbed` → `estimatorCheck.cpp:176-195`），**独立于本工具的阈值** |

**结论：模长是「场」的证据，不是「芯片」的证据。** 而一个不动的磁性夹具（钢板、喇叭、
电机、磁性台架）恰好会让两次独立现采**一模一样**——R9 那句「量级稳定，不是搬运或瞬时
受扰」在磁这件事上根本不构成器件证据，它只排除了「单次坏值」。

### 二、R11：把结论钉到物理器件（阈值与判据不动）

- PASS/WARN/FAIL 的详情一律带 `器件 <device_id>（Type 0x…@SPI/I2C:n）, error_count=<n>`；
  `error_count=0` 也显式写出来，避免「没打印」与「没这个字段」看起来一样。
- 「同板其它路」对照改成**与项目名同基的 1 基**并带各自的 device_id：原来那句
  `IMU#2 … #0=0.0121, #2=0.0125` 在 1 基项目名旁边写 0 基序号，读起来像同一路既 0.0701
  又 0.0125。现在是 `同板其它路 max|ω| = #1=0.0117[6684698], #3=0.0112[2752522] rad/s`。
- 实例（今天板上）：
  `[陀螺仪 IMU#3] PASS | 804 Hz … 器件 2752522（Type 0x2A@SPI:1）, error_count=1`；
  `[磁力计 #1] PASS | 20 Hz … 器件 4395041（Type 0x43@I2C:4）, error_count=0`。
- 为什么必须带 device_id：`#N` 是 **uorb/listener 实例号**，由驱动启动顺序决定；机型
  （`SYS_AUTOSTART`）变更、恢复默认配置、外接罗盘插拔之后，同一个 `#N` 可能指向另一颗
  芯片。只报序号就没法回答「是不是同一颗器件在反复坏」，也没法和历史轮次对齐。

### 三、R12：磁量级越界按器件证据分级（判定区间 0.10~1.50 G 一个字没改）

- 越界 + `error_count==0` → **WARN**，明说「器件三项证据正常 → **不判器件**」，并给出
  可执行处置：移开金属/磁源 ≥30 cm、静置 10 s 复测；水平转动 90° 看 X/Y/Z 是否大幅重排
  而 |m| 基本不变；若三次读数几乎不动、`error_count` 开始增长或实例从 uorb 消失 → 改判器件。
- 越界 + `error_count>0` → **仍 FAIL**（量级异常叠加总线读失败），文案指向「先查外接罗盘
  插座与线材」。
- 磁的量级越界**退出**「FAIL 前强制复读」流程：`error_count` 是累计计数，复读既不会更硬
  也不会翻案；而「两次一样」在磁上证明不了坏件。陀螺/加速度计的两级阈值 + 复读纪律不变。
- 器件级判据一律不变：nan/inf → FAIL、实例缺失 → FAIL、发布率不达标 → FAIL。
- 越界时若 dmesg 里**确有**固件自己的 `Strong magnetic interference` 就作为第二路证据引用
  （今天板上确有，4109 字节缓冲里在刷）；没有就不提——绝不拿「没看到」当「没有」，更不编造。

### 四、实测（改完先上板，再打包）

- **7 项传感器回归**（`_probe_r11_r12_live.py`，与 GUI 同序：清缓存 → 重抓 `uorb top -1` →
  逐项跑）：**6 PASS / 1 WARN / 0 FAIL**。IMU#2 仍是 4.0 dps 的 WARN（与它自己存过的
  `CAL_GYRO1_XOFF=0.0696/YOFF=0.0335/ZOFF=-0.0167` 逐轴吻合，确认零偏）；磁力计 0.1683 PASS。
  全程只下发 `ver all` / `uorb top -1` / 三条 `listener`，证明结论是现采的。
- **全项回归**（`_t_full_out10.txt`，板子已恢复 `SYS_AUTOSTART=4001` 并带校准）：
  **16 PASS / 2 WARN / 1 FAIL，27 s**。两个 WARN 是「启动段已被运行期日志覆盖」（上电太久）
  与 IMU#2 零偏；FAIL 是 CAN 跳线未接（环境）。FRAM 读/写、参数包、EEPROM、SD、IO 全 PASS。
- **离线断言**：`_check_sensor_judge.py` **113 项**（原 98，新增 §13 的 16 项 R12 断言）、
  `_check_factory_reset.py` 48 项、其余五套全通过；`py_compile` 通过。
- **如实说明缺口**：R12 的 WARN 分支今天**没能在板上复现**（现场磁场已回到区间内），它是用
  产线实拍的原始数值做 fixture 在 §13 里断言的。下次现场再出现越界时，请保留同款
  `_r11_r12_live_evidence.txt` 输出做 A/B。

### 五、打包与校验（实测通过之后才打包）

- exe：`dist/PIXhawkTester.exe` **20,608,799 字节，2026-10-24 12:09**。
- `_verify_exe_r12.py` 全绿：8 个 datas 模块与磁盘源码 **SHA-256 逐条一致**；PYZ 里的
  `sensor_tests` 命中 R11/R12 的 14 条字符串（`器件 `、`error_count 未回显`、
  `同板其它路 max|ω| = `、`不判器件`、`累计计数`、`判该路器件/总线`、
  `Strong magnetic interference`、`estimatorCheck.cpp`…），旧说法
  `超出即为器件/总线异常` 已消失；`factory_reset` 模块在包内；GUI 命中
  `R12-2026.10.24`，旧版本号 R8/R9/R10/R11 与旧风险弹窗文案均未回潮。
- 冒烟：启动 exe → 自动连接（`GOT heartbeat type=2 autopilot=12`）→ 日志里可见
  真实下发的 `uorb top -1` / `listener …` / `ifconfig eth0`；随后只关掉我自己启动的
  两个进程，COM4 交还。

### 六、顺带查清的两件事（不改判据，已写进文档）

- 这块台架板现在的参数来自 **SD 备份包**：dmesg 里有
  `[param] selected parameter backup file /fs/microsd/parameters_backup.bson`，
  `SYS_AUTOSTART=4001`、`CAL_GYRO*/*MAG*` 都有值——所以昨天「恢复默认配置」之后它会
  自己变回 4001 并带着旧校准。带卡与不带卡上电是两种状态，产线取证要看这一点。
- 探针脚本第 1 轮用了 `uorb top -u 1`（`-u N` 是**持续刷屏**形式）→ 读超时后残留把下一条
  命令的首字符吃掉（回显 `nsh> aram show CAL_MAG*`）。**产品侧不受影响**：
  `connection.get_uorb_top()` 用的是一次性的 `uorb top -1`。已在新探针里改正。

### 改动文件

`sensor_tests.py`（R11 证据 + R12 分级）、`pixhawk_tester_gui.py`（`RULE_REV =
"R12-2026.10.24"` + 变更说明）、`_check_sensor_judge.py`（§12 改写 + 新增 §13）、
`测试方案.md`（v1.11 头部、§二 判据表、§三 第 7 项、§九 新增「R12 证伪」一行、§十 实测⑦）、
`Pixhawk_v6x_检测指令.xlsx`（判定总则第 17/18 条）、`_probe_mag1_fail2.py`、
`_probe_r11_r12_live.py`、`_sync_xlsx_rule17.py`、`_sync_xlsx_rule18.py`、`UPDATE_NOTES.md`。

## 工具顶部新增「恢复默认配置」按钮（2026-10-23 晚，维护动作，非测试项）

用户要求：在工具上方加一个按钮，点击后给飞控恢复固件默认配置，恢复完自动 reboot。
**只保留一次普通确认，不做风险清单、勾选和倒计时**。

### 界面与交互

- 位置：连接栏最右侧，红色 `Danger.TButton`，与「连接 / 自动测试」隔开；
  **只在已连接、且没有测试或维护动作时可用**。
- 点击后只弹一次系统确认框：「确认将飞控恢复为固件默认配置并重启？」。
  取消即返回，不发任何命令；确认后关闭结果面板里的旧结果，进入维护态。
- 维护期间：连接 / 开始 / 停止 / 恢复按钮全部禁用，端口监视线程的
  `wait_heartbeat` 与自动重连全部让路（否则会和 NSH 抢同一个串口）。
- 完成后不弹汇总框，状态栏显示「默认配置已恢复并重启；等待飞控重新连接…」，
  核对结果写日志；重连后**不自动开测**（`_post_reset`），等操作员点「开始测试」。
- 失败时弹错误框并明确写「飞控没有重启」。

### 恢复顺序（源码依据）

```
param reset_all
  → 等 autosave 落盘 3.0 s
  → 核对 SYS_AUTOSTART / RC_CRSF_PRT_CFG / CAL_GYRO0_ID 均为默认 0
  → 无条件显式 param save（同步），等 0.3 s 后复核「值仍是默认 + marker 不再是 *」
  → 只有「值 = 默认」且「显式保存成功且复核干净」都确认后才 reboot
```

- `param reset_all`（`src/systemcmds/param/param.cpp:360`）→ `param_reset_all()`
  （`src/lib/parameters/parameters.cpp:582`）→ `param_reset_all_internal(true)`，
  后者只是**请求** autosave；`ParamAutosave::request()`（`autosave.cpp:50-70`）
  固定延迟 300 ms、两次保存最小间隔 2 s，写 FRAM 最坏约 300 ms。
  因此等待 `AUTOSAVE_WAIT = 3.0 s`，**绝不 reset 完立即 reboot**（会把没落盘的默认值丢掉）。
- **为什么等待之后还要无条件 `param save`（不能只看 `param show` 的 `*`）**：
  `param_reset_all_internal()` 只清 `user_config`，**不会设置 `params_unsaved` 位**
  （`parameters.cpp:545-585`），而 `*` 正是读这个位（`parameters.cpp:256-259`）。
  所以 reset 之后 marker 常常已经是空格，它**不能证明 autosave 真的落盘**。
  显式 `param save` 是同步调用：成功无输出，失败打印
  `ERROR [param] Param save failed (%i)`（`param.cpp:190-200`），会被 `_run` 抓住；
  保存成功后固件执行 `params_unsaved.reset()`（`parameters.cpp:760`），
  此后的 marker 才有意义（用来抓「保存后又被改参数」的竞态）。
- 先等 3 s 再 save，是为了不与还在排队的 autosave 并发写 FRAM。
- 任一步失败（无回显、固件 `ERROR`、值不是默认、找不到参数、保存后仍 `*`）都**不重启**，
  抛 `FactoryResetError`，把固件报错原文逐条带进错误框。
- `reboot` 后串口断开属预期；调用方关闭本地连接并交给端口监听自动重连。

### 改动文件

- 新增 `factory_reset.py`：纯逻辑，可注入 `sleep`，不依赖 Tkinter。
- `pixhawk_tester_gui.py`：顶部按钮、简单确认、`_maintenance` 维护态、
  `_post_reset` 抑制自动开测、完成 / 失败处理。
- `PIXhawkTester.spec`：datas 增加 `factory_reset.py`。
- 新增 `_check_factory_reset.py`（48 项离线断言：正常路径 / save 报错 / 保存后 marker 仍 `*` /
  保存后值变 / 核对值非默认 / `reset_all` 报错 / 空回显 / 找不到取值 / reboot 掉线 /
  `param show` 解析 / GUI 源码约束 / spec 打包项）与 `_smoke_gui_reset.py`
  （真实构建 GUI 但不启动端口扫描、不碰 COM4；验证按钮状态与只弹一次确认框）。
- 新增 `_probe_factory_reset.py`（上板实测：走 GUI 同一入口，证据
  `_factory_reset_evidence.txt`，**破坏性，勿在不想清空的板子上跑**）。
- 新增 `_verify_exe_r10.py`（exe 交付校验）、`_sync_xlsx_rule16.py`（同步判定总则第 16 条措辞）。
- **`RULE_REV` 保持 R10**：这是维护动作，不改任何检测项目的判据。

### 验证状态

- 离线：新增 48 项断言、GUI 冒烟、原有六套断言、`py_compile` 全部通过。
- 板上只读验证（2026-10-23 晚，COM4 @ 57600）：真实 `param show` 多出一行图例
  `Symbols: x = used, + = saved, * = unsaved`，解析器仍能正确取到 `(值, marker)`。
  恢复前本板 `SYS_AUTOSTART=4001(+)`、`RC_CRSF_PRT_CFG=300(+)`、`CAL_GYRO0_ID=2752522(+)`
  —— 三个锚点都是「已保存的非默认值」。证据：`_reset_param_parser_evidence.txt`。
- **破坏性全流程已上板实测（2026-10-23 18:40，操作员确认「直接清空」）**：
  脚本 `_probe_factory_reset.py` 走的正是 GUI 按钮同一个入口
  `restore_firmware_defaults(conn, log=...)`，证据 `_factory_reset_evidence.txt`。
  实测序列与耗时（全程 4.7 s 下发完 reboot）：
    - `param reset_all` 回显 24 字符 → 等 3.0 s → 三个锚点 **已经是 0 且 marker 为空格**
      （`SYS_AUTOSTART 4001→0`、`RC_CRSF_PRT_CFG 300→0`、`CAL_GYRO0_ID 2752522→0`）；
      这正是「marker 干净不能证明落盘」的现场佐证——此时我们还没显式保存；
    - 无条件 `param save`（回显 19 字符、无 ERROR）→ 0.3 s 后复核三值仍 0、marker 仍干净 → 才发 `reboot`；
    - reboot 后 **12 s** 端口监视可重新连上（`SYS_AUTOSTART=0` 时 USB 上的
      MAVLink/NSH 仍然起来，工具能自愈，不会卡在「重启后连不上」）；
    - 重连后三个锚点仍为 `0 / marker 空格` → 证明真的落进 FRAM，而不是只在 RAM 里。
  副作用（预期，已告知）：机型与校准数据一并清空，这台台架板要用回 4001 需手动
  `param set SYS_AUTOSTART 4001` + `param save` 并重新校准。
- 启动日志侧的连带确认：恢复后开机日志仅剩
  `ERROR [init] No airframe file found for SYS_AUTOSTART value`，该条**早在白名单内**
  （判为配置差异、非硬件），所以「刚恢复默认配置的板子」不会被本工具误判 FAIL；
  `crsf_rc Task start failed` 恢复后不再出现。**但这不构成 A/B 证据**：恢复前那次快照的
  4 KB 环形缓冲已被 49 条 `uavcan GetNodeInfo` 刷屏冲光（实测 `reset 前 crsf_rc 0 条`），
  「有 RC 参数时报错」的正例仍以此前的 `_crsf_rc_evidence.txt` 为准；本次只是与
  「参数归 0 → 冲突源头消失」的源码结论方向一致。
  缓冲区里那行 `nsh> ERROR [` 是回显与日志交错的半行，判据用 `^ERROR\b` 匹配，不会被计入。
- 打包：上板实测通过后已重打包 —— `dist/PIXhawkTester.exe`
  **20,601,832 字节（2026-10-23 18:43）**，启动横幅 `Build: 2026-10-23 18:43  Rules: R10-2026.10.23`。
  交付校验 `_verify_exe_r10.py`（三步，exit 0）：① 内嵌 **8** 份源码副本与磁盘源码
  SHA-256 逐条一致（新增 `factory_reset.py`）；② PYZ 执行件里 `factory_reset` 模块
  命中 `param reset_all` / `param save（显式落盘）` / `未重启飞控` / 三个锚点名，
  且 R8 的未校准判据文案仍在、旧符号未回潮；③ GUI 主脚本含「恢复默认配置」
  `Danger.TButton` 与一次普通确认文案，旧的风险清单文案（`我已了解上述后果`、
  `确认恢复并重启`）与旧版本号 `R8/R9-2026.10.23` 均已消失。
  首跑 `_verify_exe_r10.py` 时曾因「只递归 str 常量、没进 tuple 常量」误报三个锚点名缺失，
  已修正为递归容器（`DEFAULT_CHECKS` 是模块级 tuple 常量）。
- 打包后启动实测：临时占住 COM4 再启动 exe，进程正常进入主循环、端口监视按预期连接失败
  并继续扫描，无缺失模块导致的启动崩溃（验证完已关闭**我自己启动的**这两个进程，
  未动用户的 MissionPlanner）。

## 启动日志白名单增加 RC 串口驱动的配置冲突（2026-10-23 傍晚，判据 R10）

产线板报告：`测试项目: 启动日志检查 状态: 失败 详细信息: 启动日志存在 1 条白名单外报错：
ERROR [crsf_rc] Task start failed (-1)`。按 PX4 1.17 源码逐行核对后确认**不是硬件问题**，
按要求加入非硬件白名单。

### 为什么固件会打这一条

V6X 的 RC 串口和 PX4IO 串口是同一个 `/dev/ttyS5`
（`boards/px4/fmu-v6x/default.px4board:10` 的 `CONFIG_BOARD_SERIAL_RC` 与
`boards/px4/fmu-v6x/src/board_config.h:62` 的 `PX4IO_SERIAL_DEVICE`）。rcS 先启动 `px4io`
（`ROMFS/px4fmu_common/init.d/rcS:414`），随后才执行 `. rc.serial`（同文件 508 行）。
只要 `RC_CRSF_PRT_CFG=300`（把 RC 指到 RC 口），rc.serial 就会下发
`crsf_rc start -d /dev/ttyS5`，驱动 `CrsfRc.cpp:100` 的 `board_rc_conflicting()` 发现
`/dev/px4io` 已存在 → 打一条 **INFO**（`unable to start, conflict with PX4IO on …`）→
`task_spawn` 返回 −1 → `ModuleBase` 在 `platforms/common/include/px4_platform_common/module.h:212`
补打这条 **ERROR**。

`task_spawn` 返回 −1 的三条路径（缺 `-d`、板级冲突、`new` 失败）**全都发生在打开串口、
接触收发器之前**，这条打印里没有任何器件应答信息。默认 `RC_CRSF_PRT_CFG=0`（Disabled），
这块板带的是非默认配置（很可能来自 SD/FRAM 参数备份）。dsm/ghst/sbus 三个驱动的
`board_rc_conflicting()` 分支结构相同（`DsmRc.cpp:96`、`GhstRc.cpp:91`、`SbusRc.cpp:88`）。

### 改了什么

- `hardware_tests.py`：`_NON_HW_ERROR_NOTES` 增加 `crsf_rc / dsm_rc / ghst_rc / sbus_rc`
  的 `Task start failed` 四条，标签为「RC 串口驱动未启动(参数把 RC 指到 /dev/ttyS5=IO 专用串口；
  非硬件；RC 功能未验证)」。**原文照旧全部显示**，不静默吞掉；同一驱动的其它 ERROR
  （如 `open /dev/ttyS5 failed`）仍判 FAIL，不做整族放行。
- `test_dmesg_check` docstring 补上这一族与「放行 ≠ RC 已通过」的说明；
  `RULE_REV` 升至 **R10-2026.10.23**（GUI 标题栏 / CLI 头 / 日志同步）。
- `_check_dmesg_judge.py`：新增第 9~11 组断言——本机实报场景 PASS 且原文可见 + 标注
  「非硬件 / RC 功能未验证」；四种驱动全部放行；串口打开失败仍 FAIL。该套现在 21 项断言全过。
- 文档/Excel：`测试方案.md` v1.9（§六 源码链路、§七 规则、§二 复核表第 21 项、§九 证伪记录、
  §十 验证状态）；Excel 启动日志行与「判定总则」新增第 15 条（配置/板级复用冲突不判器件故障）。

### 怎么从源头消掉这条打印

产线若不需要 RC：`RC_CRSF_PRT_CFG=0`（其实四族端口参数都设 0）→ `param save` → 重启。
若产品需要 CRSF：把它指到一个空闲 UART（不要用 `/dev/ttyS5`），同样 `param save` 后重启。
本工具不测 RC 收发，白名单只免除「启动日志」项的误判；RC 功能要另做实测。

### 验证状态

六套离线断言（param / sensor / dmesg / can / phy / problem_report）全部通过，`py_compile` 通过。
**本轮未做板上回归、未重打包 exe**：串口仍被用户正在运行的 GUI/地面站占用，按
「修改后先实测再打包」的纪律 `dist/PIXhawkTester.exe` 保持上一版（R8）未动；COM 口释放后
需补 `_t_full.py` 全项回归 + `_verify_exe_r10.py` 校验 + 重打包。

**收口（2026-10-23 晚）**：`_verify_exe_r10.py` 校验通过、exe 已重打包（18:43，20,601,832 字节），
「恢复默认配置」全流程已上板实测（见本文第一节）。仍**未做**的是 `_t_full.py` 全项回归——
台架板刚被恢复到固件默认（`SYS_AUTOSTART=0`、无校准），此时跑 25 项检测出来的大量
FAIL/WARN 只反映「没配机型」，不能当作判据好坏的证据；要复测请先把机型设回 4001 并 `param save`
重启，或在下一块产线板上直接跑。

## 全 25 项判据按「出厂不校准的裸板」逐项复核（2026-10-23 傍晚，判据 R9）

用户要求：**重新复核所有的检测项目和判断标准，以出厂不校准的原始设备为样本测试**。
做法是把注册表里 25 项（14 传感器含 GPS/电池 + 6 存储器 + 1 启动日志 + 3 板级器件 + 1 CAN）
逐项问一句：「这条判据的证据里，有没有哪一项只有『校准过的板子』才成立？」
逐项复核表在 `测试方案.md` §二 末。净结果：**只有 2 项真的把校准取值当证据**，另有 2 个
在复核过程中发现的缺口一并改掉。

### 1. 去掉参数区项对 `CAL_*` 取值的依赖（10b/10c）

旧写法：`参数区可读性` 发现半截包时，会 `param show CAL_GYRO0_ID` 取它的值，非 0 就说
「参数已从 SD 备份恢复生效」，为 0 就说「本板参数尚未校准」。

这条在未校准板上两头都推不出结论——出厂不做校准，`CAL_GYRO0_ID` **本来就该是 0**，
读到 0 既可能是「没落盘」也可能是「压根没校准」；用它当证据与「以不校准裸板为样本」这个
前提自相矛盾。改成三类不随校准变化的事实：

| 证据 | 来源 | 说明 |
|---|---|---|
| 解码内容与**节点清单** | 只读 `bsondump /fs/mtd_params` | 断在第几个节点、断点前解出哪些参数，逐个列出 |
| 本次开机 import 状态 | rcS **专有**签名 `param import failed`（`hardware_tests.boot_param_import_failed`） | `[bsondump] failed (-1)` 那族是开机兜底打印与工具探针共用的，不能当开机证据；启动段被环形缓冲冲掉时输出「未知」而不是「没失败」 |
| 兜底来源 | 只读探测 `bsondump /fs/microsd/parameters_backup.bson` | 在位且完整 / 打不开（＝无卡或卡上没这文件 → 只能跑固件默认参数）/ 本身也不完整 / 探测无输出＝未知 |

`FRAM 写通路自检` 的两遍复核同时从「比字节数 + `CAL_GYRO0_ID` 前后取值」改成
**比字节数 + 节点清单**（名字逐个比）——个数相同但内容不同也能抓到。
`PROBE_PARAM` 与 `_param_value()` 已从源码删除。

### 2. 判器件的合理性超差，FAIL 前强制现采复读一次

R8 把阈值改到 raw 上，但留了一个缺口：**一次 `listener` 快照就判坏件**。一次快照只是 1~2 个
转换结果，搬运、敲击、瞬时气流都能造出「量级超差」；而同一组三路来自**同一次**快照，
把它们当两条独立证据不成立。

R9 起，凡会把某一路判成器件坏的判据（陀螺/加速度计量级、同板互差、磁力计量程、
气压量程与两路差、nan/inf，以及**温度越界、缺 x/y/z / pressure 字段**——后两类可能是
串口输出被截断或单次转换坏值，同样不能一次定案），先 `force` 丢弃缓存、重新下发
`listener` 现采一次：

| 复读结果 | 处置 |
|---|---|
| 两轮都超差 | **FAIL**，并排印出首轮与复读读数 + 「量级稳定，不是搬运或瞬时受扰」 |
| 两轮都异常（温度/字段类） | **FAIL** + 「两次独立现采均异常，不是串口偶发截断或单次转换坏值」 |
| 不复现 | 降级 **WARN**：「未复现不判器件，请静置勿碰复测一次」 |
| 复读取不到该实例 | 仍按首轮判 **FAIL**，但如实标注「复读采样失败（本次只有一次快照）」 |
| 首轮就没超差 | 不额外采样（健康件不多花时间） |

「数据不新鲜」刻意不复读：它描述的是「此刻没在更新」，复读只会更差，且速率层
（`uorb top` 的 RATE）已独立把关，复读既救不了也证不了。

代价如实记：只在超差时多一条 `listener`，约 +0.4~0.6 s/项；正常板全轮耗时与 R8 持平。

### 3. 复核中确认「不受校准影响」的几处（写进文档，避免以后又被当成疑点）

- **刷新率判据**：下限来自 `IMU_GYRO_RATEMAX=400`（`imu_gyro_parameters.c:140`，固件默认值就是
  400）与各器件配置，未校准板一样成立 → 不存在「参数没校准所以速率判据变松」。
- **启动日志项**：「Preflight Fail: Accel N uncalibrated」族是 **WARN** 级
  （`accelerometerCheck.cpp:98`、`gyroCheck.cpp:98`、`magnetometerCheck.cpp:117`；板上
  `_boot_dmesg.txt` 里正是 `WARN [health_and_arming_checks] …`），本项只数 `^ERROR`；
  ERROR 级校准打印点不着——`Utilities.cpp:131` 要求 >4 个器件，`Gyroscope.cpp:186` /
  `Accelerometer.cpp:199` 被 `if (_priority != CAL_PRIO_UNINITIALIZED)` 挡住，而未校准板 PRIO = −1。
  副作用一并记录：少一族运行期 ERROR ⇒ 环形缓冲冲得更慢，对本项只有好处。
- **GPS / 电池**：判的是「在位 + 有没有有效读数」，`voltage_v` 是 `BATT_*` 折算结果，
  未标定时的绝对误差不作为硬件判据。
- **CAN**：`UAVCAN_ENABLE=0` 是配置状态不是校准状态，FAIL 文案改为明说「不判焊接」，
  并指向 `参数区可读性` 项去查参数来源。

### 4. 复核时发现并顺手修掉的两个准确性问题

- **电池 `voltage_v` 为 nan**：旧代码走「无 voltage_v 字段」这条 FAIL 文案，把「驱动给不出有效
  转换结果」说成「字段缺失」；且 `nan < 0.5` 恒为 False，若不改分支有静默放行风险。
  现在单列「电压读数为非有限值(nan/inf)，电源模块采样通路无效」。
- **nan/inf 的读数摘要为空**：复读时信息栏要并排两轮读数，旧写法 val_txt 留空看不出超差在哪，
  现补「X=…, Y=…, Z=…（非有限值，无有效读数）」；气压计 nan 也从「缺少 pressure 数据」
  改判到「驱动输出无效」并纳入复读。

### 5. 验证与产物（本轮**未上板、未打包**）

- 离线断言全过：`_check_param_judge.py` 14 组场景（含新 §14：源码里 `PROBE_PARAM`/`_param_value`
  已消失，且**整条存储器套件真实下发的指令清单里零条 `param show`**——用跑一遍记录指令取证，
  不扫源码，免得误伤必须保留的成因说明）；`_check_sensor_judge.py` **86 项**（新 §8b 复读四态 +
  温度越界/字段缺失复读、§10 GPS/电池边界、§11 源码纪律）；`_check_dmesg_judge` / `_check_can_parser` / `_check_phy_judge` /
  `_check_problem_report` 复跑全过。
- **Excel 同步**：`gen_excel.py` 第 1/4/7/10/11/14/22/99 项与 15b/15c、判定总则第 13 条
  （47→86 项断言）全部改到 R9，新增第 14 条总则（「判硬件坏不许靠单次采样或校准取值」）；
  重新生成 `Pixhawk_v6x_检测指令.xlsx`（25 项 / 22 覆盖行 / 14 条总则，33,327 字节），
  生成后逐格扫描：R9 新文案在位，`47 条断言` / `本机尚未校准` / `电压无效（0 或 nan）`
  / `PROBE_PARAM` 均 0 处残留。
- **板上回归与 exe 重打包待做**：写这份说明时机器上只有 COM12（Pixhawk USB 虚拟串口），
  且被正在运行的 MissionPlanner 独占（`PermissionError`）。按「修改后先实测再打包 exe」的纪律，
  `dist/PIXhawkTester.exe` 保持 R8 版未动。串口释放后的收口三步已写进 `测试方案.md` §十。
- 判据版本升到 **R9-2026.10.23**（GUI 标题栏 + CLI 头），源码与文档同步；
  `RULE_REV` 的作用就是现场一眼分辨跑的是哪套规则。

---

## 传感器合理性一律改按「出厂不做校准」的 raw 判定（2026-10-23 下午，判据 R8）

起因是 GUI 截图上两条 FAIL：`陀螺仪 IMU#2 max|ω|=0.0638 rad/s`、`加速度计 IMU#2 |a|=8.603 超出
8.81~10.81`，用户明确「**正常出厂检测都不校准，因此都按照没有校准的标准来测试**」。
结论是这两条里**有一条是误报**（把「没校准」当「坏」），另一条是真坏件，但旧文案给的理由不成立。

### 1. 先把数据路径从源码钉死（不是推测）

| 核对点 | 结果 |
|---|---|
| `listener sensor_gyro/sensor_accel` 是不是校准后的值 | **不是**。校准在 `src/modules/sensors/vehicle_imu/VehicleIMU.cpp:546` `_gyro_calibration.Correct(delta_angle / gyro_dt_s)`、`:558` `_accel_calibration.Correct(delta_velocity / accel_dt_s)` 才叠加，listener 读的是驱动 raw |
| 校准量的形式 | `src/lib/sensor_calibration/{Gyroscope,Accelerometer,Magnetometer}.hpp`（`namespace calibration`）：`Correct(data) = _rotation * ((data − _thermal_offset − _offset) .* _scale)` —— 只减偏置、乘标度，不回写 raw 话题 |
| 磁力计同理？ | 是。`src/lib/drivers/magnetometer/PX4Magnetometer.cpp:65-79` 组包后直接 publish `sensor_mag`，驱动侧完全不碰 `CAL_MAG*`（全树只有 ekf2 / commander 调 `Magnetometer::Correct`） |
| 固件自己怎么看 raw 零偏 | `src/modules/gyro_calibration/GyroCalibration.cpp` 用静置中位数**去求**零偏再存进 `CAL_GYROx_*`；它还用「加速度增量 > 0.5 m/s²」「\|a\| > 1.3 g」「方差 > 0.001」判是否在动——即固件也不认为静置 raw 该等于 0 / 1 g |

所以旧判据 `静止 max|ω| < 0.05 rad/s 否则 FAIL` 与 `|a| = 9.81 ± 1.0` 都建立在一个产线不成立的前提上。

### 2. 板上取证（`_uncal_evidence.txt`、`_uncal_drift_evidence.txt`、`_uncal_params_evidence.txt`）

- **raw 快照 3 次**（静置勿碰）：异常路是实例 1 = ICM-42688-P（SPI:2，device_id 2490386），
  gyro z = 0.06662 / 0.06896 / 0.06731（≈3.8 dps，稳定）；accel z = −8.61625 / −8.62535，
  同板实例 0 = −9.80625、实例 2 = −9.81084。
- **稳定性 2 轮 ×6 次 ×12 s**（含芯片温度）：#1 gyro 3.68~3.98 dps、|a| 8.614~8.642，温度 37.42~37.63 ℃
  → 量级固定、不随温度漂，也不是受振（受振只会抬高模长）。好料两路 |a| 偏 ≤0.09、max|ω| ≤1.55 dps。
- **校准参数（通配符读取）**：`CAL_ACC0_ID=0`、`CAL_ACC2_ID=0`（这两路从未校准，却读 9.77~9.80）；
  `CAL_GYRO1_*OFF` = −0.0329/0.0246/**0.0617**，与异常路 raw 逐轴一致 → 那 3.8 dps 正是被存过的零偏，
  下游早修掉了；三路 `XSCALE` 全 = 1 → 灵敏度从未修正。
  > 顺带修正本文档此前的两处口径错误：① 曾写「FRAM 包里一个 `CAL_ACC*` 都没有 → 三路加速度计从未校准」，
  > 实测这块板 `CAL_ACC1_ID=2490386` 是存过的（实例 0/2 才是没校准）；② 早期探针用过错误参数名
  > `CAL_ACCEL0_ID`，以及不带 `*` 的 `param show CAL_ACC`，两种都会返回空、得出「查无此参」的假结论。
  > 现在一律用 `param show CAL_ACC*` 形式，`_probe_uncal_params.py` 已固化并留档。

### 3. 判据改动（两级：可疑 → WARN 不判坏 / 超差 → FAIL 判器件）

| 项 | 旧 | 新 |
|---|---|---|
| 陀螺静止零偏 | `max\|x/y/z\| ≥ 0.05 rad/s` → FAIL | < 0.05 PASS；0.05~0.175 rad/s（2.9~10 dps）**WARN**；≥ 0.175 rad/s（10 dps）FAIL |
| 加速度计静置模长 | 偏离 1 g > 1.0 → FAIL | ≤0.5 PASS；0.5~1.0 **WARN**；> 1.0 FAIL；**另加同板互差**：本路 `dev=\|\|a\|−g\|` 比其它路中位数多 > 0.5 → FAIL |
| 磁力计模长 | 0.10~1.50 Ga（无依据说明） | 区间不变，但写明依据：raw 不含 CAL_MAG 修正、必留硬磁偏置（本板 0.36 G），只判「有没有像样读数」；FAIL 文案明写「不是校准问题」 |
| nan / inf | 比较运算对 nan 恒 False → **静默 PASS** | 一律 FAIL（「驱动输出无效，判该路异常」） |
| 文案 | 陀螺只印实测值、不印阈值 | 阈值、dps 换算、同板其它路对照值/中位数、允许区间、以及「按未校准判据不判坏」全部印出；兜底刷新率 WARN 与合理性 WARN 合并列出，互不吞掉 |

同板互差的对照量刻意取 `dev` 而不是模长本身：直接比模长会在「两路一起受扰偏移、一路正常」时
把唯一健康的那颗判成坏件——`_check_sensor_judge.py` §6b 用构造样本专门守这条反向。

### 4. 本块台的硬件结论（这才是用户真正要的答案）

- **陀螺仪 IMU#2（ICM-42688-P，SPI:2）不判坏**：raw 3.8 dps 属未校准零偏量级（板上存过的
  `CAL_GYRO1_*` 就是这个值，按固件 `Correct()` 算完只剩 0.28 dps）。旧版这条是**误报**。
- **加速度计 IMU#2 判坏件**：|a| 稳定 8.61~8.64，比 1 g 低 ~12%，而同板两块未校准好料偏 ≤0.09；
  灵敏度误差规格 ±1~2%，且按存过的偏置算完仍只有 9.01（`XSCALE=1` 说明灵敏度从没被修正过，
  也没有任何校准能修回比例误差）。→ 器件本身或焊接/供电异常，与校准状态无关，建议复测后按坏件处理。

### 5. 验证与产物

- 离线断言 `_check_sensor_judge.py`（新建，全部用板上真实文本构造）**47 项全过**
  （R9 复核时扩到 86 项，见本文顶部）；
  另四套 `_check_param_judge` / `_check_dmesg_judge` / `_check_can_parser` / `_check_phy_judge` 复跑全过。
- 板上回归 `_t_full.py` 19 项连跑两轮：**16 PASS / 2 WARN / 1 FAIL，9 s**（`_t_full_out9.txt`），
  WARN = 启动段被运行期日志覆盖（环境）+ 陀螺 IMU#2 零偏可疑；FAIL 只剩加速度计 IMU#2 这一条真坏件。
- 判据版本升到 **R8-2026.10.23**（GUI 标题与 CLI 头都带），文档同步：测试方案 §二新增
  「合理性阈值的来源」、§三传感器行改为两级判据、§十新增「板上取证⑦」与一条诚实缺口
  （全新未校准板的 raw 分布样本量只有 1 块板，上线前建议用 `_probe_uncal_drift.py` 抓 3~5 块复定可疑线）；
  Excel 生成脚本 `L` 前缀、传感器 1/4/7 行、判定总则规则 7 改写并新增第 13 条规则，
  重新生成 `Pixhawk_v6x_检测指令.xlsx`（25 项 / 22 覆盖行 / 13 条总则，30,860 字节；
  生成后逐格扫描确认旧文案 `9.81 ± 1.0` 等 0 处残留、20 格含新判据字样）。
- **exe**：`dist/PIXhawkTester.exe` 重打包为 **20,578,720 字节（10-23 15:30）**，校验脚本固化为
  `_verify_exe_r8.py`（三步，全部通过）：
  ① 内嵌 7 个源码副本与磁盘源码 **SHA-256 逐条比对：7 个一致、0 个不一致**；
  ② **真正执行的 PYZ 字节码**（不只是 datas 副本）里 `sensor_tests` 命中 R8 全部新文案
  ——`静止零偏偏大（可疑，不判坏）`、`静止零偏超差`、`静置模长超差`、`与同板其它路互差`、
  `读数非有限值(nan/inf)`、`未校准好料实测偏离 ≤0.09`、`raw 里留着硬磁偏置也只可能落在这个区间内`、
  `按未校准判据不判坏`；旧判据符号 `GYRO_STATIC_MAX`、`静止角速度偏大`、`9.81 ± 1.0`、`静置模长 = 9.81`
  **全部 0 命中**；③ GUI 主脚本含 `R8-2026.10.23`，`R7-2026.10.23` / `R6-` 已消失。
  （条目是 zlib 压缩的，直接搜 exe 整体字节会全判「缺」，必须 `CArchiveReader.extract()` 解压后再比。）
  > 需要知情：PyInstaller 是直接覆写 `dist/PIXhawkTester.exe`，上一轮那份（10-23 08:55，R7）已被覆盖、
  > 无备份。目录里**仍在的旧判据副本**：`dist_v3/PIXhawkTester.exe` + `dist_v3/PIXhawkTesterCLI.exe`
  > （10-10 13:39）与 `out_gui/dist/PIXhawkTester.exe`（10-22 12:11）——跑它们既没有新判据、也没有
  > 白名单与参数区三项，正是上一轮「板上已修好却仍报错」的根因。删除或改名隔离需要你点头，
  > 我没有擅自动这几份文件；只需确认现场用的到底是哪一份（看窗口标题栏的 `判据 R8-2026.10.23`）。
- **本轮没有破坏性操作**：只读 `listener` / `uorb top` / `param show`，无 `param save`、无 reboot、
  不改参数；`param save` 只发生在回归里 10c 写自检项的正常路径上（FRAM 包 26 节点/562 B → 30 节点/644 B，
  取值未变）。

## 「还是会报 `ERROR [bsondump] failed (-1)`」追到底 + 报错项一律全部列出（2026-10-23，判据 R7）

起因是两条并到的反馈：① 「报错失败的项目要在信息栏全部列出」；② 「另外还是会报
`ERROR [bsondump] failed (-1)`，一起分析并改动」。两条都属于同一类问题——**工具给的信息
要么不全、要么归因不准，操作工据此无法判硬件好坏**。本轮全部结论有板上取证文件支撑。

### 1. `bsondump failed (-1)` 为什么「还在报」：先分清「谁打印的」

板上这块 10-22 晚修好的板子，参数区现在是好的，但报错并不会自动从所有人的屏幕上消失。
逐项取证（`_bson_still_evidence.txt`、`_bson_after_reboot_evidence.txt`、`_clean_boot_evidence.txt`）：

| 取证 | 现场结果 | 定论 |
|---|---|---|
| 跑本工具只读探针**前后各抓一次 dmesg** | 参数族签名计数探针前已全为 0，探针后**新增 ERROR = 0**；缓冲区里只剩 65 条 uavcan `GetNodeInfo` | 完整包下**本工具自己不会打印这一条**，排除「工具探针制造报错」的怀疑 |
| `bsondump /fs/mtd_params` 现场内容 | `BSON document size 562` → 26 节点 → `BSON_EOO` → `decoded 562 bytes` | 比 10-22 那份多 1 个节点，是写自检那次 `param save` 的正常结果 |
| NSH `reboot`（等价重新上电）后立即抓 | 启动段还在缓冲区（51 行，首行 `NuttShell (NSH)` + `HW arch: PX4_FMU_V6X`），参数族签名**仍为 0**，全部 ERROR 只有 1 条白名单 `No airframe file found`；FRAM 包重读仍 562/`EOO` | **重写后的完整内容跨断电保持** → 「落盘不保持」这一硬件可能也排除 |
| 目录里并存的 exe | `dist/PIXhawkTester.exe`（10-23 08:55 本轮）、`out_gui/dist`（10-22 12:11）、`dist_v3`（10-10 13:39，另含 CLI）共 4 份 | 旧构建里**既没有白名单也没有新检测项**，跑它就是会照刷那族报错 |

于是「还在报」只剩三种来源：**跑的是旧 exe** / **这块板还没跑过一次新版写自检 + 重新上电**
（半截包不会自己长回来）/ **把开机兜底打印与工具探针打印混为一谈**。第三种已在代码里根治——
同一族签名按打印者拆成两类：

- **只有 rcS 会打印**：`param import failed`、`importing from '/fs/mtd_params' failed` →
  见到就能断定「本次开机导入失败」，也是「参数区可读性」项唯一接受的开机失败证据；
- **开机兜底与本工具探针都会打印**：`unsupported node type`、`[bsondump] failed (-1)` →
  标注改为「启动兜底与本工具只读探针均可打印；判定以参数区可读性项为准」，不再当作开机失败证据。

配套给「参数区可读性」加了**三态交叉核对**，直接写进结论：失败（见 rcS 独有签名，提示重新上电，
仍报即硬件）／未见失败（启动段仍在缓冲区，可确认）／**未知**（启动段被运行期日志冲掉时不再谎称
「没失败」，以现场读回为准）。

### 2. 报错与失败项一律全部列出（第 5 条原则）

- `test_framework.enumerate_all(lines, sep)`：逐条列出、同一条重复的合并成「… xN」，不截断；
- 启动日志项的软性报错改为「**N 条 分类标签: 逐条原文**」（原来只给条数 + 第一条），
  白名单外报错同样逐条列全，不静默丢弃；
- GUI「问题明细」面板：把本轮全部 FAIL/WARN **逐条完整展开**，列宽按最长消息自适应
  （`min(900, max(320, 最宽行))`），窗口标题与面板都带「判据 R7-2026.10.23 · 构建时间戳」；
- CLI `print_problem_report()`：失败 N 项 / 警告 M 项逐条按 76 列换行打全文，
  末尾总结语改为「全部原因见下方「问题明细」」；
- 回归脚本 `_t_full.py`：PASS 才截成一行摘要，FAIL/WARN 打全文并落盘 `_t_full_out.txt`。

### 3. 离线断言与板上回归

- `_check_dmesg_judge.py`：新增「白名单外 12 条报错全部列出 / 消息里出现「12 条」/ 无字符截断 /
  软性报错全保留 / 按来源分组计数 / 重复行折叠成 …x3」；
- `_check_param_judge.py`：新增 §3b（三态交叉核对都要出现在「参数区可读性」结论里）、
  §8b（两类来源都写「判定以参数区可读性项为准」，且 rcS 四条原文都在）、
  §8c（`boot_param_import_failed` 三态：True/False/缓冲区被冲掉→None）；
  §8 的期望从「6 条」改为「4 条 + 2 条 + 族内每条原文都要在」；
- 新增 `_check_problem_report.py`（汇总层：FAIL/WARN 全在、PASS 不混入、无截断）与
  `_probe_bson_still.py` / `_probe_bson_reboot.py` / `_probe_bson_after_reboot.py` /
  `_probe_clean_boot_check.py`（板上取证，输出留档）；
- 板上 `_t_full.py` 19 项（08:51）= **18 PASS / 1 WARN / 0 FAIL，9 s**，唯一 WARN 是
  「启动段已被运行期日志覆盖（72 行 / 3 条警告）」，属环境不属判据；重启后第一时间复跑三项
  （08:54）= 启动日志 **PASS**（只剩 SYS_AUTOSTART 白名单）、参数区可读性 **PASS**（走「本次开机
  未见 rcS 失败打印」分支）、写自检 **PASS**；
- `dist/PIXhawkTester.exe` 重打包 **20,572,068 字节（08:55）**，内嵌 7 个测试模块与磁盘源码
  **SHA-256 逐一比对 7 个一致 / 0 个不一致**；GUI 脚本段解压后逐串命中新文案（`判定以参数区可读性项为准`、
  `本次开机未见 rcS`、`import 状态未知`、`问题明细`、`R7-2026.10.23`），旧措辞「已恢复生效」不再出现。
  校验必须用 `CArchiveReader.extract()` 解压后再搜——条目是 zlib 压缩的，直接搜 exe 字节会全判「缺」。

### 4. 对本板做的事（需知情的副作用）

NSH `reboot` 软重启两次（等价断电重上电，取证需要）；`param save` 由写自检项正常执行，
FRAM 参数包 434 B 半截 → 562 B / 26 节点完整，参数**取值**未变（`CAL_GYRO0_ID=2752522` 前后一致）。
旧 exe 副本未删除未改名——**是否隔离由你定**，建议至少把 `out_gui/dist` 与 `dist_v3` 移出交付路径，
避免现场误跑旧判据。

## 抓到并移除了「半截参数包」的制造源：本工具旧版的 `mtd rwtest`（2026-10-22 深夜，源码定位 + 板上 A/B 取证）

起因：用户报「还是报 `ERROR [bsondump] failed (-1)`」。当时先确认了跑的是 12:11 的旧 exe
（不含白名单与新检测项），但顺着报错追下去，追出的是**本工具自己**在产线板上制造故障。

### 1. 结论链（全部现场取证，无推测步骤）

| # | 动作 | 现场结果 | 排除了什么 |
|---|---|---|---|
| ① | `param save /fs/microsd/_qdiag.bson` 现写一份，再 `bsondump` 它 | 434 B / 20 节点 → `BSON_EOO` → `decoded 434 bytes` 完整 | 格式、版本、编码器、解码器都无罪 |
| ② | `bsondump /fs/mtd_params`（FRAM 里那份） | 同样 434 B，前 6 个节点取值与①一字不差，第 7 个断成 `CAL_GY = 1094914048`（值里混着 ASCII 'C''A'）→ `killed: unsupported node type` | 不是随机位翻转、不是「参数没加载」——那份坏的确实躺在 FRAM 里 |
| ③ | 源码定位 `src/systemcmds/mtd/mtd.cpp::mtd_rwtest` | 循环每轮先 `open()` 再 `read(fd, v, 128)` **没有 lseek** → 永远读第 0 块；随后 `lseek(fd, offset)` + `write(fd, v, 128)` → 把第 0 块内容复制到 offset 128、256…；它的 memcmp 比对的正是自己刚写的那一址 → 自洽，坏板照打 `rwtest OK` | 「`mtd rwtest` 证明写通路」这个前提本身是假的 |
| ④ | A/B 复现（`_rwtest_destructive.txt`） | 干净包 → `param save` 后仍干净 → `mtd readtest -i 0` 后仍干净（只读项无罪）→ **跑一次 `mtd rwtest -i 0` 后当场断在第 8 个节点 = 文档第 128 字节**，签名与来料那份一致 → 再 `param save` 又干净 | 「autosave 打断」「旧固件遗留」等解释被替换为**已复现的确定原因** |
| ⑤ | 修复后重启抓 dmesg（`_boot_dmesg_after_resave.txt`） | 启动段指纹命中；`unsupported node type` / `param import failed` / `importing from '/fs/mtd_params' failed (-1)` / `[bsondump] failed (-1)` **整族不再出现** | 白名单放行的不是硬件问题，而是可修复的软件写坏 |

断点为什么「固定」：BSON 文档头之后第 128 字节正是 `mtd_rwtest` 第一次复制的目标偏移，
所以每块板坏的位置一样、跨 10 轮开机不变，与「接触不良」严格对立。

### 2. 检测项改动（存储器分组 5 项 → 6 项，默认集 17 项 → 18 项）

| 项 | 改动 |
|---|---|
| `FRAM (FMU) 读写` → **`FRAM (FMU) 读通路`** | 命令换成 `mtd readtest -i 0`。`mtd_readtest()` 单 fd 顺序 read 到 EOF 且要求字节数 == 分区几何（32768 B）→ 全片每块都在 SPI 上应答，是真覆盖；**只读**，PASS 文案里明说「写通路见下一项」 |
| **新增 `FRAM 写通路自检 (param save→复读)`** | 走固件自己的保存路径 `param_save_default()` 落盘 → 现场 `bsondump` 复读，要求解到 `BSON_EOO`、`实解字节数 == 文档头`、且**两次独立 open 结果完全一致**（排掉「写完只在下一次读缓存里对得上」）。前后各读一次 `CAL_GYRO0_ID` 并在文案里报告取值未变；来料半截包的板子顺手修好，文案写明「本次重写已修复」 |
| `参数区可读性 (bsondump)` | 排在写自检**之前**：先把「来料状态」如实记录，再谈修复。半截包判据补上终判依据与固定断点位置 |
| BASE / IMU 板 EEPROM | 删除 `EEPROM_RWTEST` 开关与 `_mtd_rwtest()`：在这里它等于用第 0 块（出厂信息/MAC 所在）覆盖后续所有块，**不可恢复** |
| 启动日志白名单 | 依据从「疑似非硬件、待终判」改为「终判完成：旧版 rwtest 写坏」，注释里点名「2026-10-22 之前带 `mtd rwtest` 的本工具就是产线板上这族报错的制造者」 |

排序纪律：`读通路 → 参数区可读性 → 写通路自检`（先证介质，再判内容，最后才动笔重写）。

### 3. 离线断言与板上回归

- `_check_param_judge.py`：新增第 9~13 节——GUI 注册表项名与函数同一性、分组内排序、
  「GUI 里已无 rwtest 项名」、源码注释留痕、`mtd readtest` 读通路各分支、写自检 8 种形态
  （干净 PASS / 半截 PASS+修复 / 重写仍坏 FAIL / 两次读回不一致 FAIL / save 报错 FAIL /
  无 bsondump 不做盲写 WARN / 打不开节点不 save FAIL / Preflight 噪声不算失败）、
  每次现场读不吃缓存（两次调用 = 两条 bsondump + 两次 flush），以及**行为守卫**：
  记录测试函数实际发出的命令序列必须等于
  `['mtd readtest -i 0', 'param save', 'mtd readtest -i 1', 'mtd readtest -i 2']`。全部通过。
- `_check_dmesg_judge.py`：全部断言通过（参数族整族放行，`[PX4_MTD]` 失败、`open '...' failed (2)`、
  `px4io` IO 固件启动失败等近邻签名仍 FAIL）。
- 板上 `_t_full.py` 19 项（2026-10-22 晚，COM4 @ 57600）：**19 PASS / 0 WARN / 0 FAIL，9 s**。
  `FRAM (FMU) 读通路` PASS；`参数区可读性` PASS（25 个节点 / 539 字节，与文档头一致，
  开机参数由 FRAM 自行加载）；`FRAM 写通路自检` PASS（两次独立打开一致，`CAL_GYRO0_ID=2752522` 未变）。
- 收尾时又删掉 `_partition_bytes()` 里已死的 `rwtest … testing` 解析分支（工具不再下发该命令，
  留着会让「解析到 rwtest 行」看起来仍是可能的状态），失败文案改为只提 `mtd readtest`。
  删后离线四套断言全绿 + 板上复测（`_t_full_out8.txt`）**18 PASS / 1 WARN / 0 FAIL，9 s**，
  唯一 WARN 是「启动段已被运行期日志覆盖」（板已上电很久），两块 EEPROM 分区字节数在收窄后的
  解析器下全部核对通过。

### 4. 打包

`dist/PIXhawkTester.exe` 重打包（20,559,206 字节）。验证方式：解包 exe，把内嵌的 7 个模块
（`connection` / `test_framework` / `sensor_tests` / `pixhawk_v6x_tests` / `memory_tests` /
`hardware_tests` / `can_tests`）与磁盘源码逐文件比 **SHA-256，全部一致**；GUI 字节码里含
`FRAM (FMU) 读通路` / `参数区可读性 (bsondump)` / `FRAM 写通路自检 (param save→复读)`，
不含旧项名 `FRAM (FMU) 读写`。源码里残留的 `mtd rwtest` 字样逐条用 tokenize 分类确认全部是
注释/docstring 里的成因说明（`_partition_bytes` 那条死分支已删），并由行为守卫断言真实下发
指令清单 = `['mtd readtest -i 0', 'param save', 'mtd readtest -i 1', 'mtd readtest -i 2']`。

### 5. 对本板做过的操作（需知情的副作用）

NSH `reboot` 软重启两次；`param save` 执行数次（FRAM 参数包由半截转为完整，**参数取值未变**）；
一次旧版 `mtd rwtest -i 0` 破坏实验（随即被 `param save` 修复）。取证原文一律留档，未删除：
`_rwtest_destructive.txt`、`_paramsave_evidence.txt` / `_paramsave_evidence2.txt`、
`_paramexport_evidence.txt`、`_param_import_fail.txt`、`_boot_dmesg_after_resave.txt`、
`_probe_rwtest_destructive.py` / `_probe_reboot.py` / `_probe_rebootable.py` / `_probe_bootlog.py`。

### 6. 文档同步

`测试方案.md` → v1.6（§四 10/10b/10c、§六 终判、§九 新增「`mtd rwtest` 真读写、写回原值不破坏数据」
证伪行、§十 板上实测⑤ + 剩余缺口清单）；`Pixhawk_v6x_检测指令.xlsx` 重新生成（25 条检测指令 /
22 行覆盖与缺口，判定总则第 2 条加入「自洽校验不算证据」、第 8 条改写为读/写两条独立结论、
第 9 条把 `mtd rwtest` 列入明确不用的命令）。

> 上一节（2026-10-22 晚「全项判据审计」）里 FRAM 行写的「`mtd rwtest -i 0`：非破坏的真读写」
> 已被本节证伪并替换，保留原文以便追溯。

## 全项判据审计 + 虚假证据清除（2026-10-22 晚，板上逐项取证）

目标：每一条检测项的结论只能来自**能直接指向该硬件**的证据，禁止用缓存数据、
软件侧现象或间接推断冒充「硬件正常」。逐项取证脚本与原文留档：
`_probe_ev*.py` / `_evidence*.txt`、`_probe_can_ev.py` / `_can_evidence.txt`、
`_check_can_parser.py`（离线断言）。

### 1. 清除的 5 处虚假/弱证据

| 项 | 原来的假证据 | 现在 |
|---|---|---|
| FRAM (FMU) | MAVLink `PARAM_SET`→`PARAM_READ`：参数只进 RAM，落盘要等 ParamAutosave（≥300 ms 延时 + 2 s 限速）。写读回是 **RAM→RAM**，FRAM 坏了照样 PASS | ~~`mtd rwtest -i 0`：逐 128 B 块 读→原值写回→fsync→重开→memcmp，非破坏的真读写~~ → **该行已于同日深夜证伪并再次替换**（见上一节）：现为 `mtd readtest -i 0` 只读全覆盖 + `param save`→`bsondump` 内容级写自检；`mtd rwtest` 不仅验不到写（memcmp 自洽），还会把参数区写坏 |
| SD 卡 | 固定文件名 `.hwdiag`：上一次残留未删时 `cat` 到旧内容照样 PASS；magic 串 `PXT9X7` 也出现在命令回显里 | 时间戳唯一文件名 + `rm` 清场 → 新建写 → 覆盖写（读回须含新 magic **且不含旧 magic**）→ `rm` → `ls` 确认消失；容量从 `df` 数据行解析（≥7 GiB，实测 28.8 GiB），低于规格记 WARN |
| IO 协处理器 | `listener px4io_status`「主题发布过」——只证明 FMU 侧驱动在跑，IO 是否应答无关 | `px4io status` 读 IO 侧返回的 protocol/hardware/bootloader 版本 + `IO_FW_CRC` + `status_init_ok` / `status_fmu_initialized`（实测 crc 0x6603896e）→ 才算 FMU<->IO 双向通 |
| 以太网 PHY | 旧文案「无需插网线即可检测 PHY 在 MDIO 上应答」——`ifconfig eth0` 出现只证明驱动注册 | MAC 有效 **且链路 UP** 才 PASS；DOWN 时给 WARN「PHY 收发未经实测，请接网线跑 ping 复核」，不把「没接」写成通过 |
| 启动日志 | 缓冲区已被 preflight 警告刷平时仍按「无 ERROR」PASS | 先找启动段指纹（`no broadcasting address` / `data rate:` / `ist8310` / `using network interface`），找不到 → WARN「启动段已被运行期日志覆盖，本项无法判定」；NuttX dmesg 只有约 4 KB，警告 3~4 行/秒，上电 1~2 分钟就覆盖 → 必须连接后第一时间抓（已放到 connect 的第一件事） |

### 2. CAN 项重写（口号标签是虚构的 + 单向损坏会被漏判）

取证结论（`_can_evidence.txt`）：
- `listener can_interface_status` 在板上是 **6 个实例**（uavcan 每 `start` 一次就多一组
  2 口实例），其中 instance 0/1 时间戳距今 **2241.79 s**、2/3 距今 **42.12 s** 是停更僵尸，
  只有 4/5 是活的；真口号在 `interface:` 字段里，**instance 序号 ≠ 口号**。旧实现印
  `CAN{instance+1}`，输出过 "CAN3: ΔTX=41" 这种根本不存在的口号。
- 现改为 `uavcan status` 的 `CAN1 status:` / `CAN2 status:` 分口块，口号由固件给出；
  块以空行结束（解析必须在空行处清空当前口号，否则 `cycle time` 那些数字会挂到 CAN2 上，
  `_check_can_parser.py` 有专门负向断言）。
- **判定加严**：旧版只看 `total_rx > 0` 就 PASS——若 CAN1 接收级虚焊，CAN2 仍能收到帧，
  `total_rx > 0` 成立而坏板通过。现在要求「每个正在发送的口都出现 ΔRX > 0」（双向各自
  证明一路发送级 + 另一路接收级），单向可达明确 FAIL 并点名是哪个口没收到。
- **负增量窗口直接弃用**：帧计数器只增不减，出现负增量说明窗口跨过了 `uavcan stop/start`
  或读到陈旧输出，不参与判定；全部无效时报「无法建立可信增量，请重新上电复测」。
- 板上现状（跳线未接）实测结论：`FAIL … 仅发送、无接收；IO错误数≈发送帧数，总线上无节点
  应答（ACK 缺失）(CAN1: ΔRX=0, ΔTX=51, ΔIO错误=55; CAN2: ΔRX=0, ΔTX=49, ΔIO错误=55)`
  —— 口号正确、签名正确（RX=0 时 IO 错误 ≈ TX 就是无 ACK），整项 20.3 s。
- 传感器/电源项一并离开 MAVLink：GPS 改 `sensor_gps` 实例 + 发布率 ≥ 2 Hz + age ≤ 1.5 s，
  电池改 `battery_status` 的 `voltage_v` ≥ 0.5 V + age ≤ 3 s（MAVLink 遥测是固件转发出来的，
  转发链路通不等于模块硬件在位；顺带修掉 `_poll_gps` 里「第一次 recv_match 拿到非 GPS 消息
  就 break」导致的偶发假 FAIL）。

### 3. 缓存与执行纪律（防止拿上一块板的数据判这一块）

- `send_nsh_command` 的 `require_echo` 默认改为 **True**：只有「本次命令回显之后」出现的
  `nsh>` 才算结束。板上 2026-10-22 逐项扫过（help / mtd / mtd status / readtest / rwtest /
  listener / ifconfig / ver all / param show 67 KB / df / ls / free / dmesg 4 KB /
  px4io status / uorb top），0.2~3.0 s 全部一次取全，无截尾。
- 每轮测试开始前 `clear_sensor_cache()` + `clear_can_cache()` + **`conn.refresh_live_caches()`**
  （GUI 与 CLI 都已接）：`uorb top` 是「此刻」的速率表，必须每轮重抓，绝不复用上一块板的表。
  仍允许整会话缓存的只有两类静态信息：`ver all` 的 HW FMUM ID、`dmesg` 启动日志
  （重抓只会因为缓冲覆盖而更差，故 connect 时最先抓一次）。
- `reset_nsh_shell()` 默认**不再发 Ctrl+C**（`send_ctrl_c=True` 才发）：实测向正在正常输出
  一次性表格的 NuttX 控制台发 Ctrl+C 会打死整条 USB 链路，只能整板重新上电。
- 版本未识别时按保守兜底阈值判定的传感器项，结论从 PASS 降为 **WARN**：
  「硬件版本未识别，按保守阈值 50 Hz 判定：实测 …——未与标称率比对，不代表达标」。
  宽松阈值下「过」不能写成达标。
- CLI 侧 `sys.stdout/stderr.reconfigure(errors="replace")`：GBK 控制台遇到不可编码字符
  会抛 UnicodeEncodeError 打断整轮测试（实测 '↔' 触发），现全部用户可见文案只用 ASCII
  `<->`，并对残余风险做 replace 兜底。

### 4. 板上全项回归（2026-10-22 晚，COM4 @ 57600，跳线未接）

`_t_full.py` → **14 PASS / 2 WARN / 1 FAIL，26 s**（含 CAN 项 20.3 s）：
陀螺仪 400/402/399 Hz、加速度计 200/402/399 Hz、磁力计 20 Hz、气压计 23/23 Hz（互差 0.19 hPa）、
FRAM `mtd rwtest` PASS（params:32768B）、BASE EEPROM（mft_ver:7936B, net:256B）、
IMU EEPROM（caldata:7680B, mft_rev:256B, id:256B）、SD 28.8 GiB、IO（crc 0x6603896e）；
WARN = 启动日志（缓冲已被覆盖）+ 以太网（链路 DOWN）；FAIL = CAN（跳线未接，属预期）。

### 5. 测试方案完整性：诚实缺口（见 Excel 第 3 表「覆盖与缺口」）

工具判不了、也不该假装判的：14 路 PWM 输出/舵机驱动、蜂鸣器、RGB LED、安全开关、
各串口（TELEM/TC3/TC4/ACC）收发、精度与温漂。这些要么需要人耳人眼，要么需要治具或负载，
用软件现象冒充只会产出假 PASS，现全部作为「缺口 + 补测方式」写明，而不是塞进自动项。
明确**不做**的命令：`i2cdetect`（每次都 initialize/uninitialize 总线，会打断飞控在跑的驱动，
产线危险）、`hardfault_log check`（只写 syslog，拿不到独立结论）。
EEPROM 写通路默认不测（内容写坏即毁板），需要时置 `memory_tests.EEPROM_RWTEST = True`
（原地写回原值，非破坏）。

### 6. 跑 CLI 时才暴露的两个真 bug（此前只有 GUI 路径被实测）

1. **CLI 一启动就崩**：`run_suite()` 写死 `results.extend(fn(conn))`，只认「返回列表」的套件函数；
   而「启动日志」是排在最前的单个 `TestResult` → `TypeError: 'TestResult' object is not iterable`，
   整条 CLI 在第一项就退出（`--hardware-only` / 全跑都中招）。现在单个/列表都接受，
   并且每项补上异常兜底（单项炸只记该项 FAIL，不中断整轮）与耗时统计，行为与 GUI 一致。
2. **WARN 被总结论吞掉**：`TestSuite` 只有 passed/failed/skipped，**没有 warned**，WARN 项既不计入
   通过也不计入失败；GUI 的总结论是 `if failed == 0: 显示「全部通过」+ 绿色 PASS`，CLI 同理显示
   「全部通过 - 硬件正常」且退出码 0。也就是说本次这块有 2 项没能实测的板子，
   界面大字写「全部通过」、自动化拿到的也是 0（成功）。现在：
   - `test_framework.TestSuite` 补 `warned` 属性，套件/最终汇总都单独显示警告数；
   - GUI 顶部结论三档：有 FAIL → `FAIL`；无 FAIL 但有 WARN/SKIP → **`WARN`（橙色）**
     「通过 14/16 项，2 项警告（未实测/证据不足，需补条件复测）」；全 PASS 才给绿色「全部通过」；
   - CLI 退出码：`0` 全 PASS / `1` 有 FAIL（坏板）/ `2` 无 FAIL 但有 WARN（**不能判整板合格**）。
     产线自动化若继续把非 0 当失败、把 2 当成功，就等于把「没测」当「通过」。

### 7. CLI 默认项集与产线配置对齐（避免把「没接」报成「坏板」）

CLI 原来无条件跑全量：磁力计 ×3 + GPS ×2 + 电池 + 以太网 ping + CAN 环回，裸板（不接任何外设、
不接跳线）必然背 5~6 项 FAIL、退出码 1 —— 好板被报成坏板。现在 CLI 默认 = GUI 默认勾选的
**产线裸板集 16 项**（启动日志 1 + 板载传感器 9 + 存储器 4 + 板级器件 2），
外设类改由开关控制：`--with-optional`（磁力 #2/#3、GPS ×2、电池、ping）、
`--with-can` / `--can-only`（CAN 环回，必须接跳线）。
`run_all_hardware_tests` 里也不再重复跑 dmesg（CLI 已把它单独排在整轮最前抓，避免双重计数）。

**板上实测（CLI，2026-10-22 晚）**：16 项 = **14 PASS / 2 WARN / 0 FAIL，6.3 s，退出码 2**
（WARN = 启动日志已被覆盖、网口未插线）。三种结论组合的 GUI 判定文案已在同一台机器上用
真实控件读出验证（PASS / WARN / FAIL 各自正确）。

### 8. 重新打包（实测通过后才打）

`C:\Python314\python.exe -m PyInstaller PIXhawkTester.spec --noconfirm
--workpath out_gui/work --distpath out_gui/dist` → 复制到 `dist\PIXhawkTester.exe`
（20 543 681 字节，2026-10-22 11:02）。
启动 exe 做端到端确认：日志显示跑的就是新代码——SD 用唯一文件名
`.hwdiag_1792638221` + `PXT1-…`/`PXT2-…` 覆盖写 + `ls` 验证删除、每条 NSH 命令都
`Found prompt after echo`（require_echo 生效）、组间复位文案已是新的
「Flush NSH shell buffers」（不再发 Ctrl+C）。验证完已关闭程序释放 COM4。

### 9. 还差两次「正例」板上实测（逻辑已离线断言，缺硬件正样本）

1. **CAN 双向 PASS**：接上 CAN1_H<->CAN2_H、CAN1_L<->CAN2_L 跳线跑一次
   （预期第一个窗口即 PASS，约 3 s）；有条件时再人为弄虚一路接收，验证「仅单向可达 FAIL」。
2. **启动段指纹清单**：重新上电后**立即**连接跑一次，把抓到的原文（`_t_full.py` 已落盘
   `_boot_dmesg.txt`）与 `_BOOT_FINGERPRINTS` 四条指纹核对——目前这四条是从旧记录里挑的，
   还没在一份真实的新鲜启动日志上验证过。

### 10. 合格板上的 `ERROR [tinybson] killed: unsupported node type`（2026-10-22 深夜追加）

产线反馈：**正常板子**的启动日志里有这一条 ERROR。旧判据 `hardware_tests.py` 里
「任何 `^ERROR` 行、只要不在白名单就 FAIL」会直接把好板判死——属于**判据缺陷**，不是板子缺陷。

定性（依据固件源码路径，不是猜）：
- tinybson 位于固件 `src/lib/tinybson/tinybson.cpp`（v1.5 更正：早前记的
  `src/lib/parameters/tinybson` 是错的路径，本仓库里该库在 `src/lib/tinybson`），是
  **参数（parameter）序列化用的 BSON 编解码库**（一份裁剪过的 libbson），不是任何
  传感器/收发器/PHY 驱动。
- `killed:` 前缀来自 `CODER_KILL` 宏（tinybson.cpp:55）；解码器只实现了
  EOO/DOUBLE/BOOL/INT32/INT64 五种节点，其它类型在 `/* XXX currently not supporting
  other types */` 分支（同文件 :313）主动中止。
- 结论：它是「参数存储内容/格式」层面的软件现象，与焊点、走线、器件好坏**没有因果关系**；
  但它同时说明**参数包没被完整读出来**（别的版本/工具写出的参数文件，或写参数时掉电留下
  半截文件）。所以产线不该因为它就否掉一块板，也不该完全看不见它。

处理：
- `_DMESG_WARN_WHITELIST` 增加 `"unsupported node type"`，并在 `_NON_HW_ERROR_NOTES` 里
  登记说明文案「参数BSON解析提示(非硬件)」。
- `test_dmesg_check` 改为分桶：白名单外 ERROR → FAIL；白名单内 ERROR → **不判错，但原文
  追加到结果消息尾部**（`；1 条参数BSON解析提示(非硬件): ERROR [tinybson] killed: …`），
  PASS 与 WARN 两条分支都带，避免「静默吞掉报错」。
- 离线断言 `_check_dmesg_judge.py`（真实日志文本构造，5 个场景）：单条 tinybson → PASS 且
  消息可见；`ERROR [px4io] IO Firmware failed to boot` → 仍 FAIL（白名单没把真硬件报错一起
  放过）；启动段被覆盖 + tinybson → WARN 且提示可见；空缓冲 → FAIL；干净板 → PASS 无多余提示。
- 同步 `测试方案.md` §六（v1.3）与 `Pixhawk_v6x_检测指令.xlsx` 第 01 项。

**板上取证已完成（2026-10-22 深夜，重新上电后立即连接，`_bson_evidence.txt` /
`_boot_dmesg.txt`）**：
- 新鲜启动缓冲 2030 字节 / 44 行，`test_dmesg_check` 给 **PASS**，消息尾部带出
  白名单内那条 `ERROR [init] No airframe file found for SYS_AUTOSTART value`
  （本机 SYS_AUTOSTART 实读 = 0）——好板不再被误杀，报错也没被静默吞掉。
- 启动段指纹清单核对：`no broadcasting address` / `data rate:` / `ist8310` **三条真实
  命中**，`using network interface` 本板不打印（OR 关系，无害；已在代码注释里标注）。
  缓冲首行是半行 `string:0, bin:0, bool:0, int32:12, int64:0)`，再次证明必须上电后立即抓。
- ~~本轮缓冲区里**没有** `unsupported node type`，所以不是每块板每次开机都有~~
  → **v1.5 作废**：缓冲首行本身就是半行，说明启动最前面那段（`param import` 恰好在这里）
  当时已被挤掉，「没看到」不等于「没发生」。SD 上 rcS 逐轮追加的
  `/fs/microsd/param_import_fail.txt`（33 KB / 10 轮开机）里，这一族报错几乎每轮都在。
  同一份日志里 tinybson 正常工作的逐节点打印（`BSON_DOUBLE: CAL_MAG0_XOFF = -0.003730`
  … `BSON_EOO`）+ `INFO [param] importing from '/fs/microsd/parameters_backup.bson'`
  仍然有效：坐实它是**参数 BSON 解码器**，且开机是靠 SD 备份把参数恢复进来的。
- ~~「放行会不会掩盖参数没加载」用实读参数回答：`CAL_GYRO0_ID : 2752522`、
  `CAL_MAG0_ID : 4395041`、`IMU_GYRO_RATEMAX : 400`、`874/1912 parameters used`
  → 校准与速率参数都在~~ → **v1.5 更正**：这几个值只证明**参数已在 RAM 里生效**，
  而它们是从 SD 备份恢复来的，FRAM 里那份本固件读不进去；插着卡看不出问题，
  **不带卡上电就是固件默认参数（未校准）**。这条「实读旁证」当年不足以支撑放行，
  所以现在把判定挪到只读的「参数区可读性」检测项上（见 §13）。
- **exe 已重新打包**（板测通过后才打，遵循约定）：`dist/PIXhawkTester.exe`
  20,543,852 字节，2026-10-22 11:46。

### 11. CAN 环回补上「正例」基线（2026-10-22 深夜，跳线已接）

`_t_full.py` 全项 **16 PASS / 1 WARN / 0 FAIL，8 s**（唯一 WARN = 未插网线的 PHY 项）。
CAN 项 **PASS 2.2 s**，第一个窗口即成立、未触发 stop/start 重试：

```
CAN1: ΔRX=8, ΔTX=42, ΔIO错误=34    CAN2: ΔRX=8, ΔTX=42, ΔIO错误=34
累计：CAN1 {HW 6945, IO 6961, RX 282, TX 7109}  CAN2 {HW 6959, IO 6975, RX 272, TX 7109}
Online nodes: 1 OK OFFLN     RX transfers 47 / TX transfers 4689
```

- 与「未接跳线」的签名严格对立（未接：RX frames = 0、Online 列表空、IO 错误 = TX 帧数
  1170/1170），所以「每个发送口都要有 ΔRX > 0」这条判据两端都有板上样本。
- **RX 只占 TX 的 ~4% 不是链路差**：环回时两路 CAN 口跑同一个 UAVCAN 节点
  （Online 只有 Node ID 1），互相听到的帧源节点号等于自己，按规范不能作为有效转移收下。
  判据因此刻意只看「有没有收到」而不看 RX/TX 比例——写进了 `can_tests.py` 头注释，
  免得后来人以为 4% 是丢包率去加阈值（那会把好板判死）。
- 仍缺的中间态样本：人为弄坏一路接收来验证「仅单向可达 FAIL」。目前只有全接（PASS）
  与全不接（FAIL）两个端点，中间态靠 `_check_can_parser.py` 的构造样本断言。

### 12. 未勾选「以太网 ping」时，以太网项不再报 ping 相关 WARN（产线反馈）

现象：GUI 默认只勾「以太网 PHY」、不勾「以太网 ping (需网线)」。裸板没插网线 →
PHY 项给 WARN「接网线后跑『以太网 ping』复核」，于是**每次正常产线测试都必然带一个
警告**，顶部结论变橙色「通过 15/16 项，1 项警告」，而那个被推荐的测试根本没被勾选。

改法（`hardware_tests.test_ethernet_phy(conn, ping_selected=False)`）：
- 链路 UP → PASS（收发经实测）。
- 链路 DOWN 且**本轮未勾 ping** → **PASS**，消息只说本项确证到的事并标出边界：
  `以太网驱动已注册、MAC 有效（9e:3a:1b:ac:2f:e8）；链路 DOWN（网线未接），PHY 收发不在
  本项判定范围（本轮未勾选「以太网 ping」）`——不再出现「去跑 ping 复核」这类指令。
- 链路 DOWN 且**本轮勾了 ping** → 保留 WARN，说明通路结论由 ping 项给出。
- FAIL 分支不受开关影响：eth0 不存在（驱动未注册）、MAC 全 0/缺失、ifconfig 无输出
  照样 FAIL——配置开关不能把真故障放过。

调用侧：GUI 在 `_run_tests` 里先算 `ping_in_plan = any(fn is test_ethernet_ping ...)`，
执行到 PHY 项时注入 `ping_selected=ping_in_plan`；CLI 走
`run_all_hardware_tests(c, with_optional=opt)`，套件内部把同一个开关传给 PHY 项，
两条路径不会出现「勾了 ping 但 PHY 不知道」的错位。

离线断言 `_check_phy_judge.py`（11 项，含负向）：UP 两种配置都 PASS；DOWN+未勾 → PASS
且消息不含「复核」、含「不在本项判定范围」；DOWN+勾选 → WARN；三种故障 → FAIL；
默认套件不含 ping、`with_optional` 套件含 ping。

原则层面的同步：`测试方案.md` 第 3 条原则补了例外条款——**本轮没勾选的实测步骤，
不作为本项 WARN 的理由**，边界写进消息文字；勾了才回到 WARN。§五 表格第 15 项、
§九 证伪表、Excel「以太网 PHY」行与「覆盖与缺口」以太网行同步。

**板上实测（2026-10-22 12:10，COM4 @ 57600，CAN 跳线已接，未插网线）**：
`_t_full.py` 17 项 = **16 PASS / 1 WARN / 0 FAIL，14 s**。
- 以太网 PHY 项按新规则给 **PASS**：`以太网驱动已注册、MAC 有效（9e:3a:1b:ac:2f:e8）；
  链路 DOWN（网线未接），PHY 收发不在本项判定范围（本轮未勾选「以太网 ping」）`——
  产线默认配置下不再有这条警告。
- 唯一的 WARN 是「启动日志：启动段已被运行期日志覆盖（61 行 / 57 条警告）」——
  这块板已上电二十多分钟，环形缓冲里的启动段早被 preflight 刷屏冲掉，
  这是**如实的「无法判定」**，不是判据问题；重新上电后立即连接即可回到全绿。
- CAN 项本轮 8.6 s（前一窗口 ΔRX=0，重试到第 4 个窗口才两口都有 RX）——
  结论仍是双向 PASS，说明多窗口重试在真实抖动下起作用。
- exe 已重打包：`dist/PIXhawkTester.exe` 20,547,004 字节，2026-10-22 12:11；
  解压内嵌 PYZ 逐串验证 `ping_selected` / `PHY 收发不在本项判定范围` /
  `本轮「以太网 ping」项会给出实际通路结论`（以及上一条的 tinybson 文案）均在包内。

### 13. 参数包定性收口 + 新增「参数区可读性」检测项（2026-10-22 下午）

用户给的条件是「**假如确认不是硬件问题，那就加入白名单**」。所以先把对照实验做出来。

板上现场对照（`_paramexport_evidence.txt`，同一次开机、同一个 tinybson 解码器）：

| 读什么 | 结果 |
|---|---|
| `param save /fs/microsd/_qdiag.bson` 现写的 434 B 包 | 20 个节点全解 → `BSON_EOO` → `BSON decoded 434 bytes (double:10, string:0, bin:0, bool:0, int32:10, int64:0)` |
| `bsondump /fs/mtd_params`（FRAM 里那份，文档头同样 434） | 前 6 个节点取值与上一行一字不差，第 7 个节点成 `BSON_INT32: CAL_GY = 1094914048`（真名 `CAL_GYRO0_PRIO`，值里混 ASCII 'C''A'）→ `killed: unsupported node type` |
| `bsondump /fs/microsd/parameters_backup.bson`（SD 备份） | 完整——开机参数就是从它恢复的 |

三条定性依据：① 同一固件的编码器 + 解码器互读没问题 → 不是格式/版本不匹配；② 只有**一处字节**错、
前后都对 → 不是随机翻转；③ 断点跨 10 轮开机不变（`_param_import_fail.txt`） → 不是间歇接触不良。

**还没终判的那一条（诚实记录）**（→ **同日深夜已终判，结论见文件顶部第一节**：终判跑完了，
而且结果比预期更硬——`mtd rwtest` 不只是「排不掉读通路缺陷」，它本身就是把参数区写坏的元凶）：
`mtd rwtest` 是「读原值 → 把原值写回去 → 重读 memcmp」，
**自洽**，所以它排不掉「这一处读出来永远是 0x00、落盘时其实是别的值」这种读通路缺陷。
唯一能终判的动作是用固件自己的保存路径重写 FRAM 再只读解析一遍（`param save` →
`bsondump /fs/mtd_params`；固件里 `param_save_default()` 会连做两遍 `param_verify` 自校验）。
脚本 `_probe_paramsave.py` 已写好，COM4 被 GUI 占着没跑成 —— **跑成之前白名单定性维持
「疑似非硬件、待终判」，新项对这种板给 WARN 不给 PASS**。

代码改动：
- `hardware_tests.py`：白名单从「只放 `unsupported node type` 一条」扩成
  `_PARAM_STORE_ERRORS` 一族（`unsupported node type` / `param import failed` /
  `importing from '/fs/mtd_params' failed` / `[bsondump] failed (-`）。旧版只放第一条，
  同一根因的另外 4~5 条 ERROR 仍会把好板判死。**明确不放行**的近邻签名保留 FAIL：
  `[PX4_MTD] failed to initialize mtd driver`、`[PX4_MTD] mtd failure: -N bus …`、
  `[bsondump] open '...' failed (2)`、`[param] open '...' failed (2)`（ENOENT = 设备节点
  没建起来，属硬件相关）。`_NON_HW_ERROR_NOTES` 文案改成
  「参数包半截(非硬件，见参数区检测项)」，把操作员指向新的判定项。
- `memory_tests.py`：新增 `test_param_store_readable`（GUI 里名「参数区可读性 (bsondump)」，
  排在 FRAM 读写之后）。只读、每次现场跑、无缓存。判据：
  解到 `BSON_EOO` 且「实解字节数 == 文档头字节数」→ PASS；
  `open '...' failed` → FAIL（FRAM 没挂上）；无输出 → FAIL；
  半截包 → WARN，点名断在第几个节点 + 现场 `param show CAL_GYRO0_ID` 说明参数是当前
  靠 SD 恢复（值非 0）还是根本没生效（值 0 / 读不到）；固件无 bsondump → WARN「无法判定」。
  注册进 `STORAGE_TESTS` 与 `run_all_memory_tests`，默认勾选，**默认集 16 项 → 17 项**。
- 为什么要单独立项而不是继续靠 dmesg：rcS 在 `param import /fs/mtd_params` 失败时会转从
  SD 备份恢复，参数看起来完全正常，但**这块板一摘 SD 卡就上默认参数（未校准）**；
  而 dmesg 只有约 4 KB 环形缓冲，preflight 每秒刷 3~4 行，一两分钟后启动段（包括
  `param import` 那一族报错）整段消失——产线等到那时候再测就什么都看不见。
- 离线断言 `_check_param_judge.py`（9 组场景，全部用板上真实文本构造）：解析器抓到
  7 个节点/断点 `CAL_GY`/kill 原因；干净包 PASS 且不多发 `param show`；半截包三种子形态
  （已恢复 / 值为 0 / 读不到）文案各自如实；`open failed`、无输出仍 FAIL；无 bsondump 与
  字节数不符给 WARN；连跑两次证明每轮现场读；白名单族整族放行 + 5 条真硬件签名仍 FAIL；
  GUI 注册位置与 CLI 套件（干净板 4 项全绿）。`_check_dmesg_judge.py`、`_check_phy_judge.py`、
  `_check_can_parser.py` 同步复跑无回归。
- 文档：`测试方案.md` 升 v1.5（§一 计数、§四 新增 10b 行与「介质/内容分工」说明、
  §六 白名单成族 + 诚实边界、§七 新增「介质结论与内容结论分开」纪律行、§八 覆盖面、
  §十 新增板上取证④ 与待办清单，并作废两处当年的错误推断）；`UPDATE_NOTES.md` §10
  同步更正 tinybson 路径与两处已被证伪的结论。

## 抓表根因定论 + 连接层重写（2026-10-22 下午，固件源码核实）

### 结论：`uorb top -1` 是**一次性命令**，不是刷屏命令
源码 `platforms/common/uORB/uORBDeviceMaster.cpp::showTop()`：
- 参数 `-1` → `only_once = true`
- `px4_usleep(2000000)` 睡 **2 秒**做统计窗口，期间 shell **一个字都不输出**
- 打印一次表格 → `if (only_once) quit = true;` → 自动回到 `nsh>`
`src/systemcmds/uorb/uorb.cpp` 用法串同样写明 `-1: run only once, then exit`。

### 之前「抓表 0 帧 / 链路打死」是两个 bug 叠加的结果
1. **空闲判据太短**：`send_nsh_command` 写死「1.0s 收不到帧就认为命令结束」。
   命令回显（实测 55 字节 = 启动横幅 + 旧提示符 + 回显 + `\x1b[2J`）之后固件
   正好进入那 2 秒静默 → 采集循环误判命令已结束、提前返回 → 表永远为空
   （即 "captured: 0 topics"）。
2. **Ctrl+C 打断正常输出的 shell**：旧实现据 1 的现象认定「shell 在持续刷屏」，
   于是发多轮 Ctrl+C 去截停——实际是在打断一个正在正常输出一次性表格的
   NuttX 控制台。后果是整条 USB 链路僵死：RX=0（连心跳都没有）、PC 侧写
   1 字节即 `Write timeout`，**只能整板重新上电**。上午加的「多轮 Ctrl+C +
   轮间冷却」不但没解决问题，它本身就是打死链路的直接动作，已删除。

### connection.py 改动
- `get_uorb_top()` 重写为普通一次性命令：`timeout=15s / idle_timeout=3.5s`
  （必须大于固件那 2s 静默）、**全程不发 Ctrl+C**，以「回显之后出现的 `nsh>`」
  为完成标志；只有解析出空表时才复位 shell 重抓一次
- `send_nsh_command()` 新增两个可选参数（默认行为不变，其他测试项不受影响）：
  `idle_timeout`（空闲收工判据）、`require_echo`（只看命令回显之后的提示符）。
  `require_echo` 解决的是「发送前 flush_buffer 只能丢掉**已到达**的旧提示符，
  上一条命令的尾巴还在链路在途，本次一读就撞上旧 `nsh>` 立即返回，而命令真正
  的输出被留在 shell 里继续跑 → 同一命令被反复下发、输出层层叠加」——这就是
  旧版「抓表要抓两三次才成功」的成因
- **死链路不再假死**：打开串口后即设 `port.write_timeout = 2.0`。实测死链路上
  连接阶段约 15s 内干净失败返回 `CONNECT FAILED`（此前是永久阻塞、GUI 主界面
  假死 4 分钟无任何输出，pymavlink 报 `Device COM4 is dead`）
- 连接时的预抓表保留（现在一次即中）；抓表固定耗时 **2.3s**（固件 2s 窗口 +
  表格回传），整会话仅一次

### 板上实测（2026-10-22 下午，COM4 @ 57600，遥测全速 ~19KB/s）
- 预抓：5698 字节 / 2.32s / 48 topics **一次成功**（同环境旧版：55 字节 / 0 topics）
- 上电很久、遥测全速后 `force` 重抓：5887 字节 / 2.32s / 51 topics，
  gyro{400,402,400} accel{199,402,400} mag{20} baro{23,23}
- 抓表后 `ver`(939B) 与 `ifconfig`(134B) 仍正常应答；全项回归跑完 RX 仍 19KB/s
  → **整场零 Ctrl+C，链路不再打死**
- 全项回归：16 PASS / 1 FAIL / 23s（FAIL 项为 CAN 环回，ΔTX=37 ΔRX=0 错误=50，
  即未接 CAN1<->CAN2 跳线时的正常特征）

## 历史更新

## 阈值体系升级: 硬件版本 × 每路实例独立阈值（2026-10-22）

### 动机
原判定按"类别"统一阈值（陀螺仪 50 / 加速度计 50 / 磁力计 20 / 气压计 20 Hz），
粒度太粗：同一块板上各路真实发布率相差一倍以上（实测 accel#0=200Hz、
accel#1=400Hz），标称 400Hz 的陀螺仪若掉速到 100Hz，50Hz 类别阈值照样 PASS——
漏掉掉速故障。

### 新体系
1. **版本识别**：测试开始时执行 `ver all` 读取 `HW FMUM ID`（如 0x003，
   整会话缓存），据此查分路阈值表 `RATE_BASELINES`
2. **分路阈值** = 合格板实测标称值（uorb top RATE）× 0.8：
   - 0x003 版本：gyro 400→320、accel 200/400→160/320、mag 20→16、baro 23→18
   - 未收录版本/实例回退类别兜底：gyro 50 / accel 50 / mag 16 / baro 18 Hz
3. 判定容差保持 1 Hz（RATE 为内核 2s 窗口的整数统计）

### 连接层健壮性（connection.py）
- `get_hw_version()`：ver all 解析 HW FMUM ID，整会话缓存
- `get_uorb_top()` 空表自动复位 shell 重抓一次（shell 偶发无响应兜底）
- ~~uorb top 收尾强化：Ctrl+C 后未见到提示符时自动补两轮 Ctrl+C~~
  **此结论错误，已于同日下午推翻并删除**：`uorb top -1` 是一次性命令，本不需
  Ctrl+C；正是这些 Ctrl+C 打死链路。详见顶部「抓表根因定论」
- ~~⚠ 日常使用注意：不要在 NSH 手动连续多次执行 `uorb top -1`~~ 同理作废：
  一次性命令手动执行无害，打死链路的是中途的 Ctrl+C

### 0x003 版本合格板实测基线（2026-10-22，COM4 @ 57600）
- gyro {0:400, 1:402, 2:400}、accel {0:200, 1:402, 2:400}、
  mag {0:20}、baro {0:23, 1:23}（波动 ±2 Hz）
- 第 3 路 IMU（gyro#2/accel#2）存在**上电偶发驱动启动失败**：某次上电
  uorb top 只有 2 路实例（gyro#3/accel#3 正确 FAIL），重新上电后 3 路齐全。
  这是真实故障特征，实例判定 + dmesg 检查均可抓取

### 固件代码核对：测量的是"发布速率"且与代码配置匹配（2026-10-22）
- **uorb top RATE = 驱动 orb publish 速率（原始发布速率）**，非积分速率。
  积分速率是 vehicle_imu 主题（~200Hz，由 IMU_INTEG_RATE 决定，器件半死
  也照常积分），不能反映器件健康——判定用发布速率是正确的
- 各实例 device_id 归因（drv_sensor.h 枚举解码）+ 固件源码核对：
  | 实例 | 芯片 | 代码依据 | 代码预期 | 实测 |
  |---|---|---|---|---|
  | gyro#0/#1/#2 | BMI088/ICM42688P/ICM42670P | IMU_GYRO_RATEMAX=400（默认值），驱动 ConfigureSampleRate(max_rate_hz) | 400 | 400/402/400 ✓ |
  | accel#0 | BMI088(0x6A) | 同上（FIFO 推演 400） | 400 | **200**（实测稳定，以实测为准） |
  | accel#1/#2 | ICM42688P/ICM42670P | 同上 | 400 | 402/399 ✓ |
  | mag#0 | BMM150(0x43, 内置 I2C) | 单次测量轮询 | ~20 | 20 ✓ |
  | baro#0/#1 | BMP388×2(I2C 0x77/0x76) | _measure_interval=43300us(osr 16X/2X) | 23.1 | 23/23 ✓ |
- 注意：0x003 板的内置磁力计是 **BMM150**；IST8310 是 GPS1 座外部罗盘
  （rc.board_sensors: `ist8310 -X -b 1`），裸板未接时的 "no instance started"
  WARN 属正常（已在 dmesg 白名单）
- 提醒：IMU_GYRO_RATEMAX 是可改参数（100-2000，需重启）。若被改动，全部
  IMU 发布速率随之改变——阈值表基于默认 400
- 其他硬件版本（V6X001: 内磁力计 RM3100、baro icp201xx 等 hwtype 分支）
  速率不同，印证按版本定阈值的必要性——到手实测后往 RATE_BASELINES 加表

## 历史更新

### 传感器判定架构重构（uorb top + listener 快照, 2026-10-21）
板上实测确立的三个关键机制：
1. **`listener -n N` 流模式只打印 instance 0**（PX4 Subscription 默认订阅实例 0），
   低频/后启动实例一条都采不到；实例发现必须用**快照模式（不带 -n）**。
   注意：单实例主题的快照没有 `Instance N:` 标记（sensor_mag 实测如此），
   整段输出即实例 0
2. **流模式的"刷新率"是假率**（受 57600 打印限速，400Hz IMU 只能测出 ~80Hz），
   真实发布率必须用 `uorb top -1` 的 RATE 列（内核 2s 窗口统计）
3. **pymavlink 坑**：`recv_match(type="SERIAL_CONTROL", blocking=True)` 组合
   实测丢帧（0 帧），必须不带 type 手动判断 get_type()
连接层配套修复：uorb top 每行行首带 ANSI 清行转义（`\x1b[K`），解析前须剥离，
否则 0 命中（"captured: 0 topics" 的根因）。
四层判据：① 存在性（uorb top 实例表权威）② 活性（RATE ≥ 阈值 + 快照 age < 0.2s）
③ 合理性（静止角速度/重力模长/磁场区间/气压量程/温度）④ 一致性（双气压互比、
error_count 仅提示）。板上验证：漏检的陀螺仪 #3 正确 FAIL，与启动日志报错互证。

### 启动日志检查移至第一位 (pixhawk_tester_gui.py / pixhawk_tester.py)
- **执行顺序调整**: 「启动日志检查 (dmesg)」独立为「启动检查」分组，置于测试列表
  **第一位**——先抓取启动日志，避免后续测试的 NSH 输出覆盖环形缓冲中的启动记录
- **顺序修复**: `_collect_test_plan()` 重写为按显示顺序显式遍历
  （启动日志 → 传感器 → 存储器 → 硬件检测 → CAN），修复原"传感器先、plain 后"
  的遍历顺序与列表显示不一致的问题
- CLI (`--all` / `--hardware-only`) 同步：启动日志套件最先执行
- 测试指令表重新生成：启动检查为第 01 项，序号列改为自动编号

### 启动日志判定规则简化 (hardware_tests.py, 2026-10-20)
- **按产线要求简化判定**: 只有 ERROR 级别算报错；WARN 一律不判错（罗盘未校准等
  警告不算报错），取消原"白名单外 WARN 判 FAIL"逻辑
- **ERROR 白名单**（环境性/配置性提示不算报错）:
  - `NodeInfoRetriever GetNodeInfo call` — 裸板 CAN 总线无其他 DroneCAN 节点应答
  - `No airframe file found for SYS_AUTOSTART` — 参数区未设机型号（产线反馈：
    大部分板有、个别没有，属参数配置差异而非焊接缺陷）

### 新增启动日志检查项 (hardware_tests.py)
- **新增「启动日志检查 (dmesg)」**: 检查启动日志中的硬件初始化错误，默认勾选
- **判定依据** (2026-10-16 合格板完整启动日志实测，全文约 2KB)：合格板 0 条 ERROR、
  仅 2 条无害 WARN → 判定规则：任何 ERROR 行 / 白名单外 WARN / 日志为空或过短 → FAIL
- **无害告警白名单** (实测确定，非拍脑袋)：
  - `ist8310: no instance started` — 驱动多探针探测空地址的正常告警
  - `no broadcasting address found` — MAVLink 无 UDP 广播地址（裸板正常）
  - `NodeInfoRetriever GetNodeInfo call` — 裸板总线无其他 DroneCAN 节点应答
    （CAN 环回自救执行 uavcan restart 后该请求重试刷屏，属环境性告警）
  - `low on stack` — load_mon 软件栈余量监控（工具通信负载会推高，非硬件故障）
  - `No airframe file found for SYS_AUTOSTART` — 参数区未设机型号（2026-10-20 产线
    反馈：大部分板有、个别没有，属参数配置差异而非焊接缺陷，故加入白名单）
- **注意**: 日志为空/过短（<100 字节）判 FAIL 并提示重新上电后立即测试——产线
  上电即测的时序不会触发；dmesg 采用连接层全局缓存，单板测试会话仅抓取一次
- 测试项总数 22 → 23，测试指令表已同步重新生成

### CAN 环回判定与重试 (can_tests.py)
- **判据修正**: 对端收到帧 (ΔRX>0) 即 PASS——焊接缺陷的真实特征是"永远收不到帧"；
  错误计数受双接口冗余发送相位重叠影响 (同一块板实测 0~60+ 波动)，降级为详情提示
- **重试加固**: 采样重试 3→5 次；5 次全败时自动 `uavcan stop/start` 重置双接口
  发送时序再试 3 次——开机初期相位重叠随机漂移 (实测同一上电周期 2s 通 / 4s 断 /
  62s 断 / 数分钟后稳定全通)，restart 可自救，产线无需人工干预
- **诊断结论** (COM4 实测)：硬件 (收发器/走线/跳线/120Ω) 全好——12/12 连续环回
  全通 (ΔRX=88~134)，最终稳定态 ΔTX=ΔRX=66、错误=0；"上电必失败"是开机相位
  漂移窗口，与焊接质量无关
- **判定语义**: 收发器虚焊/未焊/走线断 → 5+3 次重试永远无接收 → FAIL（产线要抓的）

## 本次更新 (四层判据 + 测试集精简至 23 项 + 新增蜂鸣器/以太网 ping)

### 传感器四层判据 (sensor_tests.py 全面重写)
裸板无外部基准，用四层判据逼近「器件完全正常」：
1. **存在性**: 勾选 N 路就有 N 路实例
2. **活性**: `uorb top -1` 的 RATE 列 = 内核 2s 窗口统计的真实发布率（listener 流
   模式的"刷新率"受 57600 打印限速是假率，已弃用）
   阈值（用户指定，依据合格板实测基线）：
   **陀螺仪 50 Hz / 加速度计 50 Hz / 磁力计 20 Hz / 气压计 20 Hz**
3. **合理性**: 静止角速度 < 0.05 rad/s；模长 |a| = 9.81±1.0 m/s²；|m| = 0.10~1.50 Ga；
   气压 30000~120000 **Pa**（sensor_baro.pressure 单位为 Pa，两路差 < 500 Pa）；
   温度 -40~85 ℃（nan 容忍）
4. **一致性**: 双气压互比 < 500 Pa；快照数据新鲜度 age < 0.2s；
   error_count 非零仅进详情提示不判错

### 测试项变动
- **删除**: 振动、传感器健康标志（依赖校准/依赖外设，裸板无判定意义）、蜂鸣器
- **CAN 精简为 1 项**: 仅保留环回收发（最强判据，通过即覆盖使能/驱动/双接口/双收发器），删除使能配置、驱动状态、CAN1/CAN2 接口、dmesg 共 5 项
- **新增 以太网 ping（可选，默认不勾选）**: ifconfig 取 eth0 IP → PC 侧 ping 4 次，丢包 0% 判 PASS；未插网线判 FAIL
- 安全开关 / RGB LED 经板上实测确认固件已裁剪（无主题无命令），不设测试项
- **磁力计命名**: 子项由「IMU #N」改为「磁力计 #N」（磁力计是 IMU 板 I2C 上的独立器件，不再沿用 IMU 编号）
- **dmesg 使用现状**: 无独立 dmesg 测试项；仅 IO 协处理器与以太网 PHY 的兜底分支可能读取 dmesg

### EEPROM 不做写入验证的实测结论
板上验证：固件 mtd 模块**不支持 mount**（无文件系统写入手段）；`mtd rwtest` 会以测试
pattern 覆盖分区且不可恢复（会毁掉出厂 MAC `/fs/mtd_net` 与 IMU 校准 `/fs/mtd_caldata`）。
故 EEPROM 保留只读应答校验（readtest），写入路径由 FRAM 参数写读回覆盖。

### 默认勾选配置（15 项）
| 分组 | 默认 |
|------|------|
| 陀螺仪 | 全选 3 |
| 加速度计 | 全选 3 |
| 磁力计 | 仅 #1 |
| 气压计 | 全选 2 |
| GPS / 电池 | 不勾选 |
| 存储器 | 全选 4（FRAM / BASE EEPROM / IMU EEPROM / SD） |
| 硬件检测 | IO / PHY 勾选；**以太网 ping 不勾选** |
| CAN 总线 | 不勾选（需跳线） |

### 实测 (COM4 @ 57600)
全项回归（默认 15 项 + CAN 环回）约 25s；uorb top 实表抓取约 3s（会话内仅一次）。
传感器判定详见顶部「重大重构」小节的最新板上验证。

## 历史更新 (默认勾选配置 + 「全选」双向同步)

### 默认勾选配置（按实际机型预设）
GUI 启动后默认勾选如下，开箱即为产线常用配置：

| 分组 | 默认 |
|------|------|
| 陀螺仪 | 全选，数量 3（IMU#1/#2/#3） |
| 加速度计 | 全选，数量 3（IMU#1/#2/#3） |
| 磁力计 | **仅 IMU#1**（该机型只有 1 路磁力计） |
| 气压计 | 全选，数量 2（气压#1/#2） |
| GPS | **不勾选** |
| 电池 | **不勾选** |
| 振动 | **不勾选** |
| 存储器 | 全选（FRAM / BASE EEPROM / IMU EEPROM / SD 卡） |
| 硬件检测 | 全选（IO 协处理器 / 以太网 PHY / 传感器健康标志） |
| CAN 总线 | **不勾选** |

默认共 **16 项**。默认配置集中在 `pixhawk_tester_gui.py` 的 `DEFAULT_SENSOR_SELECTION` / `DEFAULT_PLAIN_SELECTION`，需要调整机型时改这两处即可。

### 「全选」改为双向同步
原先「全选」只单向同步（点全选→勾上所有子项），手动取消某个子项后「全选」仍显示为勾选，容易误导。现改为双向：
- 点「全选」→ 组内所有子项随之勾选/取消
- 手动改动任一子项 → 「全选」自动反映实际状态（全部勾选才显示为勾选）

## 本次更新 (判定逻辑：勾选即判定，缺数据即 FAIL)

**原则**：不再按「该机型可能没有此器件」去预设测试项。凡是**勾选**的测试项，若其要求的硬件/数据不存在或读取失败，一律判 **FAIL**；只有**未勾选**的项才不参与判定。例如板子实际有 3 路陀螺仪、勾选 3 个，则 `listener sensor_gyro` 必须返回 3 个实例，缺任一实例即 FAIL。

### 传感器 (sensor_tests.py)
- 陀螺仪 / 加速度计 / 磁力计 **#2 / #3**：对应实例缺失 → 由 SKIP 改为 **FAIL**
- 气压计 **#2**：实例缺失 → 由 SKIP 改为 **FAIL**
- GPS **#1 / #2**：无 `GPS_RAW_INT` / `GPS2_RAW` → 由 SKIP 改为 **FAIL**
- 电池：无有效电压（0xFFFF 哨兵值，未接电源模块）→ 由 SKIP 改为 **FAIL**

### CAN (can_tests.py)
- CAN 未使能 (UAVCAN_ENABLE=0) → 由 WARN/SKIP 改为 **FAIL**（勾选即要求可测）
- 环回收到帧但存在总线错误计数 → 由 PASS 改为 **FAIL**（收发器焊接不良/走线异常）
- 环回窗口内无收发活动、仅检测到 1 个 CAN 接口 → 由 WARN 改为 **FAIL**

### 保留的 SKIP（唯一）
仅「强判据已通过 → 跳过冗余项」：CAN 环回收发 PASS 后，CAN1 接口、CAN2 接口、dmesg 硬件检测三项自动 SKIP。

### 使用提示
产线若不检测某些外设（如不接 GPS、不接电池模块），请在 GUI 中**取消勾选**对应项；未勾选项不参与判定，不会误报 FAIL。

### 其他
- 检测指令表 Excel 新增「判定总则」工作表，明确上述规则。

## 打包说明 (重要)

- **启动报错 "No module named 'tkinter'" 的原因**：打包所用的 Python 环境里没有 tkinter，导致 GUI 依赖未被打进 exe。
- **修复**：GUI 固定使用系统 Python `C:\Python314\python.exe`（Python 3.14.3，含 tkinter 8.6）打包；该环境已装 PyInstaller 6.22.3。
- **后续只打包 GUI 版本**（`PIXhawkTester.exe`），不再打包 CLI 版本。
- 打包命令：
  ```
  C:\Python314\python.exe -m PyInstaller PIXhawkTester.spec --noconfirm --workpath out_gui/work --distpath out_gui/dist
  ```
  产物从 `out_gui/dist/PIXhawkTester.exe` 复制到 `dist/PIXhawkTester.exe`。

## 本次更新 (顺序对齐 / 对勾勾选 / GPS 双路 / 三存储器件 / 提速)

### 1. 测试列表与执行顺序严格对应
左侧列表顺序为 **传感器 → 存储器 → 硬件检测 → CAN 总线**，但执行计划原先按别的顺序遍历，导致「列表显示顺序」与「实际跑的顺序」不一致。
`pixhawk_tester_gui.py` 的 `_collect_test_plan()` 重写为与左侧卡片完全相同的遍历逻辑，逐项按显示顺序收集，执行顺序与列表 100% 对齐。

### 2. 勾选控件改为「对勾」
`ttk.Checkbutton` 在 clam 主题下选中态会被渲染成**叉号**。新增 `CheckItem` 类，用 `tk.Canvas` 自绘：选中画**蓝色方框 + 白色对勾**，未选中画空框，主题无关、始终是对勾。GUI 内所有勾选框（连接栏 / 传感器子分组 / 存储器 / 硬件 / CAN）统一替换为 `CheckItem`。

### 3. GPS 保留 2 路
新增 `test_gps2`（`GPS2_RAW`）。两路 GPS 共享一次轮询（`_poll_gps` 同时收 `GPS_RAW_INT` 与 `GPS2_RAW`），避免各自等待。产线不接 GPS 时仍判 SKIP。

### 4. 覆盖三个存储器件
`memory_tests.py` 重写为 3 项，覆盖 Pixhawk 6X 全部三块存储器件：
| 器件 | 位置 | 检测方式 |
|------|------|----------|
| FMU 板 FRAM | SPI5 | 参数写回读（写 +0.01 后读回比对，再恢复） |
| BASE 板 EEPROM | I2C3 0x51 | `mtd readtest -i 1`（只读，不破坏出厂信息） |
| IMU 板 EEPROM | I2C4 0x50 | `mtd readtest -i 2`（只读，不破坏出厂信息） |

`pixhawk_v6x_tests.py` 精简为仅保留 SD 卡测试（移除冗余 MTD 项）。原 `mtd status` 关键词匹配项已删除。

### 5. 整体提速（约 23%）
- **连接层**：`send_nsh_command` 发送前先 flush 缓冲，避免 NSH 缓冲里的旧提示符导致提前返回；复位等待由 0.3s/0.2s 压缩到 0.05s/0.12s；大幅减少冗余 `reset_nsh_shell()` 调用。
- **传感器**：listener 结果按主题共享缓存；`_poll_gps` 超时 1.5s→1.0s。
- **IO 协处理器**：改用 `listener px4io_status` 判定（主题存在即在线），绕开约 2s 的 dmesg。
- **以太网 PHY**：优先 `ifconfig` 查 eth0，dmesg 仅作兜底。
- **CAN 环回**：采样窗口 3.0s → 1.5s。
- **SD 卡**：写入后等待 0.2s → 0.1s。

实测：优化前 26 项 / 14.9s；优化后 **28 项 / 11.4s**，测试项增加的情况下整体提速约 23%。

### 6. 传感器 listener 健壮性
`listener` 回显偶发被截断会漏掉首个实例（表现为气压计 #1 随机 FAIL）。新增 `_expected_instances()` 从 TOPIC 头解析声明实例数，不足则重试一次；主传感器缺失判 FAIL，二级/可选传感器（#2/#3、GPS、电池）缺失仍判 SKIP。

### 集成变更
- `connection.py` — send_nsh_command 发送前 flush，复位等待压缩
- `memory_tests.py` — 重写为 FRAM / BASE EEPROM / IMU EEPROM 三项
- `pixhawk_v6x_tests.py` — 精简为仅 SD 卡
- `sensor_tests.py` — 新增 GPS #2、共享 GPS 轮询、listener 实例数校验重试
- `hardware_tests.py` — IO 协处理器改用 px4io_status 主题；以太网 PHY 改用 ifconfig 兜底
- `can_tests.py` — 环回采样窗口压缩到 1.5s
- `pixhawk_tester_gui.py` — CheckItem 对勾控件、执行顺序对齐、分组项更新
- `pixhawk_tester.py` — 套件顺序与 GUI 对齐，移除冗余 shell 复位
- `gen_excel.py` — 检测指令表更新为 28 项（传感器 1–15 / 存储器 16–19 / 硬件 20–22 / CAN 23–28）

## 历史更新 (精简为「纯硬件验证」 + UI 优化)

### 背景
产线只需要确认**硬件本身是否正常**，不需要跑一堆与硬件无关的诊断项。本次把测试集从 48 项精简到 **26 项**，删除冗余/非硬件项，并重做界面。

### 删除的测试项
- **外设测试 (peripheral_tests.py) — 整组删除（9项）**
  - 心跳通信 / MAVLink 协议版本 / 系统时钟 / 数据链统计：属于通信/软件层面，不反映硬件好坏
  - RC 输入通道 / 舵机 PWM 输出：产线不接遥控器与舵机，恒为 FAIL/无意义
  - 安全开关 / 电源模块：与传感器测试、健康标志重复
  - 传感器健康标志：**保留**，移入「硬件检测」作为 MAVLink 层的健康汇总
- **系统测试**：删除 参数NSH读取、固件版本、系统内存、启动日志诊断（软件/系统信息，非硬件）；仅保留 MTD 存储、SD 卡 → 并入「存储器测试」
- **存储器测试**：删除 批量参数读写、参数存储持久性（与参数读写验证重复）；仅保留 FRAM/EEPROM 读写
- **传感器测试**：删除 气压温度#1/#2（并入气压项）、GPS #2、IMU 饱和检测
- **硬件检测**：删除 IO处理器RC输入（与IO心跳重复）、IO处理器安全状态（重复）、以太网接口状态（与PHY检测重复）、以太网链路状态（依赖网线，非硬件好坏）

### 精简后的测试集（26 项）
| 分类 | 数量 | 项目 |
|------|------|------|
| 传感器 | 14 | 陀螺仪×3、加速度计×3、磁力计×3、气压计×2、GPS×1、电池、振动 |
| 存储器 | 3 | FRAM/EEPROM 读写、MTD 存储、SD 卡 |
| 硬件检测 | 3 | IO 协处理器、以太网 PHY、传感器健康标志 |
| CAN 总线 | 6 | 使能配置、驱动状态、环回收发、CAN1/CAN2 接口、硬件检测 |

### 可选外设缺失判 SKIP（避免产线误报）
产线只验证硬件，通常不接 GPS / 电源模块，机型也可能只有 1–2 个 IMU。为避免这些"本就不存在的外设"被误判为硬件故障：
- **主传感器**（IMU#1 陀螺/加速度、磁力计#1、气压计#1、振动）缺失 → **FAIL**（主板必配）
- **二级/可选传感器**（IMU#2/#3、磁力计#2/#3、气压计#2、GPS、电池）缺失 → **SKIP**
  - 例：`listener sensor_gyro` 无实例 1 → 「IMU#2 不存在（该机型可能无此 IMU）」判 SKIP
  - 例：未接 GPS → `GPS_RAW_INT` 无数据 → SKIP
  - 例：未接电源模块 → `SYS_STATUS.voltage_battery` 为 0xFFFF 哨兵值 → SKIP
- 判定原则：**存在但异常**才 FAIL，**不存在**则 SKIP，使产线结果只反映真实硬件好坏

### UI 优化
- **布局**：左侧测试选择改为 4 张分组卡片（传感器 / 存储器 / 硬件检测 / CAN 总线），层级更清晰
- **一键操作**：顶部新增「全选 / 清空」；传感器子分组保留「全选 + 数量」选择
- **结果面板**：顶部大号 PASS/FAIL 横幅；新增 **通过/失败/警告/跳过** 四张彩色统计卡片（实时刷新）
- **结果树**：分组行在测试结束后显示 `通过数/总数` 与明细汇总
- **视觉**：统一浅色主题与配色（Microsoft YaHei UI），行高与留白加大，移除多余的「警告列表」文本框（警告已用橙色在树中标注）

### 集成变更
- `hardware_tests.py` — 重写为 3 项：`test_io_coprocessor` / `test_ethernet_phy` / `test_sensor_health`（从外设测试迁入）
- `peripheral_tests.py` — **已删除**
- `pixhawk_tester_gui.py` — 重构测试选择与结果面板，移除外设/系统分组
- `pixhawk_tester.py` — 套件改为 存储器/硬件/CAN/传感器；参数 `--storage-only` / `--hardware-only` / `--can-only` / `--sensors-only`，移除 `--peripherals-only` / `--system-only`
- `PIXhawkTester.spec` / `PIXhawkTesterCLI.spec` — 打包移除 `peripheral_tests.py`
- `gen_excel.py` — 检测指令表重排为 26 项（存储器 1–3 / 硬件 4–6 / CAN 7–12 / 传感器 13–26）

## 历史更新 (CAN 收发器焊接检测 — CAN1 <-> CAN2 环回法)

### 背景：为什么旧方法不行
产线测试时通常**不连接 CAN 总线/外设**。此时"有没有别的节点应答"无法判断收发器好坏：
- 收发器**没焊**时，MCU 侧 CAN 控制器仍会"提交"帧到硬件（`frames_tx` 照常增长），只是物理层发不出去；
- 收发器**焊好但总线空闲**时，同样没人 ACK，错误计数也会随 TX 增长。

也就是说，仅凭"TX 增长、无节点"**无法区分「收发器缺失」与「总线空闲」**，旧方案会漏检。

### 新方案：CAN1 <-> CAN2 自环
把 DUT 自己的两路 CAN 用 2 根线接起来（**不需要任何外部节点/终端电阻**）：
```
CAN1_H <-> CAN2_H
CAN1_L <-> CAN2_L
```
uavcan 会在 CAN1/CAN2 上周期性发送帧。若两路收发器都焊好，**CAN1 发出的帧会被 CAN2 物理接收**（CAN2 的 RX 帧计数增长），反之亦然。只要采样窗口内出现 **RX 帧增长**，就证明「发送端 TX 通路 + 接收端 RX 通路 + 板级走线 + 跳线」整体导通。

### 判定逻辑
- **PASS** — 采样窗口内出现 RX 帧增长（ΔRX > 0）→ 收发器物理通路正常
- **FAIL** — 只有 TX 增长、RX 恒为 0（收发器未焊/损坏或跳线未接）
- **WARN** — 窗口内无收发活动；或仅检测到 1 个 CAN 接口（无法环回）
- **SKIP** — CAN 未使能（UAVCAN_ENABLE=0，需启用并重启后再测）
- 采样窗口约 4s，通过两次 `listener can_interface_status` 求增量（ΔTX/ΔRX/Δ错误）

### 检测项明细（6 项）
1. **CAN 使能配置** — `param show UAVCAN_ENABLE / UAVCAN_NODE_ID / UAVCAN_BITRATE`，未使能返回 WARN
2. **CAN 驱动状态** — `uavcan status`，解析模块运行状态与 CAN 接口概览
3. **CAN1 接口状态** — `uavcan status` 的 CAN1 status，读取 HW/IO 错误与 RX/TX 帧计数
4. **CAN2 接口状态** — 同上，针对 CAN2
5. **CAN 环回收发 (CAN1<->CAN2)** — `listener can_interface_status` 采样求增量，核心焊接判定
6. **CAN 硬件检测** — `dmesg`，检测 CAN 控制器/驱动加载信息

### 集成变更
- `hardware_tests.py` — 移除旧 `test_can1_hardware` / `test_can2_hardware`（6 项 IO/以太网检测保留）
- `can_tests.py` — 重写为 CAN1<->CAN2 环回方案，移除旧的 DroneCAN 节点扫描 / CAN 总线活动
- `pixhawk_tester_gui.py` — 「CAN 总线检测 (DroneCAN/UAVCAN)」分组更新为 6 项，纳入默认全选与 NSH 分组处理
- `pixhawk_tester.py` — 新增 CAN 测试套件与 `--can-only` 参数
- `PIXhawkTester.spec` / `PIXhawkTesterCLI.spec` — 打包纳入 `can_tests.py`
- `gen_excel.py` — 检测指令表 CAN 部分改为 6 项（序号 25–30），传感器测试顺延至 31–48

## 本次更新 (检测提速与去重)

### 1. dmesg 全流程共享缓存
启动日志是静态的，原先系统/硬件/CAN 三个套件各自执行一次 `dmesg`（每次约 1.1s）。
现在改为 `conn.get_dmesg()` 只在**首次调用时取一次**并缓存，后续直接复用：
- `pixhawk_v6x_tests.test_boot_diagnostics`（系统 · 启动日志诊断）
- `hardware_tests.test_ethernet_phy_hardware`（硬件 · 以太网PHY检测）
- `hardware_tests.test_io_heartbeat`（硬件 · IO心跳的 dmesg 兜底）
- `can_tests.test_can_hardware_dmesg`（CAN · 硬件检测）

一次完整运行由 3–4 次 `dmesg` 降为 **1 次**，约省 2–3s；同时移除了以太网PHY检测里多余的 `reset_nsh_shell()`。

> 注意：NuttX 的 `dmesg` 是**环形缓冲**。设备运行一段时间后，启动段会被海量运行时日志
> （本机为 `ERROR [uavcan:1:UAVCAN] NodeInfoRetriever GetNodeInfo call`）冲掉，
> 此时日志里已找不到 `ethernet`/PHY 等启动关键词。因此把以太网 PHY 检测改为
> **dmesg 关键词 → ifconfig eth0 兜底**：dmesg 启动段被覆盖时，只要 `ifconfig` 有 eth0 就判 PASS，
> 避免误报 FAIL（该误报与缓存无关，是原有 dmesg 依赖的固有缺陷）。
> `get_dmesg()` 首次抓取前会先 `reset_nsh_shell()`，否则 NSH 缓冲里的旧提示符会导致日志被截断。

### 2. 强判据通过后跳过冗余项（环回成功 → 不看 dmesg）
CAN 环回收发是最强判据：**一旦 PASS**，就已同时证明「CAN 已使能 + 驱动在跑 + 两个接口都在 + 两路收发器通路都通」。
因此环回通过后，以下项直接标记 SKIP，不再重复取数据：
- CAN1 接口状态 → SKIP（环回已证明接口存在）
- CAN2 接口状态 → SKIP（同上）
- CAN 硬件检测 (dmesg) → SKIP（环回是实测通路，强于 dmesg 关键词匹配）

环回**失败**时才执行这些项，用于区分「接口/驱动问题」还是「收发器焊接问题」。
CAN 测试顺序相应调整为：使能配置 → 驱动状态 → **环回收发** → CAN1/CAN2 接口 → dmesg。

### 3. 环回采样窗口 4.0s → 3.0s
uavcan 约 40 帧/秒，3s 窗口仍有约 120 帧的余量（实测 4s 得到 158 帧），
CAN 单项耗时由约 4.6s 降至约 3.6s。

### 提速效果（CAN-only 实测）
- 优化前：6 项 / 约 6.4s（含 dmesg 1.1s + 环回 4.6s）
- 优化后：环回通过时 dmesg 与 CAN1/CAN2 接口项 SKIP，约 3.6s，**约省 40%**

## 新增功能

### 1. 多IMU原始数据读取 (使用listener命令)
- **陀螺仪**: 支持读取所有IMU实例 (IMU#1, #2, #3) 的原始角速度数据
- **加速度计**: 支持读取所有IMU实例的原始加速度数据  
- **磁力计**: 支持读取所有磁力计实例的原始磁场数据
- 使用PX4的`listener`命令通过SERIAL_CONTROL访问uORB主题
- 不再依赖MAVLink标准消息(只能读取主IMU的限制已解决)

### 2. 系统测试 (NSH命令)
新增7项系统级测试:
- **参数存储 (MTD)**: 检测MTD设备状态，验证EEPROM/FRAM存储
- **参数读写 (NSH)**: 通过NSH shell测试参数系统
- **SD卡检测**: 检测SD卡挂载状态
- **校准数据存储**: 验证校准数据MTD分区
- **固件版本**: 读取PX4固件版本信息
- **系统内存**: 检查系统内存使用情况
- **启动日志诊断**: 分析dmesg日志，检测启动错误

### 3. 警告状态 (WARN)
- 新增WARN测试状态，用于标识需要注意但非致命的问题
- 例如: GPS未锁定但已连接、电池电压低但未耗尽等
- GUI中用橙色显示警告状态

### 4. 存储器测试增强
保留原有的5项存储器测试:
- 底板EEPROM读写测试
- FRAM铁电存储器读写测试
- 传感器板EEPROM读写测试
- 参数存储持久性测试
- 批量参数读写测试

## 测试项目统计（历史，已被上方 26 项精简版取代）

总计 **48项测试**:
- 系统测试: 6项 (MTD存储、NSH参数、SD卡、固件版本、系统内存、启动诊断)
- 存储器测试: 3项 (参数读写、批量参数、持久性)
- 外设测试: 9项 (心跳、MAVLink、系统时钟、RC输入、PWM输出、电源模块、传感器健康、安全开关、数据链统计)
- 硬件检测: 6项 (IO协处理器心跳/RC/安全、以太网接口/PHY/链路)
- CAN总线检测: 6项 (使能配置、驱动状态、CAN1/CAN2 接口、环回收发、硬件检测)
- 传感器测试: 18项 (陀螺仪3 + 加速度计3 + 磁力计3 + 气压计4 + GPS2 + 电池1 + 振动1 + IMU饱和1)

## 技术实现

### NSH命令执行
```python
# 通过MAVLink SERIAL_CONTROL消息发送NSH命令
conn.send_nsh_command("listener sensor_gyro", timeout=3.0)
conn.send_nsh_command("mtd status", timeout=2.0)
conn.send_nsh_command("ver all", timeout=2.0)
conn.send_nsh_command("dmesg", timeout=2.0)
```

### listener命令解析
- 支持多实例格式: `Instance 0:`, `Instance 1:`, etc.
- 支持单实例格式: 直接解析x/y/z字段
- 自动检测错误: `not found`, `error:`, `unknown command`

### MTD设备检测
Pixhawk v6x MTD分区:
- `/fs/mtd_params` (32KiB) - 参数存储
- `/fs/mtd_mft_ver` + `/fs/mtd_net` (8KiB) - 制造商信息
- `/fs/mtd_caldata` + `/fs/mtd_mft_rev` + `/fs/mtd_id` (8KiB) - 校准数据

## 文件变更

### 新增文件
- `pixhawk_v6x_tests.py` - Pixhawk v6x专用测试套件
- `test_integration.py` - 集成测试脚本

### 修改文件
- `test_framework.py` - 添加WARN状态枚举
- `sensor_tests.py` - 使用listener命令读取多IMU数据
- `pixhawk_tester_gui.py` - 集成新测试，添加WARN状态支持
- `connection.py` - 已有send_nsh_command()方法(无需修改)

## 使用方法

1. 运行 `dist\PIXhawkTester.exe`
2. 选择串口(COM4)和波特率(57600)
3. 点击"连接"
4. 在左侧选择要测试的项目
5. 点击"开始测试"

### 测试分组
- **陀螺仪 (listener)**: 使用listener命令读取所有陀螺仪实例
- **加速度计 (listener)**: 使用listener命令读取所有加速度计实例
- **磁力计 (listener)**: 使用listener命令读取所有磁力计实例
- **系统测试 (NSH命令)**: 通过NSH shell执行的系统级测试
- **硬件检测**: IO协处理器与以太网接口/PHY检测
- **CAN总线检测**: CAN1<->CAN2 环回收发，验证收发器焊接
- **存储器测试**: EEPROM/FRAM读写测试
- **外设测试**: MAVLink通信和外设状态测试

## 构建信息

- 可执行文件: `dist\PIXhawkTester.exe` (~20MB) / `dist\PIXhawkTesterCLI.exe` (~18MB)
- 构建工具: PyInstaller 6.22.3
- Python版本: 3.14.3
- 平台: Windows 11 x64

## 注意事项

1. listener 命令需要 PX4 固件支持（ArduPilot 不支持）
2. NSH 命令通过 SERIAL_CONTROL 消息传输，大输出命令（param show / dmesg / uorb top）需留足超时
3. 多 IMU 测试实际读取的 IMU 数量取决于硬件配置；勾选 N 路就要求见到 N 个实例，缺哪路点名哪路
4. 启动日志检查只看 ERROR 级别行（+ 白名单），并要求缓冲区里还有启动段指纹；
   上电后放置过久的板子启动日志已被运行期警告刷掉，本项会给 WARN 而不是 PASS —— 复测请重新上电后立即连接
5. **WARN = 证据不足或物理条件不具备，不是「功能正常」**：不能测就不给通过，产线按提示补条件复测
6. CAN 项必须接 CAN1_H<->CAN2_H、CAN1_L<->CAN2_L 跳线；不接时该项必 FAIL（预期行为，不是工具故障）
7. 网口两项（PHY / ping）需要网线，且 PC 要配 10.41.10.x/24 静态 IP

## 下一步计划

- [x] 添加 CAN 收发器焊接检测（CAN1<->CAN2 环回收发法）
- [x] 添加 MTD 读写测试（`mtd rwtest -i 0` 覆盖 FRAM 写通路；EEPROM 默认只读，可用开关打开 rwtest）
- [x] 添加传感器温度监测（-40~85 ℃ 合理性，nan 容忍）
- [x] 判据可靠性审计：清除 5 处虚假/弱证据（FRAM/SD/IO/以太网/启动日志），2026-10-22
- [ ] I2C 设备扫描 —— **决定不做**：`i2cdetect` 每次 initialize/uninitialize 总线，
      会打断飞控正在跑的驱动，产线危险；器件在位已由 mtd readtest + 传感器实例覆盖
- [ ] SPI 设备检测 —— 已由 `uorb top` 实例存在 + 发布率间接覆盖（三路 IMU/两路气压都在 SPI/I2C 上）
- [ ] PWM 输出测试 / LED / 蜂鸣器 / 安全开关 —— 需要负载或人眼人耳，或环回治具；
      现记入「覆盖与缺口」表，不用软件现象冒充结论
- [ ] 串口（TELEM/TC3/TC4/ACC）收发对测 —— 需要环回治具
- [ ] 实现 MAVLink FTP 支持 SD 卡文件访问（当前 NSH echo/cat/rm 已够用）
- [ ] 振动频谱分析（型式试验，不属产线功能检）
