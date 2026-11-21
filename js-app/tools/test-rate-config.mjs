'use strict';

// 离线自检：ensureTestRate 的 5 条路径。
import { ensureTestRate, RateConfigError } from '../app/core/rate-config.js';

function fakeConn({ value = 400, failSet = false, failSave = false } = {}) {
  const conn = {
    writes: [],
    _value: value,
    _set: null,
    async getImuGyroRateMax() { return this._value; },
    async sendNshCommand(cmd) {
      this.writes.push(cmd);
      if (cmd.startsWith('param set')) {
        if (failSet) return 'ERROR: param set failed';
        this._set = Number(cmd.split(/\s+/).pop());
        return '';
      }
      if (cmd.startsWith('param show')) {
        const v = this._set ?? this._value;
        return `x   IMU_GYRO_RATEMAX [386,877] : ${v}\n\n 874/1912 parameters used.\n`;
      }
      if (cmd === 'param save') {
        if (failSave) return 'ERROR: save failed';
        this._value = this._set ?? this._value;
        this._set = null;
        return '';
      }
      return '';
    },
  };
  return conn;
}

let n = 0;
function ok(cond, name) {
  n++;
  if (!cond) { console.error(`FAIL ${name}`); process.exitCode = 1; } else { console.log(`ok   ${name}`); }
}

const logs = [];
const log = (l, m) => logs.push(`${l}: ${m}`);

// 1) 已是 400：不写参数
{
  const c = fakeConn({ value: 400 });
  const r = await ensureTestRate(c, { log });
  ok(r.changed === false && !r.needsReboot, '400 无需修改');
  ok(c.writes.length === 0, '400 没有任何写命令');
}
// 2) 800 → 400
{
  const c = fakeConn({ value: 800 });
  let asked = null;
  const r = await ensureTestRate(c, { log, confirm: async (x) => { asked = x; return true; } });
  ok(asked?.current === 800 && asked?.target === 400, '确认框收到 800→400');
  ok(r.changed === true && r.needsReboot === true, '改完标记需要重启');
  ok(c.writes[0] === 'param set IMU_GYRO_RATEMAX 400', '先 param set 400');
  ok(c.writes.includes('param save'), '显式 param save');
  ok(c._value === 400, '参数最终为 400');
}
// 3) 操作员取消
{
  const c = fakeConn({ value: 800 });
  const r = await ensureTestRate(c, { log, confirm: async () => false });
  ok(r.declined === true && r.changed === false, '取消后按当前速率继续');
  ok(c.writes.length === 0, '取消后零写入');
}
// 4) param set 报错：不保存
{
  const c = fakeConn({ value: 800, failSet: true });
  let threw = null;
  try { await ensureTestRate(c, { log }); } catch (e) { threw = e; }
  ok(threw instanceof RateConfigError && /param set/.test(threw.message), 'set 失败抛 RateConfigError');
  ok(!c.writes.includes('param save'), 'set 失败不保存');
}
// 5) 保存失败：抛错
{
  const c = fakeConn({ value: 800, failSave: true });
  let threw = null;
  try { await ensureTestRate(c, { log }); } catch (e) { threw = e; }
  ok(threw instanceof RateConfigError && /参数未落盘/.test(threw.message), 'save 失败抛 RateConfigError');
}
// 6) 参数读不到：WARN，不写
{
  const c = fakeConn({ value: null });
  c.getImuGyroRateMax = async () => null;
  const r = await ensureTestRate(c, { log });
  ok(r.changed === false && r.current === null, '读不到参数继续但标记 null');
  ok(c.writes.length === 0, '读不到参数零写入');
}

console.log(`\n${n} assertions, exit=${process.exitCode || 0}`);
