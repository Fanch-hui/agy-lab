'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createUsageStore } = require('../lab/bot-usage.cjs');
const { createBotHistoryFacade } = require('../lab/bot-history-storage.cjs');
const { createBotEngine } = require('../lab/bot-engine.cjs');
const { createBotTools } = require('../lab/bot-tools.cjs');
const { createWorkspaceGuard } = require('../lab/workspace-guard.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bot-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('usage store keeps attempts separate, preserves unknown and partial reports, zero counts, purposes, and sessions', () => {
  const store = createUsageStore({});
  store.record({ sessionId: 's1', requestId: 'r1', purpose: 'main', round: 0, attempt: 1, modelHash: 'm' });
  let rows = store.list({ requestId: 'r1', sessionId: 's1' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'unknown');
  assert.equal(rows[0].inputTokens, null);
  assert.equal(rows[0].outputTokens, null);

  store.record({ sessionId: 's1', requestId: 'r1', purpose: 'main', round: 0, attempt: 1, inputTokens: 120 });
  rows = store.list({ requestId: 'r1', sessionId: 's1' });
  assert.equal(rows[0].status, 'partial');
  assert.equal(rows[0].inputTokens, 120);
  assert.equal(rows[0].outputTokens, null);

  store.record({ sessionId: 's1', requestId: 'r1', purpose: 'main', round: 0, attempt: 1, outputTokens: 40, cachedTokens: 20, thoughtsTokens: 5, cacheWriteTokens: 3 });
  store.record({ sessionId: 's1', requestId: 'r1', purpose: 'main', round: 0, attempt: 2, inputTokens: 0, outputTokens: 0, cachedTokens: 0 });
  store.record({ sessionId: 's1', requestId: 'r1', purpose: 'summary', round: 0, attempt: 1, inputTokens: 300, outputTokens: 50 });
  store.record({ sessionId: 's2', requestId: 'r1', purpose: 'main', round: 0, attempt: 1, inputTokens: 999, outputTokens: 111 });
  rows = store.list({ requestId: 'r1', sessionId: 's1' });
  assert.equal(rows.length, 3);
  const attempt1 = rows.find(row => row.purpose === 'main' && row.attempt === 1);
  assert.equal(attempt1.status, 'reported');
  assert.equal(attempt1.inputTokens, 120);
  assert.equal(attempt1.outputTokens, 40);
  assert.equal(attempt1.cachedTokens, 20);
  assert.equal(attempt1.thoughtsTokens, 5);
  assert.equal(attempt1.cacheWriteTokens, 3);
  const attempt2 = rows.find(row => row.purpose === 'main' && row.attempt === 2);
  assert.equal(attempt2.inputTokens, 0, 'zero is a reported value, not null');
  assert.equal(attempt2.outputTokens, 0);
  const summary = store.list({ requestId: 'r1', sessionId: 's1' }).find(row => row.purpose === 'summary');
  assert.equal(summary.inputTokens, 300);
  assert.equal(store.list({ requestId: 'r1', sessionId: 's2' })[0].inputTokens, 999, 'same request ID in another session is isolated');
  const last = store.latestSessionSummary('s1');
  assert.equal(last.main.calls, 2);
  assert.equal(last.inputTokens, 120);
  assert.equal(last.outputTokens, 40);
  assert.equal(last.main.unknownCalls, 0);
  assert.equal(last.main.partialCalls, 0);
  assert.equal(last.summary.calls, 1);
  assert.equal(last.summary.inputTokens, 300);
});

test('SQLite v2 usage migrates into session-scoped schema, keeps ambiguous rows unowned, and clears with sessions', t => {
  const dir = tempDir(t);
  const opened = createBotHistoryFacade({ masterDir: dir });
  const defaultId = opened.getActiveSessionId();
  const second = opened.createSession('第二会话');
  const db = opened.getCurrentStore().getDatabase();
  const stamp = '2026-01-01T00:00:00.000Z';
  const insertRequest = db.prepare('INSERT INTO requests(request_id, scope_kind, scope_id, status, started_at) VALUES (?, ?, ?, ?, ?)');
  insertRequest.run('rq-unique', 'desktop', defaultId, 'completed', stamp);
  insertRequest.run('rq-mixed', 'desktop', defaultId, 'completed', stamp);
  insertRequest.run('rq-mixed', 'desktop', second.id, 'completed', stamp);
  insertRequest.run('rq-remote', 'remote', 'tg:u:c', 'completed', stamp);
  opened.close();

  const file = path.join(dir, 'bot-history.sqlite3');
  const raw = new DatabaseSync(file);
  raw.exec(`
    DROP TABLE usage;
    CREATE TABLE usage (
      request_id TEXT NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'main',
      round INTEGER NOT NULL DEFAULT 0,
      attempt INTEGER NOT NULL DEFAULT 0,
      model_hash TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cached_tokens INTEGER,
      cache_write_tokens INTEGER,
      thoughts_tokens INTEGER,
      estimated INTEGER NOT NULL DEFAULT 1,
      duration_ms INTEGER,
      created_at TEXT NOT NULL,
      PRIMARY KEY(request_id, purpose, round, attempt)
    );
    INSERT INTO usage(request_id, purpose, round, attempt, model_hash, input_tokens, output_tokens, estimated, created_at)
      VALUES ('rq-unique', 'main', 0, 1, 'mh', 10, 5, 0, '${stamp}');
    INSERT INTO usage(request_id, purpose, round, attempt, model_hash, input_tokens, output_tokens, estimated, created_at)
      VALUES ('rq-mixed', 'main', 0, 1, 'mh', 30, NULL, 0, '${stamp}');
    INSERT INTO usage(request_id, purpose, round, attempt, model_hash, input_tokens, output_tokens, estimated, created_at)
      VALUES ('rq-remote', 'main', 0, 1, 'mh', NULL, NULL, 0, '${stamp}');
    PRAGMA user_version = 2;
  `);
  raw.close();

  const reopened = createBotHistoryFacade({ masterDir: dir });
  t.after(() => reopened.close());
  const migrated = reopened.getCurrentStore().getDatabase();
  const rows = migrated.prepare('SELECT session_id, request_id, input_tokens, output_tokens, status FROM usage ORDER BY request_id').all();
  const byRequest = new Map(rows.map(row => [row.request_id, row]));
  assert.equal(Number(migrated.prepare('PRAGMA user_version').get().user_version), 4);
  assert.equal(byRequest.get('rq-unique').session_id, defaultId);
  assert.equal(byRequest.get('rq-unique').status, 'reported');
  assert.equal(byRequest.get('rq-mixed').session_id, '', 'ambiguous desktop request keeps blank owner');
  assert.equal(byRequest.get('rq-mixed').status, 'partial');
  assert.equal(byRequest.get('rq-remote').session_id, '', 'remote request is not assigned to a desktop session');
  assert.equal(byRequest.get('rq-remote').status, 'unknown');

  const store = createUsageStore({ historyStore: reopened });
  assert.equal(store.list({ requestId: 'rq-unique', sessionId: defaultId }).length, 1);
  assert.equal(store.list({ requestId: 'rq-mixed', sessionId: second.id }).length, 0, 'unowned row is not shown as belonging to a session');
  assert.equal(store.list({ requestId: 'rq-mixed' }).length, 1, 'unowned row remains preserved');
  store.record({ sessionId: second.id, requestId: 'rq-live', attempt: 1, inputTokens: 15, outputTokens: 7 });
  assert.equal(store.list({ requestId: 'rq-live', sessionId: second.id }).length, 1);
  reopened.clearSession(second.id);
  assert.equal(store.list({ requestId: 'rq-live', sessionId: second.id }).length, 0, 'clear removes session usage');
  store.record({ sessionId: defaultId, requestId: 'rq-delete', attempt: 1, inputTokens: 1, outputTokens: 2 });
  assert.equal(store.list({ requestId: 'rq-delete', sessionId: defaultId }).length, 1, 'seed delete test row is persistent');
  reopened.close();

  const third = createBotHistoryFacade({ masterDir: dir });
  t.after(() => third.close());
  const deleteTarget = third.createSession('待删除');
  const store3 = createUsageStore({ historyStore: third });
  store3.record({ sessionId: deleteTarget.id, requestId: 'rq-del-2', attempt: 1, inputTokens: 4, outputTokens: 2 });
  third.deleteSession(deleteTarget.id);
  assert.equal(store3.list({ requestId: 'rq-del-2', sessionId: deleteTarget.id }).length, 0, 'delete removes session usage');
});

test('engine records retries/unknown/zero usage, persists latest usage across restart, excludes commands, and clears on clear', async t => {
  const dir = tempDir(t);
  const make = generateFn => createBotEngine({
    masterDir: dir,
    botTools: createBotTools({
      masterDir: dir, cloneManager: null, googleQuota: null, chatgptQuota: null,
      conversationClient: null, workspaceGuard: createWorkspaceGuard(), enabled: () => false,
    }),
    listConnections: () => [{ id: 'c1', model: 'm1' }],
    resolveConnection: async id => ({ id, model: 'm1', baseUrl: 'https://example.test/v1', apiKey: 'test' }),
    generateFn,
  });
  let first = true;
  const engine = make(async ({ onPost, onUsage, onChunk }) => {
    if (first) {
      first = false;
      onPost();
      onPost();
      onUsage({ promptTokenCount: 100, outputTokenCount: 40, cachedContentTokenCount: 20, thoughtsTokenCount: 5 }, 3);
    } else {
      onPost();
      onUsage({ promptTokenCount: 0, outputTokenCount: 0 });
    }
    onChunk({ candidates: [{ content: { parts: [{ text: '回复' }] } }] });
  });
  t.after(() => engine.close());
  engine.setConfig({ connectionId: 'c1' });
  await engine.sendMessage({ text: '第一问', requestId: 'rq-one' });
  const sid = engine.getState().activeSessionId;
  const rows = engine.usageOf('rq-one', sid);
  assert.equal(rows.length, 2, 'two POST attempts are recorded separately');
  assert.equal(rows[0].attempt, 1);
  assert.equal(rows[0].status, 'unknown');
  assert.equal(rows[0].inputTokens, null);
  assert.equal(rows[1].attempt, 2);
  assert.equal(rows[1].status, 'reported');
  assert.equal(rows[1].inputTokens, 100);
  assert.equal(rows[1].outputTokens, 40);
  assert.equal(rows[1].cachedTokens, 20);
  assert.equal(rows[1].thoughtsTokens, 5);
  assert.equal(rows[1].cacheWriteTokens, 3);
  assert.equal(engine.getState().lastUsage.requestId, 'rq-one');
  assert.equal(engine.getState().lastUsage.calls, 2);
  assert.equal(engine.getState().lastUsage.reportedCalls, 1);
  assert.equal(engine.getState().lastUsage.unknownCalls, 1);

  await engine.sendMessage({ text: '第二问', requestId: 'rq-two' });
  const zeroRow = engine.usageOf('rq-two', sid)[0];
  assert.equal(zeroRow.inputTokens, 0);
  assert.equal(zeroRow.outputTokens, 0);
  assert.equal(zeroRow.status, 'reported');

  const countBefore = {
    facade: createBotHistoryFacade({ masterDir: dir }),
  };
  const dbBefore = countBefore.facade.getCurrentStore().getDatabase()
    .prepare('SELECT COUNT(*) AS n FROM usage WHERE session_id = ?').get(sid).n;
  countBefore.facade.close();
  const command = await engine.sendMessage({ text: '/help', requestId: 'rq-command' });
  assert.equal(command.localOnly, true);
  const facadeAfterCommand = createBotHistoryFacade({ masterDir: dir });
  assert.equal(Number(facadeAfterCommand.getCurrentStore().getDatabase()
    .prepare('SELECT COUNT(*) AS n FROM usage WHERE session_id = ?').get(sid).n), Number(dbBefore), 'commands do not create model usage');
  facadeAfterCommand.close();
  engine.close();

  const restarted = make(async ({ onPost, onUsage, onChunk }) => {
    onPost();
    onUsage({ promptTokenCount: 9, outputTokenCount: 4 });
    onChunk({ candidates: [{ content: { parts: [{ text: '重启回复' }] } }] });
  });
  t.after(() => restarted.close());
  restarted.setConfig({ connectionId: 'c1' });
  const restored = restarted.getState().lastUsage;
  assert.equal(restored.requestId, 'rq-two', 'latest usage is readable after restart');
  assert.equal(restored.inputTokens, 0);
  assert.equal(restarted.getState().activeSessionId, sid);
  restarted.clearHistory();
  assert.equal(restarted.usageOf('rq-two', sid).length, 0, 'clear removes stored usage');
  assert.equal(restarted.getState().lastUsage, null);
});
