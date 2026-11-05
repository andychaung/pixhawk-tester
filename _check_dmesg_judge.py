"""离线断言：dmesg 判定逻辑对 tinybson 这类「非硬件 ERROR」的处理。

用真实日志文本构造（含用户报告的 `ERROR [tinybson] killed: unsupported node type`），
不连板子。跑法：C:/Python314/python.exe _check_dmesg_judge.py
"""
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(errors="replace")

from hardware_tests import test_dmesg_check
from test_framework import TestStatus

BOOT_TAIL = (
    "INFO  [mavlink] partner IP: 10.41.10.1\r\n"
    "WARN  [mavlink] mode: Normal, data rate: 2500 B/s on udp rcv\r\n"
    "WARN  [mavlink] no broadcasting address found\r\n"
    "INFO  [px4io] IO Firmware version 11\r\n"
)


class FakeConn:
    def __init__(self, text):
        self._text = text

    def get_dmesg(self, timeout=8.0):
        return self._text


def check(name, cond, extra=""):
    print(f"  [{'OK ' if cond else 'BAD'}] {name}")
    if not cond:
        if extra:
            print(f"      {extra}")
        raise SystemExit(1)


# 1) 合格板 + 1 条 tinybson ERROR → 必须 PASS（白名单前这里是 FAIL 好板）
t = BOOT_TAIL + "ERROR [tinybson] killed: unsupported node type\r\n"
r = test_dmesg_check(FakeConn(t))
check("tinybson 单独出现不判 FAIL", r.status == TestStatus.PASS)
check("PASS 消息里仍能看到该条原文", "unsupported node type" in r.message)
check("标注为非硬件", "非硬件" in r.message)
print(f"      -> {r.message}")

# 2) 真硬件报错 → 仍然 FAIL，白名单不能把它一起放过
t = BOOT_TAIL + "ERROR [px4io] IO Firmware failed to boot\r\n"
r = test_dmesg_check(FakeConn(t))
check("非白名单 ERROR 判 FAIL", r.status == TestStatus.FAIL)
print(f"      -> {r.message}")

# 3) 启动段被冲掉 + tinybson → WARN（无法判定），并且提示仍可见
t = ("ated\r\nWARN  [health_and_arming_checks] Preflight Fail: Accel 1 uncalibrated\r\n"
     * 8) + "ERROR [tinybson] killed: unsupported node type\r\n"
r = test_dmesg_check(FakeConn(t))
check("无启动指纹判 WARN", r.status == TestStatus.WARN)
check("WARN 里带 tinybson 提示", "unsupported node type" in r.message)
print(f"      -> {r.message[:120]}")

# 4) 缓冲区读不到 → FAIL
r = test_dmesg_check(FakeConn(""))
check("空日志判 FAIL", r.status == TestStatus.FAIL)

# 5) 干净合格板 → PASS 且不带多余提示
r = test_dmesg_check(FakeConn(BOOT_TAIL))
check("无 ERROR 时 PASS 且不显示非硬件提示",
      r.status == TestStatus.PASS and "非硬件" not in r.message)
print(f"      -> {r.message}")

# 6) 2026-10-23 产线要求：判 FAIL 时**每一条**白名单外报错都要出现在信息栏，
#    不接受旧写法「N 条报错 + 第一条截断」（第 2..N 条往往指向另一个故障）。
errs = [f"ERROR [i2c] probe failed for dev{k} addr 0x{0x10 + k:02x}" for k in range(12)]
t = BOOT_TAIL + "".join(e + "\r\n" for e in errs)
r = test_dmesg_check(FakeConn(t))
check("多条报错仍判 FAIL", r.status == TestStatus.FAIL)
check("12 条白名单外报错逐条全列出", all(e in r.message for e in errs),
      f"缺: {[e for e in errs if e not in r.message]}")
check("条数如实报 12", "12 条" in r.message)
check("不做字符截断（消息长度够容纳全文）", len(r.message) > sum(len(e) for e in errs))

# 7) 白名单内的多条不同签名也要全列出，不能只给第一条
softs = ["ERROR [tinybson] killed: unsupported node type",
         "ERROR [datalog] failed to open temp file: file exists",
         "ERROR [mavlink] partner IP timeout"]
t = BOOT_TAIL + "".join(e + "\r\n" for e in softs)
r = test_dmesg_check(FakeConn(t))
check("软性报错全部保留", all(e in r.message for e in softs),
      f"缺: {[e for e in softs if e not in r.message]}")
check("白名单族各自分组计数，不同签名不混为一条",
      "1 条" in r.message and r.message.count("条") >= 2, r.message[:200])

# 8) 重复行：合并计数，但原文一条不丢
t = BOOT_TAIL + "ERROR [px4io] IO Firmware failed to boot\r\n" * 3
r = test_dmesg_check(FakeConn(t))
check("重复报错合并为 x3", "IO Firmware failed to boot x3" in r.message, r.message)

# 9) 2026-10-23 产线板实测：RC_CRSF_PRT_CFG 把 RC 指到 /dev/ttyS5，而 V6X 的
#    ttyS5 归 px4io 独占 → 驱动没打开串口就返回 -1，ModuleBase 补打一条 ERROR。
#    这是参数/板级复用冲突，不是收发器焊接问题，必须不判 FAIL 但仍显示原文。
CRSF = "ERROR [crsf_rc] Task start failed (-1)"
t = BOOT_TAIL + CRSF + "\r\n"
r = test_dmesg_check(FakeConn(t))
check("crsf_rc Task start failed 不判 FAIL", r.status == TestStatus.PASS, r.message)
check("原文仍逐字显示（不静默吞掉）", CRSF in r.message, r.message)
check("标注非硬件 + 明说 RC 功能未验证",
      "非硬件" in r.message and "RC 功能未验证" in r.message, r.message)
print(f"      -> {r.message}")

# 10) 同一冲突会落到四个 RC 串口驱动中的任意一个，四个都按非硬件放行
t = BOOT_TAIL + "".join(
    f"ERROR [{d}] Task start failed (-1)\r\n" for d in
    ("crsf_rc", "dsm_rc", "ghst_rc", "sbus_rc"))
r = test_dmesg_check(FakeConn(t))
check("crsf/dsm/ghst/sbus 四种驱动全部放行", r.status == TestStatus.PASS, r.message)
check("四条原文都在（逐条不丢）",
      all(f"[{d}] Task start failed (-1)" in r.message for d in
          ("crsf_rc", "dsm_rc", "ghst_rc", "sbus_rc")), r.message)

# 11) 白名单只放行「Task start failed (-1)」这一句；同一驱动真的打开发送失败
#     （端口被占用、器件不应答等）仍必须判 FAIL，不能被整族放行带过去
HARD = "ERROR [crsf_rc] open /dev/ttyS5 failed: -16"
t = BOOT_TAIL + HARD + "\r\n"
r = test_dmesg_check(FakeConn(t))
check("RC 驱动的其它 ERROR（串口打开失败）仍判 FAIL",
      r.status == TestStatus.FAIL, r.message)

print("\n全部断言通过")
