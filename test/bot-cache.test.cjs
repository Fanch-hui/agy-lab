'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBotCache, pruneReplay } = require('../lab/bot-cache.cjs');
const { createBotEngine } = require('../lab/bot-engine.cjs');
const { createBotTools } = require('../lab/bot-tools.cjs');
const { createWorkspaceGuard } = require('../lab/workspace-guard.cjs');
const { requestFor } = require('../lab/responses.cjs');
const { clientHeaders } = require('../lab/provider-wire.cjs');
const { wireBody } = require('../lab/wire-cache-observer.cjs');
const { buildRequestContext } = require('../lab/bot-context-request.cjs');
const { createUsageStore } = require('../lab/bot-usage.cjs');

const connection = {
  id: 'test', model: 'deepseek-v4.1-flash', baseUrl: 'https://opencode.ai/zen/go/v1',
  wireApi: 'responses', contextTokens: 128000,
};

function fixture(t, useTools = false) {
  const masterDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bot-cache-'));
  const botTools = createBotTools({ masterDir, workspaceGuard: createWorkspaceGuard(), enabled: () => false });
  botTools.listProjects = () => ({ projects: [{ id: 'project-a', name: 'A' }] });
  const calls = [];
  let executions = 0;
  botTools.execute = async name => {
    assert.equal(name, 'list_projects');
    executions++;
    return { projects: [{ name: 'test-result' }] };
  };
  let engine;
  function start() {
    engine = createBotEngine({
      masterDir, botTools, listConnections: () => [connection], resolveConnection: async () => connection,
      generateFn: async ({ request, cache, wire, onPost, onUsage, onChunk }) => {
        const payload = requestFor(connection, request, undefined, cache);
        calls.push(JSON.parse(wireBody(payload, clientHeaders(connection, cache.session), wire)));
        onPost();
        onUsage({ promptTokenCount: 100, outputTokenCount: 10, cachedContentTokenCount: 80 });
        const part = useTools && calls.length <= 2
          ? { functionCall: { id: 'call-' + calls.length, name: 'list_projects', args: {} } }
          : { text: 'answer-' + calls.length };
        onChunk({ candidates: [{ content: { parts: [part] } }] });
      },
    });
    engine.setConfig({ connectionId: connection.id });
  }
  start();
  t.after(() => { engine.close(); fs.rmSync(masterDir, { recursive: true, force: true }); });
  return {
    calls, get engine() { return engine; }, get executions() { return executions; },
    restart() { engine.close(); start(); },
    async send(text) {
      const res = await engine.sendMessage({ text });
      if (!res.needsAuthorization) return;
      const next = await engine.sendMessage({
        text, requestId: res.requestId, recipientChallenge: res.challenge, recipientChoice: 'session',
      });
      assert.ok(!next.needsAuthorization);
    },
  };
}

function assertExtension(previous, next) {
  assert.ok(previous.prompt_cache_key);
  assert.equal(next.prompt_cache_key, previous.prompt_cache_key);
  assert.deepEqual(next.tools, previous.tools);
  assert.deepEqual(next.input.slice(0, previous.input.length), previous.input);
}

test('project and memory preserve serialized input across turns and restart, clear rotates the key', async t => {
  const f = fixture(t);
  f.engine.createSession('project', { mode: 'project', projectId: 'project-a' });
  await f.send('/remember preference = 中文回复');
  await f.send('one');
  await f.send('two');
  assert.match(JSON.stringify(f.calls[0].input), /中文回复/);
  assertExtension(f.calls[0], f.calls[1]);
  const usage = f.engine.getState().lastUsage;
  assert.equal(usage.main.cacheHitRatio, 0.8);
  assert.equal(usage.prefix.matched, f.calls[0].input.length);
  assert.deepEqual(usage.prefix.changes, []);
  f.restart();
  await f.send('three');
  assertExtension(f.calls[1], f.calls[2]);
  f.engine.clearHistory();
  await f.send('four');
  assert.notEqual(f.calls[3].prompt_cache_key, f.calls[2].prompt_cache_key);
  assert.equal(f.engine.getState().lastUsage.prefix.previousCount, null);
});

test('complete read-only tool rounds extend the same wire history without executing again', async t => {
  const f = fixture(t, true);
  await f.send('one');
  await f.send('two');
  assert.equal(f.calls.length, 4);
  assert.equal(f.executions, 2);
  assertExtension(f.calls[2], f.calls[3]);
  assert.equal(f.calls[3].input.filter(item => item.type === 'function_call_output').length, 2);
  const preview = f.engine.contextPreview({ draft: 'three' });
  assert.doesNotMatch(JSON.stringify(preview), /test-result/);
  f.restart();
  assert.ok(f.engine.contextPreview({ draft: 'three' }).history < preview.history);
  await f.send('three');
  assert.doesNotMatch(JSON.stringify(f.calls[4].input), /test-result/);
});

function pair(response = {}, name = 'list_projects') {
  return [
    { role: 'model', parts: [{ functionCall: { id: 'c1', name, args: {} } }] },
    { role: 'user', parts: [{ functionResponse: { id: 'c1', name, response } }] },
  ];
}

test('replay rejects unsafe batches and expires across credentials, permissions, window and time', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const cache = createBotCache();
  const ctx = { persistent: true, requestId: 'req', sessionId: 's', windowKey: 'w' };
  const bind = (key = 'a', windowKey = 'w', names = ['list_projects', 'dispatch_task']) =>
    cache.bind({ ...ctx, windowKey }, { apiKey: key }, { session: 's' }, names.map(name => ({ name })));
  const replay = bind();
  for (const batch of [pair({ ok: false }), pair({ _resultId: 'paged' }), pair({ apiKey: 'test' }),
    pair({ result: 'a'.repeat(65536) }), pair({}, 'dispatch_task'), pair().slice(0, 1), [...pair(), ...pair()]]) {
    replay.remember(batch);
    assert.equal(replay.read('req'), undefined);
  }
  replay.remember(pair());
  assert.deepEqual(bind().read('req').batch, pair());
  assert.equal(bind('a', 'other').read('req'), undefined);
  assert.equal(bind('b').read('req'), undefined);
  assert.equal(bind().read('req'), undefined);
  replay.remember(pair());
  assert.equal(bind('a', 'w', []).read('req'), undefined);
  replay.remember(pair());
  t.mock.timers.tick(15 * 60 * 1000);
  assert.equal(replay.read('req'), undefined);
});

test('checkpoint stays at user priority and repeated tool ids never create duplicate call pairs', () => {
  const turn = n => [
    { role: 'user', seq: n * 2 - 1, text: 'question' + n, requestId: 'r' + n },
    { role: 'assistant', seq: n * 2, text: 'answer' + n, requestId: 'r' + n },
  ];
  const build = n => buildRequestContext({
    connection, checkpoint: { id: 'cp', summary: 'summary-one', endSeq: 2 },
    priorMessages: Array.from({ length: n - 1 }, (_, i) => turn(i + 1)).flat(),
    currentText: 'question' + n, replay: { read: () => ({ batch: pair(), ids: ['c1'], cost: 100 }) },
  });
  assert.deepEqual(build(2).contents[0], build(3).contents[0]);
  const { contents } = build(4);
  assert.equal(contents[0].role, 'user');
  assert.match(contents[0].parts[0].text, /summary-one/);
  assert.doesNotMatch(JSON.stringify(contents), /question1/);
  assert.equal(contents.filter(item => item.parts[0].functionCall).length, 1);
});

test('cache rate uses weighted main calls only and requires complete reports', () => {
  const store = createUsageStore();
  const record = row => store.record({ sessionId: 's', requestId: 'r', purpose: 'main', attempt: 1, ...row });
  record({ round: 0, inputTokens: 100, cachedTokens: 0 });
  record({ round: 1, inputTokens: 300, cachedTokens: 200 });
  record({ round: 0, purpose: 'summary', inputTokens: 1000 });
  assert.equal(store.latestSessionSummary('s').main.cacheHitRatio, 0.5);
  record({ round: 2, inputTokens: 100 });
  assert.equal(store.latestSessionSummary('s').main.cacheHitRatio, null);
});

test('a new call reusing a past id or nearing the window drops only past tool pairs', () => {
  const user = { role: 'user', parts: [{ text: 'one' }] };
  const model = { role: 'model', parts: [{ text: 'answer' }] };
  const current = [{ role: 'user', parts: [{ text: 'two' }] }, ...pair({ current: true })];
  const history = [user, ...pair(), model, ...current];
  assert.deepEqual(pruneReplay(history, [{ id: 'c1' }], 8000, 100), [user, model, ...current]);
  assert.deepEqual(pruneReplay(history, [], 8000, 5500), [user, model, ...current]);
  assert.deepEqual(pruneReplay(history, [], 8000, 100), history);
});

test('legacy JSON keeps clear generation across reopen', t => {
  const { createBotHistoryStore } = require('../lab/bot-history.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-legacy-cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'history.json');
  const store = createBotHistoryStore(file);
  store.clearSession();
  assert.equal(createBotHistoryStore(file).listSessions()[0].generation, 1);
});
