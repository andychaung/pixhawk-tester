'use strict';

import { canonicalJson } from './evidence-store.js';

/**
 * Evidence JSON integrity and compatibility helpers.
 *
 * SHA-256 detects changes only when the expected digest is trusted separately.
 * It is not a digital signature and does not authenticate the report author/device.
 */
const CURRENT_SCHEMA = 'pixhawk-tester/evidence@1';
const LEGACY_SCOPE = 'JSON.stringify(payload_without_integrity)';
const CANONICAL_SCOPE = 'canonical-json(payload_without_integrity)';
const KNOWN_EXTENSIONS = new Set([
  'sensor-identity-inventory@1',
  'sensor-identity-events@1',
  'profile-inventory-diff@1',
  'execution-plan@1',
  'manual-review-records@1',
]);

function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function isSha256Hex(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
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

function validatePayload(payload) {
  const errors = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return ['根节点必须是 JSON 对象'];
  }
  if (payload.schema !== CURRENT_SCHEMA) errors.push('schema 不受支持');
  if (typeof payload.generatedAt !== 'string' || !payload.generatedAt.trim()) errors.push('generatedAt 缺失');
  if (!Array.isArray(payload.items)) errors.push('items 必须为数组');
  if (!payload.summary || typeof payload.summary !== 'object' || Array.isArray(payload.summary)) {
    errors.push('summary 必须为对象');
  }
  if (payload.schemaExtensions !== undefined) {
    if (!Array.isArray(payload.schemaExtensions)
      || payload.schemaExtensions.some((x) => typeof x !== 'string' || !x.trim())
      || new Set(payload.schemaExtensions).size !== payload.schemaExtensions.length) {
      errors.push('schemaExtensions 必须是无重复的非空字符串数组');
    }
  }
  if (payload.manualReviewRecords !== undefined) {
    if (!Array.isArray(payload.manualReviewRecords)) {
      errors.push('manualReviewRecords 必须为数组');
    } else {
      const reviewIds = new Set();
      payload.manualReviewRecords.forEach((record, index) => {
        if (!record || typeof record !== 'object' || Array.isArray(record)
          || typeof record.id !== 'string' || !record.id.trim()
          || typeof record.itemId !== 'string' || !record.itemId.trim()
          || typeof record.operator !== 'string' || !record.operator.trim()
          || typeof record.reason !== 'string' || !record.reason.trim()
          || typeof record.at !== 'string' || !record.at.trim()) {
          errors.push(`manualReviewRecords[${index}] 必需审计字段缺失`);
          return;
        }
        if (reviewIds.has(record.id)) errors.push(`manualReviewRecords[${index}] ID 重复`);
        reviewIds.add(record.id);
        if (!['ACKNOWLEDGED', 'RETEST_REQUESTED', 'WAIVER_REQUESTED', 'WAIVER_APPROVED', 'WAIVER_REJECTED'].includes(record.action)) {
          errors.push(`manualReviewRecords[${index}] action 无效`);
        }
        if (record.auditOnly !== true || record.affectsVerdict !== false || record.verdictOverride !== null) {
          errors.push(`manualReviewRecords[${index}] 不得覆盖原始判定`);
        }
        if (['WAIVER_APPROVED', 'WAIVER_REJECTED'].includes(record.action)
          && !(typeof record.reviewer === 'string' && record.reviewer.trim())) {
          errors.push(`manualReviewRecords[${index}] 豁免审批/驳回缺少复核人`);
        }
      });
    }
  }
  if (Array.isArray(payload.items)) {
    const ids = new Set();
    payload.items.forEach((item, index) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)
        || typeof item.id !== 'string' || !item.id.trim()
        || typeof item.status !== 'string' || !item.status.trim()) {
        errors.push(`items[${index}] 缺少有效 id/status`);
        return;
      }
      if (ids.has(item.id)) errors.push(`items[${index}] id 重复：${item.id}`);
      ids.add(item.id);
    });
  }
  if (payload.summary && !Number.isInteger(payload.summary.total)) errors.push('summary.total 必须为整数');
  if (payload.summary && Number.isInteger(payload.summary.total)
    && Array.isArray(payload.items) && payload.summary.total !== payload.items.length) {
    errors.push('summary.total 与 items 数量不一致');
  }
  return errors;
}

/** Seal evidence using canonical JSON so object-key order/pretty printing is irrelevant. */
export async function sealEvidencePayload(payload) {
  const structuralErrors = validatePayload(payload);
  if (structuralErrors.length) {
    throw new TypeError(structuralErrors.join('；'));
  }
  const body = { ...payload };
  delete body.integrity;
  const digest = await sha256(canonicalJson(body));
  return JSON.stringify({
    ...body,
    integrity: {
      algorithm: 'SHA-256',
      scope: CANONICAL_SCOPE,
      digest,
    },
  }, null, 2);
}

/**
 * Parse and validate evidence JSON.
 * Legacy evidence@1 without an integrity block remains readable but is marked
 * LEGACY_UNVERIFIED. The former insertion-order digest scope remains verifiable.
 */
export async function verifyEvidenceJson(source) {
  let payload;
  try {
    payload = JSON.parse(String(source));
  } catch (error) {
    return { status: 'INVALID_JSON', verified: false, message: 'JSON 语法错误', error: error?.message || String(error) };
  }
  const structuralErrors = validatePayload(payload);
  if (structuralErrors.length) {
    const unsupported = payload && typeof payload === 'object'
      && !Array.isArray(payload) && payload.schema !== CURRENT_SCHEMA;
    return {
      status: unsupported ? 'UNSUPPORTED_SCHEMA' : 'INVALID_STRUCTURE',
      verified: false,
      message: structuralErrors.join('；'),
      structuralErrors,
      schema: payload?.schema || null,
    };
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
      semanticCompatible: unknownExtensions.length === 0,
      message: '旧版证据结构可读取，但没有完整性摘要，无法验证内容是否被修改',
      schema: payload.schema,
      generatedAt: payload.generatedAt,
      extensions,
      unknownExtensions,
      counts,
    };
  }

  const integrity = payload.integrity;
  if (!integrity || integrity.algorithm !== 'SHA-256'
    || ![LEGACY_SCOPE, CANONICAL_SCOPE].includes(integrity.scope)
    || !isSha256Hex(integrity.digest)) {
    return { status: 'INVALID_INTEGRITY_METADATA', verified: false, readable: true, message: '完整性元数据格式不受支持或不完整', counts };
  }

  const body = { ...payload };
  delete body.integrity;
  let actual;
  try {
    actual = await sha256(integrity.scope === CANONICAL_SCOPE ? canonicalJson(body) : JSON.stringify(body));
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
