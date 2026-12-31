'use strict';

// Health checks, heartbeat, dual-clock age tracking, and exponential cooldown for Responses WebSockets.
// Pure Node module: no Electron or CLI imports.
const { performance } = require('node:perf_hooks');

const HEARTBEAT_INTERVAL_MS = 30_000;
const PONG_TIMEOUT_MS = 10_000;
const PROBE_IDLE_MS = 30_000;
const CLOCK_SKEW_MS = 60_000;
const COOLDOWN_BASE_MS = 30_000;
const COOLDOWN_MAX_MS = 5 * 60_000;
const UNSUPPORTED_MS = 60 * 60_000;
const MAX_COOLDOWN_SCOPES = 64;

function socketAge(entry, { now = Date.now, monoNow = () => performance.now() } = {}) {
  if (!entry || entry.openedAt === undefined) return null;
  const wallAge = Math.max(0, now() - entry.openedAt);
  const monoAge = entry.openedMonoAt !== undefined
    ? Math.max(0, Math.round(monoNow() - entry.openedMonoAt))
    : wallAge;
  return {
    wallAge,
    monoAge,
    effectiveAge: Math.max(wallAge, monoAge),
    skewed: Math.abs(wallAge - monoAge) > CLOCK_SKEW_MS,
  };
}

function detachListener(emitter, event, fn) {
  if (!emitter) return;
  if (typeof emitter.off === 'function') emitter.off(event, fn);
  else if (typeof emitter.removeListener === 'function') emitter.removeListener(event, fn);
}

async function probeWsSocket(ws, timeoutMs = PONG_TIMEOUT_MS, signal) {
  if (signal?.aborted || !ws || ws.readyState !== 1) return false;
  if (typeof ws.ping !== 'function' || typeof ws.once !== 'function') return true;
  return new Promise(resolve => {
    let settled = false;
    let timer;
    const finish = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onFail);
      detachListener(ws, 'pong', onPong);
      detachListener(ws, 'close', onFail);
      detachListener(ws, 'error', onFail);
      resolve(ok);
    };
    const onPong = () => finish(true);
    const onFail = () => finish(false);
    timer = setTimeout(onFail, timeoutMs);
    ws.once('pong', onPong);
    ws.once('close', onFail);
    ws.once('error', onFail);
    signal?.addEventListener('abort', onFail, { once: true });
    if (signal?.aborted) {
      onFail();
      return;
    }
    try {
      ws.ping();
    } catch {
      onFail();
    }
  });
}

function startWsHeartbeat(ws, {
  intervalMs = HEARTBEAT_INTERVAL_MS,
  pongTimeoutMs = PONG_TIMEOUT_MS,
  onUnhealthy,
  onPong,
} = {}) {
  if (!ws || typeof ws.ping !== 'function' || typeof ws.on !== 'function' || !(intervalMs > 0)) {
    return () => {};
  }
  let intervalTimer = null;
  let pongTimer = null;
  let stopped = false;

  const clearTimers = () => {
    if (intervalTimer) { clearTimeout(intervalTimer); intervalTimer = null; }
    if (pongTimer) { clearTimeout(pongTimer); pongTimer = null; }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimers();
    detachListener(ws, 'pong', handlePong);
    detachListener(ws, 'close', stop);
  };
  const handlePong = () => {
    if (pongTimer) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
    onPong?.();
  };
  const scheduleNext = () => {
    if (stopped) return;
    const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(intervalMs * 0.1)));
    intervalTimer = setTimeout(sendPing, intervalMs + jitter);
    intervalTimer.unref?.();
  };
  const sendPing = () => {
    intervalTimer = null;
    if (stopped || ws.readyState !== 1) {
      stop();
      return;
    }
    if (!pongTimer) {
      pongTimer = setTimeout(() => {
        pongTimer = null;
        if (stopped) return;
        stop();
        onUnhealthy?.();
      }, pongTimeoutMs);
      pongTimer.unref?.();
      try {
        ws.ping();
      } catch {
        stop();
        onUnhealthy?.();
        return;
      }
    }
    scheduleNext();
  };
  ws.on('pong', handlePong);
  ws.once?.('close', stop);
  scheduleNext();
  return stop;
}

function createWsCooldown({ baseMs = COOLDOWN_BASE_MS, maxMs = COOLDOWN_MAX_MS, now = Date.now } = {}) {
  const scopes = new Map();

  function touch(scope, state) {
    scopes.delete(scope);
    scopes.set(scope, state);
    if (scopes.size > MAX_COOLDOWN_SCOPES) {
      scopes.delete(scopes.keys().next().value);
    }
  }

  return {
    tryEnter(scope) {
      if (!scope) return { allowed: true, probing: false };
      const state = scopes.get(scope);
      if (!state) return { allowed: true, probing: false };
      if (state.probing || now() < state.cooldownUntil) {
        return { allowed: false, probing: false };
      }
      state.probing = true;
      touch(scope, state);
      return { allowed: true, probing: true };
    },
    recordSuccess(scope) {
      if (scope) scopes.delete(scope);
    },
    recordUnsupported(scope) {
      if (scope) touch(scope, { failures: 0, cooldownUntil: now() + UNSUPPORTED_MS, probing: false });
    },
    recordFailure(scope) {
      if (!scope) return;
      const prev = scopes.get(scope);
      // Concurrent failures from the same outage must not shorten a capability cooldown.
      if (prev && !prev.probing && now() < prev.cooldownUntil) return;
      const failures = (prev?.failures ?? 0) + 1;
      const delay = Math.min(maxMs, baseMs * 2 ** (failures - 1));
      touch(scope, { failures, cooldownUntil: now() + delay, probing: false });
    },
    releaseProbe(scope) {
      const state = scope ? scopes.get(scope) : undefined;
      if (state) state.probing = false;
    },
    resetAll() {
      scopes.clear();
    },
  };
}

module.exports = {
  HEARTBEAT_INTERVAL_MS, PONG_TIMEOUT_MS, PROBE_IDLE_MS, CLOCK_SKEW_MS,
  COOLDOWN_BASE_MS, COOLDOWN_MAX_MS,
  socketAge, probeWsSocket, startWsHeartbeat, createWsCooldown,
};
