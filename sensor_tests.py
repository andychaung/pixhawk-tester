"""
Pixhawk v6x 传感器检测 —— 实例判定版（uorb top + listener 快照）

裸板无外部基准，测不了精度，用四层判据逼近"器件完全正常"：
  ① 存在性：勾选 N 路就有 N 路实例（uorb top 实例表为权威清单）
  ② 活性：  uorb top RATE = 内核 2s 窗口统计的真实发布率 + listener 快照数据新鲜度
  ③ 合理性：静止物理约束（陀螺零偏量级 / 重力模长 / 磁场宽区间 / 气压量程）
  ④ 一致性：双气压互比；error_count 增长提示

合理性一律按**未校准的原始数据**判定（2026-10-23 确认：产线出厂不做校准）：
  listener 读到的就是驱动 raw 值，校准量在 vehicle_imu 下游才叠加，所以 raw 零偏、
  零重力误差本来就在数据里，不能拿「校准后应接近 0」当判据。每项分两级——
  「可疑」给 WARN（提示静置复测，不判硬件坏），只有超出任何在规格内的料才给 FAIL。
  未校准下绝对值只能抓量级，因此同时给出**同板其它路的对照值/中位数**：
  同一次快照、同一静止状态下只有这一路离群，就排除了「板子在动」「整体没校准」。

重要（2026-10-21 板上实测确立的机制）：
  - listener -n N 流模式只打印 instance 0 的更新流（Subscription 默认实例 0），
    低频/后启动实例一条都采不到 → 实例发现必须用快照模式（不带 -n）
  - 流模式测得的"刷新率"受 57600 串口打印限速（400Hz IMU 只能测出 ~80Hz），
    是假率 → 真实发布率必须用 uorb top 的 RATE 列

刷新率阈值：按 硬件版本 × 每路实例 逐路判定（同一块板上各路真实发布率相差
一倍以上，统一类别阈值会漏掉掉速故障——标称 400Hz 的陀螺仪跑 100Hz 时
50Hz 类别阈值仍会 PASS）。阈值 = 合格板实测标称值（uorb top RATE）× 0.8。
版本识别：`ver all` 的 HW FMUM ID（如 0x003，整会话缓存）。
0x003 版本：gyro 400→320、accel 200/400→160/320、mag 20→16、baro 23→18。
未知版本（或该版本该路未收录）回退类别阈值：陀螺仪 50 / 加速度计 50 /
磁力计 16 / 气压计 18，并且**只给 WARN 不给 PASS**——50Hz 的兜底阈值遇上
「实际该跑 400Hz 却只跑 100Hz」的掉速故障仍然会放行，用它得出「合格」结论
就是虚假数据；WARN 里写明按保守阈值判定，由人决定是否复测。

全项复核（2026-10-23，判据 R9）——本模块每条判据在「出厂不校准」的板上是否都成立：
  ① 存在性、② 刷新率：来自内核 uorb top，与校准无关。速率标称也不依赖参数已加载：
     `IMU_GYRO_RATEMAX` 的**固件编译默认就是 400**（src/modules/sensors/
     vehicle_angular_velocity/imu_gyro_parameters.c:140），所以「参数包半截 + 无 SD 备份
     → 跑默认值」的板子照样是 400 Hz，不会因没加载参数被误判掉速。
  ③ 合理性：全部按 raw 两级判（见上一节）。且判定量本身与摆放姿态/SENS_BOARD_ROT 无关：
     加速度计取模长、陀螺取各轴绝对值最大者，二者在正交旋转变换下不变（max|分量| 是
     按最坏单轴与 datasheet 的逐轴 ZRO 对表；同时把 ‖ω‖ 一并印出供复核）。
  ④ 一致性：同板互差用的是 dev=||a|−g| 的中位数差，同一次快照内比较，不受校准影响。
  新增：合理性/量程超差**必须先现采复读确认**才判器件——未校准 raw 的量级对搬运、碰板、
  旁边过工具、磁铁靠近都敏感，一次快照就判坏件会把好板报成坏板。同组三路共用一次快照
  是为了让互差对照严格成立，但代价是「两次读数」可能来自同一瞬时，所以复读走 force。
"""

import math
import re
import statistics
import time

from test_framework import TestResult, TestStatus
from connection import PixhawkConnection

# 类别兜底阈值（Hz）—— 读不到硬件版本时使用（保守）
FALLBACK_RATE_MIN = {
    "gyro": 50.0,
    "accel": 50.0,
    "mag": 16.0,
    "baro": 18.0,
}

# 每硬件版本 × 每路实例的刷新率下限（Hz）
# 键 = HW FMUM ID（`ver all` 读取）
# 0x003 版本合格板传感器方案（2026-10-22 板上 device_id 归因 + 固件代码核对）：
#   gyro:  BMI088(SPI3) 400 / ICM42688P(SPI2) 400 / ICM42670P(SPI1) 400
#          —— 三路均由参数 IMU_GYRO_RATEMAX=400 决定
#          (imu_gyro_parameters.c: PARAM_DEFINE_INT32(IMU_GYRO_RATEMAX, 400)，
#          各 FIFO IMU 驱动 ConfigureSampleRate(get_max_rate_hz()))
#   accel: BMI088 200 / ICM42688P 400 / ICM42670P 400（多轮实测稳定）
#   mag:   BMM150 内置 I2C（非 IST8310；IST8310 是 GPS1 座外部罗盘，未接属正常）
#          单次测量轮询模式 → 20Hz
#   baro:  BMP388 ×2（I2C 0x77/0x76）_measure_interval=43300us(osr 16X/2X) → 23.1Hz
# 下限 = 标称 × 0.8，容忍 2s 窗口统计抖动，抓住掉速故障
RATE_BASELINES = {
    "0x003": {
        "sensor_gyro":  {0: 320, 1: 320, 2: 320},
        "sensor_accel": {0: 160, 1: 320, 2: 320},
        "sensor_mag":   {0: 16},
        "sensor_baro":  {0: 18, 1: 18},
    },
}


def _rate_min_for(conn, topic, instance, kind):
    """逐路阈值：先按 HW FMUM ID 查 RATE_BASELINES，未收录则回退类别值。

    返回 (下限 Hz, 依据)。依据为 'baseline' 时是按本版本该路的标称值判定；
    为 'fallback' 时说明版本没识别或该版本/该路没收录标称值，只能用保守类别
    阈值——此时不能报「PASS（达标）」，只能报「WARN（按保守阈值判的）」。
    """
    ver = conn.get_hw_version()
    if ver:
        v = RATE_BASELINES.get(ver, {}).get(topic, {}).get(instance)
        if v is not None:
            return v, "baseline"
    return FALLBACK_RATE_MIN[kind], "fallback"

# 合理性阈值 —— 一律按「出厂不做校准」的原始数据设定（2026-10-23 确认产线流程）
#
# 为什么必须按未校准判：`listener sensor_gyro` / `listener sensor_accel` / `listener sensor_mag`
# 读到的是 **PX4 驱动原始输出**，校准量在下游才叠加（逐处源码核对，非推断）：
#   src/modules/sensors/vehicle_imu/VehicleIMU.cpp:546 `_gyro_calibration.Correct(delta_angle/…)`
#   src/modules/sensors/vehicle_imu/VehicleIMU.cpp:558 `_accel_calibration.Correct(delta_velocity/…)`
#   src/lib/sensor_calibration/{Gyroscope,Accelerometer,Magnetometer}.hpp（namespace calibration）：
#       Correct(data) = _rotation * ((data − _thermal_offset − _offset) .* _scale)
#   src/lib/drivers/magnetometer/PX4Magnetometer.cpp:65-79 组包后直接 publish sensor_mag，
#       驱动侧完全不碰 CAL_MAG*（全树只有 ekf2 / commander 用 Magnetometer::Correct）
# 所以 raw 里的零偏 / 零重力误差 / 灵敏度误差本来就在本工具采到的数里，拿「校准后应接近 0」
# 当判据 = 拿一个不存在的前提判硬件。
# 台架板参数现场（2026-10-23 15:14，_uncal_params_evidence.txt，一律用通配符读取）：
#   CAL_ACC0_ID = 0、CAL_ACC2_ID = 0，XOFF = 0，XSCALE = 1 → 这两路加速度计从未校准；
#   CAL_ACC1_ID = 2490386（存过），但三路 XSCALE 全 = 1 → 灵敏度从未被修正过；
#   CAL_GYRO0/1/2_ID 均非 0（三路陀螺都做过静置校准，CAL_GYRO1_ZOFF = 0.0617 就在 raw 里）；
#   CAL_MAG0_ID = 4395041、OFF = 0.26/−0.19/0.16、CAL_MAG_SIDES = 63（磁做过 6 面场校准）。
# → 判据必须在「校准过」和「没校准」两种板上都成立。本工具读的是 raw 话题，板子存没存校准
#   不改变 raw 数值，所以一律按未校准的宽容差判；这不会放松对真坏件的判定，因为坏件的
#   特征是「相对 1 g 的量级错差」和「相对同板其它路的离群」，两者都与校准状态无关。
#
# 量级依据（datasheet 汇总 + 台架板 2×6 次静置实测，_uncal_drift_evidence.txt，跨度 2 min）：
#   陀螺零偏 ZRO：BMI088 典型 ±1 dps、温漂 ±0.015 dps/K；ICM-42688-P / ICM-42670-P 典型 ±1~3 dps；
#                 同类表贴料上限见 ±10 dps
#   加速度计零重力 ZGA：典型 ±20~30 mg，上限见 ±80~150 mg；灵敏度误差 ±1~2%
#   实测好料（未校准那两路）：|a| = 9.72~9.80（偏离 1 g ≤ 0.09 m/s² = 0.9%），
#                             max|ω| = 0.24~1.55 dps
#   实测坏料（ICM-42688-P/SPI:2）：|a| = 8.614~8.642（偏 1.17~1.20，2 min 内不漂 → 固定量级错，
#                             不是温漂也不是受振）；max|ω| = 3.68~3.98 dps（稳定，且与它自己
#                             存过的 CAL_GYRO1 偏置逐轴一致 → 属零偏，下游已修掉）
# 结论：静置 raw 零偏 3~4 dps 是未校准/零偏本身的正常量级，不能判坏；10 dps 才是「任何在
# 规格内的料都不可能」的量级。模长偏 5% 以上可疑、偏 10% 以上必坏。故每项分两级——
# 可疑（WARN，提示静置复测）/ 超差（FAIL，判器件）。
GYRO_BIAS_SUSPECT = 0.05      # rad/s ≈ 2.9 dps：超同类料典型上限 → WARN（不判坏）
GYRO_BIAS_MAX = 0.175         # rad/s ≈ 10 dps：超任何在规格内的料 → FAIL
ACCEL_G = 9.81                # m/s^2
ACCEL_SUSPECT_TOL = 0.5       # m/s²（±5%）：未校准好料实测偏离 ≤0.09，超此值已属离群 → WARN
ACCEL_FAIL_TOL = 1.0          # m/s²（±10%）：远超 ZGA 典型 ±20~30 mg 与灵敏度 ±2% 的叠加 → FAIL
ACCEL_PEER_TOL = 0.5          # m/s²：本路「偏离 1 g 的幅度」比同板其它路的中位数还差此值
                              # → **WARN（可疑，不判坏）**。2026-10-24 R13 更正：
                              # 旧注释说「出厂没校准对三路的影响是同向的」是**错的**——
                              # 未校准零偏是逐颗独立的，不是共模；同板互差只能说明这颗
                              # 离群，不能单独判坏。0.5 m/s²=51 mg 仍在 ZGA 上限
                              # （±80~150 mg）以内；要 FAIL 必须绝对偏差 > ACCEL_FAIL_TOL。
                              # 注意对照量是 dev=||a|−g| 而不是模长本身：直接比模长会在
                              # 「两路一起受振偏移、一路正常」时把唯一正常的那路判成坏件
# 2026-10-24 R13：量程端点（clipping）门。陀螺 ±2000 dps、加计 ±16 g 是驱动配置的
# 满量程（ICM42688P）；落在这里就不是「零偏」，是 raw 打端点。产线实拍
# 34.90552 rad/s = 32767 × 2000/32768 dps = 1999.94 dps，正好是陀螺端点；
# 同批 clip_counter=[20,20,20]/samples=20，固件同时报 "Gyro 1 clipping, not safe to fly!"。
GYRO_RAIL = math.radians(2000.0) * 0.99
ACCEL_RAIL = 16.0 * 9.80665 * 0.99
MAG_MIN, MAG_MAX = 0.10, 1.50    # Gauss：宽区间（=10~150 μT）。**R14 起只用于提示
                                 # 「场/姿态不像话」，不再决定 PASS/WARN**——产线反馈
                                 # 「基本所有磁力计在某个方向都会报 WARN」，因为 raw = 地磁 +
                                 # 板载硬磁偏置（后者随板固定、前者随朝向转），同一颗好芯片
                                 # 的 |m| 随摆放朝向可在 0.07~0.42 G 间变（本板 6 次实测：
                                 # 0.0706 / 0.0830 / 0.1683 / 0.1821 / 0.2420 / 0.3989）。
                                 # 一条永远会亮的警告等于没有警告，故越界只写进 PASS 的说明。
                                 # 器件级证据另立：塌陷/打端点/error_count（见下）。
MAG_COLLAPSE_MIN = 0.02          # Ga（2 μT）：地磁 0.25~0.65 G 在任何朝向下都不该只剩
                                 # 这么点——硬磁偏置最多把某个方向的模长抵消到 ~0.07 G
                                 # （本板实测最小值 0.0706）。低于此值判「读数塌陷」。
MAG_RAIL = 13.0 * 0.99           # Ga：BMM150 固定量程 ±1300 μT（±13 G），没有可编程档位
                                 # （BMM150.cpp 只设 preset/ODR，_px4_mag.set_scale(0.01)）。
                                 # 落在这里是 raw 打端点/数据通路返回端点值，不是场强过大。
BARO_MIN, BARO_MAX = 30000.0, 120000.0  # Pa（sensor_baro.pressure 单位为 Pa）
BARO_PAIR_MAX_DIFF = 500.0   # Pa，两路气压差
TEMP_MIN, TEMP_MAX = -40.0, 85.0    # ℃（nan 容忍：芯片不输出温度属正常）

LISTEN_TIMEOUT = 6.0

_sensor_cache = {}
_gps_cache = {}

_ansi_escape = re.compile(r'\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])')


def clear_sensor_cache():
    _sensor_cache.clear()
    _gps_cache.clear()


def _strip_ansi(text):
    return _ansi_escape.sub('', text)


# ============================================================================
# listener -n 5 采样解析
# ============================================================================

def _sample_topic(conn, topic, force=False):
    """快照模式 `listener <topic>`：返回 {instance: 最新样本}；失败返回 None。

    快照（不带 -n）列出全部实例的最新数据块——权威实例清单。
    不能用 `-n N` 流模式：它只打印 instance 0 的更新流（PX4 Subscription
    默认实例 0），低频/后启动实例一条都采不到；且其"刷新率"受 57600 串口
    打印速度限制（400Hz 的 IMU 只能测出 ~80Hz），是假率——真实发布率用
    `uorb top` 的 RATE 列（内核 2s 窗口统计）。

    `force=True` 丢弃缓存重读：合理性判据要复读确认时必须现采，不能拿同一份
    快照当作「两次独立采样」（那样第二次读数毫无证据价值）。
    """
    if topic in _sensor_cache and not force:
        return _sensor_cache[topic]
    if force:
        _sensor_cache.pop(topic, None)

    out = conn.send_nsh_command(f"listener {topic}", timeout=LISTEN_TIMEOUT) or ""
    clean = _strip_ansi(out)
    low = clean.lower()
    if ('not found' in low or 'did not match' in low
            or 'never published' in low):
        _sensor_cache[topic] = None
        return None

    # 快照格式: "TOPIC: xxx N instances" + 每个 "Instance N:" 块
    # 注意：单实例主题没有 "Instance N:" 标记（板上实测 sensor_mag 如此），
    # 整段输出即实例 0 的数据块
    blocks = re.split(r'(?=Instance\s+\d+:)', clean)
    if not any(re.match(r'\s*Instance\s+\d+:', b) for b in blocks) \
            and 'timestamp:' in low:
        blocks = ['Instance 0: ' + clean]

    inst_map = {}
    for b in blocks:
        m = re.match(r'\s*Instance\s+(\d+):', b)
        if not m:
            continue
        inst = int(m.group(1))
        s = {}

        def grab(pattern, blk=b):
            mm = re.search(pattern, blk)
            if mm:
                try:
                    return float(mm.group(1))
                except ValueError:
                    return None
            return None

        ts = re.search(r'timestamp:\s*(\d+)', b)
        s["ts"] = int(ts.group(1)) if ts else None
        ago = re.search(r'\(([-\d.]+) seconds ago\)', b)
        s["age"] = float(ago.group(1)) if ago else None
        # 器件身份：listener 打的是 `device_id: 2752522 (Type: 0x2A, SPI:1 (0x00))`。
        # 这是把「IMU#2 / 磁力计 #1」这种**序号**落到**物理器件**的唯一凭据：
        # 序号由驱动启动顺序决定，机型（SYS_AUTOSTART）改变后同一个 #N 可能换一颗 chip，
        # 所以任何 FAIL/WARN 都必须带上 device_id，否则「哪一路坏的」无法复核（2026-10-23）。
        did = re.search(r'device_id:\s*(\d+)'
                        r'(?:\s*\(Type:\s*(0x[0-9A-Fa-f]+),\s*([^:\s]+):\s*(\d+))?', b)
        s["device_id"] = int(did.group(1)) if did else None
        s["device_desc"] = (f"Type {did.group(2)}@{did.group(3)}:{did.group(4)}"
                            if did and did.group(2) else "")
        s["x"] = grab(r'\bx:\s*([-+0-9.eEna]+)')
        s["y"] = grab(r'\by:\s*([-+0-9.eEna]+)')
        s["z"] = grab(r'\bz:\s*([-+0-9.eEna]+)')
        s["pressure"] = grab(r'pressure:\s*([-+0-9.eEna]+)')
        s["temperature"] = grab(r'temperature:\s*([-+0-9.eEna]+)')
        ec = re.search(r'error_count:\s*(\d+)', b)
        s["error_count"] = int(ec.group(1)) if ec else None
        # 2026-10-24 R13：clip_counter 不是累计值，是**本批样本**里打到量程端点的计数
        # （0..samples，PX4Gyroscope::updateFIFO 每批重算，PX4Gyroscope.cpp:169-171）。
        # 它是区分「真打端点/器件坏」与「驱动返回哨兵值」的唯一直接证据：
        # 本板 ICM-42688P 陀螺三轴 clip=[20,20,20]、samples=20，同一时刻固件自己也在刷
        # "Gyro 1 clipping, not safe to fly!"。旧版只解析 error_count，把这个信息丢了。
        clip = re.search(r'clip_counter:\s*\[([^\]]*)\]', b)
        s["clip"] = [int(v) for v in re.findall(r'-?\d+', clip.group(1))] if clip else None
        smp = re.search(r'samples:\s*(\d+)', b)
        s["samples"] = int(smp.group(1)) if smp else None
        s["_raw"] = b          # 保留原始块，供 GPS/电池等按需取字段
        inst_map[inst] = s

    if not inst_map:
        _sensor_cache[topic] = None
        return None
    _sensor_cache[topic] = inst_map
    return inst_map


def _temp_ok(samples):
    """温度合理性：存在值则须在 [-40, 85]；nan/缺失容忍。"""
    for s in samples:
        t = s.get("temperature")
        if t is None or math.isnan(t):
            continue
        if not (TEMP_MIN <= t <= TEMP_MAX):
            return False
    return True


def _needs_confirm(path, plaus, kind=None):
    """这些 FAIL 在下结论前必须现采复读一次（判据 R9）。

    覆盖两类：① 合理性超差（量级类，单次可能是搬运/敲击/瞬时气扰）；
    ② 读数有效性异常（缺字段 / 温度越界——可能是串口输出被截断或单次转换坏值）。
    「数据不新鲜」不在此列：它描述的是「此刻没在更新」，复读只会更差，
    且速率层（uorb top RATE）已独立把关，复读既救不了也证不了。
    R13 起温度**单独**越界只判 WARN、不再进复读；这里保留温度分支，用于
    温度与缺字段/不新鲜同批出现的情形。

    **磁力计只有三条进复读（判据 R14）**：读数塌陷（<0.02 G）、打满量程
    （≥±13 G 端点）、读数非有限值——这三条都可能是单次转换/串口坏值，值得再采一次。
    普通「模长越界」根本不进 plaus（只写 notes、按 PASS），自然不会复读；
    `error_count>0` 叠加越界同样不复读——那是驱动侧的**累计计数**，不是瞬时快照，
    复读一次既不会更硬也不会翻案（R12 台架板取证：同一颗 bmm150 error_count 恒 0，
    raw |m| 却在 0.0706 → 0.179 → 历史 0.40 之间来回变）。
    磁的字段/温度类通路问题照常复读，因为它们仍可能是串口截断。
    """
    if kind == "mag":
        if any(p.startswith(("磁力计读数塌陷", "磁力计读数打满量程", "读数非有限值"))
               for p in plaus):
            return True
    elif plaus:
        return True
    return any(p.startswith("缺少 x/y/z") or p.startswith("缺少 pressure")
               or p.startswith("温度读数异常") for p in path)


def _vec3(s):
    if s.get("x") is None or s.get("y") is None or s.get("z") is None:
        return None
    try:
        return math.sqrt(s["x"] ** 2 + s["y"] ** 2 + s["z"] ** 2)
    except ValueError:
        return None


def _max_axis(s):
    """三轴绝对值最大者；缺数据返回 None。"""
    if s is None or any(s.get(k) is None for k in ("x", "y", "z")):
        return None
    return max(abs(s["x"]), abs(s["y"]), abs(s["z"]))


def _dev_tag(s):
    """把一路读数钉到**物理器件**：device_id（+Type/总线）与 error_count。

    为什么必须进信息栏（2026-10-23 产线复现）：项目名 `IMU#2 / 磁力计 #1` 里的序号
    是 **listener 实例号**，由驱动启动顺序决定；机型（SYS_AUTOSTART）变化、恢复默认
    配置、外接罗盘在/不在，都会让同一个 #N 指向不同的芯片。只报序号，操作员无法复核
    「是不是同一颗器件在反复坏」，也无法和历史轮次对齐——那等于证据不可追溯。
    `error_count` 一并给出：它是驱动侧读失败计次，>0 指向总线/器件应答异常；
    明确写 `=0` 而不是「不显示」，否则「没打印」和「没这个字段」看着一样。
    固件没回显 device_id 时如实写「器件号未回显」，不猜。
    """
    if not s:
        return ""
    did = s.get("device_id")
    desc = s.get("device_desc") or ""
    head = ("器件号未回显" if did is None
            else f"器件 {did}" + (f"（{desc}）" if desc else ""))
    ec = s.get("error_count")
    ec_txt = f", error_count={ec}" if ec is not None else ", error_count 未回显"
    return f"{head}{ec_txt}"


def _mag_field_corroboration(conn):
    """磁量级越界时，引用**固件自己**的磁场受扰判据作为第二路证据（判据 R12）。

    本工具判的是 raw 模长，属于「我们自己算出来的数」；固件的 EKF2 独立算了一遍
    磁场是否受扰并拿它做 preflight 闸门。两路同时报警，操作员才有理由相信这是
    现场磁场的问题而不是本工具的阈值问题。**只用真的出现在 dmesg 里的行**：
    缓冲是约 4 KB 环形区，启动/运行段可能被冲掉——没看到就什么都不说，
    绝不把「没看到」当成「没有受扰」。

    固件依据（逐行核对，非推断）：
      src/modules/ekf2/EKF2.cpp:1657
          status.pre_flt_fail_mag_field_disturbed = _ekf.control_status_flags().mag_field_disturbed
      src/modules/commander/HealthAndArmingChecks/checks/estimatorCheck.cpp:176-195
          COM_ARM_MAG_STR>=1 且未解锁时 → events "Strong magnetic interference"
          + `Preflight Fail: Strong magnetic interference`
    台架板 2026-10-24 实测：`listener` 取数的同时段该行正在刷
    （_mag1_fail_evidence.txt 第 148 行）。
    """
    try:
        txt = conn.get_dmesg() or ""
    except Exception:
        return ""
    if "Strong magnetic interference" in txt or "mag_field_disturbed" in txt:
        return ("固件自身 preflight 也在报「Strong magnetic interference」"
                "（EKF2 的 mag_field_disturbed 位 → estimatorCheck.cpp:176-195）——"
                "与本路 raw 模长越界互相印证，指向现场磁场受扰而不是读数丢失")
    return ""


def _gyro_clip_corroboration(conn, instance):
    """clipping 时引用**固件自己**的告警作为第二路证据（判据 R13）。

    vehicle_imu 对 clip_counter 做增量判定，连续打端点会打
    `WARN [vehicle_imu] Gyro N clipping, not safe to fly!`（N 是 0 基实例号）。
    本板 2026-10-24 实测：IMU#2（实例 1）三轴 clip=[20,20,20]/samples=20 的同时，
    dmesg 里「Gyro 1 clipping」在连续刷（_r13_state_evidence.txt）。
    只在 dmesg 里真的看到才引用；缓冲被冲掉、没看到就什么都不说。
    """
    try:
        txt = conn.get_dmesg() or ""
    except Exception:
        return ""
    pat = f"Gyro {instance} clipping"
    if pat in txt:
        return (f"固件 vehicle_imu 也在报「{pat}, not safe to fly!」"
                f"——它是对 clip_counter 增量的独立判据，与本路 clipping 互相印证")
    return ""


def _gyro_peers(inst_map, instance):
    """同板其它陀螺实例的 max|ω|，作为「本路是否离群」的对照。

    未校准判据下绝对值只能抓量级（每颗料的零偏本来就不同），而**同一次快照、
    同一静止状态**下的离群对照不受校准影响：另两路都在 0.01 量级、这一路 0.06，
    就排除了「板子在动」「整体没校准」这类全局解释。

    对照项一律用**与项目名同基的 1 基序号**（IMU#2 = uorb 实例 1），并附 device_id。
    之前这里打印 0 基的 `#0/#2`，和项目名的 `IMU#2` 写在同一句话里，读起来像
    「同一路既是 0.0701 又是 0.0125」，自相矛盾（2026-10-23 产线报告实拍）——
    证据文案的序号基必须统一。
    """
    out = []
    for j in sorted(inst_map):
        if j == instance:
            continue
        v = _max_axis(inst_map[j])
        if v is not None:
            did = inst_map[j].get("device_id")
            out.append(f"#{j + 1}={v:.4f}" + (f"[{did}]" if did is not None else ""))
    return ("；同板其它路 max|ω| = " + ", ".join(out) + " rad/s") if out else ""


# ============================================================================
# 四层判据通用判定
# ============================================================================

def _content_judge(kind, axis_name, unit, inst_map, instance):
    """按**一次** listener 快照判定：新鲜度/字段/温度 → 合理性（未校准两级）。

    返回五个桶，分开是为了让「合理性超差要不要复读」这一条能单独判断：
      path   —— 数据不新鲜 / 缺 x,y,z / 温度越界（通路、字段类）
      plaus  —— 合理性超差（量级类，是判器件的那一条；R13 起含量程端点/clipping）
      warns  —— 落在可疑带：WARN，提示静置复测，不判硬件坏（R13 起含加计同板离群、
                单独的温度越界）
      notes  —— 只作说明、**不改变状态**（R14 起磁力计 raw 模长越界走这里）：
                状态仍是 PASS，只是在信息栏写清「为什么不判器件」
      val_txt—— 本路读数摘要（进信息栏；复读时要与首轮并排给出）
    """
    s = inst_map[instance]
    path, plaus, warns, notes, val_txt = [], [], [], [], ""

    age = s.get("age")
    if age is None or age > 0.2:
        path.append(f"数据不新鲜（{age if age is not None else '?'}s 前更新）")

    xyz = [s.get(k) for k in ("x", "y", "z")]
    if any(v is None for v in xyz):
        path.append("缺少 x/y/z 数据")
    elif not all(math.isfinite(v) for v in xyz):
        # nan/inf 一律判坏：驱动读不到有效转换结果（器件或总线异常），绝不能因为
        # 「比较运算对 nan 恒为 False」而落到 PASS
        # val_txt 也要填：复读时信息栏要并排显示两轮读数，留空会让人看不出
        # 「超差」超在哪（nan 不是数值越界，是根本没有有效值）
        val_txt = (f"X={s.get('x')}, Y={s.get('y')}, Z={s.get('z')}"
                   f"（非有限值，无有效读数）")
        plaus.append(f"读数非有限值(nan/inf): X={s.get('x')}, Y={s.get('y')}, "
                     f"Z={s.get('z')}——驱动输出无效，判该路异常")
    elif kind == "gyro":
        mx = max(abs(xyz[0]), abs(xyz[1]), abs(xyz[2]))
        nm = _vec3(s)
        val_txt = (f"max|{axis_name}|={mx:.4f} rad/s（{math.degrees(mx):.1f} dps），"
                   f"‖ω‖={nm:.4f}（{math.degrees(nm):.1f} dps），"
                   f"X={s['x']:.4f}, Y={s['y']:.4f}, Z={s['z']:.4f}")
        peer_txt = _gyro_peers(inst_map, instance)
        clip = s.get("clip") or []
        n_smp = s.get("samples")
        clipped = any(c > 0 for c in clip)
        all_clipped = bool(n_smp) and len(clip) == 3 and all(c >= n_smp for c in clip)
        if mx >= GYRO_RAIL:
            # 2026-10-24 R13：端点值优先按 clipping 定性，**绝不能再写成「零偏」**。
            # 产线实拍 2490386：三轴 34.90552 rad/s（= 1999.9 dps 端点）、
            # clip=[20,20,20]/samples=20、T=-185.3 ℃，固件同时刷
            # "Gyro 1 clipping, not safe to fly!"；驱动 bad_transfer/fifo_empty 全 0
            # （_r13_state_evidence.txt）。零偏是静态小量；clipping 是 raw 打端点。
            if clipped:
                plaus.append(
                    f"陀螺读数打满量程（clipping）: max|{axis_name}|={mx:.4f} rad/s"
                    f"（{math.degrees(mx):.1f} dps ≈ ±2000 dps 端点），"
                    f"本批 clip_counter={clip}"
                    + (f"/{n_smp}（三轴每个样本都打端点）" if all_clipped else "")
                    + f"，X={s['x']:.4f}, Y={s['y']:.4f}, Z={s['z']:.4f}"
                    f"——这不是零偏：零偏是静态小量，clipping 是 raw 落到量程端点；"
                    f"固件侧 vehicle_imu 会独立报「Gyro {instance} clipping, not safe to fly」，"
                    f"判该路器件异常。先断电重上电复测：仍在端点即坏件{peer_txt}")
            else:
                plaus.append(
                    f"陀螺读数落在量程端点: max|{axis_name}|={mx:.4f} rad/s"
                    f"（{math.degrees(mx):.1f} dps），但 clip_counter="
                    f"{clip if clip else '未回显（该固件未提供）'}——驱动没记到 clipping，"
                    f"更像数据通路返回的端点/哨兵值而非真实转速；判该路读数无效，"
                    f"先断电重上电复测{peer_txt}")
        elif mx >= GYRO_BIAS_MAX:
            plaus.append(
                f"静止零偏超差: max|{axis_name}|={mx:.4f} rad/s（{math.degrees(mx):.1f} dps）"
                f" ≥ {GYRO_BIAS_MAX} rad/s（{math.degrees(GYRO_BIAS_MAX):.0f} dps）"
                f"——出厂不校准，raw 读数含零偏属正常，但这个量级已超任何在规格内的料"
                f"（同类料上限 ±10 dps）{peer_txt}")
        elif mx >= GYRO_BIAS_SUSPECT:
            warns.append(
                f"静止零偏偏大（可疑，不判坏）: max|{axis_name}|={mx:.4f} rad/s"
                f"（{math.degrees(mx):.1f} dps）≥ 可疑线 {GYRO_BIAS_SUSPECT} rad/s"
                f"（{math.degrees(GYRO_BIAS_SUSPECT):.1f} dps），但未超差"
                f"（{GYRO_BIAS_MAX} rad/s）——未校准料本身就有几 dps 零偏，"
                f"请静置勿碰复测一次{peer_txt}")
    elif kind == "accel":
        norm = _vec3(s)
        val_txt = f"X={s['x']:.3f}, Y={s['y']:.3f}, Z={s['z']:.3f}, |a|={norm:.3f}"
        clip = s.get("clip") or []
        n_smp = s.get("samples")
        ax = max(abs(xyz[0]), abs(xyz[1]), abs(xyz[2]))
        if ax >= ACCEL_RAIL:
            plaus.append(
                f"加速度计读数打满量程（clipping）: max|a_axis|={ax:.1f} m/s²"
                f"（≈±16 g 端点），本批 clip_counter={clip}/{n_smp}——不是零偏或标度误差，"
                f"是 raw 打端点；判该路器件/受冲击异常，先静置断电重上电复测")
        else:
            dev = abs(norm - ACCEL_G)
            peer_norms = [n for n in
                          (_vec3(inst_map[j]) for j in inst_map if j != instance)
                          if n is not None]
            peer_txt = ""
            peer_dev = None
            excess = None
            if len(peer_norms) >= 2:
                med = statistics.median(peer_norms)
                peer_dev = statistics.median([abs(n - ACCEL_G) for n in peer_norms])
                excess = dev - peer_dev
                peer_txt = (f"；同板其它路 |a| 中位数 {med:.3f}"
                            f"（只偏离 1 g {peer_dev:.3f}，本路离群、比同板多偏 {excess:+.3f}）")
            # 2026-10-24 R13：只有**绝对**偏差超 1.0 才 FAIL；同板互差只作 WARN。
            # 产线实拍 IMU#2 |a|=9.168（偏 0.642=65 mg、同板互差 0.626）旧版判 FAIL，
            # 但 65 mg 还在 ZGA 上限 ±80~150 mg 内，且未校准零偏逐颗独立、不是共模。
            if dev > ACCEL_FAIL_TOL:
                plaus.append(
                    f"静置模长超差: |a|={norm:.3f} {unit}，偏离 1 g 达 {dev:.3f} m/s²"
                    f"（>{ACCEL_FAIL_TOL:.1f}），允许 "
                    f"{ACCEL_G - ACCEL_FAIL_TOL:.2f}~{ACCEL_G + ACCEL_FAIL_TOL:.2f}"
                    f"——模长与摆放姿态无关，未校准料也只能解释百分之几{peer_txt}")
            elif peer_dev is not None and dev > ACCEL_SUSPECT_TOL and excess > ACCEL_PEER_TOL:
                warns.append(
                    f"同板离群（可疑，不判坏）: |a|={norm:.3f} {unit} 偏离 1 g {dev:.3f} m/s²"
                    f"（未超差线 {ACCEL_FAIL_TOL:.1f}，但已超可疑线 {ACCEL_SUSPECT_TOL:.1f}），"
                    f"同板其它路只偏离 {peer_dev:.3f}，本路离群多 {excess:.3f}"
                    f" > {ACCEL_PEER_TOL:.1f}——未校准零偏逐颗独立、不是共模，同板互差只说明"
                    f"这颗离群；{dev:.3f} m/s²（{dev / 9.80665 * 1000:.0f} mg）仍在 ZGA 上限"
                    f"（±80~150 mg）内，故不判器件。请静置复测；重启后仍离群再查该芯片")
            elif dev > ACCEL_SUSPECT_TOL:
                warns.append(
                    f"静置模长离群（可疑，不判坏）: |a|={norm:.3f} {unit}，偏离 {dev:.3f} m/s²"
                    f"，未超差（{ACCEL_FAIL_TOL:.1f}）但已超可疑线（{ACCEL_SUSPECT_TOL:.1f}）"
                    f"，未校准好料实测偏离 ≤0.09{peer_txt}")
    else:  # mag
        norm = _vec3(s)
        val_txt = f"X={s['x']:.4f}, Y={s['y']:.4f}, Z={s['z']:.4f}, |m|={norm:.4f}"
        ec = s.get("error_count")
        mx = max(abs(xyz[0]), abs(xyz[1]), abs(xyz[2]))
        # 2026-10-24 R14：模长越界**不再是判据**（产线反馈「基本所有磁力计在某个
        # 方向都会报 WARN」）。物理原因：listener 读的是驱动 raw，未扣硬磁偏置，
        # raw = 地磁（随朝向转）+ 板载硬磁偏置（随板固定），二者是**矢量相加**，
        # 所以同一颗好芯片的 |m| 随摆放朝向就能在 0.07~0.42 G 间变（本板 6 次实测：
        # 0.0706 / 0.0830 / 0.1683 / 0.1821 / 0.2420 / 0.3989，全部 error_count=0、
        # 实例在位、20 Hz）。一条在每个方向都亮的警告等于没有警告，故：
        #   ① 打端点（≥±13 G，BMM150 固定量程）→ raw 落到端点，判器件/通路；
        #   ② 塌陷（<0.02 G）→ 任何朝向下地磁都不可能只剩 2 μT，判器件/通路；
        #   ③ error_count>0 且越界 → 量级异常叠加总线读失败，判器件/总线（R12）；
        #   ④ 仅越界、器件三项证据正常 → 只写 notes（PASS 的说明），不判器件。
        if mx >= MAG_RAIL:
            plaus.append(
                f"磁力计读数打满量程（clipping）: max|m_axis|={mx:.4f} {unit}"
                f"（≈±13 G 端点，BMM150 固定量程 ±1300 μT，无可编程档位），"
                f"X={s['x']:.4f}, Y={s['y']:.4f}, Z={s['z']:.4f}"
                f"——这不是场强过大：地磁只有 0.25~0.65 G；raw 落到端点说明数据通路"
                f"或芯片输出异常，判该路器件异常，先断电重上电复测")
        elif norm < MAG_COLLAPSE_MIN:
            plaus.append(
                f"磁力计读数塌陷: |m|={norm:.4f} {unit} < {MAG_COLLAPSE_MIN} Ga"
                f"（2 μT），X={s['x']:.4f}, Y={s['y']:.4f}, Z={s['z']:.4f}"
                f"——地磁 0.25~0.65 G 在任何朝向下都不会只剩这么点（硬磁偏置最多把"
                f"某个朝向抵消到 ~0.07 G，本板实测最小值 0.0706），判该路器件/数据"
                f"通路异常，先断电重上电复测")
        elif not (MAG_MIN <= norm <= MAG_MAX):
            # 模长越界本身是**场/姿态**的证据，不是芯片证据（R12 取证：同一颗
            # bmm150 error_count 恒 0、实例在位、20 Hz，|m| 却在 0.07~0.42 间来回变）。
            # 器件级证据只有三项：error_count、实例在位、发布率。
            if ec:
                plaus.append(
                    f"模长 |m|={norm:.4f} {unit} 超出未校准宽区间 {MAG_MIN}~{MAG_MAX}，"
                    f"且 error_count={ec}（驱动读该器件已失败 {ec} 次）——量级异常叠加"
                    f"总线读失败，判该路器件/总线；先查外接罗盘的插座与线材，"
                    f"重插后复测仍在区间外即按坏件处理")
            else:
                notes.append(
                    f"raw 模长 |m|={norm:.4f} {unit} 在宽区间 {MAG_MIN}~{MAG_MAX} 之外，"
                    f"但器件证据正常（error_count={ec if ec is not None else '未回显'}、"
                    f"实例在位、发布率达标）——raw 未扣硬磁偏置，|m| 随摆放朝向与周边"
                    f"磁源变化（本板同一颗器件实测 0.07~0.42 G），这是场/姿态的证据、"
                    f"不是芯片证据，本项不判器件、按 PASS；若需要磁罗盘精度，请做 6 面"
                    f"场校准后再测")

    if not _temp_ok([s]):
        t = s.get("temperature")
        if plaus:
            # 轴数据异常 + 温度越界同批出现 → 同一颗芯片的数据通路异常，作为佐证并入 FAIL
            plaus.append(
                f"同批温度读数 {t}℃ 超出芯片输出范围（-40~85℃）——温度通道与上述"
                f"轴异常同源，进一步指向该器件")
        elif path:
            path.append(f"温度读数异常: {t}℃（超出 -40~85℃）")
        else:
            # 2026-10-24 R13：温度只是辅助字段，**单独**异常不再判 FAIL（旧版会让
            # 一项只因温度就判坏整路）。先 WARN，重启复测；与轴异常同批出现才计入 FAIL。
            warns.append(
                f"温度读数异常: {t}℃（超出 -40~85℃）——芯片温度通道/单次转换异常，"
                f"本项不判器件；请断电重上电复测，若与轴异常同时出现再按该器件异常处理")

    return path, plaus, warns, notes, val_txt


def _judge_vec_sensor(conn, name, topic, axis_name, unit, kind, instance):
    """陀螺仪 / 加速度计 / 磁力计：存在 → 刷新率 → 合理性 → 新鲜度。

    实例清单与真实发布率取自 uorb top 表（内核 2s 窗口统计），
    数据内容与新鲜度取自 listener 快照。刷新率下限按 HW 版本 × 每路实例
    （RATE_BASELINES），未知版本回退类别兜底值。

    同组三路共用**同一时刻**的一份快照：这既是省串口时间，也让「同板互差」
    对照严格成立（三处在同一瞬时比，不是三次不同时刻的数）。

    合理性超差必须**现采复读**才判器件（2026-10-23 全项复核，判据 R9）：
    未校准 raw 的量级判据对「搬运、碰板、旁边过工具、磁铁靠近」都敏感，一次
    快照超差就判坏件会把好板报成坏板。触发超差时清掉缓存重采一次（复用同一份
    快照复述两遍没有证据价值）：两次独立现采都超差才 FAIL，并在文案里把两次
    读数并排给出；复读不复现 → 降为 WARN，写明疑受扰动、请静置勿碰复测。

    R14：磁力计 raw 模长越界**不判器件**（raw = 地磁 + 硬磁偏置，矢量相加，|m|
    随朝向在 0.07~0.42 G 间变是正常物理），只在 PASS 的说明里写清；判器件的只剩
    塌陷/打端点/error_count/字段与速率（见 _content_judge 的 mag 分支）。
    """
    rate_min, basis = _rate_min_for(conn, topic, instance, kind)
    topic_rates = (conn.get_uorb_top() or {}).get(topic, {})

    fails = []
    # ① 存在性：以 uorb top 表为准（实例权威清单）
    if instance not in topic_rates:
        avail = ",".join(str(k) for k in sorted(topic_rates)) or "无"
        return TestResult(name, TestStatus.FAIL,
                          f"uorb 实例 {instance}（=项目名 #{instance + 1}）不存在"
                          f"（uorb top 仅见实例 {avail}，"
                          f"该路器件未焊或驱动未加载）")

    inst_map = _sample_topic(conn, topic)
    if inst_map is None or instance not in inst_map:
        avail = (",".join(str(k) for k in sorted(inst_map)) if inst_map else "无")
        return TestResult(name, TestStatus.FAIL,
                          f"uorb 实例 {instance}（=项目名 #{instance + 1}）无数据"
                          f"（listener 快照仅见实例 {avail}）")

    # ② 活性：真实发布率（内核 2s 窗口）
    rate = topic_rates[instance]
    rate_txt = f"{rate}"
    if rate < rate_min - 1:   # RATE 为内核 2s 窗口的整数统计，容差 1 Hz
        fails.append(f"刷新率 {rate} Hz < {rate_min:.0f} Hz（发布过慢）")

    # ③ 合理性 + ④ 新鲜度/一致性
    path, plaus, warns, notes, val_txt = _content_judge(kind, axis_name, unit,
                                                       inst_map, instance)
    note = ""
    if _needs_confirm(path, plaus, kind):
        first_txt = val_txt if plaus else "；".join(path)
        m2 = _sample_topic(conn, topic, force=True)
        if m2 is None or instance not in m2:
            note = "；复读采样失败（本次只有一次快照，按该次判定）"
        else:
            path2, plaus2, warns2, notes2, val2 = _content_judge(kind, axis_name, unit,
                                                                m2, instance)
            inst_map, path, warns, notes, val_txt = m2, path2, warns2, notes2, val2
            if plaus2:
                plaus = plaus2
                if any("非有限值" in t for t in plaus2):
                    # nan/inf 没有「量级」可谈：两轮都无效说明驱动拿不到有效转换，
                    # 不是搬运/受振能解释的，也不是单次坏值。
                    note = (f"；两次独立现采均无效（首轮 {first_txt} → 复读 {val2}）"
                            f"，不是单次转换坏值")
                else:
                    note = (f"；两次独立现采均超差（首轮 {first_txt} → 复读 {val2}）"
                            f"，量级稳定，不是搬运或瞬时受扰")
            elif _needs_confirm(path2, [], kind):
                plaus = []
                retry_txt = "；".join(path2 + ([val2] if val2 else []))
                note = (f"；两次独立现采均异常（首轮 {first_txt} → 复读 {retry_txt}）"
                        f"，不是串口偶发截断或单次转换坏值")
            else:
                plaus = []
                warns = warns2 + [
                    f"首轮快照 {first_txt} 判异常，复读 {val2 or '正常'} 未复现——"
                    f"疑串口截断/瞬时坏值，未复现不判器件，请静置勿碰复测一次"]
    fails += path + plaus
    # 磁的量级越界：把固件自己的磁场受扰判据带上（拿得到才带，见 helper）。
    # R14 起普通越界只写 notes（PASS），所以佐证也进 notes——它证明的是「现场磁场
    # 受扰」，恰好支持「不判器件」；不能因为它进 WARN 又把状态抬回去。
    if kind == "mag" and any("模长 |m|" in t for t in fails + warns + notes):
        cor = _mag_field_corroboration(conn)
        if cor:
            notes.append(cor)
    # 陀螺 clipping：把固件 vehicle_imu 的独立告警带上（拿得到才带，见 helper）
    if kind == "gyro" and any("打满量程（clipping）" in t for t in fails):
        cor = _gyro_clip_corroboration(conn, instance)
        if cor:
            warns.append(cor)

    s = inst_map[instance]
    detail = f"{rate_txt} Hz, {val_txt}" if val_txt else f"{rate_txt} Hz"
    dev = _dev_tag(s)
    if dev:
        detail += f", {dev}"
    if kind in ("gyro", "accel") and s.get("clip") is not None:
        detail += f", clip={s['clip']}/{s.get('samples')}"
    if basis == "fallback":
        warns.append(f"硬件版本未识别，按保守阈值 {rate_min:.0f} Hz 判定，"
                     f"未与标称率比对，不代表达标")
    if fails:
        return TestResult(name, TestStatus.FAIL,
                          "；".join(fails + warns + notes) + f" ({detail}{note})")
    if warns:
        return TestResult(name, TestStatus.WARN,
                          "；".join(warns + notes) + f"（实测 {detail}）——按未校准判据不判坏")
    msg = f"刷新率 {detail}"
    if notes:
        # notes 不改变状态：磁力计 raw 模长越界就是走这条路（R14）——PASS，但把
        # 「为什么不判器件」和「要精度该做什么」写清楚，免得被误读成没检查。
        msg += "；" + "；".join(notes)
    return TestResult(name, TestStatus.PASS, msg)


# ============================================================================
# 陀螺仪 / 加速度计 / 磁力计
# ============================================================================

def test_gyro(conn, instance):
    return _judge_vec_sensor(conn, f"陀螺仪 IMU#{instance + 1}", "sensor_gyro",
                             "ω", "rad/s", "gyro", instance)


def test_accel(conn, instance):
    return _judge_vec_sensor(conn, f"加速度计 IMU#{instance + 1}", "sensor_accel",
                             "a", "m/s^2", "accel", instance)


def test_mag(conn, instance):
    return _judge_vec_sensor(conn, f"磁力计 #{instance + 1}", "sensor_mag",
                             "m", "Ga", "mag", instance)


# ============================================================================
# 气压计
# ============================================================================

def _baro_content(inst_map, instance):
    """按一次快照判气压的量程与两路互差（判器件类，需要复读确认）。"""
    s = inst_map[instance]
    p = s.get("pressure")
    plaus, val_txt = [], ""
    if p is None:
        return ["缺少 pressure 数据"], "", ""
    if p != p:      # nan：驱动没有有效转换结果，属判器件那一类 → 走 plaus 要求复读确认
        val_txt = f"{p}（非有限值，无有效读数）"
        plaus.append("气压读数为 nan——驱动输出无效，判该路异常")
        return [], plaus, val_txt
    val_txt = f"{p:.1f} Pa"
    if not (BARO_MIN <= p <= BARO_MAX):
        plaus.append(f"气压 {p:.1f} Pa 超出 {BARO_MIN:.0f}~{BARO_MAX:.0f}"
                     f"（量程外不是校准能解释的，器件或总线异常）")
    if instance == 1 and inst_map.get(0):
        p0 = inst_map[0].get("pressure")
        if p0 is not None and p0 == p0:
            diff = abs(p - p0)
            if diff > BARO_PAIR_MAX_DIFF:
                plaus.append(f"两路气压差 {diff:.1f} Pa > {BARO_PAIR_MAX_DIFF:.0f}"
                             f"（同一块板同一气腔，相差这么只可能是这一路）")
    return [], plaus, val_txt


def test_baro(conn, instance):
    name = f"气压计 #{instance + 1}"
    rates = (conn.get_uorb_top() or {}).get("sensor_baro", {})

    # ① 存在性
    if instance not in rates:
        avail = ",".join(str(k) for k in sorted(rates)) or "无"
        return TestResult(name, TestStatus.FAIL,
                          f"实例 {instance} 不存在（uorb top 仅见实例 {avail}，"
                          f"该路器件未焊或驱动未加载）")

    inst_map = _sample_topic(conn, "sensor_baro")
    if inst_map is None or instance not in inst_map:
        avail = (",".join(str(k) for k in sorted(inst_map)) if inst_map else "无")
        return TestResult(name, TestStatus.FAIL,
                          f"实例 {instance} 无数据（listener 快照仅见实例 {avail}）")

    # ② 活性
    rate = rates[instance]
    rate_min, basis = _rate_min_for(conn, "sensor_baro", instance, "baro")
    fails = []
    if rate < rate_min - 1:
        fails.append(f"刷新率 {rate} Hz < {rate_min} Hz（发布过慢）")

    # ③④ 内容：新鲜度 + 量程/互差（量程与互差同陀螺、加速度计一样要求现采复读确认）
    path, plaus, val_txt = _baro_content(inst_map, instance)
    s = inst_map[instance]
    age = s.get("age")
    if age is None or age > 0.2:
        path.append(f"数据不新鲜（{age if age is not None else '?'}s 前更新）")
    if not _temp_ok([s]):
        path.append(f"温度读数异常: {s.get('temperature')}")
    warns = []
    note = ""
    if _needs_confirm(path, plaus):
        first_txt = val_txt if plaus else "；".join(path)
        m2 = _sample_topic(conn, "sensor_baro", force=True)
        if m2 is None or instance not in m2:
            note = "；复读采样失败（本次只有一次快照，按该次判定）"
        else:
            path2, plaus2, val2 = _baro_content(m2, instance)
            s2 = m2[instance]
            age2 = s2.get("age")
            if age2 is None or age2 > 0.2:
                path2.append(f"数据不新鲜（{age2 if age2 is not None else '?'}s 前更新）")
            if not _temp_ok([s2]):
                path2.append(f"温度读数异常: {s2.get('temperature')}")
            inst_map, s, path, val_txt = m2, s2, path2, val2
            if plaus2:
                plaus = plaus2
                note = (f"；两次独立现采均超差（首轮 {first_txt} → 复读 {val2}）"
                        f"，不是瞬时气扰或堵住嘴吹")
            elif _needs_confirm(path2, []):
                plaus = []
                retry_txt = "；".join(path2 + ([val2] if val2 else []))
                note = (f"；两次独立现采均异常（首轮 {first_txt} → 复读 {retry_txt}）"
                        f"，不是串口偶发截断或单次转换坏值")
            else:
                plaus = []
                warns.append(f"首轮快照 {first_txt} 判异常，复读 {val2 or '正常'} 未复现——"
                             f"未复现不判器件，请静置复测")
    fails += path + plaus
    if basis == "fallback":
        warns.append(f"硬件版本未识别，按保守阈值 {rate_min:.0f} Hz 判定，"
                     f"未与标称率比对，不代表达标")

    t = s.get("temperature")
    p = s.get("pressure")
    t_txt = f", Temp: {t:.2f} C" if (t is not None and t == t) else ""
    detail = (f"{rate} Hz, {p / 100.0:.2f} hPa{t_txt}"
              if p is not None else f"{rate} Hz")
    if fails:
        return TestResult(name, TestStatus.FAIL,
                          "；".join(fails + warns) + f" ({detail}{note})")
    if warns:
        return TestResult(name, TestStatus.WARN,
                          "；".join(warns) + f"（实测 {detail}）——按未校准判据不判坏")
    return TestResult(name, TestStatus.PASS, f"刷新率 {detail}")


# ============================================================================
# GPS / 电池（NSH listener，与传感器同一判据路径）
# ============================================================================
# 2026-10-22 审计：原实现走 MAVLink（收 GPS_RAW_INT / SYS_STATUS）。改用
# `listener sensor_gps` / `listener battery_status`，理由有二：
#   ① 与用户要求一致——器件类检测一律用 NSH listener，不依赖 MAVLink 流；
#   ② 原 `_poll_gps` 的轮询窗口有硬伤：`wait_for_msg_any` 一超时返回 None 就
#      `break`，实际只等 0.25s，链路稍有停顿就两条都没采到 → 虚假 FAIL。
#      NSH 快照读的是内核里最新一帧，与链路瞬时状态无关。

GPS_RATE_MIN = 2.0      # Hz，GPS 模块串口输出至少 1~5Hz，低于 2Hz 视为异常
BATT_AGE_MAX = 3.0      # s，battery_status 至少 1Hz 发布，留 3 倍余量


def _num_field(sample, key):
    """从 listener 快照的原始块里取一个标量数值字段。"""
    m = re.search(r'(?m)^\s*' + re.escape(key) + r':\s*([-+]?\d+\.?\d*(?:[eE][-+]?\d+)?)',
                  sample.get("_raw", ""))
    if m:
        try:
            return float(m.group(1))
        except ValueError:
            return None
    return None


def test_gps(conn, instance):
    name = f"GPS #{instance + 1}"
    rates = (conn.get_uorb_top() or {}).get("sensor_gps", {})

    # ① 存在性（实例清单以 uorb top 为权威）
    if instance not in rates:
        avail = ",".join(str(k) for k in sorted(rates)) or "无"
        return TestResult(name, TestStatus.FAIL,
                          f"sensor_gps 实例 {instance} 不存在（uorb top 仅见实例 {avail}，"
                          f"该座未接 GPS 或串口驱动未启动）")

    # ② 活性：发布率 + 最新帧新鲜度
    rate = rates[instance]
    inst_map = _sample_topic(conn, "sensor_gps")
    if inst_map is None or instance not in inst_map:
        avail = (",".join(str(k) for k in sorted(inst_map)) if inst_map else "无")
        return TestResult(name, TestStatus.FAIL,
                          f"实例 {instance} 无数据（listener 快照仅见实例 {avail}）")
    s = inst_map[instance]
    age = s.get("age")

    fails = []
    if rate < GPS_RATE_MIN:
        fails.append(f"发布率 {rate} Hz < {GPS_RATE_MIN} Hz")
    if age is None or age > 1.5:
        fails.append(f"数据不新鲜（{age if age is not None else '?'}s 前更新）")
    if fails:
        return TestResult(name, TestStatus.FAIL, "；".join(fails))

    # 定位质量只作信息展示：室内/冷启动无定位属正常，不能据此判硬件好坏
    fix = _num_field(s, "fix_type")
    sats = _num_field(s, "satellites_visible")
    info = f"定位类型 {fix if fix is not None else '?'}/可见卫星 {int(sats) if sats is not None else '?'}"
    return TestResult(name, TestStatus.PASS,
                      f"GPS 在位并以 {rate} Hz 更新（{info}；{age:.2f}s 内有帧）")


def test_battery(conn):
    """电池/电源检测：`listener battery_status` 的电压读数有效性。"""
    name = "电池"
    rates = (conn.get_uorb_top() or {}).get("battery_status", {})
    if not rates:
        return TestResult(name, TestStatus.FAIL,
                          "battery_status 主题无实例（未接电源模块或驱动未启动）")

    inst_map = _sample_topic(conn, "battery_status")
    if not inst_map:
        return TestResult(name, TestStatus.FAIL, "battery_status 快照无数据")

    # 取第一个有数据的实例（多电池时产线按电源模块在位即判在位）
    for inst in sorted(inst_map):
        s = inst_map[inst]
        v = _num_field(s, "voltage_v")
        if v is None:
            # nan/inf 单独点名：它说明「字段在、但驱动给不出有效转换结果」，
            # 与「没有这个字段」是两回事，混成一条会让产线以为判据没跑起来。
            # 不能让它落到 FAIL 之外的任何分支（比较运算对 nan 恒为 False）。
            if re.search(r'(?m)^\s*voltage_v:\s*(nan|inf|-inf)\b',
                         s.get("_raw", ""), re.I):
                return TestResult(name, TestStatus.FAIL,
                                  f"电压读数为非有限值(nan/inf)，电源模块采样通路无效"
                                  f"（判该路异常，不当成「电压低」）")
            continue
        age = s.get("age")
        if v < 0.5:
            return TestResult(name, TestStatus.FAIL,
                              f"电压读数 {v:.2f} V 无效（电源模块未接或采样异常）")
        if age is None or age > BATT_AGE_MAX:
            return TestResult(name, TestStatus.FAIL,
                              f"电压 {v:.2f} V 但数据不新鲜"
                              f"（{age if age is not None else '?'}s 前更新）")
        extra = []
        cur = _num_field(s, "current_a")
        rem = _num_field(s, "remaining")
        if cur is not None:
            extra.append(f"电流 {cur:.2f} A")
        if rem is not None and rem >= 0:
            extra.append(f"电量 {rem * 100:.0f}%")
        tail = f", {' '.join(extra)}" if extra else ""
        return TestResult(name, TestStatus.PASS, f"电压 {v:.2f} V{tail}（{age:.2f}s 内有帧）")

    return TestResult(name, TestStatus.FAIL, "battery_status 无 voltage_v 字段")


# ============================================================================
# GUI 注册表用包装（固定实例号）
# ============================================================================

def test_gyro_imu1(conn):
    return test_gyro(conn, 0)


def test_gyro_imu2(conn):
    return test_gyro(conn, 1)


def test_gyro_imu3(conn):
    return test_gyro(conn, 2)


def test_accel_imu1(conn):
    return test_accel(conn, 0)


def test_accel_imu2(conn):
    return test_accel(conn, 1)


def test_accel_imu3(conn):
    return test_accel(conn, 2)


def test_mag_imu1(conn):
    return test_mag(conn, 0)


def test_mag_imu2(conn):
    return test_mag(conn, 1)


def test_mag_imu3(conn):
    return test_mag(conn, 2)


def test_baro_pressure(conn):
    return test_baro(conn, 0)


def test_baro_pressure2(conn):
    return test_baro(conn, 1)


def test_gps1(conn):
    return test_gps(conn, 0)


def test_gps2(conn):
    return test_gps(conn, 1)


# ============================================================================
# Test Suite（与 GUI 列表顺序严格一致）
# ============================================================================

def run_all_sensor_tests(conn: PixhawkConnection, with_optional: bool = False) -> list:
    """产线裸板集（with_optional=False）= GUI 默认勾选：陀螺×3 / 加速×3 / 磁力×1 / 气压×2。

    磁力计 #2/#3、GPS×2、电池是「接了外设才该勾」的项（DEFAULT_SENSOR_SELECTION 里默认 False）。
    旧版 CLI 无条件全跑，裸板必带 5 项 FAIL、退出码 1——把好板报成坏板。
    """
    tests = []
    for i in range(3):
        tests.append(lambda c, k=i: test_gyro(c, k))
    for i in range(3):
        tests.append(lambda c, k=i: test_accel(c, k))
    mag_count = 3 if with_optional else 1
    for i in range(mag_count):
        tests.append(lambda c, k=i: test_mag(c, k))
    for i in range(2):
        tests.append(lambda c, k=i: test_baro(c, k))
    if with_optional:
        tests.append(lambda c: test_gps(c, 0))
        tests.append(lambda c: test_gps(c, 1))
        tests.append(lambda c: test_battery(c))

    results = []
    for test_fn in tests:
        conn.flush_buffer()
        t0 = time.time()
        try:
            result = test_fn(conn)
        except Exception as e:
            result = TestResult(test_fn.__name__, TestStatus.FAIL, f"Exception: {str(e)}")
        result.duration = time.time() - t0
        results.append(result)
    return results
