"""交付校验：dist/PIXhawkTester.exe 里跑的就是磁盘上这套源码
（R11 器件身份 + R12 磁分级 + R13 端点/clipping 与加计降级 + R14 磁模长只作说明）。

为什么两个方向都要查（2026-10-23 的教训）：
  ① spec 把 8 个 .py 当 **datas** 一起打包（现场可读的源码副本）→ 逐条比 SHA-256，
     证明「发出去的源码」与本机源码一致；
  ② 真正**执行**的是 PYZ 里编译好的模块 → 只比 datas 不够，还得从 PYZ 的字节码常量里
     命中本轮新增判据文案，并确认已删掉的旧文案没有回潮。
  PyInstaller 条目是 zlib 压缩的，直接对 exe 整体字节搜串必然全判「缺」，必须解压后再看。
  注释不进字节码：所以旧版本号只要不在代码里，就不会被这里命中。

跑法：C:/Python314/python.exe -X utf8 _verify_exe_r14.py
"""
import hashlib
import marshal
import pathlib
import sys
import time

from PyInstaller.archive.readers import CArchiveReader

EXE = "dist/PIXhawkTester.exe"
MODULES = ["connection.py", "test_framework.py", "sensor_tests.py",
           "pixhawk_v6x_tests.py", "memory_tests.py", "hardware_tests.py",
           "can_tests.py", "factory_reset.py"]

# R8 两级阈值 + R11 器件身份 + R12 磁分级 + R13 端点/降级 + R14 磁模长说明都必须还在
SENSOR_MUST_HAVE = [
    "静止零偏偏大（可疑，不判坏）",
    "静止零偏超差",
    "静置模长超差",
    "读数非有限值(nan/inf)",
    # R11
    "器件 ",
    "device_id",
    "error_count 未回显",
    "同板其它路 max|ω| = ",
    "与项目名同基的 1 基序号",
    "uorb 实例 ",
    # R12
    "不判器件",
    "累计计数",
    "error_count=",
    "周边磁源",
    "判该路器件/总线",
    "Strong magnetic interference",
    "estimatorCheck.cpp",
    # R13
    "打满量程（clipping）",
    "这不是零偏",
    "三轴每个样本都打端点",
    "读数落在量程端点",
    "clip_counter=",
    "固件 vehicle_imu 也在报",
    "同板离群（可疑，不判坏）",
    "不是共模",
    "ZGA 上限",
    "本项不判器件",
    "同批温度读数",
    # R14：磁模长越界 = 说明而非警告；器件级门只剩塌陷/端点/error_count
    "磁力计读数塌陷",
    "磁力计读数打满量程（clipping）",
    "在宽区间",
    "不是芯片证据",
    "6 面",
    "本项不判器件、按 PASS",
]
# 旧说法必须消失：互差判 FAIL、把 clipping 当零偏、旧阈值名、把 FAIL 说成「偏大」、
# R12 的「越界即 WARN + 三条处置」
SENSOR_MUST_NOT_HAVE = [
    "GYRO_STATIC_MAX",
    "静止角速度偏大",
    "9.81 ± 1.0",
    "超出即为器件/总线异常",
    "与同板其它路互差",
    "故不判器件。处置：① 把飞控与外接罗盘移离",
]

# 维护动作（R10）的执行件必须含这些字符串
RESET_MUST_HAVE = [
    "param reset_all",
    "param save（显式落盘）",
    "未重启飞控",
    "SYS_AUTOSTART",
    "RC_CRSF_PRT_CFG",
    "CAL_GYRO0_ID",
]
# GUI 必须带按钮与「一次普通确认」文案；旧的风险清单/勾选与旧版本号不得出现
GUI_MUST_HAVE = ["R14-2026.10.24", "恢复默认配置", "Danger.TButton",
                 "确认将飞控恢复为固件默认配置并重启？"]
GUI_MUST_NOT_HAVE = ["我已了解上述后果", "确认恢复并重启",
                     "R13-2026.10.24", "R12-2026.10.24", "R11-2026.10.23",
                     "R10-2026.10.23", "R9-2026.10.23", "R8-2026.10.23"]

n_fail = 0


def fail(msg):
    global n_fail
    n_fail += 1
    print(f"  [FAIL] {msg}")


def ok(msg):
    print(f"  [ OK ] {msg}")


def all_consts(code, out):
    """递归收集 code object 里的字符串常量（含嵌套函数/推导式/常量元组）。

    DEFAULT_CHECKS 这类模块级元组是**一个 tuple 常量**，里面的参数名不是独立 str
    常量，必须递归进容器才能看到（2026-10-23 首跑就是因为只收 str 而误判「缺参数名」）。
    """
    for c in code.co_consts:
        if isinstance(c, str):
            out.append(c)
        elif isinstance(c, type(code)):
            all_consts(c, out)
        elif isinstance(c, (tuple, list, frozenset, set)):
            stack = list(c)
            while stack:
                item = stack.pop()
                if isinstance(item, str):
                    out.append(item)
                elif isinstance(item, type(code)):
                    all_consts(item, out)
                elif isinstance(item, (tuple, list, frozenset, set)):
                    stack.extend(item)


def consts_of(raw):
    out = []
    if isinstance(raw, bytes):
        try:
            all_consts(marshal.loads(raw), out)
        except Exception:
            return raw.decode("utf-8", "replace")
    elif isinstance(raw, str):
        return raw
    else:
        all_consts(raw, out)
    return "\n".join(out)


path = pathlib.Path(EXE)
mtime = time.strftime('%Y-%m-%d %H:%M', time.localtime(path.stat().st_mtime))
print(f"== {path.name}  {path.stat().st_size:,} 字节  mtime={mtime} ==")
reader = CArchiveReader(EXE)

# ---- ① datas 副本与磁盘源码逐条 SHA-256 ------------------------------------
print("\n== 1. 内嵌源码副本 vs 磁盘源码（SHA-256） ==")
same = diff = 0
for name in MODULES:
    entry = next((n for n in reader.toc if n == name or n.endswith("/" + name)), None)
    if entry is None:
        fail(f"{name} 不在 exe 的 datas 里")
        continue
    embedded = reader.extract(entry)
    if isinstance(embedded, str):
        embedded = embedded.encode("utf-8")
    disk = pathlib.Path(name).read_bytes()
    h1, h2 = hashlib.sha256(embedded).hexdigest(), hashlib.sha256(disk).hexdigest()
    if h1 == h2:
        same += 1
        ok(f"{name:24s} {h1[:16]}…")
    else:
        diff += 1
        fail(f"{name} 内嵌 {h1[:16]}… ≠ 磁盘 {h2[:16]}…")
print(f"  一致 {same} 个 / 不一致 {diff} 个")

# ---- ② PYZ 执行件 ----------------------------------------------------------
print("\n== 2. PYZ 执行件（真正跑的那份字节码） ==")
pyz_name = next((n for n in reader.toc if n.startswith("PYZ")), None)
pyz = reader.open_embedded_archive(pyz_name)

sensor_blob = consts_of(pyz.extract("sensor_tests"))
for s in SENSOR_MUST_HAVE:
    (ok if s in sensor_blob else fail)(
        f"sensor_tests: 命中 {s!r}" if s in sensor_blob
        else f"sensor_tests: 缺 {s!r}（打的是旧源码？）")
for s in SENSOR_MUST_NOT_HAVE:
    (ok if s not in sensor_blob else fail)(
        f"sensor_tests: 旧符号 {s!r} 已消失" if s not in sensor_blob
        else f"sensor_tests: 仍含旧符号 {s!r}")

try:
    reset_blob = consts_of(pyz.extract("factory_reset"))
except Exception as e:
    reset_blob = ""
    fail(f"PYZ 里没有 factory_reset 模块：{type(e).__name__}: {e}")
if reset_blob:
    ok("factory_reset 模块已进入 PYZ")
for s in RESET_MUST_HAVE:
    (ok if s in reset_blob else fail)(
        f"factory_reset: 命中 {s!r}" if s in reset_blob
        else f"factory_reset: 缺 {s!r}（按钮逻辑没打进执行件）")

# ---- ③ GUI 主脚本（顶层 script 条目，不在 PYZ 里） -------------------------
print("\n== 3. GUI 主脚本（按钮/版本号是否随包） ==")
gui_name = next((n for n in reader.toc if n.startswith("pixhawk_tester_gui")), None)
gui_text = consts_of(reader.extract(gui_name)) if gui_name else ""
for s in GUI_MUST_HAVE:
    (ok if s in gui_text else fail)(f"GUI: 命中 {s!r}" if s in gui_text
                                    else f"GUI: 缺 {s!r}")
for s in GUI_MUST_NOT_HAVE:
    (ok if s not in gui_text else fail)(f"GUI: 旧文案/旧版本号 {s!r} 已消失"
                                        if s not in gui_text
                                        else f"GUI: 仍含 {s!r}")

print(f"\n{'=' * 56}")
if n_fail:
    print(f"校验未通过：{n_fail} 项 —— 禁止交付")
    sys.exit(1)
print("校验通过：datas 副本与磁盘源码逐条一致；PYZ 执行件含 R8 阈值 + R11 器件身份 +"
      " R12 磁分级 + R13 端点/降级 + R14 磁模长说明；GUI 为 R14 且旧文案未回潮")
