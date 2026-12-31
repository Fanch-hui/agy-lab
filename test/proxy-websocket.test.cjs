'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const test = require('node:test');
const { connectWebSocket, ProxyWebSocket } = require('../lab/proxy-websocket.cjs');

const LOOPBACK = '127.0.0.1';
const TIME_LIMIT = { timeout: 8000 };
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

async function listening(t, server) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('error', () => {}).once('close', () => sockets.delete(socket));
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  server.listen(0, LOOPBACK);
  await once(server, 'listening');
  const { port } = server.address();
  return { port, authority: `${LOOPBACK}:${port}`, url: `http://${LOOPBACK}:${port}` };
}

function createTestCertificate(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-test-ws-'));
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
    t.skip('openssl is unavailable for the ephemeral WSS fixture');
    return undefined;
  }
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
}

function serverFrame(opcode, payload, fin = true) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '', 'utf8');
  const b0 = (fin ? 0x80 : 0) | opcode;
  let header;
  if (data.length < 126) {
    header = Buffer.from([b0, data.length]);
  } else if (data.length <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = b0;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = b0;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, data]);
}

function parseClientFrame(buf) {
  if (buf.length < 2) return null;
  const b0 = buf[0];
  const b1 = buf[1];
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  let mask;
  if (masked) {
    if (buf.length < offset + 4) return null;
    mask = buf.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buf.length < offset + len) return null;
  const payload = Buffer.from(buf.subarray(offset, offset + len));
  if (mask) {
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
  }
  return { frame: { fin, opcode, masked, payload }, rest: buf.subarray(offset + len) };
}

function socketServer(conn, onFrame) {
  let buf = Buffer.alloc(0);
  const process = chunk => {
    if (!chunk?.length) return;
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const parsed = parseClientFrame(buf);
      if (!parsed) break;
      buf = parsed.rest;
      onFrame?.(parsed.frame, conn);
    }
  };
  conn.socket.on('data', process);
  if (conn.head?.length) process(conn.head);
}

async function wsServer(t, { credentials, onConnection, earlyFrame } = {}) {
  const server = credentials ? https.createServer(credentials) : http.createServer();
  server.on('upgrade', (req, socket, head) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    const headText = `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`;
    const conn = {
      req, socket, head,
      send: (opcode, payload, fin = true) => socket.write(serverFrame(opcode, payload, fin)),
    };
    const responseHead = Buffer.from(headText, 'utf8');
    socket.write(earlyFrame ? Buffer.concat([responseHead, earlyFrame]) : responseHead);
    onConnection?.(conn);
  });
  const base = await listening(t, server);
  return { ...base, url: `${credentials ? 'wss' : 'ws'}://${base.authority}/ws` };
}

function bridge(client, target, onBytes) {
  const upstream = net.connect(target.port, LOOPBACK);
  client.once('close', () => upstream.destroy());
  upstream.once('error', () => client.destroy());
  upstream.once('connect', () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    client.on('data', chunk => onBytes(chunk.length));
    upstream.on('data', chunk => onBytes(chunk.length));
    client.pipe(upstream).pipe(client);
  });
}

async function connectingProxy(t, origin, credentials, { refuse = false } = {}) {
  const authorities = [];
  const counters = { bytes: 0 };
  const server = credentials ? https.createServer(credentials) : http.createServer();
  server.on('connect', (req, client) => {
    authorities.push(req.url);
    if (refuse) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    if (req.url !== origin.authority) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    bridge(client, origin, bytes => { counters.bytes += bytes; });
  });
  const base = await listening(t, server);
  return { ...base, authorities, counters, proxyUrl: `${credentials ? 'https' : 'http'}://${base.authority}` };
}

async function socks5Proxy(t, origin) {
  const hits = [];
  const counters = { bytes: 0 };
  const server = net.createServer(client => {
    client.on('error', () => {});
    let buf = Buffer.alloc(0);
    let stage = 'greeting';
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greeting') {
        if (buf.length < 2) return;
        const total = 2 + buf[1];
        if (buf.length < total) return;
        buf = buf.subarray(total);
        client.write(Buffer.from([5, 0]));
        stage = 'request';
      }
      if (stage === 'request') {
        if (buf.length < 4) return;
        const atyp = buf[3];
        let need = 4;
        if (atyp === 1) need += 4;
        else if (atyp === 3) {
          if (buf.length < 5) return;
          need += 1 + buf[4];
        } else if (atyp === 4) need += 16;
        else { client.destroy(); return; }
        need += 2;
        if (buf.length < need) return;
        let pos = 4;
        let host = '';
        if (atyp === 1) {
          host = [...buf.subarray(pos, pos + 4)].join('.');
          pos += 4;
        } else if (atyp === 3) {
          const len = buf[pos];
          pos += 1;
          host = buf.toString('utf8', pos, pos + len);
          pos += len;
        } else {
          host = '::1';
          pos += 16;
        }
        const port = buf.readUInt16BE(pos);
        pos += 2;
        const rest = buf.subarray(pos);
        buf = Buffer.alloc(0);
        stage = 'piped';
        client.off('data', onData);
        client.pause();
        hits.push(`${host}:${port}`);
        if (host !== LOOPBACK || port !== origin.port) {
          client.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const upstream = net.connect(origin.port, LOOPBACK, () => {
          const reply = Buffer.alloc(10);
          reply[0] = 5;
          reply[3] = 1;
          reply[4] = 127;
          reply[8] = origin.port >> 8;
          reply[9] = origin.port & 0xff;
          client.write(reply);
          if (rest.length) upstream.write(rest);
          client.on('data', chunk => { counters.bytes += chunk.length; });
          upstream.on('data', chunk => { counters.bytes += chunk.length; });
          client.pipe(upstream).pipe(client);
          client.resume();
        });
        client.once('close', () => upstream.destroy());
        upstream.once('error', () => client.destroy());
      }
    };
    client.on('data', onData);
  });
  const base = await listening(t, server);
  return { ...base, hits, counters, proxyUrl: `socks5://${base.authority}` };
}

test('direct ws and wss support text, binary, fragmented frames, ping/pong, early head frames, and clean close', TIME_LIMIT, async t => {
  const credentials = createTestCertificate(t);
  if (!credentials) return;
  for (const secure of [false, true]) {
    await t.test(secure ? 'wss' : 'ws', TIME_LIMIT, async t => {
      const receivedFrames = [];
      const server = await wsServer(t, {
        credentials: secure ? credentials : undefined,
        earlyFrame: serverFrame(0x1, 'early'),
        onConnection: conn => {
          socketServer(conn, (frame, c) => {
            receivedFrames.push(frame);
            if (frame.opcode === 0x1 && frame.payload.toString() === 'hello') {
              c.send(0x1, 'frag-', false);
              c.send(0x9, 'p');
              c.send(0x0, 'mented', true);
              c.send(0x2, Buffer.from([1, 2, 3]));
            } else if (frame.opcode === 0x8) {
              c.send(0x8, frame.payload);
              c.socket.end();
            }
          });
        },
      });
      const ws = await connectWebSocket(server.url, {
        tlsOptions: secure ? { ca: credentials.cert } : undefined,
      });
      assert.ok(ws instanceof ProxyWebSocket);
      assert.equal(ws.readyState, 1);
      const messages = [];
      const pings = [];
      ws.on('message', (data, isBinary) => messages.push(isBinary ? data : data.toString('utf8')));
      ws.on('ping', payload => pings.push(payload.toString('utf8')));
      ws.sendText('hello');
      const deadline = Date.now() + 2000;
      while (messages.length < 3 && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
      assert.equal(messages[0], 'early');
      assert.equal(messages[1], 'frag-mented');
      assert.deepEqual([...messages[2]], [1, 2, 3]);
      assert.deepEqual(pings, ['p']);
      const autoPong = receivedFrames.find(f => f.opcode === 0xa);
      assert.equal(autoPong?.payload.toString('utf8'), 'p');

      const closeStart = Date.now();
      const closed = once(ws, 'close');
      ws.close(1000, 'done');
      const [code, reason] = await closed;
      assert.equal(code, 1000);
      assert.equal(reason, 'done');
      assert.ok(Date.now() - closeStart < 1000, 'clean close reply processed without waiting for force timer');
    });
  }
});

test('reports HTTP upgrade rejections, honors abort signals, and times out stalled handshakes', TIME_LIMIT, async t => {
  const rejecting = await listening(t, http.createServer((req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain', 'sec-websocket-version': '13' });
    res.end('upgrade required');
  }));
  await assert.rejects(connectWebSocket(`ws://${rejecting.authority}/ws`), error => (
    error.upgradeRejected === true
    && error.httpStatus === 426
    && error.responseBody === 'upgrade required'
    && error.responseHeaders?.get('sec-websocket-version') === '13'
  ));

  const stalledSockets = new Set();
  const stalled = await listening(t, net.createServer(socket => {
    stalledSockets.add(socket);
    socket.once('close', () => stalledSockets.delete(socket));
  }));
  t.after(() => { for (const socket of stalledSockets) socket.destroy(); });
  const controller = new AbortController();
  const pending = connectWebSocket(`ws://${stalled.authority}/ws`, { signal: controller.signal, timeoutMs: 5000 });
  setTimeout(() => controller.abort(new Error('user cancelled')), 30);
  await assert.rejects(pending, /user cancelled/);
  await assert.rejects(connectWebSocket(`ws://${stalled.authority}/ws`, { timeoutMs: 50 }), error => error.code === 'ETIMEDOUT');

  // Protocol error emits 'error' before 'close' so stream consumers preserve WS_PROTOCOL_ERROR.
  const badServer = await wsServer(t, {
    onConnection: conn => {
      // Masked server frame (violates RFC 6455 §5.1).
      conn.socket.write(Buffer.from([0x81, 0x82, 0x01, 0x02, 0x03, 0x04, 0x69, 0x6b]));
    },
  });
  const ws = await connectWebSocket(badServer.url);
  const events = [];
  await new Promise(resolve => {
    ws.on('error', err => events.push(['error', err.code]));
    ws.on('close', code => { events.push(['close', code]); resolve(); });
  });
  assert.deepEqual(events, [['error', 'WS_PROTOCOL_ERROR'], ['close', 1002]]);
});

test('connects ws and wss through HTTP CONNECT, HTTPS CONNECT, SOCKS5, and PAC failover without DIRECT fallback', TIME_LIMIT, async t => {
  const credentials = createTestCertificate(t);
  if (!credentials) return;

  await t.test('proxied origins', TIME_LIMIT, async t => {
    const plainOrigin = await wsServer(t, {
      onConnection: conn => socketServer(conn, (frame, c) => {
        if (frame.opcode === 0x1) c.send(0x1, `echo:${frame.payload.toString('utf8')}`);
        if (frame.opcode === 0x8) { c.send(0x8, frame.payload); c.socket.end(); }
      }),
    });
    const secureOrigin = await wsServer(t, {
      credentials,
      onConnection: conn => socketServer(conn, (frame, c) => {
        if (frame.opcode === 0x1) c.send(0x1, `echo:${frame.payload.toString('utf8')}`);
        if (frame.opcode === 0x8) { c.send(0x8, frame.payload); c.socket.end(); }
      }),
    });

    async function roundTrip(url, options) {
      const ws = await connectWebSocket(url, options);
      const reply = new Promise(resolve => {
        ws.on('message', data => { resolve(data.toString('utf8')); ws.close(1000); });
      });
      ws.sendText('hi');
      const value = await reply;
      await once(ws, 'close');
      return value;
    }

    for (const secure of [false, true]) {
      await t.test(secure ? 'wss' : 'ws', async t => {
        const origin = secure ? secureOrigin : plainOrigin;
        const target = `${secure ? 'wss' : 'ws'}://${origin.authority}/ws`;
        const tlsOptions = secure ? { ca: credentials.cert } : undefined;
        const httpProxy = await connectingProxy(t, origin);
        assert.equal(await roundTrip(target, {
          resolveProxy: () => ({ type: 'http', url: httpProxy.proxyUrl }),
          allowLoopback: true, tlsOptions,
        }), 'echo:hi');
        assert.deepEqual(httpProxy.authorities, [origin.authority]);
        assert.ok(httpProxy.counters.bytes > 0, 'HTTP proxy must carry WebSocket traffic');

        const httpsProxy = await connectingProxy(t, origin, credentials);
        assert.equal(await roundTrip(target, {
          resolveProxy: () => ({ type: 'https', url: httpsProxy.proxyUrl }),
          allowLoopback: true, tlsOptions: { ca: credentials.cert },
        }), 'echo:hi');
        assert.deepEqual(httpsProxy.authorities, [origin.authority]);
        assert.ok(httpsProxy.counters.bytes > 0, 'HTTPS proxy must carry WebSocket traffic');

        const socks = await socks5Proxy(t, origin);
        assert.equal(await roundTrip(target, {
          resolveProxy: () => ({ type: 'socks5', url: socks.proxyUrl }),
          allowLoopback: true, tlsOptions,
        }), 'echo:hi');
        assert.deepEqual(socks.hits, [origin.authority]);
        assert.ok(socks.counters.bytes > 0, 'SOCKS5 proxy must carry WebSocket traffic');
      });
    }

    // PAC multi-proxy failover: first proxy refuses CONNECT, second succeeds.
    const refused = await connectingProxy(t, secureOrigin, undefined, { refuse: true });
    const healthy = await connectingProxy(t, secureOrigin);
    assert.equal(await roundTrip(`wss://${secureOrigin.authority}/ws`, {
      resolveProxy: () => [
        { type: 'http', url: refused.proxyUrl },
        { type: 'http', url: healthy.proxyUrl },
      ],
      allowLoopback: true, tlsOptions: { ca: credentials.cert },
    }), 'echo:hi');
    assert.deepEqual(refused.authorities, [secureOrigin.authority]);
    assert.deepEqual(healthy.authorities, [secureOrigin.authority]);

    // Never falls back to DIRECT when all configured proxies fail, even for loopback origins.
    await assert.rejects(roundTrip(`ws://${plainOrigin.authority}/ws`, {
      resolveProxy: () => [{ type: 'http', url: refused.proxyUrl }],
      allowLoopback: true,
    }), error => error.stage === undefined && (error.httpStatus === 403 || error.code === 'EPROTO' || error.message.includes('CONNECT')));
  });
});

test('ProxyWebSocket closes on readableEnded at start and throws transient ECONNRESET on unwritable send', () => {
  const { EventEmitter } = require('node:events');
  const { ProxyWebSocket } = require('../lab/websocket-frame.cjs');

  let resumed = false;
  const endedSocket = Object.assign(new EventEmitter(), {
    destroyed: false,
    readableEnded: true,
    writable: true,
    resume() { resumed = true; },
    destroy() { this.destroyed = true; },
  });
  const wsEnded = new ProxyWebSocket(endedSocket);
  const closes = [];
  wsEnded.on('close', (code) => closes.push(code));
  wsEnded._start(Buffer.alloc(0), null);
  assert.equal(resumed, true);
  assert.equal(wsEnded.readyState, 3);
  assert.deepEqual(closes, [1006]);

  const unwritableSocket = Object.assign(new EventEmitter(), {
    destroyed: false,
    readableEnded: false,
    writable: false,
    write() { throw new Error('must not write'); },
    destroy() { this.destroyed = true; },
  });
  const wsUnwritable = new ProxyWebSocket(unwritableSocket);
  assert.throws(
    () => wsUnwritable.sendText('hello'),
    error => error.code === 'ECONNRESET' && error.transientStream === true,
  );
  assert.equal(wsUnwritable.readyState, 3);
});
