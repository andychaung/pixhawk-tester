'use strict';

/**
 * 证据存储（计划 12.4 证据完整性）：
 *   - 原始测量数据与最终判定结论**分开保存**（raw / verdicts 两仓）；
 *   - 原始证据**只写一次**：重新判定只能追加 verdicts，不得覆盖 raw（12.4-2）；
 *   - 每仓可计算 SHA-256 哈希，识别后续修改（12.4-3）；
 *   - 哈希基于规范化 JSON（键排序），同内容必同哈希。
 *
 * 运行环境：Electron 渲染进程与 Node 测试均用 WebCrypto（crypto.subtle），
 * 不依赖 node:crypto。
 */

/** 规范化 JSON：对象键递归排序 → 同内容必同文本（哈希稳定的前提）。 */
export function canonicalJson(value) {
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = walk(v[k]);
      return out;
    }
    if (typeof v === 'number' && !Number.isFinite(v)) return String(v);  // NaN/Infinity 不是合法 JSON
    return v;
  };
  return JSON.stringify(walk(value));
}

/** SHA-256（hex）。crypto.subtle 需要安全上下文；不可用时返回 null 并由调用方标记缺失。 */
export async function sha256Hex(text) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const buf = await subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

function toObj(map) {
  const out = {};
  for (const [k, v] of map) out[k] = v;
  return out;
}

export function createEvidenceStore() {
  const raw = new Map();       // 原始测量：只写一次
  const verdicts = new Map();  // 判定/复测：按 key 追加（重判不碰 raw）

  return {
    /**
     * 写入原始测量证据。同 key 二次写入直接拒绝——
     * 重新判定不得篡改原始测量数据（12.4-2）。
     */
    putRaw(key, payload) {
      if (raw.has(key)) throw new Error(`原始证据不可覆盖：${key}`);
      raw.set(key, deepFreeze(structuredClone(payload)));
      return true;
    },

    /** 追加一条判定/复测记录（不覆盖历史）。 */
    appendVerdict(key, payload) {
      const list = verdicts.get(key) || [];
      list.push(structuredClone(payload));
      verdicts.set(key, list);
    },

    hasRaw: (key) => raw.has(key),
    getRaw: (key) => raw.get(key) ?? null,
    getVerdicts: (key) => verdicts.get(key) ?? [],
    rawCount: () => raw.size,

    /** 分仓快照：raw 与 verdicts 物理分开（12.4-1）。 */
    snapshot() {
      return { raw: toObj(raw), verdicts: toObj(verdicts) };
    },

    /** 两仓各自的 SHA-256（识别后续修改，12.4-3）。 */
    async hashes() {
      const snap = this.snapshot();
      return {
        raw: await sha256Hex(canonicalJson(snap.raw)),
        verdicts: await sha256Hex(canonicalJson(snap.verdicts)),
      };
    },
  };
}
