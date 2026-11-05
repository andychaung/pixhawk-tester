"""软重启板子，用于取证「FRAM 参数包重写之后，开机 param import 是否不再失败」。

这一步是白名单结论的最后一环：如果半截包是上一次保存被打断留下的**陈旧内容**，
那么重写之后重启，启动日志里整族 ERROR 应当自己消失；
如果重启后仍在同一节点断掉，说明是读通路/介质问题 → 白名单必须撤回。
"""
import re, sys, time
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(errors="replace")
from connection import PixhawkConnection

conn = PixhawkConnection(port="COM4", baud=57600)
if not conn.connect():
    raise SystemExit("CONNECT FAILED")
conn.send_nsh_command("reboot", timeout=6.0)
conn.close()
print("[REBOOT] 命令已发出，等待板子重启 30 s ...", flush=True)
time.sleep(30)
