'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadController(sandbox = {}) {
  const base = { globalThis: null, setTimeout, clearTimeout, ...sandbox };
  base.globalThis = base;
  vm.createContext(base);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'lab', 'lab-workspace-bot-state.js'), 'utf8'), base);
  return base.__agyLabUi;
}

async function settle(controller) { await new Promise(setImmediate); controller.flush(); }

function baseState() {
  return {
    revision: 1, config: { connectionId: 'c2' }, connections: [{ id: 'c2', name: 'Conn 2' }],
    activeSessionId: 's1', sessions: [{ id: 's1', title: '旧对话' }], messages: [], events: [], activeRequest: null,
  };
}

test('workspace controller pauses for bound authorization, retries with challenge, and keeps window-only receipts separate from persisted history', async () => {
  const ui = loadController();
  let state = baseState();
  const sendCalls = [];
  let sendBehavior = 'auth';
  const commitCalls = [];
  const newSessionCalls = [];
  const deleteCalls = [];
  const api = {
    onBotEvent: () => () => {},
    botState: async () => ({ ...state, revision: state.revision + 1 }),
    botSend: async (text, hint, opts) => {
      sendCalls.push({ text, opts });
      if (sendBehavior === 'auth') {
        sendBehavior = 'normal';
        return {
          needsAuthorization: true, requestId: opts.requestId, sessionId: opts.sessionId, challenge: 'rc-1',
          recipient: { id: 'c2', name: 'Conn 2' }, scope: { title: '旧对话', mode: 'normal', historyMessages: 4, memoryEntries: 1 },
          options: ['once', 'session', 'cancel'], message: '确认发送旧资料',
        };
      }
      if (sendBehavior === 'local') {
        return {
          localOnly: true, reply: '请确认保存', requestId: opts.requestId,
          memoryDraft: { draftId: 'd1', scopeKind: 'personal', topicKey: '语言', content: '中文' },
        };
      }
      if (sendBehavior === 'local2') {
        return { localOnly: true, reply: '已执行', requestId: opts.requestId };
      }
      return { reply: '最终回复', requestId: opts.requestId };
    },
    botMemoryCommit: async input => { commitCalls.push(input); return { ok: true, status: 'saved' }; },
    botNewSession: async input => { newSessionCalls.push(input); return { ...state, activeSessionId: 'tmp-1', sessions: [{ id: 'tmp-1', title: '临时对话', temporary: true }], temporary: true }; },
    botDeleteSession: async (id, options) => { deleteCalls.push({ id, options }); return state; },
  };
  const controller = ui.createBotWorkspaceController({ api });
  await controller.start();
  try {
    const first = controller.send('旧问题', { sessionId: 's1', requestId: 'r1' });
    assert.equal(first.ok, true);
    await settle(controller);
    let snap = controller.getSnapshot();
    assert.equal(snap.sending, false);
    assert.equal(snap.authorization.challenge, 'rc-1');
    assert.equal(snap.authorization.recipient.name, 'Conn 2');
    assert.equal(snap.authorization.scope.historyMessages, 4);
    assert.equal(snap.draft, '旧问题', 'draft is restored while awaiting confirmation');
    assert.equal(sendCalls[0].opts.recipientChoice, undefined);
    assert.equal(state.messages.length, 0, 'no user message persisted before confirmation');

    controller.confirmAuthorization('session');
    await settle(controller);
    snap = controller.getSnapshot();
    assert.equal(sendCalls.length, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(sendCalls[1].opts)), { sessionId: 's1', requestId: 'r1', recipientChallenge: 'rc-1', recipientChoice: 'session' });
    assert.equal(snap.authorization, null);
    assert.equal(snap.sending, false);
    assert.equal(snap.draft, '');
    assert.equal(snap.localReceipts.length, 0);

    sendBehavior = 'local';
    controller.send('记住：中文', { sessionId: 's1', requestId: 'r2' });
    await settle(controller);
    snap = controller.getSnapshot();
    assert.equal(snap.localReceipts.length, 2);
    assert.equal(snap.localReceipts[0].role, 'user');
    assert.equal(snap.localReceipts[1].memoryDraft.draftId, 'd1');
    assert.equal(snap.messages.length, 0, 'local command receipt is not a persisted message');
    assert.equal(state.messages.length, 0);

    await controller.resolveMemoryDraft('s1', 'd1', true);
    controller.flush();
    snap = controller.getSnapshot();
    assert.equal(commitCalls.length, 1);
    assert.equal(commitCalls[0].draftId, 'd1');
    assert.match(snap.localReceipts[1].text, /已确认保存到长期记忆/);
    assert.equal(snap.localReceipts[1].memoryDraft, undefined);

    sendBehavior = 'local2';
    controller.send('/help', { sessionId: 's1', requestId: 'r3' });
    await settle(controller);
    snap = controller.getSnapshot();
    assert.equal(snap.localReceipts.length, 4);
    controller.dismissReceipt('s1', 'r3');
    controller.flush();
    snap = controller.getSnapshot();
    assert.equal(snap.localReceipts.some(item => item.requestId === 'r3'), false);

    // Session operations accept options; temp creation is explicit.
    controller.newSession({ temporary: true });
    await new Promise(setImmediate);
    assert.deepEqual(newSessionCalls, [{ temporary: true }]);
    controller.deleteSession('tmp-1', { removeMemories: true });
    await new Promise(setImmediate);
    assert.deepEqual(deleteCalls.at(-1), { id: 'tmp-1', options: { removeMemories: true } });
  } finally {
    controller.dispose();
  }
});

test('authorization cancellation preserves draft and stale challenge retriggers prompt', async () => {
  const ui = loadController();
  const state = baseState();
  let calls = 0;
  const api = {
    onBotEvent: () => () => {},
    botState: async () => ({ ...state, revision: calls + 1 }),
    botSend: async (text, hint, opts) => {
      calls += 1;
      if (opts.recipientChoice === 'session') {
        return { needsAuthorization: true, requestId: opts.requestId, challenge: `rc-${calls}`, recipient: { name: 'C' }, scope: {}, options: ['once', 'session', 'cancel'] };
      }
      return { needsAuthorization: true, requestId: opts.requestId, challenge: `rc-${calls}`, recipient: { name: 'C' }, scope: {}, options: ['once', 'session', 'cancel'] };
    },
  };
  const controller = ui.createBotWorkspaceController({ api });
  await controller.start();
  try {
    controller.send('保留草稿', { sessionId: 's1', requestId: 'r-cancel' });
    await settle(controller);
    assert.equal(controller.getSnapshot().authorization.challenge, 'rc-1');
    controller.confirmAuthorization('cancel');
    controller.flush();
    assert.equal(controller.getSnapshot().authorization, null);
    assert.equal(controller.getSnapshot().draft, '保留草稿');
    assert.equal(calls, 1);

    controller.send('再次提问', { sessionId: 's1', requestId: 'r-stale' });
    await settle(controller);
    controller.confirmAuthorization('once');
    await settle(controller);
    const snap = controller.getSnapshot();
    assert.equal(calls, 3);
    assert.equal(snap.authorization.challenge, 'rc-3', 'rejected/expired challenge asks again');
    assert.equal(snap.sending, false);
  } finally {
    controller.dispose();
  }
});

test('failed authorization and local memory confirmation preserve edited drafts and clear transient errors on retry', async () => {
  const ui = loadController();
  let state = baseState();
  let authFail = true;
  let commitFail = true;
  const api = {
    onBotEvent: () => () => {},
    botState: async () => ({ ...state, revision: state.revision + 1 }),
    botSend: async (text, _hint, opts) => {
      if (text === '旧问题' && !opts.recipientChoice) {
        return {
          needsAuthorization: true, requestId: opts.requestId, sessionId: opts.sessionId, challenge: 'rc-chat',
          recipient: { name: 'C' }, scope: { title: '旧对话' }, options: ['once', 'session', 'cancel'],
        };
      }
      if (authFail) { authFail = false; throw new Error('网络失败'); }
      if (opts.requestId === 'r-local') {
        return { localOnly: true, reply: '请确认', requestId: 'r-local', memoryDraft: { draftId: 'd1', scopeKind: 'personal', topicKey: 't', content: 'c' } };
      }
      return { localOnly: true, reply: '完成', requestId: opts.requestId };
    },
    botMemoryCommit: async () => {
      if (commitFail) { commitFail = false; return { ok: false, error: '版本冲突' }; }
      return { ok: true };
    },
  };
  const controller = ui.createBotWorkspaceController({ api });
  await controller.start();
  try {
    controller.send('旧问题', { sessionId: 's1', requestId: 'r-auth' });
    await settle(controller);
    assert.equal(controller.getSnapshot().draft, '旧问题');
    controller.setDraft('s1', '等待期间的新草稿');
    controller.confirmAuthorization('session');
    await settle(controller);
    assert.equal(controller.getSnapshot().draft, '等待期间的新草稿', 'failed auth must not overwrite edited draft');
    assert.match(controller.getSnapshot().errorMsg, /网络失败/);

    controller.send('/remember 记住内容', { sessionId: 's1', requestId: 'r-local' });
    await settle(controller);
    const first = await controller.resolveMemoryDraft('s1', 'd1', true);
    assert.equal(first.ok, false);
    controller.flush();
    let receipt = controller.getSnapshot().localReceipts[1];
    assert.equal(receipt.error, '版本冲突');
    assert.equal(receipt.memoryDraft.draftId, 'd1');
    const retry = await controller.resolveMemoryDraft('s1', 'd1', true);
    assert.equal(retry.ok, true);
    controller.flush();
    receipt = controller.getSnapshot().localReceipts[1];
    assert.equal(receipt.error || '', '', 'successful retry clears stale memory error');
    assert.equal(receipt.memoryDraft, undefined);
  } finally {
    controller.dispose();
  }
});

test('renderer and preload forward recipient choice and challenge fields without stripping', () => {
  const core = fs.readFileSync(path.join(__dirname, '..', 'lab', 'lab-panel-core.js'), 'utf8');
  const preload = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'bundle_base.py'), 'utf8');
  assert.match(core, /botSend:[\s\S]*?\.\.\.\(opts \|\| \{\}\)/);
  assert.match(preload, /'bot-send'/);
  assert.match(preload, /ipcRenderer\.invoke\('agy-lab:' \+ command, \.\.\.args\)/);
});

test('shared inline panel renders authorization options, memory draft confirmation and temporary notice', () => {
  function domNode(tag) {
    const node = {
      tagName: String(tag).toUpperCase(), dataset: {}, style: {}, children: [], attrs: {}, listeners: new Map(),
      value: '', hidden: false, disabled: false, checked: false, className: '', ownText: '', type: '',
      get textContent() { return this.ownText + this.children.map(child => child.textContent || '').join(''); },
      set textContent(text) { this.ownText = String(text || ''); this.children = []; },
      append(...items) { for (const item of items) { if (item == null || item === false || item === true) continue; item.parentElement = this; this.children.push(item); } },
      appendChild(item) { this.append(item); },
      replaceChildren(...items) { this.children = []; this.append(...items); },
      remove() {},
      setAttribute(key, value) {
        const text = String(value); this.attrs[key] = text;
        if (key.startsWith('data-')) this.dataset[key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = text;
      },
      addEventListener(type, fn) { this.listeners.set(type, fn); },
    };
    return node;
  }
  const doc = { createElement: tag => domNode(tag), createElementNS: (_ns, tag) => domNode(tag), createTextNode: text => ({ textContent: String(text), children: [] }) };
  const sandbox = { document: doc, setTimeout, clearTimeout };
  sandbox.window = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const file of ['lab-panel-core.js', 'lab-bot-inline.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'lab', file), 'utf8'), sandbox);
  }
  const ui = sandbox.__agyLabUi;
  const calls = [];
  const panel = ui.buildBotInlinePanel({
    authorization: {
      recipient: { name: 'Conn 2' }, scope: { title: '旧对话', historyMessages: 3, memoryEntries: 1 },
      message: '确认', options: ['once', 'session', 'cancel'],
    },
    onAuth: choice => calls.push(choice),
    temporary: true,
    onEndTemporary: () => calls.push('end-temp'),
  });
  const all = (node, out = []) => { for (const child of node.children || []) { out.push(child); all(child, out); } return out; };
  const by = id => all(panel).find(n => n.dataset?.testid === id);
  assert.ok(by('agy-lab-bot-auth-prompt'));
  assert.match(by('agy-lab-bot-auth-prompt').textContent, /Conn 2.*历史 3.*长期记忆 1/);
  by('agy-lab-bot-auth-once').listeners.get('click')();
  by('agy-lab-bot-auth-session').listeners.get('click')();
  by('agy-lab-bot-auth-cancel').listeners.get('click')();
  assert.deepEqual(calls.slice(0, 3), ['once', 'session', 'cancel']);
  assert.ok(by('agy-lab-bot-temp-notice'));

  const receipt = ui.buildBotInlinePanel({
    receipts: [
      { id: 'u1', requestId: 'r1', role: 'user', text: '记住：中文' },
      { id: 'a1', requestId: 'r1', role: 'assistant', text: '请确认', memoryDraft: { draftId: 'd1', scopeKind: 'personal', topicKey: '语言', content: '中文' }, localState: 'confirm-memory' },
    ],
    onMemoryResolve: (draftId, accept) => calls.push([draftId, accept]),
  });
  assert.ok(receipt);
  const byR = id => all(receipt).find(n => n.dataset?.testid === id);
  byR('agy-lab-bot-memory-save').listeners.get('click')();
  byR('agy-lab-bot-memory-cancel').listeners.get('click')();
  assert.deepEqual(calls.slice(3), [['d1', true], ['d1', false]]);
});
