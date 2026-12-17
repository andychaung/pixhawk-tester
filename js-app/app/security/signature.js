'use strict';

// ============================================================================
// V2.0.2 · Ed25519 签名验证 + RFC 8785 (JCS) 规范化
//
// - JCS 使用 canonicalize@5.1.0（Apache-2.0，RFC 8785 作者的参考实现），
//   不自写近似排序算法（任务书 7.3）。
// - 签名范围：Manifest 中除 signature 对象本身之外的全部字段。
// - Ed25519：crypto.verify(null, data, key, sig)，无 digest 参数。
// ============================================================================

import { createPublicKey, verify as cryptoVerify, createPrivateKey, sign as cryptoSign } from 'node:crypto';
import canonicalize from 'canonicalize';
import { validateManifest } from './manifest-schema.js';

/**
 * 规范化待签名内容：深拷贝去掉 signature → JCS 规范化 → UTF-8 字节。
 * firmware / compatibility / authorization 全部纳入签名覆盖。
 */
export function canonicalManifestBytes(manifest) {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new TypeError('manifest 必须是对象');
  }
  const { signature, ...rest } = manifest;
  void signature;
  const json = canonicalize(rest);
  if (typeof json !== 'string') throw new Error('JCS 规范化失败');
  return Buffer.from(json, 'utf8');
}

/** 从 base64（raw 32 字节 Ed25519 公钥）构造 KeyObject；格式非法抛错。 */
export function parseEd25519PublicKey(base64Key) {
  if (typeof base64Key !== 'string' || base64Key === '') {
    throw new TypeError('公钥必须是非空 base64 字符串');
  }
  let raw;
  try {
    raw = Buffer.from(base64Key, 'base64');
  } catch {
    throw new Error('公钥 base64 解码失败');
  }
  if (raw.length !== 32) throw new Error(`Ed25519 公钥必须是 32 字节 raw key，实际 ${raw.length} 字节`);
  try {
    // Node 的 createPublicKey 不接受 format:'raw'，按 RFC 8410 包装成 SPKI DER：
    // 固定 12 字节前缀 302a300506032b6570032100 + 32 字节 key
    const der = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
    return createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch (e) {
    throw new Error(`公钥解析失败：${e.message}`);
  }
}

/**
 * 验证 Manifest 签名。
 * @param {object} manifest  完整 Manifest（含 signature 块）
 * @param {string} publicKeyBase64 可信公钥（base64 raw 32B）
 * @returns {{ok:boolean, reason:string}}
 *   reasons: ok | schema_invalid | missing_signature | bad_format | bad_key | verify_failed
 */
export function verifyManifestSignature(manifest, publicKeyBase64) {
  if (!manifest || typeof manifest !== 'object') return { ok: false, reason: 'bad_format' };
  const sig = manifest.signature;
  if (!sig || typeof sig !== 'object') return { ok: false, reason: 'missing_signature' };
  if (sig.algorithm !== 'Ed25519') return { ok: false, reason: 'bad_format' };
  if (typeof sig.value !== 'string' || sig.value === '' || typeof sig.keyId !== 'string' || sig.keyId === '') {
    return { ok: false, reason: 'bad_format' };
  }

  // P0-2：验签前先过结构校验，拒绝未知字段/非法类型进入规范化与验签流程
  //（signature 块本身允许 PENDING 占位，故只校验除 signature 外的结构由
  //  validateManifest 全量校验；signature 块字段同样受 schema 规则约束）。
  const schema = validateManifest(manifest);
  if (!schema.ok) return { ok: false, reason: 'schema_invalid' };

  let key;
  try {
    key = parseEd25519PublicKey(publicKeyBase64);
  } catch {
    return { ok: false, reason: 'bad_key' };
  }

  let sigBytes;
  try {
    sigBytes = Buffer.from(sig.value, 'base64');
  } catch {
    return { ok: false, reason: 'bad_format' };
  }
  if (sigBytes.length !== 64) return { ok: false, reason: 'bad_format' };

  let data;
  try {
    data = canonicalManifestBytes(manifest);
  } catch {
    return { ok: false, reason: 'bad_format' };
  }

  let valid = false;
  try {
    valid = cryptoVerify(null, data, key, sigBytes);
  } catch {
    return { ok: false, reason: 'verify_failed' };
  }
  return valid ? { ok: true, reason: 'ok' } : { ok: false, reason: 'verify_failed' };
}

// —— 仅供测试与离线工具的签名辅助（生产签发流程不在本模块职责内）——
/** 用私钥（base64 raw 32B 或 KeyObject）对 Manifest 签名，回填 signature.value。 */
export function signManifest(manifest, privateKey, keyId) {
  const { signature, ...rest } = manifest;
  void signature;
  const data = Buffer.from(canonicalize(rest), 'utf8');
  const key = typeof privateKey === 'string'
    ? createPrivateKey({ key: Buffer.from(privateKey, 'base64'), format: 'raw', type: 'ed25519' })
    : privateKey;
  const sigBytes = cryptoSign(null, data, key);
  manifest.signature = { algorithm: 'Ed25519', keyId, value: sigBytes.toString('base64') };
  return manifest;
}
