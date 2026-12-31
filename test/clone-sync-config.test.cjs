'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readProxyConfig, writeProxyConfig } = require('../lab/proxy-config.cjs');
const { readCloneFeatureEnabled, writeCloneFeatureEnabled } = require('../lab/clone-feature.cjs');
const {
  syncMasterConfigToClone,
  clearCloneSummaryCaches,
  syncProjectsResilient,
} = require('../lab/clone-sync-config.cjs');

test('clone-feature toggle defaults OFF, persists atomically, and ignores invalid JSON', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assert.equal(readCloneFeatureEnabled(dir), false);
  assert.equal(readCloneFeatureEnabled(null), false);

  fs.writeFileSync(path.join(dir, 'clone-feature.json'), '{bad');
  assert.equal(readCloneFeatureEnabled(dir), false);

  assert.equal(writeCloneFeatureEnabled(dir, true), true);
  assert.equal(readCloneFeatureEnabled(dir), true);

  assert.equal(writeCloneFeatureEnabled(dir, false), false);
  assert.equal(readCloneFeatureEnabled(dir), false);
});

test('syncMasterConfigToClone copies non-account configs, sanitizes clone storage, links shared config dirs, and allowlists powertools', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sync-cfg-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const masterDir = path.join(root, 'master');
  const cloneDir = path.join(root, 'clone');

  fs.mkdirSync(path.join(masterDir, 'gemini', 'config', 'plugins'), { recursive: true });
  fs.mkdirSync(path.join(masterDir, 'gemini', 'config', 'rules'), { recursive: true });
  fs.mkdirSync(path.join(masterDir, 'powertools'), { recursive: true });
  fs.writeFileSync(path.join(masterDir, 'gemini', 'config', 'config.json'), JSON.stringify({ theme: 'dark' }));
  fs.writeFileSync(path.join(masterDir, 'gemini', 'config', 'mcp_config.json'), JSON.stringify({ mcpServers: { fs: {} } }));
  const proxy = writeProxyConfig(masterDir, { mode: 'custom', url: 'http://127.0.0.1:7890' });
  fs.writeFileSync(path.join(masterDir, 'orchestrator-review.json'), JSON.stringify({ interval: 45 }));
  fs.writeFileSync(path.join(masterDir, 'app_storage.json'), JSON.stringify({
    runInBackground: 'true',
    autoCheckForUpdates: 'true',
    keepComputerAwake: 'true',
    customUiKey: 'hello',
  }));
  fs.writeFileSync(path.join(masterDir, 'native-model-slots.json'), JSON.stringify({ slots: [800] }));
  fs.writeFileSync(path.join(masterDir, 'powertools', 'settings.json'), JSON.stringify({ progress: true }));
  fs.writeFileSync(path.join(masterDir, 'powertools', 'chatgpt-quota-auth.json'), 'secret');
  fs.writeFileSync(path.join(masterDir, 'powertools', 'host.log'), 'log');
  fs.writeFileSync(path.join(masterDir, 'bot-channels.json'), 'secret');

  const warns = [];
  const log = { warn: msg => warns.push(msg) };
  syncMasterConfigToClone(masterDir, cloneDir, { log });

  assert.equal(JSON.parse(fs.readFileSync(path.join(cloneDir, 'gemini', 'config', 'config.json'), 'utf8')).theme, 'dark');
  assert.ok(fs.existsSync(path.join(cloneDir, 'gemini', 'config', 'mcp_config.json')));
  assert.deepEqual(readProxyConfig(cloneDir), proxy);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cloneDir, 'orchestrator-review.json'), 'utf8')).interval, 45);

  const storage = JSON.parse(fs.readFileSync(path.join(cloneDir, 'app_storage.json'), 'utf8'));
  assert.equal(storage.runInBackground, 'false');
  assert.equal(storage.autoCheckForUpdates, 'false');
  assert.equal(storage.keepComputerAwake, 'true');
  assert.equal(storage.customUiKey, 'hello');

  assert.equal(fs.lstatSync(path.join(cloneDir, 'gemini', 'config', 'plugins')).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(cloneDir, 'gemini', 'config', 'rules')).isSymbolicLink(), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cloneDir, 'native-model-slots.json'), 'utf8')).slots[0], 800);

  assert.equal(fs.readFileSync(path.join(cloneDir, 'powertools', 'settings.json'), 'utf8').includes('progress'), true);
  assert.equal(fs.existsSync(path.join(cloneDir, 'powertools', 'chatgpt-quota-auth.json')), false);
  assert.equal(fs.existsSync(path.join(cloneDir, 'powertools', 'host.log')), false);
  assert.equal(fs.existsSync(path.join(cloneDir, 'bot-channels.json')), false);

  const themes = path.join(masterDir, 'powertools', 'themes');
  fs.mkdirSync(themes);
  const index = JSON.stringify({ version: 1, themes: [{ id: 'ocean', name: 'Ocean' }] });
  fs.writeFileSync(path.join(themes, 'index.json'), index);
  fs.writeFileSync(path.join(themes, 'ocean.css'), 'body { color: blue; }');
  fs.writeFileSync(path.join(themes, 'other.css'), 'unlisted');
  writeProxyConfig(masterDir, { mode: 'direct' });
  // Pre-existing clone slot file is not overwritten.
  fs.writeFileSync(path.join(masterDir, 'native-model-slots.json'), JSON.stringify({ slots: [999] }));
  fs.writeFileSync(path.join(cloneDir, 'native-model-slots.json'), JSON.stringify({ slots: [801] }));
  syncMasterConfigToClone(masterDir, cloneDir, { log });
  assert.equal(readProxyConfig(cloneDir).mode, 'direct');
  const copied = path.join(cloneDir, 'powertools', 'themes');
  assert.deepEqual(fs.readdirSync(copied).sort(), ['index.json', 'ocean.css']);
  assert.equal(fs.readFileSync(path.join(copied, 'ocean.css'), 'utf8'), 'body { color: blue; }');
  assert.equal(JSON.parse(fs.readFileSync(path.join(cloneDir, 'native-model-slots.json'), 'utf8')).slots[0], 801);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cloneDir, 'app_storage.json'), 'utf8')).runInBackground, 'false');
});

test('clearCloneSummaryCaches removes sqlite/pb summaries without touching conversations', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-clear-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['conversation_summaries.db', 'conversation_summaries.db-wal', 'agyhub_summaries_proto.pb']) {
    fs.writeFileSync(path.join(dir, name), 'x');
  }
  fs.mkdirSync(path.join(dir, 'conversations'));
  fs.writeFileSync(path.join(dir, 'conversations', 'conv_1.pb'), 'keep');

  clearCloneSummaryCaches(dir);
  assert.equal(fs.existsSync(path.join(dir, 'conversation_summaries.db')), false);
  assert.equal(fs.existsSync(path.join(dir, 'agyhub_summaries_proto.pb')), false);
  assert.equal(fs.readFileSync(path.join(dir, 'conversations', 'conv_1.pb'), 'utf8'), 'keep');
});

test('syncProjectsResilient works across symlinked Master projects dir, propagates edits, skips malformed JSON, and resolves collisions', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-proj-sync-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const realShared = path.join(root, 'shared-projects');
  const masterLink = path.join(root, 'master-projects');
  const cloneDir = path.join(root, 'clone-projects');
  fs.mkdirSync(realShared, { recursive: true });
  fs.mkdirSync(cloneDir, { recursive: true });
  fs.symlinkSync(realShared, masterLink, process.platform === 'win32' ? 'junction' : 'dir');

  fs.writeFileSync(path.join(realShared, 'p1.json'), JSON.stringify({ id: 'p1', name: 'Alpha', path: '/work/alpha' }));
  fs.writeFileSync(path.join(realShared, 'broken.json'), '{invalid');
  fs.writeFileSync(path.join(cloneDir, 'p1.json'), JSON.stringify({ id: 'p1', name: 'Alpha', path: '/work/old' }));
  // Make Master's p1 strictly newer by >2s.
  const future = new Date(Date.now() + 5_000);
  fs.utimesSync(path.join(realShared, 'p1.json'), future, future);

  fs.writeFileSync(path.join(cloneDir, 'p2.json'), JSON.stringify({ id: 'p2', name: 'Alpha', path: '/work/clone-alpha' }));

  const warns = [];
  fs.writeFileSync(path.join(cloneDir, 'wrong.json'), JSON.stringify({ id: 'p1' }));
  fs.writeFileSync(path.join(realShared, 'bad.json'), JSON.stringify({ id: 'bad', name: 42 }));
  const res = syncProjectsResilient(masterLink, cloneDir, { log: { warn: m => warns.push(m) } });
  assert.equal(res.ok, true);
  assert.ok(warns.some(w => /broken\.json/.test(w)));

  assert.equal(fs.existsSync(path.join(realShared, 'wrong.json')), false);
  assert.equal(fs.existsSync(path.join(cloneDir, 'bad.json')), false);

  // Newer Master project propagated to clone.
  assert.equal(JSON.parse(fs.readFileSync(path.join(cloneDir, 'p1.json'), 'utf8')).path, '/work/alpha');
  // Clone-only project merged to Master with collision-safe suffix.
  const merged = JSON.parse(fs.readFileSync(path.join(realShared, 'p2.json'), 'utf8'));
  assert.equal(merged.id, 'p2');
  assert.notEqual(merged.name, 'Alpha');
  assert.match(merged.name, /^Alpha \d+$/);
});

test('both sync paths defer clone summary refresh until launch even on project conflict', async t => {
  const { createCloneHistoryBridge } = require('../lab/clone-history-bridge.cjs');
  const masterDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-summary-'));
  t.after(() => fs.rmSync(masterDir, { recursive: true, force: true }));
  let syncing = true;
  const bridge = createCloneHistoryBridge({ masterDir, historySync: {
    commitIdleFromInstance: () => ({ committed: [] }),
    syncVaultToInstance: ({ instanceId }) => ({ updated: syncing && instanceId !== 'master' ? ['changed'] : [], removed: [] }),
    syncProjects() { if (syncing) throw new Error('conflict'); },
  } });
  for (const sync of [() => bridge.syncHistory({ cloneId: 'a' }), () => bridge.onHistorySync('a')]) {
    const dir = bridge.cloneAppDir('a');
    fs.mkdirSync(dir, { recursive: true });
    const cache = path.join(dir, 'conversation_summaries.db');
    fs.writeFileSync(cache, 'open');
    syncing = true;
    await assert.rejects(sync(), /conflict/);
    assert.equal(fs.readFileSync(cache, 'utf8'), 'open');
    syncing = false;
    await bridge.prepareForLaunch('a');
    assert.equal(fs.existsSync(cache), false);
  }
});
