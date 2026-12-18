'use strict';

// FRAM 持久化写入 SOP 回归（计划第八节 · 阶段 6 · REM-07）：
//   ①确认板卡 ②写前参数快照 ③允许写入确认 ④供电检查(人工) ⑤授权确认
//   ⑥执行测试 ⑦写后复读比较 ⑧记录执行结果/授权/异常
// 锁定：默认关闭+二次确认不被绕过、写前快照不健康绝不盲写、
//       写后两次复读比较、evidence 可追溯、授权确认有日志记录。
// 全部离线执行，不连接真实硬件、不写入板上数据。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { testFramWriteRoundtrip } from '../app/core/memory.js';
import { PASS, FAIL, WARN, SKIP } from '../app/core/sensors.js';

let pass = 0;
let fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; return; }
  fail++;
  console.error(`  ✗ ${msg}`);
}
function eq(a, b, msg) {
  ok(a === b, `${msg}（期望 ${b}，实际 ${a}）`);
}

const READTEST_OK = 'readtest OK\nreading /fs/mtd_params expecting 32768';
const BSON_OK = [
  'BSON document size 710',
  'BSON decoded 710 bytes',
  'BSON_INT32: SYS_AUTOSTART',
  'BSON_STRING: CAL_ACC0_ID',
  'BSON_EOO',
].join('\n');
const BSON_OPEN_FAIL = "open '/fs/mtd_params' failed";

/** 按命令前缀分派的离线假连接；统计 param save 调用次数（盲写保护断言用）。 */
function mockConn({ readtest = READTEST_OK, bson = BSON_OK, save = 'params saved' } = {}) {
  const calls = { save: 0, bson: 0 };
  const conn = {
    calls,
    flush: async () => {},
    sendNshCommand: async (cmd) => {
      if (cmd.startsWith('mtd readtest')) return readtest;
      if (cmd.startsWith('bsondump')) { calls.bson += 1; return typeof bson === 'function' ? bson(calls.bson) : bson; }
      if (cmd.startsWith('param save')) { calls.save += 1; return save; }
      return '';
    },
  };
  return conn;
}

console.log('— ②⑥⑦⑧ 全链路：快照→save→两次复读→证据落档 —');
{
  const conn = mockConn();
  const r = await testFramWriteRoundtrip(conn);
  eq(r.status, PASS, '健康参数包写通路自检 → PASS');
  ok(/节点清单完全一致/.test(r.detail), '结论写明两次复读一致');
  const e = r.evidence;
  ok(!!e, '返回带 evidence（计划⑧可追溯）');
  eq(e.phase, 'verified', '阶段标记为 verified');
  eq(e.persistentWrite, true, '如实标记本次执行了持久化写入');
  ok(e.snapshot && e.snapshot.nodes === 2 && e.snapshot.docSize === 710, '②写前快照入档（节点/字节）');
  ok(e.save && e.save.ok === true && e.save.outputLines >= 1, '⑥param save 执行结果入档');
  ok(e.reread1 && e.reread2 && e.reread1.docSize === e.reread2.docSize, '⑦两次写后复读入档且可比较');
  eq(conn.calls.save, 1, '只执行一次 param save（不重复盲写）');
}

console.log('— 盲写保护：写前快照不健康 → 绝不执行 param save —');
{
  const conn = mockConn({ bson: BSON_OPEN_FAIL });
  const r = await testFramWriteRoundtrip(conn);
  eq(r.status, FAIL, '快照打不开 → FAIL');
  ok(/本项不做盲写/.test(r.detail), '结论声明不做盲写');
  eq(conn.calls.save, 0, '快照不健康时 param save 调用次数为 0（计划③/安全门）');
  eq(r.evidence.persistentWrite, false, 'evidence 如实标记未执行写入');
  eq(r.evidence.phase, 'snapshot', '阶段标记停在 snapshot');
}

console.log('— 快照缺失：bsondump 无输出 FAIL；命令不可用 SKIP；均不写 —');
{
  const c1 = mockConn({ bson: '' });
  const r1 = await testFramWriteRoundtrip(c1);
  eq(r1.status, FAIL, '无输出 → FAIL（master 默认必测项无有效快照）');
  eq(c1.calls.save, 0, '无输出不盲写');
  const c2 = mockConn({ bson: 'bsondump: command not found' });
  const r2 = await testFramWriteRoundtrip(c2);
  eq(r2.status, SKIP, '无 bsondump 命令、写通路无法验证 → SKIP');
  eq(c2.calls.save, 0, '无法校验内容就不写');
}

console.log('— 写后复读失败与不一致 → FAIL 且证据在档 —');
{
  const c1 = mockConn({ bson: (n) => (n === 1 ? BSON_OK : BSON_OPEN_FAIL) });
  const r1 = await testFramWriteRoundtrip(c1);
  eq(r1.status, FAIL, '写后读不回 → FAIL');
  eq(r1.evidence.phase, 'reread', '阶段标记 reread');
  eq(r1.evidence.persistentWrite, true, '写命令已发出，如实标记');
  const half = 'BSON document size 710\nBSON decoded 400 bytes\nBSON_INT32: A';
  const c2 = mockConn({ bson: (n) => (n === 1 ? BSON_OK : half) });
  const r2 = await testFramWriteRoundtrip(c2);
  eq(r2.status, FAIL, '复读字节数不符 → FAIL');
  ok(!!r2.evidence.reread1 && !r2.evidence.reread2, '第一次复读失败时只记 reread1');
  const c3 = mockConn({ bson: (n) => (n <= 2 ? BSON_OK : 'BSON document size 710\nBSON decoded 710 bytes\nBSON_INT32: SYS_AUTOSTART\nBSON_EOO') });
  const r3 = await testFramWriteRoundtrip(c3);
  eq(r3.status, FAIL, '两次复读节点清单不一致 → FAIL');
  ok(r3.evidence.reread1 && r3.evidence.reread2, '两次复读均入档');
}

console.log('— param save 报错 → FAIL 且失败行入档 —');
{
  const conn = mockConn({ save: 'ERROR [param] export failed' });
  const r = await testFramWriteRoundtrip(conn);
  eq(r.status, FAIL, 'save 报错 → FAIL');
  ok(Array.isArray(r.evidence.saveFailedLines) && r.evidence.saveFailedLines.length === 1, '失败行入档');
}

console.log('— 静态：master 默认选择 + 独立二次确认 + 授权日志 + 执行顺序（计划①~⑧）—');
{
  const here = dirname(fileURLToPath(import.meta.url));
  const regSrc = readFileSync(join(here, '..', 'app', 'core', 'registry.js'), 'utf8');
  const viewSrc = readFileSync(join(here, '..', 'app', 'views', 'basic.js'), 'utf8');
  const memSrc = readFileSync(join(here, '..', 'app', 'core', 'memory.js'), 'utf8');

  const writeItem = /id:\s*'storage:write'[\s\S]{0,200}?default:\s*true[\s\S]{0,80}?required:\s*true/.test(regSrc);
  ok(writeItem, 'storage:write 属 master 默认必测项；实际写入仍由二次确认门控制');
  ok((viewSrc.match(/confirmPersistentWrite\(/g) || []).length >= 3,
    'confirmPersistentWrite 定义 + 批量 + 单项复测三处在位');
  ok(viewSrc.includes('操作员取消 FRAM 写通路检测；未执行 param save'), '批量取消记录不写入');
  ok(viewSrc.includes('操作员取消 FRAM 写通路复测；未执行 param save'), '单项取消记录不写入');
  ok(viewSrc.includes('操作员已确认 FRAM 持久化写入，执行写通路检测'), '批量确认后记录授权（计划⑧）');
  ok(viewSrc.includes('操作员已确认 FRAM 持久化写入复测'), '单项复测确认后记录授权（计划⑧）');

  const iT0 = memSrc.indexOf('const t0 = await bsondumpTrace');
  const iSave = memSrc.indexOf("sendNshCommand('param save'");
  const iT1 = memSrc.indexOf('const t1 = await bsondumpTrace');
  const iT2 = memSrc.indexOf('const t2 = await bsondumpTrace');
  ok(iT0 > 0 && iSave > iT0, '顺序：写前快照先于 param save（计划②→⑥）');
  ok(iT1 > iSave && iT2 > iT1, '顺序：param save 后两次独立复读（计划⑦）');
  ok(memSrc.includes('本项不做盲写'), '源码保留盲写保护表述');
}

console.log(`\nfram-sop: 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
