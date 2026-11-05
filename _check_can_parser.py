"""离线校验：用板上真实 `uavcan status` 原文（_can_evidence.txt）验证新解析器与判定文案。

不连板，纯解析。断言依据是 2026-10-22 实测文本：
  CAN1: RX 0 / TX 1170 / IO 1170      CAN2: RX 0 / TX 1170 / IO 1167
并要求：节点块 / 周期统计行不得被吞进 CAN2；单向损坏不得判 PASS。
"""
import re
import sys

sys.path.insert(0, r"C:\Users\zry\Documents\Qoder\2026-09-30\a72c3ce7")
from test_framework import TestStatus
import can_tests

BASE = r"C:\Users\zry\Documents\Qoder\2026-09-30\a72c3ce7"
raw = open(BASE + r"\_can_evidence.txt", encoding="utf-8").read()
block = re.search(r"CMD: uavcan status.*?\n\n(.*?)\n\n##########", raw, re.S).group(1)

st = can_tests._parse_uavcan_status("uavcan status\n" + block)
print("running:", st["running"], "| ports:", sorted(st["can"]))
for p in sorted(st["can"]):
    print(f"  CAN{p}: {st['can'][p]}")

assert sorted(st["can"]) == [1, 2], st["can"]
assert st["can"][1] == {"hw_errors": 1170, "io_errors": 1170,
                        "rx_frames": 0, "tx_frames": 1170}, st["can"][1]
assert st["can"][2] == {"hw_errors": 1167, "io_errors": 1167,
                        "rx_frames": 0, "tx_frames": 1170}, st["can"][2]
# 关键负向断言：周期统计行的数字（13685 events / 304156us / 22.23us）
# 绝不能被当作 CAN2 的计数吞进来
for bogus in (13685, 304156, 2999):
    assert bogus not in st["can"][2].values(), (bogus, st["can"][2])

c_now = can_tests._counters(st)
c_prev = {p: (0, 500, 500) for p in c_now}

cases = [
    ("无跳线（板上现状）", {1: (0, 500, 500), 2: (0, 500, 467)}, c_now,
     TestStatus.FAIL, "仅发送、无接收"),
    ("双向正常", c_prev, {1: (1200, 1200, 1200), 2: (1190, 1200, 1190)},
     TestStatus.PASS, "双向环回正常"),
    ("CAN1 接收级虚焊（单向）", c_prev, {1: (0, 1200, 1200), 2: (1190, 1200, 1190)},
     TestStatus.FAIL, "仅单向可达"),
    ("uavcan 未发布", c_prev, dict(c_prev), TestStatus.FAIL, "无收发活动"),
]

for label, a, b, want_status, want_kw in cases:
    v = can_tests._judge(a, b)
    r = can_tests._verdict(v)
    print(f"\n[{label}] rank={can_tests._rank_of(v)} -> {r.status} {r.message}")
    assert r.status is want_status, (label, r.status)
    assert want_kw in r.message, (label, r.message)
    # 文案里的口号必须来自固件（CAN1/CAN2），不得出现虚构的 CAN3+
    assert not re.search(r"CAN[3-9]", r.message), r.message

# 单向损坏必须 FAIL —— 这是旧实现（只看 total_rx>0）会漏判的假 PASS
v3 = can_tests._judge(c_prev, {1: (0, 1200, 1200), 2: (1190, 1200, 1190)})
r3 = can_tests._verdict(v3)
assert v3["total_rx"] > 0 and v3["fully_ok"] is False
assert "CAN1 未收到任何帧" in r3.message, r3.message
assert not re.search(r"CAN[3-9]", r3.message), r3.message

# 负增量窗口（计数器跨 uavcan 重启 / 读到陈旧输出）必须标为不可信
v4 = can_tests._judge(c_now, {1: (0, 100, 100), 2: (0, 100, 100)})
print("\n[负增量窗口] valid =", v4["valid"], "|", v4["detail"])
assert v4["valid"] is False
print("OK: 解析、三级判定与文案（含旧假 PASS 回归）全部符合预期")
