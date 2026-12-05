'use strict';

const http = require('node:http');
const https = require('node:https');
const { Readable } = require('node:stream');
const { URL } = require('node:url');
const zlib = require('node:zlib');
const { DIRECT, isLoopbackHost, parseProxyUrl, resolveEnvProxy } = require('./proxy-config.cjs');
const { createTunnelAgent } = require('./proxy-tunnel.cjs');

const MAX_AGENTS = 4;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const NO_BODY = new Set([204, 205, 304]);
const defaultResolver = (url, options) => resolveEnvProxy(url, process.env, options);
let activeResolver = defaultResolver;

function setProxyResolver(resolve) { activeResolver = resolve ?? defaultResolver; }
function getProxyResolver() { return activeResolver; }

async function resolveProxyForUrl(target, { resolver = activeResolver, allowLoopback = false } = {}) {
  const url = new URL(target);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅支持 HTTP 或 HTTPS 网络请求。');
  if (!allowLoopback && isLoopbackHost(url.hostname)) return DIRECT;
  const route = await resolver(url, { allowLoopback });
  if (route?.type === 'direct') return DIRECT;
  if (!['http', 'https', 'socks5'].includes(route?.type)) throw new Error('无法确定代理线路。');
  const parsed = parseProxyUrl(route.url);
  if (parsed.type !== route.type) throw new Error('代理线路与协议不一致。');
  return parsed;
}

function proxyRequestOptions(target, route, options) {
  const headers = options.headers || {};
  const withHost = Array.isArray(headers)
    ? (headers.some((part, i) => i % 2 === 0 && part.toLowerCase() === 'host') ? headers : ['Host', target.host, ...headers])
    : Object.keys(headers).some(key => key.toLowerCase() === 'host') ? headers : { ...headers, Host: target.host };
  return { ...options, hostname: route.host, port: route.port,
    path: target.origin + target.pathname + target.search, headers: withHost };
}

function createProxyRequestPool({ resolveProxy, allowLoopback = false, tlsOptions } = {}) {
  const direct = {
    'http:': new http.Agent({ keepAlive: true }),
    'https:': new https.Agent({ keepAlive: true, ca: tlsOptions?.ca }),
  };
  const tunnels = new Map();
  const retired = new Set();
  let closed = false;

  function tunnelFor(route, protocol) {
    const key = `${route.url}|${protocol}`;
    let entry = tunnels.get(key);
    if (!entry) {
      entry = { agent: createTunnelAgent(route, protocol, { tlsOptions }), active: 0 };
      if (tunnels.size === MAX_AGENTS) {
        const [oldKey, old] = tunnels.entries().next().value;
        tunnels.delete(oldKey);
        if (old.active) retired.add(old);
        else old.agent.destroy();
      }
    }
    tunnels.delete(key);
    tunnels.set(key, entry);
    return entry;
  }

  function open(target, route, options, callback) {
    options.signal?.throwIfAborted();
    if (closed) throw new Error('网络连接池已关闭。');
    const protocol = target.protocol;
    const client = protocol === 'https:' ? https : http;
    if (route.type === 'direct') return client.request(target, { ...options, agent: direct[protocol] }, callback);
    if (protocol === 'http:' && route.type !== 'socks5') {
      const proxyProtocol = `${route.type}:`;
      const proxyClient = route.type === 'https' ? https : http;
      return proxyClient.request({ ...proxyRequestOptions(target, route, options), agent: direct[proxyProtocol] }, callback);
    }
    const entry = tunnelFor(route, protocol);
    // The Agent needs the same signal before Node has assigned a socket to this request.
    const request = client.request(target, {
      ...options, agent: entry.agent, tunnelSignal: options.signal,
    }, callback);
    entry.active++;
    request.once('close', () => {
      if (!--entry.active && retired.delete(entry)) entry.agent.destroy();
    });
    return request;
  }

  return {
    open,
    async request(url, options, callback) {
      const target = new URL(url);
      const route = await resolveProxyForUrl(target, { resolver: resolveProxy, allowLoopback });
      return open(target, route, options, callback);
    },
    destroy() {
      closed = true;
      for (const agent of Object.values(direct)) agent.destroy();
      for (const { agent } of [...tunnels.values(), ...retired]) agent.destroy();
      tunnels.clear();
      retired.clear();
    },
  };
}

const sharedPool = createProxyRequestPool();

function fetchBody(body, headers) {
  if (body == null) return undefined;
  if (typeof body === 'string') {
    if (!headers.has('content-type')) headers.set('content-type', 'text/plain;charset=UTF-8');
  } else if (body instanceof URLSearchParams) {
    body = body.toString();
    if (!headers.has('content-type')) headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
  } else if (!(body instanceof Uint8Array)) {
    throw new TypeError('不支持通过代理发送此类型的请求正文。');
  }
  const data = Buffer.from(body);
  headers.set('content-length', String(data.length));
  return data;
}

function responseBody(incoming, headers) {
  const decode = new Map([['gzip', zlib.createGunzip], ['x-gzip', zlib.createGunzip],
    ['deflate', zlib.createUnzip], ['br', zlib.createBrotliDecompress]]).get(headers.get('content-encoding')?.toLowerCase());
  const stream = decode ? decode() : incoming;
  if (decode) {
    incoming.on('error', error => stream.destroy(error));
    stream.once('close', () => { if (!incoming.complete) incoming.destroy(); });
    incoming.pipe(stream);
  }
  return Readable.toWeb(stream, {
    strategy: { highWaterMark: stream.readableHighWaterMark, size: chunk => chunk.byteLength },
  });
}

function sendViaProxy(target, route, pool, init) {
  const method = (init.method || 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  const body = fetchBody(init.body, headers);
  if (body && ['GET', 'HEAD'].includes(method)) throw new TypeError('此请求方法不支持正文。');
  return new Promise((resolve, reject) => {
    const req = pool.open(target, route, { method, headers: Object.fromEntries(headers), signal: init.signal }, incoming => {
      try {
        const responseHeaders = new Headers();
        for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
          responseHeaders.append(incoming.rawHeaders[i], incoming.rawHeaders[i + 1]);
        }
        const skipBody = method === 'HEAD' || NO_BODY.has(incoming.statusCode);
        const response = new Response(skipBody ? null : responseBody(incoming, responseHeaders), {
          status: incoming.statusCode, statusText: incoming.statusMessage, headers: responseHeaders,
        });
        if (skipBody) incoming.resume();
        resolve(response);
      } catch (error) {
        incoming.destroy();
        reject(error);
      }
    });
    req.once('error', reject);
    req.end(body);
  });
}

function afterRedirect(init, status, from, to) {
  const method = (init.method || 'GET').toUpperCase();
  const headers = new Headers(init.headers);
  let next = { ...init, headers };
  if ((status === 303 && !['HEAD', 'GET'].includes(method)) || ([301, 302].includes(status) && method === 'POST')) {
    next = { ...next, method: 'GET', body: undefined };
    for (const label of ['content-length', 'content-type', 'content-encoding', 'content-language', 'content-location']) headers.delete(label);
  }
  if (from.origin !== to.origin) {
    for (const label of ['authorization', 'cookie', 'proxy-authorization', 'host']) headers.delete(label);
  }
  return next;
}

function displayResponse(response, url, redirected) {
  if (response.url === url.href && response.redirected === redirected) return response;
  Object.defineProperties(response, { url: { value: url.href }, redirected: { value: redirected } });
  return response;
}

async function proxyFetch(url, init = {}, { pool = sharedPool, ...resolution } = {}) {
  try {
    let target = new URL(url);
    const redirect = init.redirect || 'follow';
    for (let count = 0; ; count++) {
      if (target.username || target.password) throw new Error('网络请求地址不能包含账号或密码。');
      init.signal?.throwIfAborted();
      const route = await resolveProxyForUrl(target, resolution);
      init.signal?.throwIfAborted();
      // Handle redirects per hop so the next host is subject to the same proxy policy.
      const upstream = route.type === 'direct'
        ? await globalThis.fetch(target.href, redirect === 'follow' ? { ...init, redirect: 'manual' } : init)
        : await sendViaProxy(target, route, pool, init);
      const location = REDIRECTS.has(upstream.status) && upstream.headers.get('location');
      if (!location || redirect === 'manual') return displayResponse(upstream, target, count > 0);
      await upstream.body?.cancel();
      if (redirect === 'error' || count === 10) throw Object.assign(new Error('请求遇到意外重定向。'), { code: 'ERR_UNEXPECTED_REDIRECT' });
      const next = new URL(location, target);
      init = afterRedirect(init, upstream.status, target, next);
      target = next;
    }
  } catch (error) {
    if (init.signal?.aborted) throw init.signal.reason;
    if (error instanceof TypeError && error.cause) throw error;
    throw new TypeError('fetch failed', { cause: error });
  }
}

module.exports = { setProxyResolver, getProxyResolver, resolveProxyForUrl, createProxyRequestPool, proxyFetch };
