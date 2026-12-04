'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createDesktopAction, registerDesktop } = require('../lab/linux-desktop.cjs');

const shortcuts = [
  ['Connections', '账号与模型连接…', '--agy-lab-open-connections'],
  ['CloudInventory', '显示云端请求清单', '--agy-lab-show-cloud-inventory'],
  ['ExportErrors', '导出错误信息…', '--agy-lab-export-errors'],
  ['CheckForUpdates', '检查更新…', '--agy-lab-check-for-updates'],
];

test('upgrades the Lab launcher with all shortcuts and preserves the original application handler', async t => {
  const dataHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-desktop-'));
  t.after(() => fs.rm(dataHome, { recursive: true, force: true }));
  const apps = path.join(dataHome, 'applications');
  await fs.mkdir(apps);
  const original = path.join(apps, 'antigravity.desktop');
  await fs.writeFile(original, 'original launcher');
  const lab = path.join(apps, 'com.local.agy-lab.desktop');
  await fs.writeFile(lab, '[Desktop Entry]\nType=Application\nName=Antigravity Lab\nActions=Connections;\n');
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return { stdout: calls.length === 3 ? 'com.local.agy-lab.desktop\n' : '' };
  };
  const executable = path.join(dataHome, 'Antigravity Lab', 'Antigravity Lab');
  await registerDesktop({ dataHome, executable, run });
  await registerDesktop({ dataHome, executable, run });
  const desktop = await fs.readFile(lab, 'utf8');
  assert.ok(desktop.includes(`Exec="${executable}" %u\n`));
  assert.match(desktop, /^MimeType=x-scheme-handler\/agy-lab;$/m);
  assert.match(desktop, /^Actions=Connections;CloudInventory;ExportErrors;CheckForUpdates;$/m);
  for (const [id, label, flag] of shortcuts) {
    assert.ok(desktop.includes(`[Desktop Action ${id}]\nName=${label}\nExec="${executable}" ${flag}\n`));
  }
  assert.equal(await fs.readFile(original, 'utf8'), 'original launcher');
  assert.deepEqual(calls, [
    ['xdg-mime', 'query', 'default', 'x-scheme-handler/agy-lab'],
    ['xdg-mime', 'default', 'com.local.agy-lab.desktop', 'x-scheme-handler/agy-lab'],
    ['xdg-mime', 'query', 'default', 'x-scheme-handler/agy-lab'],
  ]);
});

test('each launcher shortcut opens its matching action on cold and warm launches', () => {
  for (const [id, , flag] of shortcuts) {
    const opened = [];
    const handlers = Object.fromEntries(shortcuts.map(([key]) => [key, () => opened.push(key)]));
    const dispatcher = createDesktopAction(handlers, ['app', flag]);
    assert.deepEqual(opened, []);
    dispatcher.ready();
    dispatcher.ready();
    assert.deepEqual(opened, [id]);
    assert.equal(dispatcher.handle(['app', flag]), true);
    assert.deepEqual(opened, [id, id]);
  }
});

test('keeps different early requests in order and leaves normal launches and login URLs to the host', () => {
  const opened = [];
  const handlers = Object.fromEntries(shortcuts.map(([id]) => [id, () => opened.push(id)]));
  const dispatcher = createDesktopAction(handlers, ['app']);
  assert.equal(dispatcher.handle(['app']), false);
  assert.equal(dispatcher.handle(['app', 'agy-lab://oauth-success']), false);
  assert.equal(dispatcher.handle(['app', '--agy-lab-export-errors']), true);
  assert.equal(dispatcher.handle(['app', '--agy-lab-show-cloud-inventory']), true);
  assert.equal(dispatcher.handle(['app', '--agy-lab-export-errors']), true);
  assert.deepEqual(opened, []);
  dispatcher.ready();
  assert.deepEqual(opened, ['ExportErrors', 'CloudInventory']);
});
