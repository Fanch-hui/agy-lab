'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBotTools } = require('../lab/bot-tools.cjs');
const { createBotEngine } = require('../lab/bot-engine.cjs');
const { createWorkspaceGuard } = require('../lab/workspace-guard.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bot-memory-engine-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projects = path.join(dir, 'gemini', 'config', 'projects');
  fs.mkdirSync(projects, { recursive: true });
  fs.writeFileSync(path.join(projects, 'proj-a.json'), JSON.stringify({ id: 'proj-a', name: 'Project A', path: '/work/a' }));
  fs.writeFileSync(path.join(projects, 'proj-b.json'), JSON.stringify({ id: 'proj-b', name: 'Project B', path: '/work/b' }));
  return dir;
}

function makeEngine(t, dir, { connection = { id: 'mock-conn', displayName: 'Mock', model: 'mock-1', contextTokens: 128000 }, requests = [], reply = '已处理' } = {}) {
  const tools = createBotTools({
    masterDir: dir, cloneManager: null, googleQuota: null, chatgptQuota: null,
    conversationClient: null, workspaceGuard: createWorkspaceGuard(), enabled: () => false,
  });
  let seq = 0;
  const engine = createBotEngine({
    masterDir: dir, botTools: tools,
    listConnections: () => [connection],
    resolveConnection: async id => ({ ...connection, id, baseUrl: 'https://example.test/v1', apiKey: 'test-key' }),
    generateFn: async ({ request, onChunk }) => {
      seq += 1;
      requests.push({ contents: structuredClone(request.contents), connection });
      onChunk({ candidates: [{ content: { parts: [{ text: `${reply}-${seq}` }] } }] });
    },
  });
  t.after(() => engine.close());
  engine.setConfig({ connectionId: connection.id });
  return engine;
}

function saveMemory(engine, input, windowKey = 'w1') {
  const prepared = engine.memoryPrepare({ windowKey, ...input });
  if (prepared.status === 'unchanged') return prepared;
  return engine.memoryCommit({ draftId: prepared.draftId, windowKey, operationId: `op-${Date.now()}-${Math.random()}` });
}

async function authorizeSend(engine, args, choice = 'session') {
  const first = await engine.sendMessage(args);
  if (!first.needsAuthorization) return first;
  assert.ok(first.challenge);
  return engine.sendMessage({
    ...args, requestId: first.requestId, recipientChallenge: first.challenge, recipientChoice: choice,
  });
}

test('project and personal memories enter real model requests in scope, with project overrides and no remote leak', t => {
  const dir = tempDir(t);
  const requests = [];
  const engine = makeEngine(t, dir, { requests });
  engine.createSession('项目 A 对话', { mode: 'project', projectId: 'proj-a' });
  saveMemory(engine, { scopeKind: 'personal', topicKey: 'reply.language', content: '用中文回答我' });
  saveMemory(engine, { scopeKind: 'project', projectId: 'proj-a', topicKey: 'reply.language', content: '本项目用英文回答' });
  saveMemory(engine, { scopeKind: 'project', projectId: 'proj-a', topicKey: 'regression.target', content: '本项目回归用分身三' });
  saveMemory(engine, { scopeKind: 'project', projectId: 'proj-b', topicKey: 'regression.target', content: '项目 B 用分身六' });

  const preview = engine.contextPreview({ sessionId: engine.getState().activeSessionId, draft: '继续回归' });
  assert.equal(preview.scope.mode, 'project');
  assert.equal(preview.memoryEntries.some(item => item.content === '项目 B 用分身六'), false);
  assert.equal(preview.memoryEntries.some(item => item.content === '本项目回归用分身三'), true);
  assert.equal(preview.memoryEntries.some(item => item.content === '用中文回答我'), false, 'project topic overrides identical personal topic');

  return authorizeSend(engine, { text: '继续回归' }).then(async () => {
    const text = requests[0].contents.at(-1).parts[0].text;
    assert.match(text, /已确认的长期记忆/);
    assert.match(text, /本项目用英文回答/);
    assert.match(text, /本项目回归用分身三/);
    assert.match(text, /^\[调度偏好: 项目=proj-a\]/);
    assert.match(text, /用户消息：\n继续回归$/);
    assert.equal(text.includes('用中文回答我'), false);
    assert.equal(text.includes('项目 B 用分身六'), false);

    const remoteRequests = [];
    const remote = makeEngine(t, tempDir(t), { requests: remoteRequests });
    saveMemory(remote, { scopeKind: 'personal', topicKey: 'reply.language', content: '不要把桌面偏好带到远程' });
    await remote.sendMessage({ channel: 'telegram', senderId: 'u1', chatId: 'c1', text: '远程问题' });
    assert.equal(remoteRequests[0].contents.at(-1).parts[0].text, '远程问题');

    engine.createSession('项目专属', { mode: 'projectOnly', projectId: 'proj-a' });
    saveMemory(engine, { scopeKind: 'personal', topicKey: 'other.preference', content: '项目专属不应带入个人偏好' });
    const exclusivePreview = engine.contextPreview({ sessionId: engine.getState().activeSessionId, draft: '问题' });
    assert.equal(exclusivePreview.memoryEntries.some(item => item.content.includes('个人偏好')), false);
  });
});

test('forgetting a memory removes it from later requests and blocks its source turn from automatic replay', async t => {
  const dir = tempDir(t);
  const requests = [];
  const engine = makeEngine(t, dir, { requests });
  await engine.sendMessage({ text: '本次只测试不发布 alpha-marker，请核对' });
  const source = engine.getState().messages.find(message => message.role === 'user' && message.text.includes('alpha-marker'));
  assert.ok(source?.messageId);
  const saved = saveMemory(engine, {
    scopeKind: 'personal', topicKey: 'release.policy',
    content: '本轮只测试不发布', sourceMessageId: source.messageId,
  });
  await engine.sendMessage({ text: '下一轮包含记忆和旧原文吗' });
  const withMemory = requests[1].contents[0].parts[0].text;
  assert.match(withMemory, /本轮只测试不发布/);
  assert.match(JSON.stringify(requests[1].contents), /alpha-marker/);
  const forget = engine.memoryForget({ windowKey: 'w1', id: saved.memory.id, expectedVersion: saved.memory.version, operationId: 'forget-release' });
  assert.equal(forget.memory.state, 'forgotten');
  await engine.sendMessage({ text: '忘记后继续' });
  const afterForget = requests[2].contents.at(-1).parts[0].text;
  assert.equal(JSON.stringify(requests[2].contents).includes('本轮只测试不发布'), false);
  assert.equal(JSON.stringify(requests[2].contents).includes('alpha-marker'), false, 'source turn is not automatically replayed after forgetting');
  assert.equal(afterForget, '忘记后继续');
  assert.equal(engine.memoryList().memories.some(item => item.id === saved.memory.id), false);
});

test('context budget caps memory share and reports exclusions for an 8K model window', t => {
  const dir = tempDir(t);
  const requests = [];
  const engine = makeEngine(t, dir, {
    requests,
    connection: {
      id: 'small-conn', displayName: 'Small', model: 'small',
      contextTokens: 8000, providerContextTokens: 8000, providerOutputTokens: 1024,
    },
  });
  for (let i = 0; i < 6; i++) {
    saveMemory(engine, { scopeKind: 'personal', topicKey: `preference.${i}`, content: '偏好内容'.repeat(20) });
  }
  const preview = engine.contextPreview({ draft: '测试' });
  assert.equal(preview.availableInput <= 6627, true);
  assert.equal(preview.memory <= Math.floor(preview.availableInput * 0.05), true);
  assert.equal(preview.memoryExcluded.length + preview.memoryIncluded.length, 6);
  assert.equal(preview.memoryExcluded.length > 0, true);
  assert.equal(preview.estimated, false);
});

test('memory is gated behind explicit legacy upgrade and project validation', t => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'bot-history.json'), JSON.stringify({ messages: [{ role: 'user', text: '旧记录' }] }));
  const requests = [];
  const engine = makeEngine(t, dir, { requests });
  assert.equal(engine.getState().storage.kind, 'legacy');
  assert.throws(() => engine.memoryPrepare({
    windowKey: 'w1', scopeKind: 'personal', topicKey: 'x', content: '不能绕过升级',
  }), error => error.code === 'MEMORY_STORE_UNAVAILABLE');
  const upgraded = engine.upgradeHistory();
  assert.equal(upgraded.ok, true);
  assert.equal(engine.getState().storage.kind, 'sqlite');
  assert.throws(() => engine.memoryPrepare({
    windowKey: 'w1', scopeKind: 'project', projectId: 'unknown', topicKey: 'x', content: '无效项目',
  }), error => error.code === 'MEMORY_PROJECT_INVALID');
  assert.equal(engine.getState().messages[0].text, '旧记录');
});
