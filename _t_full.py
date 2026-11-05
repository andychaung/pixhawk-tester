"""全项回归：按 GUI 默认勾选配置执行（含 CAN 环回，跳过 ping）"""
import time
from connection import PixhawkConnection
from test_framework import TestStatus
from sensor_tests import (
    test_gyro, test_accel, test_mag, test_baro,
    clear_sensor_cache,
)
from memory_tests import (
    test_fram_readtest, test_param_store_readable, test_fram_write_roundtrip,
    test_base_eeprom, test_imu_eeprom,
)
from pixhawk_v6x_tests import test_sd_card
from hardware_tests import test_io_coprocessor, test_ethernet_phy, test_dmesg_check
from can_tests import test_can_loopback, clear_can_cache

conn = PixhawkConnection(port="COM4", baud=57600)
if not conn.connect():
    print("CONNECT FAILED")
    raise SystemExit

clear_sensor_cache()
clear_can_cache()
conn.refresh_live_caches()

# 把 connect 时预抓的启动日志原样留档，用于核对「启动段指纹」是否真在缓冲区里
try:
    with open("_boot_dmesg.txt", "w", encoding="utf-8", errors="replace") as f:
        f.write(conn.get_dmesg())
except Exception as e:
    print("dump dmesg failed:", e)

print(f"HW version: {conn.get_hw_version()}")

plan = ([("启动日志检查 (dmesg)", test_dmesg_check)]
        + [(f"陀螺仪 IMU#{i+1}", lambda c, k=i: test_gyro(c, k)) for i in range(3)]
        + [(f"加速度计 IMU#{i+1}", lambda c, k=i: test_accel(c, k)) for i in range(3)]
        + [("磁力计 #1", lambda c: test_mag(c, 0))]
        + [(f"气压计 #{i+1}", lambda c, k=i: test_baro(c, k)) for i in range(2)]
        + [("FRAM (FMU) 读通路", test_fram_readtest),
           ("参数区可读性 (bsondump)", test_param_store_readable),
           ("FRAM 写通路自检 (param save→复读)", test_fram_write_roundtrip),
           ("BASE 板 EEPROM", test_base_eeprom),
           ("IMU 板 EEPROM", test_imu_eeprom),
           ("SD 卡", test_sd_card),
           ("IO 协处理器", test_io_coprocessor),
           ("以太网 PHY", test_ethernet_phy),
           ("CAN 环回收发 (CAN1<->CAN2)", test_can_loopback)])

npass = nfail = nwarn = 0
t0 = time.time()
lines = []
for name, fn in plan:
    ts = time.time()
    try:
        r = fn(conn)
    except Exception as e:
        class _R:
            name = name
            status = TestStatus.FAIL
            message = f"Exception: {e}"
        r = _R()
    if r.status == TestStatus.PASS:
        mark = "PASS"; npass += 1
    elif r.status == TestStatus.WARN:
        mark = "WARN"; nwarn += 1
    else:
        mark = "FAIL"; nfail += 1
    # FAIL/WARN **整条原文打印**（产线要求「报错项全部列出」，回归脚本自己也不许截断）；
    # PASS 项只压一行，免得刷屏。
    msg = r.message if mark != "PASS" else r.message[:140]
    line = f"[{mark}] {r.name} ({time.time()-ts:.1f}s) | {msg}"
    print(line, flush=True)
    lines.append(line)

summary = f"\nSUMMARY: {npass} PASS / {nwarn} WARN / {nfail} FAIL, {time.time()-t0:.0f}s"
print(summary)
with open("_t_full_out.txt", "w", encoding="utf-8", errors="replace") as f:
    f.write("\n".join(lines + [summary]) + "\n")
conn.close()
