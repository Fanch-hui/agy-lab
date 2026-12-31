'use strict';

// Versioned conversation checkpoints. Only one active checkpoint per session is used; invalidated rows never revive.
const { randomUUID } = require('node:crypto');
const { transact } = require('./bot-history-sqlite.cjs');
const { parseStructured } = require('./bot-compaction.cjs');

function checkpointError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function rowToCheckpoint(row) {
  if (!row) return null;
  const summary = String(row.summary || '');
  return {
    id: row.id,
    sessionId: row.session_id,
    startSeq: Number(row.start_seq),
    endSeq: Number(row.end_seq),
    sourceVersion: row.source_version,
    prevId: row.prev_id || null,
    summary,
    structured: parseStructured(summary),
    method: row.method || '',
    invalidated: Boolean(row.invalidated),
    createdAt: row.created_at,
  };
}

function createBotCheckpoints({ historyStore, now = () => new Date().toISOString() } = {}) {
  const memory = new Map();

  function sqliteDb() {
    const store = historyStore?.getCurrentStore?.();
    if (store?.kind !== 'sqlite' || typeof store.getDatabase !== 'function') return null;
    return store.getDatabase();
  }

  function currentActive(db, sessionId) {
    return db.prepare(`SELECT * FROM checkpoints WHERE session_id = ? AND invalidated = 0
      ORDER BY created_at DESC, id DESC LIMIT 1`).get(String(sessionId)) || null;
  }

  function getCurrent(sessionId) {
    if (!sessionId) return null;
    const sid = String(sessionId);
    const db = sqliteDb();
    if (db) return rowToCheckpoint(currentActive(db, sid));
    const saved = memory.get(sid);
    return saved && !saved.invalidated ? { ...saved } : null;
  }

  function commit({
    sessionId, startSeq, endSeq, sourceVersion, prevId = null, summary, method, validate = null,
  } = {}) {
    const sid = String(sessionId || '');
    const start = Number(startSeq);
    const end = Number(endSeq);
    if (!sid || !Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
      throw checkpointError('摘要覆盖区间无效。', 'BOT_CHECKPOINT_INVALID');
    }
    if (typeof sourceVersion !== 'string' || !sourceVersion || typeof summary !== 'string' || !summary) {
      throw checkpointError('摘要记录不完整。', 'BOT_CHECKPOINT_INVALID');
    }
    const stamp = now();
    const id = `cp-${randomUUID().slice(0, 12)}`;
    const db = sqliteDb();
    if (db) {
      return transact(db, () => {
        const current = currentActive(db, sid);
        if ((current?.id || null) !== (prevId || null)) {
          throw checkpointError('摘要来源已变更，未提交新摘要。', 'BOT_CHECKPOINT_STALE');
        }
        if (typeof validate === 'function' && !validate()) {
          throw checkpointError('摘要来源已变更，未提交新摘要。', 'BOT_CHECKPOINT_STALE');
        }
        db.prepare('UPDATE checkpoints SET invalidated = 1 WHERE session_id = ? AND invalidated = 0').run(sid);
        db.prepare(`INSERT INTO checkpoints(id, session_id, start_seq, end_seq, source_version, prev_id,
          summary, method, invalidated, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`)
          .run(id, sid, start, end, sourceVersion, prevId || null, summary, String(method || 'model-json-v1'), stamp);
        return rowToCheckpoint(db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(id));
      });
    }
    const current = memory.get(sid);
    if ((current?.id || null) !== (prevId || null) || (typeof validate === 'function' && !validate())) {
      throw checkpointError('摘要来源已变更，未提交新摘要。', 'BOT_CHECKPOINT_STALE');
    }
    if (current) current.invalidated = true;
    const saved = {
      id, sessionId: sid, startSeq: start, endSeq: end, sourceVersion, prevId: prevId || null,
      summary, structured: parseStructured(summary), method: String(method || 'model-json-v1'),
      invalidated: false, createdAt: stamp,
    };
    memory.set(sid, saved);
    return { ...saved };
  }

  function invalidateSession(sessionId, expectedId = null) {
    if (!sessionId) return false;
    const sid = String(sessionId);
    const db = sqliteDb();
    if (db) {
      const result = expectedId
        ? db.prepare('UPDATE checkpoints SET invalidated = 1 WHERE session_id = ? AND id = ? AND invalidated = 0')
          .run(sid, String(expectedId))
        : db.prepare('UPDATE checkpoints SET invalidated = 1 WHERE session_id = ? AND invalidated = 0').run(sid);
      return Number(result.changes || 0) > 0;
    }
    const saved = memory.get(sid);
    if (!saved || saved.invalidated) return false;
    if (expectedId && saved.id !== String(expectedId)) return false;
    saved.invalidated = true;
    return true;
  }

  function deleteCurrent(sessionId, expectedId = null) {
    if (!sessionId) throw checkpointError('未找到对话。', 'BOT_SESSION_MISMATCH');
    const sid = String(sessionId);
    const db = sqliteDb();
    if (db) {
      return transact(db, () => {
        const current = currentActive(db, sid);
        if (!current) return { ok: true, deleted: false };
        if (expectedId && current.id !== String(expectedId)) {
          throw checkpointError('摘要已更新，请刷新后再删除。', 'BOT_CHECKPOINT_MISMATCH');
        }
        db.prepare('DELETE FROM checkpoints WHERE session_id = ?').run(sid);
        return { ok: true, deleted: true, id: current.id };
      });
    }
    const saved = memory.get(sid);
    if (!saved || saved.invalidated) return { ok: true, deleted: false };
    if (expectedId && saved.id !== String(expectedId)) {
      throw checkpointError('摘要已更新，请刷新后再删除。', 'BOT_CHECKPOINT_MISMATCH');
    }
    memory.delete(sid);
    return { ok: true, deleted: true, id: saved.id };
  }

  return { getCurrent, commit, invalidateSession, deleteCurrent };
}

module.exports = { createBotCheckpoints, parseStructured };
