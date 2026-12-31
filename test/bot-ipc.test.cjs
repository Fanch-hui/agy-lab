'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createBotIpc, CHAT_EVENTS } = require('../lab/bot-ipc.cjs');

function fakeContext(label) {
  const handlers = new Map();
  const webContents = {
    label, destroyed: false,
    isDestroyed() { return this.destroyed; },
    once(event, fn) { if (event === 'destroyed') this.onDestroyed = fn; },
    destroy() { this.destroyed = true; this.onDestroyed?.(); },
  };
  return { key: label, webContents, handlers };
}

function fixture() {
  const handlers = new Map();
  const calls = [];
  const sent = [];
  const broadcasts = [];
  let listener = null;
  const engine = {
    getState: key => ({ windowKey: key }),
    setConfig: (patch, key) => { calls.push(['config', patch, key]); return { windowKey: key }; },
    sendMessage: args => { calls.push(['send', args]); return { reply: 'ok' }; },
    abort: (target, key) => { calls.push(['abort', target, key]); return { aborted: true }; },
    clearHistory: (sid, key) => { calls.push(['clear', sid, key]); return { windowKey: key }; },
    createSession: (title, options, key) => { calls.push(['create', title, options, key]); return { windowKey: key }; },
    switchSession: (sid, key) => { calls.push(['switch', sid, key]); return { windowKey: key }; },
    deleteSession: (sid, options, key) => { calls.push(['delete', sid, options, key]); return { windowKey: key }; },
    dismissEvents: ids => ({ events: [] }),
    memoryList: () => ({ memories: [] }),
    memoryPrepare: input => { calls.push(['prepare', input]); return { status: 'prepared', draftId: 'd1' }; },
    memoryCommit: input => { calls.push(['commit', input]); return { status: 'saved' }; },
    memoryForget: input => { calls.push(['forget', input]); return { status: 'forgotten' }; },
    upgradeHistory: key => ({ ok: true, state: { windowKey: key } }),
    historyPage: (sid, opts, key) => { calls.push(['page', sid, opts, key]); return { messages: [] }; },
    searchHistory: (opts, key) => { calls.push(['search', opts, key]); return []; },
    contextPreview: input => { calls.push(['preview', input]); return { totalEstimate: 1 }; },
    summaryGet: (sessionId, key) => { calls.push(['summaryGet', sessionId, key]); return { sessionId: 's1', summary: null }; },
    summaryDelete: (input, key) => { calls.push(['summaryDelete', input, key]); return { ok: true, deleted: true }; },
    clearHistoryBackup: key => { calls.push(['clearHistoryBackup', key]); return { ok: true, state: { windowKey: key } }; },
    releaseWindow: key => { calls.push(['release', key]); },
    onEvent: fn => { listener = fn; return () => { listener = null; }; },
  };
  const botChannels = {
    getState: () => ({ telegram: {} }), readAuditLog: () => [],
    saveChannel: () => ({}), toggleChannel: () => ({}), testChannel: () => ({}), onChange: () => () => {},
  };
  const ipc = createBotIpc({
    botEngine: engine, botChannels, botTools: {},
    registerBot: (name, fn) => handlers.set(name, fn),
    broadcastUiEvent: (channel, payload) => broadcasts.push([channel, payload]),
    sendToSender: (webContents, channel, payload) => { sent.push([webContents, channel, payload]); return true; },
  });
  return { ipc, handlers, calls, sent, broadcasts, emit: ev => listener?.(ev), Ch: CHAT_EVENTS };
}

test('Bot IPC binds random per-window keys, ignores spoofed identity fields, and routes chat events only to the origin', () => {
  const { ipc, handlers, calls, sent, broadcasts, emit, Ch } = fixture();
  const w1 = fakeContext('w1');
  const w2 = fakeContext('w2');
  const state1 = handlers.get('bot-state')(w1);
  const state2 = handlers.get('bot-state')(w2);
  const key1 = state1.windowKey;
  const key2 = state2.windowKey;
  assert.match(key1, /^win-[0-9a-f]+$/);
  assert.notEqual(key1, key2);

  // Renderer supplied windowKey/channel/sender fields are ignored; the authenticated sender wins.
  handlers.get('bot-send')(w2, {
    text: 'hello', sessionId: 's1', requestId: 'r1',
    channel: 'telegram', senderId: 'spoof', windowKey: key1,
    recipientChoice: 'session', recipientChallenge: 'ch',
    contextHint: {
      targetCloneId: 'clone-2', projectId: 'p1', workspacePath: '/tmp/work', useWorktree: true,
      check: 'npm test', autoHandoff: false, dependsOn: ['job-1', 7, 'job-2'], extra: 'ignored',
    },
  });
  const send = calls.find(c => c[0] === 'send')[1];
  assert.equal(send.windowKey, key2);
  assert.equal(send.channel, 'desktop');
  assert.equal(send.senderId, 'local');
  assert.equal(send.recipientChoice, 'session');
  assert.equal(send.recipientChallenge, 'ch');
  assert.deepEqual(JSON.parse(JSON.stringify(send.contextHint)), {
    targetCloneId: 'clone-2', projectId: 'p1', workspacePath: '/tmp/work', check: 'npm test',
    useWorktree: true, autoHandoff: false, dependsOn: ['job-1', 'job-2'],
  });
  handlers.get('bot-send')(w2, { text: 'plain', contextHint: 'bad-hint', channel: 'remote' });
  const plain = calls.filter(c => c[0] === 'send').at(-1)[1];
  assert.equal(plain.contextHint, null);
  assert.equal(plain.channel, 'desktop');

  handlers.get('bot-config')(w1, { connectionId: 'c1' });
  assert.deepEqual(calls.find(c => c[0] === 'config'), ['config', { connectionId: 'c1' }, key1]);
  handlers.get('bot-new-session')(w1, { title: '项目会话', mode: 'project', projectId: 'p1', windowKey: key2 });
  const projectCreate = calls.filter(c => c[0] === 'create').at(-1);
  assert.equal(projectCreate[3], key1);
  assert.deepEqual(JSON.parse(JSON.stringify(projectCreate[2])), { mode: 'project', projectId: 'p1' });
  handlers.get('bot-new-session')(w1, { mode: 'normal', projectId: 'p1' });
  assert.deepEqual(JSON.parse(JSON.stringify(calls.filter(c => c[0] === 'create').at(-1)[2])), { mode: 'normal' });
  handlers.get('bot-new-session')(w1, { temporary: true, mode: 'project', projectId: 'p1' });
  assert.deepEqual(JSON.parse(JSON.stringify(calls.filter(c => c[0] === 'create').at(-1)[2])), { temporary: true });
  assert.throws(() => handlers.get('bot-new-session')(w1, { mode: 'invalid' }), /无效的对话模式/);
  handlers.get('bot-delete-session')(w2, 's1', { removeMemories: true });
  assert.deepEqual(calls.find(c => c[0] === 'delete').slice(2), [{ removeMemories: true }, key2]);
  handlers.get('bot-abort')(w2, { requestId: 'r1', sessionId: 's1' });
  assert.deepEqual(calls.find(c => c[0] === 'abort').slice(1), [{ requestId: 'r1', sessionId: 's1' }, key2]);
  handlers.get('bot-memory-prepare')(w1, {
    windowKey: key2, scopeKind: 'personal', topicKey: 't', content: '内容', expectedVersion: 1,
  });
  assert.equal(calls.find(c => c[0] === 'prepare')[1].windowKey, key1);
  assert.equal(calls.find(c => c[0] === 'prepare')[1].expectedVersion, 1);
  handlers.get('bot-memory-commit')(w1, { draftId: 'd1', operationId: 'op', windowKey: key2 });
  assert.deepEqual(calls.find(c => c[0] === 'commit')[1], { draftId: 'd1', operationId: 'op', windowKey: key1 });
  handlers.get('bot-context-preview')(w2, { sessionId: 's1', draft: 'x', windowKey: key1, channel: 'remote' });
  assert.deepEqual(calls.find(c => c[0] === 'preview')[1], { sessionId: 's1', draft: 'x', connectionId: null, windowKey: key2 });
  handlers.get('bot-history-page')(w1, 's1', 100, 50);
  assert.deepEqual(calls.find(c => c[0] === 'page').slice(2), [{ beforeSeq: 100, limit: 50 }, key1]);
  handlers.get('bot-summary-get')(w1, 's1');
  assert.deepEqual(calls.find(c => c[0] === 'summaryGet'), ['summaryGet', 's1', key1]);
  handlers.get('bot-summary-delete')(w2, { sessionId: 's1', expectedId: 'cp-1', windowKey: key1 });
  assert.deepEqual(calls.find(c => c[0] === 'summaryDelete'), ['summaryDelete', { sessionId: 's1', expectedId: 'cp-1' }, key2]);
  handlers.get('bot-history-clear-backup')(w2, { windowKey: key1, backupPath: '/tmp/spoof.json', path: '/tmp/spoof.json' });
  assert.deepEqual(calls.find(c => c[0] === 'clearHistoryBackup'), ['clearHistoryBackup', key2], 'backup cleanup is bound to sender window only');

  // Streaming/tool events go only to their originating live context; global state changes broadcast.
  assert.equal(Ch.has('stream_delta'), true);
  emit({ type: 'stream_delta', windowKey: key1, delta: 'A' });
  assert.deepEqual(sent.map(s => [s[0], s[2].windowKey, s[2].delta]), [[w1.webContents, key1, 'A']]);
  sent.length = 0;
  emit({ type: 'tool_result', windowKey: key2, ok: true });
  assert.deepEqual(sent.map(s => s[0]), [w2.webContents]);
  sent.length = 0;
  emit({ type: 'summary_progress', windowKey: key2, status: 'running', startSeq: 1, endSeq: 2 });
  assert.deepEqual(sent.map(s => [s[0], s[2].type, s[2].status]), [[w2.webContents, 'summary_progress', 'running']]);
  sent.length = 0;
  emit({ type: 'state_changed' });
  assert.equal(sent.length, 0);
  assert.equal(broadcasts.some(([ch, payload]) => ch === 'agy-lab:bot-event' && payload.type === 'state_changed'), true);
  emit({ type: 'task_completed', cloneId: 'c1' });
  assert.equal(broadcasts.some(([, payload]) => payload.type === 'task_completed'), true);

  // Destroyed windows release their selection/temp data and never receive late chat events.
  const leaked = [];
  const originalSend = sent.length;
  w1.webContents.destroy();
  assert.deepEqual(calls.find(c => c[0] === 'release'), ['release', key1]);
  emit({ type: 'stream_delta', windowKey: key1, delta: 'late' });
  assert.equal(sent.length, originalSend, 'late events for closed windows are dropped');
  void leaked;
  ipc.dispose();
  void handlers;
});
