# 阈值登记册（THRESHOLDS）

> 机器可读真源：`js-app/app/core/ap-thresholds.js`（`TH` / `THRESHOLD_PAIRS` /
> `thresholdSpec`）、`sensors.js` 质量策略、`dynamic.js` 覆盖门限。本文件是登记册，
> **每次阈值变更必须记录变更原因和验证证据**（计划 16.2-3）。
>
> ⚠️ 当前**全部阈值 `validationStatus = UNVERIFIED`**——没有真实板卡与已知故障样本，
> 不得标记为已完成硬件验证（计划 15 警示，由 `test-hardware-matrix.mjs` 强制校验）。

## 6.4 统一结构

`thresholdSpec(key, baseline)` 返回：

```json
{ "metric": "...", "unit": "...", "warning": 0.05, "failure": 0.15,
  "conditions": {...}, "source": "...", "validationStatus": "UNVERIFIED",
  "profileVersion": "..." }
```

来源标注（basis/source 逐条见代码）：`spec`（器件规格）/ `empirical`（经验值）/
`protocol`（协议上限）。**经验值必须标 EMPIRICAL**，不得写成规格保证。

## AP 阈值对（ap-thresholds.js，判定器 `AP_*_STATUS` 码）

| 类别 | 键（TH / pairs） | 单位 | 性质 |
|------|------------------|------|------|
| 静止门 | stillGyroMean / stillGyroStd / stillAccelNormTol / stillAccelStd | rad/s、m/s² | spec + empirical，所有静止类判据的前置 |
| 陀螺 | gyroBiasSuspect / gyroBiasFail / gyroNoiseSuspect / gyroNoiseFail / gyroRail | rad/s | spec（零偏）+ empirical（噪声）+ protocol（i16 端点） |
| 加速度 | accelFailTol 等 | m/s² | spec |
| 磁力计 / 气压 / 温度 / GPS / 电池 | 见 `TH` 分组 | 各自单位 | spec + empirical |
| 参数系统 | 参数范围/关键参数 | — | spec（固件手册） |

- 适用条件：静止类判据需静止门通过；双侧信号交叉门控（P0-05：陀螺噪声的门=加计侧
  运动证据，加计/磁的门=合并门）。
- 静止门 WARN 只提示复测，不升级 FAIL（R15 背书语义保留）。

## 质量门控策略（sensors.js，采集侧）

| 策略 | maxAgeSec | minSamples | 来源 |
|------|-----------|------------|------|
| VEC（向量类传感器） | 0.2 | — | EMPIRICAL / UNVERIFIED（继承 master 新鲜度边界） |
| BARO | 0.2 | — | EMPIRICAL / UNVERIFIED |
| GPS | 1.5 | — | EMPIRICAL / UNVERIFIED |
| BATT | BATT_AGE_MAX | — | EMPIRICAL / UNVERIFIED |
| SD 卡容量 | 不设最小容量门槛 | GiB | 记录实际容量；仅按挂载、写入、覆盖写、读回与清理结果判定 |

语义：PX4 默认向量项沿用 master：age 缺失或 >0.2s → FAIL；三轴字段缺失/非法 → FAIL；发布率按固件参数/器件调度规则判断。不得额外用 8 样本门槛把主分支原本可判定的单快照降为 SKIP。其他明确配置了样本数门槛的项目仍可使用 `INSUFFICIENT → SKIP`。age = 平台 age + 缓存驻留（`effectiveAgeSec`）。

## 动态算法门限（dynamic.js）

| 门限 | 值 | 来源 |
|------|-----|------|
| 磁 360° 累计转角 PASS | ≥300° 且 ≥2 轴变化 | EMPIRICAL / UNVERIFIED |
| 磁 360° 累计转角 WARN | ≥90°（不足一周，提示复转） | EMPIRICAL / UNVERIFIED |
| 六面加速度容差 | 逐面模长（9.81±容差） | EMPIRICAL / UNVERIFIED |
| 同轴离差 | WARN | EMPIRICAL / UNVERIFIED |

## 变更记录（16.2-3）

| 日期 | 阈值 | 变更 | 原因 | 验证证据 | commit |
|------|------|------|------|----------|--------|
| 2026-11-21 | PX4 判据表 | R16-2026.11.21 | 工程化前基线 | 离线测试（非硬件验证） | 基线 3e4f5c4 |
| 2026-11-21 | AP 判据表 | R17（AP_JUDGE_VERSION） | 工程化前基线 | 离线测试（非硬件验证） | 基线 3e4f5c4 |
| 2026-12-17 | 全部阈值 | 标注 UNVERIFIED | 计划 6.4/15 要求显式验证状态 | 无真机 → 不得标 VERIFIED | 本次工程化改造 |

> 任何一条要改为 `VERIFIED`：必须附硬件实测记录（15.2 全字段）+ 变更原因 + Git commit，
> 并更新本表与 `HARDWARE-TEST-MATRIX.md`。
