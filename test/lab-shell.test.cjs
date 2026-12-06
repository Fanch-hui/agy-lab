'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { buildInjectionScript, createLabShell, isEligibleHubSender } = require('../lab/lab-shell.cjs');

const LAB_DIR = path.join(__dirname, '..', 'lab');

function makeContents({ id, session, url, type = 'window' }) {
  const emitter = new EventEmitter();
  let currentUrl = url;
  let destroyed = false;
  const mainFrame = { get url() { return currentUrl; } };
  emitter.id = id;
  emitter.session = session;
  emitter.mainFrame = mainFrame;
  emitter.executed = [];
  emitter.sent = [];
  emitter.getType = () => type;
  emitter.getURL = () => currentUrl;
  emitter.isDestroyed = () => destroyed;
  emitter.executeJavaScript = async script => {
    emitter.executed.push(script);
    return undefined;
  };
  emitter.send = (channel, payload) => {
    emitter.sent.push({ channel, payload });
  };
  emitter._navigate = nextUrl => {
    currentUrl = nextUrl;
    emitter.emit('did-navigate');
  };
  emitter._destroy = () => {
    destroyed = true;
    emitter.emit('destroyed');
  };
  return emitter;
}

test('all shared Lab UI browser scripts and combined injection bundles parse cleanly', () => {
  for (const name of [
    'lab-panel-core.js',
    'lab-panel-google.js',
    'lab-panel-chatgpt.js',
    'lab-panel-models.js',
    'lab-panel-env.js',
    'lab-standalone-host.js',
  ]) {
    const src = fs.readFileSync(path.join(LAB_DIR, name), 'utf8');
    assert.doesNotThrow(() => new vm.Script(src, { filename: name }), `${name} must be valid JS`);
  }

  const standaloneBundle = buildInjectionScript(LAB_DIR, { powertoolsEnabled: false });
  assert.doesNotThrow(() => new vm.Script(standaloneBundle, { filename: 'lab-standalone-bundle.js' }));
  assert.match(standaloneBundle, /agy-lab-panel-style/);
  assert.match(standaloneBundle, /agy-lab-nav-trigger/);
  assert.match(standaloneBundle, /agy-lab-ui-ready/);

  const powertoolsBundle = buildInjectionScript(LAB_DIR, { powertoolsEnabled: true });
  assert.doesNotThrow(() => new vm.Script(powertoolsBundle, { filename: 'lab-powertools-bundle.js' }));
  assert.match(powertoolsBundle, /agy-lab-panel-style/);
  assert.doesNotMatch(powertoolsBundle, /agy-lab-nav-trigger/, 'Powertools bundle must not mount standalone sidebar trigger');

  // Execute the shared UI bundle inside a minimal browser-like sandbox and confirm every mounter registers.
  const styleNode = { id: '', textContent: '' };
  const fakeDoc = {
    head: { appendChild() {} },
    documentElement: { appendChild() {} },
    getElementById: () => styleNode,
    createElement: () => styleNode,
  };
  const sandbox = {
    window: null,
    globalThis: null,
    location: { protocol: 'https:', hostname: '127.0.0.1' },
    document: fakeDoc,
    CustomEvent: class CustomEvent { constructor(type) { this.type = type; } },
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.dispatchEvent = () => {};
  vm.runInNewContext(powertoolsBundle, sandbox, { filename: 'lab-powertools-bundle.js' });
  for (const fn of ['createLabApi', 'mountGoogleAccounts', 'mountChatgptAccounts', 'mountAccountsPanel', 'mountModelsPanel', 'mountEnvPanel']) {
    assert.equal(typeof sandbox.__agyLabUi?.[fn], 'function', `__agyLabUi.${fn} must register`);
  }
});

test('standalone sidebar moves the trigger only when its position after Customizations changes', () => {
  const following = {};
  let writes = 0;
  const sidebar = {
    insertBefore(node, before) {
      assert.equal(before, customizations.nextSibling);
      writes++;
      if (node === before) return;
      Object.assign(node, { parentElement: this, isConnected: true, nextSibling: before });
      customizations.nextSibling = node;
    },
  };
  const customizations = { parentElement: sidebar, nextSibling: following };
  let notify;
  const sandbox = {
    location: { pathname: '/' },
    addEventListener() {},
    document: {
      addEventListener() {},
      querySelector: selector => selector === 'a[href="/customizations"]' ? customizations : sidebar,
    },
    MutationObserver: class { constructor(callback) { notify = callback; } observe() {} },
    __agyLabUi: { createLabApi: () => ({}), el: () => ({ setAttribute() {} }), svgIcon() {} },
  };
  sandbox.window = sandbox.top = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(LAB_DIR, 'lab-standalone-host.js'), 'utf8'), sandbox);

  const trigger = customizations.nextSibling;
  assert.equal(trigger.nextSibling, following);
  notify();
  assert.equal(writes, 1, 'the insertion must not cause another insertion');

  customizations.nextSibling = null; // The host moved Customizations to the end of the sidebar.
  notify();
  assert.equal(customizations.nextSibling, trigger);
  assert.equal(trigger.nextSibling, null);
  notify();
  assert.equal(writes, 2, 'moving the anchor requires exactly one more insertion');
});

test('isEligibleHubSender restricts Lab IPC strictly to top-level loopback HTTPS Hub windows', () => {
  const defaultSession = { name: 'default' };
  const otherSession = { name: 'browser-tab' };

  const hub = makeContents({ id: 1, session: defaultSession, url: 'https://127.0.0.1:45678/' });
  assert.equal(isEligibleHubSender({ sender: hub, senderFrame: hub.mainFrame }, defaultSession), true);

  // Subframe (e.g. plugin or swarm iframe) must be rejected.
  assert.equal(isEligibleHubSender({ sender: hub, senderFrame: { url: 'plugin://swarm--board/' } }, defaultSession), false);

  // Separate session (built-in browser tab) must be rejected.
  const tab = makeContents({ id: 2, session: otherSession, url: 'https://127.0.0.1:45678/' });
  assert.equal(isEligibleHubSender({ sender: tab, senderFrame: tab.mainFrame }, defaultSession), false);

  // Webview must be rejected even in defaultSession.
  const webview = makeContents({ id: 3, session: defaultSession, url: 'https://127.0.0.1:45678/', type: 'webview' });
  assert.equal(isEligibleHubSender({ sender: webview, senderFrame: webview.mainFrame }, defaultSession), false);

  // External HTTPS or plain HTTP origins must be rejected.
  const external = makeContents({ id: 4, session: defaultSession, url: 'https://example.com/' });
  assert.equal(isEligibleHubSender({ sender: external, senderFrame: external.mainFrame }, defaultSession), false);
  const plainHttp = makeContents({ id: 5, session: defaultSession, url: 'http://127.0.0.1:45678/' });
  assert.equal(isEligibleHubSender({ sender: plainHttp, senderFrame: plainHttp.mainFrame }, defaultSession), false);
});

test('createLabShell injects only eligible Hub windows, routes openInHub, and broadcasts events', async () => {
  const app = new EventEmitter();
  const defaultSession = { name: 'default' };
  const browserTabSession = { name: 'tabs' };
  const winByContents = new Map();
  let focusedWin = null;
  const BrowserWindow = {
    getFocusedWindow: () => focusedWin,
    fromWebContents: contents => winByContents.get(contents) || null,
  };

  const shell = createLabShell({
    app,
    session: { defaultSession },
    BrowserWindow,
    powertoolsEnabled: false,
    assetsDir: LAB_DIR,
  });

  const hub1 = makeContents({ id: 10, session: defaultSession, url: 'https://127.0.0.1:41111/' });
  const hub2 = makeContents({ id: 11, session: defaultSession, url: 'https://localhost:41112/' });
  const browserTab = makeContents({ id: 12, session: browserTabSession, url: 'https://127.0.0.1:41111/' });
  const external = makeContents({ id: 13, session: defaultSession, url: 'https://chatgpt.com/' });

  const win1 = { shown: 0, focused: 0, restored: 0, isDestroyed: () => false, isMinimized: () => true, restore() { this.restored++; }, show() { this.shown++; }, focus() { this.focused++; } };
  const win2 = { shown: 0, focused: 0, restored: 0, isDestroyed: () => false, isMinimized: () => false, restore() { this.restored++; }, show() { this.shown++; }, focus() { this.focused++; } };
  winByContents.set(hub1, win1);
  winByContents.set(hub2, win2);

  for (const c of [hub1, hub2, browserTab, external]) app.emit('web-contents-created', {}, c);

  // Before dom-ready finishes injection, openInHub returns false so caller can fall back.
  assert.equal(shell.openInHub({ tab: 'accounts' }), false);

  browserTab.emit('dom-ready');
  external.emit('dom-ready');
  hub1.emit('dom-ready');
  hub2.emit('dom-ready');
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(hub1.executed.length, 1);
  assert.equal(hub2.executed.length, 1);
  assert.equal(browserTab.executed.length, 0);
  assert.equal(external.executed.length, 0);

  // openInHub prefers the focused Hub window.
  focusedWin = win2;
  assert.equal(shell.openInHub({ tab: 'models' }), true);
  assert.equal(win2.focused, 1);
  assert.deepEqual(hub2.sent, [{ channel: 'agy-lab:open-panel', payload: { tab: 'models' } }]);
  assert.equal(hub1.sent.length, 0);

  // broadcast delivers to all live Hub windows.
  shell.broadcast('agy-lab:siwc-quota-changed');
  assert.equal(hub1.sent.length, 1);
  assert.equal(hub2.sent.length, 2);

  // Navigating away or destroying removes the window from live hubs.
  hub2._navigate('https://example.com/');
  focusedWin = null;
  assert.equal(shell.openInHub({ tab: 'accounts' }), true);
  assert.equal(win1.restored, 1);
  assert.equal(win1.focused, 1);
  assert.deepEqual(hub1.sent.at(-1), { channel: 'agy-lab:open-panel', payload: { tab: 'accounts' } });

  hub1._destroy();
  assert.equal(shell.openInHub({ tab: 'accounts' }), false);

  shell.dispose();
});
