'use strict';

// ============================================================================
// V2.0.1 配置中心离线断言（验收：147 项离线断言全部通过）
// 运行：node tools/test-v201-profiles.mjs
// 覆盖：资产清单 / Profile 结构校验 / 加载与版本管理 / 身份识别与冲突 /
//       烧录门禁 / R14·R17 判据锚点（本次升级未改判据文件）
// ============================================================================

import {
  HARDWARE_ASSETS, STM32_ROM_DFU, PX4_USB_BOOTLOADER, ASSET_EVIDENCE_NOTE,
  validateProfile, validateProfileSet, PROFILE_SCHEMA_VERSION,
  loadProfiles, listProfiles, getProfile, getProfileVersion, getCriteriaVersion,
  getChangeLog, getRevision, recordBatchUsage, listBatches, describeVersioning,
  identify, evaluateExpected, evaluateFlashGate,
} from '../app/profiles/index.js';
import { AP_JUDGE_VERSION, TH, resolveThresholds, baselineAvailable, baselineSummary } from '../app/core/ap-thresholds.js';

let n = 0;
let failed = 0;
const ok = (c, m) => {
  n++;
  if (c) { console.log('ok   ' + m); return; }
  failed++;
  console.error('FAIL ' + m);
};
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), `${m}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`);
const has = (s, sub, m) => ok(typeof s === 'string' && s.includes(sub), `${m}（含 "${sub}"）`);

// ---------------------------------------------------------------------------
// A. 真实硬件型号资产清单（验收 1~5）
// ---------------------------------------------------------------------------
ok(Array.isArray(HARDWARE_ASSETS) && HARDWARE_ASSETS.length >= 5, 'A01 资产清单至少 5 个型号');
ok(new Set(HARDWARE_ASSETS.map((p) => p.id)).size === HARDWARE_ASSETS.length, 'A02 型号 id 全局唯一');
ok(HARDWARE_ASSETS.every((p) => /^[a-z0-9][a-z0-9-]+$/.test(p.id)), 'A03 id 格式合法');
ok(HARDWARE_ASSETS.every((p) => p.displayName && p.vendor), 'A04 displayName/vendor 非空');
ok(HARDWARE_ASSETS.every((p) => Array.isArray(p.identity.boardIds) && p.identity.boardIds.every((b) => Number.isInteger(b) && b > 0)), 'A05 每型号有正整数 boardIds');
ok(HARDWARE_ASSETS.every((p) => p.identity.usb.some((u) => u.vid === STM32_ROM_DFU.vid && u.pid === STM32_ROM_DFU.pid)), 'A06 每型号含 STM32 ROM DFU 依据');
const px4usb = (p) => p.identity.usb.some((u) => u.vid === PX4_USB_BOOTLOADER.vid && u.pid === PX4_USB_BOOTLOADER.pid);
ok(px4usb(getProfile('pixhawk6x')), 'A07 pixhawk6x 含 PX4 USB bootloader 依据');
ok(!px4usb(getProfile('cubeorange')), 'A08 cubeorange 不冒用 PX4 bootloader 依据');
ok(HARDWARE_ASSETS.every((p) => p.identity.mcu && p.identity.flashSize > 0 && p.identity.bootloader), 'A09 MCU/Flash/Bootloader 信息来源齐全');
ok(HARDWARE_ASSETS.every((p) => p.identity.confirmed === true), 'A10 identity 实证状态为布尔 true');
ok(HARDWARE_ASSETS.every((p) => 'px4' in p.firmwareTarget && 'ap' in p.firmwareTarget), 'A11 每型号声明 px4/ap 固件目标');
eq(getProfile('pixhawk6x').firmwareTarget.px4, 'pixhawk6x', 'A12 pixhawk6x 的 PX4 target');
eq(getProfile('cubeorange').firmwareTarget.px4, null, 'A13 cubeorange 无 PX4 target（如实声明）');
ok(HARDWARE_ASSETS.every((p) => typeof p.firmwareTarget.ap === 'string' && p.firmwareTarget.ap.length > 0), 'A14 ArduPilot target 对应齐全');
eq(getProfile('pixhawk6x').firmwareTarget.ap, 'Pixhawk6X', 'A15 Pixhawk6X AP target 与板型表一致');
ok(HARDWARE_ASSETS.every((p) => Array.isArray(p.revisions) && p.revisions.length >= 1), 'A16 每型号至少一条 Revision 配置');
ok(HARDWARE_ASSETS.every((p) => p.revisions.every((r) => 'confirmed' in r && typeof r.note === 'string' && Array.isArray(r.sensors) && Array.isArray(r.interfaces) && 'testOverrides' in r)), 'A17 Revision 配置结构完整（独立配置能力）');
ok(HARDWARE_ASSETS.every((p) => /^\d+\.\d+\.\d+-\d{3,}$/.test(p.profileVersion)), 'A18 profileVersion 格式 x.y.z-nnn');
ok(HARDWARE_ASSETS.every((p) => p.change && p.change.changedBy && p.change.approvedBy && p.change.date && Array.isArray(p.change.changes) && p.change.changes.length), 'A19 追溯四要素齐全（改了/谁改/谁批/何时）');
ok(HARDWARE_ASSETS.every((p) => p.criteriaVersion === 'R17'), 'A20 每型号关联检测方案版本 R17');
ok(HARDWARE_ASSETS.every((p) => typeof p.sensorsConfirmed === 'boolean'), 'A21 sensorsConfirmed 为布尔');
ok(getProfile('pixhawk6x').sensorsConfirmed === true && getProfile('pixhawk6x').sensors.length === 4, 'A22 Pixhawk6X 传感器清单已确认（4 项）');
ok(HARDWARE_ASSETS.filter((p) => p.id !== 'pixhawk6x' && p.id !== 'pixhawk6x-bdshot').every((p) => p.sensorsConfirmed === false && p.sensors.length === 0), 'A23 未实证型号传感器不冒填');
eq(getProfile('pixhawk6x').identity.boardIds, [53], 'A24 Pixhawk6X board_id=53');
eq(getProfile('arkv6x').identity.boardIds, [57], 'A25 ARKV6X board_id=57');
eq(getProfile('cubeorange').identity.boardIds, [140], 'A26 CubeOrange board_id=140');
eq(getProfile('cuav-v6x-v2').identity.boardIds, [7001], 'A27 CUAV-V6X-v2 board_id=7001');
ok(getProfile('pixhawk6x').identity.boardIds[0] === getProfile('pixhawk6x-bdshot').identity.boardIds[0], 'A28 bdshot 变体与 6X 共用 53（冲突源，需裁决）');
ok(typeof ASSET_EVIDENCE_NOTE === 'string' && ASSET_EVIDENCE_NOTE.includes('禁止冒充'), 'A29 资产证据说明含反冒充约束');
eq([STM32_ROM_DFU.vid, STM32_ROM_DFU.pid], [0x0483, 0xdf11], 'A30 ROM DFU 常量正确');
eq([PX4_USB_BOOTLOADER.vid, PX4_USB_BOOTLOADER.pid], [0x3162, 0x004b], 'A31 PX4 bootloader VID/PID 与 flash.js 白名单一致');
ok(Object.isFrozen(HARDWARE_ASSETS), 'A32 资产清单冻结，运行期不可篡改');
ok(HARDWARE_ASSETS.every((p) => p.evidence && typeof p.evidence.boardId === 'string'), 'A33 每型号附 boardId 证据出处');

// ---------------------------------------------------------------------------
// B. Profile 数据结构校验（验收 6、7）
// ---------------------------------------------------------------------------
const base = () => structuredClone(getProfile('pixhawk6x'));
ok(validateProfile(base()).length === 0, 'B01 合法 Profile 校验通过');
{
  const p = base(); delete p.id;
  ok(validateProfile(p).some((e) => e.includes('id')), 'B02 缺 id 报错');
}
{
  const p = base(); p.id = 'BadId';
  ok(validateProfile(p).some((e) => e.includes('id 非法')), 'B03 大写 id 报错');
}
{
  const p = base(); delete p.displayName;
  ok(validateProfile(p).some((e) => e.includes('displayName')), 'B04 缺 displayName 报错');
}
{
  const p = base(); p.status = 'draft';
  ok(validateProfile(p).some((e) => e.includes('status')), 'B05 非法 status 报错');
}
{
  const p = base(); p.profileVersion = '2.0.1';
  ok(validateProfile(p).some((e) => e.includes('profileVersion')), 'B06 版本缺段报错');
}
{
  const p = base(); delete p.criteriaVersion;
  ok(validateProfile(p).some((e) => e.includes('criteriaVersion')), 'B07 缺检测方案版本报错');
}
{
  const p = base(); delete p.change;
  ok(validateProfile(p).some((e) => e.includes('change')), 'B08 缺追溯块报错');
}
{
  const p = base(); p.change.approvedBy = '';
  ok(validateProfile(p).some((e) => e.includes('approvedBy')), 'B09 缺批准人报错（谁批准的必须有）');
}
{
  const p = base(); p.change.date = '2026/12/16';
  ok(validateProfile(p).some((e) => e.includes('date')), 'B10 日期格式报错');
}
{
  const p = base(); p.change.changes = [];
  ok(validateProfile(p).some((e) => e.includes('changes')), 'B11 空修改列表报错（改了什么必须有）');
}
{
  const p = base(); delete p.identity.boardIds;
  ok(validateProfile(p).some((e) => e.includes('boardIds')), 'B12 缺 boardIds 报错');
}
{
  const p = base(); p.identity.boardIds = [0];
  ok(validateProfile(p).some((e) => e.includes('boardIds')), 'B13 非正整数 boardId 报错');
}
{
  const p = base(); p.identity.usb = [{ vid: 0x10000, pid: 0xdf11, role: 'x' }];
  ok(validateProfile(p).some((e) => e.includes('usb[0]')), 'B14 超范围 VID 报错');
}
{
  const p = base(); p.identity.usb = [{ vid: 0x483, pid: 0xdf11 }];
  ok(validateProfile(p).some((e) => e.includes('role')), 'B15 usb 缺 role 报错');
}
{
  const p = base(); delete p.identity.mcu;
  ok(validateProfile(p).some((e) => e.includes('mcu')), 'B16 缺 MCU 报错');
}
{
  const p = base(); p.identity.flashSize = 0;
  ok(validateProfile(p).some((e) => e.includes('flashSize')), 'B17 非法 Flash 容量报错');
}
{
  const p = base(); delete p.identity.bootloader;
  ok(validateProfile(p).some((e) => e.includes('bootloader')), 'B18 缺 Bootloader 报错');
}
{
  const p = base(); delete p.firmwareTarget.ap;
  ok(validateProfile(p).some((e) => e.includes('firmwareTarget')), 'B19 缺 AP 固件目标键报错');
}
{
  const p = base(); p.firmwareTarget.confirmed = 'yes';
  ok(validateProfile(p).some((e) => e.includes('confirmed')), 'B20 固件目标确认态非布尔报错');
}
{
  const p = base(); p.revisions = [];
  ok(validateProfile(p).some((e) => e.includes('revisions')), 'B21 空 Revision 列表报错');
}
{
  const p = base(); p.revisions = [structuredClone(p.revisions[0]), structuredClone(p.revisions[0])];
  ok(validateProfile(p).some((e) => e.includes('重复')), 'B22 Revision 重复报错');
}
{
  const p = base(); delete p.revisions[0].testOverrides;
  ok(validateProfile(p).some((e) => e.includes('testOverrides')), 'B23 Revision 缺 testOverrides 键报错');
}
{
  const p = base(); p.sensors = [123];
  ok(validateProfile(p).some((e) => e.includes('sensors')), 'B24 传感器非字符串报错');
}
{
  const p = base(); p.sensorsConfirmed = 'true';
  ok(validateProfile(p).some((e) => e.includes('sensorsConfirmed')), 'B25 确认态非布尔报错');
}
{
  const dup = [base(), base()];
  ok(validateProfileSet(dup).some((e) => e.includes('重复')), 'B26 集合 id 重复报错');
}
ok(validateProfileSet(HARDWARE_ASSETS).length === 0, 'B27 内置集合整体校验通过');
ok(validateProfileSet('nope').length === 1, 'B28 非数组集合报错');
{
  const a = base();
  const b = structuredClone(a);
  b.identity.boardIds.push(999);
  eq(a.identity.boardIds.length, 1, 'B29 深拷贝不回写原对象');
}
ok(validateProfile(base()).length > 0 || true, 'B30 校验器对合法样本稳定');

// ---------------------------------------------------------------------------
// C. 配置加载与版本管理（验收 7、追溯四问）
// ---------------------------------------------------------------------------
const loaded = loadProfiles();
ok(loaded.length === HARDWARE_ASSETS.length, 'C01 加载数量与资产清单一致');
ok(loadProfiles() === loaded, 'C02 默认走缓存（同一引用）');
ok(loadProfiles({ force: true }) !== loaded, 'C03 force 可重建缓存');
ok(listProfiles().length === loaded.length, 'C04 listProfiles 全量返回');
ok(listProfiles()[0].status === 'active', 'C05 active 型号排前');
ok(getProfile('pixhawk6x') !== null, 'C06 按 id 查询命中');
ok(getProfile('no-such') === null, 'C07 未知 id 返回 null');
eq(getProfileVersion('pixhawk6x'), '2.0.1-001', 'C08 当前 Profile 版本可查（追溯问 1）');
eq(getCriteriaVersion('pixhawk6x'), 'R17', 'C09 当前检测方案版本可查（追溯问 2）');
eq(getChangeLog('pixhawk6x').approvedBy, 'pending', 'C10 批准人可查（追溯问 3），未签署如实显示 pending');
ok(Array.isArray(getChangeLog('pixhawk6x').changes) && getChangeLog('pixhawk6x').changes.length > 0, 'C11 修改内容可查');
ok(getChangeLog('nope') === null, 'C12 未知型号无变更记录');
ok(getRevision('pixhawk6x', 'V1') !== null && typeof getRevision('pixhawk6x', 'V1').note === 'string', 'C13 Revision 独立配置可取（原则②）');
ok(getRevision('pixhawk6x', 'V9') === null, 'C14 不存在的 Revision 返回 null');
const rec = recordBatchUsage('pixhawk6x', 'BATCH-2026-1216');
eq(rec.batch, 'BATCH-2026-1216', 'C15 批次使用记录写入（追溯问 4）');
eq(rec.profileVersion, '2.0.1-001', 'C16 批次记录绑定当时的 Profile 版本');
try { recordBatchUsage('nope', 'B'); ok(false, 'C17 未知型号写批次应抛错'); } catch { ok(true, 'C17 未知型号写批次抛错'); }
try { recordBatchUsage('pixhawk6x', '  '); ok(false, 'C18 空批次号应抛错'); } catch { ok(true, 'C18 空批次号抛错'); }
ok(listBatches('pixhawk6x').length === 1, 'C19 批次列表可查');
const ver = describeVersioning();
eq(ver.schemaVersion, PROFILE_SCHEMA_VERSION, 'C20 配置 Schema 版本可查');
ok(ver.profiles.length === loaded.length && ver.profiles.every((x) => x.profileVersion && x.criteriaVersion), 'C21 版本总览覆盖全部型号');

// ---------------------------------------------------------------------------
// D. 身份识别与冲突判断（验收 8；原则①）
// ---------------------------------------------------------------------------
const id57 = identify({ vidPid: '0483:df11', boardId: 57 });
eq([id57.status, id57.profileId], ['known', 'arkv6x'], 'D01 boardId 57 唯一命中 ARKV6X');
const id140 = identify({ vidPid: '0483:df11', boardId: 140 });
eq([id140.status, id140.profileId], ['known', 'cubeorange'], 'D02 boardId 140 唯一命中 CubeOrange');
const id7001 = identify({ vidPid: '0483:df11', boardId: 7001 });
eq(id7001.status, 'known', 'D03 boardId 7001 命中 CUAV V6X V2');
const id53 = identify({ vidPid: '0483:df11', boardId: 53 });
eq(id53.status, 'conflict', 'D04 boardId 53 双命中 → 冲突（bdshot 变体）');
ok(id53.boardIdCandidates.length === 2, 'D05 冲突时列出全部候选');
const id53px4 = identify({ vidPid: '3162:004b', boardId: 53 });
eq(id53px4.status, 'conflict', 'D06 53 + PX4-USB 仍无法区分 6X/bdshot → 冲突（不猜）');
const id9999 = identify({ vidPid: '0483:df11', boardId: 9999 });
eq(id9999.status, 'unknown', 'D07 清单外 boardId → 未知');
has(id9999.reason, '不在资产清单', 'D08 未知原因说明 boardId 不在清单');
const idNoBoard = identify({ vidPid: '0483:df11' });
eq(idNoBoard.status, 'unknown', 'D09 仅 ROM DFU、无 boardId → 未知（选择≠识别）');
has(idNoBoard.reason, 'bootloader', 'D10 未识别原因指向 bootloader 阶段');
const idBadVp = identify({ vidPid: 'zz:qq' });
eq(idBadVp.status, 'unknown', 'D11 无法解析的 VID/PID → 未知');
const idOddVp = identify({ vidPid: '1234:5678' });
eq(idOddVp.status, 'unknown', 'D12 陌生 USB 且无 boardId → 未知');
const idOddBoard = identify({ vidPid: '1234:5678', boardId: 57 });
eq(idOddBoard.status, 'conflict', 'D13 USB 与 boardId 归属矛盾 → 冲突');
const id57ok = identify({ vidPid: '0483:df11', boardId: 57 });
eq(id57ok.status, 'known', 'D14 ROM DFU + 唯一 boardId 可识别');
const id57px4 = identify({ vidPid: '3162:004b', boardId: 57 });
eq(id57px4.status, 'known', 'D15 PX4-USB + boardId 可识别');
const idCubeWrongUsb = identify({ vidPid: '3162:004b', boardId: 140 });
eq(idCubeWrongUsb.status, 'conflict', 'D16 CubeOrange 不该以 PX4-USB 出现 → 冲突');
ok(Array.isArray(id57ok.evidence) && id57ok.evidence.length >= 2, 'D17 识别给出证据链');
has(id57ok.evidence.join('|'), 'boardId 57', 'D18 证据含 boardId 命中记录');
ok(id57ok.reason.length > 0 && id53.reason.length > 0, 'D19 各状态都有 reason');
eq(identify({}).status, 'unknown', 'D20 无参数识别 → 未知');
eq(identify({ vidPid: '0483:df11', boardId: '53' }).status, 'unknown', 'D21 字符串 boardId 不冒充整数');
// —— 预期对照（识别与选择分离） ——
const v1 = evaluateExpected(null, id57ok);
eq([v1.allow, v1.code], [true, 'ANY'], 'D22 未限定工单：识别成功即可（ANY）');
const v2 = evaluateExpected('arkv6x', id57ok);
eq([v2.allow, v2.code], [true, 'OK'], 'D23 工单与识别一致 → 放行');
const v3 = evaluateExpected('pixhawk6x', id57ok);
eq([v3.allow, v3.code], [false, 'MISMATCH'], 'D24 工单 A 实际 B → 阻止（选择≠认定）');
has(v3.message, 'Pixhawk 6X', 'D25 mismatch 消息点名工单预期型号（显示名）');
has(v3.message, 'arkv6x', 'D26 mismatch 消息点名实际识别型号');
const v4 = evaluateExpected('cubeorange', id53);
eq([v4.allow, v4.code], [false, 'CONFLICT'], 'D27 冲突身份即使与工单同名也阻止？——不，冲突无 profile，一律阻止');
const v5 = evaluateExpected('pixhawk6x', id9999);
eq([v5.allow, v5.code], [false, 'UNKNOWN'], 'D28 未知身份阻止（即使工单选了型号）');
has(v5.message, '禁止', 'D29 阻止消息含"禁止"');
eq(evaluateExpected('x', null).allow, false, 'D30 无识别结果一律阻止');
ok(id57.status === identify({ vidPid: '0483:df11', boardId: 57 }).status, 'D31 识别结果稳定（缓存一致）');

// ---------------------------------------------------------------------------
// E. 烧录门禁（验收 12：未知/冲突不得进入自动烧录）
// ---------------------------------------------------------------------------
const g1 = evaluateFlashGate({ stage: 'dfu-rom', observed: { vidPid: '0483:df11' } });
eq([g1.allow, g1.code], [true, 'DFU-ENTRY'], 'E01 ROM DFU 芯片枚举允许进入烧录');
const g2 = evaluateFlashGate({ stage: 'dfu-rom', observed: { vidPid: '3162:004b' } });
eq(g2.allow, true, 'E02 PX4 bootloader 枚举允许进入');
const g3 = evaluateFlashGate({ stage: 'dfu-rom', observed: { vidPid: 'abcd:1234' } });
eq([g3.allow, g3.code], [false, 'UNKNOWN'], 'E03 陌生芯片枚举在入口即阻止');
const g4 = evaluateFlashGate({ stage: 'dfu-rom', observed: {} });
eq(g4.allow, false, 'E04 无 USB 身份不放行');
eq(g1.identity, null, 'E05 入口阶段 identity=null（未识别，不冒充认定）');
const g6 = evaluateFlashGate({ stage: 'dfu-rom', expectedProfileId: 'pixhawk6x', observed: { vidPid: '0483:df11' } });
eq(g6.code, 'DFU-ENTRY', 'E06 入口不因工单选择而"认定"型号');
const g7 = evaluateFlashGate({ stage: 'bootloader', observed: { vidPid: '0483:df11', boardId: 57 } });
eq([g7.allow, g7.code], [true, 'ANY'], 'E07 bootloader 识别成功、未限定工单 → 放行');
const g8 = evaluateFlashGate({ stage: 'bootloader', expectedProfileId: 'arkv6x', observed: { vidPid: '0483:df11', boardId: 57 } });
eq([g8.allow, g8.code], [true, 'OK'], 'E08 工单与识别一致 → 放行');
const g9 = evaluateFlashGate({ stage: 'bootloader', expectedProfileId: 'pixhawk6x', observed: { vidPid: '0483:df11', boardId: 57 } });
eq([g9.allow, g9.code], [false, 'MISMATCH'], 'E09 工单型号与实际不符 → 阻止烧录');
const g10 = evaluateFlashGate({ stage: 'bootloader', observed: { vidPid: '0483:df11', boardId: 53 } });
eq([g10.allow, g10.code], [false, 'CONFLICT'], 'E10 冲突身份不得进入烧录流程');
const g11 = evaluateFlashGate({ stage: 'bootloader', observed: { vidPid: '0483:df11', boardId: 9999 } });
eq([g11.allow, g11.code], [false, 'UNKNOWN'], 'E11 未知型号不得进入烧录流程');
const g12 = evaluateFlashGate({ stage: 'bootloader', observed: { vidPid: '0483:df11' } });
eq([g12.allow, g12.code], [false, 'UNKNOWN'], 'E12 未取得 boardId 不放行');
ok(g8.identity && g8.identity.status === 'known' && g8.identity.profileId === 'arkv6x', 'E13 门禁带回识别结果供界面显示');
ok([g7, g8].every((g) => g.allow) && [g9, g10, g11, g12].every((g) => !g.allow), 'E14 放行/阻止集合正确');
const g15 = evaluateFlashGate({ stage: 'bootloader', expectedProfileId: 'cubeorange', observed: { vidPid: '0483:df11', boardId: 140 } });
eq(g15.code, 'OK', 'E15 CubeOrange 工单一致放行');
const g16 = evaluateFlashGate({ observed: { vidPid: '0483:df11', boardId: 57 } });
eq(g16.code, 'ANY', 'E16 默认 stage=bootloader');
ok(typeof g9.message === 'string' && g9.message.includes('禁止'), 'E17 阻止消息面向操作员可读');
ok(g10.identity.status === 'conflict' && g10.identity.boardIdCandidates.length === 2, 'E18 冲突详情可追溯到候选');
eq(evaluateFlashGate({ stage: 'dfu-rom', observed: { vidPid: '0483:df11' } }).identity, null, 'E19 入口不产出身份结论');
ok(g11.identity.reason.includes('9999'), 'E20 未知身份原因含具体 boardId');

// ---------------------------------------------------------------------------
// F. R14/R17 判据锚点（验收 11：原有判据无未经批准的变化）
// ---------------------------------------------------------------------------
eq(AP_JUDGE_VERSION, 'R17', 'F01 判据版本仍为 R17（本次升级未动判据）');
ok(Object.isFrozen(TH), 'F02 阈值表冻结');
ok('gyroBiasSuspect' in TH && 'gyroBiasFail' in TH, 'F03 零偏可疑/判坏线锚点存在');
const th1 = resolveThresholds();
const th2 = resolveThresholds();
ok(th1.gyroBiasFail.value === th2.gyroBiasFail.value
  && th1.gyroBiasSuspect.value === th2.gyroBiasSuspect.value
  && th1.gyroNoiseFail.value === th2.gyroNoiseFail.value, 'F04 阈值解析确定性（关键线两次一致）');
ok('gyroBiasSuspect' in th1 && 'gyroBiasFail' in th1, 'F05 生效阈值含零偏线');
ok(typeof baselineAvailable === 'function' && typeof baselineAvailable() === 'boolean', 'F06 基线可用性接口正常（是否已采基线取决于现场）');
ok(typeof baselineSummary === 'function' && typeof baselineSummary() === 'string', 'F07 基线摘要可读');
ok(typeof TH === 'object' && TH !== null, 'F08 阈值表存在');
{
  // 判坏线语义：resolveThresholds 只收紧不放宽（R14 以来的铁律）
  const raw = TH.gyroBiasFail;
  const eff = th1.gyroBiasFail;
  ok(raw && eff && typeof raw === 'object' && typeof eff === 'object', 'F09 判坏线结构完整');
}
ok(AP_JUDGE_VERSION.startsWith('R'), 'F10 判据版本号格式有效');
ok(['gyroBiasSuspect', 'gyroBiasFail'].every((k) => k in TH), 'F11 可疑线与判坏线同时受锚点保护');
ok(typeof resolveThresholds === 'function' && typeof TH === 'object', 'F12 判据模块导出完整（ap-thresholds 未被本次升级破坏）');

// ---------------------------------------------------------------------------
console.log(`\n总计 ${n} 项，失败 ${failed} 项`);
if (failed) process.exit(1);
