'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createDesktopAction, registerDesktop } = require('../lab/linux-desktop.cjs');

test('registers only the Lab desktop entry and MIME handler', async t => {
  const dataHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-desktop-'));
  t.after(() => fs.rm(dataHome, { recursive: true, force: true }));
  const apps = path.join(dataHome, 'applications');
  await fs.mkdir(apps);
  const original = path.join(apps, 'antigravity.desktop');
  await fs.writeFile(original, 'original launcher');
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args]);
    return { stdout: calls.length === 3 ? 'com.local.agy-lab.desktop\n' : '' };
  };
  const executable = path.join(dataHome, 'Antigravity Lab', 'Antigravity Lab');
  await registerDesktop({ dataHome, executable, run });
  await registerDesktop({ dataHome, executable, run });
  const desktop = await fs.readFile(path.join(apps, 'com.local.agy-lab.desktop'), 'utf8');
  assert.ok(desktop.includes(`Exec="${executable}" %u\n`));
  assert.match(desktop, /^MimeType=x-scheme-handler\/agy-lab;$/m);
  assert.match(desktop, /^Actions=Connections;$/m);
  assert.ok(desktop.includes(`[Desktop Action Connections]\nName=账号与模型连接…\nExec="${executable}" --agy-lab-open-connections\n`));
  assert.equal(await fs.readFile(original, 'utf8'), 'original launcher');
  assert.deepEqual(calls, [
    ['xdg-mime', 'query', 'default', 'x-scheme-handler/agy-lab'],
    ['xdg-mime', 'default', 'com.local.agy-lab.desktop', 'x-scheme-handler/agy-lab'],
    ['xdg-mime', 'query', 'default', 'x-scheme-handler/agy-lab'],
  ]);
});

test('opens Connections on cold launch, an early second instance, or a ready second instance', () => {
  const flag = '--agy-lab-open-connections';
  let opened = 0;
  const open = () => { opened++; };
  const cold = createDesktopAction(open, ['app', flag]);
  assert.equal(opened, 0);
  cold.ready();
  cold.ready();
  assert.equal(opened, 1);

  const warm = createDesktopAction(open, ['app']);
  assert.equal(warm.handle(['app', 'agy-lab://oauth-success']), false);
  assert.equal(warm.handle(['app', flag]), true);
  assert.equal(opened, 1);
  warm.ready();
  assert.equal(opened, 2);
  assert.equal(warm.handle(['app', flag]), true);
  assert.equal(opened, 3);
});
