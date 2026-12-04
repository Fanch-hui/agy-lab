'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const {
  HOST_CHANNEL,
  PASTE_CHANNEL,
  createElectronBridge,
  isEligibleContents,
  loopbackHttpsOrigin,
} = require('../lab/powertools-electron.cjs');
const { enablePowertools } = require('../lab/powertools.cjs');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const STAGED_POWERTOOLS = path.join(PROJECT_ROOT, 'build', 'source', 'agy-powertools');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-powertools-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeContents({ id, session, url, title = 'AGY Lab', type = 'window', evalImpl }) {
  const emitter = new EventEmitter();
  let currentUrl = url;
  let destroyed = false;
  const mainFrame = { url: currentUrl, frames: [] };
  emitter.id = id;
  emitter.session = session;
  emitter.mainFrame = mainFrame;
  emitter.getType = () => type;
  emitter.getURL = () => currentUrl;
  emitter.getTitle = () => title;
  emitter.isDestroyed = () => destroyed;
  emitter.setURL = next => {
    currentUrl = next;
    mainFrame.url = next;
  };
  emitter.destroyNow = () => {
    destroyed = true;
    emitter.emit('destroyed');
  };
  emitter.executeJavaScript = async script => {
    if (destroyed) throw new Error('WebContents destroyed');
    return evalImpl ? evalImpl(script) : undefined;
  };
  return emitter;
}

test('powertools-electron scopes strictly to default-session loopback HTTPS Hub contents and validates IPC', async () => {
  const defaultSession = { name: 'default' };
  const browserSession = { name: 'persist:hub-browser-1' };
  const app = new EventEmitter();
  const ipcMain = new EventEmitter();
  let activityCount = 0;

  const bridge = createElectronBridge({
    app,
    session: { defaultSession },
    ipcMain,
    onTargetActivity: () => { activityCount += 1; },
  });

  const hub = makeFakeContents({
    id: 1,
    session: defaultSession,
    url: 'https://127.0.0.1:43123/',
    evalImpl: script => (script.includes('return 42') ? 42 : undefined),
  });
  const auxFile = makeFakeContents({ id: 2, session: defaultSession, url: 'file:///app/connections.html' });
  const browserTab = makeFakeContents({ id: 3, session: browserSession, url: 'https://127.0.0.1:43123/' });
  const webviewGuest = makeFakeContents({ id: 4, session: defaultSession, url: 'https://127.0.0.1:43123/', type: 'webview' });
  const externalPage = makeFakeContents({ id: 5, session: defaultSession, url: 'https://example.com/' });

  for (const wc of [hub, auxFile, browserTab, webviewGuest, externalPage]) {
    app.emit('web-contents-created', {}, wc);
  }

  assert.equal(loopbackHttpsOrigin('https://127.0.0.1:43123/c/abc'), 'https://127.0.0.1:43123');
  assert.equal(loopbackHttpsOrigin('http://127.0.0.1:43123/'), '');
  assert.equal(loopbackHttpsOrigin('https://example.com/'), '');
  assert.equal(isEligibleContents(hub, defaultSession), true);
  assert.equal(isEligibleContents(browserTab, defaultSession), false);
  assert.equal(isEligibleContents(webviewGuest, defaultSession), false);

  const targets = bridge.listTargets();
  assert.equal(targets.length, 1);
  assert.equal(targets[0].id, '1');
  assert.equal(targets[0].webSocketDebuggerUrl, 'electron://1');
  assert.ok(activityCount >= 1);

  const client = await bridge.connect('electron://1');
  const events = [];
  client.onEvent(ev => events.push(ev));

  await client.send('Page.getFrameTree');
  await client.send('Runtime.enable');
  assert.equal(events.length, 1);
  assert.equal(events[0].method, 'Runtime.executionContextCreated');
  assert.equal(events[0].params.context.id, 1);

  await client.send('Runtime.addBinding', { name: '__agyPowertoolsHost' });

  // Subframe, wrong session, and wrong origin must be ignored.
  ipcMain.emit(HOST_CHANNEL, { sender: browserTab, senderFrame: browserTab.mainFrame }, '{"id":1}');
  ipcMain.emit(HOST_CHANNEL, { sender: hub, senderFrame: { url: 'https://127.0.0.1:43123/' } }, '{"id":2}');
  ipcMain.emit(HOST_CHANNEL, { sender: hub, senderFrame: { url: 'https://evil.test/' } }, '{"id":3}');
  // Unregistered paste binding must be ignored.
  ipcMain.emit(PASTE_CHANNEL, { sender: hub, senderFrame: hub.mainFrame }, '{"id":4}');
  assert.equal(events.filter(e => e.method === 'Runtime.bindingCalled').length, 0);

  // Valid top-frame loopback IPC is delivered with matching contextId.
  ipcMain.emit(HOST_CHANNEL, { sender: hub, senderFrame: hub.mainFrame }, '{"id":5,"method":"settings.get"}');
  const bindingEvents = events.filter(e => e.method === 'Runtime.bindingCalled');
  assert.equal(bindingEvents.length, 1);
  assert.equal(bindingEvents[0].params.name, '__agyPowertoolsHost');
  assert.equal(bindingEvents[0].params.executionContextId, 1);

  // Non-returnByValue evaluation wraps with ;void 0; so completion values cannot break structured clone.
  const noRet = await client.send('Runtime.evaluate', { expression: '(() => () => {})()' });
  assert.equal(noRet.exceptionDetails, undefined);
  const withRet = await client.send('Runtime.evaluate', { expression: '(() => { return 42; })()', returnByValue: true });
  assert.equal(withRet.result.value, 42);

  // Same-origin reload advances contextId; cross-origin navigation (new LS port) closes socket cleanly.
  hub.emit('did-navigate');
  assert.equal(events.at(-1).method, 'Runtime.executionContextCreated');
  assert.equal(events.at(-1).params.context.id, 2);

  let closed = false;
  client.socket.addEventListener('close', () => { closed = true; });
  hub.setURL('https://127.0.0.1:59999/');
  hub.emit('did-navigate');
  assert.equal(closed, true);

  bridge.dispose();
});

test('enablePowertools refuses to activate alongside zh-runtime.js', t => {
  const dir = makeTempDir(t);
  const ptDir = path.join(dir, 'powertools');
  fs.mkdirSync(path.join(ptDir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(ptDir, 'lib', 'native-host.mjs'), 'export function startNativeIntegration() {}\n');
  const zhFile = path.join(dir, 'zh-runtime.js');
  fs.writeFileSync(zhFile, '// zh\n');

  const app = new EventEmitter();
  const ipcMain = new EventEmitter();
  const started = enablePowertools(app, { defaultSession: {} }, ipcMain, { powertoolsDir: ptDir, zhFile });
  assert.equal(started, false);
});

test('powertools_bundle rejects an incompatible renderer missing required markers', async t => {
  if (!fs.existsSync(STAGED_POWERTOOLS)) {
    t.skip('build/source/agy-powertools is not staged locally');
    return;
  }
  const dir = makeTempDir(t);
  const badRenderer = path.join(dir, 'bad-renderer.js');
  fs.writeFileSync(badRenderer, 'var a = 1; // missing all Antigravity UI markers\n');
  const { bundlePowertools } = await import(pathToFileURL(path.join(PROJECT_ROOT, 'scripts', 'powertools_bundle.mjs')).href);
  await assert.rejects(
    () => bundlePowertools(STAGED_POWERTOOLS, badRenderer, path.join(dir, 'out')),
    /not compatible with Agy Powertools/i,
  );
});

test('bundled Powertools runs strictly isolated in AGY Lab with zero CDP and disabled conflicting RPCs', async t => {
  if (!fs.existsSync(STAGED_POWERTOOLS)) {
    t.skip('build/source/agy-powertools is not staged locally');
    return;
  }
  const dir = makeTempDir(t);
  const fakeRenderer = path.join(dir, 'renderer.js');
  // Minimal synthetic renderer containing all structural markers validated at build time.
  fs.writeFileSync(fakeRenderer, `
    var a1 = { defaultOpen: 1, matchTriggerWidth: 1, disableMobileSheet: 1, startDragTracking: 1,
      "popover-trigger-element": 1, arrowNavigable: 1, tooltipPlace: 1, secondaryAction: 1,
      "main-row-trigger": 1, CompactTooltipBaseUi: 1, lookupCustomModelInfo: 1,
      getStepRendererConfig: 1, onRenameClick: 1, CascadeConfigSchema: 1, createFileRoute: 1, _dirtyElements: 1 };
    var a2 = x => x.sourceTrajectoryStepInfo?.stepIndex;
  `);
  const bundledDir = path.join(dir, 'powertools');
  const { bundlePowertools } = await import(pathToFileURL(path.join(PROJECT_ROOT, 'scripts', 'powertools_bundle.mjs')).href);
  const bundled = await bundlePowertools(STAGED_POWERTOOLS, fakeRenderer, bundledDir);
  assert.ok(bundled.version);
  assert.ok(bundled.declaredCount >= 2);
  assert.ok(fs.existsSync(path.join(bundledDir, 'LICENSE')));
  assert.ok(fs.existsSync(path.join(bundledDir, 'declared-names.json')));

  const panelsSrc = fs.readFileSync(path.join(bundledDir, 'lib', 'native-panels.js'), 'utf8');
  assert.match(panelsSrc, /__agyLabManaged/);
  assert.match(panelsSrc, /accounts-switch/);
  assert.match(panelsSrc, /MIT 许可/);

  // Create isolated AGY Lab userData and ensure global state is cleaned up afterwards.
  const userData = path.join(dir, 'AGY Lab');
  fs.mkdirSync(userData, { recursive: true });
  const prevPaths = globalThis.__agyLabPowertoolsPaths;
  t.after(() => {
    if (prevPaths === undefined) delete globalThis.__agyLabPowertoolsPaths;
    else globalThis.__agyLabPowertoolsPaths = prevPaths;
  });

  const defaultSession = { name: 'default' };
  const app = new EventEmitter();
  app.getPath = name => (name === 'userData' ? userData : dir);
  app.isReady = () => true;
  const ipcMain = new EventEmitter();

  const replies = new Map();
  let injectedSource = '';
  const hub = makeFakeContents({
    id: 7,
    session: defaultSession,
    url: 'https://127.0.0.1:44444/',
    title: 'AGY Lab',
    evalImpl: script => {
      if (script.includes('const isHub=')) {
        return { ua: 'AGYLab/0.9.6', isHub: true, sshKind: '', sshHost: '', title: 'AGY Lab' };
      }
      if (script.includes('globalThis.__agyLabManaged=')) {
        injectedSource = script;
        return undefined;
      }
      const recv = /globalThis\.__agyPowertoolsReceive\?\.\((\d+),([\s\S]+)\)\n;void 0;$/.exec(script);
      if (recv) {
        replies.set(Number(recv[1]), JSON.parse(recv[2]));
      }
      return undefined;
    },
  });

  const handle = enablePowertools(app, { defaultSession }, ipcMain, {
    powertoolsDir: bundledDir,
    zhFile: path.join(dir, 'no-zh.js'),
  });
  assert.ok(handle && handle.bridge);
  app.emit('web-contents-created', {}, hub);

  // Wait for async startHost + initial attach to complete.
  const deadline = Date.now() + 5000;
  while (!injectedSource && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.ok(injectedSource.includes('globalThis.__agyLabManaged=true'), 'injected script must set __agyLabManaged=true');

  let seq = 0;
  const callRpc = async (method, payload = {}) => {
    const id = ++seq;
    ipcMain.emit(HOST_CHANNEL, { sender: hub, senderFrame: hub.mainFrame }, JSON.stringify({ id, method, ...payload }));
    const end = Date.now() + 3000;
    while (!replies.has(id) && Date.now() < end) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(replies.has(id), `RPC ${method} did not reply`);
    return replies.get(id);
  };

  // Conflicting settings must stay forced false even if explicitly set true.
  const saved = await callRpc('settings.set', {
    settings: {
      language: 'en',
      compact: false,
      multiAccount: true,
      accountSwitcher: true,
      autoSwitchAccount: true,
      proxyEnabled: true,
      proxyUrl: 'http://127.0.0.1:7890',
      macAutoRelaunch: true,
      autoCheckUpdates: true,
      autoInstallUpdates: true,
      bundledRules: true,
      externalSubagents: true,
    },
  });
  assert.equal(saved.language, 'en');
  assert.equal(saved.compact, false);
  for (const key of [
    'multiAccount', 'accountSwitcher', 'autoSwitchAccount', 'proxyEnabled',
    'macAutoRelaunch', 'autoCheckUpdates', 'autoInstallUpdates', 'bundledRules', 'externalSubagents',
  ]) {
    assert.equal(saved[key], false, `${key} must remain disabled in AGY Lab`);
  }
  assert.equal(saved.proxyUrl, '');

  // Settings must be persisted strictly inside AGY Lab's userData directory.
  const labSettingsFile = path.join(userData, 'gemini', 'agy-lab', 'plugin_data', 'agy-powertools', 'settings.json');
  assert.ok(fs.existsSync(labSettingsFile), 'settings.json must be written inside Lab userData');

  // Conflicting RPC families must be safely blocked or Lab-managed.
  const upd = await callRpc('update.autoCheck');
  assert.equal(upd.status, 'current');
  assert.equal(upd.labManaged, true);
  const updInstall = await callRpc('update.install', { version: '9.9.9' });
  assert.match(updInstall.error || '', /AGY Lab/);

  const proxy = await callRpc('proxy.status');
  assert.equal(proxy.configured, false);
  assert.equal(proxy.labManaged, true);

  const macLauncher = await callRpc('launcher.macStatus');
  assert.equal(macLauncher.supported, false);
  assert.equal(macLauncher.labManaged, true);

  const accts = await callRpc('accounts.switch', { accountId: 'x' });
  assert.match(accts.error || '', /AGY Lab/);

  const workers = await callRpc('external.workers.list');
  assert.equal(workers.enabled, false);
  assert.equal(workers.labManaged, true);

  // Custom CSS persists strictly inside Lab's dataDir.
  const cssRes = await callRpc('customCss.set', { css: 'body { color: inherit; }' });
  assert.equal(cssRes.ok, true);
  assert.ok(cssRes.path.startsWith(path.join(userData, 'gemini', 'agy-lab', 'plugin_data', 'agy-powertools')));

  // Clean shutdown on will-quit.
  app.emit('will-quit');
});
