'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const adapterSource = fs.readFileSync(
  path.join(__dirname, '..', 'lab', 'lab-workspace-native-conversation.js'), 'utf8',
);
const version = '2.43.1-bot-2';

function loadAdapter({ capVersion = version } = {}) {
  const sandbox = {
    URL,
    console,
    __agyLabUi: {},
    __agyLabBotConversation: capVersion ? {
      version: capVersion,
      mountPortal: () => () => {},
      renderConversation: labBot => ({ type: 'Conversation', props: { labBot } }),
    } : undefined,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(adapterSource, sandbox);
  return sandbox;
}

function fakeReact() {
  const createElement = (type, props, ...children) => ({
    type,
    props: {
      ...(props || {}),
      ...(children.length ? { children: children.length === 1 ? children[0] : children } : {}),
    },
  });
  return {
    createElement,
    useState: value => [typeof value === 'function' ? value() : value, () => {}],
    useMemo: fn => fn(),
  };
}

function mountFixture(sandbox, { connections, config = { connectionId: null }, sending = false, usageIndicator = undefined } = {}) {
  const ui = sandbox.__agyLabUi;
  const R = fakeReact();
  const Component = ui.createNativeBotConversation({ R, h: R.createElement, ToolTraceBlock: 'ToolTrace' });
  assert.equal(typeof Component, 'function');
  const updates = [];
  const drafts = new Map([['s1', '保留草稿']]);
  let managed = 0;
  const controller = {
    getDraft: id => drafts.get(id) || '',
    setDraft: (id, text) => drafts.set(id, text),
    updateConfig: async patch => { updates.push(patch); return { ok: true }; },
    send: () => ({ ok: true }),
    stop: () => {},
  };
  const snapshot = {
    activeSessionId: 's1', connections, config, sending, restoreDraft: { nonce: 0 },
    messages: [], pendingUserText: '', streamingText: '', liveToolTrace: [], liveStep: null,
  };
  const node = Component({
    controller, snapshot, api: {}, txt: zh => zh,
    usageIndicator,
    onManageModels: () => { managed += 1; },
  });
  return { node, labBot: node.props.labBot, updates, drafts, get managed() { return managed; } };
}

test('Bot adapter rejects an incompatible native picker contract', () => {
  const old = loadAdapter({ capVersion: '2.43.1-bot-1' });
  assert.equal(old.__agyLabUi.nativeBotCapability(), null);
  assert.equal(old.__agyLabUi.canUseNativeBotConversation(), false);
  assert.equal(old.__agyLabUi.createNativeBotConversation({ R: fakeReact(), h: () => {}, ToolTraceBlock: 'x' }), null);
  const dataOnly = loadAdapter({ capVersion: null });
  assert.equal(dataOnly.__agyLabUi.createNativeBotConversation({ R: fakeReact(), h: () => {}, ToolTraceBlock: 'x' }), null);
});

test('Bot picker options keep every billing source distinct, safe and localized', () => {
  const sandbox = loadAdapter();
  const ui = sandbox.__agyLabUi;
  const options = [
    {
      id: 'hidden-one', name: '仅命令模式',
      baseUrl: 'https://user:secret@api.alpha.test/private?token=hidden',
      iconDetails: {
        uri: 'data:image/svg+xml;base64,AAAA', darkUri: 'javascript:alert(1)', extra: 'drop-me',
      },
    },
    { id: 'hidden-two', name: '仅命令模式', baseUrl: 'https://api.alpha.test/v2' },
    { id: 'hidden-three', name: 'same', baseUrl: 'https://same.test/private' },
    { id: 'hidden-four', name: 'same', baseUrl: 'https://same.test/other' },
    { id: 'hidden-five', name: '', model: 'fallback-model', baseUrl: 'not a url' },
    { id: 'hidden-six', name: '连接不可用，请重新选择', baseUrl: 'not a url' },
  ];
  const picker = ui.buildBotModelPicker({ connections: options, config: { connectionId: 'hidden-four' } }, zh => zh);
  const labels = picker.options.map(option => option.label);
  assert.equal(new Set(labels).size, labels.length, 'native rows select and key by label, so labels must be unique');
  assert.equal(labels[0], '仅命令模式');
  assert.equal(labels.includes('仅命令模式 · api.alpha.test #1'), true);
  assert.equal(labels.includes('仅命令模式 · api.alpha.test #2'), true);
  assert.equal(labels.includes('same · same.test #1'), true);
  assert.equal(labels.includes('same · same.test #2'), true);
  assert.equal(labels.includes('fallback-model'), true);
  assert.equal(labels.includes('连接不可用，请重新选择 #1'), true);
  const serialized = JSON.stringify(picker.options);
  for (const leaked of ['secret', 'token', 'hidden-one', 'hidden-two', 'private', 'drop-me', 'javascript:']) {
    assert.equal(serialized.includes(leaked), false, `must not forward ${leaked}`);
  }
  assert.equal(picker.options.every(option => option.value === 0 && option.isCustom === true), true);
  assert.deepEqual(JSON.parse(JSON.stringify(picker.options[1].iconDetails)), { uri: 'data:image/svg+xml;base64,AAAA' });
  assert.equal(picker.selected, picker.options[4]);
  assert.equal(picker.connectionByOption.get(picker.selected), 'hidden-four');
  assert.equal(picker.connectionByOption.get(picker.options[0]), '');

  const commandsOnly = ui.buildBotModelPicker({ connections: options, config: { connectionId: null } }, zh => zh);
  assert.equal(commandsOnly.selected, commandsOnly.options[0]);
  const unavailable = ui.buildBotModelPicker({
    connections: options, config: { connectionId: null, connectionUnavailable: true },
  }, zh => zh);
  assert.equal(unavailable.selected.label, '连接不可用，请重新选择');
  assert.equal(unavailable.connectionByOption.has(unavailable.selected), false);
  const missing = ui.buildBotModelPicker({ connections: options, config: { connectionId: 'gone' } }, zh => zh);
  assert.equal(missing.selected.label, '连接不可用，请重新选择');
  const empty = ui.buildBotModelPicker({ connections: [], config: { connectionId: null } }, zh => zh);
  assert.deepEqual(Array.from(empty.options, option => option.label), ['仅命令模式']);
  assert.equal(empty.selected, empty.options[0]);
  const subscription = ui.buildBotModelPicker({
    connections: [
      { id: 's1', name: 'gpt', authType: 'siwc', baseUrl: 'https://user:pass@api.openai.com/secret' },
      { id: 's2', name: 'gpt', baseUrl: 'https://api.openai.com/v1' },
    ],
    config: {},
  }, zh => zh);
  const subLabels = subscription.options.map(option => option.label);
  assert.equal(subLabels.includes('gpt · ChatGPT 订阅'), true);
  assert.equal(subLabels.includes('gpt · api.openai.com'), true);
  assert.equal(subLabels.join('|').includes('pass'), false);
});

test('Bot selection updates only its own config, rejects stale or busy choices, and keeps drafts', () => {
  const sandbox = loadAdapter();
  const connections = [
    { id: 'c1', name: 'deepseek-v4.1-flash', baseUrl: 'https://api.deepseek.com' },
    { id: 'c2', name: 'deepseek-v4.1-flash', baseUrl: 'https://openrouter.ai/api' },
  ];
  const fixture = mountFixture(sandbox, { connections, config: { connectionId: 'c2' } });
  const { labBot, updates, drafts } = fixture;
  const picker = labBot.modelPicker;
  assert.equal(labBot.modelSelector, undefined);
  assert.equal(picker.selected, picker.options[2]);
  assert.equal(picker.manageLabel, '管理模型连接…');
  assert.equal(labBot.editorKey, 's1:0');
  assert.equal(labBot.draftText, '保留草稿');
  assert.equal(labBot.contextUsageIndicator, null);
  const usageMarker = { type: 'UsageHost', props: { marker: true } };
  const withUsage = mountFixture(sandbox, { connections, config: { connectionId: 'c2' }, usageIndicator: usageMarker });
  assert.equal(withUsage.labBot.contextUsageIndicator, usageMarker, 'usage indicator is forwarded into the native composer');

  assert.equal(picker.onSelect('c1'), false);
  assert.equal(picker.onSelect({ label: '旧的连接', value: 0, isCustom: true }), false);
  assert.equal(picker.onSelect(picker.options[2]), true, 'choosing the current option is a no-op');
  assert.equal(updates.length, 0);
  assert.equal(picker.onSelect(picker.options[1]), true);
  assert.deepEqual(JSON.parse(JSON.stringify(updates)), [{ connectionId: 'c1' }]);
  assert.equal(picker.onSelect(picker.options[0]), true);
  assert.deepEqual(JSON.parse(JSON.stringify(updates)), [{ connectionId: 'c1' }, { connectionId: '' }]);
  assert.equal(labBot.editorKey, 's1:0');
  assert.equal(labBot.draftText, '保留草稿');
  assert.equal(drafts.get('s1'), '保留草稿');
  picker.onManage();
  assert.equal(fixture.managed, 1);

  const busy = mountFixture(sandbox, { connections, config: { connectionId: 'c1' }, sending: true });
  assert.equal(busy.labBot.modelPicker.onSelect(busy.labBot.modelPicker.options[1]), false);
  assert.equal(busy.updates.length, 0);

  const invalid = mountFixture(sandbox, {
    connections: [{ id: '', name: 'malformed', baseUrl: 'https://x.test' }],
    config: { connectionId: null },
  });
  assert.equal(invalid.labBot.modelPicker.onSelect(invalid.labBot.modelPicker.options[1]), false);
  assert.equal(invalid.updates.length, 0);

  const stale = mountFixture(sandbox, { connections, config: { connectionId: 'c2' } });
  const oldOption = stale.labBot.modelPicker.options[1];
  const refreshed = mountFixture(sandbox, {
    connections, config: { connectionId: 'c1', connectionUnavailable: true },
  });
  assert.equal(refreshed.labBot.modelPicker.selected.label, '连接不可用，请重新选择');
  assert.equal(refreshed.labBot.modelPicker.onSelect(oldOption), false);
  assert.equal(refreshed.updates.length, 0);
});
