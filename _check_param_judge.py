"""离线断言：新增的「参数区可读性」项 + 启动日志白名单（参数族）判定逻辑。

全部用**板上真实输出**构造（`_paramexport_evidence.txt`、`_param_import_fail.txt`），
不连板子。跑法：C:/Python314/python.exe -X utf8 _check_param_judge.py

要守住的底线（用户要求：检测依据可靠，不要用虚假/缓存/不可靠数据影响硬件好坏判断）：
  1. 半截参数包不能判成硬件 FAIL（已证明是同一编码器/解码器读不了的旧字节）；
  2. 但也不能把「FRAM 设备节点没建起来」「根本没参数生效」这类真问题放过；
  3. 判据每次现场读，不吃缓存；
  4. 2026-10-22 追加：`mtd rwtest` 已从检测项里移除（它每轮都读块 0 再写到本轮偏移，
     等于用块 0 覆盖整片分区，却因 memcmp 自洽而报 "rwtest OK"——既是假判据又是破坏源，
     取证 `_rwtest_destructive.txt`）。本脚本用源码文本断言它不许再出现在被测指令里。
"""
import pathlib
import re
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(errors="replace")

import memory_tests as mt
from hardware_tests import test_dmesg_check
from test_framework import TestStatus

# ---- 板上真实文本（2026-10-22，_paramexport_evidence.txt） ------------------
FRAM_TRUNCATED = (
    "[bsondump] reading from /fs/mtd_params\r\n"
    "BSON document size 434\r\n"
    "BSON_INT32:  CAL_BARO0_ID = 6780433\r\n"
    "BSON_INT32:  CAL_BARO0_PRIO = 75\r\n"
    "BSON_INT32:  CAL_BARO1_ID = 6780705\r\n"
    "BSON_DOUBLE: CAL_BARO1_OFF = 1.187500\r\n"
    "BSON_INT32:  CAL_BARO1_PRIO = 50\r\n"
    "BSON_INT32:  CAL_GYRO0_ID = 2752522\r\n"
    "BSON_INT32:  CAL_GY = 1094914048\r\n"
    "ERROR [tinybson] killed: unsupported node type\r\n"
    "ERROR [bsondump] failed (-1)\r\n"
)

CLEAN_20_NODES = (
    "[bsondump] reading from /fs/mtd_params\r\n"
    "BSON document size 434\r\n"
    "BSON_INT32:  CAL_BARO0_ID = 6780433\r\n"
    "BSON_INT32:  CAL_BARO0_PRIO = 75\r\n"
    "BSON_INT32:  CAL_BARO1_ID = 6780705\r\n"
    "BSON_DOUBLE: CAL_BARO1_OFF = 1.187500\r\n"
    "BSON_INT32:  CAL_BARO1_PRIO = 50\r\n"
    "BSON_INT32:  CAL_GYRO0_ID = 2752522\r\n"
    "BSON_INT32:  CAL_GYRO0_PRIO = 50\r\n"
    "BSON_DOUBLE: CAL_GYRO0_XOFF = 0.012106\r\n"
    "BSON_DOUBLE: CAL_GYRO0_YOFF = 0.000394\r\n"
    "BSON_DOUBLE: CAL_GYRO0_ZOFF = 0.012977\r\n"
    "BSON_INT32:  CAL_GYRO1_ID = 6684698\r\n"
    "BSON_INT32:  CAL_GYRO1_PRIO = 50\r\n"
    "BSON_DOUBLE: CAL_GYRO1_XOFF = -0.002268\r\n"
    "BSON_DOUBLE: CAL_GYRO1_YOFF = -0.000004\r\n"
    "BSON_DOUBLE: CAL_GYRO1_ZOFF = 0.000668\r\n"
    "BSON_INT32:  CAL_GYRO2_ID = 2490386\r\n"
    "BSON_INT32:  CAL_GYRO2_PRIO = 50\r\n"
    "BSON_DOUBLE: CAL_GYRO2_XOFF = 0.024463\r\n"
    "BSON_DOUBLE: CAL_GYRO2_YOFF = 0.019190\r\n"
    "BSON_DOUBLE: CAL_GYRO2_ZOFF = 0.001428\r\n"
    "BSON_EOO\r\n"
    "BSON decoded 434 bytes (double:10, string:0, bin:0, bool:0, int32:10, int64:0)\r\n"
)

# SD 备份包（兜底来源）的两种板上形态：在位且完整 / 卡上没这个文件
BACKUP_OK = CLEAN_20_NODES.replace("/fs/mtd_params",
                                   "/fs/microsd/parameters_backup.bson")
BACKUP_MISSING = ("ERROR [bsondump] open '/fs/microsd/parameters_backup.bson'"
                  " failed (2)\r\n")

BOOT_TAIL = (
    "WARN  [mavlink] no broadcasting address found\r\n"
    "WARN  [mavlink] mode: Normal, data rate: 2500 B/s on udp rcv\r\n"
    "INFO  [ist8310] init good\r\n"
)
PARAM_ERR_FAMILY = (
    "ERROR [tinybson] killed: unsupported node type\r\n"
    "ERROR [parameters] param import failed (-1) attempt 1\r\n"
    "ERROR [parameters] param import failed (-1) attempt 3\r\n"
    "ERROR [param] importing from '/fs/mtd_params' failed (-1)\r\n"
    "ERROR [init] param import failed\r\n"
    "ERROR [bsondump] failed (-1)\r\n"
)


class FakeConn:
    """按命令前缀返回预设输出；同时记录调用次数，用来证明「每次都现场读」。

    table 的值可以是字符串（每次都返回同一段），也可以是列表（按调用次数依次返回，
    用尽后重复最后一项）——写通路自检连读三次，需要能分别构造三种读回结果。
    """

    def __init__(self, table, param_line="x + CAL_GYRO0_ID [123,1912] : 2752522",
                 dmesg=""):
        self.table = table
        self.param_line = param_line
        self._dmesg = dmesg
        self.calls = []
        self.flushes = 0
        self._n = {}

    def flush_buffer(self):
        self.flushes += 1

    def get_dmesg(self, timeout=8.0):
        return self._dmesg

    def send_nsh_command(self, cmd, timeout=10.0, max_retries=2, idle_timeout=None, **kw):
        self.calls.append(cmd)
        if cmd.startswith("param show"):
            return self.param_line
        for key in self.table:
            if cmd.startswith(key):
                val = self.table[key]
                if isinstance(val, list):
                    i = self._n.get(key, 0)
                    self._n[key] = i + 1
                    return val[min(i, len(val) - 1)]
                return val
        return ""


def check(name, cond, extra=""):
    print(f"  [{'OK ' if cond else 'BAD'}] {name}")
    if not cond:
        if extra:
            print(f"      {extra}")
        raise SystemExit(1)


print("\n== 1. 解析器本身：吃板上真实半截文本 ==")
c = FakeConn({"bsondump /fs/mtd_params": FRAM_TRUNCATED})
t = mt._bsondump_trace(c, mt.PARAM_FILE)
check("文档头 434 解出", t["doc_size"] == 434)
check("解到 7 个节点", len(t["nodes"]) == 7)
check("断点节点是 CAL_GY", t["nodes"][-1] == "CAL_GY")
check("没解到 EOO", t["eoo"] is False)
check("kill 原因抓到", t["kill_reason"] == "unsupported node type")

print("\n== 2. 干净包 → PASS ==")
c = FakeConn({"bsondump /fs/mtd_params": CLEAN_20_NODES})
r = mt.test_param_store_readable(c)
check("PASS", r.status == TestStatus.PASS)
check("消息给出节点数与字节数", "20 个节点" in r.message and "434 字节" in r.message)
check("PASS 时不再多跑 param show（省时间）",
      not any(x.startswith("param show") for x in c.calls))
check("PASS 时也不探测 SD 备份包（只有半截包才需要取证兜底来源）",
      not any("parameters_backup" in x for x in c.calls), c.calls)
print(f"      -> {r.message}")

print("\n== 3. 半截包 → WARN，兜底来源用「备份包在不在位」取证（不再用 CAL_* 取值） ==")
c = FakeConn({"bsondump /fs/mtd_params": FRAM_TRUNCATED,
              "bsondump /fs/microsd/parameters_backup.bson": BACKUP_OK})
r = mt.test_param_store_readable(c)
check("WARN", r.status == TestStatus.WARN)
check("点名断在第 8 个节点", "第 8 个节点" in r.message)
check("点名最后正常节点", "CAL_GY" in r.message)
check("兜底来源如实给出：备份在位且能完整解析",
      "parameters_backup.bson 在位" in r.message and "可完整解到 EOO" in r.message,
      r.message[:160])
check("不再下发 param show 读校准参数取值",
      not any(x.startswith("param show") for x in c.calls), c.calls)
check("文案写明不用 CAL_* 证明参数已生效", "不用 CAL_*" in r.message, r.message[:160])
check("标注非硬件", "非硬件" in r.message)
print(f"      -> {r.message}")

print("\n== 3b. 参数区可读性：交叉印证「本次开机」到底 import 成没成功 ==")
# 半截包 + 启动段仍在缓冲区 → 文案必须点明「本次开机 rcS 报过 import 失败」；
# 完整包 + 启动段无 import 打印 → 才能说「本次开机未见失败」。
c2 = FakeConn({"bsondump /fs/mtd_params": FRAM_TRUNCATED},
              dmesg=BOOT_TAIL + PARAM_ERR_FAMILY)
r2 = mt.test_param_store_readable(c2)
check("半截包且启动段在 → 点名本次开机 import 失败过",
      r2.status == TestStatus.WARN and "本次开机 rcS 报过 param import 失败" in r2.message,
      r2.message[:120])
c3 = FakeConn({"bsondump /fs/mtd_params": CLEAN_20_NODES}, dmesg=BOOT_TAIL)
r3 = mt.test_param_store_readable(c3)
check("完整包且启动段在、无 import 打印 → PASS 并确认本次开机没失败",
      r3.status == TestStatus.PASS and "本次开机未见 rcS 的 param import 失败" in r3.message,
      r3.message[:120])
c4 = FakeConn({"bsondump /fs/mtd_params": CLEAN_20_NODES},
              dmesg="ERROR [uavcan:1:UAVCAN] NodeInfoRetriever GetNodeInfo call\r\n" * 6)
r4 = mt.test_param_store_readable(c4)
check("启动段被冲掉 → 不谎称「没失败」，如实写未知",
      r4.status == TestStatus.PASS and "状态未知" in r4.message, r4.message[:120])

print("\n== 4. 半截包 + 卡上没有备份 → 如实说没有兜底、只能跑固件默认参数 ==")
c = FakeConn({"bsondump /fs/mtd_params": FRAM_TRUNCATED,
              "bsondump /fs/microsd/parameters_backup.bson": BACKUP_MISSING})
r = mt.test_param_store_readable(c)
check("WARN", r.status == TestStatus.WARN)
check("写明没有兜底来源、会跑固件默认参数",
      "打不开" in r.message and "固件默认参数" in r.message, r.message[:200])
check("不许出现「已从备份恢复生效」", "恢复生效" not in r.message)
check("不再写「本板尚未校准」这类拿 CAL_* 说话的话", "尚未校准" not in r.message)
print(f"      -> {r.message}")

print("\n== 5. 备份包探测无输出（链路异常）→ 如实写未知，不猜 ==")
c = FakeConn({"bsondump /fs/mtd_params": FRAM_TRUNCATED})
r = mt.test_param_store_readable(c)
check("仍 WARN 不 FAIL", r.status == TestStatus.WARN)
check("写明兜底来源未知", "兜底来源未知" in r.message, r.message[:200])

print("\n== 5b. 备份包本身也解不完整 → 文案如实标注，不当成可靠兜底 ==")
c = FakeConn({"bsondump /fs/mtd_params": FRAM_TRUNCATED,
              "bsondump /fs/microsd/parameters_backup.bson":
                  FRAM_TRUNCATED.replace("/fs/mtd_params",
                                         "/fs/microsd/parameters_backup.bson")})
r = mt.test_param_store_readable(c)
check("标注备份自身也不完整", "本身也解不完整" in r.message, r.message[:200])

print("\n== 6. 真硬件签名必须留下 ==")
c = FakeConn({"bsondump /fs/mtd_params":
              "ERROR [bsondump] open '/fs/mtd_params' failed (2)\r\n"})
r = mt.test_param_store_readable(c)
check("设备节点不在 → FAIL", r.status == TestStatus.FAIL)
check("FAIL 文案讲清是 FRAM 没挂上", "FRAM 未被固件挂载" in r.message)

c = FakeConn({"bsondump /fs/mtd_params": ""})
check("无输出 → FAIL（链路/shell 异常）",
      mt.test_param_store_readable(c).status == TestStatus.FAIL)

c = FakeConn({"bsondump /fs/mtd_params": "nsh: bsondump: command not found\r\n"})
r = mt.test_param_store_readable(c)
check("固件无 bsondump → WARN 无法判定（不冒充通过）",
      r.status == TestStatus.WARN and "无法判定" in r.message)

c = FakeConn({"bsondump /fs/mtd_params": CLEAN_20_NODES.replace(
    "BSON decoded 434 bytes", "BSON decoded 400 bytes")})
r = mt.test_param_store_readable(c)
check("EOO 但字节数不符 → WARN 截断嫌疑",
      r.status == TestStatus.WARN and "截断" in r.message)

print("\n== 7. 每次都现场读，不吃缓存 ==")
c = FakeConn({"bsondump /fs/mtd_params": FRAM_TRUNCATED})
mt.test_param_store_readable(c)
mt.test_param_store_readable(c)
# R9 起半截包这一支会多探一次 SD 备份包（只读取证兜底来源，不再读 CAL_* 取值），
# 所以按命令分别计数——两条都必须「每次调用各一条」才算没吃缓存。
check("两次调用各现读一次 FRAM 参数包",
      sum(1 for x in c.calls if x == "bsondump /fs/mtd_params") == 2, c.calls)
check("两次调用各现探一次 SD 兜底包（兜底来源不许被缓存）",
      sum(1 for x in c.calls if "parameters_backup" in x) == 2, c.calls)
check("两次都 flush 缓冲区", c.flushes == 2)

print("\n== 8. 启动日志白名单：整族放行 / 近邻仍 FAIL ==")
r = test_dmesg_check(FakeConn({}, dmesg=BOOT_TAIL + PARAM_ERR_FAMILY))
check("参数族 6 条 ERROR 不再误杀好板", r.status == TestStatus.PASS)
check("但原文仍出现在消息里", "param import failed" in r.message or
      "unsupported node type" in r.message)
check("标注非硬件并指向参数区检测项", "非硬件" in r.message and "参数区" in r.message)
print(f"      -> {r.message}")

for must_fail in (
    "ERROR [PX4_MTD] failed to initialize mtd driver\r\n",
    "ERROR [PX4_MTD] mtd failure: -5 bus 2 address 0 class 1\r\n",
    "ERROR [param] open '/fs/mtd_params' failed (2)\r\n",
    "ERROR [bsondump] open '/fs/mtd_caldata' failed (2)\r\n",
    "ERROR [px4io] IO Firmware failed to boot\r\n",
):
    r = test_dmesg_check(FakeConn({}, dmesg=BOOT_TAIL + must_fail))
    check(f"仍然 FAIL：{must_fail.strip()[:46]}", r.status == TestStatus.FAIL)

# 缓冲区被冲掉（无指纹）时也要放行 + 保持可见 → 仍是「无法判定」的 WARN
r = test_dmesg_check(FakeConn({}, dmesg=(
    "INFO [dataman] Unknown restart, data manager file './dataman' size is 11798144 bytes\r\n"
    * 4) + PARAM_ERR_FAMILY))
check("无指纹 + 参数族 → WARN 而不是 FAIL", r.status == TestStatus.WARN)
check("WARN 里各族原文全列出（条数+每条原文+非硬件标注）",
      "4 条" in r.message and "2 条" in r.message
      and all(e.strip() in r.message for e in PARAM_ERR_FAMILY.splitlines() if e.strip())
      and "非硬件" in r.message)

# 8b) 2026-10-23：这族 ERROR 有**两个来源**，界面必须说清，否则操作员看到
#     `[bsondump] failed (-1)` 就以为「没修好」（实际可能只是本工具的只读探针
#     在解析半截包时自己打的那两条；完整包被探针解析时一条都不打——
#     取证 _bson_still_evidence.txt）。只有 rcS 的 import 打印能证明本次启动失败。
r = test_dmesg_check(FakeConn({}, dmesg=BOOT_TAIL + PARAM_ERR_FAMILY))
check("按来源分成两类标注", "开机导入失败" in r.message and "解码中止" in r.message)
check("探针共用类注明两个来源",
      "本工具只读探针" in r.message or "只读探针" in r.message)
check("两类都指向权威判定项", r.message.count("判定以参数区可读性项为准") == 2)
check("rcS 专有类的 4 条原文都在",
      all(x in r.message for x in ("attempt 1", "attempt 3",
                                   "importing from '/fs/mtd_params' failed",
                                   "[init] param import failed")))

# 8c) boot_param_import_failed：True / False / None 三档，缓冲区被冲掉时不许谎报「没失败」
from hardware_tests import boot_param_import_failed

check("启动段在、且有 import 打印 → True",
      boot_param_import_failed(FakeConn({}, dmesg=BOOT_TAIL + PARAM_ERR_FAMILY)) is True)
check("启动段在、且无 import 打印 → False",
      boot_param_import_failed(FakeConn({}, dmesg=BOOT_TAIL)) is False)
check("启动段已被冲掉（只剩运行期日志）→ None，不冒充「没失败」",
      boot_param_import_failed(FakeConn({}, dmesg="ERROR [uavcan] GetNodeInfo call\r\n" * 5)) is None)
check("缓冲空/读不到 → None",
      boot_param_import_failed(FakeConn({}, dmesg="")) is None)

print("\n== 9. 套件/注册完整性 ==")
try:
    import pixhawk_tester_gui as gui
    labels = [lab for lab, fn in gui.STORAGE_TESTS]
    reg = dict(gui.STORAGE_TESTS)
    check("GUI 存储器分组含参数区项", "参数区可读性 (bsondump)" in labels)
    check("GUI 存储器分组含写通路自检",
          "FRAM 写通路自检 (param save→复读)" in labels)
    check("GUI 注册的就是同一批函数",
          reg["参数区可读性 (bsondump)"] is mt.test_param_store_readable
          and reg["FRAM 写通路自检 (param save→复读)"] is mt.test_fram_write_roundtrip
          and reg["FRAM (FMU) 读通路"] is mt.test_fram_readtest)
    check("顺序：读通路 → 参数区可读性 → 写通路自检（先记录来料，再重写复核）",
          labels.index("FRAM (FMU) 读通路") + 1 == labels.index("参数区可读性 (bsondump)")
          and labels.index("参数区可读性 (bsondump)") + 1 == labels.index("FRAM 写通路自检 (param save→复读)"))
    check("GUI 里已经没有 rwtest 项名",
          not any("rwtest" in l.lower() or "读写" in l for l in labels))
except Exception as e:                                  # tkinter 不可用时不当成判据失败
    print(f"  [SKIP] GUI 注册检查（导入失败：{type(e).__name__}: {e}）")

# 防回归：存储器各项实际下发的指令清单里不许再出现 `mtd rwtest`。
# 这里用「跑一遍、记录真实指令」而不是扫源码——注释与文档里必须提到 rwtest 讲清成因，
# 扫源码会把那些正当说明一起误伤，反而逼人把证据文字删掉。
for p in ("memory_tests.py", "hardware_tests.py"):
    src = pathlib.Path(p).read_text(encoding="utf-8")
    check(f"{p} 导入正常且含 rwtest 成因说明",
          "mtd_rwtest" in src or "mtd rwtest" in src)

READ_OK = ("reading /fs/mtd_params expecting 32768\r\nreadtest OK\r\n")
EEP1_OK = ("reading /fs/mtd_mft_ver expecting 7936\r\n"
           "reading /fs/mtd_net expecting 256\r\n"
           "readtest OK\r\n")
EEP2_OK = ("reading /fs/mtd_caldata expecting 7680\r\n"
           "reading /fs/mtd_mft_rev expecting 256\r\n"
           "reading /fs/mtd_id expecting 256\r\n"
           "readtest OK\r\n")
SAVE_OK = "param save\r\nnsh> "
SAVE_ERR = ("param save\r\n"
            "ERROR [parameters] parameter export to /fs/mtd_params failed\r\n")

# CLI 套件：真跑一遍 run_all_memory_tests，确认新项被调度且不被其它项掩盖
c = FakeConn({"mtd readtest -i 0": READ_OK, "mtd readtest -i 1": EEP1_OK,
              "mtd readtest -i 2": EEP2_OK, "param save": SAVE_OK,
              "bsondump /fs/mtd_params": CLEAN_20_NODES})
res = mt.run_all_memory_tests(c)
names = [r.name for r in res]
check("套件 5 项且含参数区可读性与写通路自检",
      len(res) == 5 and any("参数区" in n for n in names)
      and any("写通路" in n for n in names))
check("套件全绿（干净板不该有 FAIL）",
      all(r.status == TestStatus.PASS for r in res))
for r_ in res:
    print(f"      {r_.status.name:<5} {r_.name}: {r_.message[:70]}")

print("\n== 10. FRAM 读通路项：只读、且真的用 readtest ==")
c = FakeConn({"mtd readtest -i 0": READ_OK})
r = mt.test_fram_readtest(c)
check("PASS", r.status == TestStatus.PASS)
check("发的是 mtd readtest -i 0", c.calls == ["mtd readtest -i 0"])
check("消息写明本项不覆盖写通路、指向写自检", "写通路" in r.message)
print(f"      -> {r.message}")
c = FakeConn({"mtd readtest -i 0":
              "reading /fs/mtd_params expecting 32768\r\n"
              "ERROR: Failed to read partition - got 128/32768 bytes\r\n"})
r = mt.test_fram_readtest(c)
check("读不满全分区 → FAIL", r.status == TestStatus.FAIL and "不应答" in r.message)
c = FakeConn({"mtd readtest -i 0": "ERROR: invalid instance\r\n"})
check("实例不存在（器件没被识别）→ FAIL",
      mt.test_fram_readtest(c).status == TestStatus.FAIL)

print("\n== 11. FRAM 写通路自检：内容级复读 ==")
# 11.1 来料干净 → PASS，不带「已修复」
c = FakeConn({"param save": SAVE_OK,
              "bsondump /fs/mtd_params": [CLEAN_20_NODES, CLEAN_20_NODES, CLEAN_20_NODES]})
r = mt.test_fram_write_roundtrip(c)
check("干净来料 → PASS", r.status == TestStatus.PASS)
check("PASS 里给出节点数/字节数与两次独立打开", "20 个节点" in r.message and "434 字节" in r.message
      and "两次独立打开" in r.message)
check("不该出现「已修复」", "修复" not in r.message)
check("PASS 文案写明两次独立打开的字节数与节点清单一致",
      "节点清单" in r.message and "完全一致" in r.message, r.message[:200])
check("PASS 不再引用校准参数取值", "CAL_GYRO0_ID=" not in r.message
      and not any(x.startswith("param show") for x in c.calls), c.calls)
print(f"      -> {r.message}")

# 11.2 来料半截 → 重写后干净 → PASS 且如实标注是本次修复的
c = FakeConn({"param save": SAVE_OK,
              "bsondump /fs/mtd_params": [FRAM_TRUNCATED, CLEAN_20_NODES, CLEAN_20_NODES]})
r = mt.test_fram_write_roundtrip(c)
check("半截来料被修复 → PASS", r.status == TestStatus.PASS)
check("消息注明本次重写已修复", "本次重写已修复" in r.message)
check("并点名旧版 rwtest 成因", "rwtest" in r.message)
print(f"      -> {r.message}")

# 11.3 重写后仍读不回 → 这时才升级成硬件嫌疑
c = FakeConn({"param save": SAVE_OK,
              "bsondump /fs/mtd_params": [CLEAN_20_NODES] + [FRAM_TRUNCATED] * 2})
r = mt.test_fram_write_roundtrip(c)
check("重写后仍半截 → FAIL", r.status == TestStatus.FAIL)
check("FAIL 文案讲清「刚写的新内容也读不回」", "刚写入的新内容" in r.message)

# 11.3b 两次读回**字节数与节点个数都相同、但节点名字不同** → 也必须抓到
# （旧写法只比 len(nodes)，同长度不同内容会当成一致 → 虚假 PASS）
DIFFERENT_NODES = CLEAN_20_NODES.replace("CAL_BARO1_OFF", "CAL_BARO1_SCALE")
c = FakeConn({"param save": SAVE_OK,
              "bsondump /fs/mtd_params": [CLEAN_20_NODES, CLEAN_20_NODES,
                                          DIFFERENT_NODES]})
r = mt.test_fram_write_roundtrip(c)
check("节点清单不同 → FAIL（比的是名字，不是个数）",
      r.status == TestStatus.FAIL and "节点清单不同" in r.message, r.message[:200])
print(f"      -> {r.message}")

# 11.4 两次读回不一致 → FAIL（落盘不稳定）
c = FakeConn({"param save": SAVE_OK, "bsondump /fs/mtd_params":
              [CLEAN_20_NODES, CLEAN_20_NODES,
               CLEAN_20_NODES.replace("BSON decoded 434", "BSON decoded 400")]})
r = mt.test_fram_write_roundtrip(c)
check("两次独立读回不一致 → FAIL", r.status == TestStatus.FAIL and "不一致" in r.message)

# 11.5 param save 自身报错 → FAIL
c = FakeConn({"param save": SAVE_ERR,
              "bsondump /fs/mtd_params": [CLEAN_20_NODES] * 3})
r = mt.test_fram_write_roundtrip(c)
check("param save 报错 → FAIL", r.status == TestStatus.FAIL and "param save 报错" in r.message)
print(f"      -> {r.message}")

# 11.6 固件没有 bsondump → 不许盲写
c = FakeConn({"param save": SAVE_OK,
              "bsondump /fs/mtd_params": "nsh: bsondump: command not found\r\n"})
r = mt.test_fram_write_roundtrip(c)
check("无 bsondump → WARN", r.status == TestStatus.WARN)
check("WARN 时一条 param save 都没发（不盲写）",
      not any(x.startswith("param save") for x in c.calls))

# 11.7 参数包打不开 = 硬件相关 → FAIL
c = FakeConn({"param save": SAVE_OK, "bsondump /fs/mtd_params":
              "ERROR [bsondump] open '/fs/mtd_params' failed (2)\r\n"})
r = mt.test_fram_write_roundtrip(c)
check("节点打不开 → FAIL 且不做写入", r.status == TestStatus.FAIL
      and not any(x.startswith("param save") for x in c.calls))

# 11.8 preflight 噪声不能被判成保存失败
c = FakeConn({"param save": ("param save\r\n"
                             "WARN  [health_and_arming_checks] Preflight Fail: Accel 0 uncalibrated\r\n"),
              "bsondump /fs/mtd_params": [CLEAN_20_NODES] * 3})
r = mt.test_fram_write_roundtrip(c)
check("Preflight Fail 噪声不误判为写失败", r.status == TestStatus.PASS)

print("\n== 12. 判据不吃缓存（写自检每次都现场读） ==")
c = FakeConn({"param save": SAVE_OK,
              "bsondump /fs/mtd_params": [CLEAN_20_NODES] * 3})
mt.test_fram_write_roundtrip(c)
check("一次自检内 3 次独立 bsondump（来料 + 两遍复核）",
      sum(1 for x in c.calls if x.startswith("bsondump")) == 3)

print("\n== 13. 全局防回归：存储器各项真实下发的指令清单 ==")
c = FakeConn({"mtd readtest -i 0": READ_OK, "mtd readtest -i 1": EEP1_OK,
              "mtd readtest -i 2": EEP2_OK, "param save": SAVE_OK,
              "bsondump /fs/mtd_params": [CLEAN_20_NODES] * 3})
for fn in (mt.test_fram_readtest, mt.test_param_store_readable,
           mt.test_fram_write_roundtrip, mt.test_base_eeprom, mt.test_imu_eeprom):
    fn(c)
cmds = [x for x in c.calls if not x.startswith("param show") and not x.startswith("bsondump")]
check("指令清单里没有 mtd rwtest（破坏源不会被下发）",
      not any("rwtest" in x for x in c.calls), )
print("      实际下发:", cmds)
check("FRAM 读 = readtest -i 0，写 = param save，EEPROM 只读",
      cmds == ["mtd readtest -i 0", "param save", "mtd readtest -i 1", "mtd readtest -i 2"])

print("\n== 14. 源码纪律（判据 R9：出厂不校准，禁止拿校准参数取值当证据） ==")
# 这一节守的是「检测依据可靠」这条底线。产线**出厂不做校准**，未校准板上所有
# CAL_* 天生就是 0/未初始化，用它的取值既证明不了「参数落了盘」也证明不了「没落盘」，
# 属不可靠依据。R9 起参数区项只允许三类不依赖校准的证据：
#   ① bsondump 现场解出的内容与节点清单；
#   ② rcS 专有的开机签名（param import failed，见 hardware_tests.boot_param_import_failed）；
#   ③ SD 备份包在不在位、本身完不完整（只读探测）。
mem = pathlib.Path("memory_tests.py").read_text(encoding="utf-8")
check("探针常量 PROBE_PARAM 已从源码移除", "PROBE_PARAM" not in mem)
check("取值探针函数 _param_value 已从源码移除", "def _param_value" not in mem)
check("改用 SD 备份包只读取证兜底来源", "def _sd_backup_probe" in mem)
check("半截包文案自带「不用 CAL_*」声明", "不用 CAL_*" in mem)
check("写自检复核比对节点清单（不只是比个数）", 't2["nodes"] != t1["nodes"]' in mem)
check("模块头记录 R9 复核结论", "不使用校准参数取值" in mem)

# 行为纪律：整条存储器套件真实下发的指令里不许出现 `param show`。
# 这里用「跑一遍看指令清单」而不是扫源码——模块头必须保留旧写法讲清为什么废弃，
# 扫源码会把那段正当的取证说明一起误伤。
c = FakeConn({"mtd readtest -i 0": READ_OK, "mtd readtest -i 1": EEP1_OK,
              "mtd readtest -i 2": EEP2_OK, "param save": SAVE_OK,
              "bsondump /fs/mtd_params": [FRAM_TRUNCATED] + [CLEAN_20_NODES] * 3,
              "bsondump /fs/microsd/parameters_backup.bson": BACKUP_MISSING})
for fn in (mt.test_fram_readtest, mt.test_param_store_readable,
           mt.test_fram_write_roundtrip, mt.test_base_eeprom, mt.test_imu_eeprom):
    fn(c)
check("整条存储器套件零条 param show（不拿参数取值当证据）",
      not any(x.startswith("param show") for x in c.calls), c.calls)
print("      实际下发:", c.calls)

hw = pathlib.Path("hardware_tests.py").read_text(encoding="utf-8")
check("启动日志项写明「未校准」告警是 WARN 级、ERROR 级校准打印点不着",
      "accelerometerCheck.cpp" in hw and "magnetometerCheck.cpp" in hw
      and "CAL_PRIO_UNINITIALIZED" in hw)

st = pathlib.Path("sensor_tests.py").read_text(encoding="utf-8")
check("传感器合理性：超差前先强制现采复读（不吃同一快照）",
      "force=True" in st and "def _content_judge" in st)
check("传感器合理性：未复现不判器件", "未复现不判器件" in st)
check("陀螺信息栏给出 ‖ω‖ 与每轴判据的对照", "‖ω‖" in st)
check("刷新率下限标注与校准无关的固件出处", "imu_gyro_parameters.c" in st)

print("\nALL CHECKS PASSED")
