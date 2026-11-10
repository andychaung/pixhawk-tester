'use strict';

/**
 * 测试前统一 IMU 发布速率。
 *
 * 产线检测需要一个确定的速率基准：先读 IMU_GYRO_RATEMAX，
 * 不等于测试速率就 param set → 复核 → param save → 复核落盘，
 * 然后由调用方重启飞控使驱动重新读取参数（驱动只在启动时读一次）。
 *
 * 失败时不保存、不重启；已保存后是否重启由调用方决定。
 */

import { parseParamShow } from './factory-reset.js';

export const TEST_IMU_RATE_HZ = 400;
export const RATE_PARAM = 'IMU_GYRO_RATEMAX';

export class RateConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RateConfigError';
    this.userVisible = true;
  }
}

const defaultWait = (sec) => new Promise((r) => setTimeout(r, sec * 1000));

async function runNsh(conn, cmd, { timeout, idleTimeout = 1.0, suffix = '未修改速率' } = {}) {
  let out = '';
  try {
    out = await conn.sendNshCommand(cmd, { timeout, maxRetries: 1, idleTimeout }) || '';
  } catch (err) {
    throw new RateConfigError(`\`${cmd}\` 通讯失败（${err?.message || err}）；${suffix}`);
  }
  const bad = String(out).split('\n').map((ln) => ln.trim()).filter((ln) => ln.startsWith('ERROR'));
  if (bad.length) {
    throw new RateConfigError(`\`${cmd}\` 返回报错（逐条列出）：${bad.join('；')}；${suffix}`);
  }
  return out;
}

function valueOf(out) {
  const parsed = parseParamShow(out, RATE_PARAM);
  if (!parsed) return { value: null, marker: null };
  return { value: Number(parsed.value), marker: parsed.marker };
}

/**
 * 把发布速率统一到 targetHz。
 *
 * 返回 { changed, current, targetHz, needsReboot?, declined? }。
 * 参数读不到 → changed=false（本次按固件默认生成下限，由 sensors 判 WARN）。
 * 需要修改但操作员取消 → declined=true（按当前参数测试）。
 * 修改/保存校验失败 → 抛 RateConfigError，未重启。
 */
export async function ensureTestRate(conn, {
  targetHz = TEST_IMU_RATE_HZ,
  log = () => {},
  confirm = async () => true,
  wait = defaultWait,
} = {}) {
  if (!conn) throw new RateConfigError('串口未连接；未修改速率');

  const current = await conn.getImuGyroRateMax({ force: true });
  if (current === null) {
    log('warn', `读不到 ${RATE_PARAM}：本次按固件默认 ${targetHz} Hz 生成下限，`
      + '未与当前参数比对，速率结论只给 WARN');
    return { changed: false, current: null, targetHz };
  }
  if (Math.round(current) === Math.round(targetHz)) {
    log('info', `${RATE_PARAM} = ${current} Hz，已是测试速率，无需修改`);
    return { changed: false, current, targetHz };
  }

  const yes = await confirm({ current, target: targetHz });
  if (!yes) {
    log('warn', `操作员取消修改发布速率：按当前 ${current} Hz 测试，下限按当前参数折算`);
    return { changed: false, current, targetHz, declined: true };
  }

  log('info', `配置发布速率：${RATE_PARAM} ${current} → ${targetHz} Hz`);
  await runNsh(conn, `param set ${RATE_PARAM} ${targetHz}`, {
    timeout: 6.0, idleTimeout: 1.0, suffix: '未保存、未重启',
  });

  let got = { value: null, marker: null };
  for (let i = 0; i < 3; i++) {
    const out = await runNsh(conn, `param show ${RATE_PARAM}`, {
      timeout: 6.0, idleTimeout: 1.0,
    });
    got = valueOf(out);
    if (got.value === targetHz) break;
    await wait(0.2);
  }
  if (got.value !== targetHz) {
    throw new RateConfigError(
      `param set 后复核失败：${got.value ?? '读不到'}（应为 ${targetHz}）；未保存、未重启`);
  }

  await runNsh(conn, 'param save', {
    timeout: 30.0, idleTimeout: 2.0, suffix: '参数未落盘，未重启',
  });
  await wait(0.3);

  const saved = valueOf(await runNsh(conn, `param show ${RATE_PARAM}`, {
    timeout: 6.0, idleTimeout: 1.0,
  }));
  if (saved.value !== targetHz || saved.marker === '*') {
    throw new RateConfigError(
      `保存后复核失败：${saved.value ?? '读不到'}（marker='${saved.marker ?? '?'}'）；未重启`);
  }

  log('ok', `${RATE_PARAM} 已改为 ${targetHz} Hz 并落盘；重启飞控后驱动按新速率发布`);
  return { changed: true, current, targetHz, saved: true, needsReboot: true };
}
