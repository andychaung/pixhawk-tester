'use strict';

/**
 * 多实例传感器判定框架（R16）。
 *
 * 一块板上同类型器件常常有多颗（V6X：3 颗 IMU、2 颗气压计）。
 * 判断"每颗是否都正常"靠三条互相独立的规则：
 *
 *   1. **逐实例独立取证**：每颗器件用自己的数据流和自己的统计量下结论，
 *      绝不跨实例取平均——平均会把一颗坏器件洗成正常器件。
 *   2. **实例自证才判这颗坏**：读数非有限 / 打端点 / 整路恒定 / 固件自报该路不健康，
 *      只判这一颗，其余实例的结论不受牵连。
 *   3. **同板互证区分差模与共模**：
 *      - 差模（只有这一颗离群，同板其余实例正常）→ 指向这一颗器件；
 *      - 共模（多颗同向偏离）→ 指向板级 / 环境 / 摆放 / 未标定，不是器件问题，不判坏。
 *
 * 互证只在"同质可比量"上做：加速度 |a| 偏离 1 g、陀螺读数量级、气压读数可以跨实例比；
 * 磁力计 |m| 逐颗硬磁偏置不同、不可跨实例比，只能比"数据是否有效"。
 */

export const PEER_MODE = {
  SINGLE: 'single',          // 只有这一路，无从比对
  OUTLIER: 'outlier',        // 差模：只有本路离群，其余实例正常 → 指向本器件
  COMMON: 'common',          // 共模：多路同向偏离 → 板级/环境/摆放，不判器件
  MIXED: 'mixed',            // 部分实例偏离
  CONSISTENT: 'consistent',  // 本路正常，同板其余也正常
  PEERS_BAD: 'peers_bad',    // 本路正常，但同板其它实例有问题
};

/**
 * 差模 / 共模归因。
 * @param {{ok:boolean}} self   本实例在同类可比口径下是否正常
 * @param {Array<{ok:boolean}>} peers 同板其它实例
 */
export function peerRelation(self, peers) {
  const list = (peers || []).filter((p) => p && typeof p.ok === 'boolean');
  if (!list.length) return { mode: PEER_MODE.SINGLE, peerBad: 0, peerCount: 0 };
  const peerBad = list.filter((p) => !p.ok).length;
  const peerCount = list.length;
  let mode;
  if (!self.ok) {
    if (peerBad === 0) mode = PEER_MODE.OUTLIER;
    else if (peerBad === peerCount) mode = PEER_MODE.COMMON;
    else mode = PEER_MODE.MIXED;
  } else {
    mode = peerBad ? PEER_MODE.PEERS_BAD : PEER_MODE.CONSISTENT;
  }
  return { mode, peerBad, peerCount };
}

/** 归因结论的一句话说明（写进检测项明细与报告矩阵）。 */
export function relationNote(mode, { kindLabel = '同类器件', selfLabel = '本路', peerLabels = [] } = {}) {
  const others = peerLabels.length ? peerLabels.join('、') : '同板其它实例';
  switch (mode) {
    case PEER_MODE.OUTLIER:
      return `差模：${others} 正常，只有${selfLabel}离群 → 指向本器件`;
    case PEER_MODE.COMMON:
      return `共模：${others} 同向偏离 → 指向板级/环境/摆放，不判器件`;
    case PEER_MODE.MIXED:
      return `部分实例偏离 → 指向本器件，请复测确认`;
    case PEER_MODE.PEERS_BAD:
      return `${others} 异常，本路正常`;
    case PEER_MODE.CONSISTENT:
      return '同板各实例一致';
    default:
      return `${kindLabel}仅一路，无同板对照`;
  }
}

/**
 * 逐实例互证归因：给一组同类实例的判定结果算出各自的差模/共模结论。
 *
 * @param {Array<{id:number|string,label?:string,ok:boolean,tol?:boolean}>} rows
 *        ok  = 该实例在可比口径上是否正常（false = 偏离）
 *        tol = 该实例的偏离是否属于"超容差但无器件自证"（true 时共模可降级为不判器件）
 * @param {{kindLabel?:string, selfLabel?:string}} opts
 * @returns {Array<{id,label,ok,tol,mode,peerBad,peerCount,note,peerLabels}>}
 */
export function peerAttribution(rows, { kindLabel = '同类器件', selfLabel = '本路' } = {}) {
  const list = (rows || []).filter((r) => r && typeof r.ok === 'boolean');
  return list.map((r) => {
    const peers = list.filter((p) => p.id !== r.id);
    const rel = peerRelation({ ok: r.ok }, peers.map((p) => ({ ok: p.ok })));
    const badPeers = peers.filter((p) => !p.ok);
    const peerLabels = badPeers.map((p) => p.label || `#${p.id}`);
    return {
      ...r,
      mode: rel.mode,
      peerBad: rel.peerBad,
      peerCount: rel.peerCount,
      peerLabels,
      note: relationNote(rel.mode, {
        kindLabel,
        selfLabel: r.label || selfLabel,
        peerLabels: badPeers.length ? peerLabels : [],
      }),
    };
  });
}

/**
 * 生成"传感器实例矩阵"的文本：每类器件列出每一路的结论与互证归因。
 * @param {Array<{kind:string, rows:Array<{instance:string,status:string,metric?:string,note?:string}>}>} matrix
 */
export function matrixText(matrix) {
  const out = [];
  for (const g of matrix || []) {
    if (!g.rows || !g.rows.length) continue;
    out.push(`${g.kind}（${g.rows.length} 路）`);
    for (const r of g.rows) {
      const metric = r.metric ? `（${r.metric}）` : '';
      const note = r.note ? ` ${r.note}` : '';
      out.push(`    ${r.instance}：${r.status}${metric}${note}`);
    }
  }
  return out.join('\n');
}
