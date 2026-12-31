'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBotTools } = require('../lab/bot-tools.cjs');
const { createBotEngine } = require('../lab/bot-engine.cjs');
const { createWorkspaceGuard } = require('../lab/workspace-guard.cjs');
const { createBotHistoryFacade } = require('../lab/bot-history-storage.cjs');
const { validateReferenceIds } = require('../lab/bot-history-access.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bot-history-access-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projects = path.join(dir, 'gemini', 'config', 'projects');
  fs.mkdirSync(projects, { recursive: true });
  fs.writeFileSync(path.join(projects, 'proj-a.json'), JSON.stringify({ id: 'proj-a', name: 'Project A', path: '/work/a' }));
  fs.writeFileSync(path.join(projects, 'proj-b.json'), JSON.stringify({ id: 'proj-b', name: 'Project B', path: '/work/b' }));
  return dir;
}

function makeEngine(t, dir, { connections = [{ id: 'c1', displayName: 'C1', model: 'm1' }] } = {}) {
  const tools = createBotTools({
    masterDir: dir, cloneManager: null, googleQuota: null, chatgptQuota: null,
    conversationClient: null, workspaceGuard: createWorkspaceGuard(), enabled: () => false,
  });
  const requests = [];
  const engine = createBotEngine({
    masterDir: dir, botTools: tools,
    listConnections: () => connections,
    resolveConnection: async id => ({ ...(connections.find(c => c.id === id) || connections[0]), id, baseUrl: 'https://example.test/v1', apiKey: 'test' }),
    generateFn: async ({ request, onChunk }) => {
      requests.push(structuredClone(request));
      onChunk({ candidates: [{ content: { parts: [{ text: `reply-${requests.length}` }] } }] });
    },
  });
  t.after(() => engine.close());
  engine.setConfig({ connectionId: connections[0].id });
  return { engine, tools, requests };
}

async function authorizeSend(engine, args, choice = 'session', windowKey = undefined) {
  const first = await engine.sendMessage({ ...args, ...(windowKey ? { windowKey } : {}) });
  if (!first.needsAuthorization) return first;
  return engine.sendMessage({
    ...args, ...(windowKey ? { windowKey } : {}),
    requestId: first.requestId, recipientChallenge: first.challenge, recipientChoice: choice,
  });
}

test('paging returns 50 newest rows with a real next cursor and includes 51st row only when older exists', t => {
  const dir = tempDir(t);
  const facade = createBotHistoryFacade({ masterDir: dir });
  t.after(() => facade.close());
  const sid = facade.getActiveSessionId();
  for (let i = 0; i < 50; i++) {
    facade.appendMessage({ role: i % 2 ? 'assistant' : 'user', text: `消息-${i + 1}`, sessionId: sid, requestId: `rq-${i}` });
  }
  const exact = facade.messagesPage(sid, { limit: 50 });
  assert.equal(exact.messages.length, 50);
  assert.equal(exact.hasMore, false);
  assert.equal(exact.nextBeforeSeq, null);
  facade.appendMessage({ role: 'user', text: '第51条', sessionId: sid, requestId: 'rq-50' });
  const newest = facade.messagesPage(sid, { limit: 50 });
  assert.equal(newest.messages.length, 50);
  assert.equal(newest.hasMore, true);
  assert.equal(newest.nextBeforeSeq, 2);
  assert.equal(newest.total, 51);
  const older = facade.messagesPage(sid, { beforeSeq: newest.nextBeforeSeq, limit: 50 });
  assert.equal(older.messages.length, 1);
  assert.equal(older.messages[0].text, '消息-1');
  assert.equal(older.hasMore, false);
  assert.equal(older.nextBeforeSeq, null);
});

test('search finds early Chinese text, paths, message IDs, and task IDs without losing rows behind recent noise', t => {
  const dir = tempDir(t);
  const facade = createBotHistoryFacade({ masterDir: dir });
  t.after(() => facade.close());
  const sid = facade.getActiveSessionId();
  const first = facade.appendMessage({
    role: 'user', text: '早期约束：中文关键字 /work/proj/旧文件.txt 禁止发布 alpha-task', sessionId: sid, requestId: 'rq-0',
  });
  facade.appendMessage({ role: 'assistant', text: '收到 early-reply', sessionId: sid, requestId: 'rq-0' });
  for (let i = 1; i < 70; i++) {
    facade.appendMessage({ role: 'user', text: `普通第${i}轮`, sessionId: sid, requestId: `rq-${i}` });
    facade.appendMessage({ role: 'assistant', text: `普通回复${i}`, sessionId: sid, requestId: `rq-${i}` });
  }
  facade.appendMessage({ role: 'user', text: '阻断消息 unique-blocked', sessionId: sid, requestId: 'rq-blocked', replayBlocked: true });
  facade.appendMessage({ role: 'user', text: '失败消息 unique-failed', sessionId: sid, requestId: 'rq-failed', status: 'failed' });
  facade.appendMessage({ role: 'user', text: '成组完整消息 unique-group-bad', sessionId: sid, requestId: 'rq-group', status: 'complete' });
  facade.appendMessage({ role: 'assistant', text: '组内被阻断', sessionId: sid, requestId: 'rq-group', status: 'complete', replayBlocked: true });
  facade.appendMessage({ role: 'user', text: '远端私有 unique-remote', channel: 'telegram', thread: 'tg:u:c', timestamp: new Date().toISOString() });
  const db = facade.getCurrentStore().getDatabase();
  db.prepare(`INSERT INTO task_links(operation_id, session_id, generation, request_id, tool_seq, source_message_id, state, job_id, created_at, updated_at)
    VALUES ('op-task', ?, 0, 'rq-0', 1, ?, 'confirmed', 'job-early-123', ?, ?)`)
    .run(sid, first.messageId, new Date().toISOString(), new Date().toISOString());

  const byChinese = facade.searchMessagesPage({ query: '中文关键字 旧文件', sessionId: sid, limit: 10 });
  assert.equal(byChinese.results.length, 1);
  assert.equal(byChinese.results[0].messageId, first.messageId);
  assert.match(byChinese.results[0].snippet, /中文关键字/);
  assert.equal(facade.searchMessagesPage({ query: '/work/proj/旧文件.txt', sessionId: sid }).results[0].messageId, first.messageId);
  assert.equal(facade.searchMessagesPage({ query: first.messageId, sessionId: sid, limit: 10 }).results.some(r => r.messageId === first.messageId), true);
  assert.equal(facade.searchMessagesPage({ query: 'job-early-123', sessionId: sid, limit: 10 }).results[0].messageId, first.messageId);
  for (const query of ['unique-blocked', 'unique-failed', 'unique-group-bad', 'unique-remote']) {
    assert.equal(facade.searchMessagesPage({ query, sessionId: sid }).results.length, 0, `${query} must not be recalled`);
  }
  for (let i = 0; i < 12; i++) facade.appendMessage({ role: 'user', text: `分页搜索词 item-${i}`, sessionId: sid, requestId: `pg-${i}` });
  const page1 = facade.searchMessagesPage({ query: '分页搜索词', sessionId: sid, limit: 10 });
  assert.equal(page1.results.length, 10);
  assert.equal(page1.hasMore, true);
  const page2 = facade.searchMessagesPage({ query: '分页搜索词', sessionId: sid, limit: 10, cursor: page1.nextCursor });
  assert.equal(page2.results.length, 2);
  assert.equal(page2.hasMore, false);
  assert.equal(new Set([...page1.results, ...page2.results].map(r => r.messageId)).size, 12);
});

test('window session and verified project scope prevent cross-project, cross-window temp, deleted and forged source access', async t => {
  const dir = tempDir(t);
  const { engine } = makeEngine(t, dir);
  engine.createSession('A', { mode: 'project', projectId: 'proj-a' }, 'w1');
  const sidA = engine.getState('w1').activeSessionId;
  await authorizeSend(engine, { text: '项目A 第一会话 alpha-a' }, 'session', 'w1');
  const msgA = engine.getState('w1').messages.find(m => m.text.includes('alpha-a'));

  engine.createSession('B', { mode: 'project', projectId: 'proj-a' }, 'w1');
  const sidB = engine.getState('w1').activeSessionId;
  await authorizeSend(engine, { text: '项目A 第二会话 beta-b' }, 'session', 'w1');
  const msgB = engine.getState('w1').messages.find(m => m.text.includes('beta-b'));

  engine.createSession('C', { mode: 'project', projectId: 'proj-b' }, 'w2');
  const sidC = engine.getState('w2').activeSessionId;
  await authorizeSend(engine, { text: '项目B 秘密 gamma-c' }, 'session', 'w2');
  const msgC = engine.getState('w2').messages.find(m => m.text.includes('gamma-c'));

  // w1 is on B (proj-a): project search sees A and B, never C.
  const projectHits = engine.searchHistory({ scope: 'project', query: '会话', limit: 20 }, 'w1');
  assert.equal(projectHits.results.some(r => r.sessionId === sidA), true);
  assert.equal(projectHits.results.some(r => r.sessionId === sidB), true);
  assert.equal(projectHits.results.some(r => r.sessionId === sidC), false);
  assert.equal(engine.searchHistory({ scope: 'project', query: 'gamma-c' }, 'w1').results.length, 0);
  assert.throws(() => engine.searchHistory({ sessionId: sidC, query: 'gamma-c' }, 'w1'), /只能操作当前对话/);
  const sameProjectSource = engine.historySource({ sessionId: sidB, messageId: msgB.messageId }, 'w1');
  assert.match(sameProjectSource.text, /beta-b/);
  assert.throws(() => engine.historySource({ sessionId: sidB, messageId: msgC.messageId }, 'w1'), /不在当前允许范围内/);
  assert.throws(() => engine.historySource({ sessionId: sidC, messageId: msgC.messageId }, 'w1'), /只能操作当前对话/);

  // Temporary session in w1 only searches/reads its own memory, never persistent data.
  engine.createSession('Tmp', { temporary: true }, 'w1');
  const tempId = engine.getState('w1').activeSessionId;
  await engine.sendMessage({ text: '临时 epsilon-e', windowKey: 'w1' });
  const tempHits = engine.searchHistory({ scope: 'session', query: 'epsilon' }, 'w1');
  assert.equal(tempHits.results.length, 1);
  assert.equal(tempHits.results[0].temporary, true);
  assert.equal(engine.searchHistory({ scope: 'project', query: 'epsilon' }, 'w1').results.length, 0);
  assert.throws(() => engine.historySource({ sessionId: tempId, messageId: msgA.messageId }, 'w1'), /不在当前允许范围内/);
  assert.equal(engine.getState('w1').messages[0].text, '临时 epsilon-e');

  // Deleting source session / bound project removes access.
  engine.switchSession(sidB, 'w1');
  engine.deleteSession(sidB, {}, 'w1');
  engine.switchSession(sidA, 'w1');
  assert.throws(() => engine.historySource({ sessionId: sidA, messageId: msgB.messageId }, 'w1'), /不在当前允许范围内/);
  fs.rmSync(path.join(dir, 'gemini', 'config', 'projects', 'proj-a.json'));
  engine.switchSession(sidA, 'w1');
  assert.throws(() => engine.searchHistory({ scope: 'project', query: 'alpha' }, 'w1'), /项目/);
  assert.throws(() => engine.contextPreview({ draft: '项目已删除', windowKey: 'w1' }), /项目/);
});

test('explicit references require source-session authorization, bind challenge to IDs, and once stays isolated', async t => {
  const dir = tempDir(t);
  const { engine, requests } = makeEngine(t, dir, { connections: [
    { id: 'c1', displayName: 'C1', model: 'm1' }, { id: 'c2', displayName: 'C2', model: 'm2' },
  ] });
  engine.createSession('A', { mode: 'project', projectId: 'proj-a' }, 'w1');
  const sidA = engine.getState('w1').activeSessionId;
  await authorizeSend(engine, { text: '目标会话旧内容 target-old' }, 'session', 'w1');
  const oldTarget = engine.getState('w1').messages.find(m => m.text.includes('target-old'));

  engine.createSession('B', { mode: 'project', projectId: 'proj-a' }, 'w1');
  engine.setConfig({ connectionId: 'c2' });
  await authorizeSend(engine, { text: '来源会话原文 source-secret' }, 'session', 'w1');
  await engine.sendMessage({ text: '来源会话第二段 source-two', windowKey: 'w1' });
  const sourceMsg = engine.getState('w1').messages.find(m => m.text.includes('source-secret'));
  const sourceMsg2 = engine.getState('w1').messages.find(m => m.text.includes('source-two'));
  engine.setConfig({ connectionId: 'c1' });
  engine.switchSession(sidA, 'w1');
  const before = requests.length;
  const first = await engine.sendMessage({
    text: '请参考来源回答', requestId: 'ref-1', referenceIds: [sourceMsg.messageId], windowKey: 'w1',
  });
  assert.equal(first.needsAuthorization, true, 'target grant does not authorize an ungranted source session');
  assert.equal(first.scope.references, 1);
  assert.equal(requests.length, before);
  const wrongRefs = await engine.sendMessage({
    text: '请参考来源回答', requestId: 'ref-1', recipientChallenge: first.challenge,
    recipientChoice: 'session', referenceIds: [sourceMsg2.messageId], windowKey: 'w1',
  });
  assert.equal(wrongRefs.needsAuthorization, true, 'changing reference IDs invalidates the challenge');
  const once = await engine.sendMessage({
    text: '请参考来源回答', requestId: 'ref-1', recipientChallenge: wrongRefs.challenge,
    recipientChoice: 'once', referenceIds: [sourceMsg2.messageId], windowKey: 'w1',
  });
  assert.equal(once.isolated, true);
  const onceText = JSON.stringify(requests.at(-1).contents);
  assert.equal(onceText.includes('source-secret'), false, 'once must not include referenced source');
  assert.equal(onceText.includes('target-old'), false, 'once must not include target history');
  assert.match(onceText, /请参考来源回答/);
  const againRef = await engine.sendMessage({
    text: '再次引用来源', requestId: 'ref-2', referenceIds: [sourceMsg.messageId], windowKey: 'w1',
  });
  assert.equal(againRef.needsAuthorization, true, 'source session is not granted by targeting its reference');

  await engine.sendMessage({ text: '当前窗口目标以外', referenceIds: [sourceMsg.messageId], sessionId: 'not-current', windowKey: 'w1' })
    .then(() => assert.fail('should reject'), error => assert.match(error.message, /未找到|只能/));

  // Delete source before a valid challenge is consumed: reference resolution rejects.
  const second = await engine.sendMessage({
    text: '引用删除测试', requestId: 'ref-delete', referenceIds: [sourceMsg.messageId], windowKey: 'w1',
  });
  assert.equal(second.needsAuthorization, true);
  engine.switchSession(engine.getState('w1').sessions.find(s => s.title === 'B').id, 'w1');
  const sidB = engine.getState('w1').activeSessionId;
  engine.deleteSession(sidB, {}, 'w1');
  engine.switchSession(sidA, 'w1');
  await assert.rejects(() => engine.sendMessage({
    text: '引用删除测试', requestId: 'ref-delete', recipientChallenge: second.challenge,
    recipientChoice: 'session', referenceIds: [sourceMsg.messageId], windowKey: 'w1',
  }), error => error.code === 'BOT_HISTORY_SOURCE_UNAVAILABLE');
  assert.equal(validateReferenceIds(['a', 'b', 'c']).length, 3);
  assert.throws(() => validateReferenceIds(['a', 'b', 'c', 'd']), /最多选择 3 条/);
});
