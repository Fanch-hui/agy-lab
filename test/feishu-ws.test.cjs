'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { gzipSync } = require('node:zlib');
const test = require('node:test');
const {
  FRAME_METHOD_CONTROL, FRAME_METHOD_DATA, encodeFrame, decodeFrame, createFragmentAssembler,
} = require('../lab/feishu-pbbp2.cjs');
const { createFeishuAdapter, validateWsUrl, parseClientConfig } = require('../lab/bot-channel-feishu.cjs');
const { createBotChannelManager } = require('../lab/bot-channels.cjs');
const { connectWebSocket } = require('../lab/proxy-websocket.cjs');

const LOOPBACK = '127.0.0.1';
const TIME_LIMIT = { timeout: 10000 };
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function serverFrame(opcode, payload, fin = true) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '', 'utf8');
  let header;
  if (data.length < 126) {
    header = Buffer.from([(fin ? 0x80 : 0) | opcode, data.length]);
  } else if (data.length <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = (fin ? 0x80 : 0) | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = (fin ? 0x80 : 0) | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, data]);
}

function parseClientFrame(buf) {
  if (buf.length < 2) return null;
  const fin = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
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
  if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
  return { frame: { fin, opcode, masked, payload }, rest: buf.subarray(offset + len) };
}

function attachWs(socket, head, onFrame) {
  let buf = Buffer.alloc(0);
  const process = chunk => {
    if (!chunk?.length) return;
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const parsed = parseClientFrame(buf);
      if (!parsed) break;
      buf = parsed.rest;
      onFrame(parsed.frame);
    }
  };
  socket.on('data', process);
  if (head?.length) process(head);
}

function deferred() {
  const box = {};
  box.promise = new Promise((resolve, reject) => { box.resolve = resolve; box.reject = reject; });
  return box;
}

async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('pbbp2 encodes and decodes frames and assembles fragmented payloads with TTL', () => {
  const frame = {
    SeqID: 0x1234567890abcdefn,
    LogID: 0xfedcba0987654321n,
    service: -1,
    method: 1,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'm1' }],
    payload_encoding: 'gzip',
    payload_type: 'application/json',
    payload: Buffer.from('payload-bytes', 'utf8'),
    LogIDNew: 'log-new-1',
  };
  const decoded = decodeFrame(encodeFrame(frame));
  assert.deepEqual(decoded, frame);

  // Proto2 required fields (SeqID, LogID, service, method, Header key/value) stay on the wire even when zero/empty.
  const zeroWire = encodeFrame({
    SeqID: 1n, LogID: 0n, service: 0, method: 0,
    headers: [{ key: 'empty', value: '' }],
  });
  assert.ok(zeroWire.includes(Buffer.from([0x10, 0x00])), 'LogID=0 must be encoded on the wire');
  assert.ok(zeroWire.includes(Buffer.from([0x18, 0x00])), 'service=0 must be encoded on the wire');
  assert.ok(zeroWire.includes(Buffer.from([0x20, 0x00])), 'method=0 must be encoded on the wire');
  assert.ok(zeroWire.includes(Buffer.from([0x12, 0x00])), 'empty Header.value must be encoded on the wire');
  assert.deepEqual(decodeFrame(zeroWire).headers, [{ key: 'empty', value: '' }]);

  // Unknown protobuf fields (varint, length-delimited, fixed64, fixed32) are skipped safely.
  const unknown = Buffer.concat([
    Buffer.from([(12 << 3) | 0, 150, 1]),
    Buffer.from([(13 << 3) | 2, 3, 0x61, 0x62, 0x63]),
    Buffer.from([(14 << 3) | 1, 1, 2, 3, 4, 5, 6, 7, 8]),
    Buffer.from([(15 << 3) | 5, 1, 2, 3, 4]),
    encodeFrame({ SeqID: 9n, service: 42, method: 0, headers: [{ key: 'type', value: 'ping' }] }),
  ]);
  const skipped = decodeFrame(unknown);
  assert.equal(skipped.SeqID, 9n);
  assert.equal(skipped.service, 42);
  assert.equal(skipped.method, 0);
  assert.deepEqual(skipped.headers, [{ key: 'type', value: 'ping' }]);

  const assembler = createFragmentAssembler({ ttlMs: 50 });
  assert.equal(assembler.push({ messageId: 'm1', sum: 3, seq: 2, payload: Buffer.from('C'), now: 100 }), null);
  assert.equal(assembler.push({ messageId: 'm1', sum: 3, seq: 0, payload: Buffer.from('A'), now: 101 }), null);
  assert.equal(assembler.pendingCount(), 1);
  assert.equal(assembler.push({ messageId: 'm1', sum: 3, seq: 1, payload: Buffer.from('B'), now: 102 }).toString(), 'ABC');
  assert.equal(assembler.pendingCount(), 0);
  assert.equal(assembler.push({ messageId: 'm2', sum: 2, seq: 0, payload: Buffer.from('X'), now: 100 }), null);
  assert.equal(assembler.push({ messageId: 'm3', sum: 2, seq: 0, payload: Buffer.from('Y'), now: 120 }), null);
  assert.equal(assembler.pendingCount(), 2);
  assert.equal(assembler.push({ messageId: 'm2', sum: 2, seq: 1, payload: Buffer.from('Z'), now: 130 }).toString(), 'XZ');
  assert.equal(assembler.pendingCount(), 1);
  // m3 started at 120; pushing at 200 (> ttl) prunes m3 so seq 1 cannot complete.
  assert.equal(assembler.push({ messageId: 'm3', sum: 2, seq: 1, payload: Buffer.from('W'), now: 200 }), null);
  assert.equal(assembler.pendingCount(), 1);
});

test('feishu ws mode connects, handles pbbp2 ping/pong and chunked gzip events with immediate ACK, and reconnects on heartbeat timeout', TIME_LIMIT, async t => {
  assert.equal(validateWsUrl('wss://msg-frontier.feishu.cn/connect?service_id=7', 'https://open.feishu.cn').includes('msg-frontier.feishu.cn'), true);
  assert.throws(() => validateWsUrl('ws://open.feishu.cn/ws', 'https://open.feishu.cn'), /WSS/);
  assert.throws(() => validateWsUrl('wss://evil.example/ws', 'https://open.feishu.cn'), /官方域名/);
  assert.deepEqual(parseClientConfig('{"PingInterval":0.5,"ReconnectInterval":999}'), { pingIntervalMs: 10_000, reconnectIntervalMs: 60_000 });

  const endpointCalls = [];
  const tokenCalls = [];
  const messageCalls = [];
  const wsConnections = [];
  const serverFrames = [];
  let answerPings = true;
  let replyPongsToClientPing = true;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/callback/ws/endpoint') {
        endpointCalls.push(JSON.parse(bodyText));
        const url = `ws://${server.address().address === '::' ? LOOPBACK : server.address().address}:${server.address().port}/ws?service_id=42`;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { URL: url, ClientConfig: { PingInterval: 120, ReconnectInterval: 5 } } }));
        return;
      }
      if (req.url === '/open-apis/auth/v3/tenant_access_token/internal') {
        tokenCalls.push(JSON.parse(bodyText));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0, tenant_access_token: 'tok-ws', expire: 3600 }));
        return;
      }
      if (req.url.startsWith('/open-apis/im/v1/messages')) {
        messageCalls.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(bodyText) });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 0 }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    socket.on('end', () => { if (!socket.destroyed) socket.destroy(); });
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const conn = {
      index: wsConnections.length,
      socket,
      send: (opcode, payload) => socket.write(serverFrame(opcode, payload)),
      sendPbbp2: frame => socket.write(serverFrame(0x2, encodeFrame(frame))),
    };
    wsConnections.push(conn);
    attachWs(socket, head, frame => {
      if (frame.opcode !== 0x2) return;
      const decoded = decodeFrame(frame.payload);
      serverFrames.push(decoded);
      const h = Object.fromEntries(decoded.headers.map(item => [item.key, item.value]));
      if (decoded.method === FRAME_METHOD_CONTROL && h.type === 'ping' && replyPongsToClientPing) {
        conn.sendPbbp2({
          SeqID: decoded.SeqID, LogID: decoded.LogID, service: decoded.service, method: FRAME_METHOD_CONTROL,
          headers: [{ key: 'type', value: 'pong' }],
          payload: Buffer.from(JSON.stringify({ PingInterval: 10 }), 'utf8'),
        });
      }
    });
    if (wsConnections.length === 1 && answerPings) {
      // Server-initiated ping; client must reply with pong.
      conn.sendPbbp2({
        SeqID: 777n, LogID: 11n, service: 42, method: FRAME_METHOD_CONTROL,
        headers: [{ key: 'type', value: 'ping' }],
      });
    }
  });
  await new Promise(resolve => server.listen(0, LOOPBACK, resolve));
  const upgradedSockets = new Set();
  server.on('connection', socket => {
    // Track upgraded sockets separately when upgrade occurs.
    socket.on('close', () => upgradedSockets.delete(socket));
  });
  server.on('upgrade', (_req, socket) => { upgradedSockets.add(socket); });
  t.after(async () => {
    for (const socket of upgradedSockets) socket.destroy();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });
  const apiBase = `http://${LOOPBACK}:${server.address().port}`;

  const statuses = [];
  const connectedEvents = [];
  const messageGate = deferred();
  let messageFinished = false;
  const receivedMessages = [];
  const adapter = createFeishuAdapter({
    mode: 'ws', appId: 'cli_1', appSecret: 'sec_1', apiBase,
    fetchFn: globalThis.fetch, connectWsFn: (url, opts) => connectWebSocket(url, opts),
    pingIntervalMs: 30, pingTimeoutMs: 60, reconnectIntervalMs: 15,
    onMessage: async msg => {
      receivedMessages.push(msg);
      await messageGate.promise;
      messageFinished = true;
    },
    onStatus: status => {
      statuses.push(status);
      if (status.connected) connectedEvents.push(status);
    },
  });
  adapter.start();
  await waitUntil(() => connectedEvents.length >= 1);
  assert.deepEqual(endpointCalls[0], { AppID: 'cli_1', AppSecret: 'sec_1' });

  // Server-initiated control ping -> client replies control pong.
  await waitUntil(() => serverFrames.some(f => f.method === FRAME_METHOD_CONTROL
    && f.headers.some(x => x.key === 'type' && x.value === 'pong')
    && f.SeqID === 777n && f.service === 42));

  // Client heartbeat ping -> server pong with ClientConfig payload (restarts heartbeat cleanly).
  await waitUntil(() => serverFrames.some(f => f.method === FRAME_METHOD_CONTROL
    && f.headers.some(x => x.key === 'type' && x.value === 'ping')));

  // Chunked gzip event: frame 0/3, 1/3, 2/3 delivered with immediate ACK before onMessage resolves.
  const eventBody = {
    header: { event_id: 'ev-ws-1', event_type: 'im.message.receive_v1', token: 'ignored-on-ws' },
    event: {
      sender: { sender_id: { open_id: 'ou_allow' } },
      message: { chat_id: 'oc_chat', content: JSON.stringify({ text: '@_user_1 /status' }), thread_id: 'omt_1' },
    },
  };
  const gz = gzipSync(Buffer.from(JSON.stringify(eventBody)));
  const parts = [gz.subarray(0, 17), gz.subarray(17, 37), gz.subarray(37)];
  for (let i = 0; i < parts.length; i++) {
    wsConnections[0].sendPbbp2({
      SeqID: 1000n + BigInt(i), LogID: 0n, service: 42, method: FRAME_METHOD_DATA,
      headers: [
        { key: 'type', value: 'event' },
        { key: 'message_id', value: 'msg-1' },
        { key: 'sum', value: String(parts.length) },
        { key: 'seq', value: String(i) },
      ],
      payload_encoding: 'gzip',
      payload_type: 'application/json',
      payload: parts[i],
      LogIDNew: 'log-event-1',
    });
  }
  await waitUntil(() => serverFrames.some(f => f.method === FRAME_METHOD_DATA && f.payload?.length));
  const ack = serverFrames.find(f => f.method === FRAME_METHOD_DATA && f.payload?.length);
  assert.equal(JSON.parse(ack.payload.toString('utf8')).code, 200);
  assert.equal(ack.payload_encoding, '');
  assert.ok(ack.headers.some(h => h.key === 'biz_rt' && Number.isFinite(Number(h.value))));
  assert.equal(ack.LogIDNew, 'log-event-1');
  assert.equal(messageFinished, false);
  messageGate.resolve();
  await waitUntil(() => messageFinished && receivedMessages.length === 1);
  assert.deepEqual(receivedMessages[0], { senderId: 'ou_allow', chatId: 'oc_chat', text: '/status', topicId: 'omt_1' });

  // Duplicate event_id is deduplicated.
  const dup = encodeFrame({
    SeqID: 2000n, LogID: 0n, service: 42, method: FRAME_METHOD_DATA,
    headers: [{ key: 'type', value: 'event' }, { key: 'message_id', value: 'msg-2' }],
    payload_type: 'application/json', payload: gz,
  });
  wsConnections[0].socket.write(serverFrame(0x2, dup));
  await new Promise(r => setTimeout(r, 50));
  assert.equal(receivedMessages.length, 1);

  // Outbound send + test() use tenant token and endpoint.
  await adapter.send({ chatId: 'oc_chat', text: 'reply text' });
  assert.equal(tokenCalls.length, 1);
  assert.equal(messageCalls[0].auth, 'Bearer tok-ws');
  assert.equal(messageCalls[0].body.receive_id, 'oc_chat');
  assert.equal(JSON.parse(messageCalls[0].body.content).text, 'reply text');
  const tested = await adapter.test();
  assert.equal(wsConnections.length, 1);
  assert.deepEqual(tested, { ok: true, mode: 'ws' });

  // Stop answering pings -> watchdog terminates socket and client reconnects.
  replyPongsToClientPing = false;
  await waitUntil(() => connectedEvents.length >= 2, 3000);
  assert.ok(statuses.some(s => s.connected === false));
  assert.ok(wsConnections.length >= 2);

  await adapter.stop();
  assert.equal(adapter.getStatus().connected, false);
});

test('bot channel manager supports feishu ws mode validation and deferred connected status', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ch-fs-ws-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const key = crypto.randomBytes(32);
  const encryption = {
    isAvailable: () => true,
    encrypt(text) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(text), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
    },
    decrypt(buf) {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      decipher.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
  const messages = [];
  let capturedConfig;
  let capturedHandlers;
  const status = deferred();
  const manager = createBotChannelManager({
    masterDir: dir,
    encryption,
    botEngine: { async sendMessage(input) { messages.push(input); return { reply: 'ok' }; }, onEvent: () => () => {} },
    createFeishu: cfg => {
      capturedConfig = cfg;
      capturedHandlers = cfg;
      return {
        start() {},
        async stop() {},
        async send() {},
        async test() { return { ok: true, mode: 'ws' }; },
        getStatus: () => ({ connected: false, lastError: null }),
      };
    },
  });
  await manager.saveChannel('feishu', { mode: 'ws', appId: 'cli_1', appSecret: 'sec_1', enabled: false });
  await assert.rejects(manager.saveChannel('feishu', { mode: 'invalid-mode' }), /仅支持 webhook、ws 或 open-app/);
  await manager.saveChannel('feishu', { mode: 'ws', allowedSenders: ['ou_1'], enabled: true });
  assert.equal(capturedConfig.mode, 'ws');
  assert.equal(manager.getState().feishu.connected, false);
  capturedHandlers.onStatus({ connected: true, lastError: null });
  assert.equal(manager.getState().feishu.connected, true);
  capturedHandlers.onMessage({ senderId: 'ou_other', chatId: 'oc', text: 'hi' });
  capturedHandlers.onMessage({ senderId: 'ou_1', chatId: 'oc', text: 'hello' });
  await waitUntil(() => messages.length === 1);
  assert.equal(messages[0].senderId, 'ou_1');
  await manager.dispose();
});

test('Feishu connection test checks the handshake and disposes its temporary socket', async () => {
  let attempts = 0;
  let closed = false;
  const adapter = createFeishuAdapter({
    mode: 'ws', appId: 'mock', appSecret: 'mock',
    fetchFn: async () => Response.json({
      code: 0, tenant_access_token: 'mock', expire: 3600, data: { URL: 'wss://open.feishu.cn/ws' },
    }),
    connectWsFn: async () => {
      if (++attempts === 1) throw new Error('upgrade blocked');
      return { readyState: 1, terminate() { closed = true; } };
    },
  });
  await assert.rejects(adapter.test(), /upgrade blocked/);
  assert.deepEqual(await adapter.test(), { ok: true, mode: 'ws' });
  assert.equal(closed, true);
  assert.equal(adapter.getStatus().connected, false);
});
