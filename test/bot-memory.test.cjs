'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBotHistoryFacade } = require('../lab/bot-history-storage.cjs');
const { createBotMemoryService, normalizeContent, normalizeTopic } = require('../lab/bot-memory.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bot-memory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t, projects = ['p-a', 'p-b']) {
  const dir = tempDir(t);
  const facade = createBotHistoryFacade({ masterDir: dir });
  t.after(() => facade.close());
  const events = [];
  const memory = createBotMemoryService({
    historyFacade: facade, isProject: id => projects.includes(id),
    onChange: event => events.push(event),
  });
  const windowKey = 'window-1';
  const save = (input, op = `op-${Math.random()}`) => {
    const prepared = memory.prepare({ windowKey, ...input });
    if (prepared.status === 'unchanged') return prepared;
    return memory.commit({ draftId: prepared.draftId, windowKey, operationId: op });
  };
  return { dir, facade, memory, events, save, windowKey };
}

test('memory input validation rejects credentials, empty values and oversized notes', () => {
  assert.equal(normalizeContent('  以后这个项目回归用分身三  '), '以后这个项目回归用分身三');
  assert.equal(normalizeTopic('  Regression.Target  '), 'regression.target');
  assert.throws(() => normalizeContent(' '), /不能为空/);
  assert.throws(() => normalizeContent('x'.repeat(513)), /不能超过/);
  assert.throws(() => normalizeContent('api_key=abcdef1234567890'), /凭据/);
  assert.throws(() => normalizeContent('Authorization: Bearer abcdefghijklmnop'), /凭据|保存/);
  assert.throws(() => normalizeTopic(''), /主题/);
  assert.throws(() => normalizeTopic('主题\n注入'), /主题/);
});

test('explicit memory lifecycle is draft-only until commit, versioned, idempotent and reversible', t => {
  const f = fixture(t);
  const { memory, save, events, windowKey } = f;
  assert.deepEqual(memory.list().memories, []);
  const prepared = memory.prepare({
    windowKey, scopeKind: 'project', projectId: 'p-a', topicKey: 'regression.target',
    content: '本项目回归用分身三', sourceMessageId: null,
  });
  assert.equal(prepared.status, 'prepared');
  assert.equal(memory.list().memories.length, 0, 'prepare must not persist memory or secret');
  const saved = memory.commit({ draftId: prepared.draftId, windowKey, operationId: 'same-op' });
  assert.equal(saved.status, 'saved');
  assert.equal(saved.memory.version, 1);
  assert.equal(saved.memory.scopeKind, 'project');
  assert.equal(saved.memory.scopeId, 'p-a');
  const retry = memory.commit({ draftId: prepared.draftId, windowKey, operationId: 'same-op' });
  assert.equal(retry.memory.version, 1, 'duplicate operation is idempotent');
  assert.throws(() => memory.commit({ draftId: prepared.draftId, windowKey, operationId: 'next-op' }), /已使用或已过期/);
  assert.equal(memory.list({ projectId: 'p-a' }).memories.length, 1);
  assert.equal(events.length, 1);

  const unchanged = memory.prepare({
    windowKey, scopeKind: 'project', projectId: 'p-a', topicKey: 'regression.target', content: '本项目回归用分身三',
  });
  assert.equal(unchanged.status, 'unchanged');
  assert.throws(() => memory.prepare({
    windowKey, scopeKind: 'project', projectId: 'p-a', topicKey: 'regression.target', content: '本项目回归用分身四',
  }), error => error.code === 'MEMORY_CONFLICT' && error.details.current.version === 1);
  assert.throws(() => memory.prepare({ windowKey, scopeKind: 'project', projectId: 'p-z', topicKey: 'x', content: 'y' }), /项目不存在/);

  const replacement = memory.prepare({
    windowKey, scopeKind: 'project', projectId: 'p-a', topicKey: 'regression.target',
    content: '本项目回归用分身四', confirmReplace: true, expectedVersion: 1,
  });
  assert.equal(replacement.action, 'update');
  const updated = memory.commit({ draftId: replacement.draftId, windowKey, operationId: 'replace-op' });
  assert.equal(updated.memory.version, 2);
  assert.equal(updated.memory.content, '本项目回归用分身四');
  assert.throws(() => memory.prepare({
    windowKey, id: saved.memory.id, action: 'update', expectedVersion: 1, content: '旧窗口写回',
  }), error => error.code === 'MEMORY_CONFLICT');

  const disabled = save({ id: saved.memory.id, action: 'disable', expectedVersion: 2 }, 'disable-op');
  assert.equal(disabled.memory.state, 'disabled');
  assert.equal(memory.contextEntries({ scopeKind: 'project', projectId: 'p-a' }).length, 0);
  const enabled = save({ id: saved.memory.id, action: 'enable', expectedVersion: 3 }, 'enable-op');
  assert.equal(enabled.memory.state, 'active');
  assert.equal(memory.contextEntries({ scopeKind: 'project', projectId: 'p-a' })[0].version, 4);

  const wrongWindow = memory.prepare({ windowKey, id: saved.memory.id, action: 'disable', expectedVersion: 4 });
  assert.equal(wrongWindow.status, 'prepared');
  assert.throws(() => memory.commit({ draftId: wrongWindow.draftId, windowKey: 'other-window' }), error => error.code === 'MEMORY_WINDOW_INVALID');
  const forgot = save({ id: saved.memory.id, action: 'forget', expectedVersion: 4 }, 'forget-op');
  assert.equal(forgot.memory.state, 'forgotten');
  assert.equal(memory.list({ projectId: 'p-a' }).memories.length, 0);
  assert.equal(JSON.stringify(memory.list({ projectId: 'p-a' })).includes('分身四'), false);
  assert.throws(() => memory.prepare({ windowKey, id: saved.memory.id, action: 'enable', expectedVersion: 5 }), /不能恢复/);
  const recreated = save({
    scopeKind: 'project', projectId: 'p-a', topicKey: 'regression.target', content: '重新确认后的规则',
  }, 'recreate-op');
  assert.equal(recreated.memory.version, 1);
  assert.equal(recreated.memory.id !== saved.memory.id, true);
});

test('memory scopes override personal defaults per topic without leaking projects or personal into project-only', t => {
  const f = fixture(t);
  const { save, memory } = f;
  save({ scopeKind: 'personal', topicKey: 'reply.language', content: '用中文回答我' });
  save({ scopeKind: 'project', projectId: 'p-a', topicKey: 'regression.target', content: '分身二' });
  save({ scopeKind: 'project', projectId: 'p-b', topicKey: 'regression.target', content: '分身六' });
  save({ scopeKind: 'project', projectId: 'p-a', topicKey: 'reply.language', content: '项目 A 用英文' });

  const a = memory.contextEntries({ scopeKind: 'project', projectId: 'p-a' });
  assert.deepEqual(a.map(e => [e.topicKey, e.scopeKind, e.content]).sort(), [
    ['regression.target', 'project', '分身二'],
    ['reply.language', 'project', '项目 A 用英文'],
  ]);
  const b = memory.contextEntries({ scopeKind: 'project', projectId: 'p-b' });
  assert.deepEqual(b.map(e => [e.topicKey, e.scopeKind, e.content]).sort(), [
    ['regression.target', 'project', '分身六'],
    ['reply.language', 'personal', '用中文回答我'],
  ]);
  const exclusive = memory.contextEntries({ scopeKind: 'projectOnly', projectId: 'p-a' });
  assert.deepEqual(exclusive.map(e => e.content), ['项目 A 用英文', '分身二'].sort((x, y) => y.localeCompare(x)));
  assert.equal(exclusive.some(e => e.content === '用中文回答我'), false);
  const global = memory.contextEntries({ scopeKind: 'global' });
  assert.deepEqual(global.map(e => e.content), ['用中文回答我']);
  assert.equal(memory.contextEntries({ scopeKind: 'remote' }).length, 0);
  assert.equal(memory.list({ projectId: 'p-a' }).memories.some(m => m.scopeId === 'p-b'), false);
});

test('expired entries stop being recalled and are not silently active', async t => {
  const f = fixture(t);
  const { memory, save } = f;
  const entry = save({
    scopeKind: 'personal', topicKey: 'temporary.preference', content: '仅今天',
    expiresAt: new Date(Date.now() + 40).toISOString(),
  }).memory;
  assert.equal(memory.contextEntries({ scopeKind: 'global' }).length, 1);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(memory.contextEntries({ scopeKind: 'global' }).length, 0);
  const listed = memory.list();
  assert.equal(listed.memories.length, 1);
  assert.equal(listed.memories[0].state, 'expired');
  const db = f.facade.getCurrentStore().getDatabase();
  assert.equal(db.prepare('SELECT state FROM memories WHERE id = ?').get(entry.id).state, 'expired');
});

test('forgotten/corrected memory blocks its source turn from automatic recall and optional source removal', t => {
  const f = fixture(t);
  const { facade, memory, save, windowKey } = f;
  const session = facade.createSession('回归讨论');
  const source = facade.appendMessage({ role: 'user', text: '记住本项目回归用分身二 reply_marker', channel: 'desktop', sessionId: session.id, requestId: 'r1' });
  const reply = facade.appendMessage({ role: 'assistant', text: '已记录', channel: 'desktop', sessionId: session.id, requestId: 'r1' });
  assert.throws(() => memory.prepare({
    windowKey, sessionId: session.id, scopeKind: 'project', projectId: 'p-a',
    topicKey: 'regression.target', content: '分身二', sourceMessageId: reply.messageId,
  }), /只能关联你本人发送的消息/);
  const saved = save({
    windowKey, sessionId: session.id, scopeKind: 'project', projectId: 'p-a',
    topicKey: 'regression.target', content: '分身二', sourceMessageId: source.messageId,
  }).memory;
  assert.equal(saved.sourceMessageId, source.messageId);
  assert.equal(facade.getDesktopMessages(session.id)[0].replayBlocked, undefined);

  const correction = memory.prepare({
    windowKey, sessionId: session.id, id: saved.id, action: 'update', expectedVersion: 1,
    content: '分身三', sourceMessageId: source.messageId, confirmReplace: false,
  });
  assert.equal(correction.action, 'update');
  memory.commit({ draftId: correction.draftId, windowKey, operationId: 'correct-op' });
  assert.equal(facade.getDesktopMessages(session.id)[0].replayBlocked, true);
  assert.equal(facade.getDesktopMessages(session.id)[1].replayBlocked, true);
  assert.equal(memory.list({ projectId: 'p-a' }).memories[0].content, '分身三');

  const forget = memory.prepare({ windowKey, id: saved.id, action: 'forget', expectedVersion: 2, removeSource: true });
  memory.commit({ draftId: forget.draftId, windowKey, operationId: 'forget-remove-op' });
  assert.equal(facade.getDesktopMessages(session.id).length, 0);
  assert.equal(memory.list({ projectId: 'p-a' }).memories.length, 0);
});

test('deleting a conversation keeps confirmed memory independent unless explicitly removed, and purge removes backups', t => {
  const dir = tempDir(t);
  const legacyFile = path.join(dir, 'bot-history.json');
  fs.writeFileSync(legacyFile, JSON.stringify({
    sessions: [{ id: 's-old', title: '旧对话' }],
    messages: [{ role: 'user', text: '旧消息', channel: 'desktop', sessionId: 's-old', timestamp: '2025-01-01T00:00:00.000Z' }],
  }));
  const facade = createBotHistoryFacade({ masterDir: dir });
  t.after(() => facade.close());
  assert.equal(facade.upgradeHistory().ok, true);
  const backup = facade.getStorageStatus().backupPath;
  assert.equal(fs.existsSync(backup), true);
  const memory = createBotMemoryService({ historyFacade: facade, isProject: () => true });
  const session = facade.createSession('新对话');
  const msg = facade.appendMessage({ role: 'user', text: '记住偏好', channel: 'desktop', sessionId: session.id });
  const p = memory.prepare({ windowKey: 'w', sessionId: session.id, scopeKind: 'personal', topicKey: 'reply.language', content: '中文', sourceMessageId: msg.messageId });
  const saved = memory.commit({ draftId: p.draftId, windowKey: 'w', operationId: 'm1' });
  assert.equal(fs.existsSync(backup), false, 'first durable memory mutation removes legacy backup');
  facade.deleteSession(session.id);
  const kept = memory.list().memories.find(m => m.id === saved.memory.id);
  assert.equal(kept.state, 'active');
  assert.equal(kept.sourceMessageId, null);

  const session2 = facade.createSession('第二条');
  const msg2 = facade.appendMessage({ role: 'user', text: '记住另一个', channel: 'desktop', sessionId: session2.id });
  const p2 = memory.prepare({ windowKey: 'w', sessionId: session2.id, scopeKind: 'personal', topicKey: 'other.topic', content: '可移除来源', sourceMessageId: msg2.messageId });
  const saved2 = memory.commit({ draftId: p2.draftId, windowKey: 'w', operationId: 'm2' });
  facade.deleteSession(session2.id, { removeMemories: true });
  assert.equal(memory.list().memories.some(m => m.id === saved2.memory.id), false);
});

test('legacy profile must be explicitly upgraded before memory can prepare or commit', t => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'bot-history.json'), JSON.stringify({ messages: [] }));
  const facade = createBotHistoryFacade({ masterDir: dir });
  t.after(() => facade.close());
  const memory = createBotMemoryService({ historyFacade: facade });
  assert.throws(() => memory.prepare({ windowKey: 'w', scopeKind: 'personal', topicKey: 'x', content: '中文' }), error => error.code === 'MEMORY_STORE_UNAVAILABLE');
  assert.equal(facade.getStorageStatus().migrationRequired, true);
  assert.equal(facade.upgradeHistory().ok, true);
  const prepared = memory.prepare({ windowKey: 'w', scopeKind: 'personal', topicKey: 'x', content: '中文' });
  assert.equal(memory.commit({ draftId: prepared.draftId, windowKey: 'w', operationId: 'op' }).status, 'saved');
});
