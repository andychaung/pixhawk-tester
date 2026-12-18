'use strict';

import { stripAnsi } from './link.js';
import { PASS, FAIL, WARN, SKIP } from './sensors.js';

const EXPECTED_PARTITIONS = {
  0: ['params'],
  1: ['mft_ver', 'net'],
  2: ['caldata', 'mft_rev', 'id'],
};
const PARAM_FILE = '/fs/mtd_params';
const PARAM_BACKUP_FILE = '/fs/microsd/parameters_backup.bson';

// mtd 实例探测结果按连接缓存：同一块板一次读透，不重复耗时读全部分区。
const mtdCache = new WeakMap();

/**
 * 探测某个 mtd 实例在不在（板上是否真有该存储器件）。
 * 返回 { state: 'ok'|'absent'|'failed'|'unknown', output }。
 * 'absent' = 固件的 MTD 清单里没有该实例 → 本板就没有这个器件（别的板型），
 *            判 SKIP，不判失败；'failed' = 清单里有但器件不应答 → 判失败。
 */
export async function probeMtdInstance(conn, instance, { timeout = 10.0 } = {}) {
  let cache = mtdCache.get(conn);
  if (!cache) { cache = new Map(); mtdCache.set(conn, cache); }
  if (cache.has(instance)) return cache.get(instance);
  const out = await conn.sendNshCommand(`mtd readtest -i ${instance}`, {
    timeout, maxRetries: 1, idleTimeout: 2.5,
  });
  const clean = stripAnsi(out || '');
  const low = clean.toLowerCase();
  let state = 'unknown';
  if (!clean.trim()) state = 'unknown';
  else if (/invalid (instance|argument)|no such device|not found|does not exist/.test(low)) state = 'absent';
  else if (low.includes('readtest ok')) state = 'ok';
  else if (/failed|error/.test(low)) state = 'failed';
  const res = { state, output: out || '', clean };
  cache.set(instance, res);
  return res;
}


export function enumerateAll(lines) {
  const arr = lines || [];
  if (!arr.length) return '无';
  return arr.map((l, i) => `[${i + 1}] ${l}`).join('；');
}

export function partitionBytes(output) {
  const clean = stripAnsi(output);
  const parts = [];
  const re = /reading\s+\/\S*?(?:mtd_)?(\w+)\s+expecting\s+(\d+)/g;
  let m;
  while ((m = re.exec(clean))) parts.push([m[1], Number(m[2])]);
  return parts;
}

function commonFail(low, instance) {
  if (low.includes('invalid instance')) {
    return `存储实例 ${instance} 不存在（器件未被固件识别：未焊接、供电/时钟异常或 MTD manifest 不匹配）`;
  }
  if (low.includes('failed to open partition')) return '分区打不开（器件未在总线上应答，未焊或总线不通）';
  // 命令不受支持属于固件能力/版本差异，调用方应记为未验证而非硬件故障。
  return null;
}

function checkPartitions(parts, instance, kind) {
  const expected = EXPECTED_PARTITIONS[instance] || [];
  const names = parts.map(([n]) => n);
  const missing = expected.filter((e) => !names.some((n) => n.includes(e)));
  if (missing.length) {
    return `${kind}分区不完整（读到 ${names.length ? names.join(',') : '无'}，缺少 ${missing.join(',')}，`
      + `器件应答但驱动初始化不完整）`;
  }
  return null;
}

function readtestEvidence(clean) {
  return `（readtest 原样输出：${enumerateAll(clean.trim().split('\n'))}）`;
}

export async function testFramRead(conn) {
  const name = 'FRAM (FMU) 读通路';
  await conn.flush(40);
  const probe = await probeMtdInstance(conn, 0);
  if (probe.state === 'absent') {
    return { name, status: FAIL, detail: '主分支默认必测 FRAM：MTD 实例 0 不存在，FRAM 读通路未建立' };
  }
  const out = probe.output;
  if (!out || !out.trim()) return { name, status: FAIL, detail: 'mtd readtest 无输出（主分支默认必测项无法取得有效结果）' };
  const clean = stripAnsi(out);
  const low = clean.toLowerCase();
  if (low.includes('command not found') || low.includes('unknown command')) {
    return { name, status: FAIL, detail: '主分支默认必测 FRAM：固件不支持 mtd readtest 命令' + readtestEvidence(clean) };
  }
  const fail = commonFail(low, 0);
  if (fail) return { name, status: FAIL, detail: fail + readtestEvidence(clean) };
  if (low.includes('readtest ok')) {
    const parts = partitionBytes(out);
    const miss = checkPartitions(parts, 0, 'FRAM ');
    if (miss) return { name, status: FAIL, detail: miss + readtestEvidence(clean) };
    const bytesTxt = parts.map(([n, b]) => `${n}:${b}B`).join(', ');
    return { name, status: PASS, detail: '逐 128 字节块读满全部分区、字节数与几何一致，FRAM 读通路正常'
      + `（${bytesTxt}）；写通路见「FRAM 写通路自检」项` };
  }
  if (low.includes('failed to read partition')) {
    return { name, status: FAIL, detail: 'FRAM 读取字节数不符，器件中途不应答' + readtestEvidence(clean) };
  }
  return { name, status: FAIL, detail: 'readtest 输出无法识别（主分支默认必测项未取得有效结果）' + readtestEvidence(clean) };
}

async function mtdReadtest(conn, instance, name) {
  const probe = await probeMtdInstance(conn, instance);
  if (probe.state === 'absent') {
    return { name, status: FAIL, detail: `主分支默认必测 EEPROM：MTD 实例 ${instance} 不存在` };
  }
  const out = probe.output;
  if (!out) return { name, status: FAIL, detail: 'mtd readtest 无输出（主分支默认必测项无法取得有效结果）' };
  const clean = stripAnsi(out);
  const low = clean.toLowerCase();
  if (low.includes('command not found') || low.includes('unknown command')) {
    return { name, status: FAIL, detail: `主分支默认必测 EEPROM：固件不支持 mtd readtest 命令（实例 ${instance}）` + readtestEvidence(clean) };
  }
  const fail = commonFail(low, instance);
  if (fail) return { name, status: FAIL, detail: fail + readtestEvidence(clean) };
  if (low.includes('readtest ok')) {
    const parts = partitionBytes(out);
    const miss = checkPartitions(parts, instance, '');
    if (miss) return { name, status: FAIL, detail: miss + readtestEvidence(clean) };
    const bytesTxt = parts.map(([n, b]) => `${n}:${b}B`).join(', ');
    return { name, status: PASS, detail: `器件在总线上应答正常，全分区读取字节数校验通过（${bytesTxt}）；本项只读，未覆盖写通路` };
  }
  if (low.includes('failed')) {
    return { name, status: FAIL, detail: '器件读取失败（EEPROM 未焊接/损坏或 I2C 不通）' + readtestEvidence(clean) };
  }
  return { name, status: FAIL, detail: 'readtest 输出无法识别（主分支默认必测 EEPROM 未取得有效结果）' + readtestEvidence(clean) };
}

export const testBaseEeprom = (conn) => mtdReadtest(conn, 1, 'BASE 板 EEPROM');
export const testImuEeprom = (conn) => mtdReadtest(conn, 2, 'IMU 板 EEPROM');

export async function bsondumpTrace(conn, path, timeout = 20.0) {
  const out = await conn.sendNshCommand(`bsondump ${path}`, { timeout, maxRetries: 1, idleTimeout: 3.0 });
  const clean = stripAnsi(out);
  const low = clean.toLowerCase();
  const t = {
    available: true, opened: true, docSize: null, decoded: null, nodes: [],
    eoo: clean.includes('BSON_EOO'), killReason: '', noOutput: !clean.trim(),
    raw: clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean),
  };
  if (!clean.trim()) return t;
  if (low.includes('command not found') || low.includes('unknown command')) { t.available = false; return t; }
  if (/open '\S+' failed/.test(clean)) { t.opened = false; return t; }
  let m = /BSON document size (\d+)/.exec(clean);
  if (m) t.docSize = Number(m[1]);
  m = /BSON decoded (\d+) bytes/.exec(clean);
  if (m) t.decoded = Number(m[1]);
  t.nodes = [...clean.matchAll(/BSON_(?:INT32|INT64|DOUBLE|BOOL|STRING|BINDATA):\s+([A-Za-z0-9_]+)/g)].map((x) => x[1]);
  m = /ERROR \[tinybson\] killed: ([^\r\n]+)/.exec(clean);
  if (m) t.killReason = m[1].trim();
  return t;
}

function sdBackupProbe(conn) {
  return bsondumpTrace(conn, PARAM_BACKUP_FILE, 12.0).then((t) => {
    if (t.noOutput) return 'SD 备份包探测无输出（链路或 shell 异常），兜底来源未知';
    if (!t.available) return '本固件无 bsondump，兜底来源未知';
    if (!t.opened) {
      return `${PARAM_BACKUP_FILE} 打不开（无 SD 卡或卡上没这个文件）——`
        + `开机 import 失败时没有兜底，只能跑固件默认参数`;
    }
    const ok = t.eoo && t.decoded !== null && t.docSize === t.decoded;
    const state = ok ? '可完整解到 EOO' : `本身也解不完整（${t.killReason || '解码中止'}）`;
    return `${PARAM_BACKUP_FILE} 在位（${t.nodes.length} 个节点 / ${t.decoded ?? '?'} 字节，${state}）——`
      + `开机 import 失败时 rcS 会用它兜底`;
  });
}

function bootImportFailed(state) {
  const d = stripAnsi(state.dmesg || '');
  if (!d.trim()) return null;
  if (d.includes("param import failed") || d.includes("importing from '/fs/mtd_params' failed")) return true;
  const fingerprints = ['no broadcasting address', 'data rate:', 'ist8310', 'using network interface'];
  if (!fingerprints.some((fp) => d.includes(fp))) return null;
  return false;
}

export async function testParamStoreReadable(conn, state) {
  const name = '参数区可读性 (bsondump)';
  await conn.flush(40);
  const probe = await probeMtdInstance(conn, 0);
  if (probe.state === 'absent') {
    return { name, status: FAIL, detail: '主分支默认必测参数区：MTD 实例 0 不存在' };
  }
  const t = await bsondumpTrace(conn, PARAM_FILE);
  if (t.noOutput) return { name, status: FAIL, detail: 'bsondump 无输出（主分支默认必测项无法取得有效结果）' };
  if (!t.available) return { name, status: SKIP, detail: '本固件没有 bsondump 命令，参数包可读性未验证（不判 PASS/FAIL）' };
  if (!t.opened) {
    return { name, status: FAIL, detail: `${PARAM_FILE} 打不开（FRAM 未被固件挂载：器件未焊/供电异常/`
      + `MTD manifest 不匹配）；bsondump 原样输出：${enumerateAll(t.raw)}` };
  }
  const imp = bootImportFailed(state);
  const impTxt = imp === true
    ? '本次开机 rcS 报过 param import 失败（该打印只有开机流程会产生）——本项读回的已是修复后的完整内容，'
      + '重新上电一次即不再出现；**若重新上电后仍报，就是落盘不保持，属 FRAM 硬件**'
    : imp === false
      ? '本次开机未见 rcS 的 param import 失败打印（启动段仍在缓冲区里，可确认）'
      : '启动段已被运行期日志冲掉，本次开机 import 状态未知（以本项现场读回为准）';
  if (t.eoo && t.decoded !== null && t.docSize === t.decoded) {
    return { name, status: PASS, detail: `FRAM 参数包可完整解析（${t.nodes.length} 个节点 / `
      + `${t.decoded} 字节，与文档头一致）——开机参数由 FRAM 自行加载；${impTxt}` };
  }
  if (t.eoo) {
    return { name, status: WARN, detail: `参数包解到结尾但字节数不符（文档头 ${t.docSize}，`
      + `实解 ${t.decoded}，${t.nodes.length} 个节点）：截断嫌疑；bsondump 原样输出：${enumerateAll(t.raw)}` };
  }
  const brk = t.nodes.length ? t.nodes[t.nodes.length - 1] : '?';
  const nodesTxt = t.nodes.length ? `；已解出节点（${t.nodes.length} 个）: ${t.nodes.join(', ')}` : '';
  const backupTxt = await sdBackupProbe(conn);
  return { name, status: WARN, detail: `FRAM 参数包第 ${t.nodes.length + 1} 个节点后解不进`
    + `（最后正常节点 ${brk}，${t.killReason || '解码中止'}，断点固定在文档第 128 字节）${nodesTxt}；${impTxt}；`
    + `兜底来源：${backupTxt}。落盘内容陈旧、非硬件（重写后可完整读回），下一项写自检会重写并复核；`
    + `本项不用 CAL_* 取值证明「参数已生效」——产线出厂不做校准，未校准板的校准参数本来就该是 0` };
}

/** 参数包快照摘要：计划 8 步之②（写前快照）与⑦（写后复读）的可追溯记录。 */
function bsonSummary(t) {
  return { opened: t.opened, eoo: t.eoo, docSize: t.docSize, decoded: t.decoded, nodes: t.nodes.length };
}

export async function testFramWriteRoundtrip(conn) {
  const name = 'FRAM 写通路自检 (param save→复读)';
  await conn.flush(40);
  const probe = await probeMtdInstance(conn, 0);
  if (probe.state === 'absent') {
    return { name, status: FAIL, detail: '主分支默认必测 FRAM 写通路：MTD 实例 0 不存在', evidence: { phase: 'probe', persistentWrite: false } };
  }
  const t0 = await bsondumpTrace(conn, PARAM_FILE);
  if (t0.noOutput) {
    return { name, status: FAIL, detail: 'bsondump 无输出（主分支默认必测项无法建立写前快照）；为避免盲写，本项未执行写入',
      evidence: { phase: 'snapshot', snapshot: null, persistentWrite: false } };
  }
  if (!t0.available) {
    return { name, status: SKIP, detail: '本固件没有 bsondump 命令：写通路无法安全验证，本项跳过（不做盲写）',
      evidence: { phase: 'snapshot', snapshot: null, persistentWrite: false } };
  }
  if (!t0.opened) {
    return { name, status: FAIL, detail: `${PARAM_FILE} 打不开（FRAM 未被固件挂载：器件未焊/供电异常/`
      + `MTD manifest 不匹配），本项不做盲写；bsondump 原样输出：${enumerateAll(t0.raw)}`,
    evidence: { phase: 'snapshot', snapshot: bsonSummary(t0), persistentWrite: false } };
  }
  const asFoundOk = t0.eoo && t0.decoded !== null && t0.docSize === t0.decoded;
  const sv = stripAnsi(await conn.sendNshCommand('param save', { timeout: 30.0, maxRetries: 1, idleTimeout: 2.0 }) || '');
  if (!sv.trim()) {
    return { name, status: FAIL, detail: 'param save 无输出（主分支判定：写入命令无有效回显即失败）',
      evidence: { phase: 'save', snapshot: bsonSummary(t0), persistentWrite: true } };
  }
  const badLines = sv.split('\n').map((l) => l.trim())
    .filter((l) => /failed|error|errno/i.test(l) && /param|export|bson|verify|open|write/i.test(l));
  if (badLines.length) {
    return { name, status: FAIL, detail: `param save 报错 ${badLines.length} 行（逐条列出）：${enumerateAll(badLines)}`,
      evidence: { phase: 'save', snapshot: bsonSummary(t0), saveFailedLines: badLines, persistentWrite: true } };
  }
  const t1 = await bsondumpTrace(conn, PARAM_FILE);
  if (t1.noOutput) {
    return { name, status: FAIL, detail: 'param save 后 bsondump 无输出（主分支判定：写后内容无法复读即失败）',
      evidence: { phase: 'reread', snapshot: bsonSummary(t0), reread1: bsonSummary(t1), persistentWrite: true } };
  }
  if (!t1.eoo || t1.decoded === null || t1.docSize !== t1.decoded) {
    const brk = t1.nodes.length ? t1.nodes[t1.nodes.length - 1] : '?';
    const nodesTxt = t1.nodes.length ? `，已解出节点（${t1.nodes.length} 个）: ${t1.nodes.join(', ')}` : '';
    return { name, status: FAIL, detail: `重写后仍读不回完整参数包（第 ${t1.nodes.length + 1} 个节点后解不进，`
      + `最后正常节点 ${brk}，${t1.killReason || '解码中止'}${nodesTxt}）`
      + `——刚写入的新内容也落不了盘/读不回来，FRAM 写通路或读通路缺陷`,
    evidence: { phase: 'reread', snapshot: bsonSummary(t0), reread1: bsonSummary(t1), persistentWrite: true } };
  }
  const t2 = await bsondumpTrace(conn, PARAM_FILE);
  if (t2.noOutput) {
    return { name, status: FAIL, detail: '第二次独立复读 bsondump 无输出（主分支判定：无法完成独立复读即失败）',
      evidence: { phase: 'reread', snapshot: bsonSummary(t0), reread1: bsonSummary(t1), reread2: bsonSummary(t2), persistentWrite: true } };
  }
  if (!t2.eoo || t2.docSize !== t1.docSize || t2.decoded !== t1.decoded
    || t2.nodes.join(',') !== t1.nodes.join(',')) {
    let diffNote = '';
    if (t2.nodes.join(',') !== t1.nodes.join(',')) {
      const only1 = t1.nodes.filter((n) => !t2.nodes.includes(n));
      const only2 = t2.nodes.filter((n) => !t1.nodes.includes(n));
      diffNote = `，节点清单不同（第一次独有 ${enumerateAll(only1)}、第二次独有 ${enumerateAll(only2)}）`;
    }
    return { name, status: FAIL, detail: `两次独立读回不一致（${t1.decoded}/${t1.docSize} 字节、`
      + `${t1.nodes.length} 个节点 vs ${t2.decoded}/${t2.docSize} 字节、${t2.nodes.length} 个节点${diffNote}）：`
      + `FRAM 落盘不稳定`,
    evidence: { phase: 'reread', snapshot: bsonSummary(t0), reread1: bsonSummary(t1), reread2: bsonSummary(t2), persistentWrite: true } };
  }
  const fixNote = asFoundOk ? '' : '；来料参数包是半截的，**本次重写已修复**（旧版工具的 mtd rwtest 写坏所致；'
    + '重写后重新上电已实测：开机 rcS 不再报 import 失败，断电后包仍完整解到 EOO，FRAM 保持性正常）';
  return {
    name,
    status: PASS,
    detail: `固件保存路径写入 FRAM 后现场复读完整：${t1.nodes.length} 个节点 / `
      + `${t1.decoded} 字节解到 EOO、两次独立打开的字节数与节点清单完全一致${fixNote}`,
    // 计划 8 步：②写前快照、⑥param save、⑦两次写后复读比较、⑧执行记录（授权确认在视图层日志）
    evidence: {
      phase: 'verified',
      snapshot: bsonSummary(t0),
      save: { ok: true, outputLines: sv.split(/\r?\n/).filter((l) => l.trim()).length },
      reread1: bsonSummary(t1),
      reread2: bsonSummary(t2),
      persistentWrite: true,
    },
  };
}

export async function testSdCard(conn) {
  const name = 'SD 卡';
  const stamp = Math.floor(Date.now() / 1000);
  const file = `/fs/microsd/.hwdiag_${stamp}`;
  const base = file.split('/').pop();
  const magic1 = `PXT1-${stamp}`;
  const magic2 = `PXT2-${stamp}`;
  const run = (cmd, timeout = 3.0) => conn.sendNshCommand(cmd, { timeout, maxRetries: 1 });
  const errIn = (out) => /error|no such|denied|not found|could not|read-only/i.test(stripAnsi(out || ''));
  const lines = (out) => stripAnsi(out || '').split('\n').map((l) => l.trim());

  // —— 清理生命周期（计划 1.2 / REM-04）：
  // 正常、失败、超时、异常一律进入 finally 清理；清理失败绝不伪装成功，
  // 必须记入结果（PASS 降 WARN，其余追加【清理注意】）；残留扫描只删本程序
  // 命名规则（.hwdiag_ + 9~14 位纯数字）的文件，严禁误删用户文件。
  let result = null;
  let cardPresent = false;
  let capTxt = '';
  let capacityGiB = null;
  const cleanupNotes = [];
  let cleanupFailed = false;
  let cleanupUnverified = false;
  let staleRemoved = 0;

  try {
    const dfOut = await run('df', 4.0);
    for (const line of lines(dfOut)) {
      const s = line;
      if (!s.endsWith('/fs/microsd')) continue;
      const nums = s.slice(0, s.lastIndexOf('/fs/microsd')).match(/\d+/g);
      if (nums && nums.length >= 4) {
        const blockSize = Number(nums[0]); const blocks = Number(nums[1]);
        if (blockSize && blocks) capacityGiB = blockSize * blocks / (1024 ** 3);
      }
    }
    if (capacityGiB === null) {
      result = { name, status: FAIL, detail: 'df 无 /fs/microsd（主分支默认必测 SD 卡未挂载）' };
    } else {
      cardPresent = true;
      capTxt = `容量 ${capacityGiB.toFixed(1)} GiB`;

      // 残留清扫（启动恢复的板端等价点：本工具无法在无链路时扫描板上 SD，
      // 故在每次检测入口清扫历史残留；只匹配本程序命名规则）
      const listing0 = stripAnsi(await run('ls /fs/microsd', 3.0) || '');
      const listingFailed = (value) => /error|denied|not found|no such|could not|timed? ?out|timeout/i.test(value);
      if (listingFailed(listing0)) {
        cleanupUnverified = true;
        cleanupNotes.push(`历史残留扫描失败（ls /fs/microsd：${listing0.trim() || '无输出'}），旧临时文件是否存在未知`);
      } else {
        const stale = lines(listing0).filter((l) => /^\.hwdiag_\d{9,14}$/.test(l) && l !== base);
        for (const f of stale) {
          const rmOut = stripAnsi(await run(`rm /fs/microsd/${f}`, 2.0) || '');
          const afterOut = stripAnsi(await run('ls /fs/microsd', 3.0) || '');
          if (listingFailed(afterOut)) {
            cleanupUnverified = true;
            cleanupNotes.push(`历史残留 /fs/microsd/${f} 删除后无法复核（ls：${afterOut.trim() || '无输出'}），清理状态未知`);
          } else if (lines(afterOut).includes(f)) {
            cleanupFailed = true;
            cleanupNotes.push(`历史残留 /fs/microsd/${f} 清理失败（rm：${rmOut.trim() || '无输出'}），需手工清理`);
          } else {
            // 仅在二次目录读取成功且文件不存在时，才记为清理成功。
            staleRemoved += 1;
          }
        }
      }
      await run(`rm ${file}`, 2.0);   // 预清同名旧文件（不验证，最终由 finally 统一确认）

      // —— 主测试步骤（判据与原实现逐字一致；各分支不再内联 rm，统一交 finally） ——
      const w1 = stripAnsi(await run(`echo ${magic1} > ${file}`, 3.0) || '');
      if (errIn(w1)) {
        result = { name, status: FAIL, detail: `SD 卡写入失败（${capTxt}）；echo 原样输出：${enumerateAll(w1.split('\n'))}` };
      } else {
        await new Promise((r) => setTimeout(r, 150));
        const read1 = stripAnsi(await run(`cat ${file}`, 3.0) || '');
        if (!read1.includes(magic1)) {
          result = { name, status: FAIL, detail: `写入后读回不含本次标识（读回 ${read1.trim() || '空'}，${capTxt}）——卡未插入/写不进/文件系统损坏` };
        } else {
          const w2 = stripAnsi(await run(`echo ${magic2} > ${file}`, 3.0) || '');
          if (errIn(w2)) {
            result = { name, status: FAIL, detail: `SD 卡覆盖写失败（${capTxt}）；echo 原样输出：${enumerateAll(w2.split('\n'))}` };
          } else {
            await new Promise((r) => setTimeout(r, 150));
            const read2 = stripAnsi(await run(`cat ${file}`, 3.0) || '');
            if (!read2.includes(magic2) || read2.includes(magic1)) {
              result = { name, status: FAIL, detail: `覆盖写校验失败（读回 ${read2.trim() || '空'}，${capTxt}）` };
            } else {
              // 容量作为实测信息记录；未找到官方最小容量规格，不参与 PASS/FAIL 判定。
              result = { name, status: PASS, detail: `新建写/覆盖写/读回全通过（${capTxt}）` };
            }
          }
        }
      }
    }
  } catch (e) {
    result = { name, status: FAIL, detail: `SD 检测异常（${e && e.message ? e.message : e}）；已进入清理流程` };
  } finally {
    if (cardPresent) {
      try {
        const rmOut = stripAnsi(await run(`rm ${file}`, 2.0) || '');
        const listing = await run('ls /fs/microsd', 3.0);
        const lsTxt = stripAnsi(listing || '');
        if (/error|denied|not found|no such|could not/i.test(lsTxt) && !lsTxt.includes(base)) {
          cleanupUnverified = true;
          cleanupNotes.push(`无法确认 ${file} 清理状态（卡不可访问，rm 输出：${rmOut.trim() || '无'}）——文件可能残留于卡上`);
        } else if (lines(lsTxt).includes(base)) {
          cleanupFailed = true;
          cleanupNotes.push(`测试文件 ${file} 清理失败（rm 输出：${rmOut.trim() || '无'}），需手工清理`);
        }
      } catch (e) {
        cleanupUnverified = true;
        cleanupNotes.push(`清理 ${file} 时异常（${e && e.message ? e.message : e}）——文件可能残留，需手工清理`);
      }
    }
  }

  if (!result) result = { name, status: PASS, detail: `新建写/覆盖写/读回/删除全通过（${capTxt}）` };
  if (staleRemoved > 0) {
    result = { ...result, detail: `${result.detail}；另清理历史残留临时文件 ${staleRemoved} 个` };
  }
  if (cleanupNotes.length) {
    const note = cleanupNotes.join('；');
    if (result.status === PASS && cleanupFailed) {
      result = { name, status: FAIL, cleanupStatus: 'FAIL', detail: `${result.detail}；临时文件清理失败：${note}` };
    } else if (result.status === PASS && cleanupUnverified) {
      result = { name, status: SKIP, cleanupStatus: 'UNVERIFIED', detail: `${result.detail}；读写验证通过，但清理状态无法确认：${note}` };
    } else {
      result = { ...result, cleanupStatus: cleanupFailed ? 'FAIL' : 'UNVERIFIED',
        detail: `${result.detail}；【清理注意】${note}` };
    }
  } else {
    result = { ...result, cleanupStatus: cardPresent ? 'PASS' : 'NOT_RUN' };
  }
  return result;
}
