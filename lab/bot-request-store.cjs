'use strict';

// Durable desktop request lifecycle, session grants, and atomic user/assistant terminal writes.
const { transact, insertMessageRow, rowToMessage } = require('./bot-history-sqlite.cjs');

function rowToRequest(row) {
  if (!row) return null;
  return {
    requestId: row.request_id, scopeKind: row.scope_kind, scopeId: row.scope_id,
    status: row.status, userSeq: row.user_seq == null ? null : Number(row.user_seq),
    startedAt: row.started_at, endedAt: row.ended_at || null, error: row.error || '',
    assistantMessageId: row.assistant_message_id || null,
  };
}

function createBotRequestStore({ historyStore } = {}) {
  const memoryRequests = new Map();
  const memoryGrants = new Set();
  const keyOf = (scopeKind, scopeId, requestId) => `${scopeKind}\u0000${scopeId}\u0000${requestId}`;

  function sqliteDb() {
    const store = historyStore?.getCurrentStore?.();
    if (store?.kind !== 'sqlite' || typeof store.getDatabase !== 'function') return null;
    return store.getDatabase();
  }

  function insertForDb(db, message) {
    const store = historyStore.getCurrentStore();
    return insertMessageRow(db, message, {
      activeSessionId: () => store.getActiveSessionId?.() || '',
      findSession: id => store.sessionInfo?.(id) || (store.hasSession?.(id) ? { id } : null),
    });
  }

  function get(requestId, scopeKind = 'desktop', scopeId = '') {
    if (!requestId || !scopeId) return null;
    const db = sqliteDb();
    if (db) {
      return rowToRequest(db.prepare('SELECT * FROM requests WHERE request_id = ? AND scope_kind = ? AND scope_id = ?')
        .get(String(requestId), scopeKind, String(scopeId)) || null);
    }
    const saved = memoryRequests.get(keyOf(scopeKind, scopeId, requestId));
    return saved ? { ...saved.request } : null;
  }

  function reserve({ requestId, scopeKind = 'desktop', scopeId, userSeq = null } = {}) {
    if (!requestId || !scopeId) throw new Error('请求标识或会话标识无效。');
    const db = sqliteDb();
    if (db) {
      return transact(db, () => {
        const existing = db.prepare('SELECT * FROM requests WHERE request_id = ? AND scope_kind = ? AND scope_id = ?')
          .get(String(requestId), scopeKind, String(scopeId));
        if (existing) return { created: false, request: rowToRequest(existing) };
        const stamp = new Date().toISOString();
        db.prepare(`INSERT INTO requests(request_id, scope_kind, scope_id, status, user_seq, started_at)
          VALUES (?, ?, ?, 'running', ?, ?)`).run(String(requestId), scopeKind, String(scopeId), userSeq, stamp);
        return { created: true, request: get(requestId, scopeKind, scopeId) };
      });
    }
    const key = keyOf(scopeKind, scopeId, requestId);
    if (memoryRequests.has(key)) return { created: false, request: { ...memoryRequests.get(key).request } };
    const request = {
      requestId: String(requestId), scopeKind, scopeId: String(scopeId), status: 'running',
      userSeq, startedAt: new Date().toISOString(), endedAt: null, error: '', assistantMessageId: null,
    };
    memoryRequests.set(key, { request, assistant: null });
    while (memoryRequests.size > 512) memoryRequests.delete(memoryRequests.keys().next().value);
    return { created: true, request: { ...request } };
  }

  function beginWithUser({ requestId, scopeKind = 'desktop', scopeId, userMessage } = {}) {
    if (!requestId || !scopeId) throw new Error('请求标识或会话标识无效。');
    const db = sqliteDb();
    if (db) {
      return transact(db, () => {
        const existing = db.prepare('SELECT * FROM requests WHERE request_id = ? AND scope_kind = ? AND scope_id = ?')
          .get(String(requestId), scopeKind, String(scopeId));
        if (existing) return { created: false, request: rowToRequest(existing), userMessage: null };
        const stamp = new Date().toISOString();
        db.prepare(`INSERT INTO requests(request_id, scope_kind, scope_id, status, user_seq, started_at)
          VALUES (?, ?, ?, 'running', NULL, ?)`).run(String(requestId), scopeKind, String(scopeId), stamp);
        const inserted = insertForDb(db, {
          ...userMessage, role: 'user', channel: 'desktop', sessionId: String(scopeId),
          requestId: String(requestId), status: userMessage?.status || 'complete',
        });
        db.prepare('UPDATE requests SET user_seq = ? WHERE request_id = ? AND scope_kind = ? AND scope_id = ?')
          .run(inserted.seq, String(requestId), scopeKind, String(scopeId));
        return { created: true, request: get(requestId, scopeKind, scopeId), userMessage: inserted };
      });
    }
    const reservation = reserve({ requestId, scopeKind, scopeId });
    if (!reservation.created) return { ...reservation, userMessage: null };
    const inserted = historyStore.appendMessage({
      ...userMessage, role: 'user', channel: 'desktop', sessionId: String(scopeId),
      requestId: String(requestId), status: userMessage?.status || 'complete',
    });
    const saved = memoryRequests.get(keyOf(scopeKind, scopeId, requestId));
    if (saved) {
      saved.request.userSeq = inserted?.seq ?? null;
      saved.request.startedAt = inserted?.timestamp || saved.request.startedAt;
    }
    return { created: true, request: get(requestId, scopeKind, scopeId), userMessage: inserted };
  }

  function finishWithAssistant({
    requestId, scopeKind = 'desktop', scopeId, status, error = '',
    assistantMessage = null, failUserMessageId = null,
  } = {}) {
    if (!requestId || !scopeId || !status) return { completed: false, request: null, assistantMessage: null };
    const db = sqliteDb();
    if (db) {
      return transact(db, () => {
        const current = db.prepare('SELECT * FROM requests WHERE request_id = ? AND scope_kind = ? AND scope_id = ?')
          .get(String(requestId), scopeKind, String(scopeId));
        if (!current || current.status !== 'running') {
          return { completed: false, request: rowToRequest(current), assistantMessage: null };
        }
        let inserted = null;
        if (assistantMessage) {
          inserted = insertForDb(db, {
            ...assistantMessage, role: 'assistant', channel: 'desktop', sessionId: String(scopeId),
            requestId: String(requestId), status: assistantMessage.status || (status === 'completed' ? 'complete' : status),
          });
        }
        if (failUserMessageId) db.prepare('UPDATE messages SET status = ? WHERE message_id = ?').run(status === 'aborted' ? 'aborted' : 'failed', failUserMessageId);
        if (status === 'aborted' || status === 'error') {
          db.prepare(`UPDATE messages SET status = ? WHERE scope_kind = 'desktop' AND scope_id = ? AND request_id = ?
            AND role = 'user' AND status = 'complete'`).run(status === 'aborted' ? 'aborted' : 'failed', String(scopeId), String(requestId));
        }
        const stamp = new Date().toISOString();
        db.prepare(`UPDATE requests SET status = ?, ended_at = ?, error = ?, assistant_message_id = ?
          WHERE request_id = ? AND scope_kind = ? AND scope_id = ? AND status = 'running'`).run(
          status, stamp, String(error || '').slice(0, 300), inserted?.messageId || null,
          String(requestId), scopeKind, String(scopeId),
        );
        return { completed: true, request: get(requestId, scopeKind, scopeId), assistantMessage: inserted };
      });
    }
    const key = keyOf(scopeKind, scopeId, requestId);
    const saved = memoryRequests.get(key);
    if (!saved || saved.request.status !== 'running') {
      return { completed: false, request: saved ? { ...saved.request } : null, assistantMessage: null };
    }
    let inserted = null;
    if (assistantMessage) {
      inserted = historyStore.appendMessage({
        ...assistantMessage, role: 'assistant', channel: 'desktop', sessionId: String(scopeId),
        requestId: String(requestId), status: assistantMessage.status || (status === 'completed' ? 'complete' : status),
      });
    }
    saved.request.status = status;
    saved.request.endedAt = new Date().toISOString();
    saved.request.error = String(error || '').slice(0, 300);
    saved.request.assistantMessageId = inserted?.messageId || null;
    if (status === 'aborted' || status === 'error') {
      const msgs = historyStore.getDesktopMessages(scopeId);
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].requestId === requestId && msgs[i].role === 'user' && msgs[i].status === 'complete') {
          msgs[i].status = status === 'aborted' ? 'aborted' : 'failed';
          break;
        }
      }
    }
    return { completed: true, request: { ...saved.request }, assistantMessage: inserted };
  }

  function finishMarker({ requestId, scopeKind = 'desktop', scopeId, status = 'completed', error = '' } = {}) {
    if (!requestId || !scopeId) return null;
    const db = sqliteDb();
    if (db) {
      const stamp = new Date().toISOString();
      db.prepare(`UPDATE requests SET status = ?, ended_at = ?, error = ?
        WHERE request_id = ? AND scope_kind = ? AND scope_id = ? AND status = 'running'`)
        .run(status, stamp, String(error || '').slice(0, 300), String(requestId), scopeKind, String(scopeId));
      return get(requestId, scopeKind, scopeId);
    }
    const saved = memoryRequests.get(keyOf(scopeKind, scopeId, requestId));
    if (saved && saved.request.status === 'running') {
      saved.request.status = status;
      saved.request.endedAt = new Date().toISOString();
      saved.request.error = String(error || '').slice(0, 300);
    }
    return saved ? { ...saved.request } : null;
  }

  function findMessagesByRequest(requestId, scopeKind = 'desktop', scopeId) {
    if (!requestId || !scopeId) return [];
    const db = sqliteDb();
    if (db) {
      return db.prepare('SELECT * FROM messages WHERE request_id = ? AND scope_kind = ? AND scope_id = ? ORDER BY seq ASC')
        .all(String(requestId), scopeKind, String(scopeId)).map(rowToMessage);
    }
    return historyStore.getDesktopMessages(scopeId).filter(message => message.requestId === requestId);
  }

  function updateMessageStatus(messageId, status) {
    if (!messageId || !status) return false;
    const db = sqliteDb();
    if (db) {
      return Number(db.prepare('UPDATE messages SET status = ? WHERE message_id = ?').run(status, String(messageId)).changes || 0) > 0;
    }
    return false;
  }

  function hasGrant(sessionId, recipientHash) {
    if (!sessionId || !recipientHash) return false;
    const db = sqliteDb();
    if (db) {
      return Boolean(db.prepare('SELECT 1 AS ok FROM session_grants WHERE session_id = ? AND recipient_hash = ?')
        .get(String(sessionId), String(recipientHash)));
    }
    return memoryGrants.has(`${sessionId}\u0000${recipientHash}`);
  }

  function recordGrant(sessionId, recipientHash) {
    if (!sessionId || !recipientHash) return false;
    const db = sqliteDb();
    if (db) {
      db.prepare(`INSERT INTO session_grants(session_id, recipient_hash, granted_at) VALUES (?, ?, ?)
        ON CONFLICT(session_id, recipient_hash) DO UPDATE SET granted_at = excluded.granted_at`)
        .run(String(sessionId), String(recipientHash), new Date().toISOString());
      return true;
    }
    memoryGrants.add(`${sessionId}\u0000${recipientHash}`);
    return true;
  }

  function clearLegacySession(sessionId) {
    const db = sqliteDb();
    if (db) {
      db.prepare('DELETE FROM requests WHERE scope_kind = ? AND scope_id = ?').run('desktop', String(sessionId));
      db.prepare('DELETE FROM session_grants WHERE session_id = ?').run(String(sessionId));
      return;
    }
    for (const key of [...memoryRequests.keys()]) {
      if (key.startsWith(`desktop\u0000${sessionId}\u0000`)) memoryRequests.delete(key);
    }
    for (const key of [...memoryGrants]) {
      if (key.startsWith(`${sessionId}\u0000`)) memoryGrants.delete(key);
    }
  }

  return {
    get, reserve, beginWithUser, finishWithAssistant, finishMarker,
    findMessagesByRequest, updateMessageStatus, hasGrant, recordGrant, clearLegacySession,
  };
}

module.exports = { createBotRequestStore };
