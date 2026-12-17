'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const vm = require('node:vm');
const { watchContents } = require('../lab/zh.cjs');

function contents(session) {
  const emitter = new EventEmitter();
  emitter.session = session;
  emitter.ran = [];
  emitter.executeJavaScript = async source => { emitter.ran.push(source); };
  return emitter;
}

test('runs the Chinese UI on every app document but never in browser-tab sessions', () => {
  const defaultSession = {};
  const app = contents(defaultSession);
  const browserTab = contents({});
  watchContents(app, 'zh', defaultSession);
  watchContents(browserTab, 'zh', defaultSession);
  app.emit('dom-ready');
  app.emit('dom-ready');
  browserTab.emit('dom-ready');
  assert.deepEqual(app.ran, ['zh', 'zh']);
  assert.deepEqual(browserTab.ran, []);
});

function makeTranslatorFixture({ initialLang = 'en', apiLanguage = '', url = 'http://127.0.0.1:43123/' } = {}) {
  const parsed = new URL(url);
  const observers = [];
  const htmlEl = {
    lang: initialLang,
    isConnected: true,
    getAttribute(name) { return name === 'lang' ? this.lang : null; },
  };
  const bodyEl = {
    nodeType: 1,
    isConnected: true,
    childNodes: [],
    closest() { return null; },
    matches() { return false; },
    querySelectorAll() { return []; },
  };

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.observed = [];
      this.disconnectedCount = 0;
      this.id = observers.length;
      observers.push(this);
    }
    observe(target, options) {
      this.observed.push({ target, options, active: true });
    }
    disconnect() {
      this.disconnectedCount += 1;
      for (const record of this.observed) record.active = false;
    }
    takeRecords() { return []; }
  }

  const storage = new Map();
  let currentApiLanguage = apiLanguage;
  const locationObj = {
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    pathname: parsed.pathname,
    search: parsed.search,
  };
  const documentObj = {
    readyState: 'complete',
    documentElement: htmlEl,
    body: bodyEl,
    addEventListener() {},
    createTreeWalker() { return { nextNode: () => null }; },
    querySelectorAll() { return []; },
  };
  const sandbox = {
    location: locationObj,
    document: documentObj,
    MutationObserver: FakeMutationObserver,
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    performance: { now: () => 0 },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
    },
    console,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.top = sandbox;
  if (apiLanguage !== undefined) {
    sandbox.chrome = { i18n: { getUILanguage: () => currentApiLanguage } };
  }
  const win = sandbox;
  const context = vm.createContext(sandbox);

  function setHtmlLang(next) {
    htmlEl.lang = next;
    for (const observer of [...observers]) {
      const watching = observer.observed.some(
        entry => entry.target === htmlEl && entry.active && entry.options?.attributeFilter?.includes('lang'),
      );
      if (watching) observer.callback([{ type: 'attributes', target: htmlEl, attributeName: 'lang' }]);
    }
  }

  function setApiLanguage(next) {
    currentApiLanguage = next;
  }

  function findBodyObserver() {
    return observers.find(
      obs => obs.observed.some(entry => entry.target === bodyEl && entry.options?.childList),
    );
  }

  function findBodyObserverActive() {
    const obs = findBodyObserver();
    return Boolean(obs?.observed.some(entry => entry.target === bodyEl && entry.active));
  }

  return { context, win, htmlEl, bodyEl, observers, setHtmlLang, setApiLanguage, findBodyObserver, findBodyObserverActive };
}

const FAKE_IS_APP_PATH = 'function isAppPath(p) { return p === "/" || p.startsWith("/c/"); }';
const FAKE_RUNTIME = `
  const observer = new MutationObserver(records => { window.__translatorCallbacks = (window.__translatorCallbacks || 0) + 1; });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  window.__AGY_ZH_RUNTIME__ = {
    version: 'test',
    translate() { window.__translatorTranslateCalls = (window.__translatorTranslateCalls || 0) + 1; }
  };
  window.__translatorLoaded = (window.__translatorLoaded || 0) + 1;
`;

test('zh wrapper loads immediately on legacy <= 2.40 without chrome.i18n and observes DOM', async () => {
  const { buildChineseScript } = await import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'zh_bundle.mjs')).href);
  const script = buildChineseScript({ isAppPathSource: FAKE_IS_APP_PATH, runtimeScriptSource: FAKE_RUNTIME });

  for (const lang of ['', 'en', 'en-US']) {
    const fx = makeTranslatorFixture({ initialLang: lang, apiLanguage: undefined });
    vm.runInNewContext(script, fx.context);
    assert.equal(fx.win.__translatorLoaded, 1, `translator should load when lang=${JSON.stringify(lang)}`);
    assert.equal(fx.win.__AGY_ZH_RUNTIME__.version, 'test');
    assert.equal(fx.observers.length, 2);
    assert.equal(fx.findBodyObserverActive(), true);
  }
});

test('zh wrapper skips loading translator when native non-English locale is already active', async () => {
  const { buildChineseScript } = await import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'zh_bundle.mjs')).href);
  const script = buildChineseScript({ isAppPathSource: FAKE_IS_APP_PATH, runtimeScriptSource: FAKE_RUNTIME });

  for (const [lang, api] of [['zh-CN', 'zh-CN'], ['en', 'ja'], ['zh-TW', 'en'], ['en', 'fr']]) {
    const fx = makeTranslatorFixture({ initialLang: lang, apiLanguage: api });
    vm.runInNewContext(script, fx.context);
    assert.equal(fx.win.__translatorLoaded, undefined, `translator must not load for lang=${lang}, api=${api}`);
    assert.equal(fx.win.__AGY_ZH_RUNTIME__, undefined);
  }
});

test('zh wrapper pauses translator observer during async dRe <html lang> switch to non-English', async () => {
  const { buildChineseScript } = await import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'zh_bundle.mjs')).href);
  const script = buildChineseScript({ isAppPathSource: FAKE_IS_APP_PATH, runtimeScriptSource: FAKE_RUNTIME });
  const fx = makeTranslatorFixture({ initialLang: 'en', apiLanguage: 'en' });
  vm.runInNewContext(script, fx.context);
  assert.equal(fx.win.__translatorLoaded, 1);
  assert.equal(fx.findBodyObserverActive(), true);

  // Simulate dRe resolving enable-i18n asynchronously.
  fx.setHtmlLang('zh-CN');
  assert.equal(fx.findBodyObserverActive(), false);

  // Even if a queued mutation record fires the wrapped callback, it must stay suppressed.
  fx.findBodyObserver().callback([{ type: 'childList', target: fx.bodyEl }]);
  assert.equal(fx.win.__translatorCallbacks, undefined);
  assert.equal(fx.win.__translatorTranslateCalls, undefined);
});

test('zh wrapper reconnects on fallback non-en -> en and ignores no-op "" -> en without duplicate rescan', async () => {
  const { buildChineseScript } = await import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'zh_bundle.mjs')).href);
  const script = buildChineseScript({ isAppPathSource: FAKE_IS_APP_PATH, runtimeScriptSource: FAKE_RUNTIME });

  // Check "" -> "en" does not redundantly re-observe or re-translate.
  const noop = makeTranslatorFixture({ initialLang: '', apiLanguage: 'en' });
  vm.runInNewContext(script, noop.context);
  noop.setHtmlLang('en');
  assert.equal(noop.findBodyObserver().observed.length, 1);
  assert.equal(noop.win.__translatorTranslateCalls, undefined);

  // Check "en" -> "zh-CN" -> "en" pauses then reconnects and re-translates.
  const fx = makeTranslatorFixture({ initialLang: 'en', apiLanguage: 'en' });
  vm.runInNewContext(script, fx.context);
  assert.equal(fx.win.__translatorLoaded, 1);
  assert.equal(fx.win.__translatorTranslateCalls, undefined);

  fx.setHtmlLang('zh-CN');
  assert.equal(fx.findBodyObserverActive(), false);

  // Simulate dRe catalog failure falling back to en.
  fx.setHtmlLang('en');
  assert.equal(fx.findBodyObserverActive(), true);
  assert.equal(fx.win.__translatorLoaded, 1);
  assert.equal(fx.win.__translatorTranslateCalls, 1);
});

test('zh wrapper is idempotent when executed twice on the same document', async () => {
  const { buildChineseScript } = await import(pathToFileURL(path.join(__dirname, '..', 'scripts', 'zh_bundle.mjs')).href);
  const script = buildChineseScript({ isAppPathSource: FAKE_IS_APP_PATH, runtimeScriptSource: FAKE_RUNTIME });
  const fx = makeTranslatorFixture({ initialLang: 'en', apiLanguage: 'en' });
  vm.runInNewContext(script, fx.context);
  const observerCountAfterFirst = fx.observers.length;
  vm.runInNewContext(script, fx.context);
  assert.equal(fx.win.__translatorLoaded, 1);
  assert.equal(fx.observers.length, observerCountAfterFirst);
});
