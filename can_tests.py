"""
Pixhawk v6x CAN 收发器焊接检测（CAN1 <-> CAN2 环回法）—— 单项版

产线通常不接 CAN 外设，只有环回可判收发器好坏。本套件仅保留环回一项：
    CAN1_H <-> CAN2_H
    CAN1_L <-> CAN2_L
uavcan 周期发送帧；两路收发器焊好时 CAN1 发的帧被 CAN2 物理接收。

计数来源：`uavcan status`（2026-10-22 板上证据确立）
--------------------------------------------------------
只用 `uavcan status` 的 CAN1/CAN2 分口 RX/TX 帧计数，不用
`listener can_interface_status`，原因实测：

1) 实例会累积。uavcan 每 start 一次就新建一组 can_interface_status 实例，
   板上实测同一端口存在 6 个实例（3 次 start × 2 口），其中 4 个是僵尸：
   instance 0/1 的时间戳距今 **2241.79 s**、instance 2/3 距今 **42.12 s**，
   只有 4/5 距今 0.078 s / 0.093 s 是活的。按 instance 序号做差值统计，
   分母里混着几路永不更新的旧实例。
2) 口号标不出来。该主题真正的端口号在 `interface:` 字段里，instance 序号
   只是「第几个 uavcan 实例」的编号。旧实现用 `CAN{instance+1}` 打印，
   输出过 "CAN3: ΔTX=41" 这种根本不存在的口号——属于不可靠数据。
3) `uavcan status` 由模块自己按端口打印（`CAN1 status:` / `CAN2 status:`），
   口号是固件给的、不靠推断；且它同时打印 HW/IO 错误计数，正好用作
   「总线无 ACK」的判据。

判定
----
PASS : 每个 CAN 口都出现 RX 帧增长（双向可达，逐口证明「发送 + 对端接收」）
FAIL : 只有一个方向有 RX —— 另一路收发器接收通路异常（单向可达不算过）
FAIL : 仅 TX 增长、RX 恒 0（跳线未接 / 收发器未焊或损坏 / 走线断）
FAIL : CAN 未使能 / 模块未运行 / 接口不足（勾选即判定，不能测即不通过）

注意 RX 恒 0 时 IO 错误计数 ≈ TX 帧数（实测 1170/1170），这是「总线上没有
别的节点应答」的签名——环回跳线未接正是这个形态，故在 FAIL 文案里显式说明。
错误计数本身不作为焊接判据：双接口冗余发送的相位重叠随机漂移，同一块板
不同时刻实测 0 ~ 60+，只在详情里提示。

板上正例基线（2026-10-22 晚，跳线已接，`_can_diag_pass.txt`）
--------------------------------------------------------------
`test_can_loopback` = PASS，2.2 s（第一个窗口就成立，未触发重试）：
    CAN1: ΔRX=8, ΔTX=42, ΔIO错误=34   |   CAN2: ΔRX=8, ΔTX=42, ΔIO错误=34
累计计数（同一时刻 `uavcan status` 原文）：
    CAN1 {HW 6945, IO 6961, RX 282, TX 7109}   CAN2 {HW 6959, IO 6975, RX 272, TX 7109}
    Online nodes: "1 OK OFFLN"      RX transfers 47 / TX transfers 4689
和「未接跳线」的签名严格对立：未接时 RX frames = 0、Online nodes 空、
IO 错误 = TX 帧数（1170/1170）。所以「每个发送口 ΔRX > 0」这一条判据
两侧都有板上样本，不是推测。

RX 只占 TX 的 ~4%（282/7109）不是链路质量差：环回时两路 CAN 口跑的是同一个
UAVCAN 节点（Online nodes 只有 Node ID 1），互相听到的帧源节点号等于自己，
按 DroneCAN 规范不能作为有效转移收进来。这是固件配置现象，与焊接无关，
因此判据刻意只看「有没有收到」而不看 RX/TX 比例——要看真实总线质量请接
一个外部 UAVCAN 节点，不要用内部环回。
"""

import re
import time
from test_framework import TestResult, TestStatus
from connection import PixhawkConnection

_can_cache = {}

_ansi_escape = re.compile(r'\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])')


def clear_can_cache():
    _can_cache.clear()


def _strip_ansi(text):
    return _ansi_escape.sub('', text)


def _parse_param_show(output, param_name):
    """从 `param show <name>` 输出中解析参数数值。"""
    if not output:
        return None
    clean = _strip_ansi(output)
    for line in clean.split('\n'):
        if param_name not in line:
            continue
        m = re.search(r'curr:\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)', line)
        if m:
            try:
                return float(m.group(1))
            except ValueError:
                pass
        after = line.split(param_name, 1)[1]
        if ':' in after:
            after = after.rsplit(':', 1)[1]
        for num in re.findall(r'[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?', after):
            try:
                return float(num)
            except ValueError:
                continue
    return None


def _can_enable_value(conn: PixhawkConnection):
    """UAVCAN_ENABLE：整轮参数值（产线不写参数，会话内缓存安全）。"""
    if 'enable' not in _can_cache:
        out = conn.send_nsh_command("param show UAVCAN_ENABLE", timeout=2.0)
        _can_cache['enable'] = _parse_param_show(out, "UAVCAN_ENABLE")
    return _can_cache['enable']


# ---------------------------------------------------------------------------
# uavcan status 解析（唯一可信计数来源，每次现读、绝不缓存）
# ---------------------------------------------------------------------------

def _parse_uavcan_status(output):
    """解析 `uavcan status` -> {'running': bool, 'can': {1:{...}, 2:{...}}, 'raw'}"""
    if not output:
        return None
    text = _strip_ansi(output)
    if not text.strip():
        return None
    low = text.lower()
    if ('not running' in low or 'unknown command' in low
            or 'command not found' in low or 'not found' in low):
        return {'running': False, 'can': {}, 'raw': text}

    result = {'running': True, 'can': {}, 'raw': text}
    current_can = None
    for raw_line in text.split('\n'):
        s = raw_line.strip()
        m = re.match(r'CAN(\d+)\s+status:', s, re.IGNORECASE)
        if m:
            current_can = int(m.group(1))
            result['can'][current_can] = {}
            continue
        if current_can is not None:
            # 端口块以空行结束（CAN2 块后接 "Sensor 'gnss'"），必须清空当前口，
            # 否则后面节点/周期统计里的数字会被挂到 CAN2 上。
            if s == '':
                current_can = None
                continue
            for field, key in (('HW errors', 'hw_errors'), ('IO errors', 'io_errors'),
                               ('RX frames', 'rx_frames'), ('TX frames', 'tx_frames')):
                fm = re.search(field + r':\s*(\d+)', s)
                if fm:
                    result['can'][current_can][key] = int(fm.group(1))
    return result


def _read_uavcan_status(conn: PixhawkConnection, timeout=8.0):
    """现读一次 `uavcan status`；不做任何缓存（计数器必须成对的新鲜采样）。"""
    return _parse_uavcan_status(conn.send_nsh_command("uavcan status", timeout=timeout))


def _counters(st):
    """{'can': {port: {...}}} -> {口号: (rx_frames, tx_frames, io_errors)}"""
    out = {}
    for port, d in (st or {}).get('can', {}).items():
        out[port] = (d.get('rx_frames', 0), d.get('tx_frames', 0),
                     d.get('io_errors', 0))
    return out


def _sample_pair(conn: PixhawkConnection, sample_seconds):
    """间隔 sample_seconds 现读两次，返回 (计数器1, 计数器2)。

    第一次读不到 -> (None, None)；第二次读不到 -> (c1, None)，
    让调用方能区分「链路一直不通」和「窗口中途断了」。
    """
    st1 = _read_uavcan_status(conn)
    if st1 is None or not st1.get('running'):
        return None, None
    c1 = _counters(st1)
    time.sleep(sample_seconds)
    st2 = _read_uavcan_status(conn)
    if st2 is None or not st2.get('running'):
        return c1, None
    return c1, _counters(st2)


def _judge(c1, c2):
    """两次快照逐口做差，返回判定所需的完整事实（不在此处下结论）。"""
    per_port = {}
    for port in sorted(set(c1) | set(c2)):
        before, after = c1.get(port), c2.get(port)
        if before is None or after is None:
            continue
        per_port[port] = {
            'rx': after[0] - before[0],
            'tx': after[1] - before[1],
            'err': after[2] - before[2],
        }

    # 计数器只增不减：出现负增量说明这一对的两次读数跨过了 uavcan 重启
    # （或读到了迟滞的陈旧输出），窗口无效——不能拿它下硬件结论。
    valid = all(d[k] >= 0 for d in per_port.values() for k in ('rx', 'tx', 'err'))

    total_rx = sum(d['rx'] for d in per_port.values())
    total_tx = sum(d['tx'] for d in per_port.values())
    total_err = sum(d['err'] for d in per_port.values())
    detail = "; ".join(f"CAN{p}: ΔRX={d['rx']}, ΔTX={d['tx']}, ΔIO错误={d['err']}"
                       for p, d in sorted(per_port.items()))

    # 只有正在发送的口才要求收到回帧；未发送的口 RX=0 不构成缺陷证据
    tx_ports = [p for p, d in per_port.items() if d['tx'] > 0]
    rx_ports = [p for p, d in per_port.items() if d['rx'] > 0]

    return {
        'per_port': per_port,
        'valid': valid,
        'detail': detail,
        'total_rx': total_rx,
        'total_tx': total_tx,
        'total_err': total_err,
        'tx_ports': tx_ports,
        'rx_ports': rx_ports,
        'fully_ok': bool(tx_ports) and len(rx_ports) >= len(tx_ports),
    }


# ---------------------------------------------------------------------------
# 结论生成（与采样分离，便于用板上真实文本离线校验文案）
# ---------------------------------------------------------------------------

RESULT_NAME = "CAN 环回收发 (CAN1<->CAN2)"


def _rank_of(v):
    """证据强度：双向 > 单向 > 无接收（用于多轮取最好的一次）。"""
    if v['fully_ok']:
        return 2
    if v['total_rx'] > 0:
        return 1
    return 0


def _verdict(v, name=RESULT_NAME, note=""):
    if v['fully_ok']:
        hint = f"；存在错误计数 {v['total_err']}（冗余发送相位重叠，不作判据）" \
            if v['total_err'] > 0 else ""
        return TestResult(name, TestStatus.PASS,
                          f"双向环回正常：{len(v['tx_ports'])} 个发送口全部收到对端帧{hint} "
                          f"({v['detail']}){note}")
    if v['total_rx'] > 0:
        dead = [f"CAN{p}" for p in v['tx_ports'] if p not in v['rx_ports']]
        return TestResult(name, TestStatus.FAIL,
                          f"仅单向可达：{'、'.join(dead)} 未收到任何帧"
                          f"（该路收发器接收通路或另一路发送通路异常）({v['detail']}){note}")
    if v['total_tx'] > 0:
        # 无 ACK 签名：实测 RX=0 时 IO 错误数 ≈ TX 帧数（1170/1170、1167/1170）。
        # 容 20% 是因为两口冗余发送的窗口边界不完全对齐。
        no_ack = ""
        if v['total_rx'] == 0 and v['total_err'] >= 0.8 * v['total_tx'] > 0:
            no_ack = "；IO错误数≈发送帧数，总线上无节点应答（ACK 缺失）"
        return TestResult(name, TestStatus.FAIL,
                          f"仅发送、无接收（跳线未接 / 收发器未焊或损坏 / 走线断）"
                          f"{no_ack}({v['detail']}){note}")
    return TestResult(name, TestStatus.FAIL,
                      f"采样窗口内无收发活动（uavcan 未周期发布？）({v['detail']}){note}")


# ---------------------------------------------------------------------------
# CAN1 <-> CAN2 环回收发（唯一保留项）
# ---------------------------------------------------------------------------

def test_can_loopback(conn: PixhawkConnection) -> TestResult:
    """CAN1<->CAN2 物理环回，最多尝试 5 次，失败后重启 uavcan 再试 3 次。

    为什么要多轮：无终端电阻的短跳线总线信号处于临界态，通/断随上电相位
    随机漂移（实测同一块板一次 ΔRX=14、一次 ΔRX=0，60 s 后仍可能断）。
    偶发断链不应误报；真实焊接缺陷（收发器坏/未焊/走线断）永远不通，
    多轮均无接收才 FAIL。环境类失败（未使能/模块未运行）不重试。

    为什么要求「每个发送口都收到回帧」才算 PASS：环回是双向通路，
    CAN1->CAN2 与 CAN2->CAN1 各自证明一路收发器的发送与另一路的接收。
    只看总 RX>0 会漏判单向损坏（例如 CAN1 接收级虚焊时 CAN2 仍能收到帧）。
    """
    name = RESULT_NAME
    sample_seconds = 1.5

    en = _can_enable_value(conn)
    if en is None:
        return TestResult(name, TestStatus.FAIL,
                          "无法读取 UAVCAN_ENABLE 参数（命令无有效回传），不能判定 CAN 状态")
    if int(en) == 0:
        return TestResult(name, TestStatus.FAIL,
                          "CAN 未使能 (UAVCAN_ENABLE=0)，无法进行环回检测——"
                          "这是配置/参数状态，不是收发器焊接结论；产线出厂不做校准、"
                          "也不写参数，若参数包半截又没 SD 备份兜底，板子就跑固件默认值"
                          "（本项以「参数区可读性」项的现场结论为准）")

    st = _read_uavcan_status(conn)
    if st is None:
        return TestResult(name, TestStatus.FAIL,
                          "`uavcan status` 无有效回传（NSH 链路问题），无法取得 CAN 计数")
    if not st.get('running', False):
        return TestResult(name, TestStatus.FAIL, "uavcan 模块未运行，无法进行环回检测")

    ports = sorted(st.get('can', {}))
    if len(ports) < 2:
        return TestResult(name, TestStatus.FAIL,
                          f"uavcan status 仅报告 {len(ports)} 个 CAN 接口"
                          f"（{'、'.join('CAN%d' % p for p in ports) or '无'}），"
                          f"无法做 CAN1<->CAN2 环回")

    best = None          # 多轮里拿到的最好证据（双向 > 单向 > 无接收）
    best_rank = -1
    invalid_seen = False  # 是否出现过「负增量」窗口（计数器跨重启，不可用于判定）

    for attempt in range(5):
        if attempt > 0:
            time.sleep(0.3)

        c1, c2 = _sample_pair(conn, sample_seconds)
        if c1 is None:
            best = best or TestResult(name, TestStatus.FAIL,
                                      "无法读取 uavcan status 的 CAN 端口计数")
            continue
        if c2 is None:
            best = best or TestResult(name, TestStatus.FAIL,
                                      "第二次 uavcan status 采样失败，无法计算帧增量")
            continue

        v = _judge(c1, c2)
        if not v['per_port']:
            best = best or TestResult(name, TestStatus.FAIL,
                                      "uavcan status 未报告任何 CAN 端口计数")
            continue
        if not v['valid']:
            invalid_seen = True
            continue
        r = _rank_of(v)
        if r > best_rank:
            best_rank, best = r, _verdict(v, name)
        if r == 2:
            return best

    # ---- 多轮仍非双向：重启 uavcan 重置双接口发送时序再试一轮 ----
    # DroneCAN 冗余模式下同一帧从双接口各发一次，合并总线（跳线环回）上
    # 两控制器发送相位重叠随机漂移：开机初期时通时断（实测同一上电周期
    # 2s 通 / 4s 断 / 62s 断 / 数分钟后稳定全通）。restart 重新掷时序骰子。
    conn.send_nsh_command("uavcan stop", timeout=4.0)
    time.sleep(0.5)
    conn.send_nsh_command("uavcan start", timeout=6.0)
    time.sleep(2.5)

    st2 = _read_uavcan_status(conn)
    if st2 is not None and st2.get('running', False):
        for attempt in range(3):
            if attempt > 0:
                time.sleep(0.3)
            c1, c2 = _sample_pair(conn, sample_seconds)
            if c1 is None or c2 is None:
                continue
            v = _judge(c1, c2)
            if not v['per_port']:
                continue
            if not v['valid']:
                invalid_seen = True
                continue
            r = _rank_of(v)
            if r > best_rank:
                best_rank = r
                best = _verdict(v, name, note="；uavcan 重启后复测")
            if r == 2:
                return best

    if best is not None:
        return best
    if invalid_seen:
        return TestResult(name, TestStatus.FAIL,
                          "采样窗口内 CAN 计数出现负增量（帧计数器被重置或读到陈旧输出），"
                          "无法建立可信增量——请重新上电后复测")
    return TestResult(name, TestStatus.FAIL,
                      "全程未能取得有效采样（uavcan status 不可读）")


# ---------------------------------------------------------------------------
# Test Suite（单条）
# ---------------------------------------------------------------------------

def run_all_can_tests(conn: PixhawkConnection) -> list:
    clear_can_cache()
    tests = [test_can_loopback]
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
