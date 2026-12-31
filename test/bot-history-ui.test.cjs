'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function domNode(tag) {
  const node = {
    tagName: String(tag).toUpperCase(), dataset: {}, style: {}, children: [], attrs: {}, listeners: new Map(),
    value: '', hidden: false, disabled: false, checked: false, className: '', ownText: '', type: '',
    parentElement: null, scrollTop: 0, scrollHeight: 0, clientHeight: 0,
    get textContent() { return this.ownText + this.children.map(child => child.textContent || '').join(''); },
    set textContent(text) { this.ownText = String(text || ''); this.children = []; },
    append(...items) {
      for (const item of items) {
        if (item == null || item === false || item === true) continue;
        if (Array.isArray(item)) { this.append(...item); continue; }
        if (typeof item === 'object') item.parentElement = this;
        this.children.push(item);
      }
    },
    appendChild(item) { this.append(item); },
    replaceChildren(...items) { this.children = []; this.append(...items); },
    contains(target) { return target === this || this.children.some(c => c?.contains?.(target)); },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const out = [];
      const walk = item => {
        for (const child of item.children || []) {
          if (typeof child !== 'object') continue;
          if (matches(child, sel)) out.push(child);
          walk(child);
        }
      };
      walk(this); return out;
    },
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this); },
    setAttribute(key, value) {
      const text = String(value); this.attrs[key] = text;
      if (key.startsWith('data-')) this.dataset[key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = text;
    },
    getAttribute(key) { return this.attrs[key] ?? null; },
    addEventListener(type, fn) { this.listeners.set(type, fn); },
    removeEventListener(type) { this.listeners.delete(type); },
    focus() { if (globalThis.document) globalThis.document.activeElement = this; },
    setSelectionRange() {},
  };
  return node;
}

function matches(node, selector) {
  if (!selector) return false;
  if (/^[a-z]+$/i.test(selector)) return node.tagName === selector.toUpperCase();
  if (selector.startsWith('.')) return String(node.className || '').split(/\s+/).includes(selector.slice(1));
  if (selector === '[data-testid]') return Boolean(node.dataset?.testid);
  const ds = selector.match(/^\[data-testid="(.+)"\]$/);
  return ds ? node.dataset?.testid === ds[1] : false;
}

function loadUi({ withDom = false } = {}) {
  const doc = withDom ? {
    body: domNode('body'), activeElement: null,
    createElement: tag => domNode(tag), createElementNS: (_ns, tag) => domNode(tag),
    createTextNode: text => ({ textContent: String(text), children: [] }),
    addEventListener() {}, removeEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
  } : undefined;
  const base = {
    setTimeout, clearTimeout, setImmediate,
    ...(doc ? { document: doc } : {}),
  };
  base.window = base.top = base.globalThis = base;
  vm.createContext(base);
  const run = name => vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'lab', name), 'utf8'), base);
  run('lab-panel-core.js');
  run('lab-bot-history-state.js');
  run('lab-workspace-bot-state.js');
  if (withDom) run('lab-bot-history.js');
  return { sandbox: base, ui: base.__agyLabUi, doc, run };
}

function tick() { return new Promise(resolve => setImmediate(resolve)); }
function plain(value) { return JSON.parse(JSON.stringify(value)); }

test('history state discards late pages after session switch or generation change and validates page session', async () => {
  const { ui } = loadUi();
  const pages = [];
  const api = { botHistoryPage: () => { const d = deferred(); pages.push(d); return d.promise; } };
  const history = ui.createBotHistoryUi({ api });
  history.syncSession({
    sessionId: 's1', generation: 1, messages: [{ messageId: 'm51', seq: 51, role: 'user', text: 'new' }],
    history: { hasMore: true, total: 100, nextBeforeSeq: 51 },
  });
  const first = history.loadEarlier();
  assert.equal(history.getMeta().loading, true);
  history.syncSession({
    sessionId: 's2', generation: 0, messages: [{ messageId: 'n1', seq: 1, role: 'user', text: 'other' }],
    history: { hasMore: false, total: 1 },
  });
  pages[0].resolve({ sessionId: 's1', messages: [{ messageId: 'm1', seq: 1, role: 'user', text: 'old' }], hasMore: false, nextBeforeSeq: null });
  await first;
  assert.equal(history.getMessages('s2').length, 1);
  assert.equal(history.getMessages('s2')[0].messageId, 'n1');
  history.syncSession({ sessionId: 's1', generation: 1, messages: [{ messageId: 'm51', seq: 51, role: 'user', text: 'new' }], history: { hasMore: true, total: 100 } });
  assert.equal(history.getMessages('s1').some(m => m.messageId === 'm1'), false, 'late page from old session must not return');

  const second = history.loadEarlier();
  history.syncSession({ sessionId: 's1', generation: 2, messages: [{ messageId: 'm101', seq: 101, role: 'user', text: 'cleared' }], history: { hasMore: false, total: 1 } });
  pages[1].resolve({ sessionId: 's1', messages: [{ messageId: 'm2', seq: 2, role: 'user', text: 'old2' }], hasMore: false });
  await second;
  assert.deepEqual(plain(history.getMessages('s1').map(m => m.messageId)), ['m101']);

  history.syncSession({ sessionId: 's1', generation: 2, messages: [{ messageId: 'm101', seq: 101, role: 'user', text: 'cleared' }], history: { hasMore: true, total: 101 } });
  const third = history.loadEarlier();
  pages[2].resolve({ sessionId: 'different', messages: [{ messageId: 'bad', seq: 1 }], hasMore: false });
  const res = await third;
  assert.equal(res.ok, false);
  assert.match(history.getMeta().error, /分页会话不匹配/);
  assert.equal(history.getMessages('s1').some(m => m.messageId === 'bad'), false);
});

test('history state merges pages without duplicates across refresh and preserves old rows', async () => {
  const { ui } = loadUi();
  const pages = [];
  const api = { botHistoryPage: () => { const d = deferred(); pages.push(d); return d.promise; } };
  const history = ui.createBotHistoryUi({ api });
  history.syncSession({
    sessionId: 's1', generation: 1,
    messages: [{ messageId: 'm52', seq: 52, role: 'user', text: 'base' }],
    history: { hasMore: true, total: 100, nextBeforeSeq: 51 },
  });
  const load = history.loadEarlier();
  pages[0].resolve({
    sessionId: 's1', hasMore: true, nextBeforeSeq: 1, total: 100,
    messages: [{ messageId: 'm51', seq: 51, role: 'user', text: 'old51' }, { messageId: 'm52', seq: 52, role: 'user', text: 'old52' }],
  });
  await load;
  assert.deepEqual(plain(history.getMessages('s1').map(m => m.seq)), [51, 52]);
  assert.equal(history.getMessages('s1').find(m => m.seq === 52).text, 'base', 'authoritative page replaces older duplicate');
  history.syncSession({
    sessionId: 's1', generation: 1,
    messages: [{ messageId: 'm52', seq: 52, role: 'user', text: 'base' }, { messageId: 'm53', seq: 53, role: 'user', text: 'new' }],
    history: { hasMore: true, total: 101, nextBeforeSeq: 52 },
  });
  assert.deepEqual(plain(history.getMessages('s1').map(m => m.seq)), [51, 52, 53]);
});

test('search and source reads discard late results, send only current session and message IDs, and cap references', async () => {
  const { ui } = loadUi();
  const searches = [];
  const sources = [];
  let currentSourceSession = 'source-hit-session';
  const api = {
    botHistorySearch: opts => { const d = deferred(); searches.push({ opts, d }); return d.promise; },
    botHistorySource: opts => { const d = deferred(); sources.push({ opts, d }); return d.promise; },
  };
  const history = ui.createBotHistoryUi({ api });
  history.syncSession({ sessionId: 's1', generation: 0, messages: [], history: { hasMore: false, total: 0 } });
  history.openSearch('project');
  history.setSearchInput('alpha');
  const search1 = history.runSearch();
  assert.equal(searches[0].opts.sessionId, 's1');
  assert.equal(searches[0].opts.scope, 'project');
  assert.equal('projectId' in searches[0].opts, false, 'renderer cannot choose project scope id');
  history.openSearch('session');
  history.setSearchInput('beta');
  const search2 = history.runSearch();
  searches[1].d.resolve({ results: [{ messageId: 'hit2', sessionId: 's1', seq: 2, role: 'user', snippet: 'beta hit' }], hasMore: false });
  await search2;
  searches[0].d.resolve({ results: [{ messageId: 'hit1', sessionId: 's1', seq: 1, role: 'user', snippet: 'alpha hit' }], hasMore: false });
  await search1;
  assert.deepEqual(plain(history.getState().search.results.map(r => r.messageId)), ['hit2']);

  const sourceRun = history.openSource({ messageId: 'hit2', sessionId: currentSourceSession, highlight: 'beta' });
  assert.deepEqual(plain(sources[0].opts), { messageId: 'hit2', sessionId: 's1' });
  sources[0].d.resolve({
    messageId: 'hit2', sessionId: currentSourceSession, seq: 2, role: 'user',
    text: 'beta original text', sessionTitle: '来源对话', projectId: 'p1', projectName: 'P', temporary: false, legacy: false,
  });
  await sourceRun;
  assert.equal(history.getState().reader.source.text, 'beta original text');
  assert.equal(history.toggleReference(history.getState().reader.source).selected, true);
  assert.equal(history.toggleReference({ messageId: 'm2', sessionId: 's1', seq: 2, role: 'assistant', snippet: 'second' }).selected, true);
  assert.equal(history.toggleReference({ messageId: 'm3', sessionId: 's1', seq: 3, role: 'user', snippet: 'third' }).selected, true);
  assert.equal(history.toggleReference({ messageId: 'm4', sessionId: 's1', seq: 4, role: 'user', snippet: 'fourth' }).ok, false);
  assert.deepEqual(plain(history.getReferenceIds()), ['hit2', 'm2', 'm3']);
  history.syncSession({
    sessionId: 's1', generation: 0, messages: [], sessions: [{ id: 's1' }, { id: 'm2' }],
    history: { hasMore: false, total: 0 },
  });
  assert.deepEqual(plain(history.getReferenceIds()), ['m2', 'm3'], 'deleting a source session removes only its references');
});

test('memory revision invalidates cached old pages, reader and references', async () => {
  const { ui } = loadUi();
  const pages = [];
  const api = { botHistoryPage: () => { const d = deferred(); pages.push(d); return d.promise; } };
  const history = ui.createBotHistoryUi({ api });
  history.syncSession({
    sessionId: 's1', generation: 1, memoryRevision: 1,
    messages: [{ messageId: 'm51', seq: 51, role: 'user', text: 'new' }],
    history: { hasMore: true, total: 100, nextBeforeSeq: 51 },
  });
  const load = history.loadEarlier();
  pages[0].resolve({ sessionId: 's1', messages: [{ messageId: 'm1', seq: 1, role: 'user', text: 'old' }], hasMore: false });
  await load;
  history.toggleReference({ messageId: 'm1', sessionId: 's1', seq: 1, role: 'user', snippet: 'old' });
  assert.equal(history.getMessages('s1').length, 2);
  history.syncSession({
    sessionId: 's1', generation: 1, memoryRevision: 2,
    messages: [{ messageId: 'm51', seq: 51, role: 'user', text: 'new' }],
    history: { hasMore: false, total: 1 },
  });
  assert.deepEqual(plain(history.getMessages('s1').map(m => m.messageId)), ['m51']);
  assert.deepEqual(plain(history.getReferences ? history.getReferences() : history.getState().references), []);
  assert.equal(history.getState().reader.open, false);
});

test('workspace controller keeps references through request_start, clears only on success, and invalidates challenge when refs change', async () => {
  const { ui } = loadUi();
  const sendCalls = [];
  let sendGate = deferred();
  let listener = null;
  const state = {
    revision: 1, config: { connectionId: 'c1' }, connections: [{ id: 'c1', name: 'C1' }],
    activeSessionId: 's1', sessions: [{ id: 's1', title: '对话' }], messages: [], events: [], activeRequest: null,
    history: { sessionId: 's1', hasMore: false, total: 0, generation: 0 }, memoryRevision: 1,
  };
  const api = {
    onBotEvent: fn => { listener = fn; return () => { listener = null; }; },
    botState: async () => state,
    botHistorySource: async () => ({ messageId: 'm1', sessionId: 's1', seq: 1, role: 'user', text: '来源原文', sessionTitle: '对话' }),
    botSend: async (text, hint, opts) => { sendCalls.push({ text, opts }); return sendGate.promise; },
  };
  const controller = ui.createBotWorkspaceController({ api });
  try {
    await controller.start();
    await controller.openHistorySource({ messageId: 'm1' });
    controller.toggleReference(controller.getHistoryController().getState().reader.source);
    sendGate.resolve({ needsAuthorization: true, requestId: 'r1', sessionId: 's1', challenge: 'rc-1', recipient: { name: 'C1' }, scope: { references: 1 } });
    const first = controller.send('引用回答问题', { sessionId: 's1', requestId: 'r1' });
    assert.equal(first.ok, true);
    await tick(); await tick();
    assert.deepEqual(JSON.parse(JSON.stringify(sendCalls[0].opts)), { sessionId: 's1', requestId: 'r1', referenceIds: ['m1'] });
    controller.flush();
    assert.equal(controller.getSnapshot().authorization.challenge, 'rc-1');
    assert.equal(controller.getSnapshot().authorization.referenceIds[0], 'm1');
    // Editing references during authorization invalidates the pending challenge.
    controller.toggleReference({ messageId: 'm2', sessionId: 's1', seq: 2, role: 'user', snippet: 'another' });
    controller.flush();
    assert.equal(controller.getSnapshot().authorization, null);
    // Recreate a pending authorization for lifecycle checks.
    controller.toggleReference({ messageId: 'm2', sessionId: 's1', seq: 2, role: 'user', snippet: 'another' });
    sendGate = deferred();
    sendCalls.length = 0;
    controller.send('再次授权', { sessionId: 's1', requestId: 'r2' });
    sendGate.resolve({ needsAuthorization: true, requestId: 'r2', sessionId: 's1', challenge: 'rc-1', recipient: { name: 'C1' }, scope: { references: 1 } });
    await tick(); await tick();
    controller.flush();
    assert.equal(controller.getSnapshot().authorization.challenge, 'rc-1');
    assert.equal(controller.getSnapshot().authorization.referenceIds[0], 'm1');
    const refIds = plain(controller.getSnapshot().authorization.referenceIds);
    sendGate = deferred();
    controller.confirmAuthorization('session');
    await tick();
    listener({ source: 'bot', channel: 'desktop', sessionId: 's1', requestId: 'r2', type: 'request_start', revision: 5 });
    assert.deepEqual(plain(controller.getSnapshot().historyUi.references.map(r => r.messageId)), refIds, 'request_start must not clear selected references');
    sendGate.resolve({ reply: '完成', requestId: 'r2', sessionId: 's1' });
    listener({ source: 'bot', channel: 'desktop', sessionId: 's1', requestId: 'r2', type: 'request_end', status: 'completed', revision: 6 });
    await tick(); await tick();
    controller.flush();
    assert.equal(controller.getSnapshot().historyUi.references.length, 0);
  } finally {
    controller.dispose();
  }
});

test('history DOM builder marks highlighted matches using text nodes and separate reference action', () => {
  const { ui, doc } = loadUi({ withDom: true });
  const history = {
    getState: () => ({
      sessionId: 's1', meta: { hasMore: false }, references: [{ messageId: 'm1', seq: 1, snippet: 'alpha' }],
      referenceError: '',
      search: {
        open: true, scope: 'session', input: 'alpha', query: 'alpha', loading: false,
        results: [{ messageId: 'm1', sessionId: 's1', seq: 1, role: 'user', snippet: 'first alpha line' }],
        nextCursor: null, hasMore: false, error: '',
      },
      reader: { open: false },
    }),
    isReferenceSelected: id => id === 'm1',
    toggleReference() {}, removeReference() {}, closeSearch() {}, openSource() {},
  };
  const overlay = ui.buildBotHistoryOverlay({ history, txt: zh => zh });
  const marks = overlay.querySelectorAll('mark');
  assert.equal(marks.length, 1);
  assert.equal(marks[0].textContent, 'alpha');
  assert.ok(overlay.querySelector('[data-testid="agy-lab-bot-history-view-m1"]'));
  assert.ok(overlay.querySelector('[data-testid="agy-lab-bot-history-ref-m1"]'));
  const bar = ui.buildBotHistoryBar({ history, txt: zh => zh, part: 'references' });
  assert.ok(bar.querySelector('[data-testid="agy-lab-bot-ref-chip-m1"]'));
  assert.ok(doc.body);
});

test('legacy history hits and source reader are view-only and cannot be referenced', async () => {
  const { ui, sandbox } = loadUi({ withDom: true });
  const searchPage = {
    results: [{ messageId: 'legacy-1', sessionId: 's1', seq: 1, role: 'user', snippet: '旧内容', referenceable: false }],
    nextCursor: null, hasMore: false,
  };
  const api = {
    botHistorySearch: async () => searchPage,
    botHistorySource: async () => ({
      messageId: 'legacy-1', sessionId: 's1', seq: 1, role: 'user', text: '旧内容',
      sessionTitle: '旧会话', legacy: true, referenceable: false,
    }),
  };
  const history = ui.createBotHistoryUi({ api });
  history.syncSession({ sessionId: 's1', generation: 0, messages: [], history: { total: 1, hasMore: false } });
  history.openSearch('session');
  history.setSearchInput('旧内容');
  await history.runSearch();
  assert.equal(history.getState().search.results[0].referenceable, false);
  const overlay = ui.buildBotHistoryOverlay({ history, txt: zh => zh });
  assert.ok(overlay.querySelector('[data-testid="agy-lab-bot-history-view-legacy-1"]'));
  assert.equal(overlay.querySelector('[data-testid="agy-lab-bot-history-ref-legacy-1"]'), null, 'legacy hit has no reference button');
  await history.openSource({ messageId: 'legacy-1' });
  const reader = ui.buildBotHistoryOverlay({ history, txt: zh => zh });
  assert.equal(reader.querySelector('[data-testid="agy-lab-bot-history-ref-toggle"]'), null, 'legacy reader has no reference action');
  const result = history.toggleReference(history.getState().reader.source);
  assert.equal(result.ok, false);
  assert.match(history.getState().referenceError, /旧格式/);
  assert.equal(sandbox.__agyLabUi.BOT_HISTORY_MAX_REFERENCES, 3);
});
