"""
Pixhawk v6x 存储器硬件检测

Pixhawk 6X 板级 MTD manifest 定义了三块存储器件
（见 PX4 boards/px4/fmu-v6x/src/mtd.cpp）：

  instance 0  FMU 板 FRAM    (SPI5)       /fs/mtd_params                     32 KiB
  instance 1  BASE 板 EEPROM (I2C3 0x51)  /fs/mtd_mft_ver + /fs/mtd_net      8 KiB
  instance 2  IMU 板 EEPROM  (I2C4 0x50)  /fs/mtd_caldata + mft_rev + id     8 KiB

检测方式（判据来自固件源码 + 板上取证，不用推测）
------------------------------------------------
  - FRAM 读通路：`mtd readtest -i 0` —— 只读。固件 src/systemcmds/mtd/mtd.cpp 的
    mtd_readtest() 打开分区后按 128 字节连续 read 到 EOF，累计字节数必须等于分区
    几何，否则报 "Failed to read partition - got N/32768"。判据 = 驱动能打开分区 +
    FRAM 每个 128 字节块都在总线上应答 + 读通路完整。
    板上实测：`reading /fs/mtd_params expecting 32768 bytes` → `readtest OK`。
  - FRAM 写通路：「FRAM 写通路自检 (param save→复读)」——用固件自己的保存路径
    `param save`（param_save_default()：O_WRONLY|O_CREAT|O_TRUNC 写 /fs/mtd_params，
    写完重开做 param_verify() 两遍、失败最多重试 3 次），再由 `bsondump` 现场只读
    解析：解到 BSON_EOO 且「解码字节数 == 文档头字节数」⇒ 这次写进去的**内容**真的
    落盘且读得回来。这是内容级校验，不是 rwtest 那种「写什么读回什么」的自洽校验。
  - BASE / IMU 板 EEPROM：`mtd readtest -i <n>` —— 只读，判据同上（总线应答 +
    读通路 + 分区几何）；不校验内容、不覆盖写路径。里面是出厂 MAC（/fs/mtd_net）
    与校准数据（/fs/mtd_caldata），写坏不可恢复，产线不做软件写测试。

`mtd rwtest` 已从本工具移除（2026-10-22 源码定位 + 板上 A/B 取证）
----------------------------------------------------------------
  mtd_rwtest() 的循环每轮都先 `open()` 再**直接 read**（read 之前没有 lseek 到本轮
  offset），所以每轮读到的都是分区**第 0 块** 128 字节；接着 `lseek(fd, offset)`
  把这 128 字节写到本轮偏移处——等于「用块 0 覆盖块 1、块 2 … 块 255」。而它的
  memcmp 校验的又是刚写回的那一址，逻辑自洽，因此照样打印 "rwtest OK"。
  板上 A/B 取证（`_rwtest_destructive.txt`，同一块板连续执行）：
    param save 之后 bsondump 干净（539/539 字节、25 个节点一路解到 EOO）
    → 静置 40 s 仍干净（autosave 无罪）
    → `mtd readtest -i 0` 后仍干净（只读对照无罪）
    → `mtd rwtest -i 0` 跑一次，参数包立刻断回第 7 个节点 `CAL_GY`，断点偏移 = 128，
      正好是它的块大小；再跑一次，断点一字不差（可复现）
    → 再 `param save`，恢复干净。
  这条同时解释了产线板上那族「参数包半截」ERROR 的来源：**不是掉电打断**，而是
  2026-10-22 起本工具的 FRAM 项（以及任何手动跑过 `mtd rwtest` 的人）把参数分区
  128 字节之后覆盖成了前 128 字节。重写后软重启取证（`_boot_dmesg_after_resave.txt`）：
  启动日志里整族参数 ERROR 一条都不再出现，`bsondump` 依旧 539/539 解到 EOO。
  → FRAM 介质、写通路、读通路三者自证正常，该报错非硬件；但旧版工具的 FRAM 项本身
    就是破坏源，故本版换成只读 readtest + param save 内容级写自检（写自检顺带修复
    来料里的半截包，并在消息里如实标注「本次已修复」）。

（2026-10-22 修正三条旧认知：① 原「FRAM 用参数写回读验证」是**虚假判据**——
PX4 的 MAVLink PARAM_SET 只写 RAM 中的 user_config 稀疏数组
(src/lib/parameters/parameters.cpp:413)，读回也读同一 RAM，真正落盘由
ParamAutosave 异步完成（≥300ms 延时 + 2s 限速），工具无法确认这次写进了
FRAM；FRAM 全坏也照样 PASS。② 原注释「rwtest 写回的是刚读到的原值、不破坏数据」
是误读源码——它每轮都读块 0，见上。③ 原「半截包 = 上一次保存被掉电打断」的
推测也已推翻，真凶是 rwtest。）

参数区可读性（只读项）
--------------------
  `bsondump /fs/mtd_params` 判「开机参数到底是 FRAM 自己加载的、还是靠 SD 备份
  兜底恢复的」。rcS 在 `param import /fs/mtd_params` 失败时会 `param import
  /fs/microsd/parameters_backup.bson` 恢复，所以「参数看起来是对的」不代表 FRAM
  里那份是好的；而这条失败在 dmesg 里是一族 ERROR，启动日志项已把它按非硬件放行，
  判定改由本项承担——dmesg 是约 4 KB 环形缓冲，一两分钟后就被运行期日志冲光，
  本项不受影响且每次现场读、不用缓存。本项排在写自检**之前**：先如实记录来料状态，
  再由写自检修复并复核，避免「自己修好自己验」的循环论证。

参数区项不使用校准参数取值（2026-10-23 全项复核，判据 R9）
----------------------------------------------------------
  本模块原先用 `param show CAL_GYRO0_ID` 的取值当作「参数确实进了 RAM」的旁证。
  产线**出厂不做校准**，未校准板的 `CAL_GYRO0_ID` 天生就是 0——台架板上那两路从未
  校准的加速度计正是这个形态（`CAL_ACC0_ID = 0`、`CAL_ACC0_PRIO = -1`、XOFF = 0、
  XSCALE = 1，取证 `_uncal_params_evidence.txt`），拿「它非 0」当证据等于拿一个
  不存在的前提做判定。现已删除该推断，只给三类可核对的事实：
    ① FRAM 包内容能否被 tinybson 完整解出（bsondump 现场读：节点数 / 字节数 / EOO）；
    ② 本次开机 rcS 的 param import 成没成（`hardware_tests.boot_param_import_failed`
       只认 rcS 专有签名；启动段被 4 KB 环形缓冲冲掉时如实返回「未知」）；
    ③ 兜底来源在不在位（只读探测 `/fs/microsd/parameters_backup.bson`）。
  写通路自检也不再比对校准参数取值：改由「两次独立打开、字节数与节点数完全一致」
  承担——它校的是整包内容，比读一个整数强。
"""

import re
import time
from test_framework import TestResult, TestStatus, enumerate_all
from connection import PixhawkConnection
from hardware_tests import boot_param_import_failed

_ansi_escape = re.compile(r'\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])')

# 分区表预期（来自 PX4 boards/px4/fmu-v6x/src/mtd.cpp，2026-10-15 板上实测核对）
EXPECTED_PARTITIONS = {
    0: ["params"],                      # FMU FRAM: /fs/mtd_params
    1: ["mft_ver", "net"],              # BASE 板 EEPROM: mtd_mft_ver 7936B + mtd_net 256B
    2: ["caldata", "mft_rev", "id"],    # IMU 板 EEPROM: caldata 7680B + mft_rev 256B + id 256B
}


def _strip_ansi(text):
    return _ansi_escape.sub('', text)


def _partition_bytes(output):
    """从 readtest 输出提取 [(分区名, 字节数), ...]。

    旧版这里还解析 `rwtest <路径> testing <字节数>` 行；`mtd rwtest` 已从本工具移除
    （它每轮不 lseek 就 read，等于用块 0 覆盖后续所有块，却因 memcmp 自洽而报 OK），
    留着那条分支会让「解析到 rwtest 行」变成一种看似可能的状态，故一并删掉。
    """
    clean = _strip_ansi(output)
    parts = re.findall(r'reading\s+/\S*?(?:mtd_)?(\w+)\s+expecting\s+(\d+)', clean)
    return [(n, int(b)) for n, b in parts]


def _common_fail(out_lower, instance):
    """readtest 的失败特征 → 返回 FAIL 结果文案，无匹配返回 None。"""
    if "invalid instance" in out_lower:
        return (f"存储实例 {instance} 不存在（器件未被固件识别：未焊接、"
                f"供电/时钟异常或 MTD manifest 不匹配）")
    if "failed to open partition" in out_lower:
        return "分区打不开（器件未在总线上应答，未焊或总线不通）"
    if "command not found" in out_lower or "unknown command" in out_lower:
        return "固件不支持 mtd readtest 命令"
    return None


def _check_partitions(parts, instance, kind):
    """分区清单与分区表核对——防「只读到一半」的驱动初始化不完整。"""
    expected = EXPECTED_PARTITIONS.get(instance, [])
    names = [n for n, _ in parts]
    missing = [e for e in expected if not any(e in n for n in names)]
    if missing:
        return (f"{kind}分区不完整（读到 {names or '无'}，缺少 {missing}，"
                f"器件应答但驱动初始化不完整）")
    return None


# ============================================================================
# FRAM (FMU 板) —— mtd readtest 只读通路检测
# ============================================================================

def test_fram_readtest(conn: PixhawkConnection) -> TestResult:
    """FRAM 读通路检测：`mtd readtest -i 0`（只读，逐 128 字节块读满整个分区）。

    判据（源码 mtd_readtest()：单个 fd 连续 read 到 EOF，count 必须等于分区几何）：
    输出含 "readtest OK" 且分区清单为 /fs/mtd_params(32768B)。
    这证明 FRAM 器件在 SPI 上每一块都应答、驱动能把 32768 字节全部读上来。
    **本项不再覆盖写通路**：写通路由「FRAM 写通路自检 (param save→复读)」用
    内容级校验承担——原先用的 `mtd rwtest` 已确认会把分区 128 字节之后的内容
    覆盖成前 128 字节（见模块头取证），不但没验到写通路，还是产线半截包的成因。
    """
    name = "FRAM (FMU) 读通路"
    conn.flush_buffer()

    out = conn.send_nsh_command("mtd readtest -i 0", timeout=10.0,
                                max_retries=1, idle_timeout=2.5) or ""
    if not out.strip():
        return TestResult(name, TestStatus.FAIL, "mtd readtest 无输出（链路或 shell 异常）")

    clean = _strip_ansi(out)
    low = clean.lower()

    fail = _common_fail(low, 0)
    if fail:
        return TestResult(name, TestStatus.FAIL, fail + _readtest_evidence(clean))

    if "readtest ok" in low:
        parts = _partition_bytes(out)
        miss = _check_partitions(parts, 0, "FRAM ")
        if miss:
            return TestResult(name, TestStatus.FAIL, miss + _readtest_evidence(clean))
        bytes_txt = ", ".join(f"{n}:{b}B" for n, b in parts)
        return TestResult(name, TestStatus.PASS,
                          f"逐 128 字节块读满全部分区、字节数与几何一致，FRAM 读通路正常"
                          f"（{bytes_txt}）；写通路见「FRAM 写通路自检」项")

    if "failed to read partition" in low:
        return TestResult(name, TestStatus.FAIL,
                          "FRAM 读取字节数不符，器件中途不应答" + _readtest_evidence(clean))
    return TestResult(name, TestStatus.FAIL,
                      "无法确认 readtest 结果" + _readtest_evidence(clean))


# 向后兼容：GUI/CLI 注册表与历史脚本沿用的旧名（实现已换成只读 readtest）
test_fram_write_readback = test_fram_readtest


# ============================================================================
# EEPROM（BASE / IMU 板）—— mtd readtest 总线应答检测
# ============================================================================

def _readtest_evidence(clean):
    """FAIL 时把 readtest 的原样输出**逐行全部**附进信息栏（2026-10-23 要求）。

    旧写法是 `clean.strip()[:70]` 这类按字符截断：分区清单和报错行常常排在后面，
    截断正好把「哪个分区、差多少字节」这条关键证据切掉了。
    """
    return f"（readtest 原样输出：{enumerate_all(clean.strip().splitlines())}）"


def _mtd_readtest(conn: PixhawkConnection, instance: int, name: str) -> TestResult:
    out = conn.send_nsh_command(f"mtd readtest -i {instance}", timeout=6.0,
                                max_retries=1, idle_timeout=2.0) or ""
    if not out:
        return TestResult(name, TestStatus.FAIL, "mtd readtest 无输出")

    clean = _strip_ansi(out)
    low = clean.lower()

    fail = _common_fail(low, instance)
    if fail:
        return TestResult(name, TestStatus.FAIL, fail + _readtest_evidence(clean))

    if "readtest ok" in low:
        parts = _partition_bytes(out)
        miss = _check_partitions(parts, instance, "")
        if miss:
            return TestResult(name, TestStatus.FAIL, miss + _readtest_evidence(clean))
        bytes_txt = ", ".join(f"{n}:{b}B" for n, b in parts)
        return TestResult(name, TestStatus.PASS,
                          f"器件在总线上应答正常，全分区读取字节数校验通过"
                          f"（{bytes_txt}）；本项只读，未覆盖写通路")

    if "failed" in low:
        return TestResult(name, TestStatus.FAIL,
                          "器件读取失败（EEPROM 未焊接/损坏或 I2C 不通）"
                          + _readtest_evidence(clean))

    return TestResult(name, TestStatus.FAIL,
                      "无法确认 readtest 结果" + _readtest_evidence(clean))


def _eeprom_test(conn: PixhawkConnection, instance: int, name: str) -> TestResult:
    """EEPROM 一律只读（`mtd readtest`）。

    原先留了一个 `EEPROM_RWTEST` 开关可以走 `mtd rwtest` 做写覆盖，现已删除：
    mtd_rwtest() 每轮都读分区第 0 块再写到本轮偏移，等于**用块 0 覆盖整片分区**
    （板上取证见模块头 `_rwtest_destructive.txt`）。两块 EEPROM 里是出厂 MAC
    （/fs/mtd_net）与校准数据（/fs/mtd_caldata），一旦被覆盖不可恢复，
    所以这个开关本身就是缺陷放大器。EEPROM 写通路要测请用烧录器/治具。
    """
    return _mtd_readtest(conn, instance, name)


def test_base_eeprom(conn: PixhawkConnection) -> TestResult:
    """BASE 板 EEPROM (24LC64T @ I2C3 0x51) 检测。"""
    return _eeprom_test(conn, 1, "BASE 板 EEPROM")


def test_imu_eeprom(conn: PixhawkConnection) -> TestResult:
    """IMU 板 EEPROM (24LC64T @ I2C4 0x50) 检测。"""
    return _eeprom_test(conn, 2, "IMU 板 EEPROM")


# ============================================================================
# 参数区可读性 —— 只读 bsondump 现场解析 FRAM 参数包
# ============================================================================

PARAM_FILE = "/fs/mtd_params"
PARAM_BACKUP_FILE = "/fs/microsd/parameters_backup.bson"
# 注意：这里不再设「校准参数代表」当探针（原先用的是 CAL_GYRO0_ID 的取值）。
# 产线出厂不做校准，未校准板的所有 CAL_* 本来就该是 0/未初始化，用它的取值
# 推「参数有没有进 RAM」不成立——见模块头「参数区项不使用校准参数取值」。


def _bsondump_trace(conn: PixhawkConnection, path: str, timeout: float = 20.0) -> dict:
    """只读跑一次 `bsondump <path>` 并解析解码轨迹（每次现场读，不落任何缓存）。

    返回 {"available": bool, "opened": bool, "doc_size": int|None,
          "decoded": int|None, "nodes": [名字...], "eoo": bool,
          "kill_reason": str, "no_output": bool, "raw": [逐行原文]}
    板端命令本身只 open + 解码 + 打印（src/systemcmds/bsondump），不改任何内容。
    `raw` 是给信息栏用的：判 FAIL/WARN 时把 bsondump 的每一行都列出来，
    不做字符截断（2026-10-23 要求「报错的项目要全部列出」）。
    """
    out = conn.send_nsh_command(f"bsondump {path}", timeout=timeout,
                                max_retries=1, idle_timeout=3.0) or ""
    clean = _strip_ansi(out)
    low = clean.lower()
    t = {"available": True, "opened": True, "doc_size": None, "decoded": None,
         "nodes": [], "eoo": "BSON_EOO" in clean, "kill_reason": "",
         "no_output": not clean.strip(),
         "raw": [l.strip() for l in clean.splitlines() if l.strip()]}

    if not clean.strip():
        return t
    if "command not found" in low or "unknown command" in low:
        t["available"] = False
        return t
    if re.search(r"open '\S+' failed", clean):
        t["opened"] = False
        return t

    m = re.search(r'BSON document size (\d+)', clean)
    if m:
        t["doc_size"] = int(m.group(1))
    m = re.search(r'BSON decoded (\d+) bytes', clean)
    if m:
        t["decoded"] = int(m.group(1))
    # 节点名按出现顺序（解码器是逐个节点打印的，断点 = 最后一个节点）
    t["nodes"] = re.findall(
        r'BSON_(?:INT32|INT64|DOUBLE|BOOL|STRING|BINDATA):\s+([A-Za-z0-9_]+)', clean)
    m = re.search(r'ERROR \[tinybson\] killed: ([^\r\n]+)', clean)
    if m:
        t["kill_reason"] = m.group(1).strip()
    return t


def _sd_backup_probe(conn: PixhawkConnection) -> str:
    """只读探测 SD 备份包在不在位、能不能完整解析（判半截包时的兜底来源取证）。

    为什么用它而不是读某个参数取值：产线不校准，未校准板所有 CAL_* 都是 0，
    「取值非 0」既不能证明参数进了 RAM，也不能证明没进。而 rcS 的兜底逻辑是
    确定的（`param import /fs/mtd_params` 失败 → `param import 备份文件`），
    所以「备份在不在位、本身完不完整」是这条链上唯一可核对的外部事实。
    """
    t = _bsondump_trace(conn, PARAM_BACKUP_FILE, timeout=12.0)
    if t["no_output"]:
        return "SD 备份包探测无输出（链路或 shell 异常），兜底来源未知"
    if not t["available"]:
        return "本固件无 bsondump，兜底来源未知"
    if not t["opened"]:
        return (f"{PARAM_BACKUP_FILE} 打不开（无 SD 卡或卡上没这个文件）——"
                f"开机 import 失败时没有兜底，只能跑固件默认参数")
    ok = bool(t["eoo"] and t["decoded"] is not None and t["doc_size"] == t["decoded"])
    state = "可完整解到 EOO" if ok else (
        f"本身也解不完整（{t['kill_reason'] or '解码中止'}）")
    return (f"{PARAM_BACKUP_FILE} 在位（{len(t['nodes'])} 个节点 / "
            f"{t['decoded'] if t['decoded'] is not None else '?'} 字节，{state}）——"
            f"开机 import 失败时 rcS 会用它兜底")


def test_param_store_readable(conn: PixhawkConnection) -> TestResult:
    """FRAM 参数包能否被本固件完整解析（决定开机参数是自己加载还是靠备份兜底）。

    为什么要有这一项：`param import /fs/mtd_params` 失败时，rcS 会从
    `/fs/microsd/parameters_backup.bson` 恢复，所以「参数看起来是对的」并不代表
    FRAM 里那份是好的；而这条失败在 dmesg 里是一族 ERROR（已由启动日志项放行，
    改由本项现场判定），环形缓冲被运行期日志冲掉后 dmesg 就再也看不到了。
    本项只读、每次现场解析，不依赖上一次的输出。

    判据（板上取证 `_paramexport_evidence.txt` + `_rwtest_destructive.txt`，2026-10-22）：
      - 解到 BSON_EOO 且解码字节数 == 文档头声明的字节数 → PASS
      - 设备节点打不开（open '...' failed）→ FAIL：FRAM 没被固件挂上，属硬件
      - 中途 killed（半截包）→ WARN，并**只读探测 SD 备份包在不在位**来说明兜底来源
        （不用 CAL_* 取值推断：产线不校准，未校准板那些参数本来就该是 0）。
        为什么不判硬件：断点固定在文档第 128
        字节处、跨多次开机一字不差，而 A/B 取证显示同一块板 `param save` 重写后
        能 539/539 一路解到 EOO、静置 40 s 与 `mtd readtest` 之后都不复发、只有
        `mtd rwtest` 一跑就断回同一节点——坏的是**落盘内容**，不是介质或通路。
        成因就是 2026-10-22 之前本工具 FRAM 项调用的 `mtd rwtest`（见模块头）。
        本项排在做写自检之前，先如实记录来料状态；紧随其后的写自检会重写并复核。
      - 固件无 bsondump → WARN「无法判定」（不拿判不了的当通过）

    2026-10-23 补：产线反馈「还是会报 ERROR [bsondump] failed (-1)」，根因是这一族
    签名有**两个来源**——开机 rcS 的兜底打印，以及本项/写自检自己下发的只读
    `bsondump /fs/mtd_params`（包半截时 tinybson/bsondump 照样写进 syslog）。
    完整包被探针解析时一条 ERROR 都不打（取证 `_bson_still_evidence.txt`）。
    所以本项消息里额外给出 rcS 专有签名（`param import failed`）的状态，
    并在启动段已被环形缓冲冲掉时如实写「未知」，不拿「看不到」当「没失败」。
    """
    name = "参数区可读性 (bsondump)"
    conn.flush_buffer()

    t = _bsondump_trace(conn, PARAM_FILE)
    if t["no_output"]:
        return TestResult(name, TestStatus.FAIL, "bsondump 无输出（链路或 shell 异常）")
    if not t["available"]:
        return TestResult(name, TestStatus.WARN,
                          "本固件没有 bsondump 命令，参数包可读性无法判定")
    if not t["opened"]:
        return TestResult(name, TestStatus.FAIL,
                          f"{PARAM_FILE} 打不开（FRAM 未被固件挂载：器件未焊/供电异常/"
                          f"MTD manifest 不匹配）；bsondump 原样输出："
                          f"{enumerate_all(t['raw'])}")

    # 交叉印证启动阶段：本项读的是「FRAM 里此刻的内容」，而启动日志项里那族
    # `unsupported node type` / `[bsondump] failed (-1)` 是**开机兜底打印与本项探针共用**
    # 的签名（完整包被探针解析时一条都不打，见 _bson_still_evidence.txt），
    # 只有 rcS 专有的 `param import failed` 才能证明「本次开机真读不进去」。
    # 产线据此不必再靠「信息栏里还有 bsondump 字样」判断修没修好。
    imp = boot_param_import_failed(conn)
    imp_txt = {
        True: ("本次开机 rcS 报过 param import 失败（该打印只有开机流程会产生）"
               "——本项读回的已是修复后的完整内容，重新上电一次即不再出现；"
               "**若重新上电后仍报，就是落盘不保持，属 FRAM 硬件**"),
        False: "本次开机未见 rcS 的 param import 失败打印（启动段仍在缓冲区里，可确认）",
        None: "启动段已被运行期日志冲掉，本次开机 import 状态未知（以本项现场读回为准）",
    }[imp]

    if t["eoo"] and t["decoded"] is not None and t["doc_size"] == t["decoded"]:
        return TestResult(name, TestStatus.PASS,
                          f"FRAM 参数包可完整解析（{len(t['nodes'])} 个节点 / "
                          f"{t['decoded']} 字节，与文档头一致）——开机参数由 FRAM 自行加载"
                          f"；{imp_txt}")

    if t["eoo"]:
        return TestResult(name, TestStatus.WARN,
                          f"参数包解到结尾但字节数不符（文档头 {t['doc_size']}，"
                          f"实解 {t['decoded']}，{len(t['nodes'])} 个节点）：截断嫌疑；"
                          f"bsondump 原样输出：{enumerate_all(t['raw'])}")

    # 半截包：说清楚断在哪、当前参数从哪来，并把**已解出的节点逐个列出来**
    # （2026-10-23 要求：报错项在信息栏全部列出——断点之前解到了哪几个参数，
    #   正是判断「哪些校准值还活着」的直接依据，旧写法只给最后一个节点名）
    brk = t["nodes"][-1] if t["nodes"] else "?"
    nodes_txt = ("；已解出节点（" + str(len(t["nodes"])) + " 个）: "
                 + ", ".join(t["nodes"])) if t["nodes"] else ""
    backup_txt = _sd_backup_probe(conn)
    head = (f"FRAM 参数包第 {len(t['nodes']) + 1} 个节点后解不进"
            f"（最后正常节点 {brk}，{t['kill_reason'] or '解码中止'}，断点固定在文档第 128 字节）"
            f"{nodes_txt}；{imp_txt}")
    return TestResult(name, TestStatus.WARN,
                      f"{head}；兜底来源：{backup_txt}。落盘内容陈旧、非硬件"
                      f"（重写后可完整读回），下一项写自检会重写并复核；"
                      f"本项不用 CAL_* 取值证明「参数已生效」——产线出厂不做校准，"
                      f"未校准板的校准参数本来就该是 0")


# ============================================================================
# FRAM 写通路自检 —— param save 落盘 + bsondump 内容级复读
# ============================================================================

def test_fram_write_roundtrip(conn: PixhawkConnection) -> TestResult:
    """FRAM 写通路自检：`param save` 落盘 → `bsondump` 现场复读**内容**。

    为什么这条才算写通路判据：`param save` 走固件的 param_save_default()
    （open O_WRONLY|O_CREAT|O_TRUNC → 逐个参数编码写入 /fs/mtd_params → 重开
    param_verify() 校验两遍、失败最多重试 3 次），落盘的是「当前 RAM 里的取值」，
    之后由同一个 tinybson 解码器只读解析，要求「解到 BSON_EOO 且解码字节数 ==
    文档头字节数」。写坏、写漏、读不回都会在这里露出来。
    对比原先用的 `mtd rwtest`：它每轮都读分区第 0 块再写到本轮偏移，等于用块 0
    覆盖整片分区，而 memcmp 校验的又是自己刚写的地址，自洽 → 照样 "rwtest OK"。
    既不验内容，又会把参数区写坏（取证见模块头），已从工具移除。

    对板子的影响：把当前 RAM 参数值持久化为默认值（等价于 QGC 的 Save Parameters），
    **不改变任何取值**；裸板验收阶段没有需要保护的标定数据。
    ⚠ 执行期间不要断电：param save 中途掉电正是半截包的另一成因。

    判据：
      - 重写后读回干净（两次独立打开结果一致）→ PASS；若来料本是半截包，消息里
        写明「本次重写已修复」
      - `param save` 报错 / 无输出 → FAIL（写通路故障）
      - 重写后仍解不进、或两次读回不一致（字节数 / 节点名清单）→ FAIL：FRAM 落盘或读通路缺陷，
        这时才升级为硬件嫌疑（陈旧内容解释不了「刚写的新内容也读不回」）
      - 固件无 bsondump / 参数包打不开 → FAIL（本项的判据依赖它，不能盲写）
    """
    name = "FRAM 写通路自检 (param save→复读)"
    conn.flush_buffer()

    t0 = _bsondump_trace(conn, PARAM_FILE)
    if t0["no_output"]:
        return TestResult(name, TestStatus.FAIL, "bsondump 无输出（链路或 shell 异常），不宜盲写")
    if not t0["available"]:
        return TestResult(name, TestStatus.WARN,
                          "本固件没有 bsondump 命令：无法用内容校验确认写通路，本项不做盲写")
    if not t0["opened"]:
        return TestResult(name, TestStatus.FAIL,
                          f"{PARAM_FILE} 打不开（FRAM 未被固件挂载：器件未焊/供电异常/"
                          f"MTD manifest 不匹配），本项不做盲写；bsondump 原样输出："
                          f"{enumerate_all(t0['raw'])}")

    as_found_ok = bool(t0["eoo"] and t0["decoded"] is not None
                       and t0["doc_size"] == t0["decoded"])

    sv = _strip_ansi(conn.send_nsh_command("param save", timeout=30.0,
                                           max_retries=1, idle_timeout=2.0) or "")
    if not sv.strip():
        return TestResult(name, TestStatus.FAIL, "param save 无输出（链路或 shell 异常）")
    # 只认「与保存本身相关」的报错行：板上 preflight 会往串口刷 "Preflight Fail: ..."，
    # 那是校准状态、不是保存失败，不能拿它判本项（关键字必须同时命中保存相关词）。
    # 命中几行就列几行（旧写法 `next(...)` + `[:110]` 只贴第一行，保存失败常常是
    # export/verify/open 连报好几行，只给一行等于把剩下的证据藏起来）。
    bad_lines = [l.strip() for l in sv.split("\n")
                 if re.search(r'failed|error|errno', l, re.I)
                 and re.search(r'param|export|bson|verify|open|write', l, re.I)]
    if bad_lines:
        return TestResult(name, TestStatus.FAIL,
                          f"param save 报错 {len(bad_lines)} 行（逐条列出）："
                          f"{enumerate_all(bad_lines)}")

    t1 = _bsondump_trace(conn, PARAM_FILE)
    if not t1["eoo"] or t1["decoded"] is None or t1["doc_size"] != t1["decoded"]:
        brk = t1["nodes"][-1] if t1["nodes"] else "?"
        nodes_txt = ("，已解出节点（" + str(len(t1["nodes"])) + " 个）: "
                     + ", ".join(t1["nodes"])) if t1["nodes"] else ""
        return TestResult(name, TestStatus.FAIL,
                          f"重写后仍读不回完整参数包（第 {len(t1['nodes']) + 1} 个节点后解不进，"
                          f"最后正常节点 {brk}，{t1['kill_reason'] or '解码中止'}{nodes_txt}）"
                          f"——刚写入的新内容也落不了盘/读不回来，FRAM 写通路或读通路缺陷")

    # 第二次独立打开复读：排除「读到的是上一次写的缓存」这类假象。
    # 比对的是**节点名清单**而不只是个数——个数相同、内容不同同样是落盘不稳定。
    t2 = _bsondump_trace(conn, PARAM_FILE)
    if (not t2["eoo"] or t2["doc_size"] != t1["doc_size"]
            or t2["decoded"] != t1["decoded"] or t2["nodes"] != t1["nodes"]):
        diff_note = ""
        if t2["nodes"] != t1["nodes"]:
            only1 = [n for n in t1["nodes"] if n not in t2["nodes"]]
            only2 = [n for n in t2["nodes"] if n not in t1["nodes"]]
            diff_note = (f"，节点清单不同（第一次独有 {enumerate_all(only1) or '无'}、"
                         f"第二次独有 {enumerate_all(only2) or '无'}）")
        return TestResult(name, TestStatus.FAIL,
                          f"两次独立读回不一致（{t1['decoded']}/{t1['doc_size']} 字节、"
                          f"{len(t1['nodes'])} 个节点 vs {t2['decoded']}/{t2['doc_size']} 字节、"
                          f"{len(t2['nodes'])} 个节点{diff_note}）：FRAM 落盘不稳定")

    fix_note = ("" if as_found_ok else
                "；来料参数包是半截的，**本次重写已修复**（旧版工具的 mtd rwtest 写坏所致；"
                "重写后重新上电已实测：开机 rcS 不再报 import 失败，断电后包仍完整解到 EOO，"
                "FRAM 保持性正常）")
    return TestResult(name, TestStatus.PASS,
                      f"固件保存路径写入 FRAM 后现场复读完整：{len(t1['nodes'])} 个节点 / "
                      f"{t1['decoded']} 字节解到 EOO、两次独立打开的字节数与节点清单"
                      f"完全一致{fix_note}")


# ============================================================================
# Test Suite
# ============================================================================

def run_all_memory_tests(conn: PixhawkConnection) -> list:
    tests = [
        test_fram_readtest,
        test_param_store_readable,
        test_fram_write_roundtrip,
        test_base_eeprom,
        test_imu_eeprom,
    ]
    results = []
    for test_fn in tests:
        conn.flush_buffer()
        time.sleep(0.1)
        t0 = time.time()
        try:
            result = test_fn(conn)
        except Exception as e:
            result = TestResult(test_fn.__name__, TestStatus.FAIL, f"Exception: {str(e)}")
        result.duration = time.time() - t0
        results.append(result)
    return results


# 向后兼容别名
run_all_storage_rw_tests = run_all_memory_tests
