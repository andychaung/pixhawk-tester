#!/usr/bin/env python3
"""
PIXhawk 硬件诊断工具 - CLI

裸板硬件验证（四层判据：存在性 / 真实发布率 / 合理性 / 一致性）。
默认跑**产线裸板集**，与 GUI 默认勾选一致：
  - 启动日志 (dmesg)                —— 必须最先抓
  - 板载传感器 9 项 (陀螺×3 / 加速×3 / 磁力×1 / 气压×2)
  - 存储器 6 项 (FRAM 读通路 / 参数区可读性 / FRAM 写通路自检 / 两块 EEPROM / SD)
  - 板级器件 2 项 (IO 协处理器 / 以太网 PHY)
退出码 0 = 全部 PASS；1 = 有 FAIL（坏板）；2 = 无 FAIL 但有 WARN（有项没能实测，不能判整板合格）。

可选（默认不跑，避免裸板上「没接的东西」被报成坏板）：
  --with-optional  磁力计 #2/#3、GPS ×2、电池、以太网 ping（需接外设/网线）
  --with-can       CAN1<->CAN2 环回（需接跳线）；--can-only 只跑它
"""

import sys
import time
import textwrap
import argparse
from colorama import Fore, Style, init as colorama_init

from connection import PixhawkConnection
from test_framework import TestResult, TestStatus, TestSuite
from sensor_tests import run_all_sensor_tests, clear_sensor_cache
from memory_tests import run_all_memory_tests
from pixhawk_v6x_tests import run_all_storage_tests
from hardware_tests import run_all_hardware_tests, test_dmesg_check
from can_tests import run_all_can_tests, clear_can_cache

colorama_init()

# 判定文案里可能含 GBK 控制台编不了的字符（如箭头符号），直接 print 会抛
# UnicodeEncodeError 把整轮测试打断（2026-10-22 实测踩到）。改成 replace：
# 个别字符显示成 '?'，但测试继续跑完。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(errors="replace")
    except Exception:
        pass

STATUS_COLORS = {
    TestStatus.PASS: Fore.GREEN,
    TestStatus.FAIL: Fore.RED,
    TestStatus.WARN: Fore.YELLOW,
    TestStatus.SKIP: Fore.YELLOW,
    TestStatus.RUNNING: Fore.CYAN,
    TestStatus.PENDING: Fore.WHITE,
}


def _build_stamp():
    """exe/源文件的构建时间戳（与 GUI 标题栏同一套理由：机器上存着多份旧版本）。"""
    import os
    try:
        path = sys.executable if getattr(sys, "frozen", False) else __file__
        return time.strftime("%Y-%m-%d %H:%M", time.localtime(os.path.getmtime(path)))
    except Exception:
        return "未知"


def print_header():
    print(f"\n{Fore.CYAN}{'='*60}")
    print(f"  PIXhawk 硬件诊断工具  [构建 {_build_stamp()} · 判据 R14-2026.10.24]")
    print(f"{'='*60}{Style.RESET_ALL}\n")


def print_result(result: TestResult):
    color = STATUS_COLORS.get(result.status, Fore.WHITE)
    status_str = f"[{result.status.value}]"
    line = f"  {color}{status_str:<8}{Style.RESET_ALL} {result.name:<32}"
    if result.message:
        line += f" {Fore.WHITE}{result.message}{Style.RESET_ALL}"
    if result.duration:
        line += f" {Fore.LIGHTBLACK_EX}({result.duration*1000:.0f}ms){Style.RESET_ALL}"
    print(line)


def print_suite_summary(suite: TestSuite):
    print(f"\n{Fore.CYAN}  --- {suite.name} ---{Style.RESET_ALL}")
    print(f"  总计: {suite.total}  "
          f"{Fore.GREEN}通过: {suite.passed}{Style.RESET_ALL}  "
          f"{Fore.RED}失败: {suite.failed}{Style.RESET_ALL}  "
          f"{Fore.YELLOW}警告: {suite.warned}{Style.RESET_ALL}  "
          f"{Fore.YELLOW}跳过: {suite.skipped}{Style.RESET_ALL}  "
          f"耗时: {suite.duration*1000:.0f}ms")


def print_problem_report(suites: list):
    """把本轮所有 FAIL / WARN 项在结论下方**逐条完整列出**。

    产线要求（2026-10-23）：判失败/警告的信息必须全部看得见。逐项单行输出
    在长消息时会撑满整屏、翻页即看漏，这里按项重排并把完整判定信息折行打印，
    **不做任何字符截断**（旧写法 `f"{N} 项失败 - 请查看上方详情"` 等于让操作员
    自己回滚上屏找原因）。
    """
    bad = [r for s in suites for r in s.results
           if r.status in (TestStatus.FAIL, TestStatus.WARN)]
    if not bad:
        return
    n_fail = sum(1 for r in bad if r.status == TestStatus.FAIL)
    print(f"\n{Fore.CYAN}{'='*60}")
    print(f"  问题明细 —— 失败 {n_fail} 项、警告 {len(bad) - n_fail} 项（逐条完整列出）")
    print(f"{'='*60}{Style.RESET_ALL}")
    for i, r in enumerate(bad, 1):
        color = STATUS_COLORS.get(r.status, Fore.WHITE)
        head = f"  {i}. {color}[{r.status.value}]{Style.RESET_ALL} {r.name}"
        if r.duration:
            head += f" {Fore.LIGHTBLACK_EX}({r.duration*1000:.0f}ms){Style.RESET_ALL}"
        print(head)
        # 换行/回车折成空格再按 76 列折行：一条消息里的多个报错行仍全部保留
        msg = " ".join((r.message or "（无判定信息）").replace("\r", " ").split())
        for ln in textwrap.wrap(msg, width=76):
            print(f"     {ln}")
    print(f"\n  以上 {len(bad)} 项需复测或返修；未列出的项均为通过/跳过。")


def print_final_summary(suites: list):
    total = sum(s.total for s in suites)
    passed = sum(s.passed for s in suites)
    failed = sum(s.failed for s in suites)
    warned = sum(s.warned for s in suites)
    skipped = sum(s.skipped for s in suites)
    duration = sum(s.duration for s in suites)
    print(f"\n{Fore.CYAN}{'='*60}")
    print(f"  最终结果")
    print(f"{'='*60}{Style.RESET_ALL}")
    print(f"  测试项: {total}")
    print(f"  {Fore.GREEN}通过: {passed}{Style.RESET_ALL}")
    print(f"  {Fore.RED}失败: {failed}{Style.RESET_ALL}")
    print(f"  {Fore.YELLOW}警告: {warned}{Style.RESET_ALL}")
    print(f"  {Fore.YELLOW}跳过: {skipped}{Style.RESET_ALL}")
    print(f"  总耗时: {duration*1000:.0f}ms")
    # WARN = 该项没能实测（网口没插线 / 启动日志已被覆盖 / 硬件版本没识别）。
    # 把 2 项 WARN 报成「硬件正常」会让产线误判整板合格，所以单独一档结论。
    if failed > 0:
        print(f"\n  {Fore.RED}{failed} 项失败 - 全部原因见下方「问题明细」{Style.RESET_ALL}")
    elif warned > 0 or skipped > 0:
        print(f"\n  {Fore.YELLOW}{passed}/{total} 项通过，{warned} 项警告："
              f"未实测或证据不足，补齐条件复测后才能判定整板合格"
              f"（逐项信息见下方「问题明细」）{Style.RESET_ALL}")
    else:
        print(f"\n  {Fore.GREEN}全部通过 - 硬件正常{Style.RESET_ALL}")
    print_problem_report(suites)
    print()


def run_suite(name: str, test_fns, conn: PixhawkConnection) -> TestSuite:
    """test_fns may be a single callable or a list of callables.

    每个 fn 可以返回单个 TestResult，也可以返回 TestResult 列表
    （`test_dmesg_check` 返回单个，`run_all_*` 返回列表——上一版只认列表，
    结果「启动日志」排在最前时整条 CLI 直接 TypeError 崩掉）。
    单项异常只让该项 FAIL，不中断整轮，与 GUI 行为一致。
    """
    if callable(test_fns):
        test_fns = [test_fns]
    suite = TestSuite(name=name)
    suite.start_time = time.time()
    print(f"\n{Fore.CYAN}  [{name}]{Style.RESET_ALL}")
    results = []
    for fn in test_fns:
        conn.flush_buffer()
        t0 = time.time()
        try:
            out = fn(conn)
        except Exception as e:
            out = TestResult(getattr(fn, "__name__", str(fn)), TestStatus.FAIL,
                             f"Exception: {e}")
        items = out if isinstance(out, (list, tuple)) else [out]
        for r in items:
            if not r.duration:
                r.duration = time.time() - t0
            results.append(r)
    suite.results = results
    suite.end_time = time.time()
    for r in results:
        print_result(r)
    print_suite_summary(suite)
    return suite


def main():
    parser = argparse.ArgumentParser(description="PIXhawk 硬件诊断工具")
    parser.add_argument("-p", "--port", help="串口 (省略则自动检测)")
    parser.add_argument("-b", "--baud", type=int, default=57600, help="波特率 (默认 57600)")
    parser.add_argument("--sensors-only", action="store_true", help="仅运行传感器测试")
    parser.add_argument("--storage-only", action="store_true", help="仅运行存储器测试 (FRAM/EEPROM/SD)")
    parser.add_argument("--hardware-only", action="store_true", help="仅运行硬件检测 (IO/以太网/ping/dmesg)")
    parser.add_argument("--can-only", action="store_true", help="仅运行 CAN 总线检测 (环回收发)")
    parser.add_argument("--skip-storage", action="store_true", help="跳过存储器测试")
    parser.add_argument("--with-optional", action="store_true",
                        help="加上需外设的项：磁力计 #2/#3、GPS ×2、电池、以太网 ping")
    parser.add_argument("--with-can", action="store_true",
                        help="全跑时附带 CAN 环回（必须接 CAN1<->CAN2 跳线，否则必 FAIL）")
    args = parser.parse_args()

    print_header()

    conn = PixhawkConnection(port=args.port, baud=args.baud)

    print(f"  正在连接 PIXhawk", end="")
    if args.port:
        print(f" ({args.port})", end="")
    print("...")

    if not conn.connect():
        print(f"  {Fore.RED}连接失败。请检查 USB/串口连接。{Style.RESET_ALL}")
        print(f"  {Fore.YELLOW}提示: 使用 -p COMx (Windows) 或 -p /dev/ttyACMx (Linux){Style.RESET_ALL}")
        sys.exit(1)

    info = conn.get_heartbeat_info()
    print(f"  {Fore.GREEN}已连接!{Style.RESET_ALL} "
          f"系统 {info.get('system_id', '?')}, "
          f"类型: {info.get('mav_type', '?')}, "
          f"自驾仪: {info.get('autopilot', '?')}")

    print(f"  正在初始化 NSH shell...")
    if not conn.warmup_nsh_shell(timeout=5.0):
        print(f"  {Fore.YELLOW}警告: NSH shell 初始化失败，测试可能不稳定{Style.RESET_ALL}")
    else:
        print(f"  {Fore.GREEN}NSH shell 就绪{Style.RESET_ALL}")

    run_all = not (args.sensors_only or args.storage_only
                   or args.hardware_only or args.can_only)
    suites = []
    opt = args.with_optional

    clear_sensor_cache()
    clear_can_cache()
    conn.refresh_live_caches()   # uorb top 表按轮重取，不复用上一轮时刻的速率

    # 套件顺序与 GUI 测试列表一致：传感器 → 存储器 → 硬件 → CAN
    # 启动日志必须最先抓取（避免后续 NSH 输出覆盖环形缓冲中的启动记录）
    if run_all or args.hardware_only:
        conn.flush_buffer()
        suites.append(run_suite("启动日志检查 (dmesg)", test_dmesg_check, conn))

    if run_all or args.sensors_only:
        clear_sensor_cache()
        suites.append(run_suite("传感器测试",
                                lambda c: run_all_sensor_tests(c, with_optional=opt), conn))

    if run_all or args.storage_only:
        if not args.skip_storage:
            suites.append(run_suite("存储器测试 (FRAM 读通路/参数区可读性/FRAM 写通路自检/BASE EEPROM/IMU EEPROM/SD)",
                                    [run_all_memory_tests, run_all_storage_tests], conn))
        else:
            print(f"\n  {Fore.YELLOW}存储器测试已跳过。{Style.RESET_ALL}")

    if run_all or args.hardware_only:
        suites.append(run_suite("硬件检测 (IO/以太网)",
                                lambda c: run_all_hardware_tests(c, with_optional=opt), conn))

    # CAN 必须接跳线才能测：默认不跑（与 GUI 默认一致），否则裸板上电即挂一项 FAIL，
    # 自动化会把「没接跳线」当成「坏板」。--can-only / --with-can 才执行。
    if args.can_only or (run_all and args.with_can):
        suites.append(run_suite("CAN 总线检测 (环回收发)", run_all_can_tests, conn))

    conn.close()
    print_final_summary(suites)

    total_failed = sum(s.failed for s in suites)
    total_warned = sum(s.warned for s in suites) + sum(s.skipped for s in suites)
    # 退出码：0 = 全部 PASS（整板合格）；1 = 有 FAIL（坏板）；
    # 2 = 无 FAIL 但有 WARN/SKIP（有项没能实测，不能据此判定整板合格）。
    # 产线自动化若把 2 当成功，就等于把「没测」当「通过」。
    sys.exit(1 if total_failed > 0 else (2 if total_warned > 0 else 0))


if __name__ == "__main__":
    main()