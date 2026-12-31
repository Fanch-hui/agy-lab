'use strict';

// Feishu / Lark Open Platform WebSocket long-connection (pbbp2) client.
// Pure Node module: no Electron or CLI imports.
const zlib = require('node:zlib');
const { URL } = require('node:url');
const { isLoopbackHost } = require('./proxy-config.cjs');
const { connectWebSocket } = require('./proxy-websocket.cjs');
const {
  FRAME_METHOD_CONTROL, FRAME_METHOD_DATA, encodeFrame, decodeFrame, headerMap, createFragmentAssembler,
} = require('./feishu-pbbp2.cjs');

const FEISHU_BASE = 'https://open.feishu.cn';
const ALLOWED_WS_SUFFIXES = ['.feishu.cn', '.larksuite.com', '.larkoffice.com'];
const MAX_BODY_BYTES = 256 * 1024;
const ENDPOINT_TIMEOUT_MS = 15_000;
const DEFAULT_WS_PING_MS = 120_000;
const DEFAULT_WS_RECONNECT_MS = 3_000;
const MAX_WS_RECONNECT_MS = 60_000;

function validateWsUrl(rawUrl, apiBase = FEISHU_BASE) {
  let parsed;
  try { parsed = new URL(String(rawUrl || '')); } catch { throw new Error('无效的飞书长连接地址。'); }
  let base;
  try { base = new URL(apiBase); } catch { throw new Error('无效的飞书 API 基址。'); }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error('飞书长连接地址必须使用 WS 或 WSS。');
  }
  const host = parsed.hostname.toLowerCase();
  if (isLoopbackHost(base.hostname)) {
    if (!isLoopbackHost(host)) throw new Error('飞书长连接地址必须为测试本机地址。');
    return parsed.toString();
  }
  if (parsed.protocol !== 'wss:') throw new Error('飞书长连接必须使用 WSS。');
  if (!ALLOWED_WS_SUFFIXES.some(suffix => host === suffix.slice(1) || host.endsWith(suffix))) {
    throw new Error('飞书长连接域名必须属于飞书或 Lark 官方域名。');
  }
  return parsed.toString();
}

function parseClientConfig(raw) {
  let cfg = raw;
  if (Buffer.isBuffer(cfg)) cfg = cfg.toString('utf8');
  if (typeof cfg === 'string') {
    try { cfg = JSON.parse(cfg); } catch { return {}; }
  }
  if (!cfg || typeof cfg !== 'object') return {};
  const result = {};
  const pingSec = Number(cfg.PingInterval);
  if (Number.isFinite(pingSec) && pingSec > 0) {
    result.pingIntervalMs = Math.min(300_000, Math.max(10_000, Math.round(pingSec * 1000)));
  }
  const reconnectSec = Number(cfg.ReconnectInterval);
  if (Number.isFinite(reconnectSec) && reconnectSec > 0) {
    result.reconnectIntervalMs = Math.min(60_000, Math.max(1_000, Math.round(reconnectSec * 1000)));
  }
  return result;
}

function abortableSleep(ms, signal) {
  return new Promise(resolve => {
    if (!ms || signal?.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', done);
      resolve();
    }
    signal?.addEventListener?.('abort', done, { once: true });
  });
}

function reconnectJitter(ms) {
  return Math.floor(Math.random() * Math.min(500, Math.max(1, Math.round(ms * 0.2))));
}

function createFeishuWsClient({
  appId = '', appSecret = '', apiBase = FEISHU_BASE,
  fetchFn = globalThis.fetch, connectWsFn = connectWebSocket,
  pingTimeoutMs = 15_000, pingIntervalMs = null, reconnectIntervalMs = null,
  onEvent, onStatus, now = () => Date.now(),
} = {}) {
  let lastError = null;
  let ws = null;
  let wsConnected = false;
  let wsController = null;
  let wsLoopPromise = null;
  let wsSeq = 1n;
  let stopped = true;
  let pingTimer = null;
  let pingTimeoutTimer = null;
  let activePingIntervalMs = pingIntervalMs ?? DEFAULT_WS_PING_MS;
  let activeReconnectIntervalMs = reconnectIntervalMs ?? DEFAULT_WS_RECONNECT_MS;

  function applyClientConfig(raw) {
    const parsed = parseClientConfig(raw);
    if (pingIntervalMs == null && parsed.pingIntervalMs) activePingIntervalMs = parsed.pingIntervalMs;
    if (reconnectIntervalMs == null && parsed.reconnectIntervalMs) activeReconnectIntervalMs = parsed.reconnectIntervalMs;
    return parsed;
  }

  async function fetchWsEndpoint(signal) {
    if (!appId || !appSecret) throw new Error('缺少飞书 App ID 或 App Secret。');
    const timeoutSignal = AbortSignal.timeout(ENDPOINT_TIMEOUT_MS);
    const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const response = await fetchFn(`${apiBase}/callback/ws/endpoint`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', locale: 'zh' },
      body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
      signal: reqSignal,
    });
    let data = null;
    try { data = await response.json(); } catch { /* non-json */ }
    if (!response.ok || data?.code !== 0 || typeof data?.data?.URL !== 'string') {
      throw new Error(`获取飞书长连接地址失败：${data?.msg || response.status || 'unknown'}`);
    }
    const url = validateWsUrl(data.data.URL, apiBase);
    applyClientConfig(data.data.ClientConfig);
    const serviceId = Number(new URL(url).searchParams.get('service_id') || 0) || 0;
    return { url, serviceId };
  }

  async function testConnection() {
    if (wsConnected && ws?.readyState === 1) return;
    const { url } = await fetchWsEndpoint();
    if (wsConnected && ws?.readyState === 1) return;
    const probe = await connectWsFn(url, { signal: AbortSignal.timeout(ENDPOINT_TIMEOUT_MS) });
    try {
      if (probe.readyState !== 1) throw new Error('飞书长连接握手失败。');
    } finally {
      probe.terminate();
    }
  }

  function wsSendFrame(currentWs, frame) {
    if (!currentWs || currentWs.readyState !== 1) return;
    try { currentWs.sendBinary(encodeFrame(frame)); } catch { /* ignore */ }
  }

  function clearPingWatchdog() {
    if (!pingTimeoutTimer) return;
    clearTimeout(pingTimeoutTimer);
    pingTimeoutTimer = null;
  }

  function clearWsTimers() {
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    clearPingWatchdog();
  }

  function armPingWatchdog(currentWs) {
    if (pingTimeoutTimer) return;
    pingTimeoutTimer = setTimeout(() => {
      pingTimeoutTimer = null;
      if (ws !== currentWs) return;
      lastError = '飞书长连接心跳超时。';
      try { currentWs.terminate?.(); } catch { /* ignore */ }
    }, pingTimeoutMs);
    pingTimeoutTimer.unref?.();
  }

  function startHeartbeat(currentWs, serviceId) {
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    pingTimer = setInterval(() => {
      if (ws !== currentWs || currentWs.readyState !== 1) return;
      wsSendFrame(currentWs, {
        SeqID: wsSeq++,
        LogID: 0n,
        service: serviceId,
        method: FRAME_METHOD_CONTROL,
        headers: [{ key: 'type', value: 'ping' }],
      });
      armPingWatchdog(currentWs);
    }, activePingIntervalMs);
    pingTimer.unref?.();
  }

  function handleFrame(raw, currentWs, serviceId, assembler) {
    const frame = decodeFrame(raw);
    const headers = headerMap(frame);
    const type = headers.type || '';
    if (frame.method === FRAME_METHOD_CONTROL) {
      if (type === 'ping') {
        wsSendFrame(currentWs, {
          SeqID: frame.SeqID,
          LogID: frame.LogID,
          service: frame.service || serviceId,
          method: FRAME_METHOD_CONTROL,
          LogIDNew: frame.LogIDNew,
          headers: [{ key: 'type', value: 'pong' }],
        });
      } else if (type === 'pong' && frame.payload?.length) {
        const parsed = applyClientConfig(frame.payload);
        if (parsed.pingIntervalMs && ws === currentWs) startHeartbeat(currentWs, serviceId);
      }
      return;
    }
    if (frame.method !== FRAME_METHOD_DATA) return;
    const started = now();
    const messageId = headers.message_id || headers['message-id'] || '';
    const sum = Number(headers.sum || 1);
    const seq = Number(headers.seq || 0);
    const assembled = assembler.push({ messageId, seq, sum, payload: frame.payload, now: started });
    if (!assembled) return;
    let payloadBuf = assembled;
    if (String(frame.payload_encoding || '').toLowerCase() === 'gzip') {
      try { payloadBuf = zlib.gunzipSync(payloadBuf, { maxOutputLength: MAX_BODY_BYTES }); }
      catch {
        lastError = '飞书长连接消息解压失败。';
        return;
      }
    }
    if (payloadBuf.length > MAX_BODY_BYTES) return;
    let body;
    try { body = JSON.parse(payloadBuf.toString('utf8')); } catch { return; }
    const elapsedMs = Math.max(0, Math.round(now() - started));
    const ackHeaders = frame.headers.slice();
    ackHeaders.push({ key: 'biz_rt', value: String(elapsedMs) });
    wsSendFrame(currentWs, {
      SeqID: frame.SeqID,
      LogID: frame.LogID,
      service: frame.service || serviceId,
      method: FRAME_METHOD_DATA,
      headers: ackHeaders,
      payload_type: frame.payload_type,
      payload: Buffer.from(JSON.stringify({ code: 200 }), 'utf8'),
      LogIDNew: frame.LogIDNew,
    });
    onEvent?.(body);
  }

  async function runWsLoop(signal) {
    let backoff = activeReconnectIntervalMs;
    while (!stopped && !signal.aborted) {
      let currentWs = null;
      try {
        const endpoint = await fetchWsEndpoint(signal);
        if (stopped || signal.aborted) break;
        currentWs = await connectWsFn(endpoint.url, { signal });
        if (stopped || signal.aborted) {
          try { currentWs.terminate?.(); } catch { /* ignore */ }
          break;
        }
        ws = currentWs;
        wsConnected = true;
        lastError = null;
        const serviceId = endpoint.serviceId || 0;
        const assembler = createFragmentAssembler();
        onStatus?.({ connected: true, lastError: null });
        const closed = new Promise(resolve => {
          currentWs.once('close', (code, reason) => resolve({ code, reason }));
        });
        currentWs.on('error', error => { lastError = error?.message || '飞书长连接出错。'; });
        currentWs.on('ping', () => { clearPingWatchdog(); });
        currentWs.on('pong', () => { clearPingWatchdog(); });
        currentWs.on('message', (data, isBinary) => {
          if (ws !== currentWs) return;
          clearPingWatchdog();
          if (!isBinary || !Buffer.isBuffer(data)) return;
          try { handleFrame(data, currentWs, serviceId, assembler); }
          catch { /* isolate frame errors */ }
        });
        startHeartbeat(currentWs, serviceId);
        backoff = activeReconnectIntervalMs;
        await closed;
        clearWsTimers();
        if (ws === currentWs) ws = null;
        wsConnected = false;
        if (!stopped && !signal.aborted) {
          if (!lastError) lastError = '飞书长连接已断开。';
          onStatus?.({ connected: false, lastError });
          await abortableSleep(Math.min(backoff + reconnectJitter(backoff), MAX_WS_RECONNECT_MS), signal);
          backoff = Math.min(backoff * 2, MAX_WS_RECONNECT_MS);
        }
      } catch (error) {
        clearWsTimers();
        if (currentWs) { try { currentWs.terminate?.(); } catch { /* ignore */ } }
        if (ws === currentWs) ws = null;
        wsConnected = false;
        if (stopped || signal.aborted) break;
        lastError = error?.message || '飞书长连接失败。';
        onStatus?.({ connected: false, lastError });
        await abortableSleep(Math.min(backoff + reconnectJitter(backoff), MAX_WS_RECONNECT_MS), signal);
        backoff = Math.min(backoff * 2, MAX_WS_RECONNECT_MS);
      }
    }
    clearWsTimers();
    if (ws) {
      try { ws.terminate?.(); } catch { /* ignore */ }
      ws = null;
    }
    wsConnected = false;
  }

  function start() {
    if (wsLoopPromise) return;
    stopped = false;
    wsController = new AbortController();
    wsLoopPromise = runWsLoop(wsController.signal);
  }

  async function stop() {
    stopped = true;
    wsController?.abort();
    clearWsTimers();
    const active = ws;
    ws = null;
    if (active) {
      try { active.terminate?.(); } catch { /* ignore */ }
    }
    try { await wsLoopPromise; } catch { /* stopping */ }
    wsLoopPromise = null;
    wsController = null;
    wsConnected = false;
  }

  return {
    fetchWsEndpoint, testConnection,
    start,
    stop,
    getStatus: () => ({ connected: wsConnected, lastError }),
  };
}

module.exports = { createFeishuWsClient, validateWsUrl, parseClientConfig };
