'use strict';

// Trusted links between Bot requests/sessions and scheduler task operations.
// Only identifiers and short summaries are persisted; original user constraints are read from their source message.
const { transact } = require('./bot-history-sqlite.cjs');
const { sanitizeText } = require('./bot-history.cjs');

function createBotTaskLinks({ historyStore, now = () => new Date().toISOString() } = {}) {
  const memory = new Map();
  const memorySources = new Map();

  function sqliteDb() {
    const store = historyStore?.getCurrentStore?.();
    if (store?.kind !== 'sqlite' || typeof store.getDatabase !== 'function') return null;
    return store.getDatabase();
  }

  function parseEvidence(value) {
    if (!value) return null;
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch { return null; }
  }

  function rowToLink(row) {
    if (!row) return null;
    return {
      operationId: row.operation_id,
      sessionId: row.session_id,
      generation: Number(row.generation || 0),
      requestId: row.request_id,
      toolSeq: Number(row.tool_seq || 0),
      sourceMessageId: row.source_message_id || null,
      state: row.state,
      jobId: row.job_id || null,
      projectId: row.project_id || null,
      targetCloneId: row.target_clone_id || null,
      actualCloneId: row.actual_clone_id || null,
      conversationId: row.conversation_id || null,
      title: row.title || null,
      reason: row.reason || null,
      error: row.error || null,
      resultSummary: row.result_summary || null,
      evidence: parseEvidence(row.evidence_json),
      verifiedAt: row.verified_at || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function get(operationId) {
    if (!operationId) return null;
    const db = sqliteDb();
    if (db) return rowToLink(db.prepare('SELECT * FROM task_links WHERE operation_id = ?').get(String(operationId)));
    return memory.get(String(operationId)) || null;
  }

  function begin(input = {}) {
    const operationId = typeof input.operationId === 'string' ? input.operationId.trim() : '';
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : '';
    const requestId = typeof input.requestId === 'string' ? input.requestId : '';
    if (!operationId || !sessionId || !requestId) throw new Error('任务派发操作缺少可信归属信息。');
    const existing = get(operationId);
    if (existing) return existing;
    const stamp = now();
    const sourceMessageId = typeof input.sourceMessageId === 'string' && input.sourceMessageId ? input.sourceMessageId : null;
    const link = {
      operationId, sessionId, generation: Number(input.generation || 0), requestId,
      toolSeq: Number(input.toolSeq || 0), sourceMessageId, state: 'pending',
      jobId: null, projectId: typeof input.projectId === 'string' && input.projectId ? input.projectId : null,
      targetCloneId: typeof input.targetCloneId === 'string' && input.targetCloneId ? input.targetCloneId : null,
      actualCloneId: null, conversationId: null, title: null, reason: null, error: null,
      resultSummary: null, evidence: null, verifiedAt: null, createdAt: stamp, updatedAt: stamp,
    };
    const db = sqliteDb();
    if (db) {
      transact(db, () => {
        db.prepare(`INSERT INTO task_links(operation_id, session_id, generation, request_id, tool_seq,
          source_message_id, state, project_id, target_clone_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`).run(
          link.operationId, link.sessionId, link.generation, link.requestId, link.toolSeq,
          link.sourceMessageId, link.projectId, link.targetCloneId, stamp, stamp,
        );
      });
      return get(operationId);
    }
    if (input.sourceText && sourceMessageId) memorySources.set(sourceMessageId, String(input.sourceText));
    memory.set(operationId, link);
    return { ...link };
  }

  function patch(operationId, changes) {
    const existing = get(operationId);
    if (!existing) return null;
    const next = { ...existing, ...changes, updatedAt: now() };
    const db = sqliteDb();
    if (db) {
      db.prepare(`UPDATE task_links SET state = ?, job_id = ?, actual_clone_id = ?, conversation_id = ?,
        title = ?, reason = ?, error = ?, result_summary = ?, evidence_json = ?, verified_at = ?, updated_at = ?
        WHERE operation_id = ?`).run(
        next.state, next.jobId, next.actualCloneId, next.conversationId,
        next.title, next.reason, next.error, next.resultSummary,
        next.evidence ? JSON.stringify(next.evidence) : null,
        next.verifiedAt, next.updatedAt, operationId,
      );
      return get(operationId);
    }
    memory.set(operationId, next);
    return { ...next };
  }

  function finish({ operationId, result = null, error = null } = {}) {
    const existing = get(operationId);
    if (!existing) return null;
    const jobId = typeof result?.jobId === 'string' && result.jobId ? result.jobId : null;
    const reason = sanitizeText(
      typeof result?.reason === 'string' ? result.reason
        : (typeof result?.error === 'string' ? result.error : (error?.message || '')), 160,
    ) || null;
    const safeError = sanitizeText(
      error?.message || (result?.ok === false ? (result?.error || result?.reason || '派发失败') : ''), 160,
    ) || null;
    let state;
    if (jobId) state = result?.status === 'uncertain' ? 'uncertain' : 'confirmed';
    else if (error || result?.ok === false) state = 'failed';
    else state = 'uncertain';
    const evidence = {
      ...(existing.evidence || {}),
      ...(typeof result?.status === 'string' ? { status: sanitizeText(result.status, 40) } : {}),
      ...(result?.queued !== undefined ? { queued: Boolean(result.queued) } : {}),
      ...(typeof result?.cloneId === 'string' && result.cloneId ? { cloneId: sanitizeText(result.cloneId, 80) } : {}),
      ...(typeof result?.cloneName === 'string' && result.cloneName ? { cloneName: sanitizeText(result.cloneName, 80) } : {}),
      ...(typeof result?.conversationId === 'string' && result.conversationId ? { conversationId: sanitizeText(result.conversationId, 120) } : {}),
      ...(typeof result?.title === 'string' && result.title ? { title: sanitizeText(result.title, 120) } : {}),
    };
    return patch(operationId, {
      state, jobId,
      actualCloneId: typeof result?.cloneId === 'string' ? sanitizeText(result.cloneId, 80) : existing.actualCloneId,
      conversationId: typeof result?.conversationId === 'string' ? sanitizeText(result.conversationId, 120) : existing.conversationId,
      title: typeof result?.title === 'string' ? sanitizeText(result.title, 120) : existing.title,
      reason: reason || existing.reason,
      error: safeError,
      resultSummary: typeof result?.message === 'string' ? sanitizeText(result.message, 160) : null,
      evidence,
      verifiedAt: now(),
    });
  }

  function markUncertain({ operationId, reason = '', error = '' } = {}) {
    const existing = get(operationId);
    if (!existing) return null;
    return patch(operationId, {
      state: 'uncertain',
      reason: sanitizeText(reason, 160) || existing.reason,
      error: sanitizeText(error, 160) || existing.error,
      verifiedAt: now(),
    });
  }

  function listForSession(sessionId, { limit = 50 } = {}) {
    if (!sessionId) return [];
    const bounded = Math.max(1, Math.min(200, Number(limit) || 50));
    const db = sqliteDb();
    if (db) {
      return db.prepare('SELECT * FROM task_links WHERE session_id = ? ORDER BY updated_at DESC, operation_id DESC LIMIT ?')
        .all(String(sessionId), bounded).map(rowToLink);
    }
    return [...memory.values()].filter(link => link.sessionId === String(sessionId))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.operationId.localeCompare(a.operationId))
      .slice(0, bounded).map(link => ({ ...link }));
  }

  function pendingLinks() {
    const db = sqliteDb();
    if (db) {
      return db.prepare("SELECT * FROM task_links WHERE state IN ('pending', 'uncertain') ORDER BY created_at ASC")
        .all().map(rowToLink);
    }
    return [...memory.values()].filter(link => link.state === 'pending' || link.state === 'uncertain')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(link => ({ ...link }));
  }

  function reconcile(resolveJob) {
    const links = pendingLinks();
    let linked = 0;
    let uncertain = 0;
    for (const link of links) {
      let job = null;
      try { job = typeof resolveJob === 'function' ? resolveJob(link) : null; } catch { job = null; }
      const jobId = job?.jobId || job?.id || null;
      if (jobId) {
        const status = job.status || 'unknown';
        patch(link.operationId, {
          state: status === 'uncertain' ? 'uncertain' : 'confirmed',
          jobId, actualCloneId: sanitizeText(job.cloneId || '', 80) || link.actualCloneId,
          conversationId: sanitizeText(job.conversationId || '', 120) || link.conversationId,
          title: sanitizeText(job.title || '', 120) || link.title,
          reason: sanitizeText(job.reason || '', 160) || link.reason,
          error: null, verifiedAt: now(),
          evidence: { ...(link.evidence || {}), status: sanitizeText(status, 40), reconciled: true },
        });
        linked += 1;
      } else if (link.state === 'pending') {
        patch(link.operationId, {
          state: 'uncertain', reason: '未找到已创建的调度任务，请核对分身会话。',
          verifiedAt: now(), evidence: { ...(link.evidence || {}), reconciled: false },
        });
        uncertain += 1;
      } else {
        uncertain += 1;
      }
    }
    return { checked: links.length, linked, uncertain };
  }

  function sourceText(messageId, sessionId, generation = null) {
    if (!messageId) return null;
    const db = sqliteDb();
    if (db) {
      const row = generation === null || generation === undefined
        ? db.prepare("SELECT text FROM messages WHERE message_id = ? AND scope_kind = 'desktop' AND scope_id = ? AND role = 'user' AND replay_blocked = 0")
          .get(String(messageId), String(sessionId || ''))
        : db.prepare("SELECT text FROM messages WHERE message_id = ? AND scope_kind = 'desktop' AND scope_id = ? AND role = 'user' AND generation = ? AND replay_blocked = 0")
          .get(String(messageId), String(sessionId || ''), Number(generation));
      return row?.text || null;
    }
    return memorySources.get(String(messageId)) || null;
  }

  function deleteForSession(sessionId) {
    if (!sessionId) return;
    const db = sqliteDb();
    if (db) {
      db.prepare('DELETE FROM task_links WHERE session_id = ?').run(String(sessionId));
      return;
    }
    for (const [key, link] of [...memory]) {
      if (link.sessionId !== String(sessionId)) continue;
      if (link.sourceMessageId) memorySources.delete(link.sourceMessageId);
      memory.delete(key);
    }
  }

  return {
    begin, finish, markUncertain, get, listForSession, pendingLinks, reconcile, sourceText, deleteForSession,
  };
}

module.exports = { createBotTaskLinks };
