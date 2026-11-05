"""离线断言：以太网 PHY 项在「本轮有没有勾选 ping」两种配置下的结论。

不连板子，用 ifconfig 原文构造。跑法：C:/Python314/python.exe _check_phy_judge.py
"""
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(errors="replace")

from hardware_tests import test_ethernet_phy
from test_framework import TestStatus

IFC_DOWN = ("eth0    Link encap:Ethernet  HWaddr 9e:3a:1b:ac:2f:e8  \r\n"
            "          inet addr:10.41.10.2  Bcast:10.41.10.255  Mask:255.255.255.0\r\n"
            "          UP RUNNING\r\n")
IFC_NO_LINK = ("eth0    Link encap:Ethernet  HWaddr 9e:3a:1b:ac:2f:e8  \r\n"
               "          inet addr:0.0.0.0  Bcast:0.0.0.0  Mask:0.0.0.0\r\n"
               "          DOWN\r\n")
IFC_BAD_MAC = "eth0    Link encap:Ethernet  HWaddr 00:00:00:00:00:00  \r\n          DOWN\r\n"
IFC_MISSING = "nsh: ifconfig: cannot find 'eth0'\r\n"


class FakeConn:
    def __init__(self, text):
        self._text = text

    def send_nsh_command(self, cmd, **kw):
        return self._text

    def get_dmesg(self, timeout=8.0):
        return "INFO [lan8742] eth0 phy ready\r\n" * 5


def check(name, cond, msg=""):
    print(f"  [{'OK ' if cond else 'BAD'}] {name}" + (f" | {msg}" if msg else ""))
    if not cond:
        raise SystemExit(1)


# 1) 链路 UP：无论勾没勾 ping 都 PASS
for sel in (False, True):
    r = test_ethernet_phy(FakeConn(IFC_DOWN), ping_selected=sel)
    check(f"链路 UP、ping_selected={sel} → PASS", r.status == TestStatus.PASS, r.message)

# 2) 链路 DOWN + 未勾 ping（产线默认裸板）→ 不得再给 WARN
r = test_ethernet_phy(FakeConn(IFC_NO_LINK), ping_selected=False)
check("DOWN 且未勾 ping → 不 WARN", r.status == TestStatus.PASS)
check("  消息里不出现「复核/请接网线」式指令", "复核" not in r.message)
check("  消息如实写明收发不在本项判定范围", "不在本项判定范围" in r.message)
print(f"      -> {r.message}")

# 3) 链路 DOWN + 勾了 ping → 保留 WARN（本轮 ping 项会给实际通路结论）
r = test_ethernet_phy(FakeConn(IFC_NO_LINK), ping_selected=True)
check("DOWN 且勾了 ping → WARN", r.status == TestStatus.WARN)
print(f"      -> {r.message}")

# 4) 驱动没注册 / MAC 无效 → 仍然 FAIL，配置开关不能把真故障放过
r = test_ethernet_phy(FakeConn(IFC_MISSING), ping_selected=False)
check("eth0 不存在 → FAIL", r.status == TestStatus.FAIL, r.message[:60])
r = test_ethernet_phy(FakeConn(IFC_BAD_MAC), ping_selected=False)
check("MAC 全 0 → FAIL", r.status == TestStatus.FAIL, r.message[:60])
r = test_ethernet_phy(FakeConn(""), ping_selected=True)
check("无输出 → FAIL", r.status == TestStatus.FAIL, r.message[:60])

# 5) 套件层：with_optional 决定 ping 是否在列，且 PHY 拿到同一个开关
import hardware_tests as ht

calls = []


class SpyConn(FakeConn):
    def __init__(self):
        super().__init__(IFC_NO_LINK)

    def flush_buffer(self):
        pass

    def send_nsh_command(self, cmd, **kw):
        return self._text


orig_io, orig_ping = ht.test_io_coprocessor, ht.test_ethernet_ping
ht.test_io_coprocessor = lambda c: __import__("test_framework").TestResult(
    "IO 协处理器", TestStatus.PASS, "stub")
ht.test_ethernet_ping = lambda c: __import__("test_framework").TestResult(
    "以太网 ping", TestStatus.PASS, "stub")
try:
    names_default = [r.name for r in ht.run_all_hardware_tests(SpyConn())]
    names_opt = [r.name for r in ht.run_all_hardware_tests(SpyConn(), with_optional=True)]
finally:
    ht.test_io_coprocessor, ht.test_ethernet_ping = orig_io, orig_ping

check("默认套件不含 ping", "以太网 ping" not in names_default, str(names_default))
check("with_optional 套件含 ping", "以太网 ping" in names_opt, str(names_opt))

print("\n全部断言通过")
