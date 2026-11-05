"""R13 取证：IMU#2（device_id 2490386, ICM-42688P@SPI:2）的
34.9055 rad/s（= +2000 dps 端点）与 -185.3261 ℃ 到底是芯片坏、还是驱动/总线状态异常。

全部**只读**：不改任何参数、不 reboot、不做写测试。

要分开的两条路：
  A. 芯片内部坏：FIFO 头合法（驱动 error_count=0）、accel 数据正常、但 gyro/temp 长期
     发端点值——那就是这颗料坏了；
  B. 驱动/总线状态：`icm42688p status` 的 bad_transfer / fifo_empty / fifo_overflow /
     fifo_reset / drdy_missed 有增长，或 FIFO 头校验失败，说明是读取链路问题；
  C. 参数状态：IMU_GYRO_RATEMAX（默认 400）与 listener 的实际发布率对齐，确认 393 Hz
     不是故障、只是参数从 800 变回 400。

`clip_counter` 是区分「真饱和（受冲击）」与「芯片发端点值」的直接证据：
真饱和会累加，哨兵值不会。sensor_tests 目前没解析它，本脚本先把它抓出来。

跑法：C:/Python314/python.exe -X utf8 _probe_r13_state.py
证据：_r13_state_evidence.txt
"""
import re
import time

from connection import PixhawkConnection
from sensor_tests import _strip_ansi

OUT = "_r13_state_evidence.txt"

CMDS = [
    ("陀螺 第1次", "listener sensor_gyro", 12.0),
    ("陀螺 第2次", "listener sensor_gyro", 12.0),
    ("陀螺 第3次", "listener sensor_gyro", 12.0),
    ("加计 第1次", "listener sensor_accel", 12.0),
    ("加计 第2次", "listener sensor_accel", 12.0),
    ("发布率", "uorb top -1", 12.0),
    ("陀螺率参数", "param show IMU_GYRO_RATEMAX", 8.0),
    ("机型", "param show SYS_AUTOSTART", 8.0),
    ("驱动状态", "icm42688p status", 8.0),
    ("dmesg", "dmesg", 10.0),
    ("固件版本", "ver all", 8.0),
]


def parse_blocks(text, topic):
    """与 sensor_tests._sample_topic 同规则切块，但额外取 clip_counter / samples。"""
    clean = _strip_ansi(text)
    blocks = re.split(r'(?=Instance\s+\d+:)', clean)
    if not any(re.match(r'\s*Instance\s+\d+:', b) for b in blocks) \
            and 'timestamp:' in clean.lower():
        blocks = ['Instance 0: ' + clean]

    rows = []
    for b in blocks:
        m = re.match(r'\s*Instance\s+(\d+):', b)
        if not m:
            continue
        inst = int(m.group(1))

        def g(pat, cast=float):
            mm = re.search(pat, b)
            if not mm:
                return None
            try:
                return cast(mm.group(1))
            except (ValueError, TypeError):
                return None

        clip = re.search(r'clip_counter:\s*\[([^\]]*)\]', b)
        clip_v = [int(v) for v in re.findall(r'-?\d+', clip.group(1))] if clip else None
        rows.append({
            "inst": inst,
            "did": g(r'device_id:\s*(\d+)', int),
            "x": g(r'\bx:\s*([-+0-9.eEna]+)'),
            "y": g(r'\by:\s*([-+0-9.eEna]+)'),
            "z": g(r'\bz:\s*([-+0-9.eEna]+)'),
            "temp": g(r'temperature:\s*([-+0-9.eEna]+)'),
            "ec": g(r'error_count:\s*(\d+)', int),
            "clip": clip_v,
            "samples": g(r'samples:\s*(\d+)', int),
        })
    return rows


def fmt(rows):
    out = []
    for r in rows:
        xyz = [r["x"], r["y"], r["z"]]
        norm = None
        if all(v is not None for v in xyz):
            norm = (sum(v * v for v in xyz)) ** 0.5
        out.append(
            f"  #{r['inst'] + 1} did={r['did']} "
            f"x={r['x']} y={r['y']} z={r['z']} |v|={norm if norm is None else round(norm, 4)} "
            f"T={r['temp']} ec={r['ec']} clip={r['clip']} samples={r['samples']}")
    return "\n".join(out) if out else "  (无实例块)"


lines = [f"# {time.strftime('%Y-%m-%d %H:%M:%S')} R13 IMU#2 端点值取证（只读）"]
conn = PixhawkConnection(port="COM4", baud=57600)
if not conn.connect():
    lines.append("CONNECT FAILED")
    with open(OUT, "w", encoding="utf-8", errors="replace") as f:
        f.write("\n".join(lines) + "\n")
    print("CONNECT FAILED -> " + OUT)
    raise SystemExit(1)

try:
    for title, cmd, to in CMDS:
        txt = _strip_ansi(conn.send_nsh_command(cmd, timeout=to, max_retries=1) or "(无输出)")
        lines.append(f"\n===== {title} :: {cmd} =====")
        lines.append(txt.strip())
        print(f"\n===== {title} =====")
        print(txt.strip()[:1200], flush=True)

        if cmd.startswith("listener sensor_gyro"):
            rows = parse_blocks(txt, "sensor_gyro")
            lines.append("-- 解析 --\n" + fmt(rows))
            print(fmt(rows), flush=True)
        elif cmd.startswith("listener sensor_accel"):
            rows = parse_blocks(txt, "sensor_accel")
            lines.append("-- 解析 --\n" + fmt(rows))
            print(fmt(rows), flush=True)
        time.sleep(0.3)
finally:
    conn.close()

with open(OUT, "w", encoding="utf-8", errors="replace") as f:
    f.write("\n".join(lines) + "\n")
print("\nsaved -> " + OUT)
