'use strict';

// State, connection pool, incremental continuation, and WS frame stream helpers for Responses WebSocket mode.
// Pure Node module: no Electron or CLI imports.
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { idleTimeoutMinutes } = require('./provider-transport.cjs');
const { normalizeBaseUrl, clientHeaders } = require('./provider-wire.cjs');
const { orderedJsonValue } = require('./canonical-json.cjs');
const { SIWC_RESOURCE_URL } = require('./siwc.cjs');

const MAX_SOCKETS = 16;
const IDLE_MS = 5 * 60_000;
const MAX_AGE_MS = 50 * 60_000;

function idleTimeoutError(timeoutMs) {
  const minutes = idleTimeoutMinutes(timeoutMs);
  const message = minutes !== null
    ? `模型服务已连续 ${minutes} 分钟未返回有效数据，已停止等待。`
    : '模型服务未返回有效数据，已停止等待。';
  return Object.assign(new Error(message), { code: 'MODEL_STREAM_IDLE_TIMEOUT' });
}

function wsUrlFor(connection) {
  const base = connection?.authType === 'siwc' ? SIWC_RESOURCE_URL : normalizeBaseUrl(connection?.baseUrl);
  const url = new URL(base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = url.pathname.replace(/\/+$/, '') + '/responses';
  url.search = '';
  url.hash = '';
  return url.toString();
}

function wsHeadersFor(connection, session) {
  const headers = clientHeaders(connection, session);
  if (connection?.apiKey) headers.authorization = `Bearer ${connection.apiKey}`;
  return headers;
}

function poolKeyFor(connection, wsUrl, session) {
  return createHash('sha256').update(JSON.stringify([
    wsUrl, connection?.authType || 'api', connection?.siwcAccountId || '',
    connection?.apiKey || '', connection?.model || '', session || '',
  ])).digest('hex');
}

function wsFieldsFromPayload(payload) {
  const { stream, ...fields } = payload;
  return fields;
}

function configDigestFor(wsFields) {
  const { input, ...config } = wsFields;
  return createHash('sha256').update(JSON.stringify(orderedJsonValue(config))).digest('hex');
}

function isAllowedDeltaItem(item) {
  if (!item || typeof item !== 'object') return false;
  return item.type === 'function_call_output' || item.role === 'user' || item.role === 'developer';
}

function assistantText(item) {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.content === 'string') return item.content;
  if (!Array.isArray(item.content)) return null;
  let text = '';
  for (const part of item.content) {
    if (!part || typeof part !== 'object') return null;
    if ((part.type === 'text' || part.type === 'output_text' || part.type === 'input_text') && typeof part.text === 'string') {
      text += part.text;
    } else return null;
  }
  return text;
}

function outputTextOf(outputItems) {
  let text = '';
  for (const item of outputItems || []) {
    if (item?.type !== 'message') continue;
    for (const part of item.content || []) {
      if (part?.type === 'output_text' && typeof part.text === 'string') text += part.text;
      else if (part?.type === 'refusal' && typeof part.refusal === 'string') text += part.refusal;
    }
  }
  return text;
}

function computeIncrementalInput(prevChain, wsFields, digest) {
  if (!prevChain?.responseId || prevChain.configDigest !== digest) return null;
  const fullInput = wsFields.input;
  const prevInput = prevChain.fullInput;
  const outputItems = prevChain.outputItems;
  if (!Array.isArray(fullInput) || !Array.isArray(prevInput) || !Array.isArray(outputItems)) return null;
  if (fullInput.length <= prevInput.length) return null;
  for (let i = 0; i < prevInput.length; i++) {
    if (!isDeepStrictEqual(fullInput[i], prevInput[i])) return null;
  }
  const offset = prevInput.length;
  if (outputItems.length > 0 && fullInput.length >= offset + outputItems.length) {
    let matched = true;
    for (let i = 0; i < outputItems.length; i++) {
      if (!isDeepStrictEqual(fullInput[offset + i], outputItems[i])) { matched = false; break; }
    }
    if (matched) {
      const delta = fullInput.slice(offset + outputItems.length);
      if (delta.length > 0 && delta.every(isAllowedDeltaItem)) {
        return { previous_response_id: prevChain.responseId, input: delta };
      }
    }
  }
  if (!outputItems.some(item => item?.type === 'function_call')) {
    const nextItem = fullInput[offset];
    if (nextItem?.role === 'assistant') {
      const actual = assistantText(nextItem);
      if (actual !== null && actual === outputTextOf(outputItems)) {
        const delta = fullInput.slice(offset + 1);
        if (delta.length > 0 && delta.every(isAllowedDeltaItem)) {
          return { previous_response_id: prevChain.responseId, input: delta };
        }
      }
    }
  }
  return null;
}

function createResponsesWsPool({ maxSockets = MAX_SOCKETS, idleMs = IDLE_MS, maxAgeMs = MAX_AGE_MS, now = Date.now } = {}) {
  const entries = new Map();
  let generation = 0;

  function clearIdle(entry) {
    if (!entry.idleTimer) return;
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }

  function closeEntry(entry, force = false) {
    clearIdle(entry);
    try {
      if (force || entry.ws.readyState !== 1) entry.ws.terminate?.();
      else entry.ws.close?.(1000);
    } catch { /* ignore */ }
  }

  function enforceMax() {
    for (const [key, entry] of entries) {
      if (entries.size <= maxSockets) break;
      if (entry.busy) continue;
      entries.delete(key);
      closeEntry(entry);
    }
  }

  function reuse(entry) {
    clearIdle(entry);
    entry.ws.socket?.ref();
    entry.busy = true;
    entries.delete(entry.key);
    entries.set(entry.key, entry);
    return entry;
  }

  async function acquire(key, openFn) {
    const openingGeneration = generation;
    const existing = entries.get(key);
    if (existing) {
      if (!existing.busy && existing.ws.readyState === 1 && now() - existing.openedAt < maxAgeMs) {
        return reuse(existing);
      }
      if (existing.busy) {
        const ws = await openFn();
        return { key, ws, responseHeaders: ws.responseHeaders || new Headers(), headersReported: false, openedAt: now(), busy: true, idleTimer: null, chain: null, ephemeral: true };
      }
      entries.delete(key);
      closeEntry(existing, true);
    }
    const ws = await openFn();
    const entry = { key, ws, responseHeaders: ws.responseHeaders || new Headers(), headersReported: false, openedAt: now(), busy: true, idleTimer: null, chain: null, ephemeral: false };
    if (openingGeneration !== generation) {
      entry.ephemeral = true;
      return entry;
    }
    const raced = entries.get(key);
    if (raced && raced.ws.readyState === 1 && now() - raced.openedAt < maxAgeMs) {
      if (!raced.busy) {
        try { ws.close?.(1000); ws.terminate?.(); } catch { /* ignore */ }
        return reuse(raced);
      }
      entry.ephemeral = true;
      return entry;
    }
    if (raced) { entries.delete(key); closeEntry(raced, true); }
    entries.set(key, entry);
    enforceMax();
    return entry;
  }

  function release(entry, { reusable = true, chain = null } = {}) {
    if (!entry) return;
    const ws = entry.ws;
    const canPool = reusable && !entry.ephemeral && ws.readyState === 1 && now() - entry.openedAt < maxAgeMs && entries.get(entry.key) === entry;
    if (!canPool) {
      if (entries.get(entry.key) === entry) entries.delete(entry.key);
      closeEntry(entry, !reusable || ws.readyState !== 1);
      return;
    }
    // An idle connection must not keep a completed CLI invocation alive.
    entry.ws.socket?.unref();
    entry.busy = false;
    entry.chain = chain;
    clearIdle(entry);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (!entry.busy && entries.get(entry.key) === entry) {
        entries.delete(entry.key);
        closeEntry(entry);
      }
    }, idleMs);
    entry.idleTimer.unref?.();
    enforceMax();
  }

  function resetIdle() {
    // In-flight requests finish normally, but release() must retire their old route.
    generation++;
    for (const [key, entry] of entries) {
      entries.delete(key);
      if (!entry.busy) closeEntry(entry);
    }
  }

  return { acquire, release, resetIdle };
}

const defaultPool = createResponsesWsPool();
function resetIdleResponsesWs() {
  defaultPool.resetIdle();
}

function createWsFrameStream(ws, { signal, providerIdle, idleTimeoutMs }) {
  const queue = [];
  let wake = null;
  let failure = null;
  let closed = false;
  let detached = false;
  const notify = () => { const fn = wake; wake = null; fn?.(); };
  const onMessage = (data, isBinary) => {
    if (detached) return;
    if (isBinary) {
      failure ??= Object.assign(new Error('Unexpected binary frame on Responses WebSocket'), { code: 'EPROTO' });
      notify();
      return;
    }
    queue.push(typeof data === 'string' ? data : data.toString('utf8'));
    notify();
  };
  const onClose = () => {
    if (detached) return;
    closed = true;
    failure ??= Object.assign(new Error('WebSocket closed before response completed'), { code: 'ECONNRESET', transientStream: true });
    notify();
  };
  const onError = error => {
    if (detached) return;
    failure ??= error;
    notify();
  };
  const detach = () => {
    if (detached) return;
    detached = true;
    const off = (event, fn) => (ws.off ? ws.off(event, fn) : ws.removeListener?.(event, fn));
    off('message', onMessage);
    off('close', onClose);
    off('error', onError);
    notify();
  };
  ws.on('message', onMessage);
  ws.on('close', onClose);
  ws.on('error', onError);

  return {
    dispose: detach,
    async *[Symbol.asyncIterator]() {
      try {
        for (;;) {
          if (queue.length) {
            yield { format: 'WS', data: queue.shift() };
            continue;
          }
          if (failure) throw failure;
          if (closed || detached || ws.readyState !== 1) {
            throw Object.assign(new Error('WebSocket closed before response completed'), { code: 'ECONNRESET', transientStream: true });
          }
          signal?.throwIfAborted();
          const remaining = providerIdle.remaining();
          if (remaining <= 0) throw idleTimeoutError(providerIdle.timeoutMs ?? idleTimeoutMs);
          await new Promise((resolve, reject) => {
            let timer;
            const finish = error => {
              if (wake === onWake) wake = null;
              clearTimeout(timer);
              signal?.removeEventListener('abort', onAbort);
              if (error) reject(error); else resolve();
            };
            const onWake = () => finish();
            const onAbort = () => finish(signal.reason);
            wake = onWake;
            timer = setTimeout(() => finish(idleTimeoutError(providerIdle.timeoutMs ?? idleTimeoutMs)), remaining);
            timer.unref?.();
            signal?.addEventListener('abort', onAbort, { once: true });
            if (signal?.aborted) onAbort();
          });
        }
      } finally {
        detach();
      }
    },
  };
}

function isPreviousResponseNotFound(error) {
  return error?.code === 'previous_response_not_found'
    || error?.providerParam === 'previous_response_id'
    || /previous_response_not_found|previous_response_id/i.test(error?.message || '');
}

module.exports = {
  MAX_SOCKETS, IDLE_MS, MAX_AGE_MS, defaultPool,
  idleTimeoutError, wsUrlFor, wsHeadersFor, poolKeyFor, wsFieldsFromPayload, configDigestFor,
  computeIncrementalInput, createResponsesWsPool, resetIdleResponsesWs, createWsFrameStream,
  isPreviousResponseNotFound,
};
