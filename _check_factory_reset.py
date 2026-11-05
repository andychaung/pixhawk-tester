"""离线断言：恢复固件默认配置（reset_all → 等落盘 → 核对 → 显式 save → 复核 → reboot）。

不连板子。所有 NSH 输出按固件 `param.cpp:672` 的真实格式构造：
    x * NAME [1,2] : 0   ← 第二列 `*` = 未保存
    x   NAME [1,2] : 0   ← 已保存且为默认
跑法：C:/Python314/python.exe _check_factory_reset.py
"""
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(errors="replace")

from factory_reset import (
    AUTOSAVE_WAIT, FactoryResetError, _parse_param, restore_firmware_defaults,
)

TOTAL = 0


def check(name, cond, extra=""):
    global TOTAL
    TOTAL += 1
    print(f"  [{'OK ' if cond else 'BAD'}] {name}")
    if not cond:
        if extra:
            print(f"      {extra}")
        raise SystemExit(1)


def show(name, val=0, marker=" "):
    """固件 param show 的真实排布：`x * NAME [used,index] : value`。"""
    return (f"param show {name}\r\n"
            f"x {marker} {name} [1,2] : {val}\r\n"
            f"\r\nnsh> ")


class FakeConn:
    def __init__(self, responses, reboot_exc=None):
        self.responses = {}
        for k, v in responses.items():
            self.responses[k] = list(v) if isinstance(v, list) else [v]
        self.calls = []
        self.reboot_exc = reboot_exc

    def send_nsh_command(self, cmd, timeout=3.0, max_retries=2,
                         idle_timeout=1.0, require_echo=True):
        self.calls.append(cmd)
        if cmd == "reboot":
            if self.reboot_exc:
                raise self.reboot_exc
            return ""
        queue = self.responses.get(cmd)
        if not queue:
            return ""
        return queue.pop(0) if len(queue) > 1 else queue[0]


SAVED_ALL = {
    "param reset_all": "param reset_all\r\n\r\nnsh> ",
    "param show SYS_AUTOSTART": show("SYS_AUTOSTART"),
    "param show RC_CRSF_PRT_CFG": show("RC_CRSF_PRT_CFG"),
    "param show CAL_GYRO0_ID": show("CAL_GYRO0_ID"),
    "param save": "param save\r\n\r\nnsh> ",
}


def run_ok(responses, **kw):
    conn = FakeConn(responses, **kw)
    sleeps, logs = [], []
    res = restore_firmware_defaults(conn, log=logs.append, sleep=sleeps.append)
    return conn, sleeps, logs, res


def run_fail(responses, **kw):
    conn = FakeConn(responses, **kw)
    sleeps, logs = [], []
    try:
        restore_firmware_defaults(conn, log=logs.append, sleep=sleeps.append)
    except FactoryResetError as e:
        return conn, sleeps, logs, e
    raise SystemExit("预期失败但返回成功")


# 1) 正常路径：reset → 等 autosave → 核对 → 显式 save → 复核 → reboot
conn, sleeps, logs, res = run_ok(SAVED_ALL)
check(f"reset_all 后等待 autosave {AUTOSAVE_WAIT}s，save 后 0.3s 复核",
      sleeps == [AUTOSAVE_WAIT, 0.3], f"sleeps={sleeps}")
expected_calls = [
    "param reset_all",
    "param show SYS_AUTOSTART", "param show RC_CRSF_PRT_CFG",
    "param show CAL_GYRO0_ID",
    "param save",
    "param show SYS_AUTOSTART", "param show RC_CRSF_PRT_CFG",
    "param show CAL_GYRO0_ID",
    "reboot",
]
check("调用顺序：reset→核对→显式 save→复核→reboot",
      conn.calls == expected_calls, str(conn.calls))
check("marker 干净也仍显式保存（reset 不置 params_unsaved，marker 不能证明落盘）",
      "param save" in conn.calls)
check("确认落盘后才 reboot", conn.calls[-1] == "reboot", str(conn.calls))
check("返回值标记 param save 落盘",
      res["saved_by"] == "param save" and res["reboot_sent"])
check("返回核对值", res["verified"] == {"SYS_AUTOSTART": "0",
                                       "RC_CRSF_PRT_CFG": "0",
                                       "CAL_GYRO0_ID": "0"}, str(res))
check("日志含 reboot 记录", any("发 reboot" in m for m in logs))
print("      -> 正常路径 OK")

# 2) param save 报错 → 不 reboot，也不再发复核命令
responses = dict(SAVED_ALL)
responses["param save"] = ("param save\r\r\n"
                           "ERROR [param] Param save failed (-1)\r\r\nnsh> ")
conn, sleeps, logs, e = run_fail(responses)
check("save 报错时不 reboot", "reboot" not in conn.calls, str(conn.calls))
check("错误文本逐条列出固件报错",
      "Param save failed (-1)" in str(e) and "未重启飞控" in str(e), str(e))
check("save 报错时不再继续复核",
      conn.calls.count("param show SYS_AUTOSTART") == 1, str(conn.calls))
print("      -> save 失败路径 OK")

# 3) 保存后 marker 仍为 * → 不 reboot
responses = dict(SAVED_ALL)
responses["param show SYS_AUTOSTART"] = [
    show("SYS_AUTOSTART"), show("SYS_AUTOSTART", marker="*")]
conn, sleeps, logs, e = run_fail(responses)
check("保存后仍 * 不 reboot", "reboot" not in conn.calls, str(conn.calls))
check("提示不能确认已落盘", "不能确认已落盘" in str(e), str(e))
print("      -> 复核 marker 路径 OK")

# 4) 保存后值变了 → 不 reboot
responses = dict(SAVED_ALL)
responses["param show SYS_AUTOSTART"] = [
    show("SYS_AUTOSTART"), show("SYS_AUTOSTART", val=4001)]
conn, sleeps, logs, e = run_fail(responses)
check("保存后值变了不 reboot", "reboot" not in conn.calls, str(conn.calls))
check("错误文本给出保存后的实际值", "4001" in str(e), str(e))

# 5) reset_all 生效但关键值不是默认 → 不 save、不 reboot
responses = dict(SAVED_ALL)
responses["param show SYS_AUTOSTART"] = show("SYS_AUTOSTART", val=4001)
conn, sleeps, logs, e = run_fail(responses)
check("值不是默认时不 save", "param save" not in conn.calls, str(conn.calls))
check("值不是默认时不 reboot", "reboot" not in conn.calls)
check("错误文本给出实际值与期望值",
      "4001" in str(e) and "应为默认 0" in str(e), str(e))
print("      -> 核对失败路径 OK")

# 6) reset_all 本身返回 ERROR → 不 reboot
responses = dict(SAVED_ALL)
responses["param reset_all"] = "param reset_all\r\r\nERROR [param] reset failed\r\r\nnsh> "
conn, sleeps, logs, e = run_fail(responses)
check("reset_all 失败不 reboot", "reboot" not in conn.calls)
check("reset_all 失败不等待落盘", sleeps == [], f"sleeps={sleeps}")
check("错误文本含 reset 报错", "reset failed" in str(e), str(e))
print("      -> reset 失败路径 OK")

# 7) reset_all 没有输出（链路/NSH 异常）→ 不 reboot
responses = dict(SAVED_ALL)
responses["param reset_all"] = ""
conn, sleeps, logs, e = run_fail(responses)
check("空输出不 reboot", "reboot" not in conn.calls)
check("空输出提示没有回显", "没有回显" in str(e), str(e))

# 8) param show 里找不到该参数 → 不 save、不 reboot
responses = dict(SAVED_ALL)
responses["param show RC_CRSF_PRT_CFG"] = "param show RC_CRSF_PRT_CFG\r\r\n\r\r\nnsh> "
conn, sleeps, logs, e = run_fail(responses)
check("找不到取值不 reboot", "reboot" not in conn.calls)
check("找不到取值不 save", "param save" not in conn.calls, str(conn.calls))
check("找不到取值提示无法确认", "无法确认默认配置" in str(e), str(e))
print("      -> 取值缺失路径 OK")

# 9) reboot 时链路断开（预期）→ 仍按成功返回
conn, sleeps, logs, res = run_ok(SAVED_ALL, reboot_exc=OSError("serial closed"))
check("reboot 掉线不判失败", res["reboot_sent"] is True)
check("日志记录预期掉线", any("预期" in m for m in logs))
print("      -> reboot 掉线预期 OK")

# 10) 解析器：真实排布
v, m = _parse_param(show("SYS_AUTOSTART"), "SYS_AUTOSTART")
check("已保存默认 marker 为空", (v, m) == ("0", " "))
v, m = _parse_param(show("RC_CRSF_PRT_CFG", marker="*"), "RC_CRSF_PRT_CFG")
check("未保存 marker 为 *", (v, m) == ("0", "*"))
v, m = _parse_param(show("SYS_AUTOSTART", val=1, marker="+"), "SYS_AUTOSTART")
check("已保存非默认 marker 为 +", (v, m) == ("1", "+"))
v, m = _parse_param("x * SYS_AUTOSTART [1,2] : 0\nnsh> ", "SYS_AUTOSTART")
check("LF 无回显也能解析", (v, m) == ("0", "*"))
check("参数不存在返回 None", _parse_param("nsh> ", "SYS_AUTOSTART") is None)
check("ANSI 转义不影响解析",
      _parse_param("\x1b[0mx * SYS_AUTOSTART [1,2] : 0\r\n", "SYS_AUTOSTART")
      == ("0", "*"))
real = ("param show SYS_AUTOSTART\r\n"
        "Symbols: x = used, + = saved, * = unsaved\r\n"
        "x + SYS_AUTOSTART [991,1483] : 4001\r\n\r\n"
        " 1127/1912 parameters used.\r\nnsh> ")
check("真机图例行/统计行不影响解析",
      _parse_param(real, "SYS_AUTOSTART") == ("4001", "+"))
print("      -> 解析器 OK")

# 11) GUI 入口：按钮、一次普通确认、维护期让路、重置后不自动开测
src = open("pixhawk_tester_gui.py", encoding="utf-8").read()
check("顶部有「恢复默认配置」按钮", 'text="恢复默认配置"' in src)
check("按钮使用红色 Danger 样式", 'style="Danger.TButton"' in src)
check("未连接时按钮禁用",
      'command=self._factory_reset' in src and 'state=tk.DISABLED' in src)
check("确认恢复只弹一次普通 askyesno",
      "def _ask_factory_reset_confirm" in src
      and "messagebox.askyesno(" in src
      and "确认将飞控恢复为固件默认配置并重启？" in src)
check("没有勾选清单/风险确认弹窗",
      "我已了解上述后果" not in src and "确认恢复并重启" not in src)
check("成功后不再弹窗打扰（只写日志+状态栏）",
      "Factory reset done:" in src and "已恢复并保存固件默认配置" not in src)
check("确认后进入维护态", "self._maintenance = True" in src)
check("维护期间端口监听让路",
      "if self.running or self._maintenance or self._test_just_completed:" in src
      and "if self.running or self._maintenance:" in src)
check("维护期间禁止开测",
      'if self._maintenance:\n            messagebox.showwarning("维护中"' in src)
check("只有确认落盘后才 reboot（GUI 调用无副作用封装）",
      "restore_firmware_defaults(conn, log=log)" in src)
check("重置成功后关闭本地连接", "self.conn.close()" in src)
check("重连后不自动开测", "self._post_reset = True" in src)
check("失败时明确告知飞控未重启", "飞控没有重启" in src)
print("      -> GUI 入口 OK")

spec = open("PIXhawkTester.spec", encoding="utf-8").read()
check("PyInstaller 打包包含 factory_reset.py",
      "('factory_reset.py', '.')" in spec, spec)

print(f"\n全部通过：{TOTAL} 项断言（恢复默认配置逻辑与 GUI 入口）")
