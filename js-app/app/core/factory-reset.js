'use strict';

/**
 * 恢复飞控到固件默认参数并重启（产线维护动作，不是测试项）。
 *
 * 顺序与 Python R14 的 factory_reset.py 完全一致，不可颠倒：
 *   1. `param reset_all`——把全部参数置为固件默认值；
 *   2. 等 3.0 s，让固件 autosave 先写完（避免与我们的显式保存并发写 FRAM）；
 *   3. 核对关键值 = 默认后，显式 `param save`，再复核一次值和 `*` 标记；
 *   4. 保存确认成功后才发 `reboot`。
 *
 * 为什么不能 reset 完立刻 reboot：
 *   `param reset_all` 只是请求 autosave（固定延迟 300 ms，两次保存之间限速
 *   2 s），立即 reboot 会把还没落盘的默认值丢掉，重启后又是旧配置。
 *
 * 为什么等待后还要显式 `param save`（不能只看 `param show` 的 `*`）：
 *   reset_all 只清 user_config，不会设置 params_unsaved 位，所以 reset 之后
 *   marker 常常已经是空格，它不能证明 autosave 已落盘；显式保存是同步的，
 *   保存成功后 marker 才有参考意义（用于抓「保存后又有人改参数」的竞态）。
 *
 * 任何一步失败都抛 FactoryResetError 且**绝不发 reboot**。
 */

// 三个锚点分别覆盖「机型/外设配置」「串口配置」「校准数据」，固件默认值都是 0。
export const DEFAULT_CHECKS = Object.freeze([
  ['SYS_AUTOSTART', 0],
  ['RC_CRSF_PRT_CFG', 0],
  ['CAL_GYRO0_ID', 0],
]);

// 固件 autosave：固定延迟 300 ms；距上次保存不足 2 s 会推到 2 s 边界；
// 写 FRAM 最坏约 300 ms。3.0 s = 2 s 限速 + 0.3 s 延迟 + 0.3 s 写时间 + 余量。
export const AUTOSAVE_WAIT = 3.0;

const ANSI = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

export class FactoryResetError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FactoryResetError';
    this.userVisible = true;
  }
}

export function stripAnsi(text) {
  return String(text || '').replace(ANSI, '');
}

function errorLines(text) {
  return stripAnsi(text).split('\n')
    .map((ln) => ln.trim())
    .filter((ln) => ln.startsWith('ERROR'));
}

/**
 * 从 `param show NAME` 的输出里取 { value, marker }。
 *
 * 固件格式（param.cpp）：
 *       NAME [used,index] : 0
 *   *   NAME [used,index] : 0     ← 第二列 `*` 表示未保存
 *   +   NAME [used,index] : 1.5   ← `+` 表示已保存但非默认
 * 找不到返回 null——调用方必须把它当失败，不能猜。
 */
export function parseParamShow(out, name) {
  for (const line of stripAnsi(out).split('\n')) {
    if (!line.includes(name) || !line.includes(':')) continue;
    const parts = line.trim().split(/\s+/);
    if (!parts.includes(name)) continue;
    const colon = parts.indexOf(':');
    if (colon < 0 || colon + 1 >= parts.length) continue;
    const i = parts.indexOf(name);
    const marker = i > 0 && (parts[i - 1] === '*' || parts[i - 1] === '+') ? parts[i - 1] : ' ';
    return { value: parts[colon + 1], marker };
  }
  return null;
}

async function runNsh(conn, cmd, log, {
  timeout, idleTimeout = 1.0, maxRetries = 1, what = '',
}) {
  let out = '';
  try {
    out = await conn.sendNshCommand(cmd, { timeout, maxRetries, idleTimeout }) || '';
  } catch (err) {
    throw new FactoryResetError(
      `\`${cmd}\` 通讯失败（${err?.message || err}）；未重启飞控`);
  }
  log(`[恢复默认] ${what || cmd}: ${out.length} 字符`);
  if (!out.trim()) {
    throw new FactoryResetError(
      `\`${cmd}\` 没有回显/输出（链路或 NSH shell 异常）；未重启飞控`);
  }
  const bad = errorLines(out);
  if (bad.length) {
    throw new FactoryResetError(
      `\`${cmd}\` 返回报错（逐条列出）：${bad.join('；')}；未重启飞控`);
  }
  return out;
}

const defaultWait = (sec) => new Promise((r) => setTimeout(r, sec * 1000));

/**
 * 恢复固件默认参数、确认落盘，然后 reboot。
 *
 * 成功返回 { verified, saved_by: 'param save', reboot_sent: true }。
 * 任何一步失败抛 FactoryResetError，且绝不发 reboot：
 *   - reset 失败 → 参数可能没改；
 *   - 核对值不是 0 → reset 没生效；
 *   - 保存未确认 → 重启会回到旧配置，比不重启更糟。
 * reboot 会让链路断开，属预期；调用方随后关闭本地连接并等待重连。
 */
export async function restoreFirmwareDefaults(conn, { log = () => {}, wait = defaultWait } = {}) {
  if (!conn) throw new FactoryResetError('串口未连接；未重启飞控');

  await runNsh(conn, 'param reset_all', log, {
    timeout: 30.0, idleTimeout: 2.0,
    what: 'param reset_all（全部参数置为固件默认值）',
  });

  await wait(AUTOSAVE_WAIT);

  const verified = {};
  for (const [name, expected] of DEFAULT_CHECKS) {
    const out = await runNsh(conn, `param show ${name}`, log, {
      timeout: 6.0, idleTimeout: 1.0, what: `核对 ${name}`,
    });
    const parsed = parseParamShow(out, name);
    if (!parsed) {
      throw new FactoryResetError(
        `\`param show ${name}\` 里找不到取值，无法确认默认配置；未重启飞控`);
    }
    const numeric = Number(parsed.value);
    if (!Number.isFinite(numeric)) {
      throw new FactoryResetError(
        `${name} 的取值 \`${parsed.value}\` 无法解析，无法确认默认配置；未重启飞控`);
    }
    if (Math.trunc(numeric) !== Math.trunc(expected)) {
      throw new FactoryResetError(
        `${name} 仍为 ${parsed.value}（应为默认 ${expected}）——reset_all 未生效；未重启飞控`);
    }
    verified[name] = parsed.value;
    log(`[恢复默认] ${name} = ${parsed.value}（marker='${parsed.marker}'）`);
  }

  // reset_all 不置 params_unsaved 位，上面的 marker 不能证明 autosave 已落盘；
  // 这里必须显式保存一次（同步，失败会打印 ERROR 被 runNsh 抓住）。
  await runNsh(conn, 'param save', log, {
    timeout: 30.0, idleTimeout: 2.0,
    what: 'param save（显式落盘）',
  });
  await wait(0.3);

  // 保存后复核：值仍是默认，且 marker 不能是 *（防止保存后又被改过）。
  for (const [name, expected] of DEFAULT_CHECKS) {
    const out = await runNsh(conn, `param show ${name}`, log, {
      timeout: 6.0, idleTimeout: 1.0, what: `复核 ${name} 落盘`,
    });
    const parsed = parseParamShow(out, name);
    if (!parsed) {
      throw new FactoryResetError(
        `保存后 \`param show ${name}\` 里找不到取值，不能确认落盘；未重启飞控`);
    }
    if (Math.trunc(Number(parsed.value)) !== Math.trunc(expected) || parsed.marker === '*') {
      throw new FactoryResetError(
        `${name} 保存后为 ${parsed.value}（marker='${parsed.marker}'），不能确认已落盘；未重启飞控`);
    }
    verified[name] = parsed.value;
    log(`[恢复默认] 落盘复核 ${name} = ${parsed.value}（marker='${parsed.marker}'）`);
  }

  // 只有「值 = 默认」且「显式保存成功」都确认后才重启。
  log('[恢复默认] 已确认默认值落盘，发 reboot');
  try {
    await conn.sendNshCommand('reboot', { timeout: 6.0, maxRetries: 0, idleTimeout: 1.0 });
  } catch (err) {
    // 重启时串口掉线是预期，不把它当失败
    log(`[恢复默认] reboot 后链路断开（预期）：${err?.name || 'Error'}: ${err?.message || err}`);
  }

  return { verified, saved_by: 'param save', reboot_sent: true };
}
