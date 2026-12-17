'use strict';

/**
 * 检测会话（计划 12.2-1/2）：会话 ID 与起止时间是报告的第一身份。
 * 会话只记录时间与会话级元数据；环境信息（固件/Profile/阈值版本）由
 * report-builder 从 state 汇入，避免两处各记一套产生漂移。
 */

function newId() {
  const c = globalThis.crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `sess-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 开启一次检测会话。meta：端口/波特率等会话级信息（可选）。 */
export function createSession(meta = {}) {
  return {
    sessionId: newId(),
    startedAt: new Date().toISOString(),
    endedAt: null,
    meta: { ...meta },
  };
}

/** 结束会话（幂等：已结束不覆盖首记的结束时间）。 */
export function endSession(session, at = new Date().toISOString()) {
  if (session && !session.endedAt) session.endedAt = at;
  return session;
}

export function isOpen(session) {
  return !session?.endedAt;
}
