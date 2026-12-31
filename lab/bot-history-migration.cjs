'use strict';

// Explicit, reversible import of the legacy JSON history. Never used for real data automatically.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  SCHEMA_VERSION, openDatabase, schema, transact, newId, normalizeTitle,
  DEFAULT_SESSION_ID, DEFAULT_TITLE,
} = require('./bot-history-sqlite.cjs');

function digest(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function readLegacyStrict(file) {
  if (!fs.existsSync(file)) return null;
  try {
    const raw = fs.readFileSync(file);
    const parsed = JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('legacy history is not an object');
    return { raw, parsed, sha256: digest(raw), size: raw.length };
  } catch (error) {
    throw new Error(`旧历史文件无法安全读取：${error.message}`);
  }
}

function isDesktop(msg) {
  return msg?.channel === 'desktop' || (!msg?.channel && (msg?.thread === 'desktop' || !msg?.thread));
}

function validateLegacyShape(parsed) {
  if (parsed.messages !== undefined && !Array.isArray(parsed.messages)) throw new Error('旧历史 messages 格式无效。');
  if (parsed.sessions !== undefined && !Array.isArray(parsed.sessions)) throw new Error('旧历史 sessions 格式无效。');
}

function migrateInto(database, parsed, sourceHash) {
  const stamp = new Date().toISOString();
  const sourceMessages = Array.isArray(parsed.messages) ? parsed.messages : [];
  const sourceSessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
  const sessions = [];
  const ids = new Set();
  const quarantine = [];
  let quarantinedSessions = 0;
  let quarantinedMessages = 0;
  for (const [index, row] of sourceSessions.entries()) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id || ids.has(row.id)) {
      quarantine.push({ kind: 'session', index, payload: row });
      quarantinedSessions += 1;
      continue;
    }
    ids.add(row.id);
    sessions.push({
      id: row.id,
      title: normalizeTitle(row.title),
      createdAt: typeof row.createdAt === 'string' ? row.createdAt : stamp,
      updatedAt: typeof row.updatedAt === 'string' ? row.updatedAt : (typeof row.createdAt === 'string' ? row.createdAt : stamp),
    });
  }
  const synthesizedSessions = sessions.length ? 0 : 1;
  if (!sessions.length) sessions.push({ id: DEFAULT_SESSION_ID, title: DEFAULT_TITLE, createdAt: stamp, updatedAt: stamp });
  const sessionIds = new Set(sessions.map(session => session.id));
  const activeCandidate = typeof parsed.activeSessionId === 'string' && sessionIds.has(parsed.activeSessionId)
    ? parsed.activeSessionId : sessions[0].id;

  const saveSession = database.prepare(`INSERT INTO sessions(id, mode, title, generation, revision, created_at, updated_at)
    VALUES (?, 'normal', ?, 0, 1, ?, ?)`);
  for (const session of sessions) saveSession.run(session.id, session.title, session.createdAt, session.updatedAt);

  const seq = new Map();
  const saveMessage = database.prepare(`INSERT INTO messages(message_id, scope_kind, scope_id, seq, role, text, status,
    request_id, created_at, generation, channel, thread, tool_trace_json, replay_blocked)
    VALUES (?, ?, ?, ?, ?, ?, 'complete', ?, ?, 0, ?, ?, ?, ?)`);
  let migratedMessages = 0;
  const unsupportedDesktop = !Array.isArray(parsed.sessions) || parsed.sessions.length === 0;
  for (const [index, original] of sourceMessages.entries()) {
    if (!original || typeof original !== 'object' || typeof original.text !== 'string' || typeof original.role !== 'string') {
      quarantine.push({ kind: 'message', index, payload: original });
      quarantinedMessages += 1;
      continue;
    }
    const desktop = isDesktop(original);
    let scopeId;
    if (desktop) {
      const candidate = original.sessionId;
      if (unsupportedDesktop) scopeId = DEFAULT_SESSION_ID;
      else if (typeof candidate === 'string' && sessionIds.has(candidate)) scopeId = candidate;
      else {
        quarantine.push({ kind: 'message', index, payload: original });
        quarantinedMessages += 1;
        continue;
      }
    } else {
      scopeId = original.thread ?? original.channel;
      if (typeof scopeId !== 'string' || !scopeId) {
        quarantine.push({ kind: 'message', index, payload: original });
        quarantinedMessages += 1;
        continue;
      }
    }
    const scopeKind = desktop ? 'desktop' : 'remote';
    const key = `${scopeKind}:${scopeId}`;
    const nextSeq = (seq.get(key) || 0) + 1;
    seq.set(key, nextSeq);
    const messageId = `legacy-${sourceHash.slice(0, 12)}-${String(index + 1).padStart(6, '0')}`;
    let trace = null;
    if (Array.isArray(original.toolTrace) && original.toolTrace.length) trace = JSON.stringify(original.toolTrace);
    saveMessage.run(
      messageId, scopeKind, scopeId, nextSeq, original.role, original.text,
      original.requestId || null,
      typeof original.timestamp === 'string' ? original.timestamp : stamp,
      desktop ? 'desktop' : String(original.channel || 'remote'),
      original.thread || null, trace, original.replayBlocked ? 1 : 0,
    );
    migratedMessages += 1;
  }

  const saveQuarantine = database.prepare(`INSERT INTO quarantine(id, source_kind, source_index, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?)`);
  for (const [index, item] of quarantine.entries()) {
    saveQuarantine.run(newId('q'), item.kind, item.index, JSON.stringify(item.payload ?? null), stamp);
  }

  database.prepare("INSERT INTO meta(key, value) VALUES ('storageMode', 'sqlite') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  database.prepare("INSERT INTO meta(key, value) VALUES ('activeSessionId', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(activeCandidate);
  database.prepare("INSERT INTO meta(key, value) VALUES ('migrationSourceHash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(sourceHash);
  database.prepare("INSERT INTO meta(key, value) VALUES ('migrationCounts', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(JSON.stringify({
      sourceSessions: sourceSessions.length, sessions: sessions.length,
      sourceMessages: sourceMessages.length, messages: migratedMessages,
      quarantined: quarantine.length, quarantinedSessions, quarantinedMessages,
      activeSessionId: activeCandidate,
    }));
  return {
    sourceSessions: sourceSessions.length,
    sessions: sessions.length,
    sourceMessages: sourceMessages.length,
    messages: migratedMessages,
    quarantined: quarantine.length,
    quarantinedSessions,
    quarantinedMessages,
    synthesizedSessions,
    activeSessionId: activeCandidate,
  };
}

function verifyMigrated(database, expected) {
  const counts = database.prepare(`SELECT
    (SELECT COUNT(*) FROM sessions) AS sessions,
    (SELECT COUNT(*) FROM messages) AS messages,
    (SELECT COUNT(*) FROM quarantine) AS quarantined`).get();
  if (Number(counts.sessions) !== expected.sessions) throw new Error('迁移会话数量校验失败。');
  if (Number(counts.messages) !== expected.messages) throw new Error('迁移消息数量校验失败。');
  if (Number(counts.quarantined) !== expected.quarantined) throw new Error('迁移待核对数量校验失败。');
  if (expected.quarantinedSessions + expected.quarantinedMessages !== expected.quarantined) throw new Error('迁移待核对计数无效。');
  if (expected.sessions + expected.quarantinedSessions !== expected.sourceSessions + (expected.synthesizedSessions || 0)) throw new Error('迁移会话总数不守恒。');
  if (expected.messages + expected.quarantinedMessages !== expected.sourceMessages) throw new Error('迁移消息总数不守恒。');
  const active = database.prepare("SELECT value FROM meta WHERE key = 'activeSessionId'").get()?.value;
  if (active !== expected.activeSessionId) throw new Error('迁移活动会话校验失败。');
  return counts;
}

function migrateLegacyFile({ sourceFile, targetFile }) {
  const legacy = readLegacyStrict(sourceFile);
  if (!legacy) throw new Error('未找到可迁移的旧历史。');
  validateLegacyShape(legacy.parsed);
  const temp = `${targetFile}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  const database = openDatabase(temp);
  let expected;
  try {
    schema(database);
    expected = transact(database, () => migrateInto(database, legacy.parsed, legacy.sha256));
    verifyMigrated(database, expected);
    database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  } catch (error) {
    try { database.close(); } catch { /* ignore */ }
    try { fs.rmSync(temp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
  database.close();
  return { temp, expected, legacy, sourceFile, targetFile };
}

function activateMigration({ sourceFile, dbFile, makeBackupPath }) {
  if (fs.existsSync(dbFile)) throw new Error('新历史库已存在，拒绝重复导入。');
  const built = migrateLegacyFile({ sourceFile, targetFile: dbFile });
  try {
    fs.renameSync(built.temp, dbFile);
  } catch (error) {
    try { fs.rmSync(built.temp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
  const backupFile = makeBackupPath();
  try {
    fs.renameSync(sourceFile, backupFile);
    fs.chmodSync(backupFile, 0o400);
  } catch (error) {
    // The DB is verified but the old JSON stays in place; report the backup step for recovery.
    try { fs.rmSync(dbFile, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(built.temp, { force: true }); } catch { /* ignore */ }
    throw new Error(`旧历史备份切换失败：${error.message}`);
  }
  return { ...built.expected, backupFile, sha256: built.legacy.sha256 };
}

module.exports = { digest, readLegacyStrict, validateLegacyShape, migrateLegacyFile, activateMigration };
