#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""离线断言：「报错/失败的项必须在信息栏全部列出」（2026-10-23 产线要求）。

覆盖三层，全部不需要接板子：
  A. test_framework.enumerate_all —— 全量拼接、不截断、重复行如实合并、顺序保持；
  B. GUI _show_problem_report     —— 信息栏把每个 FAIL/WARN 项的完整消息写全，
                                    PASS/SKIP 不混进来，详细信息列按最长消息放宽；
  C. CLI print_problem_report     —— 结论下方逐条完整打印，长消息折行而不是裁掉。

跑法：C:/Python314/python.exe -X utf8 _check_problem_report.py
"""

import io
import sys
import contextlib

from test_framework import TestResult, TestStatus, TestSuite, enumerate_all

FAILS = []


def check(label, cond, extra=""):
    print(("  [OK]   " if cond else "  [FAIL] ") + label + (f"  {extra}" if not cond else ""))
    if not cond:
        FAILS.append(label)


# ---------------------------------------------------------------------------
# A. enumerate_all
# ---------------------------------------------------------------------------
print("A) enumerate_all 全量列出")

long_line = "ERROR " + "x" * 400
a = enumerate_all([long_line, "ERROR second", "ERROR third"])
check("三条全在，一条不裁", all(s in a for s in ("ERROR " + "x" * 400, "ERROR second", "ERROR third")))
check("长度不缩（不做字符截断）", len(a) >= len(long_line) + len("ERROR second") + len("ERROR third"))

b = enumerate_all(["ERROR same", "ERROR same", "ERROR same"])
check("完全相同的行合并成 xN", b == "ERROR same x3", f"实得 {b!r}")

c = enumerate_all(["  B   A\r\n", "C\tD"])
check("CRLF/制表符折成单行空格", c == "B A | C D", f"实得 {c!r}")

d = enumerate_all(["n1", "n2", "n3", "n1"])
check("保持首次出现顺序", d.index("n1") < d.index("n2") < d.index("n3"), f"实得 {d!r}")
check("空输入不炸", enumerate_all([]) == "" and enumerate_all(None) == "")

# ---------------------------------------------------------------------------
# B. GUI 信息栏
# ---------------------------------------------------------------------------
print("\nB) GUI「问题明细」信息栏")

import tkinter as tk
import pixhawk_tester_gui as G

# 端口监控线程会在后台尝试连接串口——断言期间必须按住，避免抢走 COM4。
G.PixhawkTesterGUI._start_port_monitor = lambda self: None

root = tk.Tk()
root.withdraw()
app = G.PixhawkTesterGUI(root)

n_lines = 40
dmesg_msg = "启动日志存在 40 条白名单外报错（逐条列出）：" + enumerate_all(
    [f"ERROR i2c probe failed dev{i}" for i in range(n_lines)])
param_msg = "FRAM 参数包解不进；已解出节点（200 个）: " + ", ".join(f"P{i}" for i in range(200))
results = [
    TestResult("启动日志", TestStatus.FAIL, dmesg_msg, 0.4),
    TestResult("陀螺 #1", TestStatus.PASS, "刷新率 2000Hz 正常", 1.0),
    TestResult("参数区可读性", TestStatus.WARN, param_msg, 2.0),
    TestResult("GPS #1", TestStatus.SKIP, "本轮未勾选", 0.0),
    TestResult("CAN 环回", TestStatus.FAIL, "仅发送、无接收", 3.0),
]
app._run_results = list(results)
app._show_problem_report()

body = app.detail_text.get("1.0", tk.END)
check("标题给出失败/警告条数", "失败 2 项、警告 1 项" in body, body[:60])
for r in results:
    if r.status in (TestStatus.FAIL, TestStatus.WARN):
        check(f"{r.name} 的完整消息原文出现在信息栏", r.message.strip() in body)
check("40 条报错逐条都在（不只第一条）",
      all(f"ERROR i2c probe failed dev{i}" in body for i in range(n_lines)))
check("200 个节点全列出", all(f"P{i}" in body for i in range(0, 200, 7)))
check("PASS 项不进问题明细", "陀螺 #1" not in body)
check("SKIP 项不进问题明细", "GPS #1" not in body)
check("三个问题项都编了号", all(f"{i}." in body for i in (1, 2, 3)))
check("详细信息列放宽到能看长消息",
      int(str(app.tree.column("message", "width"))) > 320,
      f"实得 {app.tree.column('message', 'width')}")

app._run_results = [TestResult("陀螺 #1", TestStatus.PASS, "ok")]
app._show_problem_report()
check("全通过时明确写「无失败、无警告」",
      "无失败、无警告" in app.detail_text.get("1.0", tk.END))

root.destroy()

# ---------------------------------------------------------------------------
# C. CLI 结论下方
# ---------------------------------------------------------------------------
print("\nC) CLI「问题明细」")

import pixhawk_tester as CLI

suite = TestSuite(name="s", results=list(results), start_time=0.0, end_time=9.0)
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    CLI.print_final_summary([suite])
out = buf.getvalue()

check("结论不再让操作员自己翻上方", "见下方「问题明细」" in out)
check("CLI 逐条编号列出全部问题项", all(f"  {i}. " in out for i in (1, 2, 3)))
for r in results:
    if r.status in (TestStatus.FAIL, TestStatus.WARN):
        # 折行后按词切分仍要能拼回原文——等价于「没有字符被裁掉」
        joined = "".join(out.split())
        check(f"CLI 保留 {r.name} 全文", "".join(r.message.split()) in joined,
              r.message[:40])
check("CLI 不列 PASS/SKIP", "陀螺 #1" not in out and "GPS #1" not in out)

buf2 = io.StringIO()
with contextlib.redirect_stdout(buf2):
    CLI.print_final_summary([TestSuite(name="s",
                                       results=[TestResult("陀螺 #1", TestStatus.PASS, "ok")],
                                       start_time=0.0, end_time=1.0)])
check("无问题时不打空的问题明细块", "问题明细" not in buf2.getvalue())

print()
if FAILS:
    print(f"✗ {len(FAILS)} 条断言未通过：")
    for f in FAILS:
        print("   -", f)
    sys.exit(1)
print("✓ 全部断言通过：报错/失败项在信息栏（GUI + CLI）全部列出，无截断")
