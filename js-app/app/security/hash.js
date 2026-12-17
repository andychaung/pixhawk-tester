'use strict';

// ============================================================================
// V2.0.2 · SHA-256 文件完整性（Node 原生 crypto + 文件流，流式处理大文件）
// 禁止：整文件一次性读入、文本编码转换、吞掉 IO 异常。
// ============================================================================

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

const SHA256_RE = /^[0-9a-fA-F]{64}$/;

/** 流式计算文件 SHA-256（小写 hex）。文件不存在/权限/读取中断均 reject。 */
export function calculateFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', (e) => reject(e));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 期望值格式校验：严格 64 位十六进制（大小写均合法，比较时规范化为小写）。 */
export function isSha256Format(value) {
  return typeof value === 'string' && SHA256_RE.test(value);
}

/**
 * 比对实际哈希与期望哈希（大小写不敏感的规范化比较）。
 * @returns {{match:boolean, reason:string}}
 *   expected 格式非法 → match:false, reason:'expected_invalid'
 */
export function compareSha256(actualHex, expectedHex) {
  if (!isSha256Format(expectedHex)) return { match: false, reason: 'expected_invalid' };
  if (!isSha256Format(actualHex)) return { match: false, reason: 'actual_invalid' };
  const match = actualHex.toLowerCase() === expectedHex.toLowerCase();
  return { match, reason: match ? 'ok' : 'mismatch' };
}

/** 一步到位：算文件哈希并与期望比对。 */
export async function verifyFileSha256(filePath, expectedHex) {
  if (!isSha256Format(expectedHex)) {
    return { match: false, reason: 'expected_invalid', actual: null };
  }
  try {
    const actual = await calculateFileSha256(filePath);
    const { match, reason } = compareSha256(actual, expectedHex);
    return { match, reason, actual };
  } catch (e) {
    // 错误信息只带错误码，不透出完整文件路径（9.3 不泄露敏感路径）
    return { match: false, reason: `io_error:${e.code || 'read_failed'}`, actual: null };
  }
}
