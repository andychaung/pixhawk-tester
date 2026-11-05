"""恢复飞控到固件默认参数并重启（产线维护动作，不是测试项）。

做四件事，顺序不可颠倒：
  1. `param reset_all`——把全部参数置为固件默认值；
  2. 等 3.0 s，让固件 autosave 先写完（避免与我们的显式保存并发写 FRAM）；
  3. 核对关键值 = 默认后，显式 `param save`，再复核一次值和 `*` 标记；
  4. 保存确认成功后才发 `reboot`。

为什么不能 reset 完立刻 reboot（2026-10-23 源码核对）：
  - `param reset_all`（`src/systemcmds/param/param.cpp:360`）调用
    `param_reset_all()`（`src/lib/parameters/parameters.cpp:582`），后者
    `param_reset_all_internal(true)` 只是**请求** autosave；
  - `ParamAutosave::request()`（`src/lib/parameters/autosave.cpp:50-70`）固定延迟
    300 ms，且两次保存之间限速 2 s；立即 reboot 会把还没落盘的默认值丢掉，
    重启后又是旧配置。
  因此等 3.0 s（2 s 限速 + 0.3 s 延迟 + 0.3 s 写时间 + 余量）。

为什么等待后还要显式 `param save`（不能只看 `param show` 的 `*`）：
  - `param_reset_all_internal()` 只清 `user_config`，**不会设置 `params_unsaved` 位**
    （`parameters.cpp:545-585`）；而 `param show` 的 `*` 正是读 `params_unsaved`
    （`parameters.cpp:256-259`）。所以 reset 之后 marker 常常已经是空格，
    它**不能证明 autosave 已落盘**。
  - 显式 `param save` 是同步的：成功无输出，失败打印
    `ERROR [param] Param save failed (%i)`（`param.cpp:190-200`）。
    保存成功后固件会 `params_unsaved.reset()`（`parameters.cpp:760`），
    此后的 marker 才有参考意义（用于抓「保存后又有人改参数」的竞态）。
"""
from __future__ import annotations

import re
import time

# 三个关键时刻能代表「全部参数已回到默认」的锚点：
#   机型选择、RC 端口映射（本次产线报错的根因参数）、第一路陀螺的校准 ID。
# 都是固件默认值 0，且分别覆盖「机型/外设配置」「串口配置」「校准数据」三类。
DEFAULT_CHECKS = (
    ("SYS_AUTOSTART", 0),
    ("RC_CRSF_PRT_CFG", 0),
    ("CAL_GYRO0_ID", 0),
)

# 固件 autosave：固定延迟 300 ms；若距上次保存不足 2 s，会推迟到 2 s 边界；
# 写 FRAM 本身最坏约 300 ms（autosave.cpp:56-70、90 行注释）。
# 3.0 s = 2 s 限速 + 0.3 s 延迟 + 0.3 s 写时间 + 余量。
AUTOSAVE_WAIT = 3.0

_ANSI = re.compile(r'\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])')


class FactoryResetError(RuntimeError):
    """恢复默认配置过程中的可解释失败；GUI 直接展示这个文本。"""


def _strip_ansi(text: str) -> str:
    return _ANSI.sub('', text or "")


def _error_lines(text: str) -> list:
    return [ln.strip() for ln in _strip_ansi(text).splitlines()
            if ln.strip().startswith("ERROR")]


def _parse_param(out: str, name: str):
    """从 `param show NAME` 的输出里取 (value, marker)。

    固件格式（`param.cpp:672`）：
        x   NAME [used,index] : 0
        x * NAME [used,index] : 0     ← 第二列 `*` 表示未保存
        x + NAME [used,index] : 1.5   ← `+` 表示已保存但非默认
    返回 marker: ' '（已保存且为默认）/ '+'（已保存非默认）/ '*'（未保存）。
    找不到值返回 None——调用方必须把它当成失败，不能猜。
    """
    for line in _strip_ansi(out).splitlines():
        if name not in line or ':' not in line:
            continue
        parts = line.split()
        if name not in parts:
            continue
        try:
            colon = parts.index(':')
        except ValueError:
            continue
        if colon + 1 >= len(parts):
            continue
        i = parts.index(name)
        marker = parts[i - 1] if i > 0 and parts[i - 1] in ('*', '+') else ' '
        return parts[colon + 1], marker
    return None


def _run(conn, cmd, log, timeout, idle_timeout=1.0, max_retries=1, what=""):
    out = conn.send_nsh_command(cmd, timeout=timeout, max_retries=max_retries,
                                idle_timeout=idle_timeout) or ""
    log(f"[恢复默认] {what or cmd}: {len(out)} 字符")
    if not out.strip():
        raise FactoryResetError(
            f"`{cmd}` 没有回显/输出（链路或 NSH shell 异常）；未重启飞控")
    bad = _error_lines(out)
    if bad:
        raise FactoryResetError(
            f"`{cmd}` 返回报错（逐条列出）：" + "；".join(bad) + "；未重启飞控")
    return out


def restore_firmware_defaults(conn, log=None, sleep=time.sleep) -> dict:
    """恢复固件默认参数、确认落盘，然后 reboot。

    成功返回 {'verified': {...}, 'saved_by': 'autosave'|'param save',
              'reboot_sent': True}。
    任何一步失败抛 FactoryResetError，且**绝不发 reboot**：
      - reset 失败 → 参数可能没改；
      - 核对值不是 0 → reset 没生效；
      - 保存未确认 → 重启会回到旧配置，比不重启更糟。
    reboot 会让链路断开，属预期；调用方随后关闭连接并等待重连。
    """
    log = log or (lambda _m: None)

    _run(conn, "param reset_all", log, timeout=30.0, idle_timeout=2.0,
         what="param reset_all（全部参数置为固件默认值）")

    # 固件 autosave：固定延迟 300 ms + 两次保存最小间隔 2 s（autosave.cpp:56-70）。
    # 等 3.0 s 再核对，既给 autosave 留足时间，也避免我们和它同时写 FRAM。
    sleep(AUTOSAVE_WAIT)

    verified = {}
    for name, expected in DEFAULT_CHECKS:
        out = _run(conn, f"param show {name}", log, timeout=6.0,
                   idle_timeout=1.0, what=f"核对 {name}")
        parsed = _parse_param(out, name)
        if parsed is None:
            raise FactoryResetError(
                f"`param show {name}` 里找不到取值，无法确认默认配置；未重启飞控")
        value, marker = parsed
        try:
            numeric = float(value)
        except ValueError:
            raise FactoryResetError(
                f"{name} 的取值 `{value}` 无法解析，无法确认默认配置；未重启飞控")
        if int(numeric) != int(expected):
            raise FactoryResetError(
                f"{name} 仍为 {value}（应为默认 {expected}）——reset_all 未生效；未重启飞控")
        verified[name] = value
        log(f"[恢复默认] {name} = {value}（marker='{marker}'）")

    # reset_all 不置 params_unsaved 位，上面的 marker 不能证明 autosave 已落盘；
    # 这里必须显式保存一次（同步，失败会打印 ERROR 被 _run 抓住）。
    _run(conn, "param save", log, timeout=30.0, idle_timeout=2.0,
         what="param save（显式落盘）")
    sleep(0.3)

    # 保存后复核：值仍是默认，且 marker 不能是 *（防止保存后又被改过）。
    for name, expected in DEFAULT_CHECKS:
        out = _run(conn, f"param show {name}", log, timeout=6.0,
                   idle_timeout=1.0, what=f"复核 {name} 落盘")
        parsed = _parse_param(out, name)
        if parsed is None:
            raise FactoryResetError(
                f"保存后 `param show {name}` 里找不到取值，不能确认落盘；未重启飞控")
        value, marker = parsed
        if int(float(value)) != int(expected) or marker == '*':
            raise FactoryResetError(
                f"{name} 保存后为 {value}（marker='{marker}'），不能确认已落盘；未重启飞控")
        verified[name] = value
        log(f"[恢复默认] 落盘复核 {name} = {value}（marker='{marker}'）")

    # 只有「值 = 默认」且「显式保存成功」都确认后才重启。
    log("[恢复默认] 已确认默认值落盘，发 reboot")
    try:
        conn.send_nsh_command("reboot", timeout=6.0, max_retries=0,
                              idle_timeout=1.0)
    except Exception as e:  # 重启时串口掉线是预期，不把它当失败
        log(f"[恢复默认] reboot 后链路断开（预期）：{type(e).__name__}: {e}")

    return {"verified": verified, "saved_by": "param save", "reboot_sent": True}
