'use strict';

import { stripAnsi } from './link.js';
import { PASS, FAIL, WARN, SKIP } from './sensors.js';
import { enumerateAll } from './memory.js';

const NON_HW_ERROR_NOTES = [
  ['param import failed', '参数包半截·开机导入失败(非硬件：旧版 rwtest 遗留内容；判定以参数区可读性项为准)'],
  ["importing from '/fs/mtd_params' failed", '参数包半截·开机导入失败(非硬件：旧版 rwtest 遗留内容；判定以参数区可读性项为准)'],
  ['unsupported node type', '参数包半截·解码中止(非硬件；启动兜底与本工具只读探针均可打印；判定以参数区可读性项为准)'],
  ['[bsondump] failed (-', '参数包半截·解码中止(非硬件；启动兜底与本工具只读探针均可打印；判定以参数区可读性项为准)'],
  ['ist8310: no instance started', '罗盘实例未启动(未接外接罗盘，环境)'],
  ['no broadcasting address found', 'MAVLink 无 UDP 广播地址(裸板无网络，环境)'],
  ['NodeInfoRetriever GetNodeInfo call', 'DroneCAN 无节点应答(总线无其它节点，环境)'],
  ['[crsf_rc] Task start failed', 'RC 串口驱动未启动(参数把 RC 指到 /dev/ttyS5=IO 专用串口；非硬件；RC 功能未验证)'],
  ['[dsm_rc] Task start failed', 'RC 串口驱动未启动(参数把 RC 指到 /dev/ttyS5=IO 专用串口；非硬件；RC 功能未验证)'],
  ['[ghst_rc] Task start failed', 'RC 串口驱动未启动(参数把 RC 指到 /dev/ttyS5=IO 专用串口；非硬件；RC 功能未验证)'],
  ['[sbus_rc] Task start failed', 'RC 串口驱动未启动(参数把 RC 指到 /dev/ttyS5=IO 专用串口；非硬件；RC 功能未验证)'],
  ['low on stack', '软件栈余量监控(非硬件)'],
  ['No airframe file found', 'SYS_AUTOSTART 未设机型(配置差异，非硬件)'],
];
const WHITELIST = NON_HW_ERROR_NOTES.map(([k]) => k);
const BOOT_FINGERPRINTS = ['no broadcasting address', 'data rate:', 'ist8310', 'using network interface'];

function softErrorNote(softLines) {
  const bucket = new Map();
  for (const ln of softLines) {
    const label = NON_HW_ERROR_NOTES.find(([k]) => ln.includes(k))?.[1] || '非硬件报错';
    if (!bucket.has(label)) bucket.set(label, []);
    bucket.get(label).push(ln);
  }
  const parts = [];
  for (const [label, lines] of bucket) {
    parts.push(`${lines.length} 条 ${label}: ${enumerateAll(lines)}`);
  }
  return parts.length ? `；${parts.join('；')}` : '';
}

export async function testIo(conn) {
  const name = 'IO 协处理器';
  const out = await conn.sendNshCommand('px4io status', { timeout: 6.0, maxRetries: 1 });
  const clean = stripAnsi(out);
  const low = clean.toLowerCase();
  if (!clean.trim()) return { name, status: SKIP, detail: 'px4io status 无输出（链路或 shell 异常）——无法判定 IO，待复测（不判硬件故障）' };
  // px4io 是按板配置的驱动：固件里没有这个命令 = 本板不含 IO 协处理器，不是故障。
  if (low.includes('unknown command') || low.includes('command not found')) {
    return { name, status: SKIP, detail: '本固件没有 px4io 命令——该板型不含 IO 协处理器，无可测项（不是故障）' };
  }
  if (low.includes('not running')) {
    return { name, status: FAIL, detail: 'px4io 驱动在位但 IO 协处理器未运行：IO 未应答或 FMU↔IO 串口不通' };
  }
  const m = /protocol\s+(\d+)\s+hardware\s+(\d+)\s+bootloader\s+(\d+)[\s\S]*?crc\s+(0x[0-9a-fA-F]+)/.exec(clean);
  if (!m) {
    return { name, status: WARN, detail: `未能解析 IO 固件版本/CRC（响应可能不完整或固件输出格式不同），本项无法判定，待复测：`
      + `${enumerateAll(clean.trim().split('\n'))}` };
  }
  const [, protocol, hardware, bootloader, crc] = m;
  const flag = (key) => {
    const mm = new RegExp(`${key}:\\s*(\\w+)`).exec(clean);
    return mm ? mm[1] : null;
  };
  const initOk = flag('status_init_ok');
  const fmuInit = flag('status_fmu_initialized');
  const armSync = flag('status_arm_sync');
  const pwmErr = flag('alarm_pwm_error');
  const fails = [];
  const warns = [];
  const flagState = (value) => value === null ? null
    : /^(true|1)$/i.test(value) ? true
      : /^(false|0)$/i.test(value) ? false : undefined;
  const initState = flagState(initOk);
  const fmuState = flagState(fmuInit);
  if (initState === null) warns.push('响应缺少 status_init_ok，初始化状态未验证');
  else if (initState === false) fails.push('IO 驱动明确报告未完成初始化 (status_init_ok=false)');
  else if (initState === undefined) warns.push(`status_init_ok 值无法识别（${initOk}），初始化状态未验证`);
  if (fmuState === null) warns.push('响应缺少 status_fmu_initialized，FMU↔IO 接口状态未验证');
  else if (fmuState === false) fails.push('FMU↔IO 接口明确报告未建立 (status_fmu_initialized=false)');
  else if (fmuState === undefined) warns.push(`status_fmu_initialized 值无法识别（${fmuInit}），接口状态未验证`);
  if (pwmErr === null) warns.push('响应缺少 alarm_pwm_error，PWM 告警状态未验证');
  else if (/^(true|1)$/i.test(pwmErr)) fails.push('IO 报 PWM 故障 (alarm_pwm_error=True)');
  else if (!/^(false|0)$/i.test(pwmErr)) warns.push(`alarm_pwm_error 值无法识别（${pwmErr}），PWM 告警状态未验证`);
  if (armSync !== null && armSync.toLowerCase() !== 'true') warns.push('FMU/IO 解锁状态未同步');
  const detail = `protocol=${protocol} hardware=${hardware} bootloader=${bootloader} IO_FW_CRC=${crc}`;
  if (fails.length) return { name, status: FAIL, detail: `${fails.join('；')}（${detail}）` };
  if (warns.length) return { name, status: WARN, detail: `IO 固件版本/CRC 已读回，但状态字段证据不完整：${warns.join('；')}（${detail}）` };
  return { name, status: PASS, detail: 'IO 固件版本/CRC 读回成功、IO 侧初始化完成、FMU 侧接口建立，'
    + `FMU<->IO 链路双向通（${detail}）` };
}

export async function testEthernetPhy(conn, { pingSelected = false } = {}) {
  const name = '以太网接口';
  const out = await conn.sendNshCommand('ifconfig eth0', { timeout: 4.0, maxRetries: 1 });
  const clean = stripAnsi(out);
  const low = clean.toLowerCase();
  if (!clean.trim()) return { name, status: SKIP, detail: 'ifconfig eth0 无输出（链路或 shell 异常）——无法判定以太网，待复测（不判硬件故障）' };
  if (/cannot find|no such|not found|error/.test(low)) {
    const dmesg = ((await conn.getDmesg({ timeout: 8.0 })) || '').toLowerCase();
    const kw = ['lan8742', 'lan8740', 'dp83848', 'ksz8081', 'stm32_eth', 'phy', 'ethernet'].filter((k) => dmesg.includes(k));
    if (!dmesg.trim()) {
      return { name, status: SKIP, detail: 'eth0 不存在，且启动日志读不到——无法确认本板是否含以太网口，'
        + '本项不判器件（无以太网口的板型不会误报）' };
    }
    if (!kw.length) {
      return { name, status: SKIP, detail: 'eth0 不存在，且启动日志里没有任何以太网驱动/ PHY 记录——'
        + '本板型不含以太网口，无可测项（不是故障）' };
    }
    return { name, status: FAIL, detail: `eth0 不存在（以太网驱动已注册但接口没起来`
      + `，启动日志关键词: ${kw.join(', ')}）` };
  }
  const m = /HWaddr\s+(\S+)/i.exec(clean);
  const hw = m ? m[1] : null;
  if (!m) return { name, status: WARN, detail: 'eth0 已响应，但输出缺少 HWaddr 字段；MAC 未验证，不能据此判定硬件故障' };
  const macBytes = hw ? hw.split(':').map((part) => Number.parseInt(part, 16)) : [];
  const macValid = macBytes.length === 6
    && macBytes.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 0xff)
    && macBytes.some((byte) => byte !== 0)
    && macBytes.some((byte) => byte !== 0xff)
    && (macBytes[0] & 1) === 0;
  if (!macValid) {
    return { name, status: FAIL, detail: `eth0 已注册但 MAC 无效（HWaddr=${hw}）` };
  }
  const linkUp = /\bUP\b/.test(clean);
  if (linkUp) return { name, status: PASS, detail: `以太网驱动已注册、MAC 有效（${hw}）、链路 UP` };
  if (pingSelected) {
    return { name, status: WARN, detail: `以太网驱动已注册、MAC 有效（${hw}），但链路 DOWN（网线未接）；`
      + `本轮已勾选「以太网 ping」，通信测试待链路/IP 就绪后判定` };
  }
  return { name, status: WARN, detail: `以太网驱动已注册、MAC 有效（${hw}）；但链路 DOWN（网线未接），`
    + `未勾选「以太网 ping」，未验证 PHY 物理收发（物理层）；本项不得据此判 PASS 或硬件 FAIL`,
    evidence: { mac: hw, driverRegistered: true, linkUp: false, phyVerified: false, pingSelected: false } };
}

export async function testEthernetPing(conn, state = {}) {
  const name = '以太网对端 ping';
  const ifc = await conn.sendNshCommand('ifconfig eth0', { timeout: 4.0, maxRetries: 1 });
  const clean = stripAnsi(ifc);
  if (/cannot find|no such|not found/i.test(clean)) {
    return { name, status: SKIP, detail: 'eth0 接口不存在——该板型无以太网口，无可测项（不是故障）' };
  }
  const m = /inet addr:\s*([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)/.exec(clean);
  const localIp = m ? m[1] : null;
  if (!localIp || localIp === '0.0.0.0' || /down/i.test(clean)) {
    return { name, status: WARN, detail: 'eth0 尚未建立可用链路/IP；本项待接线/配置后复测，不据此判 PHY 硬件故障', evidence: { localIp } };
  }
  const peerIp = String(state?.ethernetPeerIp || '').trim();
  const ipv4 = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

  if (!ipv4.test(peerIp)) {
    return {
      name, status: WARN,
      detail: '已读取 eth0 本机地址，但未配置有效的以太网对端 IPv4 地址；不会再 ping 飞控自身地址，故本项未验证',
      evidence: { localIp, peerIpConfigured: false },
    };
  }
  if (peerIp === localIp) {
    return { name, status: WARN, detail: '配置的对端 IP 与 eth0 本机 IP 相同；拒绝将自 ping 当作链路验证', evidence: { localIp, peerIp } };
  }
  const output = stripAnsi(await conn.sendNshCommand(`ping -c 4 ${peerIp}`, { timeout: 8.0, maxRetries: 0 }).catch((err) => `PING_COMMAND_ERROR: ${err?.message || err}`));
  const lossM = /(\d+(?:\.\d+)?)%\s*packet loss/i.exec(output);
  if (!lossM) {
    return { name, status: WARN, detail: `已向对端 ${peerIp} 发起飞控侧 ping，但输出无法解析丢包统计；本项未验证`, evidence: { localIp, peerIp, output } };
  }
  const loss = Number(lossM[1]);
  if (loss === 0) return { name, status: PASS, detail: `飞控 eth0 对端 ${peerIp} 4/4 全通（丢包 0%；本机 eth0 ${localIp}）`, evidence: { localIp, peerIp, lossPercent: loss, output } };
  return { name, status: WARN, detail: `飞控 eth0 对端 ${peerIp} 丢包 ${loss}%（网络路径、对端防火墙/配置或 PHY 均可能影响；不单独判硬件故障）`, evidence: { localIp, peerIp, lossPercent: loss, output } };
}

export async function testDmesg(conn) {
  const name = '启动日志检查';
  const d = stripAnsi(await conn.getDmesg({ timeout: 8.0, force: false }) || '');
  if (d.trim().length < 100) {
    return { name, status: WARN, detail: '启动日志为空或过短（可能是读取失败、缓冲未就绪或启动段已丢失）；本项无法判定，需重新上电后复测，不据此判硬件故障' };
  }
  const errorLines = [];
  const softLines = [];
  for (const raw of d.split('\n')) {
    const ln = raw.trim();
    if (!/^ERROR\b/.test(ln)) continue;
    if (WHITELIST.some((w) => ln.includes(w))) softLines.push(ln);
    else errorLines.push(ln);
  }
  if (errorLines.length) {
    return { name, status: FAIL, detail: `启动日志存在 ${errorLines.length} 条白名单外报错（逐条列出）：`
      + `${enumerateAll(errorLines)}${softErrorNote(softLines)}` };
  }
  const lines = d.split('\n').filter((x) => x.trim());
  const warnCount = (d.match(/WARN/g) || []).length;
  const bootOk = BOOT_FINGERPRINTS.some((fp) => d.includes(fp));
  const softNote = softLines.length ? softErrorNote(softLines) : '';
  if (!bootOk) {
    return { name, status: WARN, detail: `启动段已被运行期日志覆盖（当前缓冲区 ${lines.length} 行、`
      + `${warnCount} 条警告，无 ERROR 但看不到启动过程）——本项无法判定，请重新上电后立即连接复测${softNote}` };
  }
  return { name, status: PASS, detail: `启动日志无硬件报错（${lines.length} 行`
    + `${warnCount ? `，${warnCount} 条警告不判错` : ''}）${softNote}` };
}
