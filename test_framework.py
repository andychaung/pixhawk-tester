import time
from enum import Enum
from dataclasses import dataclass, field
from typing import List, Optional


def enumerate_all(lines, sep=" | ") -> str:
    """把「本轮实测发现的全部问题条目」完整拼成一行，供结果信息栏显示。

    产线要求（2026-10-23）：判 FAIL/WARN 时信息栏必须**全部列出**，
    不接受旧写法 `f"{len(xs)} 条报错: {xs[0][:90]}"`——那种写法把第 2 条到第 N 条
    连同它们可能指向的其它故障一起藏掉了，行数本身不构成证据。

    规则：
      - 不做字符截断（一条都不删）；
      - 逐行折叠空白（板子上是 CRLF，日志行里也可能带制表符），保证单行可读；
      - **完全相同**的行合并成 `原文 xN`，重复次数如实报出——合并不丢信息，
        不同签名一律各自保留；
      - 保持首次出现顺序，方便和原始日志对照。
    """
    seen = {}
    order = []
    for raw in lines or []:
        line = " ".join(str(raw).replace("\r", " ").split())
        if not line:
            continue
        if line not in seen:
            seen[line] = 0
            order.append(line)
        seen[line] += 1
    out = []
    for line in order:
        n = seen[line]
        out.append(line if n == 1 else f"{line} x{n}")
    return sep.join(out)


class TestStatus(Enum):
    PASS = "PASS"
    FAIL = "FAIL"
    WARN = "WARN"
    SKIP = "SKIP"
    RUNNING = "RUNNING"
    PENDING = "PENDING"


@dataclass
class TestResult:
    name: str
    status: TestStatus
    message: str = ""
    duration: float = 0.0
    details: dict = field(default_factory=dict)


@dataclass
class TestSuite:
    name: str
    results: List[TestResult] = field(default_factory=list)
    start_time: float = 0.0
    end_time: float = 0.0

    @property
    def total(self) -> int:
        return len(self.results)

    @property
    def passed(self) -> int:
        return sum(1 for r in self.results if r.status == TestStatus.PASS)

    @property
    def failed(self) -> int:
        return sum(1 for r in self.results if r.status == TestStatus.FAIL)

    @property
    def skipped(self) -> int:
        return sum(1 for r in self.results if r.status == TestStatus.SKIP)

    @property
    def warned(self) -> int:
        """WARN = 本项没能实测/证据不足，不等于通过，必须在汇总里单独计数。"""
        return sum(1 for r in self.results if r.status == TestStatus.WARN)

    @property
    def duration(self) -> float:
        if self.end_time and self.start_time:
            return self.end_time - self.start_time
        return 0.0
