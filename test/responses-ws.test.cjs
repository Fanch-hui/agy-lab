'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const test = require('node:test');
const { once } = require('node:events');
const { generateResponses } = require('../lab/responses.cjs');
const { generateResponsesWebSocket, resetIdleResponsesWs, createResponsesWsPool } = require('../lab/responses-ws.cjs');
const { connectWebSocket } = require('../lab/proxy-websocket.cjs');
const { createWireCacheObserver } = require('../lab/wire-cache-observer.cjs');

const LOOPBACK = '127.0.0.1';
const TIME_LIMIT = { timeout: 10000 };
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function serverFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || '', 'utf8');
  let header;
  if (data.length < 126) header = Buffer.from([0x80 | opcode, data.length]);
  else if (data.length <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([header, data]);
}

function parseClientFrame(buf) {
  if (buf.length < 2) return null;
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
  return { frame: { opcode, masked, payload }, rest: buf.subarray(offset + len) };
}

function completed(id, output, usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 2 } }) {
  return {
    type: 'response.completed',
    response: { id, status: 'completed', model: 'gpt-5.4', output, usage },
  };
}

function messageItem(id, text) {
  return { id, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
}

function sseEvents(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.end();
}

async function responsesServer(t, {
  rejectStatus, onUpgrade, onRequest, httpHandler,
} = {}) {
  const wsConnections = [];
  const wsMessages = [];
  const upgradeHeaders = [];
  const openSockets = new Set();
  let wsAttempts = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (httpHandler) { httpHandler(req, res, text); return; }
      res.writeHead(404).end();
    });
  });
  server.on('upgrade', (req, socket, head) => {
    wsAttempts++;
    upgradeHeaders.push({ ...req.headers });
    openSockets.add(socket);
    socket.on('error', () => {});
    socket.on('end', () => { if (!socket.destroyed) socket.destroy(); });
    socket.on('close', () => openSockets.delete(socket));
    const status = typeof rejectStatus === 'function' ? rejectStatus(wsAttempts) : rejectStatus;
    if (status) {
      const body = `rejected ${status}`;
      socket.end(`HTTP/1.1 ${status} ${status === 426 ? 'Upgrade Required' : 'Not Found'}\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nX-Ws-Server: test\r\n\r\n`);
    const conn = {
      index: wsConnections.length,
      socket,
      sendEvent: event => socket.write(serverFrame(0x1, JSON.stringify(event))),
      sendRaw: text => socket.write(serverFrame(0x1, text)),
      close: () => { socket.end(serverFrame(0x8, Buffer.from([0x03, 0xe8]))); },
    };
    wsConnections.push(conn);
    let buf = Buffer.alloc(0);
    const process = chunk => {
      if (!chunk?.length) return;
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const parsed = parseClientFrame(buf);
        if (!parsed) break;
        buf = parsed.rest;
        const frame = parsed.frame;
        if (frame.opcode === 0x1) {
          const text = frame.payload.toString('utf8');
          let event;
          try { event = JSON.parse(text); } catch { continue; }
          wsMessages.push(event);
          onRequest?.(event, conn);
        } else if (frame.opcode === 0x8) {
          socket.end(serverFrame(0x8, frame.payload));
        } else if (frame.opcode === 0x9) {
          socket.write(serverFrame(0xa, frame.payload));
        }
      }
    };
    socket.on('data', process);
    if (head?.length) process(head);
    onUpgrade?.(conn, req);
  });
  await new Promise(resolve => server.listen(0, LOOPBACK, resolve));
  t.after(async () => {
    resetIdleResponsesWs();
    for (const socket of openSockets) socket.destroy();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });
  const { port } = server.address();
  return {
    server, port, authority: `${LOOPBACK}:${port}`, baseUrl: `http://${LOOPBACK}:${port}/v1`,
    wsConnections, wsMessages, upgradeHeaders, openSockets,
    get wsAttempts() { return wsAttempts; },
  };
}

async function collect(connection, request, extra = {}) {
  const chunks = [];
  const phases = [];
  const usages = [];
  const failures = [];
  let posts = 0;
  let headers;
  const outcome = await generateResponses({
    connection, request, cache: { session: 'ws-test-session' },
    onChunk: chunk => chunks.push(chunk),
    onPhase: phase => phases.push(phase),
    onUsage: (report, written) => usages.push({ report, written }),
    onTransportFailure: failure => failures.push(failure),
    onPost: () => { posts++; },
    onResponseHeaders: value => { headers = value; },
    streamRetryDelay: 10,
    ...extra,
  });
  const parts = chunks.flatMap(c => c.candidates?.[0]?.content?.parts || []);
  const text = parts.filter(p => typeof p.text === 'string' && !p.thought).map(p => p.text).join('');
  return { chunks, parts, text, outcome, phases, usages, failures, posts, headers };
}

test('responses websocket streams text, reasoning, usage, phases, and tool calls with signatures', TIME_LIMIT, async t => {
  const reasoning = { id: 'rs_test', type: 'reasoning', summary: [], encrypted_content: 'opaque' };
  const priorMessage = messageItem('msg_test', 'Hello world');
  let requestCount = 0;
  const server = await responsesServer(t, {
    onRequest: (event, conn) => {
      requestCount++;
      assert.equal(event.type, 'response.create');
      assert.equal(event.stream, undefined);
      conn.sendEvent({ type: 'response.created', response: { id: 'resp_ws_1', status: 'in_progress' } });
      conn.sendEvent({ type: 'response.output_item.added', output_index: 0, item: { id: 'rs_test', type: 'reasoning' } });
      conn.sendEvent({ type: 'response.reasoning_summary_text.delta', delta: 'thinking', summary_index: 0, content_index: 0, output_index: 0, item_id: 'rs_test', sequence_number: 1 });
      conn.sendEvent({ type: 'response.output_item.added', output_index: 1, item: { id: 'msg_test', type: 'message', role: 'assistant' } });
      conn.sendEvent({ type: 'response.output_text.delta', delta: 'Hello', content_index: 0, output_index: 1, item_id: 'msg_test', sequence_number: 2 });
      conn.sendEvent({ type: 'response.output_text.delta', delta: ' world', content_index: 0, output_index: 1, item_id: 'msg_test', sequence_number: 3 });
      conn.sendEvent({ type: 'response.output_item.added', output_index: 2, item: { id: 'fc_test', type: 'function_call', name: 'read_file' } });
      if (requestCount === 1) {
        conn.sendEvent(completed('resp_ws_1', [
          reasoning, priorMessage,
          { id: 'fc_test', type: 'function_call', call_id: 'call_test', name: 'read_file', arguments: '{"path":"sample.txt"}' },
        ]));
      } else {
        conn.sendEvent(completed('resp_ws_2', [messageItem('msg_done', 'Done')]));
      }
    },
  });
  const connection = { id: 'ws-1', baseUrl: server.baseUrl, apiKey: 'provider-key', model: 'gpt-5.4', wireApi: 'responses' };
  const request = {
    systemInstruction: { parts: [{ text: 'Follow the plan.' }] },
    contents: [{ role: 'user', parts: [{ text: 'Read the sample.' }] }],
    tools: [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } } } }] }],
    toolConfig: { functionCallingConfig: { mode: 'ANY' } },
  };
  const result = await collect(connection, request, { reasoningEffort: 'high' });
  assert.match(result.text, /Hello world/);
  assert.equal(result.parts.some(p => p.thought && p.text === 'thinking'), true);
  const callPart = result.parts.find(p => p.functionCall);
  assert.deepEqual(callPart.functionCall, { id: 'call_test', name: 'read_file', args: { path: 'sample.txt' } });
  assert.equal(typeof callPart.thoughtSignature, 'string');
  assert.equal(result.chunks.some(c => c.candidates?.[0]?.finishReason === 'STOP'), true);
  assert.equal(result.chunks.some(c => c.responseId === 'resp_ws_1' && c.modelVersion === 'gpt-5.4'), true);
  assert.equal(result.usages.length > 0, true);
  assert.equal(result.usages[0].report.totalTokenCount, 15);
  assert.equal(result.usages[0].report.cachedContentTokenCount, 2);
  assert.ok(result.phases.some(p => p.phase === 'thinking'));
  assert.ok(result.phases.some(p => p.phase === 'streaming'));
  assert.ok(result.phases.some(p => p.phase === 'tool-args' && p.toolName === 'read_file'));
  assert.equal(result.headers?.get('x-ws-server'), 'test');
  assert.equal(server.wsConnections.length, 1);
  assert.equal(server.upgradeHeaders[0].authorization, 'Bearer provider-key');
});

test('responses websocket reuses the connection and sends incremental previous_response_id deltas', TIME_LIMIT, async t => {
  const reasoning = { id: 'rs_1', type: 'reasoning', summary: [], encrypted_content: 'opaque' };
  const commentary = messageItem('msg_c', '先读文件。');
  const handlers = [
    (event, conn) => {
      assert.equal(event.previous_response_id, undefined);
      assert.equal(Array.isArray(event.input), true);
      assert.equal(event.input.length, 2);
      conn.sendEvent(completed('resp_1', [reasoning, commentary, {
        id: 'fc_1', type: 'function_call', call_id: 'call_test', name: 'read_file', arguments: '{"path":"sample.txt"}',
      }]));
    },
    (event, conn) => {
      assert.equal(event.previous_response_id, 'resp_1');
      assert.deepEqual(event.input, [{ type: 'function_call_output', call_id: 'call_test', output: '{"content":"sample text"}' }]);
      conn.sendEvent(completed('resp_2', [messageItem('msg_done', 'Done reading.')]));
    },
    (event, conn) => {
      assert.equal(event.previous_response_id, 'resp_2');
      assert.deepEqual(event.input, [{ role: 'user', content: 'Thanks' }]);
      conn.sendEvent(completed('resp_3', [messageItem('msg_3', 'You are welcome.')]));
    },
    (event, conn) => {
      // System prompt changed -> full input without previous_response_id.
      assert.equal(event.previous_response_id, undefined);
      assert.equal(event.input.length > 1, true);
      assert.equal(event.input[0].content, 'Different system prompt.');
      conn.sendEvent(completed('resp_4', [messageItem('msg_4', 'Fresh')]));
    },
  ];
  let step = 0;
  const server = await responsesServer(t, { onRequest: (event, conn) => handlers[step++](event, conn) });
  const connection = { id: 'ws-inc', baseUrl: server.baseUrl, apiKey: 'sk-inc', model: 'gpt-5.4', wireApi: 'responses' };
  const cache = { key: 'agy-lab-ws-inc', session: 'sess-inc' };
  const request1 = {
    systemInstruction: { parts: [{ text: 'Follow the plan.' }] },
    contents: [{ role: 'user', parts: [{ text: 'Read the sample.' }] }],
    tools: [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT', properties: { path: { type: 'STRING' } } } }] }],
    toolConfig: { functionCallingConfig: { mode: 'ANY' } },
  };
  const turn1 = await collect(connection, request1, { reasoningEffort: 'high', cache });
  const call = structuredClone(turn1.parts.find(p => p.functionCall));
  delete call.functionCall.id;
  const request2 = {
    ...request1,
    contents: [...request1.contents, { role: 'model', parts: [{ text: '先读文件。' }] },
      { role: 'model', parts: [call] },
      { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { content: 'sample text' } } }] }],
  };
  const turn2 = await collect(connection, request2, { reasoningEffort: 'high', cache });
  assert.match(turn2.text, /Done reading\./);
  assert.equal(turn2.headers, undefined, 'reused socket must not re-emit stale 101 upgrade headers');
  const request3 = {
    ...request1,
    contents: [...request2.contents, { role: 'model', parts: [{ text: 'Done reading.' }] },
      { role: 'user', parts: [{ text: 'Thanks' }] }],
  };
  const turn3 = await collect(connection, request3, { reasoningEffort: 'high', cache });
  assert.match(turn3.text, /You are welcome\./);
  const request4 = {
    ...request3,
    systemInstruction: { parts: [{ text: 'Different system prompt.' }] },
    contents: [...request3.contents, { role: 'model', parts: [{ text: 'You are welcome.' }] },
      { role: 'user', parts: [{ text: 'One more' }] }],
  };
  const turn4 = await collect(connection, request4, { reasoningEffort: 'high', cache });
  assert.match(turn4.text, /Fresh/);
  assert.equal(server.wsConnections.length, 1);
  assert.equal(server.wsMessages.length, 4);
});

test('responses websocket retries previous_response_not_found once with full input on the same socket', TIME_LIMIT, async t => {
  let step = 0;
  const server = await responsesServer(t, {
    onRequest: (event, conn) => {
      step++;
      if (step === 1) {
        conn.sendEvent(completed('resp_old', [messageItem('msg_1', 'Hi there')]));
      } else if (step === 2) {
        assert.equal(event.previous_response_id, 'resp_old');
        assert.deepEqual(event.input, [{ role: 'user', content: 'Next' }]);
        conn.sendEvent({ type: 'error', status: 400, error: { code: 'previous_response_not_found', message: 'Previous response not found' } });
      } else if (step === 3) {
        assert.equal(event.previous_response_id, undefined);
        assert.equal(event.input.length, 3);
        conn.sendEvent(completed('resp_new', [messageItem('msg_2', 'Second reply')]));
      } else if (step === 4) {
        assert.equal(event.previous_response_id, 'resp_new');
        assert.deepEqual(event.input, [{ role: 'user', content: 'Again' }]);
        conn.sendEvent(completed('resp_3', [messageItem('msg_3', 'Third reply')]));
      }
    },
  });
  const connection = { id: 'ws-404', baseUrl: server.baseUrl, apiKey: 'sk-nf', model: 'gpt-5.4', wireApi: 'responses' };
  const cache = { key: 'agy-lab-ws-nf', session: 'sess-nf' };
  const request1 = { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] };
  await collect(connection, request1, { cache });
  const request2 = {
    ...request1,
    contents: [...request1.contents, { role: 'model', parts: [{ text: 'Hi there' }] }, { role: 'user', parts: [{ text: 'Next' }] }],
  };
  const turn2 = await collect(connection, request2, { cache });
  assert.match(turn2.text, /Second reply/);
  const request3 = {
    ...request1,
    contents: [...request2.contents, { role: 'model', parts: [{ text: 'Second reply' }] }, { role: 'user', parts: [{ text: 'Again' }] }],
  };
  const turn3 = await collect(connection, request3, { cache });
  assert.match(turn3.text, /Third reply/);
  assert.equal(server.wsConnections.length, 1);
  assert.equal(server.wsMessages.length, 4);
});

test('responses websocket falls back to HTTP SSE on 404/426 upgrade rejection, caches unsupported scope, and does not double-count posts', TIME_LIMIT, async t => {
  for (const status of [404, 426]) {
    await t.test(`HTTP ${status}`, TIME_LIMIT, async t => {
      const httpBodies = [];
      const server = await responsesServer(t, {
        rejectStatus: status,
        httpHandler: (req, res, body) => {
          httpBodies.push(JSON.parse(body));
          sseEvents(res, [
            { type: 'response.output_text.delta', delta: 'fallback', content_index: 0, output_index: 0, item_id: 'msg_f', sequence_number: 1 },
            completed('resp_http_' + status, [messageItem('msg_f', 'fallback')]),
          ]);
        },
      });
      const connection = { id: `ws-fb-${status}`, baseUrl: server.baseUrl, apiKey: 'sk-fb', model: 'gpt-5.4', wireApi: 'responses' };
      const request = { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] };
      const first = await collect(connection, request);
      assert.match(first.text, /fallback/);
      assert.equal(server.wsAttempts, 1);
      assert.equal(httpBodies.length, 1);
      assert.equal(first.posts, 1, 'rejected WS upgrade must not count as a post attempt before HTTP fallback');
      assert.equal(first.failures.length, 0, 'unsupported WS probe fallback should not pollute transport failures');
      const second = await collect(connection, request);
      assert.match(second.text, /fallback/);
      assert.equal(server.wsAttempts, 1, 'unsupported WS scope is remembered and skipped');
      assert.equal(httpBodies.length, 2);
      assert.equal(second.posts, 1);
    });
  }
});

test('responses websocket times out on stream idle deadline and aborts dirty connections', TIME_LIMIT, async t => {
  await t.test('idle timeout', TIME_LIMIT, async t => {
    const server = await responsesServer(t, {
      onRequest: (event, conn) => {
        conn.sendEvent({ type: 'response.created', response: { id: 'resp_idle', status: 'in_progress' } });
        conn.sendEvent({ type: 'response.output_text.delta', delta: 'partial', content_index: 0, output_index: 0, item_id: 'msg_i', sequence_number: 1 });
        // Never complete; client must hit idle deadline.
      },
    });
    const connection = { id: 'ws-idle', baseUrl: server.baseUrl, apiKey: 'sk-idle', model: 'gpt-5.4', wireApi: 'responses' };
    const chunks = [];
    await assert.rejects(collect(connection, { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }, {
      idleTimeoutMs: 80, streamRetries: 0, onChunk: chunk => chunks.push(chunk),
    }), error => error.code === 'MODEL_STREAM_IDLE_TIMEOUT' && /format=WS/.test(error.message));
    assert.ok(chunks.length > 0);
    const deadline = Date.now() + 1000;
    while (server.openSockets.size > 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10));
    }
    assert.equal(server.openSockets.size, 0);
    assert.equal(server.wsConnections.length, 1);
  });

  await t.test('abort signal', TIME_LIMIT, async t => {
    const server = await responsesServer(t, {
      onRequest: () => { /* stall */ },
    });
    const connection = { id: 'ws-abort', baseUrl: server.baseUrl, apiKey: 'sk-abort', model: 'gpt-5.4', wireApi: 'responses' };
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('cancelled-by-user')), 40);
    await assert.rejects(collect(connection, { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }, {
      signal: controller.signal, streamRetries: 0,
    }), /cancelled-by-user/);
    const deadline = Date.now() + 1000;
    while (server.openSockets.size > 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10));
    }
    assert.equal(server.openSockets.size, 0);
    assert.equal(server.wsMessages.length, 1, 'aborted request is not replayed');
  });
});

test('responses websocket isolates api keys and siwc accounts and clears idle sockets on reset', TIME_LIMIT, async t => {
  const server = await responsesServer(t, {
    onRequest: (event, conn) => conn.sendEvent(completed('resp_' + server.wsMessages.length, [messageItem('msg', 'ok')])),
  });
  const makeConn = apiKey => ({ id: 'ws-iso', baseUrl: server.baseUrl, apiKey, model: 'gpt-5.4', wireApi: 'responses' });
  const request = { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] };
  const cache = { key: 'agy-lab-ws-iso', session: 'sess-iso' };
  await collect(makeConn('key-A'), request, { cache });
  await collect(makeConn('key-B'), request, { cache });
  await collect(makeConn('key-A'), request, { cache });
  assert.equal(server.wsConnections.length, 2);
  assert.deepEqual(server.upgradeHeaders.map(h => h.authorization), ['Bearer key-A', 'Bearer key-B']);
  assert.equal(server.wsMessages.length, 3);

  resetIdleResponsesWs();
  const closeDeadline = Date.now() + 1000;
  while (server.openSockets.size > 0 && Date.now() < closeDeadline) await new Promise(r => setTimeout(r, 10));
  assert.equal(server.openSockets.size, 0);
  await collect(makeConn('key-A'), request, { cache });
  assert.equal(server.wsConnections.length, 3);

  // SIWC account isolation and siwc endpoint URL.
  const siwcServer = await responsesServer(t, {
    onRequest: (event, conn) => conn.sendEvent(completed('resp_siwc_' + siwcServer.wsMessages.length, [messageItem('msg', 'ok')])),
  });
  const seenUrls = [];
  const connectWsFn = (url, opts) => {
    seenUrls.push(url);
    return connectWebSocket(`ws://${siwcServer.authority}/v1/responses`, opts);
  };
  const payload = { model: 'gpt-5.4', input: [{ role: 'user', content: 'Hi' }], store: false, stream: true };
  for (const acct of ['acct-1', 'acct-2']) {
    await generateResponsesWebSocket({
      connection: { authType: 'siwc', siwcAccountId: acct, apiKey: `tok-${acct}`, model: 'gpt-5.4' },
      payload, session: 'siwc-sess', openai: true, allowPlainReasoning: false, subscription: true,
      onChunk: async () => {}, connectWsFn, streamRetries: 0,
    });
  }
  assert.equal(siwcServer.wsConnections.length, 2);
  assert.deepEqual(seenUrls, ['wss://api.openai.com/v1/responses', 'wss://api.openai.com/v1/responses']);
  assert.deepEqual(siwcServer.upgradeHeaders.map(h => h.authorization), ['Bearer tok-acct-1', 'Bearer tok-acct-2']);
  assert.deepEqual(siwcServer.upgradeHeaders.map(h => h['session-id']), ['siwc-sess', 'siwc-sess']);
});

test('responses websocket downgrades rejected reasoning.summary once per scope', TIME_LIMIT, async t => {
  const server = await responsesServer(t, {
    onRequest: (event, conn) => {
      if (event.reasoning?.summary) {
        conn.sendEvent({
          type: 'error', status: 400,
          error: { code: 'invalid_request_error', param: 'reasoning.summary', message: "Unsupported parameter: 'reasoning.summary'" },
        });
        return;
      }
      conn.sendEvent(completed('resp_ok_' + server.wsMessages.length, [messageItem('msg', 'downgraded ok')]));
    },
  });
  const connection = { id: 'ws-cap', baseUrl: server.baseUrl, apiKey: 'sk-cap', model: 'gpt-5.4', wireApi: 'responses' };
  const request = { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] };
  const first = await collect(connection, request, { reasoningEffort: 'high' });
  assert.match(first.text, /downgraded ok/);
  assert.equal(server.wsMessages.length, 2);
  assert.deepEqual(server.wsMessages[0].reasoning, { effort: 'high', summary: 'auto' });
  assert.deepEqual(server.wsMessages[1].reasoning, { effort: 'high' });
  assert.deepEqual(server.wsMessages[1].include, ['reasoning.encrypted_content']);
  const second = await collect(connection, request, { reasoningEffort: 'high' });
  assert.match(second.text, /downgraded ok/);
  assert.equal(server.wsMessages.length, 3);
  assert.deepEqual(server.wsMessages[2].reasoning, { effort: 'high' });
  assert.equal(server.wsConnections.length, 1);
});

test('responses websocket retries pre-output server_error, marks post-output server_error transient, and records wire diagnostics', TIME_LIMIT, async t => {
  await t.test('pre-output server_error retries on fresh socket and populates wire observer', TIME_LIMIT, async t => {
    let attempt = 0;
    const server = await responsesServer(t, {
      onRequest: (_event, conn) => {
        attempt++;
        if (attempt === 1) {
          conn.sendEvent({
            type: 'response.failed',
            status: 500,
            response: { status: 'failed', error: { code: 'server_error', message: 'Network connection lost.' } },
          });
          return;
        }
        conn.sendEvent({ type: 'response.output_text.delta', delta: 'recovered', content_index: 0, output_index: 0, item_id: 'msg_r', sequence_number: 1 });
        conn.sendEvent(completed('resp_rec', [messageItem('msg_r', 'recovered')]));
      },
    });
    const observeWire = createWireCacheObserver();
    const trace = { generations: 1, postAttempts: 0 };
    const wire = observeWire(trace, 'ws-wire-scope');
    const connection = { id: 'ws-se-pre', baseUrl: server.baseUrl, apiKey: 'sk-se', model: 'gpt-5.4', wireApi: 'responses' };
    const result = await collect(connection, { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }, {
      wire,
      onPost: () => { trace.postAttempts++; wire.post(); },
      onResponseHeaders: headers => { wire.headers(headers); },
      onUsage: report => { wire.usage(report); },
      onChunk: chunk => { wire.chunk(chunk); },
    });
    wire.finish();
    assert.equal(attempt, 2);
    assert.equal(server.wsConnections.length, 2, 'failed socket must not be reused after server_error');
    assert.equal(trace.wire?.length, 2);
    assert.equal(trace.wire[1].protocol, 'responses');
    assert.equal(trace.wire[1].terminalCachedTokens, 2);
    assert.equal(trace.wire[1].visibleOutput, true);
    assert.ok(result.failures.some(f => f.stage === 'response_stream' && f.retry === 'stream_reset'));
  });

  await t.test('post-output server_error does not retry and flags transientStreamFailure', TIME_LIMIT, async t => {
    let attempt = 0;
    const server = await responsesServer(t, {
      onRequest: (_event, conn) => {
        attempt++;
        conn.sendEvent({ type: 'response.output_text.delta', delta: 'partial', content_index: 0, output_index: 0, item_id: 'msg_p', sequence_number: 1 });
        conn.sendEvent({
          type: 'error',
          status: 500,
          error: { code: 'server_error', message: 'Upstream dropped.' },
        });
      },
    });
    const connection = { id: 'ws-se-post', baseUrl: server.baseUrl, apiKey: 'sk-se2', model: 'gpt-5.4', wireApi: 'responses' };
    await assert.rejects(
      collect(connection, { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] }),
      error => error.transientStreamFailure === true && /code=server_error/.test(error.message),
    );
    assert.equal(attempt, 1);
  });
});

test('HTTP fallback shares the remaining WS send budget after two dropped generations', TIME_LIMIT, async t => {
  let httpPosts = 0;
  const server = await responsesServer(t, {
    rejectStatus: attempt => attempt > 2 ? 426 : undefined,
    onRequest: (_, conn) => conn.close(),
    httpHandler: (_, res) => {
      httpPosts++;
      sseEvents(res, [{ type: 'error', error: { code: 'server_error' } }]);
    },
  });
  const connection = { baseUrl: server.baseUrl, model: 'test', wireApi: 'responses' };
  await assert.rejects(collect(connection, { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] }), /server_error/);
  assert.equal(server.wsMessages.length, 2);
  assert.equal(httpPosts, 1);
});

test('missing previous response cannot replay beyond the deadline', TIME_LIMIT, async t => {
  const server = await responsesServer(t, {
    onRequest(event, conn) {
      if (event.previous_response_id) {
        conn.sendEvent({ type: 'error', status: 400, error: { code: 'previous_response_not_found' } });
      } else {
        conn.sendEvent(completed('resp_old', [messageItem('m', 'Hi')]));
      }
    },
  });
  const connection = { baseUrl: server.baseUrl, model: 'test', wireApi: 'responses' };
  const contents = [{ role: 'user', parts: [{ text: 'Hello' }] }];
  await collect(connection, { contents });
  contents.push({ role: 'model', parts: [{ text: 'Hi' }] }, { role: 'user', parts: [{ text: 'Next' }] });
  await assert.rejects(collect(connection, { contents }, { canRetryStream: () => false }), /previous_response_not_found/);
  assert.equal(server.wsMessages.length, 2);
});

test('route reset retires both busy and still opening sockets without closing current requests', async () => {
  const pool = createResponsesWsPool();
  const open = async () => ({ readyState: 1, close() { this.readyState = 3; } });
  const busy = await pool.acquire('busy', open);
  const pending = pool.acquire('opening', open);
  pool.resetIdle();
  for (const old of [busy, await pending]) {
    assert.equal(old.ws.readyState, 1);
    pool.release(old);
    assert.equal(old.ws.readyState, 3);
    const fresh = await pool.acquire(old.key, open);
    assert.notEqual(fresh.ws, old.ws);
    pool.release(fresh);
  }
  pool.resetIdle();
});

test('idle Responses sockets allow CLI exit but keep a reused request alive', TIME_LIMIT, async t => {
  const server = await responsesServer(t, {
    onRequest: (_, conn) => conn.sendEvent(completed('resp_ok', [messageItem('msg', 'Done')])),
  });
  const run = require('node:util').promisify(require('node:child_process').execFile);
  const script = `
    const { generateResponses } = require(process.argv[1]);
    const connection = { baseUrl: process.argv[2], model: 'test', wireApi: 'responses' };
    const request = { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] };
    const send = () => generateResponses({ connection, request, cache: { session: 'cli-exit' }, onChunk() {} });
    send().then(send).then(() => console.log('complete'));
  `;
  const { stdout } = await run(process.execPath, [
    '-e', script, require.resolve('../lab/responses.cjs'), server.baseUrl,
  ], { timeout: 5000 });
  assert.equal(stdout.trim(), 'complete');
  assert.equal(server.wsConnections.length, 1);
  assert.equal(server.wsMessages.length, 2);
});

test('Responses does not downgrade and resend after WebSocket output', TIME_LIMIT, async t => {
  const server = await responsesServer(t, {
    onRequest: (_, conn) => {
      conn.sendEvent({ type: 'response.output_text.delta', delta: 'partial', output_index: 0, content_index: 0 });
      conn.sendEvent({ type: 'error', status: 400, error: {
        code: 'invalid_request_error', param: 'reasoning.summary', message: 'Unsupported parameter: reasoning.summary',
      } });
    },
  });
  const connection = { baseUrl: server.baseUrl, model: 'gpt-5.4', wireApi: 'responses' };
  const request = { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] };
  const chunks = [];
  await assert.rejects(collect(connection, request, {
    reasoningEffort: 'high', onChunk: chunk => chunks.push(chunk),
  }), error => error.httpStatus === 400);
  assert.equal(chunks.length, 1);
  assert.equal(server.wsMessages.length, 1);
});

test('responses websocket terminates immediately on response.cancelled without waiting for idle timeout', TIME_LIMIT, async t => {
  const server = await responsesServer(t, {
    onRequest: (_event, conn) => {
      conn.sendEvent({ type: 'response.created', response: { id: 'resp_cancel', status: 'in_progress' } });
      conn.sendEvent({ type: 'response.cancelled', response: { id: 'resp_cancel', status: 'cancelled' } });
    },
  });
  const connection = { baseUrl: server.baseUrl, model: 'gpt-5.4', wireApi: 'responses' };
  await assert.rejects(
    collect(connection, { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] }, { idleTimeoutMs: 60_000 }),
    error => /did not complete: cancelled/.test(error.message) && /last_event=response\.cancelled/.test(error.message),
  );
  assert.equal(server.wsMessages.length, 1);
});

test('responses websocket pool evicts closed idle sockets and retries unwritable sockets', TIME_LIMIT, async () => {
  const { EventEmitter } = require('node:events');
  const pool = createResponsesWsPool({ maxSockets: 1 });
  const closed = [];
  const makeWs = name => Object.assign(new EventEmitter(), {
    name,
    readyState: 1,
    socket: { destroyed: false, readableEnded: false, writable: true, ref() {}, unref() {} },
    close() { this.readyState = 3; closed.push(name); this.emit('close', 1000, ''); },
    terminate() { this.readyState = 3; closed.push(name); this.emit('close', 1006, ''); },
  });
  const first = await pool.acquire('k1', async () => makeWs('first'));
  pool.release(first, { reusable: true });
  first.ws.readyState = 3;
  first.ws.emit('close', 1006, '');
  const second = await pool.acquire('k2', async () => makeWs('second'));
  pool.release(second, { reusable: true });
  assert.deepEqual(closed, [], 'already-closed idle socket should be evicted without closing healthy sockets');
  second.ws.socket.writable = false;
  const third = await pool.acquire('k2', async () => makeWs('third'));
  assert.equal(third.ws.name, 'third');
  pool.release(third, { reusable: false });
  pool.resetIdle();
});

test('responses websocket heartbeat, pre-reuse probe, and dual-clock rotation recover dead or aged sockets', TIME_LIMIT, async () => {
  const { EventEmitter } = require('node:events');
  const { socketAge, probeWsSocket, startWsHeartbeat } = require('../lab/responses-ws-health.cjs');

  let wall = 1_000_000;
  let mono = 10_000;
  const pool = createResponsesWsPool({
    maxAgeMs: 50 * 60_000,
    hardAgeMs: 60 * 60_000,
    probeIdleMs: 30_000,
    pongTimeoutMs: 40,
    pingIntervalMs: 25,
    now: () => wall,
    monoNow: () => mono,
  });

  const makeMockWs = (name, { answerPong = true } = {}) => {
    const ws = Object.assign(new EventEmitter(), {
      name,
      readyState: 1,
      pings: 0,
      socket: { destroyed: false, readableEnded: false, writable: true, ref() {}, unref() {} },
      ping() {
        this.pings++;
        if (answerPong) setImmediate(() => this.emit('pong'));
      },
      close() { this.readyState = 3; this.emit('close', 1000, ''); },
      terminate() { this.readyState = 3; this.emit('close', 1006, ''); },
    });
    return ws;
  };

  // Pre-reuse probe succeeds after idle > 30s when pong arrives.
  const first = await pool.acquire('k1', async () => makeMockWs('ws-1', { answerPong: true }), { enableHeartbeat: true });
  pool.release(first, { reusable: true });
  wall += 35_000;
  mono += 35_000;
  const reused = await pool.acquire('k1', async () => makeMockWs('ws-unused'), { enableHeartbeat: true });
  assert.equal(reused.ws.name, 'ws-1');
  assert.equal(reused.acquisition.state, 'reused');
  assert.ok(reused.ws.pings >= 1);

  // Silent blackhole (no pong) fails probe and opens a fresh socket.
  reused.ws.ping = function () { this.pings++; };
  pool.release(reused, { reusable: true });
  wall += 35_000;
  mono += 35_000;
  const replaced = await pool.acquire('k1', async () => makeMockWs('ws-2', { answerPong: true }), { enableHeartbeat: true });
  assert.equal(replaced.ws.name, 'ws-2');
  assert.equal(replaced.acquisition.cause, 'health-check-failed');

  // Dual-clock age detects sleep/clock skew and 50-minute planned rotation.
  wall += 51 * 60_000;
  const age = socketAge(replaced, { now: () => wall, monoNow: () => mono });
  assert.equal(age.skewed, true);
  assert.ok(age.effectiveAge >= 50 * 60_000);
  pool.release(replaced, { reusable: true });
  assert.equal(replaced.ws.readyState, 3, 'aged socket must retire at response boundary');

  // Direct heartbeat and probe helpers terminate blackholed sockets promptly.
  const deadWs = makeMockWs('dead', { answerPong: false });
  assert.equal(await probeWsSocket(deadWs, 30), false);
  let unhealthy = false;
  const stop = startWsHeartbeat(deadWs, { intervalMs: 15, pongTimeoutMs: 25, onUnhealthy: () => { unhealthy = true; } });
  await new Promise(resolve => setTimeout(resolve, 90));
  stop();
  assert.equal(unhealthy, true);
  pool.resetIdle();
});

test('responses websocket cooldown skips repeated handshakes, allows single prober, and resets on idle clear', TIME_LIMIT, async () => {
  const { createWsCooldown } = require('../lab/responses-ws-health.cjs');
  let now = 1000;
  const cooldown = createWsCooldown({ baseMs: 30_000, maxMs: 300_000, now: () => now });
  assert.deepEqual(cooldown.tryEnter('s1'), { allowed: true, probing: false });
  cooldown.recordFailure('s1');
  assert.deepEqual(cooldown.tryEnter('s1'), { allowed: false, probing: false });
  now += 30_000;
  assert.deepEqual(cooldown.tryEnter('s1'), { allowed: true, probing: true });
  // While one prober is active, concurrent callers fall back to HTTP.
  assert.deepEqual(cooldown.tryEnter('s1'), { allowed: false, probing: false });
  cooldown.recordFailure('s1');
  now += 59_000;
  assert.deepEqual(cooldown.tryEnter('s1'), { allowed: false, probing: false });
  now += 1_000;
  assert.deepEqual(cooldown.tryEnter('s1'), { allowed: true, probing: true });
  cooldown.recordSuccess('s1');
  assert.deepEqual(cooldown.tryEnter('s1'), { allowed: true, probing: false });
  cooldown.recordFailure('s1');
  cooldown.resetAll();
  assert.deepEqual(cooldown.tryEnter('s1'), { allowed: true, probing: false });
});

test('handshake rejection cooldown expires on demand with one recovery probe', async () => {
  const { createWsCooldown } = require('../lab/responses-ws-health.cjs');
  for (const status of [400, 401, 403, 404, 405, 426, 429, 501, 502, 503, 504, 'EPROTO']) {
    let now = 0;
    let attempts = 0;
    const cooldown = createWsCooldown({ now: () => now });
    const send = () => generateResponsesWebSocket({
      connection: { baseUrl: 'https://example.test/v1', model: 'test' },
      payload: { input: [] }, session: 's', pool: createResponsesWsPool(), cooldown,
      async connectWsFn() {
        attempts++;
        const details = status === 'EPROTO' ? { code: status } : { upgradeRejected: true, httpStatus: status };
        throw Object.assign(new Error('upgrade failed'), details);
      },
    });
    const delay = [404, 405, 426, 501].includes(status) ? 3_600_000 : 30_000;
    await assert.rejects(send(), { wsFallbackable: true });
    now = delay - 1;
    await assert.rejects(send(), { wsCooldown: true });
    now++;
    await Promise.all([
      assert.rejects(send(), /upgrade failed/),
      assert.rejects(send(), { wsCooldown: true }),
    ]);
    assert.equal(attempts, 2, String(status));
  }
});

test('route reset clears an unsupported handshake and retries WebSocket on the next request', TIME_LIMIT, async t => {
  const server = await responsesServer(t, {
    rejectStatus: attempt => attempt === 1 ? 404 : undefined,
    httpHandler: (_, res) => sseEvents(res, [completed('http', [messageItem('m', 'HTTP')])]),
    onRequest: (_, conn) => conn.sendEvent(completed('ws', [messageItem('m', 'WS')])),
  });
  const connection = { baseUrl: server.baseUrl, model: 'test', wireApi: 'responses' };
  const request = { contents: [{ role: 'user', parts: [{ text: 'Hi' }] }] };
  assert.equal((await collect(connection, request)).text, 'HTTP');
  assert.equal((await collect(connection, request)).text, 'HTTP');
  assert.equal(server.wsAttempts, 1);
  resetIdleResponsesWs();
  assert.equal((await collect(connection, request)).text, 'WS');
  assert.equal(server.wsAttempts, 2);
});

test('responses websocket recovers websocket_connection_limit_reached before output and records wire transport', TIME_LIMIT, async t => {
  let attempt = 0;
  const server = await responsesServer(t, {
    onRequest: (_event, conn) => {
      attempt++;
      if (attempt === 1) {
        conn.sendEvent({
          type: 'error',
          status: 400,
          error: { code: 'websocket_connection_limit_reached', message: 'Connection duration limit reached.' },
        });
        return;
      }
      conn.sendEvent(completed('resp_limit_ok', [messageItem('m1', 'Recovered after limit')]));
    },
  });
  const observeWire = createWireCacheObserver();
  const trace = { generations: 1, postAttempts: 0 };
  const wire = observeWire(trace, 'ws-limit-scope');
  const connection = { id: 'ws-limit', baseUrl: server.baseUrl, apiKey: 'sk-lim', model: 'gpt-5.4', wireApi: 'responses' };
  let text = '';
  await collect(connection, { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] }, {
    wire,
    onPost: () => { trace.postAttempts++; wire.post(); },
    onChunk: chunk => {
      wire.chunk(chunk);
      for (const part of chunk.candidates?.[0]?.content?.parts || []) {
        if (!part.thought && part.text) text += part.text;
      }
    },
    onUsage: report => { wire.usage(report); },
  });
  wire.finish();
  assert.equal(attempt, 2);
  assert.equal(server.wsConnections.length, 2);
  assert.match(text, /Recovered after limit/);
  assert.equal(trace.wire[0].transport, 'ws-full');
  assert.equal(trace.wire[1].transport, 'ws-full');
  assert.equal(trace.wire[1].wsConnection, 'new');
});

test('independent calls without cache.session bypass WebSocket and go straight to HTTP', TIME_LIMIT, async t => {
  let httpCalls = 0;
  const server = await responsesServer(t, {
    onRequest: () => { throw new Error('WebSocket should not be used without session'); },
    httpHandler: (_req, res) => {
      httpCalls++;
      sseEvents(res, [completed('resp_http', [messageItem('m', 'HTTP direct')])]);
    },
  });
  const connection = { id: 'ws-nosess', baseUrl: server.baseUrl, apiKey: 'sk-ns', model: 'gpt-5.4', wireApi: 'responses' };
  const result = await collect(connection, { contents: [{ role: 'user', parts: [{ text: 'Title?' }] }] }, {
    cache: { key: 'agy-lab-no-session', session: undefined },
  });
  assert.equal(httpCalls, 1);
  assert.equal(server.wsConnections.length, 0);
  assert.match(result.text, /HTTP direct/);
});

test('SIWC token rotation retires stale idle sockets and frame stream enforces queued byte limit', TIME_LIMIT, async t => {
  const { createWsFrameStream, poolGroupFor, poolKeyFor } = require('../lab/responses-ws-state.cjs');
  const { createIdleDeadline } = require('../lab/provider-transport.cjs');
  const { EventEmitter } = require('node:events');

  const pool = createResponsesWsPool();
  const closed = [];
  const makeWs = tok => Object.assign(new EventEmitter(), {
    tok, readyState: 1,
    socket: { destroyed: false, readableEnded: false, writable: true, ref() {}, unref() {} },
    close() { this.readyState = 3; closed.push(tok); this.emit('close', 1000, ''); },
    terminate() { this.readyState = 3; closed.push(tok); this.emit('close', 1006, ''); },
  });
  const baseConn = { authType: 'siwc', siwcAccountId: 'acct-rot', model: 'gpt-5.4' };
  const group = poolGroupFor(baseConn, 'wss://api.openai.com/v1/responses', 'sess-1');
  const k1 = poolKeyFor({ ...baseConn, apiKey: 'tok-1' }, 'wss://api.openai.com/v1/responses', 'sess-1');
  const k2 = poolKeyFor({ ...baseConn, apiKey: 'tok-2' }, 'wss://api.openai.com/v1/responses', 'sess-1');
  const e1 = await pool.acquire(k1, async () => makeWs('tok-1'), { group });
  pool.release(e1, { reusable: true });
  const e2 = await pool.acquire(k2, async () => makeWs('tok-2'), { group });
  assert.deepEqual(closed, ['tok-1'], 'token rotation should immediately close stale idle socket');
  pool.release(e2, { reusable: false });

  // Frame stream byte buffer cap prevents unbounded memory growth.
  const ws = makeWs('cap');
  const stream = createWsFrameStream(ws, { signal: undefined, providerIdle: createIdleDeadline(5000), idleTimeoutMs: 5000, maxQueuedBytes: 32 });
  ws.emit('message', 'x'.repeat(40), false);
  ws.emit('message', 'late frame', false);
  await assert.rejects(async () => {
    for await (const _frame of stream) assert.fail('must not emit frames after overflow');
  }, error => error.code === 'EPROTO' && /buffer exceeded/i.test(error.message));
  t.after(() => pool.resetIdle());
});
