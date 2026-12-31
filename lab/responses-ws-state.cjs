'use strict';

// State, connection pool, incremental continuation, and WS frame stream helpers for Responses WebSocket mode.
// Pure Node module: no Electron or CLI imports.
const { createHash } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { isDeepStrictEqual } = require('node:util');
const { idleTimeoutMinutes } = require('./provider-transport.cjs');
const { normalizeBaseUrl, clientHeaders } = require('./provider-wire.cjs');
const { orderedJsonValue } = require('./canonical-json.cjs');
const { SIWC_RESOURCE_URL } = require('./siwc.cjs');
const {
  HEARTBEAT_INTERVAL_MS, PONG_TIMEOUT_MS, PROBE_IDLE_MS,
  socketAge, probeWsSocket, startWsHeartbeat, createWsCooldown,
} = require('./responses-ws-health.cjs');

const MAX_SOCKETS = 32;
const PROTECTED_CONVERSATIONS = 8;
const IDLE_MS = 5 * 60_000;
const MAX_AGE_MS = 50 * 60_000;
const HARD_AGE_MS = 60 * 60_000;
const MAX_QUEUED_BYTES = 16 * 1024 * 1024;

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

function poolGroupFor(connection, wsUrl, session) {
  // Only SIWC rotates short-lived OAuth tokens for the same account; distinct API keys stay isolated.
  if (connection?.authType !== 'siwc') return null;
  return createHash('sha256').update(JSON.stringify([
    wsUrl, 'siwc', connection.siwcAccountId || '', connection.model || '', session || '',
  ])).digest('hex');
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

function isWsOpen(ws) {
  if (!ws || ws.readyState !== 1) return false;
  const sock = ws.socket;
  return !sock || (!sock.destroyed && !sock.readableEnded && sock.writable !== false);
}

function createResponsesWsPool({
  maxSockets = MAX_SOCKETS, idleMs = IDLE_MS, maxAgeMs = MAX_AGE_MS, hardAgeMs = HARD_AGE_MS,
  pingIntervalMs = HEARTBEAT_INTERVAL_MS, pongTimeoutMs = PONG_TIMEOUT_MS, probeIdleMs = PROBE_IDLE_MS,
  now = Date.now, monoNow = () => performance.now(),
} = {}) {
  const entries = new Map();
  let generation = 0;

  function clearIdle(entry) {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.clearIdleClose) {
      entry.clearIdleClose();
      entry.clearIdleClose = null;
    }
  }

  function closeEntry(entry, force = false) {
    clearIdle(entry);
    if (entry.heartbeatStop) {
      entry.heartbeatStop();
      entry.heartbeatStop = null;
    }
    try {
      if (force || entry.ws.readyState !== 1) entry.ws.terminate?.();
      else entry.ws.close?.(1000);
    } catch { /* ignore */ }
  }

  function checkRotation(entry) {
    const age = socketAge(entry, { now, monoNow });
    if (!age) return false;
    if (age.skewed) entry.needsProbe = true;
    if (age.effectiveAge >= hardAgeMs) {
      entry.retireRequested = true;
      entry.retireCause = 'connection-limit';
      return true;
    }
    if (age.effectiveAge >= maxAgeMs) {
      entry.retireRequested = true;
      entry.retireCause ??= 'planned-rotation';
      return true;
    }
    return false;
  }

  function canReuseEntry(entry) {
    if (!entry || entry.busy || entry.retireRequested || !isWsOpen(entry.ws)) return false;
    return !checkRotation(entry);
  }

  function enforceMax() {
    if (entries.size <= maxSockets) return;
    const idle = [...entries.entries()].filter(([, entry]) => !entry.busy);
    const protectedKeys = new Set(
      idle.filter(([, entry]) => entry.sessionKind === 'conversation')
        .slice(-Math.min(PROTECTED_CONVERSATIONS, maxSockets))
        .map(([key]) => key),
    );
    for (const [key, entry] of idle) {
      if (entries.size <= maxSockets) break;
      if (protectedKeys.has(key)) continue;
      entries.delete(key);
      closeEntry(entry);
    }
    for (const [key, entry] of idle) {
      if (entries.size <= maxSockets) break;
      if (!entries.has(key)) continue;
      entries.delete(key);
      closeEntry(entry);
    }
  }

  function retireStaleCredentials(group, key) {
    if (!group) return;
    for (const [entryKey, entry] of entries) {
      if (entry.group !== group || entryKey === key) continue;
      entry.retireRequested = true;
      entry.retireCause = 'credential-rotated';
      if (!entry.busy) {
        entries.delete(entryKey);
        closeEntry(entry);
      }
    }
  }

  function attachHeartbeat(entry, enableHeartbeat) {
    if (!enableHeartbeat || entry.heartbeatStop) return;
    entry.heartbeatStop = startWsHeartbeat(entry.ws, {
      intervalMs: pingIntervalMs,
      pongTimeoutMs,
      onPong: () => { entry.lastPongAt = now(); },
      onUnhealthy: () => {
        entry.retireRequested = true;
        entry.healthFailed = true;
        entry.retireCause = 'health-check-failed';
        if (entries.get(entry.key) === entry) entries.delete(entry.key);
        closeEntry(entry, true);
      },
    });
  }

  function reuse(entry) {
    clearIdle(entry);
    entry.ws.socket?.ref();
    entry.busy = true;
    entry.acquisition = { state: 'reused', cause: 'reused' };
    entries.delete(entry.key);
    entries.set(entry.key, entry);
    return entry;
  }

  function makeEntry(key, ws, { group = null, sessionKind = 'conversation', ephemeral = false, cause = 'cold' } = {}) {
    const openedAt = now();
    return {
      key, group, sessionKind, ws,
      responseHeaders: ws.responseHeaders || new Headers(),
      headersReported: false,
      openedAt, openedMonoAt: monoNow(), usedAt: openedAt, lastPongAt: openedAt,
      busy: true, retireRequested: false, retireCause: null, healthFailed: false, needsProbe: false,
      heartbeatStop: null, idleTimer: null, clearIdleClose: null, chain: null, ephemeral,
      acquisition: { state: 'new', cause },
    };
  }

  async function acquire(key, openFn, options = {}) {
    const {
      group = null, sessionKind = 'conversation', enableHeartbeat = false,
      signal, probeTimeoutMs = pongTimeoutMs,
    } = options;
    const openingGeneration = generation;
    retireStaleCredentials(group, key);
    let newCause = 'cold';
    const existing = entries.get(key);
    if (existing) {
      if (canReuseEntry(existing)) {
        const age = socketAge(existing, { now, monoNow });
        const idleElapsed = Math.max(0, now() - (existing.usedAt ?? existing.openedAt));
        const shouldProbe = enableHeartbeat && (existing.needsProbe || age?.skewed || idleElapsed >= probeIdleMs);
        if (!shouldProbe) return reuse(existing);
        clearIdle(existing);
        existing.busy = true;
        existing.ws.socket?.ref();
        const healthy = await probeWsSocket(existing.ws, probeTimeoutMs, signal);
        if (signal?.aborted) {
          if (healthy && isWsOpen(existing.ws) && !checkRotation(existing) && entries.get(key) === existing) {
            release(existing, { reusable: true, chain: existing.chain });
          } else {
            if (entries.get(key) === existing) entries.delete(key);
            closeEntry(existing, true);
          }
          throw signal.reason;
        }
        if (healthy && isWsOpen(existing.ws) && !checkRotation(existing) && entries.get(key) === existing) {
          existing.needsProbe = false;
          existing.lastPongAt = now();
          return reuse(existing);
        }
        newCause = 'health-check-failed';
        if (entries.get(key) === existing) entries.delete(key);
        closeEntry(existing, true);
      } else if (existing.busy) {
        const ws = await openFn();
        const ephemeral = makeEntry(key, ws, { group, sessionKind, ephemeral: true, cause: 'concurrent' });
        attachHeartbeat(ephemeral, enableHeartbeat);
        return ephemeral;
      } else {
        newCause = existing.retireCause || 'replaced';
        entries.delete(key);
        closeEntry(existing, true);
      }
    }
    const ws = await openFn();
    const entry = makeEntry(key, ws, { group, sessionKind, ephemeral: false, cause: newCause });
    attachHeartbeat(entry, enableHeartbeat);
    if (openingGeneration !== generation) {
      entry.ephemeral = true;
      return entry;
    }
    const raced = entries.get(key);
    if (raced && isWsOpen(raced.ws) && !checkRotation(raced)) {
      if (!raced.busy) {
        closeEntry(entry, true);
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
    const rotating = checkRotation(entry);
    const canPool = reusable && !entry.ephemeral && !entry.retireRequested && !rotating
      && isWsOpen(ws) && entries.get(entry.key) === entry;
    if (!canPool) {
      if (entries.get(entry.key) === entry) entries.delete(entry.key);
      closeEntry(entry, !reusable || !isWsOpen(ws));
      return;
    }
    // An idle connection must not keep a completed CLI invocation alive.
    entry.ws.socket?.unref();
    entry.busy = false;
    entry.usedAt = now();
    entry.chain = chain;
    clearIdle(entry);
    if (typeof ws.on === 'function') {
      const onIdleClose = () => {
        if (!entry.busy && entries.get(entry.key) === entry) {
          entries.delete(entry.key);
          clearIdle(entry);
          entry.heartbeatStop?.();
          entry.heartbeatStop = null;
        }
      };
      ws.on('close', onIdleClose);
      entry.clearIdleClose = () => (ws.off ? ws.off('close', onIdleClose) : ws.removeListener?.('close', onIdleClose));
    }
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
      if (entry.busy) entry.retireRequested = true;
      else closeEntry(entry);
    }
  }

  return { acquire, release, resetIdle, checkRotation };
}

const defaultPool = createResponsesWsPool();
let defaultCooldown = createWsCooldown();
const currentWsCooldown = () => defaultCooldown;
function resetIdleResponsesWs() {
  defaultPool.resetIdle();
  // Late results from the old route must not affect the new route.
  defaultCooldown = createWsCooldown();
}

function createWsFrameStream(ws, { signal, providerIdle, idleTimeoutMs, maxQueuedBytes = MAX_QUEUED_BYTES }) {
  const queue = [];
  let queuedBytes = 0;
  let wake = null;
  let failure = null;
  let closed = false;
  let closeCode;
  let detached = false;
  const notify = () => { const fn = wake; wake = null; fn?.(); };
  const onMessage = (data, isBinary) => {
    if (detached || failure) return;
    if (isBinary) {
      failure ??= Object.assign(new Error('Unexpected binary frame on Responses WebSocket'), { code: 'EPROTO' });
      notify();
      return;
    }
    const text = typeof data === 'string' ? data : data.toString('utf8');
    const bytes = Buffer.byteLength(text);
    queuedBytes += bytes;
    if (queuedBytes > maxQueuedBytes) {
      queue.length = 0;
      queuedBytes = 0;
      failure ??= Object.assign(new Error('Responses WebSocket frame buffer exceeded size limit'), { code: 'EPROTO' });
      notify();
      return;
    }
    queue.push({ text, bytes });
    notify();
  };
  const onClose = code => {
    if (detached) return;
    closed = true;
    if (Number.isInteger(code) && code >= 1000 && code <= 4999) closeCode = code;
    failure ??= Object.assign(new Error('WebSocket closed before response completed'), {
      code: 'ECONNRESET', transientStream: true, ...(closeCode !== undefined && { wsCloseCode: closeCode }),
    });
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
    get closeCode() { return closeCode; },
    async *[Symbol.asyncIterator]() {
      try {
        for (;;) {
          if (queue.length) {
            const next = queue.shift();
            queuedBytes = Math.max(0, queuedBytes - next.bytes);
            yield { format: 'WS', data: next.text };
            continue;
          }
          if (failure) throw failure;
          if (closed || detached || !isWsOpen(ws)) {
            throw Object.assign(new Error('WebSocket closed before response completed'), {
              code: 'ECONNRESET', transientStream: true, ...(closeCode !== undefined && { wsCloseCode: closeCode }),
            });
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

function isConnectionLimitError(error) {
  return error?.code === 'websocket_connection_limit_reached'
    || /websocket_connection_limit_reached/i.test(error?.message || '');
}

module.exports = {
  MAX_SOCKETS, PROTECTED_CONVERSATIONS, IDLE_MS, MAX_AGE_MS, HARD_AGE_MS, MAX_QUEUED_BYTES,
  defaultPool, currentWsCooldown, isWsOpen,
  idleTimeoutError, wsUrlFor, wsHeadersFor, poolGroupFor, poolKeyFor, wsFieldsFromPayload, configDigestFor,
  computeIncrementalInput, createResponsesWsPool, resetIdleResponsesWs, createWsFrameStream,
  isPreviousResponseNotFound, isConnectionLimitError,
};
