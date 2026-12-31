'use strict';

// Single-writer desktop generation lifecycle for AGY Bot.
const crypto = require('node:crypto');

function createDesktopRequestTracker() {
  let active = null;

  function begin({ sessionId, requestId, externalSignal = null, windowKey = 'default' } = {}) {
    if (active) throw new Error('当前有生成中的回复，请等待完成或先停止。');
    if (requestId !== undefined && requestId !== null && (typeof requestId !== 'string' || !requestId.trim())) {
      throw new Error('无效的请求标识。');
    }
    const id = requestId || `req-${crypto.randomUUID().slice(0, 8)}`;
    const controller = new AbortController();
    const entry = {
      controller,
      requestId: id,
      sessionId,
      windowKey: String(windowKey || 'default'),
      status: 'connecting',
      partial: '',
      liveStep: null,
      startedAt: new Date().toISOString(),
    };
    const onAbort = () => {
      try { controller.abort(); } catch { /* ignore */ }
    };
    if (externalSignal) {
      if (externalSignal.aborted) onAbort();
      else externalSignal.addEventListener?.('abort', onAbort, { once: true });
    }
    entry.detach = () => externalSignal?.removeEventListener?.('abort', onAbort);
    active = entry;
    return entry;
  }

  function isCurrent(entry) {
    return Boolean(active && active === entry);
  }

  function update(entry, patch = {}) {
    if (!isCurrent(entry)) return false;
    for (const key of ['status', 'partial', 'liveStep']) {
      if (Object.hasOwn(patch, key)) entry[key] = patch[key];
    }
    return true;
  }

  function finish(entry) {
    if (!isCurrent(entry)) return false;
    try { entry.detach?.(); } finally { active = null; }
    return true;
  }

  function abort(target = undefined, windowKey = undefined) {
    const current = active;
    if (!current) return { aborted: false };
    if (windowKey !== undefined && current.windowKey !== String(windowKey || 'default')) {
      return { aborted: false };
    }
    if (target !== undefined) {
      if (!target || typeof target !== 'object'
        || typeof target.requestId !== 'string' || !target.requestId
        || typeof target.sessionId !== 'string' || !target.sessionId) {
        return { aborted: false };
      }
      if (target.requestId !== current.requestId || target.sessionId !== current.sessionId) {
        return { aborted: false };
      }
    }
    current.status = 'stopping';
    try { current.controller.abort(); } catch { /* ignore */ }
    return { aborted: true, requestId: current.requestId, sessionId: current.sessionId };
  }

  function snapshot() {
    if (!active) return null;
    return {
      source: 'bot',
      channel: 'desktop',
      requestId: active.requestId,
      sessionId: active.sessionId,
      windowKey: active.windowKey,
      status: active.status,
      partial: active.partial,
      liveStep: active.liveStep ? { ...active.liveStep } : null,
      startedAt: active.startedAt,
    };
  }

  return {
    begin,
    isCurrent,
    update,
    finish,
    abort,
    snapshot,
    isBusy: () => Boolean(active),
  };
}

module.exports = { createDesktopRequestTracker };
