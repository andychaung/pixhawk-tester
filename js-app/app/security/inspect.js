'use strict';

// ============================================================================
// V2.0.2 · 独立离线检查 API（任务书第九节 + 第二轮 P0-1 状态语义修复）
//
// 边界（不可违反）：
//   - 只做离线检查，不 import 任何烧录模块、不调用 main IPC、不触碰硬件；
//   - not_checked / not_configured / pending 一律不得解释为 passed；
//   - scope 恒为 offline_only，productionAuthorized 恒为 false——
//     V2.0.2 离线检查永远不产生生产放行结论。
//
// 状态语义（第二轮 4.1 四态区分）：
//   integrity_verified    文件完整性及签名验证通过（不代表硬件兼容、不代表可放行）
//   integrity_failed      任一安全关键检查失败
//   incomplete            存在未执行/未配置/待确认的检查
//   （compatibility_verified / production_authorized 为 V2.0.3+ 能力，本 API 永不产出）
// ============================================================================

import { statSync } from 'node:fs';
import { validateManifest, hasPending } from './manifest-schema.js';
import { verifyFileSha256 } from './hash.js';
import { verifyManifestSignature } from './signature.js';
import { findKey } from './trusted-keys.js';

/**
 * 离线检查一个固件 + Manifest。
 * @param {object} args
 *   firmwarePath 固件文件路径（**由调用者提供的本地路径**，不来自 Manifest.fileName，
 *                调用方必须自行保证路径可信；fileName 仅作展示与资产标识）
 *   manifest     Manifest 对象
 *   trustedKeys  可信公钥配置对象（{version, keys}）
 * @returns {Promise<{
 *   ok:boolean,                     // = integrity_verified，绝不等于生产放行
 *   status:'integrity_verified'|'integrity_failed'|'incomplete',
 *   scope:'offline_only',
 *   productionAuthorized:false,     // V2.0.2 恒为 false，API 不具备该能力
 *   checks:object, errors:string[], warnings:string[]}>}
 *
 * checks 取值域：
 *   manifestSchema: passed | failed
 *   fileSize:       passed | failed | not_checked
 *   fileHash:       passed | failed | not_checked
 *   signature:      passed | failed | not_checked | not_configured
 *   trustedKey:     passed | failed | not_configured
 *   keyValidity:    passed | failed | not_checked | not_configured
 *   compatibility:  declared | pending     （离线无设备观测，永不 verified）
 *   revision:       恒 not_checked         （V2.0.2 无 Revision 观测）
 *   deviceIdentity: 恒 not_checked         （离线不接触设备）
 */
export async function inspectFirmware({ firmwarePath = null, manifest = null, trustedKeys = null } = {}) {
  const checks = {
    manifestSchema: 'failed',
    fileSize: 'not_checked',
    fileHash: 'not_checked',
    signature: 'not_checked',
    trustedKey: 'not_configured',
    keyValidity: 'not_configured',
    compatibility: 'pending',
    revision: 'not_checked',
    deviceIdentity: 'not_checked',
  };
  const errors = [];
  const warnings = [];

  // 1) 输入与 Schema（前置失败则不执行依赖步骤）
  const schema = validateManifest(manifest);
  if (schema.ok) {
    checks.manifestSchema = 'passed';
  } else {
    checks.manifestSchema = 'failed';
    schema.errors.forEach((e) => errors.push(`schema ${e.path} [${e.code}] ${e.message}`));
  }

  // 2) 文件大小一致性 + 3) 哈希（schema 通过且提供了路径才读文件）
  if (checks.manifestSchema === 'passed' && firmwarePath) {
    try {
      const st = statSync(firmwarePath);
      checks.fileSize = st.size === manifest.firmware.size ? 'passed' : 'failed';
      if (checks.fileSize === 'failed') {
        errors.push(`fileSize: 实际 ${st.size} B 与 Manifest 声明 ${manifest.firmware.size} B 不一致`);
      }
    } catch (e) {
      checks.fileSize = 'failed';
      errors.push(`fileSize: 无法读取文件（${e.code || 'stat_failed'}）`);
    }
    const r = await verifyFileSha256(firmwarePath, manifest.firmware.sha256);
    if (r.reason === 'ok') checks.fileHash = 'passed';
    else if (r.reason === 'expected_invalid') {
      checks.fileHash = 'failed';
      errors.push('fileHash: manifest 中 sha256 格式非法');
    } else {
      checks.fileHash = 'failed';
      errors.push(`fileHash: ${r.reason}`);
    }
  } else if (checks.manifestSchema === 'passed') {
    warnings.push('fileSize/fileHash: 未提供固件文件路径，未计算');
  } else {
    warnings.push('fileSize/fileHash: schema 未通过，未计算');
  }

  // 4) 可信公钥配置 + 5) 密钥有效期状态 + 6) 签名
  if (!trustedKeys || !Array.isArray(trustedKeys.keys) || trustedKeys.keys.length === 0) {
    checks.trustedKey = 'not_configured';
    checks.signature = 'not_configured';
    checks.keyValidity = 'not_configured';
    warnings.push('trustedKey: 未配置可信公钥（空列表不等于可信）');
  } else {
    const keyId = manifest?.signature?.keyId;
    const found = findKey(trustedKeys, keyId ?? '');
    if (found.status === 'ok') {
      checks.trustedKey = 'passed';
      // 有效期状态必须如实呈现：默认不判窗 → not_checked，绝不伪装成已验证
      checks.keyValidity = found.windowChecked ? 'passed' : 'not_checked';
      if (!found.windowChecked) {
        warnings.push('keyValidity: 密钥有效期（notBefore/notAfter）本轮未检查，不代表密钥当前有效');
      }
      if (checks.manifestSchema === 'passed') {
        const sig = verifyManifestSignature(manifest, found.publicKey);
        checks.signature = sig.ok ? 'passed' : 'failed';
        if (!sig.ok) errors.push(`signature: 验证失败（${sig.reason}）`);
      }
    } else if (found.status === 'not_configured') {
      checks.trustedKey = 'not_configured';
      checks.signature = 'not_configured';
      checks.keyValidity = 'not_configured';
      warnings.push('trustedKey: 未配置可信公钥');
    } else {
      // unknown_keyId / revoked / expired 均为信任失败
      checks.trustedKey = 'failed';
      checks.keyValidity = found.status === 'expired' ? 'failed' : 'not_checked';
      checks.signature = 'not_checked';
      errors.push(`trustedKey: keyId=${keyId ?? '(缺失)'} → ${found.status}`);
    }
  }

  // 7) 兼容性声明完整性（离线只看"声明是否齐全"，无设备观测，永不 verified）
  if (checks.manifestSchema === 'passed') {
    const c = manifest.compatibility;
    const empty = !c.profileIds.length || !c.boardIds.length;
    checks.compatibility = (hasPending(manifest) || empty) ? 'pending' : 'declared';
    if (checks.compatibility === 'pending') {
      warnings.push('compatibility: 存在 PENDING 或空数组声明，兼容关系未确认');
    }
  }

  // 8) 状态聚合：任何关键失败 → integrity_failed；任何未执行 → incomplete；
  //    全部关键 passed → integrity_verified（仍只是离线结论）。
  const critical = [checks.manifestSchema, checks.fileSize, checks.fileHash, checks.signature, checks.trustedKey];
  let status;
  if (critical.includes('failed')) status = 'integrity_failed';
  else if (
    checks.manifestSchema === 'passed'
    && checks.fileSize === 'passed'
    && checks.fileHash === 'passed'
    && checks.signature === 'passed'
    && checks.trustedKey === 'passed'
  ) status = 'integrity_verified';
  else status = 'incomplete';

  // 无论何种状态，都显式声明离线边界——防止调用方误读为生产放行。
  warnings.push('实际设备兼容性尚未验证（compatibility=declared 仅表示 Manifest 声明）');
  warnings.push('当前结果不能作为生产烧录放行依据（scope=offline_only）');

  return {
    ok: status === 'integrity_verified',
    status,
    scope: 'offline_only',
    productionAuthorized: false,   // V2.0.2 不具备生产授权能力，恒为 false
    checks,
    errors,
    warnings,
  };
}
