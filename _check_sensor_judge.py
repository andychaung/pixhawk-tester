"""离线断言：传感器合理性判据一律按「出厂不校准」的 raw 数据判定。

全部用**板上真实输出**构造（_uncal_evidence.txt，2026-10-23 14:57，台架板 COM4），
不连板子。跑法：C:/Python314/python.exe -X utf8 _check_sensor_judge.py

要守住的底线（用户要求：检测依据可靠，不要用虚假/不可靠数据影响硬件好坏判断）：
  1. 出厂不做校准 → listener 读到的就是驱动 raw 值（校准在 vehicle_imu 下游叠加），
     未校准零偏本身可达几 dps，**不能拿「校准后应接近 0」判硬件坏**；
  2. 但放宽不等于放弃：量级超差（|ω| ≥ 0.175 rad/s = 10 dps、|a| 偏离 1 g > 1.0 m/s²）
     仍判 FAIL；量程端点（clipping）单独定性，不许写成「零偏」；
  3. 落在「可疑」带里的只给 WARN 并提示静置复测，不判坏；
     R13 起「同板互差离群」也只给 WARN（未校准零偏逐颗独立、不是共模，
     65 mg 仍在 ZGA 上限内，旧版拿它判 FAIL 会把好板报成坏板）；
     温度单独越界同样只 WARN，与轴异常同批出现才作为器件佐证计入 FAIL；
  4. FAIL/WARN 文案必须把**阈值本身**印出来（旧版陀螺只印实测值不印阈值，现场无法复核）；
  5. 三路一致离群（整机受振/受扰）不得被「互差」判据误判成单颗坏件；
  6. 反向也要守住：两路一起偏、一路正常时，**正常那路不能被「互差」判坏**
     （所以对照量取 dev=||a|−g| 而不是模长本身——旧写法会把唯一健康的那颗判成坏件）。
"""
import math
import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(errors="replace")

import sensor_tests as st
from test_framework import TestStatus

# ---- 板上真实文本（2026-10-23 14:57，_uncal_evidence.txt） ------------------
# instance 0 = BMI088(SPI:3, device_id 6684698/6946842)
# instance 1 = ICM-42688-P(SPI:2, device_id 2490386)  ← 本块板异常的那颗
# instance 2 = ICM-42670-P(SPI:1, device_id 2752522)
GYRO_REAL = """
TOPIC: sensor_gyro 3 instances

Instance 0:
 sensor_gyro
    timestamp: 9150243 (0.001201 seconds ago)
    device_id: 6684698 (Type: 0x66, SPI:3 (0x00))
    x: 0.00468
    y: -0.00596
    z: -0.01257
    temperature: nan
    error_count: 0
    clip_counter: [0, 0, 0]
    samples: 5

Instance 1:
 sensor_gyro
    timestamp: 9165318 (0.001449 seconds ago)
    device_id: 2490386 (Type: 0x26, SPI:2 (0x00))
    x: -0.03234
    y: 0.02500
    z: 0.06662
    temperature: 37.56944
    error_count: 0
    clip_counter: [0, 0, 0]
    samples: 20

Instance 2:
 sensor_gyro
    timestamp: 9177924 (0.001056 seconds ago)
    device_id: 2752522 (Type: 0x2A, SPI:1 (0x00))
    x: 0.02010
    y: -0.02716
    z: 0.00279
    temperature: 44.93750
    error_count: 1
    clip_counter: [0, 0, 0]
    samples: 4
"""

ACCEL_REAL = """
TOPIC: sensor_accel 3 instances

Instance 0:
 sensor_accel
    timestamp: 13298966 (0.003292 seconds ago)
    device_id: 6946842 (Type: 0x6A, SPI:3 (0x00))
    x: -0.16001
    y: 0.15801
    z: -9.80625
    temperature: 36.25000
    error_count: 1
    clip_counter: [0, 0, 0]
    samples: 9

Instance 1:
 sensor_accel
    timestamp: 13313684 (0.002172 seconds ago)
    device_id: 2490386 (Type: 0x26, SPI:2 (0x00))
    x: -0.00281
    y: 0.23101
    z: -8.61625
    temperature: 37.67814
    error_count: 0
    clip_counter: [0, 0, 0]
    samples: 20

Instance 2:
 sensor_accel
    timestamp: 13332021 (0.000329 seconds ago)
    device_id: 2752522 (Type: 0x2A, SPI:1 (0x00))
    x: -0.04070
    y: 0.14065
    z: -9.81084
    temperature: 45.00000
    error_count: 1
    clip_counter: [0, 0, 0]
    samples: 4
"""


def gyro_text(vals, temp=37.5):
    """vals: [(x,y,z), ...] 按 instance 顺序。"""
    out = ["TOPIC: sensor_gyro %d instances" % len(vals)]
    for i, (x, y, z) in enumerate(vals):
        out += [f"Instance {i}:", " sensor_gyro",
                f"    timestamp: {1000000 + i} (0.001000 seconds ago)",
                f"    x: {x}", f"    y: {y}", f"    z: {z}",
                f"    temperature: {temp}", "    error_count: 0",
                "    clip_counter: [0, 0, 0]", "    samples: 20", ""]
    return "\n".join(out)


def accel_text(vals, temp=37.5):
    out = ["TOPIC: sensor_accel %d instances" % len(vals)]
    for i, (x, y, z) in enumerate(vals):
        out += [f"Instance {i}:", " sensor_accel",
                f"    timestamp: {1000000 + i} (0.001000 seconds ago)",
                f"    x: {x}", f"    y: {y}", f"    z: {z}",
                f"    temperature: {temp}", "    error_count: 0",
                "    clip_counter: [0, 0, 0]", "    samples: 20", ""]
    return "\n".join(out)


class FakeConn:
    def __init__(self, table, hw="0x003", rates=None, dmesg=None):
        self.table = table
        self.hw = hw
        self.rates = rates
        self.dmesg = dmesg
        self.calls = []
        self._n = {}

    def flush_buffer(self):
        pass

    def get_dmesg(self, timeout=8.0):
        """磁量级越界时会被查一次（只读缓存）：没有 fixture 就当缓冲区里没有。"""
        return self.dmesg or ""

    def get_hw_version(self):
        return self.hw

    def get_uorb_top(self):
        return self.rates

    def send_nsh_command(self, cmd, timeout=10.0, max_retries=2, idle_timeout=None, **kw):
        self.calls.append(cmd)
        for key in self.table:
            if cmd.startswith(key):
                val = self.table[key]
                if isinstance(val, list):
                    # 按调用次数依次返回（用尽后重复最后一项）——复读判据必须能
                    # 构造「首快照超差、复读正常」这种两次读数不同的场景。
                    i = self._n.get(key, 0)
                    self._n[key] = i + 1
                    return val[min(i, len(val) - 1)]
                return val
        return ""


def run(topic, kind, text, instance, rates, hw="0x003"):
    st.clear_sensor_cache()
    conn = FakeConn({f"listener {topic}": text}, hw=hw, rates={topic: rates})
    fn = st.test_gyro if kind == "gyro" else st.test_accel
    return fn(conn, instance)


def run2(topic, texts, instance, rates, hw="0x003", fn=None):
    """按调用次数返回不同 listener 文本，并返回 conn 以便核对真实指令条数。

    判据 R9 的「超差先复读」必须能构造两次读数不同的场景，
    单次文本的 run() 做不到，故另开这个 helper。
    """
    st.clear_sensor_cache()
    conn = FakeConn({f"listener {topic}": texts}, hw=hw, rates={topic: rates})
    return (fn or (st.test_gyro if topic == "sensor_gyro" else st.test_accel))(
        conn, instance), conn


n_ok = n_bad = 0


def check(name, cond, extra=""):
    global n_ok, n_bad
    if cond:
        n_ok += 1
        print(f"  [OK ] {name}")
    else:
        n_bad += 1
        print(f"  [FAIL] {name}  {extra}")


print("== 1. 台架板真实数据：ICM-42688P 那路的 3.8 dps 零偏不再判坏 ==")
R_G = {"sensor_gyro": {0: 400, 1: 404, 2: 400}}
r0 = run("sensor_gyro", "gyro", GYRO_REAL, 0, R_G["sensor_gyro"])
r1 = run("sensor_gyro", "gyro", GYRO_REAL, 1, R_G["sensor_gyro"])
r2 = run("sensor_gyro", "gyro", GYRO_REAL, 2, R_G["sensor_gyro"])
check("BMI088 0.0126 rad/s → PASS", r0.status == TestStatus.PASS, r0.message)
check("ICM-42688P 0.0666 rad/s(3.8dps) → WARN 不判坏", r1.status == TestStatus.WARN,
      f"{r1.status} | {r1.message}")
check("ICM-42670P 0.0272 rad/s → PASS", r2.status == TestStatus.PASS, r2.message)
check("WARN 文案写明「可疑，不判坏」", "不判坏" in r1.message, r1.message)
check("WARN 文案印出可疑线阈值 0.05", "0.05" in r1.message, r1.message)
check("WARN 文案换算成 dps 便于人判", "3.8 dps" in r1.message, r1.message)
check("WARN 文案带同板其它路对照", "同板其它路" in r1.message, r1.message)
check("WARN 文案提示静置复测", "复测" in r1.message, r1.message)
check("WARN 文案点明未校准前提", "未校准" in r1.message, r1.message)

print("\n== 2. 同一块板的加速度计：只有这一路离群 12% → 仍判 FAIL（硬故障） ==")
R_A = {"sensor_accel": {0: 200, 1: 404, 2: 400}}
a0 = run("sensor_accel", "accel", ACCEL_REAL, 0, R_A["sensor_accel"])
a1 = run("sensor_accel", "accel", ACCEL_REAL, 1, R_A["sensor_accel"])
a2 = run("sensor_accel", "accel", ACCEL_REAL, 2, R_A["sensor_accel"])
check("BMI088 |a|=9.807 → PASS", a0.status == TestStatus.PASS, a0.message)
check("ICM-42688P |a|=8.619 → FAIL", a1.status == TestStatus.FAIL,
      f"{a1.status} | {a1.message}")
check("ICM-42670P |a|=9.812 → PASS", a2.status == TestStatus.PASS, a2.message)
check("FAIL 文案含「超差」", "超差" in a1.message, a1.message)
check("FAIL 文案印出允许区间 8.81~10.81", "8.81~10.81" in a1.message, a1.message)
check("FAIL 文案给出同板中位数与离群量", "中位数" in a1.message and "离群" in a1.message,
      a1.message)
check("FAIL 文案说明与姿态无关", "姿态" in a1.message, a1.message)
check("FAIL 文案不出现「未校准所以放过」", "不判坏" not in a1.message, a1.message)

print("\n== 3. 陀螺超差线：≥0.175 rad/s（10 dps）才判坏 ==")
big = run("sensor_gyro", "gyro", gyro_text([(0.001, 0.001, 0.001),
                                           (0.002, 0.001, 0.002),
                                           (0.180, -0.030, 0.010)]), 2,
          {0: 400, 1: 400, 2: 400})
check("0.180 rad/s(10.3dps) → FAIL", big.status == TestStatus.FAIL, big.message)
check("FAIL 文案含 10 dps 依据", "10 dps" in big.message, big.message)
mid = run("sensor_gyro", "gyro", gyro_text([(0.001, 0.001, 0.001),
                                           (0.002, 0.001, 0.002),
                                           (0.100, 0.010, 0.010)]), 2,
          {0: 400, 1: 400, 2: 400})
check("0.100 rad/s(5.7dps) 在典型~上限之间 → WARN 不判坏",
      mid.status == TestStatus.WARN, f"{mid.status} | {mid.message}")
ok = run("sensor_gyro", "gyro", gyro_text([(0.004, 0.001, 0.002)]), 0, {0: 400})
check("0.004 rad/s → PASS", ok.status == TestStatus.PASS, ok.message)
edge = run("sensor_gyro", "gyro", gyro_text([(0.049, 0.001, 0.001)]), 0, {0: 400})
check("0.049 rad/s（可疑线以下）→ PASS，不误伤", edge.status == TestStatus.PASS, edge.message)

print("\n== 4. 加速度计两级阈值 ==")
c1 = run("sensor_accel", "accel", accel_text([(0.0, 0.0, -9.40)]), 0, {0: 400})
check("|a|=9.40（偏 0.41）→ PASS，未校准料不误伤", c1.status == TestStatus.PASS, c1.message)
c2 = run("sensor_accel", "accel", accel_text([(0.0, 0.0, -9.20)]), 0, {0: 400})
check("|a|=9.20（偏 0.61）→ WARN 可疑", c2.status == TestStatus.WARN, c2.message)
check("WARN 文案含可疑线 0.5", "0.5" in c2.message, c2.message)
c3 = run("sensor_accel", "accel", accel_text([(0.0, 0.0, -8.70)]), 0, {0: 400})
check("|a|=8.70（偏 1.11）→ FAIL 超差", c3.status == TestStatus.FAIL, c3.message)
c4 = run("sensor_accel", "accel", accel_text([(0.0, 0.0, -10.90)]), 0, {0: 400})
check("|a|=10.90（偏 1.09，正方向）→ FAIL", c4.status == TestStatus.FAIL, c4.message)

print("\n== 5. 三路一致离群（整机受振/受扰）不得被「互差」判成单颗坏件 ==")
same = accel_text([(0.0, 0.0, -9.20), (0.0, 0.0, -9.21), (0.0, 0.0, -9.19)])
s1 = run("sensor_accel", "accel", same, 1, {0: 400, 1: 400, 2: 400})
check("三路都 9.2 → 只 WARN，不 FAIL", s1.status == TestStatus.WARN,
      f"{s1.status} | {s1.message}")
check("不触发「互差」FAIL", "互差" not in s1.message, s1.message)

print("\n== 6. 互差离群降级为 WARN（R13）：本路绝对偏 0.96（未超差），同板另两路只偏 0.005 ==")
# 2026-10-24 R13：旧版把「本路比同板多偏 0.5」判成硬故障，产线实拍 IMU#2 |a|=9.168
# （偏 0.642 = 65 mg、互差 0.626）因此被判 FAIL。但未校准零偏是**逐颗独立**的，
# 同板互差只说明这颗离群，且 65 mg 仍在 ZGA 上限（±80~150 mg）内 → 只 WARN。
mix = accel_text([(0.0, 0.0, -9.80), (0.0, 0.0, -8.85), (0.0, 0.0, -9.81)])
m1 = run("sensor_accel", "accel", mix, 1, {0: 400, 1: 400, 2: 400})
check("|a|=8.85（绝对偏 0.96，未超差）但同板离群 → WARN 不判器件",
      m1.status == TestStatus.WARN, f"{m1.status} | {m1.message}")
check("WARN 理由走的是「同板离群」", "同板离群" in m1.message, m1.message)
check("WARN 文案印出多偏量与 0.5 阈值、以及 ZGA 上限",
      "0.955" in m1.message and "0.5" in m1.message and "ZGA" in m1.message,
      m1.message)
check("WARN 明说互差不是共模、不判器件",
      "不是共模" in m1.message and "不判器件" in m1.message, m1.message)
check("互差路径不再出现「静置模长超差」这种器件判决",
      "静置模长超差" not in m1.message, m1.message)

print("\n== 6b. 反向守卫：两路一起超差、一路正常 → 正常那路不得被互差判坏 ==")
joint = accel_text([(0.0, 0.0, -10.90), (0.0, 0.0, -10.91), (0.0, 0.0, -9.80)])
j2 = run("sensor_accel", "accel", joint, 2, {0: 400, 1: 400, 2: 400})
j0 = run("sensor_accel", "accel", joint, 0, {0: 400, 1: 400, 2: 400})
check("正常那路 |a|=9.80 → PASS（旧写法 |9.80−10.905|=1.10 会误判坏）",
      j2.status == TestStatus.PASS, f"{j2.status} | {j2.message}")
check("一起偏的两路各自按绝对超差 FAIL", j0.status == TestStatus.FAIL,
      f"{j0.status} | {j0.message}")

print("\n== 7. 单实例 / 缺数据等边界不崩、不虚假放行 ==")
one = run("sensor_accel", "accel", accel_text([(0.0, 0.0, -9.80)]), 0, {0: 400})
check("只有一路时正常 PASS（无对照也不报错）", one.status == TestStatus.PASS, one.message)
nan = run("sensor_gyro", "gyro", gyro_text([(float("nan"), 0.0, 0.0)]), 0, {0: 400})
check("nan 数据不判 PASS", nan.status != TestStatus.PASS, f"{nan.status} | {nan.message}")
missing = run("sensor_gyro", "gyro", "TOPIC: sensor_gyro 1 instances\n", 0, {0: 400})
check("解析不出实例 → FAIL（不吃缓存兜底）", missing.status == TestStatus.FAIL,
      f"{missing.status} | {missing.message}")

print("\n== 8. 刷新率兜底 WARN 与合理性结论互不吞掉 ==")
fb = run("sensor_gyro", "gyro", GYRO_REAL, 0, R_G["sensor_gyro"], hw=None)
check("版本未识别 + 数值正常 → WARN 且说明按保守阈值",
      fb.status == TestStatus.WARN and "保守阈值" in fb.message, f"{fb.status} | {fb.message}")
fb2 = run("sensor_gyro", "gyro", GYRO_REAL, 1, R_G["sensor_gyro"], hw=None)
check("版本未识别 + 零偏可疑 → 两条理由都在", "保守阈值" in fb2.message
      and "不判坏" in fb2.message, fb2.message)

print("\n== 8b. 判器件的合理性超差：FAIL 前必须强制现采复读一次（判据 R9） ==")
# 为什么要复读：一次 listener 快照是 1~2 个转换结果，搬运、敲击、瞬时气流都能造出
# 「量级超差」的形态。拿单次快照就判坏件，等于拿一个可能是瞬时的证据下硬件结论。
# R9 起：所有会判器件的合理性超差（陀螺/加速度计量级、互差、磁力计量程、nan/inf、气压
# 量程/两路差）都必须丢弃缓存再采一次；两次都超差才 FAIL，不复现只 WARN。
def baro_text(vals, temp=37.5):
    out = ["TOPIC: sensor_baro %d instances" % len(vals)]
    for i, p in enumerate(vals):
        out += [f"Instance {i}:", " sensor_baro",
                f"    timestamp: {1000000 + i} (0.001000 seconds ago)",
                f"    pressure: {p}", f"    temperature: {temp}",
                "    error_count: 0", ""]
    return "\n".join(out)


BAD_G = gyro_text([(0.001, 0.001, 0.001), (0.002, 0.001, 0.002), (0.180, -0.030, 0.010)])
GOOD_G = gyro_text([(0.001, 0.001, 0.001), (0.002, 0.001, 0.002), (0.004, 0.001, 0.002)])

r, c = run2("sensor_gyro", [BAD_G, BAD_G], 2, {0: 400, 1: 400, 2: 400})
check("两次现采都 0.180 rad/s → FAIL", r.status == TestStatus.FAIL, f"{r.status} | {r.message}")
check("FAIL 文案给出两轮实测值（首轮→复读）",
      "两次独立现采均超差" in r.message and "首轮" in r.message, r.message)
check("FAIL 文案据两轮一致排除瞬时受扰", "不是搬运或瞬时受扰" in r.message, r.message)
check("判器件走了两次独立 listener（复读是现采，不是复用同一快照）",
      sum(1 for x in c.calls if x.startswith("listener")) == 2, c.calls)

r, c = run2("sensor_gyro", [BAD_G, GOOD_G], 2, {0: 400, 1: 400, 2: 400})
check("首超差、复读正常 → 不判器件（WARN，不是 FAIL）",
      r.status == TestStatus.WARN, f"{r.status} | {r.message}")
check("文案写明未复现", "未复现不判器件" in r.message, r.message)
check("文案同时给两轮实测值", "首轮" in r.message and "复读" in r.message, r.message)
check("文案提示静置勿碰复测", "静置勿碰复测" in r.message, r.message)

r, c = run2("sensor_gyro", [BAD_G, "TOPIC: sensor_gyro 2 instances\n"], 2,
            {0: 400, 1: 400, 2: 400})
check("复读取不到该实例 → 如实标注只有一次快照，仍按该次判 FAIL",
      r.status == TestStatus.FAIL and "复读采样失败" in r.message, r.message)

r, c = run2("sensor_gyro", [GOOD_G, GOOD_G], 2, {0: 400, 1: 400, 2: 400})
check("数值正常 → 只采一次（健康件不多花时间）",
      r.status == TestStatus.PASS
      and sum(1 for x in c.calls if x.startswith("listener")) == 1,
      f"{r.status} | {c.calls}")

# 加速度计两条判器件的路径（绝对超差、同板互差）都要走复读
BAD_A = accel_text([(0.0, 0.0, -9.80), (0.0, 0.0, -8.70), (0.0, 0.0, -9.81)])
OK_A = accel_text([(0.0, 0.0, -9.80), (0.0, 0.0, -9.80), (0.0, 0.0, -9.81)])
r, c = run2("sensor_accel", [BAD_A, BAD_A], 1, {0: 400, 1: 400, 2: 400}, fn=st.test_accel)
check("绝对超差两轮一致 → FAIL 且写明两轮", "两次独立现采均超差" in r.message
      and r.status == TestStatus.FAIL, f"{r.status} | {r.message}")
PEER_A = accel_text([(0.0, 0.0, -9.80), (0.0, 0.0, -8.85), (0.0, 0.0, -9.81)])
r, c = run2("sensor_accel", [PEER_A, OK_A], 1, {0: 400, 1: 400, 2: 400}, fn=st.test_accel)
check("互差离群只作 WARN，且不触发复读（同一次快照即可定性离群）",
      r.status == TestStatus.WARN and "同板离群" in r.message
      and sum(1 for x in c.calls if x.startswith("listener")) == 1,
      f"{r.status} | {r.message} | {c.calls}")

# nan/inf 也先复读：单次转换异常有可能是瞬时，两轮都 nan 才是驱动读不到有效值
NAN_A = accel_text([(float("nan"), 0.0, -9.80)])
r, c = run2("sensor_accel", [NAN_A, NAN_A], 0, {0: 400}, fn=st.test_accel)
check("两轮都 nan → FAIL 判该路异常",
      r.status == TestStatus.FAIL and "非有限值" in r.message, f"{r.status} | {r.message}")
r, c = run2("sensor_accel", [NAN_A, accel_text([(0.0, 0.0, -9.81)])], 0, {0: 400},
            fn=st.test_accel)
check("单轮 nan、复读正常 → 不判器件", r.status == TestStatus.WARN,
      f"{r.status} | {r.message}")

# 气压计：量程与两路差同规则
r, c = run2("sensor_baro", [baro_text([20000.0]), baro_text([20000.0])], 0, {0: 23},
            fn=st.test_baro)
check("气压两轮都量程外 → FAIL 且写明两次现采",
      r.status == TestStatus.FAIL and "两次独立现采均超差" in r.message,
      f"{r.status} | {r.message}")
r, c = run2("sensor_baro", [baro_text([20000.0]), baro_text([101325.0])], 0, {0: 23},
            fn=st.test_baro)
check("气压首超差复读正常 → WARN 不判器件",
      r.status == TestStatus.WARN and "未复现不判器件" in r.message,
      f"{r.status} | {r.message}")

# 温度（判据 R13）：温度只是辅助字段，**单独**越界不再判器件、也不再进复读。
# 旧版会因 -185℃ 这种单字段异常让整路判 FAIL，而温度通道异常与轴数据是否可用
# 是两件事；只有与轴异常同批出现时才作为「同一颗芯片」的佐证并入 FAIL。
HOT_G = gyro_text([(0.004, 0.001, 0.002)], temp=200)
NORM_G = gyro_text([(0.004, 0.001, 0.002)])
r, c = run2("sensor_gyro", [HOT_G, HOT_G], 0, {0: 400})
check("温度单独越界 → WARN 不判器件",
      r.status == TestStatus.WARN and "温度读数异常" in r.message
      and "不判器件" in r.message, f"{r.status} | {r.message}")
check("温度单独越界不触发复读（复读只对能判器件的量级类有效）",
      sum(1 for x in c.calls if x.startswith("listener")) == 1, str(c.calls))
r, c = run2("sensor_gyro", [HOT_G, NORM_G], 0, {0: 400})
check("温度越界只出现一次 → 同样只 WARN，且不因「未复现」升级/降级",
      r.status == TestStatus.WARN and "温度读数异常" in r.message,
      f"{r.status} | {r.message}")
HOT_BAD_G = gyro_text([(0.180, -0.030, 0.010)], temp=-185.3)
r, c = run2("sensor_gyro", [HOT_BAD_G, HOT_BAD_G], 0, {0: 400})
check("温度与轴异常同批 → FAIL，温度作为「同源」佐证（不再单独成因）",
      r.status == TestStatus.FAIL and "静止零偏超差" in r.message
      and "同批温度读数" in r.message and "同源" in r.message,
      f"{r.status} | {r.message}")

MISSING_Z = """TOPIC: sensor_gyro 1 instances
Instance 0:
 sensor_gyro
    timestamp: 1000000 (0.001000 seconds ago)
    x: 0.001
    y: 0.001
    temperature: 37.5
    error_count: 0
"""
r, c = run2("sensor_gyro", [MISSING_Z, MISSING_Z], 0, {0: 400})
check("两轮都缺 z 字段 → FAIL",
      r.status == TestStatus.FAIL and "缺少 x/y/z" in r.message
      and "两次独立现采均异常" in r.message, f"{r.status} | {r.message}")
r, c = run2("sensor_gyro", [MISSING_Z, NORM_G], 0, {0: 400})
check("缺字段只出现一次（串口截断）→ WARN 不判器件",
      r.status == TestStatus.WARN and "未复现不判器件" in r.message,
      f"{r.status} | {r.message}")

NO_P = """TOPIC: sensor_baro 1 instances
Instance 0:
 sensor_baro
    timestamp: 1000000 (0.001000 seconds ago)
    temperature: 37.5
    error_count: 0
"""
r, c = run2("sensor_baro", [NO_P, NO_P], 0, {0: 23}, fn=st.test_baro)
check("气压两轮都缺 pressure → FAIL",
      r.status == TestStatus.FAIL and "缺少 pressure" in r.message
      and "两次独立现采均异常" in r.message, f"{r.status} | {r.message}")
r, c = run2("sensor_baro", [NO_P, baro_text([101325.0])], 0, {0: 23}, fn=st.test_baro)
check("气压缺字段只出现一次 → WARN 不判器件",
      r.status == TestStatus.WARN and "未复现不判器件" in r.message,
      f"{r.status} | {r.message}")

print("\n== 9. 源码纪律：旧阈值名与「只报实测值不报阈值」不得回潮 ==")
src = open("sensor_tests.py", encoding="utf-8").read()
check("旧常量 GYRO_STATIC_MAX 已删除", "GYRO_STATIC_MAX" not in src)
check("旧常量 ACCEL_TOL 已删除", "ACCEL_TOL" not in src.replace("ACCEL_SUSPECT_TOL", "")
      .replace("ACCEL_FAIL_TOL", ""))
check("阈值来源写明「出厂不做校准」", "出厂不做校准" in src or "出厂不校准" in src)
check("写明 listener 读的是驱动原始输出", "驱动原始输出" in src)
check("可疑线与超差线都定义了常量",
      "GYRO_BIAS_SUSPECT" in src and "GYRO_BIAS_MAX" in src
      and "ACCEL_SUSPECT_TOL" in src and "ACCEL_FAIL_TOL" in src)
check("加速度计互差判据存在", "ACCEL_PEER_TOL" in src)
check("互差按「偏离 1 g 的幅度」对照，不是模长直接互差",
      "abs(n - ACCEL_G)" in src and "abs(norm - med) > ACCEL_PEER_TOL" not in src)

print("\n== 10. 与校准无关的项（GPS / 电池）：只判「有没有有效读数」，nan 不许落到比较运算 ==")


def batt_text(volt, current=0.5, age="0.050000"):
    return ("TOPIC: battery_status 1 instances\n\nInstance 0:\n battery_status\n"
            f"    timestamp: 1000000 ({age} seconds ago)\n"
            f"    voltage_v: {volt}\n    current_a: {current}\n"
            "    temperature: 30.0\n    remaining: 0.8\n")


def gps_text(age="0.200000", fix=3, sats=12):
    return ("TOPIC: sensor_gps 1 instances\n\nInstance 0:\n sensor_gps\n"
            f"    timestamp: 1000000 ({age} seconds ago)\n"
            f"    gps_timestamp: 1234567\n    fix_type: {fix}\n"
            f"    satellites_visible: {sats}\n    dead_reckoning: 0\n")


def plain(topic, text, rates, fn, instance=None):
    st.clear_sensor_cache()
    conn = FakeConn({f"listener {topic}": text}, rates={topic: rates})
    return fn(conn, instance) if instance is not None else fn(conn), conn


r, _ = plain("battery_status", batt_text(12.34), {0: 10}, st.test_battery)
check("接上电源、电压 12.34 V → PASS（BATT_* 系数不参与判定）",
      r.status == TestStatus.PASS and "12.34" in r.message, f"{r.status} | {r.message}")
r, _ = plain("battery_status", batt_text("nan"), {0: 10}, st.test_battery)
check("电压 nan → FAIL 且点名非有限值（不许因 nan<0.5 为 False 而 PASS）",
      r.status == TestStatus.FAIL and "非有限值" in r.message, f"{r.status} | {r.message}")
r, _ = plain("battery_status", batt_text(0.10), {0: 10}, st.test_battery)
check("电压 0.10 V → FAIL 读数无效", r.status == TestStatus.FAIL, f"{r.status} | {r.message}")
r, _ = plain("battery_status", batt_text(12.34, age="9.000000"), {0: 10}, st.test_battery)
check("电压正常但 9 s 没更新 → FAIL 不新鲜", "不新鲜" in r.message, r.message)

r, _ = plain("sensor_gps", gps_text(), {0: 5}, st.test_gps, 0)
check("GPS 在位并以 5 Hz 更新 → PASS（室内无定位不判坏）",
      r.status == TestStatus.PASS and "定位类型" in r.message, f"{r.status} | {r.message}")
r, _ = plain("sensor_gps", gps_text(fix=0, sats=0), {0: 5}, st.test_gps, 0)
check("无定位（fix=0）仍 PASS：定位质量不作为硬件判据",
      r.status == TestStatus.PASS, f"{r.status} | {r.message}")
r, _ = plain("sensor_gps", gps_text(age="6.000000"), {0: 5}, st.test_gps, 0)
check("6 s 没有新帧 → FAIL 不新鲜", r.status == TestStatus.FAIL, f"{r.status} | {r.message}")
r, _ = plain("sensor_gps", gps_text(), {0: 0.5}, st.test_gps, 0)
check("发布率 0.5 Hz → FAIL（掉速与校准无关）", "发布率" in r.message, r.message)

print("\n== 11. 源码纪律（判据 R9）：判器件的超差不许拿单次快照下结论 ==")
check("内容判定独立成函数，便于强制复采", "def _content_judge" in src and "def _baro_content" in src)
check("复读走 force（丢弃传感器缓存后现采）",
      src.count("force=True") >= 3 and "_sensor_cache.pop" in src)
check("两轮均超差才 FAIL，文案并排给出两轮读数", "两次独立现采均超差" in src)
check("不复现一律降级为 WARN，不判器件", "未复现不判器件" in src)
check("复读失败时如实标注只有一次快照", "复读采样失败" in src)
check("温度越界/字段缺失同样先复读（不只量级类）",
      "def _needs_confirm" in src and "温度读数异常" in src
      and 'p.startswith("缺少 x/y/z")' in src and 'p.startswith("缺少 pressure")' in src)
check("健康件不多花时间：只在超差时才复采",
      src.count("_sample_topic(conn, topic, force=True)") == 1
      and src.count("_sample_topic(conn, \"sensor_baro\", force=True)") == 1)
check("nan/inf 也给读数摘要（信息栏不出现空读数）", "非有限值，无有效读数" in src)

print("\n== 12. 器件身份可追溯（判据 R11）：FAIL/WARN 必须点到物理器件 ==")
# 产线实拍（2026-10-23，构建 18:43）暴露两个问题：
#   ① 项目名 `IMU#2` 是 1 基，而「同板其它路 #0/#2」是 0 基，同一句话里两种基，
#      看着像「同一路既 0.0701 又 0.0125」，操作员无法判断到底是哪路；
#   ② 全条消息没有一个 device_id，无法复核「是不是同一颗器件在反复坏」，也无法
#      和历史轮次对齐（实例号会随机型/驱动启动顺序变，尤其恢复默认配置之后）。
check("WARN 详情带 device_id 与总线（Type 0x26@SPI:2）",
      "器件 2490386（Type 0x26@SPI:2）" in r1.message, r1.message)
check("WARN 详情明确写出 error_count（0 也要写，不能靠不打印表达「没有」）",
      "error_count=0" in r1.message, r1.message)
check("同板对照与项目名同基（1 基 #1/#3，0 基 #0 不再出现）",
      "#1=" in r1.message and "#3=" in r1.message and "#0=" not in r1.message,
      r1.message)
check("对照路各带自己的 device_id（离群对照可复核到芯片）",
      "[6684698]" in r1.message and "[2752522]" in r1.message, r1.message)

MAG_DEAD = """
TOPIC: sensor_mag
 sensor_mag
    timestamp: 21000123 (0.000900 seconds ago)
    device_id: 4395041 (Type: 0x43, I2C:4 (0x10))
    x: 0.05142
    y: 0.04783
    z: -0.00801
    temperature: nan
    error_count: 0
"""
rmag, _ = plain("sensor_mag", MAG_DEAD, {0: 20}, st.test_mag, 0)
check("磁量级越界详情点名器件与总线（Type 0x43@I2C:4 0x10）",
      "器件 4395041（Type 0x43@I2C:4）" in rmag.message, rmag.message)
check("磁量级越界按 R14 只作说明（PASS + 不判器件 + 要精度就做 6 面校准）",
      rmag.status == TestStatus.PASS and "不判器件" in rmag.message
      and "6 面" in rmag.message, f"{rmag.status} | {rmag.message}")
check("复读并排显示两轮读数时同样带器件身份",
      src.count("_dev_tag(s)") >= 1 and "def _dev_tag" in src)

r_nodev = run("sensor_gyro", "gyro",
              gyro_text([(0.004, 0.005, -0.012), (-0.03, 0.02, 0.066),
                         (0.02, -0.027, 0.003)]), 1, {0: 400, 1: 404, 2: 400})
check("listener 没回显 device_id 时如实写「器件号未回显」，不留空也不猜",
      "器件号未回显" in r_nodev.message, r_nodev.message)
rexist, _ = plain("sensor_mag", MAG_DEAD, {1: 20}, st.test_mag, 0)
check("实例不存在时同时给出 0 基实例号与 1 基项目名（两边都对得上）",
      "uorb 实例 0（=项目名 #1）不存在" in rexist.message, rexist.message)
check("序号基统一的理由写进判据源码", "与项目名同基的 1 基序号" in src)
check("器件身份为什么要进信息栏，源码里有专段说明",
      "把一路读数钉到**物理器件**" in src or "物理器件" in src)

print("\n== 13. 磁力计：raw 模长越界只作说明，不再报 WARN（判据 R14）==")
# 产线 2026-10-24 反馈原话：「磁力计比较容易收到干扰，因此基本所有的磁力计在某个
# 方向都会报 warn」，随附一条实测（|m|=0.0830 G、error_count=0、20 Hz、器件 4395041）。
# 物理原因：listener 读的是驱动 raw，未扣硬磁偏置——raw 是「地磁（随朝向转）+
# 板载硬磁偏置（随板固定）」的**矢量和**，所以同一颗好芯片的 |m| 随摆放朝向就能在
# 0.07~0.42 G 间变（本板 6 次实测：0.0706 / 0.0830 / 0.1683 / 0.1821 / 0.2420 /
# 0.3989，全部 error_count=0、实例在位、20 Hz）。一条每个方向都亮的警告等于没有警告。
# → 越界且器件证据正常：PASS + 说明（不判器件、要精度做 6 面校准）。
# 仍判器件的只剩：① 打端点 ≥±13 G（BMM150 固定量程）② 塌陷 <0.02 G
#   ③ error_count>0 叠加越界 ④ nan/inf ⑤ 实例不在位 ⑥ 发布率不达标。


def mag_block(x, y, z, ec=0, did=4395041, temp="nan"):
    return (f"\nTOPIC: sensor_mag\n sensor_mag\n"
            f"    timestamp: 769536629 (0.020926 seconds ago)\n"
            f"    device_id: {did} (Type: 0x43, I2C:4 (0x10))\n"
            f"    x: {x}\n    y: {y}\n    z: {z}\n"
            f"    temperature: {temp}\n    error_count: {ec}\n")


def mag_run(text, rates=None, dmesg=None):
    st.clear_sensor_cache()
    conn = FakeConn({"listener sensor_mag": text},
                    rates={"sensor_mag": rates or {0: 20}}, dmesg=dmesg)
    return st.test_mag(conn, 0), conn


MAG_LOW_EC0 = mag_block(0.05142, 0.04783, -0.00801, ec=0)
MAG_LOW_EC7 = mag_block(0.05142, 0.04783, -0.00801, ec=7)
MAG_OK_TODAY = mag_block(0.15508, 0.08123, -0.04580, ec=0)
# 产线报告原文那条：X=0.0256, Y=-0.0073, Z=-0.0786（|m|=0.0830）
MAG_USER = mag_block(0.0256, -0.0073, -0.0786, ec=0)

p13, c13 = mag_run(MAG_USER)
check("产线实拍那条（|m|=0.0830、error_count=0）→ PASS，不再是 WARN",
      p13.status == TestStatus.PASS, f"{p13.status} | {p13.message}")
check("PASS 的说明里如实印出实测模长与判定区间（不藏证据）",
      "|m|=0.0830" in p13.message and "0.1~1.5" in p13.message, p13.message)
check("说明写明器件三项证据正常",
      "error_count=0" in p13.message and "实例在位" in p13.message
      and "发布率达标" in p13.message, p13.message)
check("说明写明「场/姿态的证据、不是芯片证据」且不判器件",
      "不是芯片证据" in p13.message and "不判器件" in p13.message, p13.message)
check("说明给出要精度时的下一步（6 面场校准）", "6 面" in p13.message, p13.message)
check("模长越界不触发复读（健康件不多花串口时间）",
      c13.calls.count("listener sensor_mag") == 1, str(c13.calls))

p13b, _ = mag_run(MAG_LOW_EC0)
check("台架板 0.0707（同一颗 bmm150）→ 同样 PASS + 说明",
      p13b.status == TestStatus.PASS and "|m|=0.0707" in p13b.message,
      f"{p13b.status} | {p13b.message}")

f13, c13b = mag_run(MAG_LOW_EC7)
check("同一模长但 error_count=7 → 判器件 FAIL（R12 保留）",
      f13.status == TestStatus.FAIL and "判该路器件" in f13.message,
      f"{f13.status} | {f13.message}")
check("FAIL 将 error_count 作为器件级证据原文印出",
      "error_count=7" in f13.message and "失败 7 次" in f13.message, f13.message)
check("error_count>0 这条也不复读（依据是累计计数，不是瞬时快照）",
      c13b.calls.count("listener sensor_mag") == 1, str(c13b.calls))

p13c, _ = mag_run(MAG_OK_TODAY)
check("区间内（|m|=0.181）→ PASS 且不带越界说明",
      p13c.status == TestStatus.PASS and "|m|=0.1810" in p13c.message
      and "在宽区间" not in p13c.message, f"{p13c.status} | {p13c.message}")
check("区间本身没为了消警告而改：MAG_MIN/MAG_MAX = 0.10 / 1.50",
      st.MAG_MIN == 0.10 and st.MAG_MAX == 1.50,
      f"{st.MAG_MIN} / {st.MAG_MAX}")

DMG_HIT = ("INFO [ekf2] ok\nWARN  [health_and_arming_checks] Preflight Fail: "
           "Strong magnetic interference\nWARN  [load_mon] dataman low on stack")
w13d, _ = mag_run(MAG_USER, dmesg=DMG_HIT)
check("dmesg 里真有固件磁场受扰告警 → 写进说明（状态仍 PASS）",
      w13d.status == TestStatus.PASS
      and "Strong magnetic interference" in w13d.message
      and "estimatorCheck.cpp" in w13d.message, f"{w13d.status} | {w13d.message}")
w13n, _ = mag_run(MAG_USER, dmesg="INFO  [mavlink] mode: Normal")
check("dmesg 里没有该告警时不编造固件佐证（也不反过来说「固件没报」）",
      "Strong magnetic" not in w13n.message and "固件没" not in w13n.message,
      w13n.message)

r13nan, c13n = mag_run(mag_block("nan", 0.04783, -0.00801, ec=0))
check("磁读数 nan → FAIL（nan 是驱动无有效转换，不是场弱）",
      r13nan.status == TestStatus.FAIL and "非有限值" in r13nan.message,
      f"{r13nan.status} | {r13nan.message}")
check("nan 先复读一次再判（与陀螺/加计同一条 R9 纪律）",
      c13n.calls.count("listener sensor_mag") == 2
      and "两次独立现采均无效" in r13nan.message,
      f"{c13n.calls} | {r13nan.message}")

r13rail, c13r = mag_run(mag_block(12.9000, 0.0500, 0.0500, ec=0))
check("某轴 ≥±13 G（BMM150 固定量程端点）→ 按 clipping 判器件 FAIL",
      r13rail.status == TestStatus.FAIL
      and "打满量程（clipping）" in r13rail.message,
      f"{r13rail.status} | {r13rail.message}")
check("端点判定先复读：两次都在端点才 FAIL",
      "两次独立现采均超差" in r13rail.message
      and c13r.calls.count("listener sensor_mag") == 2,
      f"{c13r.calls} | {r13rail.message}")

MAG_COLLAPSE = mag_block(0.0010, 0.0020, 0.0015, ec=0)
r13col, c13c = mag_run(MAG_COLLAPSE)
check("模长塌陷（|m|≈0.0027 < 0.02 Ga）→ 判器件 FAIL",
      r13col.status == TestStatus.FAIL and "读数塌陷" in r13col.message,
      f"{r13col.status} | {r13col.message}")
check("塌陷也要复读（单次转换坏值不算）",
      c13c.calls.count("listener sensor_mag") == 2, str(c13c.calls))
r13col2, _ = mag_run([MAG_COLLAPSE, MAG_OK_TODAY])
check("塌陷只出现一次、复读正常 → WARN 不判器件",
      r13col2.status == TestStatus.WARN and "未复现不判器件" in r13col2.message,
      f"{r13col2.status} | {r13col2.message}")

r13rate, _ = mag_run(MAG_OK_TODAY, rates={0: 5})
check("发布率不达标仍 FAIL（速率层是器件级证据，不受 R14 影响）",
      r13rate.status == TestStatus.FAIL and "发布过慢" in r13rate.message,
      f"{r13rate.status} | {r13rate.message}")

check("旧说法「超出即为器件/总线异常，不是校准问题」已从判据源码里消失",
      "超出即为器件/总线异常" not in src, "仍在 sensor_tests.py 里")
check("R12 的取证依据仍写进源码（error_count 才是器件证据、累计计数）",
      "累计计数" in src and "0.0706" in src)
check("R14 的两个器件级门写在源码里（塌陷 0.02 G / 端点 ±13 G）",
      "MAG_COLLAPSE_MIN" in src and "MAG_RAIL = 13.0" in src)
check("旧 R12 的「越界即 WARN + 三条处置」文案已删除",
      "故不判器件。处置：① 把飞控与外接罗盘移离" not in src, "仍在 sensor_tests.py 里")
check("R14 的物理依据写进源码（地磁 + 硬磁偏置是矢量相加）",
      "矢量相加" in src and "0.0830" in src)
check("说明类结果有独立出口（notes 不改变状态）",
      "notes  —— 只作说明" in src
      and 'msg += "；" + "；".join(notes)' in src)

print("\n== 14. 量程端点/clipping 与加计互差降级（判据 R13）==")
# 台架板 2026-10-24 实拍（_r13_state_evidence.txt，COM4，判据 R12 构建 12:09）：
#   陀螺 IMU#2 三轴恒为 34.90552 rad/s = 32767×2000/32768 dps = ±2000 dps 端点，
#   clip_counter=[20,20,20]/samples=20（本批每个样本都打端点）、T=-185.3261℃、
#   error_count=0、驱动 bad_transfer/fifo_empty/fifo_overflow 全 0，
#   且 dmesg 在连刷 `WARN [vehicle_imu] Gyro 1 clipping, not safe to fly!`。
# → 这是**真 clipping**（芯片陀螺通道坏），不是零偏；文案必须按 clipping 定性。
# 加计 IMU#2 |a|=9.168（偏 0.642=65 mg）、同板互差 0.626，旧版判 FAIL；
# 65 mg 仍在 ZGA 上限 ±80~150 mg 内 → R13 降为 WARN。


def gyro_rail_text(x="34.90552", y="34.90552", z="34.90552",
                   clip="[20, 20, 20]", samples=20, temp="-185.3261"):
    """三路陀螺，中间那路（uorb 实例 1 = IMU#2）按台架板实拍注入。"""
    return f"""
TOPIC: sensor_gyro 3 instances

Instance 0:
 sensor_gyro
    timestamp: 9150243 (0.001201 seconds ago)
    device_id: 6684698 (Type: 0x66, SPI:3 (0x00))
    x: 0.00468
    y: -0.00596
    z: -0.01257
    temperature: nan
    error_count: 0
    clip_counter: [0, 0, 0]
    samples: 5

Instance 1:
 sensor_gyro
    timestamp: 9165318 (0.001449 seconds ago)
    device_id: 2490386 (Type: 0x26, SPI:2 (0x00))
    x: {x}
    y: {y}
    z: {z}
    temperature: {temp}
    error_count: 0
    clip_counter: {clip}
    samples: {samples}

Instance 2:
 sensor_gyro
    timestamp: 9177924 (0.001056 seconds ago)
    device_id: 2752522 (Type: 0x2A, SPI:1 (0x00))
    x: 0.02010
    y: -0.02716
    z: 0.00279
    temperature: 44.93750
    error_count: 1
    clip_counter: [0, 0, 0]
    samples: 4
"""


def vec_run(texts, topic, rate, instance, dmesg=None, fn=None):
    st.clear_sensor_cache()
    conn = FakeConn({f"listener {topic}": texts}, hw="0x003",
                    rates={topic: rate}, dmesg=dmesg)
    return (fn or (st.test_gyro if topic == "sensor_gyro" else st.test_accel))(
        conn, instance), conn


RAIL_G = gyro_rail_text()
CLIP_DMESG = "WARN  [vehicle_imu] Gyro 1 clipping, not safe to fly!\n"
r, c = vec_run([RAIL_G, RAIL_G], "sensor_gyro", {0: 400, 1: 393, 2: 399},
               1, dmesg=CLIP_DMESG)
check("三轴打 ±2000 dps 端点 + clip=[20,20,20]/20 → FAIL 判该路器件",
      r.status == TestStatus.FAIL, f"{r.status} | {r.message}")
check("文案按「打满量程（clipping）」定性", "打满量程（clipping）" in r.message, r.message)
check("文案点明「这不是零偏」，不再写「静止零偏超差」",
      "这不是零偏" in r.message and "静止零偏超差" not in r.message, r.message)
check("文案印出 clip_counter 与 samples，并说明三轴每样本都打端点",
      "clip_counter=[20, 20, 20]/20" in r.message
      and "三轴每个样本都打端点" in r.message, r.message)
check("clipping 判器件同样走两次独立现采",
      sum(1 for x in c.calls if x.startswith("listener")) == 2, str(c.calls))
check("温度 -185.3℃ 与轴异常同批 → 作为同源佐证并入 FAIL",
      "同批温度读数" in r.message and "同源" in r.message, r.message)
check("dmesg 里确有固件告警 → 引用 vehicle_imu 的独立判据",
      "固件 vehicle_imu 也在报「Gyro 1 clipping, not safe to fly!」" in r.message,
      r.message)

r, c = vec_run([RAIL_G, RAIL_G], "sensor_gyro", {0: 400, 1: 393, 2: 399}, 1)
check("dmesg 里没有该告警 → 不编造固件佐证",
      "也在报" not in r.message, r.message)

# 端点值但驱动没记到 clipping：更像数据通路返回端点/哨兵值，文案必须换一种说法
SENT_G = gyro_rail_text(clip="[0, 0, 0]", temp="37.5")
r, c = vec_run([SENT_G, SENT_G], "sensor_gyro", {0: 400, 1: 393, 2: 399}, 1, dmesg=CLIP_DMESG)
check("端点值但 clip=0 → 判读数无效，不冒充 clipping 器件结论",
      r.status == TestStatus.FAIL and "落在量程端点" in r.message
      and "读数无效" in r.message and "打满量程" not in r.message, r.message)
check("该分支也不再引用 clipping 的固件佐证（避免自相矛盾）",
      "也在报" not in r.message, r.message)

# 加速度计：产线实拍 IMU#2 |a|=9.168，同板 9.79 → 65 mg 离群只 WARN
ACC_SUSPECT = accel_text([(0.0, 0.0, -9.79), (0.0, 0.0, -9.168), (0.0, 0.0, -9.79)])
r, c = vec_run([ACC_SUSPECT, ACC_SUSPECT], "sensor_accel",
               {0: 200, 1: 393, 2: 399}, 1, fn=st.test_accel)
check("产线实拍 9.168（65 mg）→ WARN 不判器件（旧版误判 FAIL）",
      r.status == TestStatus.WARN, f"{r.status} | {r.message}")
check("文案给出偏离量 0.642 与 65 mg 的换算", "0.642" in r.message and "65 mg" in r.message,
      r.message)
check("WARN 不触发复读（离群由同一瞬时快照定性）",
      sum(1 for x in c.calls if x.startswith("listener")) == 1, str(c.calls))

ACC_BAD = accel_text([(0.0, 0.0, -9.80), (0.0, 0.0, -8.50), (0.0, 0.0, -9.81)])
r, c = vec_run([ACC_BAD, ACC_BAD], "sensor_accel", {0: 200, 1: 393, 2: 399}, 1,
               fn=st.test_accel)
check("|a|=8.50（绝对偏 1.31 > 1.0）→ 仍 FAIL 判器件",
      r.status == TestStatus.FAIL and "静置模长超差" in r.message,
      f"{r.status} | {r.message}")

NORM3 = gyro_text([(0.004, 0.001, 0.002), (0.002, 0.001, 0.002), (0.02, -0.027, 0.003)])
r, c = vec_run([NORM3], "sensor_gyro", {0: 400, 1: 404, 2: 400}, 1)
check("正常路径 PASS，且信息栏带上 clip=[0, 0, 0]/20（便于复核不是 clipping）",
      r.status == TestStatus.PASS and "clip=[0, 0, 0]/20" in r.message,
      f"{r.status} | {r.message}")

print("\n== 15. 源码纪律（判据 R13）：端点值必须按证据定性 ==")
check("量程端点阈值独立成常量（不拿零偏阈值代替）",
      "GYRO_RAIL" in src and "ACCEL_RAIL" in src
      and "math.radians(2000.0)" in src and "16.0 * 9.80665" in src)
check("clip_counter 与 samples 确实从 listener 解析进快照",
      'clip_counter:' in src and 'samples:' in src and 's["clip"]' in src)
check("clipping 依据（clip_counter 是本批计数、不是累计）写进源码",
      "本批样本" in src or "不是累计" in src)
check("旧写法「同向零偏」不再作为互差判 FAIL 的理由",
      "同向" not in src.split("def _content_judge")[1].split("def _judge_vec_sensor")[0])
check("加计互差注释明确写 WARN、不判器件", "同板互差只作 WARN" in src)

print(f"\n{'='*56}\n通过 {n_ok} 项，失败 {n_bad} 项")
if n_bad:
    print("存在未通过断言，禁止打包 exe")
    sys.exit(1)
print("全部断言通过：传感器合理性一律按未校准 raw 判定，两级阈值 + 同板互差")
