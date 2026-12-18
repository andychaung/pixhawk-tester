# 检测矩阵（DETECTION-MATRIX）

> 每次新增检测项必须更新本矩阵；删除或改变旧检测项必须在 `CHANGELOG.md` 记录兼容性影响
> （计划 16.2-4/5）。机器可读真源：`js-app/app/core/registry.js`（buildGroups/buildApGroups）
> 与 `js-app/app/core/dynamic.js`（DYNAMIC_TESTS）——以代码为准，本矩阵与之同步。

## 平台与级别总览

| 平台 | basic 基础 | deep 深度 | dynamic 高级动态 |
|------|-----------|-----------|------------------|
| PX4 | 启动日志、FRAM/param/base/imu/sd 可读、IO/PHY/ping | 传感器统计（gyro/accel/mag/baro/gps/battery 逐实例）、FRAM 写通路、CAN 环回 | 16 项动态（见下） |
| ArduPilot | ap:bootstate/link/firmware/still/sensors/px4-storage/rate/px4-hw | ap:gyro/accel/mag/baro/temp/gps/battery、params/keyparams/paramrange、ap:can | 同上（引导流程共用） |

## PX4 检测项（registry.js）

| ID | 级别 | 必需性 | 判定条件（摘要） |
|----|------|--------|------------------|
| boot:dmesg | basic | 必需 | 启动日志可读取（最先执行，提供 device_identified 前置） |
| gyro:x / accel:x / mag:x / baro:x | deep | 必需（Profile 槽位） | 数据质量门（新鲜度/样本数/数值有效性）→ 噪声 σ/零偏/漂移阈值；缺失实例 FAIL，topic 不发布 SKIP 待复测 |
| gps:0 / battery:0 | deep | 可选 | 同上（不参与必需完成率） |
| storage:fram / param / base / imu / sd | basic | 必需 | 对应存储区可读；未安装 → SKIP |
| storage:write | deep | 选做（默认关闭） | FRAM 写通路自检（调用 param save 持久化当前参数；操作员显式勾选并二次确认后才执行） |
| hardware:io / phy / ping | basic | 必需 | IO 引脚、eth0 PHY、网络连通；无输出/未安装 → SKIP 待复测 |
| can:loop | deep | 可选 | CAN1↔CAN2 跳线方向矩阵：每端口有发有收才 PASS（P0-06）；单向/部分 FAIL |

## ArduPilot 检测项（ap-tests.js buildApGroups）

| ID | 级别 | 判定条件（摘要） |
|----|------|------------------|
| ap:bootstate / link / firmware | basic | 自动驾驶仪类型、链路心跳、固件版本与板名 |
| ap:still | basic | 静止置信门（双侧信号：陀螺侧抖动 + 加计侧运动证据） |
| ap:gyro / accel / mag / baro / temp | deep | 静止门 + 6.4 阈值对（PASS/WARN/FAIL/UNKNOWN）；**陀螺噪声门=加计侧**（P0-05 交叉门控，噪声不被运动门遮蔽） |
| ap:gps / battery | deep | GPS 新鲜度/定位状态；电池必须有 5s 内有效电压证据，只有电流/剩余电量为 SKIP，过期电压为 WARN，非有限电压 FAIL |
| ap:params / keyparams / paramrange | deep | 参数系统、关键参数核对、参数范围 |
| ap:sensors / rate / px4-hw / px4-storage | basic | SYS_STATUS 传感器位、IMU 数据流、硬件 id、存储存在性 |
| ap:can | deep | CAN_FRAME 仅作 MAVLink 转发观测；有帧为 WARN、无帧为 SKIP，不判 CAN 控制器/物理总线 PASS |

## 高级动态（dynamic.js DYNAMIC_TESTS，16 项，全部 level=dynamic）

| 类别 | 项目（id 代表） | 判定要点 |
|------|-----------------|----------|
| 运动 | accel6（六面加速度）、gyro3（三轴旋转）、mag360（磁 360°） | 六面逐面模长，单面 WARN 不升级 FAIL（P0-04）；磁覆盖按**累计转角**（P0-03：满一周首尾平行属正常，90° 不得冒充） |
| 稳定性 | reboot10（重启）、power10（电源）、brownout（欠压） | 10 次重启成功率、电源波动、欠压恢复 |
| 接口 | pwm14/pwm400、uart（422/485）、rc（1000–2000）、can1000、ethernet | 输出/回读/量程/丢包统计 |
| 提示 | buzzer、thermal（非产线记录入口） | 蜂鸣器确认；温度类按产品规范人工记录 |

> 精确清单与字段以 `DYNAMIC_TESTS` 为准（含 `level:'dynamic'` 统一元数据）。

## 判定语义（全矩阵通用）

- 状态：PASS / WARN / FAIL / SKIP / ERROR（ERROR=程序执行错误，绝不映射 PASS）。
- 聚合裁决序（6.3）：FAIL > ERROR > 必需未执行 > 必需 SKIP > WARN > PASS。
- 缺数据 → SKIP「待复测」；未安装 → SKIP；链路/配置问题不判器件故障（7.5）。
- 实例身份：真实编号（#0/#2 不重排，P0-02）；预期缺失在计划层报出（P0-01）。
- 阈值一律 6.4 结构（metric/unit/warning/failure/source/validationStatus=UNVERIFIED），
  见 `docs/THRESHOLDS.md`。
