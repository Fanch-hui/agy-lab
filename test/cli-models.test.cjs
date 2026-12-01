'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');
const { openCliConnections } = require('../lab/cli-config.cjs');
const { createKeyringEncryption } = require('../lab/cli-keyring.cjs');
const { runChatgptCommand } = require('../lab/cli-chatgpt.cjs');
const { createModelCatalog, runDiscoverCommand } = require('../lab/cli-models.cjs');

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lab-cli-models-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function memoryBackend() {
  const store = { writes: 0 };
  return {
    store,
    read: () => store.value,
    write(value) {
      store.writes++;
      store.value = value;
    },
  };
}

test('keychain encryption creates one key, round-trips and rejects tampering', () => {
  const backend = memoryBackend();
  const encryption = createKeyringEncryption('/unused', backend);
  const sealed = encryption.encrypt('refresh-token-fixture');
  assert.doesNotMatch(sealed.toString('latin1'), /refresh-token-fixture/);
  assert.equal(encryption.decrypt(sealed), 'refresh-token-fixture');
  const again = createKeyringEncryption('/unused', backend);
  assert.equal(again.decrypt(sealed), 'refresh-token-fixture');
  assert.equal(backend.store.writes, 1);
  sealed[sealed.length - 1] ^= 1;
  assert.throws(() => again.decrypt(sealed));
});

test('keychain failures are reported with the store error and mark storage unavailable', () => {
  const encryption = createKeyringEncryption('/unused', {
    read() { throw new Error('secret-tool: not found'); },
    write() {},
  });
  assert.equal(encryption.isAvailable(), false);
  assert.throws(() => encryption.masterKey(), /系统钥匙串不可用：secret-tool: not found/);
  const dropping = createKeyringEncryption('/unused', { read: () => undefined, write() {} });
  assert.throws(() => dropping.masterKey(), /写入后无法读回/);
});

test('chatgpt command lists, selects and removes accounts by their listed number', async () => {
  let accounts = [
    { id: 'default', active: true, status: 'connected', sharing: true, account: { email: 'one@example.test' } },
    { id: 'second', active: false, status: 'reauth_required', sharing: false, account: { email: 'two@example.test' } },
  ];
  const calls = [];
  const fake = {
    ready: () => calls.push('ready'),
    openBrowser: () => {},
    accounts: {
      list: () => accounts,
      setActive(id) {
        calls.push(['use', id]);
        accounts = accounts.map(row => ({ ...row, active: row.id === id }));
        return accounts;
      },
      async remove(id) {
        calls.push(['remove', id]);
        accounts = accounts.filter(row => row.id !== id).map(row => ({ ...row, active: true }));
        return { accounts };
      },
    },
  };
  const output = [];
  const print = line => output.push(line);
  await runChatgptCommand([], fake, print);
  assert.match(output[0], /^\* 1\tone@example\.test$/m);
  assert.match(output[0], /^  2\ttwo@example\.test\t需要重新登录$/m);
  await runChatgptCommand(['use', '2'], fake, print);
  assert.match(output[1], /^\* 2\ttwo/m);
  await runChatgptCommand(['logout', '1'], fake, print);
  assert.deepEqual(calls.filter(call => call !== 'ready'), [['use', 'second'], ['remove', 'default']]);
  await assert.rejects(runChatgptCommand(['use', '5'], fake, print), /账号序号/);
  await assert.rejects(runChatgptCommand(['switch'], fake, print), /agy-lab chatgpt/);
});

async function provider(t, models) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: models }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests };
}

test('discover adds provider models with their reported settings and refresh keeps user choices', async t => {
  const dir = directory(t);
  const service = await provider(t, [
    { id: 'vendor/Fast-1', supported_reasoning_efforts: ['low', 'high'], context_length: 200000 },
    { id: 'plain', context_length: 64000 },
  ]);
  const file = path.join(dir, 'connections.json');
  fs.writeFileSync(file, JSON.stringify([
    { id: 'base', model: 'plain', baseUrl: service.baseUrl, apiKeyEnv: 'TEST_KEY', wireApi: 'responses', contextTokens: 32000 },
  ]));
  const open = () => openCliConnections(dir, { TEST_KEY: 'local-test-key' });
  const output = [];
  await runDiscoverCommand(['base'], createModelCatalog(dir, open()), line => output.push(line));
  assert.deepEqual(output, ['plain\t\t64K', 'vendor/Fast-1\tlow/high\t200K']);
  await runDiscoverCommand(['base', '--add', 'vendor/Fast-1'], createModelCatalog(dir, open()), line => output.push(line));
  assert.equal(output.at(-1), '已添加：agy-ext-vendorfast1');
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(rows[1], {
    id: 'vendorfast1', model: 'vendor/Fast-1', baseUrl: service.baseUrl, apiKeyEnv: 'TEST_KEY',
    wireApi: 'responses', reasoningEfforts: ['low', 'high'], contextTokens: 200000,
  });
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0);
  await assert.rejects(createModelCatalog(dir, open()).add('base', ['missing']), /未提供这些模型：missing/);

  rows.push({ id: 'gone', model: 'retired', baseUrl: service.baseUrl, apiKeyEnv: 'TEST_KEY' });
  rows[1].reasoningEfforts = ['medium'];
  fs.writeFileSync(file, JSON.stringify(rows));
  const requests = service.requests.length;
  assert.deepEqual(await createModelCatalog(dir, open()).refresh(), ['gone：服务未列出模型 retired']);
  // Connections with the same address and key share a single request.
  assert.equal(service.requests.length, requests + 1);
  assert.ok(service.requests.every(request => request.authorization === 'Bearer local-test-key'));
  const refreshed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(refreshed[0].contextTokens, 32000);
  assert.deepEqual(refreshed[1].reasoningEfforts, ['low', 'high']);
});
