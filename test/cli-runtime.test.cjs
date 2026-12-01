'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const test = require('node:test');
const { startCliRuntime } = require('../lab/cli-runtime.cjs');
const run = promisify(execFile);

function stateDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lab-cli-runtime-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function serve(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close() {
      server.closeAllConnections();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

function events(items) {
  return items.map(item => `data: ${JSON.stringify(item)}\n\n`).join('') + 'data: [DONE]\n\n';
}

async function separateRuntime(t, state, connection) {
  const script = `
    const { startCliRuntime } = require(process.env.AGY_RUNTIME_MODULE);
    const connection = JSON.parse(process.env.AGY_FIXTURE_CONNECTION);
    startCliRuntime({
      listConnections: () => [connection],
      getConnection: async () => connection,
    }, process.env.AGY_FIXTURE_STATE).then(runtime => {
      process.send({ port: runtime.port, key: runtime.key });
      process.once('message', () => runtime.close().then(() => process.exit(0)));
    }).catch(error => {
      console.error(error.message);
      process.exit(1);
    });
  `;
  const child = spawn(process.execPath, ['-e', script], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: {
      AGY_RUNTIME_MODULE: path.resolve(__dirname, '../lab/cli-runtime.cjs'),
      AGY_FIXTURE_CONNECTION: JSON.stringify(connection),
      AGY_FIXTURE_STATE: state,
    },
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const [runtime] = await Promise.race([
    once(child, 'message'),
    once(child, 'exit').then(([code]) => { throw new Error('Runtime process exited: ' + code); }),
  ]);
  runtime.close = async () => {
    const exited = once(child, 'exit');
    child.send('close');
    const [code] = await exited;
    assert.equal(code, 0);
  };
  return runtime;
}

function replyParts(stream) {
  return stream.trim().split(/\r?\n\r?\n/).map(event => JSON.parse(event.slice(6)))
    .flatMap(event => event.candidates?.[0]?.content?.parts || []);
}

test('independent CLI runtime uses its configured provider for tool calls', async t => {
  const state = stateDirectory(t);
  const calls = [];
  const provider = await serve(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    calls.push({ headers: req.headers, body: JSON.parse(Buffer.concat(bytes)) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (calls.length === 1) {
      res.end(events([
        { choices: [{ index: 0, delta: { tool_calls: [{
          index: 0, id: 'call_read', function: { name: 'read_file', arguments: '{"Path":"fixture.txt"}' },
        }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ]));
      return;
    }
    res.end(events([
      { choices: [{ index: 0, delta: { content: 'Received file contents' }, finish_reason: 'stop' }] },
    ]));
  });
  t.after(() => provider.close());
  const connection = {
    id: '12345678-abcd-4000-8000-123456789abc',
    model: 'runtime-test',
    baseUrl: provider.url + '/v1',
    apiKey: 'fixture-provider-key',
  };
  const runtime = await startCliRuntime({
    listConnections: () => [connection],
    getConnection: async id => {
      assert.equal(id, connection.id);
      return connection;
    },
  }, state);
  t.after(() => runtime.close());
  const endpoint = `http://127.0.0.1:${runtime.port}`;
  const headers = { 'x-goog-api-key': runtime.key };
  assert.equal((await fetch(endpoint + '/models')).status, 401);
  const catalogue = await fetch(endpoint + '/models', { headers }).then(response => response.json());
  assert.equal(catalogue.models[0].id, 'agy-ext-12345678abcd');
  const generate = contents => fetch(endpoint + '/v1beta/models/agy-ext-12345678abcd:streamGenerateContent', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      contents,
      tools: [{ functionDeclarations: [{ name: 'read_file', parameters: { type: 'OBJECT' } }] }],
    }),
  }).then(response => response.text());
  const input = { role: 'user', parts: [{ text: 'Read the file' }] };
  const [call] = replyParts(await generate([input]));
  assert.equal(call.functionCall.name, 'read_file');
  const output = { role: 'user', parts: [{ functionResponse: {
    id: 'call_read', name: 'read_file', response: { text: 'fixture contents' },
  } }] };
  assert.match(await generate([input, { role: 'model', parts: [call] }, output]), /Received file contents/);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.messages.at(-1).content, '{"text":"fixture contents"}');
  assert.equal(calls[0].headers.authorization, 'Bearer fixture-provider-key');
  assert.equal(calls[0].headers['x-goog-api-key'], undefined);
});

test('closing the runtime cancels an active provider request', async t => {
  const state = stateDirectory(t);
  let notifyClosed;
  const providerClosed = new Promise(resolve => { notifyClosed = resolve; });
  const provider = await serve(async (req, res) => {
    for await (const _ of req) { /* Consume the request before starting the stream. */ }
    res.once('close', notifyClosed);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(events([{ choices: [{ index: 0, delta: { content: 'partial' } }] }]).replace('data: [DONE]\n\n', ''));
  });
  t.after(() => provider.close());
  const connection = { id: '12345678-abcd', model: 'runtime-test', baseUrl: provider.url + '/v1' };
  const runtime = await startCliRuntime({ listConnections: () => [connection], getConnection: async () => connection }, state);
  const endpoint = `http://127.0.0.1:${runtime.port}/v1beta/models/agy-ext-12345678abcd:streamGenerateContent`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'x-goog-api-key': runtime.key },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }),
  });
  const reader = response.body.getReader();
  await reader.read();
  const unfinished = assert.rejects(reader.read());
  await runtime.close();
  await unfinished;
  await providerClosed;
  await assert.rejects(fetch(endpoint));
});

test('concurrent CLI runtimes persist independent reasoning and restore it after restart', async t => {
  const state = stateDirectory(t);
  const calls = [];
  const provider = await serve(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    calls.push(JSON.parse(Buffer.concat(bytes)));
    const index = calls.length;
    const output = index <= 2 ? [
      { type: 'reasoning', encrypted_content: 'private-reasoning-' + index },
      { type: 'function_call', call_id: 'call_' + index, name: 'read_file', arguments: '{"Path":"fixture.txt"}' },
    ] : [];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(events([
      { type: 'response.completed', response: { status: 'completed', output } },
    ]));
  });
  t.after(() => provider.close());
  const connection = { id: '12345678-abcd', model: 'runtime-test', baseUrl: provider.url + '/v1', wireApi: 'responses' };
  const [first, second] = await Promise.all([
    separateRuntime(t, state, connection),
    separateRuntime(t, state, connection),
  ]);
  const send = (runtime, contents) => fetch(
    `http://127.0.0.1:${runtime.port}/v1beta/models/agy-ext-12345678abcd:streamGenerateContent`,
    { method: 'POST', headers: { 'x-goog-api-key': runtime.key }, body: JSON.stringify({ contents }) },
  ).then(response => response.text());
  const user = { role: 'user', parts: [{ text: 'Read a file' }] };
  const [firstResponse, secondResponse] = await Promise.all([send(first, [user]), send(second, [user])]);
  const [firstCall] = replyParts(firstResponse);
  const [secondCall] = replyParts(secondResponse);
  assert.notEqual(firstCall.thoughtSignature, secondCall.thoughtSignature);
  await Promise.all([first.close(), second.close()]);

  const resumed = await separateRuntime(t, state, connection);
  for (const [index, call] of [firstCall, secondCall].entries()) {
    const callNumber = Number(call.functionCall.id.split('_').at(-1));
    const result = { role: 'user', parts: [{ functionResponse: {
      id: call.functionCall.id, name: 'read_file', response: { text: 'file contents' },
    } }] };
    await send(resumed, [user, { role: 'model', parts: [call] }, result]);
    assert.ok(calls[index + 2].input.some(item =>
      item.type === 'reasoning' && item.encrypted_content === 'private-reasoning-' + callNumber));
  }
  assert.equal(fs.readdirSync(path.join(state, 'signatures')).length, 2);
  await resumed.close();
});

test('official CLI executes a tool within the independent runtime', {
  skip: !process.env.AGY_TEST_CLI || process.platform === 'win32', timeout: 45000,
}, async t => {
  const state = stateDirectory(t);
  const fixture = path.join(state, 'fixture.txt');
  fs.writeFileSync(fixture, 'standalone cli file');
  const calls = [];
  const provider = await serve(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    calls.push(JSON.parse(Buffer.concat(bytes)));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (calls.length === 1) {
      const tool = { index: 0, id: 'call_read', function: {
        name: 'read_file', arguments: JSON.stringify({ Path: fixture }),
      } };
      res.end(events([
        { choices: [{ index: 0, delta: { tool_calls: [tool] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ]));
    } else {
      res.end(events([{ choices: [{ index: 0, delta: { content: 'STANDALONE_CLI_OK' }, finish_reason: 'stop' }] }]));
    }
  });
  t.after(() => provider.close());
  const connection = { id: '12345678-abcd', model: 'runtime-test', baseUrl: provider.url + '/v1' };
  const runtime = await startCliRuntime({ listConnections: () => [connection], getConnection: async () => connection }, state);
  t.after(() => runtime.close());
  const id = 'agy-ext-12345678abcd';
  const config = path.join(state, 'settings.json');
  fs.writeFileSync(config, JSON.stringify({
    modelProvider: 'gemini',
    customModelsConfig: { customModels: {
      [id]: { modelName: `gemini-api://127.0.0.1:${runtime.port}/models/${id}`, label: 'Runtime test' },
    } },
  }));
  const env = {
    PATH: process.env.PATH, HOME: state, TMPDIR: state, USERPROFILE: state,
    NO_PROXY: '127.0.0.1,localhost', HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
    GEMINI_API_KEY: runtime.key, GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${runtime.port}`,
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  };
  const args = ['--gemini_dir', path.join(state, 'gemini'), '--app_data_dir', 'agy-lab-cli',
    '--settings', config, '--model', id, '-p', 'Read fixture.txt'];
  const { stdout } = await run(process.env.AGY_TEST_CLI, args, { cwd: state, env, timeout: 30000 });
  assert.match(stdout, /STANDALONE_CLI_OK/);
  assert.equal(calls.length, 2);
  assert.match(JSON.stringify(calls[1].messages), /standalone cli file/);
});
