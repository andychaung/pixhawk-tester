'use strict';

// SD 卡临时文件清理异常注入测试（最终验收整改计划 1.3，REM-04）。
// 8 场景：正常写入 / 写入失败 / 读取失败 / 校验失败 / 清理失败 /
//         中途抛出异常 / 重启后残留清扫（只删本程序文件）/ SD 卡拔出。
// 判据不放宽：FAIL 语义与原实现一致；本套件只验证清理生命周期与不崩溃。

import { testSdCard } from '../app/core/memory.js';
import { PASS, FAIL, SKIP } from '../app/core/sensors.js';

let pass = 0;
let fail = 0;
function ok(cond, msg) {
  if (cond) { pass++; return; }
  fail++;
  console.error(`  ✗ ${msg}`);
}

const DIR = '/fs/microsd';
const hwdiag = (files) => [...files.keys()].filter((k) => k.startsWith(`${DIR}/.hwdiag_`));

// —— 板端 NSH 模拟：df / rm / echo> / cat / ls，支持故障注入 ——
function makeConn(opts = {}) {
  const files = new Map(Object.entries(opts.seed || {}));
  let present = opts.sdPresent !== false;
  const log = [];
  let catCount = 0;
  async function sendNshCommand(cmd) {
    log.push(cmd);
    if (opts.throwOn && cmd.startsWith(opts.throwOn)) throw new Error('注入异常：链路中断');
    if (cmd === 'df') {
      if (!present) return '  Filesystem    1K-blocks     Used Available Use% Mounted\n';
      const blocks = opts.lowCapacity ? 8388608 : 16777216; // 4 GiB / 8 GiB fixture；容量不参与 PASS/FAIL
      const out = '  Filesystem    Block Size  Blocks      AVail Use% Mounted\n'
        + `  512          ${blocks}       10000     ${blocks - 10000}   15%  /fs/microsd`;
      if (opts.cardOutAfter === 'df') present = false;   // df 之后卡被拔出
      return out;
    }
    if (cmd.startsWith('rm ')) {
      const p = cmd.slice(3).trim();
      if (!present) return `nsh: rm: ${p}: open failed`;
      if (opts.rmBroken) return `rm: ${p}: Permission denied`;
      if (files.has(p)) { files.delete(p); return ''; }
      return `rm: ${p}: No such file or directory`;
    }
    const echo = cmd.match(/^echo (\S+) > (\S+)$/);
    if (echo) {
      const [, data, p] = echo;
      if (!present) return 'nsh: echo: write error: device removed';
      if (opts.writeFail) return `echo: ${p}: Write error: Read-only file system`;
      files.set(p, `${data}\n`);
      return '';
    }
    if (cmd.startsWith('cat ')) {
      const p = cmd.slice(4).trim();
      catCount += 1;
      if (!present) return `nsh: cat: ${p}: open failed`;
      if (opts.readFail) return `cat: ${p}: I/O error`;
      if (opts.verifyFailAt === catCount) return 'STALE-CONTENT\n';
      if (!files.has(p)) return `cat: ${p}: No such file or directory`;
      return files.get(p);
    }
    if (cmd.startsWith('ls')) {
      if (!present) return 'nsh: ls: no such directory';
      if (opts.lsBroken) return 'nsh: error: I/O error';
      return [...files.keys()].map((k) => k.split('/').pop()).sort().join('\n');
    }
    return '';
  }
  return { sendNshCommand, files, log };
}

console.log('— 场景 1：正常写入 → PASS，临时文件删除 —');
{
  const c = makeConn();
  const r = await testSdCard(c);
  eqStatus(r, PASS, '正常场景 PASS');
  ok(r.detail.includes('全通过'), '结论含全通过');
  eq(hwdiag(c.files), [], '临时文件已删除');
  ok(!r.detail.includes('清理未确认'), '无清理告警');
}

console.log('— 场景 1b：小容量介质读写正常 → PASS（容量只记录，不设门槛）—');
{
  const r = await testSdCard(makeConn({ lowCapacity: true }));
  eqStatus(r, PASS, '4 GiB SD 卡读写验证正常 → PASS，不设置官方未规定的容量下限');
  ok(r.detail.includes('容量 4.0 GiB'), '报告保留实测容量');
  ok(!r.detail.includes('低于') && !r.detail.includes('下限'), '报告不再输出虚构的容量规格限制');
}

console.log('— 场景 2：写入失败 → FAIL，仍尝试删除 —');
{
  const c = makeConn({ writeFail: true });
  const r = await testSdCard(c);
  eqStatus(r, FAIL, '写入失败判 FAIL（判据不放宽）');
  ok(r.detail.includes('写入失败'), '结论点名写入失败');
  ok(c.log.some((x) => x.startsWith('rm ') && x.includes('.hwdiag_')), '仍执行了删除尝试');
  eq(hwdiag(c.files), [], '无残留文件');
}

console.log('— 场景 3：读取失败 → FAIL，仍尝试删除 —');
{
  const c = makeConn({ readFail: true });
  const r = await testSdCard(c);
  eqStatus(r, FAIL, '读取失败判 FAIL');
  ok(r.detail.includes('读回不含'), '结论点名读回异常');
  eq(hwdiag(c.files), [], '文件已创建但被清理（真正删除，不只是尝试）');
}

console.log('— 场景 4：校验失败（覆盖写后读回旧内容）→ FAIL，仍尝试删除 —');
{
  const c = makeConn({ verifyFailAt: 2 });   // 第二次 cat 返回旧内容
  const r = await testSdCard(c);
  eqStatus(r, FAIL, '校验失败判 FAIL');
  ok(r.detail.includes('覆盖写校验失败'), '结论点名覆盖写校验失败');
  eq(hwdiag(c.files), [], '临时文件已删除');
}

console.log('— 场景 5：已确认清理失败 → FAIL，记录残留文件 —');
{
  const c = makeConn({ rmBroken: true });
  const r = await testSdCard(c);
  eqStatus(r, FAIL, '读写正常但已确认临时文件残留 → FAIL');
  eq(r.cleanupStatus, 'FAIL', '清理子项明确 FAIL');
  ok(r.detail.includes('清理失败'), '结论含清理失败');
  ok(r.detail.includes('.hwdiag_'), '记录了残留文件名');
  ok(hwdiag(c.files).length === 1, '残留文件被如实记录（未谎报删除）');
}

console.log('— 场景 5b：清理状态无法核实 → SKIP，不标 WARN —');
{
  const c = makeConn({ lsBroken: true });
  const r = await testSdCard(c);
  eqStatus(r, SKIP, '读写通过但目录不可读、无法确认清理 → SKIP');
  eq(r.cleanupStatus, 'UNVERIFIED', '清理子项标记 UNVERIFIED');
  ok(r.detail.includes('清理状态无法确认'), '明确说明清理状态未验证');
}

console.log('— 场景 6：中途抛出异常 → FAIL 且进入清理流程 —');
{
  const c = makeConn({ throwOn: 'cat' });
  const r = await testSdCard(c);
  eqStatus(r, FAIL, '命令异常按 master 默认必测项判 FAIL');
  ok(r.detail.includes('SD 检测异常'), '结论点名中途异常');
  ok(r.detail.includes('清理流程'), '说明已进入清理流程');
  eq(hwdiag(c.files), [], '异常路径仍完成删除');
}

console.log('— 场景 7：重启后发现残留 → 只清理本程序文件 —');
{
  const c = makeConn({
    seed: {
      [`${DIR}/.hwdiag_1700000001`]: 'stale\n',     // 本程序历史残留 → 应删
      [`${DIR}/userlog.txt`]: 'user\n',              // 用户文件 → 必须保留
      [`${DIR}/hwdiag_123456789`]: 'other\n',        // 无点前缀 → 非本程序规则 → 保留
      [`${DIR}/.hwdiag_abc`]: 'other\n',             // 非纯数字 → 保留
      [`${DIR}/.hwdiag_12`]: 'other\n',             // 位数不足 → 保守保留
    },
  });
  const r = await testSdCard(c);
  eqStatus(r, PASS, '清扫后正常检测 PASS');
  ok(r.detail.includes('历史残留'), '结论记录了残留清扫');
  ok(!c.files.has(`${DIR}/.hwdiag_1700000001`), '本程序历史残留被清理');
  ok(c.files.has(`${DIR}/userlog.txt`), '用户文件保留');
  ok(c.files.has(`${DIR}/hwdiag_123456789`), '无点前缀文件保留（不误删）');
  ok(c.files.has(`${DIR}/.hwdiag_abc`), '非纯数字文件保留（不误删）');
  ok(c.files.has(`${DIR}/.hwdiag_12`), '位数不足文件保守保留（不误删）');
}

console.log('— 场景 8a：SD 卡不在位 → master 默认必测 FAIL —');
{
  const c = makeConn({ sdPresent: false });
  const r = await testSdCard(c);
  eqStatus(r, FAIL, '未插卡判 FAIL（主分支默认必测）');
  ok(r.detail.includes('SD 卡未挂载'), '结论说明 SD 卡未挂载');
}

console.log('— 场景 8b：检测中途卡被拔出 → 不崩溃，FAIL + 清理注意 —');
{
  const c = makeConn({ cardOutAfter: 'df' });
  const r = await testSdCard(c);
  eqStatus(r, FAIL, '中途拔卡判 FAIL（不崩溃）');
  ok(r.detail.includes('写入失败'), '结论点名写入失败');
  ok(r.detail.includes('清理注意') || r.detail.includes('无法确认'), '如实记录无法确认清理状态');
}

function eqStatus(r, want, msg) {
  ok(r && r.status === want, `${msg}（期望 ${want}，实际 ${r ? r.status : 'null'}）`);
}

function eq(a, b, msg) {
  ok(JSON.stringify(a) === JSON.stringify(b), `${msg}（期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}）`);
}

console.log(`\nsd-cleanup: 通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
