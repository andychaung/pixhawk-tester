import openpyxl
from openpyxl.styles import Font, Alignment, PatternFill, Border, Side

wb = openpyxl.Workbook()
ws = wb.active
ws.title = "Pixhawk v6x 检测指令"

header_font_white = Font(bold=True, size=11, color="FFFFFF")
header_fill = PatternFill(start_color="4472C4", end_color="4472C4", fill_type="solid")
thin_border = Border(
    left=Side(style='thin'), right=Side(style='thin'),
    top=Side(style='thin'), bottom=Side(style='thin')
)

headers = ["序号", "测试分类", "测试项", "指令/协议", "详细说明", "PASS 判定依据", "FAIL / WARN 判定依据"]
for col, h in enumerate(headers, 1):
    cell = ws.cell(row=1, column=col, value=h)
    cell.font = header_font_white
    cell.fill = header_fill
    cell.alignment = Alignment(horizontal='center', vertical='center', wrap_text=True)
    cell.border = thin_border

# ---------------------------------------------------------------------------
# 公共文案
# ---------------------------------------------------------------------------
# 传感器四层判据（① 存在性 ② 活性 ③ 合理性 ④ 一致性）
L = ("四层判据：① 实例存在（uorb top 实例表为权威清单）"
     " ② 活性：uorb top RATE ≥ 该版本该路的标称下限（RATE 是内核 2 s 窗口的真实发布率；"
     "阈值 = 合格板实测标称 × 0.8，按 HW FMUM ID 逐路设定）+ listener 快照新鲜 age < 0.2 s"
     " ③ 数值物理合理——一律按**未校准 raw** 判定（2026-10-23 确认产线出厂不做校准；"
     "listener 读的是驱动原始输出，校准量在 vehicle_imu 下游才叠加，所以静止约束分"
     "「可疑 → WARN / 超差 → FAIL」两级，不拿「校准后应接近 0」当判据；"
     "判器件坏的超差必须先丢弃缓存重发 listener 复读一次，两轮都超差才 FAIL）"
     " ④ 一致性（双气压互比；加速度计同板互差；error_count 仅提示）")

# 数据来源与可信度（每项都标注「证据来自哪条命令、命令输出里看什么字段」）
CMD_TOP = "NSH: uorb top -1（每轮测试重新抓取，不吃上一块板的表）"
CMD_VER = "NSH: ver all（读 HW FMUM ID 定阈值版本，整会话一次）"

data = [
    # === 启动检查 (hardware_tests.py) —— 必须第一个执行 ===
    [99, "启动检查", "启动日志检查 (dmesg)",
     "NSH: dmesg（连接建立后第一件事抓取，整会话缓存一次）",
     "看启动期的硬件初始化错误。NuttX 的 dmesg 是约 4 KB 环形缓冲，产线板上 preflight "
     "警告以 3~4 行/秒刷屏，上电 1~2 分钟后启动段就被覆盖——所以必须连接后立刻抓，"
     "且缓存复用不再重抓（2026-10-16 合格板完整启动日志实测：0 条 ERROR、仅 2 条无害 WARN；"
     "2026-10-22 起合格板会多出「半截参数包」一族的 ERROR（同一条根因连着刷 4~6 行），"
     "已整族按非硬件放过，判定改由「参数区可读性 (bsondump)」+「FRAM 写通路自检」两项现场承担；"
     "同一次取证还查明那族报错的制造源是本工具旧版默认勾选的 `mtd rwtest`（已从工具移除，"
     "移除后现写包重写完毕的板子重启，整族报错不再出现）",
     "缓冲区里能见到启动段指纹（\"no broadcasting address\"、\"data rate:\"、\"ist8310\"、"
     "\"using network interface\" 任一），且无白名单外 ERROR 行。"
     "R9：只统计 `^ERROR` 行；未校准板刷的「Preflight Fail: Accel/Gyro/Mag N uncalibrated」"
     "在固件里是 WARN 级（accelerometerCheck.cpp:98 / gyroCheck.cpp:98 / magnetometerCheck.cpp:117），"
     "不会进本项计数——**未校准本身不该让本项变红**；同理 ERROR 级的校准打印在未校准板上点不着"
     "（Gyroscope.cpp:186 / Accelerometer.cpp:199 有 `_priority != CAL_PRIO_UNINITIALIZED` 守卫）",
     "FAIL：出现白名单外 ERROR。白名单按「谁打印的」分成两类（2026-10-23 取证拆分）："
     "① 只有开机流程会打印的 `param import failed` / `importing from '/fs/mtd_params' failed`，"
     "见到即可断定本次开机导入失败；② `unsupported node type` / `[bsondump] failed (-1)` "
     "**开机兜底与本工具自己的只读 bsondump 探针都会打印**，因此不能再拿它当「本次开机失败」的证据"
     "（完整包下探针实测新增 0 条 ERROR，见 _bson_still_evidence.txt）。两类都标「非硬件」，"
     "判定改由「参数区可读性 (bsondump)」项现场承担并在结论里交叉核对。白名单内的 ERROR 不判错，"
     "但**按来源分组、每组给条数并逐条列出原文**（同一条重复的合并成「… xN」），"
     "不再只附第一条、不做字符截断。依据：tinybson 是固件参数序列化用的 "
     "BSON 编解码库（src/lib/tinybson/tinybson.cpp，只实现 EOO/DOUBLE/BOOL/INT32/INT64 五种节点，"
     "其余在 CODER_KILL 分支主动中止），非硬件驱动；板上取证显示同一固件用 `param save` 现写的包"
     "能被同一个解码器完整解到 EOO，而 FRAM 里那份同尺寸包在前 6 个节点取值完全一致之后断掉 → "
     "坏的是存储里那一处字节的内容，与焊点、收发器无因果关系。"
     "（曾经写「上一次保存被掉电打断 / 旧固件遗留」——该推断已由 A/B 复现证伪：断点固定在文档第 "
     "128 字节，`mtd rwtest -i 0` 跑一次就复现同样的半截包，见 _rwtest_destructive.txt）"
     "2026-10-23 产线追加（R10）：RC 串口驱动（crsf_rc/dsm_rc/ghst_rc/sbus_rc）的 "
     "`Task start failed (-1)` 同样按非硬件放行——V6X 上 CONFIG_BOARD_SERIAL_RC 与 "
     "PX4IO_SERIAL_DEVICE 同为 /dev/ttyS5，rcS 先起 px4io 再执行 rc.serial，所以只要 "
     "RC_*_PRT_CFG=300（把 RC 指到 RC 口），board_rc_conflicting() 必为真：只打 INFO，"
     "task_spawn 在打开串口**之前**就返回 −1，ModuleBase 再补打这条 ERROR。属参数/板级串口"
     "复用冲突，不是收发器焊接问题；RC 功能本工具不测，放行只免除本项误判，消息里标注"
     "「RC 功能未验证」，原文照旧全列。要从源头消掉：把 RC_*_PRT_CFG 指到空闲串口或设 0，"
     "`param save` 后重启（默认值本来就是 0，本板带的是非默认配置）。"
     "明确不放行的近邻签名（照旧 FAIL）：[PX4_MTD] failed to initialize mtd driver、"
     "[PX4_MTD] mtd failure: -N bus …、[bsondump]/[param] open '...' failed (2) —— ENOENT "
     "表示 MTD 设备节点没建起来，属器件级问题。"
     "WARN：看不到启动段指纹 = 启动日志已被运行期日志覆盖，本项无法判定，既不判 PASS 也不判 FAIL，"
     "请重新上电后立即连接复测（注意：param import 那族报错正好在启动段最前面，缓冲溢出时"
     "最先被挤掉，「没看到」不等于「没发生」；同理，本项的三态交叉核对在缓冲区被冲掉时返回"
     "「未知」而不是「没失败」）"],

    # === 传感器测试 (sensor_tests.py) ===
    [1, "传感器测试", "陀螺仪 IMU#1",
     f"{CMD_VER}\n{CMD_TOP}\nNSH: listener sensor_gyro（快照模式，不带 -n）",
     L + "。0x003 版三路陀螺仪 = BMI088(SPI3) + ICM42688P(SPI2) + ICM42670P(SPI1)，"
     "均由 IMU_GYRO_RATEMAX=400 决定标称 400 Hz。"
     "注意：listener -n 流模式只打印实例 0 且速率被 57600 打印限速（400 Hz 只测出 ~80 Hz），"
     "是假率，故实例清单来自快照、速率来自 uorb top",
     "实例 0 存在；RATE ≥ 320 Hz（400×0.8）；快照 age < 0.2 s；温度 -40~85 ℃（nan 容忍）；"
     "静止 max|x/y/z| 按未校准判：< 0.05 rad/s（2.9 dps）PASS，0.05~0.175 rad/s WARN，"
     "≥ 0.175 rad/s（10 dps）**先丢弃缓存重发 listener 现采一次，两轮都超差才 FAIL**"
     "（R9：速率下限来自 IMU_GYRO_RATEMAX 固件默认 400，与校准状态无关，未校准板不会变松）",
     "FAIL：实例不存在（该路器件未焊或驱动未加载，显示实际见到的实例号）/ 速率 < 下限（掉速故障）/ "
     "静止零偏 ≥ 10 dps 且**复读复现**（超任何在规格内的料，同类表贴 MEMS 上限 ±10 dps；"
     "文案并排印出首轮与复读读数，写明「量级稳定，不是搬运或瞬时受扰」）/ 读数 nan·inf（同样先复读）/ "
     "数据不新鲜 / 温度异常。"
     "WARN（不判坏，只提示静置勿碰复测）：零偏落在 2.9~10 dps 之间——未校准料本身就有几 dps 零偏，"
     "台架板好料实测 0.24~1.55 dps；文案会同时印出阈值、dps 换算与同板其它路 max|ω| 对照。"
     "WARN：首轮超差但**复读不复现** → 不判器件，写明「未复现不判器件，请静置勿碰复测一次」。"
     "WARN：HW 版本未识别、按保守兜底 50 Hz 判定时不给 PASS，只给「未与标称率比对，不代表达标」"],

    [2, "传感器测试", "陀螺仪 IMU#2",
     f"{CMD_TOP}\nNSH: listener sensor_gyro（快照模式）",
     L + "（实例 1）",
     "实例 1 存在；RATE ≥ 320 Hz；其余同 IMU#1",
     "同 IMU#1（实例 1 缺数据即 FAIL）"],

    [3, "传感器测试", "陀螺仪 IMU#3",
     f"{CMD_TOP}\nNSH: listener sensor_gyro（快照模式）",
     L + "（实例 2）",
     "实例 2 存在；RATE ≥ 320 Hz；其余同 IMU#1",
     "同 IMU#1（实例 2 缺数据即 FAIL）"],

    [4, "传感器测试", "加速度计 IMU#1",
     f"{CMD_TOP}\nNSH: listener sensor_accel（快照模式）",
     L + "。0x003 版 BMI088 加速度计标称 200 Hz，另两路 400 Hz，"
     "同一块板上各路真实速率差一倍以上，所以阈值必须逐路设定（统一类别阈值会漏掉掉速故障）",
     "实例 0 存在；RATE ≥ 160 Hz（200×0.8）；快照 age < 0.2 s；温度合理；"
     "静置模长 |a| 按未校准判：偏离 1 g ≤ 0.5 m/s² PASS，0.5~1.0 WARN，> 1.0（8.81~10.81 之外）"
     "**先丢弃缓存重发 listener 现采一次，两轮都超差才 FAIL**；"
     "同板互差：本路 dev 比其它路中位数多 > 0.5 m/s²，同样复读复现才 FAIL",
     "FAIL：实例不存在 / 速率 < 下限 / 模长偏离 1 g > 1.0 m/s² 且**复读复现**（模长与摆放姿态无关，"
     "未校准 + 灵敏度误差也只解释百分之几：台架板两块未校准好料实测偏 ≤0.09；"
     "文案并排印出首轮与复读读数）/ 本路比同板其它路多偏 > 0.5 m/s² 且复读复现（同板同重力场，"
     "没校准对三路影响同向，只拉开一路即判该路器件）/ 读数 nan·inf（同样先复读）/ 数据不新鲜 / 温度异常。"
     "WARN（不判坏）：偏 0.5~1.0 m/s² 且与同板其它路一致——整机受扰或温漂，提示静置复测；"
     "或首轮超差但**复读不复现** → 写明「未复现不判器件，请静置勿碰复测一次」。"
     "文案印出 |a|、偏离量、两级阈值、同板中位数与本路多偏量"],

    [5, "传感器测试", "加速度计 IMU#2",
     f"{CMD_TOP}\nNSH: listener sensor_accel（快照模式）",
     L + "（实例 1）",
     "实例 1 存在；RATE ≥ 320 Hz（400×0.8）；其余同 IMU#1",
     "同 IMU#1（实例 1 缺数据即 FAIL）"],

    [6, "传感器测试", "加速度计 IMU#3",
     f"{CMD_TOP}\nNSH: listener sensor_accel（快照模式）",
     L + "（实例 2）",
     "实例 2 存在；RATE ≥ 320 Hz（400×0.8）；其余同 IMU#1",
     "同 IMU#1（实例 2 缺数据即 FAIL）"],

    [7, "传感器测试", "磁力计 #1",
     f"{CMD_TOP}\nNSH: listener sensor_mag（快照模式）",
     L + "。0x003 版内置罗盘是 BMM150（I2C，单次测量轮询 → 标称 20 Hz）；"
     "IST8310 是 GPS1 座外部罗盘，未接属正常，不参与本项判定",
     "实例 0 存在；RATE ≥ 16 Hz（20×0.8）；模长 |m| = 0.10~1.50 Ga（未校准宽区间，"
     "对应 10~150 μT，**先丢弃缓存重发 listener 现采一次，两轮都超差才 FAIL**）；快照 age < 0.2 s",
     "FAIL：实例不存在 / 速率 < 下限（客户反馈的「刷新慢」板子通常 < 5 Hz）/ 模长超区间且**复读复现**"
     "（文案明写「raw 里留着硬磁偏置也只可能落在这个区间内，超出即为器件/总线异常，不是校准问题」）/ "
     "读数 nan·inf（同样先复读）/ 数据不新鲜。"
     "WARN：版本未识别按 16 Hz 兜底判定；首轮超差但复读不复现 → 不判器件，请排查附近铁磁物后复测。"
     "宽区间的依据（2026-10-23 源码核对）：PX4Magnetometer.cpp:65-79 直接 publish sensor_mag，"
     "驱动侧不碰 CAL_MAG*，raw 必然带着硬磁偏置（台架板 CAL_MAG0_*OFF 合起来 0.36 G），"
     "地磁本身 0.25~0.65 G，所以本项只判「有没有像样的读数」，判不了精度；实测 |m| = 0.398 Ga"],

    [8, "传感器测试", "磁力计 #2",
     f"{CMD_TOP}\nNSH: listener sensor_mag（快照模式）",
     L + "（实例 1，需外接第二罗盘才存在）",
     "实例 1 存在且各项达标",
     "FAIL：实例 1 不存在（勾选了但没接/没焊）——不再按「机型可能没有」SKIP"],

    [9, "传感器测试", "磁力计 #3",
     f"{CMD_TOP}\nNSH: listener sensor_mag（快照模式）",
     L + "（实例 2）",
     "实例 2 存在且各项达标",
     "FAIL：实例 2 不存在"],

    [10, "传感器测试", "气压计 #1",
     f"{CMD_TOP}\nNSH: listener sensor_baro（快照模式）",
     L + "。0x003 版两路 BMP388（I2C 0x77/0x76，_measure_interval=43300 us，"
     "osr 16X/2X）标称 23.1 Hz",
     "实例 0 存在；RATE ≥ 18 Hz（23×0.8）；气压 30000~120000 Pa（sensor_baro.pressure 单位 Pa）；"
     "快照 age < 0.2 s；温度合理",
     "FAIL：实例不存在 / 速率 < 下限 / 气压超量程且**复读复现**（超差前先丢弃缓存重发 listener 现采"
     "一次，两轮都超差才判器件）/ 读数 nan·inf（同样先复读）/ 数据不新鲜 / 温度异常。"
     "WARN：版本未识别按 18 Hz 兜底判定；首轮超量程但复读不复现 → 疑瞬时气扰/取压口短暂受堵，不判器件，"
     "请静置复测"],

    [11, "传感器测试", "气压计 #2",
     f"{CMD_TOP}\nNSH: listener sensor_baro（快照模式）",
     L + "（实例 1；另做④一致性：与 #1 互比）",
     "实例 1 存在；RATE ≥ 18 Hz；与 #1 气压差 < 500 Pa（差值超限时同样先复读两路，两轮都超才 FAIL）；"
     "其余同 #1",
     "FAIL：同 #1；另两路气压差 ≥ 500 Pa 且复读复现（一路器件异常/管路堵塞）。"
     "WARN：气压差超限但复读不复现 → 疑瞬时气流差异，不判器件，请静置复测"],

    [12, "传感器测试", "GPS #1",
     f"{CMD_TOP}\nNSH: listener sensor_gps（快照模式）",
     "走 NSH/uORB 而非 MAVLink：MAVLink 的 GPS_RAW_INT 是固件转发出来的，"
     "转发表与串口链路故障模式不同，用它判硬件会把「转发链路」和「模块在位」混为一谈。"
     "室内产线无卫星信号，故只判实例存在 + 发布率 + 数据新鲜；"
     "fix_type / 卫星数只作为详情信息，不参与判定",
     "sensor_gps 实例 0 存在；RATE ≥ 2 Hz；快照 age ≤ 1.5 s",
     "FAIL：实例不存在（GPS 模块未接/未焊或串口不通）/ 发布过慢 / 数据不新鲜"],

    [13, "传感器测试", "GPS #2",
     f"{CMD_TOP}\nNSH: listener sensor_gps（快照模式）",
     "同 GPS #1，针对实例 1（GPS2 座）",
     "sensor_gps 实例 1 存在；RATE ≥ 2 Hz；age ≤ 1.5 s",
     "FAIL：实例 1 不存在 / 发布过慢 / 数据不新鲜"],

    [14, "传感器测试", "电池 / 电源模块",
     "NSH: listener battery_status（快照模式）",
     "读 driver 发布的 battery_status（电压/电流/剩余量），不再用 MAVLink SYS_STATUS。"
     "判据只取「有有效电压读数且数据新鲜」，不判电流精度（裸板无基准）",
     "battery_status 有实例；voltage_v ≥ 0.5 V；快照 age ≤ 3 s（主题至少 1 Hz 发布，留 3 倍余量）。"
     "R9：本项只判「采样通路有没有有效读数」，不判电压折算精度——产线出厂不校准、也不写参数，"
     "V_DIV/AMP 系数可能是固件默认值（真机电池包未接时更是只有模块自身输出），"
     "拿它反推「电源模块准不准」在裸板上不成立",
     "FAIL：主题无实例（电源模块未接或驱动未启动）/ 电压无效（0）/ 电压读数为非有限值 nan·inf"
     "（单列一条，注明「采样通路无效」，不当成「电压低」）/ 数据不新鲜"],

    # === 存储器测试 (memory_tests.py + pixhawk_v6x_tests.py) ===
    [15, "存储器测试", "FRAM (FMU) 读通路",
     "NSH: mtd readtest -i 0",
     "固件自身的只读全覆盖验证：`mtd_readtest()` 打开分区后按 128 B 连续 read 到 EOF，"
     "累计字节数必须等于分区几何（params:32768B），中途不应答就报 "
     "`Failed to read partition - got N/32768`。⇒ FRAM 每一块都在 SPI 上应答。"
     "**本项只读，不覆盖写通路**（写通路由 15c 承担）。"
     "旧版这里是 `mtd rwtest`，2026-10-22 源码定位 + 板上 A/B 取证（_rwtest_destructive.txt）"
     "证明它既验不到写、又会把分区写坏：每轮 `open()` 后不 `lseek` 就 `read()`，"
     "永远读到第 0 块，再把这个内容 `write()` 到 offset 128、256…；它的 memcmp 比对的正是"
     "自己刚写的那一址，自洽，所以坏板照样打印 `rwtest OK`。已从工具中全面移除",
     "输出含 \"readtest ok\"，且 mtd 分区清单里的 params 分区全部被测到（分区完整性校验：期望 "
     "params:32768B 全覆盖，缺块不算过）",
     "FAIL：failed to read partition（器件中途不应答）/ Failed to open partition（未焊、SPI 不通、"
     "驱动未加载）/ invalid instance / 分区缺失或字节数不符 / 无任何输出（链路异常）"],

    ["15b", "存储器测试", "参数区可读性 (bsondump)",
     "NSH: bsondump /fs/mtd_params\n（半截时再补一条只读 NSH: bsondump /fs/microsd/parameters_backup.bson）",
     "FRAM 读写项只回答「FRAM 这块芯片读写通不通」，本项回答「里面那份参数包本固件读不读得进去」。"
     "rcS 在 `param import /fs/mtd_params` 失败时会转从 /fs/microsd/parameters_backup.bson 恢复，"
     "于是参数看起来完全正常，而 FRAM 里其实是半截包——插着卡能飞，**不带卡上电就跑固件默认参数"
     "（等于没校准）**。这条线索原先只能从 dmesg 那族 ERROR 看出来，而 dmesg 约 4 KB 环形缓冲，"
     "一两分钟就被 preflight 刷屏冲光；本项只读、每轮现场解析，不受覆盖影响。"
     "板上取证（2026-10-22，_paramexport_evidence.txt）：同一固件用 `param save` 现写的 434 B 包"
     "（20 节点）能被同一个解码器完整解到 BSON_EOO，FRAM 里那份同样 434 B、前 6 个节点取值一字不差，"
     "第 7 个节点却断成 `CAL_GY = 1094914048` → 编解码/格式都没问题，坏的是那一处字节。"
     "R9 判据依据调整：本项**不再读任何 CAL_* 取值**。产线出厂不做校准，未校准板的 `CAL_GYRO0_ID`"
     " 本来就该是 0，「取值是 0」既不能证明参数没落盘、也不能证明它进了 RAM——拿校准参数当样本"
     "与「以不校准裸板为样本」自相矛盾。兜底来源改用可核对的外部事实：现场只读探测 SD 备份包"
     "在不在位、本身能不能完整解到 EOO",
     "解码走到 BSON_EOO 且「实解字节数 == 文档头声明字节数」⇒ 开机参数由 FRAM 自行加载"
     "（此结论与校准状态无关，只看内容与字节数）",
     "FAIL：open '/fs/mtd_params' failed（FRAM 没被固件挂载，属硬件）/ 无任何输出（链路或 shell 异常）。"
     "WARN：中途 killed 的半截包——点名断在第几个节点、最后正常节点名、**逐个列出断点前已解出的节点**，"
     "并现场只读探测 SD 备份包给出兜底来源三态：在位且完整 → 「rcS 会用它兜底」；"
     "打不开（无卡或卡上没这个文件）→ 「开机 import 失败时没有兜底，只能跑固件默认参数」；"
     "本身也解不完整 / 探测无输出 → 如实标注。三种都不写「已恢复生效」，也不再写「本板尚未校准」。"
     "解到结尾但字节数不符 → 截断嫌疑；"
     "固件没有 bsondump → 「无法判定」。半截包不判硬件，终判已完成（_rwtest_destructive.txt + "
     "_paramsave_evidence2.txt）：断点固定在文档第 128 字节 = 旧版 `mtd rwtest` 第一个复制目标偏移，"
     "A/B 一次跑完即复现；`param save` 重写后同一个解码器立刻完整读到 EOO，"
     "且**断电重启后仍是完整的**（2026-10-23 实测，_bson_after_reboot_evidence.txt：562 字节 / "
     "26 节点 / BSON_EOO，启动段参数族报错 0 条）→ 落盘保持性正常，属内容损坏而非器件故障。"
     "结论里三态交叉核对本次开机状态：见 rcS 独有签名 → 「本次开机 import 失败，重新上电一次即不再"
     "出现；若重新上电后仍报就是落盘不保持，属 FRAM 硬件」；启动段仍在且无该签名 → 「本次开机未见失败"
     "（可确认）」；启动段被冲掉 → 「未知，以本项现场读回为准」——不拿「没看到」当「没发生」。"
     "本项排在 15c 之前，先把「来料状态」如实记录，再由 15c 重写修复"],

    ["15c", "存储器测试", "FRAM 写通路自检 (param save→复读)",
     "NSH: bsondump /fs/mtd_params（复读 as-found）\nNSH: param save\n"
     "NSH: bsondump /fs/mtd_params ×2（两次独立打开，比对字节数与节点清单）",
     "覆盖「写通路」的**内容级**证据：走固件自己的保存路径（`param_save_default()`：O_WRONLY|O_TRUNC "
     "重写整个 BSON、再打开 `param_verify()` 两遍）把当前参数落进 FRAM，然后现场只读解析读回。"
     "之所以不用 `mtd rwtest`：它的 memcmp 是自洽校验（比刚写的地址），FRAM 全坏也可能报 OK，"
     "而且会把参数区写坏（见 15 项说明）。之所以不拿 `param set`+`param show` 当写证据：那只进 RAM。"
     "副作用可控且已声明：参数取值不变，只是把 FRAM 里那份重写一遍；"
     "来料是半截包的板子，本项顺手把它修好并在文案里写明「本次重写已修复」。"
     "R9：两遍复核改比对**节点清单**（节点名逐个比）而不只是个数 + `CAL_GYRO0_ID` 前后取值——"
     "个数相同但名字不同（内容被换过）也能抓到，且不再依赖任何校准参数的取值",
     "param save 无报错，且随后两次独立 bsondump 都解到 BSON_EOO、实解字节数 == 文档头、"
     "字节数与**节点清单**两次完全一致 ⇒ FRAM 写通路正常",
     "FAIL：param save 报错 / 重写后仍读不回完整包（刚写的新内容也落不了盘或读不回，属硬件）/ "
     "两次独立读回不一致（含节点清单不同 = 落盘不稳定）/ 设备节点打不开或链路异常时**不做盲写**并如实 FAIL。"
     "WARN：本固件没有 bsondump → 无法复核内容，不做盲写"],

    [16, "存储器测试", "BASE 板 EEPROM",
     "NSH: mtd readtest -i 1",
     "逐分区读取 BASE 板 EEPROM（I2C3 0x51）并核对读回字节数与分区几何：mft_ver:7936B、net:256B。"
     "明确只做只读应答校验——该 EEPROM 存出厂制造信息与 MAC（/fs/mtd_net）。"
     "PASS 文案里也如实写明「本项只读，未覆盖写通路」。"
     "2026-10-22 移除旧版可选的 rwtest 开关：`mtd_rwtest()` 会把第 0 块复制到每一个后续块，"
     "在 EEPROM 上等于用出厂信息头覆盖 MAC/标定区，且它的 memcmp 自洽照样报 OK——不可恢复，永久禁用",
     "输出含 \"readtest ok\" 且期望分区一个不少、字节数全对",
     "FAIL：invalid instance / failed（器件未焊、损坏或 I2C 不通）/ 分区缺失或字节数不符。"
     "写通路本项不判：板级 EEPROM 无可用的非破坏写路径，需要验写只能靠产线烧录流程本身"],

    [17, "存储器测试", "IMU 板 EEPROM",
     "NSH: mtd readtest -i 2",
     "逐分区读取 IMU 板 EEPROM（I2C4 0x50）：caldata:7680B、mft_rev:256B、id:256B。"
     "caldata 存 IMU 校准数据，写入即毁，故同样只读；PASS 文案声明未覆盖写通路",
     "输出含 \"readtest ok\" 且 3 个期望分区全覆盖",
     "同 BASE 板 EEPROM"],

    [18, "存储器测试", "SD 卡",
     "NSH: df -h（取 /fs/microsd 容量）\nNSH: echo > /fs/microsd/.hwdiag_<时间戳>\n"
     "cat / rm / ls /fs/microsd",
     "用带时间戳的唯一文件名（旧版固定 .hwdiag：文件若上次残留且未被删掉，"
     "cat 到旧内容照样 PASS，是虚假证据）。流程：rm 清场 → 新建写入 magic1 → cat 校验 → "
     "覆盖写 magic2 → cat 须含 magic2 且不得含 magic1（证明覆盖真的落盘，不是缓存回显）→ "
     "rm 后用 ls 列目录确认文件消失。容量由 df 行解析（≥4 个数值字段才算数据行，跳过命令回显行）",
     "新建写/读回/覆盖写/删除四步全通过；容量 ≥ 7 GiB（实测 28.8 GiB）",
     "FAIL：任一步失败或读回内容不符。WARN：写读全通过但容量低于 7 GiB（卡型号不对）"],

    # === 硬件检测 (hardware_tests.py) ===
    [19, "硬件检测", "IO 协处理器",
     "NSH: px4io status",
     "读 IO 侧返回的版本与状态字：protocol / hardware / bootloader 版本、IO_FW_CRC、"
     "status 位（init_ok、fmu_initialized）。旧版用 listener px4io_status 判主题是否发布，"
     "主题存在只说明 FMU 侧驱动在跑，不等于 IO 真的应答",
     "IO 固件版本与 CRC 读回成功（例：protocol=5 hardware=2 bootloader=3 "
     "IO_FW_CRC=0x6603896e）、IO 侧 init_ok、FMU 侧 fmu_initialized —— "
     "即 FMU<->IO 链路双向通",
     "FAIL：命令无回传 / 解析不到版本与 CRC / IO 未初始化 / FMU 未初始化。"
     "alarm_pwm_error、arm_sync 等状态位在详情里如实列出但不判错（未接负载时常见）"],

    [20, "硬件检测", "以太网 PHY",
     "NSH: ifconfig eth0",
     "看 eth0 是否注册、HWaddr 是否有效、链路是 UP 还是 DOWN。"
     "注意：驱动注册 + MAC 有效只证明「软件侧接口在」，PHY 芯片在 MDIO 上应答、"
     "差分收发能力必须插网线才测得到——旧文案写「无需插网线即可检测 PHY」是夸大的，已改",
     "eth0 存在、MAC 有效且链路 UP（网线已接）→ 物理收发经实测，PASS",
     "FAIL：ifconfig 无 eth0（驱动未注册，可能 PHY 未焊/供电异常）、MAC 全 0/缺失（板级 MAC 来源异常）。\n"
     "链路 DOWN（网线未接）时的结论看本轮配置：未勾选「以太网 ping」（产线裸板默认）→ "
     "PASS，消息写明「PHY 收发不在本项判定范围」，不拿一个做不了的测试去报 WARN；"
     "勾选了「以太网 ping」→ WARN，提示通路结论由 ping 项给出（2026-10-22 产线反馈： "
     "裸板没插网线时这项必然做不了，报 WARN 会把整轮全绿变成「1 项警告」，误导复判）"],

    [21, "硬件检测", "以太网 ping（需网线）",
     "NSH: ifconfig eth0 取 IP\nPC: ping -n 4 <IP>",
     "可选实测项：网线连电脑与飞控 eth0，电脑侧 ping。板上默认静态地址段 10.41.10.0/24，"
     "PC 需配同网段静态 IP；未配时板侧显示 inet addr:0.0.0.0、链路 DOWN",
     "eth0 有有效 IP（非 0.0.0.0 且 UP）且 ping 4 包 0% 丢包",
     "FAIL：eth0 无 IP / 链路 DOWN（未插网线）/ 丢包 > 0%"],

    # === CAN 总线检测 (can_tests.py) ===
    [22, "CAN总线检测", "CAN 环回收发 (CAN1<->CAN2)",
     "NSH: param show UAVCAN_ENABLE\nNSH: uavcan status（间隔 1.5 s 连读两次求逐口增量）\n"
     "失败再 uavcan stop/start 后复测；窗口最多 5 + 3 次",
     "接线：CAN1_H<->CAN2_H、CAN1_L<->CAN2_L。产线不接 CAN 外设，环回是唯一能判收发器好坏的手段，"
     "通过即同时证明「CAN 已使能 + uavcan 驱动运行 + 两路收发器双向导通」。\n"
     "计数只取 uavcan status 的 CAN1/CAN2 分口块（口号由固件给出）。"
     "不用 listener can_interface_status：板上实测该主题有 6 个实例（3 次 uavcan start × 2 口），"
     "其中 4 个是 2241 s / 42 s 前就停更的僵尸实例，且 instance 序号不是口号（真口号在 interface: 字段），"
     "旧实现按 instance 印成 \"CAN3/CAN5\" 属虚构标签，已废除。\n"
     "两次采样之间的现读增量不做任何缓存。",
     "PASS 要求「每个正在发送的口都收到回帧」：ΔRX(CAN1)>0 且 ΔRX(CAN2)>0 —— "
     "两个方向各自证明一路收发器的发送级与另一路的接收级",
     "FAIL：仅单向可达（某口 ΔRX=0，该路接收级虚焊/损坏）；ΔRX 全 0 而 ΔTX>0（跳线未接、"
     "收发器未焊或损坏、走线断；此时 IO 错误数≈发送帧数，即总线上无 ACK 的签名）；"
     "UAVCAN_ENABLE=0（**这是配置/参数状态，不是收发器焊接结论**：产线不校准、也不写参数，"
     "半截参数包又没 SD 备份兜底时板子就跑固件默认值；本项不代写参数，文案指向「参数区可读性」项的"
     "现场结论，如需启用由产线确认后手动 `param set UAVCAN_ENABLE 3` + `param save` 再复测）；"
     "uavcan 未运行；只报告 1 个 CAN 口；参数或 status 读不到（不能测即不通过）。"
     "ΔIO错误 本身不判错——双接口冗余发送的相位重叠，同一块板实测 0~60+ 波动，仅作详情提示。\n"
     "板上两端样本：接好跳线 PASS 2.2 s（CAN1/CAN2 各 ΔRX=8、ΔTX=42、ΔIO错误=34；累计 "
     "RX 282/272、TX 7109、Online nodes \"1 OK OFFLN\"）；未接跳线 FAIL（RX 恒 0、Online 空、"
     "IO 错误 = TX 帧数 1170/1170）。注意环回时 RX 只占 TX 约 4%，是两口共用同一 Node ID 1、"
     "按 DroneCAN 规范不能把自己节点发出的帧当有效转移收下的协议现象，不是丢包率，"
     "切勿据此加 RX/TX 比例阈值（会把好板判死）"],
]

category_colors = {
    "启动检查": "E4DFEC",
    "传感器测试": "FCE4D6",
    "存储器测试": "E2EFDA",
    "硬件检测": "D9E2F3",
    "CAN总线检测": "FFF2CC",
}

pass_fill = PatternFill(start_color="C6EFCE", end_color="C6EFCE", fill_type="solid")
fail_fill = PatternFill(start_color="FFC7CE", end_color="FFC7CE", fill_type="solid")

for idx, row_data in enumerate(data, 2):   # 序号自动生成（数据行从 Excel 第 2 行开始）
    for col, val in enumerate(row_data, 1):
        if col == 1:
            val = idx - 1
        cell = ws.cell(row=idx, column=col, value=val)
        cell.border = thin_border
        cell.alignment = Alignment(vertical='top', wrap_text=True)
        category = row_data[1]
        if category in category_colors:
            cell.fill = PatternFill(start_color=category_colors[category],
                                    end_color=category_colors[category], fill_type="solid")
    ws.cell(row=idx, column=6).fill = pass_fill
    ws.cell(row=idx, column=7).fill = fail_fill

ws.column_dimensions['A'].width = 6
ws.column_dimensions['B'].width = 13
ws.column_dimensions['C'].width = 22
ws.column_dimensions['D'].width = 40
ws.column_dimensions['E'].width = 60
ws.column_dimensions['F'].width = 46
ws.column_dimensions['G'].width = 52

ws.auto_filter.ref = f"A1:G{len(data)+1}"
ws.freeze_panes = "A2"

# ---------------------------------------------------------------------------
# Sheet 2：判定总则
# ---------------------------------------------------------------------------
ws2 = wb.create_sheet("判定总则")
rules = [
    ("判定总则", ""),
    ("", ""),
    ("1. 勾选即判定",
     "只有被勾选的项才执行并给出结论；勾选了就必须给 PASS/FAIL，缺数据、读不到、不能测一律 FAIL，"
     "不再按「机型可能没有该器件」推断为 SKIP，也不设 SKIP 状态。"),
    ("2. 证据必须直接指向硬件",
     "每项的结论只能来自能直接证明该硬件的命令：计数/状态取固件自己按端口或器件打印的输出"
     "（uavcan status 的 CAN1/CAN2 块、px4io status 的版本与 CRC）。"
     "「主题存在」「任务在跑」「驱动已注册」只能证明软件侧，不能当作硬件健康的证据。"
     "**自洽校验不算证据**：命令拿自己刚写的字节再读回来比对，介质全坏也照样报 OK——"
     "`mtd rwtest` 的 memcmp 就是已证伪的实例（2026-10-22 源码定位 + 板上 A/B），"
     "存储项因此改成「只读全覆盖 + 走固件真实保存路径再内容级复读」。"),
    ("3. 不用缓存数据下结论",
     "① 每轮测试开始前清空 per-run 缓存（传感器快照 / GPS / CAN），并强制重新抓取 uorb top，"
     "绝不拿上一块板的实例表或速率判定本块板；② 增量类测量（CAN 帧计数）必须现场连读两次，"
     "不允许复用任何历史读数；③ 只有确属静态、且写路径不经过它的信息才允许整会话缓存："
     "HW FMUM ID（ver all）、启动日志（dmesg 环形缓冲，重抓只会更差）。"
     "UAVCAN_ENABLE 只在单轮内缓存（产线不写参数）。"),
    ("4. 陈旧/矛盾读数直接弃用",
     "CAN 帧计数器只增不减：两次采样出现负增量说明窗口跨过了 uavcan 重启或读到了陈旧输出，"
     "该窗口不参与判定；uorb top 空表不入缓存（抓不到就下轮重抓）；"
     "NSH 命令默认要求「命令回显之后」再出现提示符才算结束，避免读到上一条命令的尾巴。"),
    ("5. 阈值必须可追到标称值",
     "传感器刷新率下限 = 合格板实测标称 × 0.8，按 HW FMUM ID × 每路实例逐路设定；"
     "版本读不到时回退保守类别阈值（陀螺仪/加速度计 50、磁力计 16、气压计 18 Hz），"
     "此时只给 WARN「未与标称率比对，不代表达标」——宽松阈值下通过不算达标。"),
    ("6. WARN 的用途：不能测就不是 PASS",
     "物理条件不具备（网口没插网线、启动日志已被覆盖）或证据只能到「软件侧就绪」时给 WARN 并说明"
     "缺哪一步实测，禁止把「没接」写成 PASS。WARN 不计入通过，产线按需复测。"),
    ("7. 传感器四层判据",
     "① 存在性：勾选 N 路就有 N 路实例（uorb top 实例表为权威清单，缺哪路 FAIL 并显示实际实例号）"
     " ② 活性：uorb top RATE（内核 2 s 窗口真实发布率）≥ 该版本该路下限 + 快照 age < 0.2 s"
     " ③ 合理性（一律按**未校准 raw**，见规则 13）：陀螺 max|x/y/z| < 0.05 rad/s PASS、"
     "0.05~0.175 WARN、≥0.175 rad/s（10 dps）FAIL；加速度计 |a| 偏离 1 g ≤0.5 PASS、0.5~1.0 WARN、"
     ">1.0 FAIL，另有同板互差；磁力 |m| = 0.10~1.50 Ga（宽区间，raw 含硬磁偏置）；"
     "气压 30000~120000 Pa、温度 -40~85 ℃；nan/inf 一律判坏 ④ 一致性：两路气压差 < 500 Pa、"
     "加速度计本路 dev 比同板中位数多 > 0.5 m/s² 判该路；"
     "error_count 只提示不判错。listener -n 流模式只打印实例 0、速率受串口打印限速是假率，"
     "所以数据取快照模式（不带 -n）、速率取 uorb top。"),
    ("8. 存储器的读写边界",
     "FRAM 拆成两条各自诚实的结论：读通路用 `mtd readtest -i 0`（128 B 连续读到 EOF，字节数须等于"
     "分区几何，全 32 KB 每块都要应答）；写通路用 `param save` 走固件真实保存路径落盘，再现场 "
     "`bsondump` 复读两次要求完整且一致。**结论里不写「写通路已逐块验证」**——它覆盖的是参数分区那一段。"
     "BASE/IMU 板 EEPROM 存出厂信息、MAC 与校准数据，写坏即毁，只做只读应答校验并在结论里声明"
     "「未覆盖写通路」。SD 卡必须走「新建-覆盖-删除」三步并用唯一文件名，避免残留文件造成假 PASS。"
     "「介质读得通」与「里面的参数包读得进去」是两件事，各判各的，所以参数包内容由"
     "「参数区可读性 (bsondump)」项单独判，半截包只给 WARN 并说明参数当前从哪来（靠 SD 备份恢复"
     "还是根本没生效），不拿它当硬件结论、也不拿读通路 PASS 当「参数存得进去」的证据。"
     "2026-10-22 的教训：旧版这里用 `mtd rwtest`（读→原值写回→重开→memcmp）当写通路证据，"
     "它的 memcmp 比的是自己刚写的地址，属自洽校验，FRAM 全坏也可能报 OK；更糟的是它每轮"
     "不 lseek 就 read，把第 0 块复制到每一个后续块，实际会把参数区写坏——产线那族 "
     "`unsupported node type` / `bsondump failed (-1)` 就是自己造出来的。已全面移除。"),
    ("9. 明确不用的命令（会伤害产线板或给不出结论）",
     "i2cdetect：每次都会 initialize/uninitialize 总线，会打断飞控正在跑的驱动，产线禁用；"
     "hardfault_log check：只往 syslog 写，拿不到独立结论，改用 dmesg ERROR 判定；"
     "MAVLink 参数写读回：只证明 RAM，不证明 FRAM，已从 FRAM 项移除；"
     "mtd rwtest（任何实例）：见第 8 条，2026-10-22 起 FRAM 与两块 EEPROM 全部不再使用，"
     "代码里连开关一起删除；"
     "MAVLink 遥测（GPS_RAW_INT/SYS_STATUS）：转发链路不等于模块硬件在位，"
     "传感器与电源项全部改走 NSH/uORB。"),
    ("10. 连接与执行纪律",
     "NSH 走 MAVLink SERIAL_CONTROL，57600 下大输出命令（param show 67 KB、dmesg 4 KB）"
     "必须留足超时；串口写超时设 2 s，链路被打死时快速失败而不是界面假死；"
     "不再向正在输出的 shell 发 Ctrl+C（实测会把链路打死，只能整板重新上电），"
     "复位只用「刷新缓冲 + 回车探提示符」。启动日志项必须排在最前。"),
    ("11. 报错/失败条目必须全部列出",
     "任何 FAIL/WARN 的判定信息里，凡是「本次实际见到的报错行」都必须逐条给全，"
     "不允许只报第一条或按字符数截断——产线要看的是这台板子到底刷了哪几条，"
     "只给第一条会把「还有别的报错」这件事藏起来。实现：重复行去重后计次"
     "（\"… xN\"），不同签名按来源分组并给出每组条数（\"N 条 分类标签: 逐条原文\"），"
     "整段不截断。落点三处一致：① 单项结果消息（工具文案本身）；"
     "② GUI「问题明细」面板（把全部 FAIL/WARN 项逐条完整展开，列宽按最长消息自适应）；"
     "③ CLI `print_problem_report()`（按宽度换行列出每项完整原因）。"
     "回归脚本 `_t_full.py` 同样遵守：PASS 才截断成一行摘要，FAIL/WARN 打全文。"),
    ("12. 构建与判据可追溯",
     "窗口标题与「问题明细」都带「判据版本 + 构建时间戳」（取 exe/脚本自身的 mtime），"
     "用于区分现场跑的到底是哪一版。2026-10-23 的教训：板上参数区已由新版修好，"
     "现场仍报旧错，最终定位到目录里并存 4 份 exe（`dist` 本轮 / `out_gui/dist` 上一轮 / "
     "`dist_v3` 更早，含 CLI），旧构建的判据与文案完全不同。"
     "判据变更后必须重打包并逐条校验内嵌件与磁盘源码 SHA-256 一致"
     "（PyInstaller 条目 zlib 压缩，直接搜 exe 字节必然全判「缺」，要用 CArchiveReader 解压后再比）。"),
    ("13. 传感器合理性一律按「出厂不做校准」的 raw 判定（2026-10-23）",
     "产线流程不做校准，而 `listener sensor_gyro/sensor_accel/sensor_mag` 读的是驱动原始输出"
     "（校准在 VehicleIMU.cpp:546/558 的 `_gyro_calibration.Correct()` / `_accel_calibration.Correct()` "
     "下游叠加，磁在 PX4Magnetometer 里根本不碰 CAL_MAG*），所以「校准后应接近 0 / 应正好 1 g」"
     "都不是可用的判据。改为两级：可疑 → WARN（提示静置复测，不判硬件坏）、超差 → FAIL（判器件）。"
     "陀螺 0.05 / 0.175 rad/s（2.9 / 10 dps）；加速度计偏离 1 g 0.5 / 1.0 m/s²，另加同板互差 "
     "0.5 m/s² 抓单颗坏件（对照量取 dev=||a|−g|，避免两路一起受扰时误判唯一正常的那颗）。"
     "放宽不等于放弃：台架板好料实测 |a| 偏 ≤0.09、max|ω| ≤1.55 dps，超差线离好料有 6~10 倍余量。"
     "依据与实测分布见测试方案 §二「合理性阈值的来源」与 _uncal_evidence.txt / "
     "_uncal_drift_evidence.txt / _uncal_params_evidence.txt；判据由 _check_sensor_judge.py 86 项断言守住"),
    ("14. 判硬件坏不许靠单次采样或校准取值（2026-10-23，判据 R9）",
     "① **超差先复读**：任何「判器件坏」的结论（陀螺/加速度计/磁力计/气压计的量级，含同板互差、"
     "气压互比，以及温度越界、缺 x/y/z / pressure 字段）在给出 FAIL 前必须丢弃缓存、重发 listener "
     "现采一次；两轮都超差才 FAIL 并写明「两次独立现采均超差，量级稳定，不是搬运或瞬时受扰」；"
     "温度/字段类两轮都异常则写「两次独立现采均异常，不是串口偶发截断或单次转换坏值」；"
     "复读不复现 → 降为 WARN「未复现不判器件，请静置勿碰复测一次」；复读采样失败 → 如实注明"
     "「本次只有一次快照，按该次判定」。「数据不新鲜」刻意不复读（描述「此刻没在更新」，"
     "复读只会更差，速率层已独立把关）。"
     "② **不拿 CAL_* 取值当证据**：产线出厂不校准，未校准板的 CAL_* 本来就该是 0/未初始化，"
     "「取值是 0」既不能证明参数没落盘、也不能证明进了 RAM；参数区项改用「bsondump 能否解到 BSON_EOO」"
     "与「node 清单两次一致」判，兜底来源用只读探测 SD 备份包的在位/完整性三态。"
     "③ **速率判据与校准无关**：下限来自 IMU_GYRO_RATEMAX 固件默认 400（imu_gyro_parameters.c:140），"
     "未校准不会让阈值变松。"
     "离线回归 _check_param_judge.py §14 与 _check_sensor_judge.py §8b/§10/§11 守住这些纪律"),
    ("15. 配置/板级复用冲突不判器件故障（2026-10-23，判据 R10）",
     "判别顺序：先看打印发生在**接触器件之前还是之后**。V6X 上 RC 串口（CONFIG_BOARD_SERIAL_RC）"
     "与 PX4IO 串口（PX4IO_SERIAL_DEVICE）同为 /dev/ttyS5，rcS 先起 px4io 再执行 rc.serial，"
     "所以 RC_*_PRT_CFG=300 时四个 RC 串口驱动（crsf/dsm/ghst/sbus）的 task_spawn 都走 "
     "`board_rc_conflicting()` → 只打 INFO → 返回 −1（发生于打开串口之前），ModuleBase 再补打一条 "
     "`ERROR [...] Task start failed (-1)`。启动日志项对这一族白名单放行，原文全列并标注"
     "「RC 功能未验证」——放行只免除本项误判，不等于 RC 收发通过，需要 RC 的产品应另做实测；"
     "要从源头消掉，把 RC_*_PRT_CFG 指到空闲串口（或设 0）后 param save 重启。"
     "反例守卫：同一驱动的其它 ERROR（如 `open /dev/ttyS5 failed`，发生在打开串口阶段或之后）"
     "仍判 FAIL，不做整族放行；离线回归 _check_dmesg_judge.py 第 9~11 组断言守住"),
]
for r, (a, b) in enumerate(rules, 1):
    ca = ws2.cell(row=r, column=1, value=a)
    cb = ws2.cell(row=r, column=2, value=b)
    if a == "判定总则":
        ca.font = Font(bold=True, size=13, color="1F4E79")
    elif a and (a[0].isdigit() or a.startswith("   ")):
        ca.font = Font(bold=True)
    ca.alignment = Alignment(vertical='top', wrap_text=True)
    cb.alignment = Alignment(vertical='top', wrap_text=True)
ws2.column_dimensions['A'].width = 24
ws2.column_dimensions['B'].width = 110

# ---------------------------------------------------------------------------
# Sheet 3：覆盖与缺口（诚实清单——工具判不了的，写清楚为什么、怎么补）
# ---------------------------------------------------------------------------
ws3 = wb.create_sheet("覆盖与缺口")
cov_headers = ["对象", "覆盖状态", "自动判据 / 为什么判不了", "补测方式"]
for col, h in enumerate(cov_headers, 1):
    c = ws3.cell(row=1, column=col, value=h)
    c.font = header_font_white
    c.fill = header_fill
    c.alignment = Alignment(horizontal='center', vertical='center', wrap_text=True)
    c.border = thin_border

coverage = [
    ("3 路陀螺仪 / 3 路加速度计", "已覆盖",
     "实例存在 + 内核真实发布率 + 按未校准 raw 的静止物理约束（判坏先强制现采复读，两轮都超差才 FAIL）"
     "+ 同板互差；缺哪路直接点名实例号", "—"),
    ("2 路气压计 BMP388", "已覆盖", "存在 + 速率 + 量程 + 两路差 < 500 Pa", "—"),
    ("内置磁力计 BMM150", "已覆盖", "存在 + 速率 + 模长区间", "—"),
    ("外部罗盘座（GPS1 上 IST8310）", "不判定",
     "未接属正常，判 FAIL 会误伤；接了会体现为 sensor_mag 多出实例，勾选磁力计 #2/#3 即判",
     "接外部罗盘后勾选对应项"),
    ("GPS1 / GPS2 座", "已覆盖（不验证定位）",
     "sensor_gps 实例 + 发布率 + 新鲜度；室内无星，fix_type/卫星数只作详情",
     "需验定位时到室外或转型式试验"),
    ("电源模块（battery_status）", "已覆盖（不判精度）",
     "电压有效性（0 / nan·inf 分别点名）+ 新鲜度；R9：不判折算精度——产线不校准、不写参数，"
     "V_DIV/AMP 系数可能仍是固件默认值，电流/剩余量需负载基准", "带已知负载校验 → 型式试验"),
    ("FMU FRAM 读通路（介质）", "已覆盖",
     "`mtd readtest -i 0` 按 128 B 连续读到 EOF，字节数须等于分区几何（32768 B）"
     "⇒ 每一块都在 SPI 上应答。旧判据 `mtd rwtest` 已证伪并移除（源码不 lseek 就 read，"
     "把第 0 块复制到每个后续块；memcmp 自洽照样报 OK，且会写坏参数区）", "—"),
    ("FMU FRAM 写通路（介质）", "已覆盖（内容级）",
     "`FRAM 写通路自检`：走固件自己的保存路径 `param save` 落盘 → 现场 `bsondump` 复读两次，"
     "要求解到 EOO、字节数与文档头一致、两次独立 open 结果一致。"
     "**边界要如实说**：它写的是参数分区那一段（当前 562 B / 26 节点），不是逐块覆盖整个 32 KB；"
     "逐块非破坏写覆盖在 NSH 里没有可用手段（`mtd rwtest` 就是那个假手段）",
     "需要逐块写覆盖时改用带已知图样的整片擦写并读回（型式试验，会毁参数，须先 param save）"),
    ("FRAM 里的参数包（内容）", "已覆盖",
     "bsondump 现场只读解析：解到 EOO 且字节数与文档头一致才算「开机参数由 FRAM 自己加载」；"
     "半截包给 WARN，并现场只读探测 SD 备份包的在位/完整性三态给出兜底来源"
     "（摘卡上电就跑默认参数）；另按 rcS 独有签名三态核对本次开机 import 状态"
     "（失败 / 未见失败 / 启动段已被冲掉→未知）。R9：本项不读任何 CAL_* 取值——"
     "出厂不校准的板子上它本来该是 0，证明不了参数是否落盘",
     "终判已完成（2026-10-22 取证 + 2026-10-23 断电复测）：param save 重写后 bsondump 转完整解析，"
     "重启后那族 ERROR 整族消失，重启后现场读回仍是 562/26 节点/EOO → 落盘保持，属内容损坏非器件故障；"
     "根因取证见 _rwtest_destructive.txt（旧版工具的 mtd rwtest 所致）"),
    ("BASE / IMU 板 EEPROM", "部分覆盖",
     "只读应答校验 + 分区字节数；写通路不测（内容写坏即毁板）",
     "型式试验阶段做整片擦写并读回；产线不提供 rwtest 开关——旧版 EEPROM_RWTEST 已永久删除，"
     "`mtd rwtest` 会用第 0 块（出厂信息/MAC 所在）覆盖后续所有块，不可恢复"),
    ("SD 卡", "已覆盖", "新建/覆盖写/删除全链 + 容量核对", "—"),
    ("IO 协处理器与 FMU<->IO 链路", "已覆盖", "IO 侧版本/CRC 读回 + 双侧初始化标志", "—"),
    ("14 路 PWM 输出 / 舵机驱动", "未覆盖",
     "px4io 在输出不等于输出波形幅值/相位正确，飞控不带负载时无法自证；"
     "无回环硬件时任何软件判据都是虚假结论",
     "人工目视/听（IO 测试模式下舵机摆动），或 PWM 回环治具（输出接 FMU 通道输入）"),
    ("蜂鸣器 tone_alarm", "未覆盖",
     "任务 running 只证明固件在跑，声音必须人耳接收", "人工听（可加「测试音」按钮 + 操作工确认）"),
    ("RGB LED", "未覆盖", "同上，需目视颜色/亮度", "人工目视"),
    ("安全开关 / 总线传感器（safety）", "未覆盖",
     "safety 主题能读到状态，但按钮未接时读到的一直是默认态，判不出焊接好坏",
     "人工按键 + 比对 safety 状态跳变（要做成自动项需先确认器件与判据）"),
    ("以太网 PHY 收发", "部分覆盖",
     "没插网线时只能确证「驱动已注册 + MAC 有效」，这两件确证了就给 PASS 并在消息里写明"
     "「PHY 收发不在本项判定范围」；差分收发是否真好，只有插网线跑 ping 才算实测",
     "插网线跑「以太网 ping」（PC 配 10.41.10.x/24 静态 IP）；勾选 ping 后 PHY 项在链路 "
     "DOWN 时改回 WARN，通路结论由 ping 项给出"),
    ("CAN1 / CAN2 收发器", "已覆盖（需跳线）",
     "环回双向增量：ΔRX 两口都 > 0；单向可达即 FAIL，无接收且 IO 错误≈发送帧数即总线无 ACK",
     "产线必须接 CAN1_H<->CAN2_H、CAN1_L<->CAN2_L 跳线；不接时该项必 FAIL（预期行为）"),
    ("USB / TELEM / TC3 / TC4 / ACC 串口", "未覆盖",
     "同一串口自身无法自证收发，需要对方侧；当前无治具",
     "串口环回/对测治具（TX-RX 对插 + 发收比对）"),
    ("I2C 总线健康", "明确不做",
     "i2cdetect 每次 initialize/uninitialize 总线，会打断飞控在跑的驱动，产线危险；"
     "器件在位与应答已由 mtd readtest / 传感器实例判定间接覆盖",
     "需要时只做单器件定向读，不做全总线扫描"),
    ("运行期硬件故障记录", "受限覆盖",
     "hardfault_log check 只写 syslog 不给结论；dmesg 是约 4 KB 环形缓冲，"
     "preflight 警告 3~4 行/秒，上电 1~2 分钟后启动段即被覆盖（工具此时给 WARN）；"
     "缓冲里只剩「运行期」的报错时不能反推开机状态——同一签名的报错既可能是开机兜底打的，"
     "也可能是本工具只读探针自己打的（2026-10-23 拆分），所以启动状态只有 rcS 独有签名可作证据",
     "上电后立即连接测试；长时运行后需查故障请刷 UART 控制台实时看"),
    ("精度 / 温漂 / EMI / 高低温", "不在产线功能检范围", "裸板无外部基准，属型式试验项目", "型式试验台"),
]
status_fill = {
    "已覆盖": "C6EFCE", "已覆盖（不验证定位）": "C6EFCE", "已覆盖（需跳线）": "C6EFCE",
    "部分覆盖": "FFEB9C", "未覆盖": "FFC7CE", "明确不做": "D9D9D9",
    "不判定": "D9D9D9", "受限覆盖": "FFEB9C", "不在产线功能检范围": "D9D9D9",
}
for r, row in enumerate(coverage, 2):
    for col, val in enumerate(row, 1):
        c = ws3.cell(row=r, column=col, value=val)
        c.border = thin_border
        c.alignment = Alignment(vertical='top', wrap_text=True)
        if col == 2:
            fill = status_fill.get(val, "FFFFFF")
            c.fill = PatternFill(start_color=fill, end_color=fill, fill_type="solid")
ws3.column_dimensions['A'].width = 30
ws3.column_dimensions['B'].width = 20
ws3.column_dimensions['C'].width = 62
ws3.column_dimensions['D'].width = 42
ws3.freeze_panes = "A2"

output_path = r"C:\Users\zry\Documents\Qoder\2026-09-30\a72c3ce7\Pixhawk_v6x_检测指令.xlsx"
wb.save(output_path)
print(f"Excel saved: {output_path}")
print(f"Total: {len(data)} test items, {len(coverage)} coverage rows")
