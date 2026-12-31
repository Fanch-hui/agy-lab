'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createBotEngine } = require('../lab/bot-engine.cjs');
const { syncMasterConfigToClone, syncProjectsResilient } = require('../lab/clone-sync-config.cjs');

function scratch(t) {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lab-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('separate Bot histories by channel, sender and chat across restarts', async t => {
  const masterDir = scratch(t);
  const requests = [];
  const make = () => createBotEngine({
    masterDir, botTools: { getDeclarations: () => [] }, resolveConnection: async () => ({}),
    generateFn: async ({ request, onChunk }) => {
      requests.push(request.contents.map(c => c.parts[0].text));
      onChunk({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
    },
  });
  const engine = make();
  engine.setConfig({ connectionId: 'mock' });
  await engine.sendMessage({ text: 'private' });
  const a = { channel: 'telegram', senderId: '1', chatId: 'a' };
  await engine.sendMessage({ ...a, text: 'first' });
  await engine.sendMessage({ ...a, senderId: '2', text: 'second' });
  await engine.sendMessage({ ...a, chatId: 'b', text: 'other' });
  await make().sendMessage({ ...a, text: 'last' });
  assert.deepEqual(requests, [['private'], ['first'], ['second'], ['other'], ['first', 'ok', 'last']]);
});

test('removed MCP files disappear, invalid sources fail visibly', t => {
  const root = scratch(t);
  const clone = path.join(root, 'copy');
  const rel = 'gemini/config/mcp_config.json';
  const src = path.join(root, rel);
  fs.mkdirSync(path.dirname(src), { recursive: true });
  fs.writeFileSync(src, '{}');
  syncMasterConfigToClone(root, clone);
  fs.unlinkSync(src);
  syncMasterConfigToClone(root, clone);
  assert.equal(fs.existsSync(path.join(clone, rel)), false);
  fs.mkdirSync(src);
  assert.throws(() => syncMasterConfigToClone(root, clone, { log: null }), /mcp_config/);
});

test('project edits return, master deletion persists, conflicts preserve both', t => {
  const master = scratch(t);
  const clone = scratch(t);
  const a = path.join(master, 'a.json');
  const b = path.join(clone, 'a.json');
  const sync = () => syncProjectsResilient(master, clone);
  fs.writeFileSync(a, '{"id":"a"}');
  sync();
  fs.writeFileSync(b, '{"id":"a","name":"edited"}');
  sync();
  assert.equal(fs.readFileSync(a, 'utf8'), fs.readFileSync(b, 'utf8'));
  fs.unlinkSync(a);
  sync();
  sync();
  assert.ok(!fs.existsSync(a) && !fs.existsSync(b));
  fs.writeFileSync(a, '{"id":"a"}');
  sync();
  fs.writeFileSync(a, '{"id":"a","name":"a"}');
  fs.writeFileSync(b, '{"id":"a","name":"b"}');
  assert.throws(sync, /两端/);
  assert.equal(JSON.parse(fs.readFileSync(b)).name, 'b');
});

test('manual sync reads all live windows and blocks writes on failed status reads', async t => {
  const { createCloneHistoryBridge } = require('../lab/clone-history-bridge.cjs');
  const http = require('node:http');
  let failing = false;
  const server = http.createServer((req, res) => {
    assert.match(req.url, /LanguageServerService\/GetAllCascadeTrajectories$/);
    assert.equal(req.headers['x-codeium-csrf-token'], 'temporary');
    res.writeHead(failing ? 503 : 200);
    res.end(JSON.stringify({ trajectorySummaries: {
      working: { status: 'CASCADE_RUN_STATUS_RUNNING' },
      approval: { status: 'CASCADE_RUN_STATUS_IDLE', waitingSteps: [{}] },
      ready: { status: 'CASCADE_RUN_STATUS_IDLE' },
    } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const reads = [];
  const historySync = {
    commitIdleFromInstance({ runningIds }) { reads.push([...runningIds]); return { committed: [] }; },
    syncVaultToInstance({ runningIds }) { reads.push([...runningIds]); return { updated: [], removed: [] }; },
    syncProjects() {},
  };
  const bridge = createCloneHistoryBridge({ masterDir: scratch(t), historySync });
  bridge.setMasterRunningIdsProvider(async () => ['main']);
  bridge.recordEndpoint('a', { port: server.address().port, csrfToken: 'temporary' });
  const opts = { cloneId: 'b', activeCloneIds: ['a'] };
  await bridge.syncHistory(opts);
  assert.deepEqual(reads, Array(4).fill(['main', 'working', 'approval']));
  failing = true;
  await assert.rejects(bridge.syncHistory(opts), /503/);
  assert.equal(reads.length, 4);
});

test('cancelling to idle is never announced as success', async t => {
  let runState = 'RUN_STATE_CANCELLING';
  const engine = createBotEngine({ masterDir: scratch(t), botTools: {
    listTasks: () => ({ targets: [{ cloneId: 'a', conversations: [{ id: 'task', runState }] }] }),
    getQuotaOverview: () => ({}),
  } });
  await engine.pollEvents();
  runState = 'RUN_STATE_IDLE';
  assert.deepEqual((await engine.pollEvents()).map(e => e.type), ['task_cancelled']);
});
