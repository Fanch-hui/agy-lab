'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function domNode(tag) {
  const node = {
    tagName: String(tag).toUpperCase(), dataset: {}, style: {}, children: [], attrs: {}, listeners: new Map(),
    value: '', hidden: false, disabled: false, checked: false, className: '', ownText: '',
    get textContent() { return this.ownText + this.children.map(child => child.textContent || '').join(''); },
    set textContent(text) { this.ownText = String(text || ''); this.children = []; },
    append(...items) { for (const item of items) { if (item == null || item === false || item === true) continue; item.parentElement = this; this.children.push(item); } },
    appendChild(item) { this.append(item); },
    replaceChildren(...items) { this.children = []; this.append(...items); },
    remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(c => c !== this); },
    setAttribute(key, value) {
      const text = String(value);
      this.attrs[key] = text;
      if (key.startsWith('data-')) {
        const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = text;
      }
    },
    addEventListener(type, fn) { this.listeners.set(type, fn); },
    removeEventListener(type) { this.listeners.delete(type); },
  };
  return node;
}

function fixture() {
  const doc = Object.assign(domNode('document'), {
    documentElement: domNode('html'), body: domNode('body'),
    createElement: tag => domNode(tag), createElementNS: (_ns, tag) => domNode(tag),
    createTextNode: text => ({ textContent: String(text), children: [] }),
    querySelector: () => null, querySelectorAll: () => [],
  });
  const sandbox = {
    document: doc, location: { protocol: 'https:', hostname: '127.0.0.1' }, navigator: { language: 'zh-CN' },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    setTimeout, clearTimeout,
  };
  sandbox.window = sandbox.top = sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  const run = name => vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'lab', name), 'utf8'), sandbox);
  run('lab-panel-core.js');
  run('lab-bot-memory.js');
  return { sandbox, doc };
}

function all(node, found = []) {
  for (const child of node.children || []) { found.push(child); all(child, found); }
  return found;
}
function byTest(node, id) { return all(node).find(n => n.dataset?.testid === id); }
function tick() { return new Promise(resolve => setImmediate(resolve)); }

test('memory panel blocks until explicit storage upgrade, then reloads the SQLite memory list', async t => {
  const { sandbox, doc } = fixture();
  let upgraded = false;
  let upgradeCalls = 0;
  const storageLegacy = { kind: 'legacy', migrationRequired: true };
  const storageSqlite = { kind: 'sqlite', migrationRequired: false };
  const api = {
    botState: async () => ({ storage: upgraded ? storageSqlite : storageLegacy, sessions: [{ id: 's0', title: '旧对话' }], activeSessionId: 's0', config: {} }),
    cloneProjects: async () => ({ projects: [] }),
    botMemoryList: async () => ({ ok: true, memories: upgraded ? [{ id: 'm1', scopeKind: 'personal', topicKey: 'reply.language', content: '中文', state: 'active', version: 1 }] : [] }),
    botContextPreview: async () => ({ totalEstimate: 20, availableInput: 1000, memory: 12, history: 0, estimated: true }),
    botHistoryUpgrade: async () => { upgradeCalls += 1; upgraded = true; return { ok: true, state: await api.botState() }; },
  };
  const host = domNode('div');
  const panel = sandbox.__agyLabUi.mountBotMemoryPanel(host, { api, txt: zh => zh });
  t.after(() => panel.destroy());
  await tick(); await tick();
  assert.ok(byTest(host, 'agy-lab-memory-upgrade'));
  assert.equal(byTest(host, 'agy-lab-memory-form'), undefined);
  byTest(host, 'agy-lab-memory-upgrade').listeners.get('click')();
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(upgradeCalls, 1);
  assert.ok(byTest(host, 'agy-lab-memory-form'));
  assert.ok(byTest(host, 'agy-lab-memory-item-m1'));
  assert.match(byTest(host, 'agy-lab-bot-context-preview').textContent, /20.*1000/);
  assert.match(host.textContent, /旧对话/);
});

test('memory panel confirms drafts, handles conflicts, updates scope/session and forgets explicitly', async t => {
  const { sandbox } = fixture();
  let memories = [{ id: 'm1', scopeKind: 'personal', scopeId: '', topicKey: 'reply.language', content: '中文', state: 'active', version: 1, updatedAt: '2026-01-01' }];
  const prepared = [];
  const committed = [];
  const forgotten = [];
  const sessionCalls = [];
  let shifted = 0;
  let newSessions = 0;
  const api = {
    botState: async () => ({
      storage: { kind: 'sqlite', migrationRequired: false }, activeSessionId: 's1', config: { connectionId: 'c1' },
      sessions: [{ id: 's1', title: '项目A对话', mode: 'project', projectId: 'p-a', projectName: 'Project A' }],
    }),
    cloneProjects: async () => ({ projects: [{ id: 'p-a', name: 'Project A' }, { id: 'p-b', name: 'Project B' }] }),
    botMemoryList: async () => ({ ok: true, memories: memories.slice().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }),
    botContextPreview: async () => ({ totalEstimate: 50, availableInput: 4000, memory: 20, history: 10, estimated: false }),
    botMemoryPrepare: async input => {
      prepared.push(input);
      if (input.action !== 'update' && input.topicKey === 'reply.language' && input.content === '中文 updated' && input.confirmReplace !== true) {
        return { ok: false, code: 'MEMORY_CONFLICT', error: '同范围同主题已有记忆，请确认替换。', current: memories.find(m => m.id === 'm1') };
      }
      if (input.confirmReplace === true) return { ok: true, status: 'prepared', draftId: 'draft-replace', action: 'update', scopeKind: 'personal', topicKey: input.topicKey, content: input.content, projectId: '', expectedVersion: input.expectedVersion };
      if (input.action === 'disable' || input.action === 'enable') return { ok: true, status: 'prepared', draftId: `draft-${input.action}`, action: input.action };
      return { ok: true, status: 'prepared', draftId: 'draft-1', action: input.action || 'create', scopeKind: input.scopeKind, projectId: input.projectId || '', topicKey: input.topicKey, content: input.content, expectedVersion: null };
    },
    botMemoryCommit: async input => {
      committed.push(input);
      if (input.operationId === 'dummy') return { ok: false };
      if (input.draftId === 'draft-1') memories.push({ id: 'm2', scopeKind: 'personal', scopeId: '', topicKey: 'regression.target', content: '分身三', state: 'active', version: 1, updatedAt: '2026-01-02' });
      if (input.draftId === 'draft-replace') memories = memories.map(m => m.id === 'm1' ? { ...m, content: '中文 updated', version: 2 } : m);
      return { ok: true, status: 'saved' };
    },
    botMemoryForget: async input => { forgotten.push(input); memories = memories.filter(m => m.id !== input.id); return { ok: true, memory: { id: input.id, state: 'forgotten' } }; },
    botNewSession: async input => { sessionCalls.push(input); newSessions += 1; return { ...(await api.botState()), activeSessionId: 's2', sessions: [{ id: 's2', title: '新对话', mode: input.mode, projectId: input.projectId, projectName: 'Project A' }] }; },
  };
  const host = domNode('div');
  const panel = sandbox.__agyLabUi.mountBotMemoryPanel(host, {
    api, txt: zh => zh,
    onSessionCreated: () => { newSessions += 1; },
    onChanged: () => { shifted += 1; },
  });
  t.after(() => panel.destroy());
  await tick(); await tick();

  assert.equal(byTest(host, 'agy-lab-memory-form').hidden, true);
  byTest(host, 'agy-lab-memory-add').listeners.get('click')();
  assert.equal(byTest(host, 'agy-lab-memory-form').hidden, false);
  byTest(host, 'agy-lab-memory-content').listeners.get('input')({ target: { value: '分身三' } });
  byTest(host, 'agy-lab-memory-save').listeners.get('click')();
  for (let i = 0; i < 4; i++) await tick();
  assert.equal(prepared.at(-1).topicKey, '分身三');
  assert.equal(committed.length, 0, 'draft must not be saved before confirmation');
  assert.ok(byTest(host, 'agy-lab-memory-confirm'));
  assert.match(byTest(host, 'agy-lab-memory-confirm').textContent, /分身三/);
  byTest(host, 'agy-lab-memory-confirm-save').listeners.get('click')();
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(committed.length, 1);
  assert.ok(byTest(host, 'agy-lab-memory-item-m2'));
  assert.equal(shifted >= 1, true);

  // Existing topic conflict requires showing old vs new and explicit replace; still draft-only after prepare.
  byTest(host, 'agy-lab-memory-add').listeners.get('click')();
  byTest(host, 'agy-lab-memory-topic').listeners.get('input')({ target: { value: 'reply.language' } });
  byTest(host, 'agy-lab-memory-content').listeners.get('input')({ target: { value: '中文 updated' } });
  byTest(host, 'agy-lab-memory-save').listeners.get('click')();
  for (let i = 0; i < 4; i++) await tick();
  const conflict = byTest(host, 'agy-lab-memory-conflict');
  assert.ok(conflict);
  assert.match(conflict.textContent, /中文/);
  assert.match(conflict.textContent, /中文 updated/);
  assert.equal(committed.length, 1, 'conflict must not overwrite until explicit replace');
  byTest(host, 'agy-lab-memory-confirm-replace').listeners.get('click')();
  for (let i = 0; i < 4; i++) await tick();
  assert.ok(byTest(host, 'agy-lab-memory-confirm'));
  assert.equal(committed.length, 1, 'replace still requires confirmation');
  byTest(host, 'agy-lab-memory-confirm-save').listeners.get('click')();
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(committed.length, 2);
  assert.equal(memories.find(m => m.id === 'm1').content, '中文 updated');
  assert.equal(memories.find(m => m.id === 'm1').version, 2);

  // Direct forget has a second confirmation step and optional source removal.
  byTest(host, 'agy-lab-memory-forget-m1').listeners.get('click')();
  await tick();
  assert.equal(forgotten.length, 0);
  const confirmForget = byTest(host, 'agy-lab-memory-forget-confirm-m1');
  assert.ok(confirmForget);
  const check = all(host).find(n => n.tagName === 'INPUT' && n.type === 'checkbox');
  assert.ok(check);
  check.listeners.get('change')({ target: { checked: true } });
  confirmForget.listeners.get('click')();
  for (let i = 0; i < 4; i++) await tick();
  assert.equal(forgotten.length, 1);
  assert.equal(forgotten[0].id, 'm1');
  assert.equal(forgotten[0].removeSource, true);

  // Project-scoped session creation binds the verified project and returns focus.
  const projectSelect = all(host).find(n => n.tagName === 'SELECT' && n.attrs?.['aria-label'] === '新对话项目');
  const modeSelect = all(host).find(n => n.tagName === 'SELECT' && n.attrs?.['aria-label'] === '对话范围');
  projectSelect.listeners.get('change')({ target: { value: 'p-b' } });
  modeSelect.listeners.get('change')({ target: { value: 'projectOnly' } });
  byTest(host, 'agy-lab-memory-new-session').listeners.get('click')();
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(JSON.parse(JSON.stringify(sessionCalls)), [{ mode: 'projectOnly', projectId: 'p-b' }]);
  assert.ok(newSessions >= 1);
});

test('memory panel shows SQLite size and backup notices, confirms cleanup, retries failures and stays usable', async t => {
  const { sandbox } = fixture();
  const makeState = storage => ({
    storage: { ...storage }, sessions: [{ id: 's1', title: '会话', projectId: null }],
    activeSessionId: 's1', config: {},
  });
  let storage = {
    kind: 'sqlite', migrationRequired: false,
    databaseBytes: 300 * 1024 * 1024, walBytes: 10 * 1024 * 1024,
    sizeWarning: { code: 'BOT_STORAGE_LARGE', bytes: 300 * 1024 * 1024, thresholdBytes: 256 * 1024 * 1024 },
    backupPath: '/data/bot-history.pre-sqlite-x.json', backupWarning: '',
  };
  let calls = 0;
  let failNext = true;
  const api = {
    botState: async () => makeState(storage),
    cloneProjects: async () => ({ projects: [] }),
    botMemoryList: async () => ({ ok: true, memories: [] }),
    botContextPreview: async () => ({ totalEstimate: 10, availableInput: 1000, memory: 0, history: 0, estimated: true }),
    botHistoryClearBackup: async () => {
      calls += 1;
      if (failNext) {
        failNext = false;
        const error = '无法删除迁移备份，请检查文件权限。';
        storage = { ...storage, backupWarning: error };
        return { ok: false, error, state: makeState(storage) };
      }
      storage = { ...storage, backupPath: '', backupWarning: '' };
      return { ok: true, removed: 1, missing: 0, state: makeState(storage) };
    },
  };
  const host = domNode('div');
  const panel = sandbox.__agyLabUi.mountBotMemoryPanel(host, { api, txt: zh => zh });
  t.after(() => panel.destroy());
  await tick(); await tick();

  const size = byTest(host, 'agy-lab-memory-size-warning');
  assert.ok(size);
  assert.match(size.textContent, /300 MiB/);
  assert.match(size.textContent, /256 MiB/);
  assert.match(size.textContent, /不会自动删除聊天记录/);
  assert.doesNotMatch(size.textContent, /\bMB\b|导出/);

  assert.ok(byTest(host, 'agy-lab-memory-backup'));
  byTest(host, 'agy-lab-memory-backup-clear').listeners.get('click')();
  await tick();
  assert.equal(calls, 0, 'backup deletion requires explicit confirmation');
  assert.ok(byTest(host, 'agy-lab-memory-backup-confirm'));
  byTest(host, 'agy-lab-memory-backup-confirm-clear').listeners.get('click')();
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(calls, 1);
  const warning = byTest(host, 'agy-lab-memory-backup-warning');
  assert.ok(warning, 'failed cleanup keeps a visible warning');
  assert.match(warning.textContent, /无法删除迁移备份/);
  assert.equal(byTest(host, 'agy-lab-memory-backup-confirm'), undefined);

  byTest(host, 'agy-lab-memory-backup-clear').listeners.get('click')();
  await tick();
  assert.ok(byTest(host, 'agy-lab-memory-backup-confirm'), 'retry from warning returns to confirmation UI');
  byTest(host, 'agy-lab-memory-backup-confirm-clear').listeners.get('click')();
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(calls, 2);
  assert.equal(byTest(host, 'agy-lab-memory-backup'), undefined);
  assert.equal(byTest(host, 'agy-lab-memory-backup-warning'), undefined);
  assert.match(byTest(host, 'agy-lab-memory-status').textContent, /已清理迁移备份/);
});
