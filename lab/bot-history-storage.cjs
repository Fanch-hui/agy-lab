'use strict';

// Selects exactly one Bot history store. No dual writes and no automatic migration of existing JSON.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  HISTORY_FILE, MAX_SESSIONS, MAX_MESSAGES_PER_SESSION, MAX_REMOTE_MESSAGES,
  createBotHistoryStore, writeJsonAtomic, stableLegacyMessageId,
} = require('./bot-history.cjs');
const { createBotHistorySqlite, historyDatabasePath, sqliteAvailable, transact } = require('./bot-history-sqlite.cjs');
const { activateMigration, readLegacyStrict } = require('./bot-history-migration.cjs');

const BACKUP_PREFIX = 'bot-history.pre-sqlite-';
const BACKUP_NAME_RE = /^bot-history\.pre-sqlite-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{6}\.json$/;
const STORAGE_WARN_BYTES = 256 * 1024 * 1024;
const LIMITS = {
  maxSessions: MAX_SESSIONS,
  maxMessagesPerSession: MAX_MESSAGES_PER_SESSION,
  maxRemoteMessages: MAX_REMOTE_MESSAGES,
};

function degradedStore(error) {
  const fail = () => { throw error || new Error('本地记忆库暂不可用。'); };
  return {
    kind: 'unavailable',
    getActiveSessionId: () => '',
    hasSession: () => false,
    listSessions: () => [],
    listSessionsPage: () => ({ sessions: [], hasMore: false }),
    sessionMetadata: () => [],
    getDesktopMessages: () => [],
    getRemoteThreadMessages: () => [],
    messagesPage: () => ({ sessionId: '', messages: [], nextBeforeSeq: null, hasMore: false, total: 0 }),
    searchMessages: () => [],
    searchMessagesPage: () => ({ results: [], nextCursor: null, hasMore: false }),
    getMessage: () => null,
    appendMessage: fail, createSession: fail, switchSession: fail, deleteSession: fail, clearSession: fail,
    close: () => {},
  };
}

function createBotHistoryFacade({ masterDir, upgrade = false } = {}) {
  if (!masterDir) throw new Error('缺少 Bot 数据目录。');
  const historyFile = path.join(masterDir, HISTORY_FILE);
  const dbFile = historyDatabasePath(historyFile);
  let current = null;
  let closed = false;
  let state = {
    schemaVersion: 1,
    kind: 'legacy',
    dbFile,
    migrationRequired: false,
    migrationCompleted: false,
    migrationError: '',
    message: '',
    backupPath: '',
    backupWarning: '',
  };

  function fileBytes(file) {
    try {
      const stat = fs.statSync(file);
      return stat.isFile() ? stat.size : 0;
    } catch { return 0; }
  }

  function storageMetrics() {
    const dbBytes = fileBytes(dbFile);
    const walBytes = fileBytes(`${dbFile}-wal`);
    const databaseBytes = dbBytes + walBytes;
    return {
      databaseBytes, walBytes, databaseWarnThreshold: STORAGE_WARN_BYTES,
      sizeWarning: databaseBytes >= STORAGE_WARN_BYTES ? {
        code: 'BOT_STORAGE_LARGE', bytes: databaseBytes, thresholdBytes: STORAGE_WARN_BYTES,
      } : null,
    };
  }

  function storageStatus() {
    return {
      ...state, limits: { ...LIMITS }, sqliteAvailable: sqliteAvailable(), ...storageMetrics(),
    };
  }

  function backupName() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    return path.join(masterDir, `${BACKUP_PREFIX}${stamp}-${crypto.randomUUID().slice(0, 6)}.json`);
  }

  function inspectBackupPath(raw) {
    if (typeof raw !== 'string' || !raw) return { status: 'none' };
    const baseDir = path.resolve(masterDir);
    const baseName = path.basename(raw);
    const expected = path.join(baseDir, baseName);
    if (!path.isAbsolute(raw) || raw !== expected) {
      return { status: 'invalid', reason: '迁移备份路径无效或不在 Bot 数据目录内。' };
    }
    if (!BACKUP_NAME_RE.test(baseName)) {
      return { status: 'invalid', reason: '迁移备份文件名不符合升级备份格式。' };
    }
    let stat;
    try { stat = fs.lstatSync(expected); }
    catch (error) {
      if (error?.code === 'ENOENT') return { status: 'missing', path: expected };
      return { status: 'error', path: expected, reason: '无法读取迁移备份文件。' };
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { status: 'invalid', path: expected, reason: '迁移备份必须是普通文件，不能是链接或目录。' };
    }
    return { status: 'file', path: expected };
  }

  function purgeMigrationBackups() {
    if (state.kind !== 'sqlite' || current?.kind !== 'sqlite') {
      return { ok: true, skipped: true, removed: 0, missing: 0 };
    }
    const fail = (reason, extra = {}) => {
      state = { ...state, backupWarning: reason };
      return { ok: false, error: reason, removed: 0, missing: 0, ...extra };
    };
    if (typeof current.getMeta !== 'function' || typeof current.setMeta !== 'function'
        || typeof current.getDatabase !== 'function') {
      return fail('无法读取迁移备份登记信息。');
    }
    let metaPath = '';
    let database = null;
    try {
      metaPath = current.getMeta('migrationBackupPath') || '';
      database = current.getDatabase();
    } catch {
      return fail('无法读取迁移备份登记信息。');
    }
    if (!database) return fail('无法读取迁移备份登记信息。');
    if (typeof metaPath !== 'string') metaPath = '';
    const statePath = typeof state.backupPath === 'string' ? state.backupPath : '';
    if (metaPath && statePath && metaPath !== statePath) {
      return fail('迁移备份登记不一致，未自动删除任何文件。');
    }
    const candidate = metaPath || statePath;
    if (!candidate) {
      if (state.backupWarning) state = { ...state, backupWarning: '' };
      return { ok: true, removed: 0, missing: 0 };
    }
    const check = inspectBackupPath(candidate);
    if (check.status === 'invalid' || check.status === 'error') {
      return fail(check.reason || '无法验证迁移备份。');
    }
    if (check.status === 'none') return { ok: true, removed: 0, missing: 0 };
    let removed = 0;
    let missing = 0;
    let stage = 'meta';
    try {
      transact(database, () => {
        stage = 'meta';
        current.setMeta('migrationBackupPath', '');
        stage = 'unlink';
        if (check.status === 'missing') {
          missing = 1;
          return;
        }
        try {
          fs.unlinkSync(check.path);
          removed = 1;
        } catch (error) {
          if (error?.code === 'ENOENT') missing = 1;
          else throw error;
        }
      });
    } catch {
      const reason = stage === 'unlink'
        ? '无法删除迁移备份，请检查文件权限。'
        : '无法更新迁移备份登记信息。';
      return fail(reason, { removed, missing });
    }
    state = { ...state, backupPath: '', backupWarning: '' };
    return { ok: true, removed, missing };
  }

  function clearMigrationBackup() {
    if (closed) throw new Error('本地历史库已关闭。');
    const result = purgeMigrationBackups();
    return { ...result, storage: storageStatus() };
  }

  function openSqlite({ fromMigration = false, backupPath = '' } = {}) {
    const store = createBotHistorySqlite({ file: dbFile });
    try {
      if (store.getMeta('storageMode') !== 'sqlite') store.setMeta('storageMode', 'sqlite');
      if (backupPath) store.setMeta('migrationBackupPath', backupPath);
      if (fromMigration) store.setMeta('migrationCompletedAt', new Date().toISOString());
      current = store;
      state = {
        ...state,
        kind: 'sqlite', migrationRequired: false, migrationCompleted: fromMigration || Boolean(store.getMeta('migrationCompletedAt')),
        migrationError: '', message: '',
        backupPath: backupPath || store.getMeta('migrationBackupPath') || '',
      };
      return store;
    } catch (error) {
      try { store.close(); } catch { /* ignore */ }
      throw error;
    }
  }

  function recoverLeftoverLegacy(sourceHash) {
    if (!sourceHash || !fs.existsSync(historyFile)) return '';
    try {
      const legacy = readLegacyStrict(historyFile);
      if (legacy?.sha256 !== sourceHash) return '';
      const backup = backupName();
      fs.renameSync(historyFile, backup);
      try { fs.chmodSync(backup, 0o400); } catch { /* ignore */ }
      return backup;
    } catch { return ''; }
  }

  function useDegraded(error) {
    current = degradedStore(error);
    state = { ...state, kind: 'unavailable', migrationError: String(error?.message || error || ''), message: '本地记忆库暂不可用，未自动覆盖已有数据。' };
  }

  function migrateFromLegacy() {
    if (closed) throw new Error('本地历史库已关闭。');
    if (state.kind === 'sqlite') return { ok: true, ...storageStatus() };
    if (!sqliteAvailable()) return { ok: false, error: '当前运行环境缺少内置 SQLite，无法迁移。', ...storageStatus() };
    if (!fs.existsSync(historyFile)) {
      try {
        openSqlite();
        return { ok: true, ...storageStatus() };
      } catch (error) {
        state = { ...state, migrationError: error.message, message: '新建本地记忆库失败。' };
        return { ok: false, error: error.message, ...storageStatus() };
      }
    }
    try {
      const result = activateMigration({ sourceFile: historyFile, dbFile, makeBackupPath: backupName });
      const store = openSqlite({ fromMigration: true, backupPath: result.backupFile });
      store.setMeta('migrationCounts', JSON.stringify(result));
      return { ok: true, ...storageStatus(), migration: result };
    } catch (error) {
      state = { ...state, migrationError: error.message, message: '旧历史迁移未完成，原文件仍保留。' };
      return { ok: false, error: error.message, ...storageStatus() };
    }
  }

  const hasDb = fs.existsSync(dbFile);
  const hasLegacy = fs.existsSync(historyFile);
  if (hasDb) {
    try {
      const store = openSqlite();
      const sourceHash = store.getMeta('migrationSourceHash');
      const moved = recoverLeftoverLegacy(sourceHash);
      if (moved) {
        store.setMeta('migrationBackupPath', moved);
        state.backupPath = moved;
      }
      if (state.backupPath) store.setMeta('migrationBackupPath', state.backupPath);
    } catch (error) {
      useDegraded(error);
    }
  } else if (hasLegacy) {
    try {
      const legacy = readLegacyStrict(historyFile);
      if (!legacy) throw new Error('旧历史文件为空。');
      if (upgrade) {
        const result = migrateFromLegacy();
        if (!result.ok && !current) {
          current = createBotHistoryStore(historyFile);
          state.kind = 'legacy';
          state.migrationRequired = true;
        }
      } else {
        current = createBotHistoryStore(historyFile);
        state = {
          ...state, kind: 'legacy', migrationRequired: true, migrationCompleted: false,
          message: '检测到旧版本聊天记录；升级本地记忆库前请先备份，当前继续使用旧格式。',
        };
      }
    } catch (error) {
      useDegraded(error);
    }
  } else {
    try {
      openSqlite();
    } catch (error) {
      useDegraded(error);
    }
  }

  function invoke(method, args, { sensitive = false } = {}) {
    if (closed) throw new Error('本地历史库已关闭。');
    const result = current[method](...args);
    if (sensitive) purgeMigrationBackups();
    return result;
  }

  function exportLegacyCompatible() {
    if (state.kind !== 'sqlite' || typeof current.exportSnapshot !== 'function') {
      throw new Error('当前不是可导出的 SQLite 历史库。');
    }
    const snapshot = current.exportSnapshot();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(masterDir, `bot-history-compat-${stamp}-${crypto.randomUUID().slice(0, 6)}.json`);
    const payload = {
      version: 2,
      activeSessionId: snapshot.activeSessionId,
      sessions: snapshot.sessions.map(({ id, title, createdAt, updatedAt }) => ({ id, title, createdAt, updatedAt })),
      messages: snapshot.messages,
    };
    writeJsonAtomic(file, payload);
    const omitted = {
      sessions: Math.max(0, snapshot.sessions.length - MAX_SESSIONS),
      desktopMessages: snapshot.messages.filter(m => m.channel === 'desktop').length > 0
        ? Math.max(0, snapshot.messages.filter(m => m.channel === 'desktop').length - snapshot.sessions.length * MAX_MESSAGES_PER_SESSION) : 0,
      remoteMessages: Math.max(0, snapshot.messages.filter(m => m.channel !== 'desktop').length - MAX_REMOTE_MESSAGES),
      includesMemories: false,
    };
    return { ok: true, file, counts: { sessions: snapshot.sessions.length, messages: snapshot.messages.length }, limits: LIMITS, omitted };
  }

  function legacySessionInfo(id) {
    const found = current?.listSessions?.().find(item => item.id === id);
    if (!found) return null;
    return {
      ...found, mode: found.mode || 'normal', projectId: found.projectId || null, projectName: found.projectName || null,
      generation: Number(found.generation || 0), revision: Number(found.revision || 1),
    };
  }

  function legacyMessagesPage(sessionId, { beforeSeq = null, limit = 50 } = {}) {
    const id = sessionId || current.getActiveSessionId();
    if (!current.hasSession(id)) throw new Error('未找到该对话。');
    const all = current.getDesktopMessages(id).map((message, index) => ({
      ...message,
      seq: Number.isFinite(Number(message.seq)) ? Number(message.seq) : index + 1,
      messageId: stableLegacyMessageId(id, message, index),
    })).reverse();
    const bounded = Math.max(1, Math.min(50, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 50));
    const boundary = beforeSeq === null || beforeSeq === undefined ? Infinity : Math.max(1, Math.floor(Number(beforeSeq)));
    const filtered = all.filter(message => message.seq < boundary);
    const picked = filtered.slice(0, bounded).reverse();
    const hasMore = filtered.length > bounded;
    return {
      sessionId: id, messages: picked, nextBeforeSeq: hasMore ? (picked[0]?.seq ?? null) : null,
      hasMore, total: all.length,
    };
  }

  function legacySearchPage({ query, sessionId = null, limit = 8, cursor = null } = {}) {
    const terms = String(query || '').toLowerCase().trim().split(/\s+/).filter(Boolean).slice(0, 8);
    if (!terms.length || !sessionId || !current.hasSession(sessionId)) return { results: [], nextCursor: null, hasMore: false };
    const size = Math.max(1, Math.min(30, Math.floor(Number(limit) || 8)));
    let offset = 0;
    if (cursor) {
      try {
        const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
        offset = Math.max(0, Math.floor(Number(parsed?.offset) || 0));
      } catch { offset = 0; }
    }
    const session = legacySessionInfo(sessionId);
    const matches = current.getDesktopMessages(sessionId).map((message, index) => ({ message, index }))
      .filter(({ message }) => (message.role === 'user' || message.role === 'assistant')
        && !message.replayBlocked && (!message.status || message.status === 'complete')
        && terms.every(term => String(message.text || '').toLowerCase().includes(term)))
      .reverse();
    const pageRows = matches.slice(offset, offset + size + 1);
    const hasMore = pageRows.length > size;
    const results = pageRows.slice(0, size).map(({ message, index }) => ({
      messageId: stableLegacyMessageId(sessionId, message, index), sessionId, seq: Number.isFinite(Number(message.seq)) ? Number(message.seq) : index + 1,
      role: message.role, snippet: String(message.text || '').replace(/\s+/g, ' ').slice(0, 170), createdAt: message.timestamp || '',
      replayBlocked: false, projectId: session?.projectId || null, projectName: session?.projectName || null,
      sessionTitle: session?.title || '', temporary: false,
    }));
    return {
      results,
      nextCursor: hasMore ? Buffer.from(JSON.stringify({ offset: offset + size }), 'utf8').toString('base64url') : null,
      hasMore,
    };
  }

  function legacySearch(opts = {}) {
    return legacySearchPage(opts).results;
  }

  const facade = {
    getActiveSessionId: () => invoke('getActiveSessionId', []),
    hasSession: id => invoke('hasSession', [id]),
    listSessions: () => invoke('listSessions', []),
    listSessionsPage: opts => (typeof current?.listSessionsPage === 'function'
      ? invoke('listSessionsPage', [opts]) : { sessions: current.listSessions(), hasMore: false }),
    sessionMetadata: () => (typeof current?.sessionMetadata === 'function'
      ? invoke('sessionMetadata', []) : current.listSessions().map(item => legacySessionInfo(item.id))),
    getDesktopMessages: id => invoke('getDesktopMessages', [id]),
    getRemoteThreadMessages: thread => invoke('getRemoteThreadMessages', [thread]),
    messagesPage: (id, opts) => (typeof current?.messagesPage === 'function'
      ? invoke('messagesPage', [id, opts]) : legacyMessagesPage(id, opts)),
    searchMessages: opts => (typeof current?.searchMessages === 'function'
      ? invoke('searchMessages', [opts]) : legacySearch(opts)),
    searchMessagesPage: opts => (typeof current?.searchMessagesPage === 'function'
      ? invoke('searchMessagesPage', [opts]) : legacySearchPage(opts)),
    sessionInfo: id => (typeof current?.sessionInfo === 'function'
      ? invoke('sessionInfo', [id]) : legacySessionInfo(id)),
    findMessage: id => (typeof current?.findMessage === 'function' ? invoke('findMessage', [id]) : null),
    getMessage: id => (typeof current?.getMessage === 'function' ? invoke('getMessage', [id]) : null),
    appendMessage: message => invoke('appendMessage', [message]),
    createSession: (...args) => invoke('createSession', args),
    switchSession: id => invoke('switchSession', [id]),
    deleteSession: (...args) => invoke('deleteSession', args, { sensitive: true }),
    clearSession: id => invoke('clearSession', [id], { sensitive: true }),
    getStorageStatus: storageStatus,
    upgradeHistory: migrateFromLegacy,
    purgeMigrationBackups,
    clearMigrationBackup,
    exportLegacyCompatible,
    getCurrentStore: () => current,
    close: () => {
      if (closed) return;
      closed = true;
      try { current?.close?.(); } catch { /* ignore */ }
    },
  };
  return facade;
}

module.exports = { createBotHistoryFacade, degradedStore, LIMITS };
