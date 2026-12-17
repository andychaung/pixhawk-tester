'use strict';

// ============================================================================
// V2.0.2 · 可信公钥配置读取与校验
//
// 初始 { version:1, keys:[] } 是结构，不是生产密钥库：
//   - 不生成生产私钥、不生成虚构公钥、不把测试密钥写入仓库；
//   - 空列表 → 明确返回 not_configured，绝不解释为"全部可信"；
//   - 未知 keyId → unknown，绝不自动信任。
// 密钥禁用(revoked)/过期(notBefore/notAfter)的数据模型已建立；
// 未实现的策略在 status 中显式标记（见 checkKey 返回值注释）。
// ============================================================================

const KEY_FIELDS = new Set(['keyId', 'publicKey', 'notBefore', 'notAfter', 'revoked']);
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * 校验可信公钥配置结构。
 * @param {object} conf  trusted-keys.json 内容
 * @returns {{ok:boolean, keys:Array, errors:string[]}}
 */
export function loadTrustedKeys(conf) {
  const errors = [];
  if (!conf || typeof conf !== 'object' || Array.isArray(conf)) {
    return { ok: false, keys: [], errors: ['配置必须是对象'] };
  }
  if (conf.version !== 1) errors.push(`不支持的配置 version：${JSON.stringify(conf.version)}`);
  if (!Array.isArray(conf.keys)) {
    errors.push('keys 必须是数组');
    return { ok: false, keys: [], errors };
  }
  const seen = new Set();
  const keys = [];
  conf.keys.forEach((k, i) => {
    if (!k || typeof k !== 'object' || Array.isArray(k)) {
      errors.push(`keys[${i}] 必须是对象`);
      return;
    }
    for (const f of Object.keys(k)) {
      if (!KEY_FIELDS.has(f)) errors.push(`keys[${i}] 未知字段：${f}`);
    }
    if (typeof k.keyId !== 'string' || k.keyId === '') {
      errors.push(`keys[${i}].keyId 必须是非空字符串`);
      return;
    }
    if (seen.has(k.keyId)) errors.push(`keyId 重复：${k.keyId}`);
    seen.add(k.keyId);
    if (typeof k.publicKey !== 'string' || Buffer.from(k.publicKey, 'base64').length !== 32) {
      errors.push(`keys[${i}](${k.keyId}) publicKey 必须是 32 字节 Ed25519 raw key 的 base64`);
      return;
    }
    // P0-4：时间格式必须校验——非法时间会让 checkWindow 时 Date.parse→NaN、
    // 比较恒为 false 而"永远有效"，属静默降级，必须拒绝配置。
    for (const tk of ['notBefore', 'notAfter']) {
      if (k[tk] !== undefined && k[tk] !== null
        && (typeof k[tk] !== 'string' || !ISO_UTC_RE.test(k[tk]) || Number.isNaN(Date.parse(k[tk])))) {
        errors.push(`keys[${i}](${k.keyId}) ${tk} 必须是合法 ISO 8601 时间：${JSON.stringify(k[tk])}`);
        return;
      }
    }
    keys.push({
      keyId: k.keyId,
      publicKey: k.publicKey,
      notBefore: typeof k.notBefore === 'string' ? k.notBefore : null,
      notAfter: typeof k.notAfter === 'string' ? k.notAfter : null,
      revoked: k.revoked === true,
    });
  });
  return { ok: errors.length === 0, keys, errors };
}

/**
 * 按 keyId 查找可用公钥。
 * @returns {{status:'not_configured'|'unknown_keyId'|'revoked'|'expired'|'ok',
 *            windowChecked:boolean, publicKey?:string}}
 *   P0-3：windowChecked 必须随结果返回——默认不判窗时为 false，
 *   调用方绝不可把 status:'ok' 理解为"密钥当前处于有效期内"。
 *   时间窗策略（有效期长度/轮换）属生产决策，本轮不自行设定。
 */
export function findKey(conf, keyId, { now = null, checkWindow = false } = {}) {
  const { ok, keys, errors } = loadTrustedKeys(conf);
  if (!ok && keys.length === 0 && !Array.isArray(conf?.keys)) {
    return { status: 'not_configured', windowChecked: false };
  }
  if (!Array.isArray(conf?.keys) || conf.keys.length === 0) {
    return { status: 'not_configured', windowChecked: false };   // 空列表 ≠ 全部可信
  }
  const hit = keys.find((k) => k.keyId === keyId);
  if (!hit) return { status: 'unknown_keyId', windowChecked: false };   // 未知 keyId 不自动信任
  if (hit.revoked) return { status: 'revoked', windowChecked: false };
  if (checkWindow && now) {
    const t = Date.parse(now);
    if (Number.isNaN(t)) return { status: 'expired', windowChecked: true };   // now 非法 → 拒绝而非放行
    if (hit.notBefore && t < Date.parse(hit.notBefore)) return { status: 'expired', windowChecked: true };
    if (hit.notAfter && t > Date.parse(hit.notAfter)) return { status: 'expired', windowChecked: true };
    return { status: 'ok', windowChecked: true, publicKey: hit.publicKey };
  }
  return { status: 'ok', windowChecked: false, publicKey: hit.publicKey };
}
