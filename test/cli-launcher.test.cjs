'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const test = require('node:test');
const { startCliService } = require('../lab/cli-service.cjs');
const { createCliHandler } = require('../lab/cli-gemini.cjs');
const { createNativeRoute } = require('../lab/native-route.cjs');
const { SignatureStore } = require('../lab/native-signatures.cjs');
const { main } = require('../lab/cli-launcher.cjs');
const run = promisify(execFile);

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lab-cli-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('closing the launcher revokes its key and cancels in-flight requests', async t => {
  const dir = temporary(t);
  const stop = await startCliService(dir, () => (req, res) => {
    res.writeHead(200);
    res.write('active');
  });
  t.after(stop);
  const { port, key } = JSON.parse(fs.readFileSync(path.join(dir, 'bridge.json')));
  const endpoint = 'http://127.0.0.1:' + port;
  const req = http.request(endpoint + '/session', { method: 'POST', headers: { 'x-agy-lab-launcher': key } });
  req.end();
  const [lease] = await once(req, 'response');
  const [line] = await once(lease, 'data');
  const headers = { 'x-goog-api-key': JSON.parse(line).key };
  assert.equal((await fetch(endpoint + '/models', { headers: { 'x-goog-api-key': key } })).status, 401);
  const active = await fetch(endpoint + '/models', { headers });
  const aborted = assert.rejects(active.text());
  lease.destroy();
  await aborted;
  assert.equal((await fetch(endpoint + '/models', { headers })).status, 401);
});

test('headless runs with several models require a selection and decline unsupported native roles', async t => {
  const dir = temporary(t);
  const models = [{ id: 'one', label: 'Model one' }, { id: 'two', label: 'Model two' }];
  const stop = await startCliService(dir, () => (_req, res) => res.end(JSON.stringify({ models })));
  t.after(stop);
  await assert.rejects(main(['-p', 'hello'], dir), /agy-lab models/);
  await assert.rejects(main(['--model', 'Orchestrator (Neon)', '-p', 'hello'], dir), /原生 Orchestrator/);
  assert.equal(fs.readdirSync(dir).length, 1);
});

// Set AGY_TEST_CLI to the installed official executable to exercise the real CLI in a fresh profile.
test('installed agy-lab runs the official CLI against the desktop bridge', {
  skip: !process.env.AGY_TEST_CLI || process.platform === 'win32', timeout: 45000,
}, async t => {
  const home = temporary(t);
  const data = process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : path.join(home, '.config');
  const directory = path.join(data, 'AGY Lab', 'cli');
  const bin = path.join(home, 'bin');
  const env = {
    HOME: home, TMPDIR: home, PATH: process.env.PATH, NO_PROXY: '127.0.0.1,localhost',
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1',
  };
  await run('python3', [path.resolve(__dirname, '../scripts/install_cli.py'),
    '--source', process.env.AGY_TEST_CLI, '--bin-dir', bin], { cwd: home, env });
  const profile = path.join(directory, 'gemini', 'agy-lab-cli');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ permissions: { deny: ['read_file(*)'] } }));
  const target = path.join(home, 'fixture.txt');
  fs.writeFileSync(target, 'PRIVATE_FIXTURE_CONTENT');
  const connection = { id: '12345678-abcd-4000-8000-123456789abc', model: 'cli-fixture', baseUrl: 'http://127.0.0.1:1' };
  const listConnections = () => [connection];
  let calls = 0;
  const route = createNativeRoute({
    listConnections, getConnection: async () => connection, signatures: new SignatureStore(),
    generate: async ({ request, onChunk }) => {
      assert.match(JSON.stringify(request.contents), /fixture prompt/);
      calls++;
      if (calls === 1) {
        const part = { functionCall: { name: 'read_file', args: { Path: target }, id: 'read_fixture' } };
        return onChunk({ candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP' }] });
      }
      const reply = request.contents.flatMap(content => content.parts).find(part => part.functionResponse);
      assert.ok(reply);
      assert.match(JSON.stringify(reply.functionResponse), /denied|deny|permission|blocked|not allowed/i);
      assert.doesNotMatch(JSON.stringify(reply.functionResponse), /PRIVATE_FIXTURE_CONTENT/);
      await onChunk({ candidates: [{ content: { role: 'model', parts: [{ text: 'LAUNCHER_OK' }] }, finishReason: 'STOP' }] });
    },
  });
  const stop = await startCliService(directory, token => createCliHandler({ route, listConnections, token }));
  t.after(stop);
  const command = path.join(bin, 'agy-lab');
  assert.match((await run(command, ['models'], { cwd: home, env })).stdout, /agy-ext-12345678abcd/);
  const { stdout } = await run(command, ['-p', 'fixture prompt'], { cwd: home, env, timeout: 30000 });
  assert.match(stdout, /LAUNCHER_OK/);
  assert.equal(calls, 2);
  assert.ok(fs.existsSync(path.join(directory, 'gemini', 'agy-lab-cli')));
  assert.equal(fs.existsSync(path.join(home, '.gemini', 'antigravity-cli')), false);
});
