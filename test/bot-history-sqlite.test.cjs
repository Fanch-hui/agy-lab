'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBotHistoryFacade } = require('../lab/bot-history-storage.cjs');
const { createBotEngine } = require('../lab/bot-engine.cjs');
const { createBotTools } = require('../lab/bot-tools.cjs');
const { createWorkspaceGuard } = require('../lab/workspace-guard.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bot-history-sqlite-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeLegacy(dir, value) {
  const file = path.join(dir, 'bot-history.json');
  const raw = JSON.stringify(value);
  fs.writeFileSync(file, raw);
  return { file, sha256: crypto.createHash('sha256').update(raw).digest('hex') };
}

test('new empty data directory uses private SQLite and keeps all sessions and pages', t => {
  const dir = tempDir(t);
  const facade = createBotHistoryFacade({ masterDir: dir });
  t.after(() => facade.close());
  const status = facade.getStorageStatus();
  assert.equal(status.kind, 'sqlite');
  assert.equal(status.migrationRequired, false);
  assert.equal(fs.existsSync(status.dbFile), true);
  assert.equal(fs.existsSync(path.join(dir, 'bot-history.json')), false);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(status.dbFile).mode & 0o777, 0o600);

  const created = [];
  for (let s = 0; s < 21; s++) {
    const session = facade.createSession(`会话 ${s}`);
    created.push(session.id);
    for (let m = 0; m < (s === 0 ? 61 : 6); m++) {
      facade.appendMessage({
        role: m % 2 ? 'assistant' : 'user', text: `消息-${s}-${m}`,
        channel: 'desktop', sessionId: session.id, timestamp: `2026-01-01T00:00:${String(m % 60).padStart(2, '0')}.000Z`,
      });
    }
  }
  assert.equal(facade.listSessions().length, 22);
  assert.equal(facade.hasSession(created[0]), true);
  assert.equal(facade.getDesktopMessages(created[0]).length, 61);
  assert.equal(facade.getDesktopMessages(created[0])[60].text, '消息-0-60');

  const newest = facade.messagesPage(created[0], { limit: 50 });
  assert.equal(newest.messages.length, 50);
  assert.equal(newest.messages[0].seq, 12);
  assert.equal(newest.messages[49].seq, 61);
  assert.equal(newest.hasMore, true);
  const older = facade.messagesPage(created[0], { beforeSeq: newest.nextBeforeSeq, limit: 50 });
  assert.equal(older.messages.length, 11);
  assert.equal(older.messages[0].seq, 1);
  assert.equal(older.messages[10].seq, 11);
  assert.equal(older.hasMore, false);

  const pages = [];
  for (let p = 0; ; p++) {
    const page = facade.listSessionsPage({ page: p, limit: 10 });
    pages.push(...page.sessions.map(s => s.id));
    if (!page.hasMore) break;
  }
  assert.equal(pages.length, 22);
  assert.equal(new Set(pages).size, 22);

  facade.appendMessage({ role: 'user', text: '项目 A 回归失败排查', channel: 'desktop', sessionId: created[0] });
  facade.appendMessage({ role: 'user', text: '远程原文', channel: 'telegram', thread: 'tg:u:c' });
  assert.equal(facade.searchMessages({ query: '回归 失败', sessionId: created[0] })[0].text, undefined);
  assert.match(facade.searchMessages({ query: '回归 失败', sessionId: created[0] })[0].snippet, /回归失败/);
  assert.equal(facade.searchMessages({ query: '回归', projectId: 'p-a' }).length, 0);
  facade.close();

  const reopened = createBotHistoryFacade({ masterDir: dir });
  t.after(() => reopened.close());
  assert.equal(reopened.listSessions().length, 22);
  assert.equal(reopened.getDesktopMessages(created[0]).length, 62);
  assert.equal(reopened.getRemoteThreadMessages('tg:u:c').length, 1);

  reopened.clearSession(created[0]);
  assert.equal(reopened.getDesktopMessages(created[0]).length, 0);
  assert.equal(reopened.hasSession(created[0]), true);
  reopened.deleteSession(created[0]);
  assert.equal(reopened.hasSession(created[0]), false);
  assert.equal(reopened.getActiveSessionId() !== created[0], true);
});

test('existing legacy JSON stays untouched until explicit, verified, reversible migration', t => {
  const dir = tempDir(t);
  const legacy = writeLegacy(dir, {
    version: 2,
    activeSessionId: 's-two',
    sessions: [
      { id: 's-one', title: '旧会话一', createdAt: '2025-12-01T00:00:00.000Z', updatedAt: '2025-12-01T00:01:00.000Z' },
      { id: 's-two', title: '旧会话二', createdAt: '2025-12-02T00:00:00.000Z', updatedAt: '2025-12-02T00:01:00.000Z' },
    ],
    messages: [
      { role: 'user', text: '重复原话', channel: 'desktop', thread: 'desktop', sessionId: 's-two', timestamp: '2025-12-02T00:00:01.000Z' },
      { role: 'assistant', text: '引用', channel: 'desktop', thread: 'desktop', sessionId: 's-two', timestamp: '2025-12-02T00:00:02.000Z', toolTrace: [{ name: 'list_tasks', ok: true, summary: 'ok' }] },
      { role: 'user', text: '重复原话', channel: 'desktop', thread: 'desktop', sessionId: 's-two', timestamp: '2025-12-02T00:00:01.000Z' },
      { role: 'user', text: '远端私有', channel: 'telegram', thread: 'tg:u1:c1', timestamp: '2025-12-02T00:00:03.000Z' },
      { role: 'user', text: '未知会话记录', channel: 'desktop', sessionId: 'missing-session', timestamp: '2025-12-02T00:00:04.000Z' },
    ],
  });

  const legacyFacade = createBotHistoryFacade({ masterDir: dir });
  t.after(() => legacyFacade.close());
  assert.equal(legacyFacade.getStorageStatus().kind, 'legacy');
  assert.equal(legacyFacade.getStorageStatus().migrationRequired, true);
  assert.equal(legacyFacade.listSessions().length, 2);
  assert.equal(legacyFacade.getDesktopMessages('s-two').length, 3);
  assert.equal(fs.readFileSync(legacy.file, 'utf8').length > 0, true);
  assert.equal(fs.existsSync(legacyFacade.getStorageStatus().dbFile), false);
  legacyFacade.close();

  const migrating = createBotHistoryFacade({ masterDir: dir });
  t.after(() => migrating.close());
  const result = migrating.upgradeHistory();
  assert.equal(result.ok, true, result.error);
  assert.equal(migrating.getStorageStatus().kind, 'sqlite');
  assert.equal(migrating.getStorageStatus().migrationRequired, false);
  assert.equal(fs.existsSync(legacy.file), false);
  const backup = migrating.getStorageStatus().backupPath;
  assert.equal(fs.existsSync(backup), true);
  assert.equal(fs.statSync(backup).mode & 0o777, 0o400);
  const messages = migrating.getDesktopMessages('s-two');
  assert.deepEqual(messages.map(m => m.text), ['重复原话', '引用', '重复原话']);
  assert.equal(messages[0].messageId !== messages[2].messageId, true);
  assert.equal(messages[1].toolTrace[0].name, 'list_tasks');
  assert.equal(migrating.getActiveSessionId(), 's-two');
  assert.equal(migrating.getRemoteThreadMessages('tg:u1:c1')[0].text, '远端私有');
  assert.equal(migrating.listSessions()[0].id, 's-two');
  const db = migrating.getCurrentStore().getDatabase();
  assert.equal(Number(db.prepare('SELECT COUNT(*) AS n FROM quarantine').get().n), 1);

  migrating.close();
  const reopened = createBotHistoryFacade({ masterDir: dir });
  t.after(() => reopened.close());
  assert.equal(reopened.getStorageStatus().kind, 'sqlite');
  assert.equal(reopened.getDesktopMessages('s-two').length, 3);
  const exported = reopened.exportLegacyCompatible();
  assert.equal(exported.ok, true);
  assert.equal(exported.counts.messages >= 4, true);
  assert.equal(exported.omitted.includesMemories, false);
  assert.equal(JSON.parse(fs.readFileSync(exported.file, 'utf8')).messages.length >= 4, true);

  reopened.clearSession('s-one');
  assert.equal(fs.existsSync(backup), false, 'clear removes migration backup that could restore deleted content');
  reopened.close();
  const third = createBotHistoryFacade({ masterDir: dir });
  t.after(() => third.close());
  assert.equal(third.getDesktopMessages('s-two').length, 3);
});

test('legacy v1 without sessions migrates into default session and failed imports preserve source', t => {
  const dir = tempDir(t);
  const legacy = writeLegacy(dir, {
    messages: [
      { role: 'user', text: '只有消息的 v1', timestamp: '2025-01-01T00:00:00.000Z' },
      { role: 'assistant', text: '旧回答', timestamp: '2025-01-01T00:00:01.000Z' },
    ],
  });
  const facade = createBotHistoryFacade({ masterDir: dir, upgrade: true });
  t.after(() => facade.close());
  assert.equal(facade.getStorageStatus().kind, 'sqlite');
  const state = facade.getDesktopMessages('default');
  assert.deepEqual(state.map(m => m.text), ['只有消息的 v1', '旧回答']);
  assert.equal(fs.existsSync(legacy.file), false);

  const badDir = tempDir(t);
  const badFile = path.join(badDir, 'bot-history.json');
  fs.writeFileSync(badFile, '{not-json');
  const bad = createBotHistoryFacade({ masterDir: badDir });
  t.after(() => bad.close());
  assert.equal(bad.getStorageStatus().kind, 'unavailable');
  assert.match(bad.getStorageStatus().migrationError, /无法安全读取/);
  assert.equal(fs.readFileSync(badFile, 'utf8'), '{not-json');
  assert.throws(() => bad.appendMessage({ role: 'user', text: '不应覆盖' }), /无法安全读取/);
});

test('engine starts with SQLite for empty profile and exposes explicit migration status for legacy', t => {
  const emptyDir = tempDir(t);
  const tools = createBotTools({
    masterDir: emptyDir, cloneManager: null, googleQuota: null, chatgptQuota: null,
    conversationClient: null, workspaceGuard: createWorkspaceGuard(), enabled: () => false,
  });
  const engine = createBotEngine({ masterDir: emptyDir, botTools: tools });
  t.after(() => engine.close());
  assert.equal(engine.getState().storage.kind, 'sqlite');
  assert.equal(fs.existsSync(path.join(emptyDir, 'bot-history.sqlite3')), true);
  engine.close();

  const oldDir = tempDir(t);
  writeLegacy(oldDir, { messages: [{ role: 'user', text: '旧版仍在', channel: 'desktop', timestamp: '2025-01-01T00:00:00.000Z' }] });
  const oldEngine = createBotEngine({
    masterDir: oldDir,
    botTools: createBotTools({
      masterDir: oldDir, cloneManager: null, googleQuota: null, chatgptQuota: null,
      conversationClient: null, workspaceGuard: createWorkspaceGuard(), enabled: () => false,
    }),
  });
  t.after(() => oldEngine.close());
  assert.equal(oldEngine.getState().storage.kind, 'legacy');
  assert.equal(oldEngine.getState().storage.migrationRequired, true);
  assert.equal(oldEngine.getState().messages[0].text, '旧版仍在');
});

test('explicit migration backup cleanup removes only the registered regular file and preserves exports', t => {
  const dir = tempDir(t);
  writeLegacy(dir, { messages: [{ role: 'user', text: '旧消息', channel: 'desktop', timestamp: '2025-01-01T00:00:00.000Z' }] });
  const facade = createBotHistoryFacade({ masterDir: dir });
  t.after(() => facade.close());
  const migrated = facade.upgradeHistory();
  assert.equal(migrated.ok, true, migrated.error);
  const backup = facade.getStorageStatus().backupPath;
  assert.equal(fs.existsSync(backup), true);
  const samePrefixUnregistered = path.join(dir, 'bot-history.pre-sqlite-2026-01-01T00-00-00-000Z-aaaaaa.json');
  const userExport = path.join(dir, 'bot-history-compat-keep.json');
  fs.writeFileSync(samePrefixUnregistered, 'keep-unregistered');
  fs.writeFileSync(userExport, 'keep-export');

  const cleared = facade.clearMigrationBackup();
  assert.equal(cleared.ok, true, cleared.error);
  assert.equal(cleared.removed, 1);
  assert.equal(cleared.missing, 0);
  assert.equal(fs.existsSync(backup), false);
  assert.equal(fs.existsSync(samePrefixUnregistered), true, 'unregistered same-prefix file is preserved');
  assert.equal(fs.existsSync(userExport), true, 'user export is preserved');
  assert.equal(facade.getStorageStatus().backupPath, '');
  assert.equal(facade.getStorageStatus().backupWarning, '');
  assert.equal(facade.getCurrentStore().getMeta('migrationBackupPath'), '');
  facade.close();

  const reopened = createBotHistoryFacade({ masterDir: dir });
  t.after(() => reopened.close());
  assert.equal(reopened.getStorageStatus().backupPath, '');
  assert.equal(reopened.getDesktopMessages(reopened.getActiveSessionId())[0].text, '旧消息');
});

test('backup cleanup rejects unsafe paths and mismatched registrations without deleting anything', t => {
  const validName = 'bot-history.pre-sqlite-2026-02-02T00-00-00-000Z-abcdef.json';
  const setup = () => {
    const dir = tempDir(t);
    writeLegacy(dir, { messages: [{ role: 'user', text: '保留', channel: 'desktop', timestamp: '2025-01-01T00:00:00.000Z' }] });
    const seed = createBotHistoryFacade({ masterDir: dir });
    assert.equal(seed.upgradeHistory().ok, true);
    return { dir, seed, backup: seed.getStorageStatus().backupPath };
  };
  const cases = [
    ['relative', ({ validName }) => ({ candidate: validName })],
    ['nested', ({ dir, validName }) => {
      const nestedDir = path.join(dir, 'nested');
      fs.mkdirSync(nestedDir);
      const candidate = path.join(nestedDir, validName);
      fs.writeFileSync(candidate, 'nested');
      return { candidate, preserved: candidate };
    }],
    ['traversal', ({ dir, validName }) => {
      const outsideDir = tempDir(t);
      const candidate = path.join(outsideDir, validName);
      fs.writeFileSync(candidate, 'outside');
      return { candidate: path.join(dir, '..', path.basename(outsideDir), validName), preserved: candidate, secret: outsideDir };
    }],
    ['raw-traversal', ({ dir, validName }) => {
      const nestedDir = path.join(dir, 'nested-raw');
      fs.mkdirSync(nestedDir);
      const sibling = path.join(dir, validName);
      fs.writeFileSync(sibling, 'sibling');
      const candidate = `${dir}${path.sep}${path.basename(nestedDir)}${path.sep}..${path.sep}${validName}`;
      return { candidate, preserved: sibling };
    }],
    ['symlink', ({ dir, validName }) => {
      const target = path.join(dir, 'real-target.json');
      fs.writeFileSync(target, 'target');
      const candidate = path.join(dir, validName);
      fs.symlinkSync(target, candidate);
      return { candidate, preserved: target, symlink: candidate };
    }],
    ['directory', ({ dir, validName }) => {
      const candidate = path.join(dir, validName);
      fs.mkdirSync(candidate);
      return { candidate, dirAsBackup: candidate };
    }],
    ['wrong-name', ({ dir }) => {
      const candidate = path.join(dir, 'bot-history.pre-sqlite-wrong.json');
      fs.writeFileSync(candidate, 'wrong');
      return { candidate, preserved: candidate };
    }],
  ];
  for (const [label, make] of cases) {
    const env = { ...setup(), validName };
    const info = make(env);
    env.seed.getCurrentStore().setMeta('migrationBackupPath', info.candidate);
    env.seed.close();
    const reopened = createBotHistoryFacade({ masterDir: env.dir });
    t.after(() => reopened.close());
    assert.equal(reopened.getStorageStatus().backupPath, info.candidate);
    const result = reopened.clearMigrationBackup();
    assert.equal(result.ok, false, `${label} must be rejected`);
    assert.ok(result.error && result.error.length > 0);
    assert.equal(fs.existsSync(env.backup), true, `${label} must not delete registered backup`);
    if (info.preserved) assert.equal(fs.existsSync(info.preserved), true, `${label} must preserve target`);
    if (info.symlink) assert.equal(fs.lstatSync(info.symlink).isSymbolicLink(), true);
    if (info.dirAsBackup) assert.equal(fs.lstatSync(info.dirAsBackup).isDirectory(), true);
    if (info.secret) assert.equal(result.error.includes(info.secret), false, 'error must not expose arbitrary paths');
    assert.ok(reopened.getStorageStatus().backupWarning.length > 0);
    reopened.close();
  }

  const env = setup();
  const other = path.join(env.dir, 'bot-history.pre-sqlite-2026-05-05T00-00-00-000Z-abcdef.json');
  fs.writeFileSync(other, 'other');
  env.seed.getCurrentStore().setMeta('migrationBackupPath', other);
  const mismatch = env.seed.clearMigrationBackup();
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error, /不一致/);
  assert.equal(mismatch.error.includes(env.backup), false);
  assert.equal(mismatch.error.includes(other), false);
  assert.equal(fs.existsSync(env.backup), true);
  assert.equal(fs.existsSync(other), true);
  env.seed.close();
});

test('backup cleanup reports meta/unlink failures with retained warning and clears missing registered backups', t => {
  const dir = tempDir(t);
  writeLegacy(dir, { messages: [{ role: 'user', text: '内容', channel: 'desktop', timestamp: '2025-01-01T00:00:00.000Z' }] });
  const facade = createBotHistoryFacade({ masterDir: dir });
  t.after(() => facade.close());
  assert.equal(facade.upgradeHistory().ok, true);
  const backup = facade.getStorageStatus().backupPath;
  const store = facade.getCurrentStore();

  const originalGetMeta = store.getMeta;
  store.getMeta = key => {
    if (key === 'migrationBackupPath') throw new Error('meta read failed');
    return originalGetMeta.call(store, key);
  };
  const readFailure = facade.clearMigrationBackup();
  assert.equal(readFailure.ok, false);
  assert.match(readFailure.error, /无法读取迁移备份登记信息/);
  assert.equal(fs.existsSync(backup), true);
  assert.equal(facade.getStorageStatus().backupPath, backup);
  assert.ok(facade.getStorageStatus().backupWarning.length > 0);
  store.getMeta = originalGetMeta;

  const originalUnlink = fs.unlinkSync;
  fs.unlinkSync = target => {
    if (target === backup) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return originalUnlink(target);
  };
  let unlinkFailure;
  try {
    unlinkFailure = facade.clearMigrationBackup();
  } finally {
    fs.unlinkSync = originalUnlink;
  }
  assert.equal(unlinkFailure.ok, false);
  assert.match(unlinkFailure.error, /无法删除迁移备份/);
  assert.equal(unlinkFailure.error.includes(dir), false);
  assert.equal(fs.existsSync(backup), true);
  assert.equal(facade.getStorageStatus().backupPath, backup);
  assert.equal(store.getMeta('migrationBackupPath'), backup, 'failed unlink rolls back registry clear');

  const originalSetMeta = store.setMeta;
  store.setMeta = (key, value) => {
    if (key === 'migrationBackupPath') throw new Error('meta write failed');
    return originalSetMeta.call(store, key, value);
  };
  const writeFailure = facade.clearMigrationBackup();
  assert.equal(writeFailure.ok, false);
  assert.match(writeFailure.error, /无法更新迁移备份登记信息/);
  assert.equal(fs.existsSync(backup), true, 'registry failure happens before deleting the backup');
  assert.equal(facade.getStorageStatus().backupPath, backup, 'state stays registered for retry');
  assert.equal(store.getMeta('migrationBackupPath'), backup);
  assert.ok(facade.getStorageStatus().backupWarning.length > 0);
  store.setMeta = originalSetMeta;
  const retry = facade.clearMigrationBackup();
  assert.equal(retry.ok, true, retry.error);
  assert.equal(retry.removed, 1);
  assert.equal(retry.missing, 0);
  assert.equal(facade.getStorageStatus().backupPath, '');
  assert.equal(facade.getStorageStatus().backupWarning, '');
  assert.equal(store.getMeta('migrationBackupPath'), '');

  const missingDir = tempDir(t);
  writeLegacy(missingDir, { messages: [{ role: 'user', text: '缺备份', channel: 'desktop', timestamp: '2025-01-01T00:00:00.000Z' }] });
  const missingFacade = createBotHistoryFacade({ masterDir: missingDir });
  t.after(() => missingFacade.close());
  assert.equal(missingFacade.upgradeHistory().ok, true);
  const missingPath = missingFacade.getStorageStatus().backupPath;
  fs.unlinkSync(missingPath);
  const missing = missingFacade.clearMigrationBackup();
  assert.equal(missing.ok, true, missing.error);
  assert.equal(missing.removed, 0);
  assert.equal(missing.missing, 1);
  assert.equal(missingFacade.getStorageStatus().backupPath, '');
  missingFacade.close();
  const afterRestart = createBotHistoryFacade({ masterDir: missingDir });
  t.after(() => afterRestart.close());
  assert.equal(afterRestart.getStorageStatus().backupPath, '');
});

test('SQLite database plus WAL size warning is advisory and never blocks history operations', t => {
  const dir = tempDir(t);
  const facade = createBotHistoryFacade({ masterDir: dir });
  t.after(() => facade.close());
  const status = facade.getStorageStatus();
  const MiB = 1024 * 1024;
  const originalStat = fs.statSync;
  const mockSizes = (dbSize, walSize) => {
    fs.statSync = file => {
      if (file === status.dbFile) return { isFile: () => true, size: dbSize };
      if (file === `${status.dbFile}-wal`) return { isFile: () => true, size: walSize };
      return originalStat(file);
    };
  };
  try {
    mockSizes(200 * MiB, 60 * MiB);
    const large = facade.getStorageStatus();
    assert.equal(large.databaseBytes, 260 * MiB);
    assert.equal(large.walBytes, 60 * MiB);
    assert.equal(large.databaseWarnThreshold, 256 * MiB);
    assert.equal(large.sizeWarning.code, 'BOT_STORAGE_LARGE');
    assert.equal(large.sizeWarning.thresholdBytes, 256 * MiB);
    assert.equal(large.sizeWarning.bytes, 260 * MiB);
    const sid = facade.getActiveSessionId();
    facade.appendMessage({ role: 'user', text: '大库仍可用', channel: 'desktop', sessionId: sid });
    assert.equal(facade.getDesktopMessages(sid).at(-1).text, '大库仍可用');
    mockSizes(100 * MiB, 10 * MiB);
    assert.equal(facade.getStorageStatus().sizeWarning, null);
  } finally {
    fs.statSync = originalStat;
  }
});
