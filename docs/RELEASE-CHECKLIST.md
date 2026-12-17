# 发布前验收清单（RELEASE-CHECKLIST）

> 每次发布逐项勾选；未通过项不得发布。与代码同步维护（16.2-6）。

## A. 版本与记录（16.2）

- [ ] 三条版本线分别核对：软件版本（`js-app/package.json`，当前 2.0.1 且**保持不动**为裁决）/
      Profile 版本（`hardware-profile.js`，1.0.0）/ 阈值版本（PX4 `R16-2026.11.21`、AP `R17`）
- [ ] `CHANGELOG.md` 已记录本次变更（含检测规则变化、兼容性影响）
- [ ] 发布记录了 Git commit（提交信息含版本与要点）
- [ ] 阈值若有变更：`THRESHOLDS.md` 变更表补全「原因 + 验证证据 + commit」
- [ ] 新增/删除/改变的检测项已同步 `DETECTION-MATRIX.md`（16.2-4/5）
- [ ] 九份工程文档与代码状态一致，无过期描述（16.2-6）

## B. 测试（计划 14）

- [ ] `npm test` 全绿（unit + integration + regression，退出码 0，汇总通过/失败数量留档）
- [ ] `npm run test:regression` P0 七条全过（不许任何 P0 退化）
- [ ] `node tools/smoke-electron-ipc.mjs` Electron 启动冒烟通过
- [ ] 烧录相关 v203-* 套件全绿（烧录功能未被检测整改波及——用户裁决核对）
- [ ] `npm run test:hardware` 矩阵诚实性通过（8 场景待实测、阈值全 UNVERIFIED、verified=0）

## C. 语义与边界（不可越界项）

- [ ] 五态+ERROR 语义抽查：ERROR 显示「检测错误」，无任何路径映射 PASS
- [ ] 缺数据/未安装 → SKIP；链路问题不判器件故障（计划 7.5）
- [ ] 报告 JSON+HTML 双格式导出可用，`missingFields` 如实标记，三级完成率分别显示
- [ ] 发布说明含**已知边界**：硬件 8 场景全部待实测、全部阈值 UNVERIFIED、
      UI 真实渲染与真机行为「待实测」——模拟测试通过不得表述为硬件验证完成
- [ ] 烧录侧参数/判据/NRST/Boot/供电未改动（裁决核对：`git diff` 范围复核）

## D. 交付物归档

- [ ] `docs/` 九文档 + `HARDWARE-TEST-MATRIX.md` + 工程化改造计划归档在库
- [ ] 测试日志/汇总留档（`docs/validation/` 或发布记录）
- [ ] 标签/发布物与 commit 对应（16.2-2）
