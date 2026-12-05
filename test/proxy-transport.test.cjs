'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { gzipSync } = require('node:zlib');
const { startCloudProxy } = require('../lab/cloud-proxy.cjs');
const { createProxyRequestPool, proxyFetch } = require('../lab/proxy-transport.cjs');
const { postStream } = require('../lab/provider-transport.cjs');

const LOOPBACK = '127.0.0.1';
const TIME_LIMIT = { timeout: 5000 };
const fetchFailsWith = code => error => error instanceof TypeError && error.cause?.code === code;

async function listening(t, server) {
  const sockets = new Set();
  const track = socket => {
    sockets.add(socket);
    socket.on('error', () => {}).once('close', () => sockets.delete(socket));
  };
  server.on('connection', track);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  server.listen(0, LOOPBACK);
  await once(server, 'listening');
  const { port } = server.address();
  return { port, authority: `${LOOPBACK}:${port}`, url: `http://${LOOPBACK}:${port}` };
}

function useProxy(t, url, type = 'http', tlsOptions) {
  const route = { type, url };
  const resolver = () => route;
  const pool = createProxyRequestPool({ resolveProxy: resolver, allowLoopback: true, tlsOptions });
  t.after(() => pool.destroy());
  return { resolver, allowLoopback: true, pool };
}

async function bodyText(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function rawEntries(headers, name) {
  const pairs = [];
  for (let i = 0; i < headers.length; i += 2) {
    if (headers[i].toLowerCase() === name) pairs.push([headers[i], headers[i + 1]]);
  }
  return pairs;
}

async function forwardingProxy(t, origin) {
  const seen = [];
  const server = http.createServer((request, response) => {
    seen.push({ method: request.method, url: request.url, headers: request.rawHeaders });
    if (!request.url.startsWith(`${origin.url}/`)) {
      response.writeHead(400).end();
      return;
    }
    const target = new URL(request.url);
    const upstream = http.request(origin.url, {
      method: request.method, path: target.pathname + target.search, headers: request.rawHeaders, agent: false,
    }, incoming => {
      response.writeHead(incoming.statusCode, incoming.statusMessage, incoming.rawHeaders);
      incoming.on('error', () => response.destroy()).pipe(response);
    });
    upstream.on('error', () => response.destroy());
    response.once('close', () => { if (!response.writableFinished) upstream.destroy(); });
    request.pipe(upstream);
  });
  return { ...await listening(t, server), seen };
}

function requestOnce(url, options, body) {
  return new Promise((resolve, reject) => {
    const request = http.request(url, { ...options, agent: false }, resolve);
    request.once('error', reject);
    request.end(body);
  });
}

test('the Cloud relay sends an absolute-form POST with intact raw headers and streams its response', TIME_LIMIT, async t => {
  const requestBytes = Buffer.from(' { "sample" : 1 }\n');
  const finishStream = Promise.withResolvers();
  const received = Promise.withResolvers();
  const origin = await listening(t, http.createServer(async (request, response) => {
    received.resolve({ path: request.url, body: await bodyText(request) });
    response.writeHead(200, 'Fixture stream', ['Content-Type', 'text/event-stream', 'X-Record', 'one', 'x-record', 'two']);
    response.write('data: first\n\n');
    await finishStream.promise;
    response.end('data: second\n\n');
  }));
  const proxy = await forwardingProxy(t, origin);
  const cloud = await startCloudProxy({ upstream: origin.url, allowLoopback: true, resolveProxy: () => ({ type: 'http', url: proxy.url }) });
  t.after(async () => { finishStream.resolve(); await cloud.close(); });

  const route = '/v1internal:streamGenerateContent?alt=sse';
  const response = await requestOnce(cloud.url + route, {
    method: 'POST',
    headers: ['Host', new URL(cloud.url).host, 'X-Sample', 'first', 'x-sample', 'second', 'Content-Type', 'application/json', 'Content-Length', String(requestBytes.length)],
  }, requestBytes);
  assert.equal(response.statusMessage, 'Fixture stream');
  assert.deepEqual(rawEntries(response.rawHeaders, 'x-record'), [['X-Record', 'one'], ['x-record', 'two']]);
  const reader = response[Symbol.asyncIterator]();
  const first = await reader.next();
  assert.equal(first.value.toString(), 'data: first\n\n');
  finishStream.resolve();
  const rest = [];
  for await (const chunk of reader) rest.push(chunk);
  assert.equal(Buffer.concat(rest).toString(), 'data: second\n\n');
  assert.deepEqual(await received.promise, { path: route, body: requestBytes.toString() });
  assert.deepEqual(proxy.seen.map(item => [item.method, item.url]), [['POST', origin.url + route]]);
  assert.deepEqual(rawEntries(proxy.seen[0].headers, 'x-sample'), [['X-Sample', 'first'], ['x-sample', 'second']]);
  assert.deepEqual(rawEntries(proxy.seen[0].headers, 'host'), [['Host', origin.authority]]);
});

function createTestCertificate(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test-proxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const config = path.join(dir, 'certificate.cnf');
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  fs.writeFileSync(config, '[req]\ndistinguished_name=dn\n[dn]\n[fixture]\nsubjectAltName=IP:127.0.0.1\n');
  const result = spawnSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=loopback fixture',
    '-config', config, '-extensions', 'fixture', '-keyout', keyFile, '-out', certFile,
  ], { encoding: 'utf8', timeout: 3000 });
  if (result.error?.code === 'ENOENT') {
    t.skip('openssl is unavailable for the ephemeral HTTPS fixture');
    return undefined;
  }
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
}

function bridge(client, target, ready) {
  const upstream = net.connect(target.port, LOOPBACK);
  client.once('close', () => upstream.destroy());
  upstream.once('error', () => client.destroy());
  upstream.once('connect', () => {
    ready();
    client.pipe(upstream).pipe(client);
  });
}

async function connectingProxy(t, origin, credentials) {
  const authorities = [];
  const server = credentials ? https.createServer(credentials) : http.createServer();
  server.on('connect', (request, client) => {
    authorities.push(request.url);
    // Never dial a name supplied by the CONNECT request; both known names use the local fixture.
    if (![origin.authority, `localhost:${origin.port}`].includes(request.url)) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    bridge(client, origin, () => client.write('HTTP/1.1 200 Connection Established\r\n\r\n'));
  });
  return { ...await listening(t, server), authorities };
}

test('HTTP and HTTPS CONNECT carry HTTPS requests, with tunnel reuse and TLS verification', TIME_LIMIT, async t => {
  const credentials = createTestCertificate(t);
  if (!credentials) return;
  const origin = await listening(t, https.createServer(credentials, (_req, res) => res.end('secure fixture')));
  const url = `https://${origin.authority}/generated`;
  for (const type of ['http', 'https']) {
    await t.test(type, TIME_LIMIT, async t => {
      const proxy = await connectingProxy(t, origin, type === 'https' ? credentials : undefined);
      const proxyUrl = `${type}://${proxy.authority}`;
      const trusted = useProxy(t, proxyUrl, type, { ca: credentials.cert });
      const untrusted = useProxy(t, proxyUrl, type);
      for (let i = 0; i < 2; i++) assert.equal(await (await proxyFetch(url, {}, trusted)).text(), 'secure fixture');
      assert.deepEqual(proxy.authorities, [origin.authority]);
      await assert.rejects(proxyFetch(url, {}, untrusted), fetchFailsWith('DEPTH_ZERO_SELF_SIGNED_CERT'));
      if (type === 'https') assert.deepEqual(proxy.authorities, [origin.authority]);
      await assert.rejects(proxyFetch(`https://localhost:${origin.port}/generated`, {}, trusted),
        fetchFailsWith('ERR_TLS_CERT_ALTNAME_INVALID'));
    });
  }
});

function onSocketBytes(socket, size, receive) {
  function onReadable() {
    const buffer = socket.read(size);
    if (!buffer) return;
    socket.off('readable', onReadable);
    receive(buffer);
  }
  socket.on('readable', onReadable);
  onReadable();
}

async function socksFixture(t, origin, requestSize = 10) {
  const exchanges = [];
  const server = net.createServer(client => {
    onSocketBytes(client, 3, greeting => {
      exchanges.push(greeting);
      client.write(Buffer.from([5, 0]));
      onSocketBytes(client, requestSize, request => {
        exchanges.push(request);
        bridge(client, origin, () => {
          client.write(Buffer.from([5, 0, 0, 3, 2, 0x61, 0x62]));
          setImmediate(() => client.write(Buffer.from([0, 80])));
        });
      });
    });
  });
  return { ...await listening(t, server), exchanges };
}

test('SOCKS5 uses unauthenticated negotiation and consumes the complete bound address', TIME_LIMIT, async t => {
  const origin = await listening(t, http.createServer((request, response) => response.end(request.url)));
  const proxy = await socksFixture(t, origin);
  const options = useProxy(t, `socks5://${proxy.authority}`, 'socks5');
  assert.equal(await (await proxyFetch(`${origin.url}/through-socks`, {}, options)).text(), '/through-socks');
  assert.deepEqual(proxy.exchanges, [
    Buffer.from([5, 1, 0]), Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, origin.port >> 8, origin.port & 255]),
  ]);
});

test('Cloud sends a domain through SOCKS5 instead of resolving it locally', TIME_LIMIT, async t => {
  const origin = await listening(t, http.createServer((request, response) => {
    response.setHeader('X-Observed', request.headers['x-observed']);
    response.end(request.url);
  }));
  const host = Buffer.from('cloud.invalid');
  const proxy = await socksFixture(t, origin, 7 + host.length);
  const cloud = await startCloudProxy({ upstream: `http://${host}:${origin.port}`,
    resolveProxy: () => ({ type: 'socks5', url: `socks5://${proxy.authority}` }) });
  t.after(() => cloud.close());
  const response = await requestOnce(`${cloud.url}/v1internal:streamGenerateContent`, { headers: { 'X-Observed': 'sample' } });
  assert.equal(response.headers['x-observed'], 'sample');
  assert.equal(await bodyText(response), '/v1internal:streamGenerateContent');
  assert.deepEqual(proxy.exchanges[1], Buffer.concat([
    Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([origin.port >> 8, origin.port & 255]),
  ]));
});

test('proxied Fetch sends JSON, decodes gzip, and rejects forbidden redirects', TIME_LIMIT, async t => {
  const received = [];
  const origin = await listening(t, http.createServer(async (request, response) => {
    received.push([request.method, request.url, request.headers['content-type'], await bodyText(request)]);
    if (request.url === '/redirect') {
      response.writeHead(303, { Location: '/not-followed' }).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
    response.end(gzipSync(JSON.stringify({ generated: true })));
  }));
  const proxy = await forwardingProxy(t, origin);
  const options = useProxy(t, proxy.url);
  const response = await proxyFetch(`${origin.url}/generate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"fixture":1}', redirect: 'error',
  }, options);
  assert.deepEqual(await response.json(), { generated: true });
  await assert.rejects(proxyFetch(`${origin.url}/redirect`, { redirect: 'error' }, options),
    fetchFailsWith('ERR_UNEXPECTED_REDIRECT'));
  assert.deepEqual(received, [['POST', '/generate', 'application/json', '{"fixture":1}'], ['GET', '/redirect', undefined, '']]);
  assert.equal(proxy.seen.length, 2);
});

test('canceling Fetch closes a pending CONNECT before it sends the origin request', TIME_LIMIT, async t => {
  const pending = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const server = http.createServer();
  server.once('connect', (request, socket) => {
    pending.resolve(request.url);
    socket.once('end', () => { socket.end(); closed.resolve(); }).resume();
  });
  const proxy = await listening(t, server);
  const options = useProxy(t, proxy.url);
  const controller = new AbortController();
  const result = assert.rejects(proxyFetch(`https://${proxy.authority}/never`, { signal: controller.signal }, options), { name: 'AbortError' });
  assert.equal(await Promise.race([pending.promise, result]), proxy.authority);
  controller.abort();
  await Promise.all([closed.promise, result]);
});

test('network failures keep their cause and provider retries use the same proxied POST', TIME_LIMIT, async t => {
  const retryBodies = [];
  const server = http.createServer(async (request, response) => {
    if (!request.url.startsWith('http://')) {
      response.writeHead(400).end();
      return;
    }
    const body = await bodyText(request);
    if (new URL(request.url).pathname === '/retry') retryBodies.push(body);
    if (retryBodies.length < 2) request.socket.destroy();
    else response.end('recovered');
  });
  const proxy = await listening(t, server);
  const options = useProxy(t, proxy.url);
  await assert.rejects(proxyFetch(`${proxy.url}/broken`, {}, options), fetchFailsWith('ECONNRESET'));
  const failures = [];
  const response = await postStream(`${proxy.url}/retry`, { method: 'POST', body: 'same prompt' }, {
    fetch: (url, init) => proxyFetch(url, init, options), delay: 0, onTransportFailure: failure => failures.push(failure),
  });
  assert.equal(await response.text(), 'recovered');
  assert.deepEqual(retryBodies, ['same prompt', 'same prompt']);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].code, 'ECONNRESET');
  assert.equal(failures[0].retry, 'before_response');
});

test('the default loopback bypass skips resolution, but configured resolution fails closed', TIME_LIMIT, async t => {
  let hits = 0;
  const origin = await listening(t, http.createServer((_req, response) => { hits++; response.end('direct'); }));
  let resolutions = 0;
  const failure = new Error('proxy resolver fixture failure');
  const throwing = () => { resolutions++; throw failure; };
  assert.equal(await (await proxyFetch(origin.url, {}, { resolver: throwing })).text(), 'direct');
  assert.equal(resolutions, 0);
  await assert.rejects(proxyFetch(origin.url, {}, { resolver: throwing, allowLoopback: true }), error => (
    error instanceof TypeError && error.cause === failure
  ));
  await assert.rejects(proxyFetch(origin.url, {}, { resolver: () => undefined, allowLoopback: true }),
    error => error instanceof TypeError && error.cause?.message === '无法确定代理线路。');
  assert.equal(hits, 1);
});
