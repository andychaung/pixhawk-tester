"""
Pixhawk v6x Hardware Test Suite - SD 卡

存储器件的 FRAM / BASE 板 EEPROM / IMU 板 EEPROM 检测在 memory_tests.py，
传感器测试在 sensor_tests.py。
"""

import re
import time
from test_framework import TestResult, TestStatus, enumerate_all
from connection import PixhawkConnection

# 容量下限（GiB）：低于它判 WARN 提示（产线卡规格按 8GB 及以上，8GB 卡
# 实际可用容量约 7.4 GiB）。注意 df 读的是文件系统上报的分区容量，
# 只能抓「没挂载/分区做小了/卡明显不达标」，抓不了扩容假卡。
SD_MIN_CAPACITY_GIB = 7.0

_ansi_escape = re.compile(r'\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])')


def _strip_ansi(text):
    return _ansi_escape.sub('', text)


def _df_microsd_capacity_gib(output):
    """解析 `df` 输出中 /fs/microsd 行 -> 总容量 GiB；解析不到返回 None。

    板端格式（实测，表头占两行、数据行 4 个数字 + 挂载点）：
      Block    Number
      Size     Blocks       Used   Available Mounted on
     32768     945176        252      944924 /fs/microsd
    注意 NSH 会把命令本身回显进输出，`df /fs/microsd` 那行也以 /fs/microsd
    结尾——只认「有 4 个数字」的那一行，避免把回显当数据。
    """
    clean = _strip_ansi(output or "")
    for ln in clean.split('\n'):
        s = ln.strip()
        if not s.endswith('/fs/microsd'):
            continue
        nums = re.findall(r'\d+', s[:s.rfind('/fs/microsd')])
        if len(nums) >= 4:
            block_size, blocks = int(nums[0]), int(nums[1])
            if block_size and blocks:
                return block_size * blocks / 1024.0 ** 3
    return None


# ============================================================================
# SD Card
# ============================================================================

def test_sd_card(conn: PixhawkConnection) -> TestResult:
    """SD 卡读写检测：唯一文件名 + 覆盖写二次回读 + 删除复核。

    为什么不再是「echo → cat → rm」（2026-10-22 审计结论）：
      - 旧实现固定用 /fs/microsd/.hwdiag、固定 magic "PXT9X7"，且 **先 cat 后 rm**。
        上一块板测试中断（掉电/拔卡）留下残留文件时，本块板写失败也能 cat 到
        旧 magic → 虚假 PASS。卡换到别的板子上同样带得走残留。
      - 只做过「新建后读」，没验证**覆盖写**：卡/文件系统写通路半坏时新建能成、
        改写会失败。
      - 没验证删除生效，测完在卡上留垃圾，也影响下次判定。

    现在的判据链（每一环都能独立指向硬件/文件系统好坏）：
      ① df 能读到 /fs/microsd 容量 → 卡已挂载、FAT 可读
      ② 时间戳唯一文件名 + 先 rm 历史同名文件 → 排除任何残留
      ③ 写入 magic1 读回含 magic1 → 首次写通路 OK
      ④ 覆盖写 magic2 读回含 magic2 且不含 magic1 → 覆盖写与擦除 OK
      ⑤ rm 后 ls 确认文件消失 → 删除通路 OK，不留残留
    """
    name = "SD 卡"
    stamp = int(time.time())
    test_file = f"/fs/microsd/.hwdiag_{stamp}"
    magic1 = f"PXT1-{stamp}"
    magic2 = f"PXT2-{stamp}"

    def run(cmd, timeout=3.0):
        return conn.send_nsh_command(cmd, timeout=timeout, max_retries=1) or ""

    def err_in(out):
        low = _strip_ansi(out).lower()
        return any(k in low for k in ['error', 'no such', 'denied',
                                      'not found', 'could not', 'read-only'])

    # ① 挂载与容量
    cap_gib = _df_microsd_capacity_gib(run("df", 4.0))
    if cap_gib is None:
        return TestResult(name, TestStatus.FAIL, "df 无 /fs/microsd，SD 卡未挂载")
    cap_txt = f"容量 {cap_gib:.1f} GiB"

    # ② 清历史（时间戳唯一，正常应不存在；同名残留必须能删掉）
    run(f"rm {test_file}", 2.0)

    # ③ 首次写入 + 回读
    w1 = _strip_ansi(run(f'echo {magic1} > {test_file}', 3.0))
    if err_in(w1):
        return TestResult(name, TestStatus.FAIL,
                          f"SD 卡写入失败（{cap_txt}）；echo 原样输出："
                          f"{enumerate_all(w1.splitlines())}")
    time.sleep(0.15)
    read1 = _strip_ansi(run(f"cat {test_file}", 3.0))
    if magic1 not in read1:
        run(f"rm {test_file}", 2.0)
        return TestResult(name, TestStatus.FAIL,
                          f"写入后读回不含本次标识（读回 {_show(read1)}，{cap_txt}）"
                          f"——卡未插入/写不进/文件系统损坏")

    # ④ 覆盖写 + 回读（旧内容必须消失）
    w2 = _strip_ansi(run(f'echo {magic2} > {test_file}', 3.0))
    if err_in(w2):
        run(f"rm {test_file}", 2.0)
        return TestResult(name, TestStatus.FAIL,
                          f"SD 卡覆盖写失败（{cap_txt}）；echo 原样输出："
                          f"{enumerate_all(w2.splitlines())}")
    time.sleep(0.15)
    read2 = _strip_ansi(run(f"cat {test_file}", 3.0))
    if magic2 not in read2 or magic1 in read2:
        run(f"rm {test_file}", 2.0)
        return TestResult(name, TestStatus.FAIL,
                          f"覆盖写校验失败（读回 {_show(read2)}，{cap_txt}）")

    # ⑤ 删除复核：列目录，本次文件名不得再出现
    #   （用 `ls 目录` 而不是 `ls 文件`：NSH 会回显整条命令，`ls 文件` 的输出里
    #     必然含该文件名，会干扰「文件是否还在」的判断）
    run(f"rm {test_file}", 2.0)
    base = test_file.split('/')[-1]
    listing = _strip_ansi(run("ls /fs/microsd", 3.0))
    if base in listing:
        return TestResult(name, TestStatus.WARN,
                          f"读写正常但测试文件删除未确认，请手工清理 {test_file}")

    extra = "" if cap_gib >= SD_MIN_CAPACITY_GIB else f"，低于规格下限 {SD_MIN_CAPACITY_GIB} GiB"
    if not extra:
        return TestResult(name, TestStatus.PASS,
                          f"新建写/覆盖写/读回/删除全通过（{cap_txt}）")
    return TestResult(name, TestStatus.WARN,
                      f"读写删除正常，但 {cap_txt}{extra}，请核对卡规格")


def _show(text, limit=None):
    """把读回内容压成一行便于写进判定信息。

    默认**不截断**（2026-10-23 要求：报错项在信息栏全部列出）。`limit` 仅保留给
    确实只需要片段的场合；判 FAIL 时读回内容就是证据本身，切掉一段等于少一条证据。
    """
    s = " ".join((text or "").split())
    if not s:
        return "空"
    if limit is not None and len(s) > limit:
        return s[:limit] + "..."
    return s


# ============================================================================
# Test Suite
# ============================================================================

def run_all_storage_tests(conn: PixhawkConnection) -> list:
    """Run SD card storage test."""
    tests = [
        test_sd_card,
    ]

    results = []
    for test_fn in tests:
        t0 = time.time()
        try:
            result = test_fn(conn)
        except Exception as e:
            result = TestResult(test_fn.__name__, TestStatus.FAIL, f"Exception: {str(e)}")
        result.duration = time.time() - t0
        results.append(result)

    return results
