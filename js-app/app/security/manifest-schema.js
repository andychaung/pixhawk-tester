'use strict';

// ============================================================================
// V2.0.2 · Manifest 结构与字段校验（纯校验，不触发任何烧录）
//
// 特殊值语义（任务书 5.3，四者严禁混同为通配符）：
//   字段缺失 → 按字段规则报 missing
//   null     → 明确无值，不得解释为"任意兼容"
//   'PENDING'→ 尚待确认，不得视为有效资产数据
//   空数组   → 当前没有列出适用对象，不得默认为所有型号
//
// 未知字段一律报错（拒绝静默忽略安全关键字段）。
// ============================================================================

const TOP_KEYS = new Set(['manifestVersion', 'firmware', 'compatibility', 'authorization', 'signature']);
const FIRMWARE_KEYS = new Set(['fileName', 'sha256', 'size', 'format', 'kind', 'version', 'buildId', 'gitCommit', 'builtAt']);
const COMPAT_KEYS = new Set(['profileIds', 'boardIds', 'revisions', 'mcu', 'flashSize', 'apTarget', 'px4Target']);
const AUTH_KEYS = new Set(['issuer', 'issuedAt', 'expiresAt', 'nonce', 'batchScope']);
const SIG_KEYS = new Set(['algorithm', 'keyId', 'value']);

const FORMATS = new Set(['px4', 'apj', 'hex', 'dfu', 'bin']);
const KINDS = new Set(['application', 'bootloader', 'recovery']);
const SHA256_RE = /^[0-9a-fA-F]{64}$/;
const ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const PENDING = 'PENDING';
const MAX_SIZE = 512 * 1024 * 1024;   // 512 MB：固件文件合理上限
// P1-3：输入规模限制——防超大对象/数组/字符串造成异常内存占用
const MAX_STR = 4096;
const MAX_ARRAY = 1024;
const MAX_KEYS = 64;
const MAX_DEPTH = 12;
// P1-2：fileName 只作展示与资产标识，禁止携带路径语义
const UNSAFE_FILENAME_RE = /[/\\]|\.\.|^[A-Za-z]:|[:*?"<>|\x00-\x1f]/;

/** 规模与深度预检（在逐字段校验前执行，防止恶意结构拖垮校验器）。 */
function checkScale(v, path, depth, errors) {
  if (depth > MAX_DEPTH) {
    errors.push({ path, code: 'range', message: `嵌套深度超过 ${MAX_DEPTH}` });
    return false;
  }
  if (typeof v === 'string' && v.length > MAX_STR) {
    errors.push({ path, code: 'range', message: `字符串长度 ${v.length} 超过上限 ${MAX_STR}` });
    return false;
  }
  if (Array.isArray(v)) {
    if (v.length > MAX_ARRAY) {
      errors.push({ path, code: 'range', message: `数组长度 ${v.length} 超过上限 ${MAX_ARRAY}` });
      return false;
    }
    return v.every((x, i) => checkScale(x, `${path}[${i}]`, depth + 1, errors));
  }
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length > MAX_KEYS) {
      errors.push({ path, code: 'range', message: `对象键数 ${keys.length} 超过上限 ${MAX_KEYS}` });
      return false;
    }
    return keys.every((k) => checkScale(v[k], `${path}.${k}`, depth + 1, errors));
  }
  return true;
}

function isStr(v) { return typeof v === 'string'; }
function isInt(v) { return Number.isInteger(v); }

/**
 * 校验 Manifest。
 * @returns {{ok:boolean, errors:Array<{path:string, code:string, message:string}>}}
 * codes: missing | null_not_allowed | pending | empty | type | enum | range |
 *        format | unknown_key | version | algorithm
 */
export function validateManifest(m) {
  const errors = [];
  const err = (path, code, message) => errors.push({ path, code, message });

  if (m === null || typeof m !== 'object' || Array.isArray(m)) {
    err('$', 'type', 'Manifest 必须是 JSON 对象');
    return { ok: false, errors };
  }

  // P1-3：先做规模/深度预检（含 JSON.parse 产生的自有 __proto__ 键等异常结构）
  if (!checkScale(m, '$', 0, errors)) return { ok: false, errors };

  // —— 顶层未知字段 ——
  for (const k of Object.keys(m)) {
    if (!TOP_KEYS.has(k)) err(`$.${k}`, 'unknown_key', `未知顶层字段：${k}`);
  }

  // —— manifestVersion ——
  if (!('manifestVersion' in m)) err('$.manifestVersion', 'missing', '缺 manifestVersion');
  else if (m.manifestVersion !== '1.0') err('$.manifestVersion', 'version', `不支持的 manifestVersion：${JSON.stringify(m.manifestVersion)}（仅支持 "1.0"）`);

  // —— firmware ——
  if (!('firmware' in m)) err('$.firmware', 'missing', '缺 firmware 块');
  else if (m.firmware === null || typeof m.firmware !== 'object' || Array.isArray(m.firmware)) {
    err('$.firmware', 'type', 'firmware 必须是对象');
  } else {
    const f = m.firmware;
    for (const k of Object.keys(f)) {
      if (!FIRMWARE_KEYS.has(k)) err(`$.firmware.${k}`, 'unknown_key', `未知固件字段：${k}`);
    }
    // fileName：非空字符串，且禁止路径语义（P1-2：不被当成可信文件路径拼接）
    if (!('fileName' in f)) err('$.firmware.fileName', 'missing', '缺 fileName');
    else if (f.fileName === null) err('$.firmware.fileName', 'null_not_allowed', 'fileName 不能为 null');
    else if (!isStr(f.fileName) || f.fileName.trim() === '') err('$.firmware.fileName', 'type', 'fileName 必须是非空字符串');
    else if (UNSAFE_FILENAME_RE.test(f.fileName)) {
      err('$.firmware.fileName', 'format', 'fileName 不得包含路径分隔符、..、盘符或控制字符（仅作展示标识，非路径）');
    }
    // sha256：严格 64 位十六进制
    if (!('sha256' in f)) err('$.firmware.sha256', 'missing', '缺 sha256');
    else if (f.sha256 === null) err('$.firmware.sha256', 'null_not_allowed', 'sha256 不能为 null');
    else if (!isStr(f.sha256) || !SHA256_RE.test(f.sha256)) err('$.firmware.sha256', 'format', 'sha256 必须是 64 位十六进制字符串');
    // size：正整数 + 上限
    if (!('size' in f)) err('$.firmware.size', 'missing', '缺 size');
    else if (f.size === null) err('$.firmware.size', 'null_not_allowed', 'size 不能为 null');
    else if (!isInt(f.size) || f.size <= 0) err('$.firmware.size', 'range', 'size 必须是正整数');
    else if (f.size > MAX_SIZE) err('$.firmware.size', 'range', `size 超过上限 ${MAX_SIZE}`);
    // format 枚举
    if (!('format' in f)) err('$.firmware.format', 'missing', '缺 format');
    else if (!isStr(f.format) || !FORMATS.has(f.format)) err('$.firmware.format', 'enum', `format 必须是 ${[...FORMATS].join('|')} 之一`);
    // kind 枚举
    if (!('kind' in f)) err('$.firmware.kind', 'missing', '缺 kind');
    else if (!isStr(f.kind) || !KINDS.has(f.kind)) err('$.firmware.kind', 'enum', `kind 必须是 ${[...KINDS].join('|')} 之一`);
    // version / buildId / gitCommit：字符串，允许 PENDING
    for (const k of ['version', 'buildId', 'gitCommit']) {
      if (!(k in f)) err(`$.firmware.${k}`, 'missing', `缺 ${k}`);
      else if (f[k] === null) err(`$.firmware.${k}`, 'null_not_allowed', `${k} 不能为 null（未提供请用字符串 "PENDING"）`);
      else if (!isStr(f[k])) err(`$.firmware.${k}`, 'type', `${k} 必须是字符串`);
    }
    // builtAt：PENDING 或 ISO 8601 UTC
    if (!('builtAt' in f)) err('$.firmware.builtAt', 'missing', '缺 builtAt');
    else if (f.builtAt === null) err('$.firmware.builtAt', 'null_not_allowed', 'builtAt 不能为 null');
    else if (!isStr(f.builtAt)) err('$.firmware.builtAt', 'type', 'builtAt 必须是字符串');
    else if (f.builtAt !== PENDING && !ISO_UTC_RE.test(f.builtAt)) err('$.firmware.builtAt', 'format', 'builtAt 非 PENDING 时必须是 ISO 8601 时间');
  }

  // —— compatibility ——
  if (!('compatibility' in m)) err('$.compatibility', 'missing', '缺 compatibility 块');
  else if (m.compatibility === null || typeof m.compatibility !== 'object' || Array.isArray(m.compatibility)) {
    err('$.compatibility', 'type', 'compatibility 必须是对象');
  } else {
    const c = m.compatibility;
    for (const k of Object.keys(c)) {
      if (!COMPAT_KEYS.has(k)) err(`$.compatibility.${k}`, 'unknown_key', `未知兼容字段：${k}`);
    }
    // profileIds：字符串数组（空数组=未列出，语义由消费方解释，schema 层只查类型）
    if (!('profileIds' in c)) err('$.compatibility.profileIds', 'missing', '缺 profileIds');
    else if (!Array.isArray(c.profileIds)) err('$.compatibility.profileIds', 'type', 'profileIds 必须是数组');
    else c.profileIds.forEach((v, i) => {
      if (!isStr(v) || !ID_RE.test(v)) err(`$.compatibility.profileIds[${i}]`, 'format', `非法 profile id：${JSON.stringify(v)}`);
    });
    // boardIds：正整数数组
    if (!('boardIds' in c)) err('$.compatibility.boardIds', 'missing', '缺 boardIds');
    else if (!Array.isArray(c.boardIds)) err('$.compatibility.boardIds', 'type', 'boardIds 必须是数组');
    else c.boardIds.forEach((v, i) => {
      if (!isInt(v) || v <= 0) err(`$.compatibility.boardIds[${i}]`, 'range', `boardId 必须是正整数：${JSON.stringify(v)}`);
    });
    // revisions：字符串数组
    if (!('revisions' in c)) err('$.compatibility.revisions', 'missing', '缺 revisions');
    else if (!Array.isArray(c.revisions)) err('$.compatibility.revisions', 'type', 'revisions 必须是数组');
    else c.revisions.forEach((v, i) => {
      if (!isStr(v) || v === '') err(`$.compatibility.revisions[${i}]`, 'type', 'revision 必须是非空字符串');
    });
    // mcu：字符串数组
    if (!('mcu' in c)) err('$.compatibility.mcu', 'missing', '缺 mcu');
    else if (!Array.isArray(c.mcu)) err('$.compatibility.mcu', 'type', 'mcu 必须是数组（示例 []）');
    else c.mcu.forEach((v, i) => {
      if (!isStr(v) || v === '') err(`$.compatibility.mcu[${i}]`, 'type', 'mcu 元素必须是非空字符串');
    });
    // flashSize：正整数或 null（null=明确无值，绝非通配）
    if (!('flashSize' in c)) err('$.compatibility.flashSize', 'missing', '缺 flashSize');
    else if (c.flashSize !== null && (!isInt(c.flashSize) || c.flashSize <= 0)) {
      err('$.compatibility.flashSize', 'range', 'flashSize 必须是正整数或 null');
    }
    // apTarget / px4Target：字符串（可为 PENDING）或 null
    for (const k of ['apTarget', 'px4Target']) {
      if (!(k in c)) err(`$.compatibility.${k}`, 'missing', `缺 ${k}`);
      else if (c[k] !== null && !isStr(c[k])) err(`$.compatibility.${k}`, 'type', `${k} 必须是字符串或 null`);
    }
  }

  // —— authorization ——
  if (!('authorization' in m)) err('$.authorization', 'missing', '缺 authorization 块');
  else if (m.authorization === null || typeof m.authorization !== 'object' || Array.isArray(m.authorization)) {
    err('$.authorization', 'type', 'authorization 必须是对象');
  } else {
    const a = m.authorization;
    for (const k of Object.keys(a)) {
      if (!AUTH_KEYS.has(k)) err(`$.authorization.${k}`, 'unknown_key', `未知授权字段：${k}`);
    }
    for (const k of ['issuer', 'issuedAt', 'expiresAt', 'nonce', 'batchScope']) {
      if (!(k in a)) err(`$.authorization.${k}`, 'missing', `缺 ${k}`);
      else if (a[k] === null) err(`$.authorization.${k}`, 'null_not_allowed', `${k} 不能为 null（未提供请用字符串 "PENDING"）`);
      else if (!isStr(a[k])) err(`$.authorization.${k}`, 'type', `${k} 必须是字符串`);
      else if (a[k] !== PENDING && (k === 'issuedAt' || k === 'expiresAt') && !ISO_UTC_RE.test(a[k])) {
        err(`$.authorization.${k}`, 'format', `${k} 非 PENDING 时必须是 ISO 8601 时间`);
      }
    }
  }

  // —— signature ——
  if (!('signature' in m)) err('$.signature', 'missing', '缺 signature 块');
  else if (m.signature === null || typeof m.signature !== 'object' || Array.isArray(m.signature)) {
    err('$.signature', 'type', 'signature 必须是对象');
  } else {
    const s = m.signature;
    for (const k of Object.keys(s)) {
      if (!SIG_KEYS.has(k)) err(`$.signature.${k}`, 'unknown_key', `未知签名字段：${k}`);
    }
    // 算法硬限定 Ed25519，不接受其它、不降级
    if (!('algorithm' in s)) err('$.signature.algorithm', 'missing', '缺 algorithm');
    else if (s.algorithm !== 'Ed25519') err('$.signature.algorithm', 'algorithm', `signature.algorithm 必须是 "Ed25519"，不支持 ${JSON.stringify(s.algorithm)}（禁止降级）`);
    if (!('keyId' in s)) err('$.signature.keyId', 'missing', '缺 keyId');
    else if (s.keyId === null) err('$.signature.keyId', 'null_not_allowed', 'keyId 不能为 null');
    else if (!isStr(s.keyId) || s.keyId === '') err('$.signature.keyId', 'type', 'keyId 必须是非空字符串（可信性由可信公钥列表判定）');
    if (!('value' in s)) err('$.signature.value', 'missing', '缺 value');
    else if (s.value === null) err('$.signature.value', 'null_not_allowed', 'value 不能为 null');
    else if (!isStr(s.value)) err('$.signature.value', 'type', 'value 必须是字符串');
  }

  return { ok: errors.length === 0, errors };
}

/** 快速判断是否存在 PENDING（供离线检查区分 pending vs declared；signature 占位不计）。 */
export function hasPending(m) {
  if (!m || typeof m !== 'object') return false;
  const walk = (v) => {
    if (v === PENDING) return true;
    if (Array.isArray(v)) return v.some(walk);
    if (v && typeof v === 'object') return Object.values(v).some(walk);
    return false;
  };
  const { signature, ...rest } = m;
  void signature;
  return walk(rest);
}
