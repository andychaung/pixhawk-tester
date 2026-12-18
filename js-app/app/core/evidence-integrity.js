'use strict';

/**
 * Evidence JSON integrity and compatibility helpers.
 *
 * SHA-256 detects accidental or deliberate content changes only when the
 * expected digest is trusted separately. It is not a digital signature and
 * does not authenticate the report author or device.
 */

const CURRENT_SCHEMA = 'pixhawk-tester/evidence@1';
const KNOWN_EXTENSIONS = new Set([
  'sensor-identity-inventory@1',
  'profile-inventory-diff@1',
  'execution-plan@1',
]);

function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex) {
  if (typeof hex !== 'string' || !/^(?:[0-9a-f]{2})+$/i.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function cryptoProvider() {
  const c = globalThis.crypto;
  return c?.subtle && typeof TextEncoder !== 'undefined' ? c : null;
}

async function sha256(text) {
  const c = cryptoProvider();
  if (!c) throw new Error('当前运行环境不支持 Web Crypto SHA-256');
  const digest = await c.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return bytesToHex(digest);
}

/** Seal the payload; the digest covers the exact JSON payload without integrity. */
export async function sealEvidencePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TypeError('证据内容必须是 JSON 对象');
  }
  if (payload.schema !== CURRENT_SCHEMA) throw new TypeError('不支持的证据 schema');
  const body = { ...payload };
  delete body.integrity;
  const digest = await sha256(JSON.stringify(body));
  return JSON.stringify({
    ...body,
    integrity: {
      algorithm: 'SHA-256',
      scope: 'JSON.stringify(payload_without_integrity)',
      digest,
      generatedAt: new Date().toISOString(),
    },
  }, null, 2);
}

/**
 * Parse and validate evidence JSON.
 * Legacy evidence@1 without an integrity block remains readable but is
 * explicitly marked LEGACY_UNVERIFIED rather than silently treated as valid.
 */
export async function verifyEvidenceJson(source) {
  let payload;
  try {
    payload = JSON.parse(String(source));
  } catch (error) {
    return { status: 'INVALID_JSON', verified: false, message: 'JSON 语法错误', error: error?.message || String(error) };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { status: 'INVALID_STRUCTURE', verified: false, message: '根节点必须是 JSON 对象' };
  }
  if (payload.schema !== CURRENT_SCHEMA) {
    return { status: 'UNSUPPORTED_SCHEMA', verified: false, message: '不支持的证据 schema', schema: payload.schema || null };
  }
  const structuralErrors = [];
  if (typeof payload.generatedAt !== 'string' || !payload.generatedAt) structuralErrors.push('generatedAt 缺失');
  if (!Array.isArray(payload.items)) structuralErrors.push('items 必须为数组');
  if (!payload.summary || typeof payload.summary !== 'object' || Array.isArray(payload.summary)) structuralErrors.push('summary 必须为对象');
  if (Array.isArray(payload.items)) {
    payload.items.forEach((item, index) => {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || typeof item.status !== 'string') {
        structuralErrors.push(`items[${index}] 缺少有效 id/status`);
      }
    });
  }
  if (payload.summary && Number.isInteger(payload.summary.total)
    && Array.isArray(payload.items) && payload.summary.total !== payload.items.length) {
    structuralErrors.push('summary.total 与 items 数量不一致');
  }
  if (structuralErrors.length) {
    return { status: 'INVALID_STRUCTURE', verified: false, message: structuralErrors.join('；'), structuralErrors };
  }
  const extensions = Array.isArray(payload.schemaExtensions) ? payload.schemaExtensions : [];
  const unknownExtensions = extensions.filter((x) => !KNOWN_EXTENSIONS.has(x));
  const counts = {
    total: payload.items.length,
    pass: payload.items.filter((x) => x?.status === 'PASS').length,
    fail: payload.items.filter((x) => x?.status === 'FAIL').length,
    warn: payload.items.filter((x) => x?.status === 'WARN').length,
    skip: payload.items.filter((x) => x?.status === 'SKIP').length,
  };
  if (!payload.integrity) {
    return {
      status: unknownExtensions.length ? 'LEGACY_UNVERIFIED_WITH_UNKNOWN_EXTENSIONS' : 'LEGACY_UNVERIFIED',
      verified: false,
      readable: true,
      message: '旧版证据结构可读取，但没有完整性摘要，无法验证内容是否被修改',
      schema: payload.schema,
      generatedAt: payload.generatedAt,
      extensions,
      unknownExtensions,
      counts,
    };
  }
  const integrity = payload.integrity;
  if (integrity.algorithm !== 'SHA-256'
    || integrity.scope !== 'JSON.stringify(payload_without_integrity)'
    || !hexToBytes(integrity.digest)) {
    return { status: 'INVALID_INTEGRITY_METADATA', verified: false, readable: true, message: '完整性元数据格式不受支持或不完整' };
  }
  const body = { ...payload };
  delete body.integrity;
  let actual;
  try {
    actual = await sha256(JSON.stringify(body));
  } catch (error) {
    return { status: 'INTEGRITY_UNAVAILABLE', verified: false, readable: true, message: error?.message || String(error), counts };
  }
  const matches = actual.toLowerCase() === integrity.digest.toLowerCase();
  const status = !matches ? 'INTEGRITY_MISMATCH'
    : unknownExtensions.length ? 'VERIFIED_WITH_UNKNOWN_EXTENSIONS' : 'VERIFIED';
  return {
    status,
    verified: matches,
    semanticCompatible: unknownExtensions.length === 0,
    readable: true,
    message: !matches ? 'SHA-256 摘要不匹配，报告内容可能已变化或损坏'
      : unknownExtensions.length ? 'SHA-256 摘要匹配，但存在当前版本无法解释的扩展字段'
        : 'SHA-256 完整性校验通过',
    unknownExtensions,
    schema: payload.schema,
    generatedAt: payload.generatedAt,
    digest: integrity.digest,
    counts,
  };
}
