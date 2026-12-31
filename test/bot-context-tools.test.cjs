'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBotTools } = require('../lab/bot-tools.cjs');
const { createBotEngine } = require('../lab/bot-engine.cjs');
const { createWorkspaceGuard } = require('../lab/workspace-guard.cjs');
const { fitContents, compactOldTurns, shrinkToolResults, estimateTokens } = require('../lab/bot-context.cjs');
const { createToolResultStore, MAX_ITEM_BYTES } = require('../lab/bot-tool-results.cjs');
const { createBotHistoryFacade } = require('../lab/bot-history-storage.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bot-context-tools-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('context fitting compacts old completed turns without mutating originals and blocks unfittable input', () => {
  const contents = [];
  for (let i = 0; i < 8; i++) {
    contents.push({ role: 'user', parts: [{ text: `第${i}轮问题：` + '需要保留的任务约束与原文'.repeat(6) }] });
    contents.push({ role: 'model', parts: [{ text: `第${i}轮回答：` + '详细说明内容'.repeat(12) }] });
  }
  contents.push({ role: 'user', parts: [{ text: '当前提问' }] });
  const before = JSON.stringify(contents);
  const budget = 1200;
  const compacted = fitContents(contents, budget);
  assert.equal(JSON.stringify(contents), before, 'fitting must not mutate caller-owned contents');
  assert.equal(compacted.compactedUnits > 0, true);
  assert.equal(compacted.overBudget, false);
  assert.equal(compacted.estimate <= budget, true);
  assert.match(JSON.stringify(compacted.contents), /较早对话的本地整理摘要/);
  assert.match(JSON.stringify(compacted.contents), /当前提问/);

  const toolContents = [
    { role: 'user', parts: [{ text: '查询' }] },
    { role: 'model', parts: [{ functionCall: { id: 'call-1', name: 'get_task_progress', args: {} } }] },
    { role: 'user', parts: [{ functionResponse: { id: 'call-1', name: 'get_task_progress', response: {
      ok: true, cloneId: 'clone-1', output: '长内容'.repeat(600),
    } } }] },
  ];
  const toolBefore = JSON.stringify(toolContents);
  const shrunk = shrinkToolResults(toolContents, 400);
  assert.equal(shrunk.trimmed >= 1, true);
  assert.equal(JSON.stringify(toolContents), toolBefore);
  const slim = shrunk.contents[2].parts[0].functionResponse.response;
  assert.equal(slim._truncated, true);
  assert.equal(slim.cloneId, 'clone-1');
  assert.equal(JSON.stringify(toolContents).includes('长内容'.repeat(600)), true);

  const tooBig = [{ role: 'user', parts: [{ text: '字'.repeat(4000) }] }];
  const blocked = fitContents(tooBig, 200);
  assert.equal(blocked.overBudget, true);
  assert.equal(estimateTokens(tooBig) > 200, true);

  // Complete turns keep last four raw; an already small context is untouched.
  const small = [{ role: 'user', parts: [{ text: '短问题' }] }, { role: 'model', parts: [{ text: '短回答' }] }];
  const unchanged = compactOldTurns(small, 10000);
  assert.equal(unchanged.compactedUnits, 0);
  assert.equal(unchanged.contents, small);
});

test('tool result continuation is memory-only, bounded, scoped to owner and request, and expires', () => {
  let now = 1_000_000;
  const store = createToolResultStore({ now: () => now });
  const huge = { ok: true, cloneId: 'clone-1', items: Array.from({ length: 500 }, (_, i) => `row-${i}-${'x'.repeat(80)}`) };
  const captured = store.capture(huge, { ownerKey: 'w:win:s:s1', requestId: 'req-1' });
  assert.equal(captured.stored, true);
  assert.equal(captured.result._truncated, true);
  assert.equal(captured.result._complete, false);
  assert.ok(captured.result._resultId);
  const page1 = store.read({ resultId: captured.result._resultId, offset: 0 }, { ownerKey: 'w:win:s:s1', requestId: 'req-1' });
  assert.equal(page1.ok, true);
  assert.equal(page1.content.length > 0, true);
  assert.throws(() => store.read({ resultId: captured.result._resultId }, { ownerKey: 'w:win:s:s1', requestId: 'req-2' }),
    /不存在、已过期或不属于当前请求/);
  assert.throws(() => store.read({ resultId: captured.result._resultId }, { ownerKey: 'w:other:s:s1', requestId: 'req-1' }),
    /不存在、已过期或不属于当前请求/);
  const next = store.read({ resultId: captured.result._resultId, offset: page1.nextOffset }, { ownerKey: 'w:win:s:s1', requestId: 'req-1' });
  assert.equal(next.offset, page1.nextOffset);
  now += 25 * 60 * 60 * 1000;
  assert.throws(() => store.read({ resultId: captured.result._resultId }, { ownerKey: 'w:win:s:s1', requestId: 'req-1' }),
    /不存在、已过期或不属于当前请求/);

  const oversized = store.capture({ ok: true, data: 'x'.repeat(MAX_ITEM_BYTES + 1) }, { ownerKey: 'w:win:s:s1', requestId: 'req-3' });
  assert.equal(oversized.stored, false);
  assert.equal(oversized.result._reason, 'item_too_large');
  assert.equal(oversized.result._complete, false);
  assert.match(oversized.result._note, /2 MiB/);
  assert.throws(() => store.read({ resultId: captured.result._resultId }, { ownerKey: 'w:win:s:s1', requestId: 'req-1' }),
    /不存在、已过期或不属于当前请求/);
});

test('large tool results use read_tool_result within the same request only and are never written to disk', async t => {
  const dir = tempDir(t);
  const tailMarker = 'UNIQUE_TAIL_MARKER_9f31';
  const big = { ok: true, message: '检查完成', rows: Array.from({ length: 120 }, (_, i) => ({ id: i, text: 'y'.repeat(60) })), tail: tailMarker };
  const tools = createBotTools({
    masterDir: dir, cloneManager: null, googleQuota: null, chatgptQuota: null,
    conversationClient: null, workspaceGuard: createWorkspaceGuard(), enabled: () => false,
  });
  const origExecute = tools.execute;
  tools.execute = async (name, args, ctx) => (name === 'list_projects' ? big : origExecute(name, args, ctx));
  const calls = [];
  let mode = 'large';
  let storedId = '';
  const engine = createBotEngine({
    masterDir: dir, botTools: tools,
    listConnections: () => [{ id: 'c1', displayName: 'C1', model: 'm1' }],
    resolveConnection: async () => ({ id: 'c1', model: 'm1', baseUrl: 'https://example.test/v1', apiKey: 'test' }),
    generateFn: async ({ request, onChunk }) => {
      calls.push(request);
      const last = request.contents.at(-1);
      const fr = last.parts?.[0]?.functionResponse;
      if (mode === 'large') {
        if (last.role === 'user' && !fr) {
          onChunk({ candidates: [{ content: { parts: [{ functionCall: { id: 'call-big', name: 'list_projects', args: {} } }] } }] });
        } else if (fr?.name === 'list_projects') {
          const resp = fr.response;
          assert.equal(resp._truncated, true);
          assert.equal(JSON.stringify(resp).includes(tailMarker), false, 'first model round only receives a preview');
          storedId = resp._resultId;
          assert.ok(storedId);
          onChunk({ candidates: [{ content: { parts: [{ functionCall: { id: 'call-read', name: 'read_tool_result', args: { resultId: storedId, offset: resp._nextOffset } } }] } }] });
        } else if (fr?.name === 'read_tool_result') {
          const readResp = fr.response;
          assert.equal(readResp.ok, true);
          assert.match(readResp.content, new RegExp(tailMarker));
          onChunk({ candidates: [{ content: { parts: [{ text: '已读完整结果' }] } }] });
        } else {
          onChunk({ candidates: [{ content: { parts: [{ text: '完成' }] } }] });
        }
      } else {
        if (fr) {
          assert.equal(fr.response.ok, false);
          onChunk({ candidates: [{ content: { parts: [{ text: '旧结果已拒绝' }] } }] });
        } else if (last.role === 'user') {
          onChunk({ candidates: [{ content: { parts: [{ functionCall: { id: 'call-stale', name: 'read_tool_result', args: { resultId: storedId } } }] } }] });
        } else {
          onChunk({ candidates: [{ content: { parts: [{ text: '完成' }] } }] });
        }
      }
    },
  });
  t.after(() => engine.close());
  engine.setConfig({ connectionId: 'c1' });
  const first = await engine.sendMessage({ text: '查看大结果' });
  assert.match(first.reply, /已读完整结果/);
  assert.equal(calls.length, 3, 'tool round + continuation read + final');
  assert.equal(calls[0].tools[0].functionDeclarations.some(d => d.name === 'read_tool_result'), true);

  const facade = createBotHistoryFacade({ masterDir: dir });
  const db = facade.getCurrentStore().getDatabase();
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM tool_results').get().n), 0);
  facade.close();
  const rawDb = fs.readFileSync(path.join(dir, 'bot-history.sqlite3')).toString('utf8');
  assert.equal(rawDb.includes(tailMarker), false, 'raw tool output must not be persisted in the history database');

  mode = 'stale';
  const second = await engine.sendMessage({ text: '读取旧结果' });
  assert.match(second.reply, /旧结果已拒绝/, 'result ids from a previous request are not readable');
});

test('legacy compatibility facade pages and searches without pretending to support project filters', t => {
  const dir = tempDir(t);
  const messages = [];
  for (let i = 0; i < 55; i++) {
    messages.push({ role: i % 2 ? 'assistant' : 'user', text: `旧消息 ${i}${i === 3 ? ' 回归失败标记' : ''}`, channel: 'desktop', thread: 'desktop', sessionId: 's1', timestamp: `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z` });
  }
  fs.writeFileSync(path.join(dir, 'bot-history.json'), JSON.stringify({
    version: 2, activeSessionId: 's1', sessions: [{ id: 's1', title: '旧会话', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:01:00.000Z' }], messages,
  }));
  const facade = createBotHistoryFacade({ masterDir: dir });
  t.after(() => facade.close());
  assert.equal(facade.getStorageStatus().kind, 'legacy');
  const page1 = facade.messagesPage('s1', { limit: 50 });
  assert.equal(page1.messages.length, 50);
  assert.equal(page1.messages[0].text, '旧消息 5');
  assert.equal(page1.hasMore, true);
  const page2 = facade.messagesPage('s1', { beforeSeq: page1.nextBeforeSeq, limit: 50 });
  assert.equal(page2.messages.length, 5);
  assert.equal(page2.messages[0].text, '旧消息 0');
  assert.equal(page2.hasMore, false);
  const hits = facade.searchMessages({ query: '回归失败', sessionId: 's1' });
  assert.equal(hits.length, 1);
  assert.match(hits[0].snippet, /回归失败/);
  assert.equal(facade.searchMessages({ query: '旧消息', projectId: 'p1' }).length, 0);
  assert.equal(facade.sessionInfo('s1').mode, 'normal');
});
