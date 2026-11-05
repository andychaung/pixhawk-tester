"""
Pixhawk 硬件检测 —— IO 协处理器 / 以太网 / 启动日志

2026-10-22 判据审计后的现状（同时纠正本文档早前的两处错误结论）：
  - 定制固件**没有**裁剪 safety / tone_alarm：`safety_button status`、
    `tone_alarm status` 板上实测都回 "INFO [...] running"，`rgbled status` 回
    "Not running"（RGB 驱动未启动，测不了）。但 "running" 只证明驱动任务在跑，
    **不证明蜂鸣器会响、按键有效、灯会亮**——那些要靠声/光/人手，属产线人工
    确认项，工具不做 PASS/FAIL 判定（做了就是虚假判据）。
  - I2C 扫描命令 `i2cdetect` 存在但**不能用于产线**：它只认 `-b <bus>`
    （位置参数无效，实测 `i2cdetect 2` 仍扫总线 1 且全 `--`），且内部
    `px4_i2cbus_initialize()/uninitialize()` 会对正在被驱动占用的总线重新
    初始化并释放，可能让在跑的传感器/EEPROM 驱动持有悬空指针。I2C 器件在位
    与否由 `mtd readtest`（EEPROM）与传感器发布率判定，覆盖同一目标且无风险。
  - `hardfault_log check` 无控制台输出：它经 `syslog()` 打印
    (hardfault_log.c hfsyslog 宏)，NSH 侧读不到；且其 fault 文件在 SD 卡上，
    换卡会把别的板子的故障记录带过来。故不作为判据。
"""

import re
import subprocess
import time

from test_framework import TestResult, TestStatus, enumerate_all
from connection import PixhawkConnection


# ============================================================================
# IO Co-processor —— px4io status
# ============================================================================

def test_io_coprocessor(conn: PixhawkConnection) -> TestResult:
    """IO 协处理器检测：`px4io status`（FMU↔IO 串口链路的实据）。

    判据来自板上实测输出结构（2026-10-22）：
      protocol 5 hardware 2 bootloader 3 buffer 64B crc 0x6603896e
      8 controls 8 actuators 18 R/C inputs 2 analog inputs
      ... status_init_ok: True / status_fmu_initialized: True ...
    第一行是 FMU 从 **IO 芯片读回的**协议/硬件/Bootloader 版本与 IO 固件 CRC
    ——IO 不在位或 FMU↔IO 串口不通就没有这行；status_fmu_initialized 表示
    FMU 侧接口已建立、status_init_ok 表示 IO 侧驱动初始化完成。
    比旧实现（`listener px4io_status 1` 只要主题存在就 PASS）强：主题存在
    只说明 FMU 上的驱动任务起了，不说明 IO 真应答了。
    """
    name = "IO 协处理器"

    out = conn.send_nsh_command("px4io status", timeout=6.0, max_retries=1) or ""
    clean = _strip_ansi(out)
    low = clean.lower()

    if not clean.strip():
        return TestResult(name, TestStatus.FAIL, "px4io status 无输出（链路或 shell 异常）")
    if "not running" in low or "unknown command" in low:
        return TestResult(name, TestStatus.FAIL, "px4io 驱动未运行，IO 协处理器未被识别")

    m = re.search(r'protocol\s+(\d+)\s+hardware\s+(\d+)\s+bootloader\s+(\d+)'
                  r'.*?crc\s+(0x[0-9a-fA-F]+)', clean, re.S)
    if not m:
        # 把 px4io status 的**全部**输出贴出来（旧写法只截前 70 字符，正好会把
        # 关键的那几行裁掉）：这一项 FAIL 时操作员要看的就是这个原样回显。
        return TestResult(name, TestStatus.FAIL,
                          f"未取到 IO 固件版本/CRC（IO 未应答或 FMU<->IO 串口不通）："
                          f"{enumerate_all(clean.strip().splitlines())}")

    protocol, hardware, bootloader, crc = m.groups()
    fails, warns = [], []

    def flag(key):
        mm = re.search(key + r':\s*(\w+)', clean)
        return mm.group(1) if mm else None

    init_ok = flag('status_init_ok')
    fmu_init = flag('status_fmu_initialized')
    arm_sync = flag('status_arm_sync')
    pwm_err = flag('alarm_pwm_error')

    if init_ok is None or init_ok.lower() != 'true':
        fails.append(f"IO 驱动初始化未完成 (status_init_ok={init_ok})")
    if fmu_init is None or fmu_init.lower() != 'true':
        fails.append(f"FMU↔IO 接口未建立 (status_fmu_initialized={fmu_init})")
    if pwm_err is not None and pwm_err.lower() == 'true':
        fails.append("IO 报 PWM 故障 (alarm_pwm_error=True)")
    if arm_sync is not None and arm_sync.lower() != 'true':
        warns.append("FMU/IO 解锁状态未同步")

    detail = (f"protocol={protocol} hardware={hardware} bootloader={bootloader} "
              f"IO_FW_CRC={crc}")
    if fails:
        return TestResult(name, TestStatus.FAIL, "；".join(fails) + f"（{detail}）")
    tail = f"；{'；'.join(warns)}" if warns else ""
    return TestResult(name, TestStatus.PASS,
                      f"IO 固件版本/CRC 读回成功、IO 侧初始化完成、FMU 侧接口建立，"
                      f"FMU<->IO 链路双向通（{detail}{tail}）")


# ============================================================================
# Ethernet PHY
# ============================================================================

def test_ethernet_phy(conn: PixhawkConnection, ping_selected: bool = False) -> TestResult:
    """以太网检测：`ifconfig eth0` 存在且 MAC 有效。

    判定边界（必须说清，避免把「接口注册」当成「网口能用」）：
      eth0 出现 = 以太网驱动初始化成功、网络接口已注册（含 PHY 探测流程走到）；
      MAC 全 0 或未配置说明板级 MAC 来源异常。
      链路状态由 flags 给出：DOWN = 网线未接，此时**PHY 收发并未实测**，
      收发实测由「以太网 ping」项负责（需接网线）。

    `ping_selected`：本轮勾选里有没有「以太网 ping」项。
      - 勾了 → 链路 DOWN 给 WARN（提示这一轮的真实结论在 ping 项里，PHY 未通）。
      - 没勾 → 本项只判定它确能确证的两件事（驱动注册 + MAC 有效）→ PASS，
        消息里如实写明「链路 DOWN、PHY 收发不在本项判定范围」。
        产线默认裸板不接网线，此时不该拿一个「去做没勾选的测试」的 WARN
        把整轮结论压成警告（2026-10-22 产线反馈）。
    """
    name = "以太网 PHY"

    ifc = conn.send_nsh_command("ifconfig eth0", timeout=4.0, max_retries=1) or ""
    clean = _strip_ansi(ifc)
    low = clean.lower()

    if not clean.strip():
        return TestResult(name, TestStatus.FAIL, "ifconfig eth0 无输出，以太网接口不存在")
    if "cannot find" in low or "no such" in low or "not found" in low or "error" in low:
        dmesg = (conn.get_dmesg(timeout=8.0) or "").lower()
        kw = [k for k in ("lan8742", "lan8740", "dp83848", "ksz8081", "stm32_eth",
                          "phy", "ethernet") if k in dmesg]
        hint = f"，启动日志关键词: {', '.join(kw)}" if kw else "，启动日志也无以太网线索"
        return TestResult(name, TestStatus.FAIL, f"eth0 不存在（以太网驱动未注册{hint}）")

    m = re.search(r'HWaddr\s+([0-9a-fA-F:]{17})', clean)
    hw = m.group(1) if m else None
    if hw is None or hw.replace(':', '') in ('0' * 12,):
        return TestResult(name, TestStatus.FAIL,
                          f"eth0 已注册但 MAC 无效（HWaddr={hw}）")

    link = "UP" if re.search(r'\bUP\b', clean) else "DOWN"
    if link == "UP":
        return TestResult(name, TestStatus.PASS,
                          f"以太网驱动注册、链路 UP、MAC {hw}")
    if ping_selected:
        return TestResult(name, TestStatus.WARN,
                          f"以太网驱动已注册（MAC {hw}），但链路 DOWN：网线未接，"
                          f"本轮「以太网 ping」项会给出实际通路结论")
    return TestResult(name, TestStatus.PASS,
                      f"以太网驱动已注册、MAC 有效（{hw}）；链路 DOWN（网线未接），"
                      f"PHY 收发不在本项判定范围（本轮未勾选「以太网 ping」）")


# ============================================================================
# Ethernet ping（可选：需网线连接电脑与飞控）
# ============================================================================

def test_ethernet_ping(conn: PixhawkConnection) -> TestResult:
    """PC 侧 ping 飞控 eth0 IP（可选测试，需网线连接）。

    流程：ifconfig eth0 取 IP（0.0.0.0 / DOWN → 网线未连接 FAIL）→
    本机 ping 4 次 → 丢包 0 判 PASS。
    """
    name = "以太网 ping"

    ifc = conn.send_nsh_command("ifconfig eth0", timeout=4.0, max_retries=1) or ""
    m = re.search(r'inet addr:\s*([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)', _strip_ansi(ifc))
    ip = m.group(1) if m else None

    if not ip or ip == "0.0.0.0" or "down" in _strip_ansi(ifc).lower():
        return TestResult(name, TestStatus.FAIL,
                          "eth0 无有效 IP 或链路 DOWN（请用网线连接电脑与飞控后再测）")

    try:
        proc = subprocess.run(
            ["ping", "-n", "4", "-w", "1000", ip],
            capture_output=True, text=True, timeout=15,
        )
        out = proc.stdout or ""
    except Exception as e:
        return TestResult(name, TestStatus.FAIL, f"ping 执行失败: {e}")

    loss_m = re.search(r'\((\d+)%', out)
    loss = int(loss_m.group(1)) if loss_m else 100
    if loss == 0:
        return TestResult(name, TestStatus.PASS, f"ping {ip} 4/4 全通（丢包 0%）")
    return TestResult(name, TestStatus.FAIL, f"ping {ip} 丢包 {loss}%（网络不通或 PHY 异常）")


# ============================================================================
# dmesg 启动日志检查
# ============================================================================

# 已知非硬件告警白名单。WARN 类（合格板启动日志里本来就有这几条）：
# - ist8310 驱动多探针探测空地址的正常告警（器件随后在正确地址正常启动）
# - MAVLink 无 UDP 广播地址（裸板无网络的正常配置告警）
# - uavcan GetNodeInfo 请求无应答（裸板总线上无其他 DroneCAN 节点；CAN 环回
#   自救执行 uavcan restart 后该请求会重试刷屏，属环境性告警非硬件故障）
# - low on stack：load_mon 软件栈余量监控，非硬件故障（工具通信负载会推高）
# - No airframe file found：SYS_AUTOSTART 未设机型号，参数区配置差异（产线
#   大部分板有、个别没有），非焊接缺陷
# 「参数包字节不对」这一条根因在启动日志里会连刷一整族 ERROR，全部同源：
# rcS 里 `param select /fs/mtd_params` → `param import` 失败 → 才走 bsondump 兜底
# 打印 + 从 SD 备份 `parameters_backup.bson` 恢复（见 ROMFS/px4fmu_common/init.d/rcS）。
# 终判（2026-10-22，取证 `_rwtest_destructive.txt` + `_paramsave_evidence2.txt` +
# `_boot_dmesg_after_resave.txt`）：**已确认非硬件，且成因已查明**。
#   - A/B 同一块板连续执行：`param save` 重写后 bsondump 干净（539/539 字节、25 个
#     节点一路解到 EOO）→ 静置 40 s 仍干净（autosave 无罪）→ `mtd readtest -i 0` 后
#     仍干净（只读对照无罪）→ `mtd rwtest -i 0` 一跑就断回第 7 个节点 `CAL_GY`，
#     再跑一次断点一字不差 → 再 `param save` 又干净。
#   - 源码定位（src/systemcmds/mtd/mtd.cpp::mtd_rwtest）：每轮 open 后**不 lseek 就
#     read**，读到的永远是分区第 0 块 128 字节，然后 lseek(offset) 把它写到本轮偏移
#     ——等于用块 0 覆盖块 1…255；memcmp 又只校自己刚写的地址，自洽，所以照样报
#     "rwtest OK"。断点 128 = 它的块大小，完全对上。
#   → 本工具 2026-10-22 之前的「FRAM (FMU) 读写」项就是产线板上这族报错的**制造者**；
#     该项已改为只读 `mtd readtest` + 新增 `param save→bsondump` 内容级写自检。
#   - 重写后软重启取证：启动日志里整族参数 ERROR 一条都不再出现（只剩机型文件那条），
#     说明介质、写通路、读通路三者都正常，与焊点、收发器、传感器通路无因果关系。
# 判定不靠这条软提示：真正的「参数到底读没读进去」由 memory_tests 的
# 「参数区可读性」项用只读 bsondump + param show 现场给结论（环形缓冲冲不掉），
# 写通路由「FRAM 写通路自检」项用内容级复读给结论。
# 白名单里属于 ERROR 级别的条目 → 不判 FAIL，但必须**全部原文**显示在结果消息里，
# 不能悄悄吞掉，也不能只贴第一条（2026-10-23 要求：报错项在信息栏全部列出）。
# (匹配片段, 归类说明)；顺序 = 展示顺序：参数族在前（一条根因连刷多行，最需要看全），
# 环境类在后。参数族的整族放行判据 `_PARAM_STORE_ERRORS` 由本表派生，两处不会走偏。
_NON_HW_ERROR_NOTES = [
    # 参数族按「谁会打这一条」分成两类（2026-10-23 板上取证 _bson_after_reboot_evidence.txt：
    # 完整的包被只读 bsondump 解析时，tinybson/bsondump 一条 ERROR 都不打）。
    #   · rcS 专有：只有开机的 param import 流程会打 → 出现在缓冲区就是**本次启动**的证据；
    #   · 探针共用：启动兜底打印会打，本工具「参数区可读性 / FRAM 写通路自检」下发的
    #     只读 `bsondump /fs/mtd_params` 在读到半截内容时也会打 → 看到它**不等于还没修好**，
    #     必须回到「参数区可读性」项现场给出的 document/decoded/EOO/节点数去判。
    ("param import failed",                       # [init] / [parameters] 两处措辞，rcS 专有
     "参数包半截·开机导入失败(非硬件：旧版 rwtest 遗留内容；判定以参数区可读性项为准)"),
    ("importing from '/fs/mtd_params' failed",    # [param] do_import 失败，rcS 专有
     "参数包半截·开机导入失败(非硬件：旧版 rwtest 遗留内容；判定以参数区可读性项为准)"),
    ("unsupported node type",                     # tinybson reader 主动中止，启动/探针共用
     "参数包半截·解码中止(非硬件；启动兜底与本工具只读探针均可打印；"
     "判定以参数区可读性项为准)"),
    ("[bsondump] failed (-",                      # 同一个包的第二次报错，启动/探针共用
     "参数包半截·解码中止(非硬件；启动兜底与本工具只读探针均可打印；"
     "判定以参数区可读性项为准)"),
    ("ist8310: no instance started", "罗盘实例未启动(未接外接罗盘，环境)"),
    ("no broadcasting address found", "MAVLink 无 UDP 广播地址(裸板无网络，环境)"),
    ("NodeInfoRetriever GetNodeInfo call", "DroneCAN 无节点应答(总线无其它节点，环境)"),
    # RC 串口驱动（crsf/dsm/ghst/sbus）的「Task start failed (-1)」不是收发器硬件结论：
    # 2026-10-23 按 1.17 源码核对，这四个驱动的 task_spawn 只有三种返回 -1 的路径——
    #   ① 命令行没给 -d（PX4_ERR "Valid device required"）
    #   ② `board_rc_conflicting()` 为真（PX4_INFO "unable to start, conflict with PX4IO"）
    #   ③ new 失败（PX4_ERR "alloc failed"）
    # 全都发生在打开串口/接触收发器之前。V6X 上 CONFIG_BOARD_SERIAL_RC 与
    # PX4IO_SERIAL_DEVICE 都是 /dev/ttyS5（boards/px4/fmu-v6x/default.px4board:10、
    # src/board_config.h:62），rcS 先起 px4io 再执行 rc.serial，所以只要
    # RC_*_PRT_CFG=300（把 RC 指到 RC 口），board_rc_conflicting() 必为真：
    # 打印一条 INFO → task_spawn 返回 -1 → ModuleBase 再打这条 ERROR。
    # 这是**参数配置与板级串口复用的冲突**，不是焊接/器件故障；RC 功能本工具不测，
    # 若产品需要 CRSF，应把端口参数改到空闲串口或关闭（RC_CRSF_PRT_CFG=0）后复测。
    ("[crsf_rc] Task start failed",
     "RC 串口驱动未启动(参数把 RC 指到 /dev/ttyS5=IO 专用串口；非硬件；RC 功能未验证)"),
    ("[dsm_rc] Task start failed",
     "RC 串口驱动未启动(参数把 RC 指到 /dev/ttyS5=IO 专用串口；非硬件；RC 功能未验证)"),
    ("[ghst_rc] Task start failed",
     "RC 串口驱动未启动(参数把 RC 指到 /dev/ttyS5=IO 专用串口；非硬件；RC 功能未验证)"),
    ("[sbus_rc] Task start failed",
     "RC 串口驱动未启动(参数把 RC 指到 /dev/ttyS5=IO 专用串口；非硬件；RC 功能未验证)"),
    ("low on stack", "软件栈余量监控(非硬件)"),
    ("No airframe file found", "SYS_AUTOSTART 未设机型(配置差异，非硬件)"),
]
# 参数族整族放行片段（启动专有 + 探针共用都在内），由上表派生，两处不会走偏。
_PARAM_STORE_ERRORS = [k for k, note in _NON_HW_ERROR_NOTES if "参数包半截" in note]
# 「一定是本次开机打的」子集：本工具从不下发 param import。
_BOOT_ONLY_PARAM_ERRORS = ("param import failed",
                           "importing from '/fs/mtd_params' failed")

# 明确**不放行**的近邻签名（看着像一族，实则是设备不在，属硬件相关）：
# - ERROR [PX4_MTD] failed to initialize mtd driver / mtd failure: -N bus ...
# - ERROR [bsondump] open '/fs/mtd_params' failed (2)  / [param] open ... failed (2)
#   （ENOENT：MTD 设备节点没建起来 = 存储器件没应答）
# 这些仍然照原样判 FAIL。
_DMESG_WARN_WHITELIST = [k for k, _ in _NON_HW_ERROR_NOTES]

# 「启动段是否还在缓冲区里」的指纹：只在启动阶段打印一次、运行期不会再刷的
# syslog 行片段（对照固件 src/modules/mavlink/mavlink_main.cpp 的启动打印）。
# NuttX dmesg 是约 4KB 环形缓冲，preflight 警告每秒刷 3~4 行，上电一两分钟后
# 启动段被冲得一个字不剩（2026-10-22 实测：缓冲区首行已是被截断的半行）。
# 缓冲区里没有这些指纹 → 启动段已丢失 → 本项只能判「无法判定」，不能判「无报错」。
# 2026-10-22 晚重新上电后立即抓的新鲜启动日志（`_boot_dmesg.txt`，2030 字节 / 44 行）
# 逐条核对：前三条真实命中（no broadcasting address / data rate: / ist8310），
# `using network interface` 未出现——本机 mavlink 网口实例只打 "Starting MAVLink on
# ethernet"，此条为「已配网络机型」保留的兼容指纹，OR 关系下不影响本机判定。
_BOOT_FINGERPRINTS = [
    "no broadcasting address",          # mavlink WARN，实例启动时一次（实测命中）
    "data rate:",                       # "mode: Normal, data rate: N B/s on ..."（实测命中）
    "ist8310",                          # 罗盘驱动探针初始化（实测命中）
    "using network interface",          # 配网机型才有，本板未观测到
]


def _strip_ansi(text):
    _ansi_escape = re.compile(r'\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])')
    return _ansi_escape.sub('', text or "")


def boot_param_import_failed(conn, dmesg_text=None):
    """本次**开机阶段**的 param import 有没有失败：True / False / None(缓冲区读不到)。

    为什么需要它（2026-10-23 产线反馈「还是会报 ERROR [bsondump] failed (-1)」）：
    `unsupported node type` 和 `[bsondump] failed (-1)` 这两条是**启动兜底打印**与
    本工具「参数区可读性 / 写通路自检」下发的只读 `bsondump /fs/mtd_params` **共用**的
    —— 也就是说信息栏里还能看到它，可能只是本轮探针自己写进 syslog 的，并不说明
    「内容还没修好」。而 `param import failed` / `importing from '/fs/mtd_params' failed`
    只有 rcS 的开机流程会打（本工具从不下发 `param import`），所以只有这两条能证明
    「本次启动确实没把 FRAM 参数读进去」。板上取证：
    `_bson_still_evidence.txt`（完整包被探针解析时零 ERROR）+
    `_bson_after_reboot_evidence.txt`（软重启后启动段完整、参数族签名全为 0）。
    """
    try:
        d = dmesg_text if dmesg_text is not None else conn.get_dmesg()
    except Exception:
        return None
    d = _strip_ansi(d or "")
    if not d.strip():
        return None
    if any(k in d for k in _BOOT_ONLY_PARAM_ERRORS):
        return True
    # 缓冲里「没有」失败打印 ≠ 「没失败过」：dmesg 只有约 4 KB，运行期日志
    # （实测本机 uavcan GetNodeInfo 连刷 56 行）会把启动段整个冲掉。
    # 所以只有启动段仍在缓冲区时，才有资格说「本次开机未见失败」，否则如实返回未知。
    if not any(fp in d for fp in _BOOT_FINGERPRINTS):
        return None
    return False


def _soft_error_note(soft_lines):
    """白名单内 ERROR 的展示文案：按族分组，**族内每一条原文都列出来**。

    2026-10-23 的要求来自这里：旧写法 `f"{len(soft_lines)} 条{why}: {soft_lines[0][:70]}"`
    只贴第一条，而这一族恰恰是「同一条根因连刷 4~6 行」，只给一行就等于让操作员
    无法核对到底是哪几条报错、条数对不对得上。分组合并不丢信息：完全相同的行才合并
    成 `原文 xN`，不同签名各自保留。
    """
    bucket, order = {}, []
    for ln in soft_lines:
        label = next((lab for k, lab in _NON_HW_ERROR_NOTES if k in ln), "非硬件报错")
        if label not in bucket:
            bucket[label] = []
            order.append(label)
        bucket[label].append(ln)
    return "；" + "；".join(
        f"{len(bucket[lab])} 条 {lab}: {enumerate_all(bucket[lab])}" for lab in order)


def test_dmesg_check(conn: PixhawkConnection) -> TestResult:
    """检查启动日志中的报错。

    判定规则：
    - 只有 ERROR 级别算报错；WARN 一律不判（罗盘未校准等警告不算错误）。
      这一条正是「出厂不校准」样本能过本项的原因，两块证据都对上：
        · 板上取证 `_boot_dmesg.txt`（新鲜启动日志）里，未校准的提示是
          `WARN  [health_and_arming_checks] Preflight Fail: Accel 0 uncalibrated`
          ——WARN 级，本来就不计入报错（固件侧打印点：
          src/modules/commander/HealthAndArmingChecks/checks/accelerometerCheck.cpp:98
          与 gyroCheck.cpp:98、magnetometerCheck.cpp:117 的 mavlink_log_critical）。
        · 校准相关的 **ERROR 级**打印在「没校准」的板上不会触发，条件核对过源码：
          `no %s calibration slots available`（src/lib/sensor_calibration/Utilities.cpp:131）
          只在第 5 个器件抢不到 4 个槽位时才打（本机 3 路 IMU，抢不满）；
          `invalid priority ... resetting`（Gyroscope.cpp:186 / Accelerometer.cpp:199）
          明确排除了未初始化的 -1（`if (_priority != CAL_PRIO_UNINITIALIZED)`），
          而未校准板的 CAL_*_PRIO 正是 -1（见 _uncal_params_evidence.txt）。
      反过来，未校准板的这条 WARN 会每秒刷好几行，4 KB 环形缓冲被冲得更快，
      所以本项必须在整轮最前面执行，启动段被冲掉时只判「无法判定」（WARN），
      不拿「没看到报错」当合格证据。
    - ERROR 白名单内（uavcan GetNodeInfo / SYS_AUTOSTART 无机型文件 /
      tinybson 参数 BSON 解析中止 / crsf·dsm·ghst·sbus 四个 RC 串口驱动的
      `Task start failed (-1)`）的环境性、配置性、软件格式类提示不算
      硬件报错，但原文仍显示在结果消息里，不静默丢弃。
      RC 驱动那一条来自「参数把 RC 指到 /dev/ttyS5，而该串口在 V6X 上归
      px4io 独占」的板级复用冲突：task_spawn 在**打开串口之前**就返回 -1
      （`board_rc_conflicting()` 为真，只打 INFO；ERROR 是 ModuleBase 补打的），
      所以它描述的是参数配置，不是收发器焊接。RC 功能本工具不测，白名单
      只免除「启动日志」这一项的误判，不等于 RC 已通过——需要 RC 的产品
      应另做收发实测；想从根上消掉这条，把 RC_*_PRT_CFG 指到空闲串口
      （或设 0 关闭）后 `param save` 重启。
    - 日志为空（缓冲异常）→ FAIL 并提示重新上电测试
    - **日志非空但启动段指纹缺失 → WARN（无法判定），不判 PASS**：
      运行期告警把启动段冲掉之后，「没有报错」只是「没看到」，
      拿它当合格证据就是虚假判定。产线请上电后立即连接（工具在 connect
      时就预抓 dmesg，越早越完整）。
    """
    name = "启动日志检查"

    d = _strip_ansi(conn.get_dmesg(timeout=8.0) or "")
    if len(d.strip()) < 100:
        return TestResult(name, TestStatus.FAIL,
                          "启动日志不可读（缓冲为空或读取失败），请重新上电后立即测试")

    error_lines = []
    soft_lines = []
    for raw in d.split("\n"):
        ln = raw.strip()
        if not re.match(r'^ERROR\b', ln):
            continue
        if any(w in ln for w in _DMESG_WARN_WHITELIST):
            soft_lines.append(ln)
        else:
            error_lines.append(ln)

    if error_lines:
        soft_note = _soft_error_note(soft_lines)
        # 白名单只影响「判不判 FAIL」，不影响「看不看得到」：有真报错时这一族
        # 仍然全文附在后面，让操作员一次把缓冲区里的东西看全。
        return TestResult(name, TestStatus.FAIL,
                          f"启动日志存在 {len(error_lines)} 条白名单外报错"
                          f"（逐条列出）：{enumerate_all(error_lines)}{soft_note}")

    n_lines = len([x for x in d.split('\n') if x.strip()])
    n_warn = d.count('WARN')
    boot_ok = any(fp in d for fp in _BOOT_FINGERPRINTS)
    soft_note = _soft_error_note(soft_lines) if soft_lines else ""

    if not boot_ok:
        return TestResult(name, TestStatus.WARN,
                          f"启动段已被运行期日志覆盖（当前缓冲区 {n_lines} 行、"
                          f"{n_warn} 条警告，无 ERROR 但看不到启动过程）——"
                          f"本项无法判定，请重新上电后立即连接复测{soft_note}")

    n_extra = f"，{n_warn} 条警告不判错" if n_warn else ""
    return TestResult(name, TestStatus.PASS,
                      f"启动日志无硬件报错（{n_lines} 行{n_extra}）{soft_note}")


# ============================================================================
# Test Suite
# ============================================================================

def run_all_hardware_tests(conn: PixhawkConnection, with_optional: bool = False) -> list:
    """产线裸板集：IO 协处理器 + 以太网 PHY。

    - dmesg 不在此列：CLI 把它排在**整轮最前**单独成套（启动日志必须趁环形缓冲
      还没被运行期输出覆盖时抓），放在这里会重复计一次。
    - ping 需要网线 + PC 静态 IP，属可选实测项（GUI 默认不勾），只在
      `with_optional=True` 时执行——否则裸板必得一项 FAIL，把好板报成坏板。
    """
    tests = [
        (test_io_coprocessor, {}),
        (test_ethernet_phy, {"ping_selected": with_optional}),
    ]
    if with_optional:
        tests.append((test_ethernet_ping, {}))

    results = []
    for test_fn, kw in tests:
        conn.flush_buffer()
        t0 = time.time()
        try:
            result = test_fn(conn, **kw)
        except Exception as e:
            result = TestResult(test_fn.__name__, TestStatus.FAIL, f"Exception: {str(e)}")
        result.duration = time.time() - t0
        results.append(result)

    return results
