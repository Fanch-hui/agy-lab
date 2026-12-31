'use strict';

// Proxy-aware RFC 6455 WebSocket client handshake using proxy-tunnel/proxy-transport.
// Pure Node module: no Electron or CLI imports.
const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const { URL } = require('node:url');
const { openTunnelSocket, isProxyConnectFailure } = require('./proxy-tunnel.cjs');
const { resolveProxyRoutes } = require('./proxy-transport.cjs');
const { ProxyWebSocket } = require('./websocket-frame.cjs');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_ERROR_BODY = 64 * 1024;

function responseHeadersFromRaw(rawHeaders) {
  const headers = new Headers();
  for (let i = 0; i < rawHeaders.length; i += 2) headers.append(rawHeaders[i], rawHeaders[i + 1]);
  return headers;
}

function handshakeError(handshakeSignal, callerSignal) {
  if (callerSignal?.aborted) return callerSignal.reason;
  if (handshakeSignal.reason instanceof Error && handshakeSignal.reason.name === 'TimeoutError') {
    return Object.assign(new Error('WebSocket handshake timed out'), { code: 'ETIMEDOUT' });
  }
  if (handshakeSignal.reason instanceof Error) return handshakeSignal.reason;
  return Object.assign(new Error('WebSocket handshake aborted'), { code: 'ABORT_ERR' });
}

async function upgradeOverRoute({
  route, target, reqHost, httpTarget, port, isSecure, tlsOptions, handshakeSignal, callerSignal,
  timeoutMs, maxMessageBytes, headerObj, expectedAccept,
}) {
  let tunnel;
  if (route.type !== 'direct') {
    try {
      tunnel = await openTunnelSocket(route, target.hostname.replace(/^\[(.*)\]$/, '$1'), port, {
        secure: isSecure, tlsOptions, signal: callerSignal, timeoutMs,
      });
    } catch (error) {
      if (callerSignal?.aborted) throw callerSignal.reason;
      if (handshakeSignal.aborted) throw handshakeError(handshakeSignal, callerSignal);
      throw error;
    }
    if (handshakeSignal.aborted) {
      tunnel.guard.release();
      tunnel.socket.destroy();
      throw handshakeError(handshakeSignal, callerSignal);
    }
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let tunnelGuard = tunnel?.guard;

    function cleanup() {
      handshakeSignal.removeEventListener('abort', onAbort);
    }
    function fail(error) {
      if (settled) return;
      settled = true;
      cleanup();
      try { req?.destroy(); } catch { /* ignore */ }
      if (tunnel?.socket && !tunnel.socket.destroyed) tunnel.socket.destroy();
      tunnelGuard?.release();
      tunnelGuard = null;
      reject(error);
    }
    function onAbort() {
      fail(handshakeError(handshakeSignal, callerSignal));
    }
    handshakeSignal.addEventListener('abort', onAbort, { once: true });

    const reqOptions = {
      host: reqHost,
      port,
      path: httpTarget.pathname + httpTarget.search,
      method: 'GET',
      headers: headerObj,
      agent: false,
    };
    try {
      if (route.type === 'direct') {
        const transport = isSecure ? https : http;
        if (isSecure && tlsOptions?.ca) reqOptions.ca = tlsOptions.ca;
        req = transport.request(reqOptions);
      } else {
        // openTunnelSocket already established origin TLS when isSecure is true.
        // Do not set agent:false here: Node ignores createConnection when agent is false.
        req = http.request({
          host: reqHost,
          port,
          path: httpTarget.pathname + httpTarget.search,
          method: 'GET',
          headers: headerObj,
          createConnection: () => tunnel.socket,
        });
      }
    } catch (error) {
      fail(error);
      return;
    }

    req.on('error', error => fail(error));
    req.on('upgrade', (res, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      const accept = String(res.headers['sec-websocket-accept'] || '').trim();
      if (res.statusCode !== 101 || accept !== expectedAccept) {
        socket.destroy();
        fail(Object.assign(new Error('WebSocket upgrade failed: invalid handshake response'), {
          code: 'EPROTO',
          upgradeRejected: true,
          httpStatus: res.statusCode,
          responseHeaders: responseHeadersFromRaw(res.rawHeaders),
        }));
        return;
      }
      settled = true;
      cleanup();
      socket.pause();
      socket.setNoDelay?.(true);
      const ws = new ProxyWebSocket(socket, {
        maxMessageBytes,
        responseHeaders: responseHeadersFromRaw(res.rawHeaders),
        protocol: res.headers['sec-websocket-protocol'] || '',
      });
      let earlyError = null;
      const onEarlyError = error => { earlyError ??= error; };
      socket.on('error', onEarlyError);
      resolve(ws);
      setImmediate(() => {
        socket.off('error', onEarlyError);
        ws._start(head, earlyError);
        if (tunnelGuard) {
          const guard = tunnelGuard;
          tunnelGuard = null;
          if (!socket.destroyed && socket.listenerCount('error') > 1) guard.release();
        }
      });
    });
    req.on('response', res => {
      if (settled) {
        res.resume();
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        if (size >= MAX_ERROR_BODY) return;
        const part = chunk.subarray(0, MAX_ERROR_BODY - size);
        chunks.push(part);
        size += part.length;
      });
      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const responseBody = Buffer.concat(chunks).toString('utf8');
        const responseHeaders = responseHeadersFromRaw(res.rawHeaders);
        tunnelGuard?.release();
        tunnelGuard = null;
        try { req.destroy(); } catch { /* ignore */ }
        reject(Object.assign(
          new Error(`WebSocket upgrade rejected (HTTP ${res.statusCode})`),
          {
            code: 'ERR_WS_UPGRADE_REJECTED',
            httpStatus: res.statusCode,
            statusCode: res.statusCode,
            responseHeaders,
            responseBody,
            upgradeRejected: true,
          },
        ));
      };
      res.on('end', finish);
      res.on('error', error => fail(error));
      res.on('aborted', () => fail(Object.assign(new Error('WebSocket upgrade response aborted'), { code: 'ECONNRESET' })));
    });
    req.end();
  });
}

async function connectWebSocket(url, {
  headers = {}, signal, timeoutMs = 15_000, maxMessageBytes = 32 * 1024 * 1024, resolveProxy, allowLoopback = false, tlsOptions,
} = {}) {
  const target = new URL(url);
  if (target.protocol !== 'ws:' && target.protocol !== 'wss:') {
    throw new TypeError('WebSocket 仅支持 ws:// 或 wss:// 地址。');
  }
  if (target.username || target.password) {
    throw new Error('WebSocket 地址不能包含账号或密码。');
  }
  const isSecure = target.protocol === 'wss:';
  const port = target.port ? Number(target.port) : (isSecure ? 443 : 80);
  const reqHost = target.hostname.replace(/^\[(.*)\]$/, '$1');
  const httpTarget = new URL(`${isSecure ? 'https:' : 'http:'}//${target.host}${target.pathname}${target.search}`);
  const key = crypto.randomBytes(16).toString('base64');
  const expectedAccept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  const routes = await resolveProxyRoutes(httpTarget, { resolver: resolveProxy, allowLoopback, signal });
  const handshakeSignals = [AbortSignal.timeout(timeoutMs)];
  if (signal) handshakeSignals.push(signal);
  const handshakeSignal = AbortSignal.any(handshakeSignals);
  const connectHeaders = new Headers(headers);
  connectHeaders.set('Host', httpTarget.host);
  connectHeaders.set('Upgrade', 'websocket');
  connectHeaders.set('Connection', 'Upgrade');
  connectHeaders.set('Sec-WebSocket-Key', key);
  connectHeaders.set('Sec-WebSocket-Version', '13');
  const headerObj = Object.fromEntries(connectHeaders);

  let lastError;
  for (let index = 0; index < routes.length; index++) {
    try {
      return await upgradeOverRoute({
        route: routes[index], target, reqHost, httpTarget, port, isSecure, tlsOptions,
        handshakeSignal, callerSignal: signal, timeoutMs, maxMessageBytes, headerObj, expectedAccept,
      });
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw signal.reason;
      if (!isProxyConnectFailure(error) || index === routes.length - 1) throw error;
    }
  }
  throw lastError || new Error('无法确定代理线路。');
}

module.exports = { connectWebSocket, ProxyWebSocket };
