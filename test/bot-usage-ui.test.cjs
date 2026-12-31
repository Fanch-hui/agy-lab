'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const LAB = path.join(__dirname, '..', 'lab');

function descendants(node) {
  return (node.children || []).flatMap(child => [child, ...descendants(child)]);
}

function makeNode(tag, doc) {
  const node = {
    tagName: String(tag).toUpperCase(), ownerDocument: doc,
    dataset: {}, style: { setProperty(name, value) { this[name] = value; } },
    children: [], attrs: {}, listeners: new Map(), value: '', hidden: false, disabled: false,
    checked: false, className: '', ownText: '', scrollTop: 0, parentElement: null, focused: false,
    get textContent() { return this.ownText + this.children.map(child => child.textContent || '').join(''); },
    set textContent(text) { this.ownText = String(text || ''); this.children = []; },
    append(...items) {
      for (const item of items) {
        if (item == null || item === false || item === true) continue;
        item.parentElement = this;
        this.children.push(item);
      }
    },
    appendChild(item) { this.append(item); },
    replaceChildren(...items) { this.children = []; this.append(...items); },
    remove() {
      if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this);
      this.parentElement = null;
    },
    contains(target) { return target === this || descendants(this).includes(target); },
    setAttribute(key, value) {
      const text = String(value);
      this.attrs[key] = text;
      if (key.startsWith('data-')) {
        const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = text;
      }
    },
    getAttribute(key) { return this.attrs[key] ?? undefined; },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      this.listeners.set(type, list.filter(item => item !== fn));
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    querySelectorAll(selector) {
      return descendants(this).filter(item => {
        if (selector === '[data-testid]') return item.dataset?.testid !== undefined;
        if (selector.startsWith('.')) return String(item.className || '').split(/\s+/).includes(selector.slice(1));
        return item.tagName === selector.toUpperCase();
      });
    },
    focus() {
      this.focused = true;
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    },
    getBoundingClientRect() { return this._rect || { left: 900, top: 600, width: 60, height: 24 }; },
    _emit(type, event = {}) {
      for (const fn of [...(this.listeners.get(type) || [])]) fn(event);
    },
  };
  return node;
}

function fixture() {
  const doc = makeNode('document', null);
  doc.ownerDocument = doc;
  doc.documentElement = makeNode('html', doc);
  doc.body = makeNode('body', doc);
  doc.activeElement = doc.body;
  doc.createElement = tag => makeNode(tag, doc);
  doc.createElementNS = (_ns, tag) => makeNode(tag, doc);
  doc.createTextNode = text => ({ textContent: String(text || ''), children: [] });
  doc.querySelector = selector => doc.querySelectorAll(selector)[0] || null;
  doc.querySelectorAll = selector => [doc.documentElement, doc.body, ...descendants(doc.body)].flatMap(n => {
    if (selector === '[data-testid]') return n.dataset?.testid !== undefined ? [n] : [];
    if (selector.startsWith('.')) return String(n.className || '').split(/\s+/).includes(selector.slice(1)) ? [n] : [];
    return n.tagName === selector.toUpperCase() ? [n] : [];
  });
  const sandbox = {
    document: doc, location: { protocol: 'https:', hostname: '127.0.0.1' },
    navigator: { language: 'zh-CN' }, innerWidth: 1000, innerHeight: 800,
    addEventListener() {}, removeEventListener() {},
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    setTimeout, clearTimeout,
  };
  sandbox.window = sandbox.top = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const name of ['lab-panel-core.js', 'lab-bot-usage-state.js', 'lab-bot-usage.js']) {
    vm.runInContext(fs.readFileSync(path.join(LAB, name), 'utf8'), sandbox);
  }
  return { sandbox, doc, ui: sandbox.__agyLabUi };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
function click(node, extra = {}) {
  let prevented = false, stopped = false;
  node._emit('click', {
    target: node, preventDefault() { prevented = true; }, stopPropagation() { stopped = true; }, ...extra,
  });
  return { prevented, stopped };
}
function find(root, predicate) { return descendants(root).find(predicate); }
function byTest(root, testid) {
  return descendants(root).find(n => n.dataset?.testid === testid || n.attrs?.['data-testid'] === testid);
}
function baseState(overrides = {}) {
  const config = {
    connectionId: 'c1', commandsOnly: false, connectionUnavailable: false,
    summaryEnabled: false, summaryConnections: [], ...(overrides.config || {}),
  };
  return {
    windowKey: 'w1', revision: 7, memoryRevision: 3,
    activeSessionId: 's1',
    sessions: [{ id: 's1', mode: 'normal', generation: 2, revision: 5, projectId: 'p1', projectName: '项目甲' }],
    messages: [{ messageId: 'm1', role: 'user', text: '历史' }],
    history: { sessionId: 's1', generation: 2, total: 1 },
    connections: [
      { id: 'c1', name: '连接一', model: 'm' },
      { id: 'c2', name: '连接二', model: 'm2' },
    ],
    storage: { kind: 'sqlite' },
    temporary: false, events: [],
    ...overrides,
    config,
  };
}
function richPreview(overrides = {}) {
  return {
    sessionId: 's1', ratio: 0.42, estimated: true, overBudget: false,
    totalEstimate: 4200, availableInput: 10000, outputReserve: 2000,
    systemAndTools: 1200, currentInput: 123, history: 1800, taskContext: 40,
    memory: 60, references: 85, summary: 900,
    memoryIncluded: [{ id: 'mem1', scopeKind: 'personal', topicKey: 'reply.language' }],
    memoryExcluded: [], referencesIncluded: [{ messageId: 'm1', seq: 2 }], referencesExcluded: [],
    historyTruncated: true, blockedHistorySkipped: 1, summaryTruncated: false, checkpointIncluded: true,
    trimmedTools: true, compactedUnits: 0,
    checkpoint: { id: 'cp1', startSeq: 5, endSeq: 10, createdAt: '2026-01-01T00:00:00.000Z', included: true },
    lastUsage: {
      main: {
        calls: 2, inputTokens: 1500, outputTokens: 300, cachedTokens: null,
        partialCalls: 1, unknownCalls: 1,
      },
      summary: { calls: 1, inputTokens: null, outputTokens: null, cachedTokens: null },
    },
    ...overrides,
  };
}

test('Bot usage projection covers commands, unavailable, warnings and unknown ratios without fake zeros', () => {
  const { ui } = fixture();
  assert.equal(ui.BOT_USAGE_DEBOUNCE_MS, 300);
  assert.equal(ui.BOT_USAGE_WARN_RATIO, 0.85);
  const ready = ui.botUsageContext(baseState(), '草稿', ['m1']);
  assert.equal(ready.mode, 'ready');
  assert.equal(ready.connectionId, 'c1');
  assert.equal(ready.draft, '草稿');
  assert.deepEqual(ready.referenceIds, ['m1']);
  assert.equal(ready.projectId, 'p1');

  const commands = ui.botUsageContext(baseState({ config: { commandsOnly: true } }), '', []);
  assert.equal(commands.mode, 'commands');
  assert.equal(commands.connectionId, '');
  const unavailable = ui.botUsageContext(baseState({ config: { connectionId: '', connectionUnavailable: true } }), '', []);
  assert.equal(unavailable.mode, 'unavailable');
  assert.equal(unavailable.reason, 'connection', 'unavailable wins even without a connection id');
  const temporary = ui.botUsageContext(baseState({ temporary: true }), '', []);
  assert.equal(temporary.mode, 'unavailable');
  assert.equal(temporary.reason, 'temporary');
  const legacy = ui.botUsageContext(baseState({ storage: { kind: 'legacy' } }), '', []);
  assert.equal(legacy.mode, 'unavailable');
  assert.equal(legacy.reason, 'storage');

  const snap = (context, preview, extra = {}) => ({
    context, preview, loading: false, error: '', open: false,
    summary: { status: 'idle', view: null }, summaryEpoch: 0, ...extra,
  });
  assert.deepEqual(
    { ...ui.botUsageDisplay(snap(commands, null)) },
    { mode: 'commands', label: '仅命令', percent: null, tone: 'muted', over: false },
  );
  assert.equal(ui.botUsageDisplay(snap(unavailable, null)).label, '不可用');
  assert.equal(ui.botUsageDisplay(snap(ready, null)).loading, true);
  assert.equal(ui.botUsageDisplay(snap(ready, null, { error: '失败' })).label, '未估算');
  const unknown = ui.botUsageDisplay(snap(ready, { ratio: null }));
  assert.equal(unknown.label, '未知');
  assert.equal(unknown.percent, null, 'unknown ratio must not become 0%');
  const normal = ui.botUsageDisplay(snap(ready, { ratio: 0.42 }));
  assert.equal(normal.label, '约 42%');
  assert.equal(normal.percent, 42);
  assert.equal(normal.tone, 'normal');
  const warning = ui.botUsageDisplay(snap(ready, { ratio: 0.85 }));
  assert.equal(warning.label, '约 85%');
  assert.equal(warning.tone, 'warning');
  const over = ui.botUsageDisplay(snap(ready, { ratio: 0.2, overBudget: true }));
  assert.equal(over.tone, 'warning');
  assert.equal(over.over, true);
  assert.equal(ui.botUsageDisplay(snap(ready, { ratio: 0.2 })).tone, 'normal');
});

test('Bot usage controller debounces latest draft/references and discards stale preview responses', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ui } = fixture();
  const calls = [];
  const deferreds = [];
  const api = {
    botContextPreview: input => {
      calls.push(input);
      const d = deferred();
      deferreds.push(d);
      return d.promise;
    },
  };
  const controller = ui.createBotUsageController({ api });
  controller.setContext(ui.botUsageContext(baseState(), 'a', ['m1']));
  assert.equal(calls.length, 0, 'initial estimate waits for debounce');
  controller.setContext(ui.botUsageContext(baseState(), 'ab', ['m2']));
  t.mock.timers.tick(299);
  await tick();
  assert.equal(calls.length, 0, 'default 300ms debounce has not elapsed');
  t.mock.timers.tick(1);
  await tick();
  assert.equal(calls.length, 1);
  assert.deepEqual({ ...calls[0] }, { sessionId: 's1', connectionId: 'c1', draft: 'ab', referenceIds: ['m2'] });
  assert.equal(controller.getSnapshot().loading, true);
  deferreds[0].resolve({ sessionId: 's1', ratio: 0.5, totalEstimate: 50, availableInput: 100 });
  await tick(); await tick();
  assert.equal(controller.getSnapshot().preview.ratio, 0.5);
  assert.equal(controller.getSnapshot().loading, false);

  controller.setContext(ui.botUsageContext(baseState(), 'c', ['m2']));
  t.mock.timers.tick(300);
  await tick();
  assert.equal(calls.length, 2);
  controller.setContext(ui.botUsageContext(baseState(), 'd', ['m2']));
  t.mock.timers.tick(300);
  await tick();
  assert.equal(calls.length, 3, 'second debounce starts a newer request');
  deferreds[1].resolve({ sessionId: 's1', ratio: 0.9 });
  await tick(); await tick();
  assert.equal(controller.getSnapshot().preview.ratio, 0.5, 'stale response must not replace preview');
  assert.equal(controller.getSnapshot().loading, true);
  deferreds[2].resolve({ sessionId: 's1', ratio: 0.7 });
  await tick(); await tick();
  assert.equal(controller.getSnapshot().preview.ratio, 0.7);
  assert.equal(controller.getSnapshot().loading, false);

  const s2 = baseState({
    activeSessionId: 's2', sessions: [{ id: 's2', mode: 'normal', generation: 1 }],
    messages: [], history: { sessionId: 's2', generation: 1, total: 0 },
  });
  controller.setContext(ui.botUsageContext(s2, 'draft two', []));
  t.mock.timers.tick(300);
  await tick();
  assert.equal(calls.length, 4);
  const s3 = baseState({
    activeSessionId: 's3', sessions: [{ id: 's3', mode: 'normal', generation: 1 }],
    messages: [], history: { sessionId: 's3', generation: 1, total: 0 },
  });
  controller.setContext(ui.botUsageContext(s3, 'draft three', []));
  assert.equal(controller.getSnapshot().open, false);
  deferreds[3].resolve({ sessionId: 's2', ratio: 0.3 });
  await tick(); await tick();
  assert.equal(controller.getSnapshot().context.sessionId, 's3');
  assert.equal(controller.getSnapshot().preview, null, 'old session preview discarded');
  t.mock.timers.tick(300);
  await tick();
  assert.equal(calls.length, 5);
  controller.dispose();
  deferreds[4].resolve({ sessionId: 's3', ratio: 0.2 });
  await tick(); await tick();
  assert.equal(controller.getSnapshot().preview, null, 'disposed controller discards late responses');

  const mismatchApi = { botContextPreview: async () => ({ sessionId: 'other', ratio: 0.1 }) };
  const mismatch = ui.createBotUsageController({ api: mismatchApi, debounceMs: 0 });
  mismatch.setContext(ui.botUsageContext(baseState(), '', []));
  mismatch.openPopover();
  await tick(); await tick();
  assert.equal(mismatch.getSnapshot().preview, null);
  assert.match(mismatch.getSnapshot().error, /对话已变更/);
  mismatch.dispose();
});

test('Bot usage controller skips model calls for modes and guards stale config, summary load and delete actions', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ui } = fixture();
  let previewCalls = 0;
  const api = {
    botContextPreview: async () => { previewCalls += 1; return { sessionId: 's1', ratio: 0.2 }; },
    botConfig: async () => ({ config: {} }),
    botSummaryGet: async () => ({ sessionId: 's1', summary: null }),
    botSummaryDelete: async () => ({ ok: true }),
  };
  const commands = ui.createBotUsageController({ api, debounceMs: 0 });
  commands.setContext(ui.botUsageContext(baseState({ config: { commandsOnly: true } }), 'hello', []));
  commands.openPopover();
  await tick();
  assert.equal(previewCalls, 0);
  assert.equal(commands.getSnapshot().open, true, 'popover opens to explain commands-only mode');
  assert.equal(commands.getSnapshot().preview, null);
  commands.dispose();

  const temp = ui.createBotUsageController({ api, debounceMs: 0 });
  temp.setContext(ui.botUsageContext(baseState({ temporary: true }), 'hello', []));
  temp.openPopover();
  await tick();
  assert.equal(previewCalls, 0);
  temp.dispose();

  let configGate = deferred();
  const configCalls = [];
  const configApi = {
    botContextPreview: async () => ({ sessionId: 's1', ratio: 0.2 }),
    botConfig: input => { configCalls.push(input); return configGate.promise; },
  };
  const config = ui.createBotUsageController({ api: configApi, debounceMs: 0 });
  config.setContext(ui.botUsageContext(baseState(), '', []));
  const save = config.setAutoSummary(true);
  assert.equal(config.getSnapshot().actionBusy, true);
  assert.deepEqual(JSON.parse(JSON.stringify(configCalls[0])), {
    summary: { connectionId: 'c1', enabled: true },
  });
  configGate.resolve({ config: { connectionId: 'c1', summaryEnabled: true, summaryConnections: ['c1'] } });
  const saved = await save;
  assert.equal(saved.ok, true);
  assert.equal(config.getSnapshot().context.summaryEnabled, true);
  assert.deepEqual(JSON.parse(JSON.stringify(config.getSnapshot().context.summaryConnections)), ['c1']);
  assert.equal(config.getSnapshot().actionBusy, false);

  configGate = deferred();
  const staleConn = config.setAutoSummary(false);
  const switched = baseState({ config: { connectionId: 'c2', summaryEnabled: false, summaryConnections: [] } });
  config.setContext(ui.botUsageContext(switched, '', []));
  configGate.resolve({ config: { connectionId: 'c1', summaryEnabled: false, summaryConnections: [] } });
  const staleResult = await staleConn;
  assert.equal(staleResult.stale, true);
  assert.equal(config.getSnapshot().context.connectionId, 'c2');
  assert.equal(config.getSnapshot().context.summaryEnabled, false);

  configGate = deferred();
  const memStarted = config.setAutoSummary(true);
  config.setContext(ui.botUsageContext(baseState({ memoryRevision: 4, config: { connectionId: 'c2' } }), '', []));
  configGate.resolve({ config: { connectionId: 'c2', summaryEnabled: true, summaryConnections: ['c2'] } });
  const memResult = await memStarted;
  assert.equal(memResult.stale, true, 'memory revision change invalidates in-flight config result');
  assert.equal(config.getSnapshot().context.summaryEnabled, false);
  assert.equal(config.getSnapshot().actionBusy, false);

  configGate = deferred();
  const revisionStale = config.setAutoSummary(true);
  configGate.resolve({
    windowKey: 'w1', activeSessionId: 's1', revision: 2,
    config: { connectionId: 'c2', summaryEnabled: true, summaryConnections: ['c2'] },
  });
  assert.equal((await revisionStale).stale, true, 'older full-state revision is rejected');
  assert.equal(config.getSnapshot().context.summaryEnabled, false);
  assert.equal(config.getSnapshot().actionBusy, false);

  configGate = deferred();
  const windowStale = config.setAutoSummary(true);
  configGate.resolve({
    windowKey: 'w2', activeSessionId: 's1', revision: 99,
    config: { connectionId: 'c2', summaryEnabled: true, summaryConnections: ['c2'] },
  });
  assert.equal((await windowStale).stale, true, 'different window state is rejected');
  assert.equal(config.getSnapshot().context.summaryEnabled, false);
  assert.equal(config.getSnapshot().actionBusy, false);
  config.dispose();

  let summaryGate = deferred();
  let deleteGate = deferred();
  let previewCheckpoint = richPreview().checkpoint;
  let summaryGetCalls = 0;
  const deleteCalls = [];
  const summaryApi = {
    botContextPreview: async () => richPreview({ checkpoint: previewCheckpoint }),
    botSummaryGet: () => { summaryGetCalls += 1; return summaryGate.promise; },
    botSummaryDelete: input => {
      deleteCalls.push(input);
      return deleteGate.promise;
    },
  };
  const summary = ui.createBotUsageController({ api: summaryApi });
  summary.setContext(ui.botUsageContext(baseState(), '', []));
  summary.loadSummary();
  assert.equal(summaryGetCalls, 0, 'closed popover cannot load summary');
  summary.openPopover();
  await tick(); await tick();
  assert.equal(summary.getSnapshot().preview.checkpoint.id, 'cp1');
  summaryGate = deferred();
  summary.loadSummary();
  assert.equal(summaryGetCalls, 1);
  assert.equal(summary.getSnapshot().summary.status, 'loading');
  summary.closePopover();
  assert.equal(summary.getSnapshot().summary.status, 'idle');
  summaryGate.resolve({ sessionId: 's1', summary: { id: 'cp1', sessionId: 's1', startSeq: 5, endSeq: 10, text: '旧摘要' } });
  await tick(); await tick();
  assert.equal(summary.getSnapshot().summary.status, 'idle');
  assert.equal(summary.getSnapshot().summary.view, null, 'closed popover discards pending summary');

  summary.openPopover();
  summaryGate = deferred();
  summary.loadSummary();
  summaryGate.resolve({ sessionId: 's1', summary: { id: 'cp1', sessionId: 's1', startSeq: 5, endSeq: 10, text: '旧摘要' } });
  await tick(); await tick();
  assert.equal(summary.getSnapshot().summary.view.text, '旧摘要');
  deleteGate = deferred();
  const deletePromise = summary.deleteSummary('cp1');
  assert.equal(deleteCalls.length, 1);
  assert.deepEqual({ ...deleteCalls[0] }, { sessionId: 's1', expectedId: 'cp1' });
  summary.setContext(ui.botUsageContext(baseState({ memoryRevision: 8 }), '', []));
  assert.equal(summary.getSnapshot().preview, null, 'memory change clears preview immediately');
  assert.equal(summary.getSnapshot().summary.view, null, 'memory change clears summary immediately');
  assert.equal(summary.getSnapshot().actionBusy, false);
  deleteGate.resolve({ ok: true, deleted: true });
  const staleDelete = await deletePromise;
  assert.equal(staleDelete.stale, true);
  assert.equal(summary.getSnapshot().summary.view, null);
  summary.dispose();

  summaryGetCalls = 0;
  previewCheckpoint = null;
  let historyGate = deferred();
  const historyApi = {
    botContextPreview: async () => richPreview({ checkpoint: previewCheckpoint }),
    botSummaryGet: () => { summaryGetCalls += 1; return historyGate.promise; },
    botSummaryDelete: async () => ({ ok: true }),
  };
  const history = ui.createBotUsageController({ api: historyApi });
  history.setContext(ui.botUsageContext(baseState(), '', []));
  history.openPopover();
  await tick(); await tick();
  assert.equal(history.getSnapshot().preview.checkpoint, null);
  history.loadSummary();
  assert.equal(summaryGetCalls, 0, 'no saved checkpoint never triggers summary load');
  assert.equal(history.getSnapshot().summary.view, null);

  previewCheckpoint = richPreview().checkpoint;
  history.setContext(ui.botUsageContext(baseState({ memoryRevision: 9 }), '', []));
  t.mock.timers.tick(300);
  await tick(); await tick();
  assert.equal(history.getSnapshot().preview.checkpoint.id, 'cp1');
  historyGate = deferred();
  history.loadSummary();
  assert.equal(summaryGetCalls, 1);
  assert.equal(history.getSnapshot().summary.status, 'loading');
  history.setContext(ui.botUsageContext(baseState({ memoryRevision: 10 }), '', []));
  assert.equal(history.getSnapshot().preview, null, 'another window revision clears preview');
  assert.equal(history.getSnapshot().summary.status, 'idle');
  historyGate.resolve({ sessionId: 's1', summary: { id: 'cp1', sessionId: 's1', startSeq: 5, endSeq: 10, text: '不应重现' } });
  await tick(); await tick();
  assert.equal(history.getSnapshot().summary.view, null, 'late summary after external revision is ignored');
  history.dispose();

  previewCheckpoint = richPreview().checkpoint;
  let deleteMode = false;
  let successGetCalls = 0;
  const successApi = {
    botContextPreview: async () => richPreview({ checkpoint: deleteMode ? null : previewCheckpoint }),
    botSummaryGet: async () => {
      successGetCalls += 1;
      return { sessionId: 's1', summary: { id: 'cp1', sessionId: 's1', startSeq: 5, endSeq: 10, text: '旧摘要' } };
    },
    botSummaryDelete: async input => {
      deleteCalls.push(input);
      deleteMode = true;
      return { ok: true, deleted: true };
    },
  };
  const success = ui.createBotUsageController({ api: successApi });
  success.setContext(ui.botUsageContext(baseState(), '', []));
  success.openPopover();
  await tick(); await tick();
  await success.loadSummary();
  assert.equal(success.getSnapshot().summary.view.id, 'cp1');
  const seen = [];
  const off = success.subscribe(value => seen.push(value));
  const deleted = await success.deleteSummary('cp1');
  off();
  assert.equal(deleted.ok, true);
  assert.ok(seen.some(value => !value.actionBusy && value.preview === null
    && value.summary.status === 'idle' && value.summary.view === null),
  'successful delete clears preview and summary before refresh');
  await tick(); await tick();
  assert.equal(success.getSnapshot().preview.checkpoint, null);
  assert.equal(success.getSnapshot().summary.view, null);
  const callsBefore = successGetCalls;
  success.loadSummary();
  assert.equal(successGetCalls, callsBefore, 'deleted summary cannot be reopened');
  success.dispose();
});

test('Bot usage mount renders composer indicator, read-only breakdown, summary confirmation and keyboard focus', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sandbox, doc, ui } = fixture();
  const host = makeNode('div', doc);
  doc.body.append(host);
  const inputNode = makeNode('input', doc);
  doc.body.append(inputNode);
  let previewValue = richPreview();
  previewValue.lastUsage.prefix = { previousCount: 5000, matched: 4096, truncated: true, changes: ['tools'] };
  let summaryText = '<b>旧摘要</b>';
  let summaryPresent = true;
  const configCalls = [];
  const deleteCalls = [];
  const api = {
    botContextPreview: async () => ({ ...previewValue }),
    botSummaryGet: async () => ({
      sessionId: 's1',
      summary: summaryPresent ? { id: 'cp1', startSeq: 5, endSeq: 10, createdAt: '2026-01-01T00:00:00.000Z', text: summaryText } : null,
    }),
    botSummaryDelete: async input => {
      deleteCalls.push(input);
      summaryPresent = false;
      previewValue = richPreview({ checkpoint: null });
      return { ok: true, deleted: true };
    },
    botConfig: async input => {
      configCalls.push(input);
      return {
        revision: 8, memoryRevision: 3, activeSessionId: 's1', sessions: baseState().sessions,
        messages: baseState().messages, connections: baseState().connections, storage: { kind: 'sqlite' },
        config: { connectionId: 'c1', summaryEnabled: true, summaryConnections: ['c1'] },
      };
    },
  };
  const controller = ui.createBotUsageController({ api, debounceMs: 0 });
  controller.setContext(ui.botUsageContext(baseState(), '', []));
  const mounted = ui.mountBotUsage(host, { controller, txt: zh => zh });
  t.mock.timers.tick(1);
  await tick(); await tick();
  const popover = doc.body.children.find(node => node.className.includes('agy-lab-bot-usage-popover'));
  assert.ok(popover, 'popover is attached to document.body');
  assert.match(popover.className, /agy-lab-ui/, 'body-attached popover carries CSS variable scope');
  const trigger = byTest(host, 'agy-lab-bot-usage-trigger');
  assert.ok(trigger);
  assert.equal(trigger.hidden, false);
  assert.equal(trigger.dataset.mode, 'ready');
  assert.equal(trigger.dataset.percent, '42');
  assert.equal(trigger.attrs['aria-expanded'], 'false');
  assert.match(trigger.textContent, /约 42%/);
  const ring = trigger.querySelector('.agy-lab-bot-usage-ring');
  assert.equal(ring.hidden, false);
  assert.equal(ring.style['--agy-lab-bot-usage-percent'], '42%');
  assert.equal(popover.hidden, true);

  doc.activeElement = inputNode;
  click(trigger);
  await tick();
  assert.equal(controller.isOpen(), true);
  assert.equal(popover.hidden, false);
  assert.equal(trigger.attrs['aria-expanded'], 'true');
  assert.equal(popover.style.width, '320px');
  assert.equal(popover.style.left, '668px');
  assert.equal(popover.style.bottom, '206px');
  assert.equal(popover.style.maxHeight, '480px');
  assert.equal(popover.dataset.narrow, 'false');
  assert.equal(doc.activeElement, popover, 'opening focuses dialog');

  const currentRow = byTest(popover, 'usage-tokens-current');
  assert.ok(currentRow);
  assert.match(currentRow.textContent, /123/, 'current question uses currentInput tokens');
  assert.match(byTest(popover, 'usage-tokens-system').textContent, /1,200/);
  assert.match(byTest(popover, 'usage-tokens-memory').textContent, /60/);
  assert.match(byTest(popover, 'usage-memory-included').textContent, /个人 · reply\.language/);
  assert.match(byTest(popover, 'usage-references-included').textContent, /#2/);
  assert.match(popover.textContent, /项目甲/);
  assert.match(popover.textContent, /部分历史消息已截断/);
  assert.match(byTest(popover, 'usage-prefix').textContent, /4096\+ \/ 5000/);
  assert.match(popover.textContent, /变化项：工具/);
  assert.ok(!byTest(popover, 'usage-cache-rate'));
  assert.match(byTest(popover, 'usage-main').textContent, /部分上报/);
  assert.match(byTest(popover, 'usage-main').textContent, /未上报 1 次/);
  assert.match(byTest(popover, 'usage-summary').textContent, /未上报/);
  assert.match(byTest(popover, 'usage-summary-cost-note').textContent, /每次提问最多额外调用当前模型一次，可能产生费用/);
  const meta = byTest(popover, 'usage-summary-meta');
  assert.match(meta.textContent, /#1–#10/);
  assert.match(meta.textContent, /#5–#10/);
  const checkbox = byTest(popover, 'agy-lab-bot-usage-auto-summary');
  assert.equal(checkbox.checked, false);

  checkbox._emit('change', { target: { checked: true } });
  await tick(); await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(configCalls)), [{ summary: { connectionId: 'c1', enabled: true } }]);
  assert.equal(byTest(popover, 'agy-lab-bot-usage-auto-summary').checked, true);

  click(byTest(popover, 'agy-lab-bot-usage-summary-view'));
  await tick(); await tick();
  const summaryTextNode = byTest(popover, 'agy-lab-bot-usage-summary-text');
  assert.ok(summaryTextNode);
  assert.equal(summaryTextNode.textContent, '<b>旧摘要</b>', 'summary is rendered as plain text');
  assert.equal(find(summaryTextNode, n => n.tagName === 'B'), undefined);
  click(byTest(popover, 'agy-lab-bot-usage-summary-delete'));
  assert.equal(deleteCalls.length, 0, 'delete requires confirmation');
  assert.ok(byTest(popover, 'usage-summary-delete-confirm'));
  click(byTest(popover, 'agy-lab-bot-usage-summary-delete-confirm'));
  await tick(); await tick(); await tick();
  assert.equal(deleteCalls.length, 1);
  assert.deepEqual({ ...deleteCalls[0] }, { sessionId: 's1', expectedId: 'cp1' });
  assert.equal(byTest(popover, 'agy-lab-bot-usage-summary-text'), undefined);
  assert.equal(byTest(popover, 'usage-summary-empty') !== undefined, true);

  doc.activeElement = inputNode;
  click(byTest(popover, 'agy-lab-bot-usage-close'));
  await tick();
  assert.equal(controller.isOpen(), false);
  assert.equal(popover.hidden, true);
  assert.equal(doc.activeElement, inputNode, 'closing restores previous focus');

  click(trigger);
  await tick();
  assert.equal(controller.isOpen(), true);
  doc._emit('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  await tick();
  assert.equal(controller.isOpen(), false);
  assert.equal(doc.activeElement, inputNode, 'Escape closes and restores focus');

  click(trigger);
  await tick();
  assert.equal(controller.isOpen(), true);
  doc._emit('pointerdown', { target: makeNode('div', doc) });
  await tick();
  assert.equal(controller.isOpen(), false, 'outside pointer closes popover');

  click(trigger);
  await tick();
  assert.equal(controller.isOpen(), true);
  mounted.dispose();
  assert.equal(controller.isOpen(), false, 'disposing closes popover');
  assert.equal(doc.body.children.includes(popover), false);
  controller.dispose();

  const commandsHost = makeNode('div', doc);
  doc.body.append(commandsHost);
  const commandsController = ui.createBotUsageController({ api: { botContextPreview: async () => { throw new Error('must not call'); } }, debounceMs: 0 });
  commandsController.setContext(ui.botUsageContext(baseState({ config: { commandsOnly: true } }), '', []));
  const commandsMount = ui.mountBotUsage(commandsHost, { controller: commandsController, txt: zh => zh });
  t.mock.timers.tick(1);
  await tick();
  const commandsTrigger = byTest(commandsHost, 'agy-lab-bot-usage-trigger');
  assert.equal(commandsTrigger.dataset.mode, 'commands');
  assert.equal(commandsTrigger.dataset.percent, '');
  assert.match(commandsTrigger.textContent, /仅命令/);
  assert.equal(commandsTrigger.querySelector('.agy-lab-bot-usage-ring').hidden, true);
  click(commandsTrigger);
  await tick();
  const commandsPopover = doc.body.children.find(node => node.className.includes('agy-lab-bot-usage-popover') && !node.hidden);
  assert.match(commandsPopover.textContent, /仅命令模式/);
  commandsMount.dispose();
  commandsController.dispose();

  const unknownHost = makeNode('div', doc);
  doc.body.append(unknownHost);
  const unknownController = ui.createBotUsageController({
    api: { botContextPreview: async () => ({ sessionId: 's1', ratio: null }) }, debounceMs: 0,
  });
  unknownController.setContext(ui.botUsageContext(baseState(), '', []));
  const unknownMount = ui.mountBotUsage(unknownHost, { controller: unknownController, txt: zh => zh });
  t.mock.timers.tick(1);
  await tick(); await tick();
  const unknownTrigger = byTest(unknownHost, 'agy-lab-bot-usage-trigger');
  assert.equal(unknownTrigger.dataset.percent, '');
  assert.equal(unknownTrigger.textContent, '未知');
  assert.equal(unknownTrigger.querySelector('.agy-lab-bot-usage-ring').hidden, true);
  unknownMount.dispose();
  unknownController.dispose();
});

test('workspace controller re-estimates on authoritative revision changes with unchanged message counts and clears summary', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sandbox, ui } = fixture();
  vm.runInContext(fs.readFileSync(path.join(LAB, 'lab-workspace-bot-state.js'), 'utf8'), sandbox);
  const base = { ...baseState(), activeRequest: null };
  const previewCalls = [];
  const api = {
    onBotEvent: () => () => {},
    botState: async () => base,
    botContextPreview: async input => { previewCalls.push(input); return richPreview(); },
    botSummaryGet: async () => ({
      sessionId: 's1', summary: { id: 'cp1', sessionId: 's1', startSeq: 5, endSeq: 10, text: '旧摘要' },
    }),
  };
  const controller = ui.createBotWorkspaceController({ api });
  t.after(() => controller.dispose());
  controller.replaceState(base);
  const usage = controller.getUsageController();
  usage.openPopover();
  await tick(); await tick();
  assert.equal(usage.getSnapshot().preview.checkpoint.id, 'cp1');
  await usage.loadSummary();
  assert.equal(usage.getSnapshot().summary.view.text, '旧摘要');
  const before = previewCalls.length;
  controller.replaceState({ ...base, revision: 8 });
  assert.equal(usage.getSnapshot().preview, null, 'authoritative revision clears preview immediately');
  assert.equal(usage.getSnapshot().summary.view, null, 'authoritative revision clears summary immediately');
  assert.equal(usage.getSnapshot().summary.status, 'idle');
  t.mock.timers.tick(300);
  await tick(); await tick();
  assert.equal(previewCalls.length, before + 1, 'authoritative revision triggers fresh estimate');
  assert.equal(usage.getSnapshot().preview.checkpoint.id, 'cp1');
});

test('blank chats hide the context trigger and skip preview until there is input', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { doc, ui } = fixture();
  const host = makeNode('div', doc);
  let calls = 0;
  const controller = ui.createBotUsageController({
    api: { botContextPreview: async () => { calls++; return richPreview(); } }, debounceMs: 0,
  });
  const empty = baseState({ messages: [], history: { total: 0 } });
  controller.setContext(ui.botUsageContext(empty));
  const mount = ui.mountBotUsage(host, { controller, txt: zh => zh });
  const trigger = byTest(host, 'agy-lab-bot-usage-trigger');
  t.mock.timers.tick(1);
  assert.equal(trigger.hidden, true);
  assert.equal(calls, 0);
  controller.setContext(ui.botUsageContext(empty, 'Hello'));
  t.mock.timers.tick(1);
  await tick();
  assert.equal(trigger.hidden, false);
  assert.equal(calls, 1);
  controller.setContext(ui.botUsageContext({ ...empty, temporary: true }));
  assert.equal(trigger.hidden, true);
  mount.dispose();
  controller.dispose();
});
