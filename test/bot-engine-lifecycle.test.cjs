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
const { createBotRequestStore } = require('../lab/bot-request-store.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bot-lifecycle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeEngine(t, dir, { connections = [{ id: 'c1', displayName: 'Conn 1', model: 'm1' }], generate = null, config = {} } = {}) {
  const tools = createBotTools({
    masterDir: dir, cloneManager: null, googleQuota: null, chatgptQuota: null,
    conversationClient: null, workspaceGuard: createWorkspaceGuard(), enabled: () => false,
  });
  const calls = [];
  const impl = generate || (async ({ onChunk, request }) => { onChunk({ candidates: [{ content: { parts: [{ text: `reply:${request.contents.length}` }] } }] }); });
  const engine = createBotEngine({
    masterDir: dir, botTools: tools,
    listConnections: () => connections,
    resolveConnection: async id => ({ ...(connections.find(c => c.id === id) || connections[0]), id, baseUrl: 'https://example.test/v1', apiKey: 'test-key' }),
    generateFn: async opts => { calls.push(opts); return impl(opts); },
  });
  t.after(() => engine.close());
  if (config.connectionId || config.commandsOnly) engine.setConfig(config);
  else engine.setConfig({ connectionId: connections[0]?.id || null });
  return { engine, calls, tools };
}

async function authorize(engine, args, choice = 'session') {
  const first = await engine.sendMessage(args);
  if (!first.needsAuthorization) return first;
  assert.ok(first.challenge);
  return engine.sendMessage({ ...args, requestId: first.requestId, recipientChallenge: first.challenge, recipientChoice: choice });
}

test('memory commands stay out of normal history, do not call models, and natural remember needs confirmation', async t => {
  const dir = tempDir(t);
  const { engine, calls } = makeEngine(t, dir, {
    connections: [{ id: 'c1', displayName: 'C1', model: 'm1' }],
    config: { commandsOnly: true },
  });
  const initial = engine.getState();
  const remembered = await engine.sendMessage({ text: '/remember release.policy = 只测试不发布' });
  assert.equal(remembered.localOnly, true);
  assert.match(remembered.reply, /已保存/);
  assert.equal(engine.getState().messages.length, 0, 'local memory command must not be appended');
  assert.equal(engine.getState().sessions[0].title, '新对话');

  const natural = await engine.sendMessage({ text: '记住：我偏好中文回答' });
  assert.equal(natural.localOnly, true);
  assert.ok(natural.memoryDraft?.draftId, 'natural remember must only prepare a draft');
  assert.equal(engine.memoryList().memories.length, 1, 'draft must not be committed before confirmation');
  const confirmed = engine.memoryCommit({ draftId: natural.memoryDraft.draftId, windowKey: 'default', operationId: 'confirm-natural' });
  assert.equal(confirmed.status, 'saved');
  assert.equal(engine.memoryList().memories.length, 2);

  const mixed = await engine.sendMessage({ text: '记住：顺便派发一个任务' });
  assert.match(mixed.reply, /分开/);
  assert.equal(mixed.memoryDraft, undefined);
  assert.equal(engine.memoryList().memories.length, 2);

  const duplicate = await engine.sendMessage({ text: '/remember second.topic = 不重复写入', requestId: 'cmd-idem-1' });
  assert.equal(duplicate.localOnly, true);
  const again = await engine.sendMessage({ text: '/remember second.topic = 不重复写入', requestId: 'cmd-idem-1' });
  assert.equal(again.localOnly, true);
  assert.equal(again.duplicate, true, 'duplicate local request must not execute twice');
  assert.equal(engine.memoryList().memories.filter(m => m.topicKey === 'second.topic').length, 1);

  const forgot = await engine.sendMessage({ text: '/forget release.policy' });
  assert.match(forgot.reply, /已忘记/);
  assert.equal(engine.getState().messages.length, 0);
  const listed = await engine.sendMessage({ text: '/memory' });
  assert.equal(listed.reply.includes('只测试不发布'), false, 'forget receipt and memory list are window-local, not replayable history');
  assert.equal(calls.length, 0);

  engine.setConfig({ connectionId: 'c1' });
  const sent = await authorize(engine, { text: '普通问题' });
  assert.ok(sent.reply);
  const contents = JSON.stringify(calls[0].request.contents);
  assert.match(contents, /我偏好中文回答/);
  assert.equal(contents.includes('只测试不发布'), false);
  assert.equal(contents.includes('/forget'), false);
  assert.equal(engine.getState().messages.some(m => m.text.startsWith('/') || m.text.startsWith('记住')), false);
});

test('first send of old data to a new recipient requires a bound one-time challenge and supports once/session/cancel', async t => {
  const dir = tempDir(t);
  const connections = [
    { id: 'c1', displayName: 'C1', model: 'm1' },
    { id: 'c2', displayName: 'C2', model: 'm2' },
    { id: 'c3', displayName: 'C3', model: 'm3' },
  ];
  const { engine, calls } = makeEngine(t, dir, { connections });
  const first = await engine.sendMessage({ text: '第一段旧历史内容', requestId: 'r-first' });
  assert.ok(first.reply);
  assert.equal(calls.length, 1);
  const countBefore = engine.getState().messages.length;

  engine.setConfig({ connectionId: 'c2' });
  const challengeRes = await engine.sendMessage({ text: '新问题', requestId: 'r-new-1' });
  assert.equal(challengeRes.needsAuthorization, true);
  assert.ok(challengeRes.challenge);
  assert.equal(challengeRes.scope.historyMessages, 2);
  assert.equal(calls.length, 1, 'must not call model before authorization');
  assert.equal(engine.getState().messages.length, countBefore, 'must not append user message before authorization');
  assert.equal(engine.getState().activeRequest, null);
  const checkFacade = createBotHistoryFacade({ masterDir: dir });
  const requestRowCheck = createBotRequestStore({ historyStore: checkFacade });
  assert.equal(requestRowCheck.get('r-new-1', 'desktop', engine.getState().activeSessionId), null);
  checkFacade.close();

  const forged = await engine.sendMessage({ text: '新问题', requestId: 'r-new-1', recipientChoice: 'session' });
  assert.equal(forged.needsAuthorization, true, 'client choice without a valid challenge must not authorize');
  const wrongQuestion = await engine.sendMessage({
    text: '不同的问题', requestId: 'r-new-1', recipientChoice: 'session', recipientChallenge: forged.challenge,
  });
  assert.equal(wrongQuestion.needsAuthorization, true, 'challenge is bound to the exact question/version');

  const sent = await engine.sendMessage({
    text: '新问题', requestId: 'r-new-1', recipientChallenge: challengeRes.challenge, recipientChoice: 'session',
  });
  assert.ok(sent.reply);
  assert.equal(calls.length, 2);
  assert.match(JSON.stringify(calls[1].request.contents), /第一段旧历史内容/);
  assert.match(calls[1].cache.key, /^agy-bot-[0-9a-f]{24}$/);
  assert.notEqual(calls[1].cache.key, calls[0].cache.key, 'different recipient bindings use different opaque cache keys');
  assert.notEqual(calls[1].cache.session, calls[0].cache.session);
  const afterSession = engine.getState();
  await engine.sendMessage({ text: '已授权后的下一问', requestId: 'r-new-2' });
  assert.equal(calls.length, 3, 'session grant should avoid re-prompting for the same recipient');

  engine.setConfig({ connectionId: 'c3' });
  const oncePrompt = await engine.sendMessage({ text: '仅本次', requestId: 'r-new-3' });
  assert.equal(oncePrompt.needsAuthorization, true);
  const once = await engine.sendMessage({
    text: '仅本次', requestId: 'r-new-3', recipientChallenge: oncePrompt.challenge, recipientChoice: 'once',
  });
  assert.equal(once.isolated, true);
  assert.equal(calls.length, 4);
  const onceContents = JSON.stringify(calls[3].request.contents);
  assert.equal(onceContents.includes('第一段旧历史内容'), false, 'once must not include old history');
  assert.equal(onceContents.includes('已授权后的下一问'), false);
  assert.equal(calls[3].cache, undefined, 'once must not reuse or create session cache keys');
  const promptAgain = await engine.sendMessage({ text: '第二次', requestId: 'r-new-4' });
  assert.equal(promptAgain.needsAuthorization, true, 'once must not grant session reuse');

  const cancelled = await engine.sendMessage({
    text: '第二次', requestId: 'r-new-4', recipientChallenge: promptAgain.challenge, recipientChoice: 'cancel',
  });
  assert.equal(cancelled.cancelled, true);
  assert.equal(calls.length, 4);
  assert.equal(engine.getState().messages.some(m => m.text === '第二次'), false);

  // Changing stored data invalidates an outstanding challenge.
  engine.setConfig({ connectionId: 'c3' });
  // A separate session has no old data; use another window selecting the original session.
  const originalSession = afterSession.activeSessionId;
  engine.switchSession(originalSession, 'win-b');
  const prompt2 = await engine.sendMessage({ text: '确认前会变化', sessionId: originalSession, windowKey: 'win-b', requestId: 'r-new-6' });
  assert.equal(prompt2.needsAuthorization, true);
  const saved = engine.memoryPrepare({ windowKey: 'win-b', scopeKind: 'personal', topicKey: 'changed', content: '确认前数据变化' });
  engine.memoryCommit({ draftId: saved.draftId, windowKey: 'win-b', operationId: 'change-before-confirm' });
  const stale = await engine.sendMessage({
    text: '确认前会变化', sessionId: originalSession, windowKey: 'win-b', requestId: 'r-new-6',
    recipientChallenge: prompt2.challenge, recipientChoice: 'session',
  });
  assert.equal(stale.needsAuthorization, true, 'data/version change must invalidate the old challenge');
});

test('request ids are idempotent across retries/restart, failures stay non-replayable, and interrupted runs never auto-replay', async t => {
  const dir = tempDir(t);
  let failNext = false;
  const { engine, calls } = makeEngine(t, dir, {
    generate: async ({ onChunk, request }) => {
      if (failNext) throw new Error('mock failure');
      onChunk({ candidates: [{ content: { parts: [{ text: `answer:${request.contents.length}` }] } }] });
    },
  });
  const first = await engine.sendMessage({ text: '提交一次', requestId: 'req-idem-1' });
  assert.equal(first.duplicate, undefined);
  assert.equal(engine.getState().messages.length, 2);
  const duplicate = await engine.sendMessage({ text: '提交两次的重复正文', requestId: 'req-idem-1' });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.reply, first.reply);
  assert.equal(engine.getState().messages.length, 2);
  assert.equal(calls.length, 1);

  failNext = true;
  await assert.rejects(() => engine.sendMessage({ text: '失败内容不重放', requestId: 'req-fail-1' }), /mock failure/);
  const userRow = engine.getState().messages.find(m => m.text === '失败内容不重放');
  assert.equal(userRow.status, 'failed');
  assert.equal(engine.getState().messages.some(m => m.role === 'assistant' && m.requestId === 'req-fail-1'), false);
  const dupFailed = await engine.sendMessage({ text: '失败内容不重放', requestId: 'req-fail-1' });
  assert.equal(dupFailed.duplicate, true);
  assert.match(dupFailed.reply, /未自动重放/);
  assert.equal(calls.length, 2, 'duplicate failed request must not invoke the model again');
  failNext = false;
  await authorize(engine, { text: '下一轮正常', requestId: 'req-next-1' });
  const nextContents = JSON.stringify(calls.at(-1).request.contents);
  assert.equal(nextContents.includes('失败内容不重放'), false, 'failed turn must not be replayed');
  assert.equal(nextContents.includes('提交一次'), true);

  // Simulate a process crash while a request was running.
  const sessionId = engine.getState().activeSessionId;
  const facade = createBotHistoryFacade({ masterDir: dir });
  const store = createBotRequestStore({ historyStore: facade });
  store.beginWithUser({ requestId: 'req-crashed', scopeId: sessionId, userMessage: { text: '崩溃前问题' } });
  facade.close();
  const restarted = createBotEngine({
    masterDir: dir,
    botTools: createBotTools({
      masterDir: dir, cloneManager: null, googleQuota: null, chatgptQuota: null,
      conversationClient: null, workspaceGuard: createWorkspaceGuard(), enabled: () => false,
    }),
    listConnections: () => [{ id: 'c1', displayName: 'C1', model: 'm1' }],
    resolveConnection: async () => ({ id: 'c1', model: 'm1', baseUrl: 'https://example.test/v1', apiKey: 'test' }),
    generateFn: async () => { throw new Error('must not regenerate crashed request'); },
  });
  t.after(() => restarted.close());
  restarted.setConfig({ connectionId: 'c1' });
  const interrupted = await restarted.sendMessage({ text: '崩溃前问题', requestId: 'req-crashed' });
  assert.equal(interrupted.duplicate, true);
  assert.equal(interrupted.interrupted, true);
  assert.match(interrupted.reply, /未自动重放/);
  assert.equal(restarted.getState().messages.filter(m => m.text === '崩溃前问题').length, 1);
});

test('temporary conversations stay in memory, reject tools/commands, and clear on window release', async t => {
  const dir = tempDir(t);
  const { engine, calls } = makeEngine(t, dir);
  const state = engine.createSession('临时测试', { temporary: true }, 'win-temp');
  assert.equal(state.activeSessionId.startsWith('tmp-'), true);
  assert.equal(state.temporary, true);
  const res = await engine.sendMessage({ text: '临时秘密问题', windowKey: 'win-temp' });
  assert.equal(res.temporary, true);
  assert.equal(engine.getState('win-temp').messages.length, 2);
  assert.equal(engine.getState().activeSessionId, 'default', 'other window does not switch to temp');
  assert.equal(engine.getState().messages.length, 0);
  assert.equal(calls[0].request.tools, undefined, 'temporary requests expose no tools');
  assert.equal(engine.getState('win-temp').sessions.some(s => s.temporary), true);
  const denied = await engine.sendMessage({ text: '/remember secret = 不该保存', windowKey: 'win-temp' });
  assert.equal(denied.localOnly, true);
  assert.match(denied.reply, /临时对话/);
  const slashDenied = await engine.sendMessage({ text: '/settings', windowKey: 'win-temp' });
  assert.match(slashDenied.reply, /临时对话/);
  const storage = engine.getState().storage;
  const facade = createBotHistoryFacade({ masterDir: dir });
  const db = facade.getCurrentStore().getDatabase();
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n), 0);
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n), 1);
  assert.equal(fs.existsSync(path.join(dir, 'bot-history.json')), false);
  facade.close();
  engine.releaseWindow('win-temp');
  assert.equal(engine.getState('win-temp').activeSessionId, 'default');
  assert.equal(engine.getState('win-temp').sessions.some(s => s.temporary), false);
  assert.equal(storage.kind, 'sqlite');
});

test('session creation validates mode and project binding; commands never borrow desktop memory for temp or remote', async t => {
  const dir = tempDir(t);
  const projects = path.join(dir, 'gemini', 'config', 'projects');
  fs.mkdirSync(projects, { recursive: true });
  fs.writeFileSync(path.join(projects, 'p1.json'), JSON.stringify({ id: 'p1', name: 'Project 1', path: '/work/p1' }));
  const { engine, calls } = makeEngine(t, dir, { config: { commandsOnly: true } });
  const saved = await engine.sendMessage({ text: '/remember personal.language = 桌面私密偏好' });
  assert.match(saved.reply, /已保存/);

  const temp = engine.createSession('临时测试', { temporary: true, mode: 'project', projectId: 'p1' }, 'win-t');
  const tempSession = temp.sessions.find(session => session.id === temp.activeSessionId);
  assert.equal(tempSession.temporary, true);
  assert.equal(tempSession.projectId || null, null, 'temporary chat never inherits a project binding');
  assert.equal(temp.temporary, true);
  const tempCmd = await engine.sendMessage({ text: '/memory', windowKey: 'win-t' });
  assert.match(tempCmd.reply, /长期记忆仅在桌面持久对话中可用/);
  assert.equal(tempCmd.reply.includes('桌面私密偏好'), false);
  const remoteCmd = await engine.sendMessage({ text: '/memory', channel: 'telegram', senderId: 'u', chatId: 'c' });
  assert.match(remoteCmd.reply, /长期记忆仅在桌面持久对话中可用/);
  assert.equal(remoteCmd.reply.includes('桌面私密偏好'), false);

  const normal = engine.createSession('普通对话', { mode: 'normal', projectId: 'p1' }, 'win-n');
  const normalSession = normal.sessions.find(session => session.id === normal.activeSessionId);
  assert.equal(normalSession.mode, 'normal');
  assert.equal(normalSession.projectId || null, null, 'normal mode ignores unverified projectId');
  assert.throws(() => engine.createSession('坏模式', { mode: 'invalid' }), /无效的对话模式/);
  assert.throws(() => engine.createSession('坏项目', { mode: 'project', projectId: 'missing' }), /不存在或不可用/);
  const project = engine.createSession('项目对话', { mode: 'project', projectId: 'p1' }, 'win-p');
  const projectSession = project.sessions.find(session => session.id === project.activeSessionId);
  assert.equal(projectSession.projectId, 'p1');
  assert.equal(projectSession.projectName, 'Project 1');
  assert.equal(calls.length, 0);
});

test('remote abort during pre-tool validation stops before executing any tool', async t => {
  const dir = tempDir(t);
  const tools = createBotTools({
    masterDir: dir, cloneManager: null, googleQuota: null, chatgptQuota: null,
    conversationClient: null, workspaceGuard: createWorkspaceGuard(), enabled: () => false,
  });
  let toolExecuted = 0;
  tools.execute = async () => { toolExecuted += 1; return { ok: true }; };
  const controller = new AbortController();
  let resolveCalls = 0;
  let generateCalls = 0;
  const engine = createBotEngine({
    masterDir: dir, botTools: tools,
    listConnections: () => [{ id: 'c1', displayName: 'C1', model: 'm1' }],
    resolveConnection: async id => {
      resolveCalls += 1;
      if (resolveCalls === 2) {
        controller.abort();
        await new Promise(resolve => setImmediate(resolve));
      }
      return { id, model: 'm1', baseUrl: 'https://example.test/v1', apiKey: 'test' };
    },
    generateFn: async ({ signal, onChunk }) => {
      generateCalls += 1;
      if (generateCalls === 1 && !signal.aborted) {
        onChunk({ candidates: [{ content: { parts: [{ functionCall: { name: 'get_quota_overview', args: {} } }] } }] });
      }
    },
  });
  t.after(() => engine.close());
  engine.setConfig({ connectionId: 'c1' });
  const res = await engine.sendMessage({
    channel: 'telegram', senderId: 'u', chatId: 'c', text: '执行远程操作', signal: controller.signal,
  });
  assert.equal(res.aborted, true);
  assert.equal(toolExecuted, 0, 'aborted remote request must not execute tools');
  assert.equal(generateCalls, 1);
});

test('per-window selections and request ownership do not leak or jump to another window', async t => {
  const dir = tempDir(t);
  let release;
  const { engine } = makeEngine(t, dir, {
    generate: async ({ onChunk }) => {
      onChunk({ candidates: [{ content: { parts: [{ text: '慢回复' }] } }] });
      await new Promise(resolve => { release = resolve; });
    },
  });
  const a = engine.createSession('窗口 A 会话');
  const idA = a.activeSessionId;
  const b = engine.createSession('窗口 B 会话', {}, 'win-b');
  const idB = b.activeSessionId;
  assert.equal(engine.getState().activeSessionId, idA);
  assert.equal(engine.getState('win-b').activeSessionId, idB);
  assert.equal(engine.switchSession(idB).activeSessionId, idB);
  assert.equal(engine.getState('win-b').activeSessionId, idB);
  engine.switchSession(idA);
  const pending = engine.sendMessage({ text: '长请求', sessionId: idA, requestId: 'r-window-a' });
  await new Promise(setImmediate);
  assert.equal(engine.getState('win-b').activeRequest, null, 'other window never receives request ownership');
  assert.equal(engine.abort({ sessionId: idB, requestId: 'r-window-a' }).aborted, false);
  assert.equal(engine.getState().activeRequest.requestId, 'r-window-a');
  release();
  await pending;
  assert.equal(engine.getState().activeRequest, null);

  const deleted = engine.deleteSession(idB, {}, 'win-b');
  const after = engine.getState('win-b');
  assert.equal(after.activeSessionId, '', 'deleted window selection becomes blank instead of jumping to another session');
  assert.equal(after.messages.length, 0);
  assert.equal(engine.getState().activeSessionId, idA);
  assert.equal(deleted.activeSessionId, '');
  engine.createSession('B 新对话', {}, 'win-b');
  assert.notEqual(engine.getState('win-b').activeSessionId, idA);
});
