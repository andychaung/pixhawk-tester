#!/usr/bin/env python3
"""
PIXhawk 硬件诊断工具 - GUI

面向产线裸板硬件验证，四层判据（存在性/刷新率/合理性/防冻结）：
  - 传感器: 陀螺仪/加速度计/磁力计/气压计（实测阈值）+ GPS/电池（可选外设）
  - 存储器: FRAM 读通路(readtest) / 参数区可读性(bsondump) / FRAM 写通路自检(param save→复读)
            / BASE 板 EEPROM / IMU 板 EEPROM / SD 卡
  - 硬件:   IO 协处理器 / 以太网 PHY / 以太网 ping（可选）
  - CAN:    CAN1<->CAN2 环回收发（唯一 CAN 项，验证收发器焊接）
"""

import sys
import os
import time
import threading
import tkinter as tk
from tkinter import ttk, scrolledtext, messagebox
import serial.tools.list_ports

# 调试日志
if getattr(sys, 'frozen', False):
    LOG_DIR = os.path.dirname(sys.executable)
else:
    LOG_DIR = os.path.dirname(os.path.abspath(__file__))
LOG_FILE = os.path.join(LOG_DIR, "pixhawk_tester.log")


def log(msg):
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(f"[{time.strftime('%H:%M:%S')}] {msg}\n")
    except Exception:
        pass
    print(f"[LOG] {msg}")


# 构建/源文件时间戳 + 判据版本号，显示在窗口标题栏。
# 为什么要摆到界面上（2026-10-23）：产线上同时存在多份历史 exe 副本
# （实测机器上有 dist_v3/、out_gui/dist/ 等 3 份旧版），旧版带 `mtd rwtest`，
# 会把 FRAM 参数包写坏并让板子每次开机刷一族 `ERROR [bsondump] failed (-1)`。
# 操作员拿旧 exe 照样能跑出「有报错」的结果，从数据上分不出来；标题栏的构建时间
# 是唯一不靠翻日志就能确认「我这一版是不是新版」的线索。
def _build_stamp():
    try:
        path = sys.executable if getattr(sys, "frozen", False) else __file__
        return time.strftime("%Y-%m-%d %H:%M", time.localtime(os.path.getmtime(path)))
    except Exception:
        return "未知"


BUILD_STAMP = _build_stamp()
# 判据修订号：改动判据时同步 +1，方便从截图/日志确认板端跑的是哪套规则。
# R8-2026.10.23：传感器合理性一律按「出厂不做校准」的 raw 判定——陀螺/加速度计改为
# 两级阈值（可疑 → WARN 不判坏 / 超差 → FAIL 判器件），加速度计加同板互差，
# nan·inf 一律判坏。旧版把未校准零偏（几 dps）当成硬件坏，会误报 FAIL。
# R9-2026.10.23：全项复核「出厂不校准的原始板」这一样本口径后的三条收口——
# ① 合理性/量程超差必须先 force 复读一次、两次独立现采都超差才判器件（未校准 raw
#    对搬运/碰板/磁铁靠近都敏感，一次快照就判坏会把好板报成坏板）；
# ② 参数区两项不再用 CAL_* 取值当「参数已生效」的证据（不校准板的 CAL_* 本来就是 0），
#    改由 bsondump 内容 + rcS 开机指纹 + SD 备份包在位三项取证；写通路自检改比节点清单；
# ③ 启动日志项把「未校准提示是 WARN 级、ERROR 级校准打印在不校准板上不会触发」写进判据依据。
# R10-2026.10.23：启动日志项白名单增加 RC 串口驱动（crsf/dsm/ghst/sbus）的
# `Task start failed (-1)`——V6X 上 RC_SERIAL 与 PX4IO_SERIAL 同为 /dev/ttyS5，
# `RC_*_PRT_CFG=300` 必然触发 board_rc_conflicting()，-1 发生在打开串口之前，
# 属参数/板级复用冲突而非收发器硬件；原文照旧全列，并明说「RC 功能未验证」。
# R11-2026.10.23：传感器三项检测的**证据可追溯性**收口（阈值与判据不动，只补证据、修文案矛盾）：
# ① FAIL/WARN/PASS 详情一律带 listener 的 `device_id`（含 Type/总线）与 `error_count`——
#    实例号由驱动启动顺序决定，机型变更或恢复默认配置后同一个 #N 可能换一颗芯片，
#    只报序号无法复核「是不是同一颗器件在反复坏」，也无法与历史轮次对齐；
# ② 「同板其它路」对照的序号从 0 基改为与项目名同基的 1 基（原句 `IMU#2 … #0=…, #2=…`
#    读起来像同一路既 0.0701 又 0.0125，自相矛盾）；实例不存在的文案同时给出两种基；
# ③ 磁力计量级超差的文案补「移开磁源 + 水平转动 90° 再采」的区分动作，
#    把「器件/总线坏」与「芯片状态卡住/环境无场」这两件现场分不开的事写清楚
#    （分级本身在 R12 里改掉了，区分动作保留）。
# R12-2026.10.24：磁力计「raw 模长越界」的定性由**器件证据**决定，阈值区间 0.1~1.5 不动。
# 台架板取证（_mag1_fail_evidence.txt / _mag1_fail_evidence2.txt）：同一颗 bmm150
# （device_id 4395041，Type 0x43 I2C:4 0x10）error_count 恒为 0、uorb 实例一直在位、
# 发布率 20 Hz 正常，raw |m| 却在产线实拍 0.0706 → 同日 5 次连采 0.176~0.182 →
# 历史 0.3977~0.4160 之间来回变；固件自己也只在刷 EKF2 的 mag_field_disturbed
# （estimatorCheck.cpp:176-195「Preflight Fail: Strong magnetic interference」）。
# → 模长是**场**的证据、不是**芯片**的证据；「两次现采一样」也证明不了坏件
#   （一个不动的磁性夹具每次都一样）。故：
# ① 量级越界 + error_count==0 → WARN，点名「不判器件」并给磁环境/外接罗盘处置；
#    量级越界 + error_count>0 → 仍 FAIL 判该路器件（error_count 是累计计数，不再复读）；
# ② 磁的量级越界退出「FAIL 前强制复读」流程（R9 的复读只对陀螺/加速度计这类
#    瞬时量有效）；nan/inf、实例缺失、发布率不达标这些器件级判据一律不变；
# ③ 越界时若 dmesg 里确有固件自己的磁受扰告警就作为第二路证据引用，没有就不提
#    （绝不拿「没看到」当「没有」，也绝不编造固件佐证）。
# R13-2026.10.24：陀螺「量程端点/clipping」与加速度计「同板互差」的定性修正
# （阈值区间与绝对 FAIL 线不动）：
# ① 产线实拍 IMU#2（device_id 2490386，ICM-42688P@SPI:2）三轴 34.90552 rad/s
#    （= 32767×2000/32768 dps = 1999.9 dps）、clip_counter=[20,20,20]/samples=20、
#    T=-185.3261 ℃；同一时刻固件在刷「Gyro 1 clipping, not safe to fly!」，驱动
#    bad_transfer/fifo_empty/fifo_overflow 全 0（_r13_state_evidence.txt）。旧版把
#    2000 dps 写成「静止零偏超差」，归因错误：零偏是静态小量，clipping 是 raw 打端点。
#    R13 先按量程端点定性并引用 clip_counter 与固件告警；无 clipping 记录的端点值
#    按「读数无效/哨兵值」处理。
# ② 加速度计 |a|=9.168（偏 0.642=65 mg、同板互差 0.626）旧版判 FAIL；但 65 mg 仍在
#    ZGA 上限 ±80~150 mg 内，且旧依据「未校准对三路影响同向」是错的（零偏逐颗独立、
#    不是共模）。R13：同板互差 >0.5 只 WARN，只有绝对偏差 >1.0 才 FAIL。
# ③ 温度单独越界（如 -185.3 ℃）不再单独判 FAIL——旧版会让一项只因温度就判坏；
#    R13 起单独越界只 WARN（重启复测），与轴异常同批出现才作为同一器件的佐证并入 FAIL。
# ④ 详情补 clip_counter/samples，PASS/WARN/FAIL 都能复核「本批有多少样本打端点」。
# R14-2026.10.24：磁力计「raw 模长越界」不再产生 WARN（产线反馈：基本所有磁力计在
# 某个方向都会报 WARN，一条每个方向都亮的警告等于没有警告）。物理原因：listener 读
# 驱动 raw、未扣硬磁偏置，raw = 地磁（随朝向转）+ 板载硬磁偏置（随板固定）的**矢量
# 和**，同一颗好芯片的 |m| 随摆放朝向可在 0.07~0.42 G 间变（本板 6 次实测：0.0706 /
# 0.0830 / 0.1683 / 0.1821 / 0.2420 / 0.3989，全部 error_count=0、实例在位、20 Hz）。
# ① 越界但器件三项证据正常 → **PASS + 说明**（印出 |m| 与区间，写明「场/姿态的证据、
#    不是芯片证据」、不判器件，要精度请做 6 面场校准）；阈值区间 0.1~1.5 原样保留，
#    只用于说明，不再决定状态。
# ② 仍判器件的门：某轴 ≥±13 G（BMM150 固定量程端点 → clipping 定性）、模长塌陷
#    <0.02 G（任何朝向下地磁都不会只剩 2 μT）、error_count>0 叠加越界（R12 保留）、
#    nan/inf、实例不在位、发布率不达标。塌陷/端点/nan 先复读一次再判。
# ③ 模长普通越界与 error_count>0 不走复读（前者不判器件，后者是累计计数）。
# ④ 越界时若 dmesg 里确有固件磁受扰告警，写进说明作第二路证据（状态仍 PASS——
#    它证明的是现场磁场受扰，恰好支持「不判器件」）。
RULE_REV = "R14-2026.10.24"

log("=== PIXhawk Tester GUI starting ===")
log(f"Python: {sys.version}")
log(f"Executable: {sys.executable}")
log(f"Working dir: {os.getcwd()}")
log(f"Build: {BUILD_STAMP}  Rules: {RULE_REV}")

from connection import PixhawkConnection
from factory_reset import FactoryResetError, restore_firmware_defaults
from test_framework import TestResult, TestStatus, TestSuite
from sensor_tests import (
    test_gyro_imu1, test_gyro_imu2, test_gyro_imu3,
    test_accel_imu1, test_accel_imu2, test_accel_imu3,
    test_mag_imu1, test_mag_imu2, test_mag_imu3,
    test_baro_pressure, test_baro_pressure2,
    test_gps1, test_gps2, test_battery,
    clear_sensor_cache,
)
from memory_tests import (
    test_fram_readtest, test_param_store_readable, test_fram_write_roundtrip,
    test_base_eeprom, test_imu_eeprom,
)
from pixhawk_v6x_tests import test_sd_card
from hardware_tests import (
    test_io_coprocessor, test_ethernet_phy,
    test_ethernet_ping, test_dmesg_check,
)
from can_tests import (
    test_can_loopback, clear_can_cache,
)


# ---------------------------------------------------------------------------
# 测试项注册表
# ---------------------------------------------------------------------------

SENSOR_GROUPS = {
    "陀螺仪": [
        ("IMU #1", test_gyro_imu1),
        ("IMU #2", test_gyro_imu2),
        ("IMU #3", test_gyro_imu3),
    ],
    "加速度计": [
        ("IMU #1", test_accel_imu1),
        ("IMU #2", test_accel_imu2),
        ("IMU #3", test_accel_imu3),
    ],
    "磁力计": [
        ("#1", test_mag_imu1),
        ("#2", test_mag_imu2),
        ("#3", test_mag_imu3),
    ],
    "气压计": [
        ("气压 #1", test_baro_pressure),
        ("气压 #2", test_baro_pressure2),
    ],
    "GPS": [
        ("GPS #1", test_gps1),
        ("GPS #2", test_gps2),
    ],
    "电池": [
        ("电压/电流", test_battery),
    ],
}

STORAGE_TESTS = [
    ("FRAM (FMU) 读通路", test_fram_readtest),
    ("参数区可读性 (bsondump)", test_param_store_readable),
    ("FRAM 写通路自检 (param save→复读)", test_fram_write_roundtrip),
    ("BASE 板 EEPROM", test_base_eeprom),
    ("IMU 板 EEPROM", test_imu_eeprom),
    ("SD 卡", test_sd_card),
]

# 启动日志检查必须最先执行（避免后续 NSH 输出覆盖环形缓冲中的启动记录）
BOOT_TESTS = [
    ("启动日志检查 (dmesg)", test_dmesg_check),
]

HARDWARE_TESTS = [
    ("IO 协处理器", test_io_coprocessor),
    ("以太网 PHY", test_ethernet_phy),
    ("以太网 ping (需网线)", test_ethernet_ping),
]

CAN_TESTS = [
    ("CAN 环回收发 (CAN1<->CAN2)", test_can_loopback),
]

# 分组归类：哪些分组属于「NSH 重度」测试（进入传感器前需要重置 shell）
NSH_HEAVY_GROUPS = {"启动日志", "存储器", "硬件检测", "CAN 总线"}
SENSOR_GROUP_NAMES = set(SENSOR_GROUPS.keys())


# 默认勾选配置（按实际机型：3 路陀螺仪/加速度计、1 路磁力计、2 路气压计；
# 不接 GPS / 电池；ping 需网线默认不勾选、CAN 需跳线）
DEFAULT_SENSOR_SELECTION = {
    "陀螺仪":   {"count": 3, "items": [True, True, True]},
    "加速度计": {"count": 3, "items": [True, True, True]},
    "磁力计":   {"count": 3, "items": [True, False, False]},
    "气压计":   {"count": 2, "items": [True, True]},
    "GPS":      {"count": 2, "items": [False, False]},
    "电池":     {"count": 1, "items": [False]},
}
DEFAULT_PLAIN_SELECTION = {
    "启动日志": True,
    "存储器": True,
    "硬件检测": True,
    "CAN 总线": False,
}

# 单项默认覆盖（key = (分组, 项目名)）——ping 需接网线，默认不勾
DEFAULT_ITEM_SELECTION = {
    ("硬件检测", "以太网 ping (需网线)"): False,
}


STATUS_COLORS = {
    TestStatus.PASS: "#2ecc71",
    TestStatus.FAIL: "#e74c3c",
    TestStatus.WARN: "#f39c12",
    TestStatus.SKIP: "#95a5a6",
    TestStatus.RUNNING: "#3498db",
    TestStatus.PENDING: "#bdc3c7",
}

STATUS_TEXT = {
    TestStatus.PASS: "通过",
    TestStatus.FAIL: "失败",
    TestStatus.WARN: "警告",
    TestStatus.SKIP: "跳过",
    TestStatus.RUNNING: "测试中",
    TestStatus.PENDING: "等待",
}

# 配色
BG_APP = "#eef2f7"
BG_CARD = "#ffffff"
COLOR_PRIMARY = "#2c3e50"
COLOR_ACCENT = "#3498db"


class CheckItem:
    """主题无关的勾选控件：选中画蓝色对勾，未选中画空框。

    ttk.Checkbutton 在部分主题下会把选中态渲染成叉号，这里用 Canvas 自绘，
    保证始终是「对勾」。
    """

    def __init__(self, parent, text, variable, bg=BG_CARD, font=None,
                 command=None, fg=COLOR_PRIMARY):
        self.var = variable
        self._command = command
        self.frame = tk.Frame(parent, bg=bg)
        self.canvas = tk.Canvas(self.frame, width=15, height=15, bg=bg,
                                highlightthickness=0, cursor="hand2")
        self.canvas.pack(side=tk.LEFT)
        self.label = tk.Label(self.frame, text=text, bg=bg, fg=fg, font=font,
                              cursor="hand2")
        self.label.pack(side=tk.LEFT, padx=(5, 0))
        self.canvas.bind("<Button-1>", self._toggle)
        self.label.bind("<Button-1>", self._toggle)
        self.var.trace_add("write", lambda *a: self._draw())
        self._draw()

    def pack(self, **kw):
        self.frame.pack(**kw)
        return self

    def _toggle(self, _event=None):
        self.var.set(not self.var.get())
        if self._command:
            self._command()

    def _draw(self):
        self.canvas.delete("all")
        if self.var.get():
            self.canvas.create_rectangle(1, 1, 14, 14, fill=COLOR_ACCENT,
                                         outline=COLOR_ACCENT)
            self.canvas.create_line(4, 7, 6.5, 10, fill="white", width=2)
            self.canvas.create_line(6.5, 10, 11, 4, fill="white", width=2)
        else:
            self.canvas.create_rectangle(1, 1, 14, 14, fill=BG_CARD,
                                         outline="#95a5a6")


class PixhawkTesterGUI:
    def __init__(self, root):
        self.root = root
        self.root.title(f"PIXhawk 硬件诊断工具［构建 {BUILD_STAMP} · 判据 {RULE_REV}］")
        self.root.geometry("1160x780")
        self.root.minsize(960, 640)
        self.root.configure(bg=BG_APP)

        self.conn = None
        self.running = False
        # 维护动作（恢复默认配置）进行中：期间不许测试、不许让端口监视线程
        # 去 wait_heartbeat/重连——那会和 NSH 命令抢同一个串口。
        self._maintenance = False
        self.test_thread = None
        self._monitor_active = False
        self._monitor_thread = None
        self._user_disconnected = False
        self._needs_autotest = False
        # 恢复默认配置后的第一次重连：不自动开测，等操作员确认后再点「开始测试」。
        self._post_reset = False
        self._test_just_completed = False
        # 本轮已完成的 TestResult 对象（供「问题明细」逐条列出全部失败/警告项）
        self._run_results = []

        # 测试选择状态
        self.plain_vars = []          # [(group_label, label, var, fn)]
        self.sensor_vars = {}         # {group: {"all": var, "items": [var]}}
        self.sensor_count_vars = {}   # {group: StringVar}

        self._build_ui()
        self._apply_defaults()
        self._start_port_monitor()

    # ------------------------------------------------------------------
    # 样式与布局
    # ------------------------------------------------------------------
    def _build_ui(self):
        style = ttk.Style()
        try:
            style.theme_use("clam")
        except Exception:
            pass
        style.configure(".", font=("Microsoft YaHei UI", 9))
        style.configure("Title.TLabel", font=("Microsoft YaHei UI", 15, "bold"),
                        foreground=COLOR_PRIMARY)
        style.configure("Card.TLabelframe", background=BG_CARD, relief="flat")
        style.configure("Card.TLabelframe.Label", font=("Microsoft YaHei UI", 10, "bold"),
                        foreground=COLOR_PRIMARY, background=BG_APP)
        style.configure("Group.TLabelframe", background=BG_CARD, relief="flat")
        style.configure("Group.TLabelframe.Label", font=("Microsoft YaHei UI", 9, "bold"),
                        foreground=COLOR_ACCENT, background=BG_CARD)
        style.configure("TCheckbutton", background=BG_CARD)
        style.configure("Conn.TLabelframe", background=BG_APP, relief="flat")
        style.configure("Conn.TLabelframe.Label", font=("Microsoft YaHei UI", 10, "bold"),
                        foreground=COLOR_PRIMARY, background=BG_APP)
        style.configure("Card.TFrame", background=BG_CARD)
        style.configure("Treeview.Heading", font=("Microsoft YaHei UI", 9, "bold"))
        style.configure("Treeview", font=("Microsoft YaHei UI", 9), rowheight=24)
        style.configure("Accent.TButton", font=("Microsoft YaHei UI", 10, "bold"))
        # 破坏性维护按钮：红色文字，和「开始测试」「连接」区分开。
        style.configure("Danger.TButton", font=("Microsoft YaHei UI", 9, "bold"),
                        foreground="#c0392b")

        main = ttk.Frame(self.root, padding=10)
        main.pack(fill=tk.BOTH, expand=True)

        self._build_connection_bar(main)

        body = ttk.PanedWindow(main, orient=tk.HORIZONTAL)
        body.pack(fill=tk.BOTH, expand=True, pady=(8, 6))

        left = ttk.Frame(body)
        right = ttk.Frame(body)
        body.add(left, weight=3)
        body.add(right, weight=7)

        self._build_test_selection(left)
        self._build_results_panel(right)
        self._build_bottom_bar(main)

    def _build_connection_bar(self, parent):
        frame = ttk.LabelFrame(parent, text="连接设置", style="Conn.TLabelframe", padding=8)
        frame.pack(fill=tk.X)

        ttk.Label(frame, text="端口:").pack(side=tk.LEFT, padx=(0, 4))
        self.port_entry = ttk.Entry(frame, width=10)
        self.port_entry.pack(side=tk.LEFT, padx=(0, 10))
        self.port_entry.insert(0, "COM4")
        self.port_entry.bind("<Return>", lambda e: self._on_port_entry_submit())

        ttk.Label(frame, text="波特率:").pack(side=tk.LEFT, padx=(0, 4))
        self.baud_combo = ttk.Combobox(frame, width=9, state="readonly",
                                       values=["57600", "115200", "230400", "460800", "921600"])
        self.baud_combo.set("57600")
        self.baud_combo.pack(side=tk.LEFT, padx=(0, 12))

        self.connect_btn = ttk.Button(frame, text="连接", command=self._toggle_connection, width=9)
        self.connect_btn.pack(side=tk.LEFT, padx=(0, 12))

        self.conn_label = ttk.Label(frame, text="● 未连接", foreground="#e74c3c",
                                    font=("Microsoft YaHei UI", 9, "bold"))
        self.conn_label.pack(side=tk.LEFT, padx=(0, 20))

        self.auto_test_var = tk.BooleanVar(value=True)
        CheckItem(frame, "连接后自动测试", self.auto_test_var, bg=BG_APP,
                  font=("Microsoft YaHei UI", 9)).pack(side=tk.LEFT)

        self.monitor_var = tk.BooleanVar(value=True)
        CheckItem(frame, "持续扫描", self.monitor_var, bg=BG_APP,
                  font=("Microsoft YaHei UI", 9),
                  command=self._toggle_monitor).pack(side=tk.LEFT, padx=(12, 0))

        # 恢复默认配置：把全部参数置回固件默认值、确认落盘后 reboot。
        # 放在最右侧，和日常的「连接/自动测试」操作分开，避免误点。
        self.reset_btn = ttk.Button(frame, text="恢复默认配置", width=13,
                                    style="Danger.TButton",
                                    command=self._factory_reset,
                                    state=tk.DISABLED)
        self.reset_btn.pack(side=tk.RIGHT, padx=(12, 0))

    def _refresh_reset_btn(self):
        """「恢复默认配置」只在已连接、且没有测试/维护动作时可用。"""
        connected = self.conn is not None and getattr(self.conn, "master", None) is not None
        enabled = connected and not self.running and not self._maintenance
        try:
            self.reset_btn.config(state=tk.NORMAL if enabled else tk.DISABLED)
        except tk.TclError:
            pass

    # ------------------------------------------------------------------
    # 左侧：测试选择
    # ------------------------------------------------------------------
    def _build_test_selection(self, parent):
        header = ttk.Frame(parent)
        header.pack(fill=tk.X, padx=2, pady=(0, 4))
        ttk.Label(header, text="测试项目", style="Title.TLabel").pack(side=tk.LEFT)
        ttk.Button(header, text="清空", width=6,
                   command=lambda: self._set_all(False)).pack(side=tk.RIGHT, padx=2)
        ttk.Button(header, text="全选", width=6,
                   command=lambda: self._set_all(True)).pack(side=tk.RIGHT, padx=2)

        canvas_frame = ttk.Frame(parent)
        canvas_frame.pack(fill=tk.BOTH, expand=True)

        canvas = tk.Canvas(canvas_frame, highlightthickness=0, bg=BG_APP)
        scrollbar = ttk.Scrollbar(canvas_frame, orient=tk.VERTICAL, command=canvas.yview)
        inner = ttk.Frame(canvas)

        inner.bind("<Configure>", lambda e: canvas.configure(scrollregion=canvas.bbox("all")))
        canvas.bind("<Configure>", lambda e: canvas.itemconfig("inner", width=e.width))
        canvas.create_window((0, 0), window=inner, anchor="nw", tags="inner")
        canvas.configure(yscrollcommand=scrollbar.set)

        canvas.bind_all("<MouseWheel>", lambda e: canvas.yview_scroll(int(-1 * (e.delta / 120)), "units"))
        canvas.bind_all("<Button-4>", lambda e: canvas.yview_scroll(-1, "units"))
        canvas.bind_all("<Button-5>", lambda e: canvas.yview_scroll(1, "units"))

        canvas.pack(side=tk.LEFT, fill=tk.BOTH, expand=True)
        scrollbar.pack(side=tk.RIGHT, fill=tk.Y)

        # 启动日志（必须最先执行，避免后续 NSH 输出覆盖环形缓冲）
        self._build_check_card(inner, "启动日志", BOOT_TESTS, "启动日志")

        # 传感器
        sensor_card = ttk.LabelFrame(inner, text="传感器", style="Card.TLabelframe", padding=6)
        sensor_card.pack(fill=tk.X, padx=2, pady=4)
        for group_name, tests in SENSOR_GROUPS.items():
            self._build_sensor_group(sensor_card, group_name, tests)

        # 存储器 / 硬件 / CAN
        self._build_check_card(inner, "存储器", STORAGE_TESTS, "存储器")
        self._build_check_card(inner, "硬件检测", HARDWARE_TESTS, "硬件检测")
        self._build_check_card(inner, "CAN 总线", CAN_TESTS, "CAN 总线")

    def _build_sensor_group(self, parent, group_name, tests):
        lf = ttk.LabelFrame(parent, text=group_name, style="Group.TLabelframe", padding=4)
        lf.pack(fill=tk.X, pady=2)

        header = ttk.Frame(lf, style="Card.TFrame")
        header.pack(fill=tk.X)
        all_var = tk.BooleanVar(value=True)
        CheckItem(header, "全选", all_var, bg=BG_CARD,
                  font=("Microsoft YaHei UI", 9),
                  command=lambda gn=group_name: self._on_group_all_toggle(gn)
                  ).pack(side=tk.LEFT)

        max_count = len(tests)
        count_var = tk.StringVar(value=str(max_count))
        count_combo = ttk.Combobox(header, textvariable=count_var, width=3,
                                   values=[str(i) for i in range(1, max_count + 1)],
                                   state="readonly")
        count_combo.pack(side=tk.RIGHT)
        ttk.Label(header, text="数量:", style="Card.TLabel").pack(side=tk.RIGHT, padx=(4, 2))

        self.sensor_vars[group_name] = {"all": all_var, "items": []}
        self.sensor_count_vars[group_name] = count_var

        items_frame = ttk.Frame(lf, style="Card.TFrame")
        items_frame.pack(fill=tk.X, padx=(16, 0))
        for label, fn in tests:
            item_var = tk.BooleanVar(value=True)
            CheckItem(items_frame, label, item_var, bg=BG_CARD,
                      font=("Microsoft YaHei UI", 9)).pack(anchor=tk.W, pady=1)
            self.sensor_vars[group_name]["items"].append(item_var)
            item_var.trace_add("write",
                               lambda *a, gn=group_name: self._sync_group_all(gn))

    def _on_group_all_toggle(self, group_name):
        """点击「全选」：把该组所有子项设为与全选框一致。"""
        val = self.sensor_vars[group_name]["all"].get()
        for v in self.sensor_vars[group_name]["items"]:
            v.set(val)

    def _sync_group_all(self, group_name):
        """子项变化时回写「全选」状态：全部勾选才显示为勾选。"""
        items = self.sensor_vars[group_name]["items"]
        self.sensor_vars[group_name]["all"].set(all(v.get() for v in items))

    def _build_check_card(self, parent, title, tests, group_label):
        card = ttk.LabelFrame(parent, text=title, style="Card.TLabelframe", padding=6)
        card.pack(fill=tk.X, padx=2, pady=4)

        for label, fn in tests:
            var = tk.BooleanVar(value=True)
            CheckItem(card, label, var, bg=BG_CARD,
                      font=("Microsoft YaHei UI", 9)).pack(anchor=tk.W, pady=1)
            self.plain_vars.append((group_label, label, var, fn))

    # ------------------------------------------------------------------
    # 右侧：结果面板
    # ------------------------------------------------------------------
    def _build_results_panel(self, parent):
        # 总体状态横幅
        self.overall_status_label = tk.Label(
            parent, text="READY",
            font=("Microsoft YaHei UI", 30, "bold"),
            fg="#95a5a6", bg=COLOR_PRIMARY, pady=14,
        )
        self.overall_status_label.pack(fill=tk.X, pady=(0, 8))

        # 统计卡片
        stats = ttk.Frame(parent)
        stats.pack(fill=tk.X, pady=(0, 8))
        self.stat_labels = {}
        cards = [
            ("pass", "通过", "#2ecc71"),
            ("fail", "失败", "#e74c3c"),
            ("warn", "警告", "#f39c12"),
            ("skip", "跳过", "#95a5a6"),
        ]
        for key, text, color in cards:
            cell = tk.Frame(stats, bg=BG_CARD, highlightbackground="#dfe6ee",
                            highlightthickness=1)
            cell.pack(side=tk.LEFT, fill=tk.X, expand=True, padx=3)
            num = tk.Label(cell, text="0", font=("Microsoft YaHei UI", 20, "bold"),
                           fg=color, bg=BG_CARD)
            num.pack(pady=(6, 0))
            tk.Label(cell, text=text, font=("Microsoft YaHei UI", 9),
                     fg="#7f8c8d", bg=BG_CARD).pack(pady=(0, 6))
            self.stat_labels[key] = num

        top = ttk.Frame(parent)
        top.pack(fill=tk.X, pady=(0, 4))
        ttk.Label(top, text="测试结果", font=("Microsoft YaHei UI", 11, "bold"),
                  foreground=COLOR_PRIMARY).pack(side=tk.LEFT)
        self.summary_label = ttk.Label(top, text="", foreground="#7f8c8d")
        self.summary_label.pack(side=tk.RIGHT)

        columns = ("status", "name", "message", "time")
        self.tree = ttk.Treeview(parent, columns=columns, show="tree headings",
                                 selectmode="browse")
        self.tree.heading("#0", text="分组", anchor=tk.W)
        self.tree.heading("status", text="状态")
        self.tree.heading("name", text="测试项目")
        self.tree.heading("message", text="详细信息")
        self.tree.heading("time", text="耗时")

        self.tree.column("#0", width=110, minwidth=80)
        self.tree.column("status", width=60, minwidth=50, anchor=tk.CENTER)
        self.tree.column("name", width=200, minwidth=110)
        self.tree.column("message", width=320, minwidth=120)
        self.tree.column("time", width=70, minwidth=50, anchor=tk.CENTER)

        self.tree.tag_configure("pass", foreground=STATUS_COLORS[TestStatus.PASS])
        self.tree.tag_configure("fail", foreground=STATUS_COLORS[TestStatus.FAIL])
        self.tree.tag_configure("warn", foreground=STATUS_COLORS[TestStatus.WARN])
        self.tree.tag_configure("skip", foreground=STATUS_COLORS[TestStatus.SKIP])
        self.tree.tag_configure("running", foreground=STATUS_COLORS[TestStatus.RUNNING])
        self.tree.tag_configure("group", font=("Microsoft YaHei UI", 10, "bold"),
                                foreground=COLOR_PRIMARY)

        self.tree.pack(fill=tk.BOTH, expand=True)
        self.tree.bind("<<TreeviewSelect>>", self._on_tree_select)

        self.detail_text = scrolledtext.ScrolledText(parent, height=7, font=("Consolas", 9),
                                                     state=tk.DISABLED, wrap=tk.WORD,
                                                     bg=BG_CARD, relief="flat")
        self.detail_text.pack(fill=tk.X, pady=(6, 0))

    def _build_bottom_bar(self, parent):
        frame = ttk.Frame(parent)
        frame.pack(fill=tk.X, pady=(4, 0))

        self.start_btn = ttk.Button(frame, text="开始测试", command=self._start_test,
                                    style="Accent.TButton", width=12)
        self.start_btn.pack(side=tk.LEFT, padx=(0, 8))

        self.stop_btn = ttk.Button(frame, text="停止", command=self._stop_test,
                                   state=tk.DISABLED, width=8)
        self.stop_btn.pack(side=tk.LEFT, padx=(0, 8))

        ttk.Button(frame, text="清除结果", command=self._clear_results,
                   width=10).pack(side=tk.LEFT, padx=(0, 8))

        ttk.Button(frame, text="问题明细", command=self._show_problem_report,
                   width=10).pack(side=tk.LEFT, padx=(0, 12))

        self.progress = ttk.Progressbar(frame, mode="determinate", length=220)
        self.progress.pack(side=tk.LEFT, padx=(0, 10))

        self.status_label = ttk.Label(frame, text="就绪", foreground="#7f8c8d")
        self.status_label.pack(side=tk.LEFT)

    # ------------------------------------------------------------------
    # 默认选择
    # ------------------------------------------------------------------
    def _apply_defaults(self):
        for group_name, cfg in DEFAULT_SENSOR_SELECTION.items():
            if group_name not in self.sensor_vars:
                continue
            self.sensor_count_vars[group_name].set(str(cfg["count"]))
            items = self.sensor_vars[group_name]["items"]
            sel = cfg["items"]
            for i, v in enumerate(items):
                v.set(bool(sel[i]) if i < len(sel) else False)
            self._sync_group_all(group_name)
        for group_label, label, var, fn in self.plain_vars:
            default = DEFAULT_ITEM_SELECTION.get(
                (group_label, label),
                DEFAULT_PLAIN_SELECTION.get(group_label, True))
            var.set(bool(default))

    def _set_all(self, value):
        for _, _, var, _ in self.plain_vars:
            var.set(value)
        for group_name in self.sensor_vars:
            self.sensor_vars[group_name]["all"].set(value)
            for v in self.sensor_vars[group_name]["items"]:
                v.set(value)

    # ------------------------------------------------------------------
    # 串口扫描 / 连接
    # ------------------------------------------------------------------
    def _scan_ports(self):
        ports = serial.tools.list_ports.comports()
        for p in ports:
            if any(k in (p.description or "").lower() for k in ["pixhawk", "px4", "3dr", "ardupilot", "fmuv"]):
                return p.device
        for p in ports:
            if p.vid is not None and p.vid in (0x26AC, 0x2DA3, 0x1209, 0x317D):
                return p.device
        return None

    def _start_port_monitor(self):
        self._monitor_active = True
        self._needs_autotest = False
        self._monitor_thread = threading.Thread(target=self._monitor_loop, daemon=True)
        self._monitor_thread.start()
        log("Port monitor started")

    def _toggle_monitor(self):
        self._monitor_active = self.monitor_var.get()
        log(f"Port monitor enabled={self._monitor_active}")

    def _monitor_loop(self):
        was_connected = False
        connect_fail_count = 0

        while True:
            time.sleep(2.0 if connect_fail_count == 0 else 3.0)

            if not self._monitor_active:
                continue
            if self._user_disconnected:
                was_connected = False
                connect_fail_count = 0
                continue

            is_connected = self.conn is not None and self.conn.master is not None

            if is_connected:
                if not was_connected:
                    was_connected = True
                    connect_fail_count = 0
                    log("Monitor: device is connected")
                if self.running or self._maintenance or self._test_just_completed:
                    continue
                if not self._check_connection_alive():
                    log("Monitor: connection lost")
                    self._handle_disconnect()
                    was_connected = False
                    connect_fail_count = 0
                continue

            was_connected = False
            if self.running or self._maintenance:
                continue

            try:
                port = self.port_entry.get().strip().upper()
            except Exception:
                continue
            if not port:
                continue

            if not self._port_exists(port):
                if connect_fail_count % 5 == 0:
                    self.root.after(0, lambda p=port: self.conn_label.config(
                        text=f"● 等待端口 {p}...", foreground="#95a5a6"))
                connect_fail_count += 1
                continue

            try:
                baud = int(self.baud_combo.get())
            except Exception:
                baud = 57600

            log(f"Monitor: scanning {port} @ {baud}")
            self.root.after(0, lambda: self.conn_label.config(
                text="● 扫描中...等待设备", foreground="#95a5a6"))

            try:
                conn = PixhawkConnection(port=port, baud=baud)
                if conn.connect(max_retries=2, heartbeat_timeout=5.0):
                    self.conn = conn
                    info = conn.get_heartbeat_info()
                    log(f"Monitor: connected! {info}")
                    self._needs_autotest = True
                    self.root.after(0, lambda i=info: self._on_monitor_connect(i))
                    was_connected = True
                    connect_fail_count = 0
                else:
                    connect_fail_count += 1
            except Exception as e:
                log(f"Monitor: exception {e}")
                connect_fail_count += 1

    def _port_exists(self, port):
        try:
            for p in serial.tools.list_ports.comports():
                if p.device.lower() == port.lower():
                    return True
            return False
        except Exception:
            return True

    def _check_connection_alive(self):
        try:
            if not self.conn or not self.conn.master:
                return False
            return self.conn.master.wait_heartbeat(timeout=2) is not None
        except Exception as e:
            log(f"Connection alive check failed: {e}")
            return False

    def _handle_disconnect(self):
        try:
            if self.conn:
                self.conn.close()
        except Exception:
            pass
        self.conn = None
        self._needs_autotest = False
        if self.running:
            self.running = False
        self.root.after(0, self._on_disconnected)

    def _on_disconnected(self):
        self.connect_btn.config(text="连接", state=tk.NORMAL)
        self.conn_label.config(text="● 设备已断开，正在重新扫描...", foreground="#f39c12")
        self.start_btn.config(state=tk.NORMAL)
        self.stop_btn.config(state=tk.DISABLED)
        self.overall_status_label.config(text="DISCONNECTED", fg="#e67e22", bg=COLOR_PRIMARY)
        self.status_label.config(text="设备断开，等待重新连接...")
        self._refresh_reset_btn()

    def _on_monitor_connect(self, info):
        self.connect_btn.config(text="断开", state=tk.NORMAL)
        self.conn_label.config(
            text=f"● 已连接 系统{info.get('system_id', '?')} {info.get('mav_type', '?')}",
            foreground="#2ecc71")
        self._clear_results()
        self.overall_status_label.config(text="READY", fg="#95a5a6", bg=COLOR_PRIMARY)
        self._refresh_reset_btn()

        after_reset = self._post_reset
        if after_reset:
            # 恢复默认配置后的重连：参数刚被清零，不自动开测（避免把操作员
            # 还没准备好时的结果当成本轮检测），由操作员确认后手动开始。
            self._post_reset = False
            self._needs_autotest = False

        if self._needs_autotest and self.auto_test_var.get():
            self._needs_autotest = False
            self.status_label.config(text="设备已连接，正在稳定连接...")
            self.root.after(2000, self._warmup_and_start_test)
        else:
            self._needs_autotest = False
            if after_reset:
                self.status_label.config(
                    text="飞控已按默认配置重启并重新连接，请点击「开始测试」",
                    foreground="#f39c12")
            else:
                self.status_label.config(text="设备已连接，请点击开始测试")

    def _warmup_and_start_test(self):
        if not self.conn or not self.conn.master:
            return
        self.status_label.config(text="正在初始化 NSH shell...")

        def do_warmup():
            try:
                self.conn.flush_buffer()
                time.sleep(0.5)
                if not self.conn.warmup_nsh_shell(timeout=5.0):
                    log("Warmup failed, attempting shell reset")
                    self.conn.reset_nsh_shell()
                    if not self.conn.warmup_nsh_shell(timeout=5.0):
                        raise Exception("NSH shell 初始化失败")
                log("Warmup complete, starting tests")
                self.root.after(0, self._start_test)
            except Exception as e:
                log(f"Warmup failed: {e}")
                self.root.after(0, lambda: self.status_label.config(text=f"初始化失败: {e}"))

        threading.Thread(target=do_warmup, daemon=True).start()

    def _on_port_entry_submit(self):
        self._user_disconnected = False
        if self.conn and self.conn.master:
            try:
                self.conn.close()
            except Exception:
                pass
            self.conn = None
        self._auto_connect()

    def _auto_connect(self):
        port = self.port_entry.get().strip().upper()
        if not port or (self.conn and self.conn.master):
            return
        baud = int(self.baud_combo.get())
        self.connect_btn.config(text="连接中...", state=tk.DISABLED)
        self.conn_label.config(text="● 正在尝试连接...", foreground="#f39c12")
        threading.Thread(target=self._do_connect, args=(port, baud), daemon=True).start()

    def _toggle_connection(self):
        if self.conn and self.conn.master:
            self._user_disconnected = True
            try:
                self.conn.close()
            except Exception:
                pass
            self.conn = None
            self.connect_btn.config(text="连接")
            self.conn_label.config(text="● 已手动断开", foreground="#e74c3c")
            self.overall_status_label.config(text="READY", fg="#95a5a6", bg=COLOR_PRIMARY)
            self._refresh_reset_btn()
            return

        self._user_disconnected = False
        port = self.port_entry.get().strip().upper()
        if not port:
            messagebox.showwarning("无端口", "请输入端口号（如 COM4）。")
            return
        baud = int(self.baud_combo.get())
        self.connect_btn.config(text="连接中...", state=tk.DISABLED)
        self.conn_label.config(text="● 正在尝试连接...", foreground="#f39c12")
        threading.Thread(target=self._do_connect, args=(port, baud), daemon=True).start()

    def _do_connect(self, port, baud):
        try:
            log(f"Connecting to {port} @ {baud}...")
            self._user_disconnected = False
            conn = PixhawkConnection(port=port, baud=baud)
            if conn.connect():
                self.conn = conn
                info = conn.get_heartbeat_info()
                log(f"Heartbeat info: {info}")
                self.root.after(0, lambda: self._on_connect_ok(info))
            else:
                self.root.after(0, lambda: self._on_connect_fail(port, baud))
        except Exception as e:
            log(f"Connection exception: {e}")
            import traceback
            log(traceback.format_exc())
            self.root.after(0, lambda: self._on_connect_fail(port, baud))

    def _on_connect_ok(self, info):
        self.connect_btn.config(text="断开", state=tk.NORMAL)
        self.conn_label.config(
            text=f"● 已连接 系统{info.get('system_id', '?')} {info.get('mav_type', '?')}",
            foreground="#2ecc71")
        self._refresh_reset_btn()
        if self.auto_test_var.get():
            self.root.after(500, self._start_test)

    def _on_connect_fail(self, port, baud):
        self.connect_btn.config(text="连接", state=tk.NORMAL)
        self.conn_label.config(text="● 连接失败", foreground="#e74c3c")
        self._refresh_reset_btn()
        messagebox.showerror("连接失败",
                             f"无法连接到 {port} @ {baud}bps。\n\n"
                             f"请检查：\n"
                             f"1. USB 数据线是否插好\n"
                             f"2. 串口是否被其他程序占用\n"
                             f"3. 尝试更换波特率（57600 或 115200）\n"
                             f"4. 重新插拔 USB 后重试")

    # ------------------------------------------------------------------
    # 维护：恢复固件默认配置（清参数 → 确认落盘 → reboot）
    # ------------------------------------------------------------------
    def _ask_factory_reset_confirm(self):
        """恢复默认配置不可撤销：只做一次普通确认，不显示风险清单/倒计时。"""
        return messagebox.askyesno(
            "恢复默认配置",
            "确认将飞控恢复为固件默认配置并重启？",
            parent=self.root,
        )

    def _factory_reset(self):
        if self._maintenance:
            return
        if self.running:
            messagebox.showwarning("测试进行中", "请先停止测试，再恢复默认配置。")
            return
        if not self.conn or not self.conn.master:
            messagebox.showwarning("未连接", "请先连接 PIXhawk 设备。")
            return
        if not self._ask_factory_reset_confirm():
            log("Factory reset cancelled by user")
            return

        log("Factory reset confirmed by user")
        self._clear_results()
        # 维护期间：测试按钮、连接按钮、端口监听全部让路，避免和 NSH 抢串口。
        self._maintenance = True
        self.connect_btn.config(state=tk.DISABLED)
        self.start_btn.config(state=tk.DISABLED)
        self.stop_btn.config(state=tk.DISABLED)
        self._refresh_reset_btn()
        self.overall_status_label.config(text="RESETTING", fg="#e67e22", bg="#7d5b12")
        self.status_label.config(
            text="正在恢复固件默认配置…（reset_all → 等待落盘 → 核对 → reboot）",
            foreground="#e67e22")
        threading.Thread(target=self._do_factory_reset, args=(self.conn,),
                         daemon=True).start()

    def _do_factory_reset(self, conn):
        try:
            res = restore_firmware_defaults(conn, log=log)
            log(f"Factory reset OK: {res}")
            self.root.after(0, lambda r=res: self._factory_reset_done(r))
        except FactoryResetError as e:
            log(f"Factory reset failed: {e}")
            self.root.after(0, lambda m=str(e): self._factory_reset_failed(m))
        except Exception as e:
            import traceback
            log(traceback.format_exc())
            self.root.after(0, lambda m=f"意外异常: {e}": self._factory_reset_failed(m))

    def _factory_reset_failed(self, msg):
        self._maintenance = False
        alive = self.conn is not None and getattr(self.conn, "master", None) is not None
        self.connect_btn.config(state=tk.NORMAL)
        self.start_btn.config(state=tk.NORMAL if alive else tk.DISABLED)
        self.stop_btn.config(state=tk.DISABLED)
        self._refresh_reset_btn()
        self.overall_status_label.config(text="READY", fg="#95a5a6", bg=COLOR_PRIMARY)
        self.status_label.config(text="恢复默认配置失败，飞控未重启", foreground="#e74c3c")
        messagebox.showerror(
            "恢复默认配置失败",
            f"{msg}\n\n飞控没有重启。请检查连接/参数区后重试。")
        if not alive:
            self._handle_disconnect()

    def _factory_reset_done(self, res):
        self._maintenance = False
        # 飞控正在重启：主动关闭本地连接，端口监视线程会继续扫描并自动重连。
        # 不走 _handle_disconnect（它会把状态改成 DISCONNECTED），这里要明确告诉
        # 操作员「是恢复成功后的重启」，不是异常掉线。
        try:
            if self.conn:
                self.conn.close()
        except Exception:
            pass
        self.conn = None
        self._needs_autotest = False
        self._post_reset = True   # 重连后不自动开测，等操作员点「开始测试」
        self.connect_btn.config(text="连接", state=tk.NORMAL)
        self.conn_label.config(text="● 飞控正在重启，等待重新连接...", foreground="#f39c12")
        self.start_btn.config(state=tk.NORMAL)
        self.stop_btn.config(state=tk.DISABLED)
        self._refresh_reset_btn()
        self.overall_status_label.config(text="RESET", fg="#f39c12", bg="#7d5b12")
        self.status_label.config(
            text="默认配置已恢复并重启；等待飞控重新连接…", foreground="#f39c12")

        verified = res.get("verified", {}) if isinstance(res, dict) else {}
        detail = "，".join(f"{k}={v}" for k, v in verified.items()) or "无"
        saved = res.get("saved_by", "未知") if isinstance(res, dict) else "未知"
        log(f"Factory reset done: {detail} (saved_by={saved}); reboot sent")

    # ------------------------------------------------------------------
    # 结果面板操作
    # ------------------------------------------------------------------
    def _clear_results(self):
        self._run_results = []
        self.tree.column("message", width=320)
        for item in self.tree.get_children():
            self.tree.delete(item)
        self.summary_label.config(text="")
        for key in self.stat_labels:
            self.stat_labels[key].config(text="0")
        self.detail_text.config(state=tk.NORMAL)
        self.detail_text.delete("1.0", tk.END)
        self.detail_text.config(state=tk.DISABLED)
        self.progress["value"] = 0
        self.status_label.config(text="就绪", foreground="#7f8c8d")
        self.overall_status_label.config(text="READY", fg="#95a5a6", bg=COLOR_PRIMARY)

    @staticmethod
    def _text_px(text):
        """粗估一段文本在 Treeview 单元格里的像素宽度（CJK 字符按两个西文宽算）。"""
        units = sum(2 if ord(ch) >= 0x2E80 else 1 for ch in (text or ""))
        return units * 7

    def _problem_items(self):
        """本轮已完成的失败/警告项（保持执行顺序）。"""
        return [r for r in self._run_results
                if r.status in (TestStatus.FAIL, TestStatus.WARN)]

    def _show_problem_report(self):
        """信息栏**逐条全部列出**本轮的失败/警告项及其完整消息。

        为什么还要单独做这份清单：结果表里每一行本来就带自己的消息，但 Treeview
        的单元格不换行，长消息（启动日志那一族能刷到几十行）会被横向裁掉——只看表格
        就等于看不到全部报错。这里在下方的信息栏用折行文本框给一份不裁的全量清单，
        每条一行标题 + 完整原文；同时按最长消息放宽「详细信息」列（上限 900px）。
        全部通过时也照样写一行「无失败、无警告」，避免把空白当成「还没看」。
        （2026-10-23 产线要求：报错失败的项目要在信息栏全部列出。）
        """
        bad = self._problem_items()
        stamp = f"（判据 {RULE_REV} · 构建 {BUILD_STAMP}）"
        if not self._run_results:
            body = f"【问题明细】尚未运行测试。{stamp}"
        elif not bad:
            body = (f"【问题明细】本轮 {len(self._run_results)} 项："
                    f"无失败、无警告。{stamp}")
        else:
            n_fail = sum(1 for r in bad if r.status == TestStatus.FAIL)
            head = (f"【问题明细】本轮 {len(self._run_results)} 项："
                    f"失败 {n_fail} 项、警告 {len(bad) - n_fail} 项 —— 逐条完整列出{stamp}\n\n")
            body = head + "\n\n".join(
                f"{i}. {r.name}［{STATUS_TEXT.get(r.status, r.status.value)}］\n"
                f"    {r.message}" for i, r in enumerate(bad, 1))

        self.detail_text.config(state=tk.NORMAL)
        self.detail_text.delete("1.0", tk.END)
        self.detail_text.insert(tk.END, body)
        self.detail_text.config(state=tk.DISABLED)

        if bad:
            widest = max(self._text_px(r.message) for r in bad)
            self.tree.column("message", width=min(900, max(320, widest)))

    def _on_tree_select(self, event):
        sel = self.tree.selection()
        if not sel:
            return
        values = self.tree.item(sel[0]).get("values", [])
        self.detail_text.config(state=tk.NORMAL)
        self.detail_text.delete("1.0", tk.END)
        if len(values) >= 3:
            self.detail_text.insert(tk.END, f"测试项目: {values[1]}\n")
            self.detail_text.insert(tk.END, f"状态: {values[0]}\n")
            self.detail_text.insert(tk.END, f"详细信息: {values[2]}\n")
        self.detail_text.config(state=tk.DISABLED)

    def _collect_test_plan(self):
        # 顺序必须与左侧列表的显示顺序一致：
        # 启动日志（最先，防缓冲覆盖） → 传感器 → 存储器 → 硬件检测 → CAN 总线
        plan = []

        def _collect_plain(group_label):
            for g, label, var, fn in self.plain_vars:
                if g == group_label and var.get():
                    plan.append((g, label, fn))

        # 1. 启动日志（最先执行）
        _collect_plain("启动日志")

        # 2. 传感器
        for group_name, tests in SENSOR_GROUPS.items():
            if group_name not in self.sensor_vars:
                continue
            try:
                count = int(self.sensor_count_vars[group_name].get())
            except (ValueError, tk.TclError):
                count = len(tests)
            for i, (label, fn) in enumerate(tests):
                if i >= count:
                    break
                if self.sensor_vars[group_name]["items"][i].get():
                    plan.append((group_name, label, fn))

        # 3-5. 存储器 / 硬件检测 / CAN 总线
        for group_label in ("存储器", "硬件检测", "CAN 总线"):
            _collect_plain(group_label)

        return plan

    # ------------------------------------------------------------------
    # 测试执行
    # ------------------------------------------------------------------
    def _start_test(self):
        if self._maintenance:
            messagebox.showwarning("维护中", "正在恢复默认配置，请等待完成。")
            return
        if not self.conn or not self.conn.master:
            messagebox.showwarning("未连接", "请先连接 PIXhawk 设备。")
            return
        plan = self._collect_test_plan()
        if not plan:
            messagebox.showinfo("无测试项", "没有选择任何测试项目。")
            return

        self._clear_results()
        self.running = True
        self.start_btn.config(state=tk.DISABLED)
        self.stop_btn.config(state=tk.NORMAL)
        self._refresh_reset_btn()
        self.progress["maximum"] = len(plan)
        self.progress["value"] = 0
        self.overall_status_label.config(text="TESTING", fg="#3498db", bg=COLOR_PRIMARY)

        self.test_thread = threading.Thread(target=self._run_tests, args=(plan,), daemon=True)
        self.test_thread.start()

    def _stop_test(self):
        self.running = False
        self.status_label.config(text="正在停止...")

    def _run_tests(self, plan):
        clear_sensor_cache()
        clear_can_cache()
        # 本轮实时数据缓存复位：uorb top 的 RATE 是某个 2s 窗口的快照，同一连接
        # 连跑第二轮若复用旧表，测到的是上一轮时刻的速率（虚假证据）。
        # 启动日志相反——只有越早抓越有价值，故保留 connect 时的预抓副本。
        try:
            self.conn.refresh_live_caches()
        except Exception as e:
            log(f"GUI: refresh_live_caches failed: {e}")
        total = len(plan)
        passed = failed = warned = skipped = 0
        t_start = time.time()
        # 「以太网 PHY」的结论要看本轮有没有勾 ping：裸板产线默认不接网线也不勾
        # ping，此时不该抛「去跑 ping 复核」的 WARN 把整轮压成警告。
        ping_in_plan = any(fn is test_ethernet_ping for _, _, fn in plan)

        current_group = None
        group_iid = None
        last_was_nsh_heavy = False
        group_stats = {}   # group_iid -> [pass, fail, warn, skip]

        for idx, (group, label, fn) in enumerate(plan):
            if not self.running:
                break

            is_sensor_group = group in SENSOR_GROUP_NAMES
            is_nsh_heavy = group in NSH_HEAVY_GROUPS

            if is_sensor_group and last_was_nsh_heavy and current_group is not None:
                # 只清缓冲 + 换行确认提示符，**不发 Ctrl+C**（默认已关）：
                # 上一版在这里多轮 Ctrl+C 打断正在输出的 shell，是把链路打死的成因。
                try:
                    self.conn.reset_nsh_shell()
                    log("GUI: Flush NSH shell buffers before sensor tests")
                except Exception as e:
                    log(f"GUI: Shell reset failed: {e}")
            last_was_nsh_heavy = is_nsh_heavy

            if group != current_group:
                current_group = group
                group_iid = self.tree.insert("", tk.END, text=group,
                                             values=("", "", "", ""), tags=("group",))
                group_stats[group_iid] = [0, 0, 0, 0]
                self.root.after(0, lambda g=group_iid: self.tree.item(g, open=True))

            running_iid = self.tree.insert(group_iid, tk.END, text="",
                                           values=("...", label, "测试中...", ""),
                                           tags=("running",))
            self.root.after(0, self._scroll_to_bottom)
            self.root.after(0, lambda l=label: self.status_label.config(text=f"正在测试: {l}"))

            t0 = time.time()
            try:
                if fn is test_ethernet_phy:
                    result = fn(self.conn, ping_selected=ping_in_plan)
                else:
                    result = fn(self.conn)
            except Exception as e:
                err_msg = str(e)
                if any(k in err_msg.lower() for k in ["timeout", "connection", "serial", "lost", "disconnected"]):
                    log(f"Connection issue during test: {e}")
                    if not self._check_connection_alive():
                        log("Connection confirmed lost, stopping tests")
                        self.root.after(0, self._handle_disconnect)
                        return
                result = TestResult(label, TestStatus.FAIL, f"异常: {e}")
            duration = time.time() - t0
            result.duration = duration
            self._run_results.append(result)

            tag = result.status.value.lower()
            status_cn = STATUS_TEXT.get(result.status, result.status.value)
            values = (status_cn, result.name, result.message, f"{duration*1000:.0f}ms")
            self.root.after(0, lambda iid=running_iid, v=values, t=tag: (
                self.tree.item(iid, values=v, tags=(t,)),
                self._scroll_to_bottom(),
            ))

            if result.status == TestStatus.PASS:
                passed += 1
                group_stats[group_iid][0] += 1
            elif result.status == TestStatus.FAIL:
                failed += 1
                group_stats[group_iid][1] += 1
            elif result.status == TestStatus.WARN:
                warned += 1
                group_stats[group_iid][2] += 1
            else:
                skipped += 1
                group_stats[group_iid][3] += 1

            self.root.after(0, lambda v=idx + 1: self.progress.configure(value=v))
            self.root.after(0, lambda p=passed, f=failed, w=warned, s=skipped:
                            self._update_stats(p, f, w, s))

        # 分组行汇总
        for gid, st in group_stats.items():
            p, f, w, s = st
            self.root.after(0, lambda gid=gid, p=p, f=f, w=w, s=s: self.tree.item(
                gid, values=(f"{p}/{p+f+w+s}", "", f"通过{p} 失败{f} 警告{w} 跳过{s}", "")))

        total_time = time.time() - t_start
        self.root.after(0, lambda: self._test_complete(passed, failed, warned, skipped, total_time))

    def _update_stats(self, passed, failed, warned, skipped):
        self.stat_labels["pass"].config(text=str(passed))
        self.stat_labels["fail"].config(text=str(failed))
        self.stat_labels["warn"].config(text=str(warned))
        self.stat_labels["skip"].config(text=str(skipped))
        self.summary_label.config(
            text=f"总计 {passed+failed+warned+skipped} 项")

    def _scroll_to_bottom(self):
        children = self.tree.get_children()
        if children:
            last = children[-1]
            sub = self.tree.get_children(last)
            if sub:
                last = sub[-1]
            self.tree.see(last)

    def _test_complete(self, passed, failed, warned, skipped, total_time):
        self.running = False
        self._test_just_completed = True
        self.start_btn.config(state=tk.NORMAL)
        self.stop_btn.config(state=tk.DISABLED)
        self._refresh_reset_btn()

        # 总结论：WARN 不能并入「全部通过」。
        # WARN 的含义是「本项没能实测/证据不足」（网口没插线、启动日志已被覆盖、
        # 硬件版本没识别），把 2 项 WARN 显示成绿色 PASS 会让产线误判为整板合格。
        total = passed + failed + warned + skipped
        if failed > 0:
            self.status_label.config(
                text=f"{failed}项失败 / {passed}项通过 / {warned}项警告 / {skipped}项跳过 ({total_time:.1f}秒)",
                foreground="#e74c3c")
            self.overall_status_label.config(text="FAIL", fg="#e74c3c", bg="#7b241c")
        elif warned > 0 or skipped > 0:
            self.status_label.config(
                text=f"通过 {passed}/{total} 项，{warned} 项警告（未实测/证据不足，需补条件复测）"
                     f"{f'，{skipped} 项跳过' if skipped else ''} ({total_time:.1f}秒)",
                foreground="#f39c12")
            self.overall_status_label.config(text="WARN", fg="#f39c12", bg="#7d5b12")
        else:
            self.status_label.config(text=f"全部通过 ({passed}项, {total_time:.1f}秒)",
                                     foreground="#2ecc71")
            self.overall_status_label.config(text="PASS", fg="#2ecc71", bg="#1a5c3a")

        self.summary_label.config(
            text=f"总计 {total} | 耗时 {total_time:.1f}s"
                 f"{f' | 问题 {failed + warned} 项（见信息栏）' if failed + warned else ''}")

        # 报错/失败的项在信息栏**全部列出**（树形单元格不换行，长消息会被裁掉）
        self._show_problem_report()

        self.root.after(3000, lambda: setattr(self, "_test_just_completed", False))


def main():
    root = tk.Tk()
    try:
        root.iconbitmap(default="")
    except Exception:
        pass
    PixhawkTesterGUI(root)
    root.mainloop()


if __name__ == "__main__":
    main()