# 硬件 Profile（HARDWARE-PROFILES）

> 机器可读真源：`js-app/app/core/hardware-profile.js`（`PROFILES`），本文件与之同步。
> Profile 版本与软件版本、阈值版本**分别管理**（计划 16.2-1）。

## 支持板型

| profileId | 板型 | profileVersion | 状态 |
|-----------|------|----------------|------|
| `zettatree-v6x` | ZettaTree V6X（Pixhawk 系） | **1.0.0** | 当前唯一登记 Profile |
| （未登记板型） | 其他 Pixhawk/PX4 兼容板 | — | 无 Profile → 仍生成 master 固定的 3/3/1/2 传感器基准槽位；额外发现项可选，覆盖完整性标未配置 |

`resolveProfile({ boardModel })`：板型名 → Profile 或 null；`profileForTopology(topology)`
按 `topology.profileId` 解析。板型识别在 `basic.js detectTopology` 之前完成（阶段 1 起）。

## zettatree-v6x 预期设备清单

| type | 预期数量 | 槽位 | 说明 |
|------|----------|------|------|
| gyro | 3 | 0,1,2 | 三冗余 IMU（陀螺） |
| accel | 3 | 0,1,2 | 加速度计 |
| mag | 3 | 0,1,2 | #1 属 master 默认必测；#2/#3 可选扩展 |
| baro | 2 | 0,1 | 气压计 |
| gps | 2 | 0,1 | GPS（检测项为可选） |
| battery | 1 | 0 | 电源（检测项为可选） |

- 槽位语义：`slots = [0 .. expectedCount-1]`（`buildExpectedInventory` 推导）。
- **实例编号即真实编号**：检测项 id `gyro:2` = 物理第 3 路，标签 `IMU #3`
  ——缺 #1 时不重排顶替（P0-02）。
- 检测项 = **预期槽位 ∪ 实际检出**：预期 3 路只发布 2 路，`gyro:2` 照常生成且 `required:true`，开跑前 `diffInventory` 报 `missing`（P0-01）；磁力计 #2/#3 不属于 master 默认必测集。
- 未登记在清单的检出实例 → `extra`，如实展示但不裁决。

## 挂载与用途

- `buildPlan(topology, opts)`：默认选择始终由 master 固定清单决定；Profile 只补充身份与预期差异，不得自动扩张默认测试集；
  结果中保留 `state.profile / inventoryDiff`（计划开跑日志 + 界面缺失横幅）。
- 缺失/多余三分（matched/missing/extra）在检测前展示设备名称与预期位置（13.2-4）。
- Profile 变更必须同步：本文件 + `DETECTION-MATRIX.md` + `CHANGELOG.md`（16.2-4/6）。

## 验证状态

Profile 清单与真实板卡的比对属硬件实测范畴：**待实测**（见
`docs/engineering-refactor/HARDWARE-TEST-MATRIX.md` 场景 1/2/6）。
